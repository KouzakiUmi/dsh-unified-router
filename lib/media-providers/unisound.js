// 云知声的媒体 provider entry：只服务宿主的「朗读」与「语音输入」（设计 §12），由管理器经
// `spec.media = { module, register }` 调用本模块的 `createMediaProvider`。
//
// 云知声的音频能力（ASR / TTS / 克隆 / OCR 等）已经由旧六工具实现（`lib/unisound-tools.js`）。
// 这里不另写协议：宿主朗读复用同一段合成流程（以 pcm 输出），宿主语音输入复用同一段转写流程。
// 所以 entry 只有 `modalities.audio` 与 `speech`，没有通用 `audio` 分支 —— `audio_generate` /
// `audio_transcribe` 两个通用工具不会把云知声列为候选，避免同一份能力出现两个付费入口。
//
// 宿主语音的开关是两重的（设计 §12.3）：语音能力的全局硬闸 × 渠道许可，并且旧工具开关已打开。
// 该组合写在渠道自己的 provider 声明里（`createUnisoundSpeechProvider`），共享层不判断渠道名。
// 闸关闭时不向云端发任何请求。
//
// 云知声没有可分流的媒体目录：音色经现有 `listVoices` 查询（只在授权有效时；查询失败可在后续
// roster 刷新时重试，不会永久为空），模型是固定的 u2-tts / u2-asr。
import { createUnisoundSpeechProvider } from '../unisound-tools.js'

/**
 * @param {{ resolveContexts: Function, isEnabled: Function, isToolsEnabled?: Function, fetchImpl?: Function,
 *   outputDir?: string, allowedInputDirs?: string[], attachments?: object }} options 管理器注入。
 * @returns {Promise<object>} 设计 §6.2 的 entry（`modalities.audio` + `speech`）。
 */
export function createMediaProvider(options) {
  return createUnisoundSpeechProvider(options)
}
