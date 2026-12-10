# Agent 渠道协议与 Provider UX 核查

范围：此次审计涉及的 Agent 渠道，不含 API Key 套餐渠道。AStudio 后因严重封号问题停用并隐藏，表中该行仅为历史记录；Loomy 已按官方 2.0 桌面端形态恢复接入（网站登录 → 模型会话换票 → Core 身份头），表中该行的第三方对照仍只用于交叉验证。当前可用渠道见[支持清单](../README.md#支持清单)。第三方文档只用于交叉验证，不把不同端点或产品的字段当作同一协议。

## 实现边界

判断渠道实现是否越界，只看两点：**不伪造凭证、不绕过鉴权**。

| 类别 | 判定 |
| --- | --- |
| 用本机真实值对齐官方客户端（客户端号、版本码、设备字段的真实形态、请求头组合） | **正常实现**。官方客户端本来就这么发请求；本机安装与登录给出的事实值不是构造物 |
| 凭空构造一个不存在的客户端身份，或冒用他人、他机的凭证与设备身份 | **伪造** |
| 不提供合法凭据硬闯、复用他人令牌、跳过服务端鉴权步骤 | **绕过鉴权** |

**历史教训（2026-12）**：早期 TRAE 实现抄自第三方客户端，用的是旧 SOLO 客户端号与写死的 macos / Apple 设备字段——那是**伪造的客户端身份**，也正是 `4011` 的真实成因（`X-Device-Id` 形态不符）。同期还出现过一次反向的过度对齐：把「对齐本机官方客户端形态」整体判成伪造而拒绝实现，结果真正的问题（抄来的假身份）反而没有被修正。

落到操作上：**先看实际用了什么值，再判断性质**。用本机实测值与账号自有票 → 合规；编造身份或借用他人凭证 → 不合规。不要因为「看起来像冒充」就停手，也不要因为「行为和官方一致」就忽略它抄来的是一份伪造身份。

| 渠道 | 对照资料 | 核查结论 |
| --- | --- | --- |
| 千问办公 | [Buddy2api 协议说明](https://github.com/wicm84266964/Buddy2api/blob/main/README_EN.md#reasoning-effort)、本机官方桌面 2.3.3 目录实现、2026-12-08 目录与推理活体探针 | 旧推理接口的二态能力与桌面目录的分档政策分开。只给旧目录宣称能思考且桌面无分档政策的模型提供开关；桌面 `levels`（含 `auto`）声明的全部 wire 档位发布为可选档，默认取 `default_level` 的声明值（探针：各档与 off 均被旧入口接受；省略 effort 上游自行兜底≈auto）。有效上下文、图片能力进实际请求。工具参数按调用收集；只合并可证明是完整重复或累计快照的参数，冲突时整批拒绝。 |
| TRAE | 本机 TRAE CN 3.4.32 实测（请求形态与协议由本插件自建） | 仅声明真实常规/Max 档，切换同时影响宿主预算和实际请求。保留显式 partial_arguments，识别累计 arguments，遇到不一致的调用标识或独立参数对象不重组执行。 |
| Qoder 中国版 | [官方 SDK 样例](https://github.com/QoderAI/qoder-agent-sdk-samples/blob/main/python/model-selection/main.py)、[同类 DSH 插件](https://github.com/chilianxiao/dsh-qoder-connect) | 已按目录提供真实窗口和档位；显式值进入请求，并行工具与工具结果保留 ID。另一实现改走 CLI，非等价传输，不据此更换。 |
| 小浣熊 | [Pi 同类实现](https://pi.dev/packages/pi-provider-xhx) | 对照实现的请求字段来自另一条路由；当前直接路由有独立的档位声明与映射，不移植不同端点的字段。 |
| WorkBuddy | [OpenCode 实现](https://github.com/leezone/opencode-workbuddy-connect)、[Buddy2api](https://github.com/wicm84266964/Buddy2api/blob/main/README_EN.md) | 已读取目录的输出、上下文和推理档位；独立通道保留工具与思考历史，另有原生 Messages 分支。API Key 网关的档位不能套用。 |
| AStudio | [协议文档](https://github.com/keeptrue/astudio2api/blob/main/docs/PROTOCOL.md) | 支持目录的 max_tokens 输出别名，优先 max_output_tokens；继续走原生 Responses，不照搬 Chat Completions。 |
| CodeArts | [同类 DSH 插件](https://github.com/ipfans/dsh-connect-codearts)、[公开协议说明](https://github.com/2951461586/CodeArts2API/blob/main/docs/RECON.md) | 保留 thinking-variants 的 none 档，在请求里使用原 wire 值。上游仍可能回传思考，不能把这个档当作所有模型都无思考输出的保证。 |
| Loomy | [桌面链路协议说明](https://github.com/Patrick130306/loomy2api/blob/main/docs/PROTOCOL.md)（1.x 基线，仅作历史对照）、本机官方 2.0.0 运行时代码 | 2.0 改为官网浏览器 / 官方 Workspace 短信登录换短期模型会话 + `X-Loomy-Client`/`X-Loomy-Kernel` 身份头，目录按 `protocol` 分流 OpenAI / Anthropic；每日积分改走 Workspace 主动领取。旧版 1.x 会话/出站形态已移除。 |

验证边界：静态对照、目录样本、合成 SSE/参数与设置读写不等于生产账号实测。千问办公各 wire 档与 off 在旧推理入口的实际响应已于 2026-12-08 用最小探针（`max_tokens=200`、8 变体）实测接受；仍未核对：flash/pro 等无桌面政策模型的官方默认开关态、官方 UI 的档位命名与默认显示。

## 国内客户端发行与接入版本

**2026-12-05（UTC+8）** 复核公开发行元数据；下文 Windows 安装包和 CLI 实测仍是 12 月 4 日的对应版本。以下比较同产品、地区和发行渠道。版本的含义要看它的消费者：操作系统安装的程序、随包组件和适配器中的旧协议常量不是同一件事。重复核实公开发行可在项目或安装包目录运行 `npm run check:client-releases`；这个命令不读取账号、安装程序或写入适配器。

| 渠道 | 正式发行或迁移证据 | 路由如何使用 |
| --- | --- | --- |
| 商汤小浣熊 | [Windows x64 下载](https://xiaohuanxiong.com/download/catalog?platform=windows-x64)与[桌面更新清单](https://sta-volc.xiaohuanxiong.com/office-agent/win/latest.yml)均为 **1.2.7**；本机签名有效的桌面端亦为 1.2.7。随包 Box Agent 的运行时清单另标 1.0.0。 | 免费和订阅共用版本配置。移除未使用的旧 UA；积分用的 `v1.0.35` 没有同组件的替换依据，不冒充 1.2.7。[Box Agent 的 ACP](https://github.com/Raccoon-Office/Box-Agent/blob/main/docs/INTEGRATION.md)面向本机 Agent；[非流式文本辅助](https://github.com/Raccoon-Office/Box-Agent/blob/64ba9fee40dbaa9558b4fe5f00ae813a062ce42a/docs/ACP_PROTOCOL_CATALOG_MAIN_CN.md#L183-L191)也不能替代保留 DSH 账号选择、流式消息和工具权限的模型传输。 |
| WorkBuddy | [国内 Windows 正式归档](https://www.codebuddy.cn/docs/workbuddy/Download-History)：**5.11.3**（构建 43806934），本机同版内置 `@genie/agent-cli` **2.176.0**。[更新日志](https://www.codebuddy.cn/docs/workbuddy/Changelog)的 **5.12.3** 标注为灰度。 | 社区适配器内的 5.9.3 / 2.165.0 是旧协议取样，不是本次升级的客户端。桌面内置 CLI、公开 CodeBuddy Code CLI 和 Agent SDK 不同包；不把桌面账号切到 SDK 密钥或企业计费。 |
| 千问办公 | [国内桌面日志](https://docs.qwenwork.cn/release-notes/desktop.md)：**2.4.5**。Windows x64 安装程序构建号未在本轮复核；本机原启动器为 2.3.4.26113001。 | 上次隔离运行 2.4.4 安装包中的办公 CLI：它与 2.3.4 随包 CLI 报告相同的 `0.1.0-2f629b8-client`，帮助列出 `tools` 和 `user`，未列出独立聊天或模型目录入口。未原位安装；[标准版开放平台](https://help.aliyun.com/zh/qwenwork/cn-developer-standard-open-api)的应用会话也不能替代个人钱包的模型接口。 |
| Qoder 中国版 | [桌面](https://changelog.qoder.cn/app) **0.6.2**（本机 0.5.21，未原位升级）、[IDE](https://changelog.qoder.cn/ide) **1.42.2**、[原生 Windows CLI](https://static.qoder.com.cn/qoder-cli-cn/channels/manifest.json) **1.1.106**。CLI 日志的条目可能晚于实际发布。 | 结构化目录不可用才走 CLI。本机独立程序由 1.1.92 更新到 1.1.105，现有授权实测列出 **15 个纯显示名**，不是 15 个可直接用于推理的 ID。桌面随包 worker 的旧采样和 npm 兼容包不是对原生程序的锁定。见[官方 CLI 接入](QODER-CLI.md)。 |
| TRAE | 本机签名有效的 TRAE CN **3.4.32**（`packageType=TRAE_CN`，`quality=stable`，内置构建 **2.3.115364**，`product.json` 的 `traeVersionCode=20250325`）。旧 TraeWork / SOLO 的[官方迁移公告](https://forum.trae.cn/t/topic/184023)指定 **0.2.2**，不再作为本插件的登录客户端号。 | 新登录的实测可用身份是本机稳定版：客户端号 `ono9krqynydwx5`（旧 SOLO 的 `en1oxy7wnw8j9n` 已不再使用）、`x_app_version=3.4.32`、`x_app_type=stable`、`plugin_version=2.3.115364`、`auth_from=trae`、`login_channel=native_ide`，设备类型跟随宿主（本机 `windows`），聊天/目录版本码 `ideVersionCode=20260917`（`traeVersionCode=20250325` 是遥测值不作聊天版本码）。这些是**实测能跑通的组合**，不是穷举证明的「唯一必须值」：版本码门槛只验证过 `20250325` 失败、`20260917` 与 `20261201` 通过，临界值未穷举；旧客户端号能否授权也未被单独证伪。`llm_utils_chat` 的 `4011` 已定位为出站 `X-Device-Id` 的**形态**（32 hex 被判定异常客户端，官方桌面用 15 位数字），与客户端版本号、`machine_id`、品牌、系统版本都无关；`create_agent_task` 路径未取到推理成功样本，不并入该结论。详见 [probe 记录](trae-create-agent-task-probe.md) 的修正结论。[企业 CLI](https://docs.trae.cn/cli_about-trae-code-cli-2)的 [ACP](https://docs.trae.cn/cli_agent-client-protocol)是 Agent 接口，不代表个人模型订阅已开放给第三方。 |
| CodeArts 码道 | [华为官方下载](https://codearts.huaweicloud.com/download.html)仍列 Windows 桌面 Beta **0.2.9**；本机同版 `work` 产品清单的插件版本为 **5.1.0**。 | 两者与现用组件一致。IDE `26.11.302` 和独立扩展 `26.11.300` 不替换桌面内的插件。 |

该表不改变现有账号、积分、费用来源或启停设置。小浣熊、Qoder、TRAE 的仓库实现用于独立模式，共用模式继续由外部 channel-pack 提供。九张 API 卡和已停用渠道不追桌面版本；MiniMax Code 另按[官方运行时版本](MANAGED-CHANNELS.md#6-minimax-code国内版)验证。

### TRAE CN 3.4.32：桌面身份与插件推理路径

2026-12-11 核对本机签名有效的 TRAE CN 3.4.32（内置构建 2.3.115364，`traeVersionCode=20250325`）：Agent 组件同时包含 `/api/agent/v3/llm_utils_chat` 与 `/api/agent/v5/generate`、`/api/agent/v5/invoke` 等路径。静态标记无法确认桌面对话实际命中哪条路径。未发现官方发布的个人订阅模型替代接口。插件对话与目录走 v3，线路与请求形态由本插件按本机实测自建；登录 URL 与这两类请求头使用上表的稳定版身份。`machine_id` 只使用账号登录时保存的值、不从桌面日志复制；`device_id` 由插件自己生成并持久化（见下方修正结论，旧存档的 32 hex 会按 uid 派生 15 位兼容），同样不取桌面值。

同日使用本机已授权的插件账号直连 `/api/agent/v3/llm_utils_chat`：HTTP 200，SSE 业务码 `4011`，无 `Retry-After`、无模型完成事件。桌面补全扩展把该码命名为 `ABNORMAL_ACCOUNT_LIMIT`，与 `USER_REQUEST_LIMIT`（4007）分开；插件不把它当成可重试频控。登录与出站身份已对齐本机 TRAE CN 3.4.32（客户端号 `ono9krqynydwx5`），重新登录签发的新票同样返回 4011 —— 签发客户端不是决定因素（当时据此判断为账号级风控，该判断已被下方修正推翻）。

**2026-12-11 受控实验矩阵（同一账号、同一出口 IP，桌面端同账号可用）：**

| 变体 | 结果 |
|---|---|
| 旧 SOLO 票 + 旧请求头（0.1.69 / macos） | 4011 |
| 重新登录的 TRAE 票 + 对齐头（3.4.32 / windows） | 4011 |
| 上一行 + body 补 `conversation_id`/`access_type`/`is_remote_req`/`request_seq`/`user_id`/`device_id`/`ide_version` + `X-Request-ID` | 4011 |
| 按早期公开做法复现：`chat_v3` + `model`/`model_name` 带 `__dev` | 4011 |
| 上一行经本机 mihomo 代理（7890） | 4011 |
| 直连 vs 代理出口 IP（Cloudflare trace） | 相同（TUN 全局代理，桌面与插件同出口） |

补充实验：把 `function` 改成桌面实际用的 `utils`（含 `usage:optimize_user_input`）仍返回 `4011`，当时据此判断「整个 v3 端点对该账号被风控标记」——该判断已被修正（见节末），但「与 function 无关」这一观测仍然成立。

本机静态与实测观察：桌面 agent 聊天**不走** v3 `llm_utils_chat`；该端点只服务 `function:"utils"` 的短辅助调用（search_replace_fix、review judge、optimize_user_input、图像描述、分支名，120s 超时）。真正的 agent 聊天走 server-run task 协议 `/api/agent/v3/create_agent_task` / `commit_toolcall_result` / `resume_agent_task`（`harness/cloud-api/src/v4/cloud_client.rs`）与 `/api/agent/v5/generate` / `invoke`（`v5/src/request.rs`），服务端自建 prompt 与 tools，流可能 AES-GCM 加密，不是 OpenAI 式 chat。v5 裸路径在公网域名返回 TLB 502，本机 harness 无 HTTP 端口（仅 CDP），原生 Rust 直连不经 Chromium 网络栈。

**修正结论（同日复核）**：上述实验都只改版本号、body 字段与出口，**没有单独改 `X-Device-Id` 的形态**，因此把范围收窄到「只改一个头」做对照后结论反转 ——

| 组合 | 结果 |
|---|---|
| 插件设备（32 hex `X-Device-Id`）+ 插件版本码 | `4011` |
| 桌面设备（15 位数字）+ 桌面版本码（1.107.1 / 20260212） | `4001` 参数错误 |
| **桌面设备（15 位数字）+ 插件版本码（3.4.32 / 20260917）** | **正常输出** |
| 插件设备（32 hex）+ 桌面版本码 | `4011` |
| 按 uid 派生的 15 位数字 | 正常输出 |
| 随机 15 位数字 | 正常输出 |

结论（仅适用于 `llm_utils_chat`）：`4011` 只取决于 `X-Device-Id` 形态，`machine_id`（32 或 64 hex）、`X-Device-Brand`、`X-OS-Version` 都不是判据。版本码用插件现行的 `3.4.32 / 20260917` 是实测可用组合；照搬桌面的 `1.107.1 / 20260212` 会掉进 `4001`，但两者之间没有穷举临界值。修复只需形态对齐，**不需要读取或搬运桌面设备凭证**。端到端用插件自身代码构造的请求头已得到 HTTP 200 与完整事件链。`4011` 与 `1001`/`1002`/`1003`/`4010` 在适配器里按「需要重新授权」处理（换号与重发无意义），文案指向「移除该账号后用「添加账号」重新授权」——**这不是说 4011 都能靠重新授权修好**。另有一条未验证的兼容边界：旧 clientId 签发的 refresh_token 用新 clientId 续期是否被接受未实测（票面不含 client 字段，无法推断），若失败会走「请重新授权」，用户按文案移除重加即可得到新身份的新票。v4 / v5 逆向成果仍保留在 [v5-wire](trae-v5-wire.md) 与 [v5-transport](trae-v5-transport.md)，但不再是必要方向。

本机近期桌面日志能确认同一网关域名，但未记录可区分 v3 与 v5 的路径。官方 [TraeCode Plugin](https://docs.trae.cn/plugin_what-is-trae-plugin) 是面向受支持 IDE 的成品扩展；[CLI 2.0 的 ACP](https://docs.trae.cn/cli_agent-client-protocol) 是企业旗舰版的 Agent 会话入口。这两个官方入口没有提供 Unified Router 当前所需的个人订阅模型传输契约。

### 小浣熊：ACP 是官方运行时，不是加密黑箱

**2026-12-04 核验**：本机安装的 1.2.7 里，`resources/app.asar`（21183 个条目）与 `resources/box-agent-runtime/` 一起构成完整客户端。随包的 `bin/box-agent-acp.exe`（19,553,680 字节）是 **PyInstaller 打包的 Python**，可完整解出 3870 个模块（含 `openai` / `anthropic` / `httpx` SDK 与 270 个 `box_agent` 模块）。它**不含加密或请求签名**：全文检索 `x-signature` 只命中 `box_agent/kernel/loop.py` 的调试打印，上游请求没有 HMAC 签名层。因此「按官方形态发请求」是协议层工作，不涉及破解。

它同时**不是**单纯的传输协议：`box_agent/kernel/loop.py`（144,817 字节）、工具引擎、skills、memory、subagent、CUA 都在这个运行时里，与 DSH 的 agent loop 同层。本插件因此只对齐**Electron 主进程那一层**（登录/续期、`auth.json`、模型目录、积分、请求形态），agent loop 由 DSH 承担。

**已对齐的推理请求形态**（回归 `test/raccoon-acp-shape.test.mjs`）：

| 项 | 官方依据 | 插件 |
|---|---|---|
| 五个小写 `x-client-*` 头 | `client_info.py` 的 `ClientInfo.headers_for_url` | 已对齐 |
| `x-client-platform` 三段 `desktop-windows-x64` | 同上 + 主进程 `normalizeDesktopPlatform` | 已对齐 |
| `x-client-os-version` 平台一致性门控 | `headers_for_url` 对空值跳过（`_clean_header_value`） | 已对齐：宿主真实 OS 与声明平台不一致（Android proot / Linux 容器 × Windows 形态）时**省略**该头，不发 Linux 内核串冒充 Windows；同 OS 时 `os.release()` 现算（与官方 `getSystemVersion()` 同源），显式配置值优先 |
| **不发** `x-client-device-id` | `buildBoxAgentClientInfo` 只填 5 字段 | 已对齐 |
| `stream_options.include_usage` | `openai_client.py` 的 `_request_body_params` | 已对齐 |
| `X-RACCOON-Session-ID` | `llm/base.py` 的 `_agent_headers` | 已对齐（来源 `GenerateOptions.sessionId`） |
| `X-RACCOON-Call-Kind` | 同上 + `acp/__init__.py` 的 `_run_llm_prompt` 词表 | 已对齐（**不是**原样透传：`session-title`→`title_generate`、`compaction`→`context_summary`、其余→`utility`；空 purpose 不发）。**2026-12-05 复核官方公开源码**（`Raccoon-Office/Box-Agent` main：`llm/base.py` `_agent_headers` 只发非空项；`kernel/loop.py` 主对话循环 `call_kind` 默认空串；全仓库不存在 `session_turn` 这个头值——`turn_usage` 是 ACP 事件 type，不是 Call-Kind）。magpie 插件恒发 `X-RACCOON-Call-Kind: session_turn` 与官方 ACP 形态不符，不采纳 |
| `X-RACCOON-Turn-ID` / `-Title` | 同上 + `acp/__init__.py` 的 `f"{session_id}-turn-{turn_counter+1}"` | 已对齐：`GenerateOptions` 不携带这两个值，故由挂载层从宿主会话域注入 —— turn 号来自 `turn/start` 事件（`@deepseek-ai/dsh-session` 的 `SessionEventMap`），标题来自 `ctx.sessionTitle.get(session)` 快照；宿主服务缺席或无快照时**保持缺席**（官方同样只发非空项），绝不编造 |
| `X-Org-Code` 仅非空才发 | `auth.py` 的 `org_code`（空 / `personal` / 非 ASCII / 含控制字符 → 空串）+ `llm/base.py` 非空才发 | 已对齐（`raccoonOrgCode` 统一归一；推理、模型目录、积分 v1/v2、桌面端 v1 全部适用） |
| 非 ASCII 头值按 UTF-8 字节 | `_agent_headers` 的 `cleaned.encode('utf-8')` | 已对齐（latin1 视图，线上同一串字节，已按 hex 实测比对） |
| 含控制字符的头值 | —（官方 strip 后若仍有控制字符，httpx 会拒） | **跳过该头**：`fetch` 会抛 `ERR_INVALID_CHAR`，关联头不值得让整轮推理失败 |
| 托管思考 `off` 省略字段 | `llm/reasoning.py` 的 `unified_thinking_params`：关闭思考返回空参数集（交服务端默认） | 已对齐：`off` **不发** `raccoon_thinking_level`（上游实测不认字面量 `"off"`，magpie 实测发了也关不掉默认思考的模型）；`can_disable=false` 的手改残留仍退默认档（官方钳 `level_1`，本仓库口径宁可多思考） |
| 账号风控冷却 | 200109 文案「限制将在几小时后自动解除，期间不支持提前恢复」 | 明确码 200108/200109（HTTP 拒单或 SSE 错误帧）→ 该租约落 **3 小时**全号冷却（`RACCOON_RISK_COOLDOWN_MS`，同 magpie plugins#1839），后续选号跳过；仅文案兜底命中不标记（防误伤）；不重试、不换号，错误仍原样 `PERMISSION_DENIED` |

⚠️ **两套头不可合并**：积分端点走 `X-Client-Platform: desktop-windows`（两段，`desktopDeviceIdentity.js`），推理走 `x-client-platform: desktop-windows-x64`（三段）。前者大写两段、后者小写三段，合并会让某一侧取值变错。

**账单端点**：`GET /api/web/points/v2/bills`。签到和登录奖励只读收入流水（`type=income`），按 `paging.limit` 和返回的游标分页，不传 `paging.offset`，最多读取 10 页。不把不完整的账单当作未到账的证据。余额仍用 `points/v1/balance`；个人账号在 `points/v1`、`points/v2` 与 `desktop/v1` 都不发送 `X-Org-Code: personal`。

**登录链路**：从 0.9.15 起，独立模式的「添加账号」默认打开官方浏览器授权页（`desktop_callback=loopback`），不注册自定义系统协议。浏览器须能访问运行宿主设备的回环地址。接收端仅监听回环，核验来源、路径与本次登录的随机 `state`，在兑换前标记授权码已消费。旧扫码/短信本地页仅在调用方显式选择 `method: 'legacy'` 时使用，不因授权失败而自动切换。

**每日签到的边界**：官方 1.2.7 有需要用户在浏览器中完成验证的显式领取流程，也会读取 `GET /office/v3/setting_info`。插件保留后者，并以当日发放账单核实是否到账；没有正面回执时显示未核实，不模拟人机验证。

**异步结算与上游回执（2026-12-07 实测修正）**：四账号当日 `daily_grant` 500 分全部到账，但落账时间（00:00:25–00:01:13）晚于调度器触发后的立即读账单——旧实现因此天天「未核实」。现在 `checkInRaccoon`：①今日发放账单已在 → 早退 `already-claimed`，不再触发；②触发回包自带 `daily_point_claim`（`status:'claimed'` + 当日 `business_date_timestamp`）与 `point_grant_popups` 发放提示，先认这两个上游回执（金额取提示，取不到不报数）；③无回执且账单完整但无新增时，对账单做有界只读重读（默认累计 5/15/30s，绝不重新触发）。只读核实走 `checkinStatusRaccoon`（当日收入账单，内部端点 `raccoon.checkinStatus`），供调度器 verify 与手动「查询状态」；自动路径不再轮询核实（见 AGENTS.md 自动签到策略）。

**本次 Windows 验证可复核的部分：**


- Qoder 原生 1.1.105 的 x64 ZIP 与厂商清单的 SHA-256 相符：`4b12c0e9d53b666c3b7431fc37745aa8a6a2da7919178724f2049b72128421c2`。实际安装的 EXE 签名有效（BRIGHT ZENITH PRIVATE LIMITED），本机 SHA-256 为 `2237abdd3d80d3071c5a31f25b944f356bb6773ebba5af68c2d8ce0c85e609d6`。空用户目录正确提示未登录；已有登录返回 15 个显示名，插件在不读取历史缓存的情况下能映射其中 13 个。`MiniMax-M4` 与 `Step-5` 没有已确认的调用 ID，因此不猜、不转指预览版，也不据此清理开关。未验证各模型的调用权益。
- 千问办公 2.4.4 Windows x64 安装包为 439,914,880 字节；本机计算 SHA-256 `6c17a560cb2ee1e8013d3ec823039530fec50c355a0883f2f32d7263650a6ead`，不是厂商公布的摘要。安装包和提取出的 `qwenwork` CLI 均通过 DingTalk 签名核验，只跑了版本与帮助；没有运行安装程序，也没有读账号、钱包或发送推理。
