import test from 'node:test'
import assert from 'node:assert/strict'
import * as channel from '../lib/managed-channel.js'
import * as contract from '../lib/managed-contract.js'
import { sharedManagedWriteQueue } from '../lib/managed-account-store.js'

test('自管管理器保留原有导出，复用契约对象且不公开内部助手', () => {
  const names = [
    'MANAGED_METHODS', 'MANAGED_WRITE_METHODS', 'MANAGED_MAX_ACCOUNTS', 'MANAGED_ERROR_CODES',
    'MANAGED_CHECKIN_OUTCOMES', 'MANAGED_CHECKIN_QUERY_OUTCOMES', 'MANAGED_TASK_OUTCOMES',
    'publicManagedWindow', 'publicManagedModel',
  ]
  assert.deepEqual(Object.keys(channel).sort(), [...names, 'createManagedChannelManager'].sort())
  for (const name of names) assert.equal(channel[name], contract[name], name)
})

test('自管窗口按码点限长，过滤非有限数字、未知作用域和额外字段', () => {
  assert.equal(channel.publicManagedWindow({ name: '' }), null)
  const name = '周'.repeat(79) + '🌙'
  assert.deepEqual(channel.publicManagedWindow({
    name: name + '尾', used: Infinity, balance: 0, period: '7d', quotaRole: 'other',
    models: ['m', 'm', 'invalid id'], raw: 'private',
  }), {
    name, used: null, amount: null, limit: null, balance: 0, display: '', unit: '',
    resetsAt: '', expiresAt: '', span: null, runsOutAt: '', runsOut: null, period: '7d', models: ['m'],
  })
})

test('自管目录拒绝危险 ID，规范思考档位，只保留白名单内的嵌套字段', () => {
  for (const id of ['__proto__', 'constructor', 'prototype', ' m']) assert.equal(channel.publicManagedModel({ id }), null)
  assert.deepEqual(channel.publicManagedModel({
    id: 'm', name: '示例', efforts: ['medium', 'unknown', 'none'], defaultEffort: 'none',
    api: { npm: 'pkg', raw: 'private' }, meta: { itemId: 7, raw: 'private' }, raw: 'private',
  }), {
    id: 'm', name: '示例', context: null, output: null, attachment: null, reasoning: true,
    efforts: ['off', 'medium'], defaultEffort: 'off', free: false, rate: null, rateWas: null,
    rateLabel: '', rateTone: '', protocol: '', api: { npm: 'pkg', url: '', protocol: '' }, meta: { itemId: '7' },
  })
})

test('账号写队列优先按状态文件归一；无文件时按凭据服务和索引引用隔离', () => {
  const service = {}
  const fileQueue = sharedManagedWriteQueue('state.json', service, 'a')
  assert.equal(fileQueue, sharedManagedWriteQueue('./state.json', {}, 'b'))
  assert.notEqual(fileQueue, sharedManagedWriteQueue('other.json', service, 'a'))
  const queue = sharedManagedWriteQueue(undefined, service, 'a')
  assert.equal(queue, sharedManagedWriteQueue(undefined, service, 'a'))
  assert.notEqual(queue, sharedManagedWriteQueue(undefined, service, 'b'))
  assert.notEqual(queue, sharedManagedWriteQueue(undefined, {}, 'a'))
  assert.notEqual(sharedManagedWriteQueue(), sharedManagedWriteQueue())
})
