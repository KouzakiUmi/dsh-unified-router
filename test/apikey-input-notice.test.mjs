// 两个真实事故的回归：
// 1. 百炼按量 Key 保存失败 —— 校验提示被宿主通用 catch 吞成「操作失败。」
// 2. StepFun 按量目录混入非 chat 模型（音频 / 搜索 / GUI / 生图检索）
import test from 'node:test'
import assert from 'node:assert/strict'
import { apikeyProvider } from '../lib/apikey-providers.js'
import { safePublicErrorMessage } from '../lib/channel-contract.js'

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
  // step-5-preview / step-router-v1 已在 Step Plan 停服，与非 chat 模型一起不发布。
  assert.deepEqual(parsed.map(row => row.id), ['step-3.7-flash'])
})

test('宿主透出本插件自己的输入校验文案，但仍吞掉其它错误', () => {
  assert.equal(safePublicErrorMessage('请输入百炼 API Key 后重试'), '请输入百炼 API Key 后重试')
  assert.equal(safePublicErrorMessage('短信验证码已过期，请重新获取'), '短信验证码已过期，请重新获取')
  assert.equal(safePublicErrorMessage('上游原始错误 SECRET'), '操作失败。')
  assert.equal(safePublicErrorMessage('x'.repeat(201)), '操作失败。')
})

test('百炼按量：裸 Key 与工作空间形态都接受，坏形态给可行动提示', () => {
  const spec = apikeyProvider('bailian-api')
  // 裸 Key → 官方 DashScope 共享域名（按量付费的合法入口，接受任意工作空间的 Key）。
  const bare = spec.resolveConnection('sk-FAKEKEY123')
  assert.equal(bare.endpoint, 'https://dashscope.aliyuncs.com')
  assert.equal(bare.apiKey, 'sk-FAKEKEY123')
  // `工作空间 ID:API Key` → 业务空间专属域名。
  const scoped = spec.resolveConnection('llm-abc:sk-FAKEKEY123')
  assert.equal(scoped.apiKey, 'sk-FAKEKEY123')
  assert.match(scoped.endpoint, /^https:\/\/llm-abc\.cn-beijing\.maas\.aliyuncs\.com$/)
  // 坏形态被拒且文案可行动（不是上游原文、不含 Key）。
  for (const bad of ['sk-aaaa bbbb', 'https://x:sk-y', '']) {
    assert.throws(() => spec.resolveConnection(bad), /请输入百炼 API Key/)
  }
})
