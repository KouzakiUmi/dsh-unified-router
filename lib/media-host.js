// 媒体运行时装配：读/生图工具 fiber、音频/视频工具 fiber、媒体文件路由、宿主语音控制器与闸门。
import { dirname } from 'node:path'
import { MEDIA_PROVIDER_MODALITIES, REGISTERED_CHANNEL_SPECS, channelSpec } from './channel-specs.js'
import { liveMediaProviders } from './settings-providers.js'
import { listMediaProviders } from './media-registry.js'
import { listImageProviders } from './image-registry.js'
import { createMediaIntentStore } from './media-intent-store.js'
import { createMediaTaskStore } from './media-task-store.js'
import { createMediaBindings } from './media-bindings.js'
import { createMediaSpeechController } from './media-speech.js'
import { registerMediaFileRoute } from './media-file-route.js'

export function installImageToolsFibers(ctx, testDeps = {}) {
  if (typeof ctx?.inject !== 'function') return
  try {
    let imageSettingsRef = null
    ctx.__unifiedRouterImageSettingsRef = { get: () => imageSettingsRef, set: value => { imageSettingsRef = value } }
    ctx.__unifiedRouterImageReadFiber = ctx.inject(['tools', 'attachments'], toolCtx => {
      let release
      let releaseGenerate
      let disposed = false
      void (async () => {
        try {
          const [{ registerImageReadTool, registerUnifiedImageTool }, { defineTool }] = await Promise.all([
            import('./image-tools.js'),
            testDeps.loadToolsRuntime?.() ?? import('@deepseek-ai/dsh-tools'),
          ])
          if (disposed || typeof toolCtx?.tools?.register !== 'function' || !toolCtx?.attachments) return
          release = registerImageReadTool({
            tools: toolCtx.tools, attachments: toolCtx.attachments, defineTool,
            limits: toolCtx.attachments.imageLimits,
            isEnabled: () => imageSettingsRef?.isImageGenerationEnabled?.() === true,
          })
          releaseGenerate = registerUnifiedImageTool({
            tools: toolCtx.tools, attachments: toolCtx.attachments, defineTool,
            isEnabled: () => imageSettingsRef?.isImageGenerationEnabled?.() === true,
          })
        } catch {
          ctx.logger?.warn?.('[unified-router] image_read/image_generate 注册失败。')
        }
      })()
      return () => { disposed = true; release?.(); releaseGenerate?.() }
    })
  } catch { /* 不支持 inject 的精简宿主直接跳过 */ }
}

export function createMediaRuntime({
  ctx,
  host,
  config,
  snapshotFile,
  testDeps,
  automationSettings,
  snapshotsRef,
  automationKey,
  isActive,
}) {
  const mediaCapabilityOf = typeof testDeps.mediaCapabilityOf === 'function' ? testDeps.mediaCapabilityOf : undefined
  const mediaPackProviders = () => REGISTERED_CHANNEL_SPECS
    .filter(spec => spec.kind === 'pack' && MEDIA_PROVIDER_MODALITIES.some(modality => (mediaCapabilityOf ? mediaCapabilityOf(spec.id) : spec.capabilities.media)?.[modality] === true))
    .map(spec => spec.id)

  const mountedMediaProviders = () => liveMediaProviders({
    backend: config.backend,
    image: listImageProviders().map(provider => provider.id),
    audio: listMediaProviders('audio').map(entry => entry.id),
    video: listMediaProviders('video').map(entry => entry.id),
  }, mediaCapabilityOf)

  const mediaProvidersChanged = () => { void snapshotsRef.get()?.changed(automationKey)?.catch?.(() => {}) }

  const mediaEnabled = (channelId, modality) => {
    if ((mediaCapabilityOf ? mediaCapabilityOf(channelId) : channelSpec(channelId)?.capabilities?.media)?.[modality] !== true) return false
    if (modality === 'image') return automationSettings.isImageGenerationEnabled() === true
    return modality === 'audio' ? automationSettings.isAudioToolsEnabled(channelId) === true
      : modality === 'video' ? automationSettings.isVideoGenerationEnabled(channelId) === true : false
  }

  const backendMediaEnabled = (modality, channelId) => {
    const declared = mediaPackProviders()
    const id = typeof channelId === 'string' && channelId ? channelId : declared.length === 1 ? declared[0] : ''
    return id ? mediaEnabled(id, modality) : false
  }

  const mediaStateDir = dirname(snapshotFile)
  const mediaIntents = createMediaIntentStore({ dir: mediaStateDir })
  const mediaTasks = createMediaTaskStore({ dir: mediaStateDir })
  const mediaBindings = createMediaBindings({ dir: mediaStateDir })
  const mediaSpeech = createMediaSpeechController({ listEntries: () => listMediaProviders('audio'), logger: host.logger })
  const mediaLookupEntry = async id => listMediaProviders().find(entry => entry.id === id) ?? null

  let releaseMediaTools = null
  let mediaToolsFiber = null
  if (typeof ctx.inject === 'function') {
    try {
      mediaToolsFiber = ctx.inject(['tools', 'attachments'], toolCtx => {
        let disposed = false
        let release
        void (async () => {
          try {
            const [{ registerMediaTools }, toolsModule] = await Promise.all([
              import('./media-tools.js'),
              testDeps.loadToolsRuntime?.() ?? import('@deepseek-ai/dsh-tools'),
            ])
            if (disposed || typeof toolCtx?.tools?.register !== 'function' || typeof toolCtx?.attachments?.saveFileStream !== 'function') return
            release = registerMediaTools({
              tools: toolCtx.tools, defineTool: toolsModule.defineTool, attachments: toolCtx.attachments,
              intentStore: mediaIntents, taskStore: mediaTasks, bindings: mediaBindings,
              lookupEntry: mediaLookupEntry, logger: host.logger,
            })
            if (disposed) release?.()
            else releaseMediaTools = release
          } catch {
            host.logger?.warn?.('[unified-router] 媒体工具注册失败。')
          }
        })()
        return () => { disposed = true; release?.(); releaseMediaTools = null }
      })
    } catch { /* 不支持 inject 的精简宿主跳过 */ }
  }

  let releaseMediaRoute = null
  let mediaRouteFiber = null
  if (typeof ctx.inject === 'function') {
    try {
      mediaRouteFiber = ctx.inject(['attachments', 'sessions', 'sessionController'], svc => {
        if (typeof svc?.attachments?.readFileStream !== 'function') return
        try {
          const history = svc.sessionController?.historyController ?? svc.sessionController
          releaseMediaRoute = registerMediaFileRoute({ connection: host.connection, bindings: mediaBindings, attachments: svc.attachments, sessions: svc.sessions, history, logger: host.logger })
        } catch {
          host.logger?.warn?.('[unified-router] 媒体文件路由注册失败。')
        }
        return () => { releaseMediaRoute?.(); releaseMediaRoute = null }
      })
    } catch {
      host.logger?.warn?.('[unified-router] 媒体文件路由注入失败。')
    }
  }

  let mediaTtsFiber = null
  let mediaAsrFiber = null
  if (typeof ctx.inject === 'function') {
    try { mediaTtsFiber = ctx.inject(['textToSpeech'], svc => { void mediaSpeech.attachTts(svc?.textToSpeech ?? null); return async () => { await mediaSpeech.attachTts(null) } }) } catch {}
    try { mediaAsrFiber = ctx.inject(['speechToText'], svc => { void mediaSpeech.attachAsr(svc?.speechToText ?? null); return async () => { await mediaSpeech.attachAsr(null) } }) } catch {}
  }

  const refreshSpeechAndAutomation = () => {
    void mediaSpeech.refresh().catch(() => {})
    if (isActive()) void snapshotsRef.get()?.changed?.(automationKey)?.catch?.(() => {})
  }
  const offMediaCredentialRefresh = host.on?.('credentials/record-updated', refreshSpeechAndAutomation)
  const offMediaReferenceRefresh = host.on?.('credentials/reference-updated', refreshSpeechAndAutomation)

  return {
    mediaStateDir,
    mediaBindings,
    mediaSpeech,
    mountedMediaProviders,
    mediaProvidersChanged,
    mediaEnabled,
    backendMediaEnabled,
    async dispose() {
      offMediaCredentialRefresh?.()
      offMediaReferenceRefresh?.()
      releaseMediaTools?.()
      releaseMediaRoute?.()
      await mediaToolsFiber?.dispose?.()
      await mediaTtsFiber?.dispose?.()
      await mediaAsrFiber?.dispose?.()
      await mediaSpeech.dispose()
    },
  }
}
