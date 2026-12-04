import test from 'node:test'
import assert from 'node:assert/strict'
import { unresolvedRedistribution, assertRedistributionAllowed } from '../scripts/check-redistribution-gate.mjs'

test('公开分发闸门：NOTICE 未决授权逐项列出并拒绝', () => {
  const notice = [
    '| Qoder WASM | **未核实该二进制的独立再分发授权** |',
    '| 云知声医疗文书分类提示词 | 未查到提示词的再分发许可 |',
    '| 云知声通用 OCR 提示词 | 未查到再分发许可 |',
  ].join('\n')
  assert.deepEqual(unresolvedRedistribution(notice), [
    'qoder-auth-wasm', 'unisound-medical-prompt', 'unisound-ocr-prompt',
  ])
  assert.throws(() => assertRedistributionAllowed(notice), /禁止公开分发/)
})

test('公开分发闸门：已解决或本仓自有不阻止本地工作', () => {
  assert.deepEqual(unresolvedRedistribution('所有材料均为本项目自有或已取得授权'), [])
  assert.equal(assertRedistributionAllowed('所有材料均为本项目自有或已取得授权'), true)
})
