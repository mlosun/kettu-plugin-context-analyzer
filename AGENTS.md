# AGENTS.md

Kettu 插件「上下文分析器」（清单名 `context-analyzer`）。改代码前先读 `README.md`、`docs/design.md` 与 `plugin.json`；
Kettu 插件 API 以本目录 `index.d.ts` 为准（沙盒里只有全局 `kettu`，没有 Node API）。

## 目录

- `plugin.json`：清单，权限保持最小（`sessions.summary`、`sessions.content`、`usage.read`、`files.read`、`files.anywhere`、
  `projects.paths`），事件只声明 `session.turnEnded`；无设置项。
- `sh.kettu/main.js`：全部插件逻辑，上半纯函数（换算、模型目录、frontmatter、固定开销反推、回落检测、工具归类与聚合），
  下半文件读取、固定开销扫描、会话读取、事件接线与 `view.data` / `view.action`。
- `test/main.test.mjs`：`node --test`，假 `kettu` 驱动 `main.js`，不读真实文件、不联网。
- `assets/icon.png`：插件图标（1024×1024 PNG）。
- `.kettu/listing.json`：Marketplace 发布用的英文兜底名称/简介、中文 locale、标签与示例；`CHANGELOG.md`：发布说明。
- `index.d.ts`、`manifest.check.ts`、`tsconfig.json`：类型与清单结构检查。

## 命令

```sh
npm test
npm run typecheck
```

## 约定

- 换算口径三处必须一致：`sh.kettu/main.js` 顶部常量（`ZH_TOKENS_PER_CHAR = 0.65`、`EN_CHARS_PER_TOKEN = 3.8`、
  `TOOL_CHARS_PER_TOKEN = 3.8`）、`docs/design.md`「换算口径」、页面脚注。改系数三处一起改。
- 总量永远是 Kettu 实测（`TurnUsageSummary.peakContextTokens`），分项才是估算；找不到用量记录时页面要明确标「估算」、
  窗口百分比带 `≈`，不能把估算写成实测。
- 每轮用量只在 `session.turnEnded` 里来（`usage.read` + `sessions.summary`）；没有历史查询接口。插件按 `usage:<sessionId>`
  写自己的 `storage`，每个会话最多保留 300 轮，写完 `views.refresh({ view: 'bill' })`。
- 模型窗口不维护手工表：`~/.pi/agent/models-store.json` 被 Kettu 受保护路径挡住读不到；pi 适配器改读 pi-ai 内置模型数据
  `~/.pi/agent/install/releases/<current-version>/node_modules/@earendil-works/pi-ai/dist/providers/data/<provider>.json`
  的 `contextWindow`，按 provider 前缀选文件，按模型 id 匹配；读不到显示 `—`，不猜。
- Kettu 不开放读的文件不要尝试：`~/.pi/agent/models-store.json`、`settings.json`、`mcp.json` 这类 settings 文件名和 Kettu 自己的数据目录。
  可选文件先 `files.stat` 再用 `files.read`，避免缺失文件在 Kettu 日志里刷错误；scratch 会话（`projectKey` 为空）不扫项目与上级目录。
- 固定开销必须「合计实测 + 逐项扫描估算」：合计优先取当前会话 pi 会话日志里**首请求输入**（`input+cacheRead+cacheWrite`）减首条用户消息估算；
  找不到 pi 日志才退回「最早一个 `requestCount === 1` 的轮次反推；没有就取最早一轮减全部内容并标近似」（会话中途装插件时历史估算会偏低、反推偏高）；
  系统提示词一项永远是残差（实测合计 − 其余分项）。
- 固定开销扫描只适配 pi（`agent === 'pi'` 或 `pi~*`）；非 pi 会话费用账照常显示用量，窗口账不给模型窗口与固定开销明细并提示只适配 pi；不要偷偷扫 pi 配置。
- 技能扫描按一级目录（`<技能名>/SKILL.md`）读前 8KB 的 frontmatter，跳过 `disable-model-invocation: true`，按名字去重（先到先得）；
  目录顺序与 pi 尽量一致：`~/.pi/agent/skills`、`~/.agents/skills`、`~/.skills-manager/skills`（软链接兜底）、
  `~/.pi/agent/pi-hermes-memory/skills`、`~/.pi/agent/npm/package.json` 的 dependencies 对应包 `skills/`。先按技能文件夹名去重再读，
  不要递归列整个技能树（有几千个附带文件）。
- 文件读取只走 `files.read` / `files.list`；`files.anywhere` 只用来读 `~/.pi` 下的配置、模型数据、技能文件、当前会话的 pi 会话日志开头，
  以及项目上级目录的 `AGENTS.md`。不要读 `auth.json` 等密钥文件，不要把文件内容整段带进页面（只留估算数字、路径与截断说明）；
  pi 会话日志只解析首条用户消息与首个 assistant 请求的 usage，用来算固定开销，不展示不写入 storage。
- 口径切换状态存 `storage` 的 `ui:<sessionId>`（`fee` 默认 / `window`），按钮 `ledger-fee` / `ledger-window` 写状态后返回 `undefined` 自动重画；
  不要用 `open` 切同一视图。没有范围选择、没有轮次点选，历史轮次表都是只读折叠。
- 两本账固定：**费用**（三类实测可相加：缓存命中 = `cacheReadTokens`、缓存未命中 = `inputTokens + cacheWriteTokens`、输出 = `outputTokens`；
  主面板 = 最新一轮 + 会话汇总；折叠 = 每轮 Token 用量走势 + 历史轮次 Token 用量明细）；**窗口占用**（每轮快照不可相加，只显示最新一轮；
  五类构成 = 固定开销(实测/估算) / 历史对话 / 工具输出 / 本轮消息 / 未知，不按比例放大，未知 = 窗口占用 − 已知四项；
  折叠顺序 = 每轮窗口占用走势 → 历史轮次窗口占用 → 工具输出排行 → 固定开销明细）。
- 标注：固定开销 `（实测）` / `（估算）` 与「每轮一样」，工具排行与走势/历史按各自口径标「整个会话」或轮数；没有用量记录时明确标估算、
  占窗口百分比带 `≈`。走势图不画模型窗口线（1M 线会压平曲线）；历史轮次默认最近 5 轮，更早的放二层折叠。
- 原生页面排版：模型与窗口只放 `scope` 顶栏、正文标题不再重复；构成与工具/固定开销排行用 `list` 行（带细比例条、占比副行、末尾 token 数，窗口行带实测/估算徽标），
  不用逐个 `progress` 卡片（太占高度）；折叠带 `icon`、走势图用 `size: 'small'` 且不重复标题。改这些结构要同时改文档与测试。
- 会话轮次读取最多 20 页 × 20 轮（约 400 轮），走势图只画最近 30 轮；改上限同时改 `docs/design.md` 与 README 的已知限制。
- `0.1.0` 只有侧边栏 `pane` 视图；`0.2.0` 才加 `page: true` 完整页面，复用同一份 `billData()`，不要提前加。
- 新增视图 / 权限 / 事件同步改 `plugin.json`、README、`docs/design.md`；`npm run typecheck` 会检查清单结构。
- 版本发布前用 Kettu 的 `marketplace_check` 检查本目录；`README.md`、`CHANGELOG.md` 与 `plugin.json` 版本号保持一致。
