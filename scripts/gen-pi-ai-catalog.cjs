// 从本机宿主自带的 `@earendil-works/pi-ai` 生成 `lib/pi-ai-catalog.js` 里的 `DATA` 表。
//
// 用法（Windows，仓库根目录）：
//   $env:ELECTRON_RUN_AS_NODE = "1"
//   & "C:\Program Files\DSH NEXT\DSH NEXT.exe" scripts/gen-pi-ai-catalog.cjs
// 输出是完整的 `lib/pi-ai-catalog.js` 源码（含文件头注释），直接覆盖该文件即可。
//
// 为什么必须脚本生成而不是手抄：手抄的表会随 pi-ai 升级静默过期，而「过期」的
// 表现是模型规格悄悄错（上下文窗口写小、图片能力判反），这是最难发现的一类缺陷。
//
// ⚠️ 口径（与 docs/IMPLEMENTATION-NOTES.md「模型图片能力判定优先级」一致）：
// - **一条 pi-ai 条目 = 一个真实 endpoint 的完整规格**，绝不逐字段跨 provider
//   取最大值：那样会拼出没有任何 endpoint 真在提供的组合（实测 `step-3.7-flash`
//   在 openrouter 是 256000/230400、huggingface 是 262144/256000、vercel 是
//   256000/256000 —— 逐字段取最大得到的 262144/256000 只存在于 huggingface，
//   而上下文与输出会被写成两个不同 endpoint 的值）。
// - 同一 id 被多个 provider 收录时，取**条目数最多**的那个 provider 的那一条
//   （出现越广，越可能是原厂口径）；票数相同取上下文窗口更大的那条。
// - 图片能力沿用该条自身的 `input`，不跨条目投票。
//
// asar 是归档，普通 fs 读不进去，所以用宿主自己的 Electron 以 Node 模式跑本脚本
// （Electron 的 fs 能直接读 asar 内路径）。
'use strict'

const fs = require('node:fs')
const path = require('node:path')

const ASAR = process.env.PI_AI_ASAR
  || 'C:\\Program Files\\DSH NEXT\\resources\\app.asar'
const DATA_DIR = 'node_modules/@earendil-works/pi-ai/dist/providers/data'

// 只收「中国大陆厂商原厂模型」的 id 族。
const FAMILIES = [
  /^deepseek-v4/i,
  /^glm-5/i,
  /^hy[34]/i,
  /^kimi-k3$/i,
  /^minimax-m3$/i,
  /^mimo-v2/i,
  /^qwen-?3/i,
  /^step-[35]/i,
]

// 原厂 id 在 pi-ai 里只以「聚合商前缀」形态出现的那些（`stepfun/step-3.5-flash`
// 只在 openrouter.json、huggingface 用 `stepfun-ai/` 前缀）。显式给出
// 「pi-ai 条目 id → 原厂直连 id」并记下证据文件，便于日后 pi-ai 收录直连条目时删行。
const ALIASES = [
  { from: 'stepfun/step-3.5-flash', to: 'step-3.5-flash', evidence: 'openrouter.json' },
  { from: 'stepfun/step-3.7-flash', to: 'step-3.7-flash', evidence: 'openrouter.json' },
  { from: 'stepfun/step-5-preview', to: 'step-5-preview', evidence: 'openrouter.json' },
]

const normalize = id => String(id).toLowerCase().replace(/[^a-z0-9]/g, '')

function collect() {
  const dir = path.posix.join(ASAR, DATA_DIR)
  const files = fs.readdirSync(dir).filter(name => name.endsWith('.json') && name !== '.manifest.json')
  // canonical id → 候选条目列表（每条都带来源文件，保持「一条 = 一个 endpoint」）
  const candidates = new Map()
  for (const file of files) {
    const doc = JSON.parse(fs.readFileSync(path.posix.join(dir, file), 'utf8'))
    for (const api of Object.keys(doc)) {
      const entries = doc[api]
      if (!entries || typeof entries !== 'object') continue
      for (const key of Object.keys(entries)) {
        const row = entries[key]
        if (!row || typeof row !== 'object') continue
        const rawId = typeof row.id === 'string' && row.id ? row.id : key.replace(/^chat:/, '')
        const alias = ALIASES.find(entry => entry.from === rawId)
        // 别名只认它自己声明的证据文件，免得拿别处的同名行冒充。
        if (alias && alias.evidence !== file) continue
        const id = alias ? alias.to : rawId
        if (!FAMILIES.some(pattern => pattern.test(id))) continue
        if (row.type !== undefined && row.type !== 'chat') continue
        const context = Number.isSafeInteger(row.contextWindow) && row.contextWindow > 0 ? row.contextWindow : 0
        const output = Number.isSafeInteger(row.maxTokens) && row.maxTokens > 0 ? row.maxTokens : 0
        if (context <= 0 && output <= 0) continue
        const image = Array.isArray(row.input) && row.input.includes('image')
        const list = candidates.get(normalize(id)) ?? []
        list.push({ id, name: typeof row.name === 'string' ? row.name : '', context, output, image, file })
        candidates.set(normalize(id), list)
      }
    }
  }
  const rows = []
  for (const list of candidates.values()) {
    // 票数：同一文件同一 id 只算一票（多 API 收录不算更广）
    const votes = new Map()
    for (const row of list) votes.set(row.file, (votes.get(row.file) ?? 0) + 1)
    const best = [...list].sort((a, b) =>
      (votes.get(b.file) ?? 0) - (votes.get(a.file) ?? 0)
      || b.context - a.context
      || a.file.localeCompare(b.file))[0]
    rows.push({ id: best.id, name: best.name, context: best.context, output: best.output, image: best.image })
  }
  return rows.sort((a, b) => a.id.localeCompare(b.id))
}

const HEADER = `// pi-ai 内置模型目录的**本机派生索引**（不是手抄清单）。
//
// 为什么需要它：三个按量 API 渠道（StepFun / 千帆 / 百炼）的目录端点常常只回 id，
// 上下文窗口与输出上限缺字段；上游一旦拉不到，兜底表是空的，设置页就成了「0 模型」。
// 这份索引用宿主自带的 \`@earendil-works/pi-ai\`（\`dist/providers/data/*.json\`）补齐
// 这两项与「是否支持图片输入」。
//
// 重新生成（在仓库根目录执行，需要本机 Electron 才能读 asar）：
//   \$env:ELECTRON_RUN_AS_NODE = "1"
//   & "C:\\Program Files\\DSH NEXT\\DSH NEXT.exe" scripts/gen-pi-ai-catalog.cjs > lib/pi-ai-catalog.js
//
// ⚠️ 口径（与 docs/IMPLEMENTATION-NOTES.md「模型图片能力判定优先级」一致）：
// - 上游目录给了字段 → 用上游，本表不覆盖（上游是关于「这个渠道此刻提供什么」的一手证据）；
// - 上游缺字段 → 用本表补齐；
// - 本表也没有 → 记 0 / 不编造；
// - 图片能力：转售渠道按**原厂**口径，本表只作证据之一，不否定渠道上游的明确声明。
//
// 每行 = 一个真实 pi-ai endpoint 的完整规格（\`id\` 原厂直连 id、\`name\` pi-ai 显示名、
// \`context\` / \`output\` 正整数、\`image\` 该条是否声明图片输入）。生成脚本**不跨
// provider 逐字段取最大**，避免拼出没有任何 endpoint 真在提供的规格。
const DATA = [
`

const FOOTER = `]

const normalize = id => String(id).toLowerCase().replace(/[^a-z0-9]/g, '')

const indexByNormalizedId = new Map(DATA.map(row => [normalize(row.id), row]))

/**
 * 用 pi-ai 内置目录核对一条上游目录行。
 *
 * **只补上游缺的字段，不覆盖上游给的值**：上游目录是关于「这个渠道此刻提供什么」
 * 的一手证据；pi-ai 是原厂口径的参考值，两者冲突时以上游为准。
 *
 * ⚠️ \`attachment\` 只在上游**明确缺席**（\`undefined\` / \`null\`）时才补 \`true\`，
 * 绝不把 \`false\` 改成 \`true\`，也绝不反向覆盖：调用方为了走统一形状常把「上游没说」
 * 写成 \`false\`，那种行视为**已声明不支持**，本函数不动它 —— 免得把原厂口径
 * 强加给转售渠道（云知声、百炼这类），那正是 docs/IMPLEMENTATION-NOTES.md 里「渠道差异不互相否定」的
 * 那条。上游要表达「没说」就别写这个键。
 *
 * @param {object} row - 上游目录行（\`{id, name?, context?, output?, attachment?}\`）。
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
`

function main() {
  const rows = collect()
  const body = rows.map(row => `  { id: ${JSON.stringify(row.id)}, name: ${JSON.stringify(row.name)}, `
    + `context: ${row.context}, output: ${row.output}, image: ${row.image} },`).join('\n')
  process.stdout.write(HEADER + body + '\n' + FOOTER)
}

main()
