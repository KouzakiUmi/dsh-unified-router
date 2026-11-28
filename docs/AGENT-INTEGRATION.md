# 千问办公与 Marvis 接入评估

## 千问办公（QwenWork）

**个人版已接入为自管渠道**（2026-11-29），按官方桌面客户端身份完整接入。实现分层：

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
- **无签到**：上游对签到端点回 404，日额度自动发放，渠道不提供签到入口。
- **待实测**：429/`Retry-After` 形态、超大 `max_tokens` 的接受范围未在真机取样；`Cosy-Version` 1.1.32 若被拒优先试 1.1.59（生态版本门 1.1.52–1.1.71）。
- Windows 2.1.0 附带的 `qwenwork` CLI 只列办公能力工具，`qoderclicn` 的授权属 Qoder CN 账号，不用于本渠道。

**企业旗舰版 APP API 未接入**：

- [企业旗舰版 APP API](https://help.aliyun.com/zh/qwenwork/cn-developer-app-overview)支持会话、任务指令、事件流、产物和额度。先由租户管理员授予应用 `app.v1.user-tokens.issue` 及指定人员范围；DSH Host 按受信用户映射 QID，由企业后台换取短期用户令牌。应用 Key 不直接调业务，用户需已激活并具备席位、Web 访问资格与绑定身份。[认证详情](https://help.aliyun.com/zh/qwenwork/cn-developer-app-authentication-ymyqa2dxw7gyo6mzcddpxbbywzlwrzgb)
- 该接口面向办公任务，与模型渠道独立。本机安装的是 DingTalk 发布的 `QwenWorkCN` 2.1.0；它不是百炼 Token Plan。
- 个人版和企业标准版未查到同样的公开 APP 授权。BYOK 是 QwenWork 使用客户的模型，不是从 DSH 调 QwenWork。只需千问模型时沿用 [百炼](APIKEY-CHANNELS.md)。后续验收需要目标租户版本、应用范围、站点连通与测试用户。

## 腾讯 Marvis

**选择：暂不注册。** 本机安装项为腾讯 Marvis 1.60.35.13（安装登记版本），与 Juniper 的同名产品无关。[腾讯产品文档](https://marvis.qq.com/docs/agent-system)已支持 Marvis 调用外部 MCP、CLI、Skill，未查到第三方调用 Marvis 模型或任务的正式鉴权、目录与推理契约。

- [社区 Magpie 插件](https://github.com/MYCF711/magpie-marvis/tree/8face4d4336155f699528e178b42da6d4703c065)使用内部 Chat Completions / SSE 和客户端会话，模型目录为静态策展；续期源码与 README 描述不一致，项目已标记暂停维护。没有移植客户端凭据导入或私有续期。OpenCode V1 插件也不能直接在 [OpenCode V2](https://opencode.ai/docs/migrate-v1/#plugins)运行。
- 取得腾讯面向第三方的 Key 或 OAuth 后，再按 [API Key](APIKEY-CHANNELS.md) 或 [自管渠道](MANAGED-CHANNELS.md)接入；先核模型身份、额度与限流契约。只需要腾讯模型时，[腾讯云 TokenHub](https://cloud.tencent.com/document/product/1823/130079)有独立官方授权和计费路径。

取证范围：本机安装元数据、公开文档和社区源码；DSH 凭据库未发现名称含 `qwenwork` 或 `marvis` 的引用。未验证客户端自身登录状态，也未真实调用两家业务接口。
