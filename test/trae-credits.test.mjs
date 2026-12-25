import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const kernel = new URL('./kernel.mjs', import.meta.url).href
const hooks = registerHooks({
  resolve(id, context, next) {
    return id.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(id, context)
  },
})
const entry = new URL('../vendor/channel-pack/src/trae-credits.ts', import.meta.url)
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(entry)], bundle: true, write: false,
  platform: 'node', format: 'esm', target: 'node22', external: ['@deepseek-ai/*'],
})
const { fetchTraeCreditBalance } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
)

const credential = { uid: 'fixture-uid', access_token: 'fixture-token', device_id: '123456789012345', machine_id: 'fixture-machine' }
const product = { appId: 'fixture-app', deviceBrand: 'PC' }
const pack = (limit, used, end, extra = {}) => ({
  entitlement_base_info: { quota: { credits_limit: limit }, display_desc: '测试包', ...extra.base },
  usage: { credits_amount: used }, expire_time: end,
})
const balanceOf = packs => fetchTraeCreditBalance(credential, product, async () => Response.json({ user_entitlement_pack_list: packs }))

test('TRAE 余额：过期包标记失效且剩余额只进 expiredTotal', async () => {
  const now = Math.floor(Date.now() / 1000)
  const balance = await balanceOf([pack(100, 20, now - 60), pack(50, 10, now + 3600)])
  assert.equal(balance.total, 40)
  assert.equal(balance.expiredTotal, 80)
  assert.deepEqual(balance.packages.map(pkg => [pkg.name, pkg.active, pkg.remaining]), [
    ['测试包', false, 80], ['测试包', true, 40],
  ])
})

test('TRAE 余额：credits_limit=-1 保留无限标记，不当成零额度包丢弃', async () => {
  const now = Math.floor(Date.now() / 1000)
  const balance = await balanceOf([pack(-1, 999, now + 3600)])
  assert.equal(balance.total, 0)
  assert.equal(balance.expiredTotal, 0)
  assert.equal(balance.packages.length, 1)
  assert.deepEqual(
    [balance.packages[0].unlimited, balance.packages[0].active, balance.packages[0].remaining, balance.packages[0].total],
    [true, true, 0, 0],
  )
})

test('TRAE 余额：base.end_time 优先且兼容毫秒时间戳', async () => {
  const now = Date.now()
  const balance = await balanceOf([pack(100, 0, Math.floor(now / 1000) + 3600, { base: { end_time: String(now - 1000) } })])
  assert.equal(balance.packages[0].active, false)
  assert.equal(balance.packages[0].deductionEndTime, now - 1000)
  assert.equal(balance.total, 0)
  assert.equal(balance.expiredTotal, 100)
})

test('TRAE 余额：当前契约无 outlasts 落点，保留逐包到期而不合并窗口损失', async () => {
  const now = Math.floor(Date.now() / 1000)
  const balance = await balanceOf([
    pack(100, 20, now + 60),
    pack(50, 10, now + 120),
    pack(25, 5, 0),
    pack(-1, 999, now + 180),
    pack(40, 10, now - 60),
  ])
  assert.deepEqual(Object.keys(balance).sort(), ['expiredTotal', 'packages', 'total'])
  assert.equal('outlasts' in balance, false)
  assert.ok(balance.packages.every(pkg => !('outlasts' in pkg)))
  assert.deepEqual(balance.packages.map(pkg => [pkg.active, pkg.remaining, pkg.deductionEndTime, pkg.unlimited]), [
    [true, 80, (now + 60) * 1000, undefined],
    [true, 40, (now + 120) * 1000, undefined],
    [true, 20, undefined, undefined],
    [true, 0, (now + 180) * 1000, true],
    [false, 30, (now - 60) * 1000, undefined],
  ])
  assert.equal(balance.total, 140)
  assert.equal(balance.expiredTotal, 30)
})

test.after(() => hooks.deregister())
