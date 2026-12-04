import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// CI 和发布都先跑 npm test。用 npm 自己的收录清单核对许可文件，不写入 tgz。
const cwd = fileURLToPath(new URL('../', import.meta.url))
test('npm 发布清单收录所有许可原文和本地来源声明', () => {
  const options = { cwd, encoding: 'utf8', timeout: 30_000 }
  // Windows 的 npm 是 .cmd；直接用正在运行的 npm CLI，不经 shell。
  const cli = process.env.npm_execpath || (process.platform === 'win32' ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js') : '')
  const args = ['pack', '--dry-run', '--offline', '--ignore-scripts', '--json']
  const manifest = cli ? execFileSync(process.execPath, [cli, ...args], options) : execFileSync('npm', args, options)
  const packed = new Set(JSON.parse(manifest)[0].files.map(file => file.path))
  assert.ok(packed.has('docs/credentials.md'), '随包提供 MiniMax Code 登录、模型与签到指引')
  assert.ok(packed.has('docs/AGENT-PROVIDER-PROTOCOL-AUDIT.md'), '随包提供当前客户端发行与接入边界的依据')
  assert.ok(packed.has('scripts/check-client-releases.mjs'), '发行包也能显式运行客户端版本核验')
  for (const piece of ['auth', 'transport', 'checkin', 'login', 'models']) {
    assert.ok(packed.has(`lib/managed-providers/minimax-code-${piece}.js`), `发布包须包含模型调用链的 ${piece}`)
  }
  execFileSync(process.execPath, ['scripts/check-packed-notices.mjs'], { ...options, input: manifest })
})
