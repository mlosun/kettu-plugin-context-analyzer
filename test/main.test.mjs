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
        inputTokens: 100,
        outputTokens: 50,
        reasoningTokens: 0,
        cacheReadTokens: 0,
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
        inputTokens: 200,
        outputTokens: 100,
        reasoningTokens: 0,
        cacheReadTokens: 0,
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

test('view.data：固定开销优先用 pi 会话首请求输入反推', async () => {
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
  const { emit, plugin } = loadPlugin({ storage: defaultStorage(), files, dirs })
  const out = await emit('view.data', viewRequest({ context: { session, project: null } }))
  const expectedFixed = 30000 - plugin.__internals.estimateTokens(firstUser)
  const stats = statsOf(out)
  assert.equal(stats[2].value, plugin.__internals.fmtInt(expectedFixed))
  const fixedTable = foldOf(out, 'fixed').blocks.find((b) => b.type === 'table')
  const systemRow = fixedTable.rows.find((r) => r.id === 'fixed-system')
  const skillTokens = plugin.__internals.estimateTokens(
    '<skills>\n' + plugin.__internals.skillBlock({ name: 'demo', description: 'Demo skill for context analyzer tests', location: SKILL_PATH }) + '</skills>',
  )
  assert.equal(systemRow.cells.tokens, plugin.__internals.fmtInt(expectedFixed - skillTokens))
  assert.ok(systemRow.cells.source.note.includes('pi 会话首请求输入'))
  assert.ok(foldOf(out, 'fixed').blocks[1].text.includes('pi 会话首请求输入'))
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

test('view.data：没有会话时给出空状态', async () => {
  const { emit } = loadPlugin()
  const out = await emit('view.data', { view: 'bill', params: {}, locale: 'zh-CN' })
  assert.equal(out.blocks[0].type, 'empty')
  assert.equal(out.blocks[0].title, '在会话侧边栏里打开')
})

test('view.data：会话没有对话时给出空状态', async () => {
  const { emit } = loadPlugin({ turns: [] })
  const out = await emit('view.data', viewRequest())
  assert.equal(out.blocks[0].type, 'heading')
  assert.equal(out.blocks[0].text, '上下文账单')
  assert.equal(out.blocks[1].type, 'empty')
  assert.equal(out.blocks[1].title, '这个会话还没有对话')
})

test('view.data：读取失败时给出错误提示与重试', async () => {
  const { emit } = loadPlugin({ sessionReadError: '磁盘错误' })
  const out = await emit('view.data', viewRequest())
  const notice = blockOf(out, 'notice')
  assert.equal(notice.tone, 'danger')
  assert.equal(notice.title, '读不到会话记录')
  assert.ok(notice.text.includes('磁盘错误'))
  assert.deepEqual(out.actions, [{ id: 'retry', label: '重试', icon: 'reload', primary: true }])
})

test('view.data：完整账单（最新一轮）', async () => {
  const { plugin, emit, state } = loadPlugin({
    storage: defaultStorage(),
    files: defaultFiles(),
    dirs: defaultDirs(),
  })
  const M = plugin.__internals
  const out = await emit('view.data', viewRequest())

  // 标题与范围按钮
  const heading = out.blocks[0]
  assert.equal(heading.type, 'heading')
  assert.equal(heading.text, '上下文账单')
  assert.ok(heading.description.includes('最新一次 · 第 2 轮'))
  assert.ok(heading.description.includes('pi'))
  assert.ok(heading.description.includes('deepseek-v4.1-flash'))
  assert.ok(heading.description.includes('窗口 1,000,000 token'))
  const buttons = out.blocks[1]
  assert.equal(buttons.type, 'buttons')
  assert.deepEqual(buttons.actions.map((a) => [a.id, a.label, a.primary ?? false]), [
    ['range-latest', '最新一次', true],
    ['range-turn', '按轮次', false],
    ['range-all', '整个会话', false],
  ])
  assert.deepEqual(out.scope, ['deepseek-v4.1-flash', '窗口 1,000,000 token'])

  // 顶部四个数字
  const stats = statsOf(out)
  assert.equal(stats.length, 4)
  assert.deepEqual(stats.map((s) => s.label), ['本轮上下文', '占模型窗口', '固定开销', '工具输出占比'])
  assert.equal(stats[0].value, '42,000')
  assert.equal(stats[0].note, '实测 · 第 2 轮')
  assert.equal(stats[1].value, '4.2%')
  assert.equal(stats[1].note, '窗口 1,000,000 token')
  const fixedTokens = 30000 - M.estimateTokens(USER1)
  assert.equal(stats[2].value, M.fmtInt(fixedTokens))
  assert.ok(stats[2].note.includes('每轮都带'))
  assert.ok(!stats[2].note.includes('估算'))

  // 四段构成：只保留进度条（不再有构成明细表）
  const progress = blocksOf(out, 'progress')
  assert.equal(progress.length, 4)
  assert.deepEqual(progress.map((b) => b.label), [
    '固定开销（实测）',
    '历史对话（估算）',
    '工具输出（估算）',
    '本轮消息（估算）',
  ])
  const compositionTokens = progress.map((b) => Number(/约 ([\d,]+) token/.exec(b.note)[1].replace(/,/g, '')))
  assert.equal(compositionTokens[0], fixedTokens)
  assert.equal(compositionTokens.reduce((a, b) => a + b, 0), 42000)
  assert.equal(progress.reduce((sum, b) => sum + b.done, 0), 100)
  // 工具输出：本轮 1300 token，按实测校准后应大于 1300
  assert.ok(compositionTokens[2] > 1300)
  assert.ok(!out.blocks.some((b) => b.type === 'table' && b.id === 'composition'))

  // 固定开销明细（底部第一个折叠）
  const disclosure = foldOf(out, 'fixed')
  assert.ok(disclosure)
  assert.equal(disclosure.title, '固定开销明细')
  assert.equal(disclosure.open, false)
  assert.ok(disclosure.note.includes('每轮一样'))
  assert.ok(disclosure.note.includes('不随范围变'))
  assert.equal(disclosure.note.includes(M.fmtInt(fixedTokens)), true)
  const fixedTable = disclosure.blocks.find((b) => b.type === 'table')
  assert.deepEqual(fixedTable.columns.map((c) => c.key), ['source', 'tokens', 'share'])
  assert.deepEqual(
    fixedTable.rows.map((r) => (typeof r.cells.source === 'string' ? r.cells.source : r.cells.source.value)),
    ['系统提示词 + 内置工具定义', 'MCP 工具定义', '技能简介', '记忆注入', '全局 AGENTS.md', '项目 AGENTS.md', '合计（实测校准）'],
  )
  const skillRow = fixedTable.rows.find((r) => r.id === 'fixed-skills')
  const expectedSkillTokens = M.estimateTokens(
    '<skills>\n' + M.skillBlock({ name: 'demo', description: 'Demo skill for context analyzer tests', location: SKILL_PATH }) + '</skills>',
  )
  assert.equal(skillRow.cells.tokens, M.fmtInt(expectedSkillTokens))
  const systemRow = fixedTable.rows.find((r) => r.id === 'fixed-system')
  assert.equal(systemRow.cells.tokens, M.fmtInt(fixedTokens - expectedSkillTokens))
  assert.ok(fixedTable.rows.some((r) => r.id === 'fixed-mcp' && r.cells.tokens === '—'))
  assert.equal(fixedTable.rows.find((r) => r.id === 'fixed-total').cells.tokens, M.fmtInt(fixedTokens))
  assert.ok(disclosure.blocks[1].text.includes('残差'))
  assert.ok(disclosure.blocks[1].text.includes('换算口径'))

  // 工具输出排行（Top 5，4 列）
  const toolTable = blocksOf(out, 'table')[0]
  assert.deepEqual(toolTable.columns.map((c) => c.key), ['tool', 'calls', 'tokens', 'share'])
  assert.deepEqual(toolTable.rows.map((r) => r.cells.tool), [
    { value: 'bash（执行命令）', note: 'ls -la' },
    { value: 'read（读文件）', note: 'read /tmp/a.ts' },
    'get_search_content',
  ])
  assert.equal(toolTable.rows[0].cells.tokens, '1,000')
  assert.equal(toolTable.rows[0].cells.share, '76.9%')
  assert.equal(toolTable.rows[0].cells.calls, '1')

  // 最大的单次输出（底部折叠）
  const biggestFold = foldOf(out, 'biggest')
  assert.ok(biggestFold)
  assert.equal(biggestFold.open, false)
  const biggestTable = biggestFold.blocks.find((b) => b.type === 'table')
  assert.equal(biggestTable.rows.length, 3)
  assert.deepEqual(biggestTable.rows[0].cells.tool, { value: 'bash（执行命令）', note: '第 2 轮' })
  assert.equal(biggestTable.rows[0].cells.what, 'ls -la')
  assert.equal(biggestTable.rows[0].cells.tokens, '1,000')

  // 增长曲线（只画峰值，不再画模型窗口线）
  const chart = blockOf(out, 'chart')
  assert.equal(chart.chart, 'line')
  assert.deepEqual(chart.labels, ['第1轮', '第2轮'])
  assert.deepEqual(chart.series, [{ name: '每轮上下文峰值', values: [30000, 42000] }])

  // 按轮次表（底部折叠；新到旧）
  const turnsFold = foldOf(out, 'turns-fold')
  assert.ok(turnsFold)
  assert.equal(turnsFold.open, false)
  assert.ok(turnsFold.note.includes('共 2 轮'))
  const turnTable = turnsFold.blocks.find((b) => b.type === 'table')
  assert.deepEqual(turnTable.columns.map((c) => c.key), ['turn', 'requests', 'peak', 'tools'])
  assert.deepEqual(turnTable.rows.map((r) => r.id), ['turn-2', 'turn-1'])
  assert.deepEqual(turnTable.rows[0].cells.turn, { value: '第 2 轮', tone: 'info', note: '起点约 30,000' })
  assert.equal(turnTable.rows[0].cells.peak, '42,000')
  assert.equal(turnTable.rows[0].cells.requests, '3')
  assert.deepEqual(turnTable.rows[0].cells.tools, {
    value: `${M.fmtInt(M.estimateToolTokens(4940))} token`,
    note: 'bash（执行命令）',
  })
  assert.deepEqual(turnTable.rows[0].actions, [{ id: 'pick-turn', label: '看这一轮' }])
  assert.equal(turnTable.rows[1].cells.requests, '1')
  assert.equal(turnTable.rows[1].cells.tools, '—')
  // 只有 2 轮，不需要「展开全部」二层折叠
  assert.equal(turnsFold.blocks.some((b) => b.type === 'disclosure'), false)

  // 所有折叠块都在底部：fixed → biggest → turns-fold，且在曲线之后
  const folds = out.blocks.filter((b) => b.type === 'disclosure').map((b) => b.id)
  assert.deepEqual(folds, ['fixed', 'biggest', 'turns-fold'])
  const chartIndex = out.blocks.findIndex((b) => b.type === 'chart')
  const firstFoldIndex = out.blocks.findIndex((b) => b.type === 'disclosure')
  assert.ok(firstFoldIndex > chartIndex)

  // 提示：只留固定开销占比等不重复的提示（不再有工具最大来源和 list 列表）
  const notices = blocksOf(out, 'notice')
  assert.ok(notices.some((n) => n.title.startsWith('固定开销占第 1 轮上下文的')))
  assert.ok(!notices.some((n) => n.title.includes('工具输出最大来源')))
  assert.equal(blockOf(out, 'list'), undefined)

  // 脚注包含换算口径
  const footer = out.blocks[out.blocks.length - 1]
  assert.equal(footer.type, 'text')
  assert.ok(footer.text.includes('0.65'))
  assert.ok(footer.text.includes('3.8'))

  // 解析了会话、模型目录与技能文件
  assert.ok(state.storage.has('usage:s1'))
})

test('view.data：没有用量记录时给出提示并如实标估算', async () => {
  const { emit } = loadPlugin({ storage: new Map(), files: defaultFiles(), dirs: defaultDirs() })
  const out = await emit('view.data', viewRequest())
  const notices = blocksOf(out, 'notice')
  assert.ok(notices.some((n) => n.title === '还没有真实用量记录'))
  const stats = statsOf(out)
  assert.equal(stats[0].label, '本轮上下文')
  assert.equal(stats[0].note, '估算（无用量记录）')
  assert.ok(String(stats[1].value).startsWith('≈'))
  assert.ok(foldOf(out, 'fixed').blocks.some((b) => b.type === 'text' && b.text.includes('扫描估算')))
  const fixedTable = foldOf(out, 'fixed').blocks.find((b) => b.type === 'table')
  const systemRow = fixedTable.rows.find((r) => r.id === 'fixed-system')
  assert.equal(systemRow.cells.tokens, '—')
  // 没有图表，但有文字说明
  assert.equal(blockOf(out, 'chart'), undefined)
  assert.ok(blocksOf(out, 'text').some((b) => b.text.includes('暂无真实用量记录')))
})

test('view.data：按轮次切换后顶部数字与构成跟着变', async () => {
  const storage = defaultStorage()
  const { emit } = loadPlugin({ storage, files: defaultFiles(), dirs: defaultDirs() })
  // view.action 选中第 1 轮
  await emit('view.action', { view: 'bill', action: 'pick-turn', row: 'turn-1', context: { session: SESSION } })
  assert.deepEqual(storage.get('ui:s1'), { mode: 'turn', turn: 1 })
  const out = await emit('view.data', viewRequest())
  const stats = statsOf(out)
  assert.equal(stats[0].label, '第 1 轮上下文')
  assert.equal(stats[0].value, '30,000')
  assert.ok(out.blocks[0].description.includes('第 1 轮 · 第 1 轮') || out.blocks[0].description.includes('第 1 轮'))
  const buttons = out.blocks[1].actions
  assert.equal(buttons.find((a) => a.id === 'range-turn').primary, true)
  const progress = blocksOf(out, 'progress')
  assert.equal(progress[2].note, '0.0% · 约 0 token')
})

test('view.data：整个会话取峰值最高的轮次', async () => {
  const storage = defaultStorage()
  const { emit } = loadPlugin({ storage, files: defaultFiles(), dirs: defaultDirs() })
  await emit('view.action', { view: 'bill', action: 'range-all', context: { session: SESSION } })
  assert.equal(storage.get('ui:s1').mode, 'all')
  const out = await emit('view.data', viewRequest())
  const stats = statsOf(out)
  assert.equal(stats[0].label, '会话峰值上下文')
  assert.equal(stats[0].value, '42,000')
  assert.equal(out.blocks[1].actions.find((a) => a.id === 'range-all').primary, true)
})

test('view.action：切换范围、重试与未知动作', async () => {
  const { emit, state } = loadPlugin({ storage: new Map() })
  const payload = { view: 'bill', action: 'range-latest', context: { session: SESSION } }
  assert.equal(await emit('view.action', payload), undefined)
  assert.deepEqual(state.storage.get('ui:s1'), { mode: 'latest', turn: null })
  await emit('view.action', { ...payload, action: 'range-turn' })
  assert.deepEqual(state.storage.get('ui:s1'), { mode: 'turn', turn: null })
  await emit('view.action', { ...payload, action: 'range-all' })
  assert.deepEqual(state.storage.get('ui:s1'), { mode: 'all', turn: null })
  await emit('view.action', { ...payload, action: 'pick-turn', row: 'turn-7' })
  assert.deepEqual(state.storage.get('ui:s1'), { mode: 'turn', turn: 7 })
  assert.equal(await emit('view.action', { ...payload, action: 'retry' }), undefined)
  const unknown = await emit('view.action', { ...payload, action: 'wat' })
  assert.equal(unknown.error, '没有这个动作 wat')
  assert.equal(await emit('view.action', { view: 'other', action: 'x' }), undefined)
})

test('view.data：切到不存在的轮次时给提示并退回最新', async () => {
  const storage = defaultStorage()
  const { emit } = loadPlugin({ storage, files: defaultFiles(), dirs: defaultDirs() })
  await emit('view.action', { view: 'bill', action: 'pick-turn', row: 'turn-99', context: { session: SESSION } })
  const out = await emit('view.data', viewRequest())
  const notices = blocksOf(out, 'notice')
  assert.ok(notices.some((n) => n.title === '找不到第 99 轮'))
  assert.equal(statsOf(out)[0].value, '42,000')
})

test('view.data：非 pi 会话明确说明只适配 pi', async () => {
  const session = { ...SESSION, agent: 'codex' }
  const { emit } = loadPlugin({ storage: new Map(), files: defaultFiles(), dirs: defaultDirs() })
  const out = await emit('view.data', viewRequest({ context: { session, project: null } }))
  const notice = blocksOf(out, 'notice').find((n) => n.title === '只适配了 pi 会话')
  assert.ok(notice)
  assert.ok(notice.text.includes('codex'))
  assert.equal(foldOf(out, 'fixed'), undefined)
  assert.equal(statsOf(out)[2].value, '—')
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
  const { emit } = loadPlugin({ storage: new Map(), files: defaultFiles(), dirs: defaultDirs(), turns })
  const out = await emit('view.data', viewRequest())
  const toolTable = blocksOf(out, 'table')[0]
  assert.equal(toolTable.rows.length, 6)
  assert.equal(toolTable.rows[5].id, 'tool-rest')
  assert.equal(toolTable.rows[5].cells.tool, '其余 5 类')
})

test('view.data：技能扫描跳过 disable-model-invocation 并按名字去重', async () => {
  const files = {
    ...defaultFiles(),
    '~/.pi/agent/skills/disabled/SKILL.md': '---\nname: disabled\ndescription: hidden\ndisable-model-invocation: true\n---\n',
    '~/.agents/skills/demo/SKILL.md': SKILL_TEXT, // 同名，应被去重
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
  const { emit, plugin } = loadPlugin({ storage: new Map(), files, dirs })
  const out = await emit('view.data', viewRequest())
  const fixedTable = foldOf(out, 'fixed').blocks.find((b) => b.type === 'table')
  const skillRow = fixedTable.rows.find((r) => r.id === 'fixed-skills')
  assert.ok(skillRow.cells.source.note.includes('2 个模型可见技能'))
  const M = plugin.__internals
  const expected =
    '<skills>\n' +
    M.skillBlock({ name: 'demo', description: 'Demo skill for context analyzer tests', location: '~/.pi/agent/skills/demo/SKILL.md' }) +
    M.skillBlock({ name: 'extra', description: 'Extra skill', location: '~/.agents/skills/extra/SKILL.md' }) +
    '</skills>'
  assert.equal(skillRow.cells.tokens, M.fmtInt(M.estimateTokens(expected)))
})

test('view.data：模型不在目录里时百分比留空', async () => {
  const files = {
    ...defaultFiles(),
    [PI_DATA_FILE]: JSON.stringify({ 'openai-completions': { 'chat:other': { id: 'other', contextWindow: 1000 } } }),
  }
  const { emit } = loadPlugin({ storage: defaultStorage(), files, dirs: defaultDirs() })
  const out = await emit('view.data', viewRequest())
  const stats = statsOf(out)
  assert.equal(stats[1].value, '—')
  assert.equal(stats[1].note, '未找到模型窗口')
  const chart = blockOf(out, 'chart')
  assert.deepEqual(chart.series.map((s) => s.name), ['每轮上下文峰值'])
})

test('view.data：只有用量记录里的裸模型名时也能查窗口', async () => {
  const session = { ...SESSION, model: null }
  const { emit } = loadPlugin({ storage: defaultStorage(), files: defaultFiles(), dirs: defaultDirs() })
  const out = await emit('view.data', viewRequest({ context: { session, project: null } }))
  assert.equal(statsOf(out)[1].value, '4.2%')
  assert.equal(statsOf(out)[1].note, '窗口 1,000,000 token')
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

test('view.data：有回落时曲线加疑似压缩系列与发现', async () => {
  const usage = usageRaw({
    turns: [
      {
        n: 1, at: 1, model: 'deepseek-v4.1-flash', outcome: 'completed', durationMs: 1,
        requestCount: 1, peakContextTokens: 30000, inputTokens: 1, outputTokens: 1,
        reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estUsd: null,
      },
      {
        n: 2, at: 2, model: 'deepseek-v4.1-flash', outcome: 'completed', durationMs: 1,
        requestCount: 1, peakContextTokens: 100000, inputTokens: 1, outputTokens: 1,
        reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estUsd: null,
      },
      {
        n: 3, at: 3, model: 'deepseek-v4.1-flash', outcome: 'completed', durationMs: 1,
        requestCount: 1, peakContextTokens: 50000, inputTokens: 1, outputTokens: 1,
        reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estUsd: null,
      },
    ],
  })
  const turns = [
    { number: 1, agent: 'pi', user: 'a', assistant: 'b', tools: [] },
    { number: 2, agent: 'pi', user: 'a', assistant: 'b', tools: [] },
    { number: 3, agent: 'pi', user: 'a', assistant: 'b', tools: [] },
  ]
  const { emit } = loadPlugin({ storage: defaultStorage(usage), files: defaultFiles(), dirs: defaultDirs(), turns })
  const out = await emit('view.data', viewRequest())
  const chart = blockOf(out, 'chart')
  assert.equal(chart.series.length, 2)
  assert.deepEqual(chart.series[1], { name: '疑似压缩', values: [null, null, 50000] })
  const dropNotice = blocksOf(out, 'notice').find((n) => n.title === '检测到 1 次上下文回落（疑似压缩）')
  assert.ok(dropNotice)
  assert.ok(dropNotice.text.includes('第 3 轮'))
})

test('view.data：会话记录被截断时给出提示', async () => {
  // 造 420 轮：每页最多 20 轮 × 20 页 = 400 轮
  const turns = Array.from({ length: 420 }, (_, i) => ({
    number: i + 1, agent: 'pi', user: `u${i}`, assistant: `a${i}`, tools: [],
  }))
  const { emit } = loadPlugin({ storage: new Map(), files: defaultFiles(), dirs: defaultDirs(), turns })
  const out = await emit('view.data', viewRequest())
  const notices = blocksOf(out, 'notice')
  assert.ok(notices.some((n) => n.title === '会话记录很长'))
  const turnsFold = foldOf(out, 'turns-fold')
  const recentTable = turnsFold.blocks.find((b) => b.type === 'table')
  assert.equal(recentTable.rows.length, 5)
  const allFold = turnsFold.blocks.find((b) => b.type === 'disclosure')
  assert.ok(allFold)
  assert.equal(allFold.blocks.find((b) => b.type === 'table').rows.length, 195)
  assert.ok(JSON.stringify(turnsFold).includes('只列最近 200 轮'))
})

test('view.data：按轮次模式且未指定轮次时用最近一轮', async () => {
  const storage = defaultStorage()
  const { emit } = loadPlugin({ storage, files: defaultFiles(), dirs: defaultDirs() })
  storage.set('ui:s1', { mode: 'turn', turn: null })
  const out = await emit('view.data', viewRequest())
  assert.equal(statsOf(out)[0].value, '42,000')
  assert.ok(out.blocks[0].description.includes('第 2 轮'))
})
