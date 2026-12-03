# 自管多账号渠道契约与实测边界

> 覆盖 AStudio、CodeArts（华为云码道）、Loomy（科大讯飞）和千问办公（QwenWork），共用 `lib/managed-channel.js` / `lib/managed-models.js` / `lib/managed-llm.js` 与 `src/client/providers/managed.js`。
>
> 历史说明：AStudio 曾于 2026-11-24 因上游积分回报异常短暂停用，现已恢复；其积分读取限制（只认 `ssoSessionId`）见下表。
>
> AStudio 的网页套餐、模型网关目录和模型推理各自有独立的权限证据。目录成功不证明推理获批；推理 401 提示重新登录或导入有效凭据，403 提示检查模型访问权限。失败信封不会覆盖已知目录或构造「实时」条目。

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
| **AStudio** (`astudio`) | 本机导入（读取 `astron-session.json` / `config.toml`）、微信扫码 SSO、粘贴 `modelBearerToken` / `astron-session.json` / **仅网页会话**（`ssoSessionId` 或 Cookie 串，自动换取推理 Token） | 目录 `GET .../api/v1/model-manager/models`（只发布网关目录中的 API 可用条目，不以桌面客户端名单补位；**请求必须带 `clientVersion`**）；推理走 `POST .../model-gateway/v1/responses`（`store:false`，关闭思考发 `reasoning.effort:"none"`） | 余额 `points/balance` + `membership/me`（字段 `totalBalance` / `activityTotal+activityBalance` / `memberTotal+memberBalance` / `buyTotal+buyBalance` / `sparkTotalBalance`，实测口径 `totalBalance` = 各分项余额之和）；每日签到（先查北京时间 `points/details` GRANT 流水零写判重，无则 `init-app` + 关闭 `DAILY_REWARD_DIALOG`）；`claimRewards` 领取新人弹窗 | **积分只认 `ssoSessionId`**：实测 `points/balance` 单独带 `account_id`、单独带 `token`、或两者同带都回 `code 80000`，只有 `ssoSessionId` 能通。故仅粘贴 `modelBearerToken` 的账号读不到积分，报 `no_web_session`（界面显示「仅推理 Token · 不读积分」），不再显示「额度待更新」或误判登录失效。**账号被封**（`401 API_KEY_DISABLED`）时该账号被冷却并跳过，推理自动换号，见下节 |
| **CodeArts** (`codearts`) | 本机导入（Windows 同用户 DPAPI + AES-256-GCM 解密 `%APPDATA%\codearts\secretStorage`，兼容 JSON 字符串形态的 DPoP JWK；导入与推理按账号单飞自动刷新）、浏览器 OAuth（PKCE 128-hex + ES256 DPoP，`127.0.0.1:>=10000/oauth/callback`，同时兼容 `code` 与 `secret` ticket 回调）、粘贴 JSON 凭据 | `GET /v1/model/builtin` + 免费权益 `opengw.../gateway/config`（`SDK-HMAC-SHA256` 签名）；推理走 `/api/v2/chat/completions`（输出上限按 v2 `RANGE_VALIDATOR` 夹取 `65536`、合并相邻同角色消息、免费模型带 `maas_type:benefit`，遇 `APIG.0602` 令牌过期自动刷新重签重试一次） | `snap-manager/v1/statistics/plugin` + 免费日池 `user/tokens/balance`；每日签到（`events/trigger user.login` + `ops/delivery?channel=DESKTOP` + `claim` + `confirm`）；`claimRewards` 领取可领活动福利 | `refresh_token` 为一次性轮换，与本机桌面端共用同一会话刷新会导致对端需要重新登录；本机导入账号在刷新失败或缺失 DPoP 密钥时回退重读本机 `secretStorage` 自愈 |

| **千问办公** (`qwenwork`) | 浏览器设备码授权（PKCE S256，`gateway.qwenwork.cn/device/selectAccounts`，插件打开系统浏览器并每秒轮询，404 = 尚未授权继续等，窗口 5 分钟）；粘贴 JSON / 裸 device token 凭据 | 目录 `GET /algo/api/v2/model/list?Encode=1`（COSY 签名，模型在 `qwork` 桶）；推理 `POST /algo/api/v2/service/pro/sse/agent_chat_generation?Encode=1`（请求体由 `qoder-auth-wasm` 加密，响应为嵌套信封 SSE，`qwenwork-stream.js` 解包为标准 OpenAI SSE） | 个人版 `GET /api/v1/adapter/user/wallets`（每日 / 月度 / 长期三档）+ `GET /api/v1/adapter/user/account-context` 的剩余积分；无签到（上游对签到端点回 404，日额度自动发放）；device token 过期用 `refresh_token` 静默续期（401/403 为终态） | 无离线兜底目录（未做真实采样，不编造模型清单）；企业 / 商务账号不读钱包，仅展示套餐名；`Cosy-Version` 当前用生态实测可用的 `1.1.32` |

### AStudio 目录请求头与账号级失效

- **`clientVersion` 是目录完整性的必要条件**：同一账号实测（2026-11-30，桌面端 3.7.1 对照），不带该头时 `model-manager/models` 只回 6 条，带 `clientVersion`（或 `studioVersion`）才回完整 9 条 —— 少掉的正是 `zhipu/glm-5.3`、`zhipu/glm-5.3-flash`、`xdeepseek-flash-in`。桌面端由 `withClientVersionHeaders` 自动附加，插件在 `readModelCatalog` 显式补齐；目录缓存版本随该行为递增，旧缓存自动失效重采。
- **账号级永久失效与凭据过期分开**：上游对个别账号返回 `401` + `{"code":"API_KEY_DISABLED"}`（账号因违反平台使用规范被停用，重新登录也解不开）。`spec.accountFailure(response)` 是推理层与渠道之间的契约：返回 `{ retryMs }` 表示这次失败属于账号自身，`lib/managed-llm.js` 按该窗口冷却该账号（写 `rateLimitedUntil`）并换到下一个可用账号；返回 `null` 表示不属于账号自身，保持原有「直接返回响应」的行为（普通 401/403 不换号）。换号不消耗 429 的 3 轮预算，终止由已试账号集合保证（池上限 8）。
- 该标记只在推理出站链路上生效（响应头 `x-unified-router-astudio-account-dead` 不进入任何公开投影）；账号行的额度读取仍走网页会话，被封账号的余额照常显示。
- **风险**：通过第三方客户端调用，**极有可能触发平台风控、限制调用或封号**；`API_KEY_DISABLED` 是永久停用，重新登录也解不开。使用后果自负。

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

## 4. Loomy 路由检测

- 正常聊天成功结束后，宿主复用该轮的 TurnId 异步读积分台账，不另发推理请求、不影响回复。对可识别模型族按请求与实际服务的模型族比对；「自动」或未知模型族没有固定参照，不自动作结论。每个账号最多一个在途核实，最近一次核实结束后 15 秒内合并后续聊天。
- 待入账、短暂网络错误使用有上限的只读查询；只有可关联的台账记录才能确认实际模型。核实失败就显示「未核实」，不会仅因台账查询失败而停用账号。
- 只有手动「检测路由 / 检测全部 / 重测异常」发一条最小探测，可能消耗积分；设置页的本地只读状态分开显示预检、等待上游响应和等待入账。

- 在「账号与额度」展开账号「管理」，可选「检测路由」。检测分四步：① 只读拉目录（会话失效、限流、目录缺参考型号 `deepseek-v4.1-flash` 直接定论）；② **零积分会话探针** `GET /user/identity`（实测前后 `availableBalance` 分文未动、45–134ms），会话已失效、明确限流或积分耗尽的账号在这里就定论，**不再花积分**发付费探测；③ 发一条 `max_tokens=1` 的最小探测请求，**同时铸一个独立 `TurnId` 随请求发出**（只为让上游把真实出站模型连同这个 turnId 落账，**不读回复内容**）；④ 用该 `TurnId` 调 `GET /points/by-turn?turnId=`，把回执的 `modelName` 与请求模型族比对：同族判「路由正常」，异族判「上游改路由或限制调用」，未落账则判「路由待核实」。一次成功检测共扣 **1 积分**（仅第③步）。
- **判据只认台账的 `modelName`**：上游把请求静默降级到 `spark-x2.6-low` 时响应体照旧谎报请求的模型名，模型回显不能作为账号恢复的证据。**但台账要用「按 turnId 精确回溯」的那条**：`/points/records` 是分页副本，实测探测后 10 分钟仍看不到该笔记录，且 `pageSize=10` 这一格会命中上游边缘缓存页（返回几小时前的整页）。`by-turn` 才是权威；`/points/records` 只在 `by-turn` 拿不到结论时兜底，只认相同的 turnId，且记录时间不早于发出探测（按秒级时间比较）。副本无关联 ID、只有时间接近时保持「路由未核实」，不拿其他会话的记录判受限。
- **代理请求形态以本机客户端源码为准**（`resources/app.asar.unpacked/electron/`，0.9.39）：chat 同时发 `Authorization: Bearer` 与 `token`（session 模式客户端就是两个都发）、`Accept: application/json`、UA 是内嵌 opencode(Bun) 那一串（不是账号网关的 `Loomy|Desktop|Electron|macOS`）、`ChatId`/`MsgId`/`TurnId` **每请求新建**且 `TurnId` 与 `MsgId` 同值、**不发 `X-Session-Affinity`**（那个头属于账号网关）。业务端点（`/models`、`/points/*`）只发 `token`（`/models` 另带 `Accept` + `Content-Type`），**不发 `Authorization` 与 UA**。「会话级固定 ChatId + 每请求新 MsgId」会被上游判成同一对话并发/重放。
- 暂缓期内（正常推理发现异族模型后 3 天）不发探测；期满后的检测才发一次最小探测重新取证。最小探测会消耗该账号少量积分。
- **手动检测是显式动作**：`managed.routeCheck` 带 `force`，跳过暂缓直接重新取证；判受限时把结论落进暂缓标记（否则「界面显示受限、选号照旧挑它」），判通过时清掉标记，账号立刻回到自动选号。
- **一键检测与进度**：设置页账号列表上方工具条有「检测全部 / 重测异常 N / 停止检测」，客户端逐个串行调用 `managed.routeCheck` 并逐账号发布进度（独立 pending 域 `route:<provider>`，不拉整页 loading）。
- **自动避开有问题路由**（`automation.json` 分渠道布尔 `avoidRestrictedRoutes`，默认开，支持跟随全局/单独开启/单独关闭）：规格声明 `blockedRoute(handle)` 返回当前生效的限制观察，`lib/managed-channel.js` 的 `selectTransport` 据此在**选号阶段**跳过受限账号；关闭后受限账号重新参与，由 `createTransport` 的出站 403 兜底。没有声明 `blockedRoute` 的渠道不渲染该开关。
- 正常推理中若上游显式给出不同的已知模型族，停止本次流并在当前宿主进程内暂缓该凭据的新推理三天；明确会话失效单独处理。暂缓时间不是平台解封时间。检测时不会切换账号重放推理，Loomy 收到 429 不在本次调用换号。
- **登录**：浏览器登录打开本地页面，支持微信扫码（首次绑定手机号）和手机验证码直接登录；会话固定 14 天、无续期端点，过期需重新登录。「粘贴凭据」接受会话、包含 `access_token` 的 JSON，或 `ref:` 加既有 Loomy 引用名（引用按 Loomy 命名范围校验，不自动读取客户端会话，不改写旧引用）。提供方默认关闭，目录和额度可继续查看。没有接入签到或奖励自动化。
- Loomy 的目录按启用账号分别采集，合并展示。模型是否能发给某个账号，取决于该账号自己的目录；另一个账号能看到同名模型不是授权依据。其他自管渠道仍沿用第一份成功目录。
- 目录以远端聊天列表为准，只取 `type:"chat"` 的行；**视频与生图模型按 id/显示名词表过滤**（`seedance` / `seedream` / `video` / `image` / `flux` 等），上游对这类行可能不下发 `type`，列进选择器就是让用户选中一个必然失败的东西。成功返回空目录时从模型选择器撤下，不恢复历史模型。网络错误保留最近成功结果。思考档以目录和已知出站协议的交集为准；上游有效的中档默认不会被强制改成高档。
- 「账号与额度」提供[签到与领取指引](https://loomy.xunfei.cn/docs/user-guide/credits#daily-check-in)。在 Loomy 客户端签到或领取后，可回设置页刷新每日和永久积分。现行签到按钮对应的写入契约尚未核实，DSH 不提交领取请求。
- **登录与防风控**：推理请求必须携带 `traceparent`（每请求新生成，缺失会挂死）、`ChatId`/`MsgId`/`TurnId`、`X-Loomy-Request-Purpose: chat.message`、`InvokeOrigin`、`loomy-version`、`X-Session-Affinity`、官方客户端 UA 以及 `token`+`Authorization` 双头；请求体带 `$comment` 与 `stream_options`（简化 body 会被上游 429）。业务端点（目录/积分）同样双头 + 官方 UA。登录失效码为 `100002`/`020002`（可能是 HTTP 200 + 信封）。
- **风险**：通过第三方客户端调用，**极有可能触发平台风控、限制调用或封号**；这些头只为对齐真实客户端形态，不是解封手段，风控主要看出口 IP。使用后果自负。
- [科大讯飞产品文档](https://loomy.xunfei.cn/docs/introduction)确认产品定位；接口形状参考本仓库历史观测、被删的 vendor 实现与 magpie 最新插件（npm `magpie-plugin-loomy-auth` 0.1.36）。当前已做隔离回归，尚无本次真实推理或账号恢复记录。

## 5. 千问办公协议要点

- **登录**：与 Qoder 同族的设备码流程，但 `machine_id` 必填、`redirect_uri` 为 `qwenwork-cn://`。轮询响应不带昵称/身份类型，登录后用 `account-context` 补齐 uid、名称与套餐。续期只发 `refresh_token`（不带身份头、不带 `machine_id`）。
- **身份头**：`/api/v1/adapter/*`（钱包、账号）需要 `Authorization: Bearer <device_token>` 加 `X-QwenWork-Version/Release-Version/Build/Platform/Arch/Channel/App-Mode` 头族（本机客户端 2.1.0-26111906）；缺身份头回 `INVALID_TOKEN`。
- **推理**：请求体由 `qoder-auth-wasm` 生成（同族 WASM），身份参数为 `Cosy-ClientType: 6`、`business.product: qoder_work`、`session_type: qoder_work`、`Cosy-Version: 1.1.32`。`business` 必须带 `product/version/type/stage`，`parameters.context_length` 恒发，`tools` 恒发空数组（无工具时）。响应是 `data:{"headers":…,"body":"<OpenAI chunk JSON>","statusCodeValue":200}` 嵌套信封。
- **额度**：个人版 `quota` 只有 `remaining`（total/used 为 null），不推导使用率；三钱包各自余额直接展示。商务/企业（`is_biz` 或非 personal）不查钱包。
- **目录**：动态解析 `qwork` 桶全部条目（`price_factor` 倍率、`thinking_config` 档位、`is_vl` 视觉、`max_input_tokens` 上下文）；空 `qwork` 是有效目录，`chat`/其他桶或错误载荷返回 `null`。无已核实的离线兜底表，拉不到目录时设置页显示空列表而不是编造模型。
