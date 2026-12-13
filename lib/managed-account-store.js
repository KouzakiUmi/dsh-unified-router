import { resolve } from 'node:path'

// 同一渠道的多个 manager 实例（热重载/测试交接）必须共享账号索引与凭据写队列，
// 否则旧实例可在验证 commitId 后、unset 前被新实例插入，删掉新凭据。
const managedStateWriteQueues = new Map()
const managedCredentialWriteQueues = new WeakMap()
export function sharedManagedWriteQueue(stateFile, credentialsService, accountsRef) {
  if (stateFile) {
    const key = resolve(stateFile)
    let queue = managedStateWriteQueues.get(key)
    if (!queue) {
      queue = { tail: Promise.resolve() }
      managedStateWriteQueues.set(key, queue)
    }
    return queue
  }
  if (credentialsService && (typeof credentialsService === 'object' || typeof credentialsService === 'function')) {
    let refs = managedCredentialWriteQueues.get(credentialsService)
    if (!refs) {
      refs = new Map()
      managedCredentialWriteQueues.set(credentialsService, refs)
    }
    let queue = refs.get(accountsRef)
    if (!queue) {
      queue = { tail: Promise.resolve() }
      refs.set(accountsRef, queue)
    }
    return queue
  }
  return { tail: Promise.resolve() }
}
