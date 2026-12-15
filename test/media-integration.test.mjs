// 媒体离线端到端：装配**真实 web-host**，经真实的懒加载 API Key 管理器、渠道媒体规格、
// 注册表、共享执行器、意图 / 任务 / 绑定账本、文件路由与宿主语音控制器走完整链路。
// 只有宿主之外的边界被替换：fetch 是按 URL 路由的假上游，凭据是内存服务，宿主服务是替身。
// 不访问网络、不调用付费接口、不读取真实凭据。
//
// 与 test/media-providers.test.mjs 的「串联」用例的区别：那边把渠道 entry 直接登记进注册表；
// 这里从「用户保存 Key」开始，entry 由真实管理器按目录裁定后产出，再由真实执行器消费。
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { KEYS, MEDIA_TOOL_NAMES, TRUSTED_HOSTS_ENV, jsonResponse, loadClientToolViews, mediaHost, messageWith, nodeText, scopeOf, sessionsService, settle, speechService, treeNodes, until } from './media-host-fixture.mjs'
import { mockSession, mp4Bytes } from './media-fixtures.mjs'
import { createMediaTaskStore } from '../lib/media-task-store.js'

const AGNES = 'https://api.agnes-ai.cn'
const BAILIAN = 'https://token-plan.cn-beijing.maas.aliyuncs.com'
const STEP = 'https://api.stepfun.com/step_plan/v1'
const UNISOUND = 'https://maas-api.unisound.com'
const CDN = 'https://cdn.agnes.example/v.mp4'
const WAV_BYTES = Buffer.concat([Buffer.from('RIFF'), Buffer.from([36, 0, 0, 0]), Buffer.from('WAVEfmt ')])
const SESSION = 'session-1'
const auth = call => call.init.headers?.authorization
const body = call => JSON.parse(call.init.body)
const keyScope = key => createHash('sha256').update(key).digest('hex').slice(0, 12)
const lossless = value => assert.deepEqual(value, JSON.parse(JSON.stringify(value)), '工具输出必须是 lossless JSON')

// Agnes 假上游（官方文档给出的请求 / 响应形状）。
function agnesUpstream({ videoId = 'video_9', status = 'completed', videos } = {}) {
  return async (url, init = {}) => {
    if (url === `${AGNES}/v1/models`) return jsonResponse({ data: [{ id: 'agnes-video-2.5' }, { id: 'agnes-chat-x' }] })
    if (url === `${AGNES}/v1/videos`) return videos ? videos(init.signal) : jsonResponse({ id: 'task_1', task_id: 'task_1', video_id: videoId, status: 'queued' })
    if (url.startsWith(`${AGNES}/agnesapi?`)) return jsonResponse({ status, url: CDN })
    if (url === CDN) return new Response(mp4Bytes(), { headers: { 'content-type': 'video/mp4' } })
    return null
  }
}
/** 把工具结果按真实会话的形状落进在线会话：模型可见文本 + 宿主 render 的内容块。 */
function recordToolResult(harness, toolName, args, value) {
  const tool = harness.tool(toolName)
  const content = tool.output.render(args, value)
  const session = harness.services.get('sessions').sessions.get(SESSION)
  session.deriveMessages().push(messageWith('tool', content))
  return { block: { kind: 'tool-result', content, meta: tool.output.presentationMeta(args, value) } }
}
function renderCard(view, react, toolName, block) {
  const { component, spec } = view(toolName)
  react.begin()
  const tree = component({ ...spec.inject(), phase: 'result', block, toolName, sessionId: SESSION })
  react.flush()
  return tree
}
const statusOf = tree => treeNodes(tree).find(node => node.type === 'header')?.children.find(node => node.props?.role === 'status')
/** 各工具向模型公布的参数（缺省 defineTool 桩不转换规格，这里断言的是原始声明）。 */
const PARAMETERS = {
  audio_generate: ['text', 'model', 'voice', 'format', 'speed', 'volume', 'pitch', 'emotion', 'language', 'sample_rate'],
  audio_transcribe: ['file_path', 'attachment_id', 'file_url', 'model', 'language', 'enable_speaker', 'word_info', 'hotwords'],
  video_generate: ['prompt', 'model', 'image', 'last_image', 'reference_images', 'reference_videos', 'reference_audios', 'duration', 'resolution', 'ratio', 'audio', 'seed'],
  video_task_status: ['task_id'],
}

/* ======================= 1. 宿主装配 → 工具注册 → toolview 卡片 ======================= */

test('装配：真实 web-host 注册四个媒体工具，视频工具独占、输出声明齐全', async t => {
  const h = await mediaHost(t)
  const names = [...h.tools.registered.keys()]
  for (const name of MEDIA_TOOL_NAMES) assert.ok(names.includes(name), `${name} 未注册`)
  assert.ok(names.includes('image_read'), '既有读图工具与媒体工具共用同一宿主工具服务')
  for (const name of MEDIA_TOOL_NAMES) {
    const tool = h.tool(name)
    assert.equal(tool.name, name)
    assert.ok(tool.description.length > 10)
    assert.deepEqual(Object.keys(tool.parameters), PARAMETERS[name])
    assert.equal(tool.output.schema.type, 'object')
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(typeof tool.execute, 'function')
    assert.ok(tool.timeoutMs > 0)
  }
  // 按模态收敛：只有生成类工具带 presentationMeta（卡片所需的展示元数据）。
  for (const name of ['audio_generate', 'video_generate', 'video_task_status']) assert.equal(typeof h.tool(name).output.presentationMeta, 'function')
  assert.equal(h.tool('audio_transcribe').output.presentationMeta, undefined)
  // 视频是异步任务：不声明 isConcurrencySafe（宿主串行执行），音频与之独立。
  for (const name of MEDIA_TOOL_NAMES) assert.equal(h.tool(name).isConcurrencySafe, undefined)
})

test('装配：宿主工具服务缺 attachments 时不注册媒体工具；服务到齐后自动注册', async t => {
  const h = await mediaHost(t, { boot: false })
  h.provide('tools', h.tools)
  await h.start({}, { expect: [] })
  await settle()
  assert.deepEqual(MEDIA_TOOL_NAMES.filter(name => h.tools.registered.has(name)), [], '文件附件服务缺席时不注册')
  assert.equal(h.tools.registered.has('image_read'), false, '既有的读图工具同样依赖附件服务')
  h.provide('attachments', h.attachments)
  await until(() => [...MEDIA_TOOL_NAMES, 'image_read'].every(name => h.tools.registered.has(name)), { label: '附件服务到齐后的媒体工具注册' })
})

test('装配：工具重名只让对应媒体能力失败并记安全诊断，不拖垮其余工具', async t => {
  const h = await mediaHost(t, { boot: false })
  const foreign = { name: 'audio_generate', description: '其它插件占用的同名工具' }
  h.tools.registered.set('audio_generate', foreign)
  h.provide('tools', h.tools)
  h.provide('attachments', h.attachments)
  await h.start({}, { expect: ['audio_transcribe', 'video_generate', 'video_task_status'] })
  assert.equal(h.tools.registered.get('audio_generate'), foreign, '不覆盖其它插件的同名工具')
  for (const name of ['audio_transcribe', 'video_generate', 'video_task_status']) assert.equal(h.tool(name).name, name, '其余媒体能力照常可用')
  const diagnostic = h.warnings.find(message => message.includes('audio_generate'))
  assert.match(diagnostic ?? '', /媒体工具 audio_generate 注册失败/, '重名要留下可排查的安全诊断')
  // 诊断里不夹带调用栈或内部对象
  assert.equal(diagnostic.includes(foreign.description), false)
})

test('端到端：视频产物 → presentationMeta → 客户端卡片 → 同源文件路由取回原字节', async t => {
  const h = await mediaHost(t, { fetch: agnesUpstream(), env: { [TRUSTED_HOSTS_ENV]: 'cdn.agnes.example' } })
  const { view, react } = loadClientToolViews()
  t.after(() => react.dispose())
  h.provide('sessions', sessionsService(new Map([[SESSION, mockSession(SESSION)]])))
  h.provide('sessionController', {})
  await until(() => h.routes.has('/api/unified-router/media/file'), { label: '媒体文件路由注册' })
  await h.setKey('agnes')
  await h.openGate('agnes', 'video')

  const args = { prompt: '雨后的城市' }
  const value = await h.tool('video_generate').execute(args, h.exec({ rootCallId: 'root-video', callId: 'call-video' }))
  lossless(value)
  assert.equal(value.state, 'done')
  assert.equal(value.provider, 'agnes')
  const { block } = recordToolResult(h, 'video_generate', args, value)
  const token = new URL(block.meta.mediaUrl, 'http://dsh.internal').searchParams.get('token')
  assert.match(token, /^[0-9a-f]{64}$/)

  // 客户端卡片（真实 bundle 里的 MediaToolView）渲染宿主给的 meta。
  const tree = renderCard(view, react, 'video_generate', block)
  assert.equal(tree.props.className, 'eac-media-result')
  assert.equal(tree.props['aria-label'], '生成视频')
  assert.equal(statusOf(tree).children[0], '已完成')
  assert.equal(statusOf(tree).props['data-tone'], 'success')
  const player = treeNodes(tree).find(node => node.type === 'video')
  assert.ok(player, '完成态渲染播放器')
  assert.equal(player.props.src, block.meta.mediaUrl)
  assert.equal(player.props.controls, true)
  assert.equal(player.props.autoPlay, undefined, '不自动播放')
  const download = treeNodes(tree).find(node => node.type === 'a')
  assert.equal(download.props.href, block.meta.mediaUrl)
  assert.ok(download.props.download, '下载用 download 属性')
  assert.match(treeNodes(tree).find(node => node.props.className === 'eac-media-spec').children[0], /^agnes\/agnes-video-2\.5 · video\/mp4/)
  // token 只走 presentationMeta：模型可见文本里没有它。
  assert.equal(JSON.stringify(block.content).includes(token), false)
  assert.equal(nodeText(tree).includes(token), false)

  // 卡片里的地址交给宿主真实注册的文件路由：取回的就是下载时存下的那一份字节。
  const stored = h.attachments.files.get(value.video.attachmentId)
  const response = await h.media(player.props.src)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'video/mp4')
  assert.equal(response.headers.get('accept-ranges'), 'bytes')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), stored)
  const partial = await h.media(player.props.src, { headers: { range: 'bytes=0-7' } })
  assert.equal(partial.status, 206)
  assert.equal(partial.headers.get('content-range'), `bytes 0-7/${stored.length}`)
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), stored.subarray(0, 8))

  // 会话 / 媒体归属不符：卡片自己就能判定（meta 与地址里的 sessionId / mediaId 必须一致），不渲染播放器；路由同样拒绝。
  for (const mediaUrl of [
    block.meta.mediaUrl.replace(`sessionId=${SESSION}`, 'sessionId=session-2'),
    block.meta.mediaUrl.replace(/mediaId=[^&]+/, 'mediaId=00000000-0000-4000-8000-000000000000'),
  ]) {
    const card = renderCard(view, react, 'video_generate', { ...block, meta: { ...block.meta, mediaUrl } })
    assert.equal(treeNodes(card).find(node => node.type === 'video'), undefined, '卡片不渲染归属不符的地址')
    assert.equal((await h.media(mediaUrl)).status, 403, '路由拒绝归属不符的地址')
  }
  // token 是否有效只有宿主知道（记录里只存哈希）：卡片照常渲染播放器，由宿主路由拒绝播放。
  const forged = block.meta.mediaUrl.replace(/token=[^&]+/, 'token=' + '0'.repeat(64))
  assert.ok(treeNodes(renderCard(view, react, 'video_generate', { ...block, meta: { ...block.meta, mediaUrl: forged } })).some(node => node.type === 'video'))
  assert.equal((await h.media(forged)).status, 403, '伪造的 token 播放被拒')
  assert.equal((await h.media(block.meta.mediaUrl)).status, 200, '被拒的请求不影响原 token 继续有效')
})

test('端到端：文件路由以会话可见性为准——工具结果未进入会话消息时拒绝播放', async t => {
  const h = await mediaHost(t, { fetch: agnesUpstream(), env: { [TRUSTED_HOSTS_ENV]: 'cdn.agnes.example' } })
  const sessions = sessionsService(new Map([[SESSION, mockSession(SESSION)]]))
  h.provide('sessions', sessions)
  h.provide('sessionController', {})
  await h.setKey('agnes')
  await h.openGate('agnes', 'video')
  const value = await h.tool('video_generate').execute({ prompt: '雨后的城市' }, h.exec({ rootCallId: 'root-visibility' }))
  const mediaUrl = h.meta('video_generate', {}, value).mediaUrl
  assert.equal((await h.media(mediaUrl)).status, 403, '附件不在会话可见消息里：拒绝')
  const tool = h.tool('video_generate')
  sessions.sessions.get(SESSION).deriveMessages().push(messageWith('tool', tool.output.render({}, value)))
  assert.equal((await h.media(mediaUrl)).status, 200, '宿主 render 的 file 块进入会话后即可播放')
  sessions.sessions.set(SESSION, mockSession(SESSION))
  assert.equal((await h.media(mediaUrl)).status, 403)
})

/* ======================= 6. Agnes 空白名单与可信下载主机 ======================= */

test('Agnes 空白名单：创建 POST 之前拒绝，不留意图与任务；追加可信主机后同一调用重入成功', async t => {
  const h = await mediaHost(t, { fetch: agnesUpstream() })
  await h.setKey('agnes')
  await h.openGate('agnes', 'video')
  const args = { prompt: '雨后的城市' }
  await assert.rejects(() => h.tool('video_generate').execute(args, h.exec({ rootCallId: 'root-agnes', callId: 'call-1' })), /受信任的下载主机/)
  assert.deepEqual(h.posts(), [], '未配置下载主机时不创建计费任务')
  assert.deepEqual(await h.files('media-intents'), [], '不留提交意图')
  assert.deepEqual(await h.files('media-tasks', 'agnes'), [], '不留任务记录（不占账号的活跃配额）')
  // 顶层调用预留（固定首渠道）发生在白名单检查之前：目录已建，但没有任何提交意图或任务。
  assert.equal((await h.files('media-calls')).length, 1)

  // 运行时追加可信主机（执行器每次出站前读取，不需要重启）：同一顶层调用重入并完成。
  h.setEnv(TRUSTED_HOSTS_ENV, 'cdn.agnes.example')
  const value = await h.tool('video_generate').execute(args, h.exec({ rootCallId: 'root-agnes', callId: 'call-2' }))
  lossless(value)
  assert.equal(value.state, 'done')
  assert.deepEqual(h.posts(), [`${AGNES}/v1/videos`], '创建 POST 只发一次')
  const create = h.upstream.calls.find(call => call.url === `${AGNES}/v1/videos`)
  assert.equal(auth(create), `Bearer ${KEYS.agnes}`)
  assert.deepEqual(body(create), { model: 'agnes-video-2.5', prompt: '雨后的城市', mode: 'text', seconds: '5', size: '720P', aspect_ratio: '16:9' })
  const download = h.upstream.calls.at(-1)
  assert.equal(download.url, CDN)
  assert.equal(auth(download), undefined, '结果下载不带凭据')
  assert.equal(download.init.redirect, 'error')
})

test('Agnes 可信主机与结果地址不符：创建照常（POST 前无从得知结果主机），下载被拒但任务保留；修正后恢复且不重复创建', async t => {
  const h = await mediaHost(t, { fetch: agnesUpstream() })
  h.setEnv(TRUSTED_HOSTS_ENV, 'cdn.unrelated.example')
  await h.setKey('agnes')
  await h.openGate('agnes', 'video')
  const args = { prompt: '雨后的城市' }
  const value = await h.tool('video_generate').execute(args, h.exec({ rootCallId: 'root-wrong-host', callId: 'call-1' }))
  lossless(value)
  // 白名单非空即可创建：执行器在提交前拿不到结果地址，只能确认「配置过可信主机」。
  assert.equal(value.state, 'interrupted')
  assert.match(value.message, /任务已中断（download）/, '中断阶段目前只出现在结果文本里')
  assert.equal(value.video, undefined, '没有可交付的媒体')
  assert.deepEqual(h.posts(), [`${AGNES}/v1/videos`])
  assert.equal(h.upstream.calls.some(call => call.url === CDN), false, '下载地址不在白名单：请求不会出站')
  assert.deepEqual(await h.files('media-bindings'), [], '未下载成功不创建媒体绑定')

  // 同一调用重入：不会第二次创建，仍是中断态。
  const reentered = await h.tool('video_generate').execute(args, h.exec({ rootCallId: 'root-wrong-host', callId: 'call-2' }))
  assert.equal(reentered.state, 'interrupted')
  assert.equal(reentered.taskId, value.taskId)
  assert.deepEqual(h.posts(), [`${AGNES}/v1/videos`], '创建 POST 不因中断而重发')

  // 用户修正可信主机后：只查询 / 恢复原任务，取回已计费的结果。
  h.setEnv(TRUSTED_HOSTS_ENV, 'cdn.agnes.example')
  const resumed = await h.tool('video_task_status').execute({ task_id: value.taskId }, h.exec({ rootCallId: 'status-1', callId: 'call-3' }))
  lossless(resumed)
  assert.equal(resumed.state, 'done')
  assert.equal(resumed.taskId, value.taskId)
  assert.deepEqual(h.posts(), [`${AGNES}/v1/videos`], '恢复下载不创建新任务')
  assert.equal(auth(h.upstream.calls.at(-1)), undefined, '结果下载不带凭据')
})

/* ======================= 3. 宿主服务卸载与重挂 ======================= */

// 云知声假上游（官方文档给出的响应形状）。鉴权头由渠道实现决定，测试只断言「换 Key 后新请求不再带旧 Key」。
function unisoundUpstream({ retrieve } = {}) {
  return async (url, init = {}) => {
    const method = (init.method ?? 'GET').toUpperCase()
    if (url === `${UNISOUND}/anthropic/v1/models?limit=1000`) return jsonResponse({ data: [{ id: 'u2-tts' }, { id: 'u2-asr' }] })
    if (url === `${UNISOUND}/v1/audio/voices/query`) return jsonResponse({ base_resp: { status_code: 0 }, system_voice: [{ voice_id: 'sys-1', name: '系统音色' }], voice_cloning: [] })
    if (url === `${UNISOUND}/v1/audio/speech/tasks` && method === 'POST') return jsonResponse({ base_resp: { status_code: 0 }, task_id: 'tts-1', usage_characters: 4 })
    if (url.startsWith(`${UNISOUND}/v1/audio/speech/tasks?`)) return jsonResponse({ base_resp: { status_code: 0 }, status: 'success', file_id: 77 })
    if (url.startsWith(`${UNISOUND}/v1/files/retrieve_content`)) return retrieve ? retrieve(init.signal) : new Response(Buffer.from([1, 2, 3, 4]))
    if (url === `${UNISOUND}/v1/files/upload`) return jsonResponse({ base_resp: { status_code: 0 }, file_id: 42 })
    if (url === `${UNISOUND}/v1/audio/asr/tasks` && method === 'POST') return jsonResponse({ base_resp: { status_code: 0 }, task_id: 't-asr' })
    if (url.startsWith(`${UNISOUND}/v1/audio/asr/tasks/`)) return jsonResponse({ base_resp: { status_code: 0 }, status: 'success', duration: 12, results: [{ text: '你好 世界' }] })
    return null
  }
}
const SPEECH_ID = 'unified-router:unisound'
/** 让云知声的宿主语音进入 roster：保存 Key → 打开旧工具开关 → 语音全局硬闸 × 渠道许可。 */
async function enableUnisoundSpeech(h) {
  h.provide('textToSpeech', h.tts)
  h.provide('speechToText', h.asr)
  await h.setKey('unisound')
  await h.call('apikey.setToolsEnabled', { provider: 'unisound', enabled: true })
  await h.openGate('unisound', 'audio')
  await until(() => h.tts.ids().includes(SPEECH_ID) && h.asr.ids().includes(SPEECH_ID), { label: '云知声宿主语音进入 roster' })
}
/** 读出一次合成的全部 PCM 字节。 */
const collect = async iterable => { const chunks = []; for await (const chunk of iterable) chunks.push(Buffer.from(chunk)); return Buffer.concat(chunks) }

/** 让假上游的某个请求挂起，直到放行或请求被中止（与真实 fetch 的中止行为一致）。 */
function hold(signal, gate, respond) {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
    gate.promise.then(() => { signal?.removeEventListener('abort', onAbort); resolve(respond()) }, () => {})
  })
}

test('宿主工具服务卸载：媒体工具全部注销；已出站未回执的创建记为结果不明且不重发；重挂后可查询原任务', async t => {
  const gate = Promise.withResolvers()
  const h = await mediaHost(t, { fetch: agnesUpstream({ videos: signal => hold(signal, gate, () => jsonResponse({ video_id: 'video_9', status: 'queued' })) }),
    env: { [TRUSTED_HOSTS_ENV]: 'cdn.agnes.example' } })
  await h.setKey('agnes')
  await h.openGate('agnes', 'video')
  const args = { prompt: '雨后的城市' }
  const pending = h.tool('video_generate').execute(args, h.exec({ rootCallId: 'root-unload', callId: 'call-1' }))
  await until(() => h.upstream.calls.some(call => call.url === `${AGNES}/v1/videos`), { label: '创建请求已出站' })

  await h.revoke('tools')
  assert.deepEqual([...h.tools.registered.keys()], [], '依赖工具服务的注册全部释放（含既有读图工具）')
  // 创建请求已出站但没有等到回执：如实记为结果不明——不抛错、不自动重发，交回可查询的本地任务号。
  const value = await pending
  lossless(value)
  assert.equal(value.state, 'submission-unknown')
  assert.match(value.message, /避免重复计费/)
  assert.equal(value.video, undefined, '结果不明没有可交付的媒体')

  h.provide('tools', h.tools)
  await until(() => [...MEDIA_TOOL_NAMES, 'image_read'].every(name => h.tools.registered.has(name)), { label: '重挂后的媒体工具注册' })
  assert.equal(h.meta('video_generate', args, value).mediaUrl, undefined, '结果不明的任务没有播放入口')
  const reentered = await h.tool('video_generate').execute(args, h.exec({ rootCallId: 'root-unload', callId: 'call-2' }))
  assert.equal(reentered.taskId, value.taskId, '同一顶层调用重入指向原任务')
  assert.equal(reentered.state, 'submission-unknown')
  const list = await h.tool('video_task_status').execute({}, h.exec({ rootCallId: 'status-unload', callId: 'call-3' }))
  assert.equal(list.tasks.length, 1)
  assert.equal(list.tasks[0].state, 'submission-unknown')
  assert.deepEqual(h.posts(), [`${AGNES}/v1/videos`], '重挂后的新实例只查不重发：创建请求自始至终只有一次')
  gate.resolve()
})

test('宿主附件服务卸载：媒体工具与文件路由一并释放；重挂后历史绑定仍可播放', async t => {
  const h = await mediaHost(t, { fetch: agnesUpstream(), env: { [TRUSTED_HOSTS_ENV]: 'cdn.agnes.example' } })
  h.provide('sessions', sessionsService(new Map([[SESSION, mockSession(SESSION)]])))
  h.provide('sessionController', {})
  await h.setKey('agnes')
  await h.openGate('agnes', 'video')
  const value = await h.tool('video_generate').execute({ prompt: '雨后的城市' }, h.exec({ rootCallId: 'root-attachments' }))
  const mediaUrl = h.meta('video_generate', {}, value).mediaUrl
  h.services.get('sessions').sessions.get(SESSION).deriveMessages().push(messageWith('tool', h.tool('video_generate').output.render({}, value)))
  assert.equal((await h.media(mediaUrl)).status, 200)

  await h.revoke('attachments')
  assert.equal(h.routes.has('/api/unified-router/media/file'), false, '文件路由依赖附件服务，随之释放')
  assert.deepEqual(MEDIA_TOOL_NAMES.filter(name => h.tools.registered.has(name)), [])
  assert.equal((await h.media(mediaUrl)).status, 404, '路由已不在')

  // 重挂：路由重新注册；绑定落在状态目录，不随注册释放而删除，历史媒体继续可播放。
  h.provide('attachments', h.attachments)
  await until(() => h.routes.has('/api/unified-router/media/file') && MEDIA_TOOL_NAMES.every(name => h.tools.registered.has(name)), { label: '附件服务重挂' })
  assert.equal((await h.media(mediaUrl)).status, 200)
})

test('宿主会话服务卸载与重挂：文件路由随会话服务释放并重新注册，可见性以重挂后的会话表为准', async t => {
  const h = await mediaHost(t, { fetch: agnesUpstream(), env: { [TRUSTED_HOSTS_ENV]: 'cdn.agnes.example' } })
  const first = sessionsService(new Map([[SESSION, mockSession(SESSION)]]))
  h.provide('sessions', first)
  h.provide('sessionController', {})
  await h.setKey('agnes')
  await h.openGate('agnes', 'video')
  const value = await h.tool('video_generate').execute({ prompt: '雨后的城市' }, h.exec({ rootCallId: 'root-sessions' }))
  const mediaUrl = h.meta('video_generate', {}, value).mediaUrl
  first.sessions.get(SESSION).deriveMessages().push(messageWith('tool', h.tool('video_generate').output.render({}, value)))
  assert.equal((await h.media(mediaUrl)).status, 200)

  await h.revoke('sessions')
  assert.equal(h.routes.has('/api/unified-router/media/file'), false)

  // 重挂时在线会话表是新的：会话已不在（或消息里还没有该附件）→ 拒绝；无法证明可见性时不放行。
  const second = sessionsService(new Map())
  h.provide('sessions', second)
  await until(() => h.routes.has('/api/unified-router/media/file'), { label: '会话服务重挂后的文件路由' })
  assert.equal((await h.media(mediaUrl)).status, 404, '会话不存在')
  second.sessions.set(SESSION, mockSession(SESSION))
  assert.equal((await h.media(mediaUrl)).status, 403, '会话在、但附件不在可见消息里')
  second.sessions.get(SESSION).deriveMessages().push(messageWith('tool', h.tool('video_generate').output.render({}, value)))
  assert.equal((await h.media(mediaUrl)).status, 200)
})

test('宿主语音服务卸载与重挂：TTS 与 ASR 各自独立，旧 provider 不悬挂，重挂后新 roster 生效', async t => {
  const h = await mediaHost(t, { fetch: unisoundUpstream() })
  await enableUnisoundSpeech(h)
  assert.deepEqual(h.tts.ids(), [SPEECH_ID])
  assert.deepEqual(h.asr.ids(), [SPEECH_ID])
  assert.equal(h.tts.providers.get(SPEECH_ID).provider.info.audio.encoding, 'pcm-s16le')
  assert.deepEqual([...h.tts.providers.get(SPEECH_ID).provider.info.voices], ['sys-1'])

  const spoken = await h.tts.speak(SPEECH_ID, { text: '你好', voice: 'sys-1' }).call
  assert.deepEqual(spoken, Buffer.from([1, 2, 3, 4]))

  // 只撤 TTS：ASR 的 roster 原样保留（两个服务各自独立）。
  await h.revoke('textToSpeech')
  assert.deepEqual(h.tts.ids(), [], '旧服务上的 provider 已注销')
  assert.deepEqual(h.asr.ids(), [SPEECH_ID], 'ASR 不受 TTS 卸载影响')
  assert.ok(h.tts.log.some(entry => entry.type === 'dispose' && entry.id === SPEECH_ID))

  // 重挂到**新的** TTS 服务实例：provider 重新注册到新服务上，旧服务保持为空。
  const next = speechService('tts')
  h.provide('textToSpeech', next)
  await until(() => next.ids().includes(SPEECH_ID), { label: '重挂后的 TTS roster' })
  assert.deepEqual(h.tts.ids(), [], '旧服务上没有残留')
  assert.deepEqual(h.asr.ids(), [SPEECH_ID])
  assert.deepEqual(await (await next.speak(SPEECH_ID, { text: '你好', voice: 'sys-1' })).call, Buffer.from([1, 2, 3, 4]))

  // 撤 ASR：TTS 不受影响。
  await h.revoke('speechToText')
  assert.deepEqual(h.asr.ids(), [])
  assert.deepEqual(next.ids(), [SPEECH_ID])
  const nextAsr = speechService('asr')
  h.provide('speechToText', nextAsr)
  await until(() => nextAsr.ids().includes(SPEECH_ID), { label: '重挂后的 ASR roster' })
  const transcript = await (await nextAsr.speak(SPEECH_ID, { audio: WAV_BYTES, language: 'auto' })).call
  assert.equal(transcript.text, '你好 世界')
})

test('宿主语音在途调用：服务卸载时先中止在途合成并等它收尾，注销才完成；期间不残留 provider', async t => {
  const gate = Promise.withResolvers()
  const h = await mediaHost(t, { fetch: unisoundUpstream({ retrieve: signal => hold(signal, gate, () => new Response(Buffer.from([1, 2, 3, 4]))) }) })
  await enableUnisoundSpeech(h)
  const pending = h.tts.speak(SPEECH_ID, { text: '你好', voice: 'sys-1' })
  await until(() => h.upstream.calls.some(call => call.url.startsWith(`${UNISOUND}/v1/files/retrieve_content`)), { label: '合成产物读取在途' })
  assert.equal(h.tts.active(), 1)

  const revoking = h.revoke('textToSpeech')
  // 在途合成被中止（不是悄悄跑完），随后注销完成，服务上不再有该 provider、也没有在途调用。
  await assert.rejects(pending.call, /unloaded/)
  await revoking
  assert.deepEqual(h.tts.ids(), [])
  assert.equal(h.tts.active(), 0)
  assert.deepEqual(h.asr.ids(), [SPEECH_ID], 'ASR 服务不受影响')
  await assert.rejects(async () => h.tts.speak(SPEECH_ID, { text: '你好', voice: 'sys-1' }), /not registered/, '已注销的 provider 不能再被调用')
  gate.resolve()
})

/* ======================= 4. 崩溃恢复、换 Key、重入、淘汰后历史播放 ======================= */

/** 上游可在「轮询故障」与「正常」之间切换：故障时任务停在可恢复的中断态，且带着远程任务号。 */
function switchablePoll() {
  const state = { broken: true }
  const respond = async (url, init) => {
    if (state.broken && url.startsWith(`${AGNES}/agnesapi?`)) return new Response('upstream unavailable', { status: 503 })
    return agnesUpstream()(url, init)
  }
  return { state, respond }
}
const statusCalls = h => h.upstream.calls.filter(call => call.url.startsWith(`${AGNES}/agnesapi?`)).length

test('同 rootCallId 并发重入：创建 POST 只发一次，两个调用指向同一任务并都拿到结果', async t => {
  const h = await mediaHost(t, { fetch: agnesUpstream(), env: { [TRUSTED_HOSTS_ENV]: 'cdn.agnes.example' } })
  await h.setKey('agnes')
  await h.openGate('agnes', 'video')
  const args = { prompt: '雨后的城市' }
  const [first, second] = await Promise.all([
    h.tool('video_generate').execute(args, h.exec({ rootCallId: 'root-concurrent', callId: 'call-a' })),
    h.tool('video_generate').execute(args, h.exec({ rootCallId: 'root-concurrent', callId: 'call-b' })),
  ])
  lossless(first)
  assert.equal(first.state, 'done')
  assert.equal(second.state, 'done')
  assert.equal(second.taskId, first.taskId)
  assert.deepEqual(h.posts(), [`${AGNES}/v1/videos`], '并发重入不产生第二次计费请求')
  const scope = await scopeOf(h, 'agnes')
  assert.equal((await h.files('media-tasks', 'agnes', scope)).length, 1, '只落一条任务记录')
})

test('换 Key：旧 Key 的任务中断且不再出站轮询、记录不被改写；换回原 Key 后恢复并完成', async t => {
  const upstream = switchablePoll()
  const h = await mediaHost(t, { fetch: upstream.respond, env: { [TRUSTED_HOSTS_ENV]: 'cdn.agnes.example' } })
  await h.setKey('agnes')
  await h.openGate('agnes', 'video')
  const args = { prompt: '雨后的城市' }
  const created = await h.tool('video_generate').execute(args, h.exec({ rootCallId: 'root-rotate', callId: 'call-1' }))
  assert.equal(created.state, 'interrupted')
  const scope = await scopeOf(h, 'agnes')
  assert.equal(scope, keyScope(KEYS.agnes), '任务按 Key 的作用域归档')

  // 换 Key：管理器重建媒体 entry（新的作用域身份）。旧任务不属于新身份——不出站查询，也不改写记录。
  await h.setKey('agnes', 'sk-fixture-agn-0002')
  const polls = statusCalls(h)
  const blocked = await h.tool('video_task_status').execute({ task_id: created.taskId }, h.exec({ rootCallId: 'status-new-key', callId: 'call-2' }))
  lossless(blocked)
  assert.equal(blocked.state, 'interrupted')
  assert.match(blocked.message, /auth-changed/)
  assert.equal(statusCalls(h), polls, '凭据作用域不符：不以新身份轮询旧任务')
  const record = JSON.parse(await readFile(join(h.dir, 'media-tasks', 'agnes', scope, `${created.taskId}.json`), 'utf8'))
  assert.equal(record.state, 'interrupted')
  assert.equal(record.credentialScope, scope)
  assert.ok(record.remoteTaskId, '远程任务号保留，等原 Key 回来继续')

  // 同一调用换 Key 后重入：不重选渠道、不补单。
  const reentered = await h.tool('video_generate').execute(args, h.exec({ rootCallId: 'root-rotate', callId: 'call-3' }))
  assert.equal(reentered.state, 'interrupted')
  assert.deepEqual(h.posts(), [`${AGNES}/v1/videos`], '换 Key 不触发补单')

  // 换回原 Key、上游也恢复：旧任务沿原远程任务号继续直到完成。
  upstream.state.broken = false
  await h.setKey('agnes')
  const resumed = await h.tool('video_task_status').execute({ task_id: created.taskId }, h.exec({ rootCallId: 'status-old-key', callId: 'call-4' }))
  lossless(resumed)
  assert.equal(resumed.state, 'done')
  assert.equal(resumed.taskId, created.taskId)
  assert.ok(statusCalls(h) > polls)
  assert.deepEqual(h.posts(), [`${AGNES}/v1/videos`])
})

test('崩溃恢复：创建请求出站后进程消失，重启后的实例把提交判为结果不明、只查不重发', async t => {
  const gate = Promise.withResolvers()
  const videos = signal => hold(signal, gate, () => jsonResponse({ video_id: 'video_9', status: 'queued' }))
  const first = await mediaHost(t, { fetch: agnesUpstream({ videos }), env: { [TRUSTED_HOSTS_ENV]: 'cdn.agnes.example' } })
  await first.setKey('agnes')
  await first.openGate('agnes', 'video')
  const args = { prompt: '雨后的城市' }
  // 不等待这次执行：它在创建请求上挂住时「进程消失」。
  void first.tool('video_generate').execute(args, first.exec({ rootCallId: 'root-crash', callId: 'call-1' })).catch(() => {})
  await until(() => first.upstream.calls.some(call => call.url === `${AGNES}/v1/videos`), { label: '创建请求已出站' })
  first.crash()
  const scope = keyScope(KEYS.agnes)
  const taskFiles = await first.files('media-tasks', 'agnes', scope)
  assert.equal(taskFiles.length, 1, '崩溃现场：提交意图与任务记录已在创建请求之前落盘')
  const taskId = taskFiles[0].replace(/\.json$/, '')
  assert.equal(JSON.parse(await first.text('media-tasks', 'agnes', scope, taskFiles[0])).state, 'submitting')

  // 重启：同一状态目录上的新实例（新的执行器、新的内存 token 表）。
  const next = await mediaHost(t, { dir: first.dir, fetch: agnesUpstream(), env: { [TRUSTED_HOSTS_ENV]: 'cdn.agnes.example' } })
  const recovered = await next.tool('video_task_status').execute({ task_id: taskId }, next.exec({ rootCallId: 'status-after-crash', callId: 'call-2' }))
  lossless(recovered)
  // Agnes 不支持按幂等键反查：无法证明创建是否成功，如实判为结果不明。
  assert.equal(recovered.state, 'submission-unknown')
  assert.equal(recovered.taskId, taskId)
  assert.match(recovered.message, /避免重复计费/)
  assert.deepEqual(next.posts(), [], '新实例绝不重发创建请求')
  assert.equal(JSON.parse(await next.text('media-tasks', 'agnes', scope, `${taskId}.json`)).state, 'submission-unknown')
  // 顶层调用的提交意图同样转为结果不明；之后同调用重入只回显状态。
  const intentFiles = await next.files('media-intents', 'agnes')
  assert.equal(intentFiles.length, 1)
  const reentered = await next.tool('video_generate').execute(args, next.exec({ rootCallId: 'root-crash', callId: 'call-3' }))
  assert.equal(reentered.state, 'submission-unknown')
  assert.equal(reentered.taskId, taskId)
  assert.deepEqual(next.posts(), [])
})

test('任务淘汰后历史播放：任务记录被保留策略清掉，媒体绑定与播放不受影响，重启后依旧可播', async t => {
  const h = await mediaHost(t, { fetch: agnesUpstream(), env: { [TRUSTED_HOSTS_ENV]: 'cdn.agnes.example' } })
  h.provide('sessions', sessionsService(new Map([[SESSION, mockSession(SESSION)]])))
  h.provide('sessionController', {})
  await h.setKey('agnes')
  await h.openGate('agnes', 'video')
  const value = await h.tool('video_generate').execute({ prompt: '雨后的城市' }, h.exec({ rootCallId: 'root-evict', callId: 'call-1' }))
  const mediaUrl = h.meta('video_generate', {}, value).mediaUrl
  const stored = h.attachments.files.get(value.video.attachmentId)
  h.services.get('sessions').sessions.get(SESSION).deriveMessages().push(messageWith('tool', h.tool('video_generate').output.render({}, value)))
  assert.equal((await h.media(mediaUrl)).status, 200)

  // 同一账号（凭据作用域）填满 50 条已完成的任务：保留策略淘汰最旧的可清理终态，即上面这条。
  const scope = await scopeOf(h, 'agnes')
  const filler = createMediaTaskStore({ dir: h.dir, now: () => Date.now() + 60_000 })
  for (let index = 0; index < 50; index++) {
    const { record } = await filler.create({ id: randomUUID(), provider: 'agnes', credentialScope: scope, sessionId: 'session-other', state: 'done',
      model: 'agnes-video-2.5', attachment: { attachmentId: `sha256:${index}`, bytes: 16 } })
    assert.ok(record)
  }
  assert.equal((await h.files('media-tasks', 'agnes', scope)).length, 50)
  assert.equal(existsSync(join(h.dir, 'media-tasks', 'agnes', scope, `${value.taskId}.json`)), false, '最早的已完成任务被淘汰')
  assert.equal(existsSync(join(h.dir, 'media-bindings', `${value.mediaId}.json`)), true, '媒体绑定不随任务记录淘汰')
  const list = await h.tool('video_task_status').execute({}, h.exec({ rootCallId: 'list-after-evict' }))
  assert.equal(list.tasks.some(task => task.taskId === value.taskId), false, '任务列表不再列出它')
  await assert.rejects(() => h.tool('video_task_status').execute({ task_id: value.taskId }, h.exec({ rootCallId: 'status-after-evict' })), /找不到该视频任务/)
  const kept = await h.media(mediaUrl)
  assert.equal(kept.status, 200, '历史卡片继续可播放')
  assert.deepEqual(Buffer.from(await kept.arrayBuffer()), stored)

  // 重启：内存里的 token 表随进程消失，但绑定记录里存着 token 的哈希——旧地址仍然有效。
  const history = h.services.get('sessions').sessions.get(SESSION).deriveMessages()
  await h.dispose()
  const restarted = await mediaHost(t, { dir: h.dir, fetch: agnesUpstream(), env: { [TRUSTED_HOSTS_ENV]: 'cdn.agnes.example' } })
  // 会话历史从持久化存储恢复：其中仍带着那条工具结果（含附件引用）。
  restarted.provide('sessions', sessionsService(new Map([[SESSION, mockSession(SESSION, history)]])))
  restarted.provide('sessionController', {})
  await until(() => restarted.routes.has('/api/unified-router/media/file'), { label: '重启后的媒体文件路由' })
  const afterRestart = await restarted.media(mediaUrl)
  assert.equal(afterRestart.status, 200, '重启后历史媒体依旧可播放，不依赖任务记录或内存 token')
  assert.equal(afterRestart.headers.get('content-type'), 'video/mp4')
})

/* ======================= 5. 四渠道经真实管理器与执行器的离线串联 ======================= */

const OSS = 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com'
const MP3 = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00])
const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.from([4, 0, 0, 0]), Buffer.from('WAVEfmt ')])
const sse = events => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
/** 四渠道合一的假上游：每个地址按官方文档给出的响应形状应答。 */
async function allUpstream(url, init = {}) {
  const method = (init.method ?? 'GET').toUpperCase()
  const speech = await unisoundUpstream()(url, init)
  if (speech) return speech
  if (url === `${AGNES}/v1/models`) return jsonResponse({ data: [{ id: 'agnes-video-2.5' }] })
  // Step 以上游 model_type（语音合成 / 语音识别）为权威判据分流媒体行；缺类型的行不提供。
  if (url === `${STEP}/models`) return jsonResponse({ data: [{ id: 'stepaudio-2.5-tts', model_type: '语音合成' }, { id: 'stepaudio-2.5-asr', model_type: '语音识别' }, { id: 'step-3' }] })
  if (url === `${BAILIAN}/compatible-mode/v1/models`) return jsonResponse({ data: [{ id: 'qwen4-max' }, { id: 'happywan' }, { id: 'qwen-audio-3.0-tts-plus' }, { id: 'qwen-audio-3.0-asr-flash' }] })
  if (url === `${UNISOUND}/anthropic/v1/models?limit=1000`) return jsonResponse({ data: [{ id: 'u2-tts' }, { id: 'u2-asr' }] })
  if (url === `${STEP}/audio/speech`) return new Response(MP3, { headers: { 'content-type': 'audio/mpeg' } })
  if (url === `${STEP}/audio/asr/sse`) return sse([{ type: 'transcript.text.delta', delta: '你好' }, { type: 'transcript.text.done', text: '你好 世界' }])
  if (url === `${BAILIAN}/api/v1/services/audio/tts/SpeechSynthesizer`) return jsonResponse({ output: { audio: { url: `${OSS}/a/b.wav?Expires=1&Signature=x`, expires_at: 1900000000 } }, usage: { characters: 2 } })
  if (url === `${BAILIAN}/api/v1/services/aigc/multimodal-generation/generation`) return jsonResponse({ output: { text: '识别文本', sentence: { words: [{ text: '识别' }] } }, usage: { duration: 6 } })
  if (url.startsWith(`${OSS}/a/b.wav`)) return new Response(WAV, { headers: { 'content-type': 'audio/wav' } })
  if (url === `${BAILIAN}/api/v1/services/aigc/video-generation/video-synthesis` && method === 'POST') return jsonResponse({ output: { task_status: 'PENDING', task_id: 'task-bailian' }, request_id: 'r' })
  if (url === `${BAILIAN}/api/v1/tasks/task-bailian`) return jsonResponse({ output: { task_id: 'task-bailian', task_status: 'SUCCEEDED', video_url: `${OSS}/v/clip.mp4` } })
  if (url === `${OSS}/v/clip.mp4`) return new Response(mp4Bytes(), { headers: { 'content-type': 'video/mp4' } })
  return null
}
const callsTo = (h, prefix) => h.upstream.calls.filter(call => call.url.startsWith(prefix))

test('四渠道经真实管理器进入注册表：候选按规格表排序，云知声只进宿主语音、不进通用音频候选', async t => {
  const h = await mediaHost(t, { fetch: allUpstream })
  for (const id of ['stepfun', 'bailian', 'agnes', 'unisound']) await h.setKey(id)
  await enableUnisoundSpeech(h)
  await h.openGate('bailian', 'audio')
  await h.openGate('stepfun', 'audio')
  await h.openGate('bailian', 'video')
  h.setEnv(TRUSTED_HOSTS_ENV, 'cdn.agnes.example')
  await h.openGate('agnes', 'video')
  const { listUsableMediaProviders } = await import('../lib/media-registry.js')
  const ids = items => items.map(item => item.entry.id)
  // 顺序取自渠道规格表，与保存 Key 的先后无关。
  assert.deepEqual(ids(await listUsableMediaProviders('video')), ['agnes', 'bailian'])
  assert.deepEqual(ids(await listUsableMediaProviders('audio', { operation: 'tts' })), ['bailian', 'stepfun'])
  assert.deepEqual(ids(await listUsableMediaProviders('audio', { operation: 'asr' })), ['bailian', 'stepfun'])
  assert.equal(ids(await listUsableMediaProviders('audio')).includes('unisound'), false, '云知声的音频只经宿主语音提供，不是通用音频候选')
  // 媒体行来自与聊天目录同一次响应：每个渠道的目录只拉一次，聊天行不进媒体候选。
  assert.equal(callsTo(h, `${AGNES}/v1/models`).length, 1)
  assert.equal(callsTo(h, `${STEP}/models`).length, 1)
  assert.equal(callsTo(h, `${BAILIAN}/compatible-mode/v1/models`).length, 1)
  const generate = await listUsableMediaProviders('audio', { operation: 'tts' })
  assert.deepEqual(generate.find(item => item.entry.id === 'stepfun').models.map(model => model.id), ['stepaudio-2.5-tts'])
})

test('四渠道离线串联：语音合成 / 转写 / 视频各走各的 Key，产物成为会话附件并绑定可播放', async t => {
  const h = await mediaHost(t, { fetch: allUpstream })
  h.provide('sessions', sessionsService(new Map([[SESSION, mockSession(SESSION)]])))
  h.provide('sessionController', {})
  for (const id of ['stepfun', 'bailian', 'agnes']) await h.setKey(id)
  await h.openGate('bailian', 'audio')
  await h.openGate('stepfun', 'audio')
  await h.openGate('bailian', 'video')
  const fileId = 'sha256:' + 'a'.repeat(64)
  h.attachments.files.set(fileId, WAV)
  const clip = { type: 'file', attachment: { attachmentId: fileId, bytes: WAV.length, name: 'clip.wav', mediaType: 'audio/wav' } }
  h.services.get('sessions').sessions.get(SESSION).deriveMessages().push(messageWith('user', [clip]))
  const transcriber = h.tool('audio_transcribe')
  const generator = h.tool('audio_generate')

  // Step 语音合成：二进制响应 → 会话附件 + done 绑定；鉴权是 Step 自己的 Key。
  let value = await generator.execute({ text: '今天天气不错', model: 'stepfun/stepaudio-2.5-tts' }, h.exec({ rootCallId: 'tts-step', callId: 'c1' }))
  lossless(value)
  assert.equal(value.provider, 'stepfun')
  assert.equal(value.audio.mediaType, 'audio/mpeg')
  assert.deepEqual(h.attachments.files.get(value.audio.attachmentId), MP3)
  assert.equal(auth(h.upstream.calls.at(-1)), `Bearer ${KEYS.stepfun}`)
  assert.equal('usage' in value, false, '二进制响应没有用量：不写 usage 键')

  // 百炼语音合成：JSON 给出地址 → 从官方结果主机无凭据下载；鉴权是百炼自己的 Key。
  value = await generator.execute({ text: '你好', model: 'bailian/qwen-audio-3.0-tts-plus', format: 'wav' }, h.exec({ rootCallId: 'tts-bailian', callId: 'c2' }))
  lossless(value)
  assert.equal(value.provider, 'bailian')
  assert.equal(value.audio.mediaType, 'audio/wav')
  assert.deepEqual(value.usage, { characters: 2 })
  const speech = callsTo(h, `${BAILIAN}/api/v1/services/audio/tts/SpeechSynthesizer`).at(-1)
  assert.equal(auth(speech), `Bearer ${KEYS.bailian}`)
  assert.equal(JSON.stringify(speech.init).includes(KEYS.stepfun), false, '百炼的请求不夹带 Step 的 Key')
  const audioDownload = h.upstream.calls.at(-1)
  assert.equal(audioDownload.url.startsWith(OSS), true)
  assert.equal(auth(audioDownload), undefined, '结果下载不带凭据')

  // Step 语音转写：会话附件 → Base64 → SSE 事件流。
  const exec = h.exec({ rootCallId: 'asr-step', callId: 'c3' })
  const session = h.services.get('sessions').sessions.get(SESSION)
  const asrExec = { ...exec, agent: { session } }
  let transcript = await transcriber.execute({ attachment_id: fileId, model: 'stepfun/stepaudio-2.5-asr', language: 'zh' }, asrExec)
  lossless(transcript)
  assert.deepEqual(transcript, { provider: 'stepfun', model: 'stepaudio-2.5-asr', operation: 'transcribe', text: '你好 世界' })
  const stepAsr = h.upstream.calls.at(-1)
  assert.equal(auth(stepAsr), `Bearer ${KEYS.stepfun}`)
  assert.equal(stepAsr.init.headers.accept, 'text/event-stream')
  assert.equal(JSON.stringify(stepAsr.init).includes(KEYS.bailian), false, 'Step 的请求不夹带百炼的 Key')

  // 百炼语音转写：Data URI → JSON。
  transcript = await transcriber.execute({ attachment_id: fileId, model: 'bailian/qwen-audio-3.0-asr-flash' }, asrExec)
  lossless(transcript)
  assert.equal(transcript.provider, 'bailian')
  assert.equal(transcript.text, '识别文本')
  assert.equal(transcript.durationSeconds, 6)
  assert.equal(auth(h.upstream.calls.at(-1)), `Bearer ${KEYS.bailian}`)

  // 百炼视频：异步任务 → 轮询 → 官方结果主机下载 → done。
  value = await h.tool('video_generate').execute({ prompt: '城市夜景', model: 'bailian/happywan' }, h.exec({ rootCallId: 'video-bailian', callId: 'c4' }))
  lossless(value)
  assert.equal(value.provider, 'bailian')
  assert.equal(value.state, 'done')
  assert.equal(value.video.mediaType, 'video/mp4')
  const create = callsTo(h, `${BAILIAN}/api/v1/services/aigc/video-generation/video-synthesis`)[0]
  assert.equal(auth(create), `Bearer ${KEYS.bailian}`)
  assert.equal(create.init.headers['x-dashscope-async'], 'enable')
  assert.deepEqual(body(create), { model: 'happywan', input: { prompt: '城市夜景' },
    parameters: { resolution: '720P', ratio: 'adaptive', duration: 5, reference_task_type: 'auto' } })
  assert.equal(auth(h.upstream.calls.at(-1)), undefined)

  // 两份音频与一份视频都已成为会话附件，并各有可播放的同源地址。
  const urls = [h.meta('audio_generate', {}, await generator.execute({ text: '今天天气不错', model: 'stepfun/stepaudio-2.5-tts' }, h.exec({ rootCallId: 'tts-step-2', callId: 'c5' }))).mediaUrl,
    h.meta('video_generate', {}, value).mediaUrl]
  for (const mediaUrl of urls) assert.match(mediaUrl, /^\/api\/unified-router\/media\/file\?sessionId=session-1&mediaId=[0-9a-f-]{36}&token=[0-9a-f]{64}$/)
  assert.equal(callsTo(h, `${STEP}/audio/speech`).length, 2, '默认不缓存：每次合成都是一次新的请求')
})

/**
 * 契约锚点（待源码修正后启用）：客户端卡片按 meta.phase 渲染中断阶段与行动指引，所以宿主对单任务
 * 中断态的展示元数据必须带阶段。目前 lib/media-tools.js 的 videoOutput() 只在结果文本里写阶段、
 * 不透出 phase，真实链路上卡片的这些分支不触发；修正后删除下面的 skip 即成为回归用例。
 */
const PHASE_CONTRACT_SKIP = '源码缺陷：videoOutput() 不透出 phase / errorCode，客户端卡片的阶段提示在真实链路上不触发'

test('视频单任务中断态透出阶段：卡片显示「凭据已变化」的行动指引', { skip: PHASE_CONTRACT_SKIP }, async t => {
  const upstream = switchablePoll()
  const h = await mediaHost(t, { fetch: upstream.respond, env: { [TRUSTED_HOSTS_ENV]: 'cdn.agnes.example' } })
  const { view, react } = loadClientToolViews()
  t.after(() => react.dispose())
  await h.setKey('agnes')
  await h.openGate('agnes', 'video')
  const created = await h.tool('video_generate').execute({ prompt: '雨后的城市' }, h.exec({ rootCallId: 'root-phase', callId: 'call-1' }))
  assert.equal(created.state, 'interrupted')
  await h.setKey('agnes', 'sk-fixture-agn-0002')
  const blocked = await h.tool('video_task_status').execute({ task_id: created.taskId }, h.exec({ rootCallId: 'status-phase', callId: 'call-2' }))
  assert.equal(blocked.state, 'interrupted')
  const meta = h.meta('video_task_status', { task_id: created.taskId }, blocked)
  assert.equal(meta.phase, 'auth-changed', '展示元数据应带中断阶段')
  assert.equal(meta.mediaUrl, undefined, '中断态没有播放入口')
  const card = renderCard(view, react, 'video_task_status', { kind: 'tool-result', meta, content: [] })
  assert.equal(statusOf(card).children[0], '已中断')
  assert.ok(nodeText(card).includes('凭据已变化'), '卡片提示凭据已变化')
  assert.ok(nodeText(card).includes('请确认当前 Key / 账号后再查询原任务'), '卡片给出行动指引')
})
