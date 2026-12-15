// 宿主语音 provider 适配：把媒体注册表里声明 entry.speech 的渠道接成
// 宿主 textToSpeech / speechToText provider（设计 §12）。
//
// 纪律：
// - TTS 与 ASR 分别经**独立 fiber** 注入；任一服务缺席只跳过对应能力，不影响文本推理。
// - 仅注册能输出 pcm-s16le 的 TTS；info.audio 固定 { encoding:'pcm-s16le', sampleRate }。
// - ASR 宿主传入 WAV bytes；返回 { text, audioSeconds, inferenceSeconds }；languages 须含 'auto'。
// - Agent 工具常驻；宿主语音 provider 按 Key 与 audioTools 开关动态注册 / 注销。
// - register() 返回异步清理函数；热重载 / dispose 必须 await 注销并等待在途调用收尾。
// - provider id 冲突只让对应媒体语音能力失败，不接管其它插件同名 provider。
// - 刷新失败只记安全诊断，不把已保存设置报成失败。
//
// entry.speech 契约（与 media-providers-impl 约定）：
//   speech.tts: { sampleRate, voices: string[], maxCharacters?, synthesize({text,voice}, context, signal) → AsyncIterable<Uint8Array pcm-s16le> }
//   speech.asr: { languages: string[], transcribe({audio,language}, context, signal) → {text,audioSeconds,inferenceSeconds} }

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function buildTtsProvider(entry, id) {
  const spec = entry.speech.tts
  const voices = Array.isArray(spec.voices) ? spec.voices.filter(v => typeof v === 'string' && v) : []
  if (!voices.length || !Number.isFinite(spec.sampleRate) || typeof spec.synthesize !== 'function') return null
  return {
    info: {
      id, name: entry.title, location: 'cloud',
      audio: { encoding: 'pcm-s16le', sampleRate: spec.sampleRate },
      maxCharacters: Number.isSafeInteger(spec.maxCharacters) && spec.maxCharacters > 0 ? spec.maxCharacters : 50_000,
      voices,
    },
    synthesize: (input, signal) => (async function* () {
      signal?.throwIfAborted()
      // 执行时复核闸门：roster 注册后开关可能已关，不能只靠 roster。
      if (entry.isEnabled('audio') !== true) throw new Error('语音能力未启用')
      const contexts = await entry.resolveContexts()
      const context = Array.isArray(contexts) ? contexts[0] : null
      if (!context) throw new Error('媒体语音凭据不可用')
      // 异步解析后再复核，关闭 resolveContexts 期间关闸的竞态。
      if (entry.isEnabled('audio') !== true) throw new Error('语音能力未启用')
      yield* spec.synthesize(input, context, signal)
    })(),
  }
}

function buildAsrProvider(entry, id) {
  const spec = entry.speech.asr
  if (typeof spec.transcribe !== 'function') return null
  const languages = [...new Set(['auto', ...(Array.isArray(spec.languages) ? spec.languages.filter(l => typeof l === 'string' && l) : [])])]
  return {
    info: { id, name: entry.title, location: 'cloud', languages },
    transcribe: async (input, signal) => {
      signal?.throwIfAborted()
      // 执行时复核闸门：roster 注册后开关可能已关，不能只靠 roster。
      if (entry.isEnabled('audio') !== true) throw new Error('语音能力未启用')
      const contexts = await entry.resolveContexts()
      const context = Array.isArray(contexts) ? contexts[0] : null
      if (!context) throw new Error('媒体语音凭据不可用')
      // 异步解析后再复核，关闭 resolveContexts 期间关闸的竞态。
      if (entry.isEnabled('audio') !== true) throw new Error('语音能力未启用')
      const result = await spec.transcribe(input, context, signal)
      if (!isRecord(result) || typeof result.text !== 'string') throw new Error('媒体转写响应无效')
      return {
        text: result.text,
        audioSeconds: Number.isFinite(result.audioSeconds) ? result.audioSeconds : 0,
        inferenceSeconds: Number.isFinite(result.inferenceSeconds) ? result.inferenceSeconds : 0,
      }
    },
  }
}

/**
 * 创建宿主语音控制器。web-host 用两个独立 fiber 分别 attachTts / attachAsr，
 * 自动化开关 / 凭据变化时调 refresh()，卸载时 await dispose()。
 */
export function createMediaSpeechController({ listEntries, logger, idPrefix = 'unified-router' } = {}) {
  if (typeof listEntries !== 'function') throw new Error('媒体语音注册表不可用')
  let ttsService = null
  let asrService = null
  const ttsRegistered = new Map()
  const asrRegistered = new Map()
  let refreshJob = Promise.resolve()
  let disposed = false

  async function eligibleEntries() {
    const out = []
    for (const entry of listEntries()) {
      if (!entry?.speech || entry.modalities?.audio !== true) continue
      try {
        if (entry.isEnabled('audio') !== true) continue
        const contexts = await entry.resolveContexts()
        if (!Array.isArray(contexts) || !contexts.length) continue
        out.push(entry)
      } catch { /* 凭据 / 开关读失败按不可用处理 */ }
    }
    return out
  }

  async function syncRoster(service, registered, build, want) {
    for (const [id, reg] of [...registered]) {
      // 相同 entry 且相同 service 才跳过；entry（manager 重建）或 service 任一变化先注销再注册。
      const wanted = service ? want.get(id) : undefined
      if (wanted && reg.entry === wanted && reg.service === service) continue
      registered.delete(id)
      try { await reg.disposer?.() } catch (error) { logger?.warn?.('[unified-router] 媒体语音 provider 注销失败。') }
    }
    if (!service) return
    for (const [id, entry] of want) {
      if (registered.has(id)) continue
      const provider = build(entry, id)
      if (!provider) continue
      try {
        const disposer = service.register(provider)
        registered.set(id, { entry, service, disposer })
      } catch (error) {
        // id 冲突 / 注册失败：只让对应媒体语音能力失败，不接管其它插件同名 provider。
        logger?.warn?.(`[unified-router] 媒体语音 provider ${id} 注册失败。`)
      }
    }
  }

  function refresh() {
    const run = refreshJob.then(async () => {
      if (disposed) return
      const entries = await eligibleEntries()
      const wantTts = new Map()
      const wantAsr = new Map()
      for (const entry of entries) {
        const id = `${idPrefix}:${entry.id}`
        if (entry.speech.tts && ttsService) wantTts.set(id, entry)
        if (entry.speech.asr && asrService) wantAsr.set(id, entry)
      }
      await syncRoster(ttsService, ttsRegistered, buildTtsProvider, wantTts)
      await syncRoster(asrService, asrRegistered, buildAsrProvider, wantAsr)
    })
    refreshJob = run.catch(() => {})
    return run
  }

  return {
    attachTts(service) { ttsService = service ?? null; return refresh() },
    attachAsr(service) { asrService = service ?? null; return refresh() },
    refresh,
    registeredTtsIds: () => [...ttsRegistered.keys()],
    registeredAsrIds: () => [...asrRegistered.keys()],
    async dispose() {
      disposed = true
      await refreshJob.catch(() => {})
      const all = [...ttsRegistered.values(), ...asrRegistered.values()]
      ttsRegistered.clear(); asrRegistered.clear()
      ttsService = null; asrService = null
      // 异步注销并等待在途调用收尾（宿主 register 的 disposer 是 async）。
      await Promise.allSettled(all.map(reg => reg.disposer?.()))
    },
  }
}

export { buildTtsProvider, buildAsrProvider }
