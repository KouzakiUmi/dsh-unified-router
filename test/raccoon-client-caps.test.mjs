// Raccoon 家族客户端能力声明回归：永久积分只认官方规则里永久有效的充值（加油包）积分。
import test from 'node:test'
import assert from 'node:assert/strict'
import { raccoonSettings } from '../src/client/providers/raccoon.js'
import { raccoonPro } from '../src/client/providers/raccoon-pro.js'

test('Raccoon 家族 permanentPackageNames 是充值积分，不把 1 年有效的奖励积分当永久', () => {
  const free = raccoonSettings({
    id: 'raccoon', familyTitle: 'Raccoon', family: [], capabilities: { unifiedModels: true, relayLogin: true },
  })
  assert.deepEqual(free.caps.permanentPackageNames, ['充值积分'])
  assert.ok(!free.caps.permanentPackageNames.includes('奖励积分'))
  assert.deepEqual(raccoonPro.caps.permanentPackageNames, ['充值积分'])
  // 每日积分领取已移除：不渲染签到/一键领取入口，也不参与自动签到调度。
  assert.equal(free.caps.autoCheckin, false)
  assert.equal(free.caps.dailyReward, false)
})
