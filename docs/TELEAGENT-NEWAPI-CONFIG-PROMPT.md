# TeleAgent：`NewApi` provider 配置的实际来源

2026-12-12 · 接续 [TELEAGENT-LOCALAUTH-FINDINGS.md](TELEAGENT-LOCALAUTH-FINDINGS.md) 与 [TELEAGENT-LOCALAUTH-REVERSE.md](TELEAGENT-LOCALAUTH-REVERSE.md)

## 一、要回答的问题

上一份文档解决了**本地鉴权**（`x-sa-*` 四头 + HMAC 签名），现在卡在**云端推理**：用自建实例发消息返回 `401 Invalid API Key`，而真实客户端同一时刻工作正常。

需要确定的是：

1. `defaultProvider`（内含 `NewApi.options.baseURL` 与凭据）的**实际值从哪来**——云端接口、内置常量、还是别的通道？
2. `NewApi` 这个 provider **用哪种凭据**认证（Bearer？某个自定义头？JWT 里的 `attr` 字段？）
3. 如果来自云端下发，**是哪个接口**、请求带什么参数

## 二、已确认的事实

### 2.1 本地服务层已完全打通（可复现）

```text
target  = Path() + (QueryString 非空时追加 "?" + QueryString)
message = "local-v1\n" + ToUpper(method) + "\n" + target + "\n" + timestamp + "\n" + nonce
签名     = base64url(HMAC-SHA256(key = bytes(SUPER_AGENT_LOCAL_SESSION_KEY), message))
```

四个头 `x-sa-sign-version`（值 `local-v1`）/ `x-sa-timestamp`（毫秒）/ `x-sa-nonce` / `x-sa-signature`。

验收结果：`GET /session`、`GET /provider`、`POST /session` 全部 200；篡改签名、签名与路径不符、过期时间戳、重放 nonce 分别返回对应错误码。

### 2.2 发消息端点与模型解析

真实客户端日志（`super-agent-server-*.log`）：

```
POST /session/ses_d9b93c68.../prompt_async   → 204
resolveModel, return direct model: NewApi/chat-pro
[tool] truncate tool=exec_command outputLen=336
```

即：发消息走 `prompt_async`（异步，204），模型解析结果是 `NewApi/chat-pro`，且工具调用正常执行。

### 2.3 配置注入的确切结构（asar 明文，已提取）

前端启动器（`app.asar` 内 `ServerManagerMix`）把配置序列化后经 stdin 交给 Go 服务：

```js
const configContent = JSON.stringify({
  agent: agentConfigs,
  provider: {
    ...defaultProvider
  },
  // 无下发白名单时不下发该键，内核默认启用目录内全部 Provider（见 spawn-config.ts）。
  ...buildEnabledProvidersConfig(options.builtinProviderIds, this.builtinProviderIds),
  mcp: this.mcpConfig,
  command: {},
  keybinds: {},
  autoupdate: false,
  formatter: false,
  lsp: false,
  small_model: this.smallModelRef,
  permission: { ...GLOBAL_DISABLED_TOOLS_PERMISSION },
  compaction: { reserved: 32000 },
  watcher: { ignore: ['node_modules/**', 'dist/**', '.git/**'] },
  instructions: [ ... ],
})
TELEAGENT_CONFIG_CONTENT: configContent
```

构造函数里的赋值（全部是**接收方**）：

```ts
defaultProvider?: Record<'NewApi', any>;       // 默认provider from:DEFAULT_PROVIDER
toolsProvider?: Record<'NewApi' | 'SuperAgentAPI', any>;  // ToolsProvider from:TOOLS_PROVIDER
```

```ts
this.builtinProviderIds = options.builtinProviderIds ?? null
this.defaultProvider = options.defaultProvider!
this.smallModelRef = options.smallModelRef ?? 'NewApi/chat-lite'
this.extraProviderCatalog = options.extraProviderCatalog ?? {}
this.toolsProvider = options.toolsProvider!
```

### 2.4 头的落点与合并函数（asar 明文，已提取）

```js
/**
 * 把运行期算出的请求头并进 provider 配置。两个 provider 的 header 落点不同：
 * `defaultProvider` 在 `NewApi.options.headers`，`toolsProvider` 在 `NewApi.headers`。
 * 都返回浅拷贝，原对象保持不变。
 */
function mergeNewApiHeaders<T extends Record<'NewApi', any>>(provider: T, headers: Record<string, string>): T {
  if (Object.keys(headers).length === 0) return provider
  const newApi = provider.NewApi
  return {
    ...provider,
    NewApi: {
      ...newApi,
      options: {
        ...newApi?.options,
        headers: { ...newApi?.options?.headers, ...headers },
      },
    },
  }
}

function mergeToolsProviderHeaders<T extends Record<'NewApi', any>>(provider: T, headers: Record<string, string>): T {
  if (Object.keys(headers).length === 0) return provider
  const newApi = provider.NewApi
  return {
    ...provider,
    NewApi: {
      ...newApi,
      headers: { ...newApi?.headers, ...headers },
    },
  }
}
```

调用处：

```js
const runtimeEnvHeaders = await this.resolveRuntimeEnvHeadersFn().catch((error) => {
  this.log.warn('Failed to resolve runtime env headers; starting without them:', error)
  return {}
})
const defaultProvider = mergeNewApiHeaders(this.defaultProvider, runtimeEnvHeaders)
const toolsProvider = mergeToolsProviderHeaders(this.toolsProvider, runtimeEnvHeaders)
```

且默认实现是**空对象**：

```ts
resolveRuntimeEnvHeadersFn?: () => Promise<Record<string, string>>
// ...
this.resolveRuntimeEnvHeadersFn = options.resolveRuntimeEnvHeadersFn ?? (async () => ({}))
```

因此 `NewApi` 的凭据**不是**运行期头加进去的，而是内建在 `defaultProvider` 自身。

### 2.5 baseURL 的取值点

```ts
newApiBaseUrl: this.defaultProvider.NewApi.options.baseURL,
```

全 asar 只有这一处消费 `newApiBaseUrl`。

### 2.6 云端模型目录接口（可调，但内容不含 provider）

```
GET https://agent.teleai.com.cn/superCowork/sapi/api/v1/model-options?language=zh-CN
Headers: X-Token / X-SuperAgent-Device-Id / X-Timestamp(秒) / X-Nonce / X-App-Version / X-OS-Type / X-Channel-Id / X-Runtime-Env
→ 200，18284 字节
```

响应：

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "language": "zh-CN",
    "version": "7b80cf98e0454a89b438fe9a401744c6c329bd040ed3c613ba1875fc3f4ad39e",
    "models": [
      { "model": "chat-pro", "category": "preset", "display_name": "智能", "is_default": true,
        "icon": "data:image/png;base64,...", "tags": [], "options": {...},
        "context_limit": ..., "capabilities": {...}, "description": "...", "points_multiplier": 0.6 },
      { "model": "chat-flagship", ... },
      { "model": "chat-flash", ... },
      { "model": "xing4.1-preview", "category": "frontier", ... },
      { "model": "qwen4-max", ... },
      { "model": "kimi-k3.1-pro-a", ... }
    ]
  }
}
```

模型字段完整清单：`model` / `category` / `category_name` / `display_name` / `is_default` / `icon` / `tags` / `options` / `context_limit` / `capabilities` / `description` / `points_multiplier`。

**该响应中 `provider` / `baseURL` / `base_url` / `api_key` / `endpoint` / `upstream` / `NewApi` 关键词出现次数均为 0。**

### 2.7 本地凭据链（已打通）

- `Local State` 的 `os_crypt.encrypted_key`（DPAPI `CurrentUser`）→ AES-256 key
- `app-auth/token.json` 的 `encryptedToken` 是 Chrome `v10` 格式（`v10` + 12 字节 nonce + AES-GCM 密文 + 16 字节 tag），解出 646 字符 `tenant:JWT`
- JWT payload：`exp` 2026-12-19、`iat` 2026-12-12T05:20、`accountId/userId`（同一数值）、`tenant`（6 字符前缀，与 token 串前缀一致）、`attr`（144 字符）、`jti`、`abs`
- `encryptedMeta` 解出：`{token, tokenIssuedAt, tokenExpiresAt, absoluteExpiresAt: null, generation: 3}`
- `AppAuthState = { token, deviceId, installId }`，用 `sha256(SUPER_AGENT_LOCAL_SESSION_KEY)` + AES-256-GCM 加密后作为 `SUPER_AGENT_AUTH_STATE` 经 stdin 传入

服务端接受了这个 AUTH_STATE（`state payload is empty` 警告消失），本地鉴权正常，但发消息返回 `401 Invalid API Key`。

## 三、已排除的搜索（都在 `app.asar`，约 240 MB，明文可直接检索）

| 搜索 | 结果 |
| --- | --- |
| `NewApi` 出现次数 | 69 次，全部是类型声明、注释、接收方赋值、合并函数 |
| `NewApi: { ... }` 且附近含 `baseURL` 的对象构造点 | **0 处** |
| `baseURL:` 字面量赋值 | 只有 `'https://api.example.com'`（示例）与 4 处 `"undefined"` |
| `defaultProvider` 出现 10 处 | 全部是 `options.defaultProvider!` 这类**接收**写法 |
| `resolveRuntimeEnvHeadersFn:` | 只有类型声明，实现注入点不在本模块 |
| `TELEAGENT_CONFIG_CONTENT` 赋值 | 就是上面的 `configContent` |
| `TELEAGENT_CONFIG_FILE` | 映射自 `OPENCODE_CONFIG`，属 opencode 配置，与 provider 无关 |
| 云端 `/model-options` 响应 | 无 provider 字段 |
| 落盘的 `provider-catalog-mirror.json` | 只有两个 BYOK：`stepfun-step-plan`、`teleai` |
| 落盘的 `auth.json` | 只有 `stepfun-step-plan`、`teleai` 两个 provider 的 type/key |
| modellink 缓存 | 无 `NewApi` |

## 四、其余环境事实

- asar 内出现过的 `agent.teleai.com.cn` 完整 URL 只有两种：
  - `https://agent.teleai.com.cn/superCowork/sapi`（3 次）
  - `https://agent.teleai.com.cn/meter/teleagent-login/login`（2 次）
- 二进制里与 `NewApi` 相关的错误串：
  - `NewApi error (%d): %s`
  - `missing provider.NewApi.options.baseURL`
  - `text size bloat: product=%d original=%dmissing provider.NewApi.options.baseURLThe absolute path...`
- 二进制里 `provider.BuiltinCatalog`、`provider.Adapter.requestOptions`、`provider.ArkProvider` 等符号存在
- 前端 `TELEAGENT_*` 环境变量全量：`AIS_BINARY` / `CLIENT` / `COMPAT_RELAUNCH` / `CONFIG_CONTENT` / `CONFIG_DIR` / `CONFIG_FILE` / `CRASH_ACTION` / `DATA_DIR` / `DISABLE_AUTOUPDATE` / `DISABLE_CLAUDE_CODE` / `DISABLE_EXTERNAL_SKILLS` / `DISABLE_LSP_DOWNLOAD` / `DISABLE_PROJECT_CONFIG` / `FFMPEG_PATH` / `KEEP_WAYLAND` / `LAUNCHER_USED` / `MODELS_EXTRA_CONTENT` / `NODE_PATH` / `OZONE_REASON` / `PYTHON_PATH` / `SAFE_GRAPHICS` / `SERVER_PASSWORD` / `SERVER_USERNAME` / `SHELL_PATH_PERMISSION_MODE` / `TOOLS_PROVIDER_CONTENT` / `USE_XDG_PORTAL`

## 五、需要你输出

1. **`defaultProvider` 的实际值从哪来**：给出确定的来源（哪个模块 / 哪个接口 / 哪段常量），并说明如何在 asar 或运行时定位它。注意 asar 里这些标识符可能已被压缩改名，所以请给出**可检索的锚点**（字符串常量、结构特征、调用顺序），而不只是变量名。
2. **`NewApi` 的认证方式**：`options.headers` 里应该放什么。如果能从二进制里 `provider.NewApi` 的实现判断，请指出它在认证时读哪个头、期望什么格式。
3. **JWT 里的 `attr`（144 字符）是否是 `NewApi` 的凭据**，还是另有用途。
4. 如果 `defaultProvider` 由云端下发，**接口路径与请求参数**是什么（可对照 `/model-options` 的鉴权头形式）。
5. 顺带确认：`smallModelRef` 默认值 `NewApi/chat-lite` 是否意味着存在一个未在 `/model-options` 里出现的 `chat-lite` 模型。

## 六、约束

- 我可以对该二进制做**任意地址范围的静态反汇编**（Capstone 已就绪，哈希 `b87c02d96d0c3f3b2b9cceec13ba8aff7c085377c07450ab23ac592595ce646b`）
- 我可以对 asar 做**任意字符串/偏移检索**
- 我可以构造并运行自建实例（本地鉴权与 AUTH_STATE 均已可编程复现）
- 我**不会**对真实客户端进程做注入或调试器读写
- 我**可以**调用 `/model-options` 这类已确认可读的只读接口
