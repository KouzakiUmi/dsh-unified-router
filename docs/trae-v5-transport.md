# TRAE CN Agent 传输：v5 与旧任务端点

核查日期：2026-12-11。样本：Windows TRAE CN `3.4.32`，桌面构建 `2.3.115364`，`packageType=TRAE_CN`。本文区分**静态证据**、**同组独立探测**、**第三方报告**和**推断**。静态取证只读安装产物，按字节偏移筛选常量和 PE 指令引用；没有读取账号存储、导出密钥或由本文作者发起上游请求。

## 1. 直接结论

| 路线 | 普通 HTTP 客户端的结论 |
| --- | --- |
| `/api/agent/v5/generate`、`invoke` | **未证实公网可用，不宜作为直连接入依据。** 同组与独立社区探测对浏览器外的普通 HTTP 请求均观察到 TLB HTTP 502，没有进入可识别的 v5 业务校验。官方客户端有 HTTP、SSE 和非 TTNet 后端证据；502 无法区分路由、流量选择、客户端身份等因素，也没有证明补上 pin 就会成功。 |
| `/api/agent/v3/create_agent_task` | **普通 HTTP 已到达任务业务层并读到 SSE 错误。** 不带 `X-Request-Pin` 的 JSON 空对象到达 HTTP 400 / 业务 4001 参数校验；补齐字段后观察到 HTTP 200 / SSE `event: error` / 业务 4001 的模型配置错误。未验证成功生成。 |
| `/api/agent/v3/resume_agent_task`、`commit_toolcall_result` | `resume_agent_task` 空体已到 HTTP 400 / 4001 `missing task_id`。`commit_toolcall_result` 静态存在；未探测。不能从参数校验推导成功恢复、提交或其完整验头规则。 |

**版本命名易混淆：** `harness/cloud-api/src/v4/cloud_client.rs` 是 Rust 客户端实现层版本；旧任务协议实际 URL 是 **`/api/agent/v3/…`**。它与同样带 `v3` 的 `/api/agent/v3/llm_utils_chat` 是不同端点、不同业务协议。v5 URL 则确实是 `/api/agent/v5/generate`、`invoke`、`compact`、`stop`。本机产品配置 `bootConfig.agent.trae.normal` 确认公开配置中的 Agent 网关为 `https://trae-api-cn.mchost.guru`；没有把这项配置当成四个 v5 路由均可从公网直入的验证。

## 2. 请求头与鉴权

### v5：两组 IDL 校验，不合并成一张服务端必需表

静态确认 v5 `request.rs` 本地存在 `invalid IDL request headers`。二进制中有**独立的**五头和四头诊断；前者另有代码逐个引用全部五个头。v5 源位置附近的写头代码直接引用 `X-Request-Pin` 和 `X-Requested-At`（详见取证表）。证据指向“**v5 的客户端 IDL 头候选为五头组**”，但缺少将全部五头校验与每个 v5 操作逐一绑定的调用证明，也没有服务端逐头删减证据。四头组不应凭相邻结构名或通用 `invalid IDL request headers` 串并入 v5 强制清单。

| 头名 | 所在校验组 | 静态证实与未核实的取值 |
| --- | --- | --- |
| `X-App-Version` | 五头组 | header 名已证实；产品 `appVersion=3.4.32`、另有构建号 `2.3.115364`。本次没有证实 v5 在该头中实际选哪个来源；不能从 v3 社区客户端的 `default` 值外推。 |
| `X-Requested-At` | 五头组 | v5 写头引用已证实；请求 pin 处理链有 `system clock is before Unix epoch`，共享 HTTP 构造器也另有 `x-requested-at-ms`。Unix 时间是有依据的候选；**v5 这个不带 `-ms` 后缀的字段**的单位和序列化格式仍未证实。 |
| `X-IDE-Version-Code` | 两组共同 | JS 扩展把域配置的 `xVersionCode` 执行 `.toString()` 后写入同名头，即数字版本码转字符串；产品的 `traeVersionCode=20250325` 是另一个已知配置值，未确认是 v5 最终发送值。同组旧任务探测已观察到服务端按版本码选配置。 |
| `X-Request-Pin` | 五头组 | v5 写头引用已证实；共享 Header 模块明确有 `failed to generate masticate request pin`，邻近 Unix 时钟与 AES-256-GCM 初始化、加密失败分支，共享请求函数也直接调用该 pin 生成路径。证据指向应用层的加密构造，不是已证实的随机 ID 或明文时间戳。其完整输入、nonce、编码及 v5 服务端校验规则未核实。 |
| `X-App-Id` | 两组共同 | 扩展将 API 服务配置 `api.appId` 暴露为 `xAppId`；本机 `bootConfig.agent.appId` 是 UUID 形态。桌面 OAuth `client_id`（`iCubeApp.authConfig.TRAE.stable`）是另一个字段，不应填到此头。v5 每条路由实际选择的配置项未核实。 |
| `X-Plugin-Channel` | 四头组 | `ai-completion` 的桌面 SDK 配置 `channel:"icube-ai"`；同一配置对象分开设置 `envId:"trae_desktop"`，并按内外部构建判断后缀。尚未看到 v5 的该头与扩展配置直接绑定。`trae_desktop` 是可见的 env ID，不是已证实的 v5 `X-Plugin-Channel` 值。 |
| `X-IDE-Version` | 四头组 | SDK 从客户端版本属性取得 `ideVersion`，`product.json` 可核实 `appVersion=3.4.32` 与编辑器 `version=1.107.1` 并存；不混用 IDE 版本、桌面构建和底层编辑器版本。未证实 v5 强制该头。 |

**通用或可选候选。** `X-Agent-Host-Type`、`x-harness`、`x-trae-agent-env`、`X-Trae-Request-ID`、`X-Request-ID`、`Last-Event-ID`、`X-Tunnel-ID`、`Request-Traffic-Type`、`X-Trae-Authorized-Services`、`X-Trae-Exec-Review-Capability`，以及追踪、设备、地区、灰度环境字段，都在共享/客户端代码中出现，但**不在上述 required 诊断中**。`Last-Event-ID` 与断流恢复相符，不应默认视为首发强制头；`x-trae-agent-env` 也见于 Electron 主进程的另一条远程路由允许列表，不是 v5 专属标记。当前未核实 `X-Agent-Host-Type`、`x-harness`、`x-trae-agent-env` 在 v5 的实际值或缺省策略。

**鉴权与设备层。** 原生共享 Header 代码有 `Authorization`、`Cloud-IDE-JWT`、`x-ide-token`、`x-tt-token`；官方扩展声明 `Cloud-IDE-JWT` 为默认 IDE token 类型，主进程另有 `X-Cloudide-Token` 引用。`HARNESS_JWT_TOKEN_TYPE` 确实存在于原生环境变量名表，但没有足够调用图证明其对各 v5 路由的覆盖规则。`sscronet.dll` 和设备注册代码可证明桌面存在 TTNet 与设备注册能力；没有证据表明 `x-tt-token` 或 TTNet 的设备签名是 v5 公网接入的服务端硬门槛。共用传输层有 reqwest、Aha、ZMQ、gRPC 路径，Aha 不可用诊断明确提到替代 HTTP 后端；Electron Remote SSH 分支明确选择 ZMQ。这说明 **客户端架构并非专绑 TTNet**，但不能证明普通客户端请求就具备官方客户端的上游路由、授权和会话上下文。

### 旧任务端点：以独立探测区分「到达」与「成功」

同组探测 `create_agent_task` 的请求携带以下头名：`Content-Type`、`Accept`、`User-Agent`、`Authorization`、`X-Cloudide-Token`、`X-Ide-Token`、`X-Uid`、`X-App-Id`、`X-App-Version`、`X-Ide-Version`、`X-Ide-Version-Code`、`X-App-Version-Code`、`X-Ide-Version-Type`、`X-Device-Type`、`X-OS-Version`、`X-Device-Brand`、`Request-Traffic-Type`、`X-Request-ID`、`X-Machine-Id`、`X-Device-Id`。**未发 `X-Request-Pin`**。该集合已足够进入参数校验和 SSE 业务错误分支；没有做逐头删减，无法把全部列为必需，也不能排除业务成功后的条件检查或把结论推广到 Commit。

已观察到 `X-Ide-Version-Code` 影响旧任务端点的配置选择：在同组这次账号、模型和环境组合中，小于 `20260901` 的试值进入 `config item is empty for config opt` 错误；`20260917` 和 `20261201` 两个试值进入后续模型名配置错误。没有穷举临界值，也未验证其他账号、端点、模型或 v5 使用同一分界。

## 3. Content-Type、Accept、SSE 与加密

| 层次 | 结果 |
| --- | --- |
| 旧任务请求 | `create_agent_task` 已实测接受 `application/json` 空对象进入参数校验；共享原生请求构造器也有 `application/json` 静态证据。成功请求与 Commit 的媒体类型尚无实测。 |
| v5 请求 | 存在 IDL 类型和请求前校验，`GenerateInput`、`InvokeResponse` 等是结构名。“IDL”描述接口类型，不能推出 Thrift 的线编码。共享层 JSON 使 JSON 成为候选，但 v5 发包点未核定严格 `Content-Type`、请求 `Accept` 或各方法的差异。唯一 `application/x-protobuf` 字面量紧邻 `/api/agent/v5/report_traces` 遥测路径；它不支持推理请求为 Protobuf。未找到推理路径绑定的 Thrift MIME、Thrift 协议实现标记或专用二进制帧证据。 |
| 响应 HTTP 封套 | 旧任务已观测 `HTTP 200` 下的 SSE `event: error`，数据为明文 JSON（业务 4001）；另有 `HTTP 400` 的前置校验路径。v5 Generate 的原生流引用了共用 `sse_retry/stream.rs`、HTTP 初始拒绝重试、`v5/src/stream.rs`，另有 `Last-Event-ID` 和 SSE 解码组件。因此 **v5 Generate 的外层 SSE 有强静态支持**；仍未观察到公网 2xx 响应来核对响应 `Content-Type`、首尾事件、`id:`、数据行拼接或终止标记。`invoke`、`compact`、`stop` 不自动继承 Generate 的流式形态。 |
| SSE 业务事件 | 共享 `event_encryption.rs` 有 `no_encrypted_fields`、`decrypted`、`decrypt_failed_passthrough` 和 `rejected` 分支；至少识别 `history_data` 内的 `encrypted_content`，会检查加密版本，并诊断明密历史同时出现、认证失败、密文截断、编码错误。可加密的是 **SSE 内的业务负载/字段**，没有证据表明整个响应改用定长二进制帧。明文 `error` 已见；其他事件哪些字段强制加密、终止及序号语义未知。 |

**事件密钥和请求 pin 是两条证据链。** 事件处理函数从二进制只读区加载长度为 44 的静态数据并调用处理函数，路径关联 `invalid protocol key`；随后同一事件处理函数也引用 `encrypted_content`。这支持“**至少存在本地静态协议材料路径**”，比“create 成功响应必须下发 key”更符合已见证据，但未解析材料内容或证明它覆盖所有加密版本。没有成功 create 回包、会话换钥或密钥头证据；也未核定事件 nonce / tag 位置，以及响应端算法是否与 pin 的 AES-256-GCM 同参。`CLOUD_AGENT_FORCE_ENCRYPT` 只证实源码产物存在这个变量名；未启动、未调整配置，也未启用请求转储或日志选项。

**重试。** 原生共用 SSE 有初始 HTTP 拒绝重试、首输出 watchdog、网络恢复模块；头集合中有 `Last-Event-ID`。这些只能证明客户端具备重试/恢复分支，不能推定服务器接受任意 event ID、允许重复创建任务、会重放完整流，或确认任何固定的重试次数。接入评估需分别验证 HTTP 入口、SSE 业务成功、`task_id`/事件标识的恢复边界，以及加密负载处理。

## 4. 业务错误码

来源是 [官方 ai-completion 扩展](<C:/Users/miles/AppData/Local/Programs/Trae CN/resources/app/extensions/ai-completion/dist/extension.js>) 的客户端枚举（约 `0xC3CD0–0xC4E00`），**不是**经 v5 逐个触发的服务端错误码表。HTTP 状态与业务码应分别保留；旧任务已观察到同一业务码 4001 可经 HTTP 400 或 HTTP 200 的 SSE 业务错误出现。

| 业务码 | 官方枚举 | 含义 |
| --- | --- | --- |
| 976 / 977 | `OS_SUSPEND_TIMEOUT` / `MODEL_PREMIUM_QUOTA_DRAINED` | 系统挂起超时 / 模型高级额度耗尽。 |
| 1001 / 1002 / 1003 | `INVALID_TOKEN` / `AUTH_FAIL` / `PASSWORD_CHANGED` | 凭据无效、认证失败或密码变更。 |
| 1006 / 1009 | `CONNECTION_ERROR` / `BIG_MESSAGE_ERROR` | 连接异常 / 消息过大。 |
| 2001 / 3003 / 3004 | `UNKNOWN_ERROR` / `MODEL_FAIL` / `REQUEST_LIMIT` | 通用错误 / 模型调用失败 / 请求限制；应结合回执文本区分原因。 |
| **4001** | `INVALID_ARGS` | 参数或配置无效；旧任务实测覆盖缺会话、缺任务 ID 及模型配置缺失等路径。 |
| 4006 / 4022 | `TOKEN_LIMIT_DEPRECATED` / `TOKEN_LIMIT` | 旧、新 token 限制。 |
| 4007 / 4021 | `USER_REQUEST_LIMIT` / `TODAY_USER_REQUEST_LIMIT` | 用户请求限制 / 当日用户请求限制。 |
| 4008 / 4009 | `PREMIUM_MODE_USAGE_LIMIT` / `STANDARD_MODE_USAGE_LIMIT` | 高级、标准模式用量限制。 |
| 4010 / **4011** | `ABNORMAL_ACCOUNT_LOGOUT` / `ABNORMAL_ACCOUNT_LIMIT` | 异常账号登出 / 账号访问受限。`4011` 不宜和普通短时限频或余额不足等同；也不能据它推断账号在所有路径被限制。 |
| 4012 / 4013 / 4014 | `REQUEST_DOWNGRADE` / `REQUEST_ABNORMAL` / `ACCOUNT_DELETED` | 请求降级 / 请求异常 / 账号已删除。 |
| 4015 / 4016 | `RISK_REQUEST` / `IMAGE_CONTENT_SAFETY` | 风险请求 / 图片内容安全拒绝。 |
| 4023 / 4024 / 4027 / 4028 | `MODEL_NOT_EXISTED` / `MODEL_EXISTED` / `INVALID_TOOL_CALL` / `CUSTOM_MODEL_ORIGIN_ERROR` | 模型不存在、已存在、工具调用非法、自定义模型上游出错。 |
| 4050 / 4051 / 4052 | `REQUEST_WAIT_EXCEED_QUEUE_SIZE` / `REQUEST_WAIT_IN_QUEUE_TIMEOUT` / `REQUEST_WAIT_IN_QUEUE_MAX_TIMEOUT` | 排队已满、排队超时、达到排队最长等待时间。 |
| 4113 / 4120 | `CLAUDE_MODEL_FORBIDDEN` / `CAN_NOT_USE_SOLO_MODE` | Claude 模型不可用 / 不可使用 SOLO 模式。 |
| 4200–4203 | `ENTERPRISE_SUBSCRIPTION_EXPIRED` / `ENTERPRISE_SEAT_QUOTA_EXHAUSTED_BILLING_DISABLED` / `ENTERPRISE_SEAT_QUOTA_EXHAUSTED_BILLING_INSUFFICIENT` / `ENTERPRISE_SEAT_QUOTA_EXHAUSTED_QUOTA_LIMIT_REACHED` | 企业订阅过期，或席位额度耗尽并遇到计费未启用、余额不足、额度上限。 |
| 4213–4216 | `ENTERPRISE_NOT_ALLOWED_ADD_CUSTOM_MODEL` / `ENTERPRISE_TOKEN_ACCOUNT_NOT_EXIST` / `ENTERPRISE_TOKEN_SUBSCRIPTION_EXPIRED` / `ENTERPRISE_TOKEN_EXPIRATION` | 企业自定义模型受限、token 账户不存在、订阅过期、token 到期。 |
| 5001–5004 | `TURN_EXCEEDED` / `TIMEOUT` / `OUT_OF_QUOTA` / `AGENT_BUSY` | 会话轮次达到限制、超时、额度耗尽、Agent 忙。 |
| 6004 / 7000–7002 / 9999 | `INTENT_ERROR` / `NOT_SUPPORT_MULTI_MEDIA`、`CURRENT_SYSTEM_NOT_SUPPORT_AI`、`GET_MANAGER_CLIENT_ERROR` / `INTERACTION_ABNORMAL` | 意图识别错误；不支持多媒体、系统不支持 AI、管理客户端获取失败；交互异常。 |
| 4000002–4000005、4000009、4000010 | `TASK_TURN_EXCEEDED_ERROR`、`LLM_INVALID_JSON`、`LLM_INVALID_JSON_START`、`LLM_QUEUING`、`LLM_STOP_DUP_TOOL_CALL`、`LLM_TASK_PROMPT_TOKEN_EXCEED_LIMIT` | 任务轮数限制；输出 JSON 或起始内容无效；排队；重复工具调用停止；提示词 token 超限。 |
| 1010002 / 5000001 / 11000001 / 11000002 | `CLIENT_UNAUTHORIZED_ERROR` / `PROJECT_NOT_FOUND_ERROR` / `FAST_APPLY_FILE_TOO_LARGE` / `FAST_APPLY_FIX_INVALID_FORMAT` | 客户端未授权 / 项目未找到 / 快速应用文件过大、格式无效。 |

## 5. 公开社区核查

| 来源 | 核查结果 |
| --- | --- |
| [JsonLing/trae-cn-provider：工作原理](https://github.com/JsonLing/trae-cn-provider/blob/main/README.md#工作原理协议要点) | 公开的上游推理是 `/api/agent/v3/llm_utils_chat`，有 JSON/SSE 和事件协议说明；对外 OpenAI 兼容不等同上游 v5。 |
| [connectedGraph/trae2api-web：上游端点](https://github.com/connectedGraph/trae2api-web/blob/main/internal/upstream/constants.go) | SOLO 反代源代码将聊天端点定为 `/api/agent/v3/llm_utils_chat`；在其默认分支结构与 `v5` / `thrift` 议题检查中没有找到 v5 实现。 |
| [Santonin205/Trae-Relay：上游路由](https://github.com/Santonin205/Trae-Relay/blob/main/src/upstream/Upstream.cpp) | `sdn205` 旧仓库地址重定向至该仓库。上游调度固定 `llm_utils_chat`；在默认分支结构与 `v5` / `thrift` 议题检查中没有找到 v5 实现。 |
| [arch3rPro/Trae-Proxy：README](https://github.com/arch3rPro/Trae-Proxy) | 已归档项目，功能方向是将从 TRAE 发出的自定义 OpenAI 兼容流量转接到其他模型后端，不是 TRAE 原生 v5 推理客户端。 |
| [trae2api-hub#20](https://github.com/shuishuipingan/trae2api-hub/issues/20) | 在 Windows TRAE CN 3.4.28 报告 v5 `generate` / `invoke` 普通请求 TLB 502，并报告桌面 Local 链走 Electron IPC → 原生 harness、未找到本机 harness HTTP 监听；未提供成功 v5 流或协议实现。文章对“二进制/分帧”的描述是其后续工作设想。 |
| [magpie-community/plugins#2204：macOS 二进制对照](https://github.com/magpie-community/plugins/issues/2204#issuecomment-7533549439) | 独立观察到小型辅助流与原生 Agent 任务/v5 分离，并提出可能加密；没有成功请求样本、线格式或可运行实现。账号限制讨论属于 v3 helper 观测。 |
| [字节开源 Trae Agent](https://github.com/bytedance/trae-agent) | 公开文档描述开源 CLI、自带的模型 Provider 配置和项目自身 HTTP 服务；Context7 没有检到 TRAE CN 桌面专用 v5 契约。 |

在这些公开样本中，**已存在 v5 局部观察，没有找到可复用、经成功请求验证的客户端或完整的 IDL/Thrift 线契约**。GitHub 全站匿名代码检索要求登录，因此结论范围是上表公开默认分支、源码和议题。

## 6. 复查锚点

偏移为本机文件字节偏移；`RVA` 单独标出，适用于同一构建。Rust 相邻字符串可能只是合并排布，表中明确区分有直接引用和仅邻近证据。

| 文件 | 锚点及证据 |
| --- | --- |
| [harness.dll](<C:/Users/miles/AppData/Local/Programs/Trae CN/resources/app/modules/ai-agent/harness.dll>) | `0x108B07C8` v5 四路径表；同一选择函数 `RVA 0x89AFA70` 直接引用四路径。`0x11A2B64B`、`0x11A2B669`、`0x11A2B6A2` 为旧任务三路径；`0x11A203B6` 起为 Rust v4 客户端的源码定位信息。 |
| 同上 | `0xFF5CA68` v5 pin、时间及跟踪头簇，有直接写头代码引用 `0x47D318E` / `0x47D31D0`；`0x108B1758` v5 IDL 错误。五头诊断 `0x11E1A738`、五头构造 `RVA 0xEB70500`；四头诊断 `0x11E1B2A0`，有独立校验引用。 |
| 同上 | `0x11A1B01A–0x11A1B091` 为系统时钟、masticate 和 AES-256-GCM 诊断；pin 生成函数 `RVA 0xC9C4A30`，共享请求构造 `0xC9EC676` 有直接调用。`0x11A1DC76` / `0x11A1DC99` 为共享构造器的毫秒头/JSON 字面量，**不是**已证实的 v5 `X-Requested-At` 格式。 |
| 同上 | `0x108B66F8–0x108B69B8` v5 Generate 共享 SSE、HTTP 早期拒绝和 watchdog；`0x11A1D06D` / `0x11A1D0AB` 有历史字段；`0x11A1D5F0` 为云 SSE 加密诊断；`0x11A1D760–0x11A1D8AD` 为密文或版本错误；`0xC9F2776` 是事件处理路径到静态材料的指令引用。 |
| 同上 | `0x11EF3828–0x11EF3CF0` reqwest 云流和 HTTP 错误；`0x11EF7D09` / `0x11EF80D2` 通用传输后端诊断；`0x11BC3FA6–0x11BC3FEB` 为 `report_traces` 与 Protobuf 字面量。 |
| [extension.js](<C:/Users/miles/AppData/Local/Programs/Trae CN/resources/app/extensions/ai-completion/dist/extension.js>) | `0x13C53` 默认鉴权方案；`0x24E24F–0x24E430` SDK 域配置版本头、通道、环境、App ID；`0x255231` `api.appId` / `versionCode` 来源；`0xC3CD0–0xC4E00` 错误码。 |
| [main.js](<C:/Users/miles/AppData/Local/Programs/Trae CN/resources/app/out/main.js>) | `0x17FBE7` Remote SSH 的 ZMQ 选择；`0x33BF0C` 另一条远程路由的 `x-trae-agent-env` 允许列表。 |
| [product.json](<C:/Users/miles/AppData/Local/Programs/Trae CN/resources/app/product.json>) | `appVersion`、`tronBuildVersion`、`traeVersionCode`、`packageType`、`bootConfig.agent.trae.normal`、`bootConfig.agent.appId` 和 `iCubeApp.authConfig.TRAE.stable` 分属不同配置用途。 |
