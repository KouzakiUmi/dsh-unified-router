import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

test('TRAE 流内错误：4001 不泄漏原文或引导绑定供应商，1005 保留额度分类', async t => {
  const kernel = new URL('./kernel.mjs', import.meta.url).href
  const hooks = registerHooks({
    resolve(id, context, next) {
      return id.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(id, context)
    },
  })
  t.after(() => hooks.deregister())
  // 入口仅含本适配器；复用宿主桩，不读取账号，也不写共享构建物。
  const entry = new URL('../vendor/channel-pack/src/trae-adapter.ts', import.meta.url)
  const { outputFiles } = await build({ entryPoints: [fileURLToPath(entry)], bundle: true, write: false,
    platform: 'node', format: 'esm', target: 'node22', external: ['@deepseek-ai/*'] })
  const { TraeAdapter } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`)
  const adapter = new TraeAdapter({ fetchImpl: () => assert.fail('此用例不应发起请求') })
  const frame = (event, data) => `event:${event}\ndata:${JSON.stringify(data)}\n\n`
  const consume = events => Array.fromAsync(adapter.consumeSse(new Response(events), { model: 'fixture', messages: [] }))

  await assert.rejects(consume(frame('error', { code: 4001, message: 'private-fixture-detail' })), error => {
    assert.equal(error.code, 'SERVER')
    assert.match(error.message, /code=4001/)
    assert.doesNotMatch(error.message, /private-fixture-detail|供应商|自定义模型|API\s*Key|BYOK/iu)
    return true
  })
  // 已有正文时不会重放；断言的是宿主收到的额度分类，而非重试循环的内部标记。
  const started = frame('output', { response: '已开始' })
  await assert.rejects(consume(started + frame('error', { code: 1005, message: '' })), {
    code: 'QUOTA_EXCEEDED', message: /套餐权益不足或额度受限.*code=1005/,
  })
})
