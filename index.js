/**
 * 上下文重置（context-reset）：交接单 + 早压缩 + 配额看门狗 + 无模型重置。
 *
 * 1. 交接单：每个工作区一份 `.dsh-handoff/CONTEXT.md`，自动记录目标、要求、
 *    每轮进展、压缩点；作为系统提示的最后一节注入（默认截断到 1800 字符）。
 * 2. 早压缩：轮次结束时按 tokenMeter 实测值判断，超过阈值就调 compaction
 *    服务主动压缩，而不是等后端在几十万 token 时才折。
 * 3. 配额看门狗：读 dsh-providers-hub 的余额快照，按渠道剩余额度分级提醒/压缩/限流。
 * 4. 重置：模型把交接简报写进 context_slim(action="save")，本轮结束把会话表面
 *    里除系统提示之外的全部历史替换成这条简报（只写事件，不调模型、不花 token）。
 *
 * 只用 node 内置模块：profile 安装的 bundle 无法 import @deepseek-ai/*。
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'

/** tools 注册 context_slim 工具；agents 挂交接单/压缩/重置；commands 注册 /handoff。 */
export const inject = ['tools', 'agents', 'commands']
/** 插件名（与 cordis.patch.yml 的 row name 对应）。 */
export const name = 'context-reset'

const DEFAULTS = {
  /** 关掉后既不注入交接单也不早压缩，只保留工具。 */
  enabled: true,
  /** 交接单路径，相对工作区根目录。 */
  handoffFile: '.dsh-handoff/CONTEXT.md',
  /** 注入系统提示的交接单摘要上限（字符）。 */
  briefMaxChars: 1800,
  /** 每条进展的最大字符数。 */
  entryMaxChars: 260,
  /** 交接单里保留的进展条数。 */
  keepEntries: 60,
  /** 轮次结束时上下文超过这个 token 数就主动压缩；0 表示关闭早压缩。 */
  compactAtTokens: 180000,
  /** 两次主动压缩之间的最小间隔，避免压缩风暴。 */
  compactCooldownMs: 90000,
  /** 是否注册 context_slim 工具。 */
  tool: true,
  /** 简报同时写进项目里这个文件的托管块（相对工作区根目录）。 */
  agentsFile: 'AGENTS.md',
  /** 是否把简报写进 AGENTS.md 托管块（跨会话留档）。 */
  writeAgentsFile: true,
  /** context_slim(action="save") 之后，是否在本轮结束自动整段重置。 */
  resetOnSave: true,
  /** 重置消息里简报的字符上限。 */
  resetBriefMaxChars: 6000,
  /** 配额看门狗：读 dsh-providers-hub 的余额快照，按渠道剩余额度判断。 */
  quotaEnabled: true,
  /** providers-hub 的渠道 id（华为云 CodeArts 为 codearts）。 */
  quotaProvider: 'codearts',
  /** 计量单位：auto = 取该渠道总额度最大的那种；也可以显式写 credit / credits / token。 */
  quotaUnit: 'auto',
  /** 剩余额度低于这个数就进入硬限制（0 = 不设绝对下限）。单位同 quotaUnit。 */
  quotaRemainingFloor: 0,
  /** 已用百分比到这条线，在交接单里提醒省着用。 */
  quotaWarnPercent: 60,
  /** 已用百分比到这条线，主动压缩上下文。 */
  quotaCompactPercent: 80,
  /** 已用百分比到这条线，进入硬限制模式（只做最小必要读取）。 */
  quotaThrottlePercent: 90,
  /** 余额快照路径；空 = ~/.dsh/jet-hub/cache/balance-readings.json。 */
  quotaFile: '',
  /** 分块压缩的默认单轮预算（tokens）；命令/工具可用参数覆盖。 */
  forceBudget: 520000,
  /** 分块压缩的默认目标（tokens）。 */
  forceTarget: 700000,
}

const BRIEF_HEAD = '<context-slim>'
const BRIEF_TAIL = '</context-slim>'
const GOAL_HEAD = '## 目标'
const HANDOFF_HEAD = '## 交接简报'
const NOTE_HEAD = '## 要求/决定'
const ENTRY_HEAD = '## 进展'
const MARK_HEAD = '## 压缩点'
const FILE_HEAD = '# 上下文交接（context-reset 自动维护）'
const AGENTS_BEGIN = '<!-- dsh-context:begin -->'
const AGENTS_END = '<!-- dsh-context:end -->'

const ASK_TEXT = [
  '【上下文重置 · 系统请求】上下文历史已经很长了。请立刻调用 context_slim(action="save", text="…")，把这一轮的工作写成交接简报，然后结束本轮，不要继续做别的任务。',
  '',
  '简报要写成给「下一轮完全没看过这段对话的自己」看的样子，控制在 4000 字符内，包含：',
  '1. 目标：用户到底要什么（一句话）；',
  '2. 已完成：做完了什么、结论是什么、产物路径；',
  '3. 待办：还没做完的具体步骤，按顺序列；',
  '4. 关键信息：重要文件路径、命令、配置、踩过的坑与原因；',
  '5. 不要做：明确排除的方向或用户否掉的方案。',
  '',
  '保存后本轮结束，上下文会自动替换成这份简报。',
].join('\n')

/** 一个工作区一份交接单；多个 agent 共享同一份文档与同一个写队列。 */
const docs = new Map()

function normalizePath(value) {
  return value.replace(/\\/g, '/')
}

function clip(text, max) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, Math.max(1, max - 1))}…`
}

/** 手造一条 user 消息（MessageId 只是编译期 brand，运行时是普通字符串）。 */
function userMessage(text) {
  return { id: `ctxreset-${randomUUID()}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

function cwdOfAgent(agent) {
  const cwd = agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd()
}

/** 把交接简报写进 AGENTS.md 的托管块：有就替换，没有就追加。 */
async function writeAgentsBlock(file, brief) {
  let text = ''
  try {
    text = await readFile(file, 'utf8')
  } catch {
    text = ''
  }
  const block = [
    AGENTS_BEGIN,
    '## 交接简报（自动维护，手改会被覆盖）',
    '',
    brief,
    AGENTS_END,
  ].join('\n')
  const start = text.indexOf(AGENTS_BEGIN)
  const end = text.indexOf(AGENTS_END)
  if (start !== -1 && end > start) {
    text = `${text.slice(0, start)}${block}${text.slice(end + AGENTS_END.length)}`
  } else {
    const head = text.trimEnd()
    text = `${head}${head ? '\n\n' : ''}${block}\n`
  }
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, text, 'utf8')
}

/**
 * 无模型重置：保留系统头，把其余表面节点替换成一条交接简报消息。
 * @returns {{removed:number, tokens:number}|null}
 */
function resetSurface(ctx, agent, brief, reason) {
  const session = agent.session
  const nodes = [...session.surface.nodes]
  let head = 0
  while (head < nodes.length) {
    const event = session.eventAt(nodes[head])
    if (event && event.type === 'system/message') head += 1
    else break
  }
  if (head >= nodes.length) return null
  const startSeq = nodes[head]
  const endSeq = nodes[nodes.length - 1]
  const shadowedSeqs = nodes.slice(head)
  let tokens = 0
  for (const seq of shadowedSeqs) {
    const event = session.eventAt(seq)
    if (!event) continue
    try {
      tokens += Number(ctx.tokenMeter.estimateMessage(session.deriveEventMessage(event))) || 0
    } catch {
      /* 估算失败不影响重置 */
    }
  }
  const stamp = new Date().toLocaleString('zh-CN', { hour12: false })
  const text = [
    `【上下文已重置 · ${stamp} · ${reason}】`,
    '之前这段对话的历史已经清空，只保留系统提示和下面这份交接简报；简报同时写在工作区的交接单与 AGENTS.md 托管块里。',
    '',
    brief,
    '',
    '后续任何请求都基于上面这份简报继续：先看「待办」，不要重复「已完成」里的事情。',
  ].join('\n')
  session.append('compaction/prune', {
    shadowedRange: { start: startSeq, end: endSeq },
    shadowedSeqs,
    shadowedTokenCount: tokens,
  })
  session.append('user/message', userMessage(text), {
    surfaceOp: { op: 'replace', startSeq, endSeq },
    sourceEventSeqs: shadowedSeqs,
  })
  return { removed: shadowedSeqs.length, tokens }
}

// ── 分块压缩（并自 dsh-force-compact）：一次压缩区间大于模型窗口时的兜底 ──
// 内置压缩会把「除保留尾巴之外的全部历史」一次性交给模型总结；历史超过窗口时，
// 这次总结请求本身就超限，永远压不完。这里按预算分块反复 compactRegion。

const FORCE_DEFAULT_BUDGET = 520000
const FORCE_DEFAULT_TARGET = 700000
const FORCE_KEEP_TAIL = 4
const FORCE_MAX_ROUNDS = 12
const FORCE_MAX_SHRINKS = 8
const FORCE_SUMMARY_RETRIES = 2

const formatNum = (n) => Number(n).toLocaleString('en-US')

function parseForceArgs(raw) {
  const parts = String(raw ?? '').trim().split(/[\s,]+/u).filter(Boolean)
  if (parts.length > 2) return null
  const values = []
  for (const part of parts) {
    const value = Number(part)
    if (!Number.isFinite(value) || value <= 0) return null
    values.push(Math.floor(value))
  }
  return values
}

function isSystemHead(session, seq) {
  try {
    const event = session.eventAt(seq)
    return event !== undefined && event.type === 'system/message'
  } catch {
    return false
  }
}

/** 选出累计价格仍在 budget 内的最后一个表面下标。 */
function planEnd(measurement, nodeCount, budget) {
  const limit = Math.min(measurement.nodes.length, nodeCount) - FORCE_KEEP_TAIL
  let accumulated = 0
  let endIdx = -1
  for (let index = 0; index < limit; index += 1) {
    accumulated += measurement.nodes[index]?.tokens ?? 0
    if (accumulated > budget) break
    endIdx = index
  }
  return { endIdx, accumulated }
}

async function compactChunk(ctx, agent, session, budget, signal) {
  const compaction = ctx.get?.('compaction')
  const meter = ctx.get?.('tokenMeter')
  if (compaction === undefined || meter === undefined) throw new Error('compaction/tokenMeter 服务未挂载')
  const nodes = Array.from(session.surface.nodes)
  const measurement = meter.measure(session)
  const startIdx = nodes.length > 0 && isSystemHead(session, nodes[0]) ? 1 : 0
  let lastError
  let summaryFailures = 0
  for (let attempt = 0; attempt < FORCE_MAX_SHRINKS; attempt += 1) {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('cancelled')
    const passBudget = Math.floor(budget * 0.8 ** attempt)
    const { endIdx, accumulated } = planEnd(measurement, nodes.length, passBudget)
    if (endIdx <= startIdx) break
    try {
      const result = await compaction.compactRegion(nodes[startIdx], nodes[endIdx], agent, signal)
      return { result, tokens: accumulated }
    } catch (error) {
      const code = error && typeof error === 'object' ? String(error.code ?? '') : ''
      if (code === 'busy' || code === 'cancelled' || code === 'persistence'
        || code === 'commit' || code === 'changed') throw error
      if (code === 'summary' && (summaryFailures += 1) >= FORCE_SUMMARY_RETRIES) {
        throw new Error(
          `总结请求本身持续失败（最后一次：${error.message ?? error}）。`
          + `把本会话切到窗口明显大于单次预算（${formatNum(budget)} tokens）的模型后重试。`,
          { cause: error },
        )
      }
      lastError = error
    }
  }
  if (lastError !== undefined) throw lastError
  throw new Error(`在 ${formatNum(budget)} tokens 的单次预算内没有可压的区间`)
}

/**
 * 分块压缩到 target 以内。
 * @returns {Promise<{ok:boolean, before:number, after:number, passes:number, text:string}>}
 */
async function forceCompact(ctx, agent, budget, target, signal) {
  const meter = ctx.get?.('tokenMeter')
  const compaction = ctx.get?.('compaction')
  if (meter === undefined || compaction === undefined) {
    return { ok: false, before: 0, after: 0, passes: 0, text: 'compaction/tokenMeter 服务未挂载' }
  }
  const session = agent.session
  const before = meter.measure(session).surfaceTokens
  let current = before
  const passes = []
  try {
    for (let round = 1; round <= FORCE_MAX_ROUNDS; round += 1) {
      if (signal?.aborted) throw new Error('cancelled')
      try {
        ctx.get?.('toolResultPruner')?.pruneSession(session)
      } catch {
        /* 可选服务，失败不影响压缩 */
      }
      current = meter.measure(session).surfaceTokens
      if (current <= target) break
      passes.push(await compactChunk(ctx, agent, session, budget, signal))
    }
  } catch (error) {
    const after = meter.measure(session).surfaceTokens
    const done = passes.length === 0 ? '没有压成' : `已压 ${passes.length} 轮`
    return {
      ok: false,
      before,
      after,
      passes: passes.length,
      text: `分块压缩停在 ~${formatNum(after)} tokens（${done}）：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const after = meter.measure(session).surfaceTokens
  if (passes.length === 0 && after > target) {
    return {
      ok: false,
      before,
      after,
      passes: 0,
      text: `仍有 ${formatNum(after)} tokens（目标 ${formatNum(target)}）：找不到可压的平衡区间。`,
    }
  }
  return {
    ok: true,
    before,
    after,
    passes: passes.length,
    text: `分块压缩：~${formatNum(before)} → ~${formatNum(after)} tokens，${passes.length} 轮（单轮预算 ${formatNum(budget)}，目标 ${formatNum(target)}）。`,
  }
}

/** 配额快照：由 dsh-providers-hub 的余额快照推导，进程内缓存，brief() 同步可读。 */
const quota = { ok: false, at: 0, provider: '', unit: '', remaining: 0, total: 0, percent: 0 }
const QUOTA_TTL_MS = 30000

function balancePath(cfg) {
  if (typeof cfg.quotaFile === 'string' && cfg.quotaFile.length > 0) return cfg.quotaFile
  return join(homedir(), '.dsh', 'jet-hub', 'cache', 'balance-readings.json')
}

/** 按单位分桶汇总该渠道余额（不跨量纲相加，与 providers-hub 展示口径一致）。 */
function sumPackages(readings, provider, want) {
  const byUnit = new Map()
  for (const [key, entry] of Object.entries(readings)) {
    if (String(key).split(':')[0] !== provider) continue
    const packages = entry?.reading?.value?.packages
    if (!Array.isArray(packages)) continue
    for (const pkg of packages) {
      if (pkg === null || typeof pkg !== 'object' || pkg.active === false) continue
      const unit = String(pkg.unit ?? 'unit')
      if (want !== 'auto' && unit !== want) continue
      const bucket = byUnit.get(unit) ?? { unit, remaining: 0, total: 0 }
      bucket.remaining += Number(pkg.remaining) || 0
      bucket.total += Number(pkg.total) || 0
      byUnit.set(unit, bucket)
    }
  }
  let picked = null
  for (const bucket of byUnit.values()) {
    if (picked === null || bucket.total > picked.total) picked = bucket
  }
  return picked
}

/** 读余额快照；文件缺失或格式不对时静默关闭，不影响别的功能。 */
async function refreshQuota(cfg) {
  quota.provider = String(cfg.quotaProvider ?? '')
  if (!cfg.quotaEnabled || quota.provider.length === 0) {
    quota.ok = false
    return quota
  }
  if (quota.ok && Date.now() - quota.at < QUOTA_TTL_MS) return quota
  let readings
  try {
    const text = await readFile(balancePath(cfg), 'utf8')
    readings = JSON.parse(text)?.readings
  } catch {
    quota.ok = false
    return quota
  }
  if (readings === null || typeof readings !== 'object') {
    quota.ok = false
    return quota
  }
  const picked = sumPackages(readings, quota.provider, String(cfg.quotaUnit ?? 'auto'))
  if (picked === null || !(picked.total > 0)) {
    quota.ok = false
    return quota
  }
  quota.ok = true
  quota.at = Date.now()
  quota.unit = picked.unit
  quota.remaining = picked.remaining
  quota.total = picked.total
  quota.percent = ((picked.total - picked.remaining) / picked.total) * 100
  return quota
}

/** 注入系统提示的一行配额提醒；不到提醒线返回空串。 */
function quotaLine(cfg) {
  if (!quota.ok || !(quota.total > 0)) return ''
  const percent = Math.round(quota.percent)
  const left = Math.round(quota.remaining)
  const total = Math.round(quota.total)
  const floor = Number(cfg.quotaRemainingFloor) || 0
  const atFloor = floor > 0 && quota.remaining <= floor
  if (percent < Number(cfg.quotaWarnPercent ?? 60) && !atFloor) return ''
  if (percent >= Number(cfg.quotaThrottlePercent ?? 90) || atFloor) {
    return `【配额告急】${quota.provider} 剩 ${left}/${total} ${quota.unit}（已用 ${percent}%）。只做最小必要读取：不整文件/整目录扫读，工具输出保持短，能凭交接单回答就别翻文件。`
  }
  return `【配额提醒】${quota.provider} 剩 ${left}/${total} ${quota.unit}（已用 ${percent}%）。优先小范围读取，少贴长日志。`
}

class Doc {
  constructor(file) {
    this.file = file
    this.goal = ''
    this.handoff = ''
    this.notes = []
    this.entries = []
    this.marks = []
    this.loaded = false
    this.dirty = false
    this.queue = Promise.resolve()
    this.config = DEFAULTS
  }

  async load(config) {
    this.config = config
    if (this.loaded) return
    this.loaded = true
    let text = ''
    try {
      text = await readFile(this.file, 'utf8')
    } catch {
      return
    }
    this.parse(text)
    this.notify()
  }

  parse(text) {
    let section = ''
    const handoffLines = []
    for (const raw of text.split('\n')) {
      const line = raw.trimEnd()
      if (line.startsWith('## ')) {
        section = line
        continue
      }
      if (section === GOAL_HEAD) {
        if (line.trim() && !line.startsWith('>')) this.goal = line.trim()
      } else if (section === HANDOFF_HEAD) {
        handoffLines.push(line)
      } else if (section === NOTE_HEAD) {
        if (line.startsWith('- ')) this.notes.push(line.slice(2).trim())
      } else if (section === ENTRY_HEAD) {
        const entry = parseEntry(line)
        if (entry) this.entries.push(entry)
      } else if (section === MARK_HEAD) {
        if (line.startsWith('- ')) this.marks.push(line.slice(2).trim())
      }
    }
    this.handoff = handoffLines.join('\n').trim()
    this.entries = this.entries.slice(-this.config.keepEntries)
    this.marks = this.marks.slice(-20)
  }

  serialize() {
    const lines = [FILE_HEAD, '', '> 插件读写本文件：`## 目标`、`## 要求/决定` 长期保留，',
      `> \`${ENTRY_HEAD.slice(3)}\` 自动记录、只留最近 ${this.config.keepEntries} 条，`,
      `> \`${MARK_HEAD.slice(3)}\` 记录每次压缩上下文的位置。`, '']
    lines.push(GOAL_HEAD, this.goal || '（待补：一句话说明这次要交付什么）', '')
    lines.push(HANDOFF_HEAD, this.handoff || '（暂无；用 context_slim(action="save", text="…") 写一份）', '')
    lines.push(NOTE_HEAD)
    if (this.notes.length === 0) lines.push('（暂无；用 context_slim(action="note") 追加）')
    else for (const note of this.notes) lines.push(`- ${note}`)
    lines.push('')
    lines.push(ENTRY_HEAD)
    if (this.entries.length === 0) lines.push('（暂无）')
    else for (const entry of this.entries) lines.push(formatEntry(entry))
    lines.push('')
    lines.push(MARK_HEAD)
    if (this.marks.length === 0) lines.push('（暂无压缩记录）')
    else for (const mark of this.marks) lines.push(`- ${mark}`)
    lines.push('')
    return lines.join('\n')
  }

  /** 交接单摘要：注入系统提示的那一段，只有这一处受 briefMaxChars 约束。 */
  brief(sid) {
    const recent = this.entries.filter(entry => entry.sid === (sid ?? '').slice(0, 8))
    const shown = (recent.length > 0 ? recent : this.entries).slice(-6)
    const out = [
      `${BRIEF_HEAD} 交接单：${normalizePath(this.file)}`,
      `目标：${this.goal || '（尚未记录）'}`,
    ]
    if (this.handoff) out.push(`交接简报：${clip(this.handoff, Math.floor(this.config.briefMaxChars / 2))}`)
    if (this.notes.length > 0) {
      out.push('要求/决定：')
      for (const note of this.notes.slice(-8)) out.push(`- ${clip(note, Math.floor(this.config.briefMaxChars / 12))}`)
    }
    if (shown.length > 0) {
      out.push('最近进展：')
      for (const entry of shown) out.push(`- [T${entry.turn}] ${clip(entry.text, Math.floor(this.config.briefMaxChars / 10))}`)
    }
    if (this.marks.length > 0) out.push(`压缩过 ${this.marks.length} 次；细节在交接单“压缩点”一节。`)
    const warn = quotaLine(this.config)
    if (warn) out.push(warn)
    out.push(`需要补一句话：context_slim(action="note", text="…")。${BRIEF_TAIL}`)
    const text = out.join('\n')
    return text.length <= this.config.briefMaxChars ? text : `${text.slice(0, this.config.briefMaxChars - 1)}…`
  }

  notify() {
    // 交接单变化无需推送到别处：系统提示每步重新组装，section 直接读 doc。
  }

  save() {
    const text = this.serialize()
    this.dirty = false
    this.queue = this.queue.then(async () => {
      await mkdir(dirname(this.file), { recursive: true })
      const tmp = `${this.file}.tmp`
      await writeFile(tmp, text, 'utf8')
      await rename(tmp, this.file)
    }).catch(() => {})
    return this.queue
  }

  addNote(text) {
    const line = clip(text, 400)
    if (!line) return false
    this.notes.push(line)
    if (this.notes.length > 40) this.notes = this.notes.slice(-40)
    this.dirty = true
    this.save()
    this.notify()
    return true
  }

  setGoal(text) {
    const line = clip(text, 300)
    if (!line) return false
    this.goal = line
    this.dirty = true
    this.save()
    this.notify()
    return true
  }

  /** 模型写的交接简报：整段替换；保存后可作为下一轮的完整上下文。 */
  setHandoff(text) {
    const value = String(text ?? '').trim()
    if (!value) return false
    const cap = Math.max(400, Number(this.config.resetBriefMaxChars) || 6000)
    this.handoff = value.length <= cap ? value : `${value.slice(0, cap - 1)}…`
    this.dirty = true
    this.save()
    this.notify()
    return true
  }

  addEntry(entry) {
    this.entries.push(entry)
    if (this.entries.length > this.config.keepEntries) this.entries = this.entries.slice(-this.config.keepEntries)
    this.save()
    this.notify()
  }

  addMark(mark) {
    this.marks.push(mark)
    if (this.marks.length > 20) this.marks = this.marks.slice(-20)
    this.save()
    this.notify()
  }
}

function formatEntry(entry) {
  return `- [T${entry.turn}] ${entry.time} s:${entry.sid} · ${entry.text}`
}

function parseEntry(line) {
  const match = /^- \[T(\d+)\] (\d\d:\d\d) s:(\w{1,8}) · (.*)$/.exec(line.trim())
  if (!match) return undefined
  return { turn: Number(match[1]), time: match[2], sid: match[3], text: match[4] }
}

function docFor(file, config) {
  const key = normalizePath(file)
  let doc = docs.get(key)
  if (doc === undefined) {
    doc = new Doc(file)
    docs.set(key, doc)
  }
  doc.config = config
  return doc
}

function textOfMessage(message) {
  const blocks = message?.content
  if (!Array.isArray(blocks)) return ''
  const out = []
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') out.push(block.text)
  }
  return out.join('\n')
}

function toolNamesOfData(data) {
  const name = data?.name ?? data?.call?.name
  return typeof name === 'string' ? name : ''
}

/** 从工具参数里粗略抠出文件路径，只为了在进展里留个线索。 */
function pathOfArguments(serialized) {
  if (typeof serialized !== 'string' || serialized.length === 0) return ''
  try {
    const args = JSON.parse(serialized)
    const candidate = args?.path ?? args?.file_path ?? args?.filename ?? args?.target
    return typeof candidate === 'string' ? candidate : ''
  } catch {
    return ''
  }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host 上下文。
 * @param {Record<string, unknown>} [config] - row 配置，缺省取 DEFAULTS。
 */
export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS }
  for (const key of Object.keys(DEFAULTS)) {
    if (config[key] !== undefined && config[key] !== null) cfg[key] = config[key]
  }
  if (!Number.isFinite(cfg.briefMaxChars) || cfg.briefMaxChars < 400) cfg.briefMaxChars = DEFAULTS.briefMaxChars
  if (!Number.isFinite(cfg.compactAtTokens) || cfg.compactAtTokens < 0) cfg.compactAtTokens = DEFAULTS.compactAtTokens

  /** agent → 它与交接单的关系 */
  const agents = new Map()
  /** session id → 当前轮次的草稿 */
  const traces = new Map()

  const rootOf = (agent) => {
    const cwd = agent?.session?.header?.cwd
    return typeof cwd === 'string' && cwd.length > 0 ? cwd : process.cwd()
  }

  const docOfAgent = (agent) => {
    const entry = agents.get(agent)
    if (entry !== undefined) return entry.doc
    const file = join(rootOf(agent), cfg.handoffFile)
    const doc = docFor(file, cfg)
    return doc
  }

  const sidOf = (session) => String(session?.id ?? '').slice(0, 8)

  const attach = (agent) => {
    if (agents.has(agent)) return
    const doc = docOfAgent(agent)
    const session = agent.session
    const state = { agent, session, doc, fiber: undefined, lastCompactAt: 0, pendingReset: false }
    agents.set(agent, state)
    void doc.load(cfg)
    if (cfg.quotaEnabled) void refreshQuota(cfg)
    if (!cfg.enabled) return
    try {
      state.fiber = agent.ctx.inject(['systemPrompt'], (scope) => {
        scope.systemPrompt.section({
          name: 'context:slim',
          order: 900,
          interpolate: false,
          text: () => {
            if (!agents.has(agent)) return ''
            return doc.brief(sidOf(session))
          },
        })
      })
    } catch (error) {
      ctx.logger?.warn?.(`context-slim: prompt section unavailable: ${error?.message ?? error}`)
    }
  }

  const detach = (agent) => {
    const state = agents.get(agent)
    if (state === undefined) return
    agents.delete(agent)
    state.fiber?.dispose?.()
  }

  const flushTurn = (session, turn, reason) => {
    const agent = ctx.agents?.get?.(session.id)
    const state = agent === undefined ? undefined : agents.get(agent)
    if (state === undefined) return
    const trace = traces.get(session.id)
    if (trace === undefined) return
    traces.delete(session.id)
    const tools = trace.tools
    const parts = []
    parts.push(trace.user || `（${reason || '轮次'}，无用户输入）`)
    if (tools.length > 0) {
      const unique = [...new Set(tools)]
      parts.push(`工具 ${tools.length} 次（${unique.slice(0, 6).join('、')}${unique.length > 6 ? '…' : ''}）`)
    }
    if (trace.errors > 0) parts.push(`错误 ${trace.errors}`)
    if (trace.files.length > 0) parts.push(`文件 ${[...trace.files].slice(0, 4).map(f => f.split(/[\\/]/).pop()).join('、')}`)
    state.doc.addEntry({
      turn: Number.isFinite(turn) ? turn : trace.turn,
      time: new Date().toTimeString().slice(0, 5),
      sid: sidOf(session),
      text: clip(parts.join(' · '), cfg.entryMaxChars),
    })
    const finish = () => {
      try {
        maybeCompact(state, session, trace.turn)
        maybeReset(state, trace.turn)
      } catch (error) {
        ctx.logger?.warn?.(`context-reset: compact/reset check: ${error?.message ?? error}`)
      }
    }
    // 先刷新 providers-hub 台账里的累计配额，再决定要不要压缩/重置
    if (cfg.quotaEnabled) void refreshQuota(cfg).then(finish, finish)
    else finish()
  }

  const maybeCompact = (state, session, turn) => {
    if (!cfg.enabled) return
    const compaction = ctx.get?.('compaction')
    const meter = ctx.get?.('tokenMeter')
    if (compaction === undefined || meter === undefined) return
    const now = Date.now()
    if (now - state.lastCompactAt < cfg.compactCooldownMs) return
    let total = 0
    try {
      total = meter.measure(session)?.totalTokens ?? 0
    } catch {
      total = 0
    }
    const byWindow = cfg.compactAtTokens > 0 && total >= cfg.compactAtTokens
    const floor = Number(cfg.quotaRemainingFloor) || 0
    const byQuota = cfg.quotaEnabled && quota.ok
      && (quota.percent >= Number(cfg.quotaCompactPercent ?? 80) || (floor > 0 && quota.remaining <= floor))
    if (!byWindow && !byQuota) return
    state.lastCompactAt = now
    const reason = byQuota
      ? `${quota.provider} 余额剩 ${Math.round(quota.remaining)}/${Math.round(quota.total)} ${quota.unit}（已用 ${Math.round(quota.percent)}%）`
      : `上下文 ${total} tokens`
    // 等到本轮彻底空闲再压，compactNow 在忙碌时会抛 busy
    const timer = setTimeout(() => {
      if (!agents.has(state.agent)) return
      const controller = new AbortController()
      Promise.resolve(compaction.compactNow(state.agent, controller.signal))
        .then(() => {
          state.doc.addMark(`T${turn} 主动压缩（${reason}）`)
        })
        .catch((error) => {
          ctx.logger?.warn?.(`context-slim: compact skipped: ${error?.message ?? error}`)
        })
    }, 400)
    if (typeof timer?.unref === 'function') timer.unref()
  }

  /** 保存过交接简报（pendingReset）就在本轮空闲后整段重置；只写会话事件，不调模型。 */
  const maybeReset = (state, turn) => {
    if (!cfg.resetOnSave || !state.pendingReset) return
    if (!state.doc.handoff) return
    state.pendingReset = false
    const timer = setTimeout(() => {
      if (!agents.has(state.agent)) return
      Promise.resolve(state.agent.runMaintenance(async () => resetSurface(ctx, state.agent, state.doc.handoff, '自动')))
        .then((result) => {
          state.doc.addMark(`T${turn} 重置上下文（清掉 ${result?.removed ?? 0} 条历史，约 ${result?.tokens ?? 0} tokens）`)
        })
        .catch((error) => {
          ctx.logger?.warn?.(`context-reset: reset skipped: ${error?.message ?? error}`)
        })
    }, 400)
    if (typeof timer?.unref === 'function') timer.unref()
  }

  ctx.on('agent/created', ({ agent }) => { attach(agent) })
  ctx.on('agent/disposed', ({ agent }) => { detach(agent) })

  ctx.on('session/event', (session, event) => {
    const type = event?.type
    if (type === 'turn/start') {
      traces.set(session.id, {
        turn: event.data?.turn ?? 0,
        user: '',
        tools: [],
        errors: 0,
        files: new Set(),
      })
      return
    }
    const trace = traces.get(session.id)
    if (trace !== undefined) {
      if (type === 'user/message') {
        const text = textOfMessage(event.data?.message)
        if (text) trace.user = clip(text, 120)
      } else if (type === 'tool/call') {
        const name = toolNamesOfData(event.data)
        if (name) trace.tools.push(name)
        const file = pathOfArguments(event.data?.arguments)
        if (file) trace.files.add(file)
      } else if (type === 'tool/result') {
        if (event.data?.error) trace.errors += 1
      }
    }
    if (type === 'turn/end') {
      flushTurn(session, event.data?.turn, event.data?.reason)
      return
    }
    if (type === 'compaction/summary') {
      const agent = ctx.agents?.get?.(session.id)
      const state = agent === undefined ? undefined : agents.get(agent)
      if (state === undefined) return
      const tokens = event.data?.shadowedTokenCount
      state.doc.addMark(`${new Date().toTimeString().slice(0, 5)} 后端压缩，折叠约 ${Math.round((tokens ?? 0) / 1000)}k tokens`)
    }
  })

  if (cfg.tool) {
    ctx.tools.register({
      name: 'context_slim',
      description: 'Read or edit this workspace handoff file (.dsh-handoff/CONTEXT.md), write a handoff brief and reset the conversation, or compact/measure the current context.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['read', 'note', 'goal', 'save', 'compact', 'force', 'stats'],
            description: 'read: show the handoff brief; note: append a requirement/decision; goal: set the one-line goal; save: store a handoff brief and reset the context at the end of this turn; compact: compact context now; force: chunked compaction with [budget] [target] in text; stats: token + quota usage.',
          },
          text: { type: 'string', description: 'Text for note or goal; for save, the full handoff brief (goal / done / todo / key files / do not).' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' }, text: { type: 'string' }, path: { type: 'string' } },
          required: ['ok', 'text'],
        },
        render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
      },
      async execute(args, exec) {
        const agent = exec.agent
        const action = args?.action
        if (agent === undefined) return { ok: false, text: 'context_slim: no agent in this execution context' }
        const state = agents.get(agent)
        const doc = state?.doc ?? docOfAgent(agent)
        await doc.load(cfg)
        if (action === 'note') {
          const ok = doc.addNote(args?.text)
          return { ok, text: ok ? `已记下：${clip(args.text, 120)}` : 'note 需要非空 text', path: normalizePath(doc.file) }
        }
        if (action === 'goal') {
          const ok = doc.setGoal(args?.text)
          return { ok, text: ok ? `目标已更新：${clip(args.text, 120)}` : 'goal 需要非空 text', path: normalizePath(doc.file) }
        }
        if (action === 'save') {
          const text = String(args?.text ?? '').trim()
          if (!text) return { ok: false, text: 'save 需要非空 text：把目标、已完成、待办、关键信息写成一份交接简报' }
          const saved = doc.setHandoff(text)
          if (!saved) return { ok: false, text: 'save 需要非空 text' }
          let agentsFile = ''
          if (cfg.writeAgentsFile && cfg.agentsFile) {
            const file = join(rootOf(agent), cfg.agentsFile)
            try {
              await writeAgentsBlock(file, doc.handoff)
              agentsFile = normalizePath(file)
            } catch (error) {
              ctx.logger?.warn?.(`context-reset: 写 ${cfg.agentsFile} 失败：${error?.message ?? error}`)
            }
          }
          const agentState = agents.get(agent)
          if (agentState !== undefined) agentState.pendingReset = true
          const tail = agentsFile ? `，并写入 ${agentsFile} 的托管块` : ''
          return {
            ok: true,
            text: `已保存交接简报（${doc.handoff.length} 字符）${tail}。本轮结束、agent 空闲后会把上下文整段替换成这份简报。现在可以正常收尾本轮。`,
            path: normalizePath(doc.file),
          }
        }
        if (action === 'force') {
          const raw = String(args?.text ?? '').trim()
          const parsed = raw.length === 0 ? [] : parseForceArgs(raw)
          if (parsed === null) {
            return { ok: false, text: 'force 的 text 只接受「单轮预算 目标」两个数字，例如 "520000 700000"' }
          }
          const budget = parsed[0] ?? (Number(cfg.forceBudget) > 0 ? Math.floor(Number(cfg.forceBudget)) : FORCE_DEFAULT_BUDGET)
          const target = parsed[1] ?? (Number(cfg.forceTarget) > 0 ? Math.floor(Number(cfg.forceTarget)) : FORCE_DEFAULT_TARGET)
          const result = await forceCompact(ctx, agent, budget, target, exec.signal)
          if (result.ok) doc.addMark(`${new Date().toTimeString().slice(0, 5)} 分块压缩（~${formatNum(result.before)} → ~${formatNum(result.after)}）`)
          return { ok: result.ok, text: result.text, path: normalizePath(doc.file) }
        }
        if (action === 'compact') {
          const compaction = ctx.get?.('compaction')
          if (compaction === undefined) return { ok: false, text: 'context_slim: compaction service is not mounted' }
          try {
            await compaction.compactNow(agent, exec.signal)
            return { ok: true, text: '已压缩当前上下文', path: normalizePath(doc.file) }
          } catch (error) {
            return { ok: false, text: `压缩未执行：${error?.message ?? error}` }
          }
        }
        if (action === 'stats') {
          const meter = ctx.get?.('tokenMeter')
          let total = 0
          try {
            total = meter?.measure?.(agent.session)?.totalTokens ?? 0
          } catch {
            total = 0
          }
          const files = [...docs.keys()]
          const q = quota.ok
            ? `；${quota.provider} 余额 ${Math.round(quota.remaining)}/${Math.round(quota.total)} ${quota.unit}（已用 ${Math.round(quota.percent)}%）`
            : ''
          return { ok: true, text: `当前上下文约 ${total} tokens；早压缩阈值 ${cfg.compactAtTokens}${q}；交接单 ${files.length} 份`, path: normalizePath(doc.file) }
        }
        const brief = doc.brief(sidOf(agent.session))
        return { ok: true, text: brief, path: normalizePath(doc.file) }
      },
    })
  }

  ctx.commands.register({
    definitionId: 'context-reset',
    name: 'handoff',
    description: '写交接简报并重置上下文（/handoff [补充要求]）',
    handler: async (invocation) => {
      const agent = invocation.agent
      const doc = docOfAgent(agent)
      await doc.load(cfg)
      const note = String(invocation.rawInput ?? '').trim()
      if (doc.handoff) {
        try {
          const result = await agent.runMaintenance(async () => resetSurface(ctx, agent, doc.handoff, '手动 /handoff'))
          if (!result) return { kind: 'error', text: '没有可重置的历史。' }
          doc.addMark(`${new Date().toTimeString().slice(0, 5)} 手动重置（清掉 ${result.removed} 条历史）`)
          return {
            kind: 'success',
            text: `已用最近一份交接简报重置上下文：清掉 ${result.removed} 条历史（约 ${result.tokens} tokens）。`,
          }
        } catch (error) {
          return { kind: 'error', text: `重置失败：${error?.message ?? error}` }
        }
      }
      try {
        const agentState = agents.get(agent)
        if (agentState !== undefined) agentState.pendingReset = true
        agent.followup(userMessage(note ? `${ASK_TEXT}\n\n补充要求：${note}` : ASK_TEXT))
        return { kind: 'success', text: '已请模型写交接简报；这一轮结束后自动重置上下文。' }
      } catch (error) {
        return { kind: 'error', text: `无法唤醒模型：${error?.message ?? error}` }
      }
    },
  })

  ctx.commands.register({
    definitionId: 'context-reset/force-compact',
    name: 'force-compact',
    description: '分块压缩历史（一次性压缩区间大于模型窗口时用）：/force-compact [单轮预算] [目标]',
    handler: async (invocation) => {
      const args = parseForceArgs(invocation.rawInput)
      if (args === null) {
        return {
          kind: 'error',
          text: `用法：/force-compact [单轮预算] [目标]，例如 /force-compact ${FORCE_DEFAULT_BUDGET} ${FORCE_DEFAULT_TARGET}`,
        }
      }
      const budget = args[0] ?? (Number(cfg.forceBudget) > 0 ? Math.floor(Number(cfg.forceBudget)) : FORCE_DEFAULT_BUDGET)
      const target = args[1] ?? (Number(cfg.forceTarget) > 0 ? Math.floor(Number(cfg.forceTarget)) : FORCE_DEFAULT_TARGET)
      if (target <= budget / 2) {
        return {
          kind: 'error',
          text: `目标 ${formatNum(target)} 必须明显高于单轮预算 ${formatNum(budget)}。`,
        }
      }
      const result = await forceCompact(ctx, invocation.agent, budget, target, invocation.signal)
      try {
        const doc = docOfAgent(invocation.agent)
        await doc.load(cfg)
        doc.addMark(`${new Date().toTimeString().slice(0, 5)} 分块压缩（~${formatNum(result.before)} → ~${formatNum(result.after)}）`)
      } catch {
        /* 交接单写失败不影响压缩结果 */
      }
      return { kind: result.ok ? 'success' : 'error', text: result.text }
    },
  })

  for (const agent of ctx.agents?.list?.() ?? []) attach(agent)

  ctx.effect(() => () => {
    for (const agent of [...agents.keys()]) detach(agent)
    agents.clear()
    traces.clear()
  }, 'context-slim: agent state')
}

// 只保留具名导出 apply + inject：cordis 读的是模块级静态 inject，
// 再挂一个 `export default apply` 会让加载器只认默认导出、把 inject 丢掉。