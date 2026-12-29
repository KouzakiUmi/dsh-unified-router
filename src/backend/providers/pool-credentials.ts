import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { reportLedgerAccount } from '../../../vendor/channel-pack/src/token-ledger.js'
import {
  accountCredentialContextOf,
  withAccountCredentialContext,
  withDefaultCredentialContext,
  type AccountCredentialLease,
  type AccountPool,
} from '../../../vendor/channel-pack/src/account-pool.js'
import type { ProviderContext } from './context.js'

interface PoolAuth {
  refresh(): Promise<unknown>
  refreshAccountCredential(
    ref: string,
    pool: AccountPool,
    id: string,
    expectedGeneration?: number,
  ): Promise<unknown>
}

export function pooledCredentials<T>(
  { ctx, pool, accountForRefresh, throwIfAllAccountsRateLimited }: ProviderContext,
  product: { id: string; displayName: string; defaultCredentialRef: string },
  auth: PoolAuth,
  onAccount?: (id?: string) => void,
) {
  const ref = credentialRef(product.defaultCredentialRef)
  const bind = <V>(credential: V, lease: AccountCredentialLease): V =>
    typeof credential === 'object' && credential !== null
      ? withAccountCredentialContext(credential, lease)
      : credential
  const leaseFor = (accountId: string, credentialRef: string): AccountCredentialLease => {
    const lease = pool.credentialLeaseForAccount(accountId, credentialRef)
    if (lease === undefined) throw new Error(`${product.id}: 当前请求的账号已移除或凭据引用已变化`)
    return lease
  }
  return {
    credentialRef: ref,
    async resolveCredential(modelId?: string): Promise<T | undefined> {
      const available = await pool.getAvailableAccount(product.id, modelId ?? '')
      onAccount?.(available?.entry.id)
      if (available) {
        reportLedgerAccount(product.id, available.entry.id)
        const lease = accountCredentialContextOf(available.credential)
        if (lease === undefined || !pool.isAccountCredentialLeaseCurrent(lease)) {
          throw new Error(`${product.id}: 选中账号的凭据租约已失效`)
        }
        return bind(available.credential as T, lease)
      }
      throwIfAllAccountsRateLimited(product, modelId)
      // 旧默认 ref 只兼容真正的单凭据模式，不能越过池内停用、身份或套餐限制。
      // 目录直连也会以 modelId=undefined 解析凭据；池内有账号时一律不得回退旧 ref。
      if (pool.listAccountsByProvider(product.id).length) {
        throw new LlmError(`${product.displayName}: 当前模型没有可用账号，请检查账号授权与套餐`, 'MISSING_CREDENTIAL')
      }
      const resolved = await ctx.credentials.resolve(ref)
      if (!resolved) return undefined
      let credential
      try { credential = JSON.parse(resolved.value) } catch { return undefined }
      if (modelId && (!credential || !pool.canInfer(product.id, credential, modelId))) {
        throw new LlmError(`${product.displayName}: 请检查账号授权与套餐`, 'MISSING_CREDENTIAL')
      }
      return typeof credential === 'object' && credential !== null
        ? withDefaultCredentialContext(credential) as T : credential
    },
    async refresh(accountId?: string) {
      const available = await accountForRefresh(product.id, accountId)
      if (available) {
        const lease = leaseFor(available.entry.id, available.entry.credentialRef)
        await auth.refreshAccountCredential(
          available.entry.credentialRef, pool, available.entry.id, lease.generation,
        )
        onAccount?.(available.entry.id)
        reportLedgerAccount(product.id, available.entry.id)
        return
      }
      await auth.refresh()
    },
    /** 显式绑定本次请求的账号/ref/代次，绝不在续期后重新选号。 */
    async refreshAccount(
      accountId: string,
      credentialRefName: string,
      expectedGeneration?: number,
      reason?: 'auth',
    ) {
      const entry = pool.findAccount(accountId)
      if (entry === undefined || entry.provider !== product.id || entry.credentialRef !== credentialRefName) {
        throw new Error(`${product.id}: 当前请求的账号已移除或凭据引用已变化`)
      }
      if (entry.enabled === false) throw new Error(`${product.id}: 当前请求的账号已停用`)
      const lease = leaseFor(accountId, credentialRefName)
      if (expectedGeneration !== undefined && lease.generation !== expectedGeneration) {
        throw new Error(`${product.id}: 当前请求的账号已删除后重新添加，拒绝旧续期写回`)
      }
      const refreshed = await auth.refreshAccountCredential(
        credentialRefName, pool, accountId, lease.generation,
      )
      onAccount?.(accountId)
      reportLedgerAccount(product.id, accountId)
      return bind(refreshed, lease)
    },
  }
}
