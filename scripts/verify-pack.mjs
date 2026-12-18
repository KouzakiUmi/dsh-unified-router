// CI 与 Release 共用的发布包校验：读 `npm pack --json` 的输出（pack.json），
// 核对包名、版本、必需文件与发布范围，并把产物复制到 dist/dsh-unified-router.tgz。
//
// 发布范围以 package.json 的 `files` 为唯一来源：scripts/ 下只放行其中显式列出
// 的文件（如维护命令 check:client-releases），src/ 与 test/ 一律不得打包。
// 旧版把规则手抄在两个工作流里，`files` 新增脚本后两边一起失效（v0.9.2 首次发布失败）。
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

const REQUIRED = [
  'package.json', 'README.md', 'LICENSE', 'NOTICE.md', 'cordis.patch.yml',
  'lib/web-host.js', 'lib/client.js', 'lib/backend.js',
  'vendor/sensenova-token-plan/index.js', 'vendor/workbuddy/index.mjs', 'vendor/channel-pack/LICENSE',
]

export function verifyPack(info, pkg) {
  if (!Array.isArray(info) || info.length !== 1) throw new Error('Expected exactly one npm package')
  // feat/lingxi-desktop-probe is a local experiment, not a release candidate.
  // Keep the guard here (the step shared by CI and Release) so a private
  // branch cannot quietly upload a package. A normal release has no private flag.
  if (pkg.private === true) throw new Error('Private experiment package must not be verified or published as a release asset')
  const pack = info[0]
  if (pack?.name !== 'dsh-unified-router' || typeof pack.version !== 'string' || !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(pack.version)) throw new Error('Unexpected package name/version')
  if (pack.version !== pkg.version) throw new Error('Packed version differs from package.json')
  if (basename(pack.filename) !== pack.filename || pack.filename !== `dsh-unified-router-${pack.version}.tgz`) throw new Error('Unexpected tarball filename')
  const paths = new Set(pack.files.map(file => file.path))
  for (const path of REQUIRED) if (!paths.has(path)) throw new Error(`Missing packaged file: ${path}`)
  const declared = new Set(Array.isArray(pkg.files) ? pkg.files : [])
  const excluded = pack.files.filter(file => /^(src|test)\//.test(file.path)
    || ['lib/browser-relay-server.js', 'lib/pack-slots.js'].includes(file.path)
    || /^lib\/managed-providers\/(?:astudio|teleagent|loomy)/i.test(file.path)
    || /^lib\/managed-providers\/lingxi/i.test(file.path)
    || (/^scripts\//.test(file.path) && !declared.has(file.path))
    || /\.tgz$/.test(file.path) || /\.log$/.test(file.path))
  if (excluded.length) throw new Error(`Packaged files that must be excluded: ${excluded.map(file => file.path).join(', ')}`)
  return pack
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const pack = verifyPack(JSON.parse(readFileSync(process.argv[2] ?? 'pack.json', 'utf8')), JSON.parse(readFileSync('package.json', 'utf8')))
  mkdirSync('dist', { recursive: true })
  copyFileSync(pack.filename, join('dist', 'dsh-unified-router.tgz'))
  console.log(`Verified ${pack.name}@${pack.version}: ${pack.files.length} files -> dist/dsh-unified-router.tgz`)
}
