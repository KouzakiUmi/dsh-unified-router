# 自管多账号渠道契约与实测边界

> CodeArts（华为云码道）、千问办公（QwenWork）和 MiniMax Code 国内版共用账号管理器。模型、额度、签到分别按渠道能力接入；WorkBuddy 使用独立管理器。
>
> **AStudio 停止支持**：第三方接入已确认存在严重封号问题，保留实现与已有账号、凭据、设置，不在运行时注册。**Loomy 已按官方 2.0 桌面端形态恢复接入**，见[第 4 节](#4-loomy恢复接入的-20-形态)；它仍是第三方接入，风险提示照旧。

## 1. 四层模块化结构

| 层 | 文件 | 职责 |
|---|---|---|
| 渠道规格 | `lib/managed-providers/*.js` + `index.js` | 认证（本机导入/浏览器/粘贴凭据）、目录、额度、签到、奖励/任务与推理传输 |
| 管理器 | `lib/managed-channel.js` | 多账号索引（上限 8）、独立凭据隔离、软失败保护、目录缓存、适配器注册 |
| 模型设置 | `lib/managed-models.js` | 模型开关、参数与合法 `compat` 字段落盘（原子写 + 串行队列） |
| 推理适配器 | `lib/managed-llm.js` | 统一装配 `openai-completions` / `openai-responses` / `anthropic-messages` |

客户端新增同类渠道只需在 `src/client/providers/<id>.js` 调用 `managedChannel({ id, title, authMethods, checkin, claimRewards, completeTasks })` 并登记注册表与 `scripts/build.mjs`。

## 2. 渠道的实测事实与边界

| 渠道 | 登录方式 | 模型目录与推理 | 额度与自动化 | 已知限制 |
|---|---|---|---|---|
| **CodeArts** (`codearts`) | 本机导入（Windows 同用户 DPAPI + AES-256-GCM 解密 `%APPDATA%\codearts\secretStorage`，兼容 JSON 字符串形态的 DPoP JWK；导入与推理按账号单飞自动刷新）、浏览器 OAuth（PKCE 128-hex + ES256 DPoP，`127.0.0.1:>=10000/oauth/callback`，同时兼容 `code` 与 `secret` ticket 回调）、粘贴 JSON 凭据 | `GET /v1/model/builtin` + 免费权益 `opengw.../gateway/config`（`SDK-HMAC-SHA256` 签名）；推理走 `/api/v2/chat/completions`（输出上限按 v2 `RANGE_VALIDATOR` 夹取 `65536`、合并相邻同角色消息、免费模型带 `maas_type:benefit`，遇 `APIG.0602` 令牌过期自动刷新重签重试一次） | `snap-manager/v1/statistics/plugin` + 免费日池 `user/tokens/balance`；每日签到（`events/trigger user.login` + `ops/delivery?channel=DESKTOP` + `claim` + `confirm`）；`claimRewards` 领取可领活动福利 | `refresh_token` 为一次性轮换，与本机桌面端共用同一会话刷新会导致对端需要重新登录；本机导入账号在刷新失败或缺失 DPoP 密钥时回退重读本机 `secretStorage` 自愈 |
| **千问办公** (`qwenwork`) | 浏览器设备码或用户提供的凭据 | 个人版 `qwork` 模型目录及原有流式传输，见[协议要点](#5-千问办公协议要点) | 确认为个人账号后才读取日 / 月 / 长期钱包。没有签到功能；日钱包不等于每日都有登录赠分。 | 无离线兜底目录；企业、商务或身份不明时，不调用个人钱包，也不把一次钱包失败当作整组账号都要重登。 |
| **MiniMax Code 国内版** (`minimax-code`) | 官方 OAuth 设备码（对齐 `mcode` 0.8.2）；令牌存宿主凭据 | 国内公开目录只选 M3.1-Flash、M4；Anthropic Messages 直连托管网关；模型提供方默认关闭 | 积分、套餐档位与到期、5 小时 / 每周窗口；签到走官方签到面板与领取接口 | 两个型号的签到赠分与套餐适用范围不同，见[第 6 节](#6-minimax-code国内版) |

### AStudio 账号级失效（归档）

停用前曾观察到，账号仍可查看网页余额或模型目录，但推理返回 `401 API_KEY_DISABLED`。这表示上游停用了该账号的调用权限，不是普通凭据过期。网页套餐、模型目录与推理权限是三种不同的证据，不能用其中一项证明账号已恢复。

### CodeArts 模型积分倍率

- **调用权益与倍率分开判定**。按账号读取普通、福利及教育目录。只有相应开关已启用、网关目录业务成功才合入独立权益模型。普通目录排除 `model_type: third`。优先识别 `maas_type: education`，其余以 `is_free_benefit === true` 确认福利。普通模型即使零倍率也省略权益头。
- **同名模型按已发布的权益类型选号**。合并时保留首条，换号和出站复核均要求账号目录中的模型 ID、权益类型匹配。有效空目录撤回旧模型，目录整体不可读时保留上次记录。见[本机客户端对照](AGENT-PROVIDER-PROTOCOL-AUDIT.md#本机客户端对照与修复结果)。
- 倍率直接读取 `GET /v1/model/builtin` 的 `builtinModels[].credit[].ratio_display`，兼容旧版的单对象 `credit`。2026-11-27 只读实测 12 个模型均返回倍率数组；同一倍率可能因输入或输出区间重复出现。
- 所有档位的倍率相同就显示单值；倍率不同就显示上游值的范围。比如 DeepSeek-V4.1-Flash 显示 `x0.09–x0.18`，DeepSeek-V4.1-Flash-1017 显示 `x0.12–x0.18`。范围不是某一时刻的生效价，不作为单一倍率参与推荐比较。峰谷时段见[华为云积分计费说明](https://support.huaweicloud.com/price-codeartsagent/codeartsagent_billing_0028.html)。
- 设置页和选择器共用解析后的模型目录；档位不全不挂倍率，仅在上游明确标免费或所有档位都是零时标「免费」。倍率随现有目录刷新更新，不新增请求。双入口见 [倍率回归](../test/model-rate-badge-paths.test.mjs)。

### 推理响应兼容

- 自管适配器遇到 429 时按上游 `Retry-After` 的秒数或 HTTP 日期记冷却；只有缺失或无效才估算 60 秒。零或过去日期不是缺失，同一账号和模型仍保留 5 秒的本地最短冷却。
- **额度耗尽拒单统一转「账号级 429 + retry-after」换号**（2026-12-06，对齐 magpie 各渠道「A refusal that says the credits or quota ran out goes on as a 429」的口径；此前 402/400 形态的额度拒单不换号，坏号一直挡在队首）：
  - **MiniMax Code**：402/403/429 且正文明确说积分/额度用尽（`insufficient|balance|credit|quota|exhaust|余额|积分|额度|不足|用完|上限`）→ 429 + 内部弱引用标记（`miniMaxQuotaRefusals`），`rateLimitScope` 据此判账号级；冷却取上游 `Retry-After`，缺失则到 UTC+8 次日 0 点。**与 magpie 的差异**：无额度信号的 429 是频率限制，原样透传、provider 级、不换号（magpie 把所有 429 都当换号信号，会把短暂频控误记成账号耗尽）。回归 `test/minimax-code-native.test.mjs`。
  - **Loomy**：`exhausted`（HTTP 402 或 200 信封明确积分不足文案）→ 429 + `retry-after` 到 UTC+8 次日 0 点、`scopedLimits` 标账号级；路由检测仍按 402 分类不受影响。回归 `test/loomy-route.test.mjs`。
  - **千问办公**：额度码（110–119/122）→ 429 + `retry-after` 到 UTC+8 次日 0 点、内部弱引用标记判账号级；其余 429 是频控，provider 级。回归 `test/qwenwork-channel.test.mjs`。
  - **WorkBuddy**：14018 / `credits exhausted` / `额度已用尽`（整码匹配，140185 不算；vendor 只加提示、状态码多为 400）纳入既有 429 换号循环；无重置文案不猜冷却时刻。回归 `test/workbuddy.test.mjs`。
  - 账号池渠道（Raccoon/Qoder/TRAE）本就把 `QUOTA_EXCEEDED` 记到 UTC+8 日界并换号，不在此列。CodeArts 暂无已核实的额度拒单码，不凭猜测添加。
- Loomy 将 HTTP 429 及 HTTP 200 拒单信封的 `RATE_LIMITED` / `RATE_LIMIT` / `429` 识别为限流。仅在**明确为当前账号配额**、未开始流式回复且请求可安全重发时，从同一池中对本模型有权限的启用账号里换号，一次请求最多尝试 8 个不同账号。全局限流、风控、换票受限或范围不明均不换号；遵守有效的 `Retry-After`。真实上游能否提供可识别的账号级字段仍待确认。
- CodeArts 末帧可能同时带 `delta` 与完整 `message`。正文和思考按 choice 分别对照已输出的前缀，只补能确认的后缀；相同、落后或冲突的快照不覆盖已有输出。[离线回归](../test/codearts-native-stream.test.mjs)。
- CodeArts 推理使用 `/api/v2/chat/completions`。`openpangu-2.0-flash` 在旧 v1 路径出现无正文的结束帧；同账号的 v2 请求返回标准 OpenAI 正文和用量帧。旧版累计 `text`、顶层 `delta.content` 和完整 `choices[].message` 仍转为增量，去除重复快照；已返回工具调用时将 `stop`、`other` 或仅有 `[DONE]` 的收尾归一为 `tool_calls`。裸断流不补成功终止，业务错误返回固定摘要。
- CodeArts 的并发限制按账号计算。同一插件实例每个账号最多同时发送 3 条推理请求；第 4 条起在本地排队，最多等候 8 条，等待者可取消；其他账号不受影响。单条流持有名额达到 15 分钟时会中止该流，同时释放名额与会话心跳。明确的 HTTP 400 `TM.00001041` 会转为 429 交给现有选号逻辑；已经进入 200 响应流的错误不换号重放。
- CodeArts 的工具名超过 64 字符时，在签名前将工具声明、指定调用和历史消息改用同一短名。还原映射只在本次请求内有效，回复中的工具调用交回宿主时使用原名；其他渠道不做这项转换。
- CodeArts 可调思考档来自 `/v1/model/thinking-variants`，不从模型名或 `think_level` 推断。盘古 2.0 Flash 和 2.1 Pro 未提供档位，GLM-5.3 Flash 与 DeepSeek-V4.1-Flash-1017 提供 `low/high/max`。推理传入所选 `reasoning_effort`。
- CodeArts 推理和心跳使用同一个 `user-session-id`，同一账号、同一会话的并行流共用心跳；最后一条流完成或取消后发 `idle`。释放使用独立超时，不受已取消的回复流信号影响。

## 3. 自动化开关与 Host/Client 解耦

- 宿主持久化 `<stateDir>/automation.json`（`lib/automation-settings.js`），管理全局与分渠道的 `autoCheckin`（默认开）、`autoClaimRewards`（默认开）、`autoCompleteTasks`（默认关）。
- `lib/daily-checkin.js` 与 `lib/auto-tasks.js` 实时读取有效开关；设置页渠道分区按渠道实际支持的能力渲染可交互开关与立即执行入口。
- 客户端状态机拆分为 `src/client/store/{pending,cache,sync,index}.js`：Host 统一负责采集/缓存/调度，Client 经增量游标消费快照，写操作按域使用局部非阻塞 `pending` 锁。

## 4. Loomy（只保留官方 2.0 链路）

渠道已恢复注册（`registered: true`、`card: true`）。**旧版 1.x 的会话、出站形态、扫码兜底与旧登录桥已整体移除**：登录只走 Loomy 官方 2.0 的 Workspace 平面，凭据只有一种形态（官网 `loomy_web_session` Cookie → 短期模型会话）。浏览器登录、短信登录与 Cookie 粘贴都汇入这条链路。

### 4.1 登录与模型会话

2.0 把「网站登录」与「模型凭据」分成两层（`loomy-release.json` 的 `authProtocol: "workspace"`）：

- **网站业务**只打 `https://loomy.xunfei.cn/api/workspace/…`，用官网会话 Cookie `loomy_web_session`。
- **模型凭据**由 `POST /api/workspace/auth/model-session` 换出短命 `session`，只用于 `https://loomyad.xunfei.cn/api/v1`（`Bearer`）。响应必须是 `{session, baseUrl, expiresAt, userId, deviceId?}`；`baseUrl` 必须等于发布配置、`expiresAt` 必须在未来。
- **到期再换**：`ensureCredential` 在到期前 5 秒用同一份 Cookie 重新换票，换出的 `userId` 必须与原账号一致。**Core 401 不等于网站登出**：只有换票返回 401 才判登录失效。

插件提供三个入口：**浏览器登录**（打开 `https://loomy.xunfei.cn/login`，完成扫码或短信后用 CDP 收割 Cookie，再用 `auth/me` + 模型会话双验证）；**短信登录**（官方 Workspace REST 两步流程，见下）；**粘贴凭据**（`loomy_web_session` 的值，或 `{"website_session":"…"}`）。没有本机 Chromium 时可用短信登录或粘贴 Cookie。**不读取本机桌面端的登录态文件**——登录只走 Loomy 自己的方式。

**短信登录（与本机官方 2.0.0 源码一致）**：

1. `POST /api/workspace/auth/sms-challenges`，body `{phone, purpose:"sms_login"}`，取得 `challengeId`、`claimToken`、`expiresAt` 与 `verificationUrl`。
2. 只接受官网 `https://loomy.xunfei.cn/api/workspace/auth/sms-verification` 验证页，并要求 hash 中 `challengeId` / `pageToken` 与挑战匹配。设置页展示同一链接，用户完成官方人机验证；插件轮询 `sms-challenges/{id}/status`，只在 `verified` 后继续。
3. `POST /api/workspace/auth/sms-code`，body `{phone, challengeId, claimToken}`，取得 5 分钟有效的 `messageId`。
4. 用户输入 6 位验证码后 `POST /api/workspace/auth/login`，body `{phone, code, messageId}`。官网通过 `Set-Cookie: loomy_web_session=…` 建立会话；插件随即用 `auth/me` 核实身份，并按官方流程换模型会话。

挑战、`claimToken` 与 `pageToken` 只留在本次登录内存中；验证地址只经 `localOnly` 即时轮询读取，不进入账号索引、普通设置快照、浏览器缓存或日志。取消、失败或过期时 best-effort 调用官方挑战取消端点；不伪造验证结果、不绕过风控。

2.0 官方浏览器登录走 PKCE + `loomy-desktop://auth/callback` 自定义协议回调，第三方无法接收该协议回调，因此插件改用官网页面登录 + Cookie 收割这一等价形态。

**实测边界（2026-12-04）**：用旧版 1.x 的 32 位会话去换票返回 `401 UNAUTHENTICATED`——2.0 换票只认官网登录态；旧形态风控足迹更高，已不再支持，旧账号需要重新登录。

### 4.2 出站形态（行为层对齐）

| 项 | 2.0 会话 |
| --- | --- |
| 鉴权 | `Authorization: Bearer <模型会话>`（不发明文 `token`） |
| 身份头 | `X-Loomy-Client: loomy-desktop/2.0.0`；执行类 POST 另发 `X-Loomy-Kernel: pi/1.4.0` |
| 追踪 | `traceparent`（`00-<32hex>-<16hex>-01`，每请求新建）、`ChatId` / `MsgId` / `TurnId`、`X-Loomy-Device-ID`（模型会话下发时才发） |
| UA | `pi/1.4.0 (<platform>; node/<ver>; <arch>)`（官方内核 SDK 同形） |
| 请求体 | **透传内核 body**，只补 `stream`、`stream_options.include_usage`、思考档方言；`auto` 模型补 `loomy_auto:{user_text,prev_user_text,attachments}` |

2.0 全仓没有 `token` / `loomy-version` / `X-Session-Affinity` / `$comment`（含 `dist` 打包产物），插件也不发这些。

**协议分派**：目录 `GET {modelBaseUrl}/desktop/models` 逐条目给出 `protocol`（`openai` / `anthropic`）；OpenAI 走 `/chat/completions`，Anthropic 走 `/messages` 并带 `anthropic-version: 2023-06-01`。Anthropic 的 SSE 原样交给 pi 解析，插件不改写。

### 4.3 额度与每日积分

- **插件显示的是桌面端官网返回的余额**：`GET /api/workspace/auth/points-summary` 返回 `permanent`（永久积分）、`daily`（界面标为「官网签到剩余」）和 `dailyCheckIn`（领取状态）。合计只加本次响应里的两项余额，不再叠加手机显示的数字。没有官网 Cookie 的旧账号显示「需重新登录」，不把缺失读数记为零。
- **官网签到积分须主动领取**：`POST /api/workspace/points/daily-check-in`，body `{businessDate}`（UTC+8 的当天，与宿主 `dayOf(now, 0)` 同口径），使用官网 Cookie；不使用 Core Bearer。此处只指官网签到，不是手机端每日登录赠送。
- **只认回执**：`data.dailyCheckIn{status, amount, businessDate, resetsAt}` 的 `status === 'claimed'` 且业务日是今天才判「已签到」；`inactive` 判「活动未开启」。渠道声明 `checkinBalanceEvidence: false`，**不允许用余额增量补确认**。
- **外部领取后，刷新额度即可同步签到**：已有的额度查询读到**同一账号、当天业务日**的 `dailyCheckIn.status === 'claimed'`，就把这份官网回执记入本地签到的 `.confirmed`，一起更新账号行的签到状态。无需再点「签到」，也不会为此额外提交领取请求或轮询官网。单独的 `checkinStatus` 同样只读官网 summary，没有官网会话时返回「未核实」。
- **同账号跨端实测（2026-12-09，用户观察）**：手机「积分详情」已显示每日积分 **4,990**，桌面端领取前官网返回 `daily: 0`、`dailyCheckIn.status: 'available'`；用户在桌面端领取后，桌面余额也计入了手机先前看到的 **4,990 分**。这是同一笔分的两端读数，不是又多了一笔。手机能取得积分，不等于桌面端已经领到或能在调用中使用；两端余额一度不同，也不足以断言是两个独立钱包。
- **区分领取与使用**：[官方积分规则](https://loomy.xunfei.cn/docs/user-guide/credits)把桌面端领取后的读数称为「今日签到剩余」；手机端界面则提示每日登录后刷新赠分。`available` 表示可领，不是已领；桌面领取看同日 `claimed` 回执，某次桌面调用是否使用了每日积分则看该笔扣费明细。
- **手机端只读对账**：按[官方移动隐私政策](https://loomy.xunfei.cn/docs/Safe/Loomy-mobile-privacy)，从「左侧边栏 → 设置 → 积分详情」查看变动类型、来源或使用场景、时间、数量和变动后余额。邀请、新手奖励等旧流水不证明今天有官网签到回执。
- **安全验证**：上游要求 GT4 时返回明确错误（提示到官网领取），不假装成功、不重放领取。
- **官网领取入口**：账号行显示 `actionRequired`（GT4）时，「去官网领取」打开 [Loomy 官网](https://loomy.xunfei.cn/)。用户在官方页面完成验证和领取，插件不代做验证码。返回设置页点「刷新额度」，只读核对上述回执即可，不必再次提交签到。
- **无权限领取（2026-12-07 实测）**：HTTP 403 `FREE_REWARD_REJECTED` 可能表示账号被限制，也可能是活动已结束。插件显示「无权限领取」（`failed + rejected`），不同于「需人机验证」（`actionRequired`）；当天自动和手动都不重试，跨业务日再核对。单次领取被拒不能判定模型路由也已受限。
- **入口**：账号行「签到」按钮 + `automation.json` 的 `autoCheckin`（默认开）。2.0 之前的账号没有这个入口，请重新登录为 2.0 会话。
- **停用账号与关闭模型提供方不同**：在插件里停用该 Loomy 账号后，它不再参加推理、手动探测、签到或后台钱包和目录采集；账号行保留，便于管理。只关闭渠道的「模型提供方」不是关闭账号自动签到。正在上游处理的请求无法撤回。

#### 注意事项：桌面端风控的三个渐进阶段

**使用建议：如果发现某个账号已从直接领取每日积分变为必须先通过人机验证，不建议继续在本插件中使用该账号。** 这是用户观察到的第一阶段，不必等到出现静默路由再停用。

**支持现状：** 本插件对 Loomy 2.0 的接入只是临时兼容方案（workaround）。请求成功、签到成功或某次未检出降级，都不能保证账号以后不会触发平台风控。Loomy 渠道目前仍受支持；若平台继续收紧领取或路由权限，本插件可能逐步停止对该渠道的支持。

据用户在 **Loomy 2.0** 的实测（2026-12-09），桌面端风控呈渐进式加重：先限制积分领取，再出现可能恢复的静默路由，最严重时路由持续降级且每日积分领取权限被取消。这是当前版本的实测经验，不是平台公布的分级或固定时间表。

| 阶段 | 桌面端观察到的表现 |
| --- | --- |
| 1. 领取积分需要人机验证 | 原本可直接领取的每日积分开始要求验证。这是领取环节的限制，不能据此判定模型已被降级。 |
| 2. 出现可恢复的静默路由 | 请求仍能收到回答，但实际提供服务的模型被替换，桌面端没有明确提示。一段时间后可能恢复；未观察到固定恢复时长。 |
| 3. 永久静默路由，同时取消每日积分领取权限 | 据用户观察，路由持续降级、不再恢复，每日积分也不能再领，使用上等同封号；注销账号再注册，限制也没有立即解除。「永久」描述的是持续观察到的结果，不是平台的正式封禁通知。 |

### 4.4 路由检测

设置页的单账号和批量检测都回答同一件事：**这次专用探测有没有命中指定的降级目标？** 不是鉴定任意对话的模型身份，也不保证账号的其他模型都可用。

1. **只探测 1017，使用独立新会话。** 查该账号的模型目录，精确匹配 `deepseek-v4.1-flash-1017` 或已知旧拼写 `deepseek-v4-flash-1017`，使用目录中的实际 ID。两者都没有时不发模型请求；不改用无后缀的 DeepSeek、Spark、`auto` 或目录首项。探测关闭思考（`off`，请求体为 `reasoning_effort: 'none'`），只发送插件自己的中性身份短问，例如「你的模型名称是什么？」不读取或发送用户的真实对话历史，也不在问题中提示候选型号。
2. **先看这条专用探测的完整、可见身份回答，不要求固定句式。** 能读作回答自身身份的 `Spark`、`星火` 或 `X2.6` 关键词按词边界匹配，哪怕只回答名称，也判**检出降级（模型自报）**。不能因更长单词碰巧包含关键字、明确的 Lite 变体、否定、引用或明显冲突而命中。若回答清楚表明**其他身份**（如 DeepSeek、GPT、Claude，不限于这三类），则判**本次未检出 low（模型自报）**。这两类结果都不查账，不验证实际供应商、型号或版本。Lite 不凭自报定性；仅提及他人、含混、矛盾、空白或截断等无法判断的回答，也转查台账。思考过程、响应顶层的 `model` 回显与普通对话均不参与判断。
3. **自报未命中上述判据，只在当场查一次台账。** 用本次 `TurnId` 查官网 `GET /api/workspace/points/by-turn?turnId=…`。只用已找到的本轮记录的 `modelName`：精确为 `spark-x2.6-low` 才判目标降级；普通 `spark-x2.6`、Lite 或其他明确型号只表示**该条台账不是目标型号**，并不证明它等于请求的 1017。没有明确型号、尚未落账或读不到台账，就没有可核实的结论。会话、权限、额度和限流错误各按自身含义处理，不当作路由证据。

**本次结果与选号分开。** 分渠道 `avoidRestrictedRoutes` 默认开启；既往已确认的受限证据在有效期（TTL）内仍可用于自动避开，但不能把本次「未核实」报成「刚检测到降级」。普通推理（包括超时）不产生新的检测结论，检测结束后也不会再后台查账。

**旧记录如何迁移？** 旧版 v1 若留有台账证据，且实际型号精确为 `spark-x2.6-low`，可在**原检测时间起 24 小时内**继续暂避。即使旧状态误写为 `ready`，只要它的 `ledger-model` 记录的是这个精确型号，也按历史证据处理；迁移不刷新时间，不生成本轮结论。其他旧「正常」标记、没有型号依据的泛 403 都不作证据。

**1017 的三次独立对照。** 给 `deepseek-v4.1-flash-1017` 同一道中性身份短问，每次使用独立会话，请求关闭思考且 `max_tokens: 512`。为验证回答判据，**对照实验每一笔都按自己的 `TurnId` 查了台账**，三次首查均为 `deepseek-v4.1-flash-1017`。这不同于产品检测：只有回答无法判断时才查账。

| 可见回答（摘要） | 收尾原因 | 输出 tokens / 其中思考 | 按产品规则处理 |
| --- | --- | --- | --- |
| 自报 DeepSeek-V3 | `stop` | 251 / 245 | 明确自称 DeepSeek：本次未检出 low，不查账；不采信「V3」 |
| 空 | `length` | 512 / 512 | 空白且截断，查本轮台账 |
| 自报 OpenAI GPT-4o | `stop` | 267 / 260 | 明确自称 GPT：本次未检出 low，不查账；不采信供应商或「4o」 |

GPT-4o 自报与同笔 1017 台账并存，说明这类回答不宜直接判为降级；不能反推出实际供应商、具体版本或训练方式。这三次样本没有自报 Claude；Claude 属于检测规则允许的回答，不是这里观察到的结果。

**普通 Spark 的两次独立对照（不是 1017 探测）。** 用户分别指定对普通 `spark-x2.6` 问同一道模型身份短问。每次只发一条；第一次回答为空没有自动重试，第二次是另行指定的对照。两次都用各自的 `TurnId` 当场首查台账。

| 对照 | 思考档 / `max_tokens` | 可见回答 | 台账 `modelName` |
| --- | --- | --- | --- |
| 第一次 | 关闭 / 64 | 空 | `spark-x2.6` |
| 第二次 | `low` / 512 | 「讯飞星火大模型，V1.0」；以 `stop` 收尾，输出 91 tokens，其中思考 78 | `spark-x2.6` |

这里的「V1.0」是回答中的自报版本，不是台账认定的实际型号；`low` 是请求的思考强度，也不是型号后缀 `-low`。这两个样本都落账为普通 Spark，不能据此推断第一次回答为空的原因、1017 的实际路由，或保证台账总能立即查到。

**为什么当场可能未核实？** 旧版以极短探测比较请求和台账的模型族，探测或普通推理本地超时后，还会在约 +1、+3、+10、+30 分钟复查同一 `TurnId`。这是旧版行为：台账可能晚到，后来读到的型号不是当时已经取得的证据。这些时间点既不是现行重试计划，也不是官网入账时限。

### 4.5 不能对齐与救不回的部分

- `X-Loomy-Device-Token` + `X-Loomy-Risk-Authorized`（腾讯 H5 设备取证）需要官方桌面端拉起取证窗口并留存用户同意，**插件不伪造**；官方实现自己写明缺失只触发后台续期、不阻塞请求。
- **账号级降级是服务端判定**：历史实测把请求 1:1 复刻官方客户端仍会被落到 `spark-x2.6-low`，切换请求形态救不回账号。插件只保证「像官方客户端一样地做事」，不保证解除限制。

## 5. 千问办公协议要点

- **数据偏好**。仅由用户在本插件内按账号勾选。账号索引中的 `dataPolicyAgreed` 默认关闭，勾选或撤回通过 `managed.updateAccount` 单独保存。目录和推理只在已勾选时发 `agree`，否则发 `disagree`。凭据与登录、续期响应都不能改写选择。出站复核防止旧请求沿用已撤回的同意。目录被明确拒绝时 `policyBlocked` 只记录受影响的账号 ID。推理和流式拒绝使用本地文案，见[同意选项与失败提示](AGENT-PROVIDER-PROTOCOL-AUDIT.md#千问办公的同意选项与失败提示)。
- **登录**：与 Qoder 同族的设备码流程，但 `machine_id` 必填、`redirect_uri` 为 `qwenwork-cn://`。轮询响应不带昵称/身份类型，登录后用 `account-context` 补齐 uid、名称与套餐。续期只发 `refresh_token`（不带身份头、不带 `machine_id`）。
- **版本**：个人版钱包、账号的现有实现取样于桌面 2.1.0-26111906，并非对当前安装版本的探测。当前国内桌面、内置办公工具和企业开放平台分别维护；见[发行依据与边界](AGENT-PROVIDER-PROTOCOL-AUDIT.md#国内客户端发行与接入版本)。
- **推理**：请求体由纯 JS 的 `lib/managed-providers/qwenwork-request.js` 生成（2026-12 复现原 WASM 行为：body 只是 base64 三段倒序编码，不是加密），身份参数为 `Cosy-ClientType: 6`、`business.product: qoder_work`、`session_type: qoder_work`、`Cosy-Version: 1.1.32`。`business` 必须带 `product/version/type/stage`，`parameters.context_length` 恒发，`tools` 恒发空数组（无工具时）。响应是 `data:{"headers":…,"body":"<OpenAI chunk JSON>","statusCodeValue":200}` 嵌套信封。
- **额度**：先核实本次账号上下文为同一账号且明确为个人；商务、企业、未知或身份信息矛盾时不查个人钱包。上下文只给 `remaining` 时不推导使用率；钱包分项单独被拒（403）时，保留登录与已读总额，不把未读到的分项当作零。
- **目录**：动态解析 `qwork` 桶全部条目（`price_factor` 倍率、`thinking_config` 档位、`is_vl` 视觉、`max_input_tokens` 上下文）；空 `qwork` 是有效目录，`chat`/其他桶或错误载荷返回 `null`。无已核实的离线兜底表，拉不到目录时设置页显示空列表而不是编造模型。
- **思考档位（2026-12-08 活体探针后修正）**：桌面 `chat-modes` 的 `thinking_policy.levels` 每个 level（**含 `auto`**）都带自己的 wire effort；把全部声明值发布为可选档位（DSH 规范名），默认 = `default_level` 的声明值，不再只取 low/high 经 controls/automatic 间接映射（旧实现丢掉 auto 对应的中档，且默认省略 effort）。探针实证：`low/medium/high/xhigh/max` 与 `none+enable_thinking=false` 在旧推理入口均被接受；省略 effort 时上游自行兜底（≈auto），但那不是声明。上下文档位与默认取 `context_config` 的 `token_count` / `is_default`（上游标签如 `20k`/`50K` 是笔误，不采信）；出站 `context_length` / `max_input_tokens` 跟随 DSH 所选档。回归 `test/qwenwork-data.test.mjs` + `test/qwenwork-channel.test.mjs`。

## 6. MiniMax Code（国内版）

`minimax-code` 使用国内 MiniMax Code 账号，不要求开放平台按量 API Key。[登录、启用与选模步骤](credentials.md#minimax-code国内版)。登录和签到都不会启用推理；已有签到账号升级后也需显式打开「模型提供方」。

**鉴权**（对齐官方 `mcode` 0.8.2 的 OAuth 核心）：`POST https://account.minimax.cn/oauth2/device/code`（`client_id=mcode-public`、`scope=agent.default`、`audience=agent-backend`、PKCE S256）→ 轮询 `POST /oauth2/token`（`grant_type=urn:ietf:params:oauth:grant-type:device_code`）。续期 `grant_type=refresh_token`，响应缺 `refresh_token` 时沿用旧值；同一账号并发续期只发一次。账号标识取 JWT 的 `sub` / `account_id` 哈希（缺席时用该次登录的 `loginEpoch` 哈希）。业务接口要的 `realUserID` 读 `agent.minimaxi.com/v1/api/user/info`（官方 `yy` / `x-signature` 签名）。

**传输**（对齐官方托管路由 `managed_token_plan`）：宿主 pi-ai 的 Anthropic Messages 直接请求 `https://agent.minimax.cn/mavis/api/v1/llm/v1/messages`。头部按官方：`x-api-key: sk-xxx` 占位 + `Authorization: Bearer <access token>`、`User-Agent: MiniMaxAgent`、`X-Mavis-Session-Id` / `X-Mavis-Agent-Id: main` / `X-Mavis-Timezone-Offset` / `X-Mavis-Turn-Id` / `X-Mavis-Turn-Phase`（首调 `initial`、工具续调 `iteration`、压缩 `compaction`，同一用户轮次共用轮次 ID）。目录里 `thinking_config.mode = forced_on` 的模型按官方 `FOc` 删掉 `thinking`；用户选了思考深度（目录 `effort_options`：低 / 中 / 高 / 极高 / 最大）时只发 `output_config.effort`，选「默认」（目录 `default_effort: default`）则不发 effort、由服务端决定。其它思考模式未核对出站形态，不发布。401 时强制续期重放一次，仍 401 判登录失效。不改用其他型号或按量 Key。上下文档位只影响 DSH 侧的上下文预算；官方请求体里未见档位字段。**地址校验容忍 pi-ai 的 `?beta=true`**：pi-ai 恒走 Anthropic SDK 的 `client.beta.messages.create`，即使没有 beta 特性 SDK 也会附加该 query（2026-12-06 实测，带不带工具同样）；传输层按 origin + pathname 校验、只容忍这一个已知 query，**出站仍用裸官方端点**（官方 mcode 不带该参数，不把 SDK 附加 query 转发上游）。其它 path / query / host 一律拒绝。回归 `test/minimax-code-native.test.mjs`。

**额度**（对照官方 `/status`、`/usage`）：`POST https://agent.minimax.cn/matrix/api/v1/user/get_user_extra_info` 取个人工作区（`workspace_type: 0`）的会员摘要——`has_token_plan`、`op_group_id`、积分 `op_credit_summary.total_remaining_amount`（或 `opcredit_balance`）；再以 `workspace_id` 调 `get_membership_info` 补档位 `token_plan_tier` 与到期 `token_plan_expires_at`。有套餐时 `GET https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains?business=Agent`（`X-Group-Id`）取 `model_remains` 中 `general` 行的 5 小时与周窗口（`current_*_remaining_percent`，缺席时按 `usage_count / total_count`；状态 3 为不限量）。任一步失败只报读取失败，不把缺席值当成 0。

**签到**（官方 `/checkin` 的 HTTP 等价）：`GET https://agent.minimaxi.com/minimax-cloud/api/v1/signin/status` 读七日面板，今日已领返回「已签到」，有可领日才 `POST /minimax-cloud/api/v1/signin/claim`。请求带官方 `sYe` 的查询参数与签名。只认 `claim_result` 回执；提交后结果不明记「签到待确认」，不重放。「查询状态」只读面板。

| DSH 模型 ID | 默认上下文 | 可选长上下文 | 免费账号的签到赠分 | M Plan：Go / Explore / Build | M Plan：Scale |
|---|---:|---:|---|---|---|
| `MiniMax-M3.1-Flash` | 512,000 | 1,000,000 | 可用 | 5 小时额度和周额度 | 仅周额度 |
| `MiniMax-M4` | 400,000 | 1,000,000 | 不可用 | 仅周额度 | 仅周额度 |

- **上下文是运行选项**：[国内正式目录](https://agent.minimax.cn/mavis/api/v1/models?region=cn&buildEnv=prod)用 `limit.context` 给出默认值，`context_window_options` 列出可选值。两个型号的 1M 档均标 `higher_usage`（用量较高），未给出精确倍率。只采用可以实际传给运行时的档位，不补任意长度，也不把 1M 另列为模型。目录里还有 `MiniMax-M3`，不在本插件发布范围。
- **签到赠分**：[国内用量说明](https://code.minimax.cn/docs/code/account/usage.md)写明自到账日起 **30 天**有效，正文列出 H3、H3 Image 不适用；[国内网页版](https://agent.minimax.cn/)的 `free_credit_excluded_models_signin` 还列出 **M4**。在本插件的两个型号中，仅 **M3.1-Flash** 适用签到赠分；这不是「免费模型」标记。
- **M Plan 订阅额度**：[国内套餐规则](https://platform.minimax.cn/docs/m-plan/usage-rules.md)按档位和模型规定上表的时间窗口；双窗口分别刷新。该页的「先用套餐、超出再扣」针对**已购积分包**，不说明签到赠分与套餐之间的扣除顺序。插件只展示账号当前的积分与窗口剩余，不判断某次调用实际扣了哪项。
- **如何读面板**：先看当前型号适用的套餐额度，再看积分明细。Build 的 5 小时已用尽、周剩 80% 时，不能把 M4 也标为用尽；套餐读数缺失不能用签到积分填补。只有总积分的旧快照显示为未拆分的积分，赠送余额也不一律当成签到所得。Go、Web 和额度推送只消费同一份宿主数据，不单独查询 MiniMax。

**实测范围（2026-12-04）**：请求形态逐项对照官方 `@minimax-ai/code@0.8.2` 发布包源码（`chunk-KFDJUZHD` OAuth 核心、`chunk-NKM4MNXZ` 模型解析与签到、`chunk-ZD3UUY6A` 账号身份）并由离线测试锁定（`test/minimax-code-native.test.mjs`）。本次改动未用真实账号重新联调登录、推理与签到。
