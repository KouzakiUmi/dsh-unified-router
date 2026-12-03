import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeCodeArtsStream } from '../lib/managed-providers/codearts-stream.js'

const choice = (index, delta, extra = {}) => ({ index, delta, finish_reason: null, ...extra })
async function normalize(packets) {
  const wire = packets.map(p => `data: ${JSON.stringify(p)}\n\n`).join('') + 'data: [DONE]\n\n'
  const input = new Response(wire, { headers: { 'content-type': 'text/event-stream' } })
  const text = await normalizeCodeArtsStream(input, { model: 'fixture' }).text()
  return text.trim().split('\n\n').map(s => s.slice(6)).map(s => s === '[DONE]' ? s : JSON.parse(s))
}

test('CodeArts：完整消息比流增量多的尾字须在 stop 帧交给原生解码器', async () => {
  const usage = { completion_tokens: 2 }
  const [first, last, meter, done] = await normalize([
    { choices: [choice(0, { content: '周' })] },
    { choices: [choice(0, {}, { message: { content: '周报' }, finish_reason: 'stop' })] },
    { choices: [], usage },
  ])
  assert.equal([first, last].map(p => p.choices[0].delta.content ?? '').join(''), '周报')
  assert.equal(last.choices[0].finish_reason, 'stop')
  assert.deepEqual(meter.usage, usage)
  assert.equal(done, '[DONE]')
})

test('CodeArts：同帧增量先计入，交错的 choice 和思考字段各自只补自己的后缀', async () => {
  const [, end] = await normalize([
    { choices: [choice(0, { content: '甲', reasoning_content: '想' }), choice(1, { content: 'A' })] },
    { choices: [choice(1, { content: 'B' }, { message: { content: 'ABC' }, finish_reason: 'stop' }),
      choice(0, { reasoning: '一' }, { message: { content: '甲乙', reasoning_text: '想一想' }, finish_reason: 'stop' })] },
  ])
  assert.deepEqual(end.choices.map(c => c.delta), [{ content: 'BC' }, { reasoning: '一想', content: '乙' }])
})

test('CodeArts：旧版与标准帧交替时共用同一段已发正文；落后或冲突快照不重放', async () => {
  const part = middle => ({ choices: [choice(0, {}, { message: { content: middle } })] })
  const frames = await normalize([{ text: '周' }, part('周报'), { text: '周报' },
    { delta: { content: '：' } }, part('周'), part('冲突'), { choices: [choice(0, {},
      { message: { content: '周报：晴' }, finish_reason: 'stop' })] }])
  assert.equal(frames.flatMap(p => p.choices ?? []).map(c => c.delta.content ?? '').join(''), '周报：晴')
})
