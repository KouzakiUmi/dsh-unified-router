import assert from 'node:assert/strict'
import test from 'node:test'
import { checkClientReleases } from '../scripts/check-client-releases.mjs'

// 官网某个更新不一定是此处组件更新：需要排除 npm 兼容包、其他产品和旧端。
const win = 'https://sta-volc.xiaohuanxiong.com/office-agent/win/'
const href = 'https://cnnorth4-cloudide-marketplace.obs.cn-north-4.myhuaweicloud.com/codearts/work/latest/'
const wb = 'https://download.codebuddy.cn/workbuddy/saas/win32-x64-user/WorkBuddy-win32-x64-user-'
const update = (name, version, date = '2026年12月3日') => `<Update label="${date}" description="${name} ${version}">`
const wbRow = (v, file = v, build = '46730741') => `<tr><td><code>v${v}</code></td><td>2026-12-18</td><td><a href="${wb}${file}.${build}-396a5079.exe">Windows</a></td></tr>`
const cliMeta = (version = '1.2.9') => ({ latest: version, files: ['', '-legacy'].map(suffix => ({
  os: 'windows', arch: 'amd64', sha256: 'a'.repeat(64),
  url: `https://static.qoder.com.cn/qoder-cli-cn/releases/${version}/qoderclicn-windows-x64${suffix}.zip`,
})) })
const raccoon = (version = '1.4.0') => new Response(null, { status: 307, headers: { location: win + encodeURIComponent(`商汤小浣熊-${version}-x64.exe`) } })
const traeLatest = (version = '3.4.46') => Response.json({ success: true, status: 'success', data: { manifest: { win32: { versions: [{
  region: 'cn', arch: 'x64', version,
  url: `https://lf-cdn.trae.com.cn/obj/trae-com-cn/pkg/app/releases/stable/2.3.127174/win32/TRAE_CN-Setup-x64.exe`,
}] } } } })

function fixtures() {
  return {
    'xiaohuanxiong.com': raccoon(),
    'www.codebuddy.cn': new Response(`<h2>5.14.x（灰度）</h2>${wbRow('5.13.2')}${wbRow('5.11.3', '5.11.3', '43806934')}`),
    'docs.qwenwork.cn': new Response(update('千问办公', '2.10.0', '2026年12月29日')),
    'changelog.qoder.cn': new Response(update('Qoder', '0.6.14', '2026年12月31日')),
    'static.qoder.com.cn': Response.json(cliMeta()),
    'api.trae.cn': traeLatest(),
    'codearts.huaweicloud.com': new Response(`<a href="https://example.invalid/codearts/ai/latest/IDE-26.12.400.exe"></a><a href="${href}CodeArts-0.3.1-5469f13-x64-prod.exe"></a>`),
  }
}

async function run(overrides = {}) {
  const pages = Object.assign(fixtures(), overrides), seen = []
  const rows = await checkClientReleases(async (url, init) => {
    const { protocol, host } = new URL(url)
    seen.push({ host, protocol, init })
    if (typeof pages[host] === 'function') return pages[host]()
    return pages[host]
  })
  assert.equal(seen.length, Object.keys(pages).length, '一次读取各自的发行证据，不跟随下载或重试')
  for (const { host, protocol, init } of seen) {
    assert.equal(protocol, 'https:'); assert.deepEqual([init.redirect, init.credentials], ['manual', 'omit'])
    assert.equal(init.method, host === 'xiaohuanxiong.com' ? 'HEAD' : 'GET')
    assert.equal(init.headers, undefined); assert.equal(init.body, undefined); assert.ok(init.signal instanceof AbortSignal)
  }
  return Object.fromEntries(rows.map(r => [r.id, r]))
}

test('国内发行核验按实际组件取证：不把灰度、IDE、npm 或历史行当作正式版', async () => {
  const rows = await run()
  assert.equal(Object.keys(rows).length, 7)
  assert.ok(Object.values(rows).every(r => r.status === 'unchanged' && r.version === r.baseline))
  assert.equal(rows.workbuddy.version, '5.13.2.46730741'); assert.equal(rows.qwenwork.date, '2026-12-29')
  assert.equal(rows.codearts.version, '0.3.1'); assert.equal(rows['qodercn-cli'].version, '1.2.9')
  assert.equal(rows.trae.version, '3.4.46')
  const newer = await run({ 'xiaohuanxiong.com': raccoon('1.5.0'), 'docs.qwenwork.cn': new Response(update('千问办公', '2.11.0')),
    'www.codebuddy.cn': new Response(wbRow('5.13.2', '5.13.2', '46730742')) })
  assert.deepEqual([newer.raccoon.status, newer.raccoon.version, newer.raccoon.baseline], ['changed', '1.5.0', '1.4.0'])
  assert.equal(newer.qwenwork.status, 'changed')
  assert.deepEqual([newer.workbuddy.status, newer.workbuddy.version], ['changed', '5.13.2.46730742'])
})

test('撤回、换域、错组件、坏摘要或歧义不是可升级依据，不回填旧号', async () => {
  const cli = cliMeta(); cli.files[0].sha256 = 'not-a-digest' // 同架构 legacy 包的摘要不能替代当前原生包。
  const rows = await run({
    'xiaohuanxiong.com': Response.redirect('https://third-party.invalid/office-agent/win/x.exe'),
    'www.codebuddy.cn': new Response(wbRow('5.13.2', '5.11.3') + wbRow('5.11.3', '5.11.3', '43806934')),
    'docs.qwenwork.cn': new Response(update('千问办公', '2.11.0-preview') + '\n' + update('千问办公', '2.10.0')),
    'changelog.qoder.cn': new Response(update('Qoder IDE', '1.42.2')),
    'static.qoder.com.cn': Response.json(cli),
    'api.trae.cn': Response.json({ success: true, status: 'success', data: { manifest: { win32: { versions: [] } } } }),
    'codearts.huaweicloud.com': new Response(`<a href="${href}CodeArts-0.3.1-5469f13-x64-prod.exe"><a href="${href}CodeArts-0.3.2-deadbee-x64-prod.exe">`),
  })
  assert.ok(Object.values(rows).every(r => r.status === 'unknown' && !Object.hasOwn(r, 'version')))
})

test('失败只影响一个来源，错误文本不外泄；响应限长并取消未读流', async () => {
  let cancelled = false
  const oversized = new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(512 * 1024 + 1)) }, cancel() { cancelled = true },
  }, { highWaterMark: 0 }))
  const rows = await run({
    'docs.qwenwork.cn': oversized, 'www.codebuddy.cn': () => { throw new Error('fixture-sensitive-diagnostic') },
    'changelog.qoder.cn': new Response(update('Qoder', '0.6.2', '2026年2月30日')),
  })
  assert.ok(cancelled); assert.ok(!JSON.stringify(rows).includes('fixture-sensitive'))
  for (const id of ['qwenwork', 'workbuddy', 'qodercn']) assert.equal(rows[id].status, 'unknown')
  assert.equal(rows.raccoon.status, 'unchanged')
})
