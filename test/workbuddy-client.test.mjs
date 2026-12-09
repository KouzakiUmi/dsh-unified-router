import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

test('WorkBuddy：实时读和游标读取都保留未确认空表之前的行，且手动刷新不会误报成功', async () => {
  let client
  vm.runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), {
    URL, AbortController, AbortSignal, window: { __ModuleLoader__: { load(spec) { client = spec.factory(() => ({})) } } },
  })
  const account = { id: 'workbuddy-aaaaaaaa', name: '测试', signedIn: true, updatedAt: 10, windows: [{ name: 'Credits', balance: 12 }] }
  let value = { enabled: true, accounts: [account] }, at = 0
  const store = client.createRouterStore(async method => {
    const reply = method === 'workbuddy.snapshot' ? value : method === 'workbuddy.models' ? { models: [] }
      : method === 'settings.snapshot' ? { cursor: String(++at), entries: { 'workbuddy/workbuddy.snapshot': { at, stale: false, value } } } : null
    return { ok: true, value: reply }
  }, 'workbuddy')
  try {
    assert.ok(await store.load('workbuddy'))
    const last = store.getSnapshot().workbuddy.accounts[0]
    value = { enabled: true, accounts: [] }
    await store.load('workbuddy', false, true)
    assert.deepEqual(store.getSnapshot().workbuddy.accounts[0], last)
    assert.ok(store.getSnapshot().workbuddyStale)
    assert.equal(await store.refreshQuota(), false)
    assert.doesNotMatch(store.getSnapshot().notice, /已更新/)
    assert.deepEqual(store.getSnapshot().workbuddy.accounts[0], last)
    value = { ...value, accountsEmptyConfirmed: true }
    assert.equal(await store.refreshQuota(), true)
    assert.equal(store.getSnapshot().workbuddy.accounts.length, 0)
    assert.equal(store.getSnapshot().workbuddyStale, false)
  } finally { store.dispose() }
})
