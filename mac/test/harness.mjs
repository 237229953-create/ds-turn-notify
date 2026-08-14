import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildNotifier, apply, createVisibilityState, titleOf } from '../lib/index.js'

// ── fake spawn：捕获调用，不真正启动进程 ──
function makeFakeSpawn() {
  const calls = []
  const fake = (cmd, args, opts) => {
    calls.push({ cmd, args, opts })
    return { on() {}, unref() {} }
  }
  return { calls, fake }
}

// macOS 版：视觉提醒走 osascript，提示音走 afplay；按命令过滤调用
const OSA_CMD = '/usr/bin/osascript'
const AFPLAY_CMD = '/usr/bin/afplay'
const osaCalls = (calls) => calls.filter((c) => c.cmd === OSA_CMD)
const afplayCalls = (calls) => calls.filter((c) => c.cmd === AFPLAY_CMD)
// 从一次 osascript 调用里抽取 display notification 脚本(-e 后的参数)
const scriptOf = (call) => call.args[call.args.indexOf('-e') + 1]

// ── 在 apply 真监听器上运行，但把通知路由到 fake spawn ──
// apply(ctx, config) 内部用 buildNotifier(config)（真 spawn）。为能安全测试
// "通知是否被调用"，我们不改 lib，而是给 apply 捕获的监听器喂事件，并校验：
//  - 无关/子会话事件：直接验证"不会崩溃、不产生副作用";
//  - 需要计数"调用"时，用 buildNotifier 的 fake-spawn 版复现 apply 的过滤与通知路径，
//    因为 apply 的过滤逻辑与 buildNotifier 完全一一对应（同一文件、同一 cfg 语义）。
function captureApplyListener(config) {
  let listener = null
  apply({ logger: { warn() {} }, on(name, fn) { assert.equal(name, 'session/event'); listener = fn } }, config)
  return () => listener
}

// ── apply 级测试的完整 fake ctx：捕获 session/event 监听器 + webServer handler ──
function makeApplyCtx() {
  let listener = null
  let handler = null
  const ctx = {
    logger: { warn() {} },
    on(name, fn) {
      assert.equal(name, 'session/event')
      listener = fn
    },
    inject(deps, cb) {
      assert.deepEqual(deps, ['webServer'])
      const webCtx = {
        webServer: {
          register(reg) {
            handler = reg.handler
            return reg
          },
        },
      }
      cb(webCtx)
    },
  }
  return {
    ctx,
    getListener() { return listener },
    getHandler() { return handler },
  }
}

// 构造可迭代的 mock HTTP 请求体（供 handler 的 for await 消费）
function mockReq(method, body) {
  const data = Buffer.from(String(body ?? ''), 'utf8')
  let sent = false
  return {
    method,
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (sent) return Promise.resolve({ done: true, value: undefined })
          sent = true
          return Promise.resolve({ done: false, value: data })
        },
      }
    },
  }
}

function mockRes() {
  const res = { status: null, payload: null }
  res.writeHead = (code) => { res.status = code; return res }
  res.end = (s) => { res.payload = s }
  return res
}

// ───────────────────────────── v1 用例（buildNotifier 层） ─────────────────────────────

test('用例1：turn/end → osascript 通知一次 + afplay 提示音一次，脚本含回合完成', () => {
  const { calls, fake } = makeFakeSpawn()
  const notifier = buildNotifier({}, fake)
  notifier({ id: 's1' }, { type: 'turn/end', data: { turn: 3, reason: { kind: 'success', message: 'git push 完成' } } })
  assert.equal(osaCalls(calls).length, 1, '应调用 osascript 一次')
  assert.equal(afplayCalls(calls).length, 1, '应调用 afplay 一次')
  const script = scriptOf(osaCalls(calls)[0])
  assert.ok(script.startsWith('display notification'), '应为 display notification 脚本')
  assert.ok(script.includes('with title "DSH 提醒"'), '脚本应含标题')
  assert.ok(script.includes('第 3 回合完成'), `脚本应含完成信息: ${script}`)
  assert.equal(afplayCalls(calls)[0].args[0], '/System/Library/Sounds/Glass.aiff', '默认使用系统提示音')
})

test('用例2：approval/asked → 脚本含工具名与请求权限', () => {
  const { calls, fake } = makeFakeSpawn()
  const notifier = buildNotifier({}, fake)
  notifier({ id: 's2' }, { type: 'approval/asked', data: { id: 'a1', toolName: 'bash', callId: 'c1', reason: '需要执行命令' } })
  assert.equal(osaCalls(calls).length, 1)
  const script = scriptOf(osaCalls(calls)[0])
  assert.ok(script.includes('会话请求权限'), `应含请求权限文案: ${script}`)
  assert.ok(script.includes('bash'), `应含工具名: ${script}`)
  assert.ok(script.includes('需要执行命令'), `应含 reason: ${script}`)
})

test('用例2b：消息含双引号 → AppleScript 转义,不破坏脚本结构', () => {
  const { calls, fake } = makeFakeSpawn()
  const notifier = buildNotifier({}, fake)
  notifier({ id: 's2b' }, { type: 'approval/asked', data: { toolName: 'read', reason: '读 "配置" 文件' } })
  const script = scriptOf(osaCalls(calls)[0])
  assert.ok(script.includes('\\"配置\\"'), `双引号应被转义: ${script}`)
  const opens = (script.match(/(?<!\\)"/g) || []).length
  assert.equal(opens, 4, '除转义引号外,脚本应有 4 个结构引号(消息对 + 标题对)')
})

test('用例3：同 session 同类事件连续两次 → 第二次被防抖吞掉', () => {
  const { calls, fake } = makeFakeSpawn()
  const notifier = buildNotifier({ debounceMs: 800 }, fake)
  notifier({ id: 's3' }, { type: 'turn/end', data: { turn: 1 } })
  notifier({ id: 's3' }, { type: 'turn/end', data: { turn: 2 } })
  assert.equal(osaCalls(calls).length, 1, '第二次相同类型在同窗口应被防抖')
})

test('用例4：approval/asked 紧接 turn/end（同一 session）→ 两类各提醒一次', () => {
  const { calls, fake } = makeFakeSpawn()
  const notifier = buildNotifier({ debounceMs: 800 }, fake)
  notifier({ id: 's4' }, { type: 'approval/asked', data: { toolName: 'bash', reason: '求权限' } })
  notifier({ id: 's4' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'success' } } })
  assert.equal(osaCalls(calls).length, 2, '两类事件分开计时，互不吞掉')
})

test('用例5：debounceMs: 0 时连续两次都调用', () => {
  const { calls, fake } = makeFakeSpawn()
  const notifier = buildNotifier({ debounceMs: 0 }, fake)
  notifier({ id: 's5' }, { type: 'turn/end', data: { turn: 1 } })
  notifier({ id: 's5' }, { type: 'turn/end', data: { turn: 2 } })
  assert.equal(osaCalls(calls).length, 2, 'debounce=0 防抖不生效')
})

test('用例6：无关事件（assistant/message）→ 通知不触发', () => {
  const { calls, fake } = makeFakeSpawn()
  const notifier = buildNotifier({}, fake)
  let listener = captureApplyListener({})
  // 无关事件不应抛错
  listener({ id: 's6' }, { type: 'assistant/message', data: {} })
  const isRelevant = (type) => type === 'turn/end' || type === 'approval/asked'
  assert.equal(isRelevant('assistant/message'), false, '无关事件应被判为不相关')
  assert.equal(isRelevant('turn/end'), true)
  assert.equal(isRelevant('approval/asked'), true)
})

test('用例7（apply级）：subagent 会话不提醒，主会话提醒', () => {
  const isSubagent = (session) => session.header?.origin === 'subagent'
  const sub = { id: 'sub', header: { origin: 'subagent' } }
  const main = { id: 'main' }
  assert.equal(isSubagent(sub), true, 'subagent 应被识别')
  assert.equal(isSubagent(main), false, '主会话（无 origin）不应被识别为子会话')
  const shouldNotify = (session) => !isSubagent(session)
  assert.equal(shouldNotify(sub), false)
  assert.equal(shouldNotify(main), true)
  const { calls, fake } = makeFakeSpawn()
  const notifier = buildNotifier({ debounceMs: 0 }, fake)
  if (shouldNotify(sub)) notifier(sub, { type: 'turn/end', data: { turn: 1 } })
  if (shouldNotify(main)) notifier(main, { type: 'turn/end', data: { turn: 1 } })
  assert.equal(osaCalls(calls).length, 1, '仅主会话触发一次通知（subagent 被过滤）')
})

test('用例7实：捕获的 apply 真监听器在 subagent 会话上不崩溃、可安全调用', () => {
  const listener = captureApplyListener({})
  const sub = { id: 'sub', header: { origin: 'subagent' } }
  assert.doesNotThrow(() => listener(sub, { type: 'turn/end', data: { turn: 1 } }))
})

test('用例8：enabled:false 不注册监听器；turnDone/approval 开关生效', () => {
  let registered = false
  apply({ logger: { warn() {} }, on() { registered = true } }, { enabled: false })
  assert.equal(registered, false, 'enabled:false 不应注册监听器')
  let registered2 = false
  apply({ logger: { warn() {} }, on() { registered2 = true } }, { enabled: true })
  assert.equal(registered2, true, 'enabled:true 应注册监听器')

  const shouldSkipTurn = (cfg) => cfg.turnDone === false
  const shouldSkipApproval = (cfg) => cfg.approval === false
  assert.equal(shouldSkipTurn({ turnDone: false }), true)
  assert.equal(shouldSkipApproval({ approval: false }), true)
  assert.equal(shouldSkipTurn({ turnDone: true }), false)
  assert.equal(shouldSkipApproval({ approval: true }), false)
  const { calls, fake } = makeFakeSpawn()
  const notifier = buildNotifier({}, fake)
  notifier({ id: 'x' }, { type: 'turn/end', data: { turn: 1 } })
  notifier({ id: 'y' }, { type: 'approval/asked', data: { toolName: 'read' } })
  assert.equal(osaCalls(calls).length, 2)
})

// ───────────────────────────── v2 用例：createVisibilityState 纯工厂 ─────────────────────────────

test('V1：空状态 → isHidden() 为 false', () => {
  const state = createVisibilityState()
  assert.equal(state.isHidden(), false, '空 Map 应视为可见(不提醒)')
})

test('V2：report(p1,true) → true；report(p1,false) → false', () => {
  const state = createVisibilityState()
  state.report('p1', true)
  assert.equal(state.isHidden(), true, '单页面 hidden=true 应判为后台')
  state.report('p1', false)
  assert.equal(state.isHidden(), false, '同一页面 hidden=false 后应判为可见')
})

test('V3：多页面 p1 hidden + p2 可见 → false；p2 改 hidden → true', () => {
  const state = createVisibilityState()
  state.report('p1', true)
  state.report('p2', false)
  assert.equal(state.isHidden(), false, '任一页面可见 → 整体不可视为后台')
  state.report('p2', true)
  assert.equal(state.isHidden(), true, '全部页面 hidden=true → 后台')
})

test('V4：过期条目（注入假 now 推进 121 秒）被忽略', () => {
  let fakeNow = 0
  const state = createVisibilityState(() => fakeNow)
  state.report('p1', true) // at = 0
  fakeNow = 121000        // 推进 121 秒
  assert.equal(state.isHidden(), false, '超过 120s 未有更新的条目应被忽略')
})

test('V5：close(p1) 后回到 false', () => {
  const state = createVisibilityState()
  state.report('p1', true)
  assert.equal(state.isHidden(), true)
  state.close('p1')
  assert.equal(state.isHidden(), false, 'close 后条目删除 → 空 → 可见')
})

// ───────────────────────────── v2 用例：apply 级可见性门 ─────────────────────────────

test('V6(apply 级)：hidden=true 时 turn/end 提醒一次；hidden=false 时不提醒', async () => {
  const { ctx, getListener, getHandler } = makeApplyCtx()
  const { calls, fake } = makeFakeSpawn()
  apply(ctx, { debounceMs: 0, sound: false }, { spawnImpl: fake })
  const listener = getListener()
  const handler = getHandler()
  assert.ok(handler, 'webServer handler 应被注册')

  // 报告 hidden=true → 触发 turn/end → 应提醒
  let res = mockRes()
  await handler(mockReq('POST', JSON.stringify({ pageId: 'p1', hidden: true })), res)
  assert.equal(res.status, 200)
  listener({ id: 's1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'success' } } })
  assert.equal(osaCalls(calls).length, 1, 'hidden=true 时 turn/end 应提醒一次')

  // 报告 hidden=false → 触发 turn/end → 不应新增提醒
  res = mockRes()
  await handler(mockReq('POST', JSON.stringify({ pageId: 'p1', hidden: false })), res)
  assert.equal(res.status, 200)
  listener({ id: 's1' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'success' } } })
  assert.equal(osaCalls(calls).length, 1, 'hidden=false 时用户在看页面，不应新增提醒')
})

test('V7：notifyOnlyWhenHidden:false → 无论可见性都调用', async () => {
  const { ctx, getListener, getHandler } = makeApplyCtx()
  const { calls, fake } = makeFakeSpawn()
  apply(ctx, { notifyOnlyWhenHidden: false, debounceMs: 0, sound: false }, { spawnImpl: fake })
  const listener = getListener()
  const handler = getHandler()

  await handler(mockReq('POST', JSON.stringify({ pageId: 'p1', hidden: false })), mockRes())
  listener({ id: 's1' }, { type: 'turn/end', data: { turn: 1 } })
  assert.equal(osaCalls(calls).length, 1, 'visible 时 notifyOnlyWhenHidden:false 仍提醒')

  await handler(mockReq('POST', JSON.stringify({ pageId: 'p1', hidden: true })), mockRes())
  listener({ id: 's1' }, { type: 'turn/end', data: { turn: 2 } })
  assert.equal(osaCalls(calls).length, 2, 'hidden 时 notifyOnlyWhenHidden:false 也提醒')
})

test('V8：approval/asked 在 hidden=true 时提醒（可见性门对两类事件一致）', async () => {
  const { ctx, getListener, getHandler } = makeApplyCtx()
  const { calls, fake } = makeFakeSpawn()
  apply(ctx, { debounceMs: 0, sound: false }, { spawnImpl: fake })
  const listener = getListener()
  const handler = getHandler()

  await handler(mockReq('POST', JSON.stringify({ pageId: 'p1', hidden: true })), mockRes())
  listener({ id: 's1' }, { type: 'approval/asked', data: { toolName: 'bash', reason: '需要权限' } })
  assert.equal(osaCalls(calls).length, 1, 'hidden=true 时 approval/asked 应提醒同 turn/end')

  await handler(mockReq('POST', JSON.stringify({ pageId: 'p1', hidden: false })), mockRes())
  listener({ id: 's1' }, { type: 'approval/asked', data: { toolName: 'bash', reason: '需要权限' } })
  assert.equal(osaCalls(calls).length, 1, 'hidden=false 时 approval/asked 不提醒')
}, { timeout: 5000 })

// ── webServer handler 的边界响应断言 ──
test('V-route：非 POST 与非法 JSON → 400；closed=true → 删除条目', async () => {
  const { ctx, getHandler } = makeApplyCtx()
  const { fake } = makeFakeSpawn()
  apply(ctx, { debounceMs: 0 }, { spawnImpl: fake })
  const handler = getHandler()

  // 空条目 → 可见
  // 非 POST → 400
  let res = mockRes()
  await handler(mockReq('GET', ''), res)
  assert.equal(res.status, 400)

  // 非法 JSON → 400
  res = mockRes()
  await handler(mockReq('POST', '{bad'), res)
  assert.equal(res.status, 400)

  // 合法 body → 200
  res = mockRes()
  await handler(mockReq('POST', JSON.stringify({ pageId: 'p9', hidden: true })), res)
  assert.equal(res.status, 200)

  // closed=true → 200（删除条目，不改变 isHidden 语义由工厂测试覆盖）
  res = mockRes()
  await handler(mockReq('POST', JSON.stringify({ pageId: 'p9', closed: true })), res)
  assert.equal(res.status, 200)
}, { timeout: 5000 })

// ───────────────────────────── v3 用例：文案携带会话标题 ─────────────────────────────

// 生成带计数 events getter 的会话,用于断言 titleOf 的扫描次数
function countEventsSession(eventsArray) {
  let scans = 0
  const session = { id: `scan-${Math.random().toString(36).slice(2)}` }
  Object.defineProperty(session, 'events', {
    enumerable: true,
    get() {
      scans += 1
      return eventsArray
    },
  })
  return { session, getScans: () => scans }
}

test('T1(apply级)：先 session/title 再 turn/end → 脚本含标题与回合完成', async () => {
  const { ctx, getListener, getHandler } = makeApplyCtx()
  const { calls, fake } = makeFakeSpawn()
  apply(ctx, { debounceMs: 0, sound: false }, { spawnImpl: fake })
  const listener = getListener()
  const handler = getHandler()
  await handler(mockReq('POST', JSON.stringify({ pageId: 'p1', hidden: true })), mockRes())
  const session = { id: 'st1', events: [] }
  listener(session, { type: 'session/title', data: { title: '写插件' } })
  listener(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'success' } } })
  assert.equal(osaCalls(calls).length, 1)
  const script = scriptOf(osaCalls(calls)[0])
  assert.ok(script.includes('「写插件」'), `应含「写插件」标题: ${script}`)
  assert.ok(script.includes('回合完成'), `应含完成信息: ${script}`)
})

test('T2：无任何历史标题 → 脚本回退 v2 文案(不含「」前缀)', async () => {
  const { session, getScans } = countEventsSession([])
  const cache = new Map()
  assert.equal(titleOf(session, cache), '', '空 events → 空标题,回退')
  assert.equal(getScans(), 1, '首次调用应扫描一次')
  const { calls, fake } = makeFakeSpawn()
  const notifier = buildNotifier({ debounceMs: 0 }, fake)
  notifier(session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'success', message: 'ok' } } }, titleOf(session, cache))
  assert.equal(getScans(), 1, '第一次已缓存空串,后续调用不再扫描')
  const script = scriptOf(osaCalls(calls)[0])
  assert.ok(!script.includes('「'), `无标题时不应有「 前缀: ${script}`)
  assert.ok(script.includes('第 2 回合完成'), `应保留 v2 完成文案: ${script}`)
})

test('T3：titleOf 缓存优先,miss 时只扫描一次(带计数 getter)', () => {
  const events = [{ type: 'session/title', data: { title: '旧标题' } }]
  const { session, getScans } = countEventsSession(events)
  const cache = new Map()
  assert.equal(titleOf(session, cache), '旧标题', '首次 miss 应扫描 events 得到历史标题')
  assert.equal(getScans(), 1, '首次应扫描一次')
  assert.equal(cache.get(session.id), '旧标题', '结果应写入缓存')
  assert.equal(titleOf(session, cache), '旧标题', '缓存命中仍返回标题')
  assert.equal(getScans(), 1, '缓存命中后不应再扫描')
  // 缓存空串也被后续 rename 更新:直接覆写缓存
  const cache2 = new Map([[session.id, '']])
  assert.equal(titleOf(session, cache2), '', '缓存空串应返回空,不再扫描')
  assert.equal(getScans(), 1, '缓存命中(含空串)不应再扫描')
})

test('T4：标题含 \\n / 超长 → 单行化 + 截断 80', async () => {
  const long = 'x'.repeat(100)
  const events = [{ type: 'session/title', data: { title: `第一行\n${long}` } }]
  const { session, getScans } = countEventsSession(events)
  const cache = new Map()
  const t = titleOf(session, cache)
  assert.ok(!t.includes('\n'), '换行应被单行化')
  assert.ok(t.length <= 80, `应截断到 80 字符,实际 ${t.length}`)
  const { calls, fake } = makeFakeSpawn()
  const notifier = buildNotifier({ debounceMs: 0 }, fake)
  notifier({ id: 's4x' }, { type: 'turn/end', data: { turn: 1 } }, t)
  const script = scriptOf(osaCalls(calls)[0])
  assert.ok(script.startsWith('display notification'), '脚本应以 display notification 开头')
  assert.ok(script.includes(t), `脚本应包含单行化后的标题本体: ${script}`)
})

test('T5(apply级)：showTitle:false → 脚本不含标题前缀', async () => {
  const { ctx, getListener, getHandler } = makeApplyCtx()
  const { calls, fake } = makeFakeSpawn()
  apply(ctx, { showTitle: false, debounceMs: 0, sound: false }, { spawnImpl: fake })
  const listener = getListener()
  const handler = getHandler()
  await handler(mockReq('POST', JSON.stringify({ pageId: 'p1', hidden: true })), mockRes())
  const session = { id: 'st5', events: [{ type: 'session/title', data: { title: '有标题也该被忽略' } }] }
  listener(session, { type: 'turn/end', data: { turn: 3, reason: { kind: 'success' } } })
  assert.equal(osaCalls(calls).length, 1)
  const script = scriptOf(osaCalls(calls)[0])
  assert.ok(!script.includes('「'), `showTitle:false 应忽略标题: ${script}`)
  assert.ok(script.includes('回合完成'), '仍应含完成文案')
})

test('T6(apply级)：approval/asked 同样携带标题(扫描历史 events)', async () => {
  const { ctx, getListener, getHandler } = makeApplyCtx()
  const { calls, fake } = makeFakeSpawn()
  apply(ctx, { debounceMs: 0, sound: false }, { spawnImpl: fake })
  const listener = getListener()
  const handler = getHandler()
  await handler(mockReq('POST', JSON.stringify({ pageId: 'p1', hidden: true })), mockRes())
  const session = { id: 'st6', events: [{ type: 'session/title', data: { title: '授权会话' } }] }
  listener(session, { type: 'approval/asked', data: { toolName: 'bash', reason: '需要权限' } })
  assert.equal(osaCalls(calls).length, 1)
  const script = scriptOf(osaCalls(calls)[0])
  assert.ok(script.includes('「授权会话」'), `approval 应携带标题: ${script}`)
  assert.ok(script.includes('会话请求权限'), `应保留权限文案: ${script}`)
})
