import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DECISION_PROVIDERS,
  decisionModelFor,
  decisionProviderStatus,
  executeDecision,
  normalizeDecisionInput,
  registerDecisionTool,
} from '../lib/decision-tool.js'
import { createAutomationSettings } from '../lib/automation-settings.js'
import { channelSpec } from '../lib/channel-specs.js'
import { decisionProvidersProjection } from '../lib/settings-providers.js'

const questions = {
  route: { type: 'choice', instructions: '应交给哪个团队？', criteria: { billing: '账单', technical: '技术' } },
  urgent: { type: 'noul', instructions: '是否紧急？' },
  severity: { type: 'score', criteria: ['轻微', '一般', '严重'] },
}

test('决策规格：三渠道、默认模型与百炼旧别名映射', () => {
  assert.deepEqual(DECISION_PROVIDERS.map(row => row.id), ['agnes', 'bailian', 'antmaas'])
  assert.equal(decisionModelFor('agnes'), 'agnes-sys1-1.0')
  assert.equal(decisionModelFor('bailian'), 'decision-model')
  assert.equal(decisionModelFor('bailian', 'decision-model-preview'), 'decision-model')
  assert.equal(decisionModelFor('antmaas'), 'lingdt-decision-1.1-4b')
  assert.equal(decisionModelFor('antmaas', 'unknown'), '')
})

test('决策输入：状态对象序列化、题型校验与危险键拒绝', () => {
  const input = normalizeDecisionInput({ state: { ticket: 'A' }, questions })
  assert.equal(input.state, '{"ticket":"A"}')
  assert.deepEqual(input.questions.route.criteria, { billing: '账单', technical: '技术' })
  assert.throws(() => normalizeDecisionInput({ state: ' ', questions }), /状态不能为空/)
  assert.throws(() => normalizeDecisionInput({ state: 'x', questions: {} }), /问题数量/)
  assert.throws(() => normalizeDecisionInput({ state: 'x', questions: { q: { type: 'boolean' } } }), /类型无效/)
  assert.throws(() => normalizeDecisionInput({ state: 'x', questions: { q: { type: 'noul', instructions: 1 } } }), /instructions 类型无效/)
  assert.throws(() => normalizeDecisionInput({ state: 'x', questions: { q: { type: 'choice', criteria: {} } } }), /选项数量/)
  assert.throws(() => normalizeDecisionInput({ state: 'x', questions: { q: { type: 'score', criteria: ['低'] } } }), /2–255/)
  assert.throws(() => normalizeDecisionInput({ state: 'x', questions: JSON.parse('{"__proto__":{"type":"noul","instructions":"x"}}') }), /问题名称无效/)
})

test('Agnes 决策：官方端点、Bearer、SystemOne 请求与结构化响应', async () => {
  const calls = []
  const result = await executeDecision({ provider: 'agnes', state: '用户要求尽快处理', questions }, {
    isEnabled: id => id === 'agnes',
    resolveCredential: async id => { assert.equal(id, 'agnes'); return { apiKey: 'secret' } },
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return Response.json({ model: 'agnes-sys1-1.0', answers: {
        route: { type: 'choice', choice: 'billing', probabilities: { billing: 0.9, technical: 0.1 }, confidence: 0.88 },
        urgent: { type: 'noul', noul: 0.99 },
        severity: { type: 'score', score: 2.25, confidence: 0.91, legend: { 0: '轻微', 1: '一般', 2: '严重' } },
      }, usage: { input_tokens: 12, output_tokens: 0 } })
    },
  })
  assert.equal(calls[0].url, 'https://api.agnes-ai.cn/v1/systemone')
  assert.equal(calls[0].init.headers.authorization, 'Bearer secret')
  assert.deepEqual(JSON.parse(calls[0].init.body), { model: 'agnes-sys1-1.0', state: '用户要求尽快处理', questions })
  assert.equal(result.answers.route.choice, 'billing')
  assert.equal(result.answers.urgent.noul, 0.99)
  assert.equal(result.answers.severity.score, 2.25)
  assert.deepEqual(result.usage, { input_tokens: 12, output_tokens: 0 })
})

test('决策选择：按模型定位渠道，无 provider 时跳过关闭与缺 Key 渠道', async () => {
  const seen = []
  const result = await executeDecision({ model: 'decision-model', state: 'x', questions: { urgent: questions.urgent } }, {
    isEnabled: id => id !== 'antmaas',
    resolveCredential: async id => { seen.push(id); return id === 'bailian' ? { apiKey: 'secret' } : null },
    fetchImpl: async (_url, init) => {
      assert.equal(JSON.parse(init.body).model, 'decision-model')
      return Response.json({ answers: { urgent: { type: 'noul', noul: 0.5 } } })
    },
  })
  assert.equal(result.provider, 'bailian')
  assert.deepEqual(seen, ['bailian'])
  await assert.rejects(executeDecision({ provider: 'antmaas', state: 'x', questions }, {
    isEnabled: () => false,
  }), /未开启/)
  await assert.rejects(executeDecision({ provider: 'agnes', model: 'decision-model', state: 'x', questions }, {
    isEnabled: () => true,
  }), /不匹配/)
})

test('百炼决策：工作空间 Key 解析为按量 SystemOne 端点', async () => {
  const result = await executeDecision({ provider: 'bailian', state: 'x', questions: { urgent: questions.urgent } }, {
    isEnabled: () => true,
    resolveCredential: async () => ({ apiKey: 'sk-secret', endpoint: 'https://llm-test.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone' }),
    fetchImpl: async url => {
      assert.equal(url, 'https://llm-test.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone')
      return Response.json({ answers: { urgent: { type: 'noul', noul: 1 } } })
    },
  })
  assert.equal(result.provider, 'bailian')
})

test('决策错误：HTTP、空 answers、超时与取消均不泄露上游详情', async () => {
  for (const [status, pattern] of [[401, /鉴权失败/], [429, /过于频繁/], [503, /暂时不可用/]]) {
    await assert.rejects(executeDecision({ provider: 'agnes', state: 'x', questions }, {
      isEnabled: () => true,
      resolveCredential: async () => ({ apiKey: 'secret' }),
      fetchImpl: async () => Response.json({ error: 'private secret' }, { status }),
    }), pattern)
  }
  await assert.rejects(executeDecision({ provider: 'agnes', state: 'x', questions }, {
    isEnabled: () => true,
    resolveCredential: async () => ({ apiKey: 'secret' }),
    fetchImpl: async () => Response.json({ answers: {} }),
  }), /answers/)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(executeDecision({ provider: 'agnes', state: 'x', questions }, {
    isEnabled: () => true,
    resolveCredential: async () => ({ apiKey: 'secret' }),
    fetchImpl: async () => { throw new Error('must not fetch') },
    signal: controller.signal,
  }), /取消/)
  await assert.rejects(executeDecision({ provider: 'agnes', state: 'x', questions }, {
    isEnabled: () => true,
    resolveCredential: async () => ({ apiKey: 'secret' }),
    timeoutMs: 5,
    fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
    }),
  }), /超时/)
})

test('决策响应体读取：父信号取消与内部超时分别归类', async t => {
  const args = { provider: 'agnes', state: 'x', questions: { urgent: questions.urgent } }
  const runtime = {
    isEnabled: () => true,
    resolveCredential: async () => ({ apiKey: 'secret' }),
  }
  await t.test('parent abort', async () => {
    const controller = new AbortController()
    await assert.rejects(executeDecision(args, { ...runtime, signal: controller.signal, fetchImpl: async (_url, init) => {
      const response = new Response(new ReadableStream({ start(stream) {
        init.signal.addEventListener('abort', () => stream.error(init.signal.reason), { once: true })
        queueMicrotask(() => controller.abort(new Error('cancelled')))
      } }))
      return response
    } }), /取消/)
  })
  await t.test('internal timeout', async () => {
    await assert.rejects(executeDecision(args, { ...runtime, timeoutMs: 5, fetchImpl: async (_url, init) => new Response(
      new ReadableStream({ start(stream) {
        init.signal.addEventListener('abort', () => stream.error(init.signal.reason), { once: true })
      } }),
    ) }), /超时/)
  })
})

test('决策响应投影：题名与题型校验，usage 只保留数值用量', async () => {
  const run = fetchImpl => executeDecision({ provider: 'agnes', state: 'x', questions: { urgent: questions.urgent } }, {
    isEnabled: () => true,
    resolveCredential: async () => ({ apiKey: 'secret' }),
    fetchImpl,
  })
  await assert.rejects(run(async () => Response.json({ answers: { wrong: { type: 'noul', noul: 1 } } })), /未请求的问题/)
  await assert.rejects(run(async () => Response.json({ answers: { urgent: null } })), /完整 answers/)
  await assert.rejects(run(async () => Response.json({ answers: { urgent: { type: 'choice', choice: 'billing' } } })), /类型不匹配/)
  await assert.rejects(run(async () => Response.json({ answers: { urgent: { type: 'noul' } } })), /格式异常/)
  const result = await run(async () => Response.json({
    answers: { urgent: { type: 'noul', noul: 0.5, debug: 'kept' } },
    usage: { input_tokens: 3, output_tokens: 0, total_tokens: 3, raw: 'other' },
  }))
  assert.deepEqual(result.answers.urgent, { type: 'noul', noul: 0.5, debug: 'kept' })
  assert.deepEqual(result.usage, { input_tokens: 3, output_tokens: 0, total_tokens: 3 })
})

test('决策 choice 校验：对象 criteria 拒绝未知选项并接受合法选项，数组 criteria 保持兼容', async () => {
  const run = (criteria, choice) => executeDecision({ provider: 'agnes', state: 'x', questions: { route: { type: 'choice', criteria } } }, {
    isEnabled: () => true,
    resolveCredential: async () => ({ apiKey: 'secret' }),
    fetchImpl: async () => Response.json({ answers: { route: { type: 'choice', choice } } }),
  })
  await assert.rejects(run({ A: '选项 A', B: '选项 B' }, 'C'), /答案不在选项内/)
  const valid = await run({ A: '选项 A', B: '选项 B' }, 'B')
  assert.deepEqual(valid.answers.route, { type: 'choice', choice: 'B' })
  const arrayResult = await run(['选项 A', '选项 B'], '选项 A')
  assert.deepEqual(arrayResult.answers.route, { type: 'choice', choice: '选项 A' })
})

test('决策闸门：凭据解析途中关闭渠道后不再发起请求', async () => {
  let open = true
  let fetched = false
  await assert.rejects(executeDecision({ provider: 'agnes', state: 'x', questions: { urgent: questions.urgent } }, {
    isEnabled: () => open,
    resolveCredential: async () => { open = false; return { apiKey: 'secret' } },
    fetchImpl: async () => { fetched = true; return Response.json({ answers: { urgent: { type: 'noul', noul: 1 } } }) },
  }), /未开启/)
  assert.equal(fetched, false)
})

test('决策状态与工具注册：只公开可用性，参数保持扁平 schema', async () => {
  const status = await decisionProviderStatus({
    isEnabled: id => id === 'agnes',
    resolveCredential: async id => id === 'agnes' ? { apiKey: 'secret' } : null,
    modelFor: id => id === 'antmaas' ? 'lingdt-decision-1.1-27b' : undefined,
  })
  assert.equal(status[0].available, true)
  assert.equal(status[1].enabled, false)
  assert.equal(status[2].model, 'lingdt-decision-1.1-27b')
  assert.deepEqual(decisionProvidersProjection([{ ...status[0], apiKey: 'never' }]), [{
    provider: 'agnes', title: 'Agnes', models: ['agnes-sys1-1.0'], model: 'agnes-sys1-1.0',
    enabled: true, hasKey: true, available: true,
  }])
  let registered
  const unregister = registerDecisionTool({
    tools: { register(definition) { registered = definition; return () => {} } },
    defineTool: value => value,
    isEnabled: () => true,
    resolveCredential: async () => ({ apiKey: 'secret' }),
    fetchImpl: async () => Response.json({ answers: { urgent: { type: 'noul', noul: 1 } } }),
  })
  assert.equal(registered.name, 'decision')
  assert.equal(registered.parameters.state.type, 'json')
  assert.equal(registered.parameters.questions.additionalProperties, true)
  assert.equal(registered.output.schema.properties.answers.required, true)
  assert.match(registered.output.render(null, { provider: 'agnes' })[0].text, /agnes/)
  assert.equal(typeof unregister, 'function')
})

test('决策配置：默认关、能力校验、渠道覆盖与模型持久化', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'decision-settings-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const settings = createAutomationSettings({ file: join(dir, 'automation.json'), allowedProviders: ['agnes', 'bailian', 'antmaas', 'qianfan'] })
  assert.equal(settings.isDecisionEnabled('agnes'), false)
  await settings.update({ decision: true })
  await settings.update({ provider: 'bailian', decision: false, decisionModel: 'decision-model' })
  assert.equal(settings.isDecisionEnabled('agnes'), true)
  assert.equal(settings.isDecisionEnabled('bailian'), false)
  assert.equal(settings.decisionModelFor('bailian'), 'decision-model')
  await assert.rejects(settings.update({ provider: 'qianfan', decision: true }), /不支持结构化决策/)
  await assert.rejects(settings.update({ provider: 'qianfan', decisionModel: 'decision-model' }), /不支持结构化决策/)
  await assert.rejects(settings.update({ provider: 'agnes', decisionModel: 'bad model' }), /决策模型无效/)
  await assert.rejects(settings.update({ provider: 'agnes', decisionModel: 'unknown' }), /决策模型无效/)
})

test('决策配置 modelFor：未指定模型时读取用户配置，显式模型仍优先', async () => {
  for (const spec of DECISION_PROVIDERS) {
    assert.equal(spec.title, channelSpec(spec.id).title)
  }
  const models = []
  await executeDecision({ provider: 'antmaas', state: 'x', questions: { urgent: questions.urgent } }, {
    isEnabled: () => true,
    modelFor: id => id === 'antmaas' ? 'lingdt-decision-1.1-27b' : '',
    resolveCredential: async () => ({ apiKey: 'secret' }),
    fetchImpl: async (_url, init) => {
      models.push(JSON.parse(init.body).model)
      return Response.json({ answers: { urgent: { type: 'noul', noul: 1 } } })
    },
  })
  await executeDecision({ provider: 'antmaas', model: 'lingdt-decision-fast-1.0', state: 'x', questions: { urgent: questions.urgent } }, {
    isEnabled: () => true,
    modelFor: () => 'lingdt-decision-1.1-27b',
    resolveCredential: async () => ({ apiKey: 'secret' }),
    fetchImpl: async (_url, init) => {
      models.push(JSON.parse(init.body).model)
      return Response.json({ answers: { urgent: { type: 'noul', noul: 1 } } })
    },
  })
  assert.deepEqual(models, ['lingdt-decision-1.1-27b', 'lingdt-decision-fast-1.0'])
})
