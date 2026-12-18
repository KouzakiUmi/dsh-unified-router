// WPS 灵犀 2.0 实验渠道视图。仅此分支用于本人账号测试。
export const lingxi = managedChannel({
  id: 'lingxi',
  title: '灵犀（实验）',
  authMethods: ['credential'],
  credentialHint: '粘贴本人 WPS 灵犀的 wps_sid。凭据只保存在本插件凭据服务，不读取官方客户端凭据库。',
  accountNotice: '实验版：使用本机官方运行时，仅本人账号，仅纯文本对话。不会向灵犀转发 DSH 工具；出现原生工具或权限确认事件时会中止本轮。通过私有协议调用可能使账号权限受限。',
  accountSetup: '尚未添加灵犀实验账号。请粘贴本人 wps_sid，再显式开启模型提供方并刷新目录。',
  extraCaps: {
    modelNotice: '目录来自本机灵犀运行时。只提供文本与思考流；历史中的工具调用、工具结果和图片会被拒绝。',
    emptyCatalog({ accounts, modelSource }) {
      if (!accounts.length) return '添加灵犀实验账号后可读取模型目录。'
      const active = accounts.filter(account => account.enabled !== false)
      if (!active.length) return '所有实验账号已停用。启用账号后刷新目录。'
      if (!active.some(account => account.signedIn)) return '账号登录态缺失，请重新导入 wps_sid 后刷新目录。'
      return modelSource === 'remote' ? '本机运行时没有返回可用模型。' : '未能读取目录。请核对 WPS 灵犀 2.0 运行时、账号权限，并查看日志。'
    },
  },
})
