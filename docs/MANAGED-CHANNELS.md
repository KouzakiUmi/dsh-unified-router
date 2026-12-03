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
| **MiniMax Code 国内版** (`minimax-code`) | 官方 `mcode` 0.8.2 浏览器授权；每账号独立目录 | 国内公开目录只选 M3.1-Flash、M4；模型提供方默认关闭 | 不查余额；手动和自动签到均需宿主 PTY 执行官方 `/checkin` | 两个型号的签到赠分与套餐适用范围不同，见[第 6 节](#6-minimax-code国内版) |

### AStudio 账号级失效（归档）

停用前曾观察到，账号仍可查看网页余额或模型目录，但推理返回 `401 API_KEY_DISABLED`。这表示上游停用了该账号的调用权限，不是普通凭据过期。网页套餐、模型目录与推理权限是三种不同的证据，不能用其中一项证明账号已恢复。

### CodeArts 模型积分倍率

- 倍率直接读取 `GET /v1/model/builtin` 的 `builtinModels[].credit[].ratio_display`，兼容旧版的单对象 `credit`。2026-11-27 只读实测 12 个模型均返回倍率数组；同一倍率可能因输入或输出区间重复出现。
- 所有档位的倍率相同就显示单值；倍率不同就显示上游值的范围。比如 DeepSeek-V4.1-Flash 显示 `x0.09–x0.18`，DeepSeek-V4.1-Flash-1017 显示 `x0.12–x0.18`。范围不是某一时刻的生效价，不作为单一倍率参与推荐比较。峰谷时段见[华为云积分计费说明](https://support.huaweicloud.com/price-codeartsagent/codeartsagent_billing_0028.html)。
- 设置页和选择器共用解析后的模型目录；档位不全不挂倍率，仅在上游明确标免费或所有档位都是零时标「免费」。倍率随现有目录刷新更新，不新增请求。双入口见 [倍率回归](../test/model-rate-badge-paths.test.mjs)。

### 推理响应兼容

- 自管适配器遇到 429 时按上游 `Retry-After` 的秒数或 HTTP 日期记冷却；只有缺失或无效才估算 60 秒。零或过去日期不是缺失，同一账号和模型仍保留 5 秒的本地最短冷却。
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

渠道已恢复注册（`registered: true`、`card: true`）。**旧版 1.x 的会话、出站形态、扫码兜底与旧登录桥已整体移除**：登录只走 Loomy 自己的官网页，凭据只有一种形态（官网 `loomy_web_session` Cookie → 短期模型会话）。

### 4.1 登录与模型会话

2.0 把「网站登录」与「模型凭据」分成两层（`loomy-release.json` 的 `authProtocol: "workspace"`）：

- **网站业务**只打 `https://loomy.xunfei.cn/api/workspace/…`，用官网会话 Cookie `loomy_web_session`。
- **模型凭据**由 `POST /api/workspace/auth/model-session` 换出短命 `session`，只用于 `https://loomyad.xunfei.cn/api/v1`（`Bearer`）。响应必须是 `{session, baseUrl, expiresAt, userId, deviceId?}`；`baseUrl` 必须等于发布配置、`expiresAt` 必须在未来。
- **到期再换**：`ensureCredential` 在到期前 5 秒用同一份 Cookie 重新换票，换出的 `userId` 必须与原账号一致。**Core 401 不等于网站登出**：只有换票返回 401 才判登录失效。

插件提供两个入口：**浏览器登录**（打开 `https://loomy.xunfei.cn/login`，完成扫码或短信后用 CDP 收割 Cookie，再用 `auth/me` + 模型会话双验证）；**粘贴凭据**（`loomy_web_session` 的值，或 `{"website_session":"…"}`）。没有本机 Chromium 时明确报错并引导改用粘贴 Cookie。**不读取本机桌面端的登录态文件**——登录只走 Loomy 自己的方式。

2.0 官方浏览器登录走 PKCE + `loomy-desktop://auth/callback` 自定义协议回调，第三方无法接收该协议回调，因此插件改用官网页面登录 + Cookie 收割这一等价形态。

**实测边界（2026-12-04）**：用旧版 1.x 的 32 位会话去换票返回 `401 UNAUTHENTICATED`——2.0 换票只认官网登录态；旧形态风控足迹更高，已不再支持，旧账号需要重新登录。

### 4.2 出站形态（行为层对齐）

| 项 | 2.0 会话 |
| --- | --- |
| 鉴权 | `Authorization: Bearer <模型会话>`（不发明文 `token`） |
| 身份头 | `X-Loomy-Client: loomy-desktop/2.0.0`；执行类 POST 另发 `X-Loomy-Kernel: pi/1.4.0` |
| 追踪 | `traceparent`（`00-<32hex>-<16hex>-01`，每请求新建）、`ChatId` / `MsgId` / `TurnId`、`X-Loomy-Request-Purpose: chat.message`、`X-Loomy-Device-ID`（模型会话下发时才发） |
| UA | `pi/1.4.0 (<platform>; node/<ver>; <arch>)`（官方内核 SDK 同形） |
| 请求体 | **透传内核 body**，只补 `stream`、`stream_options.include_usage`、思考档方言；`auto` 模型补 `loomy_auto:{user_text,prev_user_text,attachments}` |

2.0 全仓没有 `token` / `loomy-version` / `X-Session-Affinity` / `$comment`（含 `dist` 打包产物），插件也不发这些。

**协议分派**：目录 `GET {modelBaseUrl}/desktop/models` 逐条目给出 `protocol`（`openai` / `anthropic`）；OpenAI 走 `/chat/completions`，Anthropic 走 `/messages` 并带 `anthropic-version: 2023-06-01`。Anthropic 的 SSE 原样交给 pi 解析，插件不改写。

### 4.3 额度与每日积分

- **钱包只读官网 summary**：`GET /api/workspace/auth/points-summary` 的字段是 **`permanent` / `daily` / `dailyCheckIn`**（官方 `points-service.js` 同形），总余额 = 每日 + 永久。没有官网 Cookie 的旧账号如实报「需重新登录」，不伪造额度。
- **每日积分要主动领取**（官方海报文案「立即领取」）：`POST {modelBaseUrl}/points/daily-check-in`，body `{businessDate}`（UTC+8 的当天，与宿主 `dayOf(now, 0)` 同口径）。
- **只认回执**：`data.dailyCheckIn{status, amount, businessDate, resetsAt}` 的 `status === 'claimed'` 且业务日是今天才判「已签到」；`inactive` 判「活动未开启」。渠道声明 `checkinBalanceEvidence: false`，**不允许用余额增量补确认**。
- **状态核实**：`checkinStatus` 只读官网 summary 的同一份 `dailyCheckIn`；没有官网会话时如实返回「未核实」。
- **安全验证**：上游要求 GT4 时返回明确错误（提示到官网领取），不假装成功、不重放领取。
- **入口**：账号行「签到」按钮 + `automation.json` 的 `autoCheckin`（默认开）。2.0 之前的账号没有这个入口，请重新登录为 2.0 会话。

### 4.4 不能对齐与救不回的部分

- `X-Loomy-Device-Token` + `X-Loomy-Risk-Authorized`（腾讯 H5 设备取证）需要官方桌面端拉起取证窗口并留存用户同意，**插件不伪造**；官方实现自己写明缺失只触发后台续期、不阻塞请求。
- **账号级降级是服务端判定**：历史实测把请求 1:1 复刻官方客户端仍会被落到 `spark-x2.6-low`，切换请求形态救不回账号。插件只保证「像官方客户端一样地做事」，不保证解除限制。
- **不做路由检测**：1.x 的 `/points/by-turn` 判据依赖 `modelName`，2.0 的 `by-turn` 不投影它（真实出站模型只在 `points/records` 流水行里）；该能力已在移除 1.x 时一并下线。

## 5. 千问办公协议要点

- **登录**：与 Qoder 同族的设备码流程，但 `machine_id` 必填、`redirect_uri` 为 `qwenwork-cn://`。轮询响应不带昵称/身份类型，登录后用 `account-context` 补齐 uid、名称与套餐。续期只发 `refresh_token`（不带身份头、不带 `machine_id`）。
- **版本**：个人版钱包、账号的现有实现取样于桌面 2.1.0-26111906，并非对当前安装版本的探测。当前国内桌面、内置办公工具和企业开放平台分别维护；见[发行依据与边界](AGENT-PROVIDER-PROTOCOL-AUDIT.md#国内客户端发行与接入版本)。
- **推理**：请求体由 `qoder-auth-wasm` 生成（同族 WASM），身份参数为 `Cosy-ClientType: 6`、`business.product: qoder_work`、`session_type: qoder_work`、`Cosy-Version: 1.1.32`。`business` 必须带 `product/version/type/stage`，`parameters.context_length` 恒发，`tools` 恒发空数组（无工具时）。响应是 `data:{"headers":…,"body":"<OpenAI chunk JSON>","statusCodeValue":200}` 嵌套信封。
- **额度**：先核实本次账号上下文为同一账号且明确为个人；商务、企业、未知或身份信息矛盾时不查个人钱包。上下文只给 `remaining` 时不推导使用率；钱包分项单独被拒（403）时，保留登录与已读总额，不把未读到的分项当作零。
- **目录**：动态解析 `qwork` 桶全部条目（`price_factor` 倍率、`thinking_config` 档位、`is_vl` 视觉、`max_input_tokens` 上下文）；空 `qwork` 是有效目录，`chat`/其他桶或错误载荷返回 `null`。无已核实的离线兜底表，拉不到目录时设置页显示空列表而不是编造模型。

## 6. MiniMax Code（国内版）

`minimax-code` 使用国内 MiniMax Code 账号，不要求开放平台按量 API Key。[登录、启用与选模步骤](credentials.md#minimax-code国内版)。登录和签到都不会启用推理；已有签到账号升级后也需显式打开「模型提供方」。

**传输**：宿主调用本机[官方 `mcode` 0.8.2 包](https://unpkg.com/@minimax-ai/code@0.8.2/package.json)的模型运行时。每次用绑定的账号解析指定型号和上下文，再由同一包的提供方发起流式调用。不启动 `mcode exec` 代理循环；模型提出的工具调用交回 DSH，`mcode` 不代为执行本机工具。该接口不是面向第三方的公开 API：版本不符或运行时不接受所选档位就停止，不改用其他型号或按量 Key，也不仿造客户端身份访问私有网关。

**账号绑定**：插件只使用在卡片内显式登录的专用目录，不自动提取桌面令牌。绑定使用官方登录记录中账号标识的哈希；若 `subject`、`accountId` 均缺席，则使用该次登录的 `loginEpoch` 哈希。后者随续期保留，重新登录会变，不能当作永久账号 ID。

| DSH 模型 ID | 默认上下文 | 可选长上下文 | 免费账号的签到赠分 | M Plan：Go / Explore / Build | M Plan：Scale |
|---|---:|---:|---|---|---|
| `MiniMax-M3.1-Flash` | 512,000 | 1,000,000 | 可用 | 5 小时额度和周额度 | 仅周额度 |
| `MiniMax-M4` | 400,000 | 1,000,000 | 不可用 | 仅周额度 | 仅周额度 |

- **上下文是运行选项**：[国内正式目录](https://agent.minimax.cn/mavis/api/v1/models?region=cn&buildEnv=prod)用 `limit.context` 给出默认值，`context_window_options` 列出可选值。两个型号的 1M 档均标 `higher_usage`（用量较高），未给出精确倍率。只采用可以实际传给运行时的档位，不补任意长度，也不把 1M 另列为模型。目录里还有 `MiniMax-M3`，不在本插件发布范围。
- **签到赠分**：[国内用量说明](https://code.minimax.cn/docs/code/account/usage.md)写明自到账日起 **30 天**有效，正文列出 H3、H3 Image 不适用；[国内网页版](https://agent.minimax.cn/)的 `free_credit_excluded_models_signin` 还列出 **M4**。在本插件的两个型号中，仅 **M3.1-Flash** 适用签到赠分；这不是「免费模型」标记。
- **M Plan 订阅额度**：[国内套餐规则](https://platform.minimax.cn/docs/m-plan/usage-rules.md)按档位和模型规定上表的时间窗口；双窗口分别刷新。该页的「先用套餐、超出再扣」针对**已购积分包**，不说明签到赠分与套餐之间的扣除顺序。插件不查余额，也不判断某次调用实际扣了哪项；请在同一账号的官方「用量」页查看。
- **签到回执**：宿主 PTY 在账号专用的 `mcode` 目录执行 `/checkin`。手动、自动签到都不需要打开模型提供方。缺少 PTY 不提交；只有官方「领取成功／今日已签到」回执才确认。已提交而回执不明时保留「签到待确认」，不重放。「查询状态」只读本地账本，不启动 CLI。

**实测范围（2026-12-04）**：使用真实 DSH SDK，由插件的渠道管理器设置上下文、注册模型，再经适配器和实际子进程调用官方 `mcode` 0.8.2。上表四种组合均在发出前复核账号与路由，请求和首帧的模型 ID 与所选一致，均返回预期短答、`stop` 和非零输出 token 数。M3.1-Flash 默认档发起工具调用，下一轮正确读回宿主提供的随机标记；M4 默认档在首段内容后取消，返回 `aborted`，子进程退出且未留临时目录。

测试单独绑定已获授权的本机国内桌面账号，未复制 OAuth 凭据、未使用 API Key。未在用户正在运行的 Profile 中安装或重载插件，也未验证从设置页登录、满窗输入或逐笔扣款。
