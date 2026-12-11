# TeleAgent：`NewApi` 配置注入不稳定与推理 401

2026-12-12 · 接续 [上一轮配置来源问题](TELEAGENT-NEWAPI-CONFIG-PROMPT.md) 与 [复核结论](TELEAGENT-NEWAPI-CONFIG-FINDINGS.md)

## 一、本轮进展摘要

上一轮卡在"不知道 `defaultProvider` 从哪来"。本轮从**主进程日志**和**字节码字符串**里补齐了大部分外围信息，但仍有一步没通：

1. 已拿到 `NewApi` 的**精确 baseURL**
2. 已确认认证头是 `Authorization: Bearer`
3. 已找到可用的 **token 刷新端点**
4. 用正确的 baseURL + Bearer 头后，错误从"回落到 Ollama"变成 `401 Invalid API Key`——**端点和头名都对了，凭据不对**
5. 但 `TELEAGENT_CONFIG_CONTENT` 的注入**不稳定**：同一份结构，有时生效、有时回落

## 二、新证据

### 2.1 精确的 relay URL（主进程日志，可复现）

`<dataDir>/logs/main-<date>-v-3.2.0.000.log` 里有：

```
[ServerManager] Effective model relay URLs: {
  newApiBaseUrl: 'https://agent.teleai.com.cn/superCowork/sapi/api/v1',
  toolsNewApiBaseUrl: 'https://agent.teleai.com.cn/superCowork/sapi/api/v1',
  superAgentApiBaseUrl: 'https://agent.teleai.com.cn'
}
```

注意结尾是 `/superCowork/sapi/api/v1`——之前一轮用的是 `/superCowork/sapi`（少了 `/api/v1`），这是全部回落到默认 provider 的直接原因。

同一段日志相邻处还有：

```
[AISProcessManager] Starting AIS process { endpoint: 'npipe://teleagent-ais', ... }
[AISProcessManager] Writing AIS boot handoff envelope { mobileRelay: true,
  hostId: '<uuid>', relayUrl: 'wss://agent.teleai.com.cn/superCowork/sapi/ws', bytes: 120469 }
```

即 AIS 走本地命名管道 gRPC，与模型 relay 是两条独立通道。

### 2.2 token 刷新端点（实测可用）

```http
POST https://agent.teleai.com.cn/superCowork/sapi/cowork/auth/token-refresh
Headers: X-Token / X-SuperAgent-Device-Id / X-Timestamp(秒) / X-Nonce /
         X-App-Version: 3.2.0 / X-OS-Type: 3 / X-Channel-Id: / X-Runtime-Env: desktop
Body: {}
```

返回：

```json
{ "code": 0, "message": "ok",
  "data": { "accessToken": "<tenant前缀>:<JWT>" } }
```

- 返回的 `accessToken` 长度 646，与新 JWT 一致
- 路径必须以 `/superCowork/sapi` 为前缀；去掉前缀的 `/cowork/auth/token-refresh` 会被 nginx 拒为 405

### 2.3 认证头

二进制字符串统计（`super-agent-code/bin/TeleAgent.exe`）：

| 字符串 | 次数 |
| --- | --- |
| `Authorization` | 119 |
| `Bearer ` | 2 |
| `api-key` | 1 |

配合 2.1 的 baseURL 使用 `Authorization: Bearer <accessToken>` 时，请求确实打到了 `/superCowork/sapi/api/v1/chat/completions` 并返回 `401 Invalid API Key`，**不再回落到本地 provider**。

### 2.4 字节码里挖到的其他常量

`app.asar` 内 `dist-electron/main.jsc`（12,117,704 字节，V8 字节码，字符串常量仍为明文）中：

- `defaultProvider` 出现 1 次（位于 `ServerManagerMixOptions` 的字段名列表中）
- `NewApi` 出现 5 次：`NewApi`+`headers`、`NewApi/`、`NewApi/chat-lite`、`Provider mirror migration`、`Effective model relay URLs` 附近
- `baseURL` 出现 0 次（值不在字节码里）
- 明文 JS 区（`dist/assets/main-*.js`）有 `J0="NewApi"`、`Ys="https://agent.teleai.com.cn/superCowork/sapi"` 以及内部模型定义：

```js
E3 = {
  "tele-safety-answer": {limit:{context:1e5, output:16384}, options:{tool_stream:true}},
  "chat-lite":  {name:"轻量", context:1e5, output:16384, options:{tool_stream:true}},
  "chat-pro":   {name:"旗舰", context:4e5, output:65536, options:{tool_stream:true}},
  "chat-flash": {name:"极速", context:4e5, output:65536, options:{tool_stream:true}},
}
```

注意这张本地表里 `chat-pro` 显示名是"旗舰"、`chat-flash` 是"极速"，而 `/model-options` 下发表里 `chat-pro` 是"智能"、`chat-flagship` 才是"旗舰"——**两套表并存且语义不同**。

### 2.5 其他内置凭据形态（未验证用途）

字节码区还出现过：一个 17 字符的 `sk-` 前缀内置 key、一个 `TELE-AGENT-AKID` + 16 字符 ID 的组合、一个 32 字符十六进制串（键名疑似 `TIANYI_YUN_API_KEY`），以及 `ToolsAuthBridge` 标识。它们与 `web_search` / `security/instruction/review` 两个路径相邻出现，更像**工具调用**凭据而非推理凭据。

## 三、本轮失败的尝试

配置注入方式（`TELEAGENT_CONFIG_CONTENT` 环境变量，值为 JSON 字符串）：

```json
{
  "provider": { "NewApi": { "options": { "baseURL": "https://agent.teleai.com.cn/superCowork/sapi/api/v1", "headers": { "Authorization": "Bearer <token>" } } } },
  "small_model": "NewApi/chat-lite",
  "agent": {}, "mcp": {}, "command": {}, "keybinds": {},
  "autoupdate": false, "formatter": false, "lsp": false,
  "permission": {}, "compaction": { "reserved": 32000 },
  "watcher": { "ignore": ["node_modules/**","dist/**",".git/**"] }
}
```

| 变体 | 结果 |
| --- | --- |
| 旧 baseURL（少 `/api/v1`）+ 无头 | `openai: not authenticated` |
| 旧 baseURL + `Bearer sk-...` | `ark: not authenticated` |
| 旧 baseURL + `Bearer <token>` | `anthropic: not authenticated` |
| 旧 baseURL + `Bearer <32位十六进制>` | `Post http://localhost:11434/v1/chat/completions` 失败（回落 Ollama） |
| **新 baseURL + 无头** | `openai: not authenticated` |
| **新 baseURL + `Bearer <token>`** | **`401 Invalid API Key`** ← 唯一打到真实端点的组合 |
| 新 baseURL + `X-Api-Key: <token>` | 回落 Ollama |
| 新 baseURL + `Bearer sk-<内置17位>` | `anthropic: not authenticated` |

关键异常：**同一份配置结构，多次运行结果不一致**——`Bearer <token>` 那次打到了真实端点，而 `Bearer sk-...` 那次却回落。这说明配置可能在某些启动时序下没被采纳。

## 四、需要你回答

1. **`TELEAGENT_CONFIG_CONTENT` 的完整 schema**：`ServerManagerMixOptions` 之外，内核（Go 侧 `config.Load`）期望的 JSON 到底有哪些必填字段？我给的空 `agent`/`mcp` 是否会导致整体被丢弃、回落到默认 provider？
2. **注入时序**：是否存在"配置尚未就绪时先按默认 provider 处理"的路径？`bootstrap.Initialize` 中 `env.loadEnvFromStdin` 与 `config.Load` 的先后关系是否可以确认？这能解释 3 节里的不一致。
3. **`NewApi` 的真实凭据形态**：`options.headers.Authorization` 里期望的是 `<tenant>:<JWT>` 这个 `accessToken` 原文，还是需要新 API 网关的 `sk-` key？如果是后者，它从哪里获得——是否有一个类似 `token-refresh` 的"换取推理 key"端点？
4. **`401 Invalid API Key` 的来源**：这个响应的 body 是 `{"code":"internal_error","message":"error, status code: 401, status: 401 Unauthorized, message: Invalid API Key"}`。从措辞看是 new-api 网关的响应。能否在二进制里确认它由哪段代码生成、发送请求时到底带了哪些头？
5. **本地内置表与下发目录的关系**：2.4 节里两套 `chat-*` 语义冲突，客户端在合并时以哪个为准？`small_model` 默认 `NewApi/chat-lite` 是否意味着 `chat-lite` 承担标题生成等辅助任务，而不是主对话？

## 五、约束

- 可对 `super-agent-code/bin/TeleAgent.exe`（51,019,968 字节，SHA-256 `b87c02d96d0c3f3b2b9cceec13ba8aff7c085377c07450ab23ac592595ce646b`）做任意地址范围静态反汇编
- 可对 `app.asar`（251,921,315 字节，含 14,472 个文件）做任意文件提取与字符串检索；asar 布局：`[u32][u32 headerSize][u32][u32 jsonSize]` 后接 JSON 索引，数据区基址 3,786,972
- 可构造并运行自建实例，本地鉴权与 `SUPER_AGENT_AUTH_STATE` 均已可编程复现
- 可调用 `token-refresh`、`model-options` 这类已确认可读的只读接口
- **不会**对真实客户端进程做注入或调试器读写
- 本轮所有测试使用自建实例，未影响真实客户端；测试中未使用真实账号的会话内容