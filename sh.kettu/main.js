// @ts-check
/// <reference path="../index.d.ts" />

// 上下文分析器（Context Analyzer）：给当前会话做一份「上下文账单」。
// 沙盒里只有全局 `kettu`；上半是纯函数（测试直接调），下半是取数、存储与事件接线。
//
// 数据来源与口径：
// - 真实值：每轮结束事件里的 TurnUsageSummary（peakContextTokens = 该轮请求里最大的输入 token）。
//   插件只在轮次结束时收到这些数字，所以把每轮用量记在插件自己的 storage 里。
// - 估算值：消息文本按中英文分别折算（中文 1 字 ≈ 0.65 token，英文/数字/符号 3.8 字符 ≈ 1 token）；
//   工具输出只有字符数，统一按 3.8 字符 ≈ 1 token 折算；字符换算系数见 docs/design.md「换算口径」。
// - 模型窗口：Kettu 插件 API 不提供窗口大小，pi 适配器直接读 pi 自己的模型目录
//   ~/.pi/agent/models-store.json 里的 contextWindow，不维护手工表。

/** @typedef {import('../index').PageBlock} PageBlock */
/** @typedef {import('../index').ViewAction} ViewAction */
/** @typedef {import('../index').ViewRow} ViewRow */
/** @typedef {import('../index').PageViewData} PageViewData */

// ---------- 换算口径（与 docs/design.md「换算口径」、页面脚注三处保持一致） ----------

/** 中文（CJK 字）每字约多少 token。 */
const ZH_TOKENS_PER_CHAR = 0.65
/** 英文 / 数字 / 符号每多少字符约 1 token。 */
const EN_CHARS_PER_TOKEN = 3.8
/** 工具输出只有字符数，没法分中英文，统一按每 3.8 字符 1 token。 */
const TOOL_CHARS_PER_TOKEN = 3.8
/** 中日韩字与全角标点。 */
const CJK_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\uff00-\uffef]/g

const USAGE_PREFIX = 'usage:'
const UI_PREFIX = 'ui:'
const USAGE_KEEP_TURNS = 300
const MAX_TURN_PAGES = 20
const PAGE_TURNS = 20
const TOP_TOOL_ROWS = 5
const RECENT_TURNS_SHOWN = 5
const FIXED_CACHE_TTL = 5 * 60_000
const GLOBAL_CACHE_TTL = 5 * 60_000
const SKILL_TEXT_PREFIX = 8192

// ---------- 文本与数字 ----------

/**
 * 估算一段文字大约多少 token：中文按字、其余按字符分别折算后相加。
 * @param {string | null | undefined} text
 * @returns {number}
 */
function estimateTokens(text) {
  if (!text) return 0
  const cjk = (text.match(CJK_RE) ?? []).length
  const other = text.length - cjk
  return Math.ceil(cjk * ZH_TOKENS_PER_CHAR + other / EN_CHARS_PER_TOKEN)
}

/**
 * 只有字符数的工具输出折算 token。
 * @param {number} chars
 * @returns {number}
 */
function estimateToolTokens(chars) {
  if (!(chars > 0)) return 0
  return Math.ceil(chars / TOOL_CHARS_PER_TOKEN)
}

/** @param {number} n */
function fmtInt(n) {
  const s = String(Math.round(n))
  return s.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/**
 * Token 数字的中文单位：小于 1 万用实际数字；1 万–100 万用「万」，100 万–1 亿用「百万」，1 亿起用「亿」，
 * 带单位时保留 2 位小数。
 * @param {number} n
 * @returns {string}
 */
function fmtTokens(n) {
  const value = Math.round(n)
  const abs = Math.abs(value)
  if (abs >= 100000000) return `${(value / 100000000).toFixed(2)}亿`
  if (abs >= 1000000) return `${(value / 1000000).toFixed(2)}百万`
  if (abs >= 10000) return `${(value / 10000).toFixed(2)}万`
  return fmtInt(value)
}

/**
 * @param {number} ratio 0..1
 * @param {number} [digits]
 */
function fmtPct(ratio, digits = 1) {
  if (!Number.isFinite(ratio)) return '—'
  return `${(ratio * 100).toFixed(digits)}%`
}

/**
 * @param {string} text
 * @param {number} max
 */
function truncate(text, max) {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

/**
 * 把绝对路径缩成 ~ 开头，便于在窄面板里显示。
 * @param {string} path
 * @param {number} [max]
 */
function shortPath(path, max = 72) {
  const short = path.replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/[^/]+/, '~')
  return truncate(short, max)
}

/**
 * @param {unknown} value
 * @returns {Record<string, any> | null}
 */
function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? /** @type {Record<string, any>} */ (value)
    : null
}

/**
 * @param {string} text
 * @returns {any}
 */
function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** @param {unknown} error */
function errorMessage(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function toNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function toNumberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

// ---------- 模型与窗口 ----------

/**
 * 去掉 provider 前缀：opencode-go/deepseek-v4.1-flash -> deepseek-v4.1-flash
 * @param {string | null | undefined} model
 */
function shortModel(model) {
  if (!model) return null
  const trimmed = model.trim().replace(/^["']|["']$/g, '')
  if (trimmed === '') return null
  const parts = trimmed.split('/')
  return parts[parts.length - 1] || trimmed
}

/**
 * 在 pi-ai 的模型数据（{ api: { "chat:<id>": { id, contextWindow, ... } } }）里找 contextWindow。
 * 数据按 API 分组，模型对象带 id；逐层找 id 匹配且带 contextWindow 的对象。
 * @param {any} value
 * @param {string | null} id
 * @returns {number | null}
 */
function findWindowDeep(value, id) {
  if (!value || typeof value !== 'object' || !id) return null
  const seen = new Set()
  /** @type {any[]} */
  const stack = [value]
  while (stack.length > 0) {
    const cur = stack.pop()
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue
    seen.add(cur)
    if (!Array.isArray(cur) && typeof cur.id === 'string' && cur.id === id) {
      const raw = cur.contextWindow ?? asRecord(cur.limit)?.context
      const window = toNumberOrNull(raw)
      if (window !== null && window > 0) return window
    }
    for (const child of Object.values(cur)) {
      if (child && typeof child === 'object') stack.push(child)
    }
  }
  return null
}

// ---------- 技能扫描 ----------

/**
 * 解析 SKILL.md 的 YAML frontmatter（只取我们需要的标量字段）。
 * @param {string} text
 * @returns {Record<string, string> | null}
 */
function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!match) return null
  /** @type {Record<string, string>} */
  const fields = {}
  /** @type {string | null} */
  let key = null
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (kv) {
      key = kv[1]
      let value = kv[2].trim()
      if (/^[|>][+-]?$/.test(value)) value = ''
      else value = stripQuotes(value)
      fields[key] = value
      continue
    }
    if (key && /^\s+\S/.test(line)) {
      const cont = line.trim()
      if (cont) fields[key] = fields[key] ? `${fields[key]} ${cont}` : cont
    }
  }
  return fields
}

/** @param {string} value */
function stripQuotes(value) {
  if (value.length >= 2) {
    const first = value[0]
    const last = value[value.length - 1]
    if ((first === '"' || first === "'") && first === last) return value.slice(1, -1)
  }
  return value
}

/**
 * 一条技能注入系统提示词时的近似字符数（按 pi 的 <skill> 模板块）。
 * @param {{ name: string, description: string, location: string }} skill
 */
function skillBlock(skill) {
  /** @param {string} s */
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return (
    '<skill>\n' +
    `  <name>${esc(skill.name)}</name>\n` +
    `  <description>${esc(skill.description)}</description>\n` +
    `  <location>${esc(skill.location)}</location>\n` +
    '</skill>\n'
  )
}

/**
 * @param {string} dir
 * @param {string} name
 */
function joinPath(dir, name) {
  return `${dir.replace(/\/+$/, '')}/${name.replace(/^\/+/, '')}`
}

// ---------- 工具归类 ----------

/** @type {Record<string, string>} */
const KIND_LABELS = {
  execute: 'bash（执行命令）',
  read: 'read（读文件）',
  edit: 'edit / write（改文件）',
  delete: 'delete',
  move: 'move',
  search: 'grep / find / ls（检索）',
  fetch: 'fetch（抓取）',
  think: 'think',
  switch_mode: 'switch_mode',
}

/**
 * 把一个工具调用归到一栏：Kettu 只给类别与标题，pi 的普通工具标题就是工具名。
 * @param {{ kind?: string, title?: string }} tool
 */
function toolLabelOf(tool) {
  const kind = String(tool.kind ?? 'other')
  const mapped = KIND_LABELS[kind]
  if (mapped) return mapped
  const title = typeof tool.title === 'string' ? tool.title.trim() : ''
  if (title === '') return '其他工具'
  if (/^[A-Za-z][\w.-]*$/.test(title)) return title
  const mcp = /^MCP\b[^A-Za-z0-9]*([A-Za-z][\w.-]*)\s*[/·:]\s*([A-Za-z][\w.-]*)/i.exec(title)
  if (mcp) return `mcp__${mcp[1]}__${mcp[2]}`
  if (/^Subagent\b/i.test(title)) return 'subagent'
  if (/^Wait for\b/i.test(title)) return 'subagent'
  return '其他工具'
}

// ---------- 用量记录 ----------

/**
 * @typedef {{
 *   n: number,
 *   at: number,
 *   model: string | null,
 *   outcome: string,
 *   durationMs: number,
 *   requestCount: number | null,
 *   peakContextTokens: number | null,
 *   inputTokens: number,
 *   outputTokens: number,
 *   reasoningTokens: number,
 *   cacheReadTokens: number,
 *   cacheWriteTokens: number,
 *   estUsd: number | null,
 * }} UsageTurn
 */

/**
 * @typedef {{ ledger: 'fee' | 'window' }} UiState
 */

/**
 * 把 storage 里存的用量记录整理成按轮次升序的数组。
 * @param {unknown} raw
 * @returns {UsageTurn[]}
 */
function parseUsageList(raw) {
  const rec = asRecord(raw)
  const rawList = Array.isArray(raw) ? raw : Array.isArray(rec?.turns) ? rec.turns : []
  /** @type {UsageTurn[]} */
  const out = []
  for (const item of rawList) {
    const r = asRecord(item)
    if (!r) continue
    const n = toNumberOrNull(r.n)
    if (n === null) continue
    out.push({
      n,
      at: toNumber(r.at),
      model: typeof r.model === 'string' && r.model !== '' ? r.model : null,
      outcome: typeof r.outcome === 'string' ? r.outcome : '',
      durationMs: toNumber(r.durationMs),
      requestCount: toNumberOrNull(r.requestCount),
      peakContextTokens: toNumberOrNull(r.peakContextTokens),
      inputTokens: toNumber(r.inputTokens),
      outputTokens: toNumber(r.outputTokens),
      reasoningTokens: toNumber(r.reasoningTokens),
      cacheReadTokens: toNumber(r.cacheReadTokens),
      cacheWriteTokens: toNumber(r.cacheWriteTokens),
      estUsd: toNumberOrNull(r.estUsd),
    })
  }
  out.sort((a, b) => a.n - b.n)
  return out
}

/**
 * @param {unknown} raw
 * @returns {UiState}
 */
function parseUiState(raw) {
  const rec = asRecord(raw)
  return { ledger: rec?.ledger === 'window' ? 'window' : 'fee' }
}

// ---------- 会话轮次与工具 ----------

/**
 * @param {import('../index').SessionTurn} turn
 */
function turnTools(turn) {
  return Array.isArray(turn.tools) ? turn.tools : []
}

/**
 * @param {import('../index').SessionTurn} turn
 */
function toolCharsOf(turn) {
  let chars = 0
  for (const tool of turnTools(turn)) chars += toNumber(tool.outputChars)
  return chars
}

/**
 * @param {import('../index').SessionTurn} turn
 */
function toolTokensOf(turn) {
  return estimateToolTokens(toolCharsOf(turn))
}

/**
 * 一轮消息与工具输出的估算 token（不含固定开销）。
 * @param {import('../index').SessionTurn} turn
 */
function turnContentEstimate(turn) {
  const user = estimateTokens(turn.user)
  const assistant = estimateTokens(turn.assistant)
  const tools = toolTokensOf(turn)
  return { user, assistant, tools, all: user + assistant + tools }
}

/**
 * 某一轮之前的历史对话估算（每轮的用户消息、助手回复、工具输出）。
 * @param {import('../index').SessionTurn[]} turns
 * @param {number} beforeTurn
 */
function estimateHistoryBefore(turns, beforeTurn) {
  let total = 0
  for (const turn of turns) {
    if (turn.number >= beforeTurn) continue
    const est = turnContentEstimate(turn)
    total += est.all
  }
  return total
}

/** @typedef {{ tokens: number, turn: number | null, clean: boolean, clamped: boolean, source: 'pi-log' | 'turn' }} FixedMeasure */

/**
 * 用实测总量反推每轮固定开销：取最早一个 requestCount === 1 的轮次（没有工具循环，
 * 请求输入 = 固定开销 + 之前历史 + 本轮用户消息）；没有这种轮次就取最早一轮，
 * 同时减去该轮全部内容（偏低估/近似）。
 * 只有在拿不到 pi 会话日志首请求时才用；会话中途装插件时会偏高（历史里有没算到的内容）。
 * @param {import('../index').SessionTurn[]} turns
 * @param {UsageTurn[]} usage
 * @returns {FixedMeasure | null}
 */
function measureFixed(turns, usage) {
  if (turns.length === 0 || usage.length === 0) return null
  const byNumber = new Map(turns.map((t) => [t.number, t]))
  const withPeak = usage.filter(
    (u) => typeof u.peakContextTokens === 'number' && u.peakContextTokens > 0 && byNumber.has(u.n),
  )
  if (withPeak.length === 0) return null
  const cleanCandidate = withPeak.find((u) => u.requestCount === 1) ?? null
  const candidates = cleanCandidate ? [cleanCandidate] : withPeak.slice(0, 1)
  for (const u of candidates) {
    const turn = byNumber.get(u.n)
    if (!turn || typeof u.peakContextTokens !== 'number') continue
    const est = turnContentEstimate(turn)
    const history = estimateHistoryBefore(turns, u.n)
    const known = u.requestCount === 1 ? history + est.user : history + est.all
    const raw = u.peakContextTokens - known
    return {
      tokens: Math.max(0, Math.round(raw)),
      turn: u.n,
      clean: u.requestCount === 1,
      clamped: raw < 0,
      source: 'turn',
    }
  }
  return null
}

/**
 * 相邻两轮峰值明显回落（下降超过 15% 且超过 5,000 token）→ 疑似压缩。
 * @param {UsageTurn[]} usage
 * @returns {{ n: number, from: number, to: number }[]}
 */
function detectDrops(usage) {
  /** @type {{ n: number, from: number, to: number }[]} */
  const drops = []
  /** @type {number | null} */
  let prev = null
  for (const u of usage) {
    const peak = u.peakContextTokens
    if (typeof peak !== 'number' || peak <= 0) continue
    if (prev !== null && peak < prev * 0.85 && prev - peak > 5000) {
      drops.push({ n: u.n, from: prev, to: peak })
    }
    prev = peak
  }
  return drops
}

/**
 * 整个会话的工具输出按工具归类统计。
 * @param {import('../index').SessionTurn[]} turns
 */
function groupTools(turns) {
  /**
   * @typedef {{ label: string, calls: number, chars: number, topTitle: string, topChars: number, topTurn: number }} ToolGroup
   */
  /** @type {Map<string, ToolGroup>} */
  const map = new Map()
  let totalChars = 0
  for (const turn of turns) {
    for (const tool of turnTools(turn)) {
      if (tool.status === 'pending' || tool.status === 'in_progress') continue
      const label = toolLabelOf(tool)
      let group = map.get(label)
      if (!group) {
        group = { label, calls: 0, chars: 0, topTitle: '', topChars: -1, topTurn: turn.number }
        map.set(label, group)
      }
      const chars = Math.max(0, toNumber(tool.outputChars))
      group.calls += 1
      group.chars += chars
      totalChars += chars
      if (chars > group.topChars) {
        group.topChars = chars
        group.topTitle = typeof tool.title === 'string' ? tool.title : ''
        group.topTurn = turn.number
      }
    }
  }
  const groups = [...map.values()].map((g) => ({
    ...g,
    tokens: estimateToolTokens(g.chars),
    share: totalChars > 0 ? g.chars / totalChars : 0,
  }))
  groups.sort((a, b) => b.chars - a.chars || b.calls - a.calls)
  return { groups, totalChars, totalTokens: estimateToolTokens(totalChars) }
}

/**
 * 某一轮里最大的工具来源（按字符）。
 * @param {import('../index').SessionTurn} turn
 */
function biggestSourceOfTurn(turn) {
  /** @type {Map<string, number>} */
  const map = new Map()
  for (const tool of turnTools(turn)) {
    if (tool.status === 'pending' || tool.status === 'in_progress') continue
    const label = toolLabelOf(tool)
    map.set(label, (map.get(label) ?? 0) + Math.max(0, toNumber(tool.outputChars)))
  }
  let best = null
  let bestChars = -1
  for (const [label, chars] of map) {
    if (chars > bestChars) {
      best = label
      bestChars = chars
    }
  }
  return best
}

/**
 * 最大的单次工具输出。
 * @param {import('../index').SessionTurn[]} turns
 * @param {number} limit
 */
function topOutputs(turns, limit) {
  /** @type {{ label: string, title: string, turn: number, chars: number, tokens: number }[]} */
  const items = []
  for (const turn of turns) {
    for (const tool of turnTools(turn)) {
      if (tool.status === 'pending' || tool.status === 'in_progress') continue
      const chars = Math.max(0, toNumber(tool.outputChars))
      if (chars <= 0) continue
      items.push({
        label: toolLabelOf(tool),
        title: typeof tool.title === 'string' ? tool.title : '',
        turn: turn.number,
        chars,
        tokens: estimateToolTokens(chars),
      })
    }
  }
  items.sort((a, b) => b.chars - a.chars)
  return items.slice(0, limit)
}

// ---------- 读取文件 ----------

/**
 * 读一个文本文件（自动翻页到 1MB 左右）。文件不存在或不可读时返回 null。
 * @param {string} path
 * @param {number} [maxChars]
 * @returns {Promise<string | null>}
 */
async function readTextFile(path, maxChars = 1_048_576) {
  try {
    let text = ''
    let offset = 0
    for (let i = 0; i < 8; i++) {
      const part = await kettu.call('files.read', { path, offset, length: 262_144 })
      if (part && typeof part.text === 'string') text += part.text
      if (part?.nextOffset === null || part?.nextOffset === undefined) break
      offset = part.nextOffset
      if (text.length >= maxChars) break
    }
    return text
  } catch {
    return null
  }
}

/**
 * 只读文件开头一小段（给 SKILL.md 的 frontmatter 用）。
 * @param {string} path
 * @returns {Promise<string | null>}
 */
async function readTextPrefix(path) {
  try {
    const part = await kettu.call('files.read', { path, offset: 0, length: SKILL_TEXT_PREFIX })
    return part && typeof part.text === 'string' ? part.text : null
  } catch {
    return null
  }
}

/**
 * files.stat：不存在时返回 null，够避免对缺失文件发 files.read 让 Kettu 日志刷 "There is nothing"。
 * @param {string} path
 * @returns {Promise<import('../index').PluginFileInfo | null>}
 */
async function statPath(path) {
  try {
    const info = await kettu.call('files.stat', { path })
    if (!info || typeof info !== 'object') return null
    return /** @type {import('../index').PluginFileInfo} */ (info)
  } catch {
    return null
  }
}

/** @param {string} path */
async function existsFile(path) {
  const info = await statPath(path)
  return !!info && info.kind === 'file'
}

/**
 * 列一个目录的直接子项（不递归：技能目录常有几千个附带文件，只列一级再读 SKILL.md 更省）。
 * 先 stat，避免目录不存在时 files.list 报错刷日志。
 * @param {string} dir
 * @param {number} limit
 */
async function listFiles(dir, limit) {
  try {
    const info = await statPath(dir)
    if (!info || info.kind === 'file') return []
    const res = await kettu.call('files.list', { path: dir, limit })
    return Array.isArray(res?.entries) ? res.entries : []
  } catch {
    return []
  }
}

// ---------- 固定开销扫描（pi 适配器） ----------

/** @typedef {{ key: string, label: string, tokens: number | null, path: string, note?: string }} FixedItem */
/** @typedef {{ supported: boolean, items: FixedItem[], scannedSum: number, skillsCount: number, warnings: string[] }} FixedScan */

/** @typedef {{ version: string | null, versionDir: string | null, dataDir: string | null, files: string[] }} PiInstallInfo */
/** @type {{ at: number, info: PiInstallInfo } | null} */
let piInstallCache = null
/** @type {{ at: number, version: string, files: Map<string, any> } | null} */
let piProviderDataCache = null
/** @type {Map<string, { at: number, hit: { window: number, provider: string, id: string } | null }>} */
const modelWindowCache = new Map()
/** @type {{ at: number, skills: { name: string, description: string, location: string }[] } | null} */
let globalSkillsCache = null
/** @type {Map<string, { at: number, scan: FixedScan }>} */
const fixedScanCache = new Map()

const PI_AI_DATA_REL = 'node_modules/@earendil-works/pi-ai/dist/providers/data'

function resetCaches() {
  piInstallCache = null
  piProviderDataCache = null
  modelWindowCache.clear()
  globalSkillsCache = null
  fixedScanCache.clear()
  piLogFixedCache.clear()
}

/** @param {string} a @param {string} b */
function compareVersions(a, b) {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

/**
 * 找 pi 安装的当前版本与 pi-ai 内置的模型数据目录。
 * 不读 ~/.pi/agent/models-store.json：它在 Kettu 的受保护路径里（settings 文件名），插件读不到。
 * @returns {Promise<PiInstallInfo>}
 */
async function piInstallInfo() {
  if (piInstallCache && Date.now() - piInstallCache.at < GLOBAL_CACHE_TTL) return piInstallCache.info
  /** @type {string | null} */
  let version = null
  if (await existsFile('~/.pi/agent/install/current-version')) {
    const text = (await readTextFile('~/.pi/agent/install/current-version', 1024)) ?? ''
    const v = text.trim()
    if (/^\d+(?:\.\d+)*$/.test(v)) version = v
  }
  if (!version) {
    const releases = await listFiles('~/.pi/agent/install/releases', 100)
    const names = releases
      .map((entry) => String(entry?.path ?? '').replace(/\/+$/, '').split('/').pop() ?? '')
      .filter((name) => /^\d+(?:\.\d+)*$/.test(name))
      .sort(compareVersions)
    version = names.length > 0 ? names[names.length - 1] : null
  }
  /** @type {PiInstallInfo} */
  const info = { version, versionDir: null, dataDir: null, files: [] }
  if (version) {
    info.versionDir = `~/.pi/agent/install/releases/${version}`
    info.dataDir = `${info.versionDir}/${PI_AI_DATA_REL}`
    const entries = await listFiles(info.dataDir, 200)
    info.files = entries
      .map((entry) => String(entry?.path ?? '').replace(/\/+$/, '').split('/').pop() ?? '')
      .filter((name) => name.endsWith('.json') && !name.startsWith('.'))
      .sort()
  }
  piInstallCache = { at: Date.now(), info }
  return info
}

/**
 * @param {string} version
 * @param {string} file
 * @returns {Promise<any>}
 */
async function providerData(version, file) {
  if (
    piProviderDataCache &&
    piProviderDataCache.version === version &&
    Date.now() - piProviderDataCache.at < GLOBAL_CACHE_TTL &&
    piProviderDataCache.files.has(file)
  ) {
    return piProviderDataCache.files.get(file)
  }
  const path = `~/.pi/agent/install/releases/${version}/${PI_AI_DATA_REL}/${file}`
  if (!(await existsFile(path))) return null
  const text = await readTextFile(path, 524_288)
  const parsed = text ? parseJson(text) : null
  if (!parsed) return null
  if (!piProviderDataCache || piProviderDataCache.version !== version) {
    piProviderDataCache = { at: Date.now(), version, files: new Map() }
  }
  piProviderDataCache.at = Date.now()
  piProviderDataCache.files.set(file, parsed)
  return parsed
}

/**
 * 查模型窗口：用 pi-ai 内置模型数据（按 provider 前缀选文件；没有前缀就逐个文件找）。
 * 模型 id 形如 `opencode-go/deepseek-v4.1-flash` 或 `deepseek-v4.1-flash`。
 * @param {string | null | undefined} rawModel
 * @returns {Promise<{ window: number, provider: string, id: string } | null>}
 */
async function resolveModelWindow(rawModel) {
  const raw = typeof rawModel === 'string' ? rawModel.trim().replace(/^["']|["']$/g, '') : ''
  if (!raw) return null
  const cached = modelWindowCache.get(raw)
  if (cached && Date.now() - cached.at < GLOBAL_CACHE_TTL) return cached.hit
  /** @type {{ window: number, provider: string, id: string } | null} */
  let hit = null
  const info = await piInstallInfo()
  if (info.version && info.dataDir) {
    const short = shortModel(raw) ?? raw
    const provider = raw.includes('/') ? raw.slice(0, raw.indexOf('/')) : null
    const safeProvider = provider && /^[A-Za-z0-9._-]+$/.test(provider) ? provider : null
    /** @type {string[]} */
    const files = []
    if (safeProvider && info.files.includes(`${safeProvider}.json`)) files.push(`${safeProvider}.json`)
    for (const file of info.files) if (!files.includes(file)) files.push(file)
    for (const file of files) {
      const data = await providerData(info.version, file)
      if (!data) continue
      const window = findWindowDeep(data, short)
      if (window !== null) {
        hit = { window, provider: provider ?? file.replace(/\.json$/, ''), id: short }
        break
      }
    }
  }
  modelWindowCache.set(raw, { at: Date.now(), hit })
  return hit
}

/**
 * pi 的 npm 扩展包目录（~/.pi/agent/npm/package.json 的 dependencies）。
 * 不读 settings.json（被 Kettu 的受保护路径挡住）；package.json 是可读的。
 * @returns {Promise<string[]>}
 */
async function packageSkillDirs() {
  const path = '~/.pi/agent/npm/package.json'
  if (!(await existsFile(path))) return []
  const text = await readTextFile(path, 262_144)
  const parsed = text ? parseJson(text) : null
  const deps = parsed?.dependencies && typeof parsed.dependencies === 'object' ? Object.keys(parsed.dependencies) : []
  /** @type {string[]} */
  const dirs = []
  for (const name of deps) {
    if (typeof name !== 'string' || !name || name.includes('..')) continue
    if (!/^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/.test(name)) continue
    dirs.push(`~/.pi/agent/npm/node_modules/${name}/skills`)
  }
  return dirs
}

/**
 * 扫描一组目录下的 SKILL.md，返回模型可见的技能（跳过 disable-model-invocation: true）。
 * 先按技能文件夹名去重（~/.pi/agent/skills 与 ~/.agents/skills 常指向同一目录），避免重复读文件。
 * @param {string[]} dirs
 */
async function scanSkillDirs(dirs) {
  /** @type {{ name: string, description: string, location: string }[]} */
  const out = []
  const seenFolders = new Set()
  for (const dir of dirs) {
    const entries = await listFiles(dir, 500)
    for (const entry of entries) {
      const raw = typeof entry?.path === 'string' ? entry.path : ''
      if (!raw) continue
      const isAbsolute = raw.startsWith('/') || raw.startsWith('~/')
      const full = isAbsolute ? raw : joinPath(dir, raw)
      /** @type {string} */
      let location
      /** @type {string} */
      let folderKey
      if (raw.endsWith('SKILL.md')) {
        location = full
        folderKey = full
      } else {
        const name = raw.replace(/\/+$/, '').split('/').pop() ?? ''
        if (name === '' || name.startsWith('.') || name === 'node_modules') continue
        if (!(entry.kind === undefined || entry.kind === 'folder' || entry.kind === 'other')) continue
        location = joinPath(full, 'SKILL.md')
        folderKey = name.toLowerCase()
      }
      if (seenFolders.has(folderKey)) continue
      seenFolders.add(folderKey)
      if (!(await existsFile(location))) continue
      const text = await readTextPrefix(location)
      if (!text) continue
      const fm = parseFrontmatter(text)
      if (!fm || !fm.name || !fm.description) continue
      if (String(fm['disable-model-invocation'] ?? '').toLowerCase() === 'true') continue
      out.push({ name: fm.name, description: fm.description, location })
    }
  }
  return out
}

/**
 * pi 会从这些地方发现模型可见的技能（顺序尽量贴近 pi：先用户技能目录，再扩展包）。
 * 额外带上 ~/.skills-manager/skills：本机 ~/.pi/agent/skills 与 ~/.agents/skills 是它的软链接，
 * 插件文件接口若因软链接不跟，仍能通过这里扫到同一批技能（按名字去重，先到先得）。
 * @returns {Promise<{ name: string, description: string, location: string }[]>}
 */
async function scanGlobalSkills() {
  if (globalSkillsCache && Date.now() - globalSkillsCache.at < GLOBAL_CACHE_TTL) {
    return globalSkillsCache.skills
  }
  const dirs = [
    '~/.pi/agent/skills',
    '~/.agents/skills',
    '~/.skills-manager/skills',
    '~/.pi/agent/pi-hermes-memory/skills',
    ...(await packageSkillDirs()),
  ]
  const skills = await scanSkillDirs(dirs)
  globalSkillsCache = { at: Date.now(), skills }
  return skills
}

/**
 * @param {string | null} projectPath
 * @returns {Promise<{ name: string, description: string, location: string }[]>}
 */
async function scanSkills(projectPath) {
  /** @type {string[]} */
  const projectDirs = projectPath
    ? [joinPath(projectPath, '.pi/skills'), joinPath(projectPath, '.agents/skills')]
    : []
  const projectSkills = projectDirs.length > 0 ? await scanSkillDirs(projectDirs) : []
  const globalSkills = await scanGlobalSkills()
  const seen = new Set()
  const all = []
  for (const skill of [...projectSkills, ...globalSkills]) {
    if (seen.has(skill.name)) continue
    seen.add(skill.name)
    all.push(skill)
  }
  return all
}

const AGENT_FILE_NAMES = ['AGENTS.override.md', 'AGENTS.md', 'CLAUDE.md']

/**
 * 在一个目录里找 pi 的上下文文件（同目录优先级 override > AGENTS > CLAUDE）。
 * @param {string} dir
 * @returns {Promise<{ path: string, text: string } | null>}
 */
async function findContextFile(dir) {
  for (const name of AGENT_FILE_NAMES) {
    const path = joinPath(dir, name)
    if (!(await existsFile(path))) continue
    const text = await readTextFile(path, 524_288)
    if (text !== null) return { path, text }
  }
  return null
}

/** @param {string} dir */
function isHomeDir(dir) {
  return (
    /^\/Users\/[^/]+$/.test(dir) ||
    /^\/home\/[^/]+$/.test(dir) ||
    /^[A-Za-z]:\\Users\\[^\\]+$/.test(dir)
  )
}

/** @param {string} dir */
function isAboveHome(dir) {
  return (
    dir === '/' ||
    /^\/Users$/.test(dir) ||
    /^\/home$/.test(dir) ||
    /^[A-Za-z]:\\?$/.test(dir) ||
    /^[A-Za-z]:\\Users$/i.test(dir)
  )
}

/**
 * @param {string} dir
 * @returns {string}
 */
function parentDir(dir) {
  const trimmed = dir.replace(/\/+$/, '')
  const idx = trimmed.lastIndexOf('/')
  if (idx <= 0) return '/'
  return trimmed.slice(0, idx)
}

/**
 * @param {string | null} projectPath
 */
async function scanAgentsFiles(projectPath) {
  const globalHit = await findContextFile('~/.pi/agent')
  const globalTokens = globalHit ? estimateTokens(globalHit.text) : 0
  const globalPath = globalHit ? globalHit.path : '~/.pi/agent/AGENTS.md（未找到）'

  /** @type {{ path: string, tokens: number }[]} */
  const projectHits = []
  if (projectPath) {
    let dir = projectPath.replace(/\/+$/, '')
    for (let i = 0; i < 12 && dir; i++) {
      const hit = await findContextFile(dir)
      if (hit) projectHits.push({ path: hit.path, tokens: estimateTokens(hit.text) })
      if (isHomeDir(dir)) break
      const parent = parentDir(dir)
      if (parent === dir || isAboveHome(parent)) break
      dir = parent
    }
  }
  const projectTokens = projectHits.reduce((sum, hit) => sum + hit.tokens, 0)
  const projectPathLabel =
    projectHits.length === 0
      ? projectPath
        ? `${shortPath(joinPath(projectPath, 'AGENTS.md'), 48)}（未找到）`
        : '未提供项目路径'
      : projectHits.length === 1
        ? shortPath(projectHits[0].path, 72)
        : `${shortPath(projectHits[0].path, 54)} 等 ${projectHits.length} 个`

  return {
    global: { tokens: globalTokens, path: globalPath },
    project: { tokens: projectTokens, path: projectPathLabel },
  }
}

/** */
async function scanMemoryConfig() {
  const configPath = '~/.pi/agent/hermes-memory-config.json'
  const text = (await existsFile(configPath)) ? await readTextFile(configPath, 65_536) : null
  if (text === null) {
    return {
      tokens: 0,
      path: '~/.pi/agent/hermes-memory-config.json（未找到）',
      note: '未发现 pi-hermes-memory 配置',
    }
  }
  const cfg = parseJson(text) ?? {}
  const mode = typeof cfg.memoryMode === 'string' ? cfg.memoryMode : 'policy-only'
  if (mode === 'legacy-inject') {
    let combined = ''
    for (const file of ['MEMORY.md', 'USER.md']) {
      const path = `~/.pi/agent/pi-hermes-memory/${file}`
      if (await existsFile(path)) combined += (await readTextFile(path, 524_288)) ?? ''
    }
    return {
      tokens: estimateTokens(combined),
      path: '~/.pi/agent/pi-hermes-memory/',
      note: 'legacy-inject：按记忆文件全文估算',
    }
  }
  return {
    tokens: 0,
    path: '~/.pi/agent/hermes-memory-config.json',
    note: '当前只注入使用规则，不注入记忆正文（算进上一项）',
  }
}

/**
 * Kettu 不开放读取 ~/.pi/agent/mcp.json（settings 文件名受保护）；只扫项目里的 .pi/mcp.json。
 * @param {string | null} projectPath
 */
async function scanMcpConfig(projectPath) {
  let servers = 0
  /** @type {string[]} */
  const found = []
  if (projectPath) {
    const path = joinPath(projectPath, '.pi/mcp.json')
    if (await existsFile(path)) {
      const text = await readTextFile(path, 262_144)
      const cfg = text ? parseJson(text) : null
      const mcpServers = cfg && typeof cfg === 'object' ? cfg.mcpServers : null
      if (mcpServers && typeof mcpServers === 'object') {
        const count = Object.keys(mcpServers).length
        if (count > 0) {
          servers += count
          found.push(path)
        }
      }
    }
  }
  return { servers, found }
}

/**
 * 扫描 pi 的固定开销来源（不包含实测校准后的系统提示词残差）。
 * @param {import('../index').SessionInfo} session
 * @returns {Promise<FixedScan>}
 */
async function scanFixed(session) {
  const agent = typeof session.agent === 'string' ? session.agent : ''
  const isPi = agent === 'pi' || agent.startsWith('pi~')
  if (!isPi) return { supported: false, items: [], scannedSum: 0, skillsCount: 0, warnings: [] }

  const projectKey = typeof session.projectKey === 'string' && session.projectKey !== '' ? session.projectKey : null
  const rawProjectPath =
    typeof session.projectPath === 'string' && session.projectPath !== '' ? session.projectPath : null
  // scratch 会话（projectKey 为空）的项目路径在 Kettu 自己的数据目录里，不开放读；也不去扫它的上级目录。
  const projectPath =
    projectKey && rawProjectPath && !/[/\\](?:Application Support[/\\]Kettu|\.local[/\\]share[/\\]kettu)[/\\]/i.test(rawProjectPath)
      ? rawProjectPath
      : null
  const cacheKey = `${projectPath ?? ''}|${projectKey ?? ''}`
  const cached = fixedScanCache.get(cacheKey)
  if (cached && Date.now() - cached.at < FIXED_CACHE_TTL) return cached.scan

  /** @type {string[]} */
  const warnings = []

  const skills = await scanSkills(projectPath)
  const skillText = skills.map((s) => skillBlock(s)).join('')
  const skillsTokens = skills.length > 0 ? estimateTokens(`<skills>\n${skillText}</skills>`) : 0
  const skillDirsUsed = new Set(skills.map((s) => shortPath(s.location.replace(/\/[^/]+\/SKILL\.md$/, ''), 36)))
  const skillPathLabel =
    skills.length === 0
      ? '~/.pi/agent/skills（未找到技能）'
      : [...skillDirsUsed].slice(0, 2).join(' 等 ')

  const memory = await scanMemoryConfig()
  const agents = await scanAgentsFiles(projectPath)
  const mcp = await scanMcpConfig(projectPath)

  /** @type {FixedItem[]} */
  const items = [
    {
      key: 'mcp',
      label: 'MCP 工具说明',
      tokens: null,
      path: mcp.found.length > 0 ? mcp.found.join(' + ') : '~/.pi/agent/mcp.json（Kettu 不开放读取）',
      note:
        mcp.servers > 0
          ? `项目 .pi/mcp.json 有 ${mcp.servers} 个 MCP 服务；工具说明读不到，已算进上一项`
          : 'Kettu 不许插件读全局配置；有的话已经算进上一项',
    },
    {
      key: 'skills',
      label: '技能简介',
      tokens: skillsTokens,
      path: skillPathLabel,
      note: `${skills.length} 个可用技能的简介（名称、说明、位置）`,
    },
    {
      key: 'memory',
      label: '记忆注入',
      tokens: memory.tokens,
      path: memory.path,
      note: memory.note,
    },
    {
      key: 'agents-global',
      label: '全局 AGENTS.md',
      tokens: agents.global.tokens,
      path: agents.global.path,
      note: agents.global.tokens > 0 ? '历史／约束文件' : '未找到',
    },
    {
      key: 'agents-project',
      label: '项目 AGENTS.md',
      tokens: agents.project.tokens,
      path: agents.project.path,
      note: agents.project.tokens > 0 ? '项目目录及上级目录的上下文文件' : '未找到',
    },
  ]

  const scannedSum = items.reduce((sum, item) => sum + (item.tokens ?? 0), 0)
  if (mcp.servers > 0) warnings.push('MCP 工具定义未单独估算，已计入系统提示词残差')

  /** @type {FixedScan} */
  const scan = { supported: true, items, scannedSum, skillsCount: skills.length, warnings }
  fixedScanCache.set(cacheKey, { at: Date.now(), scan })
  return scan
}

// ---------- 会话记录 ----------

/**
 * 读当前会话的轮次（含工具调用；工具输出只留 1 个字符，我们只用 outputChars）。
 * 从最新一页往前翻，最多 MAX_TURN_PAGES 页。
 * @param {string} sessionId
 * @returns {Promise<{ turns: import('../index').SessionTurn[], total: number, truncated: boolean, error: string | null }>}
 */
async function readSessionTurns(sessionId) {
  /** @type {import('../index').SessionTurn[]} */
  let turns = []
  let total = 0
  let truncated = false
  /** @type {number | undefined} */
  let before
  try {
    for (let page = 0; page < MAX_TURN_PAGES; page++) {
      /** @type {import('../index').SessionsReadOptions} */
      const options = { id: sessionId, limit: PAGE_TURNS, tools: true, toolOutput: 1 }
      if (before !== undefined) options.before = before
      const res = await kettu.call('sessions.read', options)
      if (typeof res.total === 'number') total = res.total
      const pageTurns = Array.isArray(res.turns) ? res.turns : []
      turns = pageTurns.concat(turns)
      if (res.moreBefore === null || res.moreBefore === undefined || res.moreBefore === before) break
      if (page === MAX_TURN_PAGES - 1) {
        truncated = true
        break
      }
      before = res.moreBefore
    }
  } catch (error) {
    return { turns: [], total: 0, truncated: false, error: errorMessage(error) }
  }
  // 翻页可能重叠，按轮次号去重并升序
  /** @type {Map<number, import('../index').SessionTurn>} */
  const map = new Map()
  for (const turn of turns) {
    if (typeof turn?.number === 'number') map.set(turn.number, turn)
  }
  turns = [...map.values()].sort((a, b) => a.number - b.number)
  return { turns, total: Math.max(total, turns.length), truncated, error: null }
}

// ---------- pi 会话日志：首请求输入 → 固定开销 ----------

/** @type {Map<string, { at: number, hit: FixedMeasure | null }>} */
const piLogFixedCache = new Map()

/** @param {string} text */
function normalizeMatchText(text) {
  return text.replace(/\s+/g, '').toLowerCase()
}

/** @param {string} projectPath */
function piSessionDirFor(projectPath) {
  const cwd = projectPath.replace(/[/\\]+$/, '')
  if (!cwd) return null
  const slug = cwd.replace(/[/\\:]/g, '-')
  return `~/.pi/agent/sessions/-${slug}--`
}

/** @param {string} name */
function parsePiFileTime(name) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_/.exec(name)
  if (!m) return null
  const t = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`)
  return Number.isFinite(t) ? t : null
}

/**
 * 从 pi 会话 JSONL 开头解析首条用户消息与首个 assistant 请求的输入 token。
 * @param {string} text
 * @returns {{ firstUser: string | null, firstInput: number | null, names: string[] } | null}
 */
function parsePiSessionPrefix(text) {
  /** @type {string | null} */
  let firstUser = null
  /** @type {number | null} */
  let firstInput = null
  /** @type {string[]} */
  const names = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    let o
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    if (o?.type === 'session_info' && typeof o.name === 'string' && o.name !== '') names.push(o.name)
    if (o?.type !== 'message' || !o.message) continue
    const msg = o.message
    if (msg.role === 'user' && firstUser === null) {
      const content = msg.content
      if (typeof content === 'string') firstUser = content
      else if (Array.isArray(content)) {
        firstUser = content
          .map((block) => (block && typeof block === 'object' && typeof block.text === 'string' ? block.text : ''))
          .join('')
      } else firstUser = ''
    } else if (msg.role === 'assistant' && firstInput === null && firstUser !== null) {
      const usage = msg.usage && typeof msg.usage === 'object' ? msg.usage : null
      const input =
        usage && typeof usage === 'object'
          ? toNumber(usage.input) + toNumber(usage.cacheRead) + toNumber(usage.cacheWrite)
          : 0
      if (input > 0) firstInput = input
    }
  }
  if (firstInput === null) return null
  return { firstUser, firstInput, names }
}

/**
 * @param {import('../index').SessionInfo} session
 * @param {import('../index').SessionTurn[]} turns
 * @returns {Promise<FixedMeasure | null>}
 */
async function estimateFixedFromPiSession(session, turns) {
  if (typeof session.projectPath !== 'string' || session.projectPath === '') return null
  const cached = piLogFixedCache.get(session.id)
  if (cached && Date.now() - cached.at < GLOBAL_CACHE_TTL) return cached.hit
  /** @type {FixedMeasure | null} */
  let hit = null
  try {
    hit = await findFixedInPiLog(session, turns)
  } catch {
    hit = null
  }
  piLogFixedCache.set(session.id, { at: Date.now(), hit })
  return hit
}

/**
 * 找当前会话对应的 pi 会话日志（按项目目录找文件、按标题或首条用户消息确认），
 * 用「首请求输入 token − 首条用户消息估算」得到固定开销。
 * @param {import('../index').SessionInfo} session
 * @param {import('../index').SessionTurn[]} turns
 * @returns {Promise<FixedMeasure | null>}
 */
async function findFixedInPiLog(session, turns) {
  const projectPath = typeof session.projectPath === 'string' ? session.projectPath : ''
  const dir = piSessionDirFor(projectPath)
  if (!dir) return null
  const entries = await listFiles(dir, 1000)
  const files = entries
    .filter((entry) => typeof entry?.path === 'string' && entry.path.toLowerCase().endsWith('.jsonl'))
    .map((entry) => {
      const rawPath = /** @type {string} */ (entry.path)
      const name = rawPath.replace(/\\/g, '/').split('/').pop() ?? rawPath
      const full = rawPath.startsWith('/') || rawPath.startsWith('~/') ? rawPath : `${dir}/${rawPath}`
      return { path: full, name, ts: parsePiFileTime(name) }
    })
  if (files.length === 0) return null
  const created = typeof session.createdAt === 'number' ? session.createdAt : 0
  files.sort((a, b) => {
    if (a.ts === null && b.ts === null) return 0
    if (a.ts === null) return 1
    if (b.ts === null) return -1
    if (!created) return (b.ts ?? 0) - (a.ts ?? 0)
    return Math.abs(a.ts - created) - Math.abs(b.ts - created)
  })
  const title = normalizeMatchText(typeof session.title === 'string' ? session.title : '')
  const firstTurn = turns.find((t) => typeof t.user === 'string' && t.user.trim() !== '')
  const userNorm = firstTurn ? normalizeMatchText(firstTurn.user) : ''
  const headSnippet = userNorm.slice(0, 80)
  const tailSnippet = userNorm.slice(-60)
  for (const file of files.slice(0, 8)) {
    if (!(await existsFile(file.path))) continue
    const text = await readTextFile(file.path, 524_288)
    if (!text) continue
    const parsed = parsePiSessionPrefix(text)
    if (!parsed || typeof parsed.firstInput !== 'number' || parsed.firstInput <= 0) continue
    const firstUserNorm = normalizeMatchText(parsed.firstUser ?? '')
    const titleMatches = title !== '' && parsed.names.some((name) => normalizeMatchText(name) === title)
    const userMatches =
      (headSnippet.length >= 8 && firstUserNorm.includes(headSnippet)) ||
      (tailSnippet.length >= 8 && tailSnippet !== headSnippet && firstUserNorm.includes(tailSnippet))
    if (!titleMatches && !userMatches) continue
    const userTokens = estimateTokens(parsed.firstUser ?? '')
    const raw = parsed.firstInput - userTokens
    return {
      tokens: Math.max(0, Math.round(raw)),
      turn: null,
      clean: true,
      clamped: raw < 0,
      source: 'pi-log',
    }
  }
  return null
}

// ---------- 用量事件：记录每轮数字 ----------

/**
 * @param {string} sessionId
 * @returns {Promise<number | null>}
 */
async function latestTurnNumber(sessionId) {
  try {
    const res = await kettu.call('sessions.read', { id: sessionId, limit: 1 })
    const last = Array.isArray(res?.turns) && res.turns.length > 0 ? res.turns[res.turns.length - 1] : null
    if (last && typeof last.number === 'number') return last.number
    if (typeof res?.total === 'number') return res.total
  } catch {
    // 会话内容读不到时退回用本地记录推算
  }
  return null
}

/**
 * 把一轮结束时的用量写进插件 storage。
 * @param {import('../index').SessionInfo} session
 * @param {unknown} outcome
 * @param {unknown} durationMs
 * @param {import('../index').TurnUsageSummary} usage
 */
async function recordTurnUsage(session, outcome, durationMs, usage) {
  const key = `${USAGE_PREFIX}${session.id}`
  const existing = parseUsageList(await kettu.call('storage.get', key))
  const fromThread = await latestTurnNumber(session.id)
  const n = fromThread ?? (existing.length > 0 ? existing[existing.length - 1].n + 1 : 1)
  /** @type {UsageTurn} */
  const rec = {
    n,
    at: Date.now(),
    model: typeof usage.model === 'string' && usage.model !== '' ? usage.model : null,
    outcome: typeof outcome === 'string' ? outcome : '',
    durationMs: toNumber(durationMs),
    requestCount: toNumberOrNull(usage.requestCount),
    peakContextTokens: toNumberOrNull(usage.peakContextTokens),
    inputTokens: toNumber(usage.inputTokens),
    outputTokens: toNumber(usage.outputTokens),
    reasoningTokens: toNumber(usage.reasoningTokens),
    cacheReadTokens: toNumber(usage.cacheReadTokens),
    cacheWriteTokens: toNumber(usage.cacheWriteTokens),
    estUsd: toNumberOrNull(usage.estUsd),
  }
  const next = existing.filter((item) => item.n !== n)
  next.push(rec)
  next.sort((a, b) => a.n - b.n)
  if (next.length > USAGE_KEEP_TURNS) next.splice(0, next.length - USAGE_KEEP_TURNS)
  await kettu.call('storage.set', key, { v: 1, turns: next })
}

// ---------- 页面块 ----------

/** @param {UiState} state */
function ledgerButtonsBlock(state) {
  /** @type {ViewAction[]} */
  const actions = [
    { id: 'ledger-fee', label: '费用', icon: 'tag' },
    { id: 'ledger-window', label: '窗口占用', icon: 'chart' },
  ]
  for (const action of actions) {
    if (
      (action.id === 'ledger-fee' && state.ledger === 'fee') ||
      (action.id === 'ledger-window' && state.ledger === 'window')
    ) {
      action.primary = true
    }
  }
  return /** @type {import('../index').ButtonsBlock} */ ({ type: 'buttons', id: 'ledger-tabs', actions })
}

/**
 * @typedef {{ hit: number, miss: number, out: number, input: number, total: number, req: number | null, peak: number | null }} UsageFigures
 */

/**
 * Token 用量三分类（和 DeepSeek 一致）：
 * 输入·缓存命中 = cacheReadTokens；输入·未命中 = inputTokens + cacheWriteTokens；输出 = outputTokens。
 * @param {UsageTurn} u
 * @returns {UsageFigures}
 */
function usageFigures(u) {
  const hit = Math.max(0, u.cacheReadTokens)
  const miss = Math.max(0, u.inputTokens) + Math.max(0, u.cacheWriteTokens)
  const out = Math.max(0, u.outputTokens)
  const input = hit + miss
  return {
    hit,
    miss,
    out,
    input,
    total: input + out,
    req: typeof u.requestCount === 'number' ? u.requestCount : null,
    peak: typeof u.peakContextTokens === 'number' ? u.peakContextTokens : null,
  }
}

/**
 * 一张列表卡片放若干条构成行：标题 + 测量口径徽标 + 占比副行 + 末尾 token 数 + 细条。
 * @param {PageBlock[]} blocks
 * @param {string} id
 * @param {{ label: string, tokens: number, badge?: import('../index').ViewBadge }[]} rows
 * @param {number} total
 * @param {import('../index').ViewBadge['tone'][]} tones
 * @param {string} shareLabel
 */
function addUsageList(blocks, id, rows, total, tones, shareLabel) {
  /** @type {import('../index').ListBlock} */
  const block = {
    type: 'list',
    id,
    rows: rows.map((row, index) => {
      const share = total > 0 ? row.tokens / total : 0
      return {
        id: `${id}-${index}`,
        title: row.label,
        badges: row.badge ? [row.badge] : undefined,
        subtitle: `${shareLabel} ${fmtPct(share)}`,
        end: `${fmtTokens(row.tokens)} token`,
        progress: { done: share, total: 1, tone: tones[index] ?? 'neutral' },
      }
    }),
  }
  blocks.push(block)
}

/**
 * 窗口占用构成：固定 + 历史 + 工具 + 消息，差额单列为「未知」；总用量为实测时按实测对齐。
 * @param {import('../index').SessionTurn} turn
 * @param {number} n
 * @param {import('../index').SessionTurn[]} turns
 * @param {number} fixedBase
 * @param {number | null} totalReal
 */
function windowComposition(turn, n, turns, fixedBase, totalReal) {
  const history = estimateHistoryBefore(turns, n)
  const tools = toolTokensOf(turn)
  const message = estimateTokens(turn.user)
  let fixed = fixedBase
  let h = history
  let tl = tools
  let msg = message
  let unknown = 0
  let total = fixed + h + tl + msg
  if (typeof totalReal === 'number' && totalReal > 0) {
    const known = fixed + h + tl + msg
    if (known > totalReal) {
      const k = totalReal / known
      fixed *= k
      h *= k
      tl *= k
      msg *= k
      total = totalReal
    } else {
      unknown = totalReal - known
      total = totalReal
    }
  }
  return { fixed, history: h, tools: tl, message: msg, unknown, total }
}

/** @param {UsageTurn[]} list @param {string} id */
function makeFeeTable(list, id) {
  /** @type {import('../index').TableBlock} */
  const table = {
    type: 'table',
    id,
    columns: [
      { key: 'turn', label: '轮次' },
      { key: 'hit', label: '缓存命中', align: 'end' },
      { key: 'miss', label: '未命中', align: 'end' },
      { key: 'out', label: '输出', align: 'end' },
    ],
    rows: list.map((u) => {
      const f = usageFigures(u)
      return {
        id: `fee-turn-${u.n}`,
        cells: {
          turn: { value: `第 ${u.n} 轮`, note: `${f.req ?? '—'} 次请求` },
          hit: {
            value: fmtTokens(f.hit),
            note: f.input > 0 ? `占输入 ${fmtPct(f.hit / f.input)}` : '—',
          },
          miss: fmtTokens(f.miss),
          out: fmtTokens(f.out),
        },
      }
    }),
  }
  return table
}

/** @param {UsageTurn[]} list @param {number | null} windowTokens @param {string} id */
function makeWindowTurnsTable(list, windowTokens, id) {
  /** @type {import('../index').TableBlock} */
  const table = {
    type: 'table',
    id,
    columns: [
      { key: 'turn', label: '轮次' },
      { key: 'peak', label: '窗口占用', align: 'end' },
      { key: 'share', label: '占窗口', align: 'end' },
    ],
    rows: list.map((u) => {
      const peak = typeof u.peakContextTokens === 'number' ? u.peakContextTokens : null
      return {
        id: `win-turn-${u.n}`,
        cells: {
          turn: { value: `第 ${u.n} 轮`, note: `${u.requestCount ?? '—'} 次请求` },
          peak: peak !== null ? fmtTokens(peak) : '—',
          share: peak !== null && windowTokens ? fmtPct(peak / windowTokens) : '—',
        },
      }
    }),
  }
  return table
}

/**
 * @param {UsageTurn[]} usageDesc
 */
function makeFeeTurnFolds(usageDesc) {
  /** @type {PageBlock[]} */
  const blocks = [makeFeeTable(usageDesc.slice(0, RECENT_TURNS_SHOWN), 'fee-turns-recent')]
  const older = usageDesc.slice(RECENT_TURNS_SHOWN)
  if (older.length > 0) {
    blocks.push({
      type: 'disclosure',
      id: 'fee-turns-all',
      title: `展开全部 ${usageDesc.length} 轮`,
      note: `其余 ${older.length} 轮`,
      open: false,
      blocks: [makeFeeTable(older, 'fee-turns-older')],
    })
  }
  return blocks
}

/**
 * @param {UsageTurn[]} usageDesc
 * @param {number | null} windowTokens
 */
function makeWindowTurnFolds(usageDesc, windowTokens) {
  /** @type {PageBlock[]} */
  const blocks = [makeWindowTurnsTable(usageDesc.slice(0, RECENT_TURNS_SHOWN), windowTokens, 'window-turns-recent')]
  const older = usageDesc.slice(RECENT_TURNS_SHOWN)
  if (older.length > 0) {
    blocks.push({
      type: 'disclosure',
      id: 'window-turns-all',
      title: `展开全部 ${usageDesc.length} 轮`,
      note: `其余 ${older.length} 轮`,
      open: false,
      blocks: [makeWindowTurnsTable(older, windowTokens, 'window-turns-older')],
    })
  }
  return blocks
}

/**
 * 构造账单页。
 * @param {import('../index').ViewRequest} request
 * @returns {Promise<PageViewData>}
 */
async function billData(request) {
  const context = request.context
  const session = context?.session
  /** @type {PageBlock[]} */
  const blocks = []

  if (!session) {
    blocks.push({
      type: 'empty',
      title: '在会话侧边栏里打开',
      description: '上下文账单只显示当前会话；请从会话右侧面板的插件分组里打开「上下文分析器」。',
      icon: 'chart',
    })
    return { blocks }
  }

  const uiKey = `${UI_PREFIX}${session.id}`
  const state = parseUiState(await kettu.call('storage.get', uiKey))
  const usage = parseUsageList(await kettu.call('storage.get', `${USAGE_PREFIX}${session.id}`))
  const usageByNumber = new Map(usage.map((u) => [u.n, u]))
  const latestUsage = [...usage].reverse().find((u) => typeof u.peakContextTokens === 'number') ?? null
  const rawModel = session.model ?? latestUsage?.model ?? null
  const model = shortModel(rawModel)
  const agent = typeof session.agent === 'string' ? session.agent : ''
  const isPi = agent === 'pi' || agent.startsWith('pi~')
  let windowTokens = null
  if (isPi) {
    const hit = (await resolveModelWindow(session.model)) ?? (await resolveModelWindow(latestUsage?.model))
    if (hit) windowTokens = hit.window
  }

  // 标题 + 口径切换（模型/窗口信息由视图顶栏 scope 显示，不在正文重复）
  blocks.push({
    type: 'heading',
    level: 1,
    text: '上下文账单',
    icon: 'chart',
  })
  blocks.push(ledgerButtonsBlock(state))

  /** @type {string[]} */
  const scope = [model ?? '模型未知', windowTokens !== null ? `模型窗口 ${fmtTokens(windowTokens)}` : '模型窗口未知']

  const footer = () =>
    blocks.push({
      type: 'text',
      muted: true,
      text:
        '「实测」来自 Kettu 记录；「估算」按字数粗算（约 ±10%）。' +
        `换算：中文 1 字 ≈ ${ZH_TOKENS_PER_CHAR} token；英文/数字/符号 ${EN_CHARS_PER_TOKEN} 字符 ≈ 1 token（工具输出同）。`,
    })

  // ===== 费用口径 =====
  if (state.ledger === 'fee') {
    if (usage.length === 0) {
      blocks.push({
        type: 'notice',
        tone: 'warning',
        title: '还没有用量记录',
        text: 'Kettu 只在每轮结束时报告用量；插件装好并跑完至少一轮后，这里才会出现费用数字。',
      })
      footer()
      return { blocks, scope }
    }

    // 最新一轮
    const last = usage[usage.length - 1]
    const lf = usageFigures(last)
    blocks.push({
      type: 'heading',
      level: 3,
      text: '最新一轮',
      description: `第 ${last.n} 轮${lf.req !== null ? ` · ${lf.req} 次请求合计` : ''}`,
    })
    addUsageList(
      blocks,
      'fee-latest',
      [
        { label: '输入 · 缓存命中', tokens: lf.hit },
        { label: '输入 · 缓存未命中', tokens: lf.miss },
        { label: '输出', tokens: lf.out },
      ],
      lf.total,
      ['info', 'warning', 'success'],
      '占全部',
    )
    const rate = lf.input > 0 ? fmtPct(lf.hit / lf.input) : '—'
    blocks.push({
      type: 'text',
      text: `**合计 ${fmtTokens(lf.total)} token** · 输入 ${fmtTokens(lf.input)}${lf.req !== null ? ` · ${lf.req} 次请求` : ''} · 缓存命中率 **${rate}**`,
    })
    let lastNote = ''
    if (lf.req !== null && lf.req > 1) {
      lastNote =
        `这一轮发了 ${lf.req} 次请求，同样的内容重复计费：输入合计 ${fmtTokens(lf.input)}` +
        (lf.peak !== null ? `，大于窗口占用的 ${fmtTokens(lf.peak)}` : '') +
        '。输出另算；缓存命中只影响价格和速度。'
    } else if (lf.req === 1) {
      lastNote =
        `这一轮只发 1 次请求：输入 ${fmtTokens(lf.input)}` +
        (lf.peak !== null ? `，等于窗口占用 ${fmtTokens(lf.peak)}` : '') +
        '。'
    }
    if (lastNote) blocks.push({ type: 'text', muted: true, text: lastNote })

    // 会话汇总（费用可相加）
    const sumHit = usage.reduce((sum, u) => sum + usageFigures(u).hit, 0)
    const sumMiss = usage.reduce((sum, u) => sum + usageFigures(u).miss, 0)
    const sumOut = usage.reduce((sum, u) => sum + usageFigures(u).out, 0)
    const sumInput = sumHit + sumMiss
    const sumTotal = sumInput + sumOut
    const allReq = usage.every((u) => typeof u.requestCount === 'number')
    const sumReq = usage.reduce((sum, u) => sum + (u.requestCount ?? 0), 0)
    blocks.push({
      type: 'heading',
      level: 3,
      text: '会话汇总',
      description: `${usage.length} 轮${allReq ? ` · ${sumReq} 次请求` : ''}`,
    })
    addUsageList(
      blocks,
      'fee-summary',
      [
        { label: '输入 · 缓存命中', tokens: sumHit },
        { label: '输入 · 缓存未命中', tokens: sumMiss },
        { label: '输出', tokens: sumOut },
      ],
      sumTotal,
      ['info', 'warning', 'success'],
      '占全部',
    )
    blocks.push({
      type: 'text',
      text: `**合计 ${fmtTokens(sumTotal)} token** · 输入 ${fmtTokens(sumInput)} · 缓存命中率 **${sumInput > 0 ? fmtPct(sumHit / sumInput) : '—'}**`,
    })
    blocks.push({
      type: 'text',
      muted: true,
      text: '只统计插件记录到的轮次，三类数字实测相加。缓存命中率 = 缓存命中 ÷ 全部输入。输出不算窗口占用；缓存命中只影响价格和速度。',
    })

    // 费用附加折叠
    const desc = [...usage].reverse()
    const lastF = usageFigures(last)
    const lastRate = lastF.input > 0 ? fmtPct(lastF.hit / lastF.input) : '—'
    /** @type {import('../index').ChartBlock} */
    const trendChart = {
      type: 'chart',
      chart: 'stacked-bar',
      size: 'small',
      labels: usage.map((u) => `第${u.n}轮`),
      series: [
        { name: '输入 · 缓存命中', values: usage.map((u) => usageFigures(u).hit) },
        { name: '输入 · 缓存未命中', values: usage.map((u) => usageFigures(u).miss) },
        { name: '输出', values: usage.map((u) => usageFigures(u).out) },
      ],
    }
    blocks.push({
      type: 'disclosure',
      id: 'fee-trend',
      title: '每轮 Token 用量走势',
      note: `${usage.length} 轮 · 堆叠显示`,
      icon: 'chart',
      open: false,
      blocks: [
        trendChart,
        {
          type: 'text',
          muted: true,
          text: `最近一轮（第 ${last.n} 轮）合计 ${fmtTokens(lastF.total)} token · 缓存命中 ${fmtTokens(lastF.hit)} · 未命中 ${fmtTokens(lastF.miss)} · 输出 ${fmtTokens(lastF.out)} · 缓存命中率 ${lastRate}。每根柱是一轮全部请求合计，请求次数越多柱越高。`,
        },
      ],
    })
    blocks.push({
      type: 'disclosure',
      id: 'fee-turns',
      title: '历史轮次 Token 用量明细',
      note: `${usage.length} 轮 · 默认最近 ${RECENT_TURNS_SHOWN} 轮`,
      icon: 'list',
      open: false,
      blocks: makeFeeTurnFolds(desc),
    })
    footer()
    return { blocks, scope }
  }

  // ===== 窗口占用口径 =====
  const read = await readSessionTurns(session.id)
  if (read.error) {
    blocks.push({
      type: 'notice',
      tone: 'danger',
      title: '读不到会话记录',
      text: `读取这个会话的轮次失败：${truncate(read.error, 300)}`,
    })
    return { blocks, actions: [{ id: 'retry', label: '重试', icon: 'reload', primary: true }] }
  }
  if (read.turns.length === 0) {
    blocks.push({
      type: 'empty',
      title: '这个会话还没有对话',
      description: '聊完一轮后回到这里，就能看到每轮上下文用了多少、都花在哪。',
      icon: 'chart',
    })
    return { blocks }
  }
  const turns = read.turns
  const turnsByNumber = new Map(turns.map((t) => [t.number, t]))
  const focus = (latestUsage && turnsByNumber.get(latestUsage.n)) || turns[turns.length - 1]
  const focusUsage = usageByNumber.get(focus.number) ?? null
  const totalReal = typeof focusUsage?.peakContextTokens === 'number' ? focusUsage.peakContextTokens : null
  const scan = await scanFixed(session)

  if (!scan.supported) {
    blocks.push({
      type: 'notice',
      tone: 'info',
      title: '只适配了 pi 会话',
      text: `这个会话的 agent 是「${session.agent || '未知'}」。0.1.0 只适配 pi：固定开销明细与模型窗口暂缺；其他 harness 以后逐个加适配器。`,
    })
  }
  if (read.truncated) {
    blocks.push({
      type: 'notice',
      tone: 'info',
      title: '会话记录很长',
      text: `只读了最近约 ${turns.length} 轮（最多 ${MAX_TURN_PAGES} 页）；工具排行与历史估算基于已读部分。`,
    })
  }
  if (usage.length === 0) {
    blocks.push({
      type: 'notice',
      tone: 'warning',
      title: '还没有用量记录',
      text: 'Kettu 只在每轮结束时报告用量；插件装好并跑完至少一轮后，这里才有窗口占用实测和走势。下面按会话记录估算。',
    })
  }

  // 固定开销：实测 + 扫描分项
  const fixedMeasured =
    (scan.supported ? await estimateFixedFromPiSession(session, turns) : null) ?? measureFixed(turns, usage)
  const fixedBase = fixedMeasured ? fixedMeasured.tokens : scan.scannedSum
  const systemTokens = fixedMeasured !== null ? Math.max(0, fixedMeasured.tokens - scan.scannedSum) : null
  /** @type {FixedItem[]} */
  const fixedItems = []
  if (scan.supported) {
    fixedItems.push({
      key: 'system',
      label: '系统提示词 + 内置工具说明',
      tokens: systemTokens,
      path: 'pi 内置（未逐项扫描）',
      note:
        fixedMeasured === null
          ? '还没有实测（插件装好后跑完一轮再校正）'
          : fixedMeasured.source === 'pi-log'
            ? '总开销减去其他项后剩下的部分（按首条请求实测校正）'
            : fixedMeasured.clean
              ? `总开销减去其他项后剩下的部分（按第 ${fixedMeasured.turn} 轮反推）`
              : `总开销减去其他项后剩下的部分（按第 ${fixedMeasured.turn} 轮近似，该轮含工具循环）`,
    })
    for (const item of scan.items) fixedItems.push(item)
  }
  if (fixedMeasured?.clamped) {
    blocks.push({
      type: 'notice',
      tone: 'warning',
      title: '固定开销反推偏低',
      text:
        fixedMeasured.source === 'pi-log'
          ? '首条用户消息估算超过首个请求的输入 token，已按 0 处理。'
          : `按第 ${fixedMeasured.turn} 轮反推得到负数，已按 0 处理；可能是历史对话估算偏高，或该轮上下文被压缩过。`,
    })
  }

  const comp = windowComposition(focus, focus.number, turns, fixedBase, totalReal)
  blocks.push({
    type: 'heading',
    level: 3,
    text: '最新一轮',
    description: `第 ${focus.number} 轮`,
  })
  const windowShare = windowTokens ? comp.total / windowTokens : null
  blocks.push({
    type: 'stats',
    items: [
      {
        label: '窗口占用',
        value: totalReal !== null ? fmtTokens(comp.total) : `≈${fmtTokens(comp.total)}`,
        icon: 'database',
        note: totalReal !== null ? '实测' : '估算（按会话记录）',
      },
      {
        label: '占模型窗口',
        value:
          windowShare !== null
            ? totalReal !== null
              ? fmtPct(windowShare)
              : `≈${fmtPct(windowShare)}`
            : '—',
        icon: 'chart',
        note: windowTokens !== null ? `模型窗口 ${fmtTokens(windowTokens)} token` : '未找到模型窗口',
      },
    ],
  })
  addUsageList(
    blocks,
    'window-comp',
    [
      {
        label: '固定开销',
        tokens: comp.fixed,
        badge: { text: fixedMeasured ? '实测' : '估算', tone: fixedMeasured ? 'info' : 'neutral' },
      },
      { label: '历史对话', tokens: comp.history, badge: { text: '估算', tone: 'neutral' } },
      { label: '工具输出', tokens: comp.tools, badge: { text: '估算', tone: 'neutral' } },
      { label: '本轮消息', tokens: comp.message, badge: { text: '估算', tone: 'neutral' } },
      { label: '未知', tokens: comp.unknown, badge: { text: '估算', tone: 'neutral' } },
    ],
    comp.total,
    ['neutral', 'info', 'warning', 'success', 'neutral'],
    '占窗口',
  )
  blocks.push({
    type: 'text',
    muted: true,
    text: '取这一轮最大一次请求的输入（缓存命中 + 未命中都算）。固定开销实测，其余按字数估算（±10%）；「未知」是暂时找不到出处的部分。',
  })

  if (fixedMeasured !== null) {
    const firstPeak = usage.find((u) => typeof u.peakContextTokens === 'number') ?? null
    if (firstPeak && typeof firstPeak.peakContextTokens === 'number' && firstPeak.peakContextTokens > 0) {
      blocks.push({
        type: 'notice',
        tone: 'info',
        title: `固定开销占第 ${firstPeak.n} 轮窗口的 ${fmtPct(fixedMeasured.tokens / firstPeak.peakContextTokens)}`,
        text: `每轮约 ${fmtTokens(fixedMeasured.tokens)} token · 不随轮次变`,
      })
    }
  }

  // 窗口附加折叠：走势 / 历史轮次 / 工具输出排行 / 固定开销明细
  const recorded = usage.filter((u) => typeof u.peakContextTokens === 'number' && turnsByNumber.has(u.n))
  /** @type {PageBlock[]} */
  const trendBlocks = []
  if (recorded.length === 0) {
    trendBlocks.push({ type: 'text', muted: true, text: '暂无用量记录（插件装好后聊完一轮才有）。' })
  } else {
    const comps = recorded.map((u) =>
      windowComposition(
        /** @type {import('../index').SessionTurn} */ (turnsByNumber.get(u.n)),
        u.n,
        turns,
        fixedBase,
        typeof u.peakContextTokens === 'number' ? u.peakContextTokens : null,
      ),
    )
    /** @type {import('../index').ChartBlock} */
    const chart = {
      type: 'chart',
      chart: 'stacked-bar',
      size: 'small',
      labels: recorded.map((u) => `第${u.n}轮`),
      series: [
        { name: '固定开销', values: comps.map((c) => c.fixed) },
        { name: '历史对话', values: comps.map((c) => c.history) },
        { name: '工具输出', values: comps.map((c) => c.tools) },
        { name: '本轮消息', values: comps.map((c) => c.message) },
        { name: '未知', values: comps.map((c) => c.unknown) },
      ],
    }
    trendBlocks.push(chart, {
      type: 'text',
      muted: true,
      text: `每根柱是一轮的窗口占用，从下往上堆 5 类内容；每轮单独看，不能相加。固定开销每轮约 ${fmtTokens(fixedBase)} token。`,
    })
  }
  blocks.push({
    type: 'disclosure',
    id: 'window-trend',
    title: '每轮窗口占用走势',
    note: `${recorded.length} 轮 · 5 类堆叠`,
    icon: 'chart',
    open: false,
    blocks: trendBlocks,
  })

  const usageDesc = [...usage].sort((a, b) => b.n - a.n)
  blocks.push({
    type: 'disclosure',
    id: 'window-turns',
    title: '历史轮次窗口占用',
    note: `${usage.length} 轮 · 默认最近 ${RECENT_TURNS_SHOWN} 轮`,
    icon: 'list',
    open: false,
    blocks:
      usageDesc.length === 0
        ? [{ type: 'text', muted: true, text: '暂无用量记录。' }]
        : makeWindowTurnFolds(usageDesc, windowTokens),
  })

  const toolStats = groupTools(turns)
  /** @type {PageBlock[]} */
  const toolBlocks = []
  if (toolStats.groups.length === 0) {
    toolBlocks.push({ type: 'text', muted: true, text: '这个会话还没有工具调用输出。' })
  } else {
    const shown = toolStats.groups.slice(0, TOP_TOOL_ROWS)
    const rest = toolStats.groups.slice(TOP_TOOL_ROWS)
    /** @type {import('../index').ListBlock} */
    const toolList = {
      type: 'list',
      id: 'tools',
      rows: shown.map((group, index) => {
        const maxTokens = estimateToolTokens(group.topChars)
        const maxNote =
          group.topTitle && group.topTitle.trim() !== group.label
            ? `最大一次 ${fmtTokens(maxTokens)} token · ${truncate(group.topTitle, 28)}`
            : `最大一次 ${fmtTokens(maxTokens)} token`
        return {
          id: `tool-${index}`,
          title: group.label,
          subtitle: `占 ${fmtPct(group.share)} · ${fmtInt(group.calls)} 次调用 · ${maxNote}`,
          end: `${fmtTokens(group.tokens)} token`,
          progress: { done: group.share, total: 1, tone: 'warning' },
        }
      }),
    }
    if (rest.length > 0) {
      const restChars = rest.reduce((sum, g) => sum + g.chars, 0)
      const restCalls = rest.reduce((sum, g) => sum + g.calls, 0)
      const restShare = toolStats.totalChars > 0 ? restChars / toolStats.totalChars : 0
      toolList.rows.push({
        id: 'tool-rest',
        title: `其余 ${rest.length} 类`,
        subtitle: `占 ${fmtPct(restShare)} · ${fmtInt(restCalls)} 次调用`,
        end: `${fmtTokens(estimateToolTokens(restChars))} token`,
        progress: { done: restShare, total: 1, tone: 'neutral' },
      })
    }
    toolBlocks.push(toolList)
    toolBlocks.push({ type: 'text', muted: true, text: '按输出字数粗算；列出前 5 类，其余合并。' })
  }
  blocks.push({
    type: 'disclosure',
    id: 'tools-fold',
    title: '工具输出排行',
    note: `整个会话 · ${fmtTokens(toolStats.totalTokens)} token · ${toolStats.groups.reduce((sum, g) => sum + g.calls, 0)} 次调用`,
    icon: 'tool',
    open: false,
    blocks: toolBlocks,
  })

  if (scan.supported) {
    /** @type {import('../index').ListBlock} */
    const fixedList = {
      type: 'list',
      id: 'fixed-items',
      rows: fixedItems.map((item) => {
        const share = item.tokens !== null && fixedBase > 0 ? item.tokens / fixedBase : 0
        const detail = [item.note, shortPath(item.path, 56)].filter(Boolean).join(' · ')
        return {
          id: `fixed-${item.key}`,
          title: item.label,
          subtitle: `${item.tokens !== null ? `占 ${fmtPct(share)}` : '占比 —'}${detail ? ` · ${truncate(detail, 120)}` : ''}`,
          end: item.tokens !== null ? `${fmtTokens(item.tokens)} token` : '—',
          progress:
            item.tokens !== null ? { done: share, total: 1, tone: item.key === 'system' ? 'info' : 'neutral' } : undefined,
        }
      }),
    }
    fixedList.rows.push({
      id: 'fixed-total',
      title: fixedMeasured !== null ? '合计（按真实总量校正）' : '合计（扫描估算）',
      subtitle: fixedBase > 0 ? '占 100%' : '—',
      end: `${fmtTokens(fixedBase)} token`,
      progress: fixedBase > 0 ? { done: 1, total: 1, tone: 'info' } : undefined,
    })
    blocks.push({
      type: 'disclosure',
      id: 'fixed',
      title: '固定开销明细',
      note: `每轮一样 · ${fmtTokens(fixedBase)} token`,
      icon: 'settings',
      open: false,
      blocks: [
        fixedList,
        {
          type: 'text',
          muted: true,
          text:
            '合计实测：用 pi 会话第一条请求的输入减去第一条用户消息的估算。其余项按配置扫描粗估；第一项是总开销减去其他项后的余额，含读不到的工具说明等。固定开销属于窗口内容，无法拆分缓存。',
        },
      ],
    })
  }

  footer()
  return {
    blocks,
    scope,
  }
}

// ---------- 事件接线 ----------

kettu.on('session.turnEnded', async ({ session, outcome, durationMs, usage }) => {
  if (!session || !usage) return
  try {
    await recordTurnUsage(session, outcome, durationMs, usage)
    await kettu.call('views.refresh', { view: 'bill' })
  } catch (error) {
    console.error('context-analyzer: 记录用量失败', errorMessage(error))
  }
})

kettu.on('view.data', async (request) => {
  if (request.view !== 'bill') return undefined
  return billData(request)
})

kettu.on('view.action', async ({ view, action, context }) => {
  if (view !== 'bill') return undefined
  const session = context?.session
  if (!session) return undefined
  if (action === 'retry') return undefined
  /** @type {UiState} */
  let next
  if (action === 'ledger-fee') next = { ledger: 'fee' }
  else if (action === 'ledger-window') next = { ledger: 'window' }
  else return { error: `没有这个动作 ${action}` }
  await kettu.call('storage.set', `${UI_PREFIX}${session.id}`, next)
  return undefined
})

exports.__internals = {
  estimateTokens,
  estimateToolTokens,
  findWindowDeep,
  resolveModelWindow,
  parsePiSessionPrefix,
  piSessionDirFor,
  estimateFixedFromPiSession,
  piInstallInfo,
  shortModel,
  parseFrontmatter,
  skillBlock,
  toolLabelOf,
  parseUsageList,
  parseUiState,
  measureFixed,
  detectDrops,
  groupTools,
  topOutputs,
  estimateHistoryBefore,
  turnTokens: turnContentEstimate,
  toolTokensOf,
  biggestSourceOfTurn,
  fmtInt,
  fmtTokens,
  fmtPct,
  billData,
  recordTurnUsage,
  scanFixed,
  resetCaches,
}
