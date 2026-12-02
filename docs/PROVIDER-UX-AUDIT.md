# Unified Router 0.8.40 工作区审查记录

审查对象是 17 张设置卡（Raccoon 一卡双模型面）的共用逻辑及渠道差异。以下结论来自本地源码、虚构账号和公开形状的测试快照，不代表逐厂真实 API 联通或真实余额核验。

| 范围 | 确认并修正的问题 | 验证入口 |
| --- | --- | --- |
| 模型发布 | 换 Key 时，上一把 Key 发起的目录请求可能晚到并替换新目录。旧请求现在不能覆盖当前目录、注册和缓存；新发布失败时不保留旧套餐注册，并明确区分 Key 已保存与提供方已发布。 | [管理器测试](../test/apikey-channel.test.mjs)、[界面测试](../test/apikey-client.test.mjs) |
| 推理选号 | 自管渠道选定账号后，用户可能在排队期间将其停用或退出。发送前现复核账号、凭据引用与提供方状态；不声称撤回已发送的请求。 | [自管渠道测试](../test/managed-channels.test.mjs) |
| 宿主与设置页 | 宿主写权限依据渠道方法表；内部方法不再面向 Web。修正 WorkBuddy 操作已保存但界面更新失败的返回值。临时控制台登录地址只用于即时操作，不再随快照或浏览器缓存恢复。 | [边界测试](../test/channel-method-parity.test.mjs)、[宿主测试](../test/host.test.mjs) |
| 设置反馈与可读性 | 目录刷新失败不再因旧目录标记为远端来源而报成功；双模型面分别反馈。写操作期间发起的旧快照不能在保存后恢复旧值。渠道卡的状态小字不再叠加两层半透明。 | [设置页回归](../test/web-client.test.mjs)、[样式](../src/client/styles.js) |
| 原生额度 | [宿主桥](../lib/go-quota.js)只管订阅、会话与当前 Profile 的快照；[页面](../lib/go-quota/panel.js)只管导航和展示；[渠道投影](../lib/go-quota/channels.js)从注册规格分派，账号汇总和控制台读数分别处理。修正 Raccoon 套餐、CodeArts 免费/付费、WorkBuddy 积分及商汤模型池归属。未知、真实零值和旧值不再混为一谈。 | [额度口径](../test/go-quota-channels.test.mjs)、[面板交互](../test/go-quota-panel.test.mjs) |

## 验证结果

- `npm test` 已重建产物，762 项通过，0 跳过。客户端、后端产物的 `node --check` 及 `git diff --check` 通过。
- DSH Go 官方面板检查器通过三个入口（聊天面板、会话详情、全部功能）的中英文环境检查。加载虚构快照验证了导航、会话隔离、定时器释放、失败时复制旧值提示和 32 KiB 数据上限。此为协议与行为检查，不是 Flutter 真机验收。
- 用 Chromium 实际查看 Web 设置页：桌面亮色、桌面暗色及 375 px 窄屏，采用虚构数据。窄屏卡片两列换行，不依赖横向滚动。
- 离线模拟打包列出 97 个文件，含宿主、构建产物、WASM 与所有原生额度模块。未安装或重启插件，未登录真实账号或调用付费模型。
- `npm run check:residue` **退出 1**。逐项比对旧模块：`adapter`、`home`、`profile`、`round`、`staleOf` 都是已删除的模块私有名字，没有作为该模块出口；报告来自其他作用域的同名标识符或属性，例如 `Math.round`。没有改白名单或弱化检查。这一项不计为自动通过。

## 未在本轮处理的风险

1. [API Key 目录缓存](../lib/apikey-channel.js#L384-L405)：对允许上游返回空目录的渠道，空结果只更新内存。若随后离线重启，可能恢复同一把 Key 的旧非空目录。尚未做跨重启回归。
2. `registered:false` 的将来行为缺少跨层演练：[账号池 RPC](../lib/rpc.js#L12-L22)、[设置卡注册](../src/client/providers/index.js#L13-L20)及[挂载反向校验](../src/backend/providers/pack-registry.ts#L57-L75)不完全同口径。当前未发现已停用规格正在影响用户；建议在正式下线渠道前增加启停夹具覆盖显示、轮询和挂载。
