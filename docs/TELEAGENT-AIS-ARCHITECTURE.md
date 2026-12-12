# TeleAgent AIS（ais.exe）静态逆向：完整请求路径

> 分析对象：`C:\Users\miles\.local\share\TeleAgent\runtimes\ais\bin\ais.exe`（37,628,096 字节，SHA-256 `16153441…53e70d`）。
> 方法：纯静态分析（pclntab 恢复 40,959 个函数名 + capstone 反汇编 + Go 字符串重建），未运行程序、未联网、未读凭据。
> 模块路径：`code.srdcloud.cn/AI-Cloud/AI-Agent/teleagent-ais`（实现）+ `teleagent-ais-interface/gen/go/ais/v1`（protobuf 生成码）。

---

## 一、出站 HTTP 面（重点）

AIS 有**两个完全独立的出站通道、两套互不相干的签名体系**：

### 1. 通道 A：本地 super-agent-code（模型推理流量）

- 默认 base URL：`http://127.0.0.1:4397`（明文 HTTP，字符串在二进制偏移 `0x1458a0e` 附近），可用环境变量 `AIS_RUNTIME_BASE_URL` 覆盖。
- 实现：`internal/runtime/httpclient.(*Client)`，所有方法最终汇入 `(*Client).do`（`0x140c209e0`）/ `(*Client).doRead`，请求在 `(*Client).prepareRequest`（`0x140c24200`）统一加头。

**prepareRequest 加的签名头（确证，地址见每条）：**

| 头 | 值来源 | 证据地址 |
|---|---|---|
| `request-id` | 每次请求生成 | 字符串加载点 `0x140c2431a` |
| `x-sa-sign-version` | 常量 **`local-v1`**（在内存中为 `local-v1\n`，\n 是签名串分隔符，不是值的一部分） | `0x140c2474d`；常量字节在 `0x1414454ad` |
| `x-sa-timestamp` | `time.Now` 的 Unix 秒（`strconv.FormatInt`） | `0x140c2480c`、`0x140c243f5` 调 time.Now |
| `x-sa-nonce` | `crypto/rand.Read` 12 字节随机数，手工 hex 编码为 24 字符 | `0x140c248e6`；rand 调用 `0x140c24480` |
| `x-sa-signature` | **HMAC（key=客户端持有的密钥）→ base64 编码** | `0x140c249c0`；hmac.New 在 `0x140c246a8`，base64 在 `0x140c24726` |

**签名串确切构造（已逐指令核实，`0x140c24583–0x140c2466c`）**：8 段经 `runtime.concatstrings` 直接拼接，等价于：

```
local-v1\n{METHOD大写}\n{path}\n{timestamp秒}\n{nonce}
```

证据：段 1 = 常量 `local-v1`（len 9）；段 2 = `strings.ToUpper(method)`；段 3/5/7 = 单字符 `\n`（len 1，同一字节地址）；段 4 = 请求路径（含 query 与否见不确定项）；段 6 = Unix 秒字符串（len 10）；段 8 = nonce hex。随后对该串做 `HMAC-SHA256(key)`，**base64 编码**写入 `x-sa-signature`（`0x140c246a8` hmac.New，`0x140c24726` base64.EncodeToString）。

密钥来源：签名密钥是 `Client` 结构体字段（`[rcx+0x30]` 处的字符串，`rcx` 为 Options/Client），由构造方注入；字符串区存在常量 `ais-local-session-key`（`0x1458a2c` 附近），应为双方共享的本地会话密钥的**默认值或派生名**。凭据也可经 stdin 注入：`AIS_CREDENTIAL_STDIN`。

另外 `prepareRequest` 开头调用 `requestmeta.ForwardHeaders.Apply`（`0x140c24287`）——把入站 gRPC 请求的转发头（`x-superagent-forward` 系列，见下文）透传到出站请求。

**本地 runtime 端点表（确证，逐函数反汇编提取）：**

| 方法 | 路径 | 函数 |
|---|---|---|
| POST | `/session/{id}/prompt_async` | `httpclient.(*Client).Prompt` `0x140c195e0`（路径片段 `/session/`+`/prompt_async` 在 `0x140c19c30`） |
| GET | `/global/event`（**SSE 流**） | `(*Client).Subscribe` `0x140c20060`（`Accept` 头 `0x140c20125`，SSE 解析器 `newSSEStream` `0x140c2dfa0`） |
| POST | `/session`（建会话） | `(*Client).CreateSession` `0x140c18ee0` |
| POST | `/session/{id}/abort` | `(*Client).Abort` `0x140c1ac60` |
| POST | `/session/{id}/revert` | `(*Client).Revert` `0x140c1adc0` |
| POST | `/permission/{id}/reply` | `ReplyPermission` `0x140c1af00` / `RejectPermission` `0x140c1b220`（后者带 reject 标志） |
| POST | `/question/{id}/reply` `/question/{id}/reject` | `ReplyQuestion` `0x140c1b380` / `RejectQuestion` `0x140c1b660` |
| GET | `/session`（list）| `(*Client).ListSessions` `0x140c1b760` |
| GET | `/session/search` | `(*Client).SearchSessions` `0x140c1c020` |
| GET | `/project` | `(*Client).ListProjects` `0x140c1cec0` |
| PATCH | `/session/{id}` | `(*Client).UpdateSession` `0x140c1d080` |
| DELETE | `/session/{id}` | `(*Client).DeleteSession` `0x140c1d600` |
| GET | `/session/{id}`（session_info） | `(*Client).SessionInfo` `0x140c1d8c0` |
| POST | `/session/info_lite` | `(*Client).SessionInfoLite` `0x140c1dc80` |
| GET | `/session/status` | `(*Client).SessionStatuses` `0x140c1f1c0` |
| GET | `/session/{id}/message` | `(*Client).SessionMessages` `0x140c1f420` |
| POST | `/session/summarize` | `(*Client).Summarize` `0x140c1a7a0` 区域（`/session/summarize` 与 `/background-terminals/clean` 相邻） |
| GET | `/background-terminals` | `(*Client).ListBackgroundTerminals` `0x140c18120` |
| DELETE | `/background-terminals/{id}` | `TerminateBackgroundTerminal` `0x140c18760` |
| POST | `/background-terminals/clean` | `CleanBackgroundTerminals` `0x140c18980` |
| POST | `/agent/add` `/agent/remove` | `AddAgent` `0x140c16b40` / `RemoveAgent` `0x140c16d00` |
| GET | `/skill/agent` | `AgentSkills` `0x140c16de0` |
| GET | `/config`（agent template） | `AgentTemplate` `0x140c17400` |
| POST | `/global/env/refresh` | `RefreshAuthState` `0x140c177a0` |
| GET | `/provider` | `ListConfigProviders` `0x140c254a0` / `ListProviders` `0x140c2bd80` |
| GET | `/provider/auth`（auth methods） | `ListProviderAuthMethods` `0x140c25d80` |
| PUT | `/provider/auth`（set credential） | `SetProviderAuth` `0x140c26060` |
| DELETE | `/provider/auth`（remove） | `RemoveProviderAuth` `0x140c263e0` |
| DELETE | `/provider/custom` | `DeleteCustomProvider` `0x140c264e0` |
| POST | `/oauth/authorize` `/oauth/callback` | `StartProviderOAuth` `0x140c265e0` / `CompleteProviderOAuth` `0x140c26860` |
| POST | `/provider/test` | `TestProviderModel` `0x140c26b20` |
| GET/PATCH | `/global/config`（json 与 raw 两组） | `Get/PatchGlobalConfigJSON/Raw` `0x140c26c80–0x140c26f20` |
| GET | `/config`（merged） | `GetMergedConfig` `0x140c26fc0` |
| POST/DELETE/GET | `/mcp`（add/remove/get/list） | `AddMcp` `0x140c27080`、`RemoveMcp` `0x140c27540`、`ListMcp` `0x140c2ce00` |
| POST | `/mcp/{name}/connect` `/disconnect` `/auth/authenticate` | `ConnectMcp` `0x140c27880` 等 |
| POST | `/mcp/auth`（start auth） | `StartMcpAuth` `0x140c27c20` |
| GET | `/mcp/experimental/tool/ids` | `ListMcpToolIDs` `0x140c27da0` |
| GET | `/provider/status`（catalog status） | `GetCatalogStatus` `0x140c27e60` |
| POST | `/provider/refresh` | `RefreshCatalog` `0x140c280e0` |
| POST | `/session/{id}/fork` | `ForkSession` `0x140c28460` |
| POST | `/session/onboarding/demo?directory=` | `EnsureOnboardingDemo` `0x140c28860` |
| GET | `/permission` `/question`（pending interactions） | `PendingInteractions` `0x140c290c0` |
| GET/DELETE | `/session/{id}/permission-rules` | `ListSessionPermissionRules` `0x140c29620` / `ClearSessionPermissionRules` `0x140c29d00` |
| GET | `/permission/device-rules` | `ListDevicePermissionRules` `0x140c2a040` |
| DELETE | `/permission/device-rules/{id}` | `DeleteDevicePermissionRule` `0x140c29de0` |
| GET | `/plugin`（status） | `PluginStatus` `0x140c2aca0` |
| POST | `/skill/add` `/skill/remove` | `AddSkill` `0x140c2c300` / `RemoveSkill` `0x140c2c400` |
| GET | `/skill` | `ListSkills` `0x140c2c500` |
| GET | `/skill/review` | `SkillReviewResult` `0x140c2d0a0` |
| POST | `/skill/review/cleanup` | `CleanupSkillReview` `0x140c2d8c0` |
| POST | `/usage/statistics` | `UsageStatistics` `0x140c2fb60` |

### 2. 通道 B：videogateway（云端视频生成流量）

- 实现：`internal/videogateway`，服务路径 `POST /api/v1/video/generations`（`Service.Create` `0x140f80d80`）、`GET /api/v1/video/tasks/{id}`（`Service.Get` `0x140f81840`）；另有 Seedance 直连变体 `/contents/generations/tasks`（`Client.Create` `0x140f7fbe0`）。base URL 由配置注入（`AIS_ACCOUNT_BASE_URL` 相关，推断）。
- 传输层：`videogateway.(*transport).do` `0x140f84320`。

**`signServiceRequest`（`0x140f82920`）加的头（确证）：**

| 头 | 值 | 证据 |
|---|---|---|
| `X-Token` | 调用方注入的 token | `0x140f82e35` |
| `X-App-Version` | 应用版本 | `0x140f82f17` |
| `X-SuperAgent-Install-Id` | 安装 ID | `0x140f83017` |
| `X-SuperAgent-Timestamp` | `time.Now` Unix 秒 | `0x140f830f7`，time.Now `0x140f82a17` |
| `X-SuperAgent-Nonce` | `uuid.NewRandom()` 的 hex（**不是随机 12 字节**） | `0x140f831d7`，uuid `0x140f829f0` |
| `X-SuperAgent-Sign-Version` | 版本常量（`superagent-auth-v1` 在字符串区，推断为该值） | `0x140f832b7` |
| `X-SuperAgent-Signature` | **hmacHex**（`0x140f83840`，hex 编码 HMAC-SHA256） | `0x140f83377` |
| `X-SuperAgent-Device-Id` | 设备 ID | `0x140f83480` |
| `X-Request-ID` | 请求 ID | `0x140f836b7` |
| 头值前缀 `teleagent` | User-Agent 或来源标识 | `0x140f8356e` |

签名串构造（确证调序）：`strings.Join`（`0x140f82b78`）拼基础段 → `hmacHex`（`0x140f82b99`）；随后 `sha256.Sum256`（`0x140f82bc6`）对 **body** 取哈希、`url.RequestURI`（`0x140f82bf1`）参与第二段 `strings.Join`（`0x140f82dd0`）→ 再 `hmacHex`（`0x140f82deb`）。即：**两段式签名**，与通道 A 的单段构造不同。

### 3. 两套体系的关键差异（签名失败排查要点）

| 维度 | 通道 A（本地 runtime，`prepareRequest`） | 通道 B（云端 videogateway，`signServiceRequest`） |
|---|---|---|
| 头名 | 全小写 `x-sa-*` | 大写驼峰 `X-SuperAgent-*` |
| nonce | crypto/rand 12 字节手工 hex（24 字符） | uuid v4 hex |
| 签名输出 | **base64** | **hex**（`hmacHex`） |
| 版本串 | `local-v1` | `superagent-auth-v1`（推断） |
| 哈希算法 | HMAC 一次性（未见显式 sha256.Sum256 调用，散列函数经接口注入，推断 SHA-256） | sha256(body) 入签名串 + HMAC-SHA256 hex |
| 密钥 | `ais-local-session-key` 派生的本地共享密钥 | 云端鉴权密钥（运行时注入） |

**若在对本地 super-agent-code 做验签失败**：最可疑点依次是 ① 签名串的字段顺序与分隔符（`\n`，8 段拼接，含大写 method 与 path）；② 输出编码 base64 而非 hex；③ timestamp 是 Unix 秒还是毫秒（代码用 `time.Now` 秒级 `FormatInt`）；④ 密钥两边不一致（AIS 侧 `ais-local-session-key`）。

---

## 二、gRPC 服务面

- 监听：命名管道（Windows），实现 `internal/entry/grpc/listener_npipe_windows.go`（源码路径字符串 `0x1926118`），库 `github.com/Microsoft/go-winio@v0.6.2`；`OpenListener` `0x1409b2120`、`openNamedPipe` `0x1409b24c0`、`ParseAddress` `0x1409b1fc0`。也支持 TCP（`openTCP` `0x1409b23e0`），默认地址 `tcp://127.0.0.1:8081` 出现在字符串区（推断为诊断/回退监听；任务给的管道名 `\\.\pipe\teleagent-ais` 与之一致）。
- 服务注册：19 个 service 全部注册到同一 grpc.Server（`Register*ServiceServer` 函数 `0x14057fce0–0x140614500`）。proto 包 `ais.v1`。
- 凭据更新入口：`SystemService.UpdateCredentials`——身份信息为**运行时注入**（配合 `AIS_CREDENTIAL_STDIN`）。

### RPC 方法清单（确证，来自 `_XxxService_Method_Handler` 符号）

- **SessionService（41）**：ListBackgroundTerminals, TerminateBackgroundTerminal, CleanBackgroundTerminals, ListSessionPermissionRules, ClearSessionPermissionRules, EnsureOnboardingDemo, CreateSession, RenameSession, SetSessionPinned, ForkSession, ListSessions, GetAllWorkspaces, SetWorkspaceSchedulePinned, ListWorkspaceSessions, ListSessionsByTime, ListPinnedSessions, ListSessionChildren, GetSessionSnapshot, GetSessionInfoLite, GetUsageStatistics, ListMessages, GetSessionOverviewLists, ListMessageOutline, DeleteSession, BatchDeleteSessions, ArchiveSessions, UnarchiveSessions, **SendMessage**, EditUserMessage, GetMessageEdit, GetSessionEditHistory, CompactSession, CancelSessionCompaction, **CancelExecution**, ReplyInteraction, RejectInteraction, RevertMessage, ReportAssistantSafetyBlock, **WatchSession**, WatchSessionCatalog, SearchSessions
- **ProviderConfigService（18）**：GetGlobalConfigJson, PatchGlobalConfigJson, CreateProvider, ListProviders, GetProvider, UpdateProvider, UpsertModel, DeleteModel, SetProviderCredential, ClearProviderCredential, SetProviderEnabled, DeleteProvider, StartProviderOAuth, CompleteProviderOAuth, GetProviderCatalogStatus, RefreshProviderCatalog, TestProviderModel, ApplyPresetContextLength
- **SkillService（20）**、**MemoryService（14）**、**MessagingService（19）**、**WorkspaceService（18）**、**ScheduleService（13）**、**ConnectorService（12）**、**MemorySyncService（8）**、**McpConfigService（7）**、**HostControlService（6）**、**ExpertService（5）**、**MobileViewService（5）**、**SettingsService（5）**、**SkillEvolutionService（5）**、**SecurityCenterService（4）**、**UnionService（4）**、**MobileConnectionService（3）**、**SystemService（2: Health, UpdateCredentials）**（完整方法名见文末附录）

---

## 三、内部任务流

### 3.1 SendMessage 调用链（确证+推断混合，直接调用证据以地址标注）

```
grpc.Server（命名管道 \\.\pipe\teleagent-ais）
└─ sessionService.SendMessage            0x1409f8d80
   ├─ authorize                          0x1409fc500   （鉴权，boot peer / 本地开发对等认证）
   ├─ legacyQueryID                      0x1409f99a0
   └─ session.Actions.SendMessage        0x140759e80（publicSessionActions 包装）
      └─ execution.Store.Start           0x140826c80（domain/execution/default）
         ├─ saveLatestLocked             0x140822400  （持久化 SQLite）
         ├─ persistMutationLocked        0x1408227a0
         ├─ runtimeClientForExecutionLocked 0x140837360
         │   └─ runtime.CachingProvider.ClientFor 0x14067a440（按 provider/model 取/缓存 runtime 客户端）
         │       最终是 httpclient.Client（127.0.0.1:4397）
         └─ runtime.AgentRunner.Prompt   0x140676ee0 → promptRun 0x140677340
             └─ httpclient.Client.Prompt 0x140c195e0 → POST /session/{id}/prompt_async
```

错误路径：`failureFromRuntimeError` `0x140838800` → `failLocked` `0x1408381c0`（把 runtime 错误映射成执行失败态）。

**注意**：`publicSessionActions.SendMessage` 与 `Store.Start` 内部大量调用经 **interface 间接调用**（call rax），静态直接调用边稀疏；上述链条靠函数名证据 + 直接调用交叉确认，个别中间步骤（如 execution.Service 门面、stream.Registry 注册）为推断。

### 3.2 异步/同步边界（确证）

- **prompt_async 是 fire-and-forget**：HTTP 方法名即 `prompt_async`（字符串 `0x144a482`），`Client.Prompt` 发出 POST 后不等待推理完成。
- 推理结果**不是**经 SendMessage 的响应返回，而是经独立通道回流：`httpclient.(*Client).Subscribe` `0x140c20060` 对 `GET /global/event` 建立 **SSE 长连接**（`newSSEStream` `0x140c2dfa0`、`sseStream.Recv`），由 `internal/runtime/stream` 包的 `Registry`/`Worker`（`0x140c3d360` 起）消费并 `Mapper.Map`（`0x140c33c60`）成会话更新，再经 gRPC **WatchSession / WatchSessionCatalog** 流推给前端。
- `SendMessage` 的 gRPC 响应（`SendMessageResponse`）只含 `session_id / execution_id / user_message_id / snapshot_version / status / run_id`（proto getter 证据 `0x1405df460` 起）——即**受理回执**，推理产物走 Watch 流。
- 取消：`CancelExecution` RPC → `Store.Cancel` `0x1408294a0` → `httpclient.(*Client).Abort` `0x140c1ac60` → `POST /session/{id}/abort`。
- runtime 崩溃监护：`ObserveRuntimeExit` `0x140820f60`、`ExpireRuntimeExitInteractions` `0x140821980`（runtime 进程退出时清理悬挂交互）。

### 3.3 执行状态机（部分确证）

`execution.State` 带 `Valid`/`Terminal` 判定（`0x140680b80`、`0x140680ce0`）。字符串区可见的生命周期词：`dispatching`、`interrupted`、`final_reply`、`provisional`、`dead_letter`、`awaiting_input`（推断为状态/事件值）。精确枚举值未逐条核实（proto descriptor 压缩在二进制内，需解压原始 descriptor，列为不确定项）。

## 四、凭据与身份（确证，均为运行时注入）

主程序 `main.main`（`0x140fec6c0`）读取的环境变量（从反汇编字符串重建）：

| 变量 | 用途 |
|---|---|
| `AIS_GRPC_ADDR` | gRPC 监听地址（默认命名管道） |
| `AIS_NPIPE_SDDL` | 命名管道安全描述符 |
| `AIS_CREDENTIAL_STDIN` | 凭据经 **stdin 一次性递交**（与 boot handoff 互斥，见错误串 `credential stdin and one-shot boot handoff cannot share stdin`） |
| `AIS_AUTH_MODE` | 认证模式；存在 `boot peer auth enabled (launcher stdin handoff, UDS/Named Pipe only)` 与 `DEVELOPMENT ONLY: authentication bypass is enabled` 两种日志 |
| `AIS_USER_TOKEN` | 用户 token（云端身份） |
| `AIS_USER_ID` / `AIS_ACCOUNT_BASE_URL` / `AIS_ACCOUNT_ENABLED` | 账号云端身份与基址 |
| `AIS_PLATFORM_APP_VERSION` / `AIS_PLATFORM_OS_TYPE` / `AIS_PLATFORM_CHANNEL_ID` / `AIS_PLATFORM_RUNTIME_ENV` / `AIS_PLATFORM_DEVICE_ID` / `AIS_PLATFORM_DEPLOYMENT_ENV` | 平台/设备指纹字段 → 对应 `X-SuperAgent-Device-Id`、`X-App-Version` 等签名头 |
| `AIS_SERVER_URL` | 云服务基址 |
| **`AIS_RUNTIME_LOCAL_SESSION_KEY`** | **本地 runtime 签名密钥**；缺省值/回退即常量 `ais-local-session-key`（`main.main` 中两字符串相邻，xref 证实） |
| `SUPER_AGENT_LOCAL_SESSION_KEY` | 另一相关变量（super-agent-code 侧同名约定，推断为共享密钥传递名） |
| `AIS_RUNTIME_BASE_URL` / `AIS_RUNTIME_DB_PATH` / `AIS_RUNTIME_INSTANCE_ID` / `AIS_RUNTIME_PROVIDER_ID` / `AIS_RUNTIME_DEFAULT_MODEL` / `AIS_RUNTIME_AGENT` / `AIS_RUNTIME_WORKDIR` / `AIS_RUNTIME_BINARY` / `AIS_RUNTIME_MANAGE_PROCESS` | 本地 runtime 连接与进程托管 |
| `AIS_UNION_ENDPOINT` / `AIS_UNION_AUTHORIZATION` | 联邦（union）实例管理 |
| `AIS_MEMORY_*` / `AIS_SKILL_*` / `AIS_EXPERT_*` / `AIS_MESSAGING_*` / `AIS_SCHEDULER_*` / `AIS_SAFETY_*` | 各子系统配置 |

凭据通道：`internal/entry/credentials.(*Channel)`（`ReadInitial` `0x14079b320`、`Run` `0x14079b5e0`）持续接收凭据更新；`SystemService.UpdateCredentials` RPC 是运行中更新入口；`userauthstate.Store`（`0x14063f7e0` 起）保存当前用户身份；`action/system.(*CredentialRefreshAction).UpdateUserCredential` `0x140798780`、`ReinstallRuntimeAuthState` `0x140798b80` 负责把新凭据下发到 runtime（对应 `POST /global/env/refresh`）。

出站头里的身份字段（均来自上述注入，不硬编码）：`X-SuperAgent-Install-Id`、`X-SuperAgent-Device-Id`、`X-Token`、`X-App-Version`。另有 `x-superagent-forward` 前缀的转发头（`requestmeta.Parse` `0x1407d3020` 解析，`ForwardHeaders.Apply` `0x1407d3ae0` 透传）——**入站 gRPC 调用方（前端桌面端）可以把云端身份头经 gRPC metadata 转发给 AIS，AIS 原样加进出站 HTTP**。

## 五、其他出站路径（重要补充）

除两大主通道外，字符串与函数证据显示还有：

1. **视频下载/交付**：`videodelivery.Downloader.Download` `0x140f79320`（按签名 URL 下载成品视频，`checkSignedURLExpiry` `0x140f7e800`），另有 `publicIP` `0x140f791c0`（推断向外部服务查询公网 IP）。
2. **Memory sync**：`AIS_MEMORY_SYNC_BASE_URL` 驱动的云端记忆同步（`/api/v1/user-snapshot`、watermark-metadata 等字符串）。
3. **SkillHub / ExpertHub**：`AIS_SKILL_HUB_URL` / `AIS_EXPERT_HUB_URL`（`/api/v1/skill/detail`、`/api/v1/expert/package`）。
4. **Union 联邦**：`AIS_UNION_ENDPOINT`（`/api/v1/union/instances/list|create` 走 grpc-gateway 风格路径）。
5. **activity refresh / analytics**：`AIS_ACTIVITY_REFRESH_ENABLED`、`productAnalyticsForwarder` `0x140f99640`。
6. **messaging/tannector**：IM 连接器出站（`x-superagent/hooks/call` 由 `entry/mcp.(*Server).registerHooks` `0x140db2140` 引用——这是 **AIS 自身 MCP 服务**暴露给 agent 的 hook 回调路径，方向是 AIS→runtime hooks，需注意区分）。

**关键结论：除 `signServiceRequest`（仅 videogateway 使用）外，确证存在第二条独立签名体系（`prepareRequest` 的 x-sa-* + base64 HMAC）覆盖全部本地 runtime 流量；而视频/记忆/技能等云端流量是否复用 `X-SuperAgent-*` 签名由各子系统自身实现，未逐一确证。**

## 六、不确定项分级

**确证（反汇编/字符串 xref 直接证据）**：
- 两套签名头**各自唯一归属**：全二进制 xref 扫描证实 `x-sa-sign-version` 只被 `prepareRequest` 引用，`X-SuperAgent-Install-Id`/`X-SuperAgent-Sign-Version` 只被 `signServiceRequest` 引用——**本地 runtime 流量绝不带 `X-SuperAgent-*` 头，云端视频流量绝不带 `x-sa-*` 头**。
- 两体系均为 HMAC-SHA256（函数指针目标 `crypto/sha256.New` `0x14034ac80`，两处一致）；本地签名串段序 `local-v1\nMETHOD\npath\ntimestamp\nnonce` 逐指令核实；本地输出 base64、云端输出 hex。
- 本地端点表；gRPC 服务与方法清单；SSE 回流架构；环境变量注入清单。

**推断（合理但未逐指令核实）**：`superagent-auth-v1` 即 `X-SuperAgent-Sign-Version` 的值（字符串存在且被 signServiceRequest 引用）；`ais-local-session-key` 是缺省密钥而非派生名；`tcp://127.0.0.1:8081` 是诊断/回退监听；`signServiceRequest` 的两段式签名中第一段覆盖身份头、第二段含 sha256(body)+RequestURI（精确字段次序未逐条追）。

**未查清**：execution.State 精确枚举集合；本地签名串的 path 是否含 query string；云端 memory sync / skillhub / union 等子系统出站是否另有第三套签名（未见统一签名器引用它们，倾向**各自为政或不签名**——若「签名头校验失败」发生在这些路径，原因可能根本不是签名算法而是**根本没走签名器**）；`x-superagent-forward` 头的完整字段清单。

---

## 附录：全部 gRPC 方法清单

（按服务分组，来自 `_XxxService_Method_Handler` 符号）

- **ConnectorService(12)**: ListConnectors, ListMentionConnectors, GetConnector, StartAuthorize, SubmitCredential, SetConnectorEnabled, RevokeConnector, CreateCustomConnector, ListCustomConnectors, GetCustomConnector, UpdateCustomConnector, DeleteCustomConnector
- **ExpertService(5)**: ListExperts, InstallExpert, UninstallExpert, ListExpertSkills, PublishLocalExpert
- **HostControlService(6)**: GetHostSettings, SetHostPreventSleep, SetHostAutoLaunch, SetHostSandbox, SetHostSkillEvolution, OpenHostControlChannel
- **McpConfigService(7)**: ListMcpServers, GetMcpServer, UpsertMcpServer, DeleteMcpServer, SetMcpEnabled, AuthenticateMcpServer, ListMcpToolIds
- **MemoryService(14)**: GetLongTermMemory, UpdateLongTermMemory, ReadMemory, SearchMemory, RememberMemory, AppendDailyMemory, GetMemory, GetMemoryConfig, UpdateMemoryConfig, GetMemoryStatus, TriggerDailyLog, TriggerMemoryMerge, ClearMemory, ResetMemoryProgress
- **MemorySyncService(8)**: GetMemorySyncOverview, CheckMemoryLibraryName, CreateMemoryLibrary, RenameMemoryLibrary, DeleteMemoryLibrary, EnableMemorySync, DisableMemorySync, RetryMemorySync
- **MessagingService(19)**: ListQuantumTurnSecurity, ListBindings, WatchBindings, BeginChannelLogin, WatchChannelCommand, SetBindingCredential, ConnectBinding, DisconnectBinding, UpdateBindingSettings, ListDestinations, CreateProactiveDelivery, ListDeliveries, WatchDeliveries, RecheckDelivery, AbandonDelivery, ResendDelivery, DrainMessaging, UpdateBindingRoute, ResolveFixedSessionIntent
- **MobileConnectionService(3)**: GetMobileConnection, WatchMobileConnection, UnbindMobileConnection
- **MobileViewService(5)**: GetMobileSessionList, GetMobileSessionSnapshot, ListMobileSessionMessages, WatchMobileSession, WatchMobileCatalog
- **ProviderConfigService(18)**: GetGlobalConfigJson, PatchGlobalConfigJson, CreateProvider, ListProviders, GetProvider, UpdateProvider, UpsertModel, DeleteModel, SetProviderCredential, ClearProviderCredential, SetProviderEnabled, DeleteProvider, StartProviderOAuth, CompleteProviderOAuth, GetProviderCatalogStatus, RefreshProviderCatalog, TestProviderModel, ApplyPresetContextLength
- **ScheduleService(13)**: CreateSchedule, GetSchedule, ListSchedules, UpdateSchedule, DeleteSchedule, EnableSchedule, DisableSchedule, TriggerSchedule, ListScheduleRuns, ListMissedRuns, HandleMissedRuns, WatchMissedRuns, UpdateScheduleRuntimeState
- **SecurityCenterService(4)**: ListSecurityEvents, GetSecurityEventStats, ExportSecurityEvents, SubmitSkillRiskDecision
- **SessionService(41)**: ListBackgroundTerminals, TerminateBackgroundTerminal, CleanBackgroundTerminals, ListSessionPermissionRules, ClearSessionPermissionRules, EnsureOnboardingDemo, CreateSession, RenameSession, SetSessionPinned, ForkSession, ListSessions, GetAllWorkspaces, SetWorkspaceSchedulePinned, ListWorkspaceSessions, ListSessionsByTime, ListPinnedSessions, ListSessionChildren, GetSessionSnapshot, GetSessionInfoLite, GetUsageStatistics, ListMessages, GetSessionOverviewLists, ListMessageOutline, DeleteSession, BatchDeleteSessions, ArchiveSessions, UnarchiveSessions, SendMessage, EditUserMessage, GetMessageEdit, GetSessionEditHistory, CompactSession, CancelSessionCompaction, CancelExecution, ReplyInteraction, RejectInteraction, RevertMessage, ReportAssistantSafetyBlock, WatchSession, WatchSessionCatalog, SearchSessions
- **SettingsService(5)**: ListDevicePermissionRules, DeleteDevicePermissionRule, GetLocalSettings, UpdateLocalSettings, ImportPresetContextLength
- **SkillService(20)**: ListSkills, WatchSkills, GetSkill, ImportSkill, InstallSkillHubSkill, PrepareSkillSmartUpdate, UpdateSkill, ReviewSkill, SetSkillEnabled, DeleteSkill, ExportSkill, CheckSkillChanges, AcknowledgeSkillChanges, UpdateSkillMetadata, UpdateSkillFrontmatter, ValidateSkillForPublish, ListInstalledSkills, SearchSkills, InstallCatalogSkill, SetInstalledSkillEnabled
- **SkillEvolutionService(5)**: StartSkillReview, PromptSkillReview, GetSkillReview, AbortSkillReview, FinishSkillReview
- **SystemService(2)**: Health, UpdateCredentials
- **UnionService(4)**: ListInstances, CreateInstance, WakeInstance, StatusInstance
- **WorkspaceService(18)**: ResolveLocalWorkspace, ListRecentWorkspaces, GetWorkspace, CheckWorkspaceRoot, ListWorkspaceFiles, StatWorkspaceFile, ReadWorkspaceFile, SearchWorkspaceFiles, UploadWorkspaceFile, StartWorkspaceUpload, WriteWorkspaceUploadChunk, CompleteWorkspaceUpload, CancelWorkspaceUpload, CreateWorkspaceFolder, MoveWorkspaceFile, DuplicateWorkspaceFile, DeleteWorkspaceFile, SetUserLabel

> 注：`ais/private/video/v1` 另有 videoService（SubmitVideoTask/GenerateVideoTask/QueryVideoTask，`0x140a0f100` 起），是视频生成的私有 RPC 面。
