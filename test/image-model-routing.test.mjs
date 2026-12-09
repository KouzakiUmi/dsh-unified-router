import test from 'node:test'
import assert from 'node:assert/strict'
import {
  registerTools, registerBailianTools, registerSenseNovaTools, registerUnifiedImageTool,
} from '../lib/image-tools.js'

test('统一生图 execute 把明确选择的模型原样交给正确渠道，不带渠道前缀、不换回默认', async t => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2sAAAAASUVORK5CYII='
  const calls = []
  let tool
  for (const register of [registerTools, registerBailianTools, registerSenseNovaTools]) {
    t.after(register({ resolveKey: async () => 'fixture-key' }))
  }
  t.after(registerUnifiedImageTool({
    tools: { register(value) { tool = value; return () => {} } }, defineTool: value => value,
    attachments: {
      async readImage() { assert.fail('文生图没有参考图') },
      async saveImage({ mediaType, data }) {
        return { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType, bytes: data.length, width: 1, height: 1 }
      },
    },
    async fetchImpl(url, init) {
      calls.push({ host: new URL(url).hostname, body: JSON.parse(init.body) })
      return Response.json({ data: [{ b64_json: png }] })
    },
  }))
  const signal = new AbortController().signal
  for (const [requested, provider, model, host] of [
    ['agnes/agnes-image-2.1-flash', 'agnes', 'agnes-image-2.1-flash', 'api.agnes-ai.cn'],
    ['bailian/qwen-image-3.0-pro', 'bailian', 'qwen-image-3.0-pro', 'token-plan.cn-beijing.maas.aliyuncs.com'],
    ['sensenova/sensenova-u1.5-lite', 'sensenova', 'sensenova-u1.5-lite', 'token.sensenova.cn'],
    ['agnes-image-2.1-flash', 'agnes', 'agnes-image-2.1-flash', 'api.agnes-ai.cn'],
    [undefined, 'agnes', 'agnes-image-2.5-flash', 'api.agnes-ai.cn'],
  ]) {
    const args = Object.freeze({ prompt: '测试', ...(requested === undefined ? {} : { model: requested }) })
    const value = await tool.execute(args, { signal })
    assert.equal(calls.at(-1).host, host)
    assert.equal(calls.at(-1).body.model, model)
    assert.equal(value.provider, provider)
    assert.equal(value.model, model)
    assert.ok(tool.output.render(args, value)[0].text.includes(`${provider}/${model}`))
  }
  for (const model of ['agnes/qwen-image-3.0-pro', 'missing/agnes-image-2.1-flash', '', null, 2]) {
    await assert.rejects(tool.execute({ prompt: '测试', model }, { signal }), /图像模型无效/)
  }
  assert.equal(calls.length, 5, '显式错选不能改投其它渠道或默认模型')
})
