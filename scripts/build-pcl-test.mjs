import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { verifyPack } from './verify-pack.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const output = resolve(root, 'dist')
const report = 'docs/PHANTHY-PCL-ALIGNMENT.md'
const flagFiles = new Set(['lib/channel-specs.js', 'lib/client.js', 'lib/backend.js'])
const npm = process.env.npm_execpath
if (!npm) throw new Error('请使用 npm run build:pcl-test 构建离线测试包')
const pack = (cwd, flags) => JSON.parse(execFileSync(process.execPath,
  [npm, 'pack', '--offline', '--ignore-scripts', '--json', ...flags],
  { cwd, windowsHide: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }))
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const normal = verifyPack(pack(root, ['--dry-run']), manifest)
mkdirSync(output, { recursive: true })
const staging = mkdtempSync(join(output, '.pcl-test-'))
try {
  const paths = new Set([...normal.files.map(file => file.path), report])
  for (const name of paths) {
    if (name === 'package.json') continue
    const source = join(root, name)
    const target = join(staging, name)
    mkdirSync(dirname(target), { recursive: true })
    if (name !== report && !/^lib\/.*\.js$/.test(name)) {
      copyFileSync(source, target)
      continue
    }
    const original = readFileSync(source, 'utf8').replace(/\r\n/g, '\n')
    if (!flagFiles.has(name)) {
      writeFileSync(target, original)
      continue
    }
    const marker = /\bPCL_OFFLINE_BUILD = false\b/g
    assert.equal(original.match(marker)?.length, 1, name + ' 缺少唯一离线构建标记')
    writeFileSync(target, original.replace(marker, 'PCL_OFFLINE_BUILD = true'))
    flagFiles.delete(name)
  }
  assert.equal(flagFiles.size, 0)
  const variant = {
    ...manifest, private: true, version: manifest.version + '-pcl.test.1',
    displayName: 'Unified Router · PCL 离线测试', files: [...manifest.files, report],
  }
  writeFileSync(join(staging, 'package.json'), JSON.stringify(variant, null, 2) + '\n')
  const { managedProvider } = await import(pathToFileURL(join(staging, 'lib/managed-providers/index.js')))
  const spec = managedProvider('phanthy-pcl-test')
  assert.equal(spec?.maxAccounts, 1)
  assert.equal(new URL(spec.baseUrl).hostname, 'pcl-offline.invalid')
  const result = verifyPack(pack(staging, []), variant)
  assert.ok(result.files.some(file => file.path === report))
  const artifact = join(output, result.filename)
  copyFileSync(join(staging, result.filename), artifact)
  console.log(artifact)
  console.log('SHA-256', createHash('sha256').update(readFileSync(artifact)).digest('hex'))
} finally {
  if (dirname(resolve(staging)) !== output) throw new Error('临时目录不在构建范围内')
  rmSync(staging, { recursive: true, force: true })
}
