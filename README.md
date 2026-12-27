# kettu-plugin-context-analyzer

Kettu 插件：**上下文分析器（Context Analyzer）**。在会话侧边栏给你的当前会话做一份「上下文账单」——
每轮到底往模型里灌了多少 token、占模型窗口多少、每轮固定带上的东西各占多少、工具输出谁最费、上下文怎么涨的。

非官方第三方插件，与 Kettu 官方无关。**当前版本 `0.1.0`：只做会话侧边栏窄面板。** 完整页面计划在 `0.2.0`。

## 安装与设置

1. Kettu 里的市场 › 发现 › 搜「上下文分析器」→ 安装（开发时改代码则用：市场 › 添加 › **From a folder on this computer** › **Plugin folder** → 选本目录）
2. 打开任意会话，点会话右侧面板 →「插件」分组 →「上下文分析器」
3. **没有设置项**：不用填模型窗口表，不用选目录，不用填 API key

要求 Kettu `>=0.1.109`。从文件夹安装的插件，改完代码在市场里点「从文件夹重载」即可。

插件安装与市场机制见 Kettu 文档：<https://www.kettu.sh/zh-CN/docs/plugins/>

## 它读什么、不读什么

**只读**，不联网、不改文件；唯一的写入是插件自己的 `storage`（每轮用量数字与当前选的口径）。

| 权限 | 用来做什么 |
| --- | --- |
| `sessions.summary` | 会话信息（id、项目、`model`）与 `session.turnEnded` 事件 |
| `sessions.content` | `sessions.read` 读每轮用户消息、助手回复、工具调用标题与输出字符数（工具输出只留 1 个字符，只用它的字符数） |
| `usage.read` | 每轮结束事件里的 `TurnUsageSummary`（`peakContextTokens`、`requestCount` 等真实值） |
| `files.read` + `files.anywhere` | 读下面这些配置与技能文件（只读） |
| `projects.paths` | 当前项目的真实文件夹路径，用来找项目 `AGENTS.md`、`.pi/mcp.json` 与项目技能 |

读到的文件（都是找「每轮固定带上的东西」或模型窗口）：

- pi-ai 内置模型数据：`~/.pi/agent/install/current-version`（当前 pi 版本号）与
  `~/.pi/agent/install/releases/<版本>/node_modules/@earendil-works/pi-ai/dist/providers/data/<provider>.json`：只取所用模型的 `contextWindow`（窗口大小）
- `~/.pi/agent/npm/package.json`：只取 `dependencies` 名单，用来找扩展包自带的技能目录
- 技能目录：`~/.pi/agent/skills`、`~/.agents/skills`、`~/.skills-manager/skills`、`~/.pi/agent/pi-hermes-memory/skills`、npm 包自带的 `skills/`、项目 `.pi/skills` 与 `.agents/skills`；只读 `SKILL.md` 的前 8KB（`name`、`description`、`disable-model-invocation`）
- `~/.pi/agent/hermes-memory-config.json`：判断记忆注入模式；只有 `memoryMode` 是 `legacy-inject` 时才读 `pi-hermes-memory/MEMORY.md` 与 `USER.md`
- 项目 `.pi/mcp.json`：只看有没有 MCP 服务（不读环境变量与 token 值进界面）
- `~/.pi/agent/AGENTS.override.md` / `AGENTS.md` / `CLAUDE.md` 及项目目录往上各级同名文件（每个目录取找到的第一个；scratch 会话不扫项目）
- `~/.pi/agent/AGENTS.md` 等文件先 `files.stat` 查存在再读，不存在不产生读取错误
- **当前会话的 pi 会话日志开头**（`~/.pi/agent/sessions/<项目目录编码>/*.jsonl` 前 512KB）：解析首条用户消息和第一个 assistant 请求的 `usage`（`input + cacheRead + cacheWrite`），用来算固定开销。
  先在当前项目对应的会话目录里按文件名时间邻近最多试 8 个文件，用会话标题或首条用户文字确认是当前会话；**只取这两个数字，不展示、不写入 storage**。
  同一项目目录下其它会话的开头可能被读到以做匹配，但内容不进页面、不保存。找不到匹配文件时退回旧的按观测轮次反推（可能偏高）。

**不读**：`auth.json` 等密钥文件、Kettu 自己的数据、其他会话内容（除上面匹配时读到的本地文件开头）、项目源码。

**Kettu 不开放给插件读的**（`files.anywhere` 也读不到）：`~/.pi/agent/models-store.json`、`~/.pi/agent/settings.json`、
`~/.pi/agent/mcp.json` 这类 settings 文件名，以及 Kettu 自己的数据目录（scratch 会话的项目目录）。插件不会去读它们；
所以全局 MCP 配置看不到（MCP 工具定义计入残差），自定义模型若不在 pi-ai 内置模型数据里则窗口显示 `—`。

## 放在哪 / 从哪进

| 位置 | 插件里的声明 | 入口 |
| --- | --- | --- |
| 会话侧边栏窄面板（唯一入口，v0.1.0） | 视图 `bill`（`page`，`pane: true`，标题「上下文分析器」） | 会话右侧面板 →「插件」分组 → 上下文分析器（跟着当前会话切换） |

页面有两本账，顶部两个按钮切换，默认「费用」（**上面展开看结论，所有明细折叠统一放在最下面**）：

- 视图顶栏显示模型与模型窗口；页面标题「上下文账单」+ 口径按钮：**费用**（默认）/ **窗口占用**

**费用（Token 用量，可跨轮相加）**

1. **最新一轮**：一张列表卡片的 3 行（输入 · 缓存命中 / 输入 · 缓存未命中 / 输出，行内带占比细条与 token 数）+ 一句合计（Token、输入、请求数、缓存命中率）；一轮发了多次请求会说明为什么合计会大于窗口占用
2. **会话汇总**：同样 3 行列表相加 + 合计（轮数、请求数、命中率）
3. 底部两个默认收起的折叠：
   - **每轮 Token 用量走势**：三类堆叠柱状图（最近 30 轮）
   - **历史轮次 Token 用量明细**：只读表格，默认列最近 5 轮（新到旧），更早的放「展开全部 N 轮」二层折叠

**窗口占用（每轮快照，不能跨轮相加）**

1. **最新一轮**：两个数字卡片（窗口占用 token、占模型窗口 %）+ 一张五行列表卡片（每行带占比细条、实测/估算徽标与 token 数）：
   固定开销 / 历史对话 / 工具输出 / 本轮消息 / 未知（= 窗口占用 − 已知四项）
2. 按需出现的提示（如固定开销占第一轮窗口比例、无用量记录、只适配 pi）
3. 底部四个默认收起的折叠（按此顺序）：
   - **每轮窗口占用走势**：五类堆叠柱状图（最近 30 轮）
   - **历史轮次窗口占用**：只读表格，默认列最近 5 轮（轮次与请求数 / 峰值 / 占模型窗口），更早的放二层折叠
   - **工具输出排行**：整个会话一张列表卡片，最多 5 类（工具 / 占比细条 / token 数），副行写调用次数与「最大一次 X token」；其余合并成「其余 N 类」
   - **固定开销明细**：列表卡片列六项来源逐项估算 + 合计实测或扫描估算；每行副行写占比、依据与路径
4. 一行短脚注（分项估算 + 换算系数）

**视觉**：用 Kettu 原生块排版——标题 + 口径按钮、数字卡片、带细比例条的列表行、紧凑型堆叠走势图、折叠区带图标；模型与窗口信息放在视图顶栏不重复占用正文。

**Token 数字显示**：小于 1 万写实际数字（如 `5,000`）；1 万–100 万用「万」（`4.20万`）；100 万–1 亿用「百万」（`1.25百万`）；1 亿及以上用「亿」（`1.23亿`），带单位时保留 2 位小数。调用次数不受影响，仍写整数。

**标注**：固定开销标「每轮一样」；工具排行标「整个会话」；历史轮次表和走势图分别按各自口径标注轮数。

## 口径（真实值 / 估算 / 换算系数）

- **真实值（实测）**：
  - 窗口占用 = 每轮 `session.turnEnded` 事件里的 `peakContextTokens`（该轮每次请求中最大的输入 token，含缓存输入）；请求数、模型名也来自事件。插件把装好之后每一轮的这些数字记在自己的 `storage` 里（每个会话保留最近 300 轮）。
  - 费用三类：输入 · 缓存命中 = `cacheReadTokens`；输入 · 缓存未命中 = `inputTokens + cacheWriteTokens`；输出 = `outputTokens`。进度条占比以三者之和为分母（输出也算，页面注明了「输出不算窗口占用」）。
- **估算值**：
  - 窗口构成的后四类（历史对话、工具输出、本轮消息、未知）+ 固定开销逐项。
  - 工具输出：Kettu 只给字符数（`outputChars`），统一按 **3.8 字符 ≈ 1 token** 折算。
  - 消息文本 / 技能简介 / AGENTS.md 等文本：**中文（CJK 字）1 字 ≈ 0.65 token（约 1.54 字 ≈ 1 token）**；**英文 / 数字 / 符号 3.8 字符 ≈ 1 token**；两者分别计数后相加。
  - 系数写在三处并保持一致：`sh.kettu/main.js` 顶部常量、`docs/design.md`「换算口径」、页面脚注。
  - 页面统一标「分项为估算」；窗口构成**不按比例放大**：四类原始估算直接显示，第五类「未知」= 窗口占用 − 已知四项之和，所以五类相加等于窗口占用（估算时标「≈」）。
- **固定开销**：每轮都会带上的东西（系统提示词、工具说明、技能简介、记忆注入、AGENTS.md 等）。
  - 合计实测：**pi 会话第一个请求的输入 token**（`usage.input + cacheRead + cacheWrite`，来自当前会话的 pi 会话日志）减去首条用户消息估算。它不受插件何时安装影响，本机几个会话都约 44.9k–45.6k token。
  - 找不到 pi 会话日志时才退回观测轮次反推：取插件装好后最早一个 `requestCount === 1` 的轮次，`peakContextTokens − 之前历史估算 − 本轮用户消息估算`；没有这种轮次就取最早一轮并减去该轮全部内容。会话中途装插件时这种反推可能偏高，会在明细里注明近似。
  - 逐项来自配置扫描估算（见上面「它读什么」）。第一项「系统提示词 + 内置工具说明」是残差 = 合计实测 − 其余分项，里面还包含未扫描到的工具 schema、Kettu 自带 MCP 工具定义与其他注入。
  - 固定开销计入窗口占用，无缓存命中/未命中拆分（无法拆分），费用账不显示它。
- **模型窗口**：Kettu 插件 API 不提供窗口大小；`~/.pi/agent/models-store.json` 又被 Kettu 的受保护路径挡住，插件读不到。
  pi 适配器改为读 pi 安装目录里 **pi-ai 自带的模型数据**（`.../pi-ai/dist/providers/data/<provider>.json`，模型对象带 `contextWindow`），用 `session.model` 的 provider 前缀选文件（`opencode-go/deepseek-v4.1-flash` → `opencode-go.json`），没有前缀就逐个文件找；
  仍读不到就不显示百分比并注明「未找到模型窗口」，**不需要手工维护表**。
- **工具归类**：Kettu 只给类别（`execute`/`read`/`edit`/`search`/…）和标题（命令或文件）；`execute` 归为「bash（执行命令）」，`read` 归为「read（读文件）」，其余 `other` 类标题若就是工具名（如 `get_search_content`、`fetch_content`、`mcp__kettu__set_plan`）则按工具名归类。未完成（`pending` / `in_progress`）的调用不计入。

## 已知限制

- **用量历史从安装后开始**：Kettu 插件 API 只在轮次结束时推送 `TurnUsageSummary`，没有查询历史每轮用量的接口。插件装好之前已经聊完的轮次：实测窗口占用、占窗口百分比、走势图、历史轮次表的峰值与固定开销实测都没有数字（显示 `—` 或标估算），只给基于会话记录的估算；工具输出排行仍按已有记录统计。
- **拿不到完整 prompt**：系统提示词正文、工具 JSON schema、注入的技能/记忆原文都读不到；固定开销逐项是配置扫描估算，只有合计用实测校准。
- **工具原始名称不总是拿得到**：如「工具归类」所述，大多数情况能按类别或标题还原出工具名，标题带参数的工具（如子代理）会合并归类。
- **固定开销的首请求校准依赖 pi 会话日志格式与目录编码**（`~/.pi/agent/sessions/--<项目路径>/...`、jsonl 里 `usage` 字段）：pi 改格式、改了 agent 目录或项目路径编码对不上时，会退回观测轮次反推（旧会话可能偏高）；此时明细里会写明来源。
- **只写了 pi 适配器**：非 pi 会话费用账照常按用量显示，窗口账不给模型窗口、不给固定开销明细并提示只适配 pi；其他 harness 以后逐个加适配器。
- **读取上限**：每页最多 20 轮、最多 20 页（约 400 轮）；窗口账最多统计约 400 轮；工具输出只取字符数，不读全文。
- **AGENTS.md 与技能是扫描估算**：模型实际收到的格式由 pi 决定，本插件按 pi 的固定模板近似，可能与真实字符数有百分之几到十几的偏差。
- **全局 MCP 配置读不到**：`~/.pi/agent/mcp.json` 在 Kettu 受保护路径里，MCP 工具定义计入系统提示词残差；项目 `.pi/mcp.json` 只统计服务个数。
- **自定义模型窗口可能查不到**：窗口来自 pi-ai 内置模型数据；只有你在 `models.json` / `models-store.json` 里自定义的模型（插件读不到）会显示「未找到模型窗口」。

## 开发

```bash
npm run typecheck   # npx 拉 typescript 跑 tsc --noEmit：查 sh.kettu/main.js 与 plugin.json
npm test            # node --test test/：假 kettu 驱动 main.js，29 条
```

**插件目录里别装 `node_modules`**：Kettu 装「从文件夹」的插件会遍历整个目录，遇到任何符号链接就拒装
（pnpm 的 `node_modules/.pnpm/...` 全是链接），所以类型检查走 `npx --package typescript`，不在本地装依赖。
`index.d.ts` 拷自 Kettu `packages/plugin-api`（MIT；取自本机 Kettu 0.1.109 对应的类型，文件合并了插件文件接口），Kettu 更新后换一份新的即可。

## 文档

- 设计：[`docs/design.md`](docs/design.md)（含「换算口径」与数据流）

## 版本

- `0.1.0`（本版）：会话侧边栏窄面板；两本账（费用 / 窗口占用）切换，费用主面板含最新一轮与会话汇总，窗口主面板只有最新一轮 5 类构成；明细全部折叠（走势、历史轮次、工具排行、固定开销）
- `0.2.0`（计划）：完整页面（`page: true` 独立视图）

## 许可

插件代码 MIT，见 [`LICENSE`](LICENSE)；`index.d.ts` 来自 Kettu `packages/plugin-api`，同为 MIT 许可。
