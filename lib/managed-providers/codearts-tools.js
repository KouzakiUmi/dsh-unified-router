// CodeArts 长工具名出站别名与响应还原。
// 网关拒绝超过 64 字符的函数名（`InferHub.001001017.413` Function name length over limit），
// 而 Agent 的 MCP 工具名常常更长。出站时把超长的名字确定性地截成「前 55 字符 + `_` + SHA-256 前 8 位」
// （共 64 字符）：同一名字每次请求都截成同一别名，历史里的工具调用因此仍能对上工具；
// 两个开头相同的名字靠哈希区分。别名若与请求里已有的短名或别的别名碰撞，则加盐重截，
// 保证映射始终能唯一还原回原名。覆盖工具声明、历史调用与 tool_choice / function_call 等全部命名位。
import { createHash } from 'node:crypto'

export const CODEARTS_TOOL_NAME_LIMIT = 64
const KEEP = 55

function cutToolName(name, salt) {
  let head = name.slice(0, KEEP)
  // 不截断半个代理对。
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1)
  const hex = createHash('sha256').update(salt ? `${name}\u0000${salt}` : name).digest('hex')
  return `${head}_${hex.slice(0, 8)}`
}

// 请求体里所有给工具命名的位置：tools / functions 声明、tool_choice / function_call、
// 历史消息的 tool_calls / function_call，以及 role 为 tool / function 的消息名。
export function codeArtsToolNameSlots(body) {
  const slots = []
  const slot = (obj, key) => {
    if (obj && typeof obj === 'object' && typeof obj[key] === 'string') slots.push({ obj, key })
  }
  for (const t of Array.isArray(body?.tools) ? body.tools : []) slot(t?.function, 'name')
  for (const f of Array.isArray(body?.functions) ? body.functions : []) slot(f, 'name')
  const choice = body?.tool_choice
  if (choice && typeof choice === 'object') slot(choice.function, 'name')
  if (body?.function_call && typeof body.function_call === 'object') slot(body.function_call, 'name')
  for (const m of Array.isArray(body?.messages) ? body.messages : []) {
    if (!m || typeof m !== 'object') continue
    for (const c of Array.isArray(m.tool_calls) ? m.tool_calls : []) slot(c?.function, 'name')
    slot(m.function_call, 'name')
    if (m.role === 'tool' || m.role === 'function') slot(m, 'name')
  }
  return slots
}

// 就地把超长工具名截成别名，返回「别名 → 原名」映射；没有超长名时返回 null。
// 长名按固定顺序处理，碰撞加盐重截，确保同一请求体每次得到同一组别名。
export function shortenCodeArtsToolNames(body) {
  const slots = codeArtsToolNameSlots(body)
  if (!slots.some(s => s.obj[s.key].length > CODEARTS_TOOL_NAME_LIMIT)) return null
  const taken = new Set(slots.map(s => s.obj[s.key]).filter(n => n.length <= CODEARTS_TOOL_NAME_LIMIT))
  const short = new Map()
  const names = new Map()
  const long = [...new Set(slots.map(s => s.obj[s.key]).filter(n => n.length > CODEARTS_TOOL_NAME_LIMIT))].sort()
  for (const name of long) {
    let cut = cutToolName(name, 0)
    for (let salt = 1; taken.has(cut) || names.has(cut); salt += 1) cut = cutToolName(name, salt)
    short.set(name, cut)
    names.set(cut, name)
  }
  for (const s of slots) {
    const cut = short.get(s.obj[s.key])
    if (cut) s.obj[s.key] = cut
  }
  return names
}

// 响应还原器：把出站别名换回 Agent 自己的工具名。
// 完整名字（JSON 完成体或单帧整名）直接查表；流式分片名按 (choice, call) 累积，
// 凑齐整个别名后再补发原名剩余部分，公共前缀（截断头部）可先行透传。
// 流结束时 flush 把未能凑齐的残留分片补发，避免名字被截断丢失。
export function createCodeArtsNameRestorer(names) {
  if (!names || !names.size) return null
  const cuts = [...names.keys()]
  const keepOf = cut => cut.length - 9 // 别名 = 头部 + `_` + 8 位哈希
  const calls = new Map() // `${choice}:${call}` → { got, sent, kind, callIndex }

  const restorePiece = (key, piece, kind, callIndex) => {
    let c = calls.get(key)
    if (!c) calls.set(key, c = { got: '', sent: 0, kind, callIndex })
    // 整名一次到达（首次或网关在后续 delta 重复整名）：只补未发部分，
    // 避免客户端已拼出分片后再收整名而重复名字。
    if (names.has(piece)) {
      const own = names.get(piece)
      const out = c.sent >= own.length ? '' : own.slice(c.sent)
      c.got = own
      c.sent = own.length
      return out
    }
    c.got += piece
    if (names.has(c.got)) {
      const own = names.get(c.got)
      const out = own.slice(c.sent)
      c.sent = own.length
      c.got = own
      return out
    }
    // 仍是某别名的真前缀：只透传公共头部（与原名一致的部分），其余暂存。
    if (c.got.length < CODEARTS_TOOL_NAME_LIMIT) {
      const matching = cuts.filter(cut => cut.startsWith(c.got))
      if (matching.length) {
        const keep = Math.min(...matching.map(keepOf))
        const upTo = Math.min(c.got.length, keep)
        const out = upTo > c.sent ? c.got.slice(c.sent, upTo) : ''
        c.sent = Math.max(c.sent, upTo)
        return out
      }
    }
    const out = c.got.slice(c.sent)
    c.sent = c.got.length
    return out
  }

  // 补发暂存而未凑齐的名字残留（best-effort，不合成成功终止）；match 筛选要补发的选择项。
  const drain = match => {
    const out = []
    for (const [key, c] of calls) {
      if (!match(key) || c.sent >= c.got.length) continue
      const ci = Number(key.split(':')[0])
      const remainder = c.got.slice(c.sent)
      c.sent = c.got.length
      if (c.kind === 'fc') out.push({ index: ci, delta: { function_call: { name: remainder } } })
      else out.push({ index: ci, delta: { tool_calls: [{ index: c.callIndex, function: { name: remainder } }] } })
    }
    return out
  }

  return {
    // 还原一个已归一化的 choice：delta 走分片状态机，message 整名查表。
    choice(choice, ci) {
      if (!choice || typeof choice !== 'object') return choice
      const delta = choice.delta
      if (delta && typeof delta === 'object') {
        if (Array.isArray(delta.tool_calls)) {
          delta.tool_calls.forEach((call, k) => {
            const fn = call?.function
            if (fn && typeof fn.name === 'string') {
              const ti = Number.isInteger(call.index) ? call.index : k
              fn.name = restorePiece(`${ci}:${ti}`, fn.name, 'tool', ti)
            }
          })
        }
        if (delta.function_call && typeof delta.function_call.name === 'string') {
          delta.function_call.name = restorePiece(`${ci}:fc`, delta.function_call.name, 'fc')
        }
      }
      const msg = choice.message
      if (msg && typeof msg === 'object') {
        if (Array.isArray(msg.tool_calls)) {
          for (const call of msg.tool_calls) {
            const fn = call?.function
            if (fn && typeof fn.name === 'string' && names.has(fn.name)) fn.name = names.get(fn.name)
          }
        }
        if (msg.function_call && typeof msg.function_call.name === 'string' && names.has(msg.function_call.name)) {
          msg.function_call.name = names.get(msg.function_call.name)
        }
      }
      return choice
    },
    // 流收尾：补发全部暂存残留。须在合成 finish 之前调用。
    flush() {
      return drain(() => true)
    },
    // 只补发指定选择项的尾部：须在对应 finish（含显式 finish）之前发出，
    // 否则严格客户端见 finish_reason 即停，会丢掉名字尾部。
    flushChoice(ci) {
      return drain(key => Number(key.split(':')[0]) === ci)
    },
  }
}