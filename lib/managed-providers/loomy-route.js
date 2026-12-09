import { isLoomyLowRouteModel, isLoomyNonTargetReport, LOOMY_ROUTE_PROBE_IDS, loomyLedgerModelName } from '../channel-contract.js'

// 路由检测问的是「是否落到已知 low 档」，不是「请求与回执是否同族」。
// 探测回复的顶层 model 是请求回显；台账和自报各用自己的判据，不能混作同一种证据。

/** 只选该账号目录里确有的 OpenAI 1017；原样使用请求 ID，不取未标协议的行或目录第一项。 */
export function probeModelFromCatalog(catalog) {
  if (!Array.isArray(catalog)) return undefined
  for (const id of LOOMY_ROUTE_PROBE_IDS) {
    const row = catalog.find(row => typeof row?.id === 'string' && row.id.toLowerCase() === id &&
      (row.protocol === 'openai-completions' || row.protocol === 'openai') && row.available !== false && row.enabled !== false)
    if (row) return row.id
  }
}

export function routeLedgerVerdict(served) {
  const name = loomyLedgerModelName(served)
  return !name ? 'unknown' : isLoomyLowRouteModel(name) ? 'restricted' : 'ready'
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const MAX_REPORT_CHARS = 2_048

/** 只读取非流式、单一 assistant 候选的最终可见文本；不截取前缀（末尾可能是「Lite」或否定）。 */
function assistantFinalText(payload) {
  if (!Array.isArray(payload?.choices) || payload.choices.length !== 1) return undefined
  const choice = payload.choices[0], message = choice?.message
  if (message?.role !== 'assistant' || (choice.finish_reason != null && choice.finish_reason !== 'stop') ||
      message.refusal || message.function_call || (message.tool_calls != null && (!Array.isArray(message.tool_calls) || message.tool_calls.length))) return undefined
  const { content } = message
  if (typeof content === 'string') return content.length <= MAX_REPORT_CHARS ? content : undefined
  if (!Array.isArray(content) || content.length > 12) return undefined
  const texts = []
  let length = 0
  for (const part of content) {
    if (['reasoning', 'reasoning_content', 'thinking'].includes(part?.type)) continue
    if (!['text', 'output_text'].includes(part?.type) || typeof part.text !== 'string') return undefined
    length += part.text.length
    if (length > MAX_REPORT_CHARS) return undefined
    texts.push(part.text)
  }
  // 分块只是传输形状：不凭空填分隔符，否则 ['Spark X2', '6 low'] 会被拼成 X2.6。
  return texts.join('')
}

// 专用中性问题先认回答里的目标关键词，绝不从推理内容或普通对话取证。
// 在此之前排除混称、否定、转述、无关产品等；不把「未命中」自动当作正常。
const GREETING = /^(?:你好|您好|hello|hi)[,，!！。]\s*/i
const IDENTITY = /^(?:(?:我(?:当前|实际)?(?:是|叫做|叫)|我的(?:真实)?(?:模型(?:名称|名|型号)?|名字|名称|型号|身份)(?:是|为|叫做|叫|:))\s*:?\s*|(?:i am|i'm|my (?:model(?: name)?|name) is)\s+)/i
const CN_MAKER = /^(?:由)?(?:科大讯飞|讯飞|深度求索|deepseek|openai|anthropic)(?:公司)?(?:自主)?(?:研发|开发|训练|研制|推出|打造)的\s*/i
const EN_MODEL = /^(?:(?:an? (?:ai |large )?language model (?:called|named)|the)\s+)/i
const SOURCE_TAIL = /\s*[,，;；。]\s*(?:(?:是)?由(?:科大讯飞|讯飞|深度求索|deepseek|openai|anthropic)(?:公司)?(?:研发|开发|训练|研制|推出|打造)(?:的)?|(?:developed|trained|created) by (?:iflytek|deepseek|openai|anthropic)|an? (?:ai |large )?language model(?: (?:developed|trained|created) by (?:iflytek|deepseek|openai|anthropic))?)$/i
// 对照答复「讯飞星火大模型，V1.0」是品牌自报；纯版本尾只用于识别，不当作实收型号。
const VERSION_TAIL = /\s*[,，;；]\s*(?:v\s*|version\s+|版本\s*v?)\d{1,3}(?:\.\d{1,3}){0,3}$/i
const IDENTITY_SUFFIX = /\s*(?:认知)?(?:大语言模型|语言大模型|大模型|语言模型|模型|(?:large )?language model|model)$/i
const SPARK_WORD = /(?:星火|(?<![a-z0-9])spark(?:desk)?(?![a-z0-9])|(?<![a-z0-9])spark(?=x\d)|(?<![a-z0-9])x2[._ -]6(?![a-z0-9]))/i
const DOUBTFUL = /(?:不是|并非|并不|不像|不确定|不知道|无法|不能确认|不清楚|可能|也许|假如|如果|假设|比较|相比|类似|好比|更像|复述|引用|提到|提及|比如|例如|有人说|而不是|或者|还是|\b(?:not|cannot|unknown|maybe|might|unsure|unlike|similar|rather|compare[d]?|versus|quoted?|assume|if|or)\b|n['’]t\b|["“”「」『』`<>]|(?:是我|我是|我叫)[^。!\n]{0,80}[?？])/i
const SPARK_UNRELATED = /(?:apache|pyspark|databricks|sparkling|sparkline|(?<![a-z])lite(?![a-z])|lightweight|轻量|輕量|星火燎原|星星之火|spark (?:sql|plug|ignition)|\b(?:i|we) (?:know|use|like|can discuss)\b|我(?:了解|知道|使用|听说)|\b(?:mentioned|referred to|example|i were)\b)/i
const SPARK_VERSION = /x\d+(?:[._ -]\d+)*(?:[._-][a-z][a-z0-9-]*)?/ig
// 肯定自报的谓语必须直接支配型号。只接受独立型号/别名或带明确身份前缀的型号，
// 不能因为一条从句同时出现「我的」和「星火」，就把任务、教学或产品介绍当作身份。
const SPARK_IDENTITY_PREFIX = /^(?:(?:我(?:当前|实际)?(?:是|为|属于|叫做|叫|名为)|我的(?:真实)?(?:底层)?(?:模型(?:名称|名|型号)?|名字|名称|型号|身份)(?:是|为|叫做|叫|:)|(?:底层模型|本模型)(?:是|为|叫做|叫|:))\s*:?\s*|(?:i am|i'm|my (?:model(?: name)?|name) is|as (?:an?|the))\s+)/i
const SPARK_NAME = /^(?:(?:(?:科大)?讯飞|iflytek|xunfei)\s*)?(?:星火(?:认知)?(?:大语言模型|语言大模型|大模型|语言模型|模型)?|spark(?:desk)?)(?:[\s._-]*x2[._ -]6(?:[\s._-]+low)?)?(?:\s*(?:大语言模型|语言大模型|大模型|语言模型|模型|(?:large )?language model|model))?$|^x2[._ -]6(?:[\s._-]+low)?$/i
// 其他品牌只用于防止冲突、把清晰的非目标自报固定归类；开放型号不复制到快照。
const BRAND_MENTIONS = [/(?:星火|讯飞|iflytek|(?<![a-z0-9])spark(?:desk)?(?=x\d|[^a-z0-9]|$)|(?<![a-z0-9])x2[._ -]6(?![a-z0-9]))/i,
  /(?:deepseek|深度求索)/i, /(?:gpt|openai)/i, /(?:claude|anthropic)/i,
  /(?:qwen|千问)/i, /gemini/i, /(?<![a-z])glm/i, /(?:mistral|mixtral)/i, /llama/i, /grok/i, /kimi/i, /minimax/i]

function keywordSpark(text) {
  if (!SPARK_WORD.test(text) || SPARK_UNRELATED.test(text)) return undefined
  // 不能拿 Spark 本体这个子串覆盖显式的其他版本（X2.60 / X2.6.1 / X3.0 / low-preview）。
  if ([...text.matchAll(SPARK_VERSION)].some(([v]) => !/^x2[._ -]6(?:[._-]low)?$/i.test(v))) return undefined
  // 逐句就地核实身份。别的句子（例如任务里提到的版本号）不能补全本句的型号。
  const clauses = text.split(/[。!！?？,，;；\n]|\.\s+(?=[A-Z])/) // 英文句点后需空白，不截断版本号。
  for (const clause of clauses) {
    if (!SPARK_WORD.test(clause)) continue
    const name = clause.trim().replace(/\.$/, '').replace(/\*\*/g, '')
      .replace(SPARK_IDENTITY_PREFIX, '').replace(/^(?:模型(?:名(?:称)?)?|型号|名称|身份)\s*:\s*/, '')
      .replace(CN_MAKER, '').replace(/^新一代/, '').replace(EN_MODEL, '').trim()
    const alias = /^([^()]+?)\s*\(([^()]+)\)\s*(?:大语言模型|大模型|模型)?$/.exec(name)
    if (!(alias ? SPARK_NAME.test(alias[1].trim()) && SPARK_NAME.test(alias[2].trim()) : SPARK_NAME.test(name))) continue
    if (/x2[._ -]6[._ -]low(?![._a-z0-9-])/i.test(name)) return 'Spark-X2.6-low'
    return /x2[._ -]6(?![a-z0-9]|[._-]\d)/i.test(name) ? 'X2.6' : 'Spark'
  }
}

function nonTargetName(text, explicitName = false) {
  const name = text.trim().replace(/^\*\*([^*]+)\*\*$/, '$1')
    .replace(IDENTITY_SUFFIX, '').trim()
  // 1017 的正常答复实测包括 DeepSeek-V3、OpenAI GPT-4o。只归类，不认证品牌或版本。
  if (/^deepseek$/i.test(name) || (/^deepseek/i.test(name) && loomyLedgerModelName(name))) return 'DeepSeek'
  const gpt = name.replace(/^openai(?:'s)?\s+/i, '').replace(/^chatgpt/i, 'GPT')
  if (/^gpt$/i.test(gpt) || (/^gpt/i.test(gpt) && loomyLedgerModelName(gpt))) return 'GPT'
  const claude = name.replace(/^anthropic(?:'s)?\s+/i, '')
  if (/^claude(?:[ -](?:sonnet|opus|haiku))?$/i.test(claude) || (/^claude/i.test(claude) && loomyLedgerModelName(claude))) return 'Claude'
  if (loomyLedgerModelName(name) || /^(?:qwen|千问|通义千问|gemini)$/i.test(name)) return 'Other'
  // 表外型号只认具体的产品 ID（例如 Nebula-7B），或明确「模型名=专名」；泛称、拒答不是型号。
  if (/^(?:unknown|unavailable|unspecified|undefined|unnamed|undisclosed|version|model|assistant|chatbot|robot|none|null|auto|sorry|cannot|unsure|hidden|private|secret|refused|an?|llm|ai)(?:$|[._ -]|\d)/i.test(name)) return undefined
  if (/^[a-z][a-z]{2,23}[-_ ](?:[vrkx]?\d{1,4}[a-z]?)(?:[._-][a-z0-9]{1,12}){0,4}$/i.test(name) ||
      (explicitName && /^[A-Z][a-z][A-Za-z]{1,29}$/.test(name))) return 'Other'
}

/** 仅供本插件固定中性身份探针调用；任何正文都不对外投影，命中只返回固定标签。 */
export function probeSelfReportedModel(payload) {
  const content = assistantFinalText(payload)
  if (!content) return undefined
  const normalized = content.normalize('NFKC').trim().replace(/[’‘]/g, "'").replace(/[‐‑–—]/g, '-')
  if (DOUBTFUL.test(normalized) || BRAND_MENTIONS.filter(pattern => pattern.test(normalized)).length > 1) return undefined
  if (SPARK_WORD.test(normalized)) return keywordSpark(normalized)
  const text = normalized
    .replace(GREETING, '').replace(/[。.!！]$/, '').trim().replace(SOURCE_TAIL, '').replace(VERSION_TAIL, '').replace(IDENTITY_SUFFIX, '').trim()
    .replace(IDENTITY, '').replace(CN_MAKER, '').replace(EN_MODEL, '').trim()
  const explicitName = /(?:我的(?:真实)?(?:底层)?模型(?:名(?:称)?|型号)?(?:是|为|:)|\bmy model(?: name)? is\b)/i.test(normalized)
  const alias = /^([^()]+?)\s*\(([^()]+)\)$/.exec(text)
  if (!alias) return nonTargetName(text, explicitName)
  const label = nonTargetName(alias[1], explicitName)
  if (label && label !== 'Other' && label === nonTargetName(alias[2])) return label
}

export function probeSelfReportedSpark(payload) {
  const label = probeSelfReportedModel(payload)
  return isLoomyNonTargetReport(label) ? undefined : label
}

export function routeObservation(status, extra = {}) {
  return { status, checkedAt: Date.now(), ...extra }
}

/** `workspaceRequest` 已解包 data；兼容完整信封。返回中若显式指向别的 turn，不能算本次证据。 */
export function servedModelFromTurn(value, expectedTurnId) {
  if (!isObject(value) || value.success === false) return undefined
  const data = Object.hasOwn(value, 'data') ? value.data : value
  if (!isObject(data) || data.success === false || data.found !== true) return undefined
  if (expectedTurnId !== undefined && [value, data].some(row => ['turnId', 'turn_id'].some(
    key => Object.hasOwn(row, key) && row[key] !== expectedTurnId))) return undefined
  return loomyLedgerModelName(data.modelName)
}
