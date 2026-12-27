import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

const SESSION = {
  id: 's1',
  title: '测试会话',
  project: '/tmp/proj',
  projectKey: 'p1',
  projectName: 'proj',
  projectPath: '/tmp/proj',
  agent: 'pi',
  state: 'closed',
  doing: null,
  parentId: null,
  createdAt: 1,
  updatedAt: 2,
  archived: false,
  origin: 'user',
  model: 'opencode-go/deepseek-v4.1-flash',
  effort: 'high',
  mode: 'auto',
  branch: null,
  pullRequests: [],
  attention: 'none',
  waiting: 0,
  activity: null,
  plan: null,
  background: null,
  turnStartedAt: null,
  lastTurn: null,
}

const PI_VERSION = '1.12.0'
const PI_DATA_DIR = `~/.pi/agent/install/releases/${PI_VERSION}/node_modules/@earendil-works/pi-ai/dist/providers/data`
const PI_DATA_FILE = `${PI_DATA_DIR}/opencode-go.json`
const PROVIDER_DATA = JSON.stringify({
  'openai-completions': {
    'chat:deepseek-v4.1-flash': {
      id: 'deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash',
      contextWindow: 1000000,
      maxTokens: 384000,
    },
  },
})

const USER1 = '请帮我看一下这个文件'
const ASSISTANT1 = '好的，我先看看。'
const USER2 = '再看看别的'
const ASSISTANT2 = '看完了。'
const SKILL_PATH = '~/.pi/agent/skills/demo/SKILL.md'
const SKILL_TEXT = [
  '---',
  'name: demo',
  'description: Demo skill for context analyzer tests',
  '---',
  '',
  '# Demo',
].join('\n')

function tool(id, title, kind, status, outputChars) {
  return {
    id,
    title,
    kind,
    status,
    input: '{}',
    inputChars: 2,
    output: 'x',
    outputChars,
  }
}

function baseTurns() {
  return [
    { number: 1, agent: 'pi', user: USER1, assistant: ASSISTANT1, tools: [] },
    {
      number: 2,
      agent: 'pi',
      user: USER2,
      assistant: ASSISTANT2,
      tools: [
        tool('t1', 'ls -la', 'execute', 'completed', 3800),
        tool('t2', 'read /tmp/a.ts', 'read', 'completed', 760),
        tool('t3', 'get_search_content', 'other', 'completed', 380),
        tool('t4', 'pending tool', 'execute', 'pending', 0),
      ],
    },
  ]
}

function usageRaw(overrides = {}) {
  return {
    v: 1,
    turns: [
      {
        n: 1,
        at: 1000,
        model: 'deepseek-v4.1-flash',
        outcome: 'completed',
        durationMs: 1200,
        requestCount: 1,
        peakContextTokens: 30000,
        inputTokens: 2000,
        outputTokens: 100,
        reasoningTokens: 0,
        cacheReadTokens: 28000,
        cacheWriteTokens: 0,
        estUsd: 0.01,
      },
      {
        n: 2,
        at: 2000,
        model: 'deepseek-v4.1-flash',
        outcome: 'completed',
        durationMs: 2400,
        requestCount: 3,
        peakContextTokens: 42000,
        inputTokens: 5000,
        outputTokens: 250,
        reasoningTokens: 0,
        cacheReadTokens: 36000,
        cacheWriteTokens: 0,
        estUsd: 0.02,
      },
    ],
    ...overrides,
  }
}

function loadPlugin({
  storage = new Map(),
  files = {},
  dirs = {},
  turns = baseTurns(),
  sessionReadError = null,
} = {}) {
  const listeners = {}
  const calls = []
  const refreshes = []
  const state = { storage, files, dirs, turns, sessionReadError }
  globalThis.kettu = {
    call: async (name, ...args) => {
      calls.push([name, ...args])
      if (name === 'storage.get') {
        const key = args[0]
        return state.storage.has(key) ? state.storage.get(key) : null
      }
      if (name === 'storage.set') {
        state.storage.set(args[0], args[1])
        return null
      }
      if (name === 'storage.delete') {
        state.storage.delete(args[0])
        return null
      }
      if (name === 'views.refresh') {
        refreshes.push(args[0])
        return null
      }
      if (name === 'sessions.read') {
        if (state.sessionReadError) throw new Error(state.sessionReadError)
        const opts = args[0] ?? {}
        const all = state.turns
        const pool = all.filter((t) => opts.before === undefined || t.number < opts.before)
        const limit = opts.limit ?? 20
        const slice = pool.slice(Math.max(0, pool.length - limit))
        const moreBefore = pool.length > slice.length ? slice[0].number : null
        const out = { total: all.length, turns: slice, moreBefore }
        if (opts.tools) {
          out.turns = slice.map((t) => ({ ...t }))
        } else {
          out.turns = slice.map((t) => ({ number: t.number, agent: t.agent, user: t.user, assistant: t.assistant }))
        }
        return out
      }
      if (name === 'files.stat') {
        const p = args[0].path
        if (Object.prototype.hasOwnProperty.call(state.files, p)) {
          return { path: p, kind: 'file', size: state.files[p].length, modifiedAt: 0, link: false }
        }
        if (Object.prototype.hasOwnProperty.call(state.dirs, p)) {
          return { path: p, kind: 'folder', size: null, modifiedAt: 0, link: false }
        }
        return null
      }
      if (name === 'files.read') {
        const opts = args[0]
        const content = state.files[opts.path]
        if (content === undefined) throw new Error(`ENOENT ${opts.path}`)
        const offset = opts.offset ?? 0
        const length = opts.length ?? 262144
        const chunk = content.slice(offset, offset + length)
        const nextOffset = offset + length < content.length ? offset + length : null
        return { path: opts.path, size: content.length, offset, nextOffset, version: 'v1', text: chunk }
      }
      if (name === 'files.list') {
        const opts = args[0]
        return { entries: state.dirs[opts.path] ?? [], nextCursor: null, more: false }
      }
      if (name === 'status.set') return null
      throw new Error(`unexpected call ${name}`)
    },
    on: (name, fn) => {
      ;(listeners[name] ??= []).push(fn)
      return () => {}
    },
  }
  delete require.cache[require.resolve('../sh.kettu/main.js')]
  const plugin = require('../sh.kettu/main.js')
  plugin.__internals.resetCaches()
  const emit = async (name, payload) => {
    for (const fn of listeners[name] ?? []) {
      const out = await fn(payload)
      if (out !== undefined) return out
    }
    return undefined
  }
  return { plugin, state, calls, refreshes, emit }
}

function defaultStorage(usage = usageRaw()) {
  return new Map([['usage:s1', usage]])
}

function defaultFiles() {
  return {
    '~/.pi/agent/install/current-version': PI_VERSION,
    [PI_DATA_FILE]: PROVIDER_DATA,
    [SKILL_PATH]: SKILL_TEXT,
  }
}

function defaultDirs() {
  return {
    '~/.pi/agent/skills': [{ path: 'demo', kind: 'folder' }],
    [PI_DATA_DIR]: [{ path: 'opencode-go.json', kind: 'file' }],
  }
}

function viewRequest(overrides = {}) {
  return {
    view: 'bill',
    params: {},
    locale: 'zh-CN',
    context: { session: SESSION, project: { projectKey: 'p1', projectName: 'proj', projectPath: '/tmp/proj' } },
    ...overrides,
  }
}

const blockOf = (view, type) => (view.blocks ?? []).find((b) => b.type === type)
const blocksOf = (view, type) => (view.blocks ?? []).filter((b) => b.type === type)
const statsOf = (view) => blockOf(view, 'stats')?.items ?? []
const foldOf = (view, id) => (view.blocks ?? []).find((b) => b.type === 'disclosure' && b.id === id)
function collectBlockIds(blocks) {
  const ids = []
  for (const block of blocks ?? []) {
    if (block.id) ids.push(block.id)
    if (Array.isArray(block.blocks)) ids.push(...collectBlockIds(block.blocks))
    if (Array.isArray(block.tabs)) for (const tab of block.tabs) ids.push(...collectBlockIds(tab.blocks))
    if (Array.isArray(block.columns)) for (const column of block.columns) ids.push(...collectBlockIds(column.blocks))
  }
  return ids
}
const assertUniqueBlockIds = (view) => {
  const ids = collectBlockIds(view.blocks)
  assert.equal(new Set(ids).size, ids.length, `重复的块 id：${ids.join(', ')}`)
}

// ---------- 纯函数 ----------

test('estimateTokens：中英文分开折算', () => {
  const { estimateTokens, estimateToolTokens, fmtInt, fmtPct } = loadPlugin().plugin.__internals
  assert.equal(estimateTokens(''), 0)
  assert.equal(estimateTokens(null), 0)
  assert.equal(estimateTokens('你好世界'), Math.ceil(4 * 0.65)) // 3
  assert.equal(estimateTokens('hello world'), Math.ceil(11 / 3.8)) // 3
  assert.equal(estimateTokens('abcd'), 2) // 4 / 3.8 = 1.05 -> 2
  assert.equal(estimateTokens('中文' + 'abcdefghij'), Math.ceil(2 * 0.65 + 10 / 3.8)) // 2 + 3 = 5? 1.3+2.63=3.93 -> 4
  assert.equal(estimateToolTokens(3800), 1000)
  assert.equal(estimateToolTokens(0), 0)
  assert.equal(fmtInt(1234567), '1,234,567')
  assert.equal(fmtPct(0.12345), '12.3%')
})

test('fmtTokens：小于 1 万用实际数字，再按万 / 百万 / 亿保留两位小数', () => {
  const { fmtTokens } = loadPlugin().plugin.__internals
  assert.equal(fmtTokens(0), '0')
  assert.equal(fmtTokens(9999), '9,999')
  assert.equal(fmtTokens(10000), '1.00万')
  assert.equal(fmtTokens(42000), '4.20万')
  assert.equal(fmtTokens(999999), '100.00万')
  assert.equal(fmtTokens(1000000), '1.00百万')
  assert.equal(fmtTokens(1250338), '1.25百万')
  assert.equal(fmtTokens(100000000), '1.00亿')
  assert.equal(fmtTokens(123456789), '1.23亿')
})

test('shortModel 与 findWindowDeep：从 pi-ai 模型数据取窗口', () => {
  const { shortModel, findWindowDeep } = loadPlugin().plugin.__internals
  assert.equal(shortModel('opencode-go/deepseek-v4.1-flash'), 'deepseek-v4.1-flash')
  assert.equal(shortModel('  "glm-5.3" '), 'glm-5.3')
  assert.equal(shortModel(''), null)
  const providerData = JSON.parse(PROVIDER_DATA)
  assert.equal(findWindowDeep(providerData, 'deepseek-v4.1-flash'), 1000000)
  assert.equal(findWindowDeep({ x: { m: { id: 'm', limit: { context: 128000 } } } }, 'm'), 128000)
  assert.equal(findWindowDeep(providerData, 'nope'), null)
  assert.equal(findWindowDeep(null, 'm'), null)
})

test('parsePiSessionPrefix / piSessionDirFor：取首请求输入与首条用户消息', () => {
  const { parsePiSessionPrefix, piSessionDirFor } = loadPlugin().plugin.__internals
  assert.equal(piSessionDirFor('/Users/m/CNB/x'), '~/.pi/agent/sessions/--Users-m-CNB-x--')
  assert.equal(piSessionDirFor('/Users/m/Library/Application Support/Kettu/scratch/s1'), '~/.pi/agent/sessions/--Users-m-Library-Application Support-Kettu-scratch-s1--')
  const lines = [
    { type: 'session', id: 'abc', cwd: '/Users/m/CNB/x' },
    { type: 'session_info', name: '测试会话' },
    { type: 'message', message: { role: 'user', content: [{ type: 'text', text: '<kettu-guide>\nhi\n</kettu-guide>\n' + USER1 }] } },
    { type: 'message', message: { role: 'assistant', content: [], usage: { input: 500, cacheRead: 2500, cacheWrite: 100, output: 10 } } },
  ]
    .map((o) => JSON.stringify(o))
    .join('\n')
  const parsed = parsePiSessionPrefix(lines + '\n{"type":"message","message":{"role":"user","content":"later"}')
  assert.equal(parsed.firstInput, 3100)
  assert.ok(parsed.firstUser.includes(USER1))
  assert.deepEqual(parsed.names, ['测试会话'])
  assert.equal(parsePiSessionPrefix('{"type":"message","message":{"role":"user","content":"x"}}'), null)
})

test('view.data：窗口口径下固定开销优先用 pi 会话首请求输入反推', async () => {
  const session = { ...SESSION, id: 's-log', title: '测试日志会话', projectPath: '/tmp/proj2', projectKey: null, createdAt: Date.parse('2026-12-26T16:00:00Z') }
  const dir = '~/.pi/agent/sessions/--tmp-proj2--'
  const file = `${dir}/2026-12-26T16-05-00-000Z_abcdef.jsonl`
  const firstUser = '<kettu-guide>\nYou are working in Kettu.\n</kettu-guide>\n' + USER1
  const log = [
    { type: 'session', id: 'abcdef', cwd: '/tmp/proj2' },
    { type: 'message', message: { role: 'user', content: [{ type: 'text', text: firstUser }] } },
    { type: 'message', message: { role: 'assistant', content: [], usage: { input: 5000, cacheRead: 25000, cacheWrite: 0, output: 100 } } },
  ]
    .map((o) => JSON.stringify(o))
    .join('\n')
  const files = { ...defaultFiles(), [file]: log }
  const dirs = { ...defaultDirs(), [dir]: [{ path: '2026-12-26T16-05-00-000Z_abcdef.jsonl', kind: 'file' }] }
  const storage = new Map([['usage:s-log', usageRaw()], ['ui:s-log', { ledger: 'window' }]])
  const { emit, plugin } = loadPlugin({ storage, files, dirs })
  const out = await emit('view.data', viewRequest({ context: { session, project: null } }))
  const expectedFixed = 30000 - plugin.__internals.estimateTokens(firstUser)
  assert.equal(statsOf(out)[0].value, '4.20万')
  const fixedList = foldOf(out, 'fixed').blocks.find((b) => b.type === 'list')
  const systemRow = fixedList.rows.find((r) => r.id === 'fixed-system')
  const skillTokens = plugin.__internals.estimateTokens(
    '<skills>\n' + plugin.__internals.skillBlock({ name: 'demo', description: 'Demo skill for context analyzer tests', location: SKILL_PATH }) + '</skills>',
  )
  assert.equal(fixedList.rows.find((r) => r.id === 'fixed-total').end, `${plugin.__internals.fmtTokens(expectedFixed)} token`)
  assert.equal(systemRow.end, `${plugin.__internals.fmtTokens(expectedFixed - skillTokens)} token`)
  assert.ok(systemRow.subtitle.includes('总开销减去其他项后剩下的部分'))
})

test('parseFrontmatter 与 skillBlock', () => {
  const { parseFrontmatter, skillBlock } = loadPlugin().plugin.__internals
  const fm = parseFrontmatter(SKILL_TEXT)
  assert.equal(fm.name, 'demo')
  assert.equal(fm.description, 'Demo skill for context analyzer tests')
  const multi = parseFrontmatter('---\nname: "q"\ndescription: >\n  first line\n  second line\ndisable-model-invocation: true\n---\nbody')
  assert.equal(multi.name, 'q')
  assert.equal(multi.description, 'first line second line')
  assert.equal(multi['disable-model-invocation'], 'true')
  assert.equal(parseFrontmatter('# no frontmatter'), null)
  const block = skillBlock({ name: 'a&b', description: 'x<y', location: '~/a/SKILL.md' })
  assert.ok(block.includes('<name>a&amp;b</name>'))
  assert.ok(block.includes('<description>x&lt;y</description>'))
  assert.ok(block.includes('<location>~/a/SKILL.md</location>'))
})

test('toolLabelOf：类别映射与标题里取工具名', () => {
  const { toolLabelOf } = loadPlugin().plugin.__internals
  assert.equal(toolLabelOf({ kind: 'execute', title: 'ls -la' }), 'bash（执行命令）')
  assert.equal(toolLabelOf({ kind: 'read', title: 'Read file /tmp/a' }), 'read（读文件）')
  assert.equal(toolLabelOf({ kind: 'edit', title: 'Edit /tmp/a' }), 'edit / write（改文件）')
  assert.equal(toolLabelOf({ kind: 'search', title: 'Search foo' }), 'grep / find / ls（检索）')
  assert.equal(toolLabelOf({ kind: 'other', title: 'get_search_content' }), 'get_search_content')
  assert.equal(toolLabelOf({ kind: 'other', title: 'mcp__kettu__set_plan' }), 'mcp__kettu__set_plan')
  assert.equal(toolLabelOf({ kind: 'other', title: 'MCP: kettu / set_plan' }), 'mcp__kettu__set_plan')
  assert.equal(toolLabelOf({ kind: 'other', title: 'Subagent: explore worker' }), 'subagent')
  assert.equal(toolLabelOf({ kind: 'other', title: 'Run something weird here' }), '其他工具')
  assert.equal(toolLabelOf({}), '其他工具')
})

test('measureFixed：优先用无工具循环的轮次反推', () => {
  const { measureFixed, estimateTokens } = loadPlugin().plugin.__internals
  const turns = baseTurns()
  const usage = usageRaw().turns
  const fixed = measureFixed(turns, usage)
  assert.deepEqual(fixed, {
    tokens: 30000 - estimateTokens(USER1),
    turn: 1,
    clean: true,
    clamped: false,
    source: 'turn',
  })
  // 第一轮有工具循环时退回全内容扣除，并标 clean: false
  const dirtyUsage = usage.map((u) => ({ ...u, requestCount: 2 }))
  const dirty = measureFixed(turns, dirtyUsage)
  assert.equal(dirty.clean, false)
  assert.equal(dirty.turn, 1)
  assert.equal(
    dirty.tokens,
    30000 - (estimateTokens(USER1) + estimateTokens(ASSISTANT1) + 0),
  )
  assert.equal(measureFixed(turns, []), null)
  assert.equal(measureFixed([], usage), null)
})

test('detectDrops：下降超过 15% 且超过 5000 token 才算疑似压缩', () => {
  const { detectDrops } = loadPlugin().plugin.__internals
  assert.deepEqual(
    detectDrops([
      { n: 1, peakContextTokens: 100000 },
      { n: 2, peakContextTokens: 70000 },
      { n: 3, peakContextTokens: 55000 },
    ]),
    [{ n: 2, from: 100000, to: 70000 }, { n: 3, from: 70000, to: 55000 }],
  )
  assert.equal(
    detectDrops([
      { n: 1, peakContextTokens: 10000 },
      { n: 2, peakContextTokens: 6000 },
    ]).length,
    0,
  )
  assert.equal(
    detectDrops([
      { n: 1, peakContextTokens: 100000 },
      { n: 2, peakContextTokens: 90000 },
    ]).length,
    0,
  )
})

test('groupTools / topOutputs：跳过未完成的工具，按字符算 token', () => {
  const { groupTools, topOutputs } = loadPlugin().plugin.__internals
  const turns = baseTurns()
  const stats = groupTools(turns)
  assert.equal(stats.totalChars, 4940)
  assert.equal(stats.totalTokens, Math.ceil(4940 / 3.8))
  assert.deepEqual(
    stats.groups.map((g) => [g.label, g.calls, g.chars, g.tokens]),
    [
      ['bash（执行命令）', 1, 3800, 1000],
      ['read（读文件）', 1, 760, 200],
      ['get_search_content', 1, 380, 100],
    ],
  )
  assert.equal(stats.groups[0].topTitle, 'ls -la')
  assert.ok(Math.abs(stats.groups[0].share - 3800 / 4940) < 1e-9)
  const top = topOutputs(turns, 2)
  assert.deepEqual(top.map((t) => [t.label, t.title, t.tokens, t.turn]), [
    ['bash（执行命令）', 'ls -la', 1000, 2],
    ['read（读文件）', 'read /tmp/a.ts', 200, 2],
  ])
})

// ---------- 事件：记录用量 ----------

test('session.turnEnded：把这一轮的用量写进 storage 并刷新面板', async () => {
  const { state, refreshes, emit } = loadPlugin({ storage: new Map() })
  state.turns = baseTurns()
  const usage = {
    model: 'deepseek-v4.1-flash',
    accountKey: 'opencode-go',
    requestCount: 3,
    peakContextTokens: 42000,
    inputTokens: 200,
    outputTokens: 100,
    reasoningTokens: 12,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: null,
    estUsd: 0.02,
  }
  await emit('session.turnEnded', { session: SESSION, outcome: 'completed', durationMs: 2400, usage })
  const stored = state.storage.get('usage:s1')
  assert.equal(stored.v, 1)
  assert.equal(stored.turns.length, 1)
  assert.equal(stored.turns[0].n, 2) // sessions.read 最新轮次号
  assert.equal(stored.turns[0].peakContextTokens, 42000)
  assert.equal(stored.turns[0].requestCount, 3)
  assert.equal(stored.turns[0].reasoningTokens, 12)
  assert.deepEqual(refreshes, [{ view: 'bill' }])
  // usage 为空时不记录
  await emit('session.turnEnded', { session: SESSION, outcome: 'failed', durationMs: 10, usage: null })
  assert.equal(state.storage.get('usage:s1').turns.length, 1)
})

test('session.turnEnded：没有 usage 字段的事件不影响 storage', async () => {
  const { state, emit } = loadPlugin({ storage: new Map() })
  await emit('session.turnEnded', { session: SESSION, outcome: 'failed', durationMs: 10 })
  assert.equal(state.storage.size, 0)
})

// ---------- 页面 ----------

test('parseUiState：默认费用，可切窗口占用', () => {
  const { parseUiState } = loadPlugin().plugin.__internals
  assert.deepEqual(parseUiState(null), { ledger: 'fee' })
  assert.deepEqual(parseUiState({ mode: 'all', turn: 3 }), { ledger: 'fee' })
  assert.deepEqual(parseUiState({ ledger: 'window' }), { ledger: 'window' })
  assert.deepEqual(parseUiState({ ledger: 'nope' }), { ledger: 'fee' })
})

test('view.data：没有会话时给出空状态', async () => {
  const { emit } = loadPlugin()
  const out = await emit('view.data', { view: 'bill', params: {}, locale: 'zh-CN' })
  assert.equal(out.blocks[0].type, 'empty')
  assert.equal(out.blocks[0].title, '在会话侧边栏里打开')
})

test('view.data：费用口径默认显示最新一轮与会话汇总 + 两个折叠', async () => {
  const { emit, plugin } = loadPlugin({ storage: defaultStorage(), files: defaultFiles(), dirs: defaultDirs() })
  const M = plugin.__internals
  const out = await emit('view.data', viewRequest())
  const heading = out.blocks[0]
  assert.equal(heading.type, 'heading')
  assert.equal(heading.level, 1)
  assert.equal(heading.text, '上下文账单')
  assert.equal(heading.icon, 'chart')
  assert.equal(heading.description, undefined)
  assert.deepEqual(out.scope, ['deepseek-v4.1-flash', '模型窗口 1.00百万'])
  // 口径按钮
  const tabs = blockOf(out, 'buttons')
  assert.equal(tabs.id, 'ledger-tabs')
  assert.deepEqual(tabs.actions.map((a) => [a.id, a.label, a.primary ?? false]), [
    ['ledger-fee', '费用', true],
    ['ledger-window', '窗口占用', false],
  ])
  // 两个小标题：最新一轮、会话汇总
  const h3 = blocksOf(out, 'heading').filter((b) => b.level === 3)
  assert.deepEqual(h3.map((b) => b.text), ['最新一轮', '会话汇总'])
  assert.equal(h3[0].description, '第 2 轮 · 3 次请求合计')
  assert.equal(h3[1].description, '2 轮 · 4 次请求')
  // 两张列表卡片：最新一轮 3 行 + 汇总 3 行
  assert.equal(blocksOf(out, 'progress').length, 0)
  const lists = blocksOf(out, 'list')
  assert.equal(lists.length, 2)
  assert.equal(lists[0].id, 'fee-latest')
  assert.equal(lists[1].id, 'fee-summary')
  assert.deepEqual(lists[0].rows.map((r) => r.title), ['输入 · 缓存命中', '输入 · 缓存未命中', '输出'])
  assert.deepEqual(lists[1].rows.map((r) => r.title), ['输入 · 缓存命中', '输入 · 缓存未命中', '输出'])
  const ends = lists.flatMap((l) => l.rows.map((r) => r.end))
  assert.deepEqual(ends, [36000, 5000, 250, 64000, 7000, 350].map((v) => `${M.fmtTokens(v)} token`))
  assert.equal(lists[0].rows[0].subtitle, '占全部 87.3%')
  assert.equal(lists[0].rows[0].end, '3.60万 token')
  assert.deepEqual(lists[0].rows[0].progress, { done: 36000 / 41250, total: 1, tone: 'info' })
  assert.equal(lists[1].rows[0].subtitle, '占全部 89.7%')
  const texts = blocksOf(out, 'text').map((b) => b.text)
  assert.ok(texts.some((t) => t.includes(`合计 ${M.fmtTokens(41250)} token`) && t.includes(`输入 ${M.fmtTokens(41000)}`) && t.includes('3 次请求') && t.includes('缓存命中率 **87.8%**')))
  assert.ok(texts.some((t) => t.includes('这一轮发了 3 次请求') && t.includes(`大于窗口占用的 ${M.fmtTokens(42000)}`)))
  assert.ok(texts.some((t) => t.includes(`合计 ${M.fmtTokens(71350)} token`) && t.includes('缓存命中率 **90.1%**')))
  // 折叠块只有两个费用附加，均收起，带图标
  const folds = out.blocks.filter((b) => b.type === 'disclosure')
  assert.deepEqual(folds.map((f) => f.id), ['fee-trend', 'fee-turns'])
  assert.deepEqual(folds.map((f) => f.icon), ['chart', 'list'])
  assert.ok(folds.every((f) => f.open === false))
  assertUniqueBlockIds(out)
  // 走势折叠：紧凑小图 + 说明
  assert.equal(foldOf(out, 'fee-trend').title, '每轮 Token 用量走势')
  assert.equal(foldOf(out, 'fee-trend').note, '2 轮 · 堆叠显示')
  const trendBlocks = foldOf(out, 'fee-trend').blocks
  const chart = trendBlocks[0]
  assert.equal(chart.type, 'chart')
  assert.equal(chart.chart, 'stacked-bar')
  assert.equal(chart.size, 'small')
  assert.equal(chart.title, undefined)
  assert.equal(chart.description, undefined)
  assert.deepEqual(chart.labels, ['第1轮', '第2轮'])
  assert.deepEqual(chart.series, [
    { name: '输入 · 缓存命中', values: [28000, 36000] },
    { name: '输入 · 缓存未命中', values: [2000, 5000] },
    { name: '输出', values: [100, 250] },
  ])
  assert.ok(trendBlocks[1].text.includes(`最近一轮（第 2 轮）合计 ${M.fmtTokens(41250)} token`))
  // 历史轮次明细折叠（只读表格，无行动作；新到旧）
  const turnsFold = foldOf(out, 'fee-turns')
  assert.equal(turnsFold.title, '历史轮次 Token 用量明细')
  assert.equal(turnsFold.note, '2 轮 · 默认最近 5 轮')
  const feeTable = turnsFold.blocks.find((b) => b.type === 'table')
  assert.deepEqual(feeTable.columns.map((c) => c.key), ['turn', 'hit', 'miss', 'out'])
  assert.deepEqual(feeTable.rows.map((r) => r.id), ['fee-turn-2', 'fee-turn-1'])
  assert.deepEqual(feeTable.rows[0].cells.turn, { value: '第 2 轮', note: '3 次请求' })
  assert.deepEqual(feeTable.rows[0].cells.hit, { value: M.fmtTokens(36000), note: '占输入 87.8%' })
  assert.equal(feeTable.rows[0].cells.miss, '5,000')
  assert.equal(feeTable.rows[0].cells.out, '250')
  assert.equal(feeTable.rows[0].actions, undefined)
  assert.equal(feeTable.rows[1].cells.hit.value, M.fmtTokens(28000))
  // 没有窗口/工具相关折叠，也没有 stats 块
  assert.equal(blockOf(out, 'stats'), undefined)
  assert.equal(foldOf(out, 'tools-fold'), undefined)
  // 页脚
  const footer = out.blocks[out.blocks.length - 1]
  assert.ok(footer.text.includes('0.65'))
  assert.ok(footer.text.includes('3.8'))
})

test('view.data：费用口径无用量记录时给出提示', async () => {
  const { emit } = loadPlugin({ storage: new Map(), files: defaultFiles(), dirs: defaultDirs() })
  const out = await emit('view.data', viewRequest())
  const notice = blocksOf(out, 'notice').find((n) => n.title === '还没有用量记录')
  assert.ok(notice)
  assert.equal(notice.tone, 'warning')
  assert.equal(blockOf(out, 'buttons').id, 'ledger-tabs')
  assert.equal(blockOf(out, 'stats'), undefined)
  assert.equal(foldOf(out, 'fee-trend'), undefined)
})

test('view.data：费用历史超过 5 轮时放进二层折叠', async () => {
  const turns = Array.from({ length: 7 }, (_, i) => ({
    n: i + 1, at: i, model: 'deepseek-v4.1-flash', outcome: 'completed', durationMs: 1,
    requestCount: 1, peakContextTokens: 30000 + i * 1000,
    inputTokens: 1000, outputTokens: 100 + i, reasoningTokens: 0,
    cacheReadTokens: 5000 + i * 100, cacheWriteTokens: 0, estUsd: 0,
  }))
  const { emit } = loadPlugin({ storage: defaultStorage({ v: 1, turns }), files: defaultFiles(), dirs: defaultDirs() })
  const out = await emit('view.data', viewRequest())
  const fold = foldOf(out, 'fee-turns')
  assert.ok(fold)
  assert.equal(fold.note, '7 轮 · 默认最近 5 轮')
  const recent = fold.blocks.find((b) => b.type === 'table')
  assert.equal(recent.rows.length, 5)
  const more = fold.blocks.find((b) => b.type === 'disclosure')
  assert.equal(more.id, 'fee-turns-all')
  assert.equal(more.title, '展开全部 7 轮')
  assert.equal(more.note, '其余 2 轮')
  assert.equal(more.blocks[0].rows.length, 2)
  assertUniqueBlockIds(out)
})

test('view.data：窗口口径显示最新一轮 5 类构成 + 四个折叠', async () => {
  const { emit, plugin } = loadPlugin({
    storage: new Map([
      ['usage:s1', usageRaw()],
      ['ui:s1', { ledger: 'window' }],
    ]),
    files: defaultFiles(),
    dirs: defaultDirs(),
  })
  const M = plugin.__internals
  const out = await emit('view.data', viewRequest())
  assert.deepEqual(out.scope, ['deepseek-v4.1-flash', '模型窗口 1.00百万'])
  const tabs = blockOf(out, 'buttons')
  assert.equal(tabs.actions.find((a) => a.id === 'ledger-fee').primary, undefined)
  assert.equal(tabs.actions.find((a) => a.id === 'ledger-window').primary, true)
  // 没有费用小标题
  const h3 = blocksOf(out, 'heading').filter((b) => b.level === 3)
  assert.deepEqual(h3.map((b) => b.text), ['最新一轮'])
  assert.equal(h3[0].description, '第 2 轮')
  // 两个数字
  const stats = statsOf(out)
  assert.equal(stats.length, 2)
  assert.equal(stats[0].label, '窗口占用')
  assert.equal(stats[0].value, '4.20万')
  assert.equal(stats[0].note, '实测')
  assert.equal(stats[0].icon, 'database')
  assert.equal(stats[1].label, '占模型窗口')
  assert.equal(stats[1].value, '4.2%')
  assert.equal(stats[1].note, '模型窗口 1.00百万 token')
  assert.equal(stats[1].icon, 'chart')
  // 一张列表卡片 5 行
  assert.equal(blocksOf(out, 'progress').length, 0)
  const list = blockOf(out, 'list')
  assert.equal(list.id, 'window-comp')
  assert.deepEqual(list.rows.map((r) => r.title), ['固定开销', '历史对话', '工具输出', '本轮消息', '未知'])
  assert.deepEqual(list.rows[0].badges, [{ text: '实测', tone: 'info' }])
  assert.deepEqual(list.rows[1].badges, [{ text: '估算', tone: 'neutral' }])
  const fixedTokens = 30000 - M.estimateTokens(USER1)
  const history = M.estimateHistoryBefore(baseTurns(), 2)
  const tools = M.estimateToolTokens(4940)
  const msg = M.estimateTokens(USER2)
  const expected = [fixedTokens, history, tools, msg, 42000 - fixedTokens - history - tools - msg]
  assert.equal(expected.reduce((a, b) => a + b, 0), 42000)
  assert.deepEqual(list.rows.map((r) => r.end), expected.map((v) => `${M.fmtTokens(v)} token`))
  assert.equal(list.rows[0].subtitle, `占窗口 ${M.fmtPct(fixedTokens / 42000)}`)
  assert.equal(list.rows[0].end, `${M.fmtTokens(fixedTokens)} token`)
  assert.deepEqual(list.rows[0].progress, { done: fixedTokens / 42000, total: 1, tone: 'neutral' })
  // 提示条
  const notice = blocksOf(out, 'notice').find((n) => n.title.startsWith('固定开销占第 1 轮窗口的'))
  assert.ok(notice)
  assert.ok(notice.text.includes(`每轮约 ${M.fmtTokens(fixedTokens)} token`))
  assert.ok(notice.text.includes('不随轮次变'))
  // 四个窗口折叠，顺序固定，默认收起，带图标
  const folds = out.blocks.filter((b) => b.type === 'disclosure')
  assert.deepEqual(folds.map((f) => f.id), ['window-trend', 'window-turns', 'tools-fold', 'fixed'])
  assert.deepEqual(folds.map((f) => f.icon), ['chart', 'list', 'tool', 'settings'])
  assert.ok(folds.every((f) => f.open === false))
  assertUniqueBlockIds(out)
  // 走势折叠：小图 + 说明
  const trend = foldOf(out, 'window-trend')
  assert.equal(trend.title, '每轮窗口占用走势')
  assert.equal(trend.note, '2 轮 · 5 类堆叠')
  const chart = trend.blocks.find((b) => b.type === 'chart')
  assert.equal(chart.chart, 'stacked-bar')
  assert.equal(chart.size, 'small')
  assert.equal(chart.title, undefined)
  assert.deepEqual(chart.series.map((s) => s.name), ['固定开销', '历史对话', '工具输出', '本轮消息', '未知'])
  assert.equal(chart.labels.length, 2)
  assert.equal(chart.series[0].values[0], fixedTokens)
  assert.equal(chart.series[4].values[0], 0)
  assert.equal(chart.series[2].values[1], tools)
  // 历史轮次窗口占用
  const turnsFold = foldOf(out, 'window-turns')
  assert.equal(turnsFold.title, '历史轮次窗口占用')
  assert.equal(turnsFold.note, '2 轮 · 默认最近 5 轮')
  const turnTable = turnsFold.blocks.find((b) => b.type === 'table')
  assert.deepEqual(turnTable.columns.map((c) => c.key), ['turn', 'peak', 'share'])
  assert.deepEqual(turnTable.rows.map((r) => r.id), ['win-turn-2', 'win-turn-1'])
  assert.deepEqual(turnTable.rows[0].cells.turn, { value: '第 2 轮', note: '3 次请求' })
  assert.equal(turnTable.rows[0].cells.peak, M.fmtTokens(42000))
  assert.equal(turnTable.rows[0].cells.share, '4.2%')
  assert.equal(turnTable.rows[1].cells.peak, M.fmtTokens(30000))
  assert.equal(turnTable.rows[1].cells.share, '3.0%')
  // 工具输出排行（列表 + 细条）
  const toolsFold = foldOf(out, 'tools-fold')
  assert.equal(toolsFold.title, '工具输出排行')
  assert.equal(toolsFold.note, '整个会话 · 1,300 token · 3 次调用')
  const toolList = toolsFold.blocks.find((b) => b.type === 'list')
  assert.equal(toolList.id, 'tools')
  assert.deepEqual(toolList.rows.map((r) => r.id), ['tool-0', 'tool-1', 'tool-2'])
  assert.equal(toolList.rows[0].title, 'bash（执行命令）')
  assert.equal(
    toolList.rows[0].subtitle,
    '占 76.9% · 1 次调用 · 最大一次 1,000 token · ls -la',
  )
  assert.equal(toolList.rows[0].end, '1,000 token')
  assert.deepEqual(toolList.rows[0].progress, { done: 1000 / 1300, total: 1, tone: 'warning' })
  assert.equal(
    toolList.rows[1].subtitle,
    '占 15.4% · 1 次调用 · 最大一次 200 token · read /tmp/a.ts',
  )
  assert.equal(toolList.rows[2].subtitle, '占 7.7% · 1 次调用 · 最大一次 100 token')
  assert.ok(toolsFold.blocks.some((b) => b.type === 'text' && b.text.includes('前 5 类')))
  // 固定开销明细（列表）
  const fixedFold = foldOf(out, 'fixed')
  assert.equal(fixedFold.title, '固定开销明细')
  assert.equal(fixedFold.note, `每轮一样 · ${M.fmtTokens(fixedTokens)} token`)
  const fixedList = fixedFold.blocks.find((b) => b.type === 'list')
  assert.equal(fixedList.id, 'fixed-items')
  assert.deepEqual(
    fixedList.rows.map((r) => r.title),
    ['系统提示词 + 内置工具说明', 'MCP 工具说明', '技能简介', '记忆注入', '全局 AGENTS.md', '项目 AGENTS.md', '合计（按真实总量校正）'],
  )
  const skillTokens = M.estimateTokens(
    '<skills>\n' + M.skillBlock({ name: 'demo', description: 'Demo skill for context analyzer tests', location: SKILL_PATH }) + '</skills>',
  )
  assert.equal(fixedList.rows.find((r) => r.id === 'fixed-skills').end, `${M.fmtTokens(skillTokens)} token`)
  assert.equal(fixedList.rows.find((r) => r.id === 'fixed-system').end, `${M.fmtTokens(fixedTokens - skillTokens)} token`)
  assert.equal(fixedList.rows.find((r) => r.id === 'fixed-total').end, `${M.fmtTokens(fixedTokens)} token`)
  assert.ok(fixedList.rows.find((r) => r.id === 'fixed-total').subtitle.includes('100%'))
  assert.ok(fixedFold.blocks[1].text.includes('合计实测'))
  assert.ok(fixedFold.blocks[1].text.includes('无法拆分缓存'))
  // 页脚
  assert.ok(out.blocks[out.blocks.length - 1].text.includes('0.65'))
})

test('view.data：窗口口径无用量记录时仍给估算并提示', async () => {
  const { emit, plugin } = loadPlugin({
    storage: new Map([['ui:s1', { ledger: 'window' }]]),
    files: defaultFiles(),
    dirs: defaultDirs(),
  })
  const M = plugin.__internals
  const out = await emit('view.data', viewRequest())
  const notice = blocksOf(out, 'notice').find((n) => n.title === '还没有用量记录')
  assert.ok(notice)
  assert.ok(notice.text.includes('估算'))
  const stats = statsOf(out)
  assert.equal(stats[0].note, '估算（按会话记录）')
  assert.ok(String(stats[0].value).startsWith('≈'))
  assert.ok(String(stats[1].value).startsWith('≈'))
  const list = blockOf(out, 'list')
  assert.equal(list.id, 'window-comp')
  assert.deepEqual(list.rows[0].badges, [{ text: '估算', tone: 'neutral' }])
  const skillTokens = M.estimateTokens(
    '<skills>\n' + M.skillBlock({ name: 'demo', description: 'Demo skill for context analyzer tests', location: SKILL_PATH }) + '</skills>',
  )
  // 无实测固定开销时，固定部分取配置扫描和
  assert.equal(list.rows[0].end, `${M.fmtTokens(skillTokens)} token`)
  assert.equal(list.rows[4].end, '0 token')
  // 走势/历史是“暂无”
  const trend = foldOf(out, 'window-trend')
  assert.equal(trend.blocks[0].type, 'text')
  assert.ok(trend.blocks[0].text.includes('暂无用量记录'))
  assert.equal(foldOf(out, 'window-turns').blocks[0].type, 'text')
  // 工具排行和固定明细仍可用
  assert.ok(foldOf(out, 'tools-fold'))
  const fixedList = foldOf(out, 'fixed').blocks.find((b) => b.type === 'list')
  assert.equal(fixedList.rows.find((r) => r.id === 'fixed-system').end, '—')
  assert.equal(fixedList.rows.find((r) => r.id === 'fixed-total').title, '合计（扫描估算）')
  // 没有固定开销提示条
  assert.ok(!blocksOf(out, 'notice').some((n) => n.title.startsWith('固定开销占第')))
})

test('view.data：窗口口径下没有会话轮次 / 读取失败', async () => {
  const empty = loadPlugin({ storage: new Map([['ui:s1', { ledger: 'window' }]]), turns: [] })
  const outEmpty = await empty.emit('view.data', viewRequest())
  assert.equal(outEmpty.blocks[0].type, 'heading')
  assert.equal(outEmpty.blocks[2].type, 'empty')
  assert.equal(outEmpty.blocks[2].title, '这个会话还没有对话')

  const failed = loadPlugin({ storage: new Map([['ui:s1', { ledger: 'window' }]]), sessionReadError: '磁盘错误' })
  const outFail = await failed.emit('view.data', viewRequest())
  const notice = blockOf(outFail, 'notice')
  assert.equal(notice.tone, 'danger')
  assert.equal(notice.title, '读不到会话记录')
  assert.ok(notice.text.includes('磁盘错误'))
  assert.deepEqual(outFail.actions, [{ id: 'retry', label: '重试', icon: 'reload', primary: true }])
})

test('view.action：切换口径、重试与未知动作', async () => {
  const { emit, state } = loadPlugin({ storage: new Map() })
  const payload = { view: 'bill', action: 'ledger-window', context: { session: SESSION } }
  assert.equal(await emit('view.action', payload), undefined)
  assert.deepEqual(state.storage.get('ui:s1'), { ledger: 'window' })
  await emit('view.action', { ...payload, action: 'ledger-fee' })
  assert.deepEqual(state.storage.get('ui:s1'), { ledger: 'fee' })
  const before = JSON.stringify(state.storage.get('ui:s1'))
  assert.equal(await emit('view.action', { ...payload, action: 'retry' }), undefined)
  assert.equal(JSON.stringify(state.storage.get('ui:s1')), before)
  const unknown = await emit('view.action', { ...payload, action: 'pick-turn' })
  assert.equal(unknown.error, '没有这个动作 pick-turn')
  assert.equal(await emit('view.action', { view: 'other', action: 'x' }), undefined)
  assert.equal(await emit('view.action', { view: 'bill', action: 'ledger-window' }), undefined)
})

test('view.data：非 pi 会话窗口口径提示只适配 pi，不给模型窗口与固定明细', async () => {
  const session = { ...SESSION, agent: 'codex' }
  const { emit } = loadPlugin({ storage: new Map([['usage:s1', usageRaw()], ['ui:s1', { ledger: 'window' }]]), files: defaultFiles(), dirs: defaultDirs() })
  const out = await emit('view.data', viewRequest({ context: { session, project: null } }))
  const notice = blocksOf(out, 'notice').find((n) => n.title === '只适配了 pi 会话')
  assert.ok(notice)
  assert.ok(notice.text.includes('codex'))
  assert.equal(statsOf(out)[1].value, '—')
  assert.equal(statsOf(out)[1].note, '未找到模型窗口')
  assert.equal(foldOf(out, 'fixed'), undefined)
  assert.ok(foldOf(out, 'tools-fold'))
})

test('view.data：工具输出排行超过 5 类时合并其余', async () => {
  const turns = [
    {
      number: 1,
      agent: 'pi',
      user: 'hi',
      assistant: 'ok',
      tools: Array.from({ length: 10 }, (_, i) =>
        tool(`x${i}`, `tool_${i}`, 'other', 'completed', (10 - i) * 380),
      ),
    },
  ]
  const { emit } = loadPlugin({ storage: new Map([['ui:s1', { ledger: 'window' }]]), files: defaultFiles(), dirs: defaultDirs(), turns })
  const out = await emit('view.data', viewRequest())
  const toolList = foldOf(out, 'tools-fold').blocks.find((b) => b.type === 'list')
  assert.equal(toolList.rows.length, 6)
  assert.equal(toolList.rows[5].id, 'tool-rest')
  assert.equal(toolList.rows[5].title, '其余 5 类')
  assert.equal(toolList.rows[5].subtitle, '占 27.3% · 5 次调用')
})

test('view.data：技能扫描跳过 disable-model-invocation 并按名字去重', async () => {
  const files = {
    ...defaultFiles(),
    '~/.pi/agent/skills/disabled/SKILL.md': '---\nname: disabled\ndescription: hidden\ndisable-model-invocation: true\n---\n',
    '~/.agents/skills/demo/SKILL.md': SKILL_TEXT,
    '~/.agents/skills/extra/SKILL.md': '---\nname: extra\ndescription: Extra skill\n---\n',
  }
  const dirs = {
    '~/.pi/agent/skills': [
      { path: 'demo', kind: 'folder' },
      { path: 'disabled', kind: 'folder' },
    ],
    '~/.agents/skills': [
      { path: 'demo', kind: 'folder' },
      { path: 'extra', kind: 'folder' },
    ],
  }
  const { emit, plugin } = loadPlugin({ storage: new Map([['ui:s1', { ledger: 'window' }]]), files, dirs })
  const out = await emit('view.data', viewRequest())
  const fixedList = foldOf(out, 'fixed').blocks.find((b) => b.type === 'list')
  const skillRow = fixedList.rows.find((r) => r.id === 'fixed-skills')
  assert.ok(skillRow.subtitle.includes('2 个可用技能的简介'))
  const M = plugin.__internals
  const expected =
    '<skills>\n' +
    M.skillBlock({ name: 'demo', description: 'Demo skill for context analyzer tests', location: '~/.pi/agent/skills/demo/SKILL.md' }) +
    M.skillBlock({ name: 'extra', description: 'Extra skill', location: '~/.agents/skills/extra/SKILL.md' }) +
    '</skills>'
  assert.equal(skillRow.end, `${M.fmtTokens(M.estimateTokens(expected))} token`)
})

test('view.data：模型不在目录里时百分比留空、占窗口列显示 —', async () => {
  const files = {
    ...defaultFiles(),
    [PI_DATA_FILE]: JSON.stringify({ 'openai-completions': { 'chat:other': { id: 'other', contextWindow: 1000 } } }),
  }
  const storage = new Map([['usage:s1', usageRaw()], ['ui:s1', { ledger: 'window' }]])
  const { emit } = loadPlugin({ storage, files, dirs: defaultDirs() })
  const out = await emit('view.data', viewRequest())
  const stats = statsOf(out)
  assert.equal(stats[1].value, '—')
  assert.equal(stats[1].note, '未找到模型窗口')
  const turnTable = foldOf(out, 'window-turns').blocks.find((b) => b.type === 'table')
  assert.equal(turnTable.rows[0].cells.share, '—')
  assert.ok(foldOf(out, 'window-trend').blocks.some((b) => b.type === 'chart'))
})

test('view.data：只有用量记录里的裸模型名时也能查窗口', async () => {
  const session = { ...SESSION, model: null }
  const storage = new Map([['usage:s1', usageRaw()], ['ui:s1', { ledger: 'window' }]])
  const { emit } = loadPlugin({ storage, files: defaultFiles(), dirs: defaultDirs() })
  const out = await emit('view.data', viewRequest({ context: { session, project: null } }))
  assert.equal(statsOf(out)[1].value, '4.2%')
  assert.equal(statsOf(out)[1].note, '模型窗口 1.00百万 token')
})

test('view.data：不读 Kettu 受保护路径（models-store/settings/全局 mcp.json）', async () => {
  const { emit, calls } = loadPlugin({ storage: defaultStorage(), files: defaultFiles(), dirs: defaultDirs() })
  await emit('view.data', viewRequest())
  const readPaths = calls.filter(([name]) => name === 'files.read').map(([, options]) => options.path)
  assert.ok(readPaths.includes(PI_DATA_FILE))
  assert.ok(readPaths.includes('~/.pi/agent/install/current-version'))
  assert.ok(!readPaths.includes('~/.pi/agent/models-store.json'))
  assert.ok(!readPaths.includes('~/.pi/agent/settings.json'))
  assert.ok(!readPaths.includes('~/.pi/agent/mcp.json'))
})

test('view.data：窗口走势图固定 5 类，不画压缩系列', async () => {
  const { emit } = loadPlugin({
    storage: new Map([['usage:s1', usageRaw()], ['ui:s1', { ledger: 'window' }]]),
    files: defaultFiles(),
    dirs: defaultDirs(),
  })
  const out = await emit('view.data', viewRequest())
  const chart = foldOf(out, 'window-trend').blocks.find((b) => b.type === 'chart')
  assert.deepEqual(chart.series.map((s) => s.name), ['固定开销', '历史对话', '工具输出', '本轮消息', '未知'])
  assert.ok(!chart.series.some((s) => s.name.includes('压缩')))
})

test('view.data：会话记录被截断时给出提示', async () => {
  const turns = Array.from({ length: 420 }, (_, i) => ({
    number: i + 1, agent: 'pi', user: `u${i}`, assistant: `a${i}`, tools: [],
  }))
  const { emit } = loadPlugin({ storage: new Map([['ui:s1', { ledger: 'window' }]]), files: defaultFiles(), dirs: defaultDirs(), turns })
  const out = await emit('view.data', viewRequest())
  const notices = blocksOf(out, 'notice')
  assert.ok(notices.some((n) => n.title === '会话记录很长'))
})
