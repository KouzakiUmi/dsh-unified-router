// 宿主公共 I/O 原语：原子 JSON 写入、有界流式响应读取与可选服务获取。
import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/** 读取宿主可选服务（优先 ctx.get，兼容测试桩直接属性访问）。 */
export function serviceOf(ctx, name) {
  if (ctx === null || typeof ctx !== 'object') return undefined
  if (typeof ctx.get === 'function') {
    try { return ctx.get(name) } catch {}
  }
  try { return ctx[name] } catch { return undefined }
}

/** 异步原子写入 JSON（UUID 临时文件 + 0600/0700 + rename + finally 清理）。 */
export async function writeJsonAtomic(file, value) {
  const temporary = file + '.' + randomUUID() + '.tmp'
  try {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600 })
    await rename(temporary, file)
  } finally { await unlink(temporary).catch(() => {}) }
}

/** 同步原子写入 JSON（UUID 临时文件 + 0600/0700 + rename + finally 清理）。 */
export function writeJsonAtomicSync(file, value) {
  const temporary = file + '.' + randomUUID() + '.tmp'
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 })
    renameSync(temporary, file)
  } finally {
    try { unlinkSync(temporary) } catch {}
  }
}

/**
 * 有界流式读取 Fetch Response 字节体。
 * 默认超过 maxBytes 时取消流并抛错；truncate: true 时取消流并截断返回前 maxBytes 字节。
 */
export async function readLimitedBytes(response, maxBytes, signal, { truncate = false } = {}) {
  const limit = Number.isSafeInteger(maxBytes) && maxBytes >= 0 ? maxBytes : Infinity
  const reader = response?.body?.getReader?.()
  if (!reader) {
    signal?.throwIfAborted()
    const raw = Buffer.from(await response.arrayBuffer())
    if (raw.byteLength > limit) {
      if (truncate) return raw.subarray(0, limit)
      throw new Error(`响应体超过 ${limit} 字节上限`)
    }
    return raw
  }
  const chunks = []
  let total = 0
  try {
    for (;;) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      const chunk = value instanceof Uint8Array ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : Buffer.from(value)
      if (total + chunk.byteLength > limit) {
        await reader.cancel().catch(() => {})
        if (truncate) {
          const remain = limit - total
          if (remain > 0) chunks.push(chunk.subarray(0, remain))
          break
        }
        throw new Error(`响应体超过 ${limit} 字节上限`)
      }
      chunks.push(chunk)
      total += chunk.byteLength
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  }
  return Buffer.concat(chunks)
}
