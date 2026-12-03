// `scripts/strip-comments.mjs` 的回归：注释剥离必须只吃**真正的**注释。
//
// 真实事故：旧实现用 `replace(/\/\*[\s\S]*?\*\//g)` 剥离块注释，源码里只要出现
// 字符串中的 `/*`（URL、文档片段、正则字面量），它就会从那个假起点一路吞到下一个
// `*/`，把中间的真实声明一并抹掉 —— `check:residue` 于是把仍在定义的符号误报成
// 「已删除、却仍被引用」。另一个坑是模块说明符：`from './sse-frames.js'` 里的
// `frames` 会被当成标识符引用。
import test from 'node:test'
import assert from 'node:assert/strict'
import { stripComments } from '../scripts/strip-comments.mjs'

const hasDeclaration = (text, name) =>
  new RegExp(`^(?:export\\s+)?(?:const|let|var|function)\\s+${name}\\b`, 'm').test(text)

test('字符串里的 `/*` 不能吞掉后面的真实声明', () => {
  const source = [
    "const note = '见 /* 文档 */ 与 http://example.com'",
    'let survivor = 1',
  ].join('\n')
  const stripped = stripComments(source)
  assert.ok(hasDeclaration(stripped, 'survivor'), '字符串之后的声明必须保留')
  assert.match(stripped, /survivor = 1/)
})

test('模板串与正则字面量里的注释字符不影响剥离', () => {
  const source = [
    'const url = `https://x/${1}`',
    "const path = 'a/*b'",
    'const pattern = /\\/\\*[^]*?\\*\\//g',
    'function afterAll() {}',
  ].join('\n')
  const stripped = stripComments(source)
  assert.ok(hasDeclaration(stripped, 'afterAll'), '正则与模板串之后的声明必须保留')
})

test('真正的注释仍然被剥离（含行尾与成块）', () => {
  const source = [
    '// 行注释',
    'const a = 1 // 行尾注释',
    '/* 块注释\n多行 */',
    'const b = 2',
  ].join('\n')
  const stripped = stripComments(source)
  assert.doesNotMatch(stripped, /行注释|块注释/)
  assert.equal(hasDeclaration(stripped, 'a'), true)
  assert.equal(hasDeclaration(stripped, 'b'), true)
})

test('除号不会被误判成正则起点而吞掉后续代码', () => {
  const source = [
    'const half = total / 2',
    'let kept = 3',
  ].join('\n')
  const stripped = stripComments(source)
  assert.ok(hasDeclaration(stripped, 'kept'), '除号之后的声明必须保留')
  assert.match(stripped, /total \/ 2/)
})
