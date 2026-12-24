import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, readFile, realpath, symlink, stat, truncate } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createApiKeyManager } from '../lib/apikey-channel.js'
import { readApiKeyQuota } from '../lib/apikey-quota.js'
import { apikeyProvider } from '../lib/apikey-providers.js'
import { unisoundToolSpecs, registerUnisoundTools } from '../lib/unisound-tools.js'

// 规格对象就是额度执行器的入参：渠道差异全在规格里，执行器不含渠道名。
const SPEC_UNISOUND = apikeyProvider('unisound')
const SPEC_AGNES = apikeyProvider('agnes')


const KEY = 'sk-unisound-tools-SECRET'
const COOKIE = 'sessionid=console-SECRET; XSRF-TOKEN=xsrf%2Dvalue'

function credentialsFixture(values = new Map()) {
  return {
    values,
    async resolve(key) { return values.has(key) ? { value: values.get(key) } : undefined },
    async set(key, value) { values.set(key, value) },
    async unset(key) { values.delete(key) },
  }
}
function context(credentials, extras = {}) {
  const services = { credentials, logger: { warn() {}, error() {}, info() {} }, ...extras }
  return { ...services, get(name) { return this[name] } }
}

// 云知声规格的最小测试替身：目录/余额与真实规格同形，tools/console 字段照抄。
// 真规格打底，只把与上游交互的部分覆盖成测试专用。
// 这样契约加字段时本用例自动跟随（控制台额度的配方搬进规格后就撞上过：内联假
// spec 缺 consoleQuota，快照读不到额度，断言直接变成 undefined）。
const spec = {
  ...apikeyProvider('unisound'),
  catalog: { request: () => ({ url: 'https://maas-api.unisound.com/anthropic/v1/models', headers: {} }), parse: () => [], next: () => undefined },
  fallback: [],
  effortBody: () => undefined,
}

async function filesFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'unisound-tools-test-'))
  return { dir, stateFile: join(dir, 'state.json'), catalogFile: join(dir, 'catalog.json'), modelSettingsFile: join(dir, 'models.json') }
}

// 假 fetch：按 URL 应答云知声工作流；记录请求供断言（Authorization 只验存在）。
function workflowFetch({ taskStatus = 'success', failUpload = false } = {}) {
  const requests = []
  const impl = async (url, init = {}) => {
    requests.push({ url: String(url), method: init.method ?? 'GET', headers: init.headers, body: init.body, redirect: init.redirect, duplex: init.duplex })
    const u = String(url)
    const json = body => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
    if (u.endsWith('/v1/files/upload')) {
      if (failUpload) return json({ base_resp: { status_code: 100001, status_msg: 'bad file' } })
      return json({ base_resp: { status_code: 0 }, file_id: 42 })
    }
    if (u.endsWith('/v1/audio/asr/tasks') && init.method === 'POST') return json({ base_resp: { status_code: 0 }, task_id: 't-asr' })
    if (u.includes('/v1/audio/asr/tasks/')) return json({ base_resp: { status_code: 0 }, status: taskStatus, duration: 12, results: [{ text: '你好 世界' }] })
    if (u.endsWith('/v1/audio/voices/query')) return json({ base_resp: { status_code: 0 }, system_voice: [{ voice_id: 'sys-1', name: '系统音色' }], voice_cloning: [{ voice_id: 'clone-1', name: '克隆音色' }] })
    if (u.endsWith('/v1/audio/speech/tasks') && init.method === 'POST') return json({ base_resp: { status_code: 0 }, task_id: 't-tts', usage_characters: 4 })
    if (u.includes('/v1/audio/speech/tasks?')) return json({ base_resp: { status_code: 0 }, status: taskStatus, file_id: 77 })
    if (u.includes('/v1/files/retrieve_content')) {
      const fileId = new URL(u).searchParams.get('file_id')
      return fileId === '78' ? new Response('# 标题\n正文') : new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'audio/mpeg' } })
    }
    if (u.endsWith('/v1/audio/voices/clone')) return json({ base_resp: { status_code: 0 }, demo_audio: 'x', input_sensitive: false })
    if (u.endsWith('/v1/files/parser/tasks') && init.method === 'POST') return json({ base_resp: { status_code: 0 }, task_id: 't-ocr' })
    if (u.includes('/v1/files/parser/tasks/')) return json({ base_resp: { status_code: 0 }, status: taskStatus, data_info: { num_pages: 2 }, md_file_id: 78 })
    if (u === 'https://files.example/md') return new Response('# 标题\n正文')
    if (u.endsWith('/v1/ocr/image/extract')) {
      const form = init.body
      if (!['u2-ocr', 'u2-ocr-med'].includes(form?.get('model')) || form?.get('type') !== 'image'
        || !/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(form?.get('file') ?? '') || form?.has('image')) {
        return new Response('{"base_resp":{"status_code":100105}}', { status: 404 })
      }
      return json({ base_resp: { status_code: 0 }, content: '[{"docType":"增值税发票"}]' })
    }
    if (u.endsWith('/manager/account/info')) return json({ errorCode: '0', result: { userName: '测试' } })
    if (u.endsWith('/manager/u-plan/subscription/current')) return json({ errorCode: '0', result: { weeklyPointsTotal: 2500, weeklyPointsUsed: 100, window5hLimit: 500, window5hRemain: 300 } })
    return json({ base_resp: { status_code: 0 } })
  }
  return { impl, requests }
}

function toolsStub() {
  const registered = []
  return {
    registered,
    register(definition) {
      const record = { definition, released: false }
      registered.push(record)
      return () => { record.released = true }
    },
  }
}

// defineTool 测试替身：保留 name/execute/output，参数校验从简（真实校验由核心做）。
const defineToolStub = options => ({
  name: options.name, description: options.description, parameters: options.parameters,
  output: options.output, execute: options.execute,
})

test('工具规格：六个工具、名称与参数契约稳定', () => {
  const specs = unisoundToolSpecs()
  assert.deepEqual(specs.map(s => s.name), [
    'unisound_transcribe', 'unisound_list_voices', 'unisound_synthesize',
    'unisound_clone_voice', 'unisound_parse_document', 'unisound_extract_image',
  ])
  for (const s of specs) {
    assert.ok(s.description.length > 10)
    assert.equal(typeof s.run, 'function')
  }
})

test('真实规格：控制台登录直达 /login（避免 SPA 匿名会话干扰收割）', async () => {
  const { apikeyProvider } = await import('../lib/apikey-providers.js')
  const real = apikeyProvider('unisound')
  assert.equal(real.consoleLogin.url, 'https://maas.unisound.com/login')
  // 会话有效判据改走额度读取同一接口（subscription/current），账号有效但无订阅权限不算登录成功。
  const seen = []
  const ok = await real.consoleLogin.verify('JSESSIONID=a; XSRF-TOKEN=t%3D', async request => { seen.push(request); return { errorCode: '0', result: { planCode: 'U-FREE' } } })
  assert.equal(ok, true)
  assert.equal(seen[0].url, 'https://maas.unisound.com/manager/u-plan/subscription/current')
  assert.equal(seen[0].headers['x-xsrf-token'], 't=')
  assert.equal(await real.consoleLogin.verify('JSESSIONID=a', async () => ({ errorCode: '0', result: null })), false)
})

test('工具工作流：转写/合成/克隆/解析/抽取走官方端点，Key 只进请求头不进结果', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'unisound-wf-'))
  const audio = join(dir, 'a.wav'); const { writeFile } = await import('node:fs/promises')
  await writeFile(audio, Buffer.from('RIFF\x04\x00\x00\x00WAVEfmt ', 'binary'))
  const document = join(dir, 'doc.pdf'); await writeFile(document, Buffer.from('%PDF-1.7\nfixture'))
  const image = join(dir, '样本.PNG')
  const fixtureImage = Buffer.from('89504e470d0a1a0a', 'hex')
  await writeFile(image, fixtureImage)
  const wf = workflowFetch()
  const tools = toolsStub()
  const dispose = await registerUnisoundTools({
    tools, resolveKey: async () => KEY, fetchImpl: wf.impl, outputDir: dir, allowedInputDirs: [dir], defineTool: defineToolStub,
  })
  try {
    assert.equal(tools.registered.length, 6)
    const byName = Object.fromEntries(tools.registered.map(r => [r.definition.name, r.definition]))
    const exec = (name, args) => byName[name].execute(args, { signal: undefined })
    const asr = await exec('unisound_transcribe', { file_path: audio })
    assert.equal(asr.task_id, 't-asr'); assert.equal(asr.text, '你好 世界')
    const voices = await exec('unisound_list_voices', {})
    assert.deepEqual(voices.system_voice.map(v => v.voice_id), ['sys-1'])
    const tts = await exec('unisound_synthesize', { text: '你好', voice_id: 'sys-1', output_path: join(dir, 'out.mp3') })
    assert.equal(tts.model, 'u2-tts'); assert.equal(tts.bytes, 3)
    assert.equal((await readFile(join(dir, 'out.mp3'))).length, 3)
    assert.equal((await stat(join(dir, 'out.mp3'))).mode & 0o777, 0o600)
    const speechPosts = () => wf.requests.filter(r => r.url.endsWith('/v1/audio/speech/tasks') && r.method === 'POST').length
    const beforeRejectedOutputs = speechPosts()
    await assert.rejects(() => exec('unisound_synthesize', { text: '你好', voice_id: 'sys-1', output_path: join(dir, 'out.mp3') }), /拒绝覆盖/)
    await assert.rejects(() => exec('unisound_synthesize', { text: '你好', voice_id: 'sys-1', output_path: join(dir, '..', 'escape.mp3') }), /outputDir/)
    const secret = join(dir, 'secret.txt'); await writeFile(secret, 'keep')
    const outputLink = join(dir, 'link.mp3'); await symlink(secret, outputLink)
    await assert.rejects(() => exec('unisound_synthesize', { text: '你好', voice_id: 'sys-1', output_path: outputLink }), /拒绝覆盖/)
    assert.equal(speechPosts(), beforeRejectedOutputs, '无效输出路径不得先创建计费任务')
    assert.equal(await readFile(secret, 'utf8'), 'keep')
    const clone = await exec('unisound_clone_voice', { audio_path: audio, voice_id: 'my-voice' })
    assert.equal(clone.voice_id, 'my-voice')
    const cloneWithPrompt = await exec('unisound_clone_voice', {
      audio_path: audio, prompt_audio_path: audio, prompt_text: '保持 Same', voice_id: 'my-voice',
    })
    assert.equal(cloneWithPrompt.voice_id, 'my-voice')
    const ocr = await exec('unisound_parse_document', { file_path: document })
    assert.equal(ocr.num_pages, 2); assert.match(ocr.text, /标题/)
    const extract = await exec('unisound_extract_image', { image_path: image, task_type: 'general_classify' })
    assert.equal(extract.model, 'u2-ocr')
    assert.match(extract.content, /增值税发票/)
    // Key 只出现在请求头；任何结果 JSON 都不含 Key。
    for (const r of wf.requests) {
      if (r.headers?.authorization) assert.equal(r.headers.authorization, `Bearer ${KEY}`)
    }
    assert.doesNotMatch(JSON.stringify([asr, voices, tts, clone, ocr, extract]), /SECRET/)
    // 医疗分类 prompt 从资产文件加载（含候选类型表）。
    const med = await exec('unisound_extract_image', { image_path: image, task_type: 'medical_classify' })
    assert.equal(med.model, 'u2-ocr-med')
    const medReq = wf.requests.filter(r => r.url.endsWith('/v1/ocr/image/extract')).at(-1)
    assert.ok(medReq.body instanceof FormData)
    assert.equal(medReq.body.get('type'), 'image')
    assert.equal(medReq.body.get('file'), `data:image/png;base64,${fixtureImage.toString('base64')}`)
    assert.equal(medReq.body.has('image'), false)
    assert.match(medReq.body.get('prompt'), /其他文书/)
  } finally { dispose() }
  assert.ok(tools.registered.every(r => r.released))
  await rm(dir, { recursive: true, force: true })
})

test('TTS 首次输出目录不存在时先安全初始化，默认产物可写且受批准输入边界覆盖', async () => {
  // tmpdir 可能是符号链接：realpath 规范化，输出路径与 lib canonical 结果一致。
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'unisound-tts-root-')))
  const outputDir = join(dir, 'nested', 'output')
  const wf = workflowFetch()
  const tools = toolsStub()
  const dispose = await registerUnisoundTools({
    tools, resolveKey: async () => KEY, fetchImpl: wf.impl, outputDir, defineTool: defineToolStub,
  })
  try {
    const definition = tools.registered.find(r => r.definition.name === 'unisound_synthesize').definition
    const result = await definition.execute({ text: '你好', voice_id: 'sys-1' }, { signal: undefined })
    assert.equal(result.bytes, 3)
    assert.equal((await stat(result.file)).mode & 0o777, 0o600)
    assert.equal(dirname(result.file), outputDir)
  } finally { dispose() }
  await rm(dir, { recursive: true, force: true })
})

test('工具工作流：业务码非 0 抛错且文案不含 Key；file_path/file_url 互斥', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'unisound-wf-err-'))
  const { writeFile } = await import('node:fs/promises')
  const audio = join(dir, 'a.wav'); await writeFile(audio, Buffer.from('RIFF\x04\x00\x00\x00WAVEfmt ', 'binary'))
  const wf = workflowFetch({ failUpload: true })
  const tools = toolsStub()
  const dispose = await registerUnisoundTools({ tools, resolveKey: async () => KEY, fetchImpl: wf.impl, outputDir: dir, allowedInputDirs: [dir], defineTool: defineToolStub })
  try {
    const byName = Object.fromEntries(tools.registered.map(r => [r.definition.name, r.definition]))
    await assert.rejects(() => byName.unisound_transcribe.execute({ file_path: audio }, { signal: undefined }), /100001/)
    await assert.rejects(() => byName.unisound_transcribe.execute({}, { signal: undefined }), /三选一/)
    await assert.rejects(() => byName.unisound_transcribe.execute({ file_path: audio, file_url: 'https://x/a.mp3' }, { signal: undefined }), /三选一/)
    await assert.rejects(() => byName.unisound_extract_image.execute({ image_path: audio, task_type: 'general_extract' }, { signal: undefined }), /schema/)
    await assert.rejects(() => byName.unisound_extract_image.execute({ image_path: audio }, { signal: undefined }), /格式不符/)
  } finally { dispose() }
  await rm(dir, { recursive: true, force: true })
})

test('管理器：工具开关持久化、需 Key、注册/释放生命周期；快照透出工具状态', async () => {
  const files = await filesFixture()
  const credentials = credentialsFixture()
  const tools = toolsStub()
  const wf = workflowFetch()
  const manager = createApiKeyManager(context(credentials, { tools }), spec, {
    ...files, fetch: wf.impl, env: {},
    modelSettings: { list: async rows => rows.map(r => ({ ...r, enabled: true })), change: async () => [] },
    loadLlmAdapter: async () => ({ createApiKeyAdapter: async () => ({ adapter: {}, providerIds: ['unisound'] }) }),
    loadToolsModule: async () => ({ registerTools: registerUnisoundTools }),
    loadToolsRuntime: async () => ({ defineTool: defineToolStub }),
  })
  try {
    // 无 Key：开关拒绝。
    await assert.rejects(() => manager.call('apikey.setToolsEnabled', { provider: 'unisound', enabled: true }), /API Key/)
    await manager.call('apikey.setKey', { provider: 'unisound', apiKey: KEY })
    const on = await manager.call('apikey.setToolsEnabled', { provider: 'unisound', enabled: true })
    assert.deepEqual(on, { toolsEnabled: true, toolsRegistered: true })
    assert.equal(tools.registered.length, 6)
    assert.deepEqual(JSON.parse(await readFile(files.stateFile, 'utf8')), { enabled: false, toolsEnabled: true })
    const snap = await manager.call('apikey.snapshot', { provider: 'unisound' })
    assert.equal(snap.toolsSupported, true); assert.equal(snap.toolsEnabled, true); assert.equal(snap.toolsRegistered, true)
    const off = await manager.call('apikey.setToolsEnabled', { provider: 'unisound', enabled: false })
    assert.deepEqual(off, { toolsEnabled: false, toolsRegistered: false })
    assert.ok(tools.registered.every(r => r.released))
    // 新实例读回 toolsEnabled=false。
    const reborn = createApiKeyManager(context(credentials, { tools: toolsStub() }), spec, {
      ...files, fetch: wf.impl, env: {},
      modelSettings: { list: async rows => rows, change: async () => [] },
      loadToolsModule: async () => ({ registerTools: registerUnisoundTools }), loadToolsRuntime: async () => ({ defineTool: defineToolStub }),
    })
    const snap2 = await reborn.call('apikey.snapshot', { provider: 'unisound' })
    assert.equal(snap2.toolsEnabled, false)
    reborn.dispose()
  } finally { manager.dispose() }
  assert.ok(tools.registered.every(r => r.released))
  await rm(files.dir, { recursive: true, force: true })
})

test('管理器：控制台会话粘贴验证后存凭据；浏览器登录收割 Cookie；清除；额度读凭据优先', async () => {
  const files = await filesFixture()
  const credentials = credentialsFixture()
  const wf = workflowFetch()
  let harvestedCookie = null
  const manager = createApiKeyManager(context(credentials), spec, {
    ...files, fetch: wf.impl, env: {},
    modelSettings: { list: async rows => rows, change: async () => [] },
    browserLogin: async ({ matchCookies, onUrl }) => {
      onUrl('https://maas.unisound.com/login')
      const cookies = [
        { domain: '.maas.unisound.com', name: 'sessionid', value: 'console-SECRET' },
        { domain: 'maas.unisound.com', name: 'XSRF-TOKEN', value: 'xsrf%2Dvalue' },
        { domain: 'other.example', name: 'x', value: 'y' },
      ]
      // 第一轮：候选记录（返回 null）；第二轮（≥1.5s 后同一会话）：接受。
      const first = await matchCookies(cookies)
      if (first) return first
      await new Promise(resolve => setTimeout(resolve, 1600))
      harvestedCookie = await matchCookies(cookies)
      return harvestedCookie
    },
  })
  try {
    await manager.call('apikey.setKey', { provider: 'unisound', apiKey: KEY })
    // 粘贴：验证通过 → 存凭据；快照只透出布尔。
    const saved = await manager.call('apikey.setConsoleSession', { provider: 'unisound', cookie: COOKIE })
    assert.deepEqual(saved, { hasConsoleSession: true })
    assert.equal(credentials.values.get('UNIFIED_ROUTER_UNISOUND_CONSOLE'), COOKIE)
    const snap = await manager.call('apikey.snapshot', { provider: 'unisound' })
    assert.equal(snap.hasConsoleSession, true)
    assert.doesNotMatch(JSON.stringify(snap), /SECRET/)
    // 额度：凭据会话优先于 env（env 给一个不同的值，请求头应带凭据里的）。
    assert.equal(snap.quota?.status, 'ready')
    const quotaReq = wf.requests.filter(r => r.url.endsWith('/u-plan/subscription/current')).at(-1)
    assert.equal(quotaReq.headers.cookie, COOKIE)
    assert.equal(quotaReq.headers['x-xsrf-token'], 'xsrf-value')
    // 清除。
    const cleared = await manager.call('apikey.clearConsoleSession', { provider: 'unisound' })
    assert.deepEqual(cleared, { hasConsoleSession: false })
    assert.equal(credentials.values.has('UNIFIED_ROUTER_UNISOUND_CONSOLE'), false)
    // 浏览器登录：收割 → 验证 → 存凭据。
    const login = await manager.call('apikey.consoleLogin', { provider: 'unisound' })
    assert.deepEqual(login, { signedIn: true, hasConsoleSession: true })
    assert.equal(credentials.values.get('UNIFIED_ROUTER_UNISOUND_CONSOLE'), harvestedCookie)
    assert.match(harvestedCookie, /sessionid=console-SECRET/)
    assert.doesNotMatch(harvestedCookie, /other\.example|x=y/)
  } finally { manager.dispose() }
  await rm(files.dir, { recursive: true, force: true })
})

test('额度：凭据会话优先于环境变量；无会话报 needs-console；XSRF 头随 Cookie', async () => {
  const seen = []
  const fetchJson = async ({ headers }) => { seen.push(headers); return { errorCode: '0', result: { weeklyPointsTotal: 100, weeklyPointsUsed: 0 } } }
  const fromCred = await readApiKeyQuota(SPEC_UNISOUND, fetchJson, undefined, { UNIFIED_ROUTER_UNISOUND_CONSOLE_COOKIE: 'env=1' }, 'cred=1; XSRF-TOKEN=t%20k')
  assert.equal(fromCred.status, 'ready')
  assert.equal(seen.at(-1).cookie, 'cred=1; XSRF-TOKEN=t%20k')
  assert.equal(seen.at(-1)['x-xsrf-token'], 't k')
  const fromEnv = await readApiKeyQuota(SPEC_UNISOUND, fetchJson, undefined, { UNIFIED_ROUTER_UNISOUND_CONSOLE_COOKIE: 'env=1' })
  assert.equal(fromEnv.status, 'ready')
  assert.equal(seen.at(-1).cookie, 'env=1')
  assert.deepEqual(await readApiKeyQuota(SPEC_UNISOUND, fetchJson, undefined, {}), { status: 'needs-console' })
})

test('输入边界：拒绝批准目录外路径、符号链接逃逸与超限文件，且不发上传请求', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'unisound-input-boundary-'))
  const approved = join(dir, 'approved')
  await mkdir(approved)
  const outside = join(dir, 'outside.wav')
  const valid = Buffer.from('RIFF\x04\x00\x00\x00WAVEfmt ', 'binary')
  await (await import('node:fs/promises')).writeFile(outside, valid)
  const link = join(approved, 'link.wav')
  await symlink(outside, link)
  const huge = join(approved, 'huge.wav')
  await (await import('node:fs/promises')).writeFile(huge, valid)
  await truncate(huge, 1024 * 1024 * 1024 + 1)
  const mismatch = join(approved, 'mismatch.wav')
  await (await import('node:fs/promises')).writeFile(mismatch, valid)
  const wf = workflowFetch()
  const tools = toolsStub()
  const dispose = await registerUnisoundTools({
    tools, resolveKey: async () => KEY, fetchImpl: wf.impl, outputDir: join(dir, 'out'), allowedInputDirs: [approved], defineTool: defineToolStub,
  })
  try {
    const exec = tools.registered.find(r => r.definition.name === 'unisound_transcribe').definition
    await assert.rejects(() => exec.execute({ file_path: outside }, { signal: undefined }), /批准/)
    await assert.rejects(() => exec.execute({ file_path: link }, { signal: undefined }), /批准/)
    await assert.rejects(() => exec.execute({ file_path: huge }, { signal: undefined }), /超过/)
    await assert.rejects(() => exec.execute({ file_path: mismatch, format: 'mp3' }, { signal: undefined }), /不符/)
    await assert.rejects(() => exec.execute({ file_path: 'relative.wav' }, { signal: undefined }), /绝对路径/)
    assert.equal(wf.requests.length, 0, '边界失败不得访问上游')
  } finally { dispose(); await rm(dir, { recursive: true, force: true }) }
})

test('批准目录环境变量可覆盖默认集合，显式 allowedInputDirs 仍可扩展', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'unisound-input-env-'))
  const approved = join(dir, 'approved')
  const extra = join(dir, 'extra')
  await mkdir(approved); await mkdir(extra)
  const wav = Buffer.from('RIFF\x04\x00\x00\x00WAVEfmt ', 'binary')
  await (await import('node:fs/promises')).writeFile(join(approved, 'a.wav'), wav)
  await (await import('node:fs/promises')).writeFile(join(extra, 'b.wav'), wav)
  const outDir = join(dir, 'out')
  await mkdir(outDir)
  const defaultOnly = join(outDir, 'default-only.wav')
  await (await import('node:fs/promises')).writeFile(defaultOnly, wav)
  const previous = process.env.UNIFIED_ROUTER_UNISOUND_ALLOWED_INPUT_DIRS
  process.env.UNIFIED_ROUTER_UNISOUND_ALLOWED_INPUT_DIRS = approved
  const wf = workflowFetch()
  const tools = toolsStub()
  const dispose = await registerUnisoundTools({
    tools, resolveKey: async () => KEY, fetchImpl: wf.impl, outputDir: outDir, allowedInputDirs: [extra], defineTool: defineToolStub,
  })
  try {
    const exec = tools.registered.find(r => r.definition.name === 'unisound_transcribe').definition
    await assert.rejects(() => exec.execute({ file_path: defaultOnly }, { signal: undefined }), /批准/)
    assert.equal((await exec.execute({ file_path: join(approved, 'a.wav') }, { signal: undefined })).text, '你好 世界')
    assert.equal((await exec.execute({ file_path: join(extra, 'b.wav') }, { signal: undefined })).text, '你好 世界')
  } finally {
    dispose()
    if (previous === undefined) delete process.env.UNIFIED_ROUTER_UNISOUND_ALLOWED_INPUT_DIRS
    else process.env.UNIFIED_ROUTER_UNISOUND_ALLOWED_INPUT_DIRS = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('宿主附件边界：只读当前会话文件/图片附件，上传使用有界流且禁止重定向', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'unisound-attachment-boundary-'))
  const fileId = `sha256:${'a'.repeat(64)}`
  const imageId = `sha256:${'b'.repeat(64)}`
  const wav = Buffer.from('RIFF\x04\x00\x00\x00WAVEfmt ', 'binary')
  const png = Buffer.from('89504e470d0a1a0a', 'hex')
  const session = { deriveMessages: () => [{ role: 'user', content: [
    { type: 'file', attachment: { attachmentId: fileId, bytes: wav.length, name: 'clip.wav', mediaType: 'audio/wav' } },
    { type: 'image', attachment: { attachmentId: imageId, bytes: png.length, name: 'clip.png', mediaType: 'image/png' } },
  ] }] }
  const attachments = {
    async *readFileStream(ref) { assert.equal(ref.attachmentId, fileId); yield wav },
    async readImage(ref) { assert.equal(ref.attachmentId, imageId); return { data: png, ref } },
  }
  const wf = workflowFetch()
  const tools = toolsStub()
  const dispose = await registerUnisoundTools({
    tools, resolveKey: async () => KEY, fetchImpl: wf.impl, outputDir: dir, allowedInputDirs: [], attachments, defineTool: defineToolStub,
  })
  try {
    const byName = Object.fromEntries(tools.registered.map(r => [r.definition.name, r.definition]))
    const asr = await byName.unisound_transcribe.execute({ attachment_id: fileId }, { signal: undefined, agent: { session } })
    assert.equal(asr.text, '你好 世界')
    const extract = await byName.unisound_extract_image.execute({ attachment_id: imageId }, { signal: undefined, agent: { session } })
    assert.match(extract.content, /增值税发票/)
    await assert.rejects(() => byName.unisound_transcribe.execute({ attachment_id: fileId }, { signal: undefined }), /找不到该附件/)
    const uploads = wf.requests.filter(r => r.url.endsWith('/v1/files/upload'))
    assert.equal(uploads.length, 1)
    assert.equal(uploads[0].duplex, 'half')
    assert.equal(uploads[0].redirect, 'error')
    assert.match(uploads[0].headers['content-type'], /^multipart\/form-data; boundary=/)
  } finally { dispose(); await rm(dir, { recursive: true, force: true }) }
})

test('上传流式 multipart：经真实 fetch 发往本地 HTTP 服务端，内容与文件字节完整', async () => {
  const { createServer } = await import('node:http')
  const dir = await mkdtemp(join(tmpdir(), 'unisound-upload-stream-'))
  const audio = join(dir, 'a.wav')
  const wav = Buffer.from('RIFF\x04\x00\x00\x00WAVEfmt ', 'binary')
  await (await import('node:fs/promises')).writeFile(audio, wav)
  const uploaded = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    uploaded.push({ url: req.url, headers: req.headers, body })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(req.url === '/v1/files/upload'
      ? { base_resp: { status_code: 0 }, file_id: 42 }
      : { base_resp: { status_code: 0 }, demo_audio: 'x' }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const tools = toolsStub()
  const dispose = await registerUnisoundTools({
    tools, resolveKey: async () => KEY,
    fetchImpl: (url, init) => {
      const target = new URL(url)
      return globalThis.fetch(`http://127.0.0.1:${port}${target.pathname}${target.search}`, init)
    },
    outputDir: dir, allowedInputDirs: [dir], defineTool: defineToolStub,
  })
  try {
    const exec = tools.registered.find(r => r.definition.name === 'unisound_clone_voice').definition
    const value = await exec.execute({ audio_path: audio, voice_id: 'stream-voice' }, { signal: undefined })
    assert.equal(value.voice_id, 'stream-voice')
    assert.equal(uploaded.length, 2)
    const upload = uploaded.find(item => item.url === '/v1/files/upload')
    assert.match(upload.headers['content-type'], /^multipart\/form-data; boundary=/)
    assert.ok(upload.body.includes(Buffer.from('name="purpose"\r\n\r\nvoice_clone')))
    assert.ok(upload.body.includes(Buffer.from('filename="a.wav"')))
    assert.ok(upload.body.includes(wav))
  } finally {
    dispose()
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})

test('JSON 响应有界：超过上限拒绝且不解析部分内容', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'unisound-json-bound-'))
  const audio = join(dir, 'a.wav')
  await (await import('node:fs/promises')).writeFile(audio, Buffer.from('RIFF\x04\x00\x00\x00WAVEfmt ', 'binary'))
  let calls = 0
  const fetchImpl = async () => {
    calls++
    return new Response(JSON.stringify({ base_resp: { status_code: 0 }, file_id: 42 }) + ' '.repeat(9 * 1024 * 1024))
  }
  const tools = toolsStub()
  const dispose = await registerUnisoundTools({ tools, resolveKey: async () => KEY, fetchImpl, outputDir: dir, allowedInputDirs: [dir], defineTool: defineToolStub })
  try {
    const exec = tools.registered.find(r => r.definition.name === 'unisound_transcribe').definition
    await assert.rejects(() => exec.execute({ file_path: audio }, { signal: undefined }), /超过/)
    assert.equal(calls, 1)
  } finally { dispose(); await rm(dir, { recursive: true, force: true }) }
})

function markdownFetch(mdUrl, body = '# Markdown') {
  const requests = []
  const impl = async (url, init = {}) => {
    requests.push({ url: String(url), init })
    const u = String(url)
    const json = value => Response.json(value)
    if (u.endsWith('/v1/files/upload')) return json({ base_resp: { status_code: 0 }, file_id: 42 })
    if (u.endsWith('/v1/files/parser/tasks') && init.method === 'POST') return json({ base_resp: { status_code: 0 }, task_id: 't-ocr' })
    if (u.includes('/v1/files/parser/tasks/')) return json({ base_resp: { status_code: 0 }, status: 'success', md_file_url: mdUrl })
    if (u === mdUrl) return new Response(body)
    return json({ base_resp: { status_code: 0 } })
  }
  return { impl, requests }
}

test('parse_document：Markdown URL 仅允许 HTTPS 受信主机、禁止重定向且不带凭据', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'unisound-markdown-bound-'))
  const document = join(dir, 'doc.pdf')
  await (await import('node:fs/promises')).writeFile(document, Buffer.from('%PDF-1.7\nfixture'))
  const run = async (mdUrl, trustedMarkdownHosts = [], body) => {
    const wf = markdownFetch(mdUrl, body)
    const tools = toolsStub()
    const dispose = await registerUnisoundTools({ tools, resolveKey: async () => KEY, fetchImpl: wf.impl, outputDir: dir, allowedInputDirs: [dir], trustedMarkdownHosts, defineTool: defineToolStub })
    try {
      const exec = tools.registered.find(r => r.definition.name === 'unisound_parse_document').definition
      const value = await exec.execute({ file_path: document }, { signal: undefined })
      return { value, requests: wf.requests }
    } finally { dispose() }
  }
  try {
    await assert.rejects(() => run('http://cdn.unisound.com/md'), /不受信任/)
    await assert.rejects(() => run('https://evil.example/md'), /不受信任/)
    const trusted = await run('https://files.example/md', ['files.example'])
    assert.equal(trusted.value.text, '# Markdown')
    const download = trusted.requests.find(r => r.url === 'https://files.example/md')
    assert.equal(download.init.redirect, 'error')
    assert.equal(download.init.headers?.authorization, undefined)
    const official = await run('https://cdn.unisound.com/md')
    assert.equal(official.value.text, '# Markdown')
    await assert.rejects(() => run('https://files.example/md', ['files.example'], 'x'.repeat(17 * 1024 * 1024)), /超过/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('上游 task_id 白名单：拒绝路径穿越，合法 task_id 输出 0600 文件', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'unisound-output-name-')))
  const outDir = join(dir, 'out')
  let taskId = '../../escape'
  const fetchImpl = async (url, init = {}) => {
    const u = String(url)
    if (u.endsWith('/v1/audio/voices/query')) return Response.json({ base_resp: { status_code: 0 }, system_voice: [{ voice_id: 'sys-1' }] })
    if (u.endsWith('/v1/audio/speech/tasks') && init.method === 'POST') return Response.json({ base_resp: { status_code: 0 }, task_id: taskId })
    if (u.includes('/v1/audio/speech/tasks?')) return Response.json({ base_resp: { status_code: 0 }, status: 'success', file_id: 77 })
    if (u.includes('/v1/files/retrieve_content')) return new Response(new Uint8Array([1, 2, 3]))
    return Response.json({ base_resp: { status_code: 0 } })
  }
  const tools = toolsStub()
  const dispose = await registerUnisoundTools({ tools, resolveKey: async () => KEY, fetchImpl, outputDir: outDir, defineTool: defineToolStub })
  try {
    const exec = tools.registered.find(r => r.definition.name === 'unisound_synthesize').definition
    await assert.rejects(() => exec.execute({ text: '你好', voice_id: 'sys-1' }, { signal: undefined }), /task_id/)
    taskId = 'safe-task_123'
    const value = await exec.execute({ text: '你好', voice_id: 'sys-1' }, { signal: undefined })
    assert.equal(value.file.startsWith(`${outDir}/`), true)
    assert.doesNotMatch(value.file, /\.\./)
    assert.equal((await stat(value.file)).mode & 0o777, 0o600)
  } finally { dispose(); await rm(dir, { recursive: true, force: true }) }
})

function ttsFetchWithDownload(download) {
  return async (url, init = {}) => {
    const u = String(url)
    if (u.endsWith('/v1/audio/voices/query')) return Response.json({ base_resp: { status_code: 0 }, system_voice: [{ voice_id: 'sys-1' }] })
    if (u.endsWith('/v1/audio/speech/tasks') && init.method === 'POST') return Response.json({ base_resp: { status_code: 0 }, task_id: 'tts-1' })
    if (u.includes('/v1/audio/speech/tasks?')) return Response.json({ base_resp: { status_code: 0 }, status: 'success', file_id: 77 })
    if (u.includes('/v1/files/retrieve_content')) return download()
    return Response.json({ base_resp: { status_code: 0 } })
  }
}

test('下载失败由预留者唯一回滚，同名重试可重新独占并保留新文件', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'unisound-download-rollback-')))
  const target = join(dir, 'retry.mp3')
  let mode = 'fail'
  const fetchImpl = ttsFetchWithDownload(() => mode === 'fail'
    ? new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1]))
        controller.error(new Error('private download failure'))
      },
    }))
    : new Response(new Uint8Array([4, 5, 6])))
  const tools = toolsStub()
  const dispose = await registerUnisoundTools({ tools, resolveKey: async () => KEY, fetchImpl, outputDir: dir, defineTool: defineToolStub })
  try {
    const exec = tools.registered.find(r => r.definition.name === 'unisound_synthesize').definition
    await assert.rejects(() => exec.execute({ text: '你好', voice_id: 'sys-1', output_path: target }, { signal: undefined }), /下载音频写入失败/)
    await assert.rejects(stat(target), { code: 'ENOENT' }, '失败预留必须清理')
    mode = 'success'
    const value = await exec.execute({ text: '你好', voice_id: 'sys-1', output_path: target }, { signal: undefined })
    assert.deepEqual(await readFile(target), Buffer.from([4, 5, 6]))
    assert.equal(value.file, target)
    assert.equal((await stat(target)).mode & 0o777, 0o600)
  } finally { dispose(); await rm(dir, { recursive: true, force: true }) }
})

test('下载句柄关闭后复查取消，已取消请求不得提交成功', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'unisound-post-close-abort-'))
  const target = join(dir, 'abort.mp3')
  const controller = new AbortController()
  const originalThrow = controller.signal.throwIfAborted.bind(controller.signal)
  let bodyDone = false
  let sent = false
  controller.signal.throwIfAborted = () => {
    if (bodyDone) controller.abort()
    originalThrow()
  }
  const fetchImpl = ttsFetchWithDownload(() => new Response(new ReadableStream({
    pull(stream) {
      if (!sent) {
        sent = true
        stream.enqueue(new Uint8Array([1, 2, 3]))
      } else {
        bodyDone = true
        stream.close()
      }
    },
  })))
  const tools = toolsStub()
  const dispose = await registerUnisoundTools({ tools, resolveKey: async () => KEY, fetchImpl, outputDir: dir, defineTool: defineToolStub })
  try {
    const exec = tools.registered.find(r => r.definition.name === 'unisound_synthesize').definition
    await assert.rejects(() => exec.execute({ text: '你好', voice_id: 'sys-1', output_path: target }, { signal: controller.signal }), { name: 'AbortError' })
    await assert.rejects(stat(target), { code: 'ENOENT' }, '关闭后取消也必须回滚')
  } finally { dispose(); await rm(dir, { recursive: true, force: true }) }
})
