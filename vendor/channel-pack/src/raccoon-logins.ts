// 只管理本实例发起的授权任务。浏览器会话锁由宿主提供，账号写入仍受池的租约保护。
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { Context } from '@deepseek-ai/cordis'
import type { AccountCredentialLease, AccountPool } from './account-pool.js'
import type { RaccoonAuth } from './raccoon-auth.js'
import type { RaccoonCredential } from './raccoon.js'
import type { RpcCreateAccountRequest, RpcCreateAccountResponse } from './types.js'
import { RACCOON } from './raccoon-product.js'

export interface LoginScope {
  cancel(owner: { provider: string; relaySession: string }): Promise<boolean>
  dispose(): Promise<void>
}

interface Task {
  provider: string
  relaySession?: string
  controller: AbortController
  done: Promise<void>
}

export function createRaccoonLogins(ctx: Context, pool: AccountPool, options: {
  failed: (lease: AccountCredentialLease, provider: string) => Promise<void>
  nickname: (saved: RaccoonCredential, id: string) => string
  settled?: (provider: string, id: string, success: boolean) => void
}) {
  const tasks = new Map<string, Task>()
  let disposed = false
  const owner = RACCOON.id

  // 启动只恢复明确标记的中断任务。旧版普通账号即使暂时没有凭据也不能删除。
  const recovery = pool.listAllAccounts().then(async entries => {
    for (const entry of entries) {
      if (disposed || entry.provider !== owner || entry.pendingLogin !== true || tasks.has(entry.id)) continue
      const lease = pool.credentialLeaseForAccount(entry.id, entry.credentialRef)
      if (!lease) continue
      try {
        const saved = await ctx.credentials.resolve(credentialRef(entry.credentialRef))
        if (saved === undefined) await pool.removeAccount(entry.id, lease)
        else if (saved.value) await pool.updateAccountCredentialMetadata(lease, { pendingLogin: false }, saved.value)
      } catch { /* 凭据暂不可读：保留占位，下次启动再确认。 */ }
    }
  }).catch(() => {})

  function start(auth: RaccoonAuth, req: RpcCreateAccountRequest, id: string, refName: string, request?: AbortSignal) {
    if (disposed) throw new Error('请求已结束')
    const controller = new AbortController()
    const { signal } = controller
    const relaySession = req.method === 'relay' ? req.relaySession ?? crypto.randomUUID() : undefined
    if (relaySession && [...tasks.values()].some(t => t.relaySession === relaySession)) throw new Error('已有转接正在进行，请先取消')
    const task: Task = { provider: req.provider, relaySession, controller, done: Promise.resolve() }
    tasks.set(id, task)
    // account.create 是短请求；只有在返回句柄之前，请求中断才代表撤销启动。
    const stop = () => controller.abort()
    request?.addEventListener('abort', stop, { once: true })
    let ready!: (value: RpcCreateAccountResponse) => void, fail!: (err: Error) => void
    const response = new Promise<RpcCreateAccountResponse>((resolve, reject) => { ready = resolve; fail = reject })
    task.done = (async () => {
      let lease: AccountCredentialLease | undefined
      let flow: Awaited<ReturnType<RaccoonAuth['startLogin']>> | undefined
      let announced = false, saved = false
      try {
        await recovery
        request?.throwIfAborted()
        signal.throwIfAborted()
        await pool.addAccount({ id, provider: owner, nickname: id, enabled: true, pendingLogin: true,
          credentialRef: refName, refreshable: false, createdAt: Date.now() })
        lease = pool.credentialLeaseForAccount(id, refName)
        if (!lease) throw new Error('请求已结束')
        signal.throwIfAborted()
        flow = await auth.startLogin({ method: relaySession ? 'relay' : 'loopback', accountId: id,
          loopback: { signal }, relay: { signal, relaySession } })
        flow.result.catch(() => {})
        signal.throwIfAborted()
        request?.removeEventListener('abort', stop)
        task.relaySession = flow.relaySession
        announced = true
        ready(flow.relaySession
          ? { accountId: id, loginMode: 'relay', relaySession: flow.relaySession, loginUrl: '' }
          : { accountId: id, loginMode: 'url', loginUrl: flow.loginUrl })
        // 取消不依赖某个适配器的 result 一定会主动拒绝；迟到的结果永不参与写回。
        const credential = await waitForLogin(flow.result, signal)
        signal.throwIfAborted()
        if (!pool.isAccountCredentialLeaseCurrent(lease)) return
        const result = await auth.persistLogin(credential, { refName, accountId: id, pool, expectedGeneration: lease.generation, signal })
        const data = JSON.parse(result.access) as RaccoonCredential
        saved = await pool.updateAccountCredentialMetadata(lease, {
          pendingLogin: false, nickname: options.nickname(data, id), refreshable: result.refreshable,
          expiresAt: result.expires > 0 ? result.expires : undefined,
        }, result.access)
        if (saved && !signal.aborted) {
          const plan = await auth.fetchPlan(data, signal)
          if (!signal.aborted) await pool.updateAccountCredentialMetadata(lease, { plan }, result.access)
        }
      } catch (error) {
        if (lease && !saved) await options.failed(lease, owner)
        // 不传播浏览器异常、回调参数或凭据。只有本地并发锁可返回确定的冲突提示。
        if (!announced) fail(new Error(error instanceof Error && error.message === '已有转接正在进行，请先取消'
          ? '已有转接正在进行，请先取消' : '无法启动账号授权，请检查登录环境后重新添加账号。'))
      } finally {
        request?.removeEventListener('abort', stop)
        if (flow) { try { await flow.close?.() } catch {} }
        tasks.delete(id)
        if (announced && !disposed) options.settled?.(owner, id, saved)
      }
    })()
    return response
  }

  async function cancel({ provider, relaySession }: { provider: string; relaySession: string }) {
    if (!relaySession) return false
    const task = [...tasks.values()].find(t => t.provider === provider && t.relaySession === relaySession)
    if (!task) return false
    task.controller.abort()
    await task.done
    return true
  }
  async function dispose() {
    disposed = true
    const pending = [...tasks.values()]
    for (const task of pending) task.controller.abort()
    await Promise.allSettled([recovery, ...pending.map(task => task.done)])
  }
  return { start, cancel, dispose, recovery }
}

function waitForLogin(result: Promise<RaccoonCredential>, signal: AbortSignal) {
  return new Promise<RaccoonCredential>((resolve, reject) => {
    const cancel = () => reject(new Error('请求已结束'))
    signal.addEventListener('abort', cancel, { once: true })
    result.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
    if (signal.aborted) cancel()
  })
}
