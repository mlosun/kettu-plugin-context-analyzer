# 更新日志

## 0.1.0

### 首次发布

- **上下文账单窄面板**（会话侧边栏，`bill` 视图）：一个页面看当前会话的上下文花在哪。
- **真实值**：每轮 `peakContextTokens` 与请求数来自 Kettu 的 `session.turnEnded` 事件（`usage.read`），插件按会话存在自己的 `storage`。
- **四段构成**：固定开销 / 历史对话 / 工具输出 / 本轮消息；总量用实测，分项标估算并按实测总量校准。
- **固定开销明细**（可展开）：系统提示词 + 内置工具定义（残差）、MCP 工具定义、技能简介、记忆注入、全局 AGENTS.md、项目 AGENTS.md；
  逐项配置扫描估算，合计取 pi 会话日志首请求输入 − 首条用户消息（实测），找不到日志才退回观测轮次反推。
- **工具输出排行**：按工具归类统计调用次数、输出字符、约 token、占比（默认整个会话）。
- **最大的单次输出 Top 6**、**上下文随请求增长曲线**（含模型窗口线，回落时标疑似压缩点）、**按轮次表**（点一行看该轮构成）、**自动发现**。
- **范围切换**：最新一次（默认）/ 按轮次 / 整个会话；顶部数字与构成随范围变，其余模块固定整个会话并标注。
- **模型窗口自动查**：读 pi 安装目录里 pi-ai 自带的模型数据（`providers/data/<provider>.json` 的 `contextWindow`），
  按 provider 前缀选文件、模型 id 匹配；Kettu 受保护路径里的 `models-store.json` / `settings.json` / 全局 `mcp.json` 不读，读不到时窗口显示 `—`。
- 换算口径：中文 1 字 ≈ 0.65 token，英文/数字/符号 3.8 字符 ≈ 1 token；工具输出只有字符数，按 3.8 字符 ≈ 1 token。
- 权限：`sessions.summary`、`sessions.content`、`usage.read`、`files.read`、`files.anywhere`、`projects.paths`；事件 `session.turnEnded`；
  无设置项、不联网、只读文件。
- 已知限制：用量历史从插件装好后开始（老会话无真实数字，仅估算）；只适配 pi；固定开销逐项为扫描估算；拿不到完整 prompt 与工具 schema。
