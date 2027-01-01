# vendor/workbuddy — WorkBuddy 登录与用量原语

来源：`@magpie-community/opencode-workbuddy-auth`。`index.mjs` 与 `README.md` 是上游基线的修改副本；本插件仅接入中国版，不意味着副本不含国际版代码。

- `index.mjs` 保留 0.2.35 基线。针对中国站聊天传输，参照 0.2.47 回移 Kimi K3.1 Pro 工具历史兼容、空 `tool_calls` 去除及短思考片段合并（`chat-deltas.mjs`）；未整体升级上游插件。
- 接入方式是**驱动插件公开 hooks**：`await WorkBuddyAuthPlugin({ client, magpie })` 得到
  OpenCode 1.x 插件对象，`auth.usage` / `auth.checkin` / `auth.methods[]` 的浏览器
  `authorize()` / `provider.models` / `auth.refresh` 是此社区插件的接口，不等同于腾讯开放的模型 API。
- 本地扩展：推理 `loader` 与 `checkin` 可接收宿主的 `dispatchRequest`。等待续期、目录或活动状态后，由宿主复核启停并直接启动出站请求。每次推理发送（含重发）、签到状态查询和领取都经过此检查；不改变已经开始的令牌轮换的安全写回。
- 本地扩展：`loader` 的选项新增 `replayOn401`（缺省 `true`，上游行为不变）。置 `false` 时一次 `fetch` 只出站一次：上游答复原样返回（不续期后重发，不做聊天拒绝后的改写重发，也不读错体、不改写答复），连接失联时原样抛出网络错误、不去账单接口探问（探问到的 401 会被误当成这次请求的 401）。供账号绑定的媒体创建请求（生图、生视频）使用——出站后任何失败都不重发；到期续期仍只在出站前进行。
- 接入层在 `lib/workbuddy.js`（凭据、登录、余额、签到）与 `src/client/` 客户端
  provider 模块；WorkBuddy 的模型服务（OpenAI 兼容 /v2 与 anthropic-messages）由
  `lib/workbuddy-llm.js` 提供适配器，随账号登录与模型启停注册。

## 正式版兼容边界（2027-01-02）

对照[官方发行归档](https://www.codebuddy.cn/docs/workbuddy/Download-History)和官方安装包，当前 Windows 正式版为 **WorkBuddy 5.13.2**（构建 46730741），桌面内 `@genie/agent-cli` 清单标注 **2.185.0**。`lib/workbuddy.js` 已用这两个值覆写出站客户端标识；vendor 保留的 5.9.3 / 2.165.0 仍是旧协议取样，不等于当前请求身份。随包默认模型表也不是已登录账号的实时目录，不替换既有兜底表。

- [CLI 模型契约](https://www.codebuddy.cn/docs/cli/models)将 `supportsToolCall` 定义为布尔值。目录明确为 `false` 时，DSH 仍允许纯文本请求，但在发送带工具声明、调用或结果历史的请求前报错。不删除工具、不代执行、不换模型。字段未给出不视为 `false`。随包 58 条配置中 43 条显式为 `true`，其余未声明；离线测试的 `false` 是契约用例，不代表实测某个型号禁用工具。
- [WorkBuddy 模型配置](https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Model)明确繁忙度仅供参考，获取不到时不显示。设置页只显示该账号、本次目录的有效读数；失败或部分缺失不沿用上次值，不改变模型开关、注册、价格或选择顺序。目录可保留上次成功结果，但不把负载写入目录缓存。
- [Agent SDK](https://www.codebuddy.cn/docs/cli/sdk) 与 [CLI HTTP API（Beta）](https://www.codebuddy.cn/docs/cli/http-api)的契约是 Agent 会话；[TypeScript SDK](https://www.codebuddy.cn/docs/cli/sdk-typescript) 的模型发现只承诺 `modelId`、`name` 和可选 `description`。它们没有给出把桌面账号当作裸模型端点、逐轮向 DSH 交还工具执行权的契约。本次不增加这类传输，不采集桌面凭据，也不更改请求身份或计费路由。

## 许可

[0.2.35 的 npm 记录](https://registry.npmjs.org/@magpie-community%2fopencode-workbuddy-auth/0.2.35) 指向[基线源码](https://github.com/magpie-community/plugins/tree/a05a0ef85c8f3a14e3db676977490796fff734f1/packages/workbuddy)；[0.2.47](https://registry.npmjs.org/@magpie-community%2fopencode-workbuddy-auth/0.2.47) 指向[回移对照源码](https://github.com/magpie-community/plugins/tree/ab94f172e15831e7f07ad175b35fe75e92655919/packages/workbuddy)。两份 npm 压缩包都在 `package.json` 声明 `"license": "MIT"`，未单独附 `LICENSE`。

两个提交的[仓库根许可证](https://github.com/magpie-community/plugins/blob/a05a0ef85c8f3a14e3db676977490796fff734f1/LICENSE)相同，原文随本目录的 [LICENSE](LICENSE) 分发：`Copyright (c) 2026 magpie-community contributors`。这是插件实现的署名，不是腾讯产品或服务的授权。
