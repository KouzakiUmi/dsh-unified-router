// Raccoon 目录边界回归：失败/空目录保留旧值、读磁盘缓存不算远端权威、恢复成功后写回。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const kernel = path.join(root, 'test/kernel.mjs')
const bundled = await build({
  stdin: {
    contents: `
      export { RaccoonAdapter } from './vendor/channel-pack/src/raccoon-adapter.ts'
      export { RACCOON } from './vendor/channel-pack/src/raccoon-product.ts'
    `,
    resolveDir: root,
    sourcefile: 'raccoon-catalog-edge-entry.ts',
    loader: 'ts',
  },
  alias: {
    '@deepseek-ai/cordis': kernel,
    '@deepseek-ai/dsh-credentials': kernel,
    '@deepseek-ai/dsh-llm': kernel,
    '@deepseek-ai/schemastery': kernel,
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
})
const { RaccoonAdapter, RACCOON } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`)

const row = (id, name) => ({ id, name, contextWindow: 256_000, maxTokens: 63_999, supportsImage: true })

function adapterFor(dir, fetchRemoteModels, scope = 'free') {
  return new RaccoonAdapter({
    product: RACCOON,
    credentialRef: 'RACCOON_ACCESS_TOKEN',
    resolveCredential: async () => ({ access_token: 'fixture' }),
    refresh: async () => undefined,
    catalogFile: path.join(dir, 'catalog.json'),
    catalogScope: () => scope,
    ...(fetchRemoteModels ? { fetchRemoteModels } : {}),
  })
}

test('Raccoon 目录：失败/明确空目录保留旧值；缓存不是远端权威；成功后更新缓存', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'raccoon-catalog-edge-'))
  try {
    let mode = 'ok'
    let calls = 0
    const fetchRemote = async () => {
      calls += 1
      if (mode === 'throw') throw new Error('offline')
      if (mode === 'empty') return { models: [], complete: true }
      if (mode === 'new') return { models: [row('remote-b', 'Remote B')], complete: true }
      return { models: [row('remote-a', 'Remote A')], complete: true }
    }
    const first = adapterFor(dir, fetchRemote)
    assert.deepEqual((await first.listModels('raccoon')).map(m => m.id), ['remote-a'])
    assert.equal(first.catalogStatus().source, 'remote')
    assert.equal(first.isRemoteCatalog(), true)

    // 旧缓存：可用但不算本轮远端目录；不能据此当「上游已确认」去剪模型偏好。
    const cached = adapterFor(dir, fetchRemote)
    assert.deepEqual((await cached.listModels('raccoon')).map(m => m.id), ['remote-a'])
    assert.equal(cached.catalogStatus().source, 'cached')
    assert.equal(cached.isRemoteCatalog(), false)

    // 刷新失败：保留旧值，不回落兜底表，也不把旧缓存改写成 remote。
    mode = 'throw'
    assert.equal((await cached.refreshRemoteModels()).source, 'cached')
    assert.deepEqual((await cached.listModels('raccoon')).map(m => m.id), ['remote-a'])
    assert.equal(cached.isRemoteCatalog(), false)

    // 上游明确返回空目录：同样保留上一份成功目录（空目录不是「模型全部下架」的证据）。
    mode = 'empty'
    assert.equal((await cached.refreshRemoteModels()).source, 'cached')
    assert.deepEqual((await cached.listModels('raccoon')).map(m => m.id), ['remote-a'])
    assert.equal(calls, 3)

    // 一个缓存也没有时，失败/空目录才回退兜底表：兜底表不写进远端缓存文件。
    const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'raccoon-catalog-fresh-'))
    try {
      const fresh = adapterFor(freshDir, fetchRemote)
      assert.equal((await fresh.refreshRemoteModels()).source, 'fallback')
      assert.equal(fs.existsSync(path.join(freshDir, 'catalog.json')), false)
      assert.deepEqual(fresh.listAllModels().map(m => m.id), RACCOON.fallbackModels.map(m => m.id))
      const listed = (await fresh.listModels('raccoon')).map(m => m.id)
      assert.ok(listed.length > 0 && listed.every(id => RACCOON.fallbackModels.some(m => m.id === id)))
    } finally {
      fs.rmSync(freshDir, { recursive: true, force: true })
    }

    // 恢复成功：写回新目录并恢复远端权威标记。
    mode = 'new'
    assert.equal((await cached.refreshRemoteModels()).source, 'remote')
    assert.equal(cached.isRemoteCatalog(), true)
    assert.deepEqual((await cached.listModels('raccoon')).map(m => m.id), ['remote-b'])
    const reopened = adapterFor(dir, fetchRemote)
    assert.deepEqual((await reopened.listModels('raccoon')).map(m => m.id), ['remote-b'])
    assert.equal(reopened.catalogStatus().source, 'cached')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
