# nuoyis/dsh-context-reset · 上下文重置

作者：nuoyis ｜ npm 包名：`@nuoyis/dsh-context-reset`

DSH 长会话的统一上下文管理：**交接单 + 早压缩 + 分块压缩 + 配额看门狗 + 无模型重置**，五件事一个插件。
它合并了早期的 `dsh-context-reset@0.2`（交接简报 + 整段重置）、`@local/context-slim@1.1`
（交接单注入 + 早压缩 + providers-hub 配额）与 `dsh-force-compact@0.1`（分块压缩），
不再需要同时装三个。

## What it does (English)

One bundle for five long-session problems:

1. **Handoff doc** — `.dsh-handoff/CONTEXT.md` per workspace keeps the goal,
   requirements/decisions, per-turn progress and compaction marks, injected as
   the last system-prompt section (bounded, 1800 chars by default).
2. **Early compaction** — measured with the token meter on every turn end; past
   `compactAtTokens` it calls the compaction service on purpose, instead of
   waiting for the backend to fold at several hundred thousand tokens.
3. **Chunked compaction** — `/force-compact [budget] [target]` walks the surface
   in bounded passes when one summary request would itself exceed the window.
4. **Quota watchdog** — reads `dsh-providers-hub` balance snapshots and warns /
   compacts / throttles as the channel's remaining allowance drops.
5. **Reset** — the model stores a handoff brief; on turn end, when the agent is
   idle, every non-system node of the session surface is replaced with that
   brief. The reset writes events only — no model call, no tokens spent.

```
dsh plugin add @nuoyis/dsh-context-reset
```

MIT © nuoyis

## 装法

已在本机 profile `desktop` 安装。换机器：

```
dsh plugin add @nuoyis/dsh-context-reset
```

从本地 tgz 装（离线）：

```
dsh plugin add  <tgz 的绝对路径>
```

注意：**从目录安装会变成符号链接**，插件按真实路径解析不到 `@deepseek-ai/*`；
npm 或 tarball 安装才是 profile `node_modules` 下的真实目录。

## 工具与命令

`context_slim` 一个工具，按 action 分工：

| action | 作用 |
|---|---|
| `read` | 读当前工作区的交接单摘要 |
| `note` | 追加一条要求/决定（长期保留） |
| `goal` | 设置一句话目标 |
| `save` | **写交接简报**（参数 `text`），同时写进项目 `AGENTS.md` 托管块；本轮结束自动重置 |
| `compact` | 立刻压一次上下文 |
| `force` | 分块压缩；`text` 写 `"单轮预算 目标"`（如 `"520000 700000"`），省略用配置默认 |
| `stats` | 当前上下文 tokens、早压缩阈值、渠道配额余额 |

命令两个：`/handoff [补充要求]`（有简报就立刻重置，没有就先请模型写）与
`/force-compact [单轮预算] [目标]`（分块压缩，见下文）。

保存简报后不必再做什么，正常收尾本轮即可；agent 空闲时会自动整段替换。

## 配置

写进 profile 的 `cordis.patch.yml`（本插件不带设置面板 schema）：

```yaml
- id: context-reset
  name: '@nuoyis/dsh-context-reset'
  config:
    handoffFile: .dsh-handoff/CONTEXT.md
    briefMaxChars: 1800
    compactAtTokens: 180000     # 早压缩阈值；0 = 关闭
    resetOnSave: true           # save 后是否自动整段重置
    resetBriefMaxChars: 6000
    agentsFile: AGENTS.md
    writeAgentsFile: true
    quotaEnabled: true
    quotaProvider: codearts     # dsh-providers-hub 的渠道 id（华为云）
    quotaUnit: auto             # 或显式 credit / token
    quotaRemainingFloor: 0      # 绝对下限，单位同 quotaUnit
    quotaWarnPercent: 60
    quotaCompactPercent: 80
    quotaThrottlePercent: 90
```

`AGENTS.md` 里的托管块只替换块内内容，块外不动：

```markdown
<!-- dsh-context:begin -->
（交接简报正文）
<!-- dsh-context:end -->
```

## 重置到底动了什么

- 记一条 `compaction/prune`（审计与统计用，不改变可见表面）；
- 追加一条 `user/message`，`surfaceOp: {op:'replace', startSeq, endSeq}`，
  `sourceEventSeqs` 列出被替换的全部事件。

原始事件仍在会话日志里（可回查、可审计），只是不再进入模型请求；
系统提示（surface 第一个节点）永远保留。重置后新一轮请求从几百个 token 起步。

## 配额看门狗

数据来自 `dsh-providers-hub` 自己落盘的余额快照：
`~/.dsh/jet-hub/cache/balance-readings.json`。插件按渠道汇总各账号、**不跨量纲相加**
（积分是积分、token 是 token），然后分级：

| 档位 | 默认 | 动作 |
|---|---|---|
| 提醒 | 已用 ≥ 60% | 交接单里多一行「配额提醒」，提示小范围读取 |
| 压缩 | 已用 ≥ 80% | 主动 `compactNow` |
| 硬限制 | 已用 ≥ 90% 或低于 `quotaRemainingFloor` | 「配额告急」措辞：不整文件/整目录扫读，工具输出保持短 |

华为云 CodeArts 在 providers-hub 里是**积分**（credit），不是 token；要按绝对额度
卡线就设 `quotaUnit: credit` + `quotaRemainingFloor: <积分数>`。若某渠道确实按 token
计余额，写 `quotaUnit: token` + `quotaRemainingFloor: 1000000` 就是「剩 1M token 就压缩」。

## 分块压缩（合并自 dsh-force-compact）

内置压缩会把「除保留尾巴之外的全部历史」一次性交给模型总结；历史超过模型窗口时，
这次总结请求本身就超限，于是永远压不完。分块压缩按预算一段段压：

```
/force-compact                  # 用配置默认：单轮 520k，目标 700k
/force-compact 300000 400000    # 单轮预算 300k，压到 400k 以内
```

- 每轮先做一次无模型的工具结果裁剪（toolResultPruner），再选一段平衡区间
  `compactRegion`；边界不平衡就按 0.8 递减重试；
- 最多 12 轮、单轮最多 8 次收缩；连续 2 次总结失败会明确提示「换个窗口更大的模型」；
- 保留最近 4 个表面节点不动（KEEP_TAIL），所以压不到「只剩摘要」那么极端。

工具里也能触发：`context_slim(action="force", text="520000 700000")`。

## 什么时候不该用

- 同一轮里还在做一件事、上下文全是当前正在用的内容 → 重置会让你重新读文件，反而更贵；
- 需要模型记住对话里的语气与临时约定 → 它们不会进简报，重置即丢失。
  所以简报要写清「不要做」和关键约束。

## 已知限制

- 没有简报（`save`）或压力未达阈值时不会重置，绝不盲目清空。
- 配额数据依赖 providers-hub 的缓存文件；它不在或格式变了就静默跳过配额判断。
- 依赖 `tokenMeter.contextPressure` / `compaction` 服务；两者缺席时只保留交接单与工具。