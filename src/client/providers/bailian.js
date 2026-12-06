export const bailian = apiKeyChannel({
  id: 'bailian',
  title: '阿里云百炼',
  host: 'token-plan.cn-beijing.maas.aliyuncs.com',
  toolsLabel: '图像生成与编辑',
  toolsMeta: '需同时开启「全局设置 → 图像生成」',
  toolsNeedGlobalImage: true,
  consoleMeta: '用于读取百炼 Token Plan 个人版周期额度（支持阿里云 AK/SK 或 Cookie）',
  consoleFormHint: '粘贴 AccessKeyId:AccessKeySecret（或 AK 换行 SK），或百炼控制台 Cookie / cURL',
  consoleFormGuide: '手机/无桌面推荐粘贴阿里云 AccessKeyId:AccessKeySecret（网站复制的 AK 换行 SK 也支持），也可粘贴百炼控制台 Cookie 或 cURL。RAM 子账号需主账号授权，保存失败时会提示缺哪项权限。',
})
