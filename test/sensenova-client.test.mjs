import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const tick = () => new Promise(resolve => setImmediate(resolve))
function reactHarness() {
  const hooks = []; let cursor = 0; const scheduled = []
  return {
    hooks, begin() { cursor = 0 }, flush() { for (const run of scheduled.splice(0)) run() },
    dispose() { for (const hook of hooks) hook?.cleanup?.() },
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState(initial) {
      const index = cursor++
      if (!hooks[index]) hooks[index] = { value: typeof initial === 'function' ? initial() : initial }
      return [hooks[index].value, value => { hooks[index].value = typeof value === 'function' ? value(hooks[index].value) : value }]
    },
    useRef(initial) { const index = cursor++; if (!hooks[index]) hooks[index] = { current: initial }; return hooks[index] },
    useEffect(run, deps) {
      const index = cursor++, old = hooks[index]
      if (!old || deps.some((value, i) => value !== old.deps[i])) scheduled.push(() => { old?.cleanup?.(); hooks[index] = { deps, cleanup: run() } })
    },
  }
}
function loadClient() {
  const react = reactHarness(); let module
  const context = { URL, AbortController, navigator: {}, window: { __ModuleLoader__: { load(spec) { module = spec.factory(() => react) } } } }
  const exposed = source.replace("return { name: 'dsh-unified-router',", "globalThis.__providerById = providerById; return { name: 'dsh-unified-router',")
  vm.runInNewContext(exposed, context, { filename: 'client.js' })
  return { module, react, providerById: context.__providerById }
}

test('商汤密码登录动作发送 plan.loginWithPassword，空输入本地拒绝', async () => {
  const { module } = loadClient()
  const calls = []
  const call = async (method, payload) => {
    calls.push({ method, payload })
    if (method === 'plan.snapshot') return { ok: true, value: { provider: 'sensenova-token-plan', hasApiKey: true, registerProvider: true, providerRegistered: true, models: [], quota: { status: 'needs-console' } } }
    if (method === 'plan.loginWithPassword') return { ok: true, value: { quota: { status: 'ready', pools: [] } } }
    if (method === 'settings.snapshot') return { ok: true, value: { cursor: 'c', entries: {} } }
    if (method === 'provider.status') return { ok: true, value: { statuses: {} } }
    return { ok: true, value: {} }
  }
  const store = module.createRouterStore(call, 'sensenova-token-plan')
  try {
    await store.load('sensenova-token-plan'); await tick()
    assert.equal(await store.planLoginWithPassword('', 'x'), false)
    assert.equal(await store.planLoginWithPassword('u', '  '), false)
    assert.equal(calls.filter(c => c.method === 'plan.loginWithPassword').length, 0, '空输入不发请求')
    assert.equal(await store.planLoginWithPassword(' 13800000000 ', 'pw'), true)
    const c = calls.find(c => c.method === 'plan.loginWithPassword')
    assert.equal(c.payload.username, '13800000000', '账号 trim')
    assert.equal(c.payload.password, 'pw')
    assert.equal(c.payload.provider, 'sensenova-token-plan')
    assert.equal(store.getSnapshot().plan.quota.status, 'ready')
  } finally { store.dispose() }
})

test('商汤无 Key 时显示待配置且禁用提供方开关，不报运行中', () => {
  const { providerById, react } = loadClient()
  const provider = providerById('sensenova-token-plan')
  const plan = { hasApiKey: false, registerProvider: true, providerRegistered: true, models: [] }
  assert.deepEqual(JSON.parse(JSON.stringify(provider.statusFrom({ plan }))), {
    closed: false, accounts: 0, cardMeta: '待配置 Key · 0 模型', models: 0,
    label: '待配置 Key', tone: 'warn',
  })
  assert.equal(provider.channel({ plan })[0].enabled, undefined)
  react.dispose()
})
