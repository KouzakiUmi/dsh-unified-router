# 非文本模型服务接入设计

> 设计日期：2026-12-15
> 基线：`dsh-unified-router` 0.9.70，DSH `0.3.0-rc.2`
> 目标：在不破坏现有渠道规格、RPC、快照、wire、客户端能力位与工具契约的前提下，接入语音、视频等非文本模型服务。
> P1 范围已按本设计实现；WorkBuddy / TRAE / 天翼 / MiniMax / Google 仍为后续阶段。未调用付费生成接口。

> 2026-12-15 已按 Astra 审查修订 P0 / P1 项；审查报告见 [DESIGN-REVIEW](NON-TEXT-MODEL-INTEGRATION-DESIGN-REVIEW.md)。

## 1. 设计目标

1. 复用现有 API Key、账号池和自管渠道的凭据与账号体系，不为每个媒体模型新建一套认证。
2. 工具数量按**模态**收敛，不按渠道线性增长。
3. 视频异步任务具备提交、轮询、下载、恢复、超时与防重计费能力。
4. 音频 / 视频结果成为真实会话附件，可在 Web GUI 播放和下载。
5. 保留现有 `image_generate` / `image_read`、云知声六工具、RPC 与快照契约的向后兼容。
6. 共享层只读能力声明，不新增 `id === '某渠道'` 分支。

## 2. 不可破坏的结构契约

| 契约 | 设计约束 |
|---|---|
| 渠道清单唯一事实源 | 渠道仍只在 `lib/channel-specs.js` 登记；媒体能力作为 `capabilities.media` 纯数据声明 |
| 账号 / 模型 wire 唯一事实源 | 不改 `lib/channel-contract.js` 的 `accountWire` / `modelWire` / `modelView` |
| RPC 方法由规格派生 | 不新增 RPC 方法，不改 `KIND_METHODS` / `HOST_INTERNAL_METHODS` / `INVALIDATE_RULES` |
| 全局与分渠道开关 | 复用 `automation.setConfig` / `automation.status`；付费模态使用全局硬闸 + 渠道显式许可 |
| 快照资源 | P1 不改 `settingsResources`；P2 开放 pack 媒体时才扩展有效 provider 名单 |
| API Key 新渠道只加规格 | 媒体 provider 通过规格数据和管理器窄接口注册，共享执行器不认识渠道名 |
| 客户端能力位 | 通过 `provider.caps.media` 声明，共享渲染层不按渠道名分支 |
| 工具名与 toolview | 新工具必须登记 keyed `tool.call.toolview`；旧工具名保留 |
| 客户端模块拼接 | 新模块登记 `scripts/build.mjs` 的 `clientModules`，不写 `import`，不直接编辑 `lib/client.js` |
| 后端构建 | 不直接编辑 `lib/backend.js`；TS 源码经 `scripts/build.mjs` 生成 |
| 跨插件边界 | 不运行时依赖 Grok、KXYAI、Google One 等插件的内部模块 |
| 生成产物 | 图像公开工具契约不变；P2 只增加内部账号绑定执行钩子，不改 vendor 位置参数 |
| 调用幂等 | 视频提交前按 session + rootCallId 持久预留 intent，未知结果永不自动重发 |
| 媒体授权 | 状态工具从执行会话取身份；文件读取要求 Host 鉴权、session 绑定与不可猜 capability token |

### 2.1 明确不做的事

- 不把图像 / 视频 / 语音生成模型塞进聊天模型选择器。
- 不修改现有 `apikey.setToolsEnabled` 的布尔语义。
- 不把 OAuth access token 当成订阅 API Key。
- 不因为目录中存在模型就认定当前账号有权益。
- 不在创建 POST 超时或结果不明时自动重提。
- 不把签名下载 URL、API Key、OAuth token 写入任务记录或会话日志。
- 不提供去水印开关。
- 不使用运行时审批弹窗作为媒体功能的唯一闸门；默认关闭的开关与工具描述承担告知责任。
- 不保存完整提示词预览；任务只保留 promptHash 与必要规格。
- 不把自然语言续跑或取消整个会话冒充单任务查询 / 单工具取消。

## 3. 总体分层

```text
channel-specs.js
  └─ capabilities.media { image?, audio?, video? }   ← 纯数据，客户端可读

automation-settings.js
  ├─ imageGeneration     全局 + 可选分渠道覆盖
  ├─ audioTools          全局 + 分渠道覆盖
  └─ videoGeneration     全局 + 分渠道覆盖

media-registry.js
  ├─ API Key media providers
  ├─ WorkBuddy media provider
  └─ TRAE media provider

media-tools.js
  ├─ audio_generate
  ├─ audio_transcribe
  ├─ video_generate
  └─ video_task_status

media-task-store.js
  └─ 视频任务持久化与恢复

media-intent-store.js
  └─ 提交前 intent、rootCallId 幂等与 submission-unknown 恢复

media-bindings.js
  └─ 音频 / 视频持久播放绑定、capability token hash 与附件引用

media-download.js
  └─ URL 白名单、无重定向、流式限额、格式校验

media-file-route.js
  └─ 任务绑定的同源媒体下载 / Range 播放

media-speech.js
  ├─ textToSpeech provider
  └─ speechToText provider
```

现有 `image_generate` / `image_read` 公开契约保持不变。P1 的 API Key 生图路径不改；WorkBuddy、TRAE 留到 P2，通过新增内部账号绑定执行钩子接入，仍使用 `image_generate`。

## 4. 渠道能力声明

### 4.1 `channel-specs.js`

在目标渠道的 `capabilities` 中增加纯数据字段：

```js
capabilities: Object.freeze({
  // ...既有字段
  media: Object.freeze({ image: true, audio: true, video: true }),
})
```

目标状态：

| 渠道 | `media` 目标 | 阶段 |
|---|---|---|
| Agnes | `{ image: true, video: true }` | P1 |
| 云知声 | `{ audio: true }` | P1 |
| 百炼 Token Plan | `{ image: true, audio: true, video: true }` | P1 |
| Step Plan | `{ audio: true }` | P1 |
| 商汤 Token Plan | `{ image: true }` | 保持现状 |
| 天翼 AI | `{ image: true, audio: true, video: true }` | P3，探针后 |
| WorkBuddy | `{ image: true, video: true }` | P2 |
| TRAE | `{ image: true }` | P2，共用模式有效名单后 |
| MiniMax Code | `{ image: true, audio: true, video: true }` | P4，独立 Key 后 |

`media` 只表示**本插件已实现并声明**的能力，不表示候选或目录中存在。未完成真实探针的渠道先不打开对应位。P1 不声明任何 pack 媒体位。

这里采用对象而不是数组，避免为了媒体枚举修改 `channel-contract.js` 的 wire 词汇；`providersWithCapability()` 只认布尔，也不复用为媒体能力查询。

### 4.2 客户端 `caps`

- `apiKeyChannel()` 把 `channelSpec(id).capabilities.media` 放入 `provider.caps.media`。
- `managedChannel()` 同样透传。
- `packSettings()` 只影响包装后的卡片；`providerCaps()` 读的是原始注册表，因此 P2 必须在 TRAE 原始 provider 声明中加 `media`，不能只改 `packSettings()`。
- WorkBuddy、TRAE 等自定义 provider 在自己的 `caps` 中声明同一形状。
- `providerCaps(id)` 的调用方式不变。

共享层只读取：

```js
provider.caps?.media?.audio === true
provider.caps?.media?.video === true
provider.caps?.media?.image === true
```

静态 `caps.media` 不等于当前后端已挂载。P1 的 API Key / 自管媒体由 Unified Router 自己装配；P2 开放 pack 媒体时，`automation.status` 必须增加按模态的有效 provider 名单，客户端只在名单内显示 pack 媒体开关。

## 5. 自动化开关设计

### 5.1 字段

在 `lib/automation-settings.js` 中扩展：

| 字段 | 默认值 | 语义 |
|---|---|---|
| `imageGeneration` | `false` | **保持全局专属**，P1 不加入 `BOOL_FIELDS`，现有拒绝 provider patch 的测试继续通过 |
| `audioTools` | `false` | 音频全局硬闸；渠道必须显式 `true` 才进入候选 |
| `videoGeneration` | `false` | 视频全局硬闸；渠道必须显式 `true` 才进入候选 |

实现方式：

- 只将 `audioTools` / `videoGeneration` 加入 `BOOL_FIELDS` 与 `GLOBAL_BOOL_FIELDS`。
- `isImageGenerationEnabled()` 保持无 provider 参数，现有调用与测试不变。
- 新增：
  - `isAudioToolsEnabled(provider?)`
  - `isVideoGenerationEnabled(provider?)`
- 两个新媒体 getter **不直接复用 `effective()`**，而是：
  ```js
  globalOn === true && providerOverride === true
  ```
  其中渠道缺省视为未授权；只有显式 `true` 才允许。渠道 `true` 不能绕过全局 `false`。
- `publicAutomationConfig()` 透出两个新字段及 `providers[id]` 覆盖。
- 旧 `automation.json` 缺少新字段时按 `false` 补齐，不修改文件版本。
- 付费媒体 fail-closed：配置读取失败时两个新字段强制为 `false`；字段类型错误按损坏配置处理。
- 写入时校验渠道已注册且 `capabilities.media` 包含对应模态；不支持模态的 patch 拒绝。
- 保存 Key、启用聊天提供方、加载目录都不自动授权新媒体。

真值表：

| 能力 | 有效条件 |
|---|---|
| Agnes / 百炼 legacy 生图 | `imageGeneration && toolsEnabled && Key` |
| 商汤 legacy 生图 | `imageGeneration && plan.enabled && Key` |
| 云知声旧六工具 | `toolsEnabled && Key` |
| 云知声宿主 TTS / ASR | `audioTools && 渠道显式允许 && toolsEnabled && Key` |
| 新音频 provider | `audioTools && 渠道显式允许 && 鉴权可用` |
| 新视频 provider | `videoGeneration && 渠道显式允许 && 鉴权可用` |

`capabilities.tools` 只表示渠道有旧工具面，不是新媒体授权。

### 5.2 设置页

`src/client/global-settings.js` 在现有「图像生成」后增加：

- 「语音能力」：`audioTools`
- 「视频生成」：`videoGeneration`，说明“异步任务，可能消耗较多额度；停止等待不等于取消上游计费”。

两行分别只在 `PROVIDERS.some(p => p.caps?.media?.audio === true)` / `video === true` 时显示，避免没有对应 provider 的死开关。

`src/client/panels-core.js` 的 `automationRowsFor()` 增加能力驱动行：

```js
if (provider.caps?.media?.audio) add('audio-tools', '语音能力', 'audioTools')
if (provider.caps?.media?.video) add('video-generation', '视频生成', 'videoGeneration')
```

媒体行使用新的 `mediaAutomationRow`，三档文案为「未授权 / 允许 / 禁止」，并明确“允许仍受全局硬闸控制”。P1 不增加分渠道图像行；WorkBuddy / TRAE 图像随全局 `imageGeneration` 与账号可用性门控。

### 5.3 开关与任务的关系

- 关闭开关只阻止**新建** TTS / ASR / 视频任务。
- 已提交视频任务的 `video_task_status`、恢复和下载继续可用，避免用户付费后无法取回结果。
- 关闭图像开关不影响读取会话附件的 `image_read`。

### 5.4 媒体模型开关

P1 不做逐媒体模型开关：

- `apikey.setModelEnabled` / `managed.setModelEnabled` 继续只认聊天目录。
- 媒体模型是否可用由「渠道媒体开关 + 全局模态开关 + 鉴权可用 + 模型支持当前模式」决定。
- 媒体模型不进入 `models[]`、聊天选择器或推理适配器。
- 如果 P2 需要逐模型启停，必须新增独立 `mediaModels` 存储与写方法，不能复用聊天模型设置文件。

## 6. 媒体注册表

### 6.1 模块边界

新增 host-only `lib/media-registry.js`，不参与客户端拼接，不 import 具体渠道实现。

API：

```js
registerMediaProvider(entry) -> disposer
listMediaProviders(modality) -> entry[]
listUsableMediaProviders(modality, options) -> entry[]
pickMediaProvider(usable, requested, predicate) -> { entry, model, context }
__resetMediaProviders()
```

`modality` 为 `audio` 或 `video`。图像继续使用 `image-registry.js`。

### 6.2 Provider 形状

```js
{
  id: 'bailian',
  title: '阿里云百炼',
  modalities: { audio: true, video: true },

  // 返回可用鉴权上下文；API Key 使用非秘密 credentialScope，账号池使用稳定账号 ID。
  resolveContexts: async () => [
    { id: '<keyScope>', key: '...' },
    // 或 { id: 'workbuddy-xxxx', fetch: authenticatedFetch }
  ],

  // 全局硬闸 + 渠道显式许可；legacy 工具的 toolsEnabled 不在这里冒充许可。
  isEnabled: modality => boolean,

  audio: {
    tts: {
      models: [{ id, voices?, formats?, sampleRates?, maxCharacters? }],
      listVoices?(context),
      responseType: 'json'|'binary'|'sse',
      request(args, context, inputs) -> { url, init },
      parseResponse(response, context) -> Promise<{ bytes?, url?, mediaType?, usage? }>,
      download: { allowedHosts, maxBytes, validate? },
    },
    asr: {
      models: [{ id, formats?, languages?, maxSeconds? }],
      responseType: 'json'|'sse',
      request(args, context, inputs) -> { url, init },
      parseResponse(response, context) -> Promise<{ text, durationSeconds?, details? }>,
    },
  },

  video: {
    models: [{
      id,
      modes: ['text-to-video', 'image-to-video', 'reference-to-video'],
      durations?, resolutions?, ratios?,
      defaultDuration?, defaultResolution?, defaultRatio?,
      maxReferenceImages?, maxReferenceVideos?, maxReferenceAudios?,
      inputTypes: { image?: 'data-uri'|'url', video?: 'data-uri'|'url', audio?: 'data-uri'|'url' },
    }],
    idempotency: {
      field: 'header'|'body',
      name: string,
      queryByIdempotencyKey?(key, context) -> { url, init } | null,
    },
    submit(args, context, inputs, intent) -> { url, init },
    poll(remoteTaskId, context) -> { url, init },
    parseSubmission(json) -> { remoteTaskId, status },
    parseTask(json) -> { status, downloadUrl?, usage?, expiresAt?, error? },
    resolveDownloadUrl?(url, context) -> string,
    download: {
      allowedHosts: [...],
      maxBytes: number,
      validate: 'mp4' | null,
    },
  },
}
```

共享执行器只负责：

1. 选择 provider / model / context。
2. 校验参数与输入形态。
3. 调用 `request` / `submit` / `poll`。
4. 调用 `parseResponse` / `parseSubmission` / `parseTask`，支持有界 JSON、二进制与 SSE。
5. 写入任务、附件和会话结果。

它不包含渠道名、渠道 URL 或渠道专属状态码分支。

目录复用纪律：

- API Key 媒体目录复用 `spec.catalog.request` 的分页与缓存 scope，在同一次响应中分流聊天行与媒体行，不为媒体再发一轮上游请求。
- 分流发生在 manager 的原始响应阶段；媒体解析失败只回落媒体缓存，不改变聊天目录结果。
- manager 创建时注入实例级媒体注册 / 释放回调；懒包装器不要求转发新媒体方法。
- 媒体缓存独立保存，失败按“媒体缓存 → 已核实 fallback”回落；fallback 只放官方或实测确认的模型。
- WorkBuddy 复用 `/v3/config` 的同一份响应读取媒体标签与 `videoGeneration` 配置。
- 媒体行不进入聊天 `models[]`，也不触发推理适配器注册。

### 6.3 鉴权上下文

- API Key：`{ id: keyScope(key), key }`；`keyScope` 复用现有 SHA-256 前缀作用域，不落 Key 原文。
- WorkBuddy：`{ id: accountId, fetch }`，由管理器的窄接口返回已绑定账号的 transport。
- TRAE：`{ id: accountId, fetch }`，由 `TraeAuth` 使用现有 SOLO headers 构造请求。
- 任务记录保存 `credentialScope` / `accountId`，不保存 `key` 或 `fetch`。
- 提交、轮询、恢复前重新解析上下文并精确比对；Key 更换或账号不可用时返回 `auth-changed`，不换身份继续。
- 已 done 的附件播放只验媒体绑定与 capability token，不依赖当前 Key。

### 6.4 管理器窄接口

为避免媒体层读取管理器私有状态，只增加内部方法：

- `apikey-channel.js` 在创建参数中接收实例级媒体注册 / 释放回调，并暴露：
  - `resolveMediaContext()` → `{ id: keyScope, key }`
  - `readMediaCatalog()` → 与聊天目录同一次原始响应分流的媒体行
- `workbuddy.js` 增加值：
  - `listMediaAccounts()`
  - `fetchMediaCatalog()`
  - `fetchForMediaAccount(accountId)`，P2 必须是固定账号、禁重放的媒体发送器
- `TraeAuth` / `ProviderContext` 增加值：
  - `fetchForMediaAccount(accountId, path, init)`
  - 可选 `registerMediaProvider(entry)`

这些方法不进入 RPC 白名单，不改变现有 snapshot。P1 不实现 WorkBuddy / TRAE 媒体接口。

## 7. 工具契约

### 7.1 现有工具

- `image_generate` / `image_read` 的名称、schema、输出与 toolview 不变。
- 云知声六个工具名称与 schema 不变；TTS 输出可在后续版本增加附件字段，但必须保持 `additionalProperties: true` 的兼容性。

### 7.2 `audio_generate`

参数：

```js
{
  text: string,
  model?: string,          // provider/model
  voice?: string,
  format?: 'mp3'|'wav'|'pcm'|'opus',
  speed?: number,
  volume?: number,
  pitch?: number,
  emotion?: string,
  language?: string,
  sample_rate?: number,
}
```

输出：

```js
{
  provider, model, operation: 'generate',
  mediaId,                     // 持久播放绑定 UUID
  audio: {
    attachmentId, name, bytes,
    mediaType,                 // 与 attachment 同级，FileAttachmentRef 本身没有该字段
    durationMs?,
  },
  usage?: { characters?, credits? },
}
```

### 7.3 `audio_transcribe`

参数：

```js
{
  file_path?: string,
  attachment_id?: string,
  file_url?: string,
  model?: string,
  language?: string,
  enable_speaker?: boolean,
  word_info?: boolean,
  hotwords?: string[],
}
```

输出：

```js
{
  provider, model, operation: 'transcribe',
  text,
  durationSeconds?,
  details?: string,
  usage?: { credits? },
}
```

### 7.4 `video_generate`

参数：

```js
{
  prompt: string,
  model?: string,
  image?: string,             // 会话图片句柄或批准目录路径
  last_image?: string,
  reference_images?: string[],
  reference_videos?: string[],  // P2；P1 本地拒绝
  reference_audios?: string[],  // P2；P1 本地拒绝
  duration?: number,
  resolution?: string,
  ratio?: string,
  audio?: boolean,
  seed?: number,
}
```

输出：

```js
{
  provider, model, operation: 'generate'|'edit',
  mediaId,                    // 持久播放绑定 UUID
  taskId,                     // 本地任务 UUID，不是上游 task id；与 mediaId 同值
  state,                      // submitting/pending/running/downloading/done/failed/canceled/task-expired/interrupted/submission-unknown
  video?: {
    attachmentId, name, bytes,
    mediaType, durationSeconds?, width?, height?,
  },
  usage?: { credits?, durationSeconds? },
  message?: string,
}
```

### 7.5 `video_task_status`

参数：

```js
{ task_id?: string }           // 省略时列出当前会话最近任务
```

输出为单个任务结果或当前会话最近任务列表。该工具**只查询或恢复**，绝不创建新任务；必须从 `exec.agent.session` 取身份，缺席拒绝。

### 7.6 执行语义

- 四个工具常驻注册，执行时检查开关与可用 provider，和现有 `image_generate` 一致。
- `video_generate` 使用 `exec.rootCallId` + `sessionId` 做调用级 intent 预留；同一次执行重入返回同一 `mediaId`。
- `video_generate` 提交后做有界前台轮询；超时返回 `pending` 和本地 `taskId`，不丢任务 id。
- 提交前先落 `submitting` intent；远程回执先落盘再轮询；结果不明只查不重发。
- `video_task_status` 每次只做一次轮询或恢复下载。
- 创建 POST 不自动重试；轮询网络错误可恢复同一任务。
- 视频工具默认独占执行，不声明 `isConcurrencySafe`。
- 所有 `execute` 转发 `exec.signal`；取消只停止本地等待。
- 卡片 P1 只提供复制任务号 / 查询指令，不自动发送创建提示，也不把 `session.cancel` 冒充单工具取消。
- 工具重名只让对应媒体能力注册失败并记录安全诊断，不拖垮整个插件。
- 输出必须是 canonical lossless JSON；可选字段缺席时不写属性。

## 8. 媒体输入解析

新增 `lib/media-input.js`，统一处理：

- `attachment_id`：只从当前会话可见消息中解析，调用 `attachments.readImage` / `readFileStream`。
- `file_path`：仅批准目录，沿用 `image-tools.js` / `unisound-tools.js` 的 realpath、`O_NOFOLLOW`、大小限制；不触发交互审批，越界直接拒绝。
- `file_url` / 显式 HTTPS URL：只接受公网地址，拒绝 localhost、私网、用户信息、超长 URL。
- 输出两种形态：
  - `data:<mime>;base64,...`
  - 原始 HTTPS URL

Provider 通过 `inputTypes` 声明接受哪种形态：

- WorkBuddy：会话图片转 data URI。
- Agnes Video 2.5：官方要求公网 URL；P1 只开放文生视频，图生 / 参考模式留到后续阶段。
- 百炼、天翼：按官方文档确认后再开放 data URI；未确认前只开放文生视频。
- MiniMax：按具体模型文档确认。

2026-12-16 Agnes 免费账号探针：模型目录读取成功，视频创建返回 `403 insufficient_user_quota`，剩余额度 `￥0.000000`，未产生任务号；真实下载 host 仍未确认。

**输入形态不匹配时在本地拒绝，不创建计费任务。**

P1 只支持文生视频与已确认 data URI 能力的图生视频；`reference_videos` / `reference_audios` 本地拒绝。所有输入互斥、总字节、数量与模型模式在提交前校验。

## 9. 视频异步任务

### 9.1 状态机

```text
intent → submitting → pending → running → downloading → done
             │          │          │          │
             │          └→ failed ←┘          └→ interrupted(poll/download)
             │                                  │
             │                                  └→ downloading
             └→ submission-unknown
remote CANCELED → canceled
remote expired / invalid task → task-expired
signed URL expired → re-poll original task
credential scope changed → interrupted(auth-changed)
```

- `submitting`：intent 已落盘，尚未确认远程回执。
- `submission-unknown`：创建请求可能已出站但没有远程关联；禁止自动重提。
- `interrupted` 必须带 `phase: poll|download|auth-changed`。
- `download-expired` 不是任务终态；重新查询原任务获取新 URL。
- `task-expired` / `canceled` / `failed` 是远程终态。
- `done` 写入媒体绑定后不可回退。
- 单任务合并的在途轮询 / 下载；每次状态更新带 version，迟到响应不得覆盖终态。

### 9.2 存储布局

```text
<stateDir>/media-intents/<provider>/<sessionHash>/<sha256(rootCallId)>.json
<stateDir>/media-tasks/<provider>/<credentialScope>/<taskId>.json
<stateDir>/media-bindings/<mediaId>.json
```

每条记录：

```js
{
  version: 1,
  id: '<uuid>',
  provider: 'bailian',
  credentialScope: '<keyScope 或账号 ID>',
  sessionId: '...',
  rootCallId: '...',
  callId: '...',
  modality: 'video',
  model: 'wan3.0-video',
  promptHash: '<sha256>',
  idempotencyKey: '<uuid>',
  state: 'submitting',
  remoteTaskId: '...',          // 取得回执后才有
  phase: 'poll',
  mediaType: 'video/mp4',
  attachment: { attachmentId, name, bytes }, // done 后才有
  usage: { credits?, durationSeconds? },
  createdAt: 0,
  updatedAt: 0,
  expiresAt: 0,
  errorCode: 'rate-limit',
}
```

纪律：

- 0600 文件、0700 目录。
- 创建用临时文件 + 排他 `link` / `wx` 发布；更新用临时文件 + `rename`。
- 进程内按路径串行写；不跨上游请求持锁。
- 不存 Key、OAuth token、签名 URL、完整参考图 Base64。
- 不存完整提示词预览。
- 远程 task id 只在宿主内部使用，模型只看到本地 `taskId`。
- 每账号最多保留 50 条任务，只淘汰可清理终态；活跃任务满额时拒绝新建。

持久媒体绑定：

```js
{
  version: 1,
  mediaId: '<uuid>',
  sessionId: '...',
  modality: 'audio'|'video',
  state: 'done',
  mediaType: 'audio/mpeg'|'video/mp4',
  attachment: { attachmentId, name, bytes },
  tokenHash: '<sha256>',
  createdAt: 0,
}
```

- 音频直接创建 done 绑定；视频完成后创建绑定。
- 清理任务记录不删除媒体绑定；历史卡片继续可播放。
- capability token 原文只通过 `presentationMeta` 交给客户端，记录只存 hash。

### 9.3 轮询与下载

- intent 在 POST 前落盘；远端回执先写任务记录，再开始轮询。重启时 `submitting` 记录优先按 provider 幂等键反查；不支持反查则转 `submission-unknown`，绝不自动重发。
- 轮询间隔与截止时间由 provider spec 声明；共享执行器提供默认退避。
- HTTP 429 只退避轮询，不重提创建请求。
- 下载 URL 先由 provider spec 转为绝对地址，再命中精确 host 白名单；禁止重定向且始终不带凭据。
- 视频下载校验 MP4 ISO-BMFF 签名；音频按 provider 声明校验文件头。
- 下载流直接写入 `attachments.saveFileStream`，不整份读入内存。
- 签名 URL 过期只重新查询原任务；只有 provider 明确任务失效才记 `task-expired`，不自动重新生成。

## 10. 会话附件与文件路由

### 10.1 附件

- 音频 / 视频使用 `saveFileStream({ data, name, signal })`。
- `FileAttachmentRef` 只含 `attachmentId` / `name` / `bytes`；`mediaType` 存在任务记录和工具输出中。
- Agent 工具收到裸 PCM 时先包装 WAV 头并以 `audio/wav` 保存；浏览器不承诺直接播放裸 PCM。宿主 `textToSpeech` 仍按契约接收原始 `pcm-s16le`。
- 工具 `output.render` 返回：
  - 文本摘要；
  - `{ type: 'file', attachment }`。
- `presentationMeta` 只含安全字段：provider、model、state、mediaId、mediaType、usage、附件引用，以及带 capability token 的同源 `mediaUrl`；token 不进入模型可见文本。

### 10.2 文件路由

新增：

```text
GET /api/unified-router/media/file?sessionId=<sessionId>&mediaId=<uuid>&token=<capability>
```

要求：

- 复用 `/api/unified-router` 的同源 / Host 授权检查。
- 只接受本地 `mediaId` 与 capability token，不接受任意附件 ID、文件路径或远程 URL。
- 校验 Host 已鉴权、`binding.sessionId` 与请求 session 一致、token hash 匹配、绑定状态为 done。
- 不依赖临时任务记录是否存在；清理视频任务后历史媒体仍可播放。
- 支持开放与后缀 Range；无效范围返回 416；单段响应带 `Content-Length` / `Content-Range` / `Accept-Ranges`，多段策略明确拒绝或实现。
- MIME 来自媒体绑定；`Content-Disposition: inline`，下载按钮使用 `download` 属性。
- 优先用 `attachments.fileHostPath` + 宿主文件流；否则用 `readFileStream` 顺序跳过。
- 设置字节上限、`Cache-Control: no-store`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff` 与断流取消。
- 关闭生成开关不阻止已存在任务的下载。
- 跨会话、已删会话、fork 历史默认拒绝；无法证明可见性时不回退为公开 URL。

## 11. 客户端媒体卡

新增 `src/client/media-tool-view.js`，在 `scripts/build.mjs` 中登记于 `image-tool-view.js` 之后、`settings.js` 之前。

### 11.1 注册键

```js
const MEDIA_TOOLS = {
  audio_generate: { title: '生成语音', kind: 'audio' },
  audio_transcribe: { title: '语音转写', kind: 'transcribe' },
  video_generate: { title: '生成视频', kind: 'video' },
  video_task_status: { title: '视频任务状态', kind: 'video-status' },
}
```

`settings.js` 的 `apply()` 增加 `registerMediaToolViews(ctx)`。

### 11.2 组件约束

- `MediaToolView` 本体不持有 Hook；交互状态封装在子组件，遵守 `ImageToolView` 的离线 React 桩约定。
- 三态：preparing / start / result。
- 音频用 `<audio controls preload="metadata">`，视频用 `<video controls playsInline preload="metadata">`；均不自动播放。
- 媒体 URL 使用持久媒体绑定同源路由，不访问签名上游 URL。
- 状态徽标、规格行、详情折叠复用现有视觉令牌。
- 动作：
  - 进行中：P1 不提供单工具取消，避免把 `session.cancel` 冒充单任务取消；
  - `pending` / `interrupted`：复制任务号与查询指令；
  - `done`：播放、下载；
  - `failed`：显示安全错误；只有明确未提交时才允许“重试”。
- `submission-unknown` 不显示“重试”，只显示任务号、查询指引和计费警告。

### 11.3 样式

在 `src/client/styles.js` 增加 `.eac-media-*`，复用 `--eac-*` 令牌；覆盖亮暗、窄屏、forced-colors 与 reduced-motion。不得在共享层写渠道名。

## 12. 宿主语音 provider

新增 `lib/media-speech.js`，通过两个独立 fiber 分别注入 `textToSpeech` 与 `speechToText`；任一服务缺席只跳过对应能力。

### 12.1 TTS

- 仅注册能输出 `pcm-s16le` 的渠道；Unisound 的 `pcm` 输出优先。
- `info.audio` 固定 `{ encoding: 'pcm-s16le', sampleRate }`。
- `voices` 来自上游音色列表；`maxCharacters` 来自模型规格。
- 上游返回非 PCM 时，先在 provider 内转换；无法无损转换则不注册，保留 Agent 工具即可。

### 12.2 ASR

- 宿主传入的是 WAV bytes；provider 必须接受 WAV 或先在内部转为上游要求的 PCM。
- 返回 `{ text, audioSeconds, inferenceSeconds }`。
- 只注册语言、格式和时长限制已核实的 provider。

### 12.3 生命周期

- Agent 工具常驻；宿主语音 provider 按 Key 与 `audioTools` 开关动态注册 / 注销。
- 云知声复用已有六工具能力，宿主语音 provider 额外要求 `toolsEnabled && audioTools`；新音频 provider 只要求 `audioTools`。该组合写在渠道 provider 声明里，共享层不判断渠道名。
- 监听 `automation.setConfig` 的 `onChange` 与凭据更新事件，刷新 provider roster。
- 服务缺席时静默跳过，不影响文本推理。
- 两个注册表的 `register()` 都返回异步清理函数；热重载必须 await 注销并等待在途调用收尾。
- 配置先持久化再触发 `onChange`；语音刷新失败只记录安全诊断，不得把已保存设置报成失败。
- provider id 冲突只让对应媒体语音能力失败，不接管其它插件同名 provider。

## 13. 设置页与模型目录

### P1

- 只增加全局与分渠道开关。
- 工具描述说明可用模型由当前已启用渠道决定。
- 模型参数由工具 schema 动态校验，不进入聊天模型编辑器。

### P2（可选）

P2 开放 pack 媒体时，先在现有 `automation.status` 增加按模态的有效 provider 名单，并贯通 `settings-providers` 公开投影、`web-host` 两种回包与恢复、客户端 `automationFrom`；缺席时隐藏 pack 媒体开关。此时“P1 不改 `settings-providers`”不再是永久承诺。

如果设置页还需要展示媒体模型清单，再新增全局只读资源 `media.snapshot`：

```js
{
  providers: [{
    id,
    modalities: { audio: true, video: true },
    models: [{ id, modality, modes?, capabilities? }],
  }],
}
```

该资源必须从 `media-registry` 派生，不手写渠道清单。引入它时才同步扩展 `GLOBAL_METHODS`、`rpc.js` 的全局方法门禁与 `settingsResources`；P1 不做，以保持 RPC 契约不变。

## 14. 渠道实施顺序

### P1：同 Key 快速扩展

1. **百炼 Token Plan**：视频 + TTS + ASR。
2. **Agnes**：Video 2.5 文生视频；图生 / 参考模式留到后续阶段。
3. **Step Plan**：TTS + ASR。
4. **云知声**：TTS 产物附件化，注册宿主 TTS / ASR provider。

### P2：复用账号池

1. 先新增内部图像执行钩子：账号绑定 `fetch`、响应解析、多步取图；公开 `image_generate` 契约不变，不改 vendor 位置参数。
2. **WorkBuddy**：从原始 `/v3/config` 分流媒体目录，使用固定账号、禁重放的媒体发送器；不复用推理层 401 重发 / 429 换号。
3. **TRAE**：文生图；共用模式在 `automation.status` 有效 provider 名单贯通前不开放。

### P3：天翼 AI

先复测 `Xing-Video2.1` 的 Bearer 异步路由，再开放图片、ASR、TTS、OCR。

### P4：独立凭据或归属插件

1. **MiniMax M Plan**：使用独立订阅 Key 或官方 Code 媒体入口。
2. **Google One**：在归属插件内接 `gemini-omni-1.2-flash`。
3. **Grok / KXYAI**：继续由现有插件负责，Unified Router 不复制实现。

## 15. 文件改动清单

| 文件 | 改动 |
|---|---|
| `lib/channel-specs.js` | 增加目标渠道 `capabilities.media` 纯数据 |
| `lib/automation-settings.js` | 保持 image 全局专属；增加 audio / video 全局硬闸、渠道显式许可、getter、公开投影 |
| `lib/media-registry.js` | 新增音频 / 视频 provider 注册表 |
| `lib/media-input.js` | 新增会话附件、本地路径、公网 URL 解析 |
| `lib/media-intent-store.js` | 新增 rootCallId 提交意图、幂等键、submission-unknown 恢复 |
| `lib/media-task-store.js` | 新增视频任务持久化、状态机、并发合并、保留策略 |
| `lib/media-bindings.js` | 新增音视频持久播放绑定、capability token hash、附件引用 |
| `lib/media-download.js` | 新增下载白名单、流式限额、格式校验 |
| `lib/media-tools.js` | 新增四个媒体工具与共享执行器 |
| `lib/media-file-route.js` | 新增媒体绑定下载 / Range / capability token 路由 |
| `lib/media-speech.js` | 新增宿主 TTS / ASR provider 适配 |
| `lib/apikey-providers.js` | 增加媒体规格数据（模型、请求、解析、下载白名单） |
| `lib/apikey-channel.js` | 实例级媒体注册回调、`resolveMediaContext`、原始目录双解析 |
| `lib/unisound-tools.js` | TTS 复用同一次产物创建媒体绑定；旧工具名、参数与字段保留 |
| `lib/image-registry.js` / `lib/image-tools.js` | P2 additive 账号绑定执行钩子；P1 公共 API 与 legacy 路径不变 |
| `lib/workbuddy.js` | P2 原始媒体目录、固定账号禁重放发送器 |
| `lib/web-host.js` | 装配媒体 controller、工具、路由、语音 provider 与自动化联动 |
| `src/backend.ts` | P2 可选注入 `registerMediaProvider` / `mediaSettings` |
| `src/backend/providers/context.ts` | P2 `ProviderContext` 增加可选媒体接口 |
| `src/backend/providers/trae.ts` | P2 注册 TRAE 媒体 provider |
| `src/client/providers/apikey.js` | `caps.media` 透传 |
| `src/client/providers/managed.js` | `caps.media` 透传 |
| `src/client/providers/pack.js` | P2 有效名单驱动；不替代原始 provider 声明 |
| `src/client/providers/workbuddy.js` | P2 声明 `caps.media` |
| `src/client/providers/trae.js` | P2 在原始声明中增加 `caps.media` |
| `src/client/core.js` | `automationFrom()` 收编 `audioTools` / `videoGeneration` |
| `src/client/panels-core.js` | 能力驱动的媒体自动化行 |
| `src/client/global-settings.js` | 全局语音 / 视频开关 |
| `src/client/media-tool-view.js` | 新增媒体会话卡 |
| `src/client/styles.js` | 媒体卡样式 |
| `src/client/settings.js` | 注册媒体 toolview |
| `scripts/build.mjs` | 登记新媒体客户端模块 |
| `lib/client.js` | 由构建重新生成并提交，不手工编辑 |
| `lib/backend.js` | TS 改动后由构建重新生成并提交，不手工编辑 |
| `docs/` | 新增设计、能力与契约文档 |

### 明确不改

- `lib/channel-contract.js`
- `lib/rpc.js`
- `lib/settings-providers.js`（P1；P2 开放 pack 有效名单时允许 additive 修改）
- `KIND_METHODS` / `HOST_INTERNAL_METHODS` / `INVALIDATE_RULES`
- `lib/image-registry.js` / `lib/image-tools.js` 公开 API（P2 只增加内部可选钩子）
- `lib/unisound-tools.js` 现有工具名称与参数
- `lib/client.js` / `lib/backend.js` 生成产物（禁止手改，按构建结果提交）

## 16. 测试矩阵

| 测试 | 覆盖点 |
|---|---|
| `test/media-registry.test.mjs` | 注册 / 注销、模态过滤、鉴据上下文、模型选择、无渠道名分支 |
| `test/media-tools.test.mjs` | 四个工具 schema、请求构造、输出 lossless JSON、全局 / 分渠道闸门 |
| `test/media-intent-store.test.mjs` | rootCallId 排他预留、POST 前落盘、崩溃恢复、同执行双发、未知结果不重放 |
| `test/media-bindings.test.mjs` | 音频 done 绑定、视频完成绑定、任务清理后历史播放、token hash |
| `test/media-input.test.mjs` | 会话附件、批准目录、公网 URL、data URI / URL 形态匹配、本地拒绝不计费 |
| `test/media-task-store.test.mjs` | 状态转换、原子更新、重启恢复、凭据作用域、并发 late result、50 条保留、无秘密落盘 |
| `test/media-download.test.mjs` | host 白名单、禁止重定向、字节上限、MP4 签名、下载不带凭据 |
| `test/media-file-route.test.mjs` | Host 鉴权、session / mediaId / token 校验、Range / 后缀 Range、416、断流取消、禁止任意路径 |
| `test/media-speech.test.mjs` | PCM 输出、WAV 输入、音色列表、provider 注册 / 异步注销 |
| `test/automation-image-generation.test.mjs` | 保持 image 全局专属与旧行为 |
| `test/automation-media-generation.test.mjs` | audio / video 默认关、全局硬闸、渠道显式许可、readError / 错型 fail-closed、旧配置兼容 |
| `test/automation-and-ux.test.mjs` | 全局与渠道开关写入形状 |
| `test/automation-and-ux.test.mjs` | 全局开关顺序数组同步新字段 |
| `test/web-client.test.mjs` | 旧图片键与新媒体键分别断言、总集 / 重复、历史无 meta、无 sessions、三态无顶层 Hook、播放器安全 URL |
| `test/client-channel-agnostic.test.mjs` | 共享层无渠道名分支 |
| `test/media-host-agnostic.test.mjs` | Host 媒体执行器无渠道名字面量分支 |
| `test/channel-method-parity.test.mjs` | RPC 方法集合保持稳定 |
| `test/apikey-new-channel.test.mjs` | 虚构渠道聊天 + 媒体同一次原始响应分流、媒体默认未授权、完整媒体调用链 |
| `test/image-generate-unified.test.mjs` | 现有图像工具不回归 |
| `test/agnes-image-tool.test.mjs` | 现有 Agnes 生图不回归 |
| `test/unisound-tools.test.mjs` | 现有六工具不回归 |
| `test/settings-snapshots.test.mjs` | Host 快照游标、重启恢复、共用模式不转发 pack 媒体、换 Key 代次 |

完整验收命令：

```bash
npm test
npm run check:residue
npm run check:redistribution
```

## 17. 迁移与兼容

- 旧 `automation.json` 无需迁移；新字段缺省为 `false`。
- 旧客户端忽略未知 `media` 与自动化字段。
- 旧工具名、旧会话图片卡、旧 API Key 工具开关保持原行为。
- 新媒体任务目录独立，不触碰账号、模型、签到与额度文件。
- 插件卸载不删除已保存附件；只释放工具、路由与 provider 注册。
- 热重载时旧任务仍可通过新实例恢复；任务文件不保存运行时对象。
- TRAE 属 pack 渠道；共用模式下先不开放媒体 provider，待 `mediaProviders` 允许名单与共享后端接线完成后再启用。

## 18. 风险与未决项

1. **URL-only 视频模型**：Agnes、百炼、天翼的参考素材可能需要公网 URL；P1 不假设支持 data URI。
2. **商汤模型编号**：当前工具固定 `u1.5-lite`，本机目录出图型号为 `u1.6-lite`，需真实探针。
3. **天翼路由冲突**：仓库旧实测记录 404 / HMAC，最新官方文档给出 Bearer 异步端点；以当前 Key 探针为准。
4. **MiniMax 凭据**：M Plan 订阅 Key 与 OAuth token 不同；未确认前不开放媒体能力。
5. **Google 模型代际**：Veo 3.1 preview 已下线，优先 `gemini-omni-1.2-flash`。
6. **大文件播放**：`/api/file` 50MiB 且无 Range，必须使用新媒体路由。
7. **计费确认**：实际扣费只读上游回执；目录、套餐名与社区单价都不能替代当前账号结果。
8. **真实探针门槛**：所有付费生成探针需用户单独授权，本设计不把研究阶段当成付费测试授权。
9. **工具名冲突**：注册前检查同名工具；冲突只让对应媒体能力失败并记录安全诊断，不能静默覆盖或拖垮整个插件。
10. **第三方许可**：如果实现时改编 Grok 或其它插件的媒体卡代码，按 `image-tool-view.js` 先例登记来源与许可。
11. **幂等键支持**：provider 不支持幂等键或按幂等键反查时，崩溃恢复无法保证找回远程任务；必须如实标记 `submission-unknown`，不能自动重发。
12. **capability token**：token 只授媒体只读能力，仍需 Host 鉴权与 session 绑定；路由不得记录 query，响应设置 no-referrer / no-store。
13. **媒体绑定保留**：P1 不自动删除媒体绑定，避免历史会话卡片失效；后续清理必须先证明会话不再引用。

## 19. 设计决策摘要

- **不新增 RPC**：`automation.setConfig` 已具备全局 / 分渠道开关、快照与失效链路。
- **不做逐媒体模型开关**：P1 避免改动聊天模型存储与写方法；模型选择由工具参数和 provider 能力决定。
- **P1 不改图像注册表**：P2 只增加账号绑定执行钩子，公开工具契约不变。
- **不跨插件运行时耦合**：Grok、KXYAI、Google One 继续由各自插件负责。
- **不自动重提视频创建**：异步任务结果不明时，重提可能重复计费。
- **不依赖 `/api/file` 播放视频**：持久媒体绑定路由才能支持大文件、Range、历史播放与安全隔离。
- **不以目录存在当权益**：能力位只在实现与探针完成后打开。
- **付费模态双闸**：全局硬闸 + 渠道显式许可；渠道开启不能绕过全局关闭。
- **提交先预留**：rootCallId intent 先落盘，未知结果只查不重发。
