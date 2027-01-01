# API Key 渠道

本文是 API Key 类渠道的接口契约：宿主侧管理器、模型设置、推理适配器、渠道规格与 RPC 投影。
各渠道共用管理器，推理适配器按规格声明的协议分派。

### 白鹿 OpenAPI

目录 `GET /openapi/v1/models` 返回显示名、上下文、输出上限、多模态与逐模型 `reasoning.{supported_efforts,default_effort}`。目录和缓存都排除 embedding、OCR；临时 503 不作为下架依据。

推理走 OpenAI 兼容 `POST /openapi/v1/chat/completions`（2026-12-11 复测后由 Anthropic Messages 切换）。**为什么不用 Messages**：`POST /openapi/v1/messages` 是严格请求体白名单，拒绝一切思考字段（`thinking` / `effort` / `reasoning_effort` / `reasoning` / `output_config` 实测均 400 `Unsupported Messages request`），物理上无法提供思考档位；chat 端点是能力超集——思考档位逐请求真实生效（low 与 max 的 `reasoning_content` 长度可对照）、标准 `tool_calls`、视觉 data URL、标准 SSE 流。

思考档位按上游 `supported_efforts` 发布为规范名（low/medium/high/xhigh/max），默认尊重上游 `default_effort`（`preserveDeclaredEffort`），出站 `reasoning_effort`。**`off` 只给实测能关思考的模型**（2026-12-24 本人 Key 两轮复测 `reasoning_content`）：`bailu-apex-openclaw` 发 `none` 归零；`bailu-2.8` / `2.8-nvfp8` / `apex-2.8` / `im-30b-test` 发 `none` 照常思考，不发布 `off`（旧版「off 恒可选」会让用户以为关了思考）。字面量 `off` 回 503，故 `off` 出站映射 `none`。目录 `reasoning` 为 null 但实测**默认不思考、发 low…max 才开启**的 `bailu-apex-2.1` / `Yuyu-Legend-Preview` / `bailu-edge` 开放 `off/low/medium/high/max`，默认 `off`（`minimal` 不开启，不发布）；其余 `reasoning` 为 null 的模型（默认就思考、各档差异不稳定）不发布档位。非规范值（`bailu-2.7-lite` 的 `instant`）不发布。图片能力按目录 `input_modalities`（纯文本模型是 `["text"]`）给确定的 `true/false`，缺字段才退回 `multimodal.vision`。原 Messages 端点 404 的 `bailu-2.8-free`、`bailu-apex-2.8` 在 chat 实测可用，恢复发布。限流按 HTTP 429 + 正文措辞通用识别（约 230 次实测未触发 429，常见的是 503 `gateway_unavailable`，属服务端暂不可用）。网关无 per-key 额度接口；额度走**门户会话 Cookie**（`POST /api/auth` 的 `check_session`，见 `consoleQuota`）：总量 0 的月度积分 / Token 窗口与定向包是「未开通」，不展示成「已用完」；会话过期时门户回 HTTP 400 `{"code":"not_logged_in","message":"未登录"}`，判「控制台会话已过期」提示重新登录，不再落成读取失败继续显示上次额度。⚠️ 该额度契约来源为**社区实现**（magpie-community/plugins PR #2021），**非白鹿官方文档**（官网无公开 API 文档）；上游变更导致失败时按读取失败处理、不当 0。

**控制台会话登录两路径**（2026-12-15 手机修复，能力位驱动、共享层不按渠道名分支）：
- 缺省（桌面）：独立临时 Profile Chromium + CDP 收割（`launchIsolatedBrowserCookieLogin`），无图形桌面回退「打开登录页 + 粘贴 Cookie」。
- `capabilities.consoleProxyLogin`（手机主路径）：`lib/console-proxy-login.js` 起**回环反代**——系统浏览器打开 `http://127.0.0.1:<port>`，代理原样转发官方站（含第一方人机验证脚本），用户本人完成登录；代理层收割 `Set-Cookie`（去 `Secure`/`Domain`、`SameSite=Lax` 落回环），文本正文的绝对地址 / JSON 转义 / 协议相对三种形态回写回环，`Location` 与 `referer`/`origin` 同步回写；收割后所有请求落「登录完成」提示页。只绑回环 + Host 校验 + 单会话 + 超时自毁，不启动浏览器、不注入页面脚本。
- **不接转接镜像兜底**：白鹿 cap 是 PoW 人机验证（WASM + worker），转接的合成输入 / proot 环境过不了（2026-12-15 真机实测），留入口是死路；通用转接机制仍服务小浣熊 / QuWork / 自管渠道。
- 2026-12-24 复核：登录页前端请求签名（`X-Request-Signature`）的输入是请求 **pathname** + 正文 + 时间戳 + 指纹，不含 origin，回环反代不影响签名；反代完整转发登录页、签名脚本与人机验证 WASM（`cap_wasm_bg.wasm` / `hashwx.wasm`）。收割规格加 `ignoreCookies` 排除统计 Cookie，避免复验不收口。
两路径共用 `selectConsoleCookies` → 会话 verify → 1.5s 延迟复验（换发会话 ID 防护）→ 写凭据链路。客户端移动端 `ConsoleLogin` 带 `method:'proxy'`；登录地址经 `apikey.snapshot {localOnly:true}` 在等待期间透出「打开登录页」——**共享渲染层 `renderActions` 的 href 链接与宿主 `loginUrl` / 客户端 `safeLoginUrl` 同口径放行回环 http**（只认 https 曾让反代地址落成死按钮，同日真机实测修复）。回归 `test/console-proxy-login.test.mjs` + `test/apikey-channel.test.mjs` + `test/apikey-client.test.mjs` + `test/relay-host.test.mjs`。

### 天翼 AI 开放平台（`teleai`）

2026-12-12 用真实 Key 实测。接口基址 `https://api-maas.teleai.com.cn/v1`，官方同时提供 OpenAI（`/chat/completions`）、Anthropic（`/messages`）与 Responses（`/responses`）三种协议；本插件只走 OpenAI 兼容 chat。

目录 `GET /v1/models` 逐模型给 `protocols` 数组（`openai` / `anthropic` / `responses` / `video_synthesis`）。解析规则：**只发布 `protocols` 含 `openai` 的模型**。平台控制台按「文本 / 语音 / 多模态生成 / 多模态理解」四组管理服务，本渠道只走 **Bearer + `chat/completions`** 这一套，因此再用关键词排除生成类（`video` / `image`）与 OCR 专用服务——用关键词而不是写死 id，上游新增文本模型会自动进来。2026-12-12 真拉 5 条，发布 4 条：`xing4.1-preview`、`xing4.0-29b-a4b`、`xing4.0-29b-intent`、`xing-vl2.0`；`Xing-Video2.1`（仅 `video_synthesis`）被排除。

**视觉理解**：`xing-vl2.0` 走同一 chat 端点，实测接受 `image_url` 内容块（HTTP 200）。上游目录不给模态字段，按实测证据标 `attachment`。`TeleOCR-*` 虽然是「多模态理解」组，但它是文档解析专用服务、走另一套接口，不作为视觉对话模型发布。

**生成与 OCR 接入进度**：旧路径 `/v1/async` 返回 404，不能据此断定生成服务都需要另一套签名。[天翼视频接口文档](https://www.teleai.com.cn/doc/Im4Zp3LRtbMvyY8RiuUY/dRRAI3tnr4szrwlEF3bn)（2026-12-23 复核）明确视频合成支持 Bearer API Key，提交 `POST /v1/services/aigc/video-generation/video-synthesis`，查询 `GET /v1/tasks/{task_id}`；当前官方型号为 `Xing-Video2.0`。插件只接入天翼聊天，视频仍需接入异步任务和结果下载。图片生成和 OCR 各自核对接口，不能套用视频结论。

控制台标价（2026-12-12 截图）：`Xing4.1-Preview` 输入 0.0003 元/千 Tokens（有折扣价，另含 99M/100M 免费包与 1000M 已购包）；`Xing4.0-29B-A4B` 与 `Xing4.0-29B-Intent` 均为 0.0015 元/千 Tokens（各含 100M 免费包）。本渠道不发布倍率或价格徽标，数值仅供对账。

思考开关走 `chat_template_kwargs.enable_thinking`，不是 `reasoning_effort`（官方 Chat 文档明确后者不支持，传入不生效也不报错）。`Xing4.1-Preview`、`Xing4.0-29B-A4B`、`TeleChat3-438B-A24B`、`Xing4.0-29B-Intent` 发布 `off/high` 两档，默认 `high`；`high` 只表示保持默认开启，不冒充强度档。`Xing-VL2.0` 未声明思考开关，不发布档位。模型 ID 按大小写归一匹配思考与视觉表，旧缓存恢复时重算。

目录不给上下文与输出上限，且 `xing*` 型号不在 pi-ai 内置目录里，真拉时两字段都是 0。按官方文档值（2026-12-04）在规格里策展补齐：`Xing4.1-Preview` 1M/128K，`Xing4.0-29B-A4B` / `TeleChat3-438B-A24B` / `Xing4.0-29B-Intent` 256K/64K；上游真给值时原样采用、不覆盖，官方未给值的（如 `xing-vl2.0`）记 0 不编造。兜底表与真拉目录共用同一份策展值（`teleaiCurated`），拉不到目录时数值一致。网关无 per-key 额度接口，官方「支付与计费」文档亦无余额/账单 API，额度需在控制台/财务中心查看。

## 1. 渠道事实（实测与官方文档）

### Agnes（国内站）

| 项 | 值 | 来源 |
|---|---|---|
| 端点 | `https://api.agnes-ai.cn`，OpenAI 兼容 `POST /v1/chat/completions`，Bearer 鉴权 | 官方文档 + 实测 |
| 目录 | `GET /v1/models` → `{data:[{id, supported_endpoint_types}]}`，只有 id，没有上下文与能力字段 | 实测 2026-11-19；2027-01-02 复核官方模型页 |
| 文本模型 | `agnes-3.1-flash`：1,048,576 上下文 / 65,536 输出，文本+图片+视频输入，**免费体验价**；`agnes-3.1-pro`：1,000,000 / 65,536，文本+图片+视频输入，**无免费体验价** | 官方模型页（2026-12-31 更新） |
| | `agnes-3.0-flash`：512K / 65,536，免费；`agnes-3.0-pro`：1,048,576 / 262,144，付费；`agnes-2.5-pro` / `agnes-2.5-pro-beta`：1,048,576 / 65,536，付费 | 官方文档 |
| | `agnes-2.5-flash` 已 308 重定向到 `agnes-3.0-flash`，`agnes-2.5-pro-alpha` 官方标「已废弃」，两者退出兜底表；`agnes-2.5-pro-theta` 官方确认文本+公开图像 URL，但上下文/输出未给，记 0 | 官方模型页（2027-01-02 复核） |
| 非聊天模型 | `agnes-image-*`、`agnes-video-*` 以及 `supported_endpoint_types: []` 的内部决策模型（如 `agnes-sys1-1.0`）出现在同一目录，聊天适配器必须过滤掉 | 实测目录 |
| 图像生成与编辑 | 统一 `image_generate` 的 Agnes 入口默认 Agnes Image 2.5 Flash；在「Agnes → 渠道 → 图像生成与编辑」启用，与聊天模型开关独立 | [官方接口](https://www.agnes-ai.cn/zh-Hans/docs/agnes-image-25-flash)，文生图和图生图均实测通过 |
| 思考 | 3.1 Flash 发布 `off/low/high/xhigh`（默认 `off`）；3.1 Pro 发布 `low/medium/xhigh`，官方未给默认档。旧一代沿用 `none/low/medium/high`。`thinking:{type:"disabled"}` 实测**关不掉**思考，不使用 | 官方模型页 + 实测（agnes-3.0-flash） |
| 用量 | 站点是 New API 分支：`GET /v1/dashboard/billing/subscription`（`hard_limit_usd`）与 `GET /v1/dashboard/billing/usage`（`total_usage`）；套餐窗口、积分包和余额由国内站控制台接口读取。账单或控制台额度读取为 0 时识别为「免费用户」 | 兼容账单已实测；控制台解析基于前端协议与离线样例 |
| 不可用 | `/api/user/self`、`/api/usage/token` 被 Cloudflare 挡（403），不使用 | 实测 |

图像工具复用 Agnes API Key。无参考图时文生图，有参考图时按顺序发送最多 4 张当前对话可见图片，主图放第一张。结果在对话中预览，也可用于下一次编辑。支持 `1K` 至 `4K` 和八种宽高比；宿主附件服务缩放时记录原尺寸。生图模型不进入聊天模型选择器。

### 云知声 MaaS

| 项 | 值 | 来源 |
|---|---|---|
| 端点 | OpenAI 兼容 `https://maas-api.unisound.com/v1`（`POST /v1/chat/completions`），Bearer 鉴权 | 官方文档 |
| 目录 | `GET /anthropic/v1/models`（`x-api-key` 或 Bearer），返回 `{data:[{id, display_name, type, created_at, max_input, context_window, max_output}], has_more, last_id}`，支持 `limit`/`after_id` 分页 | 官方文档 + 2026-11-23 真实 Key 实测（HTTP 200，付费 API Key 返 30 条、`has_more:false`） |
| 目录范围 | **U Plan 订阅与付费 API 的目录范围不同**：U Plan Key 只列 u2 系列（3–4 条），付费 API Key 列全部 30 条（含第三方模型）。这是套餐差异，不是缺陷，代码不做补齐或过滤 | 2026-11-23 实测对照 |
| 模型 | Unisound：`u2-flash`、`u2`、`u2-med`、`u2-radimed`；另有 DeepSeek、豆包、混元、MiMo、Kimi、GLM、MiniMax、Qwen 等第三方模型，同一 Key 调用 | 官方文档；2027-01-02 复核模型广场 51 个模型页 |
| 对话附图 | **u2 系列按官方文档**：`u2-flash`、`u2-med`、`u2-radimed` 接受文本和图片（`u2-med` 见产品页「输入模态：文本、图片」；`u2` 只声明文本输入）。**转售的第三方模型**：云知声目录不下发任何能力字段，官方「文本生成」文档也只列 u2 系列，故按 **pi-ai 内置目录**（`@earendil-works/pi-ai` 的 `dist/providers/data/*.json`，1204 个模型，逐 provider 全票）判定，大小写归一后核对。判为**支持**：`qwen3.8-max/3.8-flash`、`qwen3.7-plus`、`qwen3.6-plus/3.6-flash`、`kimi-k3/k2.5/k2.6`、`deepseek-v4.1-flash`、`minimax-m3`、`mimo-v2.6-pro/flash`、`glm-5.3-flash`（pi-ai 16 个 provider 里 15 个判支持）；pi-ai 无条目时按官方文档：`qwen3.6-35b-a3b`（[阿里云百炼](https://www.alibabacloud.com/help/zh/model-studio/qwen3-6-35b-a3b)「原生视觉语言模型、输入模态 Image/Text/Video」）、`doubao-seed-2.1-pro/turbo`（WorkBuddy 上游声明）。判为**纯文本**：`glm-5/5.1/5.2/5.3`、`deepseek-v4-pro/v4-flash-0731`、`qwen3.7-max`、`minimax-m2.5`、`hy3/hy4-preview`（pi-ai 全部 provider 均判纯文本，**即使 WorkBuddy 对 `glm-5.2/5.3`、`deepseek-v4-pro` 声明 `supports_images` 也不改云知声口径**——转售按原厂能力）。未获证据的可手动开 `supportsImage`。走宿主附件服务内联为 Base64 `image_url`，不依赖 OCR 工具 | [U2-Med](https://maas.unisound.com/models/insure-med) · [模型广场](https://maas.unisound.com/model-hub/u2-med) · [文本生成文档](https://maas.unisound.com/docs/guide/text/text-generation) · [Qwen3.6-35B-A3B](https://www.alibabacloud.com/help/zh/model-studio/qwen3-6-35b-a3b) · 2026-11-23 付费 Key 拉 30 条实测 + pi-ai 逐 provider 核对 |
| 模型广场能力补充 | 2027-01-02 逐页复核官方模型广场，`qwen4-max`、`qwen3.8-omni-flash`、`kimi-k3.1-pro(-highspeed)`、`glm-5.4`、`hy4`、`hy4-flash`、`minimax-m4`、`minimax-m3.1-flash`、`mimo-v2.6-pro-ultraspeed` 明确声明图像输入，已加入支持集合；纯文本反例继续保持不支持 | [模型广场](https://maas.unisound.com/model-hub)（2027-01-02） |
| 模型参数 | 优先使用目录返回的 `context_window` 与 `max_output`；目录缺字段时用**真实 Key 拉取的目录真值**（2026-11-23 核对）：`u2-flash` 1,048,576 / 262,144、`u2` 160,000 / 64,000、`u2-med` 262,144、`u2-radimed` 40,960。`u2-med` 与 `u2-radimed` 的上游 `max_output` 就是 `null`（**不公开**）→ 记 0，输出预算走通用推导，不编造官方值。离线兜底表用同组真值 | 真实 Key 拉取 `GET /anthropic/v1/models`（30 条，`has_more:false`） |
| 思考 | `u2`、`u2-flash`、`u2-med` 按官方 `reasoning_effort` 表发布；`hy4` / `hy4-flash` 为 `off/high`，关闭值出站 `no_think`，默认 `high`。`u2-radimed` 同页表格列 `none/low/medium/high`，但 thinking 段写「默认关闭且不支持开启」，证据冲突时维持不发布档位。其余第三方模型只发布官方表明确声明的档位 | 官方文档（2027-01-02 复核） |
| 默认输出上限 | 每个渠道可在「渠道」分区单独设定（`automation.json` 的 `providers[id].defaultMaxOutput`，分档 默认 / 64K / 128K / 256K）。**只在上游没给输出规格时生效**：目录 `max_output` 缺失或为 `null` 的模型（如 `u2-med` / `u2-radimed`）用它，上游有值仍用上游值；结果始终受「输出 < 上下文」约束 | `test/apikey-providers.test.mjs` 分渠道默认输出上限用例 |
| u2 系列元数据（权威快照） | 2026-11-23 付费 API Key 真拉，`context_window` / `max_output` / `display_name` 原样记录：`u2-flash` 1,048,576 / 262,144 / "U2 Flash"；`u2` 160,000 / 64,000 / "U2"；`u2-med` 262,144 / **null** / "U2 Med"；`u2-radimed` 40,960 / **null** / "U2-RadiMed"。**这两条 `null` 是上游不公开，不是解析失败**：记 0 后输出预算按 `min(上下文, 32K)` 推导，不用第三方转述值覆盖 | 真拉响应逐条核对（30 条全量无损解析） |
| 余额 | 推理 API Key 无公开余额接口（官方 API 参考 24 页无 billing/usage/quota 页，第三方 pi-provider-unisound 同结论）；控制台会话可读取 U Plan 的 5 小时与每周积分、赠送额度，按量计费余额走 `/manager/bd/users/remain?model=<id>` | [U Plan 订阅概要](https://maas.unisound.com/docs/token-plan/overview)、控制台前端 bundle 逐条核验（2026-11-20） |
| 多模态能力 | 官方 U2 SkillHub 六个模型 Skill（u2-asr-pro / u2-tts-pro / u2-tts-clone-pro / u1-ocr-parser-pro / u1-ocr-extract-pro / u1-ocr-med-pro）已移植为 Host 工具，见 §1.2 | skill.unisound.com 公开包脚本（2026-11-20 下载核验） |

### 1.2 云知声多模态能力工具（`lib/unisound-tools.js`）

官方 SkillHub 的六个模型 Skill 已按「一个功能一种工具、渠道作为调用参数」收敛：语音合成与转写并入通用 `audio_generate` / `audio_transcribe`（云知声作为媒体提供方，模型 `unisound/u2-tts`、`unisound/u2-asr`）；其余四个能力为通用工具并带 `provider` 参数（当前仅 `unisound`）。设置页云知声「渠道」分区有独立开关（`toolsEnabled`，与模型提供方开关互不影响），需要已配置 API Key 才能注册/进入候选。

| 工具 | 能力 | 上游端点（`https://maas-api.unisound.com`） |
|---|---|---|
| `audio_transcribe`（`model: unisound/u2-asr`） | U2-ASR 语音转写（本地文件/公网 URL，多语种/方言、说话人分离、热词） | 上传 `/v1/files/upload`（purpose `a2t_async_input`）→ `POST /v1/audio/asr/tasks` → `GET /v1/audio/asr/tasks/{id}` 轮询 |
| `audio_generate`（`model: unisound/u2-tts`） | U2-TTS 语音合成（≤5 万字；克隆音色 ≤2 万字），产物作为会话附件并创建媒体绑定 | `POST /v1/audio/speech/tasks` → `GET /v1/audio/speech/tasks?task_id=` 轮询 → `GET /v1/files/retrieve_content?file_id=` 下载 |
| `voice_list`（`provider: unisound`） | 查询系统/已克隆音色 | `POST /v1/audio/voices/query` |
| `voice_clone`（`provider: unisound`） | 声音克隆（参考音频 WAV → 自定义 voice_id） | 上传 purpose `voice_clone`/`prompt_audio` → `POST /v1/audio/voices/clone` |
| `document_parse`（`provider: unisound`） | U2-OCR 文档解析（JPG/PNG/PDF/TXT → Markdown） | 上传 purpose `ocr_async_input` → `POST /v1/files/parser/tasks` → `GET /v1/files/parser/tasks/{id}` 轮询 → 优先按 `md_file_id` 下载，`md_file_url` 仅作受信 HTTPS 回退 |
| `image_extract`（`provider: unisound`） | 图片信息抽取与分类（general/medical × classify/extract） | [POST /v1/ocr/image/extract](https://maas.unisound.com/docs/api/ocr-extract)：multipart `model=u2-ocr/u2-ocr-med`、`type=image`、`file`（Base64 Data URL）、`prompt`；图片 ≤10 MB |

设计取舍：
- **凭据不落盘**：调用时经 `resolveKey()` 从宿主 credentials 服务取 `UNIFIED_ROUTER_UNISOUND_API_KEY`，不写官方 Skill 的 `.env.local` / `api-keys.json`；Key 不进入返回值与错误文案。
- **医疗分类候选 prompt** 从官方包提取到 `lib/unisound-tools-prompts/medical-classify.txt`（随 `lib` 打包）。[U Plan 订阅概要](https://maas.unisound.com/docs/token-plan/overview) 列明套餐包含 `u2-ocr-med` 赠送额度。
- **输入/输出边界**：本地输入默认允许工作区、`/sdcard/Download` 与工具输出目录；可用 `UNIFIED_ROUTER_UNISOUND_ALLOWED_INPUT_DIRS` 覆盖默认根。输出只落 `unisound-tools-output/` 或媒体目录的直接子文件，0600、禁止覆盖；TTS 在创建计费任务前先独占预留目标。上传流式，JSON/Markdown/音频下载均有字节上限。
- **统一音频参数与附件**：`audio_transcribe` 的 `format`、`enable_auto_lang`、`speaker_num`、`context`、`sample_rate` 会透传给云知声 U2-ASR；`file_url` 只接受公网 HTTPS（拒绝私网、回环与用户信息）。TTS 产物写入文件后再创建会话附件与媒体绑定；附件写入失败时错误文案保留已保存路径，且不会重复合成。桥接优先使用本次工具执行的附件服务，附件服务晚于媒体 entry 就绪时仍可正常读取与保存。
- **Markdown 下载来源**：优先使用官方 `md_file_id`；`md_file_url` 回退仅允许 HTTPS `*.unisound.com`，可用 `UNIFIED_ROUTER_UNISOUND_TRUSTED_DOWNLOAD_HOSTS` 显式扩展，禁止重定向且不携带凭据。
- **注册契约**：`ctx.tools.register(defineTool(...))`（`@deepseek-ai/dsh-tools`，动态 import，optional peer；旧核心无 tools 服务时开关报「未能启用」但不影响推理）。注册串行化，dispose 释放全部工具。
- 业务码 `base_resp.status_code` 非 0 即失败，错误文案只带业务码与截断后的 `status_msg`。

### 1.3 控制台会话自动获取（云知声）

额度读取的控制台 Cookie 不再要求手工配环境变量，设置页云知声「渠道」分区提供「控制台会话」行：
- **浏览器登录**（`apikey.consoleLogin`）：复用 `lib/browser-login.js` 的 `launchIsolatedBrowserCookieLogin`，独立临时 Profile **直达 `https://maas.unisound.com/login` 登录页**（而非 `/admin/subscript` SPA shell——未登录时 SPA 先下发匿名 JSESSIONID 再前端跳转，收割易抓到登录换发前的旧会话），用户扫码/验证码登录后经 CDP 收割 `maas.unisound.com` 域 Cookie，用 `GET /manager/account/info`（`errorCode '0'` 且 `result` 非空）验证。**两轮稳定复验**：首次 verify 通过只记候选，≥1.5s 后下一轮收割拿到同一会话且仍有效才接受——防登录成功瞬间服务端换发 JSESSIONID（session fixation 防护）时存到换发前短暂仍有效的旧 ID。验证通过后写入凭据引用 `UNIFIED_ROUTER_UNISOUND_CONSOLE`。登录地址经快照 `consoleLoginUrl` 透出供界面展示。
- **粘贴 Cookie**（`apikey.setConsoleSession`）：同样先验证再存；**清除**（`apikey.clearConsoleSession`）删除凭据。
- 额度读取（`readApiKeyQuota`）**凭据会话优先于环境变量** `UNIFIED_ROUTER_UNISOUND_CONSOLE_COOKIE`；只读 GET 也随 Cookie 带 `X-XSRF-TOKEN` 头（取自 `XSRF-TOKEN` Cookie，与浏览器行为一致）。实测 `/manager/u-plan/subscription/current` 返回的 `weeklyPointsTotal` / `weeklyPointsRemain` / `weeklyPointsUsed` 为十进制字符串（未激活 5 小时窗口时省略 `window5hLimit` / `window5hRemain`），且超出窗口时偶发负剩余字符串；读数层在未开启 5 小时窗口时按套餐档位（`U-FREE`: 500 / `U-STANDARD`: 2000 / `U-PLUS`: 12000 或 `weeklyPointsTotal / 5`）补齐完整 5 小时积分窗口，并将负剩余归零。返回另附带 `giftQuotas[]`（`modelId` / `remainAmount` / `totalAmount` / `usedAmount` / `unit`），`apiQuotaAmount` 兼容纯非负十进制字符串，`projectApiKeyQuota` 同步白名单投影 `gifts`。
- 「当前套餐」与额度共用现有只读请求，根据 `planCode` 展示 [官方档位名称](https://maas.unisound.com/docs/token-plan/overview) Free / Standard / Plus。缺失或未知代码时不显示套餐，不从积分余额推断，也不把套餐显示在普通 API 渠道。
- 同一接口可返回 `window5hResetIn*` 和 `weeklyResetIn*` 倒计时；额度药丸和设置页以最近采集时间为基准展示约多久后重置。未给出倒计时的窗口只显示余量，不使用套餐结束时间代替重置时间。
- 控制台会话只发往 `maas.unisound.com`，读取禁止重定向；Cookie 原文不进任何返回值、日志与错误文案。

### 百度千帆 Token Plan 个人版（`qianfan`）

| 项 | 值 | 来源 |
|---|---|---|
| 端点 | OpenAI 兼容 `https://qianfan.baidubce.com/v2/tokenplan/personal`（`POST /v2/tokenplan/personal/chat/completions`），专属 API Key Bearer 鉴权 | [快速开始](https://cloud.baidu.com/doc/qianfan/s/kmracfgi2)（2026-11-11） |
| 目录 | `GET /v2/tokenplan/personal/models`（2026-11-26 真实 Key 实测 HTTP 200 返回 12 条，仅 `id`/`object`/`owned_by`），过滤 `*-ocr*` 非聊天模型（实测 `unlimited-ocr-2` 走 chat/completions 回 400），空表回落官方兜底清单 | 2026-11-26 真实 Key 实测 + [个人版文档](https://cloud.baidu.com/doc/qianfan/s/Dmrabu8b6) |
| 模型 | 当前 Token Plan 个人版兜底为 `ernie-5.5-flash-preview`、`ernie-light-dt-1.0`、`deepseek-v4.1-flash-1017`、`deepseek-v4-pro-0813`、`glm-5.3`、`glm-5.3-flash` 与控制台路由别名 `qianfan-code-latest`。`unlimited-ocr-2` 仍是官方文档解析模型，但 chat 端点实测 400，继续从对话目录过滤。旧表里的无日期 Flash、V4 Pro、V4 Flash 0731、GLM-5.2/5.1 不再进入兜底；上游目录仍优先 | [Token Plan 个人版](https://cloud.baidu.com/doc/qianfan/s/Dmrabu8b6)（2027-01-02） · [模型列表](https://cloud.baidu.com/doc/qianfan/s/rmh4stp0j)（2026-12-30） |
| 思考 | `thinking: { type: 'enabled' \| 'disabled' }`；DeepSeek V4 系列与 `ernie-light-dt-1.0` 另支持 `reasoning_effort`；`ernie-5.5-flash-preview` 的逐模型条目仍为关闭或 `low` / `medium` / `high`（默认 `high`）；`glm-5.3` / `glm-5.3-flash` 仅支持开启。按量 DeepSeek 发布 `off/high/max`，GLM-5 发布 `off/high` | [深度思考文档](https://cloud.baidu.com/doc/qianfan-docs/s/Wm95lyynv)（2026-12-14）与[模型默认参数](https://cloud.baidu.com/doc/qianfan/s/6mh4stoyf) |
| 控制台额度 | 专属 API Key 无公开余额端点；浏览器登录 `https://console.bce.baidu.com/qianfan/resource/token-plan`（或粘贴 Cookie，存 `UNIFIED_ROUTER_QIANFAN_CONSOLE`）调 `GET /api/qianfan/charge/tokenPlanPersonal/resource`，跳过 `Released`/过期条目，按 `billingMode` 投影为 `monthly-credits`（积分制）或 `monthly-tokens`（Token 制），忽略响应中的 `apiKey` 字段 | 控制台前端协议（参考 `yetone/magpie#5860` / `@8f3f7a4`） |
| 限流/耗尽 | `429 token_plan_person_rate_limit_exceeded` 记 RPM 限速；`429 token_quota_exceeded` / `quota_exceeded` 为月度额度耗尽不记短时限速 | [个人版专属错误码](https://cloud.baidu.com/doc/qianfan/s/Dmrabu8b6) |

### 阿里云百炼 Token Plan（`bailian`）

| 项 | 值 | 来源 |
|---|---|---|
| 端点 | OpenAI 兼容 `https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`（`POST /compatible-mode/v1/chat/completions`），`sk-sp-` 专属 API Key Bearer 鉴权 | [Cursor 接入指南](https://help.aliyun.com/zh/model-studio/cursor) · [Token Plan FAQ](https://help.aliyun.com/zh/model-studio/token-plan-faq)（2026-11-21） |
| 目录 | `GET /compatible-mode/v1/models` 不提供类型字段。聊天目录及其缓存只收下表文本模型；视频、语音由媒体工具从同一响应分流，图片由图像工具提供 | 2026-11-26 真实 Key 实测 + 2026-12-08 目录缓存 + [个人版订阅与权益](https://help.aliyun.com/zh/model-studio/token-plan-personal-overview) |
| 模型 | `auto`、`qwen4-max`、`qwen4-35b-a3b`、`qwen3.8-max`、`qwen3.8-flash`、`qwen3.7-max`、`qwen3.7-plus`、`qwen3.6-flash`、`deepseek-v4.1-flash`、`deepseek-v4.1-flash-1017`、`deepseek-v4.1-flash-1214`、`deepseek-v4-pro`、`deepseek-v4-pro-0813`、`deepseek-v4-flash-0731`、`glm-5.4`、`glm-5.3`、`glm-5.2`（`qwen4-max-preview` 已下线；决策模型只保留 `decision-model`，走独立 SystemOne 端点） | 2026-11-26 真实 Key 实测 + [个人版订阅与权益](https://help.aliyun.com/zh/model-studio/token-plan-personal-overview)（2027-01-02 复核） |
| 思考 | `enable_thinking: true \| false`；Qwen4/Qwen3.8/DeepSeek V4 系列同时支持 `reasoning_effort`（`low`/`high`/`xhigh`，实测 `off`/`high`/`xhigh` 均正常）；**`glm-5.3` 实测发 `enable_thinking: false` 回 HTTP 400（`restricted to True`），仅提供开启档**；`auto` 不下发思考参数 | 2026-11-26 真实 Key 逐模型实测 + [OpenAI 兼容 Chat 文档](https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions) |
| 控制台额度 | 专属 `sk-sp-` Key 用于推理。额度支持阿里云 AK/SK（`GenerateCLIAccessToken` → `/cli/api.json`，无需浏览器）或控制台 Cookie（`SEC_TOKEN` → `/data/api.json`，不硬编码 `switchAgent`）。两者均按 `per5HourPercentage` / `per1WeekPercentage` / `per1MonthPercentage` 投影百分比窗口 | `fetchBailianConsoleGateway` 与 `test/apikey-providers.test.mjs` |
| 限流/耗尽 | `429 Requests rate limit exceeded` / `Throttling*` 记限速；`429 insufficient_quota` 为套餐额度耗尽不记短时限速 | [Token Plan FAQ](https://help.aliyun.com/zh/model-studio/token-plan-faq) |

#### 官方支持模型名单（目录白名单）

来源：[个人版订阅与权益 · 支持的模型](https://help.aliyun.com/zh/model-studio/token-plan-personal-overview)（2026-12-08 抓取）。下表「过滤」仅指不进入聊天选择器。例如 `happywan` 走视频工具。实际工具清单由 `lib/media-providers/bailian.js` 和图像注册表决定。新增时同步 `BAILIAN_MODEL_TYPES` 和对应工具规格。

| 类型 | 模型 ID |
|---|---|
| 文本生成（发布） | `auto`、`qwen4-max`、`qwen4-35b-a3b`、`qwen3.8-max`、`qwen3.8-flash`、`qwen3.7-max`、`qwen3.7-plus`、`qwen3.6-flash`、`deepseek-v4.1-flash`、`deepseek-v4.1-flash-1017`、`deepseek-v4.1-flash-1214`、`deepseek-v4-pro`、`deepseek-v4-pro-0813`、`deepseek-v4-flash-0731`、`glm-5.4`、`glm-5.3`、`glm-5.2` |
| 图片生成（过滤） | `qwen-image-3.0-pro`、`qwen-image-3.5`、`wan2.7-image`、`wan2.7-image-pro` |
| 视频生成（过滤） | `wan3.0-video`、`happyhorse-1.1-i2v`、`happyhorse-1.1-t2v`、`happyhorse-1.1-r2v`、`happywan` |
| 语音（过滤） | `qwen-audio-3.0-tts-plus`、`qwen-audio-3.0-realtime-plus`、`qwen-audio-3.0-asr-flash` |
| 决策（过滤） | `decision-model`（走独立 `/compatible-mode/v1/systemone`，chat 端点实测报 400） |

图像工具已登记 `qwen-image-3.5`（DashScope 同步协议，`response_format:'b64_json'`，1K/2K）。`wan2.7-image` / `wan2.7-image-pro` 的官方参数表没有 `response_format`、只返回图片 URL；现有 legacy 图像执行器只解析 Base64，因此暂不登记，需另补 URL 下载白名单与执行钩子。

### 阶跃星辰 Step Plan（`stepfun`）

| 项 | 值 | 来源 |
|---|---|---|
| 端点 | OpenAI 兼容 `https://api.stepfun.com/step_plan/v1`（`POST /step_plan/v1/chat/completions`），Step Plan API Key Bearer 鉴权 | [推理模型接入](https://platform.stepfun.com/docs/zh/step-plan/integrations/reasoning-api)（2026-11-04） |
| 目录 | `GET /step_plan/v1/models`（实测无 Key 返回 401，端点存在），过滤 `stepaudio*`/`step-tts*`/`step-asr*`/`step-1x*`/`step-video*`，空表回落官方兜底清单 | 2026-11-26 端点探针 + 官方文档 |
| 模型 | `step-5`（1,024,000 / 64,000，多模态）、`step-3.7-flash`（256K，多模态）、`step-3.5-flash-2603`（256K）、`step-3.5-flash`（256K）、`deepseek-v4.1-flash`（DeepSeek V4.1 Flash 1214，1,024,000 / 64,000，多模态）、`step-router-v1`（已下线） | [推理模型接入](https://platform.stepfun.com/docs/zh/step-plan/integrations/reasoning-api)（2026-11-04）、[DeepSeek V4.1 Flash](https://platform.stepfun.com/docs/zh/guides/models/deepseek-v4-1-flash) 与 2026-12-23 真拉 `/step_plan/v1/models`；Step 5 输出于 2027-01-02 复核 |
| 思考 | Step 5 支持 `low/medium/high/xhigh/max`；Step 3.7 Flash 支持 `low/medium/high`（默认 `medium`）；Step 3.5 Flash 与 2603 只支持 `low/high`，上游未声明默认档；DeepSeek V4.1 Flash 支持 `none/low/high/max`（默认 `high`，`none` 关闭思考；上游目录不下发档位表，由 `STEPFUN_SPECS` 补齐并映射 DSH `off → none`）；`step-router-v1` 不下发 | [推理模型](https://platform.stepfun.com/docs/zh/guides/developer/reasoning)（2027-01-02 复核）与 [Chat Completions API](https://platform.stepfun.com/docs/zh/api-reference/chat/chat-completion-create) |
| 套餐额度 | 推理 API Key Bearer 调 `GET /step_plan/v1/usage`，不需要控制台 Cookie；`credit_buckets` 的 `total` / `remaining` 优先投影为 `monthly-credits` / `pack-credits`，界面按 M Credits 显示真实余量与总额度，只有缺绝对额度时才回退 `monthly-percent`。**DeepSeek V4.1 Flash 月度上限为套餐月度总额度的 10%**：用量接口只返回总额度与剩余额度、不含分模型调用明细，Key 路径只报告推算上限（`caps`，`deepseek-monthly`，带 `sharePercent: 10`），不推算 DeepSeek 已用或剩余 | 2026-12-23 真拉响应、[查询套餐用量](https://platform.stepfun.com/docs/zh/step-plan/usage) 与 [套餐与计费](https://platform.stepfun.com/docs/zh/step-plan/pricing) |
| DeepSeek 专属池 | **真实已用/剩余只在控制台 RPC**：`POST https://platform.stepfun.com/api/step.openapi.devcenter.Dashboard/QueryStepPlanRateLimit` 的响应字段 `model_pool_rate_limits[]`（`pool_key`（如 `deepseek`）/ `models[]` / `limit` / `used` / `remaining` / `reset_time` / `window` / `left_rate`，int64 为十进制字符串，`left_rate` 是 0..1 剩余比例）。该 RPC **拒绝 API Key**（403 `api key not permitted for this method`），必须用控制台会话（Oasis-Token）。有会话时 `keyQuota.fetch` 在 Key 主路径后补读：真池覆盖同模型推算上限（`caps` 带 `used/remaining/resetInMs`），控制台 5 小时/周百分比窗口只补缺口；控制台失败不影响 Key 主路径。无会话时一切照旧 | 2026-12-24 真实 Key 实测 403 + 控制台前端生成 proto 字段表（`StepPlanUsageRecord` / `ModelPoolRateLimit`）核实 |
| 控制台会话 | 可选增强，独立凭据 `UNIFIED_ROUTER_STEPFUN_CONSOLE`。**入口必须是平台页** `platform.stepfun.com/step-plan`：平台会话只经平台自己的 SSO 建立（未登录 → `account.stepfun.com/authorize?source_app&redirect_uri=<platform>/auth/callback&state` → 平台回调写会话，2026-12-24 控制台前端代码核实）。直开账号中心 `/login` 只登录账号中心，平台域没有会话，收割永远等不到（0.10.8 回归，表现为登录后不读 Cookie、不关闭）。`cookieUrls` 只取 `https://platform.stepfun.com/`（`Network.getCookies` 按 URL 过滤，含父域），不做 Cookie 名白名单（会话可能落在 HttpOnly 的其他名字上，以 verify 为准）；账号中心自己的 token 对平台 RPC 是 `token is illegal`，不进候选。统计 Cookie（`Hm_*` / `_ga` 等）由规格 `ignoreCookies` 排除，否则每轮换值会让「连续两次一致」复验永远不收口。请求头与官方前端拦截器一致带 `oasis-appid: 10300`、`oasis-platform: web`。`Oasis-Token` 是「30 分钟 access JWT...约 30 天 refresh JWT」；access 临近过期时调用官方 `POST /passport/proto.api.passport.v1.PassportService/RefreshToken` 续期并写回凭据，控制台额度接口 401/403 时也先续期再重试一次。桌面独立浏览器收割，手机本机转接（`consoleRelayLogin`），粘贴 Cookie / cURL / 裸 Oasis-Token 保留 | 2026-12-02 实测 + 2026-12-24 平台前端 SSO / Connect 拦截器代码核实 + 2026-12-25 真实续期核实 |

### 蚂蚁数科 Token Plan（`antmaas`）

**订阅套餐，不是按量付费。** 官方当前口径（[Token Plan for Agent](https://maas.antdigital.com/dt-maas-docs/en-US/token-plan-agent)，2026-12-24 抓取）以 **Credits** 统一计量，扣减量取决于模型、输入输出、思考模式、工具调用等；套餐专属 Key 与通用按量 Key 是两种凭证。

| 项 | 值 | 来源 |
|---|---|---|
| 推理端点 | `https://maas-api.antdigital.com` + `POST /v1/chat/completions`，Bearer 鉴权；200 响应含 `reasoning_content`（思考流）与 `content` | 2026-12-19 真实套餐 Key 实测 |
| 文档/控制台域 | `maas.antdigital.com`：其 `/v1/*` 的 **POST 一律 405**「Request method 'POST' is not supported」，是文档/控制台后端，不是推理网关。**不要**把渠道端点指向它 | 2026-12-19 实测（`/v1`、`/api/v1`、`/openai/v1`、`/chat/completions` 均 405） |
| 目录 | `GET /v1/models` 返回 **81 条**，字段实测为 `id`、`display_name`、`max_input_tokens`（上下文）、`max_tokens`（输出上限）、`type`（恒为 `model`）、`capabilities`（当前恒为 `null`）、`created_at`。**默认只返回 20 条且 `has_more: true`**；`after` / `starting_after` / `page` / `offset` 都不翻页（都返回同一页），**只有 `?limit=100` 能一次拉全**，故规格固定请求 `?limit=100` | 2026-12-19 实测 |
| 模型过滤 | 三条判据（`/v1/models` 的 `type` 恒为 `model`、`capabilities` 恒为 `null`，只能按 id 与公开补充数据判定；实测 78 条中 36 条非对话）：① 媒体生成系列前缀 `happywan*` / `happyhorse*` / `wan2,3*` / `minimax-h3*` / `qwen-image*` / `agentar_*` / `qwen3-tts*` / `qwen3-asr*` / `qwen-audio*`（视频、图像、语音模型没有 `max_input_tokens` / `max_tokens`）；② 词元排除 embedding / rerank / tts / asr / speech / voice / audio / video / image / ocr / moderation / realtime（用词元而非子串，避免 `qwen3.5-image2text`、`qwen3-vl-plus` 这类图像理解模型被误伤）；③ 实测打不通 chat 的 `lingdt-decision-*`（400 `Protocol conversion is not supported`）。官网公开 `typeList` 含媒体生成类型且不含文本/代码生成时优先排除 `MAGI-2` 等无媒体词元的新型号；补充接口失败仍保留已知本地反例。多媒体模型只从 LLM 目录排除，尚未作为媒体工具接入 | 2026-12-23 真实 Key 拉取 78 条核对 + 逐模型实测；2027-01-02 公开 `typeList` 复核 |
| 旧版标记 | 复用 `lib/model-catalog.js` 的 `modelRecommendationExclusions`：同族版本比较（含 `ling` / `lingsante` 品牌）、未带日期的 `deepseek-flash` 别名归一为 `deepseek-v4-1-flash-1017`；`qwen-coder-turbo`、`qwen3-coder-plus`、`qwen3-coder-flash`、`qwen3.5-27b`、`qwen3-vl-plus`、`ling-3.0-flash-fin`、`ling-3.0-flash-sante` 列入过时表。旧版默认移出推荐但保留在目录中，可手动启用 | 2026-12-23 真实目录核对 + `test/antmaas-catalog.test.mjs` |
| 上下文/输出 | 先取 `/v1/models` 的 `max_input_tokens` / `max_tokens`（与 OpenAI 字段名不同）；缺失时用官网公开列表的 `contextLength` / `maxCompletionTokens` 补，再缺才交给 pi-ai。不设兜底清单 | 实测 + [获取模型列表](https://maas.antdigital.com/dt-maas-docs/get-model-list) |
| 图片输入 | `/v1/models` 的 `capabilities` 恒为 null（官方文档：「该值不表示模型不支持某项能力」）。改用官网公开模型服务列表 `GET https://maas.antdigital.com/api/v1/model-service/public/page-list?page=N&pageSize=100`（无需鉴权，137 条）的 `tagList` 中 `INPUT_TYPE`：含 `IMAGE` 即 `attachment: true`，只有 `TEXT` 即 `false`（pi-ai 不得改回）。规格经通用 `catalog.supplement` 取一次，失败不影响主目录。它的 `enable_thinking` / `reasoning_effort` 声明与实测不符，思考档位不用它 | 2026-12-24 官网接口 + 41 个对话模型核对 |
| 思考档位 | 网关把 `reasoning_effort` 透传给原厂，允许值逐模型不同，`effortBody` 发规范名、`off` 译为 `none`。分模型表 `ANTMAAS_EFFORT_RULES`：DeepSeek（除 `deepseek-v4-pro`）/ `qwen4-max` / Qwen 3.8 / `kimi-k3` / `glm-5.2` / Ling 系列为 `off…max`；Qwen 3.5–3.7 与 VL、`glm-5.1`、`kimi-k2.6` 为 `off…xhigh`；`kimi-k3.1-pro`（`minimal…max`）与 `kimi-k2.7-code`（`minimal…xhigh`）接受 `none` 但照常思考，不发布 `off`；MiniMax M 系列「requires adaptive thinking」拒收 `none`，为 `low…max`（M2.5 为 `low…xhigh`）；`glm-5.3/5.4` 只收 `low/high/max`；`deepseek-v4-pro` 为 `low…max`。`step-3.7-flash`、`qwen3-coder-*` 非法值也返回 200（参数被忽略），不发布档位。默认档只在官方写明时声明：DeepSeek 与 `qwen4-max` 为 `high`。表外新模型不发布档位 | 2026-12-24 本人套餐 Key：非法值探测 41 个模型的校验报错 + 逐档与 `none` 实测 `reasoning_tokens` |
| 参考倍率 | 官方「Credits 消耗参考倍率」（以 `qwen3.7-plus` 基础档为 1x）挂「参考」徽标：`ling-3.2-air` 0.2、`ling-3.2-flash` 0.8、`qwen3.7-plus` 1、`minimax-m4` 2.5、`glm-5.4` 3.6、`qwen4-max` 4、`kimi-k3.1-pro` 8.1、`kimi-k2.7-code` 3.35；峰谷或长短上下文两档写区间：`deepseek-v4.1-flash-1017` 0.5–1、`qwen3-coder-flash` 0.5–3。已从当前官方表撤回的旧值不再显示。参考倍率不带 `multiplier`，不参与推荐比较 | [Token Plan for Agent §4.1](https://maas.antdigital.com/dt-maas-docs/en-US/token-plan-agent)（2027-01-02 复核） |
| 限流 | 实测 429 `{"error":{"type":"rpm_limit_exceeded","code":"rpm_limit_exceeded","message":"rpm rate limit exceeded"}}`，`rateLimit.codes` 映射为 `rpm` | 2026-12-24 实测 |
| 额度 | **走控制台会话（Cookie）**：`GET /api/v1/tenants/me/credit/plan/overview` 与 `.../credit/plan/packages`，`success:true` + `data`；`tenants/me` 无需租户 ID。overview 给 `totalCredit` / `totalRemainingCredit` / `totalConsumedCredit` / `monthlyConsumedCredit` / `activePackages[]` / `nearestExpireDays`，packages 给逐套餐 `usedCredit` / `totalCredit` / `expireTime` / `status:'ACTIVE'`。归一化成一条 `monthly-credits` 窗口（used/limit/remaining + 最近到期 `resetInMs`），能力位 `quota: true` + `consoleSession: true`。推理 Key 无余额接口（`balance: null`），`/v1/usage`、`/v1/quota`、`/v1/billing/*` 全部落到文档 SPA，不是 API | 2026-12-19 登录控制台实测 |
| 控制台登录 | 设置页「控制台会话」复用通用登录器：桌面独立浏览器收割；手机通过本机转接画面展示支付宝官方二维码，由用户本人使用**支付宝账号**扫码并完成官方实名 / MFA。转接使用桌面视口（窄屏会隐藏二维码），默认完整适配、可手动放大平移，不读取或保存二维码令牌。只接收 host 域或 `antdigital.com` 父域的 `ALIPAYJSESSIONID` 与 `authorization`，用 overview 接口复验后写入宿主凭据。跨域 SSO 不接单源反代；粘贴 Cookie / cURL 仍保留 | 2026-12-23 官方登录页、真实转接出码与通用登录链路回归 |
| 凭证 | 套餐专属 Key 在控制台 Token Plan 页面查看/复制；**配置通用 `sk-xxxxx`（如按量 Key）会被识别为按量付费**，套餐额度不抵扣且照常出账单（客户端 `keyGuide` 已明示） | 官方文档 §4 |

**旧版 Prompt 次数档位已作废**：2026-12-19 抓取的「5 小时 / 每周 / 每月 Prompt 次数」档位表与当前官方文档不符，已删除；控制台 API 也只按 Credit 计量，界面显示 Credit 余额。

**仍待核实**：控制台会话失效的错误信封。2026-12-24 本机保存的会话（只含 `ALIPAYJSESSIONID`）对 `credit/plan/overview` 返回 `{"success":false,"errorMsg":"Forbidden"}`，已按此判过期；登录收割要求 `ALIPAYJSESSIONID`，缺 `authorization` 时是否仍可用需用户重新登录后复核。

### 普通 API（按量）

普通 API 有独立的提供方开关、凭据、模型目录与模型设置；默认关闭，不读取或自动复用现有 Plan 密钥。普通入口的推理可能产生按量费用，不消耗插件中的 Plan 套餐额度。

| 入口 | 推理与目录 | 配置 |
|---|---|---|
| StepFun API | 国内 `https://api.stepfun.com/v1`；标准 [模型目录](https://platform.stepfun.com/docs/zh/api-reference/models/list)，不加入 Plan 专属 Router | 普通 API Key |
| 千帆 API | `https://qianfan.baidubce.com/v2`；[模型目录](https://cloud.baidu.com/doc/qianfan-api/s/Amwbl43sp)只注册支持 Chat Completions 的在线对话模型 | 普通千帆 API Key |
| 百炼 API | 北京工作空间域名；[原生模型目录](https://help.aliyun.com/zh/model-studio/list-models)分页，推理使用该工作空间的 OpenAI 兼容接口 | 同一工作空间的 `llm-…:sk-…`（工作空间 ID:普通 API Key） |

三个按量渠道的目录端点普遍只回 id（千帆回 `type`/`status`/`endpoints`，百炼回 `model_info`，StepFun 只回 id），缺上下文/输出是常态而非异常。解析结果一律过 `lib/pi-ai-catalog.js` 的 `withPiAiModelSpec()`：用宿主自带的 `@earendil-works/pi-ai`（`dist/providers/data/*.json`）按**原厂口径**补齐上游缺的字段，上游给了值的不覆盖，表里也没有的记 0 不编造。该表由 `scripts/gen-pi-ai-catalog.cjs` 从本机 asar 生成（一行 = 一个真实 endpoint 的完整规格，**不跨 provider 逐字段取最大**，避免拼出没有任何 endpoint 真在提供的组合）。

**额度读取**：StepFun 按量用推理 Key 直读 `GET /v1/accounts`（`balance` 可用余额，`total_cash_balance` / `total_voucher_balance` 为累计充值/赠送，单位 CNY）；白鹿走门户会话 Cookie（见上「白鹿 OpenAPI」）。千帆 / 百炼按量只有 AK/SK 签名的账单接口（百炼 `GetBillingOverview` / `GetBillingTrend`，千帆量包 `DescribePackageResources` 与账户级 `cash/balance`），均为**已发生费用或账户级财务**、非「剩余额度」，Bearer Key 读不到，故两者不配 `balance` / `consoleQuota`。

**展示与上报**：`available` 表示上游直接给出的可用金额，零也保留。累计充值和赠送都已知、合计为正且不低于可用金额时，才可推算 `used` 与 `limit`。否则只显示可用金额，不补「已用 0」。控制台与独立 Key 账单各用自己的时间和币种。Subusage 不列账单流水，套餐优先显示余量比例最低的周期；详情在设置页查看。多账号低余额开关不适用于单 Key。

三个已修的解析缺陷（都会表现为「拉不到模型」）：

- **千帆 `type` 是可选字段**（官方模型列表文档标可选）：旧实现写 `type === 'chat'`，把省略该字段的在线对话模型整条丢掉；现改为「只有明确写了别的类型才排除」。
- **千帆 `endpoints` 形态不定**（文档标 string、响应示例是数组）：旧实现用 `includes('/chat/completions')` 子串匹配，既漏判只写 `chat/completions` 的合法形态，也误收 `…/chat/completions-extra`；现按规范化路径尾段比对，缺失/空数组不挡。
- **百炼分页字段可能是字符串**（实测 `page_no: "1"`）：旧实现 `page + 1` 是字符串拼接得 `"11"`，永远翻不到第 2 页；现先归一化再运算。

`attachment` 在上游缺席时**不写该键**（而不是 `false`），索引才能按原厂口径补图；写成 `false` 等于声明「上游明确不支持」，会把补图挡在门外。

**Key 保存与发布分离**：`apikey.setKey` 先写凭据、再拉目录与发布适配器。凭据写成功即返回 `{hasApiKey, published}`；后续发布失败只记警告并回 `published: false`，不再让整个调用抛错 —— 旧实现会把「凭据已落盘但发布失败」报成「保存失败」，用户反复重填也无效。

**千帆按量 ERNIE Flash 思考方言**（官方口径 2026-12-01 直接读官方 HTML 核实）：`ernie-5.5-flash-preview` 支持 `low/medium/high`、默认 `high`、默认开启思考；官方指南不建议同时使用多个思维链控制参数。故按量走**单参数**：默认档 `high` 只发 `thinking: {type:'enabled'}`（不依赖服务端默认值），`low`/`medium` 只发 `reasoning_effort`，`off` 才发 `thinking: {type:'disabled'}`。不复用 Token Plan 的 `requestBody` 分支（它会折叠 low/medium、允许 disabled、并带套餐输出封顶）。

Agnes 原入口已使用普通网关。云知声只保留 U Plan 入口（按量入口已移除，普通与 U Plan 的[密钥类型仍相互独立](https://maas.unisound.com/docs/token-plan/quickstart)，U Plan 入口不读取按量额度）。商汤普通 SenseCore 的鉴权与协议不同，现有商汤 Token Plan 不做隐式回退。

### 控制台额度与限速提醒

- 控制台会话来源：设置页浏览器登录/粘贴（存凭据引用，见 §1.3），或宿主启动环境变量 `UNIFIED_ROUTER_AGNES_CONSOLE_TOKEN`（Agnes）/ `UNIFIED_ROUTER_UNISOUND_CONSOLE_COOKIE`（云知声，作回退）。推理仍使用原 API Key。
- 设置页「渠道」展示读取到的控制台额度。会话缺失或失效时显示对应状态及控制台入口；额度状态不改变推理注册或模型开关。
- 推理命中 HTTP 429 后显示限速倒计时，优先用 `Retry-After`，缺失时估算 60 秒。云知声 JSON 业务码 `100501` / `100502` 分别显示 RPM / TPM，已识别的余额或套餐耗尽不生成倒计时。提醒不自动重试，也不拦截请求。

## 2. 数据结构

### 目录行（后端内部，`row`）

```js
{
  id: 'agnes-3.0-flash',   // 上游模型 id，≤256 字符
  name: 'Agnes 3.0 Flash', // 展示名
  context: 524288,         // 上下文窗口，0 = 未知
  output: 65536,           // 最大输出，0 = 未知
  attachment: true,        // 是否接受图片输入
  reasoning: true,         // 是否有思考能力
  efforts: ['off', 'low', 'medium', 'high'], // 取值 ⊆ PLAN_EFFORTS（lib/sensenova-params.js）；[] = 没有思考档位
  defaultEffort: 'off',    // 可省略
}
```

### 渠道规格（`lib/apikey-providers.js`）

```js
export const APIKEY_PROVIDERS    // 按渠道 id 索引的冻结规格表
export const APIKEY_PROVIDER_IDS // Object.freeze(Object.keys(APIKEY_PROVIDERS))
export function apikeyProvider(id) // 未知 id 返回 undefined

spec = {
  id: 'agnes',
  title: 'Agnes',
  endpoint: 'https://api.agnes-ai.cn',         // origin，不带路径
  chatPath: '/v1/chat/completions',
  baseUrl: 'https://api.agnes-ai.cn/v1',       // 交给 pi-ai 的 baseUrl
  credentialRef: 'UNIFIED_ROUTER_AGNES_API_KEY',
  catalog: {
    request(key) { return { url, headers } },  // 单页请求；云知声分页由 pages 控制
    parse(json) { return row[] },              // 过滤非聊天模型，坏形状返回 []
  },
  fallback: row[],                             // 拉不到上游目录时的兜底（只放确认存在的 id）
  effortBody(effort, row) { return object | undefined }, // 合并进请求体的思考字段；effort 可为 'off'
  balance: null | {
    requests(key) { return [{ url, headers }] },
    parse(jsons) { return { used, limit, unlimited, unit } | null },
  },
  // 可选：没有这一段就不读控制台、也不显示「控制台额度」行。
  consoleQuota: {
    consoleUrl: 'https://…',                    // UI「打开控制台」链接，经快照透出给客户端
    baseUrl: 'https://…',                       // 控制台 API 基址（与 endpoint 不同域）
    credentialEnv: 'UNIFIED_ROUTER_…_CONSOLE',  // 宿主凭据里没有会话时的环境变量回退
    headers(session) { return { … } },          // 鉴权头：Bearer Token 或 Cookie（+ XSRF）
    paths: ['/usage'],                          // 并发 GET；失败的响应以 null 交给 read
    pick(json) { return data | null },          // 成功判据 + 取数据体（各家成功码字段不同）
    read(jsons) { return { windows, gifts, balance } }, // 归一化成额度窗口
    expiredCodes: ['401', '403'],               // 命中即判「会话已过期」
    expiredPattern: /未登录|session.{0,5}超时/i, // 可选：中文错误串判据
  },
  rateLimit: {                                  // 可选；缺省则只认 429 且不限流类型
    scanOnOk: false,                            // true = 2xx 也读 body（上游用 200 回限流体）
    codes: { '100501': 'rpm', '100502': 'tpm' }, // 业务码 → 限流类型
  },
}
```

**共享层不得按渠道名分支。** 控制台额度的取数与解析全部写在规格里（与 `catalog.request/parse` 同构），
`lib/apikey-quota.js` 只是执行器：取凭据 → 并发请求 → 归一化状态，**不含任何渠道名判断**。
`rateLimit.codes` 同理。这条纪律由 `test/apikey-new-channel.test.mjs` 守住 —— 它用一个虚构渠道
（`fixture-key`，地址都是 `example` 域）走通额度读取、限流识别与管理器全链路；哪天新渠道必须改
`lib/` 里的共享文件才能接入，那条用例会先红。

控制台页面地址也只存在规格一处：`consoleQuota.consoleUrl` 经渠道快照的 `consoleQuotaUrl` 字段透出给客户端，
客户端不再维护「渠道 id → URL」的映射表（那张表是第二份真源，加渠道时必漏）。

云知声目录有分页：`catalog.request(key, cursor?)` 接受可选的 `after_id` 游标，`catalog.next(json)` 返回下一页游标或 `undefined`。Agnes 的 `next` 恒返回 `undefined`。

### 管理器（`lib/apikey-channel.js`）

```js
createApiKeyManager(ctx, spec, deps = {}) -> { call(method, payload, signal), collectSnapshot(signal), invalidate(), dispose() }
// deps: { stateFile, catalogFile, modelSettingsFile,
//         fetch,                 // 测试注入，默认 globalThis.fetch
//         modelSettings,         // 测试注入，默认 createApiKeyModelSettings(modelSettingsFile, spec.id)
//         loadLlmAdapter }       // 测试注入，默认 () => import('./apikey-llm.js')
```

| 方法 | payload | 返回 |
|---|---|---|
| `apikey.snapshot` | `{provider}` | 见下方快照 |
| `apikey.setKey` | `{provider, apiKey}` | `{hasApiKey}` |
| `apikey.setEnabled` | `{provider, enabled}` | `{enabled, providerRegistered}` |
| `apikey.setModelEnabled` | `{provider, modelId, enabled}` | `{modelId, enabled}` |
| `apikey.setModelParams` | `{provider, modelId, params}` | `{modelId, ...模型字段}` |
| `apikey.resetModels` | `{provider}` | `{enabledModelIds}` |
| `apikey.setToolsEnabled` | `{provider, enabled}` | `{toolsEnabled, toolsRegistered}`（仅 `spec.tools` 渠道） |
| `apikey.setConsoleSession` | `{provider, cookie}` | `{hasConsoleSession}`（仅 `spec.consoleCredentialRef` 渠道；先验证再存） |
| `apikey.clearConsoleSession` | `{provider}` | `{hasConsoleSession:false}` |
| `apikey.consoleLogin` | `{provider}` | `{signedIn, hasConsoleSession?}`（浏览器登录收割 Cookie，单飞） |

`payload.provider !== spec.id` 一律抛 `不支持此渠道`。

管理器内部快照：

```js
{
  hasKey, enabled, registered,
  catalogSource: 'remote' | 'cached' | 'fallback',
  catalogError,   // 有 Key 但本次没拉到远端目录
  updatedAt,
  models: [ { ...row, enabled, contextWindow, maxOutputLength, vision, effectiveEffort, params,
              defaultContextWindow, defaultMaxOutputLength, defaultVision, defaultEffort } ],
  balance: null | { used, limit, unlimited, unit, updatedAt } | { error: true },
  // 仅 spec.tools 渠道：
  toolsSupported, toolsEnabled, toolsRegistered,
  // 仅 spec.consoleCredentialRef 渠道：
  hasConsoleSession, consoleLoginUrl,
}
```

行为约定：

- Key 经宿主 `credentials` 服务存取，引用名为 `spec.credentialRef`；Key 不进入任何返回值、日志与错误文案；长度 ≤4096，保存前 `trim()`。
- 无 Key 时目录显示 `spec.fallback`（`catalogSource: 'fallback'`），模型可见但提供方不注册。
- 有 Key 时拉上游目录并缓存（`lib/catalog-cache.js`，scope 用 Key 的 sha256 前 12 位，换 Key 后旧缓存不可读）；拉取失败回落缓存，再回落 `spec.fallback`。目录 60 秒内复用。
- 注册条件：`enabled && hasKey && 至少一个启用的模型`。注册方式照 `lib/workbuddy.js` 的 `refreshRouting`（`llm.registerAdapter` + 代理 + `emitAdaptersUpdated`）；条件不再满足时释放。
- 余额读取 5 秒超时，失败只给 `{error: true}`，不影响目录与注册。

### RPC 投影（`lib/web-host.js` 的 `publicResult`）

`apikey.snapshot`：

```js
{ provider, hasApiKey, registerProvider, providerRegistered, catalogSource, catalogError, updatedAt,
  models: [ { id, name, enabled, ...publicPlanModel({ ...m, thinkingLevels: m.efforts }) } ],
  balance: null | { used, limit, unlimited, unit, updatedAt } | { error: true } }
```

模型字段与商汤渠道的 `plan.snapshot` 同形（`publicPlanModel`），客户端可复用同一套模型编辑器。

### P1 非文本媒体工具

2026-12-15 在既有 API Key 渠道上增加统一的音频 / 视频工具，不新增 RPC 方法，不改聊天模型目录：

| 工具 | 能力 |
|---|---|
| `audio_generate` | 文本转语音，返回可播放的音频附件 |
| `audio_transcribe` | 会话附件 / 批准目录音频 / 公网 URL 转写；支持可选 `format`、`enable_auto_lang`、`speaker_num`、`context`、`sample_rate`（由支持的渠道转发） |
| `video_generate` | 文生视频；P1 不支持参考视频 / 参考音频 |
| `video_task_status` | 查询或恢复当前会话的视频任务，省略 task id 时列出最近任务 |

首批渠道：

- **百炼 Token Plan**：`wan3.0-video` / `happyhorse-1.1-t2v` / `happywan` 文生视频，`qwen-audio-3.0-tts-plus` TTS，`qwen-audio-3.0-asr-flash` ASR。
- **Agnes**：`agnes-video-2.5` 文生视频。
- **Step Plan**：`stepaudio-2.5-tts` 二进制 TTS，`stepaudio-2.5-asr` SSE ASR。
- **云知声**：`audio_generate`（`model: unisound/u2-tts`）与 `audio_transcribe`（`model: unisound/u2-asr`）走同一套媒体 provider 分支，TTS 产物附件化与媒体绑定复用同一次合成，不重复合成。

授权与任务边界：

- `audioTools` / `videoGeneration` 是全局硬闸，渠道必须显式许可；`imageGeneration` 保持原有全局专属语义。
- `audio_generate` / `audio_transcribe` 的工具总预算为 720 秒；实际耗时还受上游任务与网络影响。
- 视频提交前按 `sessionId + rootCallId` 持久化 intent；结果不明只查不重发。
- API Key 媒体上下文使用 `keyScope` 身份，换 Key 后不串号恢复旧任务。
- 音频 / 视频使用 `saveFileStream` 保存；播放绑定独立于临时任务，清理任务不删历史媒体。
- 文件路由要求 Host 鉴权、session 绑定、`mediaId` 与 capability token；签名下载 URL 不落盘、不带凭据。
- Agnes 视频下载 host 暂无文档证据，默认白名单为空。2026-12-16 使用现有账号做一次最低档探针：Key 与模型目录有效，但视频创建返回 `403 insufficient_user_quota`，账户剩余额度 `￥0.000000`，未创建任务；真实 host 仍未确认，需有视频额度后补探针。

实现与契约见 [非文本模型接入设计](NON-TEXT-MODEL-INTEGRATION-DESIGN.md) 与 [Astra 审查报告](NON-TEXT-MODEL-INTEGRATION-DESIGN-REVIEW.md)。

## 3. 文件归属

| 文件 | 职责 |
|---|---|
| `lib/apikey-providers.js` | 渠道规格：端点、目录解析、兜底表、思考方言、余额解析、**控制台额度配方**、限流码、控制台登录与工具声明 |
| `lib/apikey-llm.js` | 推理适配器：把启用的目录行装配成 pi-ai 适配器，限制请求地址，合并思考字段 |
| `lib/apikey-models.js` | 模型开关与参数的落盘存储（每渠道一个文件） |
| `lib/apikey-channel.js` | 管理器：Key、目录、注册、快照、写操作、工具开关、控制台会话 |
| `lib/unisound-tools.js` | 云知声多模态能力工具（六个官方 Skill 的 Host 移植）+ `unisound-tools-prompts/` 资产 |
| `lib/media-*.js`、`lib/media-providers/` | 媒体注册表、提交 intent、任务 / 播放绑定、下载、工具、文件路由、语音 provider 与渠道协议 |
| `lib/apikey-quota.js` | 控制台额度与限流识别的**通用执行器**（按规格配方取数；凭据会话优先于 env；不含渠道名判断） |
| `lib/browser-login.js` | 独立临时 Profile 浏览器登录 + CDP Cookie 收割（云知声控制台会话复用） |
| `lib/rpc.js`、`lib/web-host.js`、`lib/settings-providers.js` | 方法白名单、管理器装配、公开投影、设置快照资源 |
| `src/client/providers/apikey.js` 及 `agnes.js` / `unisound.js` / `qianfan.js` / `bailian.js` / `stepfun.js` | 设置页视图 |
