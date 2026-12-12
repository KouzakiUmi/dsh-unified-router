# TeleAgent（星辰超级智能体）3.2.0 客户端架构静态分析

> 分析对象：`C:\Program Files\TeleAgent\resources\app.asar`（251,921,315 字节，14,472 个文件）。
> 方法：**纯静态分析**（asar 解包 + TypeScript 源码阅读 + bytenode 字节码字符串提取 + 压缩 bundle 检索），未运行程序、未联网。
> 文档随分析进度增量更新；标注口径：【确证】=有源码/字节码直接证据，【推断】=由证据链推导，【未查清】=未能定位。

## 0. 应用总览

厂商：中国电信人工智能科技（北京）有限公司（`app-update.yml` 的 publisherName 与更新地址 `https://agent.teleai.com.cn/superCowork/sapi/downloads`）【确证】。

安装目录 `resources/` 下以 **tar.gz 形式随包携带全部运行时**，首次启动解包到设备级数据根（带 sha256 校验，`runtimes.version.json`）【确证】：

| 包 | 版本 | 内容 |
|---|---|---|
| `super-agent-code-win32-x64.tar.gz` | v3.2.0-release-20261204 | Go 内核（agent 引擎，opencode fork） |
| `teleagent-ais-win32-x64.tar.gz` | 0.0.0-release-v3-2-0-20261204 | AIS 编排服务（Go） |
| `sandbox-win32-x64.tar.gz` | dev-migration-level1 | 沙箱 helper |
| `python-win32-x64.tar.gz` | 3.12.13 | 内置 Python（`TELEAGENT_PYTHON_PATH`） |
| `node-win32-x64.tar.gz` | 24.18.0 | 内置 Node（`TELEAGENT_NODE_PATH`） |

随包资产：`resources/skills/`（25+ 内置技能：canvas-design、deep-research、docx/pptx/pdf、scheduler、teleagent-migration 等）、`resources/tools/`（内核工具脚本）、`resources/plugins/`（watermark-runner）、`resources/pets/`（桌宠 dapang/douzi/heini/tangyuan）、`resources/ripgrep/`（全平台 rg）、`elevate.exe`、`link-scan.ps1`。

`resources/tools/` 揭示了**工具桥**（tools-bridge）机制：内核侧工具脚本（`auth.ts`）向 `http://127.0.0.1:<port>/super-agent/tools-bridge` 发 POST（`Authorization: Bearer $SUPER_AGENT_TOOLS_BRIDGE_TOKEN`），端点 `/image-read`、`/baidu-search`、`/scheduler/create-task`——即沙箱内工具回调宿主执行敏感操作。`injected-config.ts` 说明内核工具读注入配置的通用协议：`TELEAGENT_*_CONTENT` 内联优先，`TELEAGENT_*_FILE` 文件路径兜底【确证】。

TeleAgent 桌面端是一个三层结构：

| 层 | 形态 | 角色 |
|---|---|---|
| Electron 主进程 | `dist-electron/main.jsc`（bytenode 字节码，经 `main-loader.cjs` 加载） | 拉起/管理所有子进程，持有登录态，构造配置 |
| Electron 渲染进程 | `dist/`（vite 打包产物，`dist/index.html` + `dist/assets/*.js`） | UI，经 preload 桥（`electronAPI`）调主进程 |
| super-agent-code | Go 二进制（外部文件，不在 asar 内），本地 HTTP 服务监听 `127.0.0.1` 随机端口 | Agent 引擎内核（会话/工具/模型调用） |
| ais | Go 二进制（外部文件），npipe gRPC 服务 | 会话、定时任务、记忆、技能、设置等编排服务 |

asar 内的 `node_modules` 同时包含面向两边的 SDK：
- `@teleai-agent/server-mix`：super-agent-code 的**拉起器与配置注入器**（TypeScript 源码完整保留，是本分析最重要的一手材料）。
- `@teleagent/ais-grpc-sdk` / `@teleagent/ais-connect-sdk`：ais 服务的 gRPC/Connect 客户端 stub（protobuf 生成物）。
- `@teleai-agent/cloud-sso`：天翼云桌面 SSO 登录适配（`TELEAI_TA_CLOUD=ctyun` 时启用）。
- `@teleai-agent/cloud-files`：云电脑文件系统路径工具（云桌面场景）。
- `@teleai-agent/im-adapter-core`：IM（钉钉/飞书/企业微信/微信/量子）桥接，另有 `dist-electron/im-adapter/entry.cjs`（7.7 MB 打包产物）。

## 1. 进程拓扑

### 1.1 启动链（谁拉起谁）

【确证，据 `@teleai-agent/server-mix/src/kernel.ts`】

1. Electron 主进程通过 `ServerManagerMix`（`server-mix`）拉起 super-agent-code：
   - `spawn(kernelBinaryPath, [], { cwd: startupDirectory, stdio: ['pipe','pipe','pipe','ipc'], windowsHide: true, detached: 非 win32 })`
   - `kernelBinaryPath` 由主进程传入（`options.kernelBinaryPath`，指向安装目录下的 Go 二进制，**不在 asar 内**）。
   - 启动目录（cwd）默认桌面路径（`desktopPath`），可由 `ServerOptions.directory` 覆盖；目录不可用时回落桌面，再回落 `process.cwd()`。
   - 拉起前先 `killExistingProcess(userDataPath)`：读 `<userData>/super-agent.pid`，用 `taskkill /T`（Windows）或负 PID 进程组（Unix）清掉上次残留的孤儿进程。
   - 就绪探测：轮询 `http://127.0.0.1:<port>/ready`（200ms 间隔，直跑内核 50s 上限、托管 AIS 内核 90s 上限）；若 stdout 里出现 `Starting server on port N` 且与期望值不同，自动切换探测端口。
   - `SERVER_PORT` 由主进程经环境变量传入；preload 中 `server:start` 的默认参数为 `{dataDir:"",port:0,nodeEnv:"development"}`，`port:0` 表示由主进程分配随机端口（**不是固定 4397**——4397 只在被占用或服务端固定时出现，端口分配的确切逻辑在字节码内，见 §6）。
2. ais 有两种存在方式：
   - **托管运行时**（`managedRuntime` 注入时）：ais 作为 super-agent-code 的托管内核/外壳，由 ServerManagerMix 通过 `managedRuntime.start({binaryPath, workDir, baseUrl, env})` 拉起——此时 `kernelBinaryPath` 指向 ais 侧二进制，ais 再内嵌或旁挂 agent 内核。注释原文：「托管内核（teleagent-ais）冷启动显著慢于直跑内核」。
   - **旁路 gRPC 服务**：Electron 主进程用 `@teleagent/ais-grpc-sdk` 的 `connectAISClient` 直接连 ais 的 npipe 端点（见 1.2），用于会话/设置/技能等编排 API。
   - `aisBinDir`（AIS CLI 二进制目录）会被前置进 super-agent-code 的 PATH，说明引擎内部需要能 shell 调起 `ais` CLI。
3. `disableSchedulerDaemon` 为 true 时（桌面端定时任务已迁移到 AIS），不再启动旧的 scheduler daemon，也不注入 `SCHEDULER_API_TOKEN`。

### 1.2 通信方式

| 链路 | 方式 | 证据 |
|---|---|---|
| 主进程 → super-agent-code（配置） | **stdin 单帧**：`[uint32 大端长度][UTF-8 JSON 环境变量映射]`，写完即 `stdin.end()`；上限 1 MiB | 【确证】`runtime-env.ts buildEnvPayload` + `kernel.ts`「Send the full environment through stdin」 |
| 主进程 → super-agent-code（运行时） | Node IPC 通道（stdio 第 4 位 `'ipc'`）：`kernelAuthIPCService.attachChild(child)`，用于内核向主进程回要鉴权材料 | 【确证】kernel.ts |
| super-agent-code 暴露 | 本地 HTTP：`http://127.0.0.1:<port>`，有 `/ready` 端点；可选 basic auth（`TELEAGENT_SERVER_USERNAME/PASSWORD`） | 【确证】 |
| 主/渲染进程 → ais | gRPC over **npipe**：`npipe://<name>` → `unix:////./pipe/<name>`；也支持 `tcp://127.0.0.1:` 与 `unix://`；npipe 有两种连接模式（`npipe-native` 自定义 resolver / `npipe-resolver`），互为主备 | 【确证】`ais-grpc-sdk/dist/client.js` |
| ais gRPC 服务面 | 8 个 service client：SecurityCenter / System / Schedule / MobileView / Session / Settings / MobileConnection / Connector | 【确证】`createClientAtTarget` |
| 渲染 ↔ 主进程 | Electron IPC，preload 用 `contextBridge` 暴露 `window.electronAPI`（另有 `__TELEAI_DEV_SEED__`） | 【确证】`dist-electron/preload.cjs` |
| super-agent-code stdout/stderr | 主进程转发到 `<localDataDir>/log/super-agent-runtime.log` 或日志子进程（`dist-electron/logging/worker.cjs`） | 【确证】 |

### 1.3 渲染端可用的 IPC 通道（preload 全量，按前缀分组）

【确证，提取自 `dist-electron/preload.cjs`】与配置/进程编排强相关的通道：

- `server:start` / `server:stop` / `server:status` / `server:update-builtin-provider-ids` / `server:restarting` / `server:restarted` / `server:runtimeReady` — 渲染端可触发内核启停，并**动态更新内置 provider 白名单**。
- `appAuth:getToken` / `setToken` / `commitRefreshedToken` / `renewToken` / `getDeviceId` / `hasPlatformLoginCookie` / `logout` + `onTokenRotated` 事件 — 登录态由主进程集中保管，渲染端只经手句柄。
- `persistStore:getItem/setItem/mergeItem/removeItem` — 通用持久化 KV。
- `provider:readStoredApiKey`（桥名 `providerCredential.read`）— 读取已存 provider API Key。
- `network:getConfig/setConfig`、`sandbox:getEnabled/setEnabledAndRestart`、`memory:*`、`skills:*`、`prompt:*`、`mobile:*`（手机桥）、`imService:*`、`cloud-platform:*`（云桌面）、`tianyi:*`（天翼云 SSO）、`owner*`（owner 激活/认领）、`updater:*`、`pet:*`（桌宠）、`screenshot:*`、`voiceInput:*` 等。

> 注：`channel:getRuntimeEnv`、`systemInfo:desktopRelayHostId` 与 kernel.ts 注释中的「云电脑标识 X-Runtime-Env」相呼应——`resolveRuntimeEnvHeadersFn` 计算出的请求头会并入 provider 配置下发。

## 2. 配置注入完整链路（super-agent-code 侧）

### 2.1 注入机制

【确证】全部配置经 **stdin 帧**一次性下发，子进程的 OS 环境块只保留最小系统变量（`buildMinimalSystemEnv()`：从 `process.env` 剥离所有敏感键及其旧名）。敏感键清单（`runtime-env.ts CURRENT_SECRET_ENV_KEYS`）：

```
TELEAGENT_SERVER_USERNAME / TELEAGENT_SERVER_PASSWORD / SUPER_AGENT_AUTH_STATE /
TELEAGENT_CONFIG_CONTENT / SUPER_AGENT_LOCAL_SESSION_KEY / OPENAI_API_KEY /
ANTHROPIC_API_KEY / ARK_API_KEY / SUPER_AGENT_TOOLS_BAIDU_SEARCH_AK/SK /
SUPER_AGENT_TOOLS_SECURITY_AK/SK / SUPER_AGENT_TOOLS_BRIDGE_TOKEN
```

旧名兼容：`OPENCODE_*` 前缀整体迁移到 `TELEAGENT_*`（`engine-env.ts`），特例 `OPENCODE_CONFIG→TELEAGENT_CONFIG_FILE`、`SUPER_AGENT_OPENCODE_USERNAME/PASSWORD→TELEAGENT_SERVER_USERNAME/PASSWORD`。这说明引擎内核前身是 **opencode** 的 fork。

### 2.2 stdin 帧里的完整环境变量集（kernel.ts mergedEnv，按构造顺序）

【确证】

| 变量 | 内容/来源 |
|---|---|
| `TELEAGENT_CONFIG_CONTENT` | **核心配置 JSON**，结构见 2.3 |
| `XDG_DATA_HOME` | `localDataDir`（**账号级**数据根，桌面端按账号分叉） |
| `XDG_CONFIG_HOME` | `crossPlatformConfigDir` |
| `SUPER_AGENT_APP_DATA_DIR` / `SUPER_AGENT_APP_CONFIG_DIR` | **设备级**数据/配置根（runtimes/、bin/、内置 skills/plugins），缺省 `~/.local/share/TeleAgent`、`~/.config/TeleAgent` |
| `XDG_CACHE_HOME` | 设备级缓存根（models.json、按需 provider/auth SDK、npm/pip 缓存），缺省 `~/.cache/TeleAgent` |
| `TELEAGENT_DATA_DIR` / `TELEAGENT_CONFIG_DIR` | 同上两个根，再传一份给沙箱内技能脚本用 |
| `USER_AGENT_CONFIG_PATH` | user agent 配置文件路径 |
| `TELEAGENT_MODELS_EXTRA_CONTENT` | `JSON.stringify(extraProviderCatalog)`（入参，见 §4） |
| `TELEAGENT_TOOLS_PROVIDER_CONTENT` | `JSON.stringify(toolsProvider)` |
| `SERVER_PORT` / `SUPER_AGENT_SERVER_URL` | 端口与期望 URL |
| `SUPER_AGENT_LOG_DIR` | `<localDataDir>/log` |
| `TELEAGENT_CLIENT` | 客户端类型（默认 `desktop`，引擎据此发 `X-TeleAI-Client-Type` 做 usage 归因） |
| `SUPER_AGENT_APP_VERSION` | 应用版本 |
| `SUPER_AGENT_SANDBOX_TOOL_POLICY_FILE` | 沙箱工具策略文件路径 |
| `SUPER_AGENT_INSTRUCTION_REVIEW_APP_ID` | `appAuthService.getState().deviceId`（缺省回落 MAC 地址） |
| `SUPER_AGENT_LOCAL_SESSION_KEY` | 本地会话密钥（`localAuthService.ensureSession()`），同时是 auth state 加密密钥的源 |
| `SUPER_AGENT_TOOLS_SECURITY_AK/SK`、`SUPER_AGENT_TOOLS_BAIDU_SEARCH_AK/SK` | 工具服务凭据（入参 `resolveSuperAgentToolsAuth`） |
| `TELEAI_MEMORY_ROOT` / `XINGCHEN_MEMORY_DIR` | 记忆根目录 |
| `NPM_CONFIG_CACHE/PREFIX`、`PYTHONUSERBASE` | 设备级包缓存（有 packageCacheDir 时） |
| `TELEAGENT_DISABLE_CLAUDE_CODE=1`、`TELEAGENT_DISABLE_AUTOUPDATE=1`、`TELEAGENT_DISABLE_LSP_DOWNLOAD=1`、`TELEAGENT_DISABLE_PROJECT_CONFIG=true`、`SUPER_AGENT_IGNORE_DOT_GIT=1`、`TELEAGENT_DISABLE_EXTERNAL_SKILLS=true` | 行为开关 |
| `TELEAGENT_SHELL_PATH_PERMISSION_MODE` | 默认 `all` |
| `TELEAGENT_SERVER_USERNAME/PASSWORD` | basic auth（渲染端经 `server:start` 传入） |
| `SUPER_AGENT_AUTH_STATE` | **加密的登录态**（见 §3.2），仅当 `authState.token` 非空时注入 |
| `SCHEDULER_API_TOKEN` | 仅未禁用 scheduler daemon 时 |
| HTTP(S)_PROXY/NO_PROXY | 系统代理，回环强制直连 |
| 沙箱运行时 env | `SANDBOX_RUNTIME_ENV`（helper 模式），Windows 上失败时写 `executionMode=required`+`runtimeState=unavailable` |
| `TELEAGENT_PYTHON_PATH` / `TELEAGENT_NODE_PATH` | 内置解释器路径 |
| PATH 前置 | aisBinDir → schedulerBinDir → ripgrep 目录 → node 命令目录 → python 命令目录（pip 的 Scripts/ 在前） |
| PIP_INDEX_URL 等 | 清华 pypi 镜像、npmmirror registry（宿主未设时） |
| `additionalEnv` | 调用方追加（stdin-only，不进 OS 环境块） |

### 2.3 `TELEAGENT_CONFIG_CONTENT` 的结构与逐项来源

【确证】`kernel.ts` 的 `configContent`：

```jsonc
{
  "agent": {…},              // generateAgentConfigsFn(windowsPowerShellRuntime) — 主进程注入的函数
  "provider": { …defaultProvider },   // ★ 核心缺口：options.defaultProvider，由主进程构造（见 2.4）
  "enabled_providers": […],  // 仅当拿到白名单时才有此键；语义见下
  "mcp": {…},                // options.mcpConfig
  "command": {}, "keybinds": {},
  "autoupdate": false, "formatter": false, "lsp": false,
  "small_model": smallModelRef,   // 缺省 'NewApi/chat-lite'
  "permission": { coze_search/arxiv_search/websearch/codesearch/baidu_search/image_read: 'deny' },
  "compaction": { "reserved": 32000 },
  "watcher": { "ignore": ["node_modules/**","dist/**",".git/**"] },
  "instructions": [memoryPathsFile, memoryFile, userFile, latestDailyMemoryFile]
}
```

`enabled_providers` 语义（`spawn-config.ts`，3.2.0 内核实测）：设置后 `/provider` 只返回名单内目录项；**已写进 `provider.<id>` 的条目仍保留**；未设置/空数组 = 不限制。所以白名单是「目录过滤」而不是「禁用」。

### 2.4 defaultProvider / builtinProviderIds / smallModelRef 的来源

- `smallModelRef`：【确证】格式为全限定模型引用 `<ProviderId>/<modelId>`，缺省 `NewApi/chat-lite`。注释：「客户端负责传入内部系统模型常量（Unit 2）」——即主进程（字节码）传入一个具体的内部小模型 ID。
- `defaultProvider`：【确证】形状为 `Record<'NewApi', any>`，即只有一个键 `NewApi`；已知字段（kernel.ts 引用点）：
  - `defaultProvider.NewApi.options.baseURL` —— 模型 relay 的 base URL
  - `defaultProvider.NewApi.options.headers` —— 运行时请求头并入处（云桌面 `X-Runtime-Env` 等）
  - 启动时经 `mergeNewApiHeaders` 浅拷贝合并后写入 config。
  - 其**构造方在 Electron 主进程字节码（main.jsc）中**。字节码字符串分析的结论见 2.5。
- `builtinProviderIds`：【确证】注释「服务端下发白名单」——即来自云端配置；且 preload 暴露 `server:update-builtin-provider-ids` 通道，渲染端可在运行时更新它（`ServerOptions.builtinProviderIds` 覆盖构造时值）。
- `toolsProvider`：`Record<'NewApi'|'SuperAgentAPI', any>`，含 `NewApi.baseURL`、`NewApi.headers`（注意：与 defaultProvider 不同，headers 直接在 NewApi 上而非 options 下）与 `SuperAgentAPI.baseURL`。经 `TELEAGENT_TOOLS_PROVIDER_CONTENT` 下发。
- `extraProviderCatalog`：经 `TELEAGENT_MODELS_EXTRA_CONTENT` 下发（见 §4）。

### 2.5 defaultProvider 的真实构造来源（核心问题）

**结论：defaultProvider 是主进程字节码内的内置构造 + 用户 token 鉴权 + 可选 URL 覆盖的组合，不是纯云端下发。** 证据链：

【确证 — 字节码字符串簇，main.jsc 偏移 `0x9a0841`–`0x9a0d0d`】以下字符串在字节流中紧邻出现，构成内置 provider 种子定义区：

```
X-Route-Target / ops-gateway / tianyi-token-plan
@ai-sdk/openai-compatible
https://wishub-x6.ctyun.cn/v1          ← 天翼星辰大模型平台 endpoint（OpenAI 兼容）
5df2c9ff4ad347cb95ea42ad6e9e1729      ← 32hex，疑为 appid/模型路由标识
GLM-5 / release_date / interleaved / reasoning_content / extra_body
24625803b01f4f90b72abbe9d9cdf5cc      ← 第二个 32hex
DeepSeek-V3.2
new-api
sk-qvp4m6h…（已脱敏，22 字符）               ← 内置硬编码的 sk- 前缀 API Key（不完整/被截断形态）
useSuperAgentAuth
chunkTimeout / network-proxy / networkConfig
ENC:                                  ← 「ENC:」前缀的加密值标记
```

【确证】字节码偏移 `0x533a29`–`0x533a63` 紧邻出现：

```
TELE-AGENT-AKID…（已脱敏，29 字符）       ← 内置 AKID（AccessKey ID 形态）
https://agent.teleai.com.cn/superCowork/sapi   ← 云端 API 基座
/cowork/auth/token-refresh
/cowork/logout
owner-scope-ready.json / OwnerContext / DEFAULT_TENANT_ID
```

【确证】main.jsc 中另有 `user-agent-config.json` 的可选覆盖字段：`llmBaseUrl`、`apiBaseUrl`、`superAgentToolsSecurityAk/Sk`、`superAgentToolsBaiduSearchAk/Sk`、`llmPerformance`、`wecomSdkDebug`——即**本地配置文件可以覆盖 relay base URL**，供调试/私有化。

【确证 — 渲染端印证】渲染 bundle（`dist/assets/main-*.js`）中：
- 内核只有**一个主 provider：`NewApi`**（常量 `J0="NewApi"`）；全部模型目录经 `providerConfig.patchGlobalConfigJson` 写入 `{"provider":{"NewApi":{"models":…,"blacklist":…}}}`。
- 另有特殊 provider id `ct-xinghai`（电信星海），内置常量 `OG={options:{baseURL:"https://chinatelecom.cn/xinghai/v1/deepseek/completions",authType:"bearer"}}`，sdk 标识 `@ai-sdk/openai-compatible`；`minimax-coding-plan` 与 `ct-xinghai` 同属一个特殊集合 `BG`。
- 主进程日志字符串「Spawn NewApi models with system seeds only (catalog applied via interface update)」与「Provider mirror migration」表明：**启动时先用内置种子模型拉起 NewApi，云端目录随后经接口补丁应用**。

【推断 — 组装后的 defaultProvider 形状】

```jsonc
{
  "NewApi": {
    "options": {
      "baseURL": "<relay 地址>",       // 主 API 基座派生；可被 user-agent-config.json 的 llmBaseUrl/apiBaseUrl 覆盖
      "headers": { /* 运行时并入 X-Runtime-Env 等 */ }
    },
    // 鉴权：useSuperAgentAuth 标记（用登录 token/内置 AKID+SK 凭据对），
    //       硬编码种子 sk-qvp4m6h… / TELE-AGENT-AKID… + ENC: 前缀的加密材料
    "models": { "chat-nano": …, "chat-lite": …, "tele-safety-answer": … },  // 系统种子
  }
}
```

【推断】鉴权模型：`useSuperAgentAuth` 意味着内核请求 relay 时**不直接放用户 token，而是由内核/桥用 super-agent 凭据体系签名**——字节码中 `SUPER_AGENT_AUTH_STATE`（加密的用户登录态）注入内核，内核再用它向 `agent.teleai.com.cn/superCowork/sapi` 体系换取出站凭据。内置 `TELE-AGENT-AKID…` + `sk-…` 种子更像是**未登录/兜底态**的受限凭据或 relay 的服务端识别凭据。

【未查清】`ENC:` 前缀值的加解密算法与密钥位置（疑为主进程 safeStorage 或对称密钥硬编码）；`sk-qvp4m6h…（已脱敏，22 字符）` 是否为完整 key（字节码字符串可能被 V8 拆成多段）；NewApi baseURL 的精确路径（`/superCowork/sapi` 之下是否还有 `/llm` 等子路径）——字节码中未出现完整拼接结果，可能在运行时由 `host + path` 拼成。可检索锚点：`X-Route-Target`、`useSuperAgentAuth`、`networkConfig`、`ENC:`。

【确证 — provider-mirror 机制】字节码同区（`0x37d6xx` 起）还存在一套 **provider 镜像迁移**：`Provider mirror migration` / `Provider mirror migration failed; existing account data preserved` / `Invalid provider mirror schema` / `.provider-mirror-migration` / `provider-catalog-mirror.json`。推断其职责：把云端下发的 provider 目录镜像到账号数据根（`provider-catalog-mirror.json`），跨版本迁移失败时保留旧账号数据。这解释了「Spawn NewApi models with system seeds only (catalog applied via interface update)」的完整语义：**冷启动只有 3 个种子模型可用，真正的目录由 mirror/接口更新后补**。

## 3. 凭据链路

### 3.1 AppAuthState 结构与传递

【确证】`server-mix/src/types/app-auth.ts`：

```ts
type AppAuthState = { token: string; deviceId: string; installId: string }
```

传递方式（kernel.ts）：若 `authState.token` 非空，用 `SUPER_AGENT_LOCAL_SESSION_KEY` 派生密钥加密后经 `SUPER_AGENT_AUTH_STATE` 环境变量（stdin 帧）注入；Go 后端用同一把 session key 解密。注释说明这「镜像了之前经 Node IPC 发送的载荷」——即旧版走 IPC，现版走 stdin env。

加密格式（`ipc-auth.ts`）【确证】：

```
key  = sha256(sessionKey)            # 32 字节
iv   = randomBytes(12)               # 每次随机
ciphertext = aes-256-gcm(key, iv).encrypt(JSON.stringify(state))
输出: { version: 'v1', iv: base64url, tag: base64url, ciphertext: base64url }
```

即 AES-256-GCM + 随机 IV，密钥派生无 salt 直接 sha256。该加密**只用于进程间传递**，不是磁盘加密。

### 3.2 登录态的存储与管理（主进程侧）

【确证，preload 通道面】主进程集中管理 token，渲染端 API：
`getToken / setToken / commitRefreshedToken / renewToken / getDeviceId / hasPlatformLoginCookie / logout`，另有 `onTokenRotated`（`appAuth:tokenRotated`）推送事件，以及 sendSync 型通道 `appAuth:bootstrapTokenSync / ackForceReloginSync / consumeForceReloginSync`。

【确证 — 字节码】token 轮换协议的日志字符串：

- `Refusing a bootstrap token that main already rotated away` —— 渲染进程启动时经 `bootstrapTokenSync` 拿 token，主进程已轮换则拒绝旧票
- `Bootstrap token from partition storage does not match the owner credential; keeping the credential` —— token 镜像在 **owner partition 存储**（每用户独立的 Electron partition）
- `Main-process token differs from the verified token; adopting the verified one` —— 双向校验，新票优先
- `Refusing to persist an empty token or an empty owner dir` —— 持久化校验

【确证 — 磁盘存储】owner token 写入 **owner 目录下的 `auth.json`**（键 `encryptedToken`/`encryptedMeta`），用 Electron `safeStorage`（Windows 即 DPAPI）`encryptString/decryptString` 加密；safeStorage 不可用时状态 `encryption_unavailable`，告警原文 `Owner token is obfuscated, not encrypted at rest`——即**不可用时退化为混淆存储而非拒绝**（另有 `safeStorage encryption is unavailable; cannot persist the owner token` 的严格路径用于初始持久化，两处的宽严取向不完全一致，属实现现实）。

【确证 — 渲染端印证】zustand persist 键 `opencowork-auth`（version 1）只持久化 `{kmsNextRefreshAt, user, lastAutoLoginDate}`——**token/tokenExpiresAt 渲染端不落盘**（migrate 显式 delete）；rehydrate 时经 `appAuth.getToken()` 从主进程取回。遗留命名 `opencowork-*`（auth/session/ui/skin）与 agent 名 `opencowork-default` 表明前端源自 opencode/opencowork 系。

【确证 — 云端接口】token 刷新 `POST {base}/cowork/auth/token-refresh`（返回 `accessToken`/`expiresIn`），登出 `/cowork/logout`，用户信息 `/cowork/user_info`，base = `https://agent.teleai.com.cn/superCowork/sapi`。刷新结果分类：`succeeded→adoptRotatedToken`、`retryable→保留会话`、终态失败→`expireSession`（session_expired/session_absolute_expired）、`unsupported→回落 fetchUser 重验`。登录页 `https://agent.teleai.com.cn/meter/teleagent-login/login`。`hasPlatformLoginCookie` 校验域名 `teleai.com.cn`/`teleagi.cn`。

【确证 — owner 模型】`owner-scope-ready.json`、`OwnerContext`、`DEFAULT_TENANT_ID`、`buildOwnerDir`、`activateOwnerOffline/activateVerifiedOwner`、`commitPendingOwnerTransition`、`deactivateOwnerRuntime`：**每个登录用户有独立的 owner 目录与运行时**（与 `localDataDir` 账号级设计呼应），切换账号经 `owner:relaunch` 重启。owner 认领有完整的 journal/回滚文件：`.claim-conflict`、`.claim-rollback-`、`owner-claim-journal.json`。强制重登：`forceRelogin` 挂起态 + install receipt（`Keep force-relogin pending: owner credentials were not fully invalidated` / `install receipt not persisted`）。

### 3.3 deviceId / installId 与 AIS 启动握手

【确证 — 字节码】主进程拉起 AIS 时写入 pipe 信封（`Writing AIS boot handoff envelope`），JSON 键：

```
boot_token/bootToken · user_token/userToken · runtime_session_key/runtimeSessionKey ·
user_token_revision · device_id · installId/install_id ·
mobile_relay{native_enabled, relay_url, host_id, encrypted_account_id} ·
is_web · runtime_launch{binary_path, work_dir}
```

端点必须是本地 pipe，错误码族 `AIS_BOOT_HANDOFF_INVALID_*`。**这就是 deviceId / installId 传给 AIS 的通道**——与 super-agent-code 的 `SUPER_AGENT_AUTH_STATE` 是两套并行注入。

- `SUPER_AGENT_INSTRUCTION_REVIEW_APP_ID` 用 `deviceId`，缺省回落 MAC 地址【确证】。
- `appAuth:getDeviceId` / `systemInfo:deviceUUID`（UUID 格式，有 all-zero/all-f 校验）；`AIS_PLATFORM_DEVICE_ID` 与出站头 `x-superagent-device-id`【确证】。
- `deviceIdDigest`（字节码 `0x3be6a7`）——对外/日志用摘要而非原值【推断：脱敏】。
- 生成算法【未查清】：字节码未见生成点结构；`installId` 推断为首次安装生成的持久标识，存于设备级数据根。

### 3.4 其他凭据

- `provider:readStoredApiKey`：主进程保管的按 provider 的 API Key 存储（桥名 `providerCredential.read`）。
- 天翼云 SSO（`cloud-sso`）：`TELEAI_TA_CLOUD=ctyun` 时启用，两种模式 `kms`（`TELEAI_TA_KMS_ENDPOINTS` 分号分隔）与 `ctyun-agent`（`TELEAI_TA_CTYUN_AGENT_ISSUE/LOGIN`），认证成功后按 `retryAfter` 周期续期，产出 `SSOData{uid, retryAfter, baggage}`。
- `owner:*` / `ownerClaim:*` 通道组：设备 owner 激活与认领流程（离线激活 `activateOffline` 存在）。

## 4. 模型目录同步

### 4.1 已确证的机制零件

- `TELEAGENT_MODELS_EXTRA_CONTENT` = `JSON.stringify(extraProviderCatalog)` —— 主进程把「额外 provider 目录」注入内核【确证】。
- 内核缓存根（`XDG_CACHE_HOME` 设备级）存放 `models.json` 与按需安装的 provider/auth SDK（`node_modules/`、`bun.lock`）【确证，kernel.ts 注释】。
- `server:update-builtin-provider-ids` 允许运行时更新启用白名单【确证】。
- `enabled_providers` 白名单语义见 2.3【确证】。

### 4.2 云端接口与渲染端归一化（modelCatalogReconcile 全链路）

【确证 — 渲染 bundle `dist/assets/main-*.js`】

**拉取**：常量 `pt.MODEL_OPTIONS = "/api/v1/model-options"`，基座硬编码 `Ys = "https://agent.teleai.com.cn/superCowork/sapi"`，完整 URL：

```
https://agent.teleai.com.cn/superCowork/sapi/api/v1/model-options?language=zh-CN
```

语言映射 zh→zh-CN / en→en-US；按语言做 in-flight 去重缓存；经统一 HTTP 封装（带超时与错误 toast 抑制）。

**返回结构**：

```jsonc
{
  "version": "…",
  "groups": [{
    "key": "…", "title": "…",
    "kind": "preset|…",            // → 归一化为 category
    "models": [{
      "modelID": "…", "displayName": "…", "description": "…", "order": 0,
      "isDefault": false,
      "behavior": { "toolCall": … },
      "capabilities": { "input": …, "output": … },
      "limits": { "context": …, "output": …, "input": … },
      "creditMultiplier": …        // 倍率，仅展示信息
    }]
  }]
}
```

**归一化与回写（`modelCatalogReconcile`，日志标签原文）**：

1. 内置种子 `Xl = ["chat-nano","chat-lite","tele-safety-answer"]`，兜底表 `b8` 含显示名（chat-nano「轻速」、chat-lite「轻量」）与 `limit:{context:1e5, output:16384}`、`options:{tool_stream:true}`。
2. 合并顺序：**先写种子、再铺云端目录**；云端目录里与种子同名的 modelID 判冲突丢弃（`droppedConflictModelIDs`）；缺种子则整轮放弃（"skipped-missing-seed"）。
3. preset 组应用 `presetContextLength` 覆盖 context/input。
4. 护栏：白名单违规（violations）或 JSON 超 **900KB** 硬上限则拒绝 PATCH（"blocked-violation"）。
5. **回写目标**：经 Connect RPC `providerConfig.patchGlobalConfigJson` 写 `{"provider":{"NewApi":{"models":…,"blacklist":…}}}`——**所有模型塞进内核 NewApi 一个 provider 的全局配置**；blacklist 由 `readRegistry` 读回 `getGlobalConfigJson` 与下一轮模型集 diff 维护（`Eee({currentBlacklist, registeredModelIDs, nextModelIDs})`）。
6. 版本控制：比较 `catalog.version` vs `effectiveVersion`；成功后 `refresh`+`verify`（核验内核注册表真有目录模型才推进 effectiveVersion）；失败 60s 退避，遥测事件 `model_catalog_reconcile_failed`。
7. 目录 zustand store（persist 键 `"model-catalog"`）：`fetch(lang)` 拉远端，同版本缓存短路。

**provider 白名单链路**：`Ix()` 拉 provider 列表 → `tee()` 同样经 `patchGlobalConfigJson` 写 `{enabled_providers:[…]}`，并同步主进程 `server:update-builtin-provider-ids`（`nee()`）——**白名单双通道下发：一条进内核配置（即时），一条进主进程（下次 spawn 时生效）**。

【确证 — 字节码补充】Go 内核侧支持 `TELEAGENT_MODELS_EXTRA_URLS` / `TELEAGENT_MODELS_EXTRA_PATH` / `TELEAGENT_DISABLE_MODELS_FETCH`；`models-update-state.json`；另有 `models.dev/api.json` 与 openrouter 兜底目录能力，但生产注入本地 catalog。AIS proto 侧 ProviderConfigService 方法集：`CreateProvider/ListProviders/GetProvider/UpdateProvider/DeleteProvider/UpsertModel/DeleteModel/SetProviderCredential/ClearProviderCredential/SetProviderEnabled/StartProviderOAuth/CompleteProviderOAuth/RefreshProviderCatalog/GetProviderCatalogStatus/TestProviderModel/ApplyPresetContextLength/GetGlobalConfigJson/PatchGlobalConfigJson`——**patchGlobalConfigJson 就是渲染端回写目录的 RPC**。

【推断】注意分工：`model-options`（云端）→ 渲染端归一化 → `PatchGlobalConfigJson`（**AIS gRPC**）→ 写进内核全局配置。而 `TELEAGENT_MODELS_EXTRA_CONTENT`（stdin）只是**启动时**的种子/额外目录。也就是说：**启动注入管种子，运行时目录归 AIS 的 provider_config 面管**，两条路在内核的 `provider.NewApi` 汇合。

## 5. AIS 与 super-agent-code 的配置分工

### 5.1 进程角色与通信面

【确证】两边都是 Go 二进制，由 Electron 主进程拉起，但**注入通道完全不同**：

| | super-agent-code（内核） | ais（编排服务） |
|---|---|---|
| 配置通道 | stdin 帧（uint32BE 长度 + JSON env 映射），一次性 | **boot handoff pipe 信封**（JSON：boot_token/user_token/runtime_session_key/user_token_revision/device_id/install_id/mobile_relay/runtime_launch）+ 自身 env |
| 身份材料 | `SUPER_AGENT_AUTH_STATE`（AES-256-GCM 加密）+ `SUPER_AGENT_LOCAL_SESSION_KEY` | `user_token` / `boot_token` 明文进 pipe（本机 pipe 传输，不落 OS env） |
| 服务面 | HTTP `http://127.0.0.1:<动态端口>`，`/ready`、`/api/v1`，可选 basic auth | gRPC over npipe（`npipe://<name>`，SDDL 可由 `AIS_NPIPE_SDDL` 控制） |
| 客户端 | 渲染端 Connect RPC 经主进程 `aisTransport` IPC 桥转发 | 主进程 grpc-js 直连：`ais.v1.{Session,ProviderConfig,McpConfig,Schedule,Memory,Expert,Connector,SecurityCenter,HostControl,MobileConnection,MobileView}Service` |
| 数据落点 | `opencode.db`（账号级 XDG_DATA_HOME） | `ais.db`（`AIS_DB_PATH`）/ `teleagent.db`（`AIS_RUNTIME_DB_PATH`） |

### 5.2 AIS 的环境变量集（与 super-agent-code 对照）

【确证 — 字节码】`AIS_GRPC_ADDR`、`AIS_TENANT_ID`、`AIS_USER_ID`、`AIS_DB_PATH`、`AIS_RUNTIME_DB_PATH`、`AIS_SCHEDULER_ENABLED`、`AIS_MEMORY_*`（`AIS_MEMORY_MODEL` 缺省 `NewApi/chat-lite`）、`AIS_PLATFORM_*`（含 `AIS_PLATFORM_DEVICE_ID`、`AIS_PLATFORM_CHANNEL_ID`）、`AIS_RUNTIME_*`、`AIS_USER_TOKEN`、`AIS_SERVER_URL`、`AIS_MESSAGING_*`（channels `weixin,wecom,feishu,quantum,dingtalk`）。

**差异结论**【推断，证据充分】：
- super-agent-code 拿的是**执行配置**（provider/mcp/permission/compaction/instructions + 工具凭据 + 加密登录态），它不需要知道租户与用户编排语义。
- ais 拿的是**编排身份**（tenant/user/device/boot token/channel/记忆模型），它再通过 gRPC/HTTP 驱动内核：`PatchGlobalConfigJson` 写 provider 目录、`RefreshProviderCatalog` 触发目录刷新等。
- 渲染端**不直接连内核**：Connect RPC 走主进程 `aisTransport` IPC 桥（`unary/streamStart/streamCancel/onStreamFrame`）。basic auth 对：用户名常量 `super-agent`，密码为 crypto 随机 12 字符（每实例生成）——推断主进程在 `server:start` 时生成/持有同一对并作为 `TELEAGENT_SERVER_USERNAME/PASSWORD` 注入。
- 托管模式下 ais 是 super-agent-code 的启动宿主（`managedRuntime.start` 收同一套 mergedEnv），ais 会经历**计划内配置重启**（stopping→starting→running），`isBusy()` 窗口内不就绪不算失败。

### 5.3 其他本地服务

- **IM 服务**：`http://127.0.0.1:17802`，头 `X-IM-Service-Auth`，authHeader 经 IPC `imService:authHeader` 获取【确证】。
- **tools-bridge**：内核内工具脚本回调 `http://127.0.0.1:<port>/super-agent/tools-bridge`（`/image-read`、`/baidu-search`、`/scheduler/create-task`），Bearer token = `SUPER_AGENT_TOOLS_BRIDGE_TOKEN`【确证】。
- **ToolsAuthBridge**（主进程侧）：`/chat/completions`、`/image-read`、`/baidu-search`、`/instruction-review`、`/remote-guard`——即主进程在内核 HTTP 服务上挂的桥接端点，instruction-review 走远端 `/superCowork/sapi/api/v1/security/instruction/review`【确证】。

## 6. 不确定项（确证 / 推断 / 未查清 终态表）

| 项 | 状态 | 说明 |
|---|---|---|
| defaultProvider 构造方 | **确证为主进程内置构造** | 字节码种子区证据 + 渲染端「system seeds」日志互证；非纯云端下发 |
| NewApi baseURL 精确值 | 推断 | 由 `https://agent.teleai.com.cn/superCowork/sapi` 派生，精确子路径未在字节码出现；可被 `user-agent-config.json` 的 `llmBaseUrl`/`apiBaseUrl` 覆盖 |
| NewApi 出站鉴权 | 推断（高置信） | `useSuperAgentAuth` 标记 + 内置 `TELE-AGENT-AKID…` / `sk-…` 种子凭据 + `SUPER_AGENT_AUTH_STATE` 用户态三件套；另有 `sk-uvptyXt…（已脱敏，22 字符）`（紧邻 ToolsAuthBridge 区，推断为 tools/兜底 key） |
| `ENC:` 加密材料算法 | 未查清 | 疑为硬编码对称密钥或 safeStorage 派生 |
| 登录态磁盘存储 | **确证** | owner 目录 `auth.json`（`encryptedToken`/`encryptedMeta`），safeStorage(DPAPI) 加密，不可用时退化混淆存储 |
| deviceId / installId 生成算法 | 未查清 | 传递链路确证（AIS boot handoff + env），生成点未定位 |
| SERVER_PORT | **确证为动态分配** | preload 默认 `port:0`；字节码无 `4397` 字面量；`waitForReadyByHttp` 还有实际端口回切逻辑。4397 应是某次观察到的实例值或文档约定值，不是硬编码 |
| model-options 链路 | **确证**（§4.2） | 云端拉取 → 渲染归一化 → PatchGlobalConfigJson → NewApi |
| 内核 relay 是否校验用户登录态 | 推断 | 渲染端 `useServer` 要求必须有 token 才启动内核（`server:start` 前检查），未登录不拉起 |
| `ct-xinghai` / `tianyi-token-plan` / `minimax-coding-plan` 的定位 | 推断 | 特殊渠道 provider（电信星海、天翼 token plan、minimax 套餐），与 NewApi 主 relay 并存于 `enabled_providers` 体系；`tianyi-token-plan` 带硬编码 wishub endpoint 与 key，属内置渠道 |
| 渲染端直连内核 | **确证为否定** | 全部经主进程 `aisTransport` 桥 + grpc 转发；4397 类端口对渲染端不可见 |
| web 版（非 Electron）登录态 | 确证但非本主题 | cookie `operationToken` + localStorage `sso_token/console_token` |

## 7. 关键证据索引（可复核锚点）

| 锚点 | 位置 | 指向 |
|---|---|---|
| `node_modules/@teleai-agent/server-mix/src/kernel.ts` | asar 内源码 | 配置注入全表、spawn、stdin 帧 |
| `runtime-env.ts` / `ipc-auth.ts` | 同上 | 敏感键清单、帧格式、AES-256-GCM |
| main.jsc `0x9a0841`–`0x9a0d0d` | 字节码字符串簇 | 内置 provider 种子（tianyi-token-plan、GLM-5、DeepSeek-V3.2、sk- key、useSuperAgentAuth、ENC:） |
| main.jsc `0x533a29`–`0x533c35` | 字节码字符串簇 | AKID、API 基座、token-refresh、OwnerContext、DEFAULT_TENANT_ID |
| main.jsc `0x2074fe`–`0x2077xx` | 字节码字符串簇 | AIS boot handoff 键（boot_token/user_token/device_id/install_id/mobile_relay） |
| main.jsc `0x59c2xx`–`0x59cd22` | 字节码字符串簇 | token 轮换校验、safeStorage 持久化 |
| main.jsc `0x37d717` 附近 | 字节码 | 「Spawn NewApi models with system seeds only」、「Provider mirror migration」、`provider-catalog-mirror.json`、`.provider-mirror-migration` |
| `dist/assets/main-*.js` | 渲染 bundle | `modelCatalogReconcile`、`J0="NewApi"`、`ct-xinghai`、basic auth `super-agent` + 随机 12 位 |
| `dist-electron/preload.cjs` | 明文 | 全部 IPC 通道面（§1.3） |
| Go 二进制 tar.gz 内字符串 | 安装目录 | `TELEAGENT_MODELS_EXTRA_URLS/PATH`、`AIS_*` env 全集、`models-update-state.json` |
