// 云知声的媒体 provider entry：服务宿主的「朗读 / 语音输入」（设计 §12）以及通用
// audio_generate / audio_transcribe 工具。云知声的 TTS / ASR 不再注册独立工具，而是作为
// 媒体模型 `unisound/u2-tts`、`unisound/u2-asr` 进入统一工具；渠道是调用参数（model 前缀）。
//
// 复用 `lib/unisound-tools.js` 的同一套合成/转写工作流，不另写协议。
//
// 开关是两重的（设计 §12.3）：语音能力的全局硬闸 × 渠道许可，并且渠道工具开关已打开。
// 该组合写在渠道自己的 provider 声明里（`createUnisoundSpeechProvider`），共享层不判断渠道名。
// 闸关闭时不向云端发任何请求。
import { createUnisoundAudioBridge, createUnisoundSpeechProvider } from '../unisound-tools.js'

/**
 * @param {{ resolveContexts: Function, isEnabled: Function, isToolsEnabled?: Function, fetchImpl?: Function,
 *   outputDir?: string, allowedInputDirs?: string[], attachments?: object }} options 管理器注入。
 * @returns {Promise<object>} 设计 §6.2 的 entry（`modalities.audio` + `audio.tts/asr` + `speech`）。
 */
export async function createMediaProvider(options) {
  const speech = await createUnisoundSpeechProvider(options)
  return Object.freeze({ ...speech, audio: createUnisoundAudioBridge(options) })
}
