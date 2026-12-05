import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { normalizeTraeToolSchema } from '../vendor/channel-pack/src/trae-schema.ts'

test('TRAE schema 递归提升 draft-3 required，并合并去重已有 required 数组', () => {
  const input = {
    type: 'object',
    required: ['existing'],
    properties: {
      existing: { type: 'string', required: true },
      nested: {
        type: 'object',
        required: ['z'],
        properties: { y: { type: 'number', required: true }, z: { type: 'string' } },
      },
      list: {
        type: 'array',
        items: { type: 'object', properties: { q: { type: 'string', required: true } } },
      },
      choice: {
        anyOf: [
          { type: 'object', properties: { a: { type: 'string', required: true } } },
          { type: 'null' },
        ],
      },
      required: { type: 'string', required: true },
    },
  }
  const snapshot = structuredClone(input)
  const out = normalizeTraeToolSchema(input)
  assert.deepEqual(input, snapshot, '不得改写调用方 schema')
  assert.deepEqual(out.required, ['existing', 'required'])
  assert.deepEqual(out.properties.nested.required, ['z', 'y'])
  assert.deepEqual(out.properties.list.items.required, ['q'])
  assert.deepEqual(out.properties.choice.anyOf[0].required, ['a'])
  assert.equal(out.properties.required.type, 'string', '属性名 required 本身保留')
  assert.equal('required' in out.properties.required, false)
  assert.deepEqual(normalizeTraeToolSchema(out), out, '归一化幂等')
})

test('TRAE schema 裸 property map 补 object 根，type:json 递归清理', () => {
  const bare = {
    query: { type: 'string', required: true },
    payload: { type: 'json', description: '任意 JSON' },
    typed: { type: ['string', 'json'] },
  }
  const out = normalizeTraeToolSchema(bare)
  assert.equal(out.type, 'object')
  assert.deepEqual(out.required, ['query'])
  assert.deepEqual(out.properties.query, { type: 'string' })
  assert.deepEqual(out.properties.payload, { description: '任意 JSON' })
  assert.deepEqual(out.properties.typed, { type: ['string'] })

  const defs = normalizeTraeToolSchema({
    $defs: { value: { type: 'object', properties: { x: { type: 'json' } } } },
    type: 'object',
    properties: { value: { $ref: '#/$defs/value' } },
  })
  assert.deepEqual(defs.$defs.value.properties.x, {})
  assert.equal(defs.type, 'object')
})

test('TRAE schema 空参数根补 object，property 名 properties/parameters 不误判', () => {
  assert.deepEqual(normalizeTraeToolSchema({}), { type: 'object', properties: {} })
  assert.deepEqual(normalizeTraeToolSchema({ type: 'object', properties: {} }), { type: 'object', properties: {} })
  assert.deepEqual(normalizeTraeToolSchema({
    properties: { type: 'string' },
    parameters: { type: 'json' },
  }), {
    type: 'object',
    properties: {
      properties: { type: 'string' },
      parameters: {},
    },
  })
  // 子 schema 的空对象仍表示不限类型，不能在每个递归层都补 object 根。
  assert.deepEqual(normalizeTraeToolSchema({ type: 'object', properties: { value: {} } }), {
    type: 'object', properties: { value: {} },
  })
})

test('TRAE 原本就是合法 schema 的 keyword 根不得被解释成参数，特殊属性名保真', () => {
  for (const original of [{ properties: {} }, { additionalProperties: { type: 'string' } },
    { not: { type: 'null' } }, { default: { name: 'fixture' } }, { definitions: {} },
    { dependencies: { a: ['b'] } }, { items: { type: 'string' } }, { patternProperties: {} }]) {
    assert.deepEqual(normalizeTraeToolSchema(original), original)
  }
  const special = normalizeTraeToolSchema({ properties: { ['__proto__']: { type: 'string', required: true } } })
  assert.equal(Object.hasOwn(special.properties, '__proto__'), true)
  assert.deepEqual(special.properties['__proto__'], { type: 'string' })
  assert.deepEqual(special.required, ['__proto__'])
  const dep = normalizeTraeToolSchema({ dependencies: { x: { properties: { a: { required: true } } } } })
  assert.deepEqual(dep.dependencies.x.required, ['a'])
})

test('TRAE SOLO 出口先归一 schema 再 JSON.stringify，且不改原工具对象', async () => {
  const kernel = new URL('./kernel.mjs', import.meta.url).href
  const hooks = registerHooks({
    resolve(id, context, next) {
      return id.startsWith('@deepseek-ai/') ? { url: kernel, shortCircuit: true } : next(id, context)
    },
  })
  try {
    const entry = new URL('../vendor/channel-pack/src/trae.ts', import.meta.url)
    const { outputFiles } = await build({
      entryPoints: [fileURLToPath(entry)], bundle: true, write: false,
      platform: 'node', format: 'esm', target: 'node22', external: ['@deepseek-ai/*'],
    })
    const { transformToSOLOBody } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`)
    const parameters = { query: { type: 'string', required: true }, payload: { type: 'json' } }
    const tool = { type: 'function', function: { name: 'inspect', description: 'fixture', parameters } }
    const snapshot = structuredClone(tool)
    const body = transformToSOLOBody({ model: 'fixture', messages: [], tools: [tool] })
    assert.equal(typeof body.tools[0].function.parameters, 'string')
    assert.deepEqual(JSON.parse(body.tools[0].function.parameters), {
      type: 'object',
      properties: { query: { type: 'string' }, payload: {} },
      required: ['query'],
    })
    assert.deepEqual(tool, snapshot)
  } finally {
    hooks.deregister()
  }
})
