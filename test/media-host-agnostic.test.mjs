// 宿主媒体共享执行器**不得按渠道名分支**（设计 §6.2 / 审查 P1-7）。
// client-channel-agnostic 只证明客户端共享层干净；本用例补宿主侧断言：
// image-registry / media-registry / media-input / media-*-store / media-bindings /
// media-download / media-tools / media-file-route / media-speech 都不认识任何渠道 id。
// 图像注册表的账号绑定执行钩子（execute / resolveContext）与媒体发送器（context.fetch）
// 都由各渠道模块实现，共享层只读声明数据、不按渠道分派。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CHANNEL_SPECS } from '../lib/channel-specs.js'

const LIB_ROOT = fileURLToPath(new URL('../lib/', import.meta.url))
const CHANNEL_IDS = CHANNEL_SPECS.map(spec => spec.id)
const MEDIA_FILES = [
  'image-registry.js',
  'media-registry.js', 'media-input.js', 'media-intent-store.js', 'media-task-store.js',
  'media-bindings.js', 'media-download.js', 'media-tools.js', 'media-file-route.js', 'media-speech.js',
]

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, out)
    else if (name.endsWith('.js')) out.push(path)
  }
  return out
}
function channelAliases() {
  const aliases = new Map()
  for (const path of walk(LIB_ROOT)) {
    const source = readFileSync(path, 'utf8')
    for (const match of source.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*['"`]([^'"`]+)['"`]/g)) {
      if (CHANNEL_IDS.includes(match[2])) aliases.set(match[1], match[2])
    }
  }
  return aliases
}
const isComment = line => /^\s*(\*|\/\/|\/\*)/.test(line)
function dispatchIds(line, aliases) {
  const found = new Set()
  for (const name of [...CHANNEL_IDS, ...aliases.keys()]) {
    const token = CHANNEL_IDS.includes(name) ? `['"\`]${name}['"\`]` : `\\b${name}\\b`
    const patterns = [
      new RegExp(`(===|!==|==|!=)\\s*${token}`),
      new RegExp(`${token}\\s*(===|!==|==|!=)`),
      new RegExp(`case\\s+${token}`),
    ]
    if (patterns.some(pattern => pattern.test(line))) found.add(name)
  }
  return [...found]
}

test('宿主媒体执行器无渠道名字面量 / 常量别名分派', () => {
  const aliases = channelAliases()
  const found = []
  for (const file of MEDIA_FILES) {
    const source = readFileSync(join(LIB_ROOT, file), 'utf8')
    source.split('\n').forEach((line, index) => {
      if (isComment(line)) return
      for (const name of dispatchIds(line, aliases)) found.push(`${file}:${index + 1} → ${name}`)
    })
  }
  assert.deepEqual(found, [], `宿主媒体共享层出现渠道名分派，请改成规格数据 / 能力声明：\n${found.join('\n')}`)
})

test('媒体执行器不内嵌渠道 URL（端点只在规格里）', () => {
  // 共享执行器只消费 spec.request/submit/poll 返回的 url；自身不写死任何上游主机。
  const upstreamHosts = /https?:\/\/[a-z0-9.-]*(agnes|unisound|aliyuncs|dashscope|stepfun|baidu|sensenova|minimax|qwen|trae|qoder)/i
  for (const file of MEDIA_FILES) {
    const source = readFileSync(join(LIB_ROOT, file), 'utf8')
    source.split('\n').forEach((line, index) => {
      if (isComment(line)) return
      assert.ok(!upstreamHosts.test(line), `${file}:${index + 1} 内嵌了渠道上游 URL`)
    })
  }
})
