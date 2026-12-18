// 发布包校验与 package.json `files` 一致：files 列出的 scripts/ 文件放行，其余 scripts/、src/、test/ 拒绝。
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyPack } from '../scripts/verify-pack.mjs'

const cwd = fileURLToPath(new URL('../', import.meta.url))
const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))

test('当前发布清单的校验：正式构建通过，私有灵犀实验分支必须被拒绝', () => {
  const cli = process.env.npm_execpath || (process.platform === 'win32' ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js') : '')
  const args = ['pack', '--dry-run', '--offline', '--ignore-scripts', '--json']
  const out = cli ? execFileSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' }) : execFileSync('npm', args, { cwd, encoding: 'utf8' })
  if (pkg.private === true) {
    assert.throws(() => verifyPack(JSON.parse(out), pkg), /Private experiment package must not be verified or published/)
    assert.throws(() => verifyPack(JSON.parse(out), { ...pkg, private: false }), /must be excluded: .*lib\/managed-providers\/lingxi/i)
  } else {
    assert.equal(pkg.private, undefined)
    assert.equal(verifyPack(JSON.parse(out), pkg).version, pkg.version)
  }
})

test('scripts/ 只放行 files 显式列出的文件', () => {
  const base = { name: 'dsh-unified-router', version: pkg.version, filename: `dsh-unified-router-${pkg.version}.tgz` }
  const required = ['package.json', 'README.md', 'LICENSE', 'NOTICE.md', 'cordis.patch.yml', 'lib/web-host.js', 'lib/client.js', 'lib/backend.js',
    'vendor/sensenova-token-plan/index.js', 'vendor/workbuddy/index.mjs', 'vendor/channel-pack/LICENSE']
  const pack = extra => [{ ...base, files: [...required, ...extra].map(path => ({ path })) }]
  const declared = { ...pkg, private: false, files: ['lib', 'scripts/check-client-releases.mjs'] }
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
  if (pkg.private === true) assert.throws(() => verifyPack(pack(['lib/managed-providers/lingxi.js']), declared), /must be excluded/)
  assert.throws(() => verifyPack(pack([]).map(p => ({ ...p, files: p.files.slice(1) })), declared), /Missing packaged file/)
})
