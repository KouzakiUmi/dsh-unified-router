// 扩展功能独立状态存储与共享动作：仅消费 `automation/automation.status` 单资源快照，
// 不加载 19 渠道缓存，也不装配渠道账号/模型/转接登录控制器。

export function validateExtensionsRpc(method, payload) {
  if (AUTOMATION_METHODS.has(method)) {
    if (payload?.provider !== undefined && !allowed(payload.provider) && !packAllowed(payload.provider)) throw new Error('不支持此渠道')
    return true
  }
  if (EXTENSIONS_METHODS.has(method)) {
    if (method === 'extensions.setWebProvider') {
      if (!['search', 'fetch'].includes(payload?.capability) || typeof payload?.providerId !== 'string') throw new Error('网页提供方无效')
    } else if (method === 'extensions.testDecision') {
      if (typeof payload?.provider !== 'string' || payload.state === undefined || !payload.questions || typeof payload.questions !== 'object' || Array.isArray(payload.questions)) {
        throw new Error('决策测试参数无效')
      }
    } else if (!allowed(payload?.provider) && !packAllowed(payload?.provider)) throw new Error('不支持此渠道')
    return true
  }
  return false
}

export function createExtensionsActions({ request, pending, getState, publish, writes, isDisposed, bumpWriteRevision, afterWrite }) {
  return {
    async setAutomationConfig(patch, { globalNotice = false } = {}) {
      if (isDisposed() || pending.has('automation')) return false
      const noticeKey = globalNotice ? 'globalSettingsNotice' : 'notice'
      const controller = new AbortController()
      writes.add(controller)
      const release = pending.enter('automation')
      bumpWriteRevision()
      if (globalNotice) publish({ globalSettingsNotice: '', notice: '' })
      try {
        const value = await request('automation.setConfig', patch, controller.signal)
        if (!isDisposed()) {
          // 保存期间开始的读取也可能带着写入前的快照。
          bumpWriteRevision()
          const next = automationFrom(value)
          publish({
            ...(next ? { automation: next, automationFailed: false } : {}),
            [noticeKey]: globalNotice ? '全局设置已保存。' : '自动化设置已保存。',
            ...(globalNotice ? { notice: '' } : {}),
          })
        }
        return true
      } catch {
        if (!isDisposed()) publish({ [noticeKey]: globalNotice ? '全局设置保存失败，请重试。' : '自动化设置保存失败。' })
        return false
      } finally {
        writes.delete(controller)
        release()
        // 释放锁之后再重读（持锁时 busy 为真，读回来会被当作写期间的旧读丢弃）。
        if (!isDisposed()) afterWrite()
      }
    },
    async testWebProvider(provider, capability, input = {}) {
      const scope = `extensions:web:${provider}:${capability}`
      const resultKey = `web:${provider}:${capability}`
      if (isDisposed() || pending.has(scope)) return false
      const controller = new AbortController()
      writes.add(controller)
      const release = pending.enter(scope)
      const isFetch = capability === 'fetch'
      publish({ notice: isFetch ? '正在测试网页抓取…' : '正在测试网页搜索…', globalSettingsNotice: '' })
      try {
        const value = await request('extensions.test', { provider, capability, ...input }, controller.signal)
        const ok = value?.ok === true
        const count = Number.isSafeInteger(value?.count) && value.count >= 0 ? value.count : 0
        const message = ok
          ? (isFetch ? `网页抓取测试成功，获取 ${displayNumber(count)} 字符。` : `网页搜索测试成功，返回 ${displayNumber(count)} 条结果。`)
          : (value?.message || '网页能力测试失败。')
        if (!isDisposed()) {
          publish({
            notice: message,
            globalSettingsNotice: '',
            extensionTests: { ...getState().extensionTests, [resultKey]: { ok, capability, count: ok ? count : undefined, message, at: Date.now() } },
          })
        }
        return ok
      } catch {
        const message = '网页能力测试失败，请稍后重试。'
        if (!isDisposed()) {
          publish({
            notice: message,
            globalSettingsNotice: '',
            extensionTests: { ...getState().extensionTests, [resultKey]: { ok: false, capability, message, at: Date.now() } },
          })
        }
        return false
      } finally {
        writes.delete(controller)
        release()
      }
    },
    async testDecisionProvider(provider, input = {}) {
      const scope = `extensions:decision:${provider}`
      const resultKey = `decision:${provider}`
      if (isDisposed() || pending.has(scope)) return false
      const controller = new AbortController()
      writes.add(controller)
      const release = pending.enter(scope)
      publish({ notice: '正在测试结构化决策…', globalSettingsNotice: '' })
      try {
        const value = await request('extensions.testDecision', { provider, ...input }, controller.signal)
        const ok = value?.ok === true
        const target = `${value?.provider ?? provider}/${value?.model ?? '默认模型'}`
        const message = ok
          ? `结构化决策测试成功：${target}。`
          : (value?.message || '结构化决策测试失败。')
        if (!isDisposed()) {
          publish({
            notice: message,
            globalSettingsNotice: '',
            extensionTests: {
              ...getState().extensionTests,
              [resultKey]: {
                ok,
                provider: value?.provider ?? provider,
                model: value?.model,
                answers: value?.answers,
                usage: value?.usage,
                latencyMs: value?.latencyMs,
                message,
                at: Date.now(),
              },
            },
          })
        }
        return ok
      } catch {
        const message = '结构化决策测试失败，请稍后重试。'
        if (!isDisposed()) {
          publish({
            notice: message,
            globalSettingsNotice: '',
            extensionTests: { ...getState().extensionTests, [resultKey]: { ok: false, provider, message, at: Date.now() } },
          })
        }
        return false
      } finally {
        writes.delete(controller)
        release()
      }
    },
    async setWebProvider(capability, providerId) {
      const scope = `extensions:web-select:${capability}`
      if (isDisposed() || pending.has(scope)) return false
      const controller = new AbortController()
      writes.add(controller)
      const release = pending.enter(scope)
      bumpWriteRevision()
      publish({ notice: '正在保存网页提供方…', globalSettingsNotice: '' })
      try {
        const value = await request('extensions.setWebProvider', { capability, providerId }, controller.signal)
        if (!isDisposed()) {
          bumpWriteRevision()
          publish({ notice: value?.ok === true ? '网页提供方已保存。' : '网页提供方保存失败。', globalSettingsNotice: '' })
        }
        return value?.ok === true
      } catch {
        if (!isDisposed()) publish({ notice: '网页提供方保存失败，请稍后重试。' })
        return false
      } finally {
        writes.delete(controller)
        release()
        if (!isDisposed()) afterWrite()
      }
    },
  }
}

export const initialExtensionsState = () => ({
  automation: null,
  automationFailed: false,
  notice: '',
  globalSettingsNotice: '',
  extensionTests: {},
  pending: {},
  busy: false,
})

function unpackAutomationSnapshot(result) {
  if (!result || typeof result !== 'object') return { matched: false }
  if (typeof result.cursor === 'string' && Object.hasOwn(result, 'entry')) {
    return { matched: true, cursor: result.cursor, unchanged: result.entry === null, entry: result.entry }
  }
  if (typeof result.cursor === 'string' && result.entries && typeof result.entries === 'object') {
    const entry = result.entries['automation/automation.status']
    return { matched: true, cursor: result.cursor, unchanged: entry === undefined, entry: entry ?? null }
  }
  if (Object.hasOwn(result, 'value') && Object.hasOwn(result, 'at')) {
    return { matched: true, cursor: null, unchanged: false, entry: result }
  }
  return { matched: false }
}

export function createExtensionsStore(call) {
  let state = initialExtensionsState()
  let disposed = false
  let writeRevision = 0
  let cursor = null
  let readController = null
  let staleWhileReading = false
  const listeners = new Set()
  const writes = new Set()

  const publish = patch => {
    if (disposed) return
    state = { ...state, ...patch }
    for (const listener of listeners) listener(state)
  }

  const pending = createPendingTracker((map, any) => {
    publish({ pending: map, busy: any })
  })

  const request = async (method, payload, signal) => {
    if (disposed || signal?.aborted) throw new Error('请求已结束')
    if (method !== 'settings.snapshot' && !validateExtensionsRpc(method, payload)) throw new Error('不支持此操作')
    let result
    try { result = await call(method, payload, signal) } catch { throw new Error('主机请求未完成') }
    if (signal?.aborted || disposed) throw new Error('请求已结束')
    if (result?.ok !== true) throw new Error(safePublicErrorMessage(result?.error?.message, '主机未能完成此操作'))
    return result.value
  }

  function flushStale() {
    if (!staleWhileReading || readController || disposed) return
    staleWhileReading = false
    void readHostSnapshots()
  }

  async function readHostSnapshots(force = false) {
    if (readController || disposed) return false
    const controller = new AbortController()
    const mutation = writeRevision
    readController = controller
    try {
      const value = await request('settings.snapshot', {
        resource: 'automation.status',
        provider: 'automation',
        cursor: force ? null : cursor,
      }, controller.signal)
      if (disposed || mutation !== writeRevision || state.busy) return false
      const parsed = unpackAutomationSnapshot(value)
      if (!parsed.matched) {
        if (!state.automation) publish({ automationFailed: true })
        return false
      }
      if (typeof parsed.cursor === 'string') cursor = parsed.cursor
      if (parsed.unchanged) return true
      const next = automationFrom(parsed.entry?.value)
      if (next) {
        publish({ automation: next, automationFailed: false })
        return true
      }
      if (!state.automation) publish({ automationFailed: true })
      return false
    } catch {
      if (!disposed && mutation === writeRevision && !state.automation) publish({ automationFailed: true })
      return false
    } finally {
      if (readController === controller) readController = null
      flushStale()
    }
  }

  function readHostSnapshotsAfterWrite() {
    if (disposed) return
    if (readController) { staleWhileReading = true; return }
    void readHostSnapshots(false)
  }

  return {
    getSnapshot: () => state,
    subscribe(listener) { listeners.add(listener); listener(state); return () => listeners.delete(listener) },
    isPending: scope => pending.has(scope),
    readHostSnapshots: () => readHostSnapshots(false),
    message(notice) { publish({ notice }) },
    clearGlobalSettingsNotice() { publish({ globalSettingsNotice: '' }) },
    ...createExtensionsActions({
      request,
      pending,
      getState: () => state,
      publish,
      writes,
      isDisposed: () => disposed,
      bumpWriteRevision: () => { writeRevision++ },
      afterWrite: readHostSnapshotsAfterWrite,
    }),
    dispose() {
      if (disposed) return
      disposed = true
      readController?.abort()
      readController = null
      for (const controller of writes) controller.abort()
      writes.clear()
      listeners.clear()
      pending.clear()
    },
  }
}
