// 媒体测试共享 fixture：虚构渠道（example 域）+ 宿主附件 / 工具 / fetch 替身。
// 共享执行器不认识 'fixture' 这个名字；它只按 §6.2 形状消费数据。
import { createHash } from 'node:crypto'

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from('ftypisom'), Buffer.alloc(8)])

export function fixtureProvider(overrides = {}) {
  const base = {
    id: 'fixture', title: 'Fixture',
    modalities: { audio: true, video: true },
    resolveContexts: async () => [{ id: 'scope-a', key: 'sk-test' }],
    isEnabled: () => true,
    audio: {
      tts: {
        models: [{ id: 'tts-1', voices: ['v1'], formats: ['mp3', 'wav', 'pcm'], maxCharacters: 1000, sampleRates: [32000] }],
        responseType: 'json',
        request: args => ({ url: 'https://api.fixture.example/tts', init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: args.text, model: args.model.id }) } }),
        parseResponse: async json => ({ bytes: Buffer.from(json.audio ?? 'ID3fake-mp3'), mediaType: 'audio/mpeg', usage: { characters: 10 } }),
        download: { allowedHosts: ['cdn.fixture.example'], maxBytes: 10 * 1024 * 1024, validate: null },
      },
      asr: {
        models: [{ id: 'asr-1', formats: ['wav'], languages: ['auto', 'zh'], maxSeconds: 600 }],
        responseType: 'json',
        request: (args, context, inputs) => ({ url: 'https://api.fixture.example/asr', init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: inputs?.data, url: inputs?.url, model: args.model.id }) } }),
        parseResponse: async json => ({ text: json.text ?? '转写文本', durationSeconds: 3 }),
      },
    },
    video: {
      models: [{ id: 'vid-1', modes: ['text-to-video', 'image-to-video'], durations: [5], inputTypes: { image: 'data-uri' }, maxReferenceImages: 2 }],
      idempotency: { field: 'header', name: 'x-idempotency-key' },
      submit: args => ({ url: 'https://api.fixture.example/video', init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: args.prompt, model: args.model.id }) } }),
      poll: remoteTaskId => ({ url: `https://api.fixture.example/video/${remoteTaskId}`, init: { method: 'GET' } }),
      parseSubmission: json => ({ remoteTaskId: json.task_id, status: json.status }),
      parseTask: json => ({ status: json.status, downloadUrl: json.url, usage: json.usage, expiresAt: json.expiresAt, error: json.error }),
      resolveDownloadUrl: url => url,
      download: { allowedHosts: ['cdn.fixture.example'], maxBytes: 512 * 1024 * 1024, validate: 'mp4' },
      pollIntervalMs: 5, foregroundMs: 3000, taskTimeoutMs: 10000,
    },
    speech: {
      tts: { sampleRate: 32000, voices: ['v1'], maxCharacters: 1000, synthesize: async function* () { yield Buffer.from([1, 2, 3, 4]) } },
      asr: { languages: ['auto', 'zh'], transcribe: async () => ({ text: 'hello', audioSeconds: 1, inferenceSeconds: 0.1 }) },
    },
  }
  return { ...base, ...overrides }
}

export function mockAttachments() {
  const files = new Map()
  return {
    files,
    async saveFileStream({ data, name, signal }) {
      const chunks = []
      let total = 0
      for await (const chunk of data) { signal?.throwIfAborted(); chunks.push(chunk); total += chunk.byteLength }
      const bytes = Buffer.concat(chunks, total)
      const attachmentId = 'sha256:' + createHash('sha256').update(bytes).digest('hex')
      files.set(attachmentId, bytes)
      return { attachmentId, name, bytes: total }
    },
    async saveImage({ data, name }) {
      const bytes = Buffer.from(data)
      const attachmentId = 'sha256:' + createHash('sha256').update(bytes).digest('hex')
      files.set(attachmentId, bytes)
      return { attachmentId, name, bytes: bytes.byteLength, mediaType: 'image/png', width: 8, height: 8 }
    },
    async *readFileStream(ref, signal) {
      signal?.throwIfAborted()
      const bytes = files.get(ref.attachmentId)
      if (!bytes) throw new Error('not found')
      yield bytes
    },
    async readImage(ref) {
      const bytes = files.get(ref.attachmentId)
      if (!bytes) throw new Error('not found')
      return { data: bytes }
    },
    fileHostPath() { return undefined },
  }
}

export function mockTools() {
  const registered = new Map()
  return {
    registered,
    register(definition) {
      if (registered.has(definition.name)) throw new Error(`tool already registered: ${definition.name}`)
      registered.set(definition.name, definition)
      return () => registered.delete(definition.name)
    },
  }
}

export const defineToolStub = definition => definition

export function mockSession(id = 'session-1', messages = []) {
  return { id, deriveMessages: () => messages }
}

export function mockExec({ session = mockSession(), rootCallId = 'root-1', callId = 'call-1', signal = new AbortController().signal } = {}) {
  return { signal, rootCallId, callId, agent: { session } }
}

// 按 URL 路由的 fetch 替身；handlers 是 { match: RegExp|string, respond: (url, init) => Response }。
export function mockFetch(handlers) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init })
    for (const handler of handlers) {
      const matched = typeof handler.match === 'string' ? url === handler.match : handler.match.test(url)
      if (matched) return handler.respond(url, init)
    }
    return new Response('not found', { status: 404 })
  }
  impl.calls = calls
  return impl
}

export const jsonResponse = value => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
export const mp4Bytes = () => Buffer.from(MP4)