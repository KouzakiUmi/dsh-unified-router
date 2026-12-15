# 非文本模型服务接入研究

> 研究日期：2026-12-15  
> 代码基线：`dsh-unified-router` 0.9.70，DSH `0.3.0-rc.2`  
> 范围：现有 API Key / 订阅渠道的图像、语音、视频、OCR 与文档理解服务，以及 DSH 宿主可复用的多媒体接口。  
> 本轮只做只读盘点和公开文档核对，**没有读取个人凭据、没有调用付费生成、没有修改 profile**。

## 1. 结论速查

现有插件已经具备两类非文本能力：

1. **统一图像工具**：`image_generate` / `image_read`，覆盖 Agnes、阿里云百炼 Token Plan、商汤 Token Plan。
2. **云知声多模态工具**：ASR、TTS、声音克隆、OCR 文档解析、图片抽取、医疗抽取六个 Host 工具。

下一步价值最高、证据最完整的方向是：

| 优先级 | 方向 | 判断 |
|---|---|---|
| P1 | **百炼 Token Plan 视频 + 语音** | 官方明确同一 `sk-sp-` Key 可调用图片、视频、TTS、ASR、实时语音；只需扩展工具层，不需新凭据体系 |
| P1 | **Agnes Video 2.5** | 国内站官方异步视频协议已公开，复用现有 Agnes Key |
| P1 | **Step Plan 语音** | 官方明确 TTS、ASR、实时语音、音色复刻走 `/step_plan/v1/...`；未找到 Step Plan 视频权益证据 |
| P2 | **WorkBuddy 生图 / 生视频** | 已有账号池与 transport；社区有完整实测协议，视频是异步任务 |
| P2 | **TRAE 生图** | 已有账号池与 SOLO headers；社区有文生图实测，视频未验证 |
| P3 | **天翼 AI 多模态生成** | 官方当前文档已给出 Bearer 异步视频/图片/ASR 接口；仓库旧实测记录需用当前 Key 复测 |
| P4 | **MiniMax M Plan 多模态** | 套餐含 H3 Image / H3 视频 / 声音，但当前 OAuth 连接器不等于订阅 Key，需要独立 `sk-cp-...` 或官方 Code 媒体入口 |
| P4 | **Google Gemini Omni / Veo** | AI Studio Key 可走 `gemini-omni-1.2-flash` Interactions；Vertex Veo GA 是另一套 ADC / Provisioned Throughput 路径 |
| 保留现状 | **Grok / KXYAI** | 本机已有独立插件分别提供视频、图片工具；无需在 Unified Router 重复实现 |
| 暂缓 | Raccoon、Qoder、CodeArts、QuWork / QwenWork | 要么只有消费者产品入口，要么需要另一套 API / Token / 授权，不能直接套当前订阅凭据 |

### 1.1 本机 profile 现状

- Unified Router 的全局 `automation.json` 中 `imageGeneration=false`，因此 `image_generate` 与读取本地路径的 `image_read` 会被全局开关拒绝；读取会话附件的 `image_read` 不受影响。这不是渠道故障。
- `dsh-kxyai-provider` 已启用，`enableImageTool: true`，图片模型配置为 `gpt-image-2.6-sunburst`。
- `dsh-grok-kit` 已安装，但包默认 `imagineTool` / `editTool` / `videoTool` 均为 `false`，profile 未发现媒体开关覆盖。
- `dsh-google-one` 的 AI Studio 与 Vertex 路由已启用，但媒体专用模型不会进入聊天选择器，也没有媒体生成工具。
- profile 中残留的 `@ccch1mneyyy/dsh-media` 行没有对应已安装包，运行时不产生能力。
- 本机还存在 `arkcli` 技能与 dsh-go 的 `drawai-assets` / `drawai-video-runtime` 目录，但它们不是当前 Unified Router 渠道；登录、权益与可调用 API 未核实。

## 2. 现有实现与缺口

### 2.1 已有可复用部分

- 图像注册表是纯数据模块，渠道只声明模型、尺寸、比例和请求构造，宿主统一注册一个工具：`lib/image-registry.js`、`lib/image-tools.js`。
- 图像结果已经走 `attachments.saveImage`，会话卡支持预览、灯箱、下载、复制、再生成：`src/client/image-tool-view.js`。
- 云知声六个工具已经实现上传、异步轮询、下载、输入目录限制、输出 0600、禁止覆盖、响应字节上限：`lib/unisound-tools.js`。
- DSH 附件服务支持 `saveFile` / `saveFileStream` / `readFileStream`，可保存音频、视频等任意文件：`@deepseek-ai/dsh-attachment`。
- DSH 已有 `textToSpeech` 与 `speechToText` 两个宿主注册表，可供“朗读 / 语音输入”等原生功能复用；当前云知声工具没有注册为这两个 provider。`textToSpeech` provider 必须输出 `pcm-s16le`，并声明音色与字符上限。
- DSH 还有 `jobs`、`actionCards`、`sessions` 和 keyed `tool.call.toolview`，可分别用于后台任务、用户动作、取消 / 续跑和会话卡扩展。

### 2.2 主要缺口

1. **没有通用异步媒体任务层**。视频任务需要提交、轮询、下载、恢复、超时保留 task id；现有图像同步流程不能直接复用。
2. **没有音频 / 视频会话卡**。核心内容块支持 `file`，但出厂 Web UI 没有 `<audio>` / `<video>` 播放器，file 块只渲染文件 chip；Grok 插件的视频卡和任务专用下载路由可作为参考。
3. **云知声 TTS 只返回文件路径**，没有把音频保存为会话附件，也没有接入宿主 `textToSpeech`。
4. **媒体模型目录与聊天目录混在一起**。百炼、Agnes、StepFun、WorkBuddy 的上游目录会返回非聊天模型，当前聊天适配器必须过滤；媒体工具需要单独读取同一份目录并保留媒体标签。
5. **计费与授权边界未统一**。视频通常是异步、完成后结算，停止等待不等于取消上游任务；工具必须明确提示，不能自动重提创建请求。
6. **大文件播放受限**。`FileAttachmentRef` 没有 `mediaType`；宿主 `/api/file` 默认上限为 `attachments.imageLimits.maxImageBytes`（本机 50MiB）且不支持 Range。视频不能只靠 `/api/file` 做会话内流式播放，需要专用下载路由或落工作区文件。

## 3. 渠道矩阵

> “已接入”只表示当前仓库已有实现；“候选”表示有公开协议或社区实测，但尚未用当前账号做付费联调。

| 渠道 | 已接入 | 候选服务 / 模型 | 鉴权与权益边界 | 接入判断 |
|---|---|---|---|---|
| **Agnes** | 文生图 / 图生图 | `agnes-video-2.5`：文生、首尾帧、图片 / 音频 / 视频参考 | 复用 `UNIFIED_ROUTER_AGNES_API_KEY`；国内站 `https://api.agnes-ai.cn/v1` | **P1**。官方协议完整，新增视频异步工具即可 |
| **云知声 U Plan** | ASR、TTS、克隆、OCR 六工具 | 可补宿主 `textToSpeech` / `speechToText` provider；音频附件卡 | 复用 U Plan Key；工具与模型开关独立 | **P1 补强**。先让现有 TTS 产物可在会话播放，再接宿主原生语音功能 |
| **百度千帆 Token Plan** | 文本 / 视觉聊天 | 目录中有 OCR 等非聊天模型 | 当前只确认聊天权益；未找到 Token Plan 视频 / 语音官方权益 | **暂缓**。不要按模型名猜权益 |
| **百炼 Token Plan** | `qwen-image-3.0-pro` 生图 | `wan3.0-video`、`happyhorse-1.1-t2v/i2v/r2v`、`happywan`；`qwen-audio-3.0-tts-plus`、`qwen-audio-3.0-asr-flash`、实时语音 | 同一 `sk-sp-` Key；官方明确多模态模型计入 Token Plan Credits | **P1**。视频 + TTS / ASR 是最完整的订阅内扩展现状 |
| **Step Plan** | 文本 / 视觉聊天 | `stepaudio-2.5-tts`、`stepaudio-2.5-asr`、`stepaudio-2.5-realtime`、音色复刻 | 同一 Step Plan Key，`/step_plan/v1/...`；按开放平台金额折算套餐额度 | **P1**。先接非流式 TTS 与 ASR；实时语音需 WebSocket 生命周期 |
| **商汤 Token Plan** | `sensenova-u1.5-lite` 生图 | 未找到当前 Token Plan 视频 / 语音权益证据 | 当前只确认图像生成 | **保持现状**。U1 Pro 是企业白名单 API，不等于 Token Plan |
| **天翼 AI** | 文本 / 视觉聊天 | `Xing-Video2.1`、`Xing-Image2.0`、ASR、TTS、TeleOCR | 官方当前页给出 Bearer + `/v1/services/aigc/video-generation/video-synthesis` 与 `/v1/tasks/{task_id}`；旧仓库记录曾判 404 / 签名接口 | **P3**。先做只读目录与一次最小付费探针，确认当前 Key 的实际路由 |
| **WorkBuddy** | 文本 / 视觉聊天、签到、额度 | `hunyuan-image-alpha` / `hunyuan-image-alpha-edit` / `hy-image-3.5`；`kling-video-v3`、`minimax-video-h3` | 复用现有 WorkBuddy 账号池与 `/v2` transport；媒体模型来自 `/v3/config` 的媒体标签 | **P2**。社区实测完整；需补媒体目录读取、图片工具、视频异步任务 |
| **TRAE** | 文本 / 视觉聊天、签到、额度 | `seedream_5` 文生图 | 复用现有 Cloud-IDE-JWT、设备号与 SOLO headers；社区实测 `/api/ide/v1/tool_text_to_image` + `get_resource_url` | **P2**。文生图可做；视频不要仅凭端点存在开放 |
| **MiniMax Code** | M4 / M3.1 Flash / DeepSeek Flash 聊天 | 四档均含 H3 Image / 声音；Explore / Build / Scale 含 H3 视频 | M Plan 官方含这些能力，但当前连接器使用 OAuth access token + `sk-xxx` 占位；订阅 Key 是独立 `sk-cp-...` | **P4**。增加“订阅 Key”凭据或找到官方 Code 媒体端点，不能把 OAuth token 当 API Key |
| **KXYAI / Codex** | 独立插件已提供 `kxyai_image_generate`，支持静态图、GIF / SVG | 未找到视频接口证据 | kxyAI 网关 Key / Codex OAuth 由独立插件管理 | **保留现状**。避免重复工具和重复计费入口 |
| **Grok** | 独立 `dsh-grok-kit` 已提供图片 / 视频工具，默认关闭 | 插件首版视频为 `grok-imagine-video-1.5` 图生视频（6 / 10 秒、480p / 720p）；官方 API 另有文生、参考、编辑等模式 | 插件使用 xAI OAuth；官方 API 使用 API Key；账号资格与订阅扣费需实测 | **保留现状**。需要时在 Grok 插件开启，不在 UR 重写 |
| **Google One / Vertex** | AI Studio / Vertex 聊天 | `gemini-omni-1.2-flash`（Interactions）；Vertex `veo-3.1-generate-001` | AI Studio 走 Gemini API Key；Vertex 走 ADC / 项目 / 区域；消费者 Google AI Pro credits 不等于 API 额度 | **P4**。优先在 `dsh-google-one` 内加 Omni 视频工具；Veo GA 可能需 Provisioned Throughput |
| **Raccoon** | 免费 / 订阅聊天 | SenseNova U1 Pro 消费者端可用 | U1 Pro 对外 API 是企业白名单；当前 Raccoon 连接器没有公开媒体 API | **暂缓**。可研究内部端点，但优先级别低 |
| **Qoder CN** | 聊天 | Qoder Cloud Agents 官方 `ImageGen` / `VideoGen` | 当前连接器走本机 CLI / 推理网关，不是 Cloud Agents API；需另一套 Token 与权益 | **暂缓**。不要套用当前账号凭据 |
| **CodeArts** | 聊天、签到、额度 | 华为 MaaS `Qwen_Image`、`MiniMax-H3` 视频 | MaaS 使用独立 `Bearer MaaS_API_Key`；当前 CodeArts OAuth / DPoP 不是 MaaS Key | **暂缓**。如要做应作为独立 API Key 渠道 |
| **QuWork / QwenWork** | 聊天 | 未核实到内置生图 / 视频接口 | QwenWork BYOK 文档描述“QwenWork 调用客户服务”，不是向客户端开放媒体生成 | **未知**。需要官方接口或社区实测后再评估 |
| **白鹿 OpenAPI** | 聊天 | 未找到图片 / 语音 / 视频生成证据 | 当前只确认 OpenAI 兼容聊天与门户额度 | **不接入** |
| **按量 API（StepFun / 千帆 / 百炼）** | 三个独立按量聊天渠道 | 各平台标准 API 另有图像 / 语音 / 视频端点 | 与 Plan Key、Plan Credits 完全独立；标准 API Key 按量扣费 | **可选新渠道**。只在用户明确要按量媒体时接入，不能复用订阅 Key |
| **Devin / Kiro** | 聊天 | 未找到媒体生成服务证据 | 当前只有推理订阅 | **不接入** |

## 4. 关键协议速查

### 4.1 百炼 Token Plan

- 视频提交：`POST https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis`
- 必需头：`Authorization: Bearer <sk-sp-...>`、`X-DashScope-Async: enable`、`Content-Type: application/json`
- 请求体：`model` + `input.prompt` / `input.media` + `parameters.{resolution,ratio,duration,audio}`
- 查询：`GET https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/tasks/{task_id}`
- 状态：`PENDING` / `RUNNING` / `SUCCEEDED` / `FAILED` / `CANCELED` / `UNKNOWN`；成功后取 `output.video_url`
- TTS：`POST /api/v1/services/audio/tts/SpeechSynthesizer`，返回 `output.audio.url`
- ASR：`POST /api/v1/services/aigc/multimodal-generation/generation`，音频放在 `input.messages[].content[].input_audio.data`，返回 `output.text`

### 4.2 Agnes Video 2.5

- 创建：`POST https://api.agnes-ai.cn/v1/videos`
- 鉴权：`Authorization: Bearer <AGNES_API_KEY>`
- 请求体：`model: agnes-video-2.5`、`prompt`、`mode: text|keyframe|reference`、`seconds: "4".."12"`、`size: 720P|1080P|1K|2K`、`aspect_ratio`
- 查询：`GET https://api.agnes-ai.cn/agnesapi?video_id=<video_id>&model_name=agnes-video-2.5`
- 状态：`queued` / `in_progress` / `completed` / `failed`；完成后取顶层 `url`
- 注意：`id` / `task_id` 不是查询用的 `video_id`；媒体输入只接受公网 URL

### 4.3 Step Plan 语音

- TTS：`POST https://api.stepfun.com/step_plan/v1/audio/speech`，模型 `stepaudio-2.5-tts`，返回音频二进制
- ASR：`POST https://api.stepfun.com/step_plan/v1/audio/asr/sse`，模型 `stepaudio-2.5-asr`，SSE 返回文本
- 流式 TTS：`wss://api.stepfun.com/step_plan/v1/realtime/audio?model=stepaudio-2.5-tts`
- 实时语音：`wss://api.stepfun.com/step_plan/v1/realtime?model=stepaudio-2.5-realtime`
- 音色试听 / 复刻：`POST /step_plan/v1/audio/voices/preview`、`POST /step_plan/v1/audio/voices`

### 4.4 WorkBuddy

- 生图：`POST {chatBase}/v2/images/generations`；改图：`POST {chatBase}/v2/images/edits`
- 视频提交：`POST {chatBase}/v2/videos/generations`，返回 `data.id`
- 视频查询：`POST {chatBase}/v2/videos/tasks`，body `{task_id}`；`completed` 后取 `data.videos[].url` 与 `data.credit`
- 媒体模型：读取 `/v3/config` 的 `data.models`，按 `text-to-image` / `image-to-image` / `text-to-video` / `image-to-video` 标签筛选
- 视频参数：`seconds`、`resolution`、`enable_audio` 放在 `extra_parameters`；`watermark` 固定 `true`

### 4.5 TRAE

- 文生图：`POST /api/ide/v1/tool_text_to_image`，body 仅 `{prompt, image_size?}`，模型 `seedream_5`
- 取图：`POST /api/ide/v1/get_resource_url`，body `{uri_list:[<uri>]}`，返回 `url_map`
- 下载：直接 GET `url_map` 中的签名地址，**不带 Trae 头**
- 鉴权与设备头复用现有 `traeSOLOHeaders`；生图真实扣积分，默认关闭

### 4.6 天翼 AI

- 视频提交：`POST https://api-maas.teleai.com.cn/v1/services/aigc/video-generation/video-synthesis`
- 鉴权：`Authorization: Bearer <API_KEY>`
- 模型：`Xing-Video2.1`；支持文生、首帧、首尾帧、音频开关
- 查询：`GET https://api-maas.teleai.com.cn/v1/tasks/{task_id}`
- 下载：`output.video_url` 可能是相对签名路径，需要拼接 `https://api-maas.teleai.com.cn/aipaas-file/lm` 并保留签名参数

### 4.7 MiniMax M Plan

- 视频创建：`POST https://api.minimax.cn/v2/video_generation`
- 视频查询：`GET https://api.minimax.cn/v2/query/video_generation/{task_id}`
- 成功后取 `task.content.url`
- 当前文档示例使用普通 API Key；M Plan 订阅 Key 是否可调用全部媒体端点仍需一次真实探针，不能仅凭 FAQ 推断

### 4.8 Google Gemini Omni

- REST：`POST https://generativelanguage.googleapis.com/v1beta/interactions?key=<GEMINI_API_KEY>`
- 模型：`gemini-omni-1.2-flash`
- 请求体：`model`、`input`、可选 `response_format.{type:"video",aspect_ratio,resolution,duration}`
- 输出：REST 响应 `steps[].content[]` 中的 `{type:"video",mime_type:"video/mp4",data:"<base64>"}`
- 当前 `veo-3.1-generate-preview` 已于 2026-10-22 下线；不要按旧文档接入 preview ID

### 4.9 xAI Grok

- 创建：`POST https://api.x.ai/v1/videos/generations`
- 查询：`GET https://api.x.ai/v1/videos/{request_id}`
- 成功后取 `video.url`；下载 host 为 `vidgen.x.ai`
- 官方 API 使用 API Key；本机 `dsh-grok-kit` 使用 OAuth，二者不要混用

## 5. 推荐架构

### 5.1 把图像注册表泛化为媒体注册表

新增 `lib/media-registry.js`，保留 `image-registry.js` 作为图像适配层。渠道只声明数据，宿主负责注册工具与执行：

```js
{
  id: 'bailian',
  title: '阿里云百炼',
  resolveKey,
  isEnabled,
  image: { models, request, parse },
  audio: {
    tts: { models, request, parse },
    asr: { models, request, parse },
  },
  video: {
    models,
    submit(request),
    poll(taskId),
    download(url),
    parseSubmission(json),
    parseTask(json),
  },
}
```

共享执行器不按渠道名分支；协议差异全部放在规格里。继续遵守 `test/apikey-new-channel.test.mjs` 的“新渠道只加规格、不改共享层”纪律。

### 5.2 工具数量按模态收敛

建议保留现有 `image_generate` / `image_read`，新增：

- `audio_generate`：文本转语音，支持音色、语速、情绪、格式。
- `audio_transcribe`：本地附件 / 公网 URL 转文本。
- `video_generate`：文生视频、图生视频、首尾帧、参考素材。
- `video_task_status`：查询 / 恢复已提交任务，**不创建新任务**。

如果希望工具更少，可把 `video_task_status` 合并为通用 `media_task_status`，但不要将图像、TTS、视频塞进一个参数差异过大的工具。

### 5.3 异步视频任务管理

视频执行器应具备：

1. 提交前完成参数、模型、参考素材、尺寸、时长校验。
2. 创建 POST **不自动重试**；结果不明记录 `submission-unknown`，不能盲目重提。
3. 持久化安全任务记录：渠道、账号摘要、模型、提示词摘要、task id、状态、附件引用、创建 / 更新时间。
4. 不保存 API Key、OAuth token、签名下载 URL。
5. 轮询使用退避与整体截止时间；超时返回 task id，供 `video_task_status` 恢复。
6. 取消只停止本地等待，不承诺取消上游任务或停止计费。
7. 下载使用精确 host 白名单、禁止重定向、不带凭据、流式字节上限、MP4 魔数校验。
8. 按账号隔离任务；清理本地记录不取消上游任务。

Grok 插件的 `VideoTaskManager` 已实现大部分生命周期，可作为设计参考，但不要直接依赖另一个插件的内部模块。

### 5.4 附件与会话呈现

- 音频 / 视频使用 `attachments.saveFileStream`，返回真实 `file` 内容块。
- `FileAttachmentRef` 只含 `attachmentId` / `name` / `bytes`，不要写入不存在的 `mediaType` 字段；MIME 由 toolview 按工具声明或文件扩展名处理。
- 新增通用 `media-tool-view.js`：状态徽标、规格行、`<audio>` / `<video>`、下载、重试、恢复、详情折叠。
- 媒体下载走任务专用同源路由，校验 session / task / account；支持 Range 请求更利于手机播放。若使用 `/api/file`，必须明确 50MiB / 无 Range 限制。
- 不把临时签名 URL 发给模型或写入会话日志。

### 5.5 宿主原生语音注册

在 Agent 工具之外，把云知声、百炼、StepFun 注册为：

- `textToSpeech.register(...)`：供宿主朗读功能使用。
- `speechToText.register(...)`：供宿主语音输入使用。

这样同一份订阅 Key 同时服务“Agent 显式调用”和“宿主原生语音”，但 provider 的可用音色 / 语言必须来自上游目录，不凭空编造。TTS 若进入宿主注册表，需要把上游音频规范化为 `pcm-s16le`，或在该 provider 内完成转换。

### 5.6 设置与计费

- 每渠道增加“图像 / 语音 / 视频”独立开关，付费视频默认关闭并显示风险与计费说明。
- 模型目录保留上游媒体标签与 `videoGeneration` 配置（分辨率、时长、参考素材上限）。
- 实际扣费只读上游回执（如 WorkBuddy `credit`、百炼 Credits 用量）；不按模型名估算。
- 保存 Key 不自动开启媒体工具；开启模型提供方也不自动开启付费媒体。

## 6. 分阶段实施建议

### P0：证据探针（本轮未执行）

对每个候选做一次只读目录读取；在用户单独授权付费调用后，再做一次最小生成，记录：

- 当前账号是否真有权限；
- 实际请求 / 响应形状；
- 实际扣费与结算时机；
- 下载 host、有效期、格式、分辨率、时长；
- 取消 / 超时后的任务可恢复性；
- 水印与内容审核行为。

### P1：同 Key 快速扩展

1. **百炼 Token Plan**：视频生成 + TTS + ASR。
2. **Agnes**：Video 2.5。
3. **Step Plan**：TTS + ASR；实时语音后续再做。
4. **云知声**：TTS 产物附件化，并注册宿主语音 provider。

### P2：复用现有账号池

1. **WorkBuddy**：媒体目录、生图、图生图、视频异步任务。
2. **TRAE**：文生图。

### P3：天翼 AI

先复测 `Xing-Video2.1` 的 Bearer 异步路由，再决定图片 / ASR / TTS / OCR 的接入顺序。

### P4：独立凭据或归属插件

1. **MiniMax M Plan**：增加订阅 Key 凭据，接 H3 Image / H3 / Speech。
2. **Google One**：在归属插件中接 `gemini-omni-1.2-flash`；Vertex Veo 单列评估。
3. **Grok / KXYAI**：继续由现有插件负责，Unified Router 只做文档与入口说明，不重复实现。

### 暂缓

Raccoon U1 Pro、Qoder Cloud Agents、CodeArts MaaS、QuWork / QwenWork：先取得明确 API、Token 与授权边界，再进入实现。

## 7. 风险与验收清单

- 生成模型不得进入聊天模型选择器。
- 不把 OAuth token、消费者订阅额度、企业 API Key 混用。
- 创建 POST 不自动重试；轮询失败不换模型 / 渠道重提。
- 下载 URL 不落盘、不回显、不携带凭据。
- 保留上游水印 / AIGC 标识，不提供去水印开关。
- 视频任务截止时间必须早于宿主工具硬超时，确保能返回 task id。
- 商汤当前工具固定 `sensenova-u1.5-lite`，而本机目录缓存中的出图型号是 `sensenova-u1.6-lite`；旧模型是否仍可调用未实测，不能只凭工具已注册判定可用。
- 测试覆盖：请求构造、状态映射、下载白名单、字节上限、任务恢复、账号隔离、取消、附件流、会话卡亮暗 / 窄屏、实际扣费回执。
- 真实账号探针前不得宣称“该订阅可用”。

## 8. 主要证据

### 官方文档

- 百炼 Token Plan 视频：<https://docs.bailian.console.aliyun.com/zh/model-studio/token-plan-video-generation>
- 百炼 Token Plan 语音合成：<https://docs.bailian.console.aliyun.com/zh/model-studio/token-plan-speech-synthesis>
- 百炼 Token Plan 语音识别：<https://docs.bailian.console.aliyun.com/zh/model-studio/token-plan-speech-recognition>
- 百炼个人版权益：<https://docs.bailian.console.aliyun.com/zh/model-studio/token-plan-personal-overview>
- Agnes Video 2.5：<https://wiki.agnes-ai.cn/zh-Hans/docs/agnes-video-25>
- Step Plan 语音：<https://platform.stepfun.com/docs/zh/step-plan/integrations/audio-api>
- 天翼 Xing-Video2.1：<https://www.teleai.com.cn/doc/Im4Zp3LRtbMvyY8RiuUY/dRRAI3tnr4szrwlEF3bn>
- MiniMax M Plan FAQ：<https://platform.minimax.cn/docs/m-plan/faq>
- MiniMax 视频生成：<https://platform.minimaxi.com/docs/guides/video-generation>
- Google Gemini Omni：<https://ai.google.dev/gemini-api/docs/omni>
- Google Veo 3.1 当前状态：<https://docs.cloud.google.com/gemini/platform/models/video>
- xAI 视频生成：<https://docs.x.ai/developers/model-capabilities/video/generation>
- Qoder Cloud Agents 工具：<https://docs.qoder.com/cloud-agents/tools>
- 华为 MaaS 视频查询：<https://support.huaweicloud.com/model-call-maas/ShowMiniMaxH3VideoGenerationResult.html>

### 社区实测（非官方承诺）

- WorkBuddy 生图：<https://github.com/dingminhua/dsh-connect-workbuddy/blob/main/docs/IMAGE_GEN.md>
- WorkBuddy 视频：<https://github.com/dingminhua/dsh-connect-workbuddy/blob/main/docs/VIDEO_GEN.md>
- TRAE 文生图：<https://github.com/dingminhua/dsh-connect-trae>

### 本机源码

- 统一图像工具：`lib/image-tools.js`
- 图像注册表：`lib/image-registry.js`
- 云知声工具：`lib/unisound-tools.js`
- 图像会话卡：`src/client/image-tool-view.js`
- API Key 渠道契约：`docs/APIKEY-CHANNELS.md`
- 图像能力现状：`docs/IMAGE-CAPABILITIES.md`
- Grok 视频任务参考：`dsh-grok-kit/src/video-core.ts`、`dsh-grok-kit/src/video-tools.ts`
- DSH 附件接口：`@deepseek-ai/dsh-attachment/lib/types/index.js`
- DSH 语音注册表：`@deepseek-ai/dsh-text-to-speech`、`@deepseek-ai/dsh-experimental-speech-to-text`
- 工具契约：`/opt/dsh/node_modules/@deepseek-ai/dsh-tools/src/contracts.ts`
- keyed toolview：`/opt/dsh/node_modules/@deepseek-ai/dsh-client-ui-tool/src/client/contract/slots.ts`
- `/api/file`：`/opt/dsh/node_modules/@deepseek-ai/dsh-api-session-controller/src/media-references.ts`
- 本地附件实现：`/opt/dsh/node_modules/@deepseek-ai/dsh-attachment-local/src/index.ts`
