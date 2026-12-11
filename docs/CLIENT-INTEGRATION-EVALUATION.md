# 本机桌面客户端接入评估记录

> 这份文档记录**已经评估过、结论是不接入**的桌面客户端，目的是避免重复研究。
> 只写实测与静态取证的结论；每一条都能按给出的路径、端点或偏移复核。
> 已接入的渠道协议见 [Agent 渠道协议核查](AGENT-PROVIDER-PROTOCOL-AUDIT.md)。

评估日期：2026-12-11。本机安装的三个客户端全部实测，另有三个顺带排查。

## 结论速查

| 客户端 | 版本 / 厂商 | 结论 | 决定性原因 |
| --- | --- | --- | --- |
| TeleAgent | 3.2.0 / 中电信 AI | **目录可用，推理不可接入** | 推理只走本地 gRPC 到云端，HTTP 面没有独立聊天入口 |
| WPS 灵犀 | 1.3.65 / 金山 | **目录与鉴权已通，推理不可接入** | 推理要运行期 `session_id`；建会话的 JSON-RPC 需 Electron 启动期认证 |
| DuMate | 1.0.101 / 百度千帆 | **不可行** | 模型入口在本地回环，进程间 `inapp-key` 每次启动随机 |
| DeepAI Code | 0.3.58 / Deep AI, Inc | **未深入**（形态可接，境外服务） | OAuth 设备码 + OpenAI 兼容端点，但服务在境外，不符合 CN 版定位 |
| LobsterAI | — | 排除 | 安装目录为空，卸载残留 |
| Motion Assistant | 1.2.0.8 / Frank Dong | 排除 | 鼠标辅助工具，不是模型客户端 |

三者接不了的共同点：**模型调用被锁在客户端进程内部**，而不是像 TRAE 那样对外暴露「账号票据 + 可自行构造的 HTTP 请求」。

## TeleAgent

安装目录 `C:\Program Files\TeleAgent`，Electron，更新源 `https://agent.teleai.com.cn/superCowork/sapi/downloads`。

### 目录层可用

- `GET https://agent.teleai.com.cn/superCowork/sapi/api/v1/model-options?language=zh-CN`
- 响应 `groups[].models[]`，每项含 `modelID` / `displayName` / `limits` / `behavior` / `capabilities`
- 请求头：`X-Token`、`X-SuperAgent-Device-Id`、`X-Timestamp`、`X-Nonce`、`X-App-Version`、`X-OS-Type`、`X-Channel-Id`、`X-Runtime-Env`
- **无签名**：`X-Timestamp` 是客户端 Unix 秒、`X-Nonce` 是客户端时间加随机 UUIDv7，两者都能自行生成
- 设备 ID 由 `appAuth.getDeviceId` 给出，为空时回落本机 MAC；未证实服务端把它绑票

### 本地服务层已完全打通（2026-12-12）

`super-agent-code` 是 Go 写的本地 HTTP 服务（Hertz），Electron 只是它的前端，可以独立拉起：

| 项 | 结论 |
| --- | --- |
| 启动协议 | stdin 喂 `[uint32 大端长度][UTF-8 JSON 环境变量映射]`，必需 `XDG_DATA_HOME` / `XDG_CONFIG_HOME` / `XDG_CACHE_HOME` / `SUPER_AGENT_APP_DATA_DIR` / `SUPER_AGENT_APP_CONFIG_DIR` |
| 服务端口 | 客户端实例（真实账号）监听 `127.0.0.1:4397`；自建实例默认 `127.0.0.1:8080` |
| 免鉴权路由 | `/ready`、`/health` |
| 业务路由 | `/session`、`/session/:id/prompt_async`（发消息）、`/session/:id/message`（读历史）、`/provider`、`/skill`、`/plugin`、`/mcp`、`/pty/:id`、`/project/:id` |

**本地鉴权签名格式（已完整破解并验收）**：

```text
target  = Path() + (QueryString 非空时追加 "?" + QueryString)
message = "local-v1\n" + ToUpper(method) + "\n" + target + "\n" + timestamp + "\n" + nonce
签名     = base64url(HMAC-SHA256(key = bytes(SUPER_AGENT_LOCAL_SESSION_KEY), message))
```

- 四个请求头：`x-sa-sign-version`（值固定 `local-v1`）、`x-sa-timestamp`（**毫秒**）、`x-sa-nonce`、`x-sa-signature`
- 时间窗 ±300000 ms；nonce 防重放；key 用原文、不预哈希
- `SA` 是 SuperAgent 缩写；分隔符是单字节 LF，nonce 后无换行
- 验收：离线固定样例字节数 48/63 与摘要逐字一致；自建实例 `GET /session`、`GET /provider`、`POST /session` 均 200；篡改签名末字符 → `signature_invalid`，签名与路径不符 → `signature_invalid`，过期时间戳 → `timestamp_invalid`，重放 → `replay_detected`

### 云端推理仍不可达

- 官方三个路由档（`chat-pro` / `chat-flagship` / `chat-flash`）与尝鲜组的 `qwen4-max` / `kimi-k3.1-pro-a` 走**内置 `NewApi` provider**（`resolveModel, return direct model: NewApi/chat-pro`，见 `super-agent-server-*.log`），不是 BYOK
- `NewApi` 不在 `auth.json` / `provider-catalog-mirror.json`（那里只有 `stepfun-step-plan` 与 `teleai` 两个 BYOK），也不在 modellink 缓存；二进制里有 `missing provider.NewApi.options.baseURL` 与 `provider.BuiltinCatalog`，说明其 `baseURL` + 凭据由启动期配置注入，**不落盘**
- 用真实 `token.json`（DPAPI 可解，AES-256-GCM `v10`）构造 `SUPER_AGENT_AUTH_STATE` 后自建实例能通过本地鉴权、能建会话，但发消息返回 `401 Invalid API Key` —— 缺的正是这份注入的 `NewApi` 配置
- 真实客户端同一时刻跑 `chat-pro` 正常（日志可见 `[tool] truncate tool=exec_command`），所以不是账号或 token 失效
- `SUPER_AGENT_AUTH_STATE` 的凭证链：`Local State` 的 `os_crypt.encrypted_key`（DPAPI）→ AES key → 解 `v10` 的 `encryptedToken` → `{token, deviceId, installId}` 用 `sha256(localSessionKey)` + AES-256-GCM 加密

**结论**：本地鉴权与本地 API 是可复用的既有成果；但要拿到 `chat-*` 这些官方模型，必须拿到启动期注入的 `NewApi` 配置，而它只存在于客户端进程内，等价于注入或调试真实进程。这条不做。

## WPS 灵犀

安装目录 `%LOCALAPPDATA%\Programs\lingxi-desktop`，Electron 1.3.65 + 原生 `app-server/service/lingxi.exe`（201，commit 4844dff6）。

这是三个里挖得最深的，**大部分链路已经打通**，断在两处认证边界上。

### 已打通：模型目录

- `GET https://lingxi.wps.cn/api/aioffice/v1/sessions/plans`
- 实测 **HTTP 200**，`data.models[]` 返回 14 个模型，字段 `key` / `name` / `desc`，逐模型带 `reasoning_efforts`
- 档位实测分布：`deepseek-v4.1-flash`、`deepseek-v4-pro-0813`、`qwen3.8_flash`、`qwen4_max`、`GLM-5.4`、`GLM-5.3`、`GLM-5.3-Flash`、`kimi-k3`、`kimi-k3.1-pro`、`minimax_m4`、`doubao_seed_2_1_pro_260628` 为 `low/high/max`；`mimo-v2.6-pro` 无档位
- 鉴权只用 `Cookie: wps_sid=...`（客户端另发 `X-Client-Type: lingxi_claw`）

### 已打通：凭据读取

- 分区 `%APPDATA%\WPS 灵犀\Partitions\lingxi-business-v2-<hash>\Network\Cookies`
- Chromium `v10` 格式：`v10` + nonce(12) + ciphertext + tag(16)，AES-256-GCM
- 主密钥在 `Local State` 的 `os_crypt.encrypted_key`，去 `DPAPI` 前缀后由 Windows DPAPI（CurrentUser）解出 32 字节
- ⚠️ 明文前 32 字节是 `SHA256(".wps.cn")`，**必须剥掉**才是 cookie 值
- ⚠️ 应用运行时 Cookies 被独占锁定，`immutable=1` / `mode=ro` 都打不开，需先退出应用

### 已打通：app-server 的 stdio JSON-RPC

- `lingxi.exe -stdin` 走 JSON-RPC；另有 `-config`、`-auth-file`、`-auth-storage`、`-data-dir`、`-client-type`、`-business-type`、`-version`
- `initialize` 的 `protocol_version` 必须**精确等于 `"2026-08-13"`**（长度 10 + 逐字节比对，不是 `v1`，也不匹配 `^v\d+$`）
- 成功后返回 `capabilities.supported_api_formats = ["chat_completions", "responses", "anthropic"]`
- 从 GUI 日志（`%APPDATA%\WPS 灵犀\logs\app\app.*.log` 的 `request_sent` / `request_completed` 事件）拿到真实方法名与参数：

```text
account/login/start   {auth_mode:"wps_sid", wps_sid:"<sid>"}
sandbox/account/status {}
config/read, config/write, account/logout
session/start {client_type, session_type:"cowork_client", workspace_dir,
               official_skills_dir, user_skills_dir, target_skills_dir,
               env:{device_id, device_name, connectors, work_space_dir, skills:{dir,list}}}
session/list, session/messages
run/start {session_id, agent_input:{text:{chars}, files, file_ids, expect_model,
           refs, permission_mode, reasoning_effort, current_mode,
           composer_prediction_enabled, browser_plugin_enabled},
           model:{provider:"lingxi", model_name:"<key>"}}
```

- `env.device_id` 是 64 位 hex、`device_name` 是本机机器名，都取自官方客户端自己的 `device-meta`

### 阻塞：JSON-RPC 需要 Electron 的启动期认证

- 除 `initialize` 之外，**每一个**方法（包括参数就是 `{}` 的 `sandbox/account/status`）都返回同一个应答：
  ```json
  {"code":-32600,"data":{"v7code":400000007,"result":"InvalidArgument"}}
  ```
- 所以 `-32600` 在这里不是「参数写法不对」，而是**未认证**的统一应答
- `LINGXI_WPS_SID` 环境变量只对 CLI 的 login 命令生效；`-auth-file` 指向的 `app-server-data\auth.json` 里 `wps_sid.value` 是空的（登录态由 Electron 在启动期经 IPC 传入，不落盘）
- 结论：外部进程无法复用 GUI 的认证通道

### 阻塞：HTTP 推理缺运行期上下文

- `POST https://lingxi.wps.cn/api/public/v1/agent-runtime/chat/completions`
- 鉴权确认通过（返 400 而非 401/403）
- body 结构由 `buildRequest` 的 `json.Marshal` 类型描述符实证（文件偏移 `0x1FE3F20`，调用 RVA `0x131ADA5`）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `stream` | bool | 官方恒定 `true` |
| `model` | string | 真名是 `model`，不是 `model_key` / `key` |
| `messages` | object[] | 真名是 `messages`，不是 `backendMessages`；文本项 `{role, content}`，多段用 `{type:"text", content:"…"}`（键是 `content`） |
| `base_llm_arguments` | object | 子键 `top_p`/`temperature` 浮点，`top_k`/`max_tokens` 整数，`stop` 字符串数组，全 omitempty |
| `sec_text` | object | 子键 `from`/`scene` 字符串，`extra_text` 字符串数组，`answer_flag` 整数，全 omitempty |
| `context` / `tool_choice` / `reasoning_effort` | string | 非空时才输出 |
| `tools` / `llm_arguments` | object[] / object | 非空时才输出 |

- 实测 15 种 body 组合 + 3 组请求头组合（含 `x-cc-region`、`X-Client-Type`、`ai-gateway-product-name`）全部 `400 InvalidArgument`，**字段名已排除**，缺的是运行期上下文（最可能是 `session_id`／`run_id`，只能由 `session/start` 产生）
- 签名条件（静态）：`runtimesign.Sign` 仅在请求与 URL 非空、路径命中 `/api/public/v1/agent-runtime/` 白名单、且两个签名材料经 `TrimSpace` 后都非空时才调用 `WPS2.Sign`；材料为空则短路。收到 400 不能反推服务端是否允许省略签名
- 官方内置 skill（`app-server/builtin_skill/lingxi-api/`，5 个源文件）只覆盖文档与会话查询，**不覆盖推理**，也不是第三方宿主授权说明

### 已打通但本次未用：请求 dump

- 配置键 `llm_request_dump`：`{"enabled":true,"output_dir":"<可选>"}`，默认落到 `<logdir>/llm-request-dumps/app-server-llm-requests-YYYY-MM-DD.jsonl`
- 默认配置路径是 `~/.lingxi/config.json`（`core.DefaultConfigPath`），**不是** `%APPDATA%\WPS 灵犀\app-server-data\config.json`
- ⚠️ 手写该文件会让 app-server 的日志/数据根跟着切到 `~/.lingxi`，与 GUI 的 `-data-dir` 冲突，表现为实例起来但 `not logged in`。要录的话先确认 GUI 是否传 `-config`
- dump 每行含 `timestamp` / `method` / `endpoint` / `headers` / `model` / `session_id?` / `run_id?` / `request`（原始 JSON）

## DuMate

安装目录 `%LOCALAPPDATA%\Programs\DuMate`，Electron 1.0.101，元数据显示百度千帆，数据目录 `%APPDATA%\qianfan-desktop-app`。

- 有自有个人配额 provider `QianfanPersonalQuota`，不是 opencode 空壳
- `opencode.json` 用 `@ai-sdk/openai-compatible` 指向**动态回环** `/api/qianfanproxy/v1`，默认模型 `glm-5`
- 目录端点也是回环：`http://127.0.0.1:<动态 backend-port>/global/model/list` 与 `/global/model/personal/list`（`.models[]` 含 `modelKey`、`thinking.levels` / `default_effort`）
- 进程间凭据 `X-Dumate-Inapp-Key`：`lib/crypto/inapp-key.js` 用 `randomBytes(32)` **每次主进程启动随机**，既不是安装级固定值也不是包内常量 → 外部程序无法造出匹配正在运行实例的值，附着本地回环这条路走不通
- Web 登录是百度智能云 Cookie + CSRF，Cookie 用 AES-256-GCM 加密，密钥是同 userData 下随机生成的 `.cookie-key`（非 DPAPI、非包内固定）
- 远端网关 `https://dumate-svc.baidu.com`；`X-Dumate-Dtoken`、`FetchGatewayToken`（个人/企业）、`direct_exchange` 静态存在，但**没有建立**「Web Cookie → 推理票」的完整链路证据，远端推理路径未证实

## DeepAI Code（未深入）

安装目录 `%LOCALAPPDATA%\Programs\deepai-code-desktop`，Electron 0.3.58，厂商 Deep AI, Inc（美国），更新源 `https://downloads.deepai.org/deepai-code/releases`。

- 鉴权是 **OAuth 设备码**：`device_secret` / `user_code` / `verification_uri` / `expires_in` / `interval: 5`，接口 `https://api.deepai.org/deepai_code/connect/`，授权页 `https://deepai.org/deepai_code/connect/approve/`（客户端对该 URI 做精确校验）
- 有 OpenAI 兼容线索：`/v1/models`、`chat/completions`
- 形态上与已接入的 MiniMax Code 同类（设备码 + 兼容端点）。未继续深入的原因是**服务在境外**，不符合本插件 CN 版的渠道定位；技术可行性未验证

## 后续判断准则

评估新的桌面客户端时，先回答一个问题：**服务端是否接受「用户自有票据 + 自建请求」**。

| 形态 | 例 | 能否接入 |
| --- | --- | --- |
| 票据 + HTTP，服务端自足 | TRAE | 能 |
| 票据 + HTTP，但需运行期会话上下文 | 灵犀 | 只有在能合规创建会话时才可能 |
| 本地进程间通信（gRPC / 回环 + 随机 key） | TeleAgent、DuMate | 不能 |

任一环节必须**伪造客户端身份或冒用他人凭证**才能打通时，直接判不可接——判据见[实现边界](AGENT-PROVIDER-PROTOCOL-AUDIT.md#实现边界)。
