// Only the official interactive /checkin command. `mcode exec /checkin` is a model prompt,
// and `/checkin status` would CLAIM. There is deliberately no read/verify implementation.
import { readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, isAbsolute, join } from 'node:path'
import { prepareMiniMaxProfile as prepareOwnedProfile } from './minimax-code-profile.js'

const unsubmitted = () => ({ outcome: 'failed', unsubmitted: true })
const pending = (pendingReason = 'response-unconfirmed') => ({ outcome: 'pending', pendingReason })
const TIMEOUT_MS = 75_000
const absolute = path => typeof path === 'string' && isAbsolute(path) && !/[\x00-\x1f]/u.test(path)

function hostPty() {
  const root = process.env.DSH_INSTALL_DIR
  if (!absolute(root)) return null
  // Load the optional binding from the actual Host, never from the user's working directory.
  return createRequire(join(root, 'package.json'))(join(root, 'node_modules', 'node-pty'))
}

function validProfile(p, accountId) {
  return p?.owned === true && p.region === 'cn' && p.accountId === accountId &&
    absolute(p.dataDir) && absolute(p.workspaceDir) && p.workspaceDir !== p.dataDir &&
    p.env && p.env !== process.env && absolute(p.env.HOME) && p.env.USERPROFILE === p.env.HOME &&
    p.env.MINIMAX_DATA_DIR === p.dataDir && p.env.MAVIS_DATA_DIR === p.dataDir &&
    p.env.MAVIS_REGION === 'cn' && p.env.TZ === 'Asia/Shanghai' &&
    p.cli?.version === '0.8.2' && absolute(p.cli.executable) && /^node(?:\.exe)?$/iu.test(basename(p.cli.executable)) &&
    Array.isArray(p.cli.args) && p.cli.args.length === 1 && absolute(p.cli.args[0]) && basename(p.cli.args[0]) === 'cli.js'
}

// 0.8.2 formatTuiDailyCheckinOutcome emits a headline, an optional ACTUAL streak (not the
// cycle day), and a seven-day panel. Never return raw terminal text or accept a welcome hint,
// a partial amount, a quoted/example headline, or an unrelated balance change as a receipt.
function receiptReader() {
  let headline, day, streak
  function row(raw) {
    const line = raw.trim()
    if (!line) return
    const claim = /^Checked in: Cycle day ([1-7]), \+([1-9]\d{0,15}) Credits$/u.exec(line)
    if (claim || line === 'Already checked in today.' || line === 'Daily check-in is unavailable right now.') {
      day = claim ? Number(claim[1]) : 0
      streak = undefined
      headline = claim ? { outcome: 'claimed', credit: Number(claim[2]) }
        : { outcome: line.startsWith('Already') ? 'already-claimed' : 'inactive' }
      return
    }
    if (line === "! Warning  Couldn't complete daily check-in. Check the connection, then retry /checkin." ||
        line === "! Warning  Couldn't verify MiniMax sign-in. Check the connection, then retry /checkin.") return pending()
    if (!headline) return
    const count = /^([1-7])-day streak this cycle$/u.exec(line)
    if (count && streak === undefined) { streak = Number(count[1]); return }
    const panel = /^This cycle: ([✓·](?: [✓·]){6})$/u.exec(line)
    const result = headline
    headline = undefined
    if (!panel) return
    const days = panel[1].split(' ')
    if (result.outcome === 'claimed' && (!Number.isSafeInteger(result.credit) || days[day - 1] !== '✓')) return pending()
    if (result.outcome === 'already-claimed' && !days.includes('✓')) return pending()
    return { ...result, ...(streak === undefined ? {} : { streak }) }
  }

  // Read only visible rows. PTY chunks may split UTF-8-decoded text and ANSI frames anywhere;
  // OSC titles / hyperlinks and other control strings are not terminal content. Cursor movement
  // separates rows; do not stitch unrelated screen regions into a sentence.
  let mode = 'text', line = '', clipped = false
  const endRow = () => {
    const result = row(clipped ? '\ufffd' : line)
    line = ''; clipped = false
    return result
  }
  return chunk => {
    for (const c of chunk) {
      if (mode === 'string') { if (c === '\x07' || c === '\x9c') mode = 'text'; else if (c === '\x1b') mode = 'string-esc'; continue }
      if (mode === 'string-esc') { mode = c === '\\' || c === '\x07' ? 'text' : 'string'; continue }
      if (mode === 'esc') {
        mode = c === '[' ? 'csi' : ']PX^_'.includes(c) ? 'string' : c >= ' ' && c <= '/' ? 'charset' : 'text'
        continue
      }
      if (mode === 'charset') { mode = 'text'; continue }
      if (mode === 'csi') {
        if (c >= '@' && c <= '~') {
          mode = 'text'
          if ('ABCDEFGHdfJKST'.includes(c)) { const result = endRow(); if (result) return result }
        }
        continue
      }
      if (c === '\x1b') { mode = 'esc'; continue }
      if (c === '\x9b') { mode = 'csi'; continue }
      if ('\x90\x98\x9d\x9e\x9f'.includes(c)) { mode = 'string'; continue }
      if (c === '\r' || c === '\n') { const result = endRow(); if (result) return result; continue }
      if (line.length < 512) line += c
      else clipped = true
    }
  }
}

function observeTerminal(term, signal, timeoutMs) {
  const read = receiptReader()
  let output = 0, exited = false, expiry
  const subscriptions = []
  let abort
  return new Promise(resolve => {
    abort = () => resolve(pending(output ? 'response-unconfirmed' : 'no-response'))
    expiry = setTimeout(abort, timeoutMs)
    signal.addEventListener('abort', abort, { once: true })
    // node-pty can also emit a socket error, including late in kill(). Keep an inert listener
    // on that socket after settlement so a failed optional terminal cannot crash the Host.
    term.on?.('error', () => abort?.())
    if (signal.aborted) { abort(); return }
    subscriptions.push(term.onData(chunk => {
      if (typeof chunk !== 'string' || (output += chunk.length) > 1_048_576) { resolve(pending()); return }
      const result = read(chunk)
      if (result) resolve(result)
    }))
    subscriptions.push(term.onExit(() => { exited = true; abort?.() }))
  }).finally(() => {
    clearTimeout(expiry)
    signal.removeEventListener('abort', abort)
    abort = undefined
    for (const sub of subscriptions) { try { sub.dispose() } catch {} }
    // No input is written, not even a retry, trust confirmation, login response or /exit.
    if (!exited) { try { process.platform === 'win32' ? term.kill() : term.kill('SIGKILL') } catch {} }
  })
}

export async function minimaxCodeCheckin(handle, { signal, prepareCheckinProfile = prepareOwnedProfile, loadPty = hostPty, timeoutMs = TIMEOUT_MS } = {}) {
  const lifetime = AbortSignal.any([signal, handle?.signal].filter(Boolean))
  const accountId = handle?.entry?.id
  let launched = false
  try {
    if (typeof accountId !== 'string' || !accountId.trim() || handle.entry.enabled === false ||
        lifetime.aborted || !await handle.isAccountCurrent()) return unsubmitted()
    const pty = loadPty()
    if (typeof pty?.spawn !== 'function') return unsubmitted()
    const profile = await prepareCheckinProfile(handle, { signal: lifetime })
    if (!validProfile(profile, accountId) || (await readdir(profile.workspaceDir)).length !== 0 ||
        !await handle.isAccountCurrent() || lifetime.aborted) return unsubmitted()
    // `prepareCheckinProfile` proves the on-disk CN/prod OAuth subject and the official package.
    // The regular TUI dispatches its fixed built-in before model input. No old session, shell,
    // exec fallback, default profile, raw signed HTTP request, or automatic installation.
    launched = true // native spawn failures can be ambiguous: never release the ledger after this boundary
    const term = pty.spawn(profile.cli.executable, [profile.cli.args[0], '--tui-mode', 'regular', '/checkin'], {
      cwd: profile.workspaceDir, env: { ...profile.env, TERM: 'xterm-256color' }, name: 'xterm-256color', cols: 140, rows: 40,
    })
    const result = await observeTerminal(term, lifetime, Number.isFinite(timeoutMs) ? Math.max(1, Math.min(timeoutMs, TIMEOUT_MS)) : TIMEOUT_MS)
    if (result.outcome === 'pending') return result
    // Never assign the receipt to another login if the account was removed, replaced or disabled in flight.
    const after = await prepareCheckinProfile(handle, { signal: lifetime })
    return validProfile(after, accountId) && after.dataDir === profile.dataDir && after.workspaceDir === profile.workspaceDir &&
      after.cli.executable === profile.cli.executable && after.cli.args[0] === profile.cli.args[0] &&
      await handle.isAccountCurrent() && !lifetime.aborted ? result : pending()
  } catch { return launched ? pending() : unsubmitted() }
}
