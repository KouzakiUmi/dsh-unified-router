// pi-ai 内置模型目录的**本机派生索引**（不是手抄清单）。
//
// 为什么需要它：三个按量 API 渠道（StepFun / 千帆 / 百炼）的目录端点常常只回 id，
// 上下文窗口与输出上限缺字段；上游一旦拉不到，兜底表是空的，设置页就成了「0 模型」。
// 这份索引用宿主自带的 `@earendil-works/pi-ai`（`dist/providers/data/*.json`）补齐
// 这两项与「是否支持图片输入」。
//
// 重新生成（在仓库根目录执行，需要本机 Electron 才能读 asar）：
//   $env:ELECTRON_RUN_AS_NODE = "1"
//   & "C:\Program Files\DSH NEXT\DSH NEXT.exe" scripts/gen-pi-ai-catalog.cjs > lib/pi-ai-catalog.js
//
// ⚠️ 口径（与 AGENTS.md「模型图片能力判定优先级」一致）：
// - 上游目录给了字段 → 用上游，本表不覆盖（上游是关于「这个渠道此刻提供什么」的一手证据）；
// - 上游缺字段 → 用本表补齐；
// - 本表也没有 → 记 0 / 不编造；
// - 图片能力：转售渠道按**原厂**口径，本表只作证据之一，不否定渠道上游的明确声明。
//
// 每行 = 一个真实 pi-ai endpoint 的完整规格（`id` 原厂直连 id、`name` pi-ai 显示名、
// `context` / `output` 正整数、`image` 该条是否声明图片输入）。生成脚本**不跨
// provider 逐字段取最大**，避免拼出没有任何 endpoint 真在提供的规格。
const DATA = [
  { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", context: 1000000, output: 384000, image: false },
  { id: "deepseek-v4-flash-0731", name: "DeepSeek V4 Flash 0731", context: 1000000, output: 384000, image: false },
  { id: "deepseek-v4-flash-vision-exp", name: "DeepSeek V4 Flash Vision Exp", context: 1000000, output: 384000, image: true },
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", context: 1000000, output: 384000, image: false },
  { id: "deepseek-v4-pro-0813", name: "DeepSeek V4 Pro 0813", context: 1000000, output: 384000, image: false },
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", context: 1000000, output: 384000, image: true },
  { id: "deepseek-v4.1-flash-free", name: "DeepSeek V4.1 Flash Free", context: 200000, output: 32000, image: true },
  { id: "glm-5", name: "GLM-5", context: 204800, output: 131072, image: false },
  { id: "glm-5-2", name: "GLM-5.2", context: 1048576, output: 131072, image: false },
  { id: "glm-5-turbo", name: "GLM-5-Turbo", context: 200000, output: 131072, image: false },
  { id: "glm-5.1", name: "GLM-5.1", context: 204800, output: 131072, image: false },
  { id: "glm-5.2-highspeed", name: "GLM-5.2 Highspeed", context: 1000000, output: 131072, image: false },
  { id: "glm-5.3", name: "GLM-5.3", context: 1000000, output: 131072, image: false },
  { id: "glm-5.3-flash", name: "GLM-5.3-Flash", context: 1000000, output: 131072, image: true },
  { id: "glm-5.3-highspeed", name: "GLM-5.3 Highspeed", context: 1000000, output: 131072, image: false },
  { id: "hy3", name: "Hy3", context: 256000, output: 128000, image: false },
  { id: "hy4-preview", name: "Hy4 preview", context: 1024000, output: 64000, image: false },
  { id: "kimi-k3", name: "Kimi K3", context: 1048576, output: 131072, image: true },
  { id: "mimo-v2.5", name: "MiMo-V2.5", context: 1048576, output: 131072, image: true },
  { id: "mimo-v2.5-pro", name: "MiMo V2.5 Pro", context: 1048576, output: 128000, image: false },
  { id: "mimo-v2.5-pro-ultraspeed", name: "MiMo-V2.5-Pro-UltraSpeed", context: 1048576, output: 131072, image: false },
  { id: "mimo-v2.6-flash", name: "MiMo-V2.6-Flash", context: 1048576, output: 131072, image: true },
  { id: "mimo-v2.6-flash-free", name: "MiMo-V2.6-Flash Free", context: 200000, output: 32000, image: true },
  { id: "mimo-v2.6-pro", name: "MiMo-V2.6-Pro", context: 1048576, output: 131072, image: true },
  { id: "mimo-v2.6-pro-ultraspeed", name: "MiMo-V2.6-Pro-UltraSpeed", context: 1048576, output: 131072, image: true },
  { id: "MiniMax-M3", name: "MiniMax-M3", context: 1000000, output: 512000, image: true },
  { id: "qwen-3.8-27b", name: "Qwen3.8 27B", context: 131072, output: 40960, image: true },
  { id: "qwen3.5-plus", name: "Qwen3.5 Plus", context: 262144, output: 65536, image: true },
  { id: "qwen3.6-flash", name: "Qwen3.6 Flash", context: 1000000, output: 65536, image: true },
  { id: "qwen3.6-plus", name: "Qwen3.6 Plus", context: 1000000, output: 65536, image: true },
  { id: "qwen3.7-max", name: "Qwen3.7 Max", context: 1000000, output: 131072, image: false },
  { id: "qwen3.7-plus", name: "Qwen3.7 Plus", context: 1000000, output: 65536, image: true },
  { id: "qwen3.8-flash", name: "Qwen3.8 Flash", context: 1000000, output: 131072, image: true },
  { id: "qwen3.8-max", name: "Qwen3.8 Max", context: 1000000, output: 131072, image: true },
  { id: "step-3.5-flash", name: "StepFun: Step 3.5 Flash", context: 262144, output: 65536, image: false },
  { id: "step-3.7-flash", name: "StepFun: Step 3.7 Flash", context: 256000, output: 230400, image: true },
  { id: "step-5-preview", name: "StepFun: Step 5 Preview", context: 1000000, output: 64000, image: true },
  { id: "step-5-preview-free", name: "Step 5 Preview Free", context: 1000000, output: 65536, image: true },
]

const normalize = id => String(id).toLowerCase().replace(/[^a-z0-9]/g, '')

const indexByNormalizedId = new Map(DATA.map(row => [normalize(row.id), row]))

/**
 * 用 pi-ai 内置目录核对一条上游目录行。
 *
 * **只补上游缺的字段，不覆盖上游给的值**：上游目录是关于「这个渠道此刻提供什么」
 * 的一手证据；pi-ai 是原厂口径的参考值，两者冲突时以上游为准。
 *
 * ⚠️ `attachment` 只在上游**明确缺席**（`undefined` / `null`）时才补 `true`，
 * 绝不把 `false` 改成 `true`，也绝不反向覆盖：调用方为了走统一形状常把「上游没说」
 * 写成 `false`，那种行视为**已声明不支持**，本函数不动它 —— 免得把原厂口径
 * 强加给转售渠道（云知声、百炼这类），那正是 AGENTS.md 里「渠道差异不互相否定」的
 * 那条。上游要表达「没说」就别写这个键。
 *
 * @param {object} row - 上游目录行（`{id, name?, context?, output?, attachment?}`）。
 * @returns {object} 补齐后的新行；pi-ai 无对应条目时原样返回。
 */
export function withPiAiModelSpec(row) {
  if (!row || typeof row.id !== 'string' || !row.id) return row
  const known = indexByNormalizedId.get(normalize(row.id))
  if (!known) return row
  const context = row.context > 0 ? row.context : known.context
  const output = row.output > 0 ? row.output : known.output
  const attachmentUnknown = row.attachment === undefined || row.attachment === null
  return {
    ...row,
    ...(context !== row.context ? { context } : {}),
    ...(output !== row.output ? { output } : {}),
    ...(attachmentUnknown && known.image ? { attachment: true } : {}),
  }
}

/** pi-ai 索引的全部行（测试与调试用；调用方不得修改）。 */
export const PI_AI_MODEL_ROWS = DATA
