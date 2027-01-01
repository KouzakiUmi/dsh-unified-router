// 维护命令只比较公开发行。结果不是安装指令、运行参数，也不证明账号或模型兼容。
import { pathToFileURL } from 'node:url'

const semver = String.raw`(?:0|[1-9]\d{0,3})\.(?:0|[1-9]\d{0,3})\.(?:0|[1-9]\d{0,3})`
const exactVersion = new RegExp(`^${semver}$`)
const fail = () => { throw new Error('无法核对公开发行数据') }
const maxBytes = 512 * 1024

function datedUpdate(text, product) {
  // 厂商 MDX 日志按日期倒排。首项含糊或变成预览版时，不能把后面的旧项报成最新版。
  const tag = text.match(/^\s*<Update\b[^>\n]{1,360}>/m)?.[0]
  const version = tag?.match(new RegExp(`\\bdescription="${product} (${semver})"`))?.[1]
  const date = tag?.match(/\blabel="(\d{4})年(\d{1,2})月(\d{1,2})日"/)
  if (!version || !date) fail()
  const iso = `${date[1]}-${date[2].padStart(2, '0')}-${date[3].padStart(2, '0')}`
  if (!isDate(iso)) fail()
  return { version, date: iso }
}

function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const dt = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(+dt) && dt.toISOString().slice(0, 10) === value
}

function cliRelease(text) {
  const manifest = JSON.parse(text), version = manifest?.latest
  if (typeof version !== 'string' || !exactVersion.test(version) || !Array.isArray(manifest.files)) fail()
  const archive = `https://static.qoder.com.cn/qoder-cli-cn/releases/${version}/qoderclicn-windows-x64.zip`
  const files = manifest.files.filter(f => f?.os === 'windows' && f.arch === 'amd64' && f.url === archive)
  if (files.length !== 1 || typeof files[0].sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(files[0].sha256)) fail()
  return { version }
}

function workBuddyArchive(text) {
  const row = text.match(/<tr\b[^>]*>\s*<td\b[^>]*>\s*<code>v[^<]{1,50}<\/code>[\s\S]{0,6500}?<\/tr>/i)?.[0]
  const cells = row?.match(new RegExp(`<code>v(${semver})</code>\\s*</td>\\s*<td>(\\d{4}-\\d{2}-\\d{2})</td>`, 'i'))
  if (!cells || !isDate(cells[2])) fail()
  const version = cells[1]
  const builds = new Set()
  const filename = new RegExp(`^/workbuddy/saas/win32-x64-user/WorkBuddy-win32-x64-user-${version.replaceAll('.', '\\.')}\\.(\\d{1,12})-[a-f0-9]+\\.exe$`)
  for (const [, value] of row.matchAll(/\bhref="(https:\/\/[^"<>\s]{1,512})"/g)) {
    const url = new URL(value)
    if (!['https://download.codebuddy.cn', 'https://acc-1258344699.cos.ap-guangzhou.myqcloud.com'].includes(url.origin)
        || url.username || url.password || url.search || url.hash) continue
    const build = url.pathname.match(filename)?.[1]
    if (build) builds.add(build)
  }
  if (builds.size !== 1) fail()
  return { version: `${version}.${[...builds][0]}`, date: cells[2] }
}

function codeArtsDesktop(text) {
  const artifact = new RegExp(`\\bhref="https://cnnorth4-cloudide-marketplace\\.obs\\.cn-north-4\\.myhuaweicloud\\.com/codearts/work/latest/CodeArts-(${semver})-[a-f0-9]+-x64-prod\\.exe"`, 'g')
  const versions = new Set([...text.matchAll(artifact)].map(match => match[1]))
  if (versions.size !== 1) fail()
  return { version: [...versions][0] }
}

function traeLatest(text) {
  // 官方版本接口直接给国内 Windows x64 的稳定版；不采信滞后更新日志、SOLO、CLI 或其它地区。
  const json = JSON.parse(text)
  if (json?.success !== true || json?.status !== 'success') fail()
  const rows = json?.data?.manifest?.win32?.versions
  if (!Array.isArray(rows)) fail()
  const matches = rows.filter(row => row?.region === 'cn' && row?.arch === 'x64' && typeof row.version === 'string')
  if (matches.length !== 1 || !exactVersion.test(matches[0].version)) fail()
  const url = new URL(matches[0].url)
  if (url.origin !== 'https://lf-cdn.trae.com.cn' || !url.pathname.includes('/releases/stable/')) fail()
  return { version: matches[0].version }
}

function raccoonDownload(response) {
  if (![301, 302, 303, 307, 308].includes(response.status)) fail()
  const target = new URL(response.headers.get('location'))
  if (target.origin !== 'https://sta-volc.xiaohuanxiong.com' || target.search || target.hash || target.username || target.password) fail()
  const version = decodeURIComponent(target.pathname).match(new RegExp(`^/office-agent/win/商汤小浣熊-(${semver})-x64\\.exe$`))?.[1]
  if (!version) fail()
  return { version }
}

// baseline 是上次核实的同一发行渠道，与应用发给服务端的参数无关。
const sources = [
  ['raccoon', 'Windows x64 官方下载', '1.4.0', 'https://xiaohuanxiong.com/download/catalog?platform=windows-x64', raccoonDownload, 'HEAD'],
  ['workbuddy', '国内 Windows x64 正式版归档与构建', '5.13.2.46730741', 'https://www.codebuddy.cn/docs/workbuddy/Download-History', workBuddyArchive],
  ['qwenwork', '国内桌面更新日志', '2.10.0', 'https://docs.qwenwork.cn/release-notes/desktop.md', text => datedUpdate(text, '千问办公')],
  ['qodercn', '国内桌面更新日志', '0.6.14', 'https://changelog.qoder.cn/app.md', text => datedUpdate(text, 'Qoder')],
  ['qodercn-cli', '国内原生 Windows x64 CLI（不是 npm 或内置 worker）', '1.2.9', 'https://static.qoder.com.cn/qoder-cli-cn/channels/manifest.json', cliRelease],
  ['trae', '国内 Windows x64 官方稳定版接口（不是旧 SOLO）', '3.4.46', 'https://api.trae.cn/icube/api/v1/native/version/trae/cn/latest', traeLatest],
  ['codearts', '国内桌面 Beta / work（不是 IDE 或市场插件）', '0.3.1', 'https://codearts.huaweicloud.com/download.html', codeArtsDesktop],
]

async function boundedText(response, signal) {
  if (response.status !== 200 || Number(response.headers.get('content-length')) > maxBytes || !response.body) fail()
  const reader = response.body.getReader(), chunks = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) fail()
      chunks.push(value)
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))
  } finally { reader.releaseLock() }
}

export async function checkClientReleases(fetcher = globalThis.fetch) {
  return Promise.all(sources.map(async ([id, component, baseline, url, parse, method = 'GET']) => {
    const signal = AbortSignal.timeout(12_000), identity = { id, component, baseline, source: url }
    let response
    try {
      response = await fetcher(url, { method, signal, redirect: 'manual', credentials: 'omit' })
      if (response.redirected || (response.url && response.url !== url)) fail()
      const result = parse(method === 'HEAD' ? response : await boundedText(response, signal))
      return { ...identity, status: result.version === baseline ? 'unchanged' : 'changed', ...result }
    } catch { return { ...identity, status: 'unknown' } }
    finally { await response?.body?.cancel().catch(() => {}) }
  }))
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const rows = await checkClientReleases()
  console.log(JSON.stringify(rows, null, 2))
  process.exitCode = rows.some(row => row.status === 'unknown') ? 2 : Number(rows.some(row => row.status === 'changed'))
}
