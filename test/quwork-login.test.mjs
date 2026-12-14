// QuWork 转接登录离线回归：不拉真实浏览器、不打上游。
// 覆盖回执解析（成功/失败/敏感值回显）、转接编排（收割即停、取消清理）
// 与客户端接线（relayLogin 能力 → 画面面板 + 输入转发）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { harvestQuWorkLogin, loginQuWorkWithRelay, __testing } from '../lib/managed-providers/quwork-login.js'
import { quWorkSpec } from '../lib/managed-providers/quwork.js'
import { channelSpec } from '../lib/channel-specs.js'
import { safePublicErrorMessage } from '../lib/channel-contract.js'

const session = {
  success: true,
  data: {
    token: 'account-fixture-token', llm_token: 'model-fixture-key', expire: 2_000_000_000,
    user: { id: 42, display_name: '测试账号' },
  },
}

test('回执解析：只认成功回执，失败/半截/敏感回显一律拒收', () => {
  assert.deepEqual(harvestQuWorkLogin(JSON.stringify(session)), {
    // 转接登录拿到的凭据必须标记为 Chat 账号服务，续期才会打到同一服务。
    credential: { accessToken: 'account-fixture-token', modelKey: 'model-fixture-key', accountService: 'chat', expiresAt: 2_000_000_000_000 },
    uid: '42', name: '测试账号',
  })
  // 官网真实失败回执：滑块过了但服务端验签拒绝。
  assert.equal(harvestQuWorkLogin('{"message":"阿里云验证码校验失败，请重试","success":false}'), null)
  // 微信 need_bind：没有 token。
  assert.equal(harvestQuWorkLogin('{"success":true,"data":{"bind_type":"need_bind","wechat_token":"w"}}'), null)
  // 缺模型授权（无 llm_token 或两把钥匙相同）：**登录成功但没有独立模型授权**，
  // 转接编排要立刻失败而不是等超时，故返回哨兵而不是 null（2026-12-13 Astra 发现）。
  for (const data of [
    { ...session.data, llm_token: undefined },
    { ...session.data, llm_token: session.data.token },
  ]) {
    assert.deepEqual(harvestQuWorkLogin(JSON.stringify({ success: true, data })), { missingModelAuthorization: true })
  }
  // 缺身份：无法确认归属，直接拒收。
  assert.equal(harvestQuWorkLogin(JSON.stringify({ success: true, data: { ...session.data, user: {} } })), null)
  // 内层拒绝：HTTP 200 也不接收凭据（旧实现只看外层 success）。
  for (const body of [
    { success: true, data: { ...session.data, success: false } },
    { success: true, data: { ...session.data, error: 'bad' } },
    { success: true, data: { ...session.data, code: 429 } },
    { code: 429, data: session.data },
  ]) {
    assert.equal(harvestQuWorkLogin(JSON.stringify(body)), null, JSON.stringify(body))
  }
  // 显示名回显凭据：拒收该名字、回落安全缺省，账号本身仍可入库（与短信登录同判据）。
  const echoed = harvestQuWorkLogin(JSON.stringify({ success: true,
    data: { ...session.data, user: { id: 42, display_name: '用户 account-fixture-token' } } }))
  assert.equal(echoed.name, 'QuWork 用户 42')
  assert.equal(harvestQuWorkLogin('not-json'), null)
  assert.equal(harvestQuWorkLogin('[]'), null)
})

test('转接编排：只观察两个登录回执端点，收割即停并清理会话', async t => {
  const seen = []
  let disposed = 0
  let observer = null
  __testing.setBrowserFinder(() => '/fixture')
  t.after(() => { __testing.setBrowserFinder(null); __testing.setRelayFactory(null) })
  __testing.setRelayFactory(async ({ url, observeResponses }) => {
    seen.push(url)
    observer = observeResponses
    return { url: 'http://127.0.0.1:9999', dispose() { disposed++ } }
  })
  const controller = new AbortController()
  const job = loginQuWorkWithRelay({ signal: controller.signal })
  // 等编排进入等待循环。
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.deepEqual(seen, [__testing.LOGIN_URL])
  assert.equal(typeof observer, 'function')
  // 无关端点与非 200 不取正文。
  let bodyReads = 0
  const body = async () => { bodyReads++; return JSON.stringify(session) }
  observer({ url: 'https://platform.quwork.cn/api/user/self', status: 200, body })
  observer({ url: 'https://platform.quwork.cn/api/user/client/login', status: 500, body })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(bodyReads, 0)
  // 失败回执读正文但不收割，转接继续。
  observer({ url: 'https://platform.quwork.cn/api/user/client/login', status: 200,
    body: async () => '{"success":false,"message":"阿里云验证码校验失败，请重试"}' })
  await new Promise(resolve => setTimeout(resolve, 800))
  assert.equal(controller.signal.aborted, false)
  // 成功回执：收割、返回、只关闭本次资源一次。
  observer({ url: 'https://platform.quwork.cn/api/user/client/login', status: 200, body })
  const result = await job
  assert.equal(result.uid, '42')
  assert.equal(result.credential.modelKey, 'model-fixture-key')
  assert.equal(disposed, 1)
})

test('转接编排：取消立刻退出并清理；错误文案全部可公开', async t => {
  __testing.setBrowserFinder(() => '/fixture')
  t.after(() => { __testing.setBrowserFinder(null); __testing.setRelayFactory(null) })
  __testing.setRelayFactory(async () => ({ url: 'http://127.0.0.1:9999' }))
  const controller = new AbortController()
  const job = loginQuWorkWithRelay({ signal: controller.signal })
  await new Promise(resolve => setTimeout(resolve, 50))
  controller.abort()
  await assert.rejects(job, { name: 'AbortError' })
  __testing.setRelayFactory(null)
  // 规格与能力声明齐全：宿主分派和客户端画面都以此为准。
  assert.equal(typeof quWorkSpec.loginWithBrowser, 'function')
  assert.deepEqual(quWorkSpec.authMethods, ['browser', 'sms'])
  // 转接登录只在设置页内嵌画面上操作：不暴露 http://127.0.0.1:<port>
  // （手机端访问不到 proot 的随机端口）。
  assert.equal(channelSpec('quwork').capabilities.relayLogin, true)
  // 系统浏览器全屏打开本机转接页，设置页同时镜像同一会话。
  assert.equal(channelSpec('quwork').capabilities.loginUrlEphemeral, true)
  assert.equal(typeof quWorkSpec.relayFrame, 'function')
  assert.equal(typeof quWorkSpec.relayInput, 'function')
  const notice = '登录未完成：QuWork 未签发模型授权。请在官网确认账号权益后重试。'
  assert.equal(safePublicErrorMessage(notice), notice)
})
