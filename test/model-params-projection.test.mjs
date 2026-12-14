// 审计 04：即时保存重构使输出上限「已保存却显示为空、恢复默认无效」。
// 回归口径：宿主公开投影 → 客户端归一 → 真实编辑器，全程用真实投影（`publicResult`），
// 不只检查按钮状态，最后核对持久值确实清空 / 确实写入。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { publicResult } from '../lib/web-host.js'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  .replace("return { name: 'dsh-unified-router',", "return { providerById, ModelsPanel, planModelFields, name: 'dsh-unified-router',")
const flatten = node => node && typeof node === 'object' ? [node, ...(node.children || []).flatMap(flatten)] : []
const tick = () => new Promise(resolve => setImmediate(resolve))
const MODEL_ID = 'm1'
const modelKeyFor = id => `${id}:${MODEL_ID}`

// ── 宿主投影：缺席 ≠ 显式清除 ────────────────────────────────────────────────
test('宿主投影：未声明旧字段的行不补 maxTokensOverride，真实 params.maxTokens 原样保留', () => {
  const rows = [
    ['apikey.snapshot', { provider: 'unisound', hasKey: true, models: [{ id: MODEL_ID, name: 'M1', enabled: true, params: { maxTokens: 8192 } }] }],
    ['managed.models', { provider: 'qwenwork', models: [{ id: MODEL_ID, name: 'M1', params: { maxTokens: 8192 } }], source: 'remote' }],
    ['workbuddy.models', { models: [{ id: MODEL_ID, name: 'M1', params: { maxTokens: 8192 } }], source: 'remote' }],
  ]
  for (const [method, raw] of rows) {
    const projected = publicResult(method, raw)
    const row = projected.models[0]
    assert.equal(Object.hasOwn(row, 'maxTokensOverride'), false, `${method} 不得给未声明旧字段的行补 null`)
    assert.equal(row.params.maxTokens, 8192, `${method} 必须保留真实保存的输出上限`)
    // 幂等：快照文件恢复 / 写后乐观补丁会把已投影的行再投影一次。
    const again = publicResult(method, { ...raw, models: [row] }).models[0]
    assert.deepEqual(again, row, `${method} 二次投影必须稳定`)
  }
})

test('宿主投影：商汤旧字段与显式清空照实保留；旧版写进快照的 null 残留不再回吐', () => {
  const legacy = publicResult('plan.snapshot', { models: [{ id: MODEL_ID, name: 'M1', maxTokensOverride: 8192, params: { maxTokens: 8192 } }] })
  assert.equal(legacy.models[0].maxTokensOverride, 8192)
  assert.equal(legacy.models[0].params.maxTokens, 8192)

  const cleared = publicResult('plan.snapshot', { models: [{ id: MODEL_ID, name: 'M1', maxTokensOverride: null, params: { maxTokens: null } }] })
  assert.equal(cleared.models[0].maxTokensOverride, null, '显式清除必须保留为 null')
  assert.equal(cleared.models[0].params.maxTokens, null)

  // 0.9.63 / 0.9.64 给所有行补过 `maxTokensOverride: null`，这类残留不能再把真实值抹掉。
  const stale = publicResult('apikey.snapshot', { provider: 'unisound', hasKey: true,
    models: [{ id: MODEL_ID, name: 'M1', enabled: true, maxTokensOverride: null, params: { maxTokens: 8192 } }] })
  assert.equal(Object.hasOwn(stale.models[0], 'maxTokensOverride'), false)
  assert.equal(stale.models[0].params.maxTokens, 8192)
})

// ── 客户端归一 ────────────────────────────────────────────────────────────────
function loadClient() {
  const hooks = []
  let cursor = 0, client
  const react = {
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useRef(value) { return hooks[cursor++] ??= { current: value } },
    useState(value) {
      const slot = hooks[cursor++] ??= { value: typeof value === 'function' ? value() : value }
      return [slot.value, next => { slot.value = typeof next === 'function' ? next(slot.value) : next }]
    },
    useEffect() {},
  }
  vm.runInNewContext(source, {
    URL, AbortController, AbortSignal, setTimeout, clearTimeout,
    localStorage: { getItem: () => null, setItem() {} },
    window: { __ModuleLoader__: { load(spec) { client = spec.factory(() => react) } } },
  })
  return { client, begin() { cursor = 0 } }
}

test('客户端归一：旧字段只在来源声明时解释，重复收编与快照残留都不抹掉真实值', () => {
  const { client } = loadClient()
  const { planModelFields } = client
  // 未声明旧字段（其它渠道的真实公开投影）
  const plain = planModelFields({ params: { maxTokens: 8192 } })
  assert.equal(plain.params.maxTokens, 8192)
  assert.equal(Object.hasOwn(plain, 'maxTokensOverride'), false)
  // 重复收编（写后乐观补丁会把已归一的行再归一）
  assert.deepEqual(planModelFields(plain), plain)
  // 旧字段为真实数字：它是该来源的权威值
  assert.equal(planModelFields({ maxTokensOverride: 4096, params: { maxTokens: 4096 } }).params.maxTokens, 4096)
  // 显式清空（商汤旧字段与 params 同步为 null）
  assert.equal(planModelFields({ maxTokensOverride: null, params: { maxTokens: null } }).params.maxTokens, null)
  assert.equal(planModelFields({ maxTokensOverride: null }).params.maxTokens, null)
  // 旧版快照残留：旧字段 null + 真实 params → 不得抹掉
  assert.equal(planModelFields({ maxTokensOverride: null, params: { maxTokens: 8192 } }).params.maxTokens, 8192)
  // 写回合并：旧行残留 null + 新回包真实 params → 不得抹掉
  const merged = planModelFields({ ...planModelFields({ maxTokensOverride: null, params: { maxTokens: 8192 } }), params: { maxTokens: 16384 } })
  assert.equal(merged.params.maxTokens, 16384)
})

// ── 端到端：真实投影 → 真实编辑器 ────────────────────────────────────────────
function fixture(kind) {
  const { client, begin } = loadClient()
  const id = kind === 'apikey' ? 'unisound' : kind === 'managed' ? 'qwenwork' : 'workbuddy'
  // 渠道真实的持久化设置（apikey-models / managed-models / workbuddy-models 同形）
  const saved = { [MODEL_ID]: { maxTokens: 8192 } }
  const calls = []
  const row = () => ({ id: MODEL_ID, name: '模型 M1', context: 128000, output: 65536, contextWindow: 128000,
    maxOutputLength: 65536, defaultContextWindow: 128000, defaultMaxOutputLength: 65536,
    efforts: ['off', 'medium'], attachment: false, reasoning: true, enabled: true, params: { ...saved[MODEL_ID] } })
  const account = { id: `${id}-1`, name: '账号', uid: 'u1', signedIn: true, enabled: true, source: 'browser', windows: [] }
  const readRaw = method => method === 'apikey.snapshot'
    ? { provider: id, hasKey: true, enabled: true, registered: true, catalogSource: 'remote', models: [row()] }
    : method === 'managed.snapshot' ? { provider: id, enabled: true, registered: true, authMethods: ['browser'], accounts: [account] }
      : method === 'workbuddy.snapshot' ? { accounts: [account], enabled: true }
        : method === 'managed.models' ? { provider: id, models: [row()], source: 'remote' }
          : { models: [row()], source: 'remote' }
  const writeMethod = kind === 'apikey' ? 'apikey.setModelParams' : kind === 'managed' ? 'managed.setModelParams' : 'workbuddy.setModelParams'
  const rpc = async (method, payload) => {
    calls.push({ method, payload })
    if (method === writeMethod) {
      saved[MODEL_ID] = { ...saved[MODEL_ID], ...payload.params }
      const raw = kind === 'apikey' ? { modelId: MODEL_ID, ...row() } : { provider: id, models: [row()], source: 'remote' }
      return { ok: true, value: publicResult(method, raw) }
    }
    if (['apikey.snapshot', 'managed.snapshot', 'managed.models', 'workbuddy.snapshot', 'workbuddy.models'].includes(method)) {
      return { ok: true, value: publicResult(method, readRaw(method)) }
    }
    return { ok: true, value: {} }
  }
  const store = client.createRouterStore(rpc, id)
  const provider = client.providerById(id)
  const ui = {
    providerId: id, query: '', setQuery() {}, page: 0, setPage() {}, enabledFirst: true, setEnabledFirst() {},
    editParams: modelKeyFor(id), loading: false, failed: false, isPending: () => false,
    act(method, ...args) { if (method === 'toggleParams') { ui.editParams = ui.editParams === args[0] ? '' : args[0]; return } return store[method]?.(...args) },
    invoke: (method, ...args) => store[method](...args),
  }
  const editor = () => {
    begin()
    const node = flatten(client.ModelsPanel(provider.models(store.getSnapshot()), ui))
      .find(item => typeof item.type === 'function' && item.type.name === 'PlanModelParams')
    assert.ok(node, `${id} 应渲染通用数值编辑器`)
    return flatten(node.type(node.props))
  }
  const input = () => editor().find(item => item.props['aria-label'] === '自定义输出上限')
  const restore = () => editor().find(item => item.type === 'button' && item.children.includes('恢复默认'))
  const writes = () => calls.filter(call => call.method === writeMethod)
  return { id, store, saved, calls, rpc, editor, input, restore, writes }
}

for (const kind of ['apikey', 'managed', 'workbuddy']) {
  test(`编辑器（${kind}）：输入报错后恢复默认会丢弃无效草稿，无覆盖时不多写`, async () => {
    const f = fixture(kind)
    try {
      await f.store.load(f.id)
      for (const initial of [8192, '']) {
        assert.equal(f.input().props.value, initial)
        f.input().props.onChange({ target: { value: '0' } })
        f.input().props.onBlur()
        await tick()
        assert.ok(f.editor().some(node => node.props.role === 'alert'))
        f.restore().props.onClick()
        await tick(); await tick()
        assert.equal(f.input().props.value, '')
        assert.ok(!f.editor().some(node => node.props.role === 'alert'))
        assert.equal(f.writes().length, 1)
      }
    } finally { f.store.dispose() }
  })

  test(`编辑器（${kind}）：已保存的输出上限如实显示，恢复默认触发真实保存并清空持久值`, async () => {
    const f = fixture(kind)
    try {
      await f.store.load(f.id)
      // 已保存 8192 → 输入框不能是空
      assert.equal(f.input().props.value, 8192, '已保存的输出上限必须显示出来')
      // 只改过这一项时点「恢复默认」：必须真的发一次保存
      f.restore().props.onClick()
      await tick(); await tick()
      assert.equal(f.writes().length, 1, '恢复默认必须触发一次真实保存')
      assert.equal(f.writes()[0].payload.params.maxTokens, null)
      // 持久值确实清空（不只检查按钮状态）
      assert.equal(f.saved[MODEL_ID].maxTokens, null)
      // 写回后的行也必须如实反映清空
      assert.equal(f.input().props.value, '')
      // 再次归一 + 刷新（强制实时重读）后仍是清空态
      await f.store.load(f.id, false, true)
      assert.equal(f.input().props.value, '')
      assert.equal(f.saved[MODEL_ID].maxTokens, null)
    } finally { f.store.dispose() }
  })

  test(`编辑器（${kind}）：首次保存写回持久值，刷新后仍在，恢复默认仍能清空`, async () => {
    const f = fixture(kind)
    try {
      f.saved[MODEL_ID] = {}
      await f.store.load(f.id)
      assert.equal(f.input().props.value, '', '未保存时输入框为空')
      f.input().props.onChange({ target: { value: '32000' } })
      f.input().props.onBlur()
      await tick(); await tick()
      assert.equal(f.writes().length, 1)
      assert.equal(f.writes()[0].payload.params.maxTokens, 32000)
      assert.equal(f.saved[MODEL_ID].maxTokens, 32000, '持久值必须写入')
      assert.equal(f.input().props.value, 32000, '写回后编辑器显示新值')
      // 刷新（宿主重读）后仍显示
      await f.store.load(f.id, false, true)
      assert.equal(f.input().props.value, 32000)
      // 再点恢复默认：必须发保存（不能因为「看起来没变化」而跳过）
      f.restore().props.onClick()
      await tick(); await tick()
      assert.equal(f.writes().length, 2)
      assert.equal(f.writes()[1].payload.params.maxTokens, null)
      assert.equal(f.saved[MODEL_ID].maxTokens, null)
    } finally { f.store.dispose() }
  })
}
