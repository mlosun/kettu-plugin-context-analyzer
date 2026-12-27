# 更新日志

## 0.1.0

### 首次发布

- **上下文账单窄面板**（会话侧边栏，`bill` 视图）：看清当前会话的上下文占用与 Token 用量，顶部两个口径按钮「费用 / 窗口占用」。
- **费用账**（Token 用量，可跨轮相加）：主面板 = 最新一轮 + 会话汇总，三类实测 Token（输入 · 缓存命中 `cacheReadTokens` /
  输入 · 缓存未命中 `inputTokens + cacheWriteTokens` / 输出 `outputTokens`），附请求数与缓存命中率；
  折叠 = 每轮 Token 用量走势（堆叠柱状图，最近 30 轮）+ 历史轮次 Token 用量明细（默认最近 5 轮，更早的放二层折叠，只读）。
- **窗口账**（每轮快照，不可相加）：主面板只显示最新一轮（窗口占用、占模型窗口 %、五类构成：固定开销 / 历史对话 / 工具输出 /
  本轮消息 / 未知）。构成不按比例放大，未知 = 窗口占用 − 已知四项；折叠 = 每轮窗口占用走势（五类堆叠，最近 30 轮）→
  历史轮次窗口占用（默认最近 5 轮，更早的放二层折叠）→ 工具输出排行（Top 5，行内附最大一次 token，其余合并一类）→ 固定开销明细。
- **固定开销实测**：合计 = pi 会话日志首个请求的输入 token − 首条用户消息估算；找不到日志才退回观测轮次反推并注明近似。
  逐项扫描系统提示词残差、MCP 工具说明、技能简介（跳过 `disable-model-invocation: true`，按名字去重）、记忆注入、全局与项目 AGENTS.md。
- **模型窗口自动查**：读 pi 安装目录里 pi-ai 自带的模型数据（`providers/data/<provider>.json` 的 `contextWindow`），
  按 provider 前缀选文件、模型 id 匹配；Kettu 受保护路径里的 `models-store.json` / `settings.json` / 全局 `mcp.json` 不读，读不到时窗口显示 `—`。
- 换算口径：中文 1 字 ≈ 0.65 token，英文/数字/符号 3.8 字符 ≈ 1 token；工具输出只有字符数，按 3.8 字符 ≈ 1 token。
- Token 数字按大小换中文单位：小于 1 万写实际数字，1 万–100 万写「万」，100 万–1 亿写「百万」，1 亿起写「亿」；带单位保留两位小数。
- 权限：`sessions.summary`、`sessions.content`、`usage.read`、`files.read`、`files.anywhere`、`projects.paths`；事件 `session.turnEnded`；
  无设置项、不联网、只读文件。
- 已知限制：用量历史从插件装好后开始（老会话无真实数字，仅估算）；窗口账只适配 pi；固定开销逐项为扫描估算；拿不到完整 prompt 与工具 schema。
