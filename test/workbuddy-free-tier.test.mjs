// 免费档折叠回归：`<base>-free` 不是独立模型，它是该行的价格事实。
//
// 真实数据（本机 `workbuddy-catalog.json`，2026-12-01 上游 `/v3/config` 真拉）：
//   hy4flash-free  rate 0     free true
//   hy4flash       rate 0.03  free false
// 旧实现把两行都发布出去，模型选择器里出现两个「Hy4 flash」。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mergeFreeTierRows } from '../lib/workbuddy.js'

const row = (id, rate, extra = {}) => ({ id, name: id, rate, ...extra })

test('hy4flash-free 折叠进 hy4flash，只留一行且带 freeTier', () => {
  const merged = mergeFreeTierRows([
    row('hy4flash-free', 0, { free: true }),
    row('hy4flash', 0.03),
  ])
  assert.deepEqual(merged.map(entry => entry.id), ['hy4flash'])
  assert.equal(merged[0].freeTier, true, '合并行标记「有免费额度面」')
  assert.equal(merged[0].rate, 0.03, '保留付费行的价格')
  assert.equal(merged[0].free, undefined, '付费行不谎报免费')
})

test('上游只下发免费行时保留该行并标 free', () => {
  const merged = mergeFreeTierRows([row('hy4flash-free', 0, { free: true })])
  assert.deepEqual(merged.map(entry => entry.id), ['hy4flash-free'], '没有付费孪生 → 原样保留')
})

test('付费行 rate 为 0 时合并后仍标 free', () => {
  const merged = mergeFreeTierRows([row('hy4flash-free', 0), row('hy4flash', 0)])
  assert.equal(merged.length, 1)
  assert.equal(merged[0].free, true, 'rate 0 就是免费')
  assert.equal(merged[0].freeTier, true)
})

test('不带 -free 后缀的模型不受影响', () => {
  const input = [row('hy4std', 0.29), row('glm-5.3', 0.69)]
  assert.deepEqual(mergeFreeTierRows(input), input)
})

test('不修改入参', () => {
  const input = [row('hy4flash-free', 0, { free: true }), row('hy4flash', 0.03)]
  const copy = JSON.parse(JSON.stringify(input))
  mergeFreeTierRows(input)
  assert.deepEqual(input, copy, '合并返回新数组/新对象，不动调用方的数据')
})

test('真实缓存形状：17 行折叠为 16 行，hy4flash 只出现一次', () => {
  const cached = [
    ['auto', 0], ['hy4std', 0.29], ['hy4flash-free', 0], ['hy4flash', 0.03],
    ['deepseek-v4.1-flash', 0.11], ['glm-5.4', 0.69], ['glm-5.3', 0.69],
    ['glm-5.3-flash', 0.08], ['glm-5.2', 0.79], ['space-bunny', 0.08],
    ['minimax-m3.1-flash', 0.08], ['kimi-k3.1-pro', 0.97], ['kimi-k3-1', 1.62],
    ['kimi-k2.8-preview', 0.77], ['deepseek-v4-pro', 0.51], ['step-5', 0.33],
    ['mimo-v2.6-pro', 0.13],
  ].map(([id, rate]) => row(id, rate))
  const merged = mergeFreeTierRows(cached)
  assert.equal(merged.length, cached.length - 1, '少一条（折叠掉 -free）')
  assert.equal(merged.filter(entry => entry.id.includes('hy4flash')).length, 1)
  assert.equal(merged.find(entry => entry.id === 'hy4flash').freeTier, true)
})