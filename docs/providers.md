# 提供商清单

**白鹿 OpenAPI** 使用平台 API Key，从上游目录读取模型规格，推理走 OpenAI 兼容 `chat/completions`；思考档位按上游目录逐模型发布（`reasoning_effort`，off 映射 `none`），默认尊重上游声明，余额在官网查看。见[白鹿接口契约](APIKEY-CHANNELS.md#白鹿-openapi)。

本文件展开 [README 的支持清单](../README.md#支持清单)：逐渠道写清**模型目录来源、思考档位方言、模型参数、额度 / 用量与限制**。

事实源是同仓库的代码与设计文档，不是文档维护者的记忆：

| 内容 | 事实源 |
|---|---|
| 渠道类型、登录方式、签到与目录来源 | [`lib/channel-specs.js`](../lib/channel-specs.js) 与 [`src/client/providers/`](../src/client/providers/) 的 provider 模块 |
| 模型目录来源与兜底表 | [MODEL-CURATION.md](../MODEL-CURATION.md) 与 [docs/CATALOG-AUDIT.md](CATALOG-AUDIT.md) |
| 国内官方客户端与随包组件版本 | [发行与接入版本对照](AGENT-PROVIDER-PROTOCOL-AUDIT.md#国内客户端发行与接入版本)；不同版本不自动改变接口、账号与计费 |
| 商汤 / Agnes / 云知声 / 千帆 / 百炼 / Step Plan 的端点、目录、思考与用量 | [docs/APIKEY-CHANNELS.md](APIKEY-CHANNELS.md) 第 1 节，以及 `lib/apikey-providers.js` |
| 自管账号的登录、目录、额度与推理边界 | [自管多账号渠道契约](MANAGED-CHANNELS.md)；WorkBuddy 使用独立管理器 |
| 界面规则与参数入口 | [docs/DESIGN-STANDARDS.md](DESIGN-STANDARDS.md) |

目录来源在「模型」分区的分组标题旁标注为**远端目录 / 上次目录 / 内置目录 / 来源未知**。硬编码兜底表只在拉不到上游目录（未登录、网络失败）时使用，不是上游目录的替代真相。

> **AStudio、TeleAgent 和 Loomy 已停止支持。** 仅保留代码供技术参考，旧账号、凭据和设置保留。当前版本不注册这三个渠道。

提供推理的 Agent 渠道在「模型提供方」开关下提示第三方调用的风控与封号风险；API Key 渠道不显示该提示。

---

## Raccoon（小浣熊）

- **模型目录来源**：上游 `GET https://xiaohuanxiong.com/api/web/llm/v2/model_catalog`，**免费面与订阅面各用本侧账号的凭据**拉取；离线兜底两侧各 7 条（订阅面 id 一律带 `-p`）。
- **思考档位（两套方言，按模型分流）**：
  - 上游目录带托管档位的模型（`params.raccoon_thinking` 的 `managed`）：档位原样发在**请求体顶层** `raccoon_thinking_level`，取值 `level_1`…`level_5`，**不再发** `extra_body.thinking`，两套方言互斥。选「关闭」时**省略该字段**（官方 `unified_thinking_params` 关闭时交服务端默认；上游实测不认字面量 `"off"`）。
  - 没有托管档位的老模型：走旧方言 `extra_body.thinking:{type:'enabled'|'disabled'}`（开 / 关两态）。
  - 上游 `default_level` 为 `off` / 缺失 / 低档的模型，插件默认档按 `defaultModelEffort` 取该模型支持的**中档或更强档**（默认关思考会让规划写进正文）；`off` 仍保留为可选项。
- **请求形态与风控边界**：推理带官方 ACP 的五个小写 `x-client-*` 头与会话关联头（`X-RACCOON-Session-ID` / `-Turn-ID` / `-Title` / `-Call-Kind`，只发非空项）；`x-client-os-version` 在宿主真实 OS 与声明平台不一致时省略（不发 Linux 内核串冒充 Windows）。上游明确宣判账号风控（200108/200109）时该账号冷却 3 小时（上游文案「几小时后自动解除」），期间选号跳过；不重试、不换号掩盖。
- **客户端标识**：ACP 推理头 `x-client-version` 使用当前官方稳定桌面端 **1.4.0**（2027-01-02 官网 Windows 下载目录；更新清单 `latest.yml` 当时仍标 1.3.9，属发布滞后）。积分端 `v1.0.35` 是历史兼容值，不冒充桌面版本。
- **模型参数**：上下文、输出量、思考档位与图片设置；免费与订阅两个目录分别提供刷新、启停与参数设置。
- **额度 / 用量**：账号积分；倍率徽标取自上游的 `billing_effective_multiplier` / `billing_status`（免费、计费、促销、未知各按实际状态挂标）。官方积分规则（2027-01-02 核对）：每日赠送积分每笔领取后 7 天有效（可用至领取日后第 6 天 24:00）、奖励积分自到账起 1 年内有效、加油包（充值）积分永久有效；余额接口只给分项合计，不推导逐笔到期时间。永久额度只认加油包/充值积分，奖励积分不计入永久积分。
- **奖励**：仅支持一次性登录奖励（onboarding），没有永久积分锁定。**每日积分不在插件内提供**（上游把阿里云滑块与领取写死在同一个前端回调，插件内无法稳定通过），请用官方 App 或网页领取；小浣熊不参与每日签到调度。
- **账号订阅类型**：登录后由 `RaccoonAuth.fetchPlan` 探测套餐并写入 `plan`（`free` / `pro` / `unknown`），账号行显示「体验版 / 订阅 / 套餐未知」。
- **限制**：**一张卡片 + 一个账号池 + 两个相互独立的模型提供方**（`raccoon` = 免费面、`raccoon-pro` = 订阅面）。账号只有一个池，登录后按套餐标记分流；两侧模型池完全独立，不做倍率过滤——上游对该账号返回什么模型就展示什么模型。免费面只使用非订阅账号，订阅面只使用订阅账号。

## Qoder 中国版

- **模型目录来源**：优先已选账号的结构化目录；无法取得时再运行本机官方 CLI 的 `--list-models`。显式 key 可直接识别；新版只给名称的行只使用已有证据可唯一对应的 ID，不按名称拼 key。已确认部分不当作全量清理模型开关；任一来源不能验证型号或规格时，不把其状态写成已验证。已按官方下线公告移除 **Kimi-K2.8-Preview**（`kmodel`：常规账号 2026-12-15、Service Account 2027-01-01 下线），旧缓存/旧 CLI 输出中的该 key 不再发布。详见 [CLI 目录](QODER-CLI.md)。
- **客户端身份**：请求使用当前官方 CLI 身份（2027-01-02 核对 CLI **1.2.9**，2026-12-31 发布）：`Cosy-Version: 1.2.9`、`Cosy-ClientType: 5`、`Cosy-Business-Product: cli`。旧值 1.1.49 / 1.0.10 已更新。
- **思考档位**：采用已确认的 CN 目录与官方档位。内部代号（`qmodel_38max`、`qfmodel` 等）使用已知别名显示，请求 ID 原样保留。
- **模型参数**：上下文参考档位为 200K / 400K / 1M。
- **额度 / 用量**：账号积分；每日 10:00（UTC+8）进入新周期。官方每日领取活动每次 100 通用 Credits，每笔自领取之日起 30 天内有效；体验版自 2026-11-19 10:00 起不参与。
- **签到与奖励**：支持每日签到，只认活动回执。
- **刷新与回落**：手动「刷新目录」会刷新；打开模型页时，若只有上次目录或尚无远端目录，也可能静默补拉一次。CLI 不可用时保留上次完整目录，无完整缓存才用内置表。未登录、未识别格式和只确认部分 ID 分别提示；仅未登录时建议登录官方 CLI。只接 CN 版。

## TRAE

TRAE 模型调用暂时不可用：上游收紧了风控和验证步骤，本插件无法在合法的情况下同步官方客户端的实现。本渠道目前只保留账号签到。如果以后社区无法解决这个问题，该渠道将完全移除，不再维护。

- **账号**：浏览器 OAuth 登录（本机回调）与凭据续期；客户端身份使用官方当前稳定版 **3.4.46**（构建 **2.3.127174**；2027-01-02 官方版本接口，官网更新日志页滞后到 3.4.38），旧设备信息版本按「需重新授权」提示。
- **签到与奖励**：支持每日签到（一键「全部领取」与自动签到），只认上游回执。
- **额度 / 用量**：积分与余额。
- **模型**：不注册模型提供方，没有模型目录。
- **设备号**：`device_id` 每账号固定，登录时生成后原样携带。

## WorkBuddy（腾讯 CodeBuddy 中国版）

- **模型目录来源**：优先读已登录账号的实时清单（上游 `GET https://copilot.tencent.com/v3/config` 的 `agents[cli].models`），拉取失败回退站点内置清单（17 条 2026-11-18 实测快照）。官方文档（2027-01-02）已列出 Hy4.1 flash、Kimi-K3.2-Flash、Qwen4-Max、MiniMax-M4-Highspeed、Step-5 等新/改名条目；离线内置清单需真实账号重采后再更新，未凭名称猜 ID。
- **客户端标识**：出站版本头使用官方当前正式归档 **5.13.2**（构建 46730741，2026-12-18）与随包 `@genie/agent-cli` **2.185.0**（2027-01-02 核对官方下载归档与安装包）；`vendor/workbuddy` 保留的 5.9.3 / 2.165.0 只是旧协议取样。
- **思考档位**：模型行的「参数」入口按上游声明显示可用思考档位与默认值。
- **模型参数**：逐模型启停；启用的模型注册为推理适配器，可在对话模型选择器中选用。参数经共同「参数」入口调整。
- **模型负载**：只为本次账号和目录显示上游实际返回的繁忙度；漏报或失败时不沿用旧值。不写目录缓存，不影响选模。若目录明确标记模型不支持工具，带工具或工具历史的请求会在本地停止，纯文本仍可用。
- **免费档不是第二个模型**：免费是**该行此刻的价格**（上游 `credits` 为 `x0.00` / 促销 `discountedCredits`），不是并列的 `*-free` id。免费额度用尽后自动按付费价继续，账号行提示「免费额度已用尽 · 已转付费」。
- **额度 / 用量**：套餐与积分窗口（Credits / Extra credits 等），余额读取走 WorkBuddy 计费接口，展示套餐名与各积分窗口的剩余 / 总额 / 重置时间，未读到的显示「未知」。
- **签到与奖励**：支持每日签到（中国版计量接口），签到结果以 WorkBuddy 返回为准。
- **限制**：**自管多账号渠道**，不走账号池，账号上限 8 个；签到与退出登录都按账号操作。登录走官方浏览器授权，主机轮询授权结果（最长约 5 分钟）。模型目录只读展示。用量 / 登录 / 负载接口是其客户端使用的接口，非公开 Web API。只接 CN 版（WorkBuddy AI 不接入）。

## CodeArts（华为云码道）

- **模型目录来源**：`GET /v1/model/builtin` + 免费权益 `opengw.../gateway/config`（`SDK-HMAC-SHA256` 签名）；推理走 `/api/v2/chat/completions`（输出上限按 v2 `RANGE_VALIDATOR` 夹取 65,536、合并相邻同角色消息、免费模型带 `maas_type:benefit`，遇 `APIG.0602` 令牌过期自动刷新重签重试一次）。
- **思考档位**：可调档来自 `/v1/model/thinking-variants`，不从模型名或 `think_level` 推断。
- **额度 / 用量**：`snap-manager/v1/statistics/plugin` + 免费日池 `user/tokens/balance`。
- **签到与奖励**：每日签到（`events/trigger user.login` + `ops/delivery?channel=DESKTOP` + `claim` + `confirm`）；`claimRewards` 领取可领活动福利。
- **限制**：`refresh_token` 为一次性轮换，与本机桌面端共用同一会话刷新会导致对端需要重新登录；本机导入账号在刷新失败或缺失 DPoP 密钥时回退重读本机 `secretStorage` 自愈。

## 千问办公（QwenWork）

- 自管账号渠道，浏览器设备码授权（PKCE S256）登录，也可粘贴 `device_token` JSON；提供方默认关闭。
- 模型目录走 `/algo/api/v2/model/list`（COSY 签名，`qwork` 桶）；推理走 `/algo/api/v2/service/pro/sse/agent_chat_generation`，请求体由 `qwenwork-request.js` 编码生成（纯 JS；body 只是 base64 三段倒序 + 自定义字母表，不是加密），响应是嵌套信封 SSE。
- 只对已确认的个人账号读取日 / 月 / 长期三档钱包，渠道没有签到入口。日钱包是现有余额，不是每日赠分承诺：[官方权益](https://docs.qwenwork.cn/benefits/personal)说明自 2026-11-01 18:00 起，新注册和付费个人用户没有每日登录赠分。
- 无离线兜底目录：未做真实采样前不编造模型清单，登录后以远端目录为准。

## MiniMax Code（国内版）

在该卡「账号与额度」登录国内账号，然后到「渠道」打开**模型提供方**，在 DSH 对话模型选择器的 **MiniMax Code** 分组选择模型。默认关闭推理；保持关闭也可以手动或自动签到。[配置步骤](credentials.md#minimax-code国内版)

- `MiniMax-M3.1-Flash`：默认 512,000 上下文，可选 1,000,000。免费账号的签到赠分可用于此型号。
- `MiniMax-M4`：默认 400,000 上下文，可选 1,000,000。签到赠分不可用；不要因它出现在目录里而当作免费模型。
- `DeepSeek-Flash`（官方 DeepSeek V4.1 Flash，2026-12-13 接入）：默认 400,000 上下文，可选 1,000,000。签到赠分不可用；M Plan 各档位仅消耗周额度。
- 各型号的 1M 档均标 `higher_usage`（用量较高），无精确倍率。「账号与额度」以套餐窗口为主，积分列于辅助明细。M4 与 DeepSeek-Flash 只看周额度，不能因 5 小时额度耗尽而报 0%，也不能用签到积分冒充套餐读数。各套餐档位见[签到赠分与 M Plan 窗口对照](MANAGED-CHANNELS.md#6-minimax-code国内版)。

## 商汤 Token Plan

- **模型目录来源**：上游 `GET https://token.sensenova.cn/v1/models`，Bearer 鉴权（API Key）。**没有硬编码模型目录**，目录纯上游。
- **思考档位**：每个模型带可用档位列表与默认档位；模型卡片显示默认值，会话中显式选择的档位优先。
- **模型参数**：上下文、最大输出、默认思考档位与图片输入；**协议兼容性**可逐模型覆盖输出字段、推理字段、工具消息与流式用量等参数。最大输出的覆盖上限为 10,000,000。
- **额度 / 用量**：额度池监控、5 小时 / 7 天窗口、赠送额度、模型消耗与模型提供方开关，在「账号与额度」与「渠道」分区查看。控制台额度经浏览器授权读取，存凭据引用 `UNIFIED_ROUTER_SENSENOVA_CONSOLE_TOKEN`。
- **签到与奖励**：使用 API Key 管理模型与调用参数，没有每日签到。
- **限制**：目录每次刷新都请求 API 的 `/v1/models`；换 Key 保存时，旧 Key 拉到的目录会被清空隔离，避免把不相关账号的模型展示出来。

## Agnes

以下事实区分**实测**与**官方文档**，来源为 [APIKEY-CHANNELS.md](APIKEY-CHANNELS.md) 第 1 节与 `lib/apikey-providers.js`。

- **端点**：`https://api.agnes-ai.cn`，OpenAI 兼容 `POST /v1/chat/completions`，Bearer 鉴权（官方文档 + 实测）。
- **模型目录来源**：`GET /v1/models` → `{data:[{id, supported_endpoint_types}]}`，**只有 id，没有上下文与能力字段**（实测 2026-11-19）。离线兜底为 7 条当前官方文档确认存在的文本模型 id。同一目录里混有 `agnes-image-*`、`agnes-video-*` 非聊天模型，聊天适配器按 id 前缀过滤（实测目录）。
- **思考档位**：3.1 Flash 为 `off/low/high/xhigh`（默认 `off`），3.1 Pro 为 `low/medium/xhigh`（未声明默认档）；旧一代沿用 `none/low/medium/high`。`thinking:{type:"disabled"}` 实测**关不掉**思考，不使用。
- **模型参数**：3.1 Flash 为 1,048,576 / 65,536，3.1 Pro 为 1,000,000 / 65,536，均支持文本、图片与视频输入；3.0 Flash 为 512K / 65,536，3.0 Pro 为 1,048,576 / 262,144。2.5 Flash 已重定向到 3.0 Flash、2.5 Pro Alpha 已废弃，均退出兜底；Theta 确认文本+公开图像 URL，但上下文/输出记 0。
- **额度 / 用量**：站点是 New API 分支，读取 `GET /v1/dashboard/billing/subscription`（`hard_limit_usd`）与 `GET /v1/dashboard/billing/usage`（`total_usage`，OpenAI 账单口径，美分），实测返回 200。`hard_limit_usd` 达到 10,000,000 时界面标为「无限额度」。`total_usage` 的单位按 OpenAI 账单口径推定，实测值为 0。
- **图像生成**：统一 `image_generate` 的 Agnes 入口默认 Agnes Image 2.5 Flash，在「Agnes → 渠道 → 图像生成与编辑」启用，与聊天模型开关独立。
- **限制**：`/api/user/self`、`/api/usage/token` 被 Cloudflare 挡（403），不使用（实测）。账户信息接口不可用，用量只从上述账单接口读取。无 Key 时目录显示兜底表，模型提供方开关不可用。

## 云知声

以下事实区分**实测**与**官方文档**，来源为 [APIKEY-CHANNELS.md](APIKEY-CHANNELS.md) 第 1 节与 `lib/apikey-providers.js`。

- **端点**：OpenAI 兼容 `https://maas-api.unisound.com/v1`（`POST /v1/chat/completions`），Bearer 鉴权（官方文档）。
- **模型目录来源**：`GET /anthropic/v1/models`（`x-api-key` 或 Bearer 皆可），返回 `{data:[{id, display_name, context_window, max_output, ...}], has_more, last_id}`，支持 `limit` / `after_id` 分页（官方文档 + 2026-11-23 真实 Key 实测 30 条）。离线兜底为 4 条官方文档确认存在的 u2 系列。
- **模型**：Unisound 自家 `u2-flash`、`u2`、`u2-med`、`u2-radimed`；另有 DeepSeek、豆包、混元、MiMo、Kimi、GLM、MiniMax、Qwen 等第三方模型，同一把 Key 调用（官方文档）。
- **思考档位**：`u2`、`u2-flash`、`u2-med` 按官方 `reasoning_effort` 表发布；`hy4` / `hy4-flash` 为 `off/high`，关闭值出站 `no_think`。`u2-radimed` 同页表格与 thinking 段冲突，未实测前不发布档位。其余第三方模型只发布官方表明确声明的档位。
- **模型参数**：优先使用目录返回的 `context_window` 与 `max_output`；目录缺字段时用**真实 Key 拉取的目录真值**（2026-11-23 核对，`GET /anthropic/v1/models` 返 30 条）：`u2-flash` 1,048,576 / 262,144、`u2` 160,000 / 64,000、`u2-med` 262,144、`u2-radimed` 40,960。`u2-med` 与 `u2-radimed` 的上游 `max_output` 就是 `null`（**不公开**）→ 记 0，输出预算走通用推导，不编造官方值。离线兜底表用同组真值。
- **附图**：`u2-flash`、`u2-med`、`u2-radimed` 可直接附图聊天（`u2-med` 官方产品页「输入模态：文本、图片」；`u2` 只声明文本输入）。2027-01-02 复核官方模型广场后，补充 `qwen4-max`、`qwen3.8-omni-flash`、`kimi-k3.1-pro(-highspeed)`、`glm-5.4`、`hy4`、`hy4-flash`、`minimax-m4`、`minimax-m3.1-flash`、`mimo-v2.6-pro-ultraspeed` 的图像输入能力。
- **多模态工具**：U2 SkillHub 六个模型 Skill（ASR / TTS / 克隆 / OCR 解析 / 抽取 / 医疗抽取）已移植为 Host 工具，在云知声「渠道」分区独立开关。
- **额度 / 用量**：**官方文档没有公开余额接口**；控制台会话可读取 U Plan 的 5 小时与每周积分、赠送额度（`consoleQuota.paths` 只有 `/u-plan/subscription/current`）。
- **限制**：目录的分页由 `after_id` 游标驱动。无 Key 时目录显示兜底表，模型提供方开关不可用。

## 千帆 Token Plan（百度千帆个人版）

来源为 [APIKEY-CHANNELS.md](APIKEY-CHANNELS.md) 与 `lib/apikey-providers.js`。

- **端点**：OpenAI 兼容 `https://qianfan.baidubce.com/v2/tokenplan/personal`（`POST /v2/tokenplan/personal/chat/completions`），专属 API Key Bearer 鉴权。
- **模型目录来源**：`GET /v2/tokenplan/personal/models`（真实 Key 实测返回 12 条，仅 `id`/`object`/`owned_by`），过滤 `*-ocr*` 非聊天模型，空表回落官方兜底清单。
- **模型**：当前兜底为 `ernie-5.5-flash-preview`、`ernie-light-dt-1.0`、`deepseek-v4.1-flash-1017`、`deepseek-v4-pro-0813`、`glm-5.3`、`glm-5.3-flash` 及控制台路由别名 `qianfan-code-latest`。上游目录仍优先；已退出当前官方支持表的旧型号不再进入兜底。
- **思考档位**：`thinking: { type: 'enabled' | 'disabled' }`；DeepSeek V4 系列与 `ernie-light-dt-1.0` 另支持 `reasoning_effort`；`ernie-5.5-flash-preview` 支持关闭或 `low` / `medium` / `high`（默认 `high`）；`glm-5.3` / `glm-5.3-flash` 仅支持开启。
- **额度 / 用量**：专属 API Key 无公开余额端点；浏览器登录 `https://console.bce.baidu.com/qianfan/resource/token-plan`（或粘贴 Cookie，存 `UNIFIED_ROUTER_QIANFAN_CONSOLE`）调 `GET /api/qianfan/charge/tokenPlanPersonal/resource`，按 `billingMode` 投影为月度积分（`monthly-credits`）或月度 Token（`monthly-tokens`）。
- **限流 / 耗尽**：`429 token_plan_person_rate_limit_exceeded` 记 RPM 限速；`429 token_quota_exceeded` / `quota_exceeded` 为月度额度耗尽，不记短时限速。

## 阿里云百炼 Token Plan（个人版）

来源为 [APIKEY-CHANNELS.md](APIKEY-CHANNELS.md) 与 `lib/apikey-providers.js`。

- **端点**：OpenAI 兼容 `https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`（`POST /compatible-mode/v1/chat/completions`），`sk-sp-` 专属 API Key Bearer 鉴权。
- **模型目录来源**：`GET /compatible-mode/v1/models` 不含类型字段。聊天选择器只收文本生成模型；`happywan` 等视频模型、语音模型走各自工具。见[按类型分流](APIKEY-CHANNELS.md#官方支持模型名单目录白名单)。
- **模型**：`qwen4-max`、`qwen4-35b-a3b`、`qwen3.8-max`、`qwen3.8-flash`、`qwen3.7-max`、`qwen3.7-plus`、`qwen3.6-flash`、`deepseek-v4.1-flash`、`deepseek-v4.1-flash-1017`、`deepseek-v4.1-flash-1214`、`deepseek-v4-pro`、`deepseek-v4-pro-0813`、`deepseek-v4-flash-0731`、`glm-5.4`、`glm-5.3`、`glm-5.2`、`auto`。
- **图像工具**：统一 `image_generate` 已登记 `qwen-image-3.5`（DashScope `b64_json`，1K/2K）；`wan2.7-image` / `wan2.7-image-pro` 只返回 URL，现有执行器不支持，暂不登记。
- **思考档位**：`enable_thinking: true | false`；Qwen4 / Qwen3.8 / DeepSeek V4 系列同时支持 `reasoning_effort`（`low`/`high`/`xhigh`）；**`glm-5.3` 实测发 `enable_thinking: false` 回 HTTP 400（`restricted to True`），仅提供开启档**；`auto` 不下发思考参数。
- **额度 / 用量**：套餐 `sk-sp-` Key 用于推理。使用阿里云 AK/SK 或百炼控制台 Cookie 读取 5 小时、每周和每月百分比窗口。
- **限流 / 耗尽**：`429 Requests rate limit exceeded` / `Throttling*` 记限速；`429 insufficient_quota` 为套餐额度耗尽，不记短时限速。

## Step Plan（阶跃星辰国内版）

来源为 [APIKEY-CHANNELS.md](APIKEY-CHANNELS.md) 与 `lib/apikey-providers.js`。

- **端点**：OpenAI 兼容 `https://api.stepfun.com/step_plan/v1`（`POST /step_plan/v1/chat/completions`），Step Plan API Key Bearer 鉴权。
- **模型目录来源**：`GET /step_plan/v1/models`，按上游 `model_type` 与 `supported_protocols` 只发布对话模型，过滤 `stepaudio*` 等语音 / 实时语音模型；空表回落官方兜底清单。
- **模型**：`step-5`（1,024,000 / 64,000，多模态）、`step-3.7-flash`（256K，多模态）、`step-3.5-flash-2603`（256K）、`step-3.5-flash`（256K）、`deepseek-v4.1-flash`（DeepSeek V4.1 Flash 1214，1,024,000 / 64,000，多模态）。
- **思考档位**：Step 5 支持 `low/medium/high/xhigh/max`；Step 3.7 Flash 支持 `low/medium/high`（默认 `medium`）；Step 3.5 Flash 与 2603 只支持 `low/high`，不猜默认档；DeepSeek V4.1 Flash 支持 `none/low/high/max`（默认 `high`，`none` 关闭思考，插件映射 DSH `off → none`）。
- **额度 / 用量**：推理 API Key 直接调 `GET /step_plan/v1/usage`（不需要控制台 Cookie），按 `credit_buckets` 投影月度 Credits 余额；接口不返回分模型用量，DeepSeek V4.1 Flash 的月度上限（月度套餐总额度的 10%）作为独立上限行报告。
