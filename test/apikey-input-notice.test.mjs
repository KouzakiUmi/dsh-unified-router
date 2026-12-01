// 两个真实事故的回归：
// 1. 百炼按量 Key 保存失败 —— 校验提示被宿主通用 catch 吞成「操作失败。」
// 2. StepFun 按量目录混入非 chat 模型（音频 / 搜索 / GUI / 生图检索）
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { apikeyProvider } from '../lib/apikey-providers.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const hostSource = readFileSync(new URL('../lib/web-host.js', import.meta.url), 'utf8')

// 本机实测的上游 `/v1/models` 真实 id（2026-12-01，15 条）。
const REAL_STEPFUN_IDS = [
  'step-1o-turbo-vision', 'step-1o-audio', 'step-audio-2', 'step-audio-2-mini',
  'step-audio-2-think', 'dr-search-api', 'step-gui', 'step-audio-r1.1',
  'step-3.5-flash', 'step-3.5-flash-2603', 'step-3.7-flash', 'search-image',
  'step-audio-r1.5', 'step-5-preview', 'step-5',
]

test('StepFun 按量：15 条真实目录只留 6 条 chat 模型', () => {
  const spec = apikeyProvider('stepfun-api')
  const rows = spec.catalog.parse({ data: REAL_STEPFUN_IDS.map(id => ({ id })) })
  assert.deepEqual(rows.map(row => row.id), [
    'step-1o-turbo-vision', 'step-3.5-flash', 'step-3.5-flash-2603',
    'step-3.7-flash', 'step-5-preview', 'step-5',
  ])
})

test('StepFun 按量：音频 / 搜索 / GUI / 生图检索逐一被挡', () => {
  const spec = apikeyProvider('stepfun-api')
  for (const id of [
    'step-1o-audio', 'step-audio-2', 'step-audio-2-mini', 'step-audio-2-think',
    'step-audio-r1.1', 'step-audio-r1.5', 'dr-search-api', 'step-gui', 'search-image',
  ]) {
    const rows = spec.catalog.parse({ data: [{ id }] })
    assert.equal(rows.length, 0, `${id} 不应出现在 chat 目录里`)
  }
})

test('StepFun Plan 与按量共用同一套非 chat 判据', () => {
  const plan = apikeyProvider('stepfun')
  const parsed = plan.catalog.parse({ data: [
    { id: 'step-5-preview' }, { id: 'step-3.7-flash' }, { id: 'step-router-v1' },
    { id: 'stepaudio-2.5-asr' }, { id: 'step-tts-mini' }, { id: 'step-1x-medium' },
    { id: 'step-audio-2' }, { id: 'dr-search-api' },
  ] })
  assert.deepEqual(parsed.map(row => row.id), ['step-5-preview', 'step-3.7-flash', 'step-router-v1'])
})

test('宿主透出本插件自己的输入校验文案，但仍吞掉其它错误', () => {
  // 白名单前缀必须存在，且按前缀匹配而不是原样透传 error.message。
  assert.match(hostSource, /SAFE_INPUT_NOTICE_PREFIXES/)
  assert.match(hostSource, /safeInputNotice\(error\)/)
  assert.match(hostSource, /请输入百炼北京工作空间 ID/)
  // 兜底仍是通用文案：不得直接把 error.message 塞进响应。
  assert.match(hostSource, /message\.length > 200\) return '操作失败。'/)
  assert.match(hostSource, /return SAFE_INPUT_NOTICE_PREFIXES\.some\(prefix => message\.startsWith\(prefix\)\) \? message : '操作失败。'/)
})

test('百炼按量：非 `工作空间 ID:API Key` 形态被拒且文案可行动', () => {
  const spec = apikeyProvider('bailian-api')
  // 裸 Key 走 resolveConnection 会抛我们自己的提示（不是上游错误）。
  assert.throws(() => spec.resolveConnection('sk-FAKEKEY123'), /请输入百炼北京工作空间 ID/)
  // 合规形态通过。
  const connection = spec.resolveConnection('llm-abc:sk-FAKEKEY123')
  assert.equal(connection.apiKey, 'sk-FAKEKEY123')
  assert.match(connection.endpoint, /^https:\/\/llm-abc\.cn-beijing\.maas\.aliyuncs\.com$/)
})