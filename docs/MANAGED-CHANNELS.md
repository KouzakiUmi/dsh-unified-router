# 自管多账号渠道契约与实测边界

> CodeArts（华为云码道）、千问办公（QwenWork）、MiniMax Code 国内版和 QuWork 共用账号管理器。模型、额度、签到分别按渠道能力接入。WorkBuddy 使用独立管理器。
>
> **AStudio、TeleAgent 和 Loomy 已停止支持。** 三者的代码仅供技术参考，运行时不注册，原有账号、凭据和设置保留。研究结论见[脱敏研究报告](TELEAGENT-PARITY-REVIEW.md)和[第 4 节](#4-loomy研究归档)。

## 1. 四层模块化结构

| 层 | 文件 | 职责 |
|---|---|---|
| 渠道规格 | `lib/managed-providers/<id>.js` + `load.js` | 按注册白名单单独加载渠道的默认导出。认证、目录、额度、任务和推理传输留在本渠道；全量 `index.js` 只用于兼容和契约验证 |
| 管理器 | `lib/managed-channel.js` | 多账号索引（上限 8）、独立凭据隔离、软失败保护、目录缓存、适配器注册 |
| 模型设置 | `lib/managed-models.js` | 模型开关、参数与合法 `compat` 字段落盘（原子写 + 串行队列） |
| 推理适配器 | `lib/managed-llm.js` + `lib/managed-retry.js` | 统一装配协议；单次推理的账号集合、发送预算、取消和流内拒单切换归同一个请求管理 |

客户端新增同类渠道只需在 `src/client/providers/<id>.js` 调用 `managedChannel({ id, title, authMethods, checkin, claimRewards, completeTasks })` 并登记注册表与 `scripts/build.mjs`。

## 2. 渠道的实测事实与边界

| 渠道 | 登录方式 | 模型目录与推理 | 额度与自动化 | 已知限制 |
|---|---|---|---|---|
| **CodeArts** (`codearts`) | 本机导入（Windows 同用户 DPAPI + AES-256-GCM 解密 `%APPDATA%\codearts\secretStorage`，兼容 JSON 字符串形态的 DPoP JWK；导入与推理按账号单飞自动刷新）、浏览器 OAuth（PKCE 128-hex + ES256 DPoP，`127.0.0.1:>=10000/oauth/callback`，同时兼容 `code` 与 `secret` ticket 回调）、粘贴 JSON 凭据 | `GET /v1/model/builtin` + 免费权益 `opengw.../gateway/config`（`SDK-HMAC-SHA256` 签名）；推理走 `/api/v2/chat/completions`（输出上限按 v2 `RANGE_VALIDATOR` 夹取 `65536`、合并相邻同角色消息、免费模型带 `maas_type:benefit`，遇 `APIG.0602` 令牌过期自动刷新重签重试一次） | `snap-manager/v1/statistics/plugin` + 免费日池 `user/tokens/balance`；每日签到（`events/trigger user.login` + `ops/delivery?channel=DESKTOP` + `claim` + `confirm`）；`claimRewards` 领取可领活动福利 | `refresh_token` 为一次性轮换，与本机桌面端共用同一会话刷新会导致对端需要重新登录；本机导入账号在刷新失败或缺失 DPoP 密钥时回退重读本机 `secretStorage` 自愈 |
| **千问办公** (`qwenwork`) | 浏览器设备码或用户提供的凭据 | 个人版 `qwork` 模型目录及原有流式传输，见[协议要点](#5-千问办公协议要点) | 确认为个人账号后才读取日 / 月 / 长期钱包。没有签到功能；日钱包不等于每日都有登录赠分。 | 无离线兜底目录；企业、商务或身份不明时，不调用个人钱包，也不把一次钱包失败当作整组账号都要重登。 |
| **MiniMax Code 国内版** (`minimax-code`) | 官方 OAuth 设备码（对齐 `mcode` 0.8.2）；令牌存宿主凭据 | 国内公开目录只选 M3.1-Flash、M4、DeepSeek-Flash；Anthropic Messages 直连托管网关；模型提供方默认关闭 | 积分、套餐档位与到期、5 小时 / 每周窗口；签到走官方签到面板与领取接口 | 各型号的签到赠分与套餐适用范围不同，见[第 6 节](#6-minimax-code国内版) |
| [**QuWork**](#7-quwork) (`quwork`) | 本人官网申请短信，回到 UR 主动确认 | 账号可用且产品已启用的模型，提供方默认关闭 | 积分总额与分项、套餐、手动与自动签到 | 非官方实验性接入，第三方授权及实际计费待核实 |

### AStudio 账号级失效（归档）

停用前曾观察到，账号仍可查看网页余额或模型目录，但推理返回 `401 API_KEY_DISABLED`。这表示上游停用了该账号的调用权限，不是普通凭据过期。网页套餐、模型目录与推理权限是三种不同的证据，不能用其中一项证明账号已恢复。

### CodeArts 模型积分倍率

- **调用权益与倍率分开判定**。按账号读取普通、福利及教育目录。只有相应开关已启用、网关目录业务成功才合入独立权益模型。普通目录排除 `model_type: third`。优先识别 `maas_type: education`，其余以 `is_free_benefit === true` 确认福利。普通模型即使零倍率也省略权益头。
- **同名模型按已发布的权益类型选号**。合并时福利/教育权益行优先于普通目录行，换号和出站复核均要求账号目录中的模型 ID、权益类型匹配。有效空目录撤回旧模型，目录整体不可读时保留上次记录。见[本机客户端对照](AGENT-PROVIDER-PROTOCOL-AUDIT.md#本机客户端对照与修复结果)。
- 倍率直接读取 `GET /v1/model/builtin` 的 `builtinModels[].credit[].ratio_display`，兼容旧版的单对象 `credit`。2026-11-27 只读实测 12 个模型均返回倍率数组；同一倍率可能因输入或输出区间重复出现。
- 所有档位的倍率相同就显示单值；倍率不同就显示上游值的范围。比如 DeepSeek-V4.1-Flash 显示 `x0.09–x0.18`，DeepSeek-V4.1-Flash-1017 显示 `x0.12–x0.18`。范围不是某一时刻的生效价，不作为单一倍率参与推荐比较。峰谷时段见[华为云积分计费说明](https://support.huaweicloud.com/price-codeartsagent/codeartsagent_billing_0028.html)。
- 设置页和选择器共用解析后的模型目录；档位不全不挂倍率，仅在上游明确标免费或所有档位都是零时标「免费」。倍率随现有目录刷新更新，不新增请求。双入口见 [倍率回归](../test/model-rate-badge-paths.test.mjs)。

### 推理响应兼容

- 自管适配器遇到 429 时按上游 `Retry-After` 的秒数或 HTTP 日期记冷却；只有缺失或无效才估算 60 秒。零或过去日期不是缺失，同一账号和模型仍保留 5 秒的本地最短冷却。
- **额度耗尽拒单统一转「账号级 429 + retry-after」换号**（2026-12-06，对齐 magpie 各渠道「A refusal that says the credits or quota ran out goes on as a 429」的口径；此前 402/400 形态的额度拒单不换号，坏号一直挡在队首）：
   - **MiniMax Code**：402/403/429 只有错误信息明确表示额度耗尽时才转为带内部标记的账号级 429；冷却使用 `Retry-After`，缺失时到 UTC+8 次日 0 点。普通频控按 2026-12-24 共享重试设计只冷却当前账号×模型并换号；模型级 1008 拒单也只冷却当前账号×模型，绝不锁整个账号。「权限不足」「上下文上限」和「查询余额失败」都不是额度耗尽。回归 `test/minimax-code-native.test.mjs`。
  - **千问办公**：额度码（110–119/122）→ 429 + `retry-after` 到 UTC+8 次日 0 点、内部弱引用标记判账号级；其余 429 是频控，provider 级。无错误码但正文明确说积分/额度/点数用尽的拒单同样账号级（有未知码不按文案猜）。**流内拒单**（2026-12-13 修真实缺陷）：点数不够时上游可能以 HTTP 200 的流内错误信封/错误事件收尾、不带额度码，旧实现判成「流式请求错误」，账号不冷却也不换号，坏号一直报错。现在流规范化（`qwenwork-stream.js`）把额度码/额度文案的拒绝事件识别为账号级拒单，经 `onQuotaRefusal` 报告装配层（`managed-llm.js`）：**尚未向宿主投递任何字节**时冷却该账号并立即换号重放（返回已规范化的替代流原样透传）；已投递、预算耗尽或池耗尽只冷却到每日重置、按拒单帧收尾，绝不重放已开始的流。正文 delta 里出现「积分不足」字样不是拒单证据。回归 `test/qwenwork-channel.test.mjs` + `test/qwenwork-stream.test.mjs`。
  - **WorkBuddy**：14018 / `credits exhausted` / `额度已用尽`（整码匹配，140185 不算；vendor 只加提示、状态码多为 400）纳入既有 429 换号循环；无重置文案不猜冷却时刻。5xx/网络/401/403 也冷却当前账号并换号；每次换号都重新按当前余额快照与限流记账排序剩余候选。回归 `test/workbuddy.test.mjs`。
  - **共享重试兜底**（2026-12-24）：`lib/managed-retry.js` 在未收到响应/未产出且可重放时，对网络抛错/超时（60s）、5xx（60s，`retryServerErrors:false` 可关）、401/403（5 分钟，`retryAuthErrors:false` 可关）、402 与 400/403 中明确额度文案（到 UTC+8 次日 0 点，`retryQuotaText:false` 可关）冷却当前账号并换号；provider 级 429 只冷却当前账号×模型并换号（`retryProviderRateLimit:false` 保留旧 provider 冷却）；`retryRateLimited:false` 只禁止额度/限流换号。取消、不可重放 body、本地/最终拒绝不重试。QuWork 流内错误与 CodeArts 流内错误在未产出前换号，已产出后绝不重放。停用渠道 Loomy 用上述开关保留既有离线研究契约。回归 `test/managed-retry.test.mjs`。
  - 账号池渠道（Raccoon/Qoder/TRAE）本就把 `QUOTA_EXCEEDED` 记到 UTC+8 日界并换号，不在此列。CodeArts 暂无已核实的额度拒单码，不凭猜测添加。
- **低余额自动换号**：全局 `lowBalanceRotation` 默认开，作用于首发和可安全重放的低余额失败兜底。先按启停、目录、模型权益、冷却过滤，再在已有顺序上避开已知低号。`lib/low-balance.js` 只读取 `lib/quota-evidence.js` 验证的最近 10 分钟快照与账号行；缺值、失败或保留的旧读数不算余额。预选不写冷却，单号或全低时仍可用。阈值是 **不足 50 积分**，正好 50 不避让。
  - **口径按模型**：WorkBuddy 仅对确认按正倍率收费且无免费档的模型使用适用的总积分与独立预付积分，排除合成窗口、重复分项和比例。CodeArts 普通计费看积分，免费日权益只看当日 Token 是否见底，不向教育权益套用积分。MiniMax 看当前型号适用的套餐窗口，不拿辅助积分或剩余百分比和 50 比较。千问办公不因零倍率模型的余额切号。QuWork 多号可预选；普通 429 只冷却当前账号×模型并换号，402 与明确额度文案转账号级额度冷却，401/403 刷新失败后换号。
  - **失败边界**：低余额不是推翻明确拒绝的理由。HTTP 和流内拒单共用已尝试账号集合，同一原因不重新领次数；千问办公的额度预算含首发共三次，未分类低余额失败单独限次。凭据、政策、普通频控按各自范围处理；取消、一次性请求体和已向下游投递的流不重放。关闭开关不影响正常额度冷却、连续失败保护或签到核实。回归 `test/low-balance-rotation.test.mjs`、`test/qwenwork-channel.test.mjs`、`test/workbuddy.test.mjs`。
- CodeArts 末帧可能同时带 `delta` 与完整 `message`。正文和思考按 choice 分别对照已输出的前缀，只补能确认的后缀；相同、落后或冲突的快照不覆盖已有输出。[离线回归](../test/codearts-native-stream.test.mjs)。
- CodeArts 推理使用 `/api/v2/chat/completions`。`openpangu-2.0-flash` 在旧 v1 路径出现无正文的结束帧；同账号的 v2 请求返回标准 OpenAI 正文和用量帧。旧版累计 `text`、顶层 `delta.content` 和完整 `choices[].message` 仍转为增量，去除重复快照；已返回工具调用时将 `stop`、`other` 或仅有 `[DONE]` 的收尾归一为 `tool_calls`。裸断流不补成功终止，业务错误返回固定摘要。
- CodeArts 的并发限制按账号计算。同一插件实例每个账号最多同时发送 3 条推理请求；第 4 条起在本地排队，最多等候 8 条，等待者可取消；其他账号不受影响。单条流持有名额达到 15 分钟时会中止该流，同时释放名额与会话心跳。明确的 HTTP 400 `TM.00001041` 会转为 429 交给现有选号逻辑；5xx、网络/超时与 401/403 刷新失败在未产出时换号；已经进入 200 响应流的错误在未产出任何正文/工具字节前可换号重放，已产出后不换号。
- CodeArts 的工具名超过 64 字符时，在签名前将工具声明、指定调用和历史消息改用同一短名。还原映射只在本次请求内有效，回复中的工具调用交回宿主时使用原名；其他渠道不做这项转换。
- CodeArts 可调思考档来自 `/v1/model/thinking-variants`，不从模型名或 `think_level` 推断。盘古 2.0 Flash 和 2.1 Pro 未提供档位，GLM-5.3 Flash 与 DeepSeek-V4.1-Flash-1017 提供 `low/high/max`。已选档位只传 `reasoning_effort`；未选档位且模型可思考时注入 `thinking:{type:'enabled'}`；选 `off` 时删除 `reasoning_effort` 并发 `thinking:{type:'disabled'}`（`none` 仍会思考）。上游 400 拒绝注入字段时去掉 `thinking` 重试一次。大陆网关拒绝任何非空 `stop`，出站一律省略。
- CodeArts 推理和心跳使用同一个 `user-session-id`，同一账号、同一会话的并行流共用心跳；最后一条流完成或取消后发 `idle`。释放使用独立超时，不受已取消的回复流信号影响。

## 3. 自动化开关与 Host/Client 解耦

- 宿主持久化 `<stateDir>/automation.json`（`lib/automation-settings.js`），管理全局与分渠道的 `autoCheckin`（默认开）、`autoClaimRewards`（默认开）、`autoCompleteTasks`（默认关）。
- `lib/daily-checkin.js` 与 `lib/auto-tasks.js` 实时读取有效开关；设置页渠道分区按渠道实际支持的能力渲染可交互开关与立即执行入口。
- 客户端状态机拆分为 `src/client/store/{pending,cache,sync,index}.js`：Host 统一负责采集/缓存/调度，Client 经增量游标消费快照，写操作按域使用局部非阻塞 `pending` 锁。

## 4. Loomy（研究归档）

**2026-12-12 停止支持。** Loomy 的风控和检测严格，插件已移除登录、模型、额度、签到和路由检测入口。以下仅保留历史研究的步骤与结论。

1. 对照旧版与 2.0 客户端，分别检查登录、模型目录和任务执行。版本之间的会话与模型能力存在差异，登录成功不能证明模型权限可用。
2. 比较同一账号的积分余额、领取状态与用量记录。不同来源的余额可能包含同一笔积分，不能相加。余额增加也不足以证明当天领取成功。
3. 将模型选择与对应的消费记录交叉核对。部分样本出现实际模型降级、积分领取受限，另有记录延迟的情况。缺少对应记录时结论为未核实。
4. 复核不同阶段的反馈。部分限制曾短暂恢复，也有持续降级和失去每日领取资格的情况。历史样本无法预测其他账号的风险，项目不再提供该渠道。

## 5. 千问办公协议要点

- **数据偏好**。仅由用户在本插件内按账号勾选。账号索引中的 `dataPolicyAgreed` 默认关闭，勾选或撤回通过 `managed.updateAccount` 单独保存。目录和推理只在已勾选时发 `agree`，否则发 `disagree`。凭据与登录、续期响应都不能改写选择。出站复核防止旧请求沿用已撤回的同意。目录被明确拒绝时 `policyBlocked` 只记录受影响的账号 ID。推理和流式拒绝使用本地文案，见[同意选项与失败提示](AGENT-PROVIDER-PROTOCOL-AUDIT.md#千问办公的同意选项与失败提示)。
- **登录**：与 Qoder 同族的设备码流程，但 `machine_id` 必填、`redirect_uri` 为 `qwenwork-cn://`。轮询响应不带昵称/身份类型，登录后用 `account-context` 补齐 uid、名称与套餐。续期只发 `refresh_token`（不带身份头、不带 `machine_id`）。
- **版本**：个人版钱包、账号的现有实现取样于桌面 2.1.0-26111906，并非对当前安装版本的探测。当前国内桌面、内置办公工具和企业开放平台分别维护；见[发行依据与边界](AGENT-PROVIDER-PROTOCOL-AUDIT.md#国内客户端发行与接入版本)。
- **推理**：请求体由纯 JS 的 `lib/managed-providers/qwenwork-request.js` 生成（2026-12 复现原 WASM 行为：body 只是 base64 三段倒序编码，不是加密），身份参数为 `Cosy-ClientType: 6`、`business.product: qoder_work`、`session_type: qoder_work`、`Cosy-Version: 1.1.32`。`business` 必须带 `product/version/type/stage`，`parameters.context_length` 恒发，`tools` 恒发空数组（无工具时）。响应是 `data:{"headers":…,"body":"<OpenAI chunk JSON>","statusCodeValue":200}` 嵌套信封。
- **额度**：先核实本次账号上下文为同一账号且明确为个人；商务、企业、未知或身份信息矛盾时不查个人钱包。上下文只给 `remaining` 时不推导使用率；钱包分项单独被拒（403）时，保留登录与已读总额，不把未读到的分项当作零。
- **目录**：各账号独立解析 `qwork`，合并显示；选号和出站同时核对该账号的模型 ID、上下文、输出、视觉和思考档位等规格，不向无该模型或规格不符的高余额号试发。空 `qwork` 是有效目录；其他桶或错误载荷不构造模型。明确的政策拒绝撤去相应目录证据，不能借其他账号授权。
- **思考档位（2026-12-08 活体探针后修正）**：桌面 `chat-modes` 的 `thinking_policy.levels` 每个 level（**含 `auto`**）都带自己的 wire effort；把全部声明值发布为可选档位（DSH 规范名），默认 = `default_level` 的声明值，不再只取 low/high 经 controls/automatic 间接映射（旧实现丢掉 auto 对应的中档，且默认省略 effort）。探针实证：`low/medium/high/xhigh/max` 与 `none+enable_thinking=false` 在旧推理入口均被接受；省略 effort 时上游自行兜底（≈auto），但那不是声明。上下文档位与默认取 `context_config` 的 `token_count` / `is_default`（上游标签如 `20k`/`50K` 是笔误，不采信）；出站 `context_length` / `max_input_tokens` 跟随 DSH 所选档。回归 `test/qwenwork-data.test.mjs` + `test/qwenwork-channel.test.mjs`。

## 6. MiniMax Code（国内版）

`minimax-code` 使用国内 MiniMax Code 账号，不要求开放平台按量 API Key。[登录、启用与选模步骤](credentials.md#minimax-code国内版)。登录和签到都不会启用推理；已有签到账号升级后也需显式打开「模型提供方」。

**鉴权**（对齐官方 `mcode` 0.8.2 的 OAuth 核心）：`POST https://account.minimax.cn/oauth2/device/code`（`client_id=mcode-public`、`scope=agent.default`、`audience=agent-backend`、PKCE S256）→ 轮询 `POST /oauth2/token`（`grant_type=urn:ietf:params:oauth:grant-type:device_code`）。续期 `grant_type=refresh_token`，响应缺 `refresh_token` 时沿用旧值；同一账号并发续期只发一次。账号标识取 JWT 的 `sub` / `account_id` 哈希（缺席时用该次登录的 `loginEpoch` 哈希）。业务接口要的 `realUserID` 读 `agent.minimaxi.com/v1/api/user/info`（官方 `yy` / `x-signature` 签名）。

**传输**（对齐官方托管路由 `managed_token_plan`）：宿主 pi-ai 的 Anthropic Messages 直接请求 `https://agent.minimax.cn/mavis/api/v1/llm/v1/messages`。头部按官方：`x-api-key: sk-xxx` 占位 + `Authorization: Bearer <access token>`、`User-Agent: MiniMaxAgent`、`X-Mavis-Session-Id` / `X-Mavis-Agent-Id: main` / `X-Mavis-Timezone-Offset` / `X-Mavis-Turn-Id` / `X-Mavis-Turn-Phase`（首调 `initial`、工具续调 `iteration`、压缩 `compaction`，同一用户轮次共用轮次 ID）。目录里 `thinking_config.mode = forced_on` 的模型按官方 `FOc` 删掉 `thinking`；用户选了思考深度（目录 `effort_options`：低 / 中 / 高 / 极高 / 最大）时只发 `output_config.effort`，选「默认」（目录 `default_effort: default`）则不发 effort、由服务端决定。其它思考模式未核对出站形态，不发布。401 时强制续期重放一次，仍 401 判登录失效。不改用其他型号或按量 Key。上下文档位只影响 DSH 侧的上下文预算；官方请求体里未见档位字段。**地址校验容忍 pi-ai 的 `?beta=true`**：pi-ai 恒走 Anthropic SDK 的 `client.beta.messages.create`，即使没有 beta 特性 SDK 也会附加该 query（2026-12-06 实测，带不带工具同样）；传输层按 origin + pathname 校验、只容忍这一个已知 query，**出站仍用裸官方端点**（官方 mcode 不带该参数，不把 SDK 附加 query 转发上游）。其它 path / query / host 一律拒绝。回归 `test/minimax-code-native.test.mjs`。

**额度**（对照官方 `/status`、`/usage`）：`POST https://agent.minimax.cn/matrix/api/v1/user/get_user_extra_info` 取个人工作区（`workspace_type: 0`）的会员摘要——`has_token_plan`、`op_group_id`、积分 `op_credit_summary.total_remaining_amount`（或 `opcredit_balance`）；再以 `workspace_id` 调 `get_membership_info` 补档位 `token_plan_tier` 与到期 `token_plan_expires_at`。有套餐时 `GET https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains?business=Agent`（`X-Group-Id`）取 `model_remains` 中 `general` 行的 5 小时与周窗口（`current_*_remaining_percent`，缺席时按 `usage_count / total_count`；状态 3 为不限量）。任一步失败只报读取失败，不把缺席值当成 0。

**签到**（官方 `/checkin` 的 HTTP 等价）：`GET https://agent.minimaxi.com/minimax-cloud/api/v1/signin/status` 读七日面板，今日已领返回「已签到」，有可领日才 `POST /minimax-cloud/api/v1/signin/claim`。请求带官方 `sYe` 的查询参数与签名。只认 `claim_result` 回执；提交后结果不明记「签到待确认」，不重放。「查询状态」只读面板。

| DSH 模型 ID | 默认上下文 | 可选长上下文 | 赠送积分（含签到） | M Plan：Go / Explore / Build | M Plan：Scale |
|---|---:|---:|---|---|---|
| `MiniMax-M3.1-Flash` | 512,000 | 1,000,000 | 可用 | 5 小时额度和周额度 | 仅周额度 |
| `MiniMax-M4` | 400,000 | 1,000,000 | 不可用 | 仅周额度 | 仅周额度 |
| `DeepSeek-Flash` | 400,000 | 1,000,000 | 不可用 | 仅周额度 | 仅周额度 |

- **上下文与输出是运行选项**：[国内正式目录](https://agent.minimax.cn/mavis/api/v1/models?region=cn&buildEnv=prod)用 `limit.context` 给出默认上下文、`limit.output` 给出输出上限，`context_window_options` 列出可选上下文。参数区统一提供上下文、输出上限与思考深度；图片与协议兼容字段不开放。各型号的 1M 档均标 `higher_usage`，界面显示「用量较高」，未给出精确倍率。只采用上游声明的档位，不补任意长度，也不把 1M 另列为模型。目录里还有 `MiniMax-M3`，不在本插件发布范围。
- **DeepSeek-Flash（2026-12-13 接入）**：即官方 M Plan 文档里的 **DeepSeek V4.1 Flash**。真拉目录行与 M4 形状完全一致（`forced_on` + `effort_options` 低/中/高/极高/最大 + `default_effort: default` + `variants.thinking.type: adaptive`，输入含图片），走同一条已核对的托管路由与出站形态（删 `thinking`、effort 进 `output_config`）。上游 `whitelist` 暂缺该 id，但 `models` 映射与 `model_order` 均已列出——whitelist 只约束 MiniMax 自家型号，第三方型号以 `models` 显式条目为准（`enabled: false` 仍撤回）。官方 [M Plan 概览](https://platform.minimax.cn/docs/m-plan/intro)确认四个档位都可用该模型。
- **积分来源与范围**（2026-12-23 复核）：[国内网页版](https://agent.minimax.cn/)的 `free_credit_excluded_models` 和 `free_credit_excluded_models_signin` 均列出「M4、DeepSeek Flash、H3、H3 Image 模型」。`usage_credit_tooltip` 明示「积分 = 付费积分 + 免费积分（如签到奖励），语言模型M4、DeepSeek Flash、图片和视频生成仅消耗付费积分。」因此 `free_remaining_amount` 是赠送余额（含签到），在本插件只匹配 M3.1-Flash；`purchased_remaining_amount` 是三款型号均支持的已购包。不能把全部赠分标为签到，也不能把签到分再加一次。
- **M Plan 订阅额度**：[国内套餐规则](https://platform.minimax.cn/docs/m-plan/usage-rules.md)按档位和模型规定上表的时间窗口；双窗口分别刷新。[积分包说明](https://platform.minimax.cn/docs/m-plan/faq.md)明确已购包支持语言模型，可单独使用或在套餐用尽后接续；自动扣除由用户设置控制。
- **如何读面板**：跟随当前型号只列适用窗口与积分分项；账号视图显示总额和分项，旧数据只有总额时不反推分项。Build 的 5 小时已用尽、周剩 80% 时，M4 / DeepSeek-Flash 仍显示周剩 80%。Go、Web 和额度推送只消费同一份宿主数据，不单独查询 MiniMax。

**实测范围（2026-12-04）**：请求形态逐项对照官方 `@minimax-ai/code@0.8.2` 发布包源码（`chunk-KFDJUZHD` OAuth 核心、`chunk-NKM4MNXZ` 模型解析与签到、`chunk-ZD3UUY6A` 账号身份）并由离线测试锁定（`test/minimax-code-native.test.mjs`）。本次改动未用真实账号重新联调登录、推理与签到。积分总额取 `agent.minimaxi.com/minimax-cloud/api/v1/credit/details?page_size=100` 各未过期包 `remaining_amount` 之和（接口不在官方 `mcode` 0.8.8 包内，依据 `dsh-providers-hub` 的实测记录）；读取失败或列表被截断时沿用会员摘要。0.10.17 把业务请求的 `desktop_version` 更新为 0.8.8 并带 `timezone_id`，只对照 0.8.8 发布包核对了签到路径与该字段名，其余形态仍以 0.8.2 的审查为准。

## 7. QuWork

`quwork` 是 Unified Router 原生实现的非官方实验性渠道，面向独立 DSH。无需安装 QuWork 桌面端或其他社区插件。平台对第三方调用的许可尚未确认，真实账号的登录、推理、订阅扣费和额外上报要求均待核实。见[接入审查](AGENT-PROVIDER-PROTOCOL-AUDIT.md#quwork-实验性接入)。

- **登录。** 两条路，都从 [QuWork Chat 登录页](https://quwork.cn/chat/login)取短信（首页注册弹窗属网页版，验证码不适用；`platform.quwork.cn` 为 Chat 账号服务，旧凭据仍留在 `llm.rrzu.com`）。① **转接登录**（`quwork-login.js`，默认入口）——用 `lib/relay-page.js` 起本机转接页（`http://127.0.0.1:<port>`，`GET /` 页面、`GET /frame` 拉帧、`POST /input` 转发到 CDP），系统浏览器全屏打开后由用户本人完成滑块、短信或微信登录；启动前向当前宿主的转接管理器预留会话，设置页凭渠道和随机代次镜像同一画面、获取本机入口或发送输入。小浣熊转接进行中会明确拒绝冲突，不能接管或恢复旧画面。插件只用 `Network.responseReceived` + `getResponseBody` 观察 Chat 的 `client/login` 与微信 `share/exchange` 回执，**不代发验证码、不接触滑块、不自动解题**；人机验证与登录同源，规避「滑块通过但服务端验签拒绝」和跨端验证码限制。② **短信登录**（`loginWithSmsCode`）——按[登录与启用步骤](../README.md#quwork-登录与启用)由本人在 Chat 登录页申请短信，回到 UR 核对、主动同意后再提交；跨端验证仍待真机确认。两条路共用同一判据：未获独立模型权限时明确提示失败，校验失败不自动重试。凭据按账号交给宿主保存。
- **目录。** 每个账号只发布该账号有权使用、产品配置仍启用的模型。先取账号目录提供的上下文、输出和图片能力，缺项才从同型号的产品配置补齐。明确空目录撤回旧记录，读取失败保留上次成功记录。没有离线猜测表。**输出规格缺席不是错误**（2026-12-31 v17 复核：`mentor-v1.0-max` 只有 `contextWindow`、无 `maxTokens`，账号 `/models` 只回 id 时同样缺席）：由渠道「默认输出上限」按上下文收口补缺（设计规范 §3.3），不使整份目录失败；只有「给了但不合法」或超过上下文才拒绝。
- **推理。** 模型提供方默认关闭。用户开启后通过 `unified-router-quwork` 发布模型，避免与其他插件重名。按模型和规格筛选账号，发送前复核当前账号和开关。保留 DSH 的系统指令和工具。普通 429（只冷却当前账号×模型）、真实 5xx、网络/超时、402 与明确额度文案、401/403 刷新失败在尚未输出且可重放时按账号冷却并换号；本地拒绝、目标异常、非 SSE 回复与已产出后的流内错误不换号。流内未产出错误（SSE error / 提前中断）同样可换号，已产出后绝不重放。
- **模型设置。** 公开配置第 17 版（2026-12-31）中，`deepseek-flash` 和 `deepseek-v4-pro` 支持 `off`、`low`、`high`、`max`，默认 `high`。只在配置与已核实的协议一致时使用这些档位。积分提示按产品配置显示，不据此推算账号的扣费倍率。
- **徽标。** 公开配置第 17 版（2026-12-31）新增 `最新·7折` / `轻任务首选` / `限时特惠` / `限时6折` 四个徽标（原有 `积分消耗高` / `旗舰特惠` / `7折特惠` / `9折特惠`）。徽标→色调映射的共享白名单 `PRODUCT_RATE_NOTICES` 在 `lib/channel-contract.js`，已收录全部八个标签；本渠道解析回归锁定这四个新徽标的期望映射。
- **积分。** 总额取账号当前读数。永久、限时和订阅分项可能重叠，不能相加推算总额。明确的零余额照实显示，缺失数值保持未知。仅在有依据时展示套餐名和到期日。
- **签到。** 自动化开关与模型开关独立。先查状态，只有明确可领才提交。需要微信确认时由用户前往官网完成。只认已领状态或发放回执，未确认的提交保留待确认状态，后续核实只查状态，不靠余额变化判成功。
