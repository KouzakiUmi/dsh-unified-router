import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as nextTick } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const built = await build({
  entryPoints: [fileURLToPath(new URL('../vendor/channel-pack/src/sse.ts', import.meta.url))],
  alias: { '@deepseek-ai/dsh-llm': fileURLToPath(new URL('./kernel.mjs', import.meta.url)) },
  bundle: true, platform: 'node', format: 'esm', write: false,
})
const { readWithIdleTimeout } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].contents).toString('base64')}`)

test('取消已进入 read 的空闲 Qoder 流：送回原取消原因，关闭底层，不等待远端确认', async () => {
  const ctl = new AbortController(), reason = new Error('cancel fixture')
  let stream, cancels = 0, release
  const cleanup = new Promise(resolve => { release = resolve })
  const reader = new ReadableStream({
    start(controller) { stream = controller },
    cancel() { cancels++; return cleanup },
  }).getReader()
  const pending = readWithIdleTimeout(reader, 5_000, 'qoder', ctl.signal).catch(e => e)
  try {
    await nextTick()
    ctl.abort(reason)
    assert.equal(await Promise.race([pending, nextTick('still waiting')]), reason)
    assert.equal(cancels, 1)
  } finally {
    release(); if (!cancels) stream.close()
    await pending; reader.releaseLock()
  }
})

test('空闲超时与用户取消是两种结果；成功读取后不留下会误关下一次读取的监听器', async () => {
  let cancelled = 0
  const idle = new ReadableStream({ cancel() { cancelled++ } }).getReader()
  try {
    await assert.rejects(readWithIdleTimeout(idle, 8, 'qoder'), { code: 'TIMEOUT' })
    assert.equal(cancelled, 1)
  } finally { idle.releaseLock() }

  const ctl = new AbortController()
  const reader = new ReadableStream({ start(s) { s.enqueue(Uint8Array.of(11)); s.enqueue(Uint8Array.of(22)); s.close() } }).getReader()
  try {
    assert.deepEqual((await readWithIdleTimeout(reader, 500, 'qoder', ctl.signal)).value, Uint8Array.of(11))
    ctl.abort()
    assert.deepEqual((await reader.read()).value, Uint8Array.of(22))
  } finally { reader.releaseLock() }
})
