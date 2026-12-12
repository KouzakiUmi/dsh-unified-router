import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

// 归档视图不进发布包。仅为旧组件的离线回归构造独立 VM 源码，宿主和 RPC 均为内存桩。
// 真实设置页、旧快照、跨渠道路由等测试始终使用未经修改的 lib/client.js。
export function archivedClient(id) {
  assert.ok(['loomy', 'teleagent'].includes(id))
  const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const contract = readFileSync(new URL(`../lib/managed-providers/${id}-contract.js`, import.meta.url), 'utf8').replace(/^export /gm, '')
  const view = readFileSync(new URL(`../src/client/providers/${id}.js`, import.meta.url), 'utf8')
    .replace(/^export /gm, '')
  assert.ok(!client.includes(`const ${id} = managedChannel(`), '生产客户端不能包含归档视图')
  const anchor = 'const PROVIDERS = Object.freeze(registeredProviders.filter(provider => channelSpec(provider.id).card !== false)'
  assert.ok(client.includes(anchor))
  return client.replace(anchor, () => `${contract}\n${view}\nregisteredProviders.push(${id})\n` +
    `const PROVIDERS = Object.freeze(registeredProviders.filter(provider => provider === ${id} || channelSpec(provider.id).card !== false)`)
}
