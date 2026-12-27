# 上下文分析器插件 · 设计

## 为什么

和 AI 聊得越多，越难说清「这一轮到底往模型里发了多少东西、都来自哪」。除了对话本身，系统提示词、工具定义、
技能简介、记忆注入、AGENTS.md 每轮都会带上，工具输出还常常是最肥的一块。这个插件在 Kettu 里给当前会话做一份
**上下文账单**：先看数字，再看着调整自己的配置（技能、MCP、AGENTS.md、记忆注入）。

它只做观测，不是代理、不改配置、不提示词注入。方案讨论时定下的边界是：只做「上下文账单」（原方案一），把原方案二里
「每轮固定开销明细」并入作为固定开销卡片的展开内容；不做调整前后对比、不做省 token 估算；固定开销先只适配 pi，
其他 harness 以后逐个加适配器。

## 界面

一个视图：`bill`（`kind: page`，`pane: true`），会话侧边栏窄面板，标题沿用插件名「上下文分析器」。
`0.2.0` 计划再加一个 `page: true` 的完整页面视图，复用同一份 `billData()`。

页面顶部只有口径按钮 **费用 / 窗口占用**（默认费用），状态提示按需出现在按钮下面；
**上面展开看结论，所有明细折叠统一放在最下面**。

**费用口径（Token 用量，可跨轮相加）**

1. 标题 `上下文账单`（一级标题带图标；模型 / 模型窗口放在视图顶栏 `scope`，正文不重复）
2. `最新一轮`：一张 `list` 的 3 行（输入 · 缓存命中 / 输入 · 缓存未命中 / 输出；行内含占比细条、
   `占全部 X%` 副行与末尾 token 数，占比分母为三类之和）+
   合计一句（总量、输入、请求数、命中率）；多次请求时说明合计可能大于窗口占用
3. `会话汇总`：同样一张 `list` 的 3 行相加 + 合计一句（轮数、请求数、命中率）
4. 两个折叠（`disclosure`，`open: false`，顺序固定）：
   - `每轮 Token 用量走势`：最近 30 轮三类堆叠柱状图 `chart`（stacked-bar，`size: 'small'`，不重复标题）
   - `历史轮次 Token 用量明细`：默认最近 5 轮只读表格（轮次与请求数 / 命中 / 未命中 / 输出）；
     更早的轮次放进二层折叠「展开全部 N 轮」
5. 一行短脚注（三类实测相加，换算系数）

**窗口占用口径（每轮快照，不可跨轮相加）**

1. 标题（模型 / 窗口放 `scope`）
2. `最新一轮` 两个 `stats`：窗口占用（实测或 `≈` 估算）、占模型窗口 %
3. 一张五行 `list`：固定开销（带「实测」徽标）/ 历史对话 / 工具输出 / 本轮消息 / 未知（带「估算」徽标）；
   每行有占比细条、`占窗口 X%` 副行与末尾 token 数
4. 提示 `notice`（最多 3 条）：还没有用量记录、只适配 pi、固定开销占历史某轮窗口比例等
5. 四个折叠（全部 `open: false`，顺序固定，带图标）：
   - `每轮窗口占用走势`：最近 30 轮五类堆叠柱状图（`size: 'small'`）
   - `历史轮次窗口占用`：默认最近 5 轮（轮次与请求数 / 峰值 / 占模型窗口），更早的放二层折叠
   - `工具输出排行`：一张 `list`，最多 5 类（标题 / 占比细条 / token 数；副行写占比、调用次数与最大一次 token）；其余合并成「其余 N 类」
   - `固定开销明细`：一张 `list` 卡片列六项来源逐项估算 + 合计行；说明文字含残差口径与完整换算口径
6. 一行短脚注

**标注**：固定开销标「每轮一样」；工具输出排行标「整个会话」；走势图与历史轮次折叠各自标轮数。

### 口径切换

状态存在插件自己的 `storage`：`ui:<sessionId>` = `{ ledger: 'fee' | 'window' }`（默认 `fee`）。
口径按钮走 `view.action`（`ledger-fee` / `ledger-window`），写 storage 后返回 `undefined`，Kettu 自动重读 `view.data`；
不换视图、不导航。没有范围选择与轮次点选，历史轮次表都是只读折叠。

## 数据与接口

权限：`sessions.summary`、`sessions.content`、`usage.read`、`files.read`、`files.anywhere`、`projects.paths`；
事件：`session.turnEnded`。无设置项、无网络请求。

### 真实值：每轮结束事件 → 插件 storage

`session.turnEnded` 带 `session`、`outcome`、`durationMs` 与（有 `usage.read` 时）`TurnUsageSummary`。
插件把它写进 `storage` 的 `usage:<sessionId>`：

```json
{
  "v": 1,
  "turns": [
    {
      "n": 12, "at": 1798000000000, "model": "deepseek-v4.1-flash",
      "outcome": "completed", "durationMs": 12000,
      "requestCount": 3, "peakContextTokens": 78123,
      "inputTokens": 5000, "outputTokens": 1200, "reasoningTokens": 300,
      "cacheReadTokens": 60000, "cacheWriteTokens": 0, "estUsd": 0.02
    }
  ]
}
```

- `n` 用 `sessions.read({ id, limit: 1 })` 的最新轮次号（失败时退回本地最后一条 + 1），按 `n` 去重覆盖。
- 每个会话保留最近 300 轮（`USAGE_KEEP_TURNS`），存储值控制在 1MB 上限内。
- 写完调用 `views.refresh({ view: 'bill' })`，面板开着时自动刷新。
- `peakContextTokens` 的官方解释：该轮 `requestCount` 次请求里最大的输入 token（缓存输入也算），也就是这一轮峰值上下文。

**边界**：Kettu 插件 API 没有查询历史每轮用量的接口（`usage.buckets.list` 只按 15 分钟/模型/项目聚合，对不到会话和轮次）。
所以只能记录插件装好之后结束的轮次；老会话没有真实数字，页面会明确提示并改用估算。

### 估算：文本与工具输出

| 对象 | 口径 |
| --- | --- |
| 中文 / 全角字符（CJK 字与标点） | 1 字 ≈ **0.65 token**（约 1.54 字 ≈ 1 token） |
| 英文 / 数字 / 符号 | **3.8 字符 ≈ 1 token** |
| 混合文本 | 分别在 `estimateTokens()` 里计数后相加，向上取整 |
| 工具输出 | Kettu 只给 `outputChars`，统一 **3.8 字符 ≈ 1 token** |
| 消息 | `sessions.read` 的 `user` / `assistant` 文本走 `estimateTokens()` |

**换算口径三处保持一致**：`sh.kettu/main.js` 顶部常量 `ZH_TOKENS_PER_CHAR = 0.65`、`EN_CHARS_PER_TOKEN = 3.8`、
`TOOL_CHARS_PER_TOKEN = 3.8`；本文件这一节；页面脚注。

估算误差标注为「约 ±10%」。工具输出因为拿不到全文（只保留字符数，`sessions.read` 时 `toolOutput: 1`），无法按中英文分别算。

**Token 数字显示**（`fmtTokens()`，页面所有 Token 数值统一用它；调用次数等非 Token 仍用 `fmtInt()`）：

| 范围 | 写法 |
| --- | --- |
| < 10,000 | 实际数字，千分位（`5,000`） |
| 10,000 ≤ n < 1,000,000 | 万，保留 2 位小数（`4.20万`） |
| 1,000,000 ≤ n < 100,000,000 | 百万，保留 2 位小数（`1.25百万`） |
| ≥ 100,000,000 | 亿，保留 2 位小数（`1.23亿`） |

### 读取会话轮次

`readSessionTurns(sessionId)`：

- `sessions.read({ id, limit: 20, tools: true, toolOutput: 1 })`，用 `before: moreBefore` 往前翻，最多 20 页
  （`MAX_TURN_PAGES`），约 400 轮；更多时标 `truncated`，页面提示「只读了最近约 N 轮」并提醒固定开销反推可能偏高。
- 按轮次号去重、升序。工具调用保留 `title`、`kind`、`status`、`outputChars`。

### 模型窗口

Kettu 插件 API 没有窗口大小字段（只有插件自己注册模型提供方时能报 `contextWindow`）。`~/.pi/agent/models-store.json`
又被 Kettu 的受保护路径挡住（settings 文件名，`files.anywhere` 也读不到），pi 适配器改读 pi-ai 内置模型数据：

- 先读 `~/.pi/agent/install/current-version`（读不到就列 `~/.pi/agent/install/releases` 取最新版本目录），再列
  `~/.pi/agent/install/releases/<版本>/node_modules/@earendil-works/pi-ai/dist/providers/data/*.json`。
- 每个 provider JSON 形状是 `{ <api>: { "chat:<id>": { id, contextWindow, ... } } }`（也兼容 `{ providers: {...} }` 与
  `models` 数组/对象）；递归找 `id` 匹配的模型对象，取 `contextWindow`（或 `limit.context`）。本机
  `opencode-go/deepseek-v4.1-flash` 在 `opencode-go.json` 里是 1,000,000。
- 模型 id 优先用 `session.model`（如 `opencode-go/deepseek-v4.1-flash`）的 provider 前缀选 `<provider>.json`；
  没有 provider 前缀或该文件没有命中时再逐个试其它 JSON 文件。`session.model` 为空时退回最近一条用量记录的 `model`
  （不带前缀，走逐个文件）。
- 读模型数据文件、当前版本号与结果都做内存缓存（5 分钟，`GLOBAL_CACHE_TTL`）；文件缺失或模型不在数据里返回 `null`：
  百分比显示 `—`，并注明「未找到模型窗口」。
- 不维护手工表，不设设置项。自定义模型（在 `models.json` / `models-store.json` 里）插件读不到，会显示未找到。

### 固定开销：pi 会话首请求实测 + 配置扫描分项

**合计（首选：pi 会话日志首请求）** `estimateFixedFromPiSession(session, turns)`：

1. 由 `session.projectPath` 得到 pi 的会话目录：`~/.pi/agent/sessions/-<路径按 / \ : 换成 - 后的 slug>--`
   （如 `/Users/m/CNB/x` → `~/.pi/agent/sessions/--Users-m-CNB-x--`）。
2. 列出目录里的 `.jsonl`，按文件名时间戳（`2026-12-26T16-10-56-590Z_<uuid>.jsonl`）与 `session.createdAt` 的接近程度排序，
   最多试前 8 个；每个读前 512KB（`files.read` 分块）解析 JSON 行。
3. 解析首条 `message.role === 'user'` 的文本与第一个带 `usage` 的 `assistant` 消息：
   `firstInput = usage.input + usage.cacheRead + usage.cacheWrite`（第一个请求的实际输入）。
4. 用标题（文件里 `session_info.name`，改名后会追加）或首条用户文字（前 80 / 后 60 个非空白字符）确认是当前会话。
5. `固定开销 = firstInput − estimateTokens(首条用户消息文本)`；结果缓存 5 分钟（`piLogFixedCache`，按会话 id）。
   首条用户消息包含 Kettu 注入的 `<kettu-guide>` 等文本，正好也是实际请求里带的内容；只取这两个数字，不显示、不入 storage。

**合计（回落：原观测轮次反推）** `measureFixed(turns, usage)`：只有找不到 pi 会话日志时才用：

1. 取「最早一个 `requestCount === 1` 的轮次」——单请求轮次没有工具循环，请求输入 ≈ 固定开销 + 之前历史 + 本轮用户消息。
   `固定开销 = peakContextTokens − estimateHistoryBefore(该轮) − estimateTokens(该轮 user)`。
2. 没有单请求轮次就取最早一轮，同时减去该轮全部内容（user + assistant + 工具输出），标 `clean: false`（近似）。
3. 结果为负时夹到 0 并提示（可能是历史估算偏高或该轮被压缩过）。
4. 仅当该轮的内容能在已读轮次里找到时才用；否则跳过该候选。
5. 卸装前老会话没有用量记录、也没有 pi 日志 → `fixedMeasured = null`。

> `sessions.read` 的历史只含每轮最终 user / assistant 文本与工具调用标题、输出字符数，不含中间 assistant 推理与隐藏注入；
> 历史越长，反推法越偏高（实测：会话中途装插件的会话会从约 45k 虚高到 116k–472k）。
> 所以首选 pi 会话日志的首请求，它不受插件安装时间影响；本机 4 个 pi 会话实测约 44,862–45,593 token。

**逐项（配置扫描估算，pi 适配器）**：

| 项 | 估算方式 | 位置 |
| --- | --- | --- |
| 系统提示词 + 内置工具定义 | **残差** = 实测合计 − 其余分项（没有实测时显示 `—`）；实测合计优先取 pi 会话首请求输入 − 首条用户消息，退回观测轮次反推时标近似；含未扫描到的工具 schema、Kettu MCP 工具定义与其他注入 | pi 内置 |
| MCP 工具定义 | 只读项目 `.pi/mcp.json` 的 `mcpServers` 个数；全局 `~/.pi/agent/mcp.json` 在 Kettu 受保护路径里读不到。无法读工具 schema，记 `—` 并计入残差 | `mcp.json` |
| 技能简介 | 扫描技能目录的 `SKILL.md` frontmatter，按名字去重（先到先得）、跳过 `disable-model-invocation: true`，按 pi 的 `<skill><name/><description/><location/></skill>` 模板合并估算 token | `~/.pi/agent/skills` 等 |
| 记忆注入 | 读 `~/.pi/agent/hermes-memory-config.json`：`policy-only` 记 0（策略块并入残差）；`legacy-inject` 按 `MEMORY.md` + `USER.md` 全文估算 | `pi-hermes-memory/` |
| 全局 AGENTS.md | 在 `~/.pi/agent` 下按 `AGENTS.override.md`、`AGENTS.md`、`AGENTS.MD`、`CLAUDE.md`、`CLAUDE.MD` 取第一个存在的文件，全文估算 | `~/.pi/agent/` |
| 项目 AGENTS.md | 从项目路径往上走到用户主目录（最多 12 级；`projectKey` 为空的 scratch 会话跳过），每个目录按同样顺序取第一个存在的文件，全部相加 | 项目目录及上级 |

技能目录来源：`~/.pi/agent/skills`、`~/.agents/skills`、`~/.skills-manager/skills`（本机前两者是指向它的软链接，
文件接口不跟软链接时的兜底）、`~/.pi/agent/pi-hermes-memory/skills`、`~/.pi/agent/npm/package.json` 的 `dependencies`
里各 npm 包的 `skills/`（不读被保护的 `settings.json`）、项目 `.pi/skills` 与 `.agents/skills`。每个目录只列一级
（不递归：技能树有几千个附带文件），先按技能文件夹名去重再读；按 `<技能名>/SKILL.md` 读前 8KB，按
`<skill><name/><description/><location/></skill>` 模板合并估算。所有可选文件先 `files.stat` 查存在再 `files.read`，
避免缺失文件在 Kettu 日志里刷错误。

Kettu 受保护路径（读不到，插件不尝试）：`~/.pi/agent/` 下文件名属于 settings 的（`models-store.json`、`settings.json`、
`mcp.json` 等，`models.json` 也在内）；Kettu 自己的数据目录（含 scratch 会话目录，所以 `projectKey` 为空的 scratch 会话不扫项目，
项目 AGENTS 向上只走到用户主目录为止）。`~/.pi/agent/sessions/` 下的 `.jsonl` 不在受保护文件名里，可读；只读当前会话对应目录
前 8 个候选文件的开头，用于固定开销首请求匹配，不展示不保存。

固定开销扫描结果在内存里缓存 5 分钟（`FIXED_CACHE_TTL`，按项目路径 + projectKey）；技能与模型目录另外用 5 分钟全局缓存。

### 窗口五类构成（不按比例放大）

原始估算：`固定开销`（实测值或扫描和）、`历史对话`（之前所有轮次的 user + assistant + 工具输出）、
`工具输出`（焦点轮次的 `outputChars / 3.8`）、`本轮消息`（焦点轮次 `user`）。

- 有真实总量时：四项原始估算直接显示，**不按比例缩放**；第五类 `未知 = peakContextTokens − 已知四项之和`。
- 没有真实总量时：已知项直接相加作为估算总量（数字与占比标 `≈`），`未知 = 0`；占模型窗口的百分比前加 `≈`。
- 固定开销 ≥ 总量等估算偏差出现时，`未知` 夹到 0，确保五类之和最小不低于 0；页面不伪造分项数字。

### 工具排行

- 遍历所有已读轮次的 `tools`，跳过 `pending` / `in_progress`。
- 归类 `toolLabelOf(tool)`：`execute` → `bash（执行命令）`；`read` → `read（读文件）`；`edit` → `edit / write（改文件）`；
  `search` → `grep / find / ls（检索）`；其余 `other` 若标题就是工具名（`/^[A-Za-z][\w.-]*$/`）直接用；
  `MCP ... server / tool` 形式还原为 `mcp__server__tool`；`Subagent...` / `Wait for...` 合并为 `subagent`；其他归「其他工具」。
- 每类累计调用次数、`outputChars` 之和、`ceil(chars / 3.8)`、占全部工具输出比例、最大一次输出 token 与标题。
  最多列 5 类，其余合并成「其余 N 类」；列表行副行写「占 X% · N 次调用 · 最大一次 X token」（标题不同再附标题）。

### 走势图与历史轮次表

- 费用走势：最近 30 个有用量记录的轮次，x 标签「第N轮」；三类 `series` 堆叠，y 为每轮三类之和。
- 窗口走势：最近 30 个能定位到轮次记录的轮次，五类 `series` 堆叠（固定开销 / 历史对话 / 工具输出 / 本轮消息 / 未知）。
  不画模型窗口线（1,000,000 的线会压平曲线）。
- 历史轮次表：新到旧，默认只列最近 5 轮；全部轮次放在二层折叠「展开全部 N 轮」；只读，无行动作。
- `detectDrops()` 纯函数仍保留在脚本与单测里，但页面不再展示疑似压缩/回落（Kettu 没有压缩事件，且两本账里不需要这条推断）。

### 错误与空状态

| 情况 | 显示 |
| --- | --- |
| 不在会话侧边栏打开（无 `context.session`） | 空状态「在会话侧边栏里打开」 |
| `sessions.read` 失败 | 提示「读不到会话记录」+ 错误文本（截 300 字）+ 底部「重试」按钮（`view.action: retry`） |
| 会话还没有任何轮次（窗口口径） | 空状态「这个会话还没有对话」 |
| 没有任何用量记录 | 费用口径：`notice` 黄色「还没有用量记录」；窗口口径：同样提示，总量标估算、窗口百分比带 `≈`、走势与历史表换成文字、固定开销系统项显示 `—` |
| 非 pi 会话（窗口口径） | `notice` 蓝色「只适配了 pi 会话」，不给模型窗口、不给固定开销明细；费用口径照常显示用量 |
| 固定开销反推出负数 | `notice` 黄色「固定开销反推偏低」，按 0 处理 |
| 会话轮次超过读取上限 | `notice` 蓝色「会话记录很长」 |
| 读取正常 | 不显示 `notice` |

## 平台约束（这些选择背后的原因）

- 脚本沙盒里只有全局 `kettu`：不能直接跑命令、读环境变量；读文件只能走 `files.read` / `files.list`，
  绝对路径需要 `files.anywhere`，所以权限里直接申请它（用户拍板不设「手动选目录」设置）。
- 单次调用/回调有超时，`view.data` 约 30 秒：文件读取与技能扫描全部做 5 分钟内存缓存；轮次最多翻 20 页。
- 插件动作只能返回提示、报错或打开自己的视图；口径切换用 `storage` 状态 + `views.refresh` 实现，不导航。
- Kettu 插件 API 不暴露发给模型的完整 prompt 与工具 schema；固定开销只能配置扫描 + 实测残差。
- 会话事件里只给工具调用的 `kind` 与 `title`；没有原始工具名字段。
- 页面使用 Kettu 自带的 `page` 块（`heading` / `buttons` / `stats` / `list` / `table` / `disclosure` / `chart` / `notice`），
  窄面板下由 Kettu 自己做响应式，不写自定义 HTML。

## 实现

- `plugin.json`：权限 `sessions.summary`、`sessions.content`、`usage.read`、`files.read`、`files.anywhere`、
  `projects.paths`；事件 `session.turnEnded`；一个 `page` 视图 `bill`（`pane: true`）；无设置项；最低 Kettu `>=0.1.109`。
- `sh.kettu/main.js`：上半纯函数（换算、模型目录、frontmatter、固定开销反推、回落检测、工具归类与聚合）；
  下半文件读取、固定开销扫描、会话读取、事件记录与 `view.data` / `view.action` 接线。
- `test/main.test.mjs`：假 `kettu` 直接 `require` 脚本；29 条测试覆盖纯函数、事件写入、两本账视图数据（费用最新一轮/汇总/
  两个折叠、窗口最新一轮五类构成/四个折叠）、口径切换动作、空状态与错误、技能扫描、模型窗口缺失、pi 会话日志固定开销、
  不读受保护路径、工具排行 Top 5、二层轮次折叠、截断等。
- `.kettu/listing.json`：Marketplace 发布用的英文兜底名称/简介、中文 locale、标签与示例；`CHANGELOG.md`：发布说明；`AGENTS.md`：本仓库约定。
- `assets/icon.png`：1024×1024 自绘图标（深色底 + 账单卡片 + 构成条 + 环形占比）。
- `index.d.ts`：拷自 Kettu `packages/plugin-api`（MIT，取自本机 Kettu 0.1.109 对应的类型），Kettu 更新后换一份即可。
- `manifest.check.ts`：用 `PluginManifest` 类型检查 `plugin.json` 的结构。

## 已知限制

1. 每轮用量只在插件运行时收到事件后记录；之前的老会话与插件关掉期间的轮次没有真实数字。
2. 固定开销逐项是扫描估算，合计用单轮反推；扫描项与实际注入格式可能有百分之几到十几的偏差。
   系统提示词一项是残差，不能拆出里边的工具 schema 与 Kettu MCP 定义。
3. 工具原始名称不总能拿到：按类别或标题还原，个别标题（带参数的子代理等）归到「subagent」或「其他工具」。
4. 只适配 pi（模型窗口来自 pi 目录，固定开销只看 pi 配置）；其他 harness 以后加适配器。
5. 每个会话只保留最近 300 轮用量记录；单次最多读 20 页（约 400 轮）；走势图只画最近 30 轮；`chart` 在折叠里用 `small` 紧凑高度，避免明细区拉太长。
6. 模型窗口依赖 pi-ai 内置模型数据（`providers/data/<provider>.json`）；Kettu 挡住 `models-store.json`，所以自定义模型不在内置数据里时百分比显示 `—`；pi 改数据布局时同样退回 `—`。
8. Kettu 挡住 `~/.pi/agent/mcp.json`，全局 MCP 工具定义只能计入系统提示词残差，不能单独估算；项目 `.pi/mcp.json` 只统计服务个数。
9. 固定开销首请求校准依赖 pi 会话日志目录编码、文件名时间戳与 JSONL `usage` 结构；找不到匹配文件时退回观测轮次反推，
   会话中途装插件且历史较长时该回退值会偏高（已在明细注明）；首条消息若有图片等非文本附件，估算会略偏低。
8. 口径切换状态存在插件 `storage`，同一会话下次打开会保留上次选的口径。
