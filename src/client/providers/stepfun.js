export const stepfun = apiKeyChannel({
  id: 'stepfun',
  title: 'Step Plan',
  host: 'api.stepfun.com',
  consoleMeta: '可选：补读 DeepSeek 专属额度池的已用 / 剩余（套餐总额度用 Key 直读，无需会话）',
  consoleFormHint: '粘贴 platform.stepfun.com 的 Oasis-Token、Cookie 或 cURL',
  consoleFormGuide: '登录 platform.stepfun.com/step-plan 后，复制请求头中的 Oasis-Token 值，或整段 Cookie / cURL 粘贴。',
})
