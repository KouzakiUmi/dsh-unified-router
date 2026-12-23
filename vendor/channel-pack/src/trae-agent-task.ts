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
 * 协议实现口径对齐同类项目 magpie-community/opencode-trae-auth 0.2.90
 * （MIT）的实测：`body = base64(nonce[12] || ciphertext || tag[16])`，密钥为
 * 客户端内置 32 字节 key 的前 8 字节与 8 字节随机 salt 异或，AAD 为
 * `x-requested-at`（Unix 秒）的 ASCII 文本；salt 以 hex 放在 `x-request-pin`。
 *
 * 这里只做与官方客户端同形的请求封装与响应事件读取：不伪造设备凭证、
 * 不绕过鉴权与计费；凭据仍用账号本人已有的 Cloud-IDE-JWT。
 */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { release as osRelease } from 'node:os'
import { normalizeTraeToolSchema } from './trae-schema.js'
import { traeWireDeviceId, type TraeCredential } from './trae.js'
import type { TraeProduct } from './trae-product.js'

/** Agent 任务端点（与目录、对话同一 Agent 网关）。 */
export const TRAE_AGENT_TASK_PATH = '/api/agent/v3/create_agent_task'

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
  sealed: Pick<SealedTraeAgentTaskBody, 'pin' | 'at'>,
): Record<string, string> {
  const trace = randomBytes(16).toString('hex')
  const span = randomBytes(8).toString('hex')
  const deviceId = traeWireDeviceId(credential)
  const platform = platformLabel()
  return {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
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
    'X-Request-Pin': sealed.pin,
    'X-Requested-At': sealed.at,
    'X-Requested-At-Ms': String(Date.now()),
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

function said(content: unknown): string {
  return partsOf(content)
    .map(part => isImagePart(part) ? OLD_IMAGE_TEXT : textOfPart(part))
    .filter(Boolean)
    .join('\n')
    .trim()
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

/**
 * 把 wire 消息摊平成 Agent 任务接收的单条 prompt，同时拆出 system 规则。
 *
 * 当前轮（末尾连续 user 消息）带图时返回 `undefined`：Agent 任务需要单独的
 * 上传步骤，本模块不伪造上传；调用方据此保留旧通道尝试。
 */
export function flattenTraeAgentTaskMessages(
  messages: readonly Record<string, unknown>[],
): { prompt: string; system: string } | undefined {
  if (!Array.isArray(messages) || messages.length === 0) return undefined
  let turnStart = messages.length
  while (turnStart > 0 && messages[turnStart - 1]?.role === 'user') turnStart--
  for (let i = turnStart; i < messages.length; i++) {
    if (partsOf(messages[i]?.content).some(isImagePart)) return undefined
  }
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
  for (const message of messages) {
    if (typeof message !== 'object' || message === null) continue
    const role = String(message.role ?? 'user').toLowerCase()
    if (role === 'system' || role === 'developer') {
      const text = said(message.content)
      if (text) systemParts.push(text)
      continue
    }
    if (role === 'user') {
      blocks.push('User: ' + said(message.content))
      continue
    }
    if (role === 'assistant') {
      const text = said(message.content)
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
      blocks.push(`Tool result (call_id=${id}${name ? ', name=' + name : ''}):\n` + said(message.content))
      continue
    }
    blocks.push(`${role}: ${said(message.content)}`)
  }
  if (blocks.length === 0) return undefined
  return { prompt: blocks.join('\n\n'), system: systemParts.join('\n\n') }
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
  credential: Pick<TraeCredential, 'uid' | 'device_id'>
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
    is_workspace_folder_changed: false, is_worktree: false, home_dir: '', unique_user_id: String(input.credential.device_id || input.credential.uid || ''),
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
  const flat = flattenTraeAgentTaskMessages(input.messages)
  if (!flat) return undefined
  const system = [input.system, flat.system].filter((value): value is string => typeof value === 'string' && value.length > 0).join('\n\n')
  const tools = agentTaskTools(input.tools)
  const prompt = [flat.prompt, traeAgentTaskToolNote(tools.toolNames)].filter(Boolean).join('\n\n')
  const query = JSON.stringify([{ type: 'text', data: { content: prompt } }])
  const model = traeAgentTaskModelId(input.model)
  const platform = platformLabel()
  const osVersion = `${platform} ${osRelease()}`
  const now = input.now ?? new Date()
  const variables = agentTaskVariables({
    model, prompt, system,
    credential: { uid: input.credential.uid, device_id: input.credential.device_id },
    platform, osVersion, now,
  })
  const body: Record<string, unknown> = {
    agent_id: null, tunnel_id: null, is_custom_model: false, provider: '',
    conversation_id: input.conversationId || randomUUID(),
    session_id: randomBytes(12).toString('hex'),
    user_id: String(input.credential.uid ?? ''),
    device_id: String(input.credential.device_id ?? ''),
    ide_version: TRAE_AGENT_TASK_CLIENT.version,
    plugin_channel: 'stable_cn',
    agent_type: 'solo_agent', function: 'solo_agent',
    config_name: model, model_name: model, config_source: 1,
    agent_version: 'v3', mode_type: 2, is_solo_mode: true, session_type: 'side_chat', permission_profile_id: 'auto_approval',
    extra: { auth_token: input.credential.access_token, user_scope: 'marscode' },
    query,
    user_input: {
      id: randomBytes(12).toString('hex'),
      messages: [{ type: 'text', text_content: prompt }],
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

/**
 * 还原 Agent 任务的工具调用：模型通过 `run_mcp` 调声明过的 MCP 工具，
 * 需要把 `{server_name, tool_name, args}` 解包成声明里的工具名与参数对象。
 */
export function unwrapTraeAgentToolCall(
  name: string,
  argumentsText: string,
  declared: ReadonlySet<string>,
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
  if (declared.size > 0 && !declared.has(name)) {
    const plain = plainToolName(name)
    const matches = [...declared].filter(candidate => plainToolName(candidate) === plain)
    if (matches.length === 1) return { name: matches[0]!, arguments: original }
  }
  return { name, arguments: original }
}
