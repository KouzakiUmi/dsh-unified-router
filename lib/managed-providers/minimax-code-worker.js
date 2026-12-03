// Private single-use protocol. fd 3 is the only output the Host reads. This entry point never
// runs the CLI, an Agent/Turn, or a tool. Only the fixed pure-model adapter is imported below.
import { Socket } from 'node:net'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { miniMaxModelWindow } from './minimax-code-models.js'

export const MODEL_INPUT_BYTES = 32 * 1024 * 1024
export const MODEL_OUTPUT_BYTES = 32 * 1024 * 1024
export const MODEL_EVENT_BYTES = 4 * 1024 * 1024
export const MODEL_FAILURES = Object.freeze(['SETUP', 'AUTH', 'MODEL', 'QUOTA', 'LIMIT', 'FAILED'])
const invalid = () => new Error('Invalid MiniMax Code worker protocol')
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const keys = (value, allowed) => object(value) && Object.keys(value).every(key => allowed.includes(key))
const absolute = value => typeof value === 'string' && isAbsolute(value) && !/[\x00-\x1f]/u.test(value)

export function modelPayload(value) {
  if (!keys(value, ['modelId', 'contextWindow', 'maxTokens', 'context']) || !object(value.context) ||
      !Number.isSafeInteger(value.maxTokens) || value.maxTokens <= 0 || value.maxTokens > value.contextWindow) throw invalid()
  const { modelId, contextWindow, maxTokens, context } = value
  if (!Number.isSafeInteger(contextWindow) || miniMaxModelWindow(modelId, contextWindow) !== contextWindow) throw invalid()
  return { modelId, contextWindow, maxTokens, context }
}

export function modelEvent(event) {
  if (event?.type === 'text' || event?.type === 'thinking') {
    if (keys(event, ['type', 'delta']) && typeof event.delta === 'string') return { type: event.type, delta: event.delta }
  } else if (event?.type === 'tool') {
    const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\s\p{C}]/u.test(value)
    if (keys(event, ['type', 'id', 'name', 'arguments']) && identifier(event.id) && identifier(event.name) && object(event.arguments)) {
      return { type: 'tool', id: event.id, name: event.name, arguments: event.arguments }
    }
  } else if (event?.type === 'done' && keys(event, ['type', 'reason', 'usage']) && ['stop', 'length', 'toolUse'].includes(event.reason)) {
    const done = { type: 'done', reason: event.reason }
    if (event.usage === undefined) return done // The upstream did not report usage; not the same as 0.
    const fields = ['input', 'output', 'cacheRead', 'cacheWrite']
    if (keys(event.usage, fields) && fields.every(k => Number.isSafeInteger(event.usage[k]) && event.usage[k] >= 0)) {
      return { ...done, usage: Object.fromEntries(fields.map(k => [k, event.usage[k]])) }
    }
  }
  throw invalid()
}

// Count bytes before decoding and keep at most one incomplete record. Never put input or output in
// a parse exception used by the Host. Chunk boundaries may split either a UTF-8 character or a line.
export async function * modelLines(stream, lineLimit, totalLimit) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let parts = [], size = 0, total = 0
  for await (const chunk of stream) {
    if (!Buffer.isBuffer(chunk) || (total += chunk.length) > totalLimit) throw invalid()
    for (let pos = 0; pos < chunk.length;) {
      const end = chunk.indexOf(10, pos), part = chunk.subarray(pos, end < 0 ? chunk.length : end)
      if ((size += part.length) > lineLimit) throw invalid()
      if (part.length) parts.push(part)
      if (end === -1) break
      if (!size) throw invalid()
      const bytes = parts.length === 1 ? parts[0] : Buffer.concat(parts, size)
      parts = []; size = 0; pos = end + 1
      yield JSON.parse(decoder.decode(bytes))
    }
  }
  if (size) throw invalid() // Truncated final record.
}

export function modelLine(value, limit) {
  const line = JSON.stringify(value) + '\n'
  if (Buffer.byteLength(line) > limit) throw invalid()
  return line
}

function writePacket(pipe, value) {
  const line = modelLine(value, MODEL_EVENT_BYTES)
  return new Promise((ok, fail) => pipe.write(line, error => error ? fail(invalid()) : ok()))
}

function initRequest(msg) {
  if (msg?.type !== 'init' || !keys(msg, ['type', 'cliEntry', 'dataDir', 'workspaceDir', 'payload']) ||
      !absolute(msg.cliEntry) || !absolute(msg.dataDir) || !absolute(msg.workspaceDir) ||
      resolve(msg.workspaceDir) !== resolve(process.cwd()) || msg.dataDir !== process.env.MINIMAX_DATA_DIR ||
      msg.dataDir !== process.env.MAVIS_DATA_DIR || process.env.MAVIS_REGION !== 'cn') throw invalid()
  return { cliEntry: msg.cliEntry, dataDir: msg.dataDir, workspaceDir: msg.workspaceDir, ...modelPayload(msg.payload) }
}

/** The runner injection is local to the importing process (offline tests); no wire-selectable module. */
export async function runMiniMaxWorker({ input, output, runModel, onDisconnect }) {
  const abort = new AbortController()
  const lines = modelLines(input, MODEL_INPUT_BYTES, MODEL_INPUT_BYTES + 64)
  let phase = 'init', acceptGo, rejectGo, done = false, finishing = false
  const stop = () => {
    if (abort.signal.aborted) return
    abort.abort(); rejectGo?.(invalid())
    if (!finishing) onDisconnect?.()
  }
  input.on('error', stop); output.on('error', stop)
  try {
    const init = initRequest((await lines.next()).value)
    phase = 'preparing'
    // Keep stdin OPEN even after go: loss of the parent also aborts a model request in flight.
    const controls = (async () => {
      for (;;) {
        const { value, done: ended } = await lines.next()
        if (finishing) return
        if (ended) { stop(); return }
        if (phase !== 'ready' || value?.type !== 'go' || !keys(value, ['type'])) throw invalid()
        phase = 'running'; acceptGo(true) // Explicit positive consent; undefined must not authorize the runtime.
      }
    })().catch(stop)
    const authorize = () => {
      if (phase !== 'preparing' || abort.signal.aborted) { stop(); throw invalid() }
      phase = 'ready'
      const go = new Promise((ok, fail) => { acceptGo = ok; rejectGo = fail })
      void writePacket(output, { type: 'ready' }).catch(stop)
      return go
    }
    const onEvent = event => {
      try {
        if (phase !== 'running' || done || abort.signal.aborted) throw invalid()
        const projected = modelEvent(event)
        done = projected.type === 'done'
        return writePacket(output, projected)
      } catch { stop(); throw invalid() }
    }
    try { await runModel({ ...init, authorize, onEvent, signal: abort.signal }) } catch (error) {
      // Only a fixed, known code from our model adapter is meaningful. No status/body, stack, URL,
      // stderr, auth error description or private conversation text may cross this boundary.
      const code = MODEL_FAILURES.find(key => error?.code === `MINIMAX_RUNTIME_${key}`) ?? 'FAILED'
      if (!abort.signal.aborted) await writePacket(output, { type: 'failed', code })
      throw invalid()
    }
    if (!done || abort.signal.aborted) throw invalid()
    finishing = true
    input.destroy()
    await controls
  } finally {
    finishing = true; stop(); input.destroy()
    // Keep the pipe error handlers through actual close (including a late EPIPE).
  }
}

async function main() {
  const output = new Socket({ fd: 3, readable: false, writable: true })
  output.on('error', () => process.exit(1))
  try {
    let runMiniMaxModel
    try { ({ runMiniMaxModel } = await import('./minimax-code-runtime.js')) } catch { /* Installation failure, not an upstream rejection. */ }
    if (typeof runMiniMaxModel !== 'function') { await writePacket(output, { type: 'failed', code: 'SETUP' }); return 1 }
    // A dead Host cannot kill its worker. Abort first, then exit even if upstream ignores abort.
    await runMiniMaxWorker({ input: process.stdin, output, runModel: runMiniMaxModel, onDisconnect: () => process.exit(1) })
    return 0
  } catch { return 1 } finally { await new Promise(ok => output.end(ok)) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // The pinned package may retain timers. Our single-use worker has already flushed its final frame.
  main().then(code => process.exit(code), () => process.exit(1))
}
