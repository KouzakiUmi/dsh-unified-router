/**
 * TRAE CN 新版 Agent 任务通道（`/api/agent/v3/create_agent_task`）。
 *
 * ## 为什么需要它（2026-12-21/24 实测）
 *
 * TRAE CN 从 2026-12-21 起对部分账号的 `llm_utils_chat` 全部返回 4011
 * （新版报文形态是 HTTP 403 `{"code":4011,"message":"access_rejected [U002]"}`），
 * 同一账号、同一凭据在官方客户端仍可正常对话。官方客户端（Trae CN 3.4.38，
 * build 2.3.118797）已改走 Agent 任务通道，并用 AES-256-GCM 密封请求体。
 *
 * 协议实现口径对齐同类项目 magpie-community/opencode-trae-auth 0.2.90–0.2.93
 * （MIT）的实测：`body = base64(nonce[12] || ciphertext || tag[16])`，密钥为
 * 客户端内置 32 字节 key 的前 8 字节与 8 字节随机 salt 异或，AAD 为
 * `x-requested-at`（Unix 秒）的 ASCII 文本；salt 以 hex 放在 `x-request-pin`。
 *
 * 这里只做与官方客户端同形的请求封装与响应事件读取：不伪造设备凭证、
 * 不绕过鉴权与计费；凭据仍用账号本人已有的 Cloud-IDE-JWT。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { release as osRelease } from 'node:os'
import { crc32 } from 'node:zlib'
import { normalizeTraeToolSchema } from './trae-schema.js'
import { traeWireDeviceId, type TraeCredential } from './trae.js'
import type { TraeProduct } from './trae-product.js'
import { traeGatewaySignatureHeaders, type TraeGatewaySignature } from './trae-gateway-signature.js'

/** Agent 任务端点（与目录、对话同一 Agent 网关）。 */
export const TRAE_AGENT_TASK_PATH = '/api/agent/v3/create_agent_task'

/** 图片上传与商业计费记录使用 TRAE 的 billing 网关。 */
export const TRAE_AGENT_TASK_BILLING_HOST = 'https://api5-normal.mchost.guru'
export const TRAE_AGENT_TASK_UPLOAD_PATH = '/api/ide/v1/get_resource_upload_url'
export const TRAE_AGENT_TASK_UPLOAD_DONE_PATH = '/api/ide/v1/commit_resource_upload_result'

/** 官方客户端身份（Trae CN 3.4.38，实测 2026-12-16 起）。 */
export const TRAE_AGENT_TASK_CLIENT = Object.freeze({
  version: '3.4.38',
  code: '20261124',
})

/** 客户端内置的 masticate 固定密钥（与官方客户端及公开同血统实现一致）。 */
const TRAE_AGENT_TASK_BASE_KEY = Buffer.from(
  '6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955',
  'hex',
)

const OLD_IMAGE_TEXT = '[历史图片（早前轮次已发过，本轮未重新附上）]'
const UNSEEN_IMAGE_TEXT = '[an image, which this model can\'t see]'
const IMAGE_KINDS: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

export interface TraeAgentTaskImage {
  data: Buffer
  mime: string
}

export interface TraeAgentTaskFlat {
  prompt: string
  system: string
  images: TraeAgentTaskImage[]
}

export interface SealedTraeAgentTaskBody {
  body: string
  pin: string
  at: string
}

/**
 * 按客户端格式密封 Agent 任务请求体。
 *
 * `at` 是 Unix 秒字符串，既是 `x-requested-at` 头，也是 AES-GCM 的 AAD；
 * 解密时必须使用与密封时完全相同的 `pin`（16 hex）和 `at`。
 */
export function sealTraeAgentTaskBody(
  plain: string,
  options: {
    salt?: Buffer
    nonce?: Buffer
    at?: number
  } = {},
): SealedTraeAgentTaskBody {
  const salt = Buffer.from(options.salt ?? randomBytes(8))
  const nonce = Buffer.from(options.nonce ?? randomBytes(12))
  if (salt.length !== 8) throw new TypeError('TRAE agent task salt 必须是 8 字节')
  if (nonce.length !== 12) throw new TypeError('TRAE agent task nonce 必须是 12 字节')
  const at = String(options.at ?? Math.floor(Date.now() / 1000))
  const key = Buffer.from(TRAE_AGENT_TASK_BASE_KEY)
  for (let i = 0; i < 8; i++) key[i] ^= salt[i]
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(at, 'ascii'))
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plain, 'utf8')), cipher.final()])
  return {
    body: Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString('base64'),
    pin: salt.toString('hex'),
    at,
  }
}

/** 密封的逆操作，供离线回归与排查使用；生产请求不需要。 */
export function unsealTraeAgentTaskBody(body: string, pin: string, at: string): string {
  const salt = Buffer.from(pin, 'hex')
  if (salt.length !== 8) throw new TypeError('TRAE agent task pin 必须是 16 hex')
  const key = Buffer.from(TRAE_AGENT_TASK_BASE_KEY)
  for (let i = 0; i < 8; i++) key[i] ^= salt[i]
  const blob = Buffer.from(body, 'base64')
  if (blob.length < 12 + 16) throw new TypeError('TRAE agent task 密文过短')
  const decipher = createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12))
  decipher.setAAD(Buffer.from(String(at), 'ascii'))
  decipher.setAuthTag(blob.subarray(blob.length - 16))
  return Buffer.concat([decipher.update(blob.subarray(12, blob.length - 16)), decipher.final()]).toString('utf8')
}

function platformLabel(): string {
  if (process.platform === 'win32') return 'Windows'
  if (process.platform === 'darwin') return 'macOS'
  return 'Linux'
}

/** 构造 Agent 任务请求头（与官方客户端 harness 栈同形）。 */
export function traeAgentTaskHeaders(
  credential: Pick<TraeCredential, 'uid' | 'device_id' | 'machine_id' | 'access_token'>,
  product: TraeProduct,
  sealed: Pick<SealedTraeAgentTaskBody, 'pin' | 'at'> | null,
  gatewaySignature?: TraeGatewaySignature,
): Record<string, string> {
  const trace = randomBytes(16).toString('hex')
  const span = randomBytes(8).toString('hex')
  const deviceId = traeWireDeviceId(credential)
  const platform = platformLabel()
  return {
    'Content-Type': 'application/json',
    Accept: sealed ? 'text/event-stream' : 'application/json',
    'User-Agent': 'TraeClient/TTNet',
    Authorization: `Cloud-IDE-JWT ${credential.access_token}`,
    'X-Cloudide-Token': credential.access_token,
    'X-Ide-Token': credential.access_token,
    'X-Uid': String(credential.uid),
    'X-App-Id': product.appId,
    'App-Version': TRAE_AGENT_TASK_CLIENT.version,
    'X-App-Version': TRAE_AGENT_TASK_CLIENT.version,
    'X-Ide-Version': TRAE_AGENT_TASK_CLIENT.version,
    'X-Ide-Version-Code': TRAE_AGENT_TASK_CLIENT.code,
    'X-App-Version-Code': TRAE_AGENT_TASK_CLIENT.code,
    'X-Ide-Version-Type': 'stable',
    'X-Plugin-Channel': 'stable_cn',
    'Package-Type': 'stable_cn',
    'X-Device-Id': deviceId,
    'X-Machine-Id': credential.machine_id,
    'X-Device-Type': platform === 'macOS' ? 'macos' : platform.toLowerCase(),
    'X-Device-Cpu': process.arch || 'unknown',
    'X-OS-Version': `${platform} ${osRelease()}`,
    'X-Device-Brand': encodeURIComponent(product.deviceBrand || 'All Series'),
    'Request-Traffic-Type': 'prod',
    'X-User-Region': 'CN',
    'X-Harness': '1',
    'X-Bridge-Transport': 'aha',
    'X-Agent-Host-Type': '0',
    'X-Lgw-Req-Sdk-Type': '3',
    'X-Custom-Trace-Id': trace,
    Traceparent: `00-${trace}-${span}-01`,
    'X-Flow-Traceparent': `04-${trace}-${span}-01`,
    'X-Request-Id': `req_${randomUUID()}`,
    'X-Trae-Request-Id': randomUUID(),
    ...traeGatewaySignatureHeaders(gatewaySignature, trace, span),
    ...(sealed ? {
      'X-Request-Pin': sealed.pin,
      'X-Requested-At': sealed.at,
      'X-Requested-At-Ms': String(Date.now()),
    } : {}),
  }
}

export interface TraeAgentTaskTool {
  name: string
  description?: string
  parameters?: unknown
}

export interface TraeAgentTaskInput {
  model: string
  credential: Pick<TraeCredential, 'uid' | 'device_id' | 'access_token'>
  /** 已由适配器序列化成 OpenAI wire 形状的消息（不含 system）。 */
  messages: readonly Record<string, unknown>[]
  system?: string
  tools?: readonly TraeAgentTaskTool[]
  /** 当前模型是否接受图片；false 时只保留“有图但不可见”占位。 */
  sees?: boolean
  /** 已摊平并完成上传准备的对话，避免重复解析。 */
  flat?: TraeAgentTaskFlat
  /** 与 flat.images 一一对应的资源 ID。 */
  imageIds?: readonly string[]
  effort?: string
  conversationId?: string
  now?: Date
}

function partsOf(content: unknown): unknown[] {
  if (content == null) return []
  if (typeof content === 'string') return [content]
  return Array.isArray(content) ? content : [content]
}

function isImagePart(part: unknown): boolean {
  if (typeof part !== 'object' || part === null) return false
  const p = part as Record<string, unknown>
  return p.type === 'image_url' || p.type === 'image' || p.type === 'input_image' || p.image_url != null
}

function textOfPart(part: unknown): string {
  if (typeof part === 'string') return part
  if (typeof part !== 'object' || part === null) return ''
  const p = part as Record<string, unknown>
  if (['text', 'input_text', 'output_text'].includes(String(p.type ?? '')) || (!p.type && 'text' in p)) {
    return String(p.text ?? p.content ?? '')
  }
  return ''
}

function dayOf(now: Date): { date: string; stamp: string } {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'long',
  })
  const parts = Object.fromEntries(formatter.formatToParts(now).map(part => [part.type, part.value]))
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    stamp: `${parts.year}${parts.month}${parts.day} 00:00:00, ${parts.weekday}`,
  }
}

function imageOf(part: unknown): TraeAgentTaskImage | undefined {
  if (typeof part !== 'object' || part === null) return undefined
  const row = part as Record<string, unknown>
  const url = typeof row.image_url === 'string' ? row.image_url
    : (row.image_url as { url?: unknown } | undefined)?.url ?? row.url
  const match = typeof url === 'string'
    ? /^data:([^;,]+)(?:;[^;,]*)*;base64,/i.exec(url)
    : null
  if (!match) return undefined
  const mime = match[1]!.toLowerCase().replace('image/jpg', 'image/jpeg')
  if (!IMAGE_KINDS[mime]) return undefined
  const data = Buffer.from(url.slice(match[0].length), 'base64')
  return data.length > 0 ? { data, mime } : undefined
}

function said(content: unknown, picture: (part: unknown) => string): string {
  return partsOf(content)
    .map(part => isImagePart(part) ? picture(part) : textOfPart(part))
    .filter(Boolean)
    .join('\n')
    .trim()
}

/**
 * 把 wire 消息摊平成 Agent 任务接收的单条 prompt，同时拆出 system 规则。
 * 当前轮图片进入上传清单；更早轮次图片只留历史占位，远程 URL 无法上传时
 * 返回 `undefined`，让调用方保留旧通道尝试。
 */
export function flattenTraeAgentTaskMessages(
  messages: readonly Record<string, unknown>[],
  options: { sees?: boolean } = {},
): TraeAgentTaskFlat | undefined {
  if (!Array.isArray(messages) || messages.length === 0) return undefined
  const roleOf = (message: Record<string, unknown> | undefined): string => String(message?.role ?? 'user').toLowerCase()
  const back = (from: number, match: (role: string) => boolean): number => {
    let index = from
    while (index > 0 && match(roleOf(messages[index - 1]))) index--
    return index
  }
  const end = back(messages.length, role => role === 'assistant')
  const asked = back(end, role => role !== 'assistant')
  const userEnd = back(end, role => role !== 'user')
  const userFrom = back(userEnd, role => role === 'user')
  const images: TraeAgentTaskImage[] = []
  let lost = false
  let at = 0
  const picture = (part: unknown): string => {
    if (!isImagePart(part)) return textOfPart(part)
    if (options.sees === false) return UNSEEN_IMAGE_TEXT
    const image = at >= asked || (at >= userFrom && at < userEnd) ? imageOf(part) : undefined
    if (image !== undefined) return `[Image #${images.push(image)}]`
    if (at >= asked) lost = true
    return OLD_IMAGE_TEXT
  }
  const flattenedText = (content: unknown): string => said(content, picture)
  const toolNames = new Map<string, string>()
  for (const message of messages) {
    if (!Array.isArray(message?.tool_calls)) continue
    for (const call of message.tool_calls as unknown[]) {
      if (typeof call !== 'object' || call === null) continue
      const c = call as Record<string, unknown>
      const fn = c.function as Record<string, unknown> | undefined
      if (typeof c.id === 'string' && typeof fn?.name === 'string') toolNames.set(c.id, fn.name)
    }
  }
  const blocks: string[] = []
  const systemParts: string[] = []
  for (at = 0; at < messages.length; at++) {
    const message = messages[at]
    if (typeof message !== 'object' || message === null) continue
    const role = roleOf(message)
    if (role === 'system' || role === 'developer') {
      const text = flattenedText(message.content)
      if (text) systemParts.push(text)
      continue
    }
    if (role === 'user') {
      blocks.push('User: ' + flattenedText(message.content))
      continue
    }
    if (role === 'assistant') {
      const text = flattenedText(message.content)
      let out = text ? 'Assistant: ' + text : 'Assistant:'
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls as unknown[] : []) {
        if (typeof call !== 'object' || call === null) continue
        const c = call as Record<string, unknown>
        const fn = c.function as Record<string, unknown> | undefined
        const name = String(fn?.name ?? c.name ?? '').trim()
        let args = fn?.arguments ?? c.arguments
        if (args && typeof args === 'object') args = JSON.stringify(args)
        out += `\n[Assistant called tool ${name} (call_id=${String(c.id ?? '')}) with arguments: ${args ?? ''}]`
      }
      blocks.push(out)
      continue
    }
    if (role === 'tool' || role === 'function') {
      const id = String(message.tool_call_id ?? '')
      const name = String(message.name ?? toolNames.get(id) ?? '').trim()
      blocks.push(`Tool result (call_id=${id}${name ? ', name=' + name : ''}):\n` + flattenedText(message.content))
      continue
    }
    blocks.push(`${role}: ${flattenedText(message.content)}`)
  }
  if (blocks.length === 0 || lost) return undefined
  return { prompt: blocks.join('\n\n'), system: systemParts.join('\n\n'), images }
}

const uploadedImages = new Map<string, { id: string; at: number }>()
const UPLOADED_IMAGE_TTL_MS = 60 * 60 * 1000
const UPLOADED_IMAGE_MAX = 500

function renamedImageId(value: unknown): string {
  if (typeof value !== 'object' || value === null) return ''
  const row = value as Record<string, unknown>
  if (typeof row.override_resource_id === 'string' && row.override_resource_id.length > 0) return row.override_resource_id
  for (const nested of Object.values(row)) {
    const id = renamedImageId(nested)
    if (id) return id
  }
  return ''
}

/** 把当前轮图片上传到 TRAE 资源 store；失败由调用方回退旧通道。 */
export async function uploadTraeAgentTaskImage(
  credential: Pick<TraeCredential, 'uid' | 'device_id' | 'machine_id' | 'access_token'>,
  product: TraeProduct,
  image: TraeAgentTaskImage,
  options: {
    fetchImpl?: typeof fetch
    signal?: AbortSignal
    now?: number
    cache?: Map<string, { id: string; at: number }>
    gatewaySignature?: TraeGatewaySignature
  } = {},
): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch
  const cache = options.cache ?? uploadedImages
  const now = options.now ?? Date.now()
  const key = `${credential.uid || createHash('sha256').update(credential.access_token).digest('hex')}|${createHash('sha256').update(image.data).digest('hex')}`
  const cached = cache.get(key)
  if (cached !== undefined && now - cached.at < UPLOADED_IMAGE_TTL_MS) return cached.id
  const ask = async (path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const response = await fetchImpl(`${TRAE_AGENT_TASK_BILLING_HOST}${path}`, {
      method: 'POST',
      headers: traeAgentTaskHeaders(credential, product, null, options.gatewaySignature),
      body: JSON.stringify(body),
      redirect: 'error',
      signal: options.signal,
    })
    if (!response.ok) throw new Error('TRAE 图片上传请求未完成')
    const parsed: unknown = await response.json()
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('TRAE 图片上传响应格式未确认')
    const row = parsed as Record<string, unknown>
    const nested = row.Result ?? row.result ?? row.data
    return typeof nested === 'object' && nested !== null && !Array.isArray(nested)
      ? { ...row, ...(nested as Record<string, unknown>) }
      : row
  }
  const extension = IMAGE_KINDS[image.mime]
  if (!extension) throw new Error('TRAE 不支持该图片格式')
  const target = await ask(TRAE_AGENT_TASK_UPLOAD_PATH, {
    targets: [`${randomUUID()}.${extension}`], biz_type: 'image',
  })
  const stores = Array.isArray(target.store_infos) ? target.store_infos : []
  const store = stores[0] as Record<string, unknown> | undefined
  const storeUri = typeof store?.store_uri === 'string' ? store.store_uri : ''
  const hosts = Array.isArray(target.upload_hosts) ? target.upload_hosts : [target.upload_hosts]
  const rawHost = hosts.find(value => typeof value === 'string' && value.length > 0)
  if (!store || storeUri.length === 0 || typeof rawHost !== 'string') throw new Error('TRAE 图片上传地址未确认')
  const host = /^https?:\/\//i.test(rawHost) ? rawHost : `https://${rawHost}`
  const put = await fetchImpl(`${host.replace(/\/+$/, '')}/${storeUri.replace(/^\/+/, '')}`, {
    method: 'PUT',
    headers: {
      Authorization: String(store.auth ?? ''),
      'Content-CRC32': crc32(image.data).toString(16).padStart(8, '0'),
      'Content-Type': image.mime,
    },
    body: image.data,
    redirect: 'error',
    signal: options.signal,
  })
  if (!put.ok) throw new Error('TRAE 图片上传未完成')
  await put.body?.cancel().catch(() => {})
  let done: Record<string, unknown> | null = null
  try {
    done = await ask(TRAE_AGENT_TASK_UPLOAD_DONE_PATH, {
      oids: [storeUri], success_oids: [storeUri], session_key: target.session_key, biz_type: 'image',
    })
  } catch (error) {
    if (options.signal?.aborted) throw error
  }
  const id = renamedImageId(done) || renamedImageId(target) || storeUri
  cache.delete(key)
  cache.set(key, { id, at: now })
  if (cache.size > UPLOADED_IMAGE_MAX) cache.delete(cache.keys().next().value!)
  return id
}

/** 与官方客户端 harness 的工具提示同形：末尾告知可调用工具及其 MCP 入口。 */
export function traeAgentTaskToolNote(names: readonly string[]): string {
  if (names.length === 0) return ''
  return `Available tools: ${names.join(', ')}.\nOnly these can be run in this conversation. Call one through run_mcp, with server_name "client" and tool_name exactly as written here. A call to any other name fails, even if an earlier turn made one.`
}

function agentTaskTools(tools: readonly TraeAgentTaskTool[] | undefined): {
  list: unknown[]
  names: Record<string, string[]>
  toolNames: string[]
} {
  const list = (tools ?? []).map(tool => {
    const schema = tool.parameters === undefined || tool.parameters === null
      ? { type: 'object', properties: {} }
      : normalizeTraeToolSchema(tool.parameters)
    return {
      name: tool.name,
      full_label: 'client_' + tool.name,
      description: String(tool.description ?? ''),
      input_schema: JSON.stringify(schema),
    }
  })
  if (list.length === 0) return { list: [], names: {}, toolNames: [] }
  return {
    list: [{ server_name: 'client', defer_loading_server_name: 'client', tools: list }],
    names: { client: list.map(tool => tool.name) },
    toolNames: list.map(tool => tool.name),
  }
}

function agentTaskVariables(input: {
  model: string
  prompt: string
  system: string
  deviceId: string
  platform: string
  osVersion: string
  now: Date
}): Record<string, unknown> {
  const day = dayOf(input.now)
  const shell = input.platform === 'Windows' ? 'powershell7+' : 'bash'
  return {
    agent_name: 'Agent', agent_type: 'solo_agent', is_solo_mode: true, is_in_chat_mode: false, is_in_plan_v2: true,
    finish_tool_name: 'finish', response_can_be_text: true, native_function_call: true, is_auto_mode: false,
    powered_by: input.model, date: day.date, current_time: day.stamp, user_timezone: 'Asia/Shanghai',
    workspace_folder: '', workspace_folders: '', workspace_rule: '', global_rule: '', left_turns: null,
    enable_multi_agent_reader: false, sub_agents: null, parent_agent_instruction: null, user_auto_run_prompt: null,
    custom_agent_prompt: input.system || null, system_type: input.platform, locale: 'zh-cn', language_settings: 'zh-cn',
    environment_context: '', os_version: input.osVersion, available_commands: null, actived_environments: '',
    supported_environments: '', init_env_enabled: 'true', has_terminal_info: true, max_terminals_count: 5,
    available_terminals_count: 0,
    available_terminals: '<available_terminal>\nNo available terminals. Running command will automatically create a new terminal.\n</available_terminal>',
    terminal_shell_type: shell, memory_info: null, project_chat_memory_folder: '', chat_memory_folder: '',
    project_id_for_chat_memory: '', enable_chat_memory_with_history: false, enable_todo_list: true, empty_todo_list: true,
    current_filename: '', brand: 'Trae', hash_workspace: false, hash_code: 0, hash_file: 0, hash_folder: 0,
    is_command: false, identifier: '', is_inline_chat: false, badge_clickable: true, workspace_path: '', file_path: null,
    is_workspace_folder_changed: false, is_worktree: false, home_dir: '', unique_user_id: input.deviceId,
    workspace_id: '', user_data_dir: '', skills_dir: null, vm_session_base_dir: null, work_dir: null, upload_dir: null,
    design_libraries_dir: null, enable_terminal_tool: null, enable_plan_mode: null, language: '', raw_input: input.prompt,
    input: input.prompt, doc_type: '', sandbox_mode_enabled: 'true', sandbox_filesystem_config: '', sandbox_network_config: null,
    ralph_loop_context: null, is_scheduled_task: null,
  }
}

/** Agent 任务用基础模型名，不把 `__dev` / `__max` 明细后缀当成模型 ID。 */
export function traeAgentTaskModelId(model: string): string {
  const trimmed = model.trim()
  const base = trimmed.includes('__') ? trimmed.split('__')[0]! : trimmed
  return base
}

/**
 * 构造 Agent 任务请求体；当前轮带图（无法上传）时返回 `undefined`。
 */
export function buildTraeAgentTaskBody(input: TraeAgentTaskInput): Record<string, unknown> | undefined {
  const flat = input.flat ?? flattenTraeAgentTaskMessages(input.messages, { sees: input.sees })
  if (!flat) return undefined
  const imageIds = input.imageIds ?? []
  if (flat.images.length !== imageIds.length) return undefined
  const deviceId = traeWireDeviceId(input.credential)
  const system = [input.system, flat.system].filter((value): value is string => typeof value === 'string' && value.length > 0).join('\n\n')
  const tools = agentTaskTools(input.tools)
  const prompt = [flat.prompt, traeAgentTaskToolNote(tools.toolNames)].filter(Boolean).join('\n\n')
  const query = JSON.stringify([
    { type: 'text', data: { content: prompt } },
    ...imageIds.map(image_id => ({ type: 'image', data: { image_id } })),
  ])
  const model = traeAgentTaskModelId(input.model)
  const platform = platformLabel()
  const osVersion = `${platform} ${osRelease()}`
  const now = input.now ?? new Date()
  const variables = agentTaskVariables({
    model, prompt, system,
    deviceId,
    platform, osVersion, now,
  })
  const body: Record<string, unknown> = {
    agent_id: null, tunnel_id: null, is_custom_model: false, provider: '',
    conversation_id: input.conversationId || randomUUID(),
    session_id: randomBytes(12).toString('hex'),
    user_id: String(input.credential.uid ?? ''),
    device_id: deviceId,
    ide_version: TRAE_AGENT_TASK_CLIENT.version,
    plugin_channel: 'stable_cn',
    agent_type: 'solo_agent', function: 'solo_agent',
    config_name: model, model_name: model, config_source: 1,
    agent_version: 'v3', mode_type: 2, is_solo_mode: true, session_type: 'side_chat', permission_profile_id: 'auto_approval',
    extra: { auth_token: input.credential.access_token, user_scope: 'marscode' },
    query,
    user_input: {
      id: randomBytes(12).toString('hex'),
      messages: [
        { type: 'text', text_content: prompt },
        ...imageIds.map(image_id => ({ type: 'image', image_id })),
      ],
      query,
    },
    history_id_list: [], missing_history: null, available_tool_list: [],
    mcp_tool_list: tools.list,
    mcp_tool_name: tools.names,
    render_context: { variables: JSON.stringify(variables), references: {} },
    request_seq: 1, queue_id: null, custom_agent_list: [], custom_subagent_info: {},
    extra_config: {
      disable_parallel_agent: true, enable_todo_list: true, enable_core_memory: false,
      enable_ask_user_question_tool_user_config: true, enable_init_command_user_config: false,
      enable_chat_memory_user_config: false, enable_cloud_memory_client_config: false,
      disable_exit_plan_mode_tool: true, visible_session_ids: null, hooks_configured: false,
    },
    skill_list: [], skill_list_changed: false, access_type: 0, is_remote_req: false, mcp_folder_base_path: '',
    enable_decouple_model_extra_config: true, history_message_limit: 600,
    raw_rules: system ? [{ file_path: 'SYSTEM_INSTRUCTIONS.md', content: system, rule_type: 'always_apply' }] : [],
  }
  if (input.effort !== undefined && input.effort.length > 0) {
    body.reasoning_effort_level = String(input.effort)
  }
  return body
}

/**
 * 合并 Agent 任务 `tool_call` 事件的参数分片。
 *
 * 上游按 key 下发字符串片段或完整值：同一 key 的字符串若以已累积值为前缀视为
 * 快照替换，否则拼接；非字符串值整值覆盖。纯字符串片段则回退为 JSON 拼接。
 */
export function mergeTraeAgentArgumentPieces(pieces: readonly unknown[]): Record<string, unknown> | undefined {
  const fields = new Map<string, { text: string; raw: unknown; isString: boolean }>()
  const rawFragments: string[] = []
  for (let piece of pieces) {
    if (typeof piece === 'string') {
      const trimmed = piece.trim()
      if (!trimmed) continue
      try {
        piece = JSON.parse(trimmed)
      } catch {
        rawFragments.push(piece)
        continue
      }
    }
    if (typeof piece !== 'object' || piece === null || Array.isArray(piece)) continue
    for (const [key, value] of Object.entries(piece as Record<string, unknown>)) {
      const slot = fields.get(key) ?? { text: '', raw: undefined, isString: false }
      fields.set(key, slot)
      if (typeof value === 'string') {
        if (!value) continue
        slot.isString = true
        slot.text = slot.text && value.startsWith(slot.text) ? value : slot.text + value
      } else {
        slot.raw = value
      }
    }
  }
  if (fields.size > 0) {
    const out: Record<string, unknown> = {}
    for (const [key, slot] of fields) {
      if (slot.isString) out[key] = slot.text
      else if (slot.raw !== undefined) out[key] = slot.raw
    }
    return out
  }
  if (rawFragments.length > 0) {
    try {
      const parsed = JSON.parse(rawFragments.join(''))
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    } catch { /* 参数残缺，交由调用方按 MALFORMED 处理 */ }
  }
  return undefined
}

function plainToolName(name: string): string {
  return name.toLowerCase().replace(/[\s_.-]+/g, '')
}

interface TraeToolShape {
  properties: Record<string, unknown>
  required: string[]
}

function toolShape(tool: TraeAgentTaskTool): TraeToolShape {
  let schema = tool.parameters
  if (typeof schema === 'string') {
    try { schema = JSON.parse(schema) } catch { schema = undefined }
  }
  const row = typeof schema === 'object' && schema !== null && !Array.isArray(schema)
    ? schema as Record<string, unknown>
    : {}
  const properties = typeof row.properties === 'object' && row.properties !== null && !Array.isArray(row.properties)
    ? row.properties as Record<string, unknown>
    : {}
  return { properties, required: Array.isArray(row.required) ? row.required.filter((key): key is string => typeof key === 'string') : [] }
}

function toolArgumentFits(schema: unknown, value: unknown): boolean {
  const row = typeof schema === 'object' && schema !== null && !Array.isArray(schema)
    ? schema as Record<string, unknown>
    : {}
  const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
  const declared = row.type === undefined ? [] : Array.isArray(row.type) ? row.type : [row.type]
  if (declared.length > 0 && !declared.includes(actual)
    && !(actual === 'number' && Number.isInteger(value) && declared.includes('integer'))) return false
  return !Array.isArray(row.enum) || row.enum.includes(value)
}

function toolCallFits(args: Record<string, unknown>, shape: TraeToolShape): boolean {
  return shape.required.every(key => args[key] !== undefined)
    && Object.entries(args).every(([key, value]) => Object.hasOwn(shape.properties, key)
      && toolArgumentFits(shape.properties[key], value))
}

const STARTS_AGENT = /(?:^|__)(?:task|(?:(?:spawn|run|start|launch)[_-]?)?(?:sub[_-]?)?agent)$/i
const CARRIES_CONVERSATION = /(?<!\b(?:not|never|without) |n't )(?:\bfork|\binherit|\balready sees)/i
const TRAE_AGENT_TYPES = new Set(['search', 'generalpurposetask', 'linuxoperationexpert'])
const AGENT_TYPE_FIELDS = ['subagent_type', 'agent_type', 'agent_preset', 'agent']

/** 只认“从 prompt 新建 agent”的工具；fork/inherit 语义不参与 Task 还原。 */
function startsFreshAgent(tool: TraeAgentTaskTool): boolean {
  const shape = toolShape(tool)
  const prompt = shape.properties.prompt
  if (!STARTS_AGENT.test(tool.name) || prompt === undefined
    || !toolArgumentFits(prompt, '') || Object.keys(shape.properties).some(key => /fork/i.test(key))) return false
  const promptRow = typeof prompt === 'object' && prompt !== null ? prompt as Record<string, unknown> : {}
  const description = String(tool.description ?? '')
  const firstSentence = description.split(/[.\n]/, 1)[0] ?? ''
  return !CARRIES_CONVERSATION.test(firstSentence)
    && !CARRIES_CONVERSATION.test(String(promptRow.description ?? ''))
    && !/\bomit[^.\n]*\bfork/i.test(description)
}

/**
 * 上游内置 Task 与 DSH 的 subagent 同名语义不同：只有唯一一个“从 prompt 新建”
 * 声明工具时才把 Task 的参数还原过去，多个候选或形状不符均保持原样。
 */
function freshAgentCall(
  name: string,
  args: Record<string, unknown>,
  offered: readonly TraeAgentTaskTool[],
): { name: string; arguments: string } | undefined {
  if (plainToolName(name) !== 'task') return undefined
  const candidates = offered.filter(startsFreshAgent)
  if (candidates.length !== 1 || candidates[0]!.name.includes('__')) return undefined
  const tool = candidates[0]!
  const shape = toolShape(tool)
  const { query, prompt, subagent_type: kind, response_language: language, ...rest } = args
  const work = [...new Set([query, prompt].filter((value): value is string => typeof value === 'string' && value.trim().length > 0))]
  if (work.length !== 1) return undefined
  const out: Record<string, unknown> = Object.fromEntries(
    Object.entries(rest).filter(([, value]) => value !== null && value !== undefined && value !== ''),
  )
  out.prompt = work[0]
  if (language !== undefined && language !== null && language !== '' && Object.hasOwn(shape.properties, 'response_language')) {
    out.response_language = language
  }
  const field = AGENT_TYPE_FIELDS.find(key => Object.hasOwn(shape.properties, key))
  if (kind !== undefined && kind !== null && kind !== '' && field !== undefined && !(field in out)) {
    const allowed = (shape.properties[field] as { enum?: unknown } | undefined)?.enum
    if (Array.isArray(allowed) ? allowed.includes(kind) : field === 'subagent_type' && !TRAE_AGENT_TYPES.has(plainToolName(String(kind)))) {
      out[field] = kind
    }
  }
  return toolCallFits(out, shape) ? { name: tool.name, arguments: JSON.stringify(out) } : undefined
}

/**
 * 还原 Agent 任务的工具调用：模型通过 `run_mcp` 调声明过的 MCP 工具，
 * 需要把 `{server_name, tool_name, args}` 解包成声明里的工具名与参数对象。
 */
export function unwrapTraeAgentToolCall(
  name: string,
  argumentsText: string,
  declared: ReadonlySet<string>,
  offered: readonly TraeAgentTaskTool[] = [],
): { name: string; arguments: string } {
  const original = argumentsText.trim()
  let parsed: Record<string, unknown> | undefined
  if (original !== '') {
    try {
      const value: unknown = JSON.parse(original)
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) parsed = value as Record<string, unknown>
    } catch { /* 保持原样 */ }
  }
  if (name === 'run_mcp' && parsed) {
    let inner = String(parsed.tool_name ?? parsed.name ?? '').trim()
    let args: unknown = parsed.args ?? parsed.arguments
    if (typeof args === 'string') {
      try { args = JSON.parse(args) } catch { args = { arguments: args } }
    }
    if (inner.startsWith('client_') && !declared.has(inner) && declared.has(inner.slice(7))) inner = inner.slice(7)
    if (inner) {
      const obj = typeof args === 'object' && args !== null && !Array.isArray(args) ? args : {}
      return { name: inner, arguments: JSON.stringify(obj) }
    }
  }
  if (parsed !== undefined) {
    const fresh = freshAgentCall(name, parsed, offered)
    if (fresh !== undefined) return fresh
  }
  if (declared.size > 0 && !declared.has(name)) {
    const plain = plainToolName(name)
    const matches = offered.length > 0
      ? offered.filter(candidate => plainToolName(candidate.name) === plain)
      : [...declared].map(candidate => ({ name: candidate }))
    if (matches.length === 1 && (offered.length === 0 || parsed === undefined || toolCallFits(parsed, toolShape(matches[0]!)))) {
      return { name: matches[0]!.name, arguments: original }
    }
  }
  return { name, arguments: original }
}
