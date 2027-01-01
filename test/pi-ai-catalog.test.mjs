import test from 'node:test'
import assert from 'node:assert/strict'
import { PI_AI_MODEL_ROWS, withPiAiModelSpec } from '../lib/pi-ai-catalog.js'

test('pi-ai 派生目录包含当前宿主的新型号规格', () => {
  const byId = new Map(PI_AI_MODEL_ROWS.map(row => [row.id, row]))
  assert.deepEqual(byId.get('glm-5.4'), {
    id: 'glm-5.4', name: 'GLM-5.4', context: 1048576, output: 131072, image: true,
  })
  assert.deepEqual(byId.get('step-5'), {
    id: 'step-5', name: 'Step 5', context: 1000000, output: 65536, image: true,
  })
  assert.deepEqual(byId.get('deepseek-v4.1-flash-1214'), {
    id: 'deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash 1214', context: 1048576, output: 393216, image: true,
  })
  assert.equal(byId.get('MiniMax-M3')?.output, 524288)
  assert.equal(byId.has('step-5-preview'), false, '当前 pi-ai 已移除的预览型号不保留幽灵规格')
})

test('pi-ai 目录只补缺失字段，不覆盖上游规格或明确的纯文本声明', () => {
  assert.deepEqual(withPiAiModelSpec({ id: 'glm-5-4', context: 0, output: 0 }), {
    id: 'glm-5-4', context: 1048576, output: 131072, attachment: true,
  })
  assert.deepEqual(withPiAiModelSpec({ id: 'glm-5.4', context: 512000, output: 8192, attachment: false }), {
    id: 'glm-5.4', context: 512000, output: 8192, attachment: false,
  })
})
