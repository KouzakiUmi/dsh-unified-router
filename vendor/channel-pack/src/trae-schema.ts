/**
 * TRAE 工具 JSON Schema 归一化。
 *
 * DSH / schemastery 可能产出 draft-3 形状（属性内的 `required:true`）、
 * 裸 property map，或扩展类型 `type:"json"`。SOLO 上游按 draft-4 校验，
 * 且 tools 是整批校验：一个属性不合法就会让整轮工具请求失败。
 *
 * 这里只做本地、幂等、不改输入的形状归一；参数对象随后仍由
 * `transformToSOLOBody` 序列化为 JSON 字符串。
 */

const SCHEMA_MAPS = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas', 'dependencies'] as const
const SCHEMA_LISTS = ['anyOf', 'oneOf', 'allOf', 'prefixItems'] as const
const SCHEMA_CHILDREN = [
  'items',
  'additionalItems',
  'additionalProperties',
  'not',
  'if',
  'then',
  'else',
  'contains',
  'propertyNames',
  'unevaluatedProperties',
  'unevaluatedItems',
] as const

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 空 map 也是合法的 keyword 值。draft-4 dependencies 还允许属性名数组。 */
function looksLikeSchemaMap(value: unknown, dependencies: boolean): boolean {
  return isObject(value) && Object.values(value).every(entry => isObject(entry) || typeof entry === 'boolean'
    || (dependencies && Array.isArray(entry) && entry.every(name => typeof name === 'string')))
}

/**
 * 根节点有时直接是 `{ arg: {type:"string"} }`，没有 object 根。
 * 只在所有值都是 schema 对象、且没有可识别的 schema 关键字形状时补根；
 * 因此属性真的叫 `type` / `required` / `properties` 也不会被误伤。
 */
function isBarePropertyMap(schema: Record<string, unknown>): boolean {
  const entries = Object.entries(schema)
  if (entries.length === 0) return false
  if (!entries.every(([, value]) => isObject(value))) return false
  if (SCHEMA_MAPS.some(key => looksLikeSchemaMap(schema[key], key === 'dependencies'))) return false
  if (SCHEMA_CHILDREN.some(key => Object.hasOwn(schema, key))) return false
  // 这几种关键字本身可以合法承载对象；有歧义时不把合法 schema 重释成参数。
  if (['default', 'const', 'dependentRequired', '$vocabulary', 'contentSchema'].some(key => Object.hasOwn(schema, key))) return false
  return true
}

function cleanJsonType(schema: Record<string, unknown>): void {
  if (typeof schema.type === 'string' && schema.type.trim().toLowerCase() === 'json') {
    delete schema.type
    return
  }
  if (Array.isArray(schema.type)) {
    const kept = schema.type.filter((value): value is string => typeof value === 'string'
      && value.trim().toLowerCase() !== 'json')
    if (kept.length === 0) delete schema.type
    else if (kept.length !== schema.type.length) schema.type = kept
  }
}

/**
 * 递归归一化为 draft-4 兼容形状：
 * - 属性内的 draft-3 `required:true` 提升到父级 `required` 字符串数组并去重；
 * - 非 properties 容器里的布尔 required（无法表达）删除；
 * - 裸 property map 补 `{type:"object", properties:...}` 根；
 * - 非标准 `type:"json"` 清理为不限类型。
 */
export function normalizeTraeToolSchema(schema: unknown): unknown {
  return normalizeSchema(schema, true)
}

function normalizeSchema(schema: unknown, root: boolean): unknown {
  if (Array.isArray(schema)) return schema.map(value => normalizeSchema(value, false))
  if (!isObject(schema)) return schema

  const out: Record<string, unknown> = root && Object.keys(schema).length === 0
    ? { type: 'object', properties: {} }
    : root && isBarePropertyMap(schema)
      ? { type: 'object', properties: { ...schema } }
      : { ...schema }

  cleanJsonType(out)

  const promoted: string[] = []
  for (const key of SCHEMA_MAPS) {
    const map = out[key]
    if (!isObject(map)) continue
    // fromEntries 创建自有数据属性，不能让合法参数名 __proto__ 触发 setter。
    out[key] = Object.fromEntries(Object.entries(map).map(([name, child]) => {
      if (key === 'properties' && isObject(child) && child.required === true) promoted.push(name)
      return [name, normalizeSchema(child, false)]
    }))
  }

  for (const key of SCHEMA_CHILDREN) {
    if (key in out) out[key] = normalizeSchema(out[key], false)
  }
  for (const key of SCHEMA_LISTS) {
    const list = out[key]
    if (Array.isArray(list)) out[key] = list.map(value => normalizeSchema(value, false))
  }

  if (promoted.length > 0) {
    const existing = Array.isArray(out.required)
      ? out.required.filter((name): name is string => typeof name === 'string')
      : []
    out.required = [...new Set([...existing, ...promoted])]
  } else if (typeof out.required === 'boolean') {
    delete out.required
  }
  return out
}
