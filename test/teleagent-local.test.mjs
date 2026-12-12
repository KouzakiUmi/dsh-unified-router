import test from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  readLocalTeleAgentAccount,
  readLocalTeleAgentAccountFromDir,
  teleAgentDataDir,
} from '../lib/managed-providers/teleagent-local.js'

const INSTALL_ID = '00000000-0000-4000-8000-000000000001'
const DEVICE_ID = 'fixturedev01'
const SCHEME = 'fixturesch01'
const TENANT_ID = 'tenant-fixture-a'
const USER_ID = 'user-fixture-123456'
const ACCOUNT_ID = 'account-fixture-a'

function jwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.fixture-signature`
}

function encryptText(text, key) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
  return Buffer.concat([Buffer.from('v10'), iv, ciphertext, cipher.getAuthTag()]).toString('base64')
}

function writeJson(path, value) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, JSON.stringify(value))
}

function writeAccount(root, key, {
  directory = 'v1_public_fixture-a',
  token,
  meta,
  tokenFile = {},
} = {}) {
  const tokenPath = join(root, 'users', directory, 'app-auth', 'token.json')
  writeJson(tokenPath, {
    version: 1,
    encryptedToken: encryptText(token, key),
    encrypted: true,
    scheme: SCHEME,
    encryptedMeta: encryptText(JSON.stringify(meta), key),
    ...tokenFile,
  })
  return tokenPath
}

function makeFixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'teleagent-local-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const key = randomBytes(32)
  const dpapiCiphertext = randomBytes(48)
  const payload = options.payload || {
    exp: 1_900_000_000,
    accountId: ACCOUNT_ID,
    userId: USER_ID,
    tenant: TENANT_ID,
  }
  const token = options.token || `${options.tenantPrefix ?? TENANT_ID}:${jwt(payload)}`
  const meta = options.meta || {
    token: 'fixture-token-copy',
    tokenIssuedAt: 1_700_000_000,
    tokenExpiresAt: 1_800_000_000,
    absoluteExpiresAt: 1_900_000_000,
    generation: 1,
  }

  writeJson(join(root, 'Local State'), {
    os_crypt: {
      encrypted_key: Buffer.concat([Buffer.from('DPAPI'), dpapiCiphertext]).toString('base64'),
    },
  })
  writeJson(join(root, 'app-auth', 'device-meta.json'), {
    installId: options.installId === undefined ? INSTALL_ID : options.installId,
    ...(options.omitDeviceId ? {} : { deviceId: DEVICE_ID }),
  })
  const tokenPath = writeAccount(root, key, {
    directory: options.directory,
    token,
    meta,
    tokenFile: options.tokenFile,
  })

  return { root, key, dpapiCiphertext, token, meta, tokenPath }
}

async function readFixture(fixture, unprotect) {
  return readLocalTeleAgentAccountFromDir(fixture.root, {
    unprotect: unprotect || (async base64 => {
      assert.equal(base64, fixture.dpapiCiphertext.toString('base64'))
      return fixture.key
    }),
  })
}

test('非 Windows 平台返回 null', async () => {
  assert.equal(await readLocalTeleAgentAccount({ platform: 'linux', env: {} }), null)
  assert.equal(await readLocalTeleAgentAccount({ platform: 'darwin', env: {} }), null)
})

test('数据根目录不存在时返回 null', async t => {
  const home = mkdtempSync(join(tmpdir(), 'teleagent-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { USERPROFILE: home, HOME: home }
  assert.equal(teleAgentDataDir(env), null)
  assert.equal(await readLocalTeleAgentAccount({ platform: 'win32', env }), null)
})

test('teleAgentDataDir 使用用户主目录下的 .local/share/TeleAgent', async t => {
  const home = mkdtempSync(join(tmpdir(), 'teleagent-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, '.local', 'share', 'TeleAgent')
  mkdirSync(root, { recursive: true })
  assert.equal(teleAgentDataDir({ USERPROFILE: home, HOME: home }), root)
})

test('注入临时目录与 AES key 后走通完整解密链并返回契约字段', async t => {
  const fixture = makeFixture(t)
  const result = await readFixture(fixture)
  assert.deepEqual(result, {
    token: fixture.token,
    installId: INSTALL_ID,
    deviceId: DEVICE_ID,
    tenantId: TENANT_ID,
    userId: USER_ID,
    expiresAt: 1_800_000_000_000,
    name: 'TeleAgent (user-f)',
  })
})

test('Local State 缺少 os_crypt.encrypted_key 时返回 null', async t => {
  const fixture = makeFixture(t)
  writeJson(join(fixture.root, 'Local State'), { os_crypt: {} })
  assert.equal(await readFixture(fixture), null)
})

test('Local State 密钥前缀不是 DPAPI 时返回 null', async t => {
  const fixture = makeFixture(t)
  writeJson(join(fixture.root, 'Local State'), {
    os_crypt: { encrypted_key: Buffer.from('OTHERfixture-ciphertext').toString('base64') },
  })
  assert.equal(await readFixture(fixture), null)
})

test('token.json 缺失时返回 null', async t => {
  const fixture = makeFixture(t)
  rmSync(fixture.tokenPath)
  assert.equal(await readFixture(fixture), null)
})

test('encryptedMeta 解密后不是合法 JSON 时返回 null', async t => {
  const fixture = makeFixture(t)
  const tokenFile = JSON.parse(readFileSync(fixture.tokenPath, 'utf8'))
  tokenFile.encryptedMeta = encryptText('{fixture-broken-json', fixture.key)
  writeFileSync(fixture.tokenPath, JSON.stringify(tokenFile))
  assert.equal(await readFixture(fixture), null)
})

test('device-meta 缺少 installId 时返回 null', async t => {
  const fixture = makeFixture(t)
  writeJson(join(fixture.root, 'app-auth', 'device-meta.json'), { deviceId: DEVICE_ID })
  assert.equal(await readFixture(fixture), null)
})

test('DPAPI 替代实现抛错时返回 null', async t => {
  const fixture = makeFixture(t)
  assert.equal(await readFixture(fixture, async () => {
    throw new Error('fixture DPAPI failure')
  }), null)
})

test('多个 v1_public_* 目录时取最近修改的 token.json', async t => {
  const fixture = makeFixture(t)
  const oldDate = new Date('2024-01-01T00:00:00Z')
  utimesSync(fixture.tokenPath, oldDate, oldDate)

  const newerToken = `tenant-fixture-new:${jwt({
    exp: 1_900_000_000,
    accountId: 'account-fixture-new',
    userId: 'user-fixture-new',
    tenant: 'tenant-fixture-new',
  })}`
  const newerPath = writeAccount(fixture.root, fixture.key, {
    directory: 'v1_public_fixture-new',
    token: newerToken,
    meta: { tokenExpiresAt: 1_850_000_000 },
  })
  const newDate = new Date('2025-01-01T00:00:00Z')
  utimesSync(newerPath, newDate, newDate)

  const result = await readFixture(fixture)
  assert.equal(result?.token, newerToken)
  assert.equal(result?.tenantId, 'tenant-fixture-new')
  assert.equal(result?.userId, 'user-fixture-new')
})

test('token 无冒号前缀时 tenantId 回落到 JWT payload', async t => {
  const fixture = makeFixture(t, {
    tenantPrefix: '',
    token: jwt({
      exp: 1_900_000_000,
      accountId: ACCOUNT_ID,
      userId: USER_ID,
      tenant: 'tenant-fixture-fallback',
    }),
  })
  const result = await readFixture(fixture)
  assert.equal(result?.tenantId, 'tenant-fixture-fallback')
  assert.equal(result?.token, fixture.token)
})

test('meta 缺少到期时间时回落到 JWT exp，deviceId 缺失时给空串', async t => {
  const fixture = makeFixture(t, {
    meta: { generation: 2 },
    omitDeviceId: true,
    payload: {
      exp: 1_900_000_000,
      accountId: ACCOUNT_ID,
      userId: USER_ID,
      tenant: TENANT_ID,
    },
  })
  const result = await readFixture(fixture)
  assert.equal(result?.expiresAt, 1_900_000_000_000)
  assert.equal(result?.deviceId, '')
})

test('userId 缺失时回落到 accountId', async t => {
  const fixture = makeFixture(t, {
    payload: {
      exp: 1_900_000_000,
      accountId: ACCOUNT_ID,
      tenant: TENANT_ID,
    },
  })
  const result = await readFixture(fixture)
  assert.equal(result?.userId, ACCOUNT_ID)
})

test('meta 与 JWT 都缺少到期时间时返回 null', async t => {
  const fixture = makeFixture(t, {
    meta: { generation: 3 },
    payload: {
      accountId: ACCOUNT_ID,
      userId: USER_ID,
      tenant: TENANT_ID,
    },
  })
  assert.equal(await readFixture(fixture), null)
})
