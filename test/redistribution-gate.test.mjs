import test from 'node:test'
import assert from 'node:assert/strict'
import { unresolvedRedistribution, assertRedistributionAllowed } from '../scripts/check-redistribution-gate.mjs'

const separateNotice = [
  '## 不适用本项目 MIT 的第三方材料',
  '### Qoder WASM 二进制',
  '本项目 MIT 不覆盖该二进制',
  '### 云知声医疗文书分类提示词',
  '本项目 MIT 不覆盖该提示词',
  '### 云知声通用 OCR 提示词',
  '本项目 MIT 不覆盖该提示词',
].join('\n')

test('公开分发闸门：三类第三方材料单独列示且不覆盖 MIT 时通过', () => {
  assert.deepEqual(unresolvedRedistribution(separateNotice), [])
  assert.equal(assertRedistributionAllowed(separateNotice), true)
})

test('公开分发闸门：缺少任一单独声明时拒绝', () => {
  assert.deepEqual(unresolvedRedistribution(separateNotice.replace('### 云知声通用 OCR 提示词', '')), ['unisound-ocr-prompt'])
  assert.deepEqual(unresolvedRedistribution('本项目 MIT'), ['qoder-auth-wasm', 'unisound-medical-prompt', 'unisound-ocr-prompt'])
  assert.throws(() => assertRedistributionAllowed('本项目 MIT'), /未单独列示/)
})
