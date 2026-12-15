# 非文本模型 P2 研究：WorkBuddy / TRAE 账号绑定媒体

> 研究日期：2026-12-16
> 代码基线：`dsh-unified-router` HEAD `131f6f0`（worktree `media-p2-research`）
> 范围：WorkBuddy、TRAE 的图片 / 音频 / 视频能力；天翼 / MiniMax / Google 作为后续附记。
> 方法：只读仓库源码 + 官方文档 + 社区实测文档核对。**未调用任何付费生成 / 转写接口，未读取或输出凭据，未修改 profile。**
> 上游文档：[P1 研究](NON-TEXT-MODEL-INTEGRATION-RESEARCH.md)、[P1 设计](NON-TEXT-MODEL-INTEGRATION-DESIGN.md)、[设计审查](NON-TEXT-MODEL-INTEGRATION-DESIGN-REVIEW.md)。本文是 P2（账号池阶段）的实施前研究，不重复 P1 已落地的 API Key 媒体结论。
>
> 证据分级：**【官方】**= 厂商官方文档 / 公告；**【社区】**= 第三方插件实测记录（非官方承诺，可能随上游变更失效）；**【仓库】**= 本仓库源码事实；**【推断】**= 由上述证据推出、未经当前账号探针验证。

## 1. 结论速查

1. **P1 媒体基础设施已落地**：`media-registry` / `media-tools`（四工具）/ `media-task-store` / `media-intent-store` / `media-bindings` / `media-download` / `media-file-route` / `media-speech` 与 API Key 渠道的实例级媒体注册（`apikey-channel.js` 的 `resolveMediaContext` / `readMediaCatalog` / `refreshMedia`）均已存在。P2 不需要新建任务层，只需要把**账号绑定**的鉴权上下文接进现有执行器。
2. **WorkBuddy 生图 / 生视频协议证据完整**（社区实测 + 官方 CLI 文档确认能力存在），但**现有 transport 不能直接用于媒体创建**：vendor loader 有 401 自动重发，推理层有 429/额度耗尽换号。P2 必须先有固定账号、禁重放的媒体发送器（审查 P2-2，升级为该阶段 P0）。
3. **TRAE 文生图协议证据完整**（社区实测），是「POST 生成 → POST 取地址 → GET 下载」三步；**UR 现有 SOLO 头与社区实测头集不同**，兼容性未验证；下载 host（byteimg 签名域）未见精确记录，**白名单不能猜**。改图 / 视频无已验证通路，P2 不开放。
4. **图像执行器当前固定「Key + Bearer + 单 POST + 统一解析」**，无法表达 WorkBuddy 的账号签名 / URL 下载与 TRAE 的多步取图。P2 需在 `image-registry` / `image-tools` 增加**可选的内部账号绑定执行钩子**；公开 `image_generate` 契约（名称 / 参数 / 输出 / toolview）不变，vendor 位置形参（`qoder/qoderCn/trae/raccoon`）不变。
5. **媒体执行器 `fetchWithAuth` 当前只认 `context.key`（Bearer）**，不支持设计 §6.3 的 `{ id, fetch }` 账号上下文。P2 视频（WorkBuddy）接入前必须补 `context.fetch` 分支。
6. **有效媒体 provider 名单（`mediaProviders`）尚未实现**。P2 开放 pack 媒体（TRAE）前，必须在 `automation.status` 增加按模态名单，并贯通本文 §6 列出的 7 个触点；共用模式名单为空，客户端据此隐藏 pack 媒体开关。
7. **所有付费能力位在真实探针前保持关闭**（§8）。实现可以先行落地，但 `capabilities.media` 对应位、有效名单与工具候选都不得在探针前打开。
8. 后续渠道：天翼官方文档已给出 Bearer 异步视频路由（2026-12-10 更新），与仓库旧 404 实测记录冲突，**以当前 Key 探针为准**；MiniMax M Plan 官方确认套餐含 H3 Image / 声音 / H3 视频，但 **OAuth token ≠ 订阅 Key**，需独立凭据；Google Omni 文档仍在（`gemini-omni-1.2-flash`，新增 `delivery:'uri'`），归属 `dsh-google-one` 插件，UR 不重复实现。

## 2. 基线现状：P1 已落地与 P2 缺口

### 2.1 已落地（仓库事实）

| 模块 | 现状 |
|---|---|
| `lib/media-registry.js` | audio/video 注册表；`resolveContexts()` 返回带稳定 `id` 的上下文；`listUsableMediaProviders` 要求 `isEnabled(modality)` + 至少一个上下文 + 至少一个模型；候选按 `CHANNEL_SPECS` 顺序稳定排序 |
| `lib/media-tools.js` | 四工具常驻；`fetchWithAuth` **只加 `context.key` 的 Bearer**（L48–58）；`resolveLiveContext` 按 `credentialScope` 重解析比对；intent 预留 / 回执先落盘 / 未知只查不重发已实现 |
| `lib/media-download.js` | 精确 host 白名单（无子域名通配）、HTTPS、禁重定向、无凭据、流式限额、MP4 魔数；`UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS` 环境追加；**写入 `saveFileStream`（文件附件）** |
| `lib/apikey-channel.js` | 实例级媒体注册回调（`registerMediaProvider` / `isMediaEnabled` / `onMediaChanged`）；`resolveMediaContext` 返回 `{ id: keyScope(key), key }`；`readMediaCatalog` 与聊天目录同一次原始响应分流；签名变化注销重建 |
| `lib/media-providers/{agnes,bailian,stepfun,unisound}.js` | API Key 媒体规格（请求 / 解析 / 下载白名单） |
| `lib/automation-settings.js` | `audioTools` / `videoGeneration` 双闸（全局硬闸 × 渠道显式许可，`mediaEnabled` L211–216）；`imageGeneration` 保持全局专属；fail-closed；写入校验 `capabilities.media` |
| `lib/image-registry.js` / `lib/image-tools.js` | 统一 `image_generate`；条目形状 `{ id, title, image:{models,sizes,ratios,request}, resolveKey, isEnabled }`；`listUsableImageProviders` 要求 `isEnabled()` 且 `resolveKey()` 非空；`generate()` 固定 Bearer + 单 POST + `parseResponse`（OpenAI `b64_json` / DashScope 两形状） |
| 客户端 | `panels-core.js` 已有能力驱动的 `mediaAutomationRow`（audio/video）；`global-settings.js` 全局语音 / 视频行按 `caps.media` 显隐；`pack.js` 的 unifiedModels/maxMode 行已按 `automation.status` 名单 gating（L182/L191）——P2 媒体行沿用同一模式 |
| 规格 / 客户端占位 | `channel-specs.js` 中 WorkBuddy / TRAE **均未声明 `capabilities.media`**；`src/client/providers/workbuddy.js` L38、`trae.js` L14、`pack.js` L3 留有 P2 占位注释 |

### 2.2 P2 缺口（本文要回答的）

1. WorkBuddy / TRAE 的**账号绑定媒体发送器**（固定账号、禁重放、凭据代次校验）。
2. WorkBuddy **媒体目录分流**（`/v3/config` 的媒体标签与 `videoGeneration` 配置）。
3. 图像执行器的**内部账号绑定钩子**（多步取图 / URL 下载 / 账号签名）。
4. 媒体执行器的 **`context.fetch` 支持**。
5. **`mediaProviders` 有效名单**全链路（§6）。
6. 渠道 `capabilities.media` 声明与客户端 caps（探针后打开）。
7. 逐渠道尺寸 / 参考图 / 计费的本地校验与失败分类。

## 3. WorkBuddy

### 3.1 能力存在性（官方）

- 【官方】WorkBuddy Code CLI 工具参考列出 `ImageGen`（文生图 + 图生图）与 `VideoGen`（文生视频 + 图生视频），均「需要权限」：<https://www.workbuddy.cn/docs/cli/tools-reference>（同文亦见 <https://www.codebuddy.cn/docs/cli/tools-reference>）。**官方只确认产品能力与工具名，未公开 HTTP 端点契约**；端点协议来自社区对官方 CLI 的实测。
- 【官方】产品文档「设计创意」页确认首页办公场景有「生图生视频」入口，图片 / 视频 / 品牌素材由该入口生成；成长计划任务含「成功生成图片或视频」奖励 Credits：<https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Design-Idea>。
- 【官方公告，新闻转载】Hy3 限时免费体验**不含多模态**：用 Hy3 提出图像 / 视频生成需求时系统切换到对应多模态模型，**按正常规则消耗积分，不纳入免费范围**（2026-08-04）：<https://m.chinaz.com/ainews/30102.shtml>、<https://m.sohu.com/a/1058671774_115088/>。→ 媒体生成是付费积分面，免费档聊天权益不覆盖。

### 3.2 生图 / 改图协议（社区实测）

来源：`dingminhua/dsh-connect-workbuddy` 的 [IMAGE_GEN.md](https://github.com/dingminhua/dsh-connect-workbuddy/blob/main/docs/IMAGE_GEN.md)（2026-10-21 取证，2026-10-25 跨区复测，2026-11-12 issue #241 水印 / v3.0 取证；取证版本 4.13.2）。

| 项 | 事实 |
|---|---|
| 端点 | 文生 `POST {chatBase}/v2/images/generations`；改图 `POST {chatBase}/v2/images/edits`。CN `chatBase = https://copilot.tencent.com`（`www.workbuddy.cn` 同集群另一入口，两处都答 200） |
| 请求体 | 按官方 CLI `buildBaseRequestBody` 分支：`hunyuan-*` → `{model, prompt, size, n:1}`（**只加 n，不加 response_format**）；`gemini-*` → `{model, prompt, size}`；其它 → `{model, prompt, size, response_format:'b64_json'}` |
| 响应 | `{code, msg, requestId, data:{created, data:[{url|b64_json}], usage:{credit}}}`；HTTP 200 也可能 `code !== 0`；实扣读 `data.usage.credit` |
| 产物 | CN 为 **24h 有效 COS 签名 URL**（`q-sign-time` 起止各 24h），实测 host `ai-corpus-backup-1258344699.cos.ap-beijing.myqcloud.com`；国际区为 ap-singapore 桶。**不是 base64**（除非模型分支回 b64_json） |
| CN 目录模型 | `/v3/config` 的 `data.models` 按标签筛：`hunyuan-image-alpha`（`text-to-image`）、`hunyuan-image-alpha-edit`（`image-to-image`）。聊天目录投影（cli agent 名单）**不含媒体行** |
| 目录外模型 | `hunyuan-image-v3.0` 不在 `/v3/config`，是官方 CLI 写死的文生图兜底；实测可用、**无水印**、约 11.1–11.31 积分/张（alpha 约 5.71–6.11）；边长 512–2048、总像素 ≤1024²；**在 `/v2/images/edits` 上静默忽略输入图**（照常扣费），`hunyuan-image-v3.0-edit` 不存在（14401）→ 只可登记文生图 |
| 尺寸 | alpha：边长 512–2560、总像素约 419 万（2560x1600 通过，2560x2560 拒）；v3.0：≤1048576 px，竖版 1024x1536 被等比缩成 836x1254。**尺寸上限按选中模型算，不是全局常量** |
| 改图输入 | 归一成 data URL（不缩放 / 不转格式），社区工具单张上限 8 MB；模型按 `image-to-image` 标签组校验，文生模型去改图直接本地报错 |
| 水印 | 网关落盘后处理（`aigc-processed/` 前缀，右下角「AI生成 WORKBUDD>」固定像素块）；`watermark:false` / `extra_parameters.watermark:false` / `LogoAdd:false` 全部无效；**上游无去水印开关**，唯一等价路径是换无水印模型（更贵、尺寸更小）→ UR 不做去水印开关，是否补 v3.0 候选须用户显式选择且探针后 |
| 请求头 | 社区 `imageHeaders()`：`Authorization: Bearer <accessToken>` + `X-Product: SaaS` + `X-Requested-With` + UA + 每请求新 UUID 的会话头；**刻意不带 Origin/Referer**。与仓库 vendor `sign()` 头集（§3.5）大体同源但不完全一致 |
| 失败分类 | 401/403→AUTH、404→NO_ROUTE、429→RATE_LIMIT、其它→UPSTREAM（抽信封 msg）；冷却只对真发过请求的失败生效；参数错 / 未登录 / 无模型不冷却 |
| 计费锚点 | CN alpha 约 5.71–6.11 积分/张；国际 `hy-image-3.5` 0.03（2026-10-25）与 2.16（2026-11-12，带水印）两次读数不一致——**单价随时间 / 活动变化，只作量级参考，实扣以 `usage.credit` 回执为准** |

### 3.3 生视频协议（社区实测）

来源：[VIDEO_GEN.md](https://github.com/dingminhua/dsh-connect-workbuddy/blob/main/docs/VIDEO_GEN.md)（2026-10-25 取证）；补充：`haohaomin/workbuddy2api-panel` / `misakano7545/workbuddy2api-panel` README（2026-11-04 CN 池实测）。

| 项 | 事实 |
|---|---|
| 提交 | `POST {chatBase}/v2/videos/generations` → 信封 `data.id` 即 task_id；**异步任务，不是同步请求** |
| 轮询 | `POST {chatBase}/v2/videos/tasks`，body `{task_id}`；`status==='completed'` 取 `data.videos[].url` 与 `data.credit`；`failed` 终态；其它（pending/running/未知）继续；空 videos 当未完成 |
| 请求体 | 公共 `{prompt, model, seconds, negative_prompt, watermark:true}`；首尾帧加 `image_url`/`last_image_url`（**不传 aspect_ratio**）；`extra_parameters:{resolution, enable_audio}`；文生可带 `aspect_ratio`（16:9/9:16/1:1）；参考模式 `reference_images/videos/audios`（每项包一层对象） |
| CN 模型 | `kling-video-v3`、`minimax-video-h3`，各带 `text-to-video` + `image-to-video` 双标签 |
| 模型级配置 | `videoGeneration`：`resolutions[]` / `defaultResolution` / `defaultSeconds` / `minSeconds` / `maxSeconds`；minimax-video-h3 另声明 `maxReferenceImages:9` / `maxReferenceVideos:3` / `maxReferenceAudios:3` / `maxReferenceMaterials:12` / `allowMixedReferenceMaterials:true` / `framesExclusiveWithReferenceMaterials:true`。**部分 CN 账号条目只有 `{id,name,tags}`，没有 videoGeneration** |
| 缺配置策略 | 社区：时长 / 分辨率**拿不到清单就原样透传**交上游判（不盲拒）；从上游拒绝文案学区间（`supported range: 4-15 seconds`，code 14407）按区域+模型记进程内缓存；**参考素材能力未声明则本地拒**（可能被静默忽略后照常扣费） |
| 计费 | **提交只算受理，实扣在 completed 后由 `data.credit` 给出**；submit 受理即视为已花钱；poll/下载失败也视为已花钱。实测：minimax-video-h3 14.29 积分/秒（文生/图生同价）；kling-video-v3 图生 17.14/秒、文生 25.71/秒；另一社区源 kling 4s 请求实出 5s、102.86 积分、约 473s |
| 产物 | H.264(avc1)+AAC、24fps；实测分辨率仅 1280x720 / 1344x768；实际时长=整数帧/24fps（请求 5s 实出 5.09–5.17s）；`enable_audio:true` **不保证有音轨** |
| 下载 | 逐条 GET 视频 URL（签名直链）；workbuddy2api 实测**视频签名约 12h 有效**（与生图 24h 不同源，需探针确认）；**`usage` 只在第一次查到 completed 时返回**，重复查询无 usage（kling 连 size 都不回）→ 任务记录必须在首次 completed 落 usage |
| 输入图 | **必须 data URL**：传 COS 原始 URL → invoke model error（PR #145）；对 COS 签名 URL 发 HEAD → 403（签名只覆盖 GET）→ 读参考图一律 GET 下载转 data URI |
| 超时层级 | 轮询 540s < 工具 570s < 宿主 600s，**顺序不变式**（宿主计时器先落地会丢 task id）；UR 对应 `media-tools` 的 `foregroundMs`/`taskTimeoutMs` 与宿主工具超时 |
| 上游容忍度 | workbuddy2api 实测上游**不校验** aspect_ratio/resolution（4:3、999x999 都能提交出片）——与 dsh-connect 的本地严格校验是两种策略；UR 取保守本地校验 + 缺配置透传，不依赖上游容忍 |
| REJECTED | 提交阶段 4xx（如 14407 时长越界）= 任务未建、未扣积分 → 不冷却、改参可立即重试；与 UPSTREAM（已花钱）严格区分 |

### 3.4 媒体目录分流问题（仓库事实 + 决策点）

- 【仓库】vendor `liveModels()`（`vendor/workbuddy/index.mjs` L4341–4410）只取 `/v3/config` 中 **cli agent 名单 + `custom:` 企业模型**，媒体行（带 `text-to-image` 等标签、不在 cli 名单）被丢弃；vendor 全文**没有任何媒体标签 / videoGeneration 解析**。
- 【仓库】管理器 `collectModels()`（`lib/workbuddy.js` L1509）经 `pluginObject.provider.models(provider,{auth})` 拿投影后的聊天目录，**拿不到原始 `/v3/config` 响应**。
- 【社区】dsh-connect 的做法是**另发一次只读 GET /v3/config**（5 分钟缓存），如实登记「每次冷缓存多一次请求」。
- 【推断 / 决策点】设计 §6.2 要求「复用同一份响应分流」。两条路：
  - **A（推荐）**：vendor 增加一个**窄导出**（如 `_internal.liveConfig(site, a)` 或 `provider.models` 的可选原始响应回调），管理器在同一次 `/v3/config` 上同时做聊天投影与媒体分流。vendor 已在仓库内维护（有回移先例），additive 导出可行，但须遵守「不复制插件内部逻辑」与上游同步纪律。
  - **B（兜底）**：管理器经固定账号 transport 自发一次只读 `GET /v3/config`（独立媒体缓存 + TTL），与社区同策。代价是冷缓存多一次只读请求（不花积分），优点是零 vendor 改动。
  - 无论 A/B：**媒体解析失败只回落媒体缓存，不影响聊天目录**；媒体行不进聊天 `models[]`、不触发推理适配器；`mergeFreeTierRows` 只处理聊天价格行，与媒体无关。

### 3.5 可复用的账号 / 凭据接口（仓库事实）

`lib/workbuddy.js`（自管多账号，**不走 channel-pack 账号池**）：

| 接口 | 形状 / 语义 | 媒体复用方式 |
|---|---|---|
| 账号索引 | `UNIFIED_ROUTER_WORKBUDDY_ACCOUNTS`：`[{id, credentialRef, name, uid, enterpriseId, createdAt, enabled}]`，`id = workbuddy-<8hex>`，上限 8 | 媒体上下文的稳定身份 = `accountId` |
| 每账号凭据 | `UNIFIED_ROUTER_WORKBUDDY_ACCOUNT_<6HEX大写>`，`sanitizeAuth` 白名单（access/refresh/expires/uid/domain/enterpriseId/plan/machineId…） | 不读原文进媒体层；经 `readAccountAuth` 取 auth 交 vendor |
| `accounts(status, strict)` / `activeAccounts()` / `firstReadyAccount()` | 索引串行队列 + 业务租约（`scopeFor` 代次 / permission）；`enabled !== false` 且凭据可解析 | `listMediaAccounts()` 的基础；媒体固定账号取 firstReady 或显式指定 |
| `readAccountAuth(entry, strict)` | 凭据读取 + sanitize；损坏 / 不可读区分 | 媒体发送前校验 |
| `pluginFor(accountId)` / `clientFor({accountId, credentialRef, expectedRaw, scope})` | **每账号一个插件实例**；`client.auth.set` 只回写本账号引用（代次 + 旧值 CAS，账号已删不复活） | 续期回写隔离直接复用，媒体不另写凭据 |
| `transportFor(entry, dispatchRequest)` | `plugin.auth.loader(getAuthFor(entry), {dispatchRequest})` → `transport.fetch` | **不能直接用于媒体创建**（见 §3.6） |
| `assertAccountCurrent(entry, {enabled, run})` | 出站前同一回调内核对索引 / credentialRef / 停用 / 代次 | 媒体出站前复用（账号已变化 → 拒绝，不换号） |
| `getInferenceFetch(...)` | 429/14018 耗尽换号 + 冷却记账 + 智能选号 | **媒体禁用**（换号 = 换计费身份 + 重发） |
| `workbuddy-balance.js` `balanceForModel` / `buddyCreditReading` | 积分窗口读数（used 是百分比） | 媒体计费展示 / 低余额避让可复用快照，不发上游 |

### 3.6 transport 重放风险（审查 P2-2，仓库事实）

- 【仓库】vendor loader `fetch`（L4732–4900）：`send()` 遇 401 → `reissued()` 续期 → **原 body 再发一次**（`renewed` 只许一次）。对聊天幂等无害；对**媒体创建 POST**，若首次请求已被上游受理但回执丢失 / 401 语义异常，重发可能重复建任务 / 重复扣费。
- 【仓库】`getInferenceFetch` 的 429 / 额度耗尽换号：媒体任务绑定创建账号，换号后轮询身份不一致，且等于重发创建。
- 【仓库】vendor `freeOnly()`（magpie option）：对任何带 `model` 的 JSON body 生效，非免费模型**本地拒绝**（`notFree`）。媒体模型都是付费行 →  free-only 开启时媒体请求会被本地挡下。这是合理的「不花积分」语义，但必须给**明确错误文案**，不能静默。
- 【仓库】vendor 对非聊天 body **不 gzip**（`isCompletion` 判 `/chat/completions`；images API gzip 会 400 11101）——媒体请求体必须保持plain JSON，现有 transport 已满足。
- **结论**：P2 必须新增**固定账号、禁重放**的媒体发送路径。最小改动候选：
  - vendor `auth.loader` 增加**可选 options 字段**（如 `replayOn401: false`），缺省保持现行为；或
  - vendor 窄导出一个「只签名、单次发送」的 `signedFetch`（复用 `sign()`/`current()`，不含 `send()` 的 401 重发）。
  - 两者都不是位置形参变更；`dispatchRequest` 仍可用于出站前账号当前性校验（它包裹每次实际发送，但**挡不住 loader 内部的 401 重发**，所以不能只靠它）。
  - 续期策略：媒体发送**前**允许按过期时间静默续期（vendor `current()` 已做）；**出站后**任何失败都不重发创建，结果不明按 `submission-unknown` 只查不重提（与 P1 视频纪律一致）。

### 3.7 计费 / 免费额度边界

- 【官方 + 社区】媒体生成消耗 WorkBuddy 积分（Credits），与聊天免费档（`hy4flash` 促销 0 倍率 / 每日 token 窗口）**不是同一权益面**；免费档聊天权益不覆盖媒体。
- 【社区】实扣只认回执：生图 `data.usage.credit`、视频 completed 的 `data.credit`；**目录、套餐名、社区单价都不能替代当前账号结果**。
- 【社区】部分账号 `/v3/config` 无 `videoGeneration` 配置 → 权益 / 参数清单**逐账号**，媒体目录必须按账号读取，不能跨账号复用一份「媒体模型清单」当权益证明。
- 【推断】每日签到赠分可用于媒体（积分池同一），但签到额度规则以官方成长计划页为准；UR 不在媒体路径里做任何「免费」断言。

## 4. TRAE

### 4.1 能力存在性（官方）

- 【官方】TRAE 文档「关联豆包会员订阅」：**豆包订阅额度仅适用于 Seed 系列模型，不能用于生成图片、视频等能力**；图片 / 视频生成消耗 TRAE 积分：<https://docs.trae.cn/ide_link-doubao-subscription>。→ 官方确认 TRAE 存在图片 / 视频生成能力且走 TRAE 积分面。
- 【官方论坛，技术支持口径】TRAE IDE 聊天模型不支持文生图；TRAE Work（原 SOLO）可通过图片生成 Skill 实现（2026-08）：<https://forum.trae.cn/t/topic/173060>。**论坛不是 API 文档**；`/api/ide/v1/tool_text_to_image` 契约来自社区实测。
- 【推断】UR 的 TRAE 渠道是 CN 个人版 OAuth 账号池；企业版租户网关与国际版是不同计费面，社区未测，UR 不开放。

### 4.2 文生图协议（社区实测）

来源：`dingminhua/dsh-connect-trae` [README](https://github.com/dingminhua/dsh-connect-trae)（2026-10-25/26 活体探针）与源码 `src/image-gen-trae.ts` / `src/image-tool.ts` / `src/protocol.ts`。

| 项 | 事实 |
|---|---|
| 端点 | `POST {chat}/api/ide/v1/tool_text_to_image`（SSE 变体 `..._stream`，事件名小写 heartbeat/result/done）；CN chat host 与 UR `TRAE_AGENT_HOST` 同为 `https://trae-api-cn.mchost.guru` |
| 模型 | 服务端固定 `seedream_5`；**请求体没有 model 字段** |
| 请求体 | **只有 `{prompt, image_size?}`**；多带已知字段（`mode_type`/`request_type`/`chat_mode`/`session_id`/`access_type`/`image_urls`/`watermark`）→ 网关 400 空 body；未知字段被忽略 |
| 成功响应 | 扁平 `{"message":"success","uri":"tos-cn-i-…/cn/<uid>/gen_image/<ts>_<hex>_jpeg_1920x1920"}`，**没有 `{code,msg,data}` 信封**；业务失败扁平 `{code:3003,message}` |
| 尺寸 | `WIDTHxHEIGHT` 或预设 `2k`/`3k`/`4k`（`square`/`square_hd`/`landscape`/`portrait` 服务端也翻译）；总像素 ∈ **[3686400, 16777216]**；缺省 1920x1920；过小（1024x1024）→ code 3003 **不扣费** |
| 取图 | **两步、零额外计费**：`POST /api/ide/v1/get_resource_url`，body **只能** `{"uri_list":["<key>"]}`（`{uri}`/`{path}`/`{resource_uri}`/`{uris:[…]}`、GET `?uri=` 都只回 200 + 空 `url_map`）→ `{"url_map":{"<key>":"<byteimg 签名 URL>"}}`；再 GET 签名地址（**不带任何 Trae 头**，签名在 query，带 `x-expires`）拿字节（实测 image/jpeg、头 ffd8ffe0） |
| 签名过期 | 重新 `get_resource_url` 解析即可，不重新生成、不扣费 |
| **GET 陷阱** | 对创建路径发 GET（`?prompt=&image_size=` + x-ide-sign）**不是取图，是又一次生成**：同 (prompt,size) 紧接着 GET 回另一个 uri、27s、零像素、再扣一张（两次共约 17.6）。**媒体路径绝不对创建端点发 GET** |
| 计费 | CN 个人版 1920x1920 一张约 8.8 积分；**响应通常不回传 credit 数字**（解析器兼容若出现），实扣以 TRAE 额度面板为准 → 工具输出 `usage` 缺席不写 |
| 请求头 | 社区用 `buildTraeHeaders(credential, identity, {profile:'model-detail'})`：`Cloud-IDE-JWT` + `X-Ide-Token` + `x-plugin-channel: icube-ai` + `x-app-id: 6eefa01c-…`（TraeWork 桌面 UUID）+ 设备 identity 头 + trace 头 + `Accept: application/json`。**与 UR `traeSOLOHeaders` 不是同一头集**（见 §4.4） |
| 失败语义 | `IMAGE_UNAVAILABLE` = 图已生成、积分已扣、字节取不回 → 进冷却，**不自动重试**（重试 = 再买一张）；参数错 / 未登录 / 尺寸非法不冷却 |
| 改图 | 需先走 TOS 上传预签名，社区无此链路 → **P2 不开放 references** |
| 视频 | `tool_text_to_video_stream`（SSE-only），模型 `seedance2-fast`，常量留档但**未暴露**；需轮询素材结果，是另一条异步管线 → **P2 不开放** |
| 区域 | 仅 CN 个人版实测；企业版 / 国际版未测，社区不提供 |

### 4.3 可复用的账号 / 凭据接口（仓库事实）

TRAE 是 **pack 渠道**（channel-pack 账号池），与 WorkBuddy 自管索引不同：

| 接口 | 位置 | 媒体复用方式 |
|---|---|---|
| `AccountPool.findAccount(id)` / `listAccountsByProvider('trae')` | `vendor/channel-pack/src/account-pool.ts` | 媒体固定账号来源；`ProviderAccountEntry.id` 是稳定身份 |
| `credentialLeaseForAccount(accountId, ref)` / `isAccountCredentialLeaseCurrent(lease)` | 同上 | 出站前代次校验；账号删除 / 重登 → 租约失效 → 拒绝 |
| `writeAccountCredential(lease, value, expectedValue)` | 同上 | 续期回写 CAS（媒体不另写） |
| `pooledCredentials(context, TRAE, trae)` 的 `refreshAccount(accountId, ref, generation)` | `src/backend/providers/pool-credentials.ts` | **发送前**静默续期（显式绑定账号 / ref / 代次，绝不续期后重新选号） |
| `TraeAuth.refreshAccountCredential(ref, pool, id, expectedGeneration)` | `vendor/channel-pack/src/trae-auth.ts` | 同上底层 |
| `traeSOLOHeaders(credential, product, stream)` / `traeWireDeviceId` / `traeNeedsRelogin` / `isTraeExpired` / `isTraeRefreshable` | `vendor/channel-pack/src/trae.ts` | 头构造候选（兼容性待探针）；设备指纹每账号固定、15 位数字 X-Device-Id；旧身份凭据标 reloginRequired → 媒体跳过 |
| `TRAE_AGENT_HOST` / `TRAE` product | `vendor/channel-pack/src/trae-product.ts` | 端点基址 |
| `ProviderContext.accountForRefresh` | `src/backend/providers/context.ts` | 刷新路径 |
| `fetchTraeCreditBalance` / `fetchTraePayStatus` | `vendor/channel-pack/src/trae-credits.ts` | 积分余额 / 订阅身份（展示与低余额避让，只读快照） |

**推理适配器的以下行为媒体禁用**（`trae-adapter.ts` L1270–1335）：401 `renewActive('auth')` 后**重发**、限流换号（`pool.getAvailableAccount` + tried）、hard-plan 通道回退。媒体创建 POST 出站后绝不重发；续期只允许在出站前。

### 4.4 头集差异与未决项（推断）

- 【仓库】UR `traeSOLOHeaders`：`Authorization: Cloud-IDE-JWT` + `X-Cloudide-Token` + `X-Ide-Token` + `X-Uid` + `X-App-Id: ono9krqynydwx5`（CN IDE 3.4.32 客户端号）+ `X-Ide-Version-Code: 20260917` + 15 位 `X-Device-Id` + `X-Machine-Id` 等。
- 【社区】生图实测头集：`Cloud-IDE-JWT` + `X-Ide-Token` + `x-plugin-channel: icube-ai` + TraeWork UUID app-id + identity / trace 头，**没有 X-Cloudide-Token / X-Uid**（model-detail profile）。
- 【推断】两者都带 `Cloud-IDE-JWT`，生图端点**可能**接受 UR SOLO 头；但 app-id / plugin-channel / 版本码不同，网关是否按客户端身份校验未知。**P1 研究 §4.5「复用现有 traeSOLOHeaders」是推断，不是实测结论**。探针必须验证：UR 头集 → 200？缺哪些头被拒？是否必须 icube-ai channel？
- 【未决】byteimg 签名 URL 的**精确 host** 未见记录（README 只写「byteimg 签名 URL」）。UR 下载白名单是精确 host（无通配），**不能按 `*.byteimg.com` 猜**。探针前该能力位关闭；探针后把实测 host 写进规格白名单（多 CDN 域则逐一登记）。

## 5. 后续渠道附记（P3 / P4）

### 5.1 天翼 AI（P3）

- 【官方，2026-12-10 更新】Xing-Video2.0（模型名 **Xing-Video2.1**，算法编码 8005400045）：`POST https://api-maas.teleai.com.cn/v1/services/aigc/video-generation/video-synthesis`，`Authorization: Bearer <API_KEY>`；异步 `output.task_id` / `task_status`（PENDING/RUNNING/SUCCEEDED/FAILED/UNKNOWN）；查询 `GET /v1/tasks/{task_id}`；下载在 `output.video_url` 前拼 `https://api-maas.teleai.com.cn/aipaas-file/lm`，**X-Amz-* 签名参数原样保留**；计费 Token = `usage.output_video_duration` × 1.5；resolution 720P/480P、duration [5.0,15.0]、首尾帧各 1 张公网 jpg/png；`parameters.watermark` 控显式水印（默认 false，隐式水印始终嵌入）、`parameters.audio` 默认 true；**403 = 该 appid 未订购该算法**；业务校验失败 HTTP 200 + code 10903。来源：<https://www.teleai.com.cn/doc/Im4Zp3LRtbMvyY8RiuUY/dRRAI3tnr4szrwlEF3bn>。
- 【仓库】`docs/APIKEY-CHANNELS.md` 天翼节（2026-12-12 实测）：旧文档的 `/v1/async` + `/v1/asyncResult/query` 在 api-maas 网关 404；另有 `X-App-Key` + HMAC 签名认证文档。**旧实测测的是旧路径，不是当前官方 Bearer 路径** → 冲突未解决，当前 Key 是否已订购视频算法未知。
- 【结论】P3 先做一次只读目录 / 订购状态核对 + 用户授权的最小付费探针，确认 Bearer 路由与 403 边界，再决定图片 / ASR / TTS / OCR 顺序。能力位保持关闭。

### 5.2 MiniMax M Plan（P4）

- 【官方】M Plan FAQ（<https://platform.minimax.cn/docs/m-plan/faq>，本次核对）：四档均含 **H3 Image + 声音模型**；Explore/Build/Scale 另含 **H3 视频 + H3 Image Highspeed**；图片 / 视频模型在 Go/Explore/Build **仅消耗周额度**；**MiniMax Code 登录即享权益，无需订阅 Key；其它工具需订阅 Key**；订阅 Key 与普通按量 Key **独立不可混用**；「已有按量计费价格的 API 端点会按对应按量计费价格扣减套餐内 M Plan 额度」；额度查询 `GET https://api.minimax.cn/backend/account/token_plan/remains_percent`（Bearer 订阅 Key）。
- 【仓库】`minimax-code` 连接器用 OAuth 设备码 + `sk-xxx` 占位（`docs/MANAGED-CHANNELS.md` §6），**不是订阅 Key**；签到赠分不适用 H3 / H3 Image。
- 【结论】官方 FAQ 支持「订阅 Key 可调媒体端点」的推断，但**当前 OAuth token 不能当订阅 Key**。P4 需新增独立订阅 Key 凭据（或找到官方 Code 媒体入口），再做探针。能力位保持关闭。

### 5.3 Google（P4，归属插件）

- 【官方，本次核对】Omni 文档仍在（重定向至 <https://aistudio.google.com/docs/omni>）：`gemini-omni-1.2-flash` + Interactions API；`response_format={"type":"video","delivery":"uri"}` 可取 >4MB 视频（默认 720p，总时长 ≤30s）——比 P1 记录多出 `delivery:'uri'` 下载形态。
- 【结论】媒体工具应在 `dsh-google-one` 内实现；UR 不重复实现、不跨插件运行时耦合。Veo GA / Provisioned Throughput 另列评估。

## 6. P2 有效媒体 provider 名单：全链路贯通

设计 §4.2 / §13 与审查 P1-5 要求：静态 `caps.media` 不等于后端已挂载；开放 pack 媒体前必须有按模态有效名单。现有 `unifiedModelProviders` / `maxModeProviders` 是现成模板，**7 个触点缺一不可**：

| # | 触点 | 位置（基线行号） | P2 改动 |
|---|---|---|---|
| 1 | 名单计算 | `lib/web-host.js` L600–602 | 新增 `mediaProviders = { image:[...], audio:[...], video:[...] }`。pack 渠道（TRAE）仅 `config.backend === 'standalone'` 且媒体 provider 实际注册时入选；共用模式恒空。WorkBuddy / API Key 由 UR 自装配，按注册表实际条目入选 |
| 2 | 直接 RPC 回包 | `lib/web-host.js` `automationService.call` L978（status）与 L1001（setConfig） | 两处返回值都带 `mediaProviders` |
| 3 | 公开投影 | `lib/settings-providers.js` `publicAutomationStatus` L365–371；`lib/web-host.js` `publicResult` L421 | 按模态做「`capabilities.media` ∩ 来源数组」过滤（与 unifiedModelProviders 同口径），逐 id 校验字符串 |
| 4 | 快照资源 collect / restore | `lib/web-host.js` `resources.set(automationKey)` L1039–1044 | collect 经 publicAutomationStatus；**restore 必须重新注入当前 live 名单**（旧缓存可能早于本次装配，不能让旧快照把已挂载媒体显示成未挂载，反之亦然） |
| 5 | 写后乐观补丁 | `lib/web-host.js` `automationSettings.onChange` L856–858 | patch 带 `mediaProviders`（与 quotaProviders/unifiedModelProviders/maxModeProviders 并列） |
| 6 | quotaReporter.peek | `lib/web-host.js` L1048 | 该特例只供额度推送读 config/unifiedModelProviders；**媒体名单不参与额度推送**，可不动（保持最小改动），但须在测试中钉住「peek 不泄露 / 不依赖 mediaProviders」 |
| 7 | 客户端收编 | `src/client/core.js` `automationFrom` L605–606 模式；`store/sync.js` L86–89 消费 | 新增 `mediaProviders` 逐模态数组过滤（`providerById` 存在性）；缺席按空处理（旧宿主兼容） |

**客户端消费**：`pack.js` 的 TRAE 媒体行 / 开关、`workbuddy.js` 的媒体行，沿用 L182/L191 的 gating 模式——`caps.media?.<modality> === true && state.automation?.mediaProviders?.[modality]?.includes(id)` 才显示；名单缺席（旧快照）时**隐藏 pack 媒体开关**（fail-closed，与 unifiedModelsMode 的「缺席不拦」相反，因为媒体是付费面）。

**语义决策（建议，待实施确认）**：
- 名单 = **已注册（mounted）**，不是「此刻有凭据（usable）」。注册是装配事实，凭据可用性在工具执行时经 `listUsable*` 现算；避免 status 采集做凭据 I/O。
- 名单是**动态**的（懒加载管理器、账号增删、开关切换都会改变注册表），与 boot 静态的 maxMode 名单不同：触点 1 应在采集时读注册表（`listImageProviders()` / `listMediaProviders(modality)`），触点 4/5 注入 live 值。
- 图像模态名单包含 legacy API Key 生图渠道（agnes/bailian/sensenova）与新增账号绑定渠道；客户端**不**用图像名单 gating legacy 工具（legacy 仍走全局 imageGeneration + toolsEnabled），名单只用于设置页展示与 pack 媒体 gating。
- 不新增 RPC 方法、不改 `KIND_METHODS` / `HOST_INTERNAL_METHODS` / `INVALIDATE_RULES`（`automation.setConfig` 已属 automation 类别，`settings-providers.js` L479–484）。

## 7. 内部 account-bound media hook 的最小形状

约束：**不新增 vendor 位置形参**（`VENDOR_SLOT_ORDER` 保持 `qoder/qoderCn/trae/raccoon`）；**不改公开 `image_generate` 契约**（名称 / 参数 / 输出 schema / toolview 键）；共享层不按渠道名分支；additive、缺省走 legacy 路径。

### 7.1 图像钩子（`image-registry.js` / `image-tools.js`）

现状：`generate()` = validate → `resolveKey()` → 读参考图 → `spec.request(params, images)` → `fetchImpl(url, {Bearer key})` → `parseResponse`（b64 两形状）→ stripPngMetadata → saveImage → 结果。WorkBuddy（账号签名 + URL/b64 双形状 + COS 下载）与 TRAE（三步 + 无凭据下载）都塞不进这条固定管线。

**最小 additive 形状**（命名实施时定，语义如下）：

```js
// 注册条目新增可选字段（legacy 条目完全不变）：
registerImageProvider({
  id, title,
  image: { models, sizes, ratios,
    request?,            // legacy 必填；有 execute 时可省
    execute?,            // 新增：账号绑定执行钩子
  },
  resolveKey?,           // legacy 可用性判据
  resolveContext?,       // 新增：async () => ({ id }) | null，账号绑定可用性判据
  isEnabled,
})

// execute 契约：
image.execute(params, images, { signal })
  → Promise<{ bytes: Buffer, mediaType: string, usage?: { credits? } }>
```

- `execute` 存在时，`generate()` 把「请求构造 + 出站 + 响应解析 + （必要时）无凭据下载」整段委托给它；**validate、参考图读取（data URI）、PNG 去元数据、saveImage、结果投影仍留在共享执行器**——公开输出形状不变。
- `listUsableImageProviders`：有 `resolveContext` 的条目用它判可用（返回非空 `{id}`），否则走 legacy `resolveKey`。`pickImageProvider` 不变（仍按 `provider/model` 拆）。
- 参考图：`images` 仍是 data URI 数组（共享执行器已读附件）。WorkBuddy edits 用；**TRAE 无改图通路 → 其 execute 收到非空 images 必须本地拒绝**（不发请求）。
- 尺寸：`sizes`/`ratios` 逐渠道声明（WorkBuddy alpha `['1K','2K']`；TRAE `['2K','3K','4K']`，1K 低于最小像素会被上游拒）。`execute` 内部把 tier+ratio 映射成 `WxH`（TRAE）或 `size`（WorkBuddy），并按模型像素上限本地校验。
- 下载：图像需要 **bytes → saveImage**，而 `media-download.downloadMedia` 写 `saveFileStream`（文件附件）。P2 需给 `media-download` 增加一个**返回 bytes 的有界下载模式**（或新窄 helper），复用同一套 host 白名单 / 禁重定向 / 无凭据 / 限额 / 魔数校验；不得另写一套下载逻辑。
- 失败语义：execute 抛错按安全文案投影；「已生成已扣费但取不回字节」必须与「未提交」区分（TRAE IMAGE_UNAVAILABLE / WorkBuddy EMPTY_RESULT 同理），前者不自动重试。

### 7.2 视频 / 音频上下文（`media-tools.js`）

- `fetchWithAuth` 增加分支：`context.fetch` 为函数时用它发送（账号绑定发送器），仍强制 `redirect:'error'`、`credentials:'omit'`、`signal`；`context.key` 分支不变。**规格不拼 Key / 不拼账号头**，账号身份由发送器内部绑定。
- WorkBuddy 视频 entry：`resolveContexts()` 返回每个可用账号 `{ id: accountId, fetch }`；`pickMediaProvider` 取 `contexts[0]`（索引顺序首个可用账号，P2 不做用户钉账号）；任务记录 `credentialScope = accountId`；恢复经 `resolveLiveContext` 精确比对，账号删除 / 停用 → `auth-changed`，不换身份继续。
- 发送器要求（§3.6）：固定账号、创建 POST 禁重放、出站前 `assertAccountCurrent` + 代次校验；轮询是幂等读，可复用同一发送器。
- TRAE 视频 / 音频：**不注册**（无已验证协议）。

### 7.3 注入路径（不碰 vendor 位置形参）

- `mountBackend` options 增加**可选具名字段**（如 `media?: { registerMediaProvider, registerImageProvider, isMediaEnabled, mediaBindings… }`），经 `PackMountOptions` → `pack-registry` MOUNTS 的 trae 行 → `mountTrae(context, options)` 传入；`ProviderContext` 增加可选媒体接口。缺席时 mountTrae 行为与现在完全一致（`test/backend.test.mjs` 的 nativeOnly / slot 顺序断言不动）。
- TRAE 媒体 provider 在 `mountTrae` 内用 pool + lease + `pooledCredentials.refreshAccount` 构造固定账号发送器，注册进 image-registry（execute 钩子）。
- WorkBuddy 媒体由 `lib/web-host.js` 装配处注入（管理器已在那里创建）：给 `createWorkBuddyManager` 增加与 apikey-channel 同形的实例级回调（`registerMediaProvider` / `registerImageProvider` / `isMediaEnabled`），管理器新增窄接口 `listMediaAccounts()` / `fetchMediaCatalog()` / `fetchForMediaAccount(accountId)`（设计 §6.4），**不进 RPC 白名单、不改 snapshot 形状**。
- vendor 改动仅限 §3.6 的禁重放选项 / 窄导出与 §3.4 的原始目录导出（若选 A），都是 additive；`registerChannelPackRpc` 签名与 `lib/pack-slots.js` 不动。

## 8. 探针前必须保持关闭的能力位

纪律（设计 §4.1）：`capabilities.media` 只表示「已实现并声明」，**未完成真实探针的渠道不打开对应位**；实现可先落地，位与名单保持关闭。

| 能力位 | 状态 | 打开前提 |
|---|---|---|
| WorkBuddy `media.image` | 关 | 当前账号探针：/v3/config 媒体行存在、最小尺寸生图 200、`usage.credit` 回执、COS host 与 TTL 实测 |
| WorkBuddy `media.video` | 关 | 用户**单独授权视频支出**后探针：submit→poll→download 全链、首次 completed 的 usage、视频 URL TTL、REJECTED 与已扣费边界 |
| WorkBuddy `media.audio` | 关（不声明） | 无 TTS/ASR API 证据 |
| WorkBuddy 参考视频 / 音频（视频 reference_videos/audios） | 关 | 逐模型 videoGeneration 声明 + 探针；P2 先只开文生 / 首帧图生（data URI） |
| `hunyuan-image-v3.0` 目录外候选 | 不进目录 | 探针 + 用户显式选择（贵 ~85%、尺寸上限 1/4、edits 静默忽略输入图）；绝不默认 |
| TRAE `media.image` | 关 | 探针：UR 头集兼容性（§4.4）、byteimg 精确 host、尺寸边界、扣费锚点、get_resource_url 形状 |
| TRAE `media.video` / `media.audio` | 关（不声明） | SSE-only 视频管线未验证；无音频证据 |
| TRAE 改图（references） | 关 | 需 TOS 上传预签名链路，P2 不做 |
| TRAE 企业版 / 国际版 | 关 | 未测，不同计费面 |
| WorkBuddy 国际区（workbuddy-ai） | 关 | UR 该渠道仅 CN；国际区积分池独立 |
| 天翼 `media.*` | 关 | 当前 Key 的 Bearer 路由 / 订购状态探针（§5.1） |
| MiniMax `media.*` | 关 | 独立订阅 Key 凭据 + 探针（§5.2） |
| Google | 不在 UR | 归属 dsh-google-one |
| 全局 `audioTools` / `videoGeneration` | 默认关（已实现） | 用户显式开启 + 渠道显式许可（双闸） |
| 全局 `imageGeneration` | 按用户现状 | 不因 P2 自动开启 |

另：**保存凭据 / 启用聊天提供方 / 拉目录都不自动授权媒体**（P1 已实现，P2 沿用）；共用模式 TRAE 媒体名单恒空；下载 host 白名单未实测前不得用通配或猜测域。

## 9. 分批实施计划

### P2-0：离线骨架（无上游请求，能力位全关）

1. `image-registry` / `image-tools`：execute 钩子 + resolveContext 可用性 + legacy 回归不动；`media-download` 增加 bytes 返回模式。
2. `media-tools.fetchWithAuth`：`context.fetch` 分支 + 回归。
3. WorkBuddy：vendor 禁重放选项 / 窄导出；管理器 `listMediaAccounts` / `fetchMediaCatalog` / `fetchForMediaAccount`；媒体目录分流（§3.4 决策 A/B）；图像 execute（URL/b64 双形状 + COS 下载）与视频 entry 规格（**位关**）。
4. TRAE：`mountTrae` 可选媒体注入 + 固定账号发送器（pool/lease/refreshAccount）+ 三步图像 execute（**位关**，host 白名单留空待探针）。
5. `mediaProviders` 全链路（§6 七触点）+ 客户端 caps 占位与 gating。
6. 离线测试矩阵（§10）全绿；`npm run check:residue`。
- 验收：legacy 图像 / 聊天 / 签到 / 额度零回归；媒体工具在位关时拒绝且不读凭据；共用模式名单空；vendor slot 顺序不变。

### P2-1：只读核对（用户账号，零生成支出）

1. WorkBuddy：逐账号读 `/v3/config` 媒体行与 videoGeneration 配置有无（只读 GET，不花积分），登记实测 host / 标签 / 配置形状。
2. TRAE：核对账号区域 / 订阅身份（只读），确认 CN 个人版；**不发生成**。
3. 天翼（P3 前置）：只读目录 / 订购状态核对。
- 验收：把实测形状写回规格与本文「未决项」收敛记录；仍不打开能力位。

### P2-2：最小付费探针（用户逐项单独授权）

1. WorkBuddy 生图：alpha 最小合法尺寸一张 → 记录请求 / 响应 / credit / COS host / TTL / 水印。
2. TRAE 文生图：缺省 1920x1920 一张 → 记录头集兼容性 / uri / get_resource_url / byteimg host / 扣费面板对照。
3. （仅用户明确授权视频支出）WorkBuddy 视频：最短时长一条 → submit/poll/download/usage 首次回执 / URL TTL。
- 验收：探针证据落文档；按证据打开对应 `capabilities.media` 位与白名单；探针失败则位保持关并记录原因。

### P2-3：开放与补强

1. 打开 WorkBuddy 图像 / TRAE 图像位（按探针结果），设置页媒体行经有效名单显示。
2. WorkBuddy 视频异步接入（intent / task / binding 复用 P1），参考模式按声明逐模型开放。
3. 计费展示：实扣回执进 usage / 额度面板；低余额避让复用快照。
- 验收：§10 矩阵 + 真实账号端到端；`npm test` / `check:residue` / `check:redistribution`。

### P3 / P4

天翼（探针后）、MiniMax（独立订阅 Key）、Google（归属插件）——见 §5，不在 P2 实施。

## 10. 离线测试矩阵

| 测试（新增 / 扩展） | 覆盖点 |
|---|---|
| `test/image-generate-unified.test.mjs`（扩展） | legacy 三渠道零回归；execute 钩子路径（fake fetch）；resolveContext 可用性；模型枚举含 / 不含账号绑定渠道；显式 model 错配报错；全局关拒绝且不读凭据；references 对 TRAE 本地拒 |
| `test/image-registry.test.mjs`（新增或并入） | execute 条目无 resolveKey 也可用；legacy 条目不变；dispose 幂等；注册表无渠道名分支 |
| `test/workbuddy-media.test.mjs`（新增） | 媒体目录分流（tags / videoGeneration / 缺配置账号）；固定账号发送器**401 不重发**（计发送次数）；**429 不换号**；账号删除 / 停用 → 拒绝；凭据 CAS 回写隔离；freeOnly 本地拒文案；URL/b64 双形状解析；COS 下载白名单 / 无凭据 |
| `test/trae-media.test.mjs`（新增） | body 仅 {prompt,image_size}（多带已知字段本地拒）；像素区间校验；扁平响应 / code 3003 解析；get_resource_url body 形状；下载不带 Trae 头 + host 白名单；**绝不对创建路径发 GET**；POST 出站后 401 不重发；lease 代次校验；reloginRequired 跳过；references 本地拒 |
| `test/media-tools.test.mjs`（扩展） | context.fetch 分支（submit/poll/恢复都用账号发送器）；auth-changed；**usage 首次 completed 落盘**（重复查询无 usage 不丢）；submission-unknown 不重提 |
| `test/media-download.test.mjs`（扩展） | bytes 返回模式与 saveFileStream 模式同白名单 / 限额 / 魔数；图像魔数（PNG/JPEG/WebP）校验 |
| `test/automation-media-generation.test.mjs`（扩展） | mediaProviders 投影（standalone vs 共用）；restore 重注入；onChange 补丁；旧快照缺席按空；fail-closed |
| `test/web-client.test.mjs`（扩展） | automationFrom 收编 mediaProviders；pack/workbuddy 媒体行按名单显隐；名单缺席隐藏；图像 toolview 键表不变；无顶层 Hook |
| `test/channel-method-parity.test.mjs` | RPC 方法集 / HOST_INTERNAL_METHODS / INVALIDATE_RULES 不变 |
| `test/client-channel-agnostic.test.mjs` / `test/media-host-agnostic.test.mjs` | 新代码无渠道名字面量 / 常量别名分派（execute 钩子与发送器在渠道模块内，共享层只读数据） |
| `test/backend.test.mjs` | vendor slot 顺序 / nativeOnly 不变；media 注入缺席时 mountTrae 行为不变 |
| `test/settings-snapshots.test.mjs`（扩展） | automation 资源游标 / 恢复带 mediaProviders；共用模式不转发 pack 媒体 |
| `test/workbuddy.test.mjs` / `test/trae-auth-protocol.test.mjs` 等 | 聊天 / 签到 / 余额 / 续期零回归 |
| `npm run check:residue` | vendor additive 改动后无「删了定义还在引用」残留 |

完整验收：`npm test` + `npm run check:residue` + `npm run check:redistribution`。

## 11. 未决项

1. **TRAE 头集兼容性**：UR `traeSOLOHeaders` 能否直接用于 `tool_text_to_image` / `get_resource_url`（社区用 icube-ai / TraeWork UUID 头集）——探针裁决；不兼容则按实测头集构造（仍每账号固定设备指纹）。
2. **TRAE byteimg 精确下载 host**：未见记录，白名单不能猜；探针前位关。
3. **WorkBuddy COS host 变异性**：实测单桶 `ai-corpus-backup-1258344699.cos.ap-beijing.myqcloud.com`；是否多桶 / 随账号变化未知；探针登记 + 环境可信 host 兜底（`UNIFIED_ROUTER_MEDIA_TRUSTED_DOWNLOAD_HOSTS`，须用户显式配置）。
4. **WorkBuddy 视频 URL TTL**：生图 24h（dsh-connect）vs 视频 ~12h（workbuddy2api），不同源；探针确认。
5. **媒体目录分流 A/B**（§3.4）：vendor 窄导出 vs 管理器自发只读 GET；实施前定夺，A 需上游同步纪律评估。
6. **vendor 禁重放实现形态**（§3.6）：loader options 字段 vs 独立 signedFetch 导出；两者都 additive，选最小者。
7. **freeOnly 与媒体**：本地拒是合理语义，但错误文案必须可操作（提示关闭 free-only 或换渠道），不能静默。
8. **TRAE usage 缺席**：响应不回 credit → 输出 usage 不写；面板对照只作展示，不编造数值。
9. **WorkBuddy 逐账号权益差异**：无 videoGeneration 配置的账号，时长 / 分辨率透传 + 从拒绝学区间（社区策略）是否照搬，实施时定；参考素材未声明一律本地拒。
10. **有效名单语义**（§6）：mounted vs usable、动态采集 vs boot 静态——本文建议 mounted + 采集时读注册表，待实施确认。
11. **图像 bytes 下载 helper 形态**：media-download 增模式 vs 新窄 helper，复用同一校验链。
12. **TRAE 视频 / 改图**：SSE-only 视频与 TOS 预签名改图均无已验证通路，P2 不做、不留半截入口。
13. **天翼路由冲突**、**MiniMax 订阅 Key**、**Google 归属**：见 §5，探针 / 凭据 / 归属插件先行。
14. **WorkBuddy 国际区单价读数不一致**（0.03 vs 2.16）：只作量级参考；UR 仅 CN，不受影响，但文档不得把任一读数当承诺。

## 12. 证据索引

### 官方

- WorkBuddy CLI 工具参考（ImageGen / VideoGen）：<https://www.workbuddy.cn/docs/cli/tools-reference>、<https://www.codebuddy.cn/docs/cli/tools-reference>
- WorkBuddy 设计创意 / 生图生视频入口：<https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Design-Idea>
- WorkBuddy Hy3 免费体验不含多模态（公告转载）：<https://m.chinaz.com/ainews/30102.shtml>、<https://m.sohu.com/a/1058671774_115088/>
- TRAE 豆包订阅额度不适用于图片 / 视频生成：<https://docs.trae.cn/ide_link-doubao-subscription>
- TRAE 论坛（技术支持口径，非 API 文档）：<https://forum.trae.cn/t/topic/173060>
- 天翼 Xing-Video2.0/2.1 接口文档（2026-12-10 更新）：<https://www.teleai.com.cn/doc/Im4Zp3LRtbMvyY8RiuUY/dRRAI3tnr4szrwlEF3bn>
- MiniMax M Plan FAQ：<https://platform.minimax.cn/docs/m-plan/faq>
- Google Omni（重定向 aistudio）：<https://ai.google.dev/gemini-api/docs/omni> → <https://aistudio.google.com/docs/omni>

### 社区实测（非官方承诺）

- WorkBuddy 生图 / 改图：<https://github.com/dingminhua/dsh-connect-workbuddy/blob/main/docs/IMAGE_GEN.md>
- WorkBuddy 视频：<https://github.com/dingminhua/dsh-connect-workbuddy/blob/main/docs/VIDEO_GEN.md>
- WorkBuddy 水印 / v3.0 取证：<https://github.com/dingminhua/dsh-connect-workbuddy/blob/main/docs/ISSUE-241-REPLY.md>
- WorkBuddy 视频补充实测（usage 只回一次 / URL ~12h / 上游不校验比例）：<https://github.com/haohaomin/workbuddy2api-panel>、<https://github.com/misakano7545/workbuddy2api-panel>
- TRAE 文生图：<https://github.com/dingminhua/dsh-connect-trae>（README + `src/image-gen-trae.ts` / `src/image-tool.ts` / `src/protocol.ts`）

### 仓库（基线 131f6f0）

- 媒体基础设施：`lib/media-registry.js`、`lib/media-tools.js`（fetchWithAuth L48–58）、`lib/media-download.js`、`lib/media-task-store.js`、`lib/media-intent-store.js`、`lib/media-bindings.js`、`lib/media-file-route.js`、`lib/media-speech.js`
- 图像：`lib/image-registry.js`、`lib/image-tools.js`（generate L203–243）
- API Key 媒体注册模板：`lib/apikey-channel.js` L236–350、`lib/media-providers/*.js`
- WorkBuddy：`lib/workbuddy.js`（accounts L714 / transportFor L836 / getInferenceFetch L900 / assertAccountCurrent L1089 / collectModels L1509）、`vendor/workbuddy/index.mjs`（sign L451 / loader L4732 / liveModels L4341 / freeOnly L4605）、`lib/workbuddy-balance.js`
- TRAE：`vendor/channel-pack/src/trae.ts`（traeSOLOHeaders L228）、`trae-auth.ts`、`trae-adapter.ts`（L1270–1335 重试 / 换号）、`trae-product.ts`（TRAE_AGENT_HOST L200）、`trae-credits.ts`、`src/backend/providers/{trae,context,pool-credentials,pack-registry}.ts`、`src/backend/pack-bridge.ts`、`lib/pack-slots.js`
- 名单管线：`lib/web-host.js`（L421 / L600–602 / L856–858 / L978 / L1001 / L1039–1044 / L1048）、`lib/settings-providers.js`（publicAutomationStatus L330–372 / automation 失效 L479–484）、`src/client/core.js`（automationFrom L543–607）、`src/client/store/sync.js` L86–89、`src/client/providers/pack.js` L182/L191
- 开关：`lib/automation-settings.js`（mediaEnabled L211–216）、`lib/channel-specs.js`（media 声明 L200/L213/L235/L248；INVALIDATE_RULES L501）
- 既有契约：`docs/APIKEY-CHANNELS.md`（天翼节）、`docs/MANAGED-CHANNELS.md`（MiniMax §6）、`docs/NON-TEXT-MODEL-INTEGRATION-{RESEARCH,DESIGN,DESIGN-REVIEW}.md`