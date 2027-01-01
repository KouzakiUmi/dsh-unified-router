import { modelTokenValue } from '../sensenova-params.js'

// 官方 mcode 0.8.2 读取的国内正式版目录（可匿名）。只发布本插件已核对出站形态的型号。
const CATALOG_URL = 'https://agent.minimax.cn/mavis/api/v1/models?region=cn&buildEnv=prod'
const MAX_BYTES = 256 * 1024
// DeepSeek-Flash（DeepSeek V4.1 Flash，2026-12-13 真拉核对）：目录形状与 M4 完全一致
//（forced_on + effort_options + variants.thinking adaptive），走同一条已核对的托管路由。
// 上游 whitelist 暂缺该 id，但 models 映射与 model_order 都已列出——缺席只是灰度痕迹，
// 不是撤回声明，故 whitelist 只约束 MiniMax 自家型号（见 catalogRows）。
const approvedDefaults = new Map([['MiniMax-M3.1-Flash', 512_000], ['MiniMax-M4', 400_000], ['DeepSeek-Flash', 400_000]])
const largeWindow = 1_000_000
const declaredWindows = new Map()
// 官方 effort_options 的取值；`default` 不进档位（见下）。
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max']
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const unavailable = () => new Error('MiniMax Code 国内模型目录不可用')

function assertApproved(id) {
  if (!approvedDefaults.has(id)) throw new Error('MiniMax Code 模型不受支持')
}

// 历史已核实的默认档与 1M 只用于识别旧覆盖；实时可选档仍以本次目录为准。
// 上游撤回 1M 后保留旧值并标 contextUnavailable，不能静默退回默认档。
export function isKnownModelWindow(id, selected) {
  if (!approvedDefaults.has(id)) return false
  const declared = declaredWindows.get(id)
  return selected === approvedDefaults.get(id) || selected === largeWindow || declared?.includes(selected) === true
}

export function miniMaxModelWindow(id, selected) {
  assertApproved(id)
  if (!isKnownModelWindow(id, selected)) throw new Error('MiniMax Code 上下文档位无效')
  return selected
}

function catalogRows(snapshot) {
  if (!record(snapshot) || typeof snapshot.version !== 'string' || !snapshot.version.trim() ||
      !Number.isSafeInteger(snapshot.ttlSeconds) || snapshot.ttlSeconds <= 0 || !Array.isArray(snapshot.providers)) throw unavailable()
  const official = snapshot.providers.filter(p => p?.providerId === 'minimax')
  const config = official[0]?.config
  if (official.length !== 1 || !record(config)) throw unavailable()
  // A disabled official provider or an explicitly empty model map withdraws the previous cache.
  // Missing/malformed models on an enabled provider is a failed refresh, not proof of withdrawal.
  if (config.enabled === false) { declaredWindows.clear(); return [] }
  if (!record(config.models)) throw unavailable()
  if (config.whitelist !== undefined && (!Array.isArray(config.whitelist) || !config.whitelist.every(id => typeof id === 'string'))) throw unavailable()
  const listed = config.whitelist && new Set(config.whitelist)
  const order = Array.isArray(config.model_order) ? config.model_order : []
  const rows = []
  for (const id of new Set([...order, ...Object.keys(config.models)])) {
    if (!approvedDefaults.has(id) || !Object.hasOwn(config.models, id)) continue
    // whitelist 是 MiniMax 自家型号的发布闸；第三方型号（DeepSeek-Flash）以 models 映射
    // 的显式条目为准（enabled === false 仍是撤回）。不从别名或套餐键补齐。
    if (listed && !listed.has(id) && id.startsWith('MiniMax-')) continue
    const model = config.models[id]
    if (!record(model)) throw unavailable()
    if (model.enabled === false) continue
    const context = model.limit?.context, output = model.limit?.output
    if (!modelTokenValue(context) || !modelTokenValue(output) || output > context) throw unavailable()
    // These are admission limits, not fallback model specs. Follow the live default and only publish
    // windows still declared by the upstream; never re-add a withdrawn tier from local constants.
    const options = model.context_window_options
    if (!Array.isArray(options)) throw unavailable()
    // 上游默认值可能随版本变化；只要它仍是本次目录声明的档位就保留，不能按旧硬编码静默删模。
    const windows = options.map(value => Number.isSafeInteger(value) && value > 0 ? value
      : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : 0).filter(value => Number.isSafeInteger(value) && value > 0)
    const contextOptions = [...new Set([context, ...windows])].sort((a, b) => a - b)
    const rawHints = model.context_window_option_hints
    const contextOptionHints = Object.fromEntries(contextOptions.flatMap(tokens =>
      rawHints?.[String(tokens)] === 'higher_usage' ? [[String(tokens), 'higher_usage']] : []))
    // 官方托管路由对 forced_on 模型删掉 `thinking`、不发 effort（`FOc`）。其它模式的出站
    // 形态未核对，不发布，避免把未验证的思考方言发到网关。
    if (model.thinking_config?.mode !== 'forced_on') continue
    const label = typeof model.name === 'string' ? model.name.trim() : ''
    const name = label && label.length <= 160 && !/\p{C}/u.test(label) ? label : id
    const input = Array.isArray(model.modalities?.input) ? model.modalities.input : []
    // 思考深度：目录 `effort_options`（官方 `xXr`）。`default` 是「不发 effort、用服务端默认」，
    // 不是档位；其余按 DSH 规范名发布，出站写 `output_config.effort`（官方 `FOc`）。
    const declaredEfforts = model.thinking?.effortOptions ?? model.thinking?.effort_options ?? model.effort_options
    const efforts = Array.isArray(declaredEfforts)
      ? EFFORT_ORDER.filter(level => declaredEfforts.includes(level)) : []
    const declared = typeof model.default_effort === 'string' ? model.default_effort : ''
    // 图片按目录 modalities 声明（pi-ai 以 Anthropic image block 发出，与官方同协议）。
    rows.push({
      id, name, context, contextOptions, output, attachment: input.includes('image'), protocol: 'anthropic-messages',
      ...(Object.keys(contextOptionHints).length ? { contextOptionHints } : {}),
      ...(efforts.length ? { efforts, reasoning: true,
        ...(efforts.includes(declared) ? { defaultEffort: declared } : declared === 'default' ? { serverDefaultEffort: true } : {}) } : {}),
    })
  }
  declaredWindows.clear()
  for (const row of rows) declaredWindows.set(row.id, row.contextOptions)
  return rows
}

async function readSnapshot(response, signal) {
  if (!response?.body) throw unavailable()
  const reader = response.body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  let ended = false
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    if (response.status !== 200 || response.redirected || (response.url && response.url !== CATALOG_URL) ||
        Number(response.headers.get('content-length')) > MAX_BYTES) throw unavailable()
    const chunks = []
    let bytes = 0
    for (;;) {
      const part = await reader.read()
      signal.throwIfAborted()
      if (part.done) { ended = true; break }
      bytes += part.value.byteLength
      if (bytes > MAX_BYTES) throw unavailable()
      if (part.value.byteLength) chunks.push(part.value)
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)))
  } finally {
    signal.removeEventListener('abort', cancel)
    if (!ended) cancel()
    reader.releaseLock()
  }
}

/** Read the public model configuration, never the account's login, usage or billing endpoints. */
export async function fetchModels(handle, { signal } = {}) {
  const request = AbortSignal.any([signal, handle?.signal, AbortSignal.timeout(10_000)].filter(Boolean))
  request.throwIfAborted()
  try {
    const response = await handle.fetch(CATALOG_URL, {
      method: 'GET', headers: { Accept: 'application/json' }, credentials: 'omit', redirect: 'error', signal: request,
    })
    const snapshot = await readSnapshot(response, request)
    request.throwIfAborted()
    return catalogRows(snapshot)
  } catch {
    request.throwIfAborted()
    throw unavailable()
  }
}
