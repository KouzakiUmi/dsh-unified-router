import test from 'node:test'
import assert from 'node:assert/strict'
import { archivedClient } from './archived-client.mjs'
import vm from 'node:vm'

const source = archivedClient('teleagent')
const react = {
  createElement: (type, props, ...children) => ({ type, props, children: children.flat(Infinity) }),
}
const context = { URL, window: { __ModuleLoader__: { load(spec) { spec.factory(() => react) } } } }
vm.runInNewContext(source.replace("return { name: 'dsh-unified-router',",
  "globalThis.channel = providerById('teleagent'); globalThis.panel = AccountsPanel; return { name: 'dsh-unified-router',"), context)
const view = (accounts = []) => context.channel.accounts(context.channel.snapshot.fromRead([
  { provider: 'teleagent', accounts, authMethods: ['credential'] },
  { provider: 'teleagent', models: [] },
], {}))
const account = (id, serviceInfo, extra = {}) => ({
  id, name: id, source: 'browser', enabled: true, signedIn: true, windows: [], balance: null, serviceInfo, ...extra,
})
const labels = row => row.tags.filter(Boolean).map(([label]) => label).join(' ')
test('TeleAgent 当日用量独立展示，真实零保留，不带会话内容或缺失项目', () => {
  const daily = { date: '2026-12-12', pointsUsed: 0, callCount: 5, taskCount: -1, prompt: 'NEVER_DISPLAY' }
  const { rows } = view([account('甲', { daily }), account('乙', { daily, unavailable: ['overview'] })])
  const group = rows[0].groups[0]
  assert.match(group.title, /2026-12-12/)
  assert.equal(group.items[0].value, '0')
  assert.equal(group.items[1].value, '5')
  assert.doesNotMatch(JSON.stringify(rows), /NEVER_DISPLAY|任务数/)
  assert.equal(rows[1].groups.length, 0)
  assert.match(labels(rows[1]), /用量读取失败/)
})
const nodes = tree => tree && typeof tree === 'object' ? [tree, ...tree.children.flatMap(nodes)] : []

test('TeleAgent 设置只链接官方公开页面，文案随宿主能力保留可用的登录方式', () => {
  const empty = view()
  const tree = context.panel(empty, { providerId: 'teleagent', isPending: () => false, more: {} })
  const links = nodes(tree).filter(node => node.type === 'a')
  assert.deepEqual(links.map(node => node.children[0]), ['TeleAgent 官网', '用量统计说明', '订阅协议', '用户协议', '隐私政策'])
  for (const { props } of links) {
    assert.match(props.href, /^https:\/\/(?:ta\.teleai\.com\.cn\/|www\.teleai\.com\.cn\/doc\/[\w-]+\/[\w-]+)$/)
    assert.equal(props.rel, 'noopener noreferrer')
  }
  assert.equal(new Set(links.map(node => node.props.href)).size, links.length)
  const rendered = nodes(tree).flatMap(node => node.children.filter(value => typeof value === 'string')).join('')
  assert.match(rendered, /粘贴凭据/)
  assert.doesNotMatch(rendered + context.channel.caps.loginFailure, /先扣|转接|导入本机|浏览器登录|已同意/)
})

test('TeleAgent 逐账号显示已确认的并发、计量、待确认协议及体验偏好，查看不会代签', () => {
  const { rows } = view([
    account('甲', { concurrency: 0, billing: 'token', improvement: false, pending: ['privacy_notice', 'safety_compliance'], suspended: true }),
    account('乙', { concurrency: 6, billing: 'metering', improvement: true, pending: ['internal_specification'] }),
    account('丙', { concurrency: null }),
    account('丁'),
  ])
  const [a, b, c, d] = rows.map(labels)
  assert.match(a, /待确认.*隐私告知.*安全合规/)
  assert.match(a, /套餐已暂停.*Token 计量.*核对官方用量.*并发上限 0.*体验改进已关闭/)
  assert.match(b, /内部规范.*服务端计量.*并发上限 6.*体验改进已开启/)
  assert.doesNotMatch(b, /套餐已暂停|隐私告知/)
  assert.match(c, /并发不限/)
  assert.doesNotMatch(d, /并发|计量|体验改进|待确认|套餐已暂停/)
  assert.ok(rows.every(row => !row.consent))
})

test('TeleAgent 分项失败不沿用对应旧状态，未知枚举不外泄，登录过期与额度错误分别提示', () => {
  const prior = { billing: 'token', improvement: true, suspended: true, pending: ['privacy_notice', 'NEVER_DISPLAY'] }
  const { rows } = view([
    account('甲', { ...prior, unavailable: ['settings', 'agreements', 'benefits', 'NEVER_DISPLAY'], concurrency: 5 }),
    account('乙', { pending: ['NEVER_DISPLAY'], billing: 'NEVER_DISPLAY', concurrency: -1 }),
    account('丙', prior, { signedIn: false, error: 'auth_expired' }),
    account('丁', prior, { error: 'upstream_error' }),
  ])
  const [failed, unknown, expired, stale] = rows.map(labels)
  assert.match(failed, /并发上限 5.*设置、协议、权益读取失败.*刷新额度/)
  assert.doesNotMatch(unknown, /并发|计量|待确认/)
  assert.match(expired, /重新登录/)
  assert.match(stale, /刷新额度/)
  assert.doesNotMatch([failed, unknown, expired, stale].join(' '), /NEVER_DISPLAY|隐私告知|体验改进|套餐已暂停|Token 计量/)
})
