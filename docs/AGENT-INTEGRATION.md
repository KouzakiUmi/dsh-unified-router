# 千问办公与 Marvis 接入评估

## 千问办公（QwenWork）

**个人版已接入为自管渠道**（2026-11-29）。现有个人账户接入不是千问办公企业开放平台的 SDK。实现分层：

| 模块 | 职责 |
|---|---|
| `lib/managed-providers/qwenwork.js` | 规格主体：设备码登录、凭据解析/续期、目录、额度、推理传输 |
| `lib/managed-providers/qwenwork-cosy.js` | COSY 请求签名（clienttype 6、business `qoder_work`、版本 1.1.32） |
| `lib/managed-providers/qwenwork-wasm.js` | 复用 `qoder-auth-wasm` 生成加密推理请求（与 Qoder 同族 WASM） |
| `lib/managed-providers/qwenwork-data.js` | `qwork` 目录与个人积分解析（空目录/错误载荷区分） |
| `lib/managed-providers/qwenwork-stream.js` | 嵌套信封 SSE 解包，区分上游错误、取消与提前断流 |

协议事实与边界见 [MANAGED-CHANNELS §5](MANAGED-CHANNELS.md#5-千问办公协议要点)。取证时核对过 [社区插件](https://github.com/magpie-community/plugins/blob/577aedc9d358915a80cf1335d5a6a94a8e326a12/packages/qoder/README.md#qwenwork-千问办公)与 [modelmux 协议记录](https://github.com/bluechonk/modelmux/blob/main/docs/channels/qwenworkcn/PROTOCOL.md#4-额度与账号openapi-侧)；未复制其源码，不依赖 Magpie、OpenCode 或外部网关。

当前边界：

- **无离线兜底目录**：未做真实采样前不编造模型清单，登录后以远端 `qwork` 目录为准。
- **无签到**：渠道不提供签到入口；日钱包是否有余额与是否享有每日登录赠分是两件事，见[官方个人版权益](https://docs.qwenwork.cn/benefits/personal)。
- **待实测**：429/`Retry-After` 形态、超大 `max_tokens` 的接受范围未在真机取样。桌面发行号不是 COSY 组件版号；不能通过尝试不同标识判断兼容或恢复服务。
- Windows 2.3.4 和 2.4.4 随包办公 CLI 的 `version` 均报 `0.1.0-2f629b8-client`，帮助只列账户、办公工具等子命令，没有独立的模型目录或聊天命令；不让它接管 DSH 的工具或账号。`qoderclicn` 则属于另一个产品 Qoder CN。

**开放平台不是个人模型渠道**：

- [企业旗舰版 APP API](https://help.aliyun.com/zh/qwenwork/cn-developer-app-overview)支持会话、任务指令、事件流、产物和额度。先由租户管理员授予应用 `app.v1.user-tokens.issue` 及指定人员范围；DSH Host 按受信用户映射 QID，由企业后台换取短期用户令牌。应用 Key 不直接调业务，用户需已激活并具备席位、Web 访问资格与绑定身份。[认证详情](https://help.aliyun.com/zh/qwenwork/cn-developer-app-authentication-ymyqa2dxw7gyo6mzcddpxbbywzlwrzgb)
- [标准版 Open API](https://help.aliyun.com/zh/qwenwork/cn-developer-standard-open-api) 也有公开接口：[创建应用会话](https://help.aliyun.com/zh/qwenwork/cn-developer-standard-open-api-session-session-create)支持组织或个人的应用授权，但创建的是已发布 Agent 的异步任务，不是可指定型号、按个人钱包计量的纯模型调用。不要把「个人可以授权应用」解读为第三方能消费个人模型权益。
- 两者均面向办公任务，与模型渠道独立。[模型 BYOK](https://help.aliyun.com/zh/qwenwork/byok-and-search) 是千问办公使用客户的服务，不是从 DSH 调千问办公。只需千问模型时可单独配置[百炼](APIKEY-CHANNELS.md)，不会自动切到另一计费账户。

## 腾讯 Marvis

**选择：暂不注册。** 本机安装项为腾讯 Marvis 1.60.35.13（安装登记版本），与 Juniper 的同名产品无关。[腾讯产品文档](https://marvis.qq.com/docs/agent-system)已支持 Marvis 调用外部 MCP、CLI、Skill，未查到第三方调用 Marvis 模型或任务的正式鉴权、目录与推理契约。

- [社区 Magpie 插件](https://github.com/MYCF711/magpie-marvis/tree/8face4d4336155f699528e178b42da6d4703c065)使用内部 Chat Completions / SSE 和客户端会话，模型目录为静态策展；续期源码与 README 描述不一致，项目已标记暂停维护。没有移植客户端凭据导入或私有续期。OpenCode V1 插件也不能直接在 [OpenCode V2](https://opencode.ai/docs/migrate-v1/#plugins)运行。
- 取得腾讯面向第三方的 Key 或 OAuth 后，再按 [API Key](APIKEY-CHANNELS.md) 或 [自管渠道](MANAGED-CHANNELS.md)接入；先核模型身份、额度与限流契约。只需要腾讯模型时，[腾讯云 TokenHub](https://cloud.tencent.com/document/product/1823/130079)有独立官方授权和计费路径。

取证范围：本机安装元数据、公开文档和社区源码；DSH 凭据库未发现名称含 `qwenwork` 或 `marvis` 的引用。未验证客户端自身登录状态，也未真实调用两家业务接口。
