// TRAE（字节 TRAE IDE，中国版）provider 模块：走 channel-pack 通用账号池面板。
// 只保留账号登录、每日签到领取（credits.claimAll）与余额查询，没有模型分区。
export const trae = {
  id: 'trae',
  title: 'TRAE',
  pack: true,
  caps: {
    unavailableNotice: 'TRAE 模型调用暂时不可用：上游收紧了风控和验证步骤，本插件无法在合法的情况下同步官方客户端的实现。本渠道目前只支持账号签到。',
  },
}
