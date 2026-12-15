// 图像注册表：legacy（`request` + `resolveKey`）与账号绑定（`execute` + `resolveContext`）
// 两种形状共存。注册表只按条目**声明的形状**分派可用性判据，不认识任何渠道名。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  registerImageProvider, listImageProviders, listUsableImageProviders,
  imageContextId, __resetImageProviders,
} from '../lib/image-registry.js'

const spec = extra => ({ models: ['m'], sizes: ['1K'], ratios: ['1:1'], ...extra })
const legacy = (extra = {}) => ({
  id: 'legacy-fixture', title: 'Legacy', image: spec({ request: () => ({}) }), resolveKey: async () => 'k', ...extra,
})
const bound = (extra = {}) => ({
  id: 'bound-fixture', title: 'Bound', image: spec({ execute: async () => ({}) }),
  resolveContext: async () => ({ id: 'acct-1' }), ...extra,
})
const ids = async () => (await listUsableImageProviders()).map(provider => provider.id)

test.afterEach(() => __resetImageProviders())

test('账号绑定条目：无 request、无 resolveKey 也可用，可用性只看 resolveContext', async () => {
  registerImageProvider(bound())
  assert.deepEqual(await ids(), ['bound-fixture'])
  assert.equal(typeof listImageProviders()[0].image.execute, 'function')
  assert.equal(Object.hasOwn(listImageProviders()[0].image, 'request'), false, '未声明 request 时不写该键')
})

test('resolveContext 解析不出带非空字符串 id 的上下文 → 不可用（不发凭据读取之外的请求）', async () => {
  for (const resolved of [null, undefined, {}, { id: '' }, { id: 7 }, 'acct-1', []]) {
    __resetImageProviders()
    registerImageProvider(bound({ resolveContext: async () => resolved }))
    assert.deepEqual(await ids(), [], `resolveContext 返回 ${JSON.stringify(resolved) ?? String(resolved)} 时不得可用`)
  }
  __resetImageProviders()
  registerImageProvider(bound({ resolveContext: async () => { throw new Error('credential store offline') } }))
  assert.deepEqual(await ids(), [], '解析抛错按「不可用」处理，不让异常冒泡')
})

test('legacy 条目形状不变：没有 resolveContext 键，仍按 resolveKey 判可用', async () => {
  registerImageProvider(legacy())
  const [entry] = listImageProviders()
  assert.deepEqual(Object.keys(entry).sort(), ['id', 'image', 'isEnabled', 'resolveKey', 'title'])
  assert.equal(typeof entry.image.request, 'function')
  assert.equal(Object.hasOwn(entry.image, 'execute'), false)
  assert.deepEqual(await ids(), ['legacy-fixture'])
  __resetImageProviders()
  registerImageProvider(legacy({ resolveKey: async () => null }))
  assert.deepEqual(await ids(), [], '没有 Key 的 legacy 渠道不可用')
})

test('声明了 resolveContext 的条目不再读 resolveKey（两种判据互斥）', async () => {
  let keyReads = 0
  let contextReads = 0
  registerImageProvider(bound({
    resolveKey: async () => { keyReads += 1; return 'k' },
    resolveContext: async () => { contextReads += 1; return { id: 'acct-1' } },
  }))
  assert.deepEqual(await ids(), ['bound-fixture'])
  assert.equal(keyReads, 0, '账号绑定条目不读 Key')
  assert.equal(contextReads, 1)
})

test('isEnabled 为 false 时不读任何凭据：既不取 Key 也不解析上下文', async () => {
  let reads = 0
  const off = () => false
  registerImageProvider(legacy({ isEnabled: off, resolveKey: async () => { reads += 1; return 'k' } }))
  registerImageProvider(bound({ isEnabled: off, resolveContext: async () => { reads += 1; return { id: 'acct-1' } } }))
  assert.deepEqual(await ids(), [])
  assert.equal(reads, 0)
})

test('声明校验：request 与 execute 都缺被拒；注销幂等且只撤销本次登记', () => {
  assert.throws(() => registerImageProvider({ id: 'x', title: 'X', image: spec({}) }), /声明无效/)
  assert.throws(() => registerImageProvider({ id: '', image: spec({ request() {} }) }), /声明无效/)
  assert.throws(() => registerImageProvider({ id: 'x', image: null, resolveContext: async () => ({ id: 'a' }) }), /声明无效/)
  assert.deepEqual(listImageProviders(), [])
  const first = registerImageProvider(bound())
  // 同 id 再次登记：旧注销函数不得误删新登记。
  const second = registerImageProvider(bound({ title: 'Bound 2' }))
  first(); first()
  assert.deepEqual(listImageProviders().map(provider => provider.title), ['Bound 2'])
  second()
  assert.deepEqual(listImageProviders(), [])
})

test('imageContextId：可用性判据与执行前复核共用同一条', () => {
  assert.equal(imageContextId({ id: 'acct-1' }), 'acct-1')
  for (const bad of [null, undefined, {}, { id: '' }, { id: 1 }, 'acct-1']) assert.equal(imageContextId(bad), '')
})
