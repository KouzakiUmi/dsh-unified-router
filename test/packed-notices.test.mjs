import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// CI 和发布都先跑 npm test。用 npm 自己的收录清单核对许可文件，不写入 tgz。
const cwd = fileURLToPath(new URL('../', import.meta.url))
test('npm 发布清单收录所有许可原文和本地来源声明', () => {
  const options = { cwd, encoding: 'utf8', timeout: 30_000 }
  const manifest = execFileSync('npm', ['pack', '--dry-run', '--offline', '--ignore-scripts', '--json'], options)
  execFileSync(process.execPath, ['scripts/check-packed-notices.mjs'], { ...options, input: manifest })
})
