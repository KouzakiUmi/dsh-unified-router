// 扩展功能共享动作：由统一设置页的 createRouterStore 提供状态与快照轮询。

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
            ...(globalNotice ? { notice: '' } : { globalSettingsNotice: '' }),
          })
        }
        return true
      } catch {
        if (!isDisposed()) publish({
          [noticeKey]: globalNotice ? '全局设置保存失败，请重试。' : '自动化设置保存失败。',
          ...(globalNotice ? { notice: '' } : { globalSettingsNotice: '' }),
        })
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
      const release = pending.enterNonBlocking(scope)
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
      const release = pending.enterNonBlocking(scope)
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
        if (!isDisposed()) publish({ notice: '网页提供方保存失败，请稍后重试。', globalSettingsNotice: '' })
        return false
      } finally {
        writes.delete(controller)
        release()
        if (!isDisposed()) afterWrite()
      }
    },
  }
}
