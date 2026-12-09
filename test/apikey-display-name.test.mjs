// 模型选择器显示名回归：目录行**不得**把裸 id 当显示名。
//
// 真实事故：设置页与模型选择器都按 `model.name` 显示，而各渠道的行构造器
// （`agnesRow` / `qianfanRow` / `bailianRow` / `stepfunRow`）在策展表查不到时
// 回落 `name: id`，于是选择器里出现 `agnes-9.9-new`、`step-1o-turbo-vision`
// 这类技术串。本机快照实测 name==id 的比例：bailian-api 100/110、qianfan-api
// 12/18、stepfun-api 5/9。
//
// 现在的规则：策展表查不到 → `readableModelName(id)`（与宿主目录缓存的兜底同一
// 口径，见 `lib/apikey-channel.js` 的 `fetchCatalogRemote`）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { apikeyProvider } from '../lib/apikey-providers.js'
import { readableModelName } from '../lib/model-catalog.js'

const parse = (id, data) => apikeyProvider(id).catalog.parse({ data })

test('API Key 渠道：策展表外的 id 也要有可读展示名', () => {
  const rows = parse('agnes', [{ id: 'agnes-9.9-new' }])
  assert.equal(rows[0].name, 'Agnes 9.9 New')
  assert.notEqual(rows[0].name, rows[0].id, '不得把裸 id 当展示名')
})

test('StepFun 按量：上游没给显示名时回落可读名', () => {
  const rows = parse('stepfun-api', [
    { id: 'step-1o-turbo-vision', model_type: '大语言模型', max_input_tokens: 32000, supported_protocols: ['chat'] },
    { id: 'step-audio-r1.1', model_type: '大语言模型' },
  ])
  for (const row of rows) {
    assert.notEqual(row.name, row.id, `${row.id} 不应把裸 id 当展示名`)
    assert.equal(row.name, readableModelName(row.id))
  }
})

test('千帆按量：上游 model_name 优先，缺失才回落可读名', () => {
  const rows = parse('qianfan-api', [
    { id: 'ernie-5.5-flash-preview', type: 'chat', status: 'active', context_length: 2097152, max_tokens: 1048576, model_name: 'ERNIE 5.5 Flash Preview' },
    { id: 'lingdt-3.0-flash', type: 'chat', status: 'active', context_length: 294912, max_tokens: 32768 },
  ])
  assert.equal(rows[0].name, 'ERNIE 5.5 Flash Preview', '上游给了就用上游的')
  assert.notEqual(rows[1].name, rows[1].id, '缺失时回落可读名，不用裸 id')
})

test('所有 API Key 渠道的行构造器都不产出 name==id', () => {
  const samples = [
    ['agnes', [{ id: 'agnes-2.5-flash' }]],
    ['unisound', null],
    ['qianfan', [{ id: 'ernie-5.5-flash-preview' }]],
    ['bailian', null],
    ['stepfun', [{ id: 'step-3.5-flash' }]],
    ['stepfun-api', [{ id: 'step-3.5-flash', model_type: '大语言模型', supported_protocols: ['chat'] }]],
    ['qianfan-api', [{ id: 'ernie-5.1', type: 'chat', status: 'active' }]],
    ['bailu', [{ id: 'bailu-2.8' }]],
  ]
  for (const [id, data] of samples) {
    if (!data) continue
    for (const row of parse(id, data)) {
      assert.notEqual(row.name, row.id, `${id} 的 ${row.id} 把裸 id 当展示名`)
      assert.ok(row.name.length > 0, `${id} 的 ${row.id} 展示名为空`)
    }
  }
})