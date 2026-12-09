import test from 'node:test'
import assert from 'node:assert/strict'
import { stepfunStudioSpec as spec } from '../lib/managed-providers/stepfun-studio.js'

const origin = 'https://studio.stepfun.com', token = 'fixture-only'
function setup(events) {
  const calls = []; let count = 0
  const handle = { getCredential: async () => ({ token }), async fetch(url, init) {
    assert.equal(new URL(url).origin, origin); assert.equal(init.redirect, 'error'); assert.equal(init.headers.Cookie, 'Oasis-Token=' + token)
    calls.push(JSON.parse(init.body)); init.signal?.throwIfAborted()
    if (url.endsWith('GetStudioPlaygroundConfig')) return Response.json({chat:{models:[{model:'fixture',display_name:'Fixture'}]}})
    if (url.endsWith('CreateConversation')) return Response.json({conversation:{conversation_id: String(++count)}})
    return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\r\n\r\n').join(''), {headers:{'content-type':'text/event-stream'}})
  } }
  const run = async (messages, tools = [], signal) => (await spec.createTransport(handle)).fetch(origin+'/v1/chat/completions', { signal, body:JSON.stringify({messages,tools}) }, {row:{id:'fixture'}})
  return {handle, calls, run}
}
const user = {role:'user', content:'hello'}, done = {type:'done',data:{}}, text = delta => ({type:'text_delta',data:{delta}})
test('Studio 只从账号目录获取模型并拒绝非法凭据', async () => {
  const {handle} = setup([]); assert.equal((await spec.fetchModels(handle, {}))[0].id,'fixture'); assert.equal(spec.sanitizeCredential({token:'x; leak'}),null)
  assert.equal((await spec.parseCredential(token,handle)).uid,'studio-preview-slot')
})
test('Studio 工具结果使用原调用 id 并创建独立上游会话', async () => {
  const {run,calls} = setup([text('{"studio_tool":{"name":"lookup","arguments":{"x":1}}}'),done]); const tools=[{function:{name:'lookup'}}]
  const result = await (await run([user],tools)).text(); const chunks=result.split('\n\n').filter(l=>l.startsWith('data: {')).map(l=>JSON.parse(l.slice(6)))
  const call=chunks.flatMap(c=>c.choices[0].delta.tool_calls||[])[0]; assert.equal(call.function.name,'lookup'); assert.equal(chunks.at(-1).choices[0].finish_reason,'tool_calls')
  await (await run([user,{role:'assistant',tool_calls:[call]},{role:'tool',tool_call_id:call.id,content:'unique-result'}])).text()
  assert.notEqual(calls[1].conversation_id,calls[3].conversation_id); assert.equal(JSON.parse(calls[3].chat.content).at(-1).tool_call_id,call.id)
})
test('Studio 原样流出文本；上游断流、未声明工具或取消均不重放', async () => {
  assert.match(await (await setup([text('hello'),done]).run([user])).text(),/hello/)
  const truncated=setup([text('partial')]); await assert.rejects((await truncated.run([user])).text()); assert.equal(truncated.calls.length,2)
  await assert.rejects((await setup([text('{"studio_tool":{"name":"shell","arguments":{}}}'),done]).run([user],[{function:{name:'lookup'}}])).text())
  const cancelled=setup([]); await assert.rejects(cancelled.run([user],[],AbortSignal.abort())); assert.ok(cancelled.calls.length<=1)
})
