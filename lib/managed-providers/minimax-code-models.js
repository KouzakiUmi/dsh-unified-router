import { modelTokenValue } from '../sensenova-params.js'

// mcode 0.8.2 reads this CN/prod snapshot with optional authentication and can retry it anonymously.
// `mcode provider list --json` also includes local BYOK providers; it is not the official Code catalog.
const CATALOG_URL = 'https://agent.minimax.cn/mavis/api/v1/models?region=cn&buildEnv=prod'
const MAX_BYTES = 256 * 1024
const approvedDefaults = new Map([['MiniMax-M3.1-Flash', 512_000], ['MiniMax-M4', 400_000]])
const largeWindow = 1_000_000
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const unavailable = () => new Error('MiniMax Code 国内模型目录不可用')

// DSH stores the exact bare key. Only mcode's model selector includes the provider prefix.
export function miniMaxModelSelector(id) {
  if (!approvedDefaults.has(id)) throw new Error('MiniMax Code 模型不受支持')
  return `minimax/${id}`
}

// This is a ceiling, not evidence that the live account still supports a particular tier.
export function isKnownModelWindow(id, selected) {
  return approvedDefaults.has(id) && (selected === approvedDefaults.get(id) || selected === largeWindow)
}

export function miniMaxModelWindow(id, selected) {
  miniMaxModelSelector(id)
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
  if (config.enabled === false) return []
  if (!record(config.models)) throw unavailable()
  if (config.whitelist !== undefined && (!Array.isArray(config.whitelist) || !config.whitelist.every(id => typeof id === 'string'))) throw unavailable()
  const listed = config.whitelist && new Set(config.whitelist)
  const order = Array.isArray(config.model_order) ? config.model_order : []
  const rows = []
  for (const id of new Set([...order, ...Object.keys(config.models)])) {
    if (!approvedDefaults.has(id) || !Object.hasOwn(config.models, id) || (listed && !listed.has(id))) continue
    const model = config.models[id]
    if (!record(model)) throw unavailable()
    if (model.enabled === false) continue
    const context = model.limit?.context, output = model.limit?.output
    if (!modelTokenValue(context) || !modelTokenValue(output) || output > context) throw unavailable()
    // These are admission limits, not fallback model specs. A new default (especially the higher-usage
    // 1M tier) is not silently selected. Never add that tier after it disappears from the live options.
    const options = model.context_window_options
    if (context !== approvedDefaults.get(id) || !Array.isArray(options) || !options.includes(context)) continue
    const contextOptions = [context, largeWindow].filter(n => options.includes(n))
    const label = typeof model.name === 'string' ? model.name.trim() : ''
    const name = label && label.length <= 160 && !/\p{C}/u.test(label) ? label : id
    // This bridge is text-only. Do not advertise the official client's image/tools, private settings,
    // effort variants, special rates, or a guarantee that this account can pay with check-in credits.
    rows.push({ id, name, context, contextOptions, output, attachment: false })
  }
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
