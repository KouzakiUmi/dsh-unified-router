// 发布包校验与 package.json `files` 一致：files 列出的 scripts/ 文件放行，其余 scripts/、src/、test/ 拒绝。
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { verifyPack } from '../scripts/verify-pack.mjs'

const cwd = fileURLToPath(new URL('../', import.meta.url))
const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))

test('当前发布清单通过 CI / Release 共用的校验', () => {
  const cli = process.env.npm_execpath || (process.platform === 'win32' ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js') : '')
  const args = ['pack', '--dry-run', '--offline', '--ignore-scripts', '--json']
  const out = cli ? execFileSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' }) : execFileSync('npm', args, { cwd, encoding: 'utf8' })
  assert.equal(verifyPack(JSON.parse(out), pkg).version, pkg.version)
})

test('scripts/ 只放行 files 显式列出的文件', () => {
  const base = { name: 'dsh-unified-router', version: pkg.version, filename: `dsh-unified-router-${pkg.version}.tgz` }
  const required = ['package.json', 'README.md', 'LICENSE', 'NOTICE.md', 'cordis.patch.yml', 'lib/web-host.js', 'lib/client.js', 'lib/backend.js',
    'vendor/sensenova-token-plan/index.js', 'vendor/workbuddy/index.mjs', 'vendor/channel-pack/LICENSE']
  const pack = extra => [{ ...base, files: [...required, ...extra].map(path => ({ path })) }]
  const declared = { ...pkg, files: ['lib', 'scripts/check-client-releases.mjs'] }
  assert.doesNotThrow(() => verifyPack(pack(['scripts/check-client-releases.mjs']), declared))
  assert.throws(() => verifyPack(pack(['scripts/build.mjs']), declared), /must be excluded/)
  assert.throws(() => verifyPack(pack(['src/backend.ts']), declared), /must be excluded/)
  assert.equal(pkg.dependencies?.ws, undefined)
  for (const path of ['lib/browser-relay-server.js', 'lib/pack-slots.js']) {
    assert.throws(() => verifyPack(pack([path]), declared), /must be excluded/)
  }
  for (const module of ['astudio.js', 'teleagent.js', 'teleagent-account.js', 'loomy.js', 'loomy-sms.js']) {
    assert.throws(() => verifyPack(pack(['lib/managed-providers/' + module]), declared), /must be excluded/)
  }
  assert.throws(() => verifyPack(pack([]).map(p => ({ ...p, files: p.files.slice(1) })), declared), /Missing packaged file/)
})

test('隔离发布包可加载宿主入口与客户端工厂，不依赖源码树补文件', async t => {
  const cli = process.env.npm_execpath || (process.platform === 'win32' ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js') : '')
  const args = ['pack', '--dry-run', '--offline', '--ignore-scripts', '--json']
  const out = cli ? execFileSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' }) : execFileSync('npm', args, { cwd, encoding: 'utf8' })
  const files = verifyPack(JSON.parse(out), pkg).files.map(file => file.path)
  const dir = mkdtempSync(join(tmpdir(), 'unified-router-pack-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const file of files) {
    const target = join(dir, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(cwd, file), target)
  }
  const host = await import(pathToFileURL(join(dir, 'lib/web-host.js')).href)
  assert.equal(host.name, 'dsh-unified-router')
  assert.equal(typeof host.apply, 'function')
  const { MANAGED_PROVIDER_IDS } = await import(pathToFileURL(join(dir, 'lib/rpc.js')).href)
  const { loadManagedProvider } = await import(pathToFileURL(join(dir, 'lib/managed-providers/load.js')).href)
  for (const id of MANAGED_PROVIDER_IDS) assert.equal((await loadManagedProvider(id)).id, id)
  assert.equal(await loadManagedProvider('loomy'), undefined)
  // 模拟发布缺少某一渠道的浏览器登录子模块，宿主和其它适配器仍须可用。
  const broken = join(dir, 'isolated')
  for (const file of files) {
    if (file === 'lib/managed-providers/quwork-login.js') continue
    mkdirSync(dirname(join(broken, file)), { recursive: true })
    copyFileSync(join(cwd, file), join(broken, file))
  }
  const isolated = await import(pathToFileURL(join(broken, 'lib/web-host.js')).href)
  assert.equal(typeof isolated.apply, 'function')
  const loader = await import(pathToFileURL(join(broken, 'lib/managed-providers/load.js')).href)
  await assert.rejects(loader.loadManagedProvider('quwork'), /quwork-login/)
  assert.equal((await loader.loadManagedProvider('qwenwork')).id, 'qwenwork')
  let client
  const react = { createElement: () => ({}), useState: () => [], useRef: () => ({}), useEffect: () => {} }
  vm.runInNewContext(readFileSync(join(dir, 'lib/client.js'), 'utf8'), {
    URL, AbortController, AbortSignal, navigator: {},
    window: { __ModuleLoader__: { load(spec) { client = spec.factory(() => react) } } },
  })
  assert.equal(client.name, 'dsh-unified-router')
  assert.equal(typeof client.apply, 'function')
  assert.equal(typeof client.createRouterStore, 'function')
})
