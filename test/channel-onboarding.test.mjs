// 渠道接入与补全清单的机器可查部分（docs/CHANNEL-ONBOARDING.md）。
//
// 由来：每次接入渠道都缺斤少两——思考强度没有、手机登不上、限流不识别——而共享层只要
// 规格产出数据就会自动渲染控件。这里把「规格层必须产出的东西」锁死：
// - 每个已注册 API Key 渠道都要声明 `rateLimit` 与 `effortBody`；
// - 有控制台会话的渠道三路登录齐全：桌面登录页 + 会话验证 + 手机路径（代理或转接）。
//
// `KNOWN_GAPS` 是存量缺口：**只许减少**。补上缺口后必须把它从表里删掉（第二条用例会提醒），
// 新渠道不得追加。
import test from 'node:test'
import assert from 'node:assert/strict'
import { APIKEY_PROVIDERS } from '../lib/apikey-providers.js'
import { CHANNEL_SPECS } from '../lib/channel-specs.js'

const KNOWN_GAPS = Object.freeze({
  // 千帆 / 百炼控制台是跨域 SSO，手机尚无转接路径（可参照蚂蚁 / Step 声明 consoleRelayLogin）。
  qianfan: ['mobileConsoleLogin'],
  bailian: ['mobileConsoleLogin'],
  // 按量渠道尚未采集 429 错误码。
  'stepfun-api': ['rateLimit'],
  'qianfan-api': ['rateLimit'],
  'bailian-api': ['rateLimit', 'effortBody'],
  bailu: ['rateLimit'],
  teleai: ['rateLimit'],
})

function gapsOf(channel) {
  const spec = APIKEY_PROVIDERS[channel.id]
  const caps = channel.capabilities ?? {}
  const gaps = []
  if (!spec.rateLimit) gaps.push('rateLimit')
  if (typeof spec.effortBody !== 'function') gaps.push('effortBody')
  if (spec.consoleCredentialRef) {
    if (!spec.consoleLogin?.url) gaps.push('consoleLoginUrl')
    if (typeof spec.consoleLogin?.verify !== 'function' && !spec.consoleLogin?.verifyUrl) gaps.push('consoleVerify')
    if (!caps.consoleProxyLogin && !caps.consoleRelayLogin) gaps.push('mobileConsoleLogin')
  }
  return gaps
}

const channels = CHANNEL_SPECS.filter(channel => channel.kind === 'apikey' && channel.registered !== false)

test('接入清单：API Key 渠道不得新增缺口（限流、思考方言、全平台控制台登录）', () => {
  assert.ok(channels.length >= 10)
  for (const channel of channels) {
    const unexpected = gapsOf(channel).filter(gap => !(KNOWN_GAPS[channel.id] ?? []).includes(gap))
    assert.deepEqual(unexpected, [], `${channel.id} 缺：${unexpected.join('、')}（见 docs/CHANNEL-ONBOARDING.md）`)
  }
})

test('接入清单：已补上的缺口必须从 KNOWN_GAPS 删掉（只减不增）', () => {
  const ids = new Set(channels.map(channel => channel.id))
  for (const [id, listed] of Object.entries(KNOWN_GAPS)) {
    assert.ok(ids.has(id), `KNOWN_GAPS 里的 ${id} 不是已注册 API Key 渠道`)
    const actual = gapsOf(channels.find(channel => channel.id === id))
    const fixed = listed.filter(gap => !actual.includes(gap))
    assert.deepEqual(fixed, [], `${id} 已补上 ${fixed.join('、')}，请从 KNOWN_GAPS 删除`)
  }
})

test('接入清单：控制台登录入口与 Cookie 规则自洽', () => {
  for (const channel of channels) {
    const login = APIKEY_PROVIDERS[channel.id].consoleLogin
    if (!login?.url) continue
    assert.match(login.url, /^https:\/\//, `${channel.id} 登录页必须是 https`)
    // cookieUrls 决定收割范围；缺省只收登录页同源，跨子域会话会漏。
    if (login.cookieUrls) for (const url of login.cookieUrls) assert.match(url, /^https:\/\//, `${channel.id} cookieUrls`)
    // 白名单只在实测确认会话 Cookie 名后才写，必须带 requiredCookie 一起写。
    if (login.cookieNames) assert.ok(login.cookieNames.includes(login.requiredCookie ?? login.cookieNames[0]), `${channel.id} requiredCookie 不在白名单内`)
    if (login.ignoreCookies !== undefined) assert.ok(login.ignoreCookies instanceof RegExp, `${channel.id} ignoreCookies 必须是正则`)
  }
})
