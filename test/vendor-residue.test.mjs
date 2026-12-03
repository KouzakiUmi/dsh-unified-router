// `scripts/check-vendor-residue.mjs` 的回归：它必须**不报**仍在引用的正常代码，
// 也要**照报**真正的残留。真实事故有两个方向相反的缺陷：
//
// ① 注释剥离吞掉真实声明 → 仍在定义的符号被误报「已删除」（见 strip-comments 用例）；
// ② 模块说明符被当成引用 → `from './sse-frames.js'` 让已删除的 `frames` 看起来仍被引用。
//
// 这里用仓库里的真实文件核一个可验证的事实：`loomy-login.js` 与 `loomy-route.js`
// 已删除，任何文件都不该再 import 它们；同时 `sse-frames.js` 仍被正常 import，
// 说明说明符剥离没有把正常依赖也一起抹掉。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripComments } from '../scripts/strip-comments.mjs'

// 仓库路径含空格，必须用 fileURLToPath 而不是手剥 URL pathname。
const root = fileURLToPath(new URL('..', import.meta.url))
const dirs = ['lib', 'src', 'vendor/channel-pack/src']
const files = []
function walk(dir) {
  const full = join(root, dir)
  if (!existsSync(full)) return
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`
    if (entry.isDirectory()) walk(rel)
    else if (/\.(js|ts)$/.test(entry.name)) files.push(rel)
  }
}
for (const dir of dirs) walk(dir)

const dropSpecifiers = text => text
  .replace(/\bfrom\s*(['"])[^'"\n]*\1/g, 'from ""')
  .replace(/\bimport\s*(['"])[^'"\n]*\1/g, 'import ""')

test('1.x Loomy 模块已从源码树移除，且没有任何文件再引用它们', () => {
  for (const gone of ['lib/managed-providers/loomy-login.js', 'lib/managed-providers/loomy-route.js']) {
    assert.equal(existsSync(join(root, gone)), false, `${gone} 应已删除`)
  }
  assert.equal(existsSync(join(root, 'vendor/channel-pack/src/loomy-login-entry.ts')), false)
  for (const file of files) {
    const stripped = stripComments(readFileSync(join(root, file), 'utf8'))
    assert.doesNotMatch(stripped, /loomy-login|loomy-route|loomy-wechat|loomy-oauth|loomy-sign/, file)
  }
})

test('模块说明符不参与标识符匹配，但真实 import 仍可见', () => {
  const file = files.find(name => name.endsWith('codearts-stream.js'))
  const source = readFileSync(join(root, file), 'utf8')
  const stripped = dropSpecifiers(stripComments(source))
  // 说明符里的 `sse-frames` 不该出现在剥离后的文本里……
  assert.doesNotMatch(stripped, /sse-frames/)
  // ……但 import 语句本身还在（绑定名没被抹掉）。
  assert.match(stripped, /import \{[^}]*readSseFrames[^}]*\} from ""/)
})
