import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { minimaxCodeSpec as spec } from '../lib/managed-providers/minimax-code.js'
import { minimaxCodeCheckin } from '../lib/managed-providers/minimax-code-checkin.js'
import {
  MINIMAX_CODE_SETUP_NOTICE, allocateMiniMaxProfile, prepareMiniMaxProfile as prepareCheckinProfile, readMiniMaxIdentity,
  releaseMiniMaxProfile, resolveMiniMaxCli, sanitizeMiniMaxProfile,
} from '../lib/managed-providers/minimax-code-profile.js'

// No real CLI, browser, token endpoint or user profile is touched. All files below belong to this test.
const sha = input => createHash('sha256').update(input)
const code = 'ABCD-EFGH'
const verify = `https://account.minimax.cn/device?user_code=${code}&client_surface=tui&download_source=mcode-internal`
const generic = 'https://account.minimax.cn/device?client_surface=tui&download_source=mcode-internal'
const frame = (url, value = code) => `Open: ${url}\r\nCode: ${value}\r\nWaiting for authorization…\r\n`
const rejected = /MiniMax Code 专用账号资料不可用/u
const grant = 'synthetic-token-never-published'

async function scratch(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'minimax-code-test-')))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  return root
}

async function authFiles(dataDir, { id = 'fixture-user', state = {}, row = {} } = {}) {
  const auth = join(dataDir, 'auth'), store = join(auth, 'prod', 'cn', 'mcode-public')
  await mkdir(store, { recursive: true, mode: 0o700 })
  const shared = { generation: 3, scopes: ['agent.default'], clientId: 'mcode-public', audience: 'agent-backend' }
  const key = `com.minimax.mcode.oauth.prod.cn\0${sha(`${auth}\0mcode-public`).digest('base64url')}`
  await writeFile(join(store, 'auth-state.json'), JSON.stringify({ ...shared, schemaVersion: 2, region: 'cn', buildEnv: 'prod', status: 'authenticated', storeKind: 'file', ...state }), { mode: 0o600 })
  await writeFile(join(store, 'auth.json'), JSON.stringify({ schemaVersion: 1, records: { [key]: {
    ...shared, schemaVersion: 1, subject: id, tokenType: 'Bearer', expiresAtMs: 1_900_000_000_000,
    accessToken: grant, refreshToken: grant, ...row,
  } } }), { mode: 0o600 })
}

function fakeCli(root) {
  return { executable: process.execPath, args: [join(root, 'fixtures', '@minimax-ai', 'code', 'cli.js')], version: '0.8.2' }
}

function fakeChild() {
  const child = new EventEmitter()
  child.stderr = new PassThrough()
  child.kill = () => { queueMicrotask(() => child.emit('close', null, 'SIGKILL')); return true }
  return child
}

async function login(root, { id = 'fixture-user', lines = frame(verify), noAuth = false, exit = 0, ...opts } = {}) {
  const cli = fakeCli(root), opened = [], notified = []
  let launch
  const result = await spec.loginWithBrowser({ stateDir: root, resolveCli: async () => cli,
    openBrowser: url => opened.push(url), onUrl: (...args) => notified.push(args),
    spawnCli(executable, args, options) {
      launch = { executable, args, options }
      const child = fakeChild()
      queueMicrotask(async () => {
        try {
          // Ensure both the event labels and the CRLF terminators are allowed to split between writes.
          if (!noAuth) await authFiles(options.env.MINIMAX_DATA_DIR, { id })
          for (let i = 0; i < lines.length; i += 3) child.stderr.write(lines.slice(i, i + 3))
          child.emit('close', exit)
        } catch (e) { child.emit('error', e); child.emit('close', -1) }
      })
      return child
    }, ...opts })
  return { result, launch, opened, notified }
}

test('official CN browser flow returns only an account binding and uses one private profile per login', async t => {
  const root = await scratch(t)
  const a = await login(root), b = await login(root), c = await login(root, { id: 'other' })
  assert.deepEqual(a.opened, [verify]); assert.deepEqual(a.notified, [[verify]])
  assert.deepEqual(a.launch.args, [...fakeCli(root).args, 'login', '--region', 'cn', '--no-browser'])
  assert.equal(a.launch.executable, process.execPath)
  assert.equal(a.launch.options.shell, false)
  assert.deepEqual(a.launch.options.stdio, ['ignore', 'ignore', 'pipe'])
  const ref = a.result.credential, env = a.launch.options.env
  assert.equal(ref.uid, a.result.uid); assert.match(ref.uid, /^mc-[a-f0-9]{32}$/u)
  assert.deepEqual(Object.keys(ref).sort(), ['binding', 'profileId', 'region', 'uid', 'version'])
  assert.equal(a.result.uid, b.result.uid); assert.notEqual(a.result.uid, c.result.uid)
  assert.notEqual(ref.profileId, b.result.credential.profileId); assert.notEqual(ref.binding, b.result.credential.binding)
  assert.equal(spec.credentialResourceKey(ref), ref.profileId)
  assert.doesNotMatch(JSON.stringify(a.result), /fixture-user|synthetic-token|user_code|\\|\/tmp\//u)
  const home = join(root, 'minimax-code-profiles', ref.profileId)
  assert.equal(env.MAVIS_REGION, 'cn'); assert.equal(env.USERPROFILE, env.HOME)
  assert.equal(env.MINIMAX_DATA_DIR, join(home, 'data')); assert.equal(env.MAVIS_DATA_DIR, env.MINIMAX_DATA_DIR)
  assert.equal(a.launch.options.cwd, join(home, 'workspace')); assert.equal(env.HOME, join(home, 'user'))
  assert.equal(env.TEMP, join(home, 'tmp'))
  for (const key of ['MINIMAX_API_KEY', 'ANTHROPIC_API_KEY', 'NODE_OPTIONS', 'NODE_PATH', 'HTTP_PROXY', 'DSH_INSTALL_DIR', 'MCODE_OAUTH_TOKEN_ENDPOINT']) assert.equal(env[key], undefined)
  assert.equal(await readFile(join(home, '.router-owner'), 'utf8'), sha(ref.binding).digest('hex'))
  if (process.getuid) assert.equal((await lstat(home)).mode & 0o777, 0o700)
  await spec.releaseCredential(ref, { stateDir: root }); await assert.rejects(lstat(home), { code: 'ENOENT' })
  assert.ok((await lstat(dirname(b.launch.options.env.MINIMAX_DATA_DIR))).isDirectory())
})

test('credentials admit only a strict CN binding, not tokens, arrays, arbitrary paths, or another owner', async t => {
  const root = await scratch(t), { result, launch } = await login(root), ref = result.credential
  for (const input of [null, [], 'open-platform-key', { apiKey: 'x' }, { ...ref, uid: [ref.uid] }, { ...ref, binding: [ref.binding] },
    { ...ref, profileId: [ref.profileId] }, { ...ref, region: 'en' }, { ...ref, profileId: '..' }, { ...ref, version: 2 }]) {
    assert.equal(sanitizeMiniMaxProfile(input), null); assert.equal(spec.credentialResourceKey(input), undefined)
  }
  assert.deepEqual(sanitizeMiniMaxProfile({ ...ref, accessToken: grant, path: root }), ref)
  for (const bad of [{ ...ref, binding: 'f'.repeat(64) }, { ...ref, profileId: '../' }, { ...ref, profileId: [ref.profileId] }]) {
    await releaseMiniMaxProfile(bad, { stateDir: root })
    assert.ok((await lstat(launch.options.env.MINIMAX_DATA_DIR)).isDirectory())
  }
  assert.deepEqual(spec.authMethods, ['browser']); assert.equal(spec.loginWithCredential, undefined); assert.equal(spec.importLocal, undefined)
  assert.equal(spec.checkin, minimaxCodeCheckin); assert.equal(spec.checkinStatus, undefined)
  assert.deepEqual(spec.fallbackModels, []); assert.equal(typeof spec.fetchModels, 'function'); assert.equal(typeof spec.createTransport, 'function')
  assert.equal(spec.retryRateLimited, false); assert.equal(spec.retryModelCall, false); assert.equal(spec.fetchUsage, undefined)
})

test('official opaque desktop grants remain bound across refresh, not across login epochs', async t => {
  const root = await scratch(t), epoch = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const update = (generation, loginEpoch, extra = {}) => authFiles(root, { state: { generation }, row: { generation, subject: undefined, loginEpoch, ...extra } })
  await update(3, epoch)
  const id = await readMiniMaxIdentity(root)
  assert.match(id, /^mc-[a-f0-9]{32}$/u)
  await update(3, epoch, { subject: 'mcode-oauth-login-epoch', accountId: epoch })
  assert.notEqual(await readMiniMaxIdentity(root), id, '登录世代标识与旧身份哈希不共享命名空间')
  await update(4, epoch, { accessToken: 'rotated-access', refreshToken: 'rotated-refresh' })
  assert.equal(await readMiniMaxIdentity(root), id)
  await update(5, 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee'); assert.notEqual(await readMiniMaxIdentity(root), id)
  for (const bad of [undefined, 'not-a-login-epoch', 7, [epoch]]) {
    await update(6, bad); await assert.rejects(readMiniMaxIdentity(root), rejected)
  }
})

test('generic official verification page and user code stay separate; completed links never duplicate the code', async t => {
  const root = await scratch(t)
  for (const value of [code, '7', 'A'.repeat(128)]) {
    const attempt = await login(root, { lines: frame(generic, value) })
    assert.deepEqual(attempt.opened, [generic]); assert.deepEqual(attempt.notified, [[generic, value]])
    assert.deepEqual(Object.keys(attempt.result).sort(), ['credential', 'name', 'uid'])
  }
  const pathBound = `https://account.minimax.cn/device/${code}?client_surface=tui`
  for (const url of [verify, pathBound, generic + `&userCode=${code}`]) {
    const attempt = await login(root, { lines: frame(url) })
    assert.deepEqual(attempt.opened, [url]); assert.deepEqual(attempt.notified, [[url]])
  }
})

test('unsafe, ambiguous, truncated and mismatched browser grants are never exposed; unsuccessful logins are cleaned up', async t => {
  const root = await scratch(t), opened = [], notified = []
  for (const url of [verify.replace('account.minimax.cn', 'account.minimax.io'), verify.replace('https:', 'http:'),
    verify.replace('account.minimax.cn', 'account.minimax.cn.invalid'), verify.replace('account.minimax.cn', 'name:pass@account.minimax.cn'),
    `${verify}&accessToken=${grant}`, `${generic}&device_code=${grant}`, `${verify}&redirect_uri=https://example.invalid`, `${verify}#bad`,
    `${generic}&user_code=`, `${generic}&user_code=OTHER&match=${code}`, `${verify}&userCode=OTHER`, `${verify}&user_code=${code}`,
    verify.replace(code, 'NOT-YOUR-CODE')]) {
    await assert.rejects(login(root, { lines: frame(url), noAuth: true, openBrowser: x => opened.push(x), onUrl: x => notified.push(x) }), /登录失败/u)
  }
  for (const lines of [frame(generic, ''), frame(generic, 'A'.repeat(129)), frame(generic, '１２３'), frame(generic, 'A B'),
    frame(generic, 'ABC\nCode: DEF'), frame(verify, `a\x1b]${code}`), `Open: ${generic}\nCode: ${code}\n`, `Code: ${code}\nOpen: ${generic}\n`,
    `Open: ${generic}\nOpen: ${verify}\nCode: ${code}\nWaiting for authorization…\n`, `Open: ${generic}\nWaiting for authorization…\n`]) {
    await assert.rejects(login(root, { lines, noAuth: true, openBrowser: x => opened.push(x), onUrl: x => notified.push(x) }), /登录失败/u)
  }
  assert.deepEqual(opened, []); assert.deepEqual(notified, [])
  await assert.rejects(login(root, { lines: `OAuth error: ${grant}\n`, exit: 1, noAuth: true }), /登录失败/u)
  await assert.rejects(login(root, { noAuth: true }), rejected)
  await assert.rejects(login(root, { lines: 'x'.repeat(66_000), noAuth: true }), /登录失败/u)
  assert.deepEqual(await readdir(join(root, 'minimax-code-profiles')), [])
})

test('cancellation waits for the login child to close before deleting its private profile', async t => {
  const root = await scratch(t), controller = new AbortController()
  let child, kills = 0, dataReady, gotKill
  const started = new Promise(resolve => { dataReady = resolve }), killing = new Promise(resolve => { gotKill = resolve })
  const pending = spec.loginWithBrowser({ stateDir: root, signal: controller.signal, resolveCli: async () => fakeCli(root),
    spawnCli(_bin, _args, options) {
      child = fakeChild(); child.kill = () => { kills++; gotKill(); return true }
      dataReady(options.env.MINIMAX_DATA_DIR); return child
    }, openBrowser: () => assert.fail('no browser should open') })
  const data = await started
  controller.abort(new Error(grant)); await killing
  assert.equal(kills, 1); assert.ok((await lstat(data)).isDirectory())
  child.emit('close', null, 'SIGKILL'); await assert.rejects(pending, /登录已取消/u)
  await assert.rejects(lstat(data), { code: 'ENOENT' })
  await assert.rejects(spec.loginWithBrowser({ stateDir: root, signal: AbortSignal.abort(), resolveCli: () => assert.fail('no CLI should start') }), { name: 'AbortError' })
})

test('post-login actions verify the live account, binding and matching authenticated CN record', async t => {
  const root = await scratch(t), a = await login(root), b = await login(root), data = a.launch.options.env.MINIMAX_DATA_DIR
  const handle = { entry: { id: 'minimax-code-fixture', uid: a.result.uid, enabled: true }, stateDir: root,
    isAccountCurrent: async () => true, getCredential: async () => a.result.credential }
  const prepared = await prepareCheckinProfile(handle, { resolveCli: () => fakeCli(root) })
  assert.equal(prepared.dataDir, data); assert.deepEqual(prepared.env, a.launch.options.env); assert.equal(prepared.accountId, handle.entry.id)
  assert.doesNotMatch(JSON.stringify(prepared), /synthetic-token|fixture-user/u)
  for (const alteration of [{ isAccountCurrent: async () => false }, { getCredential: async () => null }, { entry: { ...handle.entry, enabled: false } },
    { entry: { ...handle.entry, uid: 'mc-' + 'a'.repeat(32) } }, { getCredential: async () => ({ ...a.result.credential, profileId: b.result.credential.profileId }) }]) {
    await assert.rejects(prepareCheckinProfile({ ...handle, ...alteration }, { resolveCli: () => fakeCli(root) }), rejected)
  }
  let reads = 0
  await assert.rejects(prepareCheckinProfile({ ...handle, getCredential: async () => (++reads === 1 ? a : b).result.credential }, { resolveCli: () => fakeCli(root) }), rejected)
  for (const invalid of [{ state: { status: 'anonymous' } }, { state: { schemaVersion: 99 } }, { state: { region: 'en' } },
    { state: { buildEnv: 'test' } }, { state: { storeKind: 'os-keyring' } }, { row: { clientId: 'unrelated-client' } },
    { row: { scopes: ['other'] } }, { row: { generation: 2 } }, { row: { accessToken: '' } }, { row: { subject: null } }]) {
    await authFiles(data, invalid); await assert.rejects(readMiniMaxIdentity(data), rejected)
  }
  await authFiles(data, { id: 'changed' }); await assert.rejects(prepareCheckinProfile(handle), rejected)
})

test('symlinked profile directories are not accepted or followed on cleanup', async t => {
  const root = await scratch(t), first = await allocateMiniMaxProfile(root), second = await allocateMiniMaxProfile(root)
  // An owned, randomly named test directory is the only object replaced here.
  await rm(first.home, { recursive: true }); await symlink(second.home, first.home, process.platform === 'win32' ? 'junction' : 'dir')
  await releaseMiniMaxProfile({ ...first, binding: second.binding }, { stateDir: root })
  assert.ok((await lstat(first.home)).isSymbolicLink()); assert.ok((await lstat(second.dataDir)).isDirectory())
})

test('CLI resolution accepts the precise official npm manifest entry; other binaries and versions are not run', async t => {
  const root = await scratch(t), entry = fakeCli(root).args[0], pkg = join(dirname(entry), 'package.json')
  await mkdir(dirname(entry), { recursive: true }); await writeFile(entry, `throw new Error('fixture must not execute')`)
  const a = 'UNIFIED_ROUTER_MINIMAX_CODE_CLI', b = 'UNIFIED_ROUTER_MINIMAX_CODE_NODE'
  const prev = [process.env[a], process.env[b]]
  t.after(() => { for (const [i, key] of [a, b].entries()) { if (prev[i] === undefined) delete process.env[key]; else process.env[key] = prev[i] } })
  process.env[a] = entry; process.env[b] = process.execPath
  for (const [version, bin] of [['0.8.1', './cli.js'], ['0.8.2', '../untrusted/cli.js'], ['0.8.2', 'shell.cmd']]) {
    await writeFile(pkg, JSON.stringify({ name: '@minimax-ai/code', version, bin: { mcode: bin } }))
    await assert.rejects(resolveMiniMaxCli(), { message: MINIMAX_CODE_SETUP_NOTICE })
  }
  assert.equal(spec.setupNotice, MINIMAX_CODE_SETUP_NOTICE)
  const [major, minor] = process.versions.node.split('.').map(Number)
  for (const bin of ['./cli.js', 'cli.js']) {
    await writeFile(pkg, JSON.stringify({ name: '@minimax-ai/code', version: '0.8.2', bin: { mcode: bin, 'mcode-tools': './mcode-tools.js' } }))
    if ((major === 22 && minor >= 19) || (major >= 24 && major < 27)) {
      assert.deepEqual(await resolveMiniMaxCli(), { executable: await realpath(process.execPath), args: [entry], version: '0.8.2' })
    } else { await assert.rejects(resolveMiniMaxCli(), { message: MINIMAX_CODE_SETUP_NOTICE }) }
  }
  process.env[b] = entry; await assert.rejects(resolveMiniMaxCli(), { message: MINIMAX_CODE_SETUP_NOTICE })
  process.env[a] = 'relative/cli.js'; await assert.rejects(resolveMiniMaxCli(), { message: MINIMAX_CODE_SETUP_NOTICE })
})
