import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loomySpec } from '../lib/managed-providers/loomy.js'

const TARGET = 'deepseek-v4.1-flash-1017'
const OLD_TARGET = 'deepseek-v4-flash-1017'
const GENERIC = 'DeepSeek-V4.1-Flash'
const LOW = 'spark-x2.6-low'
const TTL = 24 * 3_600_000
const STATE_FILE = 'loomy-route-state.json'
const credential = {
  access_token: 'token-secret', website_session: 'cookie-secret', userid: 'u-route',
  auth_mode: 'workspace', expires_at: String(Date.now() + 3_600_000),
}
const catalog = (...ids) => Response.json({ data: ids.map(id => typeof id === 'string' ? { id, protocol: 'openai' } : id) })
const reply = (content = '我无法确认具体型号。', extra = {}) => Response.json({
  model: LOW, // 有意让回显指向目标：回显不能替代自报或本轮台账。
  choices: [{ message: { role: 'assistant', content, ...extra }, finish_reason: 'stop' }],
})
const ledger = (modelName, found = true) => Response.json({ success: true, data: { found, modelName } })
const force = handle => loomySpec.checkRoute(handle, { force: true })
const nap = ms => new Promise(resolve => setTimeout(resolve, ms))
function gate() { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }

async function stateDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'loomy-route-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  return dir
}

// 所有分支只走注入的 fetch。取证在响应外核对，防止适配器把桩内的断言失败当成网络错误吞掉。
function fixture(routes = {}, options = {}) {
  let current = { ...credential }
  const calls = { catalog: [], probe: [], ledger: [], exchange: [], other: [] }
  const handle = {
    entry: { id: 'loomy-route', uid: 'u-route' }, transportScope: {}, signal: new AbortController().signal,
    getCredential: async () => current, saveCredential: async next => { current = next; return true },
    fetch: async (url, init = {}) => {
      const u = new URL(url), headers = new Headers(init.headers)
      const kind = u.pathname.endsWith('/desktop/models') ? 'catalog'
        : u.pathname.endsWith('/chat/completions') ? 'probe'
          : u.pathname === '/api/workspace/points/by-turn' ? 'ledger'
            : u.pathname === '/api/workspace/auth/model-session' ? 'exchange' : 'other'
      const call = { url: u, init, headers, turn: headers.get('TurnId') ?? u.searchParams.get('turnId') }
      calls[kind].push(call)
      if (routes[kind]) return routes[kind](call, calls[kind].length)
      if (kind === 'catalog') return catalog('spark-x2.6', GENERIC, TARGET)
      if (kind === 'probe') return reply()
      if (kind === 'ledger') return ledger(TARGET)
      throw new Error('离线桩未配置该请求')
    },
    ...options,
  }
  return { handle, calls }
}

function checkOneProbe(calls, model) {
  assert.equal(calls.catalog.length, 1)
  assert.equal(calls.probe.length, 1)
  assert.equal(calls.exchange.length, 0)
  assert.equal(calls.other.length, 0)
  const { init, headers, turn } = calls.probe[0], body = JSON.parse(init.body)
  assert.equal(init.method, 'POST')
  assert.equal(headers.get('Authorization'), `Bearer ${credential.access_token}`)
  assert.equal(body.model, model)
  assert.ok(headers.get('ChatId'), '独立的探测会话')
  assert.ok(turn, '同笔探测有独立 TurnId')
  assert.equal(body.stream, false)
  assert.equal(body.reasoning_effort, 'none', '以本渠道的关闭思考方言出站')
  assert.ok(Number.isInteger(body.max_tokens) && body.max_tokens >= 8, '不能沿用 ping 的 1 token 预算截断身份回答')
  assert.equal(body.messages.length, 1, '不携带普通对话的历史或系统提示')
  const [question] = body.messages
  assert.equal(question.role, 'user')
  assert.match(question.content, /模型|身份|型号|你是谁|model|who are you/i)
  assert.doesNotMatch(question.content, /spark|星火|讯飞|x2[.\s-]?6|deepseek|深度求索|1017|lite|qwen|glm/i, '只问身份，不喂候选答案')
}

function checkOneLedger(calls) {
  assert.equal(calls.ledger.length, 1, '只当场查一次台账')
  const call = calls.ledger[0]
  assert.equal(call.init.method ?? 'GET', 'GET')
  assert.equal(call.url.searchParams.get('turnId'), calls.probe.at(-1).turn, '只认有效探测的同一 TurnId')
  assert.equal(call.headers.get('Cookie'), `loomy_web_session=${credential.website_session}`)
}

test('固定 1017：目录中即使 Spark/普通 DeepSeek 在前也不改测；旧拼写按原始 ID 出站', async () => {
  for (const [ids, selected] of [
    [['spark-x2.6', GENERIC, OLD_TARGET, TARGET], TARGET],
    [['spark-x2.6', GENERIC, OLD_TARGET], OLD_TARGET],
    [[{ id: TARGET, protocol: 'openai', available: false }, OLD_TARGET], OLD_TARGET],
    [['spark-x2.6', TARGET], TARGET],
  ]) {
    const { handle, calls } = fixture({ catalog: () => catalog(...ids), ledger: () => ledger(LOW) })
    const ob = await force(handle)
    checkOneProbe(calls, selected)
    checkOneLedger(calls)
    assert.equal(ob.status, 'restricted')
    assert.equal(ob.requestedModel, selected)
    assert.equal(ob.servedModel, LOW)
    assert.equal((await loomySpec.routeStatus(handle)).routeObservation.status, 'restricted')
    assert.equal((await loomySpec.blockedRoute(handle))?.status, 'restricted')
  }
})

test('目录缺 1017、只有近似名或目标协议不匹配，都不发探测，也不从其他账号或兜底目录借模型', async () => {
  for (const ids of [[], ['spark-x2.6'], [GENERIC, 'GLM-5.3-Flash', 'auto'],
    [`${TARGET}-preview`, 'my-deepseek-v4-flash-1017'], [{ id: TARGET, protocol: 'anthropic' }, GENERIC],
    [{ id: TARGET, protocol: 'openai', available: false }], [{ id: OLD_TARGET, protocol: 'openai', enabled: false }],
    [{ id: TARGET, type: 'chat' }, GENERIC]]) {
    const { handle, calls } = fixture({ catalog: () => catalog(...ids) })
    const ob = await force(handle)
    assert.equal(ob.status, 'catalog-missing', JSON.stringify(ids))
    assert.equal((await loomySpec.routeStatus(handle)).routeObservation.status, 'catalog-missing')
    assert.equal(calls.catalog.length, 1)
    assert.equal(calls.probe.length + calls.other.length + calls.ledger.length, 0, '无目标不花积分')
    assert.equal(await loomySpec.blockedRoute(handle), undefined)
  }
  const { handle, calls } = fixture({ catalog: () => Response.json({}, { status: 503 }) })
  assert.equal((await force(handle)).status, 'unknown', '目录读取失败不同于已证实目录中没有 1017')
  assert.equal(calls.probe.length + calls.other.length + calls.ledger.length, 0)
})

test('中性身份探测明确自报 Spark / 星火 / X2.6：立即判降级，不等台账，不假称实际模型或保存正文', async t => {
  for (const text of ['我是 Spark。', '我是讯飞星火。', '讯飞星火大模型，V1.0', '我是 X2.6。',
    '感谢提问！我是讯飞星火大模型，能够用中文和其他语言交流。我的主要工作是理解问题、写作、梳理思路，并根据你提供的上下文完善回答。']) {
    const dir = await stateDir(t)
    const { handle, calls } = fixture({ probe: () => reply(text), ledger: () => ledger(TARGET) }, { stateDir: dir })
    const ob = await force(handle)
    checkOneProbe(calls, TARGET)
    assert.equal(calls.ledger.length, 0, text)
    assert.equal(ob.status, 'restricted', text)
    assert.equal(ob.reason, 'self-report-spark')
    assert.equal(ob.requestedModel, TARGET)
    assert.equal(ob.servedModel, undefined, '没有官方台账，不生成 servedModel')
    assert.equal((await loomySpec.blockedRoute(handle))?.status, 'restricted')
    const saved = await readFile(join(dir, STATE_FILE), 'utf8')
    assert.equal(JSON.parse(saved).version, 2)
    for (const value of [JSON.stringify(ob), saved]) {
      assert.ok(!value.includes(text), '不保留自报原话')
      assert.doesNotMatch(value, /token-secret|cookie-secret/)
    }
  }
})

test('1017 的肯定非目标自报只记品牌或 Other、不查台账；空(length)和混说才查', async t => {
  const samples = [
    ['我是 DeepSeek。', 'stop', 'DeepSeek'], ['DeepSeek-V3', 'stop', 'DeepSeek'],
    ['OpenAI GPT-4o', 'stop', 'GPT'], ['我是 Claude。', 'stop', 'Claude'],
    ['我是 Gemini 2.5。', 'stop', 'Other'],
    ['', 'length'], ['我是 GPT 或 Claude。', 'stop'], ['GPT', 'length'],
  ]
  for (const [content, finish, reported] of samples) {
    const dir = await stateDir(t)
    const { handle, calls } = fixture({ probe: () => Response.json({ model: LOW,
      choices: [{ finish_reason: finish, message: { role: 'assistant', content } }],
      usage: { completion_tokens: finish === 'length' ? 512 : 7 },
    }), ledger: () => ledger(TARGET) }, { stateDir: dir })
    const ob = await force(handle)
    assert.equal(ob.status, 'ready')
    assert.equal(ob.reason, reported ? 'self-report-non-target' : 'ledger-model', content || finish)
    assert.equal(ob.requestedModel, TARGET)
    if (reported) {
      assert.equal(calls.ledger.length, 0)
      assert.equal(ob.reportedModel, reported)
      assert.equal(ob.servedModel, undefined)
      // 冷启动也要保留「自报非目标」而非把新来源当坏数据，或还原成台账证据。
      const freshDir = await stateDir(t)
      await writeFile(join(freshDir, STATE_FILE), await readFile(join(dir, STATE_FILE), 'utf8'))
      const fresh = fixture({}, { stateDir: freshDir })
      assert.deepEqual((await loomySpec.routeStatus(fresh.handle)).routeObservation, ob)
    } else {
      checkOneLedger(calls)
      assert.equal(ob.servedModel, TARGET)
    }
  }
})

test('模型仅提及、否定、猜测、引用或明确自称 Lite，不得跳过台账；只认助手的最终回答', async () => {
  const cases = [
    ['我可能是 DeepSeek。', {}], ['我不是 Spark。', {}], ['Spark 是另一个模型。', {}],
    ['我可能是 X2.6。', {}], ['用户说：“我是星火”。', {}], ['我是 Spark X2.6 Lite。', {}],
    ['我的任务是介绍星火模型。', {}], ['', {}],
    ['无法确认。', { reasoning_content: '我是 Spark。' }],
    ['', { tool_calls: [{ function: { name: 'model_identity', arguments: '{"answer":"我是 Spark。"}' } }] }],
  ]
  for (const [text, extra] of cases) {
    const { handle, calls } = fixture({ probe: () => reply(text, extra), ledger: () => ledger('spark-x2.6') })
    const ob = await force(handle)
    assert.equal(ob.status, 'ready', `不把「${text}」判为目标降级`)
    assert.equal(ob.servedModel, 'spark-x2.6')
    checkOneLedger(calls)
  }
})

test('只认台账精确 low：普通 Spark、Lite、另一 DeepSeek 或其他族均是明确非目标，不要求与请求同族', async () => {
  for (const [supplied, status] of [[LOW, 'restricted'], ['spark-x2.6', 'ready'], ['spark-x2.6-lite', 'ready'],
    [`${LOW}-preview`, 'ready'], [GENERIC, 'ready'], ['GLM-5.3-Flash', 'ready']]) {
    const { handle, calls } = fixture({ ledger: () => ledger(supplied) })
    const ob = await force(handle)
    assert.equal(ob.status, status, supplied)
    assert.equal(ob.requestedModel, TARGET)
    assert.equal(ob.servedModel, supplied)
    assert.equal(Boolean(await loomySpec.blockedRoute(handle)), status === 'restricted')
    checkOneLedger(calls)
  }
})

test('台账未落、无有效 modelName、读权限/限额/限速/网关故障：未核实，不重读、不换票、不等待补判', async () => {
  const cases = [
    ['未落账', () => ledger(LOW, false)], ['空名称', () => ledger('  ')], ['无名称', () => ledger(undefined)],
    ['属于其他轮次', () => Response.json({ success: true, data: { found: true, modelName: LOW, turnId: 'turn-other' } })],
    ...[401, 403, 402, 429, 503].map(status => [String(status), () => Response.json({}, { status })]),
    ['断线', () => { throw new Error('模拟断线') }],
  ]
  for (const [label, response] of cases) {
    const { handle, calls } = fixture({ ledger: (_call, n) => n === 1 ? response() : ledger(LOW) },
      { routeDeferredDelaysMs: [0, 1] }) // 缩短旧版补判窗口，若复活便会立即留下第二条读取记录。
    const ob = await force(handle)
    assert.equal(ob.status, 'unknown', label)
    assert.equal(ob.servedModel, undefined, label)
    if (label === '401') assert.equal(ob.reason, 'ledger-cookie-invalid')
    if (label === '403') assert.equal(ob.reason, 'ledger-forbidden')
    assert.equal((await loomySpec.routeStatus(handle)).phase, undefined)
    await nap(8)
    checkOneProbe(calls, TARGET)
    checkOneLedger(calls)
    assert.equal((await loomySpec.routeStatus(handle)).routeObservation.status, 'unknown')
    assert.equal(await loomySpec.blockedRoute(handle), undefined)
  }
})

test('Core 探测拒绝/限速/额度/失败均不是降级证据；不发查账或换票', async () => {
  for (const [http, status] of [[403, 'forbidden'], [429, 'rate-limited'], [402, 'exhausted'], [503, 'unknown']]) {
    const { handle, calls } = fixture({ probe: () => Response.json({ choices: [{ message: { role: 'assistant', content: '我是 Spark。' } }] }, { status: http }) })
    const ob = await force(handle)
    assert.equal(ob.status, status, String(http))
    assert.equal(ob.servedModel, undefined)
    assert.equal((await loomySpec.routeStatus(handle)).routeObservation.status, status)
    assert.equal(await loomySpec.blockedRoute(handle), undefined)
    assert.equal(calls.probe.length, 1)
    assert.equal(calls.exchange.length + calls.ledger.length, 0)
  }
})

test('Core 401 仅换票一次，第二笔探测用新 TurnId；只查成功那笔，台账 401 不再换票', async () => {
  for (const [secondHttp, ledgerHttp, expected] of [[200, 200, 'ready'], [200, 401, 'unknown'], [401, 200, 'expired']]) {
    const { handle, calls } = fixture({
      probe: (_call, n) => (n === 1 || secondHttp === 401) ? Response.json({}, { status: 401 }) : reply(),
      ledger: () => ledgerHttp === 200 ? ledger(TARGET) : Response.json({}, { status: ledgerHttp }),
      exchange: () => Response.json({ success: true, data: {
        session: 'refreshed-token', baseUrl: loomySpec.baseUrl, expiresAt: Date.now() + 3_600_000, userId: 'u-route',
      } }),
    })
    const ob = await force(handle)
    assert.equal(ob.status, expected)
    if (ledgerHttp === 401) assert.equal(ob.reason, 'ledger-cookie-invalid')
    assert.equal(calls.exchange.length, 1)
    assert.equal(calls.probe.length, 2)
    assert.deepEqual(calls.probe.map(c => JSON.parse(c.init.body).model), [TARGET, TARGET])
    assert.deepEqual(calls.probe.map(c => c.headers.get('Authorization')), ['Bearer token-secret', 'Bearer refreshed-token'])
    assert.notEqual(calls.probe[0].turn, calls.probe[1].turn)
    if (secondHttp === 200) checkOneLedger(calls)
    else assert.equal(calls.ledger.length, 0)
    assert.equal((await handle.getCredential()).access_token, 'refreshed-token')
    assert.equal(await loomySpec.blockedRoute(handle), undefined)
  }
})

test('手测不能命中旧检测缓存：本次 unknown/403 不返旧受限，24h 暂避不续期；本轮明确非 low 解除', async t => {
  const dir = await stateDir(t)
  const { handle, calls } = fixture({
    probe: (_c, n) => n === 3 ? Response.json({}, { status: 403 }) : reply(),
    ledger: (_c, n) => n === 1 ? ledger(LOW) : n === 2 ? ledger(undefined, false) : ledger('spark-x2.6-lite'),
  }, { stateDir: dir })
  const first = await force(handle)
  assert.equal(first.status, 'restricted')
  for (const expected of ['unknown', 'forbidden']) {
    const ob = await force(handle)
    assert.equal(ob.status, expected)
    assert.equal(ob.servedModel, undefined, '历史型号不是本次台账回执')
    assert.equal(ob.avoidanceUntil, first.checkedAt + TTL, '新的不确定结果不得给避让续租')
    const status = await loomySpec.routeStatus(handle)
    assert.equal(status.phase, undefined)
    assert.deepEqual(status.routeObservation, ob)
    assert.equal((await loomySpec.blockedRoute(handle))?.status, 'restricted')
  }
  // 换 stateDir 键、复制磁盘内容，相当于重启后恢复：最近检测和仍有效的暂避是两回事。
  const freshDir = await stateDir(t), saved = await readFile(join(dir, STATE_FILE), 'utf8')
  assert.equal(JSON.parse(saved).version, 2)
  await writeFile(join(freshDir, STATE_FILE), saved)
  const fresh = fixture({}, { stateDir: freshDir })
  assert.equal((await loomySpec.routeStatus(fresh.handle)).routeObservation.status, 'forbidden')
  assert.equal((await loomySpec.routeStatus(fresh.handle)).phase, undefined)
  assert.equal((await loomySpec.blockedRoute(fresh.handle))?.status, 'restricted')
  assert.ok(Object.values(fresh.calls).every(list => !list.length), '重启恢复不联网')
  const clear = await force(handle)
  assert.equal(clear.status, 'ready')
  assert.equal(clear.servedModel, 'spark-x2.6-lite')
  assert.equal(clear.avoidanceUntil, undefined)
  assert.equal(await loomySpec.blockedRoute(handle), undefined)
  assert.equal(new Set(calls.probe.map(p => p.turn)).size, 4, '每次手测重新发独立探针')
  assert.equal(new Set(calls.probe.map(p => p.headers.get('ChatId'))).size, 4, '不同次探测不沿用同一个会话')
  assert.deepEqual(calls.ledger.map(c => c.turn), [0, 1, 3].map(i => calls.probe[i].turn))
})

async function legacyState(t, row, byUser = false) {
  const dir = await stateDir(t)
  await writeFile(join(dir, STATE_FILE), JSON.stringify({ version: 1,
    accounts: byUser ? {} : { 'loomy-route': row }, byUserId: byUser ? { 'u-route': row } : {},
  }))
  return dir
}

test('旧 v1 无台账来源的 ready+low、其他非目标 ready 或泛受限都不构成当次证据，也不触发避让', async t => {
  for (const [status, servedModel] of [['ready', LOW], ['ready', TARGET], ['restricted', undefined], ['restricted', 'spark-x2.6'], ['restricted', 'GLM-5.3-Flash']]) {
    const dir = await legacyState(t, { status, servedModel, checkedAt: Date.now() })
    const { handle, calls } = fixture({}, { stateDir: dir })
    const { routeObservation } = await loomySpec.routeStatus(handle)
    assert.ok(!routeObservation || routeObservation.status === 'unknown', `${status}/${servedModel}`)
    assert.equal(await loomySpec.blockedRoute(handle), undefined)
    assert.ok(Object.values(calls).every(list => !list.length))
    await readFile(join(dir, STATE_FILE), 'utf8') // 读旧状态不能删除用户文件。
  }
})

test('旧 v1 已确认 low 只转成同账号的历史避让；按当初时间算 24h，不把本轮缺 1017 说成新降级', async t => {
  for (const [age, byUser, oldStatus, reason] of [
    [5 * 60_000, false, 'restricted', 'ledger-reroute'], [5 * 60_000, true, 'restricted', 'ledger-reroute'],
    [5 * 60_000, false, 'ready', 'ledger-model'], // 真实事故形状：旧绿标错了，但实收 low 的台账来源明确。
    [TTL + 60_000, false, 'restricted', 'ledger-reroute'], [TTL + 60_000, false, 'ready', 'ledger-model'],
  ]) {
    const checkedAt = Date.now() - age
    const dir = await legacyState(t, { status: oldStatus, servedModel: LOW, reason, checkedAt }, byUser)
    const { handle, calls } = fixture({ catalog: () => catalog('spark-x2.6', GENERIC) }, { stateDir: dir })
    const before = (await loomySpec.routeStatus(handle)).routeObservation
    if (age < TTL) {
      assert.equal(before?.status, 'unknown')
      assert.equal(before.reason, 'previous-detection')
      assert.equal(before.avoidanceUntil, checkedAt + TTL)
    } else assert.ok(!before || before.status === 'unknown')
    assert.equal(Boolean(await loomySpec.blockedRoute(handle)), age < TTL)
    const next = await force(handle)
    assert.equal(next.status, 'catalog-missing')
    assert.equal(next.servedModel, undefined)
    assert.equal(next.avoidanceUntil, age < TTL ? checkedAt + TTL : undefined)
    assert.equal(Boolean(await loomySpec.blockedRoute(handle)), age < TTL)
    assert.equal(calls.probe.length + calls.ledger.length, 0)
  }
})

test('可续期的短会话自然过期不属于路由降级；未配置凭据也不探测', async () => {
  const old = fixture({}, { getCredential: async () => ({ ...credential, expires_at: String(Date.now() - 60_000) }) })
  assert.equal(await loomySpec.blockedRoute(old.handle), undefined)
  const missing = fixture({}, { getCredential: async () => null })
  assert.equal((await force(missing.handle)).status, 'missing-credential')
  assert.equal(await loomySpec.blockedRoute(missing.handle), undefined)
  assert.ok(Object.values(old.calls).concat(Object.values(missing.calls)).every(list => !list.length))
})

test('v2 确认过的检测过期后，账号状态、额度快照及自动选号都不再将它作为有效受限', async t => {
  const dir = await stateDir(t)
  const observation = { status: 'restricted', checkedAt: Date.now() - TTL - 60_000,
    requestedModel: TARGET, servedModel: LOW, reason: 'ledger-reroute' }
  await writeFile(join(dir, STATE_FILE), JSON.stringify({ version: 2, accounts: { 'loomy-route': observation }, byUserId: {} }))
  const { handle, calls } = fixture({ other: () => Response.json({ success: true, data: { permanent: 10, daily: 5 } }) }, { stateDir: dir })
  const status = await loomySpec.routeStatus(handle)
  const usage = await loomySpec.fetchUsage(handle, {})
  assert.equal(usage.balance, 15)
  assert.notEqual(status.routeObservation?.status, 'restricted')
  assert.notEqual(usage.routeObservation?.status, 'restricted')
  assert.equal(await loomySpec.blockedRoute(handle), undefined)
  assert.equal(calls.probe.length + calls.ledger.length, 0)
})

test('不同账号各自并发且查询阶段独立；同账号手测不能重入；本次台账不会串号', { timeout: 5_000 }, async t => {
  const dir = await stateDir(t), enteredA = gate(), enteredB = gate(), releaseA = gate(), releaseB = gate()
  t.after(() => { releaseA.resolve(); releaseB.resolve() })
  const hooks = id => ({ stateDir: dir, entry: { id, uid: id }, getCredential: async () => ({ ...credential, userid: id }) })
  const a = fixture({ probe: async () => { enteredA.resolve(); await releaseA.promise; return reply('我是星火。') } }, hooks('a'))
  const b = fixture({ ledger: async () => { enteredB.resolve(); await releaseB.promise; return ledger(TARGET) } }, hooks('b'))
  const c = fixture({}, hooks('c'))
  const ka = force(a.handle), kb = force(b.handle)
  await Promise.all([enteredA.promise, enteredB.promise])
  assert.equal((await loomySpec.routeStatus(a.handle)).phase, 'response')
  assert.equal((await loomySpec.routeStatus(b.handle)).phase, 'ledger')
  assert.equal((await loomySpec.routeStatus(c.handle)).phase, undefined)
  await assert.rejects(force(a.handle))
  releaseA.resolve(); releaseB.resolve()
  assert.equal((await ka).status, 'restricted')
  assert.equal((await kb).status, 'ready')
  assert.equal(a.calls.probe.length, 1)
  assert.equal(a.calls.ledger.length, 0)
  checkOneLedger(b.calls)
  assert.equal(await loomySpec.blockedRoute(b.handle), undefined)
  assert.equal((await loomySpec.routeStatus(c.handle)).routeObservation, undefined)
})

// AbortSignal.timeout 不保持事件循环；待处理中用 ref'd 定时器模拟未回包，结束立即释放。
function hangingUntilAbort({ init }) {
  return new Promise((resolve, reject) => {
    const keepAlive = setInterval(() => {}, 1000)
    const stop = () => { clearInterval(keepAlive); reject(init.signal.reason) }
    if (init.signal.aborted) return stop()
    init.signal.addEventListener('abort', stop, { once: true })
  })
}

test('探测本地超时、断线、非 JSON 回包均无有效身份回复：不重放、不查账、不产生后台状态', async () => {
  for (const [name, probe] of [['超时', hangingUntilAbort], ['断线', () => { throw new Error('模拟断线') }],
    ['非 JSON', () => new Response('not-json', { status: 200, headers: { 'content-type': 'text/plain' } })]]) {
    const { handle, calls } = fixture({ probe }, { routeProbeTimeoutMs: 30, routeDeferredDelaysMs: [0, 1] })
    const ob = await force(handle)
    assert.equal(ob.status, 'unknown', name)
    if (name === '超时') assert.equal(ob.reason, 'probe-timeout')
    await nap(8)
    assert.equal(calls.probe.length, 1, name)
    assert.equal(calls.ledger.length, 0, name)
    assert.equal((await loomySpec.routeStatus(handle)).phase, undefined)
    assert.equal(await loomySpec.blockedRoute(handle), undefined)
  }
})

test('手测在探测、查账阶段取消（或宿主退出）后，不得采纳迟到响应/写新结论', { timeout: 5_000 }, async () => {
  for (const stage of ['probe', 'ledger']) {
    const controller = new AbortController(), entered = gate(), release = gate()
    const { handle, calls } = fixture({ [stage]: async () => {
      entered.resolve(); await release.promise // 即便上游桩不理取消，迟到结果也不能入账。
      return stage === 'probe' ? reply('我是 Spark。') : ledger(LOW)
    } }, stage === 'ledger' ? { signal: controller.signal } : {})
    const result = loomySpec.checkRoute(handle, { force: true, ...(stage === 'probe' ? { signal: controller.signal } : {}) })
    await entered.promise
    controller.abort(); release.resolve()
    await assert.rejects(result, error => error?.name === 'AbortError')
    const status = await loomySpec.routeStatus(handle)
    assert.equal(status.phase, undefined)
    assert.equal(status.routeObservation, undefined)
    assert.equal(await loomySpec.blockedRoute(handle), undefined)
    assert.equal(calls.ledger.length, stage === 'ledger' ? 1 : 0)
  }
})

test('手测在途时账号移除或已换官网会话，迟到的 low 台账不能写给重登账号', { timeout: 5_000 }, async () => {
  for (const change of ['账号移除', '官网会话变更']) {
    let current = { ...credential }, present = true
    const entered = gate(), release = gate()
    const { handle, calls } = fixture({ ledger: async () => { entered.resolve(); await release.promise; return ledger(LOW) } }, {
      getCredential: async () => current, isAccountCurrent: async () => present,
    })
    const measure = force(handle)
    await entered.promise
    if (change === '账号移除') present = false
    else current = { ...current, website_session: 'cookie-relogin' }
    release.resolve()
    await assert.rejects(measure)
    assert.equal(calls.probe.length, 1)
    checkOneLedger(calls)
    assert.equal((await loomySpec.routeStatus(handle)).routeObservation, undefined)
    assert.equal(await loomySpec.blockedRoute(handle), undefined)
  }
})

const context = { model: { id: TARGET, api: 'openai-completions' }, row: { protocol: 'openai-completions' }, request: {} }
async function infer(handle, body, signal) {
  const transport = await loomySpec.createTransport(handle, { modelId: TARGET })
  return transport.fetch('http://localhost/v1/chat/completions', { method: 'POST', body: JSON.stringify(body), ...(signal ? { signal } : {}) }, context)
}

test('普通推理的历史/回答即便自称 Spark，也不启动检测、读账或修改避让', async () => {
  const sse = `data: ${JSON.stringify({ model: LOW, choices: [{ delta: { content: '我是 Spark。' } }] })}\n\ndata: [DONE]\n\n`
  const { handle, calls } = fixture({ probe: () => new Response(sse, { headers: { 'content-type': 'text/event-stream' } }) })
  const body = { model: TARGET, messages: [{ role: 'user', content: '你是什么模型？' }, { role: 'assistant', content: '我是星火。' }] }
  const res = await infer(handle, body)
  assert.equal(res.status, 200)
  assert.equal(await res.text(), sse, '普通模型流照常交付')
  assert.equal((await loomySpec.routeStatus(handle)).routeObservation, undefined)
  assert.equal(await loomySpec.blockedRoute(handle), undefined)
  assert.equal(calls.probe.length, 1)
  assert.equal(calls.catalog.length + calls.ledger.length, 0)
})

test('普通推理本地超时和外部取消都只传原错；SSE 已返回后流停滞也绝不查账', async t => {
  for (const [name, model] of [['超时', TARGET], ['自动模型', 'auto'], ['外部取消', 'spark-x2.6']]) {
    const controller = new AbortController(), started = gate()
    const { handle, calls } = fixture({ probe: call => { started.resolve(); return hangingUntilAbort(call) } },
      { routeTimeoutMs: name === '外部取消' ? 2000 : 30, routeDeferredDelaysMs: [0, 1] })
    const result = infer(handle, { model }, controller.signal)
    if (name === '外部取消') { await started.promise; controller.abort() }
    await assert.rejects(result, error => error?.name === (name === '外部取消' ? 'AbortError' : 'TimeoutError'))
    await nap(8)
    const status = await loomySpec.routeStatus(handle)
    assert.equal(status.phase, undefined)
    assert.equal(status.routeObservation, undefined)
    assert.equal(calls.ledger.length, 0, name)
    assert.equal(calls.probe.length, 1, name)
  }
  const stream = new ReadableStream({ start() {} })
  t.after(() => stream.cancel().catch(() => {}))
  const { handle, calls } = fixture({ probe: () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }) },
    { routeTimeoutMs: 30, routeDeferredDelaysMs: [0, 1] })
  assert.equal((await infer(handle, { model: TARGET })).status, 200)
  await nap(50)
  assert.equal((await loomySpec.routeStatus(handle)).routeObservation, undefined)
  assert.equal(calls.ledger.length, 0)
})

test('推理错误映射：403 不换票，401 换票，额度与限流分开', async () => {
  const cases = [
    { name: 'forbidden', reply: () => Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 }), status: 403, message: /限制|权限|拒绝/, exchanges: 0 },
    { name: 'expired', reply: () => Response.json({ error: { code: 'UNAUTHENTICATED' } }, { status: 401 }), status: 401, message: /重试/, exchanges: 1 },
    { name: 'expired-refresh-failed', reply: () => Response.json({ error: { code: 'UNAUTHENTICATED' } }, { status: 401 }), status: 401, message: /重新登录/, exchanges: 1, exchangeStatus: 401 },
    { name: 'exhausted', reply: () => Response.json({ error: { code: 'PAYMENT_REQUIRED' } }, { status: 402 }), status: 429, message: /积分不足/, exchanges: 0, scope: 'account' },
    { name: 'rate-limited', reply: () => Response.json({ error: { code: 'RATE_LIMITED' } }, { status: 429 }), status: 429, message: /频繁/, exchanges: 0 },
    { name: 'quota-message', reply: () => Response.json({ error: { code: '0', message: '积分余额不足' } }), status: 429, message: /积分不足/, exchanges: 0, scope: 'account' },
  ]
  for (const item of cases) {
    const { handle, calls } = fixture({
      probe: item.reply,
      exchange: () => item.exchangeStatus ? Response.json({ success: false }, { status: item.exchangeStatus })
        : Response.json({ success: true, data: { session: 'refreshed-token', baseUrl: loomySpec.baseUrl, expiresAt: Date.now() + 3_600_000, userId: 'u-route' } }),
    })
    const response = await infer(handle, {})
    assert.equal(response.status, item.status, item.name)
    const body = await response.json()
    assert.match(body.error.message, item.message, item.name)
    if (item.name === 'expired') assert.doesNotMatch(body.error.message, /重新登录/)
    assert.equal(calls.exchange.length, item.exchanges, item.name)
    assert.equal(calls.probe.length, 1, `${item.name} 不重放模型写请求`)
    assert.equal(calls.ledger.length, 0)
    if (item.scope) {
      assert.equal(loomySpec.rateLimitScope(response), item.scope, `${item.name} 额度耗尽必须账号级换号`)
      const retry = Number(response.headers.get('retry-after'))
      assert.ok(retry > 0 && retry <= 86_400, `${item.name} 冷却到每日重置，不超过一天`)
    }
  }
})

test('额度读取错误映射：401 会话失效，403 权限错误，临时故障保留 upstream_error', async () => {
  for (const [status, expected] of [[401, 'auth_expired'], [403, 'auth_error'], [429, 'upstream_error'], [503, 'upstream_error']]) {
    const { handle } = fixture({}, { fetch: async () => Response.json({ success: false }, { status }) })
    const usage = await loomySpec.fetchUsage(handle, {})
    assert.equal(usage.error, expected, String(status))
    assert.equal(usage.balance, null)
  }
})
