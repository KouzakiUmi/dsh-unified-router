// 纯 JS 版 Qoder / 千问办公加密请求的回归测试。
//
// 样本来自 2026-12 逆向验证：下列 body 期望值与官方客户端 WASM 的
// `qodercontext_prepareInferRequest` 输出逐字节一致（同一明文），
// 用来锁死「标准 base64 → 三段倒序 → 自定义字母表 → '=' 换 '$'」这条规则，
// 防止以后有人把它当成加密、或改动字母表/倒序比例。
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildAuthFieldsPlaintext,
  encodeInferBody,
  generateRuntimeAuthFields,
  QoderEncryptedInfer,
  signInferRequest,
} from '../vendor/channel-pack/src/qoder-request.ts'
import {
  buildAuthFieldsPlaintext as qwenworkAuthPlaintext,
  encodeInferBody as qwenworkEncodeBody,
  generateRuntimeAuthFields as qwenworkAuthFields,
  QwenworkEncryptedInfer,
  signInferRequest as qwenworkSignInferRequest,
} from '../lib/managed-providers/qwenwork-request.js'

/** WASM 实测样本：明文 → 编码后 body。 */
const BODY_SAMPLES = [
  ['a', '$p$#'],
  ['ab', '$SB#'],
  ['abc', 'MSK#'],
  ['abcd', '$$KMD_#S'],
  ['hello', 'q$FruHPH'],
  ['hello world', 'YuHp$Hq&J(WPHFru'],
  ['A'.repeat(16), 'pagdpp$$pagdpagdpagdpagd'],
  // Unicode 样本（官方 WASM 实测输出，2026-12）
  ['你好', 'SW(&QPQG'],
  ['你好世界', 'SQQSVPSWQG*QG(&Q'],
  ['中文测试 😀 emoji', '_&DS.bPOz$SGycAFBvoeOBQG*tQ)PZQU'],
  ['', ''],
]

test('请求体编码与官方客户端逐字节一致（不是加密）', () => {
  for (const [plain, expected] of BODY_SAMPLES) {
    assert.equal(encodeInferBody(plain), expected, `明文 ${JSON.stringify(plain)}`)
    assert.equal(qwenworkEncodeBody(plain), expected, `千问办公 明文 ${JSON.stringify(plain)}`)
  }
})

test('请求体编码是确定性映射：同明文永远同输出，且不含 `=`', () => {
  const plain = '{"messages":[{"role":"user","content":"你好，世界 😀"}]}'
  const a = encodeInferBody(plain)
  const b = encodeInferBody(plain)
  assert.equal(a, b)
  assert.equal(a.includes('='), false)
  // 同一明文的 base64 长度决定输出长度：4 字符一组
  assert.equal(a.length % 4, 0)
})

test('运行时鉴权字段：身份 JSON 按固定字段顺序、原字符串加密', () => {
  const user = {
    uid: 'uid_test',
    securityOauthToken: 'sot_test',
    organizationId: 'org_1',
    organizationTags: ['t1', 't2'],
    dataPolicyAgreed: false,
  }
  // 必须断言**原字符串**（字段顺序是协议的一部分；deepEqual(JSON.parse()) 不检查顺序）
  assert.equal(
    buildAuthFieldsPlaintext(user),
    '{"uid":"uid_test","security_oauth_token":"sot_test","organization_id":"org_1","organization_tags":["t1","t2"],"data_policy_agreed":false}',
  )

  const fields = generateRuntimeAuthFields(user)
  const infoBytes = Buffer.from(fields.encrypt_user_info, 'base64')
  const plainBytes = Buffer.from(buildAuthFieldsPlaintext(user), 'utf8')
  // AES-128-CBC + PKCS7：密文长度是 16 的倍数且比明文长
  assert.equal(infoBytes.length % 16, 0)
  assert.ok(infoBytes.length > plainBytes.length)
  // RSA 1024：128 字节密文 → base64 172 字符
  assert.equal(Buffer.from(fields.key, 'base64').length, 128)
})

test('鉴权字段每次生成都换 tempKey（临时密钥不重复）', () => {
  const user = { uid: 'u', securityOauthToken: 't' }
  const a = generateRuntimeAuthFields(user)
  const b = generateRuntimeAuthFields(user)
  assert.notEqual(a.key, b.key)
  assert.notEqual(a.encrypt_user_info, b.encrypt_user_info)
})

test('Qoder 请求：URL、COSY 头与 WASM 实测结构一致', async () => {
  const client = await QoderEncryptedInfer.create({
    user: { uid: 'uid_test_123', securityOauthToken: 'sot_test_abc' },
    machineId: 'machine-test-uuid-0001',
    metadata: { client_type: '5', business_product: 'cli', business_type: 'agent', scene: 'assistant' },
    host: 'https://api2.qoder.sh',
  })
  try {
    const req = client.prepareInfer({ modelKey: 'qwork', userText: 'hello', reasoningEffort: 'off', maxTokens: 128 })
    assert.equal(
      req.url,
      'https://api2.qoder.sh/algo/api/v2/service/pro/sse/agent_chat_generation'
        + '?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1',
    )
    assert.equal(req.headers.Accept, 'text/event-stream')
    assert.equal(req.headers['Cosy-ClientType'], '5')
    assert.equal(req.headers['Cosy-Version'], '1.2.9')
    assert.equal(req.headers['Cosy-MachineType'], '5')
    assert.equal(req.headers['Cosy-MachineId'], 'machine-test-uuid-0001')
    assert.equal(req.headers['Cosy-MachineToken'], 'machine-test-uuid-0001')
    assert.equal(req.headers['Cosy-Business-Product'], 'cli')
    assert.equal(req.headers['Cosy-Data-Policy'], 'disagree')
    assert.equal(req.headers['X-Model-Key'], 'qwork')
    assert.equal(req.headers['X-Model-Source'], 'system')
    assert.match(req.headers.Authorization, /^Bearer COSY\.[A-Za-z0-9+/=]+\.[0-9a-f]{32}$/)
    assert.ok(req.body.length > 0)
  } finally {
    client.dispose()
  }
})

test('千问办公请求：客户端身份与版本对齐（6 / qoder_work / 1.1.32）', async () => {
  const client = await QwenworkEncryptedInfer.create({
    user: { uid: 'uid_test_123', securityOauthToken: 'sot_test_abc' },
    machineId: 'machine-test-uuid-0001',
    host: 'https://gateway.qwenwork.cn',
  })
  try {
    const req = client.prepareInfer({ modelKey: 'qwork', userText: 'hello', contextWindow: 180000 })
    assert.equal(
      req.url,
      'https://gateway.qwenwork.cn/algo/api/v2/service/pro/sse/agent_chat_generation'
        + '?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1',
    )
    assert.equal(req.headers['Cosy-ClientType'], '6')
    assert.equal(req.headers['Cosy-Business-Product'], 'qoder_work')
    assert.equal(req.headers['Cosy-Version'], '1.1.32')
    assert.equal(req.headers['Cosy-Scene'], 'assistant')
    assert.match(req.headers.Authorization, /^Bearer COSY\./)
  } finally {
    client.dispose()
  }
})

test('千问办公鉴权字段与 Qoder 版同构（AES 块 + RSA 1024）', () => {
  const user = { uid: 'uid_test', securityOauthToken: 'sot_test' }
  const fields = qwenworkAuthFields(user)
  const infoBytes = Buffer.from(fields.encrypt_user_info, 'base64')
  assert.equal(infoBytes.length % 16, 0)
  assert.ok(infoBytes.length > Buffer.from(JSON.stringify({
    uid: user.uid,
    security_oauth_token: user.securityOauthToken,
    organization_id: '',
    organization_tags: [],
    data_policy_agreed: false,
  }), 'utf8').length)
  assert.equal(Buffer.from(fields.key, 'base64').length, 128)
})

test('COSY 签名公式与「去掉 /algo 前缀」的路径（golden 向量）', () => {
  const payload = 'eyJ2ZXJzaW9uIjoidjEiLCJyZXF1ZXN0SWQiOiJ4IiwiaW5mbyI6ImkiLCJjb3N5VmVyc2lvbiI6IjEuMS40OSIsImlkZVZlcnNpb24iOiIifQ=='
  const key = 'dGVzdC1jb3N5LWtleQ=='
  const date = '1796620224'
  const body = 'cGVzdGJvZHk='
  const path = '/api/v2/service/pro/sse/agent_chat_generation'
  // 固定向量：md5(payloadB64\ncosyKey\ndate\nbody\npathSig)
  assert.equal(signInferRequest(payload, key, date, body, path), 'e169ca3491333887da157bb4675d2c78')
  assert.equal(qwenworkSignInferRequest(payload, key, date, body, path), 'e169ca3491333887da157bb4675d2c78')
  // 用完整路径（含 /algo）会得到另一个值 —— 线上会 403 Signature invalid
  assert.notEqual(signInferRequest(payload, key, date, body, '/algo' + path), 'e169ca3491333887da157bb4675d2c78')
})

test('生成的 Authorization 签名确实覆盖「编码后 body + 去前缀路径」', async () => {
  const client = await QoderEncryptedInfer.create({
    user: { uid: 'u', securityOauthToken: 't' },
    machineId: 'm',
    metadata: { client_type: '5', business_product: 'cli', business_type: 'agent', scene: 'assistant' },
    host: 'https://api2.qoder.sh',
  })
  try {
    const req = client.prepareInfer({ modelKey: 'qwork', userText: 'hello' })
    const [, payloadB64, sig] = req.headers.Authorization.match(/^Bearer COSY\.([^.]+)\.([0-9a-f]{32})$/)
    const expected = signInferRequest(
      payloadB64,
      req.headers['Cosy-Key'],
      req.headers['Cosy-Date'],
      req.body,
      '/api/v2/service/pro/sse/agent_chat_generation',
    )
    assert.equal(sig, expected)
  } finally {
    client.dispose()
  }
})

test('组织身份头：有值才发（对齐 WASM 实测）', async () => {
  const base = {
    user: { uid: 'u', securityOauthToken: 't', organizationId: 'org', organizationTags: ['a', 'b'] },
    machineId: 'm',
    metadata: { client_type: '5', business_product: 'cli', business_type: 'agent', scene: 'assistant' },
    host: 'https://api2.qoder.sh',
  }
  const withOrg = await QoderEncryptedInfer.create(base)
  try {
    const req = withOrg.prepareInfer({ modelKey: 'qwork', userText: 'x' })
    assert.equal(req.headers['Cosy-Organization-Id'], 'org')
    assert.equal(req.headers['Cosy-Organization-Tags'], 'a,b')
  } finally {
    withOrg.dispose()
  }
  const noOrg = await QoderEncryptedInfer.create({
    ...base,
    user: { uid: 'u', securityOauthToken: 't' },
  })
  try {
    const req = noOrg.prepareInfer({ modelKey: 'qwork', userText: 'x' })
    assert.equal(req.headers['Cosy-Organization-Id'], undefined)
    assert.equal(req.headers['Cosy-Organization-Tags'], undefined)
  } finally {
    noOrg.dispose()
  }
})

test('千问办公组织身份头与 Qoder 侧同规则', async () => {
  const client = await QwenworkEncryptedInfer.create({
    user: { uid: 'u', securityOauthToken: 't', organizationId: 'org', organizationTags: ['a', 'b'] },
    machineId: 'm',
    host: 'https://gateway.qwenwork.cn',
  })
  try {
    const req = client.prepareInfer({ modelKey: 'qwork', userText: 'x' })
    assert.equal(req.headers['Cosy-Organization-Id'], 'org')
    assert.equal(req.headers['Cosy-Organization-Tags'], 'a,b')
  } finally {
    client.dispose()
  }
})

test('空凭据 / 缺字段：鉴权字段仍可生成，请求头不含组织项', async () => {
  assert.equal(
    buildAuthFieldsPlaintext({ uid: '', securityOauthToken: '' }),
    '{"uid":"","security_oauth_token":"","organization_id":"","organization_tags":[],"data_policy_agreed":false}',
  )
  const fields = generateRuntimeAuthFields({ uid: '', securityOauthToken: '' })
  assert.equal(Buffer.from(fields.key, 'base64').length, 128)
  assert.ok(Buffer.from(fields.encrypt_user_info, 'base64').length % 16 === 0)

  const client = await QoderEncryptedInfer.create({
    user: { uid: '', securityOauthToken: '' },
    machineId: '',
    metadata: { client_type: '5', business_product: 'cli', business_type: 'agent', scene: 'assistant' },
    host: 'https://api2.qoder.sh',
  })
  try {
    const req = client.prepareInfer({ modelKey: 'k', userText: '' })
    assert.equal(req.headers['Cosy-User'], '')
    assert.equal(req.headers['Cosy-Organization-Id'], undefined)
    assert.equal(req.headers['Cosy-Organization-Tags'], undefined)
    assert.ok(req.body.length > 0) // body 是完整 payload 的编码，不是 userText 本身
  } finally {
    client.dispose()
  }
})

test('千问办公：鉴权明文与 Qoder 版一致，签名可从 prepareInfer 返回值重算', async () => {
  const user = { uid: 'uid_x', securityOauthToken: 'tok_x', organizationId: 'org', organizationTags: ['a', 'b'] }
  assert.equal(qwenworkAuthPlaintext(user), buildAuthFieldsPlaintext(user))
  const client = await QwenworkEncryptedInfer.create({ user, machineId: 'm', host: 'https://gateway.qwenwork.cn' })
  try {
    const req = client.prepareInfer({ modelKey: 'qwork', userText: 'x' })
    const [, payloadB64, sig] = req.headers.Authorization.match(/^Bearer COSY\.([^.]+)\.([0-9a-f]{32})$/)
    assert.equal(
      sig,
      qwenworkSignInferRequest(
        payloadB64,
        req.headers['Cosy-Key'],
        req.headers['Cosy-Date'],
        req.body,
        '/api/v2/service/pro/sse/agent_chat_generation',
      ),
    )
    // 用含 /algo 的路径必然对不上（反例，防止回归）
    assert.notEqual(
      sig,
      qwenworkSignInferRequest(
        payloadB64,
        req.headers['Cosy-Key'],
        req.headers['Cosy-Date'],
        req.body,
        '/algo/api/v2/service/pro/sse/agent_chat_generation',
      ),
    )
  } finally {
    client.dispose()
  }
})

test('组织标签数组含空串时与 WASM 一致（发值为空的头）', async () => {
  const client = await QwenworkEncryptedInfer.create({
    user: { uid: 'u', securityOauthToken: 't', organizationId: 'org', organizationTags: [''] },
    machineId: 'm',
    host: 'https://gateway.qwenwork.cn',
  })
  try {
    const req = client.prepareInfer({ modelKey: 'k', userText: 'x' })
    assert.equal(req.headers['Cosy-Organization-Id'], 'org')
    assert.equal(req.headers['Cosy-Organization-Tags'], '')
  } finally {
    client.dispose()
  }
})
