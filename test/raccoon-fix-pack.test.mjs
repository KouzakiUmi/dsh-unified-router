import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const kernel = path.join(root, 'test/kernel.mjs')
const bundled = await build({
  stdin: {
    contents: `
      export { raccoonToolParameters, raccoonThinkingExtraBody, raccoonThinkingLevel } from './vendor/channel-pack/src/raccoon-adapter.ts'
      export { RaccoonAdapter } from './vendor/channel-pack/src/raccoon-adapter.ts'
      export { classifyRaccoonErrorData } from './vendor/channel-pack/src/raccoon.ts'
      export { refreshRaccoonCredential } from './vendor/channel-pack/src/raccoon-oauth.ts'
      export { normalizeRemoteModel } from './vendor/channel-pack/src/raccoon-auth.ts'
      export { privateEffortFor } from './vendor/channel-pack/src/reasoning-ladder.ts'
      export { parseRaccoonThinking } from './vendor/channel-pack/src/raccoon-product.ts'
      export { RACCOON } from './vendor/channel-pack/src/raccoon-product.ts'
      export { withAccountCredentialContext } from './vendor/channel-pack/src/account-pool.ts'
    `,
    resolveDir: root,
    sourcefile: 'raccoon-fix-pack-entry.ts',
    loader: 'ts',
  },
  alias: {
    '@deepseek-ai/cordis': kernel,
    '@deepseek-ai/dsh-credentials': kernel,
    '@deepseek-ai/dsh-llm': kernel,
    '@deepseek-ai/schemastery': kernel,
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
})
const {
  raccoonToolParameters, raccoonThinkingExtraBody, raccoonThinkingLevel, RaccoonAdapter,
  classifyRaccoonErrorData, refreshRaccoonCredential, normalizeRemoteModel,
  privateEffortFor, parseRaccoonThinking, RACCOON, withAccountCredentialContext,
} = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`)

test('Raccoon 工具 parameters 只补缺失根 type/properties', () => {
  assert.deepEqual(raccoonToolParameters({}), { type: 'object', properties: {} })
  assert.deepEqual(raccoonToolParameters({ properties: { x: { type: 'string' } } }),
    { type: 'object', properties: { x: { type: 'string' } } })
  const typed = { type: 'string', description: 'keep' }
  assert.equal(raccoonToolParameters(typed), typed)
  assert.equal(raccoonToolParameters(undefined), undefined)
})

test('Raccoon 1000007 是额度拒绝，不退出登录', () => {
  assert.deepEqual(classifyRaccoonErrorData({ code: 1000007, message: '积分余额不足' }, 400),
    { kind: 'quota', scope: 'unknown' })
})

const jwt = exp => `x.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.y`

test('Raccoon 续期返回旧 token 或过期 token 时要求重新授权', async () => {
  const old = { access_token: 'old', refresh_token: 'r' }
  await assert.rejects(refreshRaccoonCredential(RACCOON, old,
    async () => Response.json({ code: 0, data: { access_token: 'old' } })), /重新登录/)
  await assert.rejects(refreshRaccoonCredential(RACCOON, old,
    async () => Response.json({ code: 0, data: { access_token: jwt(Math.floor(Date.now() / 1000) - 1) } })), /重新登录/)
})

test('Raccoon 续期 4xx 参数拒绝终态化，5xx 仍可重试', async () => {
  const credential = { access_token: 'old', refresh_token: 'r' }
  await assert.rejects(refreshRaccoonCredential(RACCOON, credential,
    async () => Response.json({ code: 400 }, { status: 400 })), /重新登录/)
  await assert.rejects(refreshRaccoonCredential(RACCOON, credential,
    async () => Response.json({ code: 500 }, { status: 500 })), error => !/重新登录/.test(error.message))
})

test('Raccoon 目录显示名按 display_name → description → id', () => {
  assert.equal(normalizeRemoteModel({ name: 'm', display_name: '显示名', description: '描述' }).name, '显示名')
  assert.equal(normalizeRemoteModel({ name: 'm', display_name: '  ', description: '描述' }).name, '描述')
  assert.equal(normalizeRemoteModel({ name: 'm' }).name, 'm')
})

test('Raccoon 入参档位规范化：none→off、max/xhigh→最高档，off 仍省略字段', () => {
  const thinking = { levels: ['off', 'level_1', 'level_3', 'level_5'], defaultLevel: 'level_3' }
  assert.equal(privateEffortFor('none', thinking.levels, true), 'off')
  assert.equal(privateEffortFor('none', undefined, true), 'off')
  assert.equal(privateEffortFor('max', thinking.levels, true), 'level_5')
  assert.equal(privateEffortFor('xhigh', ['level_1', 'level_3'], true), 'level_3')
  assert.equal(raccoonThinkingLevel('none', thinking), undefined)
  assert.deepEqual(raccoonThinkingExtraBody('none'), { thinking: { type: 'disabled' } })
  assert.equal(raccoonThinkingLevel('max', thinking), 'level_5')
})

test('Raccoon thinking 目录缺 managed 时按 supported/display_levels 接受，managed:false 拒绝', () => {
  assert.deepEqual(parseRaccoonThinking({ supported: true, display_levels: ['level_3'] }),
    { levels: ['level_3'], defaultLevel: 'level_3' })
  assert.deepEqual(parseRaccoonThinking({ display_levels: ['level_1', 'level_5'] }),
    { levels: ['level_1', 'level_5'], defaultLevel: 'level_5' })
  assert.equal(parseRaccoonThinking({ managed: false, supported: true, display_levels: ['level_3'] }), undefined)
})

const leaseA = { accountId: 'account-a', credentialRef: 'RACCOON_ACCOUNT_A', generation: 1 }
const leaseB = { accountId: 'account-b', credentialRef: 'RACCOON_ACCOUNT_B', generation: 1 }
const sseOk = () => new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
  status: 200, headers: { 'content-type': 'text/event-stream' },
})
const collect = async iterable => { for await (const _ of iterable) {} }

test('Raccoon 按账号新鲜目录拒绝未知模型并换号，统一模式归一 -p', async () => {
  const credentialA = withAccountCredentialContext({ access_token: 'a' }, leaseA)
  const credentialB = withAccountCredentialContext({ access_token: 'b' }, leaseB)
  const chats = []
  const adapter = new RaccoonAdapter({ product: RACCOON, credentialRef: 'RACCOON_ACCOUNT_A',
    resolveCredential: async () => credentialA,
    refresh: async () => undefined,
    nextAccount: async () => ({ accountId: 'account-b', credential: credentialB }),
    catalogScope: () => 'unified-routing-v1',
    outboundModelId: () => 'wanted-p',
    fetchImpl: async (_url, init) => { chats.push(JSON.parse(init.body)); return sseOk() },
  })
  adapter.rememberAccountCatalog(credentialA, [{ id: 'other', name: 'Other' }])
  adapter.rememberAccountCatalog(credentialB, [{ id: 'wanted-p', name: 'Wanted' }])
  await collect(adapter.stream({ model: 'wanted', messages: [{ role: 'user', content: 'hi' }] }))
  assert.equal(chats.length, 1, '未知模型绝不能发给账号 A')
  assert.equal(chats[0].model, 'wanted-p')
})

test('Raccoon 账号目录缺失/读取失败时保持宽松路由', async () => {
  const credential = withAccountCredentialContext({ access_token: 'a' }, leaseA)
  const chats = []
  const adapter = new RaccoonAdapter({ product: RACCOON, credentialRef: 'RACCOON_ACCOUNT_A',
    resolveCredential: async () => credential,
    refresh: async () => undefined,
    fetchImpl: async (_url, init) => { chats.push(JSON.parse(init.body)); return sseOk() },
  })
  adapter.rememberAccountCatalog(credential, []) // 读取失败/空目录不写成「明确不含」
  await collect(adapter.stream({ model: 'unknown', messages: [{ role: 'user', content: 'hi' }] }))
  assert.equal(chats.length, 1)
  assert.equal(chats[0].model, 'unknown')
})

test('Raccoon 新鲜账号目录命中缓存，且明确不含时无备号则 model_not_found', async () => {
  const credential = withAccountCredentialContext({ access_token: 'a' }, leaseA)
  let chats = 0
  const adapter = new RaccoonAdapter({ product: RACCOON, credentialRef: 'RACCOON_ACCOUNT_A',
    resolveCredential: async () => credential,
    refresh: async () => undefined,
    fetchImpl: async () => { chats++; return sseOk() },
  })
  adapter.rememberAccountCatalog(credential, [{ id: 'wanted', name: 'Wanted' }])
  await collect(adapter.stream({ model: 'wanted', messages: [{ role: 'user', content: 'hi' }] }))
  await collect(adapter.stream({ model: 'wanted', messages: [{ role: 'user', content: 'hi' }] }))
  assert.equal(chats, 2)
  const missing = new RaccoonAdapter({ product: RACCOON, credentialRef: 'RACCOON_ACCOUNT_A',
    resolveCredential: async () => credential,
    refresh: async () => undefined,
    fetchImpl: async () => { chats++; return sseOk() },
  })
  missing.rememberAccountCatalog(credential, [{ id: 'other', name: 'Other' }])
  await assert.rejects(collect(missing.stream({ model: 'wanted', messages: [{ role: 'user', content: 'hi' }] })), { code: 'MODEL_NOT_FOUND' })
  assert.equal(chats, 2)
})
