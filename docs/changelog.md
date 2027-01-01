# 更新记录

> 按版本倒序排列。0.3.0 是首个公开版本，此前的内部迭代编号已合并进 0.3.0，不再逐版本罗列。

## 0.13.1（2027-01-02）

- **统一模型参数控件**：目录输出上限、默认输出预算与当前有效覆盖分离，256K 能力不再被默认 128K 预算裁掉；公开快照重复投影保持目录上限，未知能力不再被默认预算冒充。通用上下文档位统一为 `256K / 512K / 1M`，兼容旧 500K 覆盖，400K 摘要不再误显示为 384K。
- **MiniMax Code 参数区**：按目录恢复上下文、输出上限与思考深度控制；1M 显示「用量较高」，设置页与输入栏均可看见。精确档位显式回切默认，清除覆盖与整行恢复使用后端接受的参数形态；上游撤回 1M 时保留旧覆盖并标记不可用，不静默切回默认档。
- **跨渠道保存与撤档保护**：共用 Pack 后端的档位与自定义数值保存保留其它覆盖；QwenWork 等自管渠道撤回上下文档位时不再丢失输出与思考参数；商汤公开行补回真实目录输出上限。
- **审查与回归**：Astra 独立只读复审并修复其发现的输入栏提示 CSS 隐藏、Pack 自定义输出丢字段、MiniMax 撤档与快照幂等问题；全量测试 **2285/2285** 通过，构建、残留、再分发、三份入口语法与实际发布包校验通过。本轮未使用真实账号推理或验证上游计费。

## 0.13.0（2027-01-02）

- **全渠道时效性核查**：按官方公开文档、结构化目录与安装包逐项核查已注册渠道，修复 QuWork v17 目录缺字段、Agnes 3.1、云知声图片/思考能力、千帆当前 Token Plan 清单、百炼新文本/图像模型、StepFun 思考档位、蚂蚁参考倍率与媒体过滤、天翼思考方言等过时实现。
- **账号池与客户端身份**：Raccoon ACP 版本更新为 1.4.0 并按官方积分规则停止伪造每日积分到期时间；Qoder 中国版移除已下线的 `kmodel`、COSY 身份更新为 CLI 1.2.9；TRAE 更新为 3.4.46 / 2.3.127174；WorkBuddy 更新为 5.13.2 / 2.185.0，并修复明确空目录发布空模型面的问题。
- **共享目录与发行检查**：从当前宿主 pi-ai 数据重新生成模型规格索引；QuWork v17 新徽标纳入统一展示；`check:client-releases` 更新七个官方来源基线，TRAE 改用官方版本接口而非滞后的更新日志页。
- **运行时影响**：TRAE 旧 3.4.32 DeviceInfo 会按既有精确版本判定提示「需重新授权」。本轮未使用真实账号登录、推理、签到或生成媒体；控制台额度、新客户端协议与部分上游目录仍只完成公开资料或离线回归验证。
- **回归**：全量测试 **2270/2270** 通过；构建、`check:generated`、`check:residue`、`check:redistribution`、三份入口语法检查、`check:client-releases` 与发布包校验通过。

## 0.12.0（2027-01-02）

- **Step Plan 官方 MCP 网页抓取（`web_fetch`）**：新增 `unified-router-stepfun-fetch`，接入官方 StepSearch MCP Server（`POST https://api.stepfun.com/step_plan/v1/mcp/web_search/mcp`，Bearer 复用 Step Plan Key），通过标准 Streamable HTTP MCP 完成 `initialize` → `notifications/initialized` → `tools/list` 参数发现 → `tools/call`，兼容 SSE 有状态与 JSON 无状态响应、公网最终地址复核、有界读取及取消/超时分类；`stepfun-api`（按量）保持仅搜索。同时完成全渠道 `web_fetch` 公开资料核实并更新 [WEB-CAPABILITIES.md](WEB-CAPABILITIES.md)。
- **网页提供方选择器动态同步**：`createWebProviderInstaller` 支持按条件动态挂载/卸载与并发 `sync()` 合并（含 `detach()` 防竞态）。仅「对应渠道开关已开启且本地已配置有效凭据/可用已登录账号」的提供方注册进 `ctx.web` 并出现在宿主及扩展页选择器中；关闭开关、移除 Key 或变更账号状态后立即卸载并拒绝 `extensions.setWebProvider` 选中。扩展页区分「未开启 / 未配置 / 已注册」，已选的历史 UR 提供方失活时保留禁用回退项；显式测试仍允许对已开启缺凭据的渠道返回缺 Key 诊断。
- **架构模块化重构与构建守卫**：拆出宿主共享层（`lib/profile-paths.js`、`lib/host-io.js`、`lib/public-projection.js`、`lib/channel-managers.js`、`lib/media-host.js`、`lib/rpc-http.js`、`lib/pi-ai-adapter.js`、`lib/media-providers/image-specs.js`）、按渠道拆分 `lib/apikey-providers/`，客户端拆出 `src/client/{format,quota-model,checkin-model}.js`（56 个模块），`scripts/build.mjs` 增加顶层重复声明检测。
- **业务流、安全与客户端体验修复**：加固 `safeInputNotice` 公开错误白名单、WorkBuddy 路由发布失败回滚与多轮审计回归修复，新增 `test/audit-2027-01-regressions.test.mjs` 与 `test/audit-2027-01-round2.test.mjs`。
- **回归**：全量测试 **2234/2234** 通过，`check:generated`、`check:residue`、`check:redistribution`、三份入口语法检查与实际 tarball 校验通过。

## 0.11.4（2027-01-02）

- **修复「查询状态显示可领未领，但无法手动签到」**：手动签到遇到 `pending` 记录且渠道支持只读核实时，先复用查询逻辑核实一次；只有确认「可领未领」才以新 `attemptId` 原子替换 pending 预留并真正提交，核实为已领、未达成、失败或待结算时只如实应答不提交。自动签到路径仍对 pending 绝不重放；无只读核实能力的渠道保持锁定。
- **并发与状态**：pending 替换在锁内核对 `attemptId`，两个实例同时手动重试只提交一次；`checkin.status()` 将可核实的 pending 标记为可重试，界面显示可点的「重试签到」，不可核实或已拒绝的 pending 仍禁用并保留原因。
- **回归**：补充 pending 核实后重试、已领补票、核实失败不重放、无 verify 锁定、旧账本无 attemptId、跨实例并发只提交一次等用例；全量测试 **2200/2200** 通过，`check:generated`、`check:residue`、`check:redistribution`、三份入口语法检查与实际 tarball 校验通过。

## 0.11.3（2027-01-02）

- **网页错误类型接入宿主**：网页提供方安装到 `ctx.web` 时按需加载宿主 `@deepseek-ai/dsh-llm`，将 `WebError` 桥接为宿主 `HarnessError` 子类，保留 `name='WebError'`、错误码与 cause；兼容冻结对象、类实例与跨 installer 复用，宿主错误包不可用时回退原错误。
- **搜索截断标记准确化**：StepFun、千帆、WorkBuddy、Qoder、Raccoon 统一透传 `truncated`，只有因 `maxResults` 丢弃额外唯一来源时才为 `true`；URL 统一 trim，空白 URL 不计数，确认截断后立即停止扫描。
- **取消与超时分类统一**：等待响应头与读取响应体阶段，父信号取消归为 `WEB_ABORTED`，内部超时归为 `WEB_TIMEOUT`；Qoder 发包前关闸返回 `WEB_DISABLED` 而不再被包装成网络错误；Raccoon `initialize` 响应损坏时安全失败，同时保留通知请求合法的 202 空包。
- **文档同步**：补充云知声 ASR 参数与附件行为、网页提供方闸门/取消/截断/错误桥接说明、决策选项与 usage 校验说明。
- **回归**：全量测试 **2191/2191** 通过，`check:generated`、`check:residue`、`check:redistribution`、三份入口语法检查与实际 tarball 校验通过。

## 0.11.2（2027-01-02）

- **修复 0.11.0 / 0.11.1 新功能不可用**：按 Cordis 真实 `ctx.inject` 语义从子作用域取 `scope.web` 注册网页提供方，卸载时释放 fiber；关闭的提供方不再参与宿主自动选择；切换默认提供方或网页开关后主动触发 `web/providers-changed`，老会话里的 `web_search` / `web_fetch` 即时刷新。
- **网页搜索与抓取加固**：StepFun、千帆、WorkBuddy、Qoder、Raccoon 在异步解析 Key、选号、续期和真正发包前复核开关与取消；Qoder / Raccoon 跳过不完整凭据账号，校验 MCP 初始化、`result.isError` 与非 JSON 末包；Qoder 优先最终地址、空 `html` 回退 `rawHtml`、非 2xx 空正文按结果保留；千帆补 `statusCode`、`body.kind`、`truncated` 与 URL 归一；响应体读取阶段的取消与超时分别归类；Raccoon 内层响应严格校验，协议损坏不再误报成功。
- **工具收敛为每功能一个工具**：云知声 TTS / ASR 并入统一 `audio_generate` / `audio_transcribe`（模型 `unisound/u2-tts`、`unisound/u2-asr`），其余能力改为 `voice_list`、`voice_clone`、`document_parse`、`image_extract` 并带 `provider` 调用参数；音频工具统一 720 秒总预算，ASR 补 `format`、`enable_auto_lang`、`speaker_num`、`context`、`sample_rate`；TTS 附件失败保留已保存路径；桥接优先使用执行期附件服务；ASR `file_url` 只接受公网 HTTPS。
- **结构化决策加固**：凭据解析后复核渠道开关；校验题名、题型、主值与对象选项；`usage` 只保留数值字段；模型覆盖按渠道白名单校验，设置页支持「恢复默认」。
- **扩展页与诊断**：测试动作改为非阻塞锁；全局 / 渠道保存及并行失败互斥清理提示；未加载的网页提供方选项保留；套餐与按量提供方标题可区分；媒体诊断补齐 `u2-tts` / `u2-asr`。
- **回归**：Astra 多轮独立只读复审与真实 Cordis / 宿主 WebRuntime 探针；全量测试 **2162/2162** 通过，`check:generated`、`check:residue`、`check:redistribution`、三份入口语法检查与实际 tarball 校验通过。

## 0.11.1（2026-12-30）

- **设置页结构修正**：Unified Router 只保留一个设置入口；「扩展功能」改为同一设置页内的顶层 Tab，与「渠道」切换，内部保留「工具 / 自动化 / 路由 / 数据」四个 Tab。扩展功能复用主设置存储与快照轮询，不再注册独立 `settings.section` 或创建独立 store。
- **Tab 可访问性与恢复反馈**：顶层、渠道分区与扩展分区均保留隐藏面板占位，消除未激活 Tab 的悬空 `aria-controls`；补齐方向键导航、窄屏换行、扩展页「返回渠道」和全局提示关闭。旧配置读取失败时显示「显示上次结果」并可重试；重试会等待在途快照后真正重发，快照成功但游标未变化时也会清除旧的传输失败状态。
- **交叉核验**：Step 5 与 Grok 4.7 两轮独立只读复审；修复复审发现的 ARIA 占位、在途重试竞态与失败状态恢复问题。全量测试 **2098/2098** 通过，`check:generated`、`check:residue`、`check:redistribution` 与实际 tarball 打包校验通过。

## 0.11.0（2026-12-29）

- **渠道网页搜索与抓取（`ctx.web`）**：将 Raccoon、Qoder 中国版、WorkBuddy、Step Plan、StepFun API（按量）、千帆 Token Plan、千帆 API（按量）的搜索/抓取能力注册到公共 `ctx.web`（文档见 [WEB-CAPABILITIES.md](WEB-CAPABILITIES.md)）。公网地址校验、流式正文限长、重定向拒绝与安全错误归一化收敛至 `lib/web-provider-utils.js` 与 `lib/web-providers/`；打开页面与读取快照不出网，显式测试才发起请求。本次经离线协议桩与构建回归验证，未用真实账号发起付费调用。
- **SystemOne 结构化决策（`decision`）**：新增唯一 `decision` 工具（不混入聊天模型目录），复用 Agnes、阿里云百炼、蚂蚁数科现有 Key（文档见 [DECISION-CAPABILITIES.md](DECISION-CAPABILITIES.md)）。支持按渠道开关覆盖、模型覆盖与显式测试，内联展示答案 JSON、耗时与 Token 用量。
- **独立「扩展功能」设置页**：新增工具 / 自动化 / 路由 / 数据四个分区（`src/client/extensions.js`），与 DSH 官方网页设置共用默认搜索/抓取提供方；测试动作按渠道与能力细粒度加锁，修复徽标元组渲染、双层 `.eac-panel-body`、样式/事件清理与窄屏交互。
- **前后端解耦与中间消费层重构**：
  - 修复 `lib/extensions-host.js` `mountedWebProviders()` 键名失配（`channelId` → `provider`）导致生产快照中 `webProviders` 被整组滤空的阻断缺陷；冷启动 `automationKey.restore` 同步对齐 `decisionProviders` 与实时配置。
  - 新增 `KIND_RESOURCES`（`lib/channel-specs.js`）并在 `lib/channel-contract.js` 收敛 `automation.status` 扩展字段（`webProviders` / `decisionProviders` / `webProviderOptions` / `webSelection`）与 `DECISION_MODEL_ID_PATTERN`，宿主与客户端共用单源。
  - `lib/settings-snapshots.js` 为单资源 `read(key, cursor)` 增加 per-key 修订游标（不传 `cursor` 保持向后兼容），其他渠道采集不惊动单资源订阅者。
  - 扩展页拆出独立 `createExtensionsStore`（`src/client/store/extensions.js`），仅消费 `automation/automation.status`、不触碰 19 渠道缓存；与 `createRouterStore` 共用 `createExtensionsActions` 与 `validateExtensionsRpc`。
  - `QuotaPill`（`src/client/store/quota.js`）接入按资源增量游标；`ContextTierPill`（`src/client/context-pill.js`）直接按 `KIND_RESOURCES` 分派，`model.params` 优先走 `snapshot: true`（仅 `snapshot.at === null` 回落实时读取），standalone 快照路径补齐 `contextQuickWrite: true`；四个客户端入口统一复用 `createRouterTransport(ctx)`。
- **全面安全、计费边界、UI/UX 与工程治理修复（2026-12-27 审查）**：汇总见 [2026-12-27-comprehensive-review.md](reviews/2026-12-27-comprehensive-review.md)，包括 `workbuddy.models` 实时读门禁与 `raceAbort` 监听器清理、Qoder 空池之外禁止回退默认凭据、API Key 响应正文流式限长、媒体失败卡仅 `retryable:true` 显示重试、已收到产物取消不丢弃、视频并发重入防重发、统一 `lib/login-url.js`、`build.mjs --check` 产物漂移校验及 Release 工作流 `check:residue` 闸门。
- **回归**：`npm test` **2097/2097** 通过，`check:generated`、`check:residue`、`check:redistribution`、三份入口语法检查与实际 tarball 打包校验（含 21 份随包许可材料）通过。

## 0.10.20（2026-12-27）

- **TRAE 只保留账号签到，模型提供方停止注册**。原因：上游收紧了风控和验证步骤，本插件无法在合法的情况下同步官方客户端的实现，这个渠道的模型调用暂时不可用。
- **如果以后社区无法解决这个问题，TRAE 渠道将完全移除，不再维护。**
- **保留**：浏览器 OAuth 登录、凭据续期、手动与自动签到、积分余额。已添加的账号无需重新登录。
- **移除**：TRAE 模型目录与推理（含 Agent 任务通道）、文生图、订阅类型查询、「上下文扩展」和「网关头」开关。对话模型选择器里不再出现 TRAE。
- **删除来自社区实现的仿造请求头**：`X-Helios` / `X-Medusa` 网关头，以及 0.10.18 恢复的签到客户端头（含按账号派生的 `X-Market-User-Id` / `Vscode-Sessionid`）。签到请求回到按官方 TRAE CN 3.4.32 主进程核对过的形态：鉴权、设备号与客户端版本号。本版未对线上接口实测这一形态，若上游拒绝，签到会按失败或待确认记录。
- **回归**：全量测试 **2016/2016** 通过。

## 0.10.19（2026-12-27）

- **TRAE `access_rejected [U001]`（上下文超限）不再误判成需要重新登录**：Agent 任务通道返回的 4011 既可能是缺网关签名头（`[U002]`，0.10.18 已处理），也可能是该通道实测约 128k token 的上下文闸门（`[U001]`，与凭据/权限无关）。命中 `[U001]` 且估算输入已接近该上限时，现在直接按 `CONTEXT_WINDOW_EXCEEDED` 上报，让支持压缩的宿主自动压缩后重试，不再提示用户重新登录（那对此无效）；换号、换通道同样不触发，因为问题在于这轮对话本身太长；未知方括号子码或长度明显不够时保持原判。依据：[dsh-providers-hub](https://github.com/iJetLi/dsh-providers-hub) #303 的真机复现记录。
- **回归**：新增上下文超限分类用例；全量测试 **2131/2131** 通过。

## 0.10.18（2026-12-27）

- **WorkBuddy 重复签到回执**：国内版实测返回 `10001`「今天已签到，请明天再来」，0.10.17 只认不带后半句的文案，会记成失败。现在按已领处理；`10001` 也用于参数错误，仍不单凭错误码判断。
- **MiniMax Code 积分总额**：读取 `credit/details`（`page_size=100`，默认只回 20 个积分包），按未过期包的剩余额度汇总；读取失败、列表被截断或形状不认时沿用会员摘要。业务请求签名现在保留路径自带的查询参数。
- **TRAE 签到请求头恢复社区形态**：状态与领取请求带 `trae-mate`、`dsh-providers-hub`、`magpie-community` 一致的客户端头。设备号沿用账号已保存的值，`X-Market-User-Id` 与 `Vscode-Sessionid` 按账号固定派生，不轮换。
- 依据：[dsh-providers-hub](https://github.com/iJetLi/dsh-providers-hub) `93df69b` 的实测记录与上述三家实现。
- **回归**：全量测试 **2127/2127** 通过。

## 0.10.17（2026-12-27）

- **签到积分区分来源**：前后余额净增量显示「+N」，只有上游回报的奖励额显示「奖励N」。启用余额复核的渠道（WorkBuddy、CodeArts 等）领取后等提交之后发起的实时余额采集完成再比对，对不上时记「积分未确认」。TRAE、Qoder 中国版、MiniMax Code、QuWork 仍只认上游回执。
- **MiniMax Code**：`desktop_version` 更新为 0.8.8，业务请求带 `timezone_id`；领取后回读签到面板，未显示已领时记待确认；当日积分取面板 `points`，不再叠加 `bonus_points`。
- **QuWork**：领取后回读状态为已领才算到账；上游给出重置时刻时还要求属于同一周期。
- **WorkBuddy**：整句「今天已签到 / 已领取」回执按已领处理；公开快照带账号总余额。
- **Qoder**：领取响应兼容嵌套的 `data`；设备锁回执（`SAME_PERSON_ALREADY_CLAIMED`）按已领并说明原因；保留积分到期时间。
- **回归**：新增宿主实时余额复核用例；全量测试 **2126/2126** 通过。

## 0.10.16（2026-12-26）

- **TRAE 网关头改为 dsh-providers-hub 实现**：渠道分区的开关替换旧版手动填写 `X-Helios` / `X-Medusa` 的自定义网关头。开启后按 [dsh-providers-hub](https://github.com/iJetLi/dsh-providers-hub) 的 TRAE 实现，用同请求的 trace/span 自动生成 `X-Helios`（`1:<trace>:<span>`）与 `X-Medusa`（`m<trace 前 16 位>`），与 `X-Custom-Trace-Id` / `Traceparent` 同源；只合并进 Agent 任务与非流式 JSON 请求头，普通 SOLO 对话头不带。界面注明这是 dsh-providers-hub 的实现，由用户决定是否使用，可能触发风控、限制调用或封号，后果自负。旧版手动字段不再读入或公开，原开关状态沿用。
- **回归**：重写 TRAE 网关头用例并更新 Agent 任务通道用例；全量测试 **2111/2111** 通过，`check:residue`、`check:redistribution`、入口语法检查与发布包校验通过。

## 0.10.15（2026-12-26）

- **TRAE 新版 Agent 任务通道补全**：当前轮图片先上传为资源再进入任务 prompt，历史轮图片按占位文本保留；任务结束后按独立 `session_id` 回读商业用量，补齐 SSE 缺失的缓存计数，并完善多段工具参数与 `run_mcp` 工具调用合并。旧聊天通道只在 4011 且尚未产出时回退，已产出内容不重放。
- **TRAE 自定义网关头（实验）**：渠道分区新增默认关闭的开关与 `X-Helios` / `X-Medusa` 输入。插件不生成、不验证、不补全签名值，仅在用户显式开启且两项齐全时原样发送；缺项或超长拒绝请求，值保存在本地设置且不写日志。界面明确提示可能触发风控、限制调用或封号，共用模式不显示。
- **回归**：新增 Agent 任务图片、计费回读、工具合并与自定义网关头用例；全量测试 **2112/2112** 通过，`check:residue`、`check:redistribution`、入口语法检查与发布包校验通过。

## 0.10.14（2026-12-25）

- **Step Plan 控制台 Token 自动续期**：`Oasis-Token` 由 30 分钟 access JWT 与约 30 天 refresh JWT 组成。access 临近过期时主动调用官方 `PassportService/RefreshToken` 续期并写回凭据；控制台额度接口返回 401/403 时也会先续期再重试一次。身份按 refresh 半段计算，access 轮换后仍沿用同一会话的实测额度；续期令牌不进入公开快照。
- **Step Plan 额度药丸显示全部池**：仅 Step Plan 启用 `showAllQuotaPools`，不再按当前模型过滤专属池；全部池平铺展示，真实余量统一参与摘要，其他渠道保持原行为。
- **回归**：新增自动续期、401 后续期重试、凭据写回、令牌隔离与全部额度池展示用例；真实会话续期后专属池读取恢复。

## 0.10.13（2026-12-25）

- **Step Plan 重启后 DeepSeek 专属额度不再消失**：控制台会话读取与专属池补读增加一次有界重试，HTTP 200 错误信封也会重试；仍失败时仅同 Key、同会话沿用上次实测值并标注「显示上次读取」，不再被按 10% 推算的月度上限覆盖。换 Key、更换或清除控制台会话立即失效，重置时间按上次实测时刻计算，不随刷新向后漂移。
- **回归**：新增瞬时失败重试、重启后保留、身份隔离与陈旧标记用例；全量测试、客户端产物重建、入口语法检查、vendor 残留与分发许可检查通过。

## 0.10.12（2026-12-25）

- DSH 宿主兼容性只声明最低版本，不再设置宿主硬上限；保留已知 npm 预发布元组与独立依赖的 ABI 约束。已验证 DSH 0.4.0-alpha.1 宿主准入及模块导入；不代表全部未来宿主 API 均已实测。

## 0.10.11（2026-12-25）

全渠道对照社区最新实现（magpie-community/plugins 4605fbc）、官方文档与本人凭据实测的审计修复。汇总见 `/sdcard/Download/DSH-Go/channel-audit-2026-12-24.md`。

- **白鹿**：控制台会话过期（HTTP 400 `not_logged_in`）判「已过期」提示重新登录，不再显示上次额度；收割忽略统计 Cookie，复验能收口。图片能力按目录 `input_modalities` 给确定值；未开通的月度积分与定向包不再显示成「已用完」。思考档位按逐模型实测：`off` 只给实测能关的 `bailu-apex-openclaw`；`bailu-apex-2.1` / `Yuyu-Legend-Preview` / `bailu-edge` 开放 off…max；补限流识别。
- **CodeArts**：权益目录优先，免费权益同名模型不再按付费发送；积分包按批次读到期，不再冒用套餐结束日；关思考发 `thinking:{type:'disabled'}`、未选档位发 `enabled`（上游拒绝时去字段重试一次）；大陆网关删除 `stop`；请求体超限按 413，不续期不重放；签名请求禁止重定向；OAuth 回调非 GET 405、缺 code 立即失败；一次性登录礼不当每日签到。
- **MiniMax Code**：1008 模型级拒单只冷却当前账号×模型；套餐窗口归零但当前模型适用积分还有余量时不判账号空；续期成功但写盘失败时保留新令牌，绝不重发已消费的 refresh token；设备码轮询对临时失败有界重试；只有 `invalid_grant`+400 才算签出；普通 429 不回显上游正文；流式请求 `accept-encoding: identity`；签到最小回执即成功，明确拒绝记 failed。
- **千问办公 / QuWork**：工具定义按 `{type, function{name, description, parameters}}` 发送，不再多出 id/arguments；长期积分不再显示成临时积分（只显示账号总额）；refresh 到期时间全链保留。QuWork 明确拒绝的签到记 rejected，不混入 pending。
- **TRAE**：Agent 任务多段 usage 累计发出；过期积分包不计余额，`credits_limit=-1` 显示「无限」；目录合并中明确的 Max 档严格优先；已走任务通道的账号带图请求 4011 时给出明确提示，不冷却、不标重登。
- **Qoder 中国版**：只含免费模型的目录视图不覆盖完整目录、不剪付费模型开关；专用积分与过期积分不计入通用余额，补 `cap` / 组织共享包 / 订阅到期；额度码 110/112–119/122、付费确认码 145/146 与文案分类，先判额度再判普通 429，读取 Retry-After；同账号续期 single-flight；`is_vl` 默认 false；历史 reasoning_content 回传；读取目录输出上限；活跃促销 0 倍率按折扣而非免费；签到只认 campaign 回执（`checkinBalanceEvidence:false`）。
- **小浣熊**：发送前核对该账号新鲜目录含此模型，避免上游用默认模型顶替（目录未知时保持宽松）；无参数工具补 `type:"object"`；补 1000007 额度码；续期返回旧/过期 token 判需重新授权；显示名优先 `display_name`；授权回调带 error 立即失败；思考目录缺 `managed` 时按 supported/levels 接受。
- **商汤 Token Plan**：思考档位按官方逐模型更新（GLM-5.3 恒思考 low/high/max 默认 max，6.9 / 6.8 Flash-Lite / DeepSeek V4.1 Flash 同步）；Flash-Lite 专属池耗尽回退通用池；最大输出保留声明上限（393,216 不再被钳到 128K）；目录按 `businesses` 过滤 tokenplan；额度耗尽模型接入下架；密码登录加主机白名单、按域发送 Cookie、POST 不跟随 307/308；拒绝无 refresh_token 的登录；共享资源池耗尽不原位重试 8 次；生图模型改为当前目录的 `sensenova-u1.6-lite`。
- **WorkBuddy**：签到只在 daily-checkin 已出站且结果不明时记 pending，续期/状态预检失败可重试；只有免费档模型真实 429 才显示「免费额度已用尽」，鉴权/服务器错误显示冷却原因；下线模型（11166）内存过滤；渠道级 403 不换号、11140 长期限制、14018 按额度耗尽；refresh 缺到期时取新 JWT 的 exp，被拒 refresh token 只花一次；同名模型变体的裸名取公共前缀。
- **API Key 渠道**：天翼 Xing-VL2.0 输出夹到 6143（实测 6144 即拒）、兜底表字段名修正、补官方限流/余额码；Step Plan 过滤已停服的 step-5-preview / step-router-v1（目录、兜底、旧缓存）、多批加油包合并取最早到期；StepFun 按量 DeepSeek 关思考发 `none`、默认 high、项目额度上限 429 不当限流；Agnes 3.0 Pro 输出 256K、Theta 支持图片、账单按人民币、无限阈值 1 亿、521 不判过期；云知声按官方 reasoning_effort 表逐模型发布（含第三方转售模型）、目录只发 Bearer、会话 verify 走额度接口；百炼按官方表更新档位（Qwen3.8 low/medium/xhigh、DeepSeek low/high/max、GLM-5.4 规格）、qwen4-max 关思考输出夹 131,072、套餐额度用完的 429 不当 TPM 限流；百炼按量补思考方言与限流；千帆按量补 RPM/TPM 码与 GLM-5.2/5.1 开关，Token Plan 思考参数单发并忽略统计 Cookie。
- **接入清单**：`KNOWN_GAPS` 只剩千帆 / 百炼的手机端控制台登录。
- **回归**：`npm test` **2090/2090** 通过，`check:residue`、`check:redistribution`、入口语法检查与打包校验通过。
- **待用户配合**（未在本版完成）：白鹿 / 蚂蚁控制台重新登录后核对额度字段；千帆 / 百炼 / 千问办公手机转接登录；Qoder `business.model_key` 计费归属（需有余额账号）；小浣熊 / WorkBuddy / Qoder / CodeArts / 千问办公客户端版本头（需官方客户端当前请求）；MiniMax `remains_percent` 与输出边界。

## 0.10.10（2026-12-24）

- **DSH Go 统一额度面板与会话额度药丸显示 DeepSeek 专属池真实余量**：0.10.8 起 Step Plan 快照已带控制台下发的 DeepSeek V4.1 Flash 专属池已用 / 剩余 / 重置，但原生面板仍只显示推算上限，Web 药丸没有接专属池。现在跟随 DeepSeek 模型时两处都列出「剩余 / 总额 / 重置」，摘要取总池与专属池中更紧的比例（专属池用完即不能调用该模型）；跟随 Step 系列模型时不列该池（调用 Step 不占用 DeepSeek 额度）。没有控制台会话、只有按 10% 推算的上限时，仍只报上限，不参与摘要。
- **回归**：新增原生面板与额度药丸的专属池用例；`npm test` **2002/2002** 通过，`check:residue`、`check:redistribution`、入口语法检查与打包校验通过。

## 0.10.9（2026-12-24）

- **Step Plan 控制台登录修复（0.10.8 回归）**：登录后不读 Cookie、不关闭。根因是入口被改成账号中心 `/login`，而平台会话只经平台自己的 SSO 回调（`/auth/callback`）写入，平台域永远没有会话。入口改回 `platform.stepfun.com/step-plan`；`cookieUrls` 只取平台（`Network.getCookies` 按 URL 过滤，含父域），不再用 Cookie 名白名单，账号中心 token 不进候选；统计类 Cookie（`Hm_*` / `_ga` 等）由新的通用规格字段 `ignoreCookies` 排除，否则「两次收割一致」的复验永远不收口；请求头与官方前端拦截器一致补 `oasis-appid: 10300` / `oasis-platform: web`；单条任意名 Cookie 不再被误当成裸 token。
- **蚂蚁数科 Token Plan 补全**：思考档位按 41 个对话模型逐模型实测发布（非法值探测拿上游允许清单 + 逐档与 `none` 实测 `reasoning_tokens`），`effortBody` 发 `reasoning_effort`、`off` 译为 `none`；只在实测能关思考的模型发布「关」（Kimi K3.1 Pro / K2.7 Code 接受 `none` 但照常思考，MiniMax 拒收 `none`）；忽略该参数的 Step 3.7 Flash、Qwen3 Coder 不发布档位；默认档只在官方写明时声明（DeepSeek、qwen4-max 为 high）。图片能力改用官网公开模型服务列表的 `INPUT_TYPE`（`/v1/models` 的 `capabilities` 恒为 null）。官方 Credits 参考倍率挂「参考」徽标，峰谷 / 长短上下文显示区间。429 `rpm_limit_exceeded` 识别为 RPM 限流；控制台会话失效（`success:false` + `Forbidden`）判过期。文档改为官方当前的 Credit 计量口径，删除作废的 Prompt 次数档位表。
- **通用管线**：API Key 渠道新增 `catalog.supplement`（公开结构化补充数据，失败不影响主目录）与 `referenceRate`（参考倍率徽标，设置页与会话选择器同源，不参与推荐比较）；倍率区间支持「参考」前缀。
- **渠道接入清单**：新增 [CHANNEL-ONBOARDING.md](CHANNEL-ONBOARDING.md)，把登录（桌面收割 + 手机代理 / 转接 + 粘贴）、每条模型的上下文 / 输出 / 图片 / 思考档位落实步骤、额度倍率与限流码写成强制清单，AGENTS.md 与设计规范 §6 引用。`test/channel-onboarding.test.mjs` 守护 API Key 渠道的限流、思考方言与全平台控制台登录，存量缺口登记在 `KNOWN_GAPS`（只减不增）。
- **回归**：`npm test` **2000/2000** 通过，`check:residue`、`check:redistribution`、入口语法检查与打包校验通过。

## 0.10.8（2026-12-24）

- **Step Plan DeepSeek 专属额度池（可选控制台增强）**：官方用量接口只回总池；DeepSeek V4.1 Flash 专属池的真实已用/剩余只在控制台 RPC `QueryStepPlanRateLimit` 的 `model_pool_rate_limits` 下发（2026-12-24 实测该 RPC 拒绝 API Key：403 `api key not permitted for this method`，字段表经控制台前端 proto 生成代码核实）。Step Plan 新增可选控制台会话（`UNIFIED_ROUTER_STEPFUN_CONSOLE`）：有会话时在 Key 直读总池后补读专属池，真实 `limit/used/remaining/reset` 覆盖推算的 10% 上限，控制台 5 小时/周百分比窗口只补缺口；控制台失败不影响 Key 主路径。设置页专属池显示「剩余 / 上限」+ 进度与重置倒计时，无会话时维持原「上限」报告。
- **Step Plan 控制台登录全路径**：登录在 `account.stepfun.com`（跨子域 SSO，307 链路实测）：桌面独立浏览器 CDP 收割，手机本机转接画面（`consoleRelayLogin`，与蚂蚁数科同模式，跨域不接单源反代），粘贴 Cookie / cURL / 裸 Oasis-Token 保留。`cookieUrls` 同时覆盖 platform 与 account 两个子域、域白名单含父域（修复 2026-12-02 只开 platform 页收割不到 Oasis-Token 的问题）；`requiredCookie: Oasis-Token`，会话有效性用额度 RPC 复验。
- **转接文案通用化**：手机转接按钮与等待文案默认通用（「官方页登录」），蚂蚁的支付宝扫码文案改由其渠道视图显式声明；共享层不再假设具体登录方式。`keyQuota` 渠道的 `consoleUrl` 也透出「打开控制台」链接。
- **回归**：新增 Step Plan 专属池合并、控制台失败容忍、`left_rate` 兜底、投影钳制、会话 verify 与手机转接、客户端渲染用例；`npm test` **1988/1988** 通过，`check:residue`、`check:redistribution`、入口语法检查与打包校验通过。

## 0.10.7（2026-12-24）

- **推理失败重试与换号**：自管渠道共享层（`lib/managed-retry.js`）对网络抛错/超时、5xx、401/403、402 与明确额度/积分耗尽文案、provider 级 429，在未产出且可重放时冷却当前账号并换号；取消、不可重放请求、本地/最终拒绝不重试。QuWork 普通 429 改为冷却当前账号×模型并换号；QuWork 与 CodeArts 流内错误在未产出前可换号，已产出后绝不重放。WorkBuddy 的 5xx/网络/401/403 也换号，并在每次换号时重新按当前余额快照与限流记账选号。低余额失败兜底补上 `quotaStateForModel`（MiniMax 套餐窗口、CodeArts 免费日 Token 耗尽即低）。停用渠道 Loomy 通过规格开关保留既有离线研究契约。
- **账号池渠道重试**：TRAE 5xx、普通 429、需重新授权换号（风控与普通权限拒绝不换）；Raccoon 普通 429/402 冷却当前账号×模型并换号，403 仅在带明确额度或鉴权码时优先分类；Qoder 中国版 HTTP 429、5xx、发送异常、402 与额度文案、401/403 续期失败都换号（零倍率 5xx 保持 5 次兜底，无备号不冷却）。
- **积分包过期时间显示**：已用完（剩余为 0）或已失效的积分包/窗口不再显示到期时间，改标「已用完 / 已失效」；周期重置时间仍显示。
- **回归**：新增 `test/managed-retry.test.mjs`，更新各渠道重试与额度显示用例；`npm test` **1981/1981** 通过，`check:residue`、`check:redistribution`、入口语法检查与打包校验通过。

## 0.10.6（2026-12-24）

- **TRAE 403/4011 修复（官方客户端改用新版 Agent 任务通道）**：实测 `llm_utils_chat` 返回 HTTP 403 `{"code":4011,"message":"access_rejected [U002]"}`，同账号官方客户端正常。新增 `create_agent_task` 密封通道（AES-256-GCM 请求体、`X-Request-Pin` / `X-Requested-At`、`Trae CN 3.4.38 / 20261124` 身份头），在 403/200 的 4011 后自动回退；成功后该账号 1 小时内优先走任务，请求级拒绝透出任务自身错误码，已产出分片不重放。解析 `thought` / `tool_call` / `turn_completion` 事件并还原 `run_mcp` 工具调用；当前轮带图仍走旧通道，任务体只发基础模型与推理档位。该通道已在 0.10.20 删除。
- **回归**：新增 `test/trae-agent-task.test.mjs`（密封固定向量、请求头/体、参数合并、`run_mcp` 解包、403 回退、1 小时直连、任务请求级错误）；真实账号端到端验证文本回复与 `get_weather` 工具调用。`npm test` **1969/1969** 通过，`check:residue`、`check:redistribution`、入口语法检查与打包许可校验通过。

## 0.10.5（2026-12-23）

- **蚂蚁数科 Token Plan 登录**：补齐通用控制台登录规格；桌面用独立浏览器收割 Cookie，手机新增 `consoleRelayLogin` 本机转接登录——在设置页内嵌画面中显示支付宝官方二维码，由用户本人扫码并完成官方实名 / MFA，跨域 SSO 不走单源反代。Cookie 同时接受 host 域与 `antdigital.com` 父域，经额度接口复验后保存。转接画面默认完整显示、可手动放大平移；回环页增加 Host / JSON 校验，浏览器主进程或渲染进程断开时立即失败，不再显示旧二维码。
- **蚂蚁数科模型目录**：按官方分类区分多媒体模型与 LLM，补充 `happyhorse*`、`wan*`、`minimax-h3*`、`qwen-image*`、`agentar_*`、`qwen3-tts/asr` 等非对话过滤（真实目录 78 条保留 42 条 LLM），视觉对话模型保留；旧缓存恢复时同样过滤。旧版标记补齐 `ling` / `lingsante` 版本比较、`deepseek-flash` 别名及 Qwen 旧代码 / Qwen3.5 / Qwen3-VL / Ling 3.0 等过时条目，真实目录 29 条默认移出推荐。
- **Step Plan 接入 DeepSeek V4.1 Flash 1214（`deepseek-v4.1-flash`）**：补齐 `none/low/high/max` 思考档位（默认 `high`，关闭思考映射 `reasoning_effort: none`），输出上限沿用上游 64K，不取文档标称的 384K 最大值；额度读取新增 DeepSeek 月度上限报告（月度套餐总额度的 10%，当前 Pro 为 800M Credits），不推算接口不提供的分模型用量。设置页与原生额度面板均展示该上限。
- **回归**：新增 `test/console-relay-login.test.mjs`、`test/relay-page.test.mjs`，扩展蚂蚁目录、API Key 登录、Step Plan 参数与额度、设置页与原生额度面板用例；`npm test` **1961/1961** 通过，`check:residue`、`check:redistribution`、`git diff --check` 与打包校验通过。

## 0.10.4（2026-12-23）

- **MiniMax Code 按模型显示积分**：M4、DeepSeek-Flash 只列周额度和已购积分；M3.1-Flash 另列赠送积分，5 小时窗口按套餐显示。设置页、会话药丸、手机面板和复制摘要共用同一套规则。
- **统一额度**：从「全部渠道」进入可查看账号完整明细，切回「跟随当前模型」恢复型号筛选。仅有积分的渠道也可在总览复制摘要。API 定向赠送按型号列出；CodeArts 目录缺项时分列免费日额度和总积分包。
- **Qoder 中国版**：实时目录读取促销原价、折扣和时段，倍率徽标按 UTC+8 跨日窗口切换。
- **维护规范**：要求先查证再实现，用条件切换和具体读数验证功能。同步修正渠道清单、百炼额度与媒体工具、天翼视频接口及 Qoder 订阅和目录说明。

## 0.10.3（2026-12-19）

- **新增「蚂蚁数科 Token Plan」API Key 渠道（`antmaas`）**：推理网关是 `maas-api.antdigital.com/v1`（实测 `POST /v1/chat/completions` 200，响应含 `reasoning_content` 思考流）；`maas.antdigital.com/v1/*` 的 POST 一律 405「Request method 'POST' is not supported」（那是文档/控制台后端），渠道端点不指向它。
- **目录按实测字段映射**：`GET /v1/models` 共 81 条；默认页仅 20 条且 `has_more: true`，`after` / `starting_after` / `page` / `offset` 都不翻页（返回同一页），只有 `?limit=100` 能一次拉全；字段实测为 `display_name` / `max_input_tokens`（上下文）/ `max_tokens`（输出上限），缺失记 0，不按 pi-ai 猜值。过滤两层：词元表（embedding / rerank / tts / asr / speech / voice / audio / video / image / ocr / moderation / realtime，实测排除 `qwen-audio-3.1-tts-next`、`minimax-h3-image`）+ 实测打不通 chat 的 `happywan*`（400 `url error`）、`lingdt-decision-*`（400 `Protocol conversion is not supported`）；用词元而非子串，避免 `qwen3.5-image2text` 这类图像理解模型被误伤。
- **额度读控制台会话（Cookie）**：规格 `consoleQuota` 拉 `/api/v1/tenants/me/credit/plan/overview` 与 `.../credit/plan/packages`（`success: true` + `data`，`tenants/me` 无需租户 ID），归一化成一条 `monthly-credits` 窗口（`totalConsumedCredit` / `totalCredit` / `totalRemainingCredit`，`resetInMs` 取最近到期套餐的 `expireTime`），总览缺失时用活跃套餐求和兜底；能力位声明 `quota` + `consoleSession`。推理 Key 无余额接口（`balance: null`）。**控制台计量单位是 Credit**，官方文档里的 5 小时 / 周 / 月 Prompt 次数窗口没有公开接口，未实现。
- **凭证区分**：套餐专属 Key 与通用 `sk-` 按量 Key 是两种凭证，后者调本渠道会被上游按按量计费、不抵扣套餐额度且照常出账单，客户端 `keyGuide` 已明示。
- **回归**：新增 `test/antmaas-catalog.test.mjs`（端点、`limit=100`、字段映射、双层过滤、控制台额度归一化与兜底、能力位与 `quota-views` 契约）；`apikey-providers` 注册表 11 项、`apikey-host` 白名单、`web-client` 卡片数（API 组 12 张 / 全量 20 张）同步。`npm test` 1943 项中 1933 通过；10 项失败全部是 Windows 环境限制（符号链接 `EPERM`、`chmod 0600` 不生效、临时目录 `ENOTEMPTY`、快照落盘超时），在 HEAD 基线 worktree 可复现，与本次改动无关。`check:residue`、`check:redistribution` 与打包校验通过。

## 0.10.2（2026-12-17）

- **TRAE 版本码升级解锁新目录**：`ideVersionCode` 20260917 → **20261217**。服务端按 `X-Ide-Version-Code` 选择配置版本，旧码看不到 `Kuka-T`（显示名 **Coze-2.2-Turbo**，12-03～12-17 限时免费试用，内部 id 不是 coze，按显示名搜索会漏）；实测 ≥20260925 下发。新码下整个 `solo_agent` 主力目录同步升级：20 个 Max 模型常规窗口 200K→**350K**、Max 窗口 1M→**1064000**（mimo 981504→**1045504**，差值恒 18496）、Max 输出 64K→**128K**；`deepseek-v4.1-flash-1214` 与 `doubao-seed-2.2-turbo` 从 `chat_v3` 落 `solo_agent`（1214 升级 350K/32K、Max 1064000/128K，旧码下的 116K/16K 即此前快照）。桌面端经域配置动态取 `xVersionCode`（3.4.32 `extension.js` 实证），本值是实测快照、注释注明需定期重测。Kuka-T 为临时试用模型，**不入永久兜底表**。
- **TRAE 兜底表按新码重采**：20 个 Max 条目与 1214/2.2-turbo 通道同步更新；推荐排除随之 22→24 项（2.2-turbo/1214 与 2.1-Turbo/v4.1-flash 同通道后按同族旧版正常顶替，跨通道保护逻辑仍由合成 fixture 锁死）。新码聊天探针 HTTP 200 正常进入排队（试用 0 积分）。
- **TRAE 通道优先级调整**：`solo_coder` 提到 `builder_v3` 之前。`minimax-m2.7` / `qwen-3.6-plus` 两通道倍率相同（0.27/0.26），改取 `solo_coder` 的 **200K/32K**（原 builder_v3 116K/16K）；真拉快照枚举确认仅这两个模型受影响。
- **桌面端/CLI 解包审计**（CATALOG-AUDIT §16/§17）：官方 CDN 下载 3.4.32 桌面（winget sha256 校验）与 traecli 0.223.0 解包核对——插件目录接入与桌面同端点同字段同语义（`dev/max` 分流、`prompt_max_tokens = 窗口 − 输出`），「异常数值」均为服务端逐通道真实声明（34096=30000+4096 等）；CLI 聊天同样走 `llm_utils_chat`。Seed-2.1-Pro 已被官方移出内置/Solo 列表（四账号 hidden 一致），插件如实发布唯一可见的 builder_v3 档。
- **Raccoon 赠送包名修复**：智能选号策略包的赠送档改用余额解析的真实 wire 名「**奖励积分**」（原概念名「注册礼包」永不命中，免费模型临期选号失效的真实失配）。
- **每日额度自然日失效时刻**：上游不逐包/逐窗下发到期时间时，按 UTC+8 次日 0 点推导（`nextChinaMidnight` / `chinaDayEndMs`）——Raccoon 每日积分、CodeArts 免费日额度、千问办公每日钱包；TRAE/Qoder 专用包仍以上游真实到期字段为准，月度/长期/充值等无确认到期的包不推导。
- **回归**：`trae-fallback-catalog` / `trae-catalog-merge`（新增 solo_coder 优先级用例）/ `trae-auth-protocol` / `trae-errors` / `automation-and-ux` / `backend` 期望同步；`npm test` **1937/1937** 通过，`check:residue`、`check:redistribution` 与打包校验通过。

## 0.10.1（2026-12-17）

- **TRAE 离线兜底目录同步 2026-12-16 全通道**：旧表只有 2026-11-18 单 `solo_agent` 通道 20 条精选；现按当晚真实远端目录重采为 40 条（39 个在线可调用模型 + 1 个历史保留 `Doubao-Seed-Evolving`），按 7 个功能通道（`solo_agent` 22 / `solo_coder` 9 / `builder_v3` 3 / `chat_v3` 2 / `git_ai` 2 / `code_reviewer` 1 / `code_review_summary` 1）分组，每条带 `channel`、常规窗口与逐条常规输出上限。`Doubao-Seed-2.1-Pro` 纠正为 `builder_v3` / 116K；`glm-5.3` 按本渠道上游字段维持不支持图片。
- **离线 Max 与通道可用**：20 个真 Max 模型（Max 窗口严格大于常规窗口，多为 1M，`mimo-v2.6-pro/flash` 为 981504）落表并带 `maxModeOutputTokens`（64000）；其余 10 个仅带 `max_mode` 标记但无更大窗口的模型不写 Max 字段。适配器在纯离线（无远端/缓存目录）时回退兜底表的通道、Max 判定与输出上限；在线仍以远端元数据为唯一权威，见过远端即不再借兜底 Max/输出。
- **TRAE 多通道推荐按通道隔离**：设置页与对话模型选择器共用推荐算法。`channel` 经 RPC / wire 契约透传到客户端；自动版本换代只在同通道内比较，人工策展的精确命名后继仍可跨通道，目标缺失时的同代模糊回退限定同通道同代同族。修复 `solo_agent` 现役主力 `Doubao-Seed-2.1-Turbo`、`deepseek-v4.1-flash` 被 `chat_v3` 的 2.2 / 1214 日期快照误判为旧版并默认禁用的问题（推荐排除由 24 项回到 22 项）。
- **设置页渠道分组可折叠**：Agent（8 张卡）/ API（11 张卡）两个提供商组的标题改为全宽折叠开关；首次进入默认只展开当前渠道所在组、收起另一组，手机首屏从 19 张卡缩到当前组。手动折叠 / 展开后，偏好以完整 `{agent,api}` JSON 持久化到 `localStorage` 键 `eac-unified-router-collapsed-groups-v1`（已存组键覆盖默认、缺键走默认）；存储不可用或数据损坏时退化为内存态。折叠只切换卡片容器的 `hidden`（配套 `.eac-providers[hidden]{display:none}` 压过网格的 `display:grid`），不卸载卡片；选中折叠组内渠道（点击 / 方向键穿越）或点页头「切换渠道」时自动展开该组。组标题带 `aria-expanded` / `aria-controls`，可见名为「组名 + 卡片数」，当前渠道所在组另有绿色圆点与旋转箭头；网格列规则与横向不滚动约束不变。
- **回归**：新增 `test/trae-fallback-catalog.test.mjs`（兜底表结构、七通道计数与关键字段、纯兜底适配器通道/Max/输出、远端元数据存在时 Max 与常规输出不回退策展、`channel` 全量透传）；`test/backend.test.mjs` 更新 TRAE 目录总数 40 与推荐排除 22 项并新增跨通道隔离与同代模糊回退用例；`test/web-client.test.mjs` 新增 5 个折叠用例。`npm test` 1935/1935 通过，`check:residue`、`check:redistribution`、产物语法与打包校验通过。

## 0.10.0（2026-12-16）

- **非文本模型 P1 接入**：新增统一 `audio_generate` / `audio_transcribe` / `video_generate` / `video_task_status` 工具，首批支持百炼 Token Plan、Agnes、Step Plan 与云知声。视频提交前持久化 intent，结果不明只查不重发；API Key 媒体身份按 `keyScope` 隔离，换 Key 不串号恢复。
- **媒体运行时与播放**：完成任务状态机、单任务并发合并、持久媒体绑定、同源 capability 文件路由、冷历史附件核实与受控 token 补发。清理临时任务不删除历史媒体，签名下载 URL 不落盘、不带凭据。
- **P2 pack 媒体离线骨架**：WorkBuddy 固定账号禁重放发送器、媒体目录分流、图像 execute 与视频 entry；TRAE 固定租约发送器与三步文生图。有效媒体 provider 名单贯通自动化状态、快照恢复与客户端显隐；未探针能力位保持关闭。
- **可用性与诊断**：设置页展示媒体模型、目录来源与下载主机缺失警告；Agnes 未配置可信主机时只禁「允许」，仍可撤权。客户端语音/视频卡不自动播放，pending/interrupted 只复制任务号与查询指引。
- **审查与回归**：Astra 最终复审 P0/P1 清零，通过 P2 离线骨架验收；`npm test` 1923/1923、`check:residue`、`check:redistribution` 与打包校验通过。未成功调用付费生成接口，真实计费协议与下载域仍待授权探针。

## 0.9.70（2026-12-15）

- **白鹿控制台会话手机登录**：新增回环反代登录器（`lib/console-proxy-login.js`）。手机点「浏览器登录」后，官方登录页经 `http://127.0.0.1:<port>` 原样反代（含第一方人机验证），用户本人完成登录；代理层收割 `Set-Cookie`，走既有域白名单挑选、会话验证与 1.5s 延迟复验后写凭据。正文绝对地址 / JSON 转义 / 协议相对三种形态回写回环，`Set-Cookie` 去 `Secure`/`Domain`，`Location` 与 `referer`/`origin` 同步回写；收割后落「登录完成」提示页。只绑回环 + Host 校验 + 单会话 + 超时自毁，不启动浏览器、不注入页面脚本、不代发验证码。
- **设置岛内嵌反代页**：手机设置岛是 WebView，`target=_blank` 被静默丢弃、同标签导航又会中止维持反代的长请求。改为同站 iframe 内嵌（设置岛与反代同在 127.0.0.1 回环，同站不同端口），真实引擎 + 真实触摸可过 PoW 人机验证；反代剥离 `X-Frame-Options`/CSP `frame-ancestors` 仅供本机内嵌。共享渲染层 href 与宿主 `loginUrl` 同口径放行回环 http，修复「打开登录页」死按钮；另加「复制登录地址」兜底。
- **白鹿不接转接兜底**：白鹿 cap 是 PoW 人机验证（WASM+worker），转接的合成输入 / proot 环境过不了（真机实测）。撤掉 `consoleRelayLogin` 能力位与「转接画面登录」入口，清理 API Key 渠道 relay 分支；通用转接机制仍服务小浣熊 / QuWork / 自管渠道。
- **云知声控制台反代开启**：同源 JSESSIONID 符合反代判据，开 `consoleProxyLogin` 能力位待真机实测（登录页挂腾讯 TCaptcha 第三方验证码，票据若验调用域过不了即撤）。千帆 / 百炼跨域 SSO 不适用单源反代，保持粘贴 Cookie / AK-SK。
- **回归**：新增 `test/console-proxy-login.test.mjs`（反代重写/收割/Host 校验/超时/取消/拒嵌头），扩展 `test/apikey-channel.test.mjs`、`test/apikey-client.test.mjs`、`test/relay-host.test.mjs` 锁死 proxy 分派、死按钮、内嵌画面与「API Key 不接转接」边界。

## 0.9.69（2026-12-15）

- **DeepSeek 日期快照按逻辑判定**：不再硬编码具体版本。模型推荐按真实版本、预览状态与发布日期比较，命名后继自动解析到同族最新快照；Loomy 省略 `.1` 的日期 ID 按命名规则归一。DeepSeek 1214 及后续快照均标记为最新，1017 与无后缀旧版让位。
- **渠道参数继承**：千帆 Token Plan、百炼 Token Plan、千帆按量与云知声在精确条目缺席时，按末尾四位发布日期继承同族基础型号的上下文、输出、思考档位与图片能力，保持 1214 与 1017 参数一致。

## 0.9.68（2026-12-14）

- **DSH `0.3.0-rc.2` 兼容**：补齐四个 Core peer 声明，保留此前兼容版本。

## 0.9.67（2026-12-14）

- **小浣熊登录奖励**：账号按钮和渠道设置标明奖励为一次性。已领过的账号再次点击后，按钮收起，页头提示「桌面端登录奖励已领过，本次未新增积分。每个账号限领一次。」
- **领取结果**：批量领取分开统计本次领取、此前已领、待确认和失败的账号。查询只显示领取状态，未核实的本地记录会单独标明。领取规则不变。

## 0.9.66（2026-12-14）

- **小浣熊浏览器授权**：回调地址改回官方桌面端使用的 `http://127.0.0.1:<port>/auth/callback`，修复官网拒绝 `localhost` 时出现的「授权链接无效」。保留随机状态校验与授权码一次性兑换。
- **小浣熊手机转接登录**：部分手机浏览器无法返回本机回环地址。独立模式下，手机可在设置页内操作宿主浏览器中的官方授权页，亲自登录并确认授权。桌面、共用模式或找不到本机浏览器时仍使用普通授权链接。
- **转接登录隔离**：小浣熊与 QuWork 同一时间只允许一次转接。已在登录时会提示先取消，不再覆盖另一渠道的画面。旧按钮、输入和迟到的截图不能影响新登录。画面只显示 HTTPS 站点来源，不含授权参数。
- **手机登录交互**：仅在后端确认转接后显示内嵌画面；启动和等待首帧时也能取消，转接中不重复显示打开链接和手动检查。切换渠道暂停截图，登录完成只刷新一次。普通浏览器授权仍保留打开、复制与检查入口。
- **登录收尾**：未完成的账号不参与计数、选号或快照。取消、失败、超时和卸载都会释放本次资源；重载时只清理有明确标记且确认没有凭据的占位，不清理历史普通账号。

## 0.9.65（2026-12-14）

- **低余额自动换号**：新增独立全局开关，默认开启。首次发送前，按模型权益和近期额度优先避开不足 50 积分或适用窗口已耗尽的账号。免费模型不套用积分阈值，单号或全部低余额时仍可用原号。关闭开关不影响正常限流与明确额度拒单处理。
- **Subusage 额度速览**：同一渠道只报可用合计或最紧的套餐窗口，独立权益分开显示。账号名、逐号余额、赠送明细留在设置页。修复 WorkBuddy 预付积分漏算、估算窗口误报限流及过期账号拖累整卡的问题。快照更新后合并推送，关闭时撤回，不额外查询上游。
- **路由与重试**：千问办公按账号校验目录和模型规格，HTTP 与流内拒单共享已尝试账号和同一原因的重试次数。修复 Qoder 连续失败计数、小浣熊双面模型预算与换号边界，避免取消、明确拒绝或已经输出后重复发送。
- **设置与额度显示**：修复模型输出上限保存回显、恢复默认以及 QuWork 转接登录画面串渠道。原生额度面板和网页药丸统一识别渠道与套餐范围，StepFun 按量保留真实可用余额和零值。
- **模块化**：自管渠道按注册表独立加载；统一公共方法、快照资源、额度证据与渠道能力。将请求重试、额度摘要和上报调度拆为独立模块，降低单渠道故障对其他渠道的影响。
- DSH `v0.3.0-rc.1`：补齐 Core peer 声明，保留 0.2.x 与 0.3.0-alpha.1。

## 0.9.64（2026-12-13）

- **千问办公额度不足换号修复**：流规范化此前把 `role`、空 `delta`、空 `choices` 等元数据帧也算作“已投递输出”，导致随后到来的额度拒单或未分类流错误被认定为“流已开始”，不再请求切换有额度账号。现在元数据先缓冲（最多 64 帧或 256 KiB，任一超限即透传并停止重放），只有实际正文、思考、工具调用、用量或终止原因才禁止重放；错误前仍可安全换号。备号返回非 SSE 拒绝时不再把裸 JSON 塞进 SSE 流，账号级 429 会先冷却再按预算继续切换；下游取消会释放原流与备号流。新增元数据帧、额度拒单/低余额换号、三账号切换、缓冲上限与取消边界回归。
- **QuWork 502 换号修复**：仅对目标合法且真实返回的 HTTP 5xx，在尚未输出时按账号冷却 60 秒并切换重试；429、本地拒绝、跳转、非 SSE 完整 JSON、网络错误与已交付流仍不重放。合成 502 不再被误当成可重试的上游故障。

## 0.9.63（2026-12-13）

- **全面审计整改（正确性与权限）**：修复模型开关写后乐观补丁与快照回弹、目录/参数分资源水位（自管 `liveAt`）、账号启停与数据政策变化连带失效模型目录、Qoder 诊断更新；转接画面/输入（`managed.relayFrame` / `relayInput`）纳入明确权限保护，API Key 仅缓存读取公开、实时读取走授权。
- **Raccoon 双面家族换号修复**：按共享池套餐策略与实际出站型号执行兜底换号，冷却与失败计数记在实际出站 ID 上，专属错误（需重登等）不重放；新增低余额/连续失败/统一模式组合回归 9 条。
- **关键 UX 与可访问性**：自定义输出保存失败保留草稿、WorkBuddy 登录改局部非阻塞锁、警告徽标 tone、RelayPanel 跨帧拖动、禁用原因与账号 stale 隔离、目录刷新统一锁/等待/读回、暗色与 ARIA/键盘/额度刷新行为统一。
- **契约防回归**：公开投影幂等往返（含 Qwenwork thinkingToggle）、pack 账号备注按码点限长不截半个字符；新增隔离发布包入口/客户端工厂 import 闭包测试（防「仓库全绿、装后加载失败」），文档数量与清单同步、预览工具全渠道覆盖。
- **模块化重构（行为不变）**：模型参数统一为即时保存交互并抽出纯计算模块 `model-params.js`；客户端路由检测状态机拆到 `store/route-checks.js`；上下文档位控件前移 `context-controls.js` 消除反向依赖；通用 provider 工厂改能力声明、移除渠道特判并新增零渠道分支守护；自管渠道公开契约与共享账号写队列拆到 `managed-contract.js` / `managed-account-store.js`。审计与整改记录见 [AUDIT-2026-12-13](AUDIT-2026-12-13.md)。
- 回归：`npm test` 1476/1476 通过，`check:residue` 0 残留，`check:redistribution` 与打包校验（136 文件、21 份许可材料）通过。

## 0.9.62（2026-12-13）

- **MiniMax Code 接入 `DeepSeek-Flash`（官方 DeepSeek V4.1 Flash）**：2026-12-13 真拉国内正式目录核对，行形状与 M4 完全一致（`forced_on` + 低/中/高/极高/最大 effort + `default_effort: default`，输入含图片，400K 默认 / 1M 高用量档），走同一条已核对的托管路由（删 `thinking`、effort 进 `output_config`）。上游 `whitelist` 暂缺该 id 但 `models` 与 `model_order` 已列出：whitelist 只约束 MiniMax 自家型号，第三方型号以 `models` 显式条目为准（`enabled: false` 仍撤回）。套餐矩阵按官方 [M Plan 规则](https://platform.minimax.cn/docs/m-plan/usage-rules.md)：各档位仅周额度；签到赠分不适用（官方网页排除清单含 DeepSeek Flash）。目录缓存 revision 升为 `code-cn-v3-deepseek`。回归：minimax-code-models / minimax-quota-contract / minimax-code-native / quota-pill。

## 0.9.61（2026-12-13）

- **修复 CI 上转接登录测试挂起导致发布失败**（0.9.60 / 0.9.61 两次 Release 均因此红灯）：`loginQuWorkWithRelay` 等待循环的 `delay(…, { ref: false })` 不撑事件循环，进程没有其它活跃句柄时（CI 测试 runner 正是如此）循环先于定时器排空，登录 Promise 永远挂起，Node 报 "Promise resolution is still pending but the event loop has already resolved"。去掉 `ref: false`：等待期间保持循环存活，取消仍经 `signal` 立即退出。已用最小复现验证旧代码挂起、新代码正常收割。
- **QuWork 模型行显示「目录输出」**：目录允许输出高于默认预算时（DeepSeek 两型号目录 384K、默认按上下文收口 128K），行摘要标出目录允许值。原实现按 `id === 'codearts'` 硬编码，改为 `catalogOutputHint` 能力声明（CodeArts / QuWork 各自声明），共享层不再按渠道名分支。思考档位保持现状：产品配置 v11 只给两个 DeepSeek 型号声明档位，其余型号上游未开放，不补齐。
- **MiniMax-M4 官方规格兜底**：`OFFICIAL_MODEL_SPECS` 补 `minimax-m4`（上下文 1,000,000 / 输出 128,000，取 MiniMax Code 国内正式目录的 `context_window_options` 最大档与 `limit.output`）。只作上游缺字段时的兜底，各渠道目录值仍优先。

## 0.9.60（2026-12-13）

- **移除小浣熊每日积分领取（含自动签到）**：上游把阿里云滑块与领取写死在同一个前端回调里，插件内直接调用与转接画面都无法稳定通过。`raccoon.checkin` / `raccoon.checkinStatus` / `raccoon.claimRelay` 端点、`settingsCheckinAdapters` 的 Raccoon 适配器、客户端账号行领取入口一并删除；Raccoon 不再是签到渠道（登录奖励 onboarding 与额度、模型能力保留）。每日积分请在官方 App 或网页领取。
- **CodeArts 签到修复**：补齐 `confirm` 的 `{campaignId}` 契约（旧实现按通道发 `userBenefitId` 被上游 400 拒，导致活动长期停在 CLAIMED）；`40001 尚未到达权益刷新时间` 归为今日已领；旧业务日的幂等重放不冒报新积分；`status:'CLAIMED'` 一律不算已结算，只读核实遇到「已结算 + 仍有可领」报未领，避免写死整日已签导致漏领；错误分级改为「传输中断 / 5xx / 408 才待确认，其余 4xx 与 200+业务拒绝码记确定失败」，401/`APIG.0602` 强刷一次后重试。
- **TRAE 签到容错**：状态预检不再强制 `enable` 布尔位（灰度响应会缺），claim 非零回执后只读回查账号级 `checked_in`，已签如实报「已签到」而不是失败。
- **Qoder 中国版**：体验版（`personal_standard`）无每日权益活动时给官方资格结论（统一判据、公开为 `ineligible`），不再提示「去客户端登录激活」误导用户。
- **界面**：一次性任务（账号级账本）领取完成后不再永久挂「已完成 +3000」标签；转接画面输入动作由渠道声明，修复点击被同名共享动作吞掉的问题。
- **QuWork 登录回执校验**：内外两层信封都校验（HTTP 200 但内层 `success:false` / `error` / `code:429` 不再被当成成功）；「登录成功但没有独立模型授权」改为立即失败并提示，不再等到超时。
- **浏览器**：转接优先使用完整版 Chromium（`chrome-headless-shell` 缺 `window.chrome`/plugins，官网人机验证必拒），完整版显式 `--headless=new`；因本机 `isConfinedRuntime()` 为 false，完整版始终带 `--no-sandbox`（proot 无可用 user namespace，否则 zygote FATAL 退出）。

## 0.9.59（2026-12-13）

- **千问办公点数不足不再一直报「流式传输错误」**（真实事故）：上游以 HTTP 200 的流内错误事件收尾、可能不带额度码，旧实现判成普通流错误，账号不冷却也不换号。现在流内额度码/额度文案拒单识别为账号级事实：尚未投递任何字节时立即换号重放（新账号回复无缝续上），已投递或池耗尽则冷却到 UTC+8 次日 0 点并按「积分不足或额度受限」收尾；无错误码但正文明确额度耗尽的非流式拒单同样账号级 429 换号。
- **低余额出错即换号**：任何推理失败（自管渠道 HTTP 未识别失败、千问办公流内未分类错误、账号池未识别错误），若该账号已知余额 < 50（只读宿主已采集快照，不打上游），默认立即冷却该账号（5 分钟账号级窗口）并切换下一个账号重试，不再等「连续 5 次未识别失败」的兜底阈值。余额未知、读数过期或快照缺失时保持既有行为；已投递的流绝不重放。WorkBuddy 无统一余额口径，由既有 429/14018 逐账号轮换覆盖。
- **API Key 渠道额度补齐**：StepFun 按量用推理 Key 直读 `GET /v1/accounts` 账户余额（CNY）；白鹿 OpenAPI 支持门户会话 Cookie 读 credits / tokens 额度与定向包（契约来源为社区实现，非官方文档，失败按读取处理不当 0）；天翼 AI 目录缺上下文/输出时按官方文档值策展补齐（上游给值不覆盖），兜底表与真拉目录同源。
- **测试兼容性**：两个 Raccoon 回归改用 esbuild 转换 TS 源码（Node 26 移除了内置 `stripTypeScriptTypes` 的 transform 模式），与生产构建同源同语义。

## 0.9.58（2026-12-12）

- **停止支持 TeleAgent 和 Loomy。** 项目维护者确认 TeleAgent 严格检测系统提示词和工具集，使用非官方客户端工具集会导致封号。Loomy 也有严格的风险控制和检测。两者已移出设置和运行时，旧开关不再生效，保留本地账号、凭据和设置。发布包不包含这两个渠道的实现，源码仅供技术参考。下文为各版本的历史记录，研究步骤和结论见[脱敏报告](TELEAGENT-PARITY-REVIEW.md)。

- 为 DSH `0.3.0-alpha.1` 补全宿主包的 peer 范围，保留 0.2.x 原有支持与开发依赖锁定；宿主通过版本检查后，包解析器仍须独立满足这些 peer 声明。尚未在实机宿主验证。

## 0.9.44–0.9.48（2026-12-12）

- TeleAgent 历史研究对比了桌面和移动环境中的浏览器登录体验，确认两者的交互条件不同。
- 新增运行时依赖 `ws`。

## 0.9.43（2026-12-12）

- 修复小浣熊「领取积分」按钮始终失败：`automation.run` 的 mode 校验缺少 `checkin` 分派，导致每日领取请求被拒（"任务类型无效"）。现直接走 `checkin.claim` → `raccoon.checkin` → `attemptDailyClaim`，服务端不要求滑块时直接到账。
- 小浣熊「去领取积分」外链改为「在插件内领取」转接面板：被要求人机验证时，在插件内打开官方积分页完成滑块，不再跳外部浏览器登录页。
- 提取浏览器转接的共用会话管理能力。

## 0.9.42（2026-12-12）

- TeleAgent 在无图形桌面环境下评估了登录页面的交互兼容性。

## 0.9.41（2026-12-12）

- TeleAgent 对比不同登录入口的结果，发现网页登录成功不足以证明插件能取得授权。手机号验证需要用户参与。

## 0.9.40（2026-12-12）

- TeleAgent 的登录试验表明回调受限，客户端间无法任意复用授权结果。

## 0.9.39（2026-12-12）

- **默认输出预算按上下文级别收口**（修「一直在异常触发上下文压缩」）：目录/上游声明的输出是**能力上限**，默认值不再直接取最大值，改为按窗口级别给合理档（1M 级含 960K → 128K、512K → 64K、256K → 32K、128K → 16K，更小窗口按 1/8），且一律不超过窗口 1/4；`≥250K` 的输出档只在 1M 级上下文出现。设置页的渠道默认输出同样受 1/4 约束。改动落在共享推导 `lib/model-catalog.js` 与全部渠道（自管、API Key、WorkBuddy、TRAE Max、Loomy、CodeArts、TeleAgent、Qoder、Raccoon、MiniMax Code）：1M 窗口模型的默认输出由 384K 降到 128K，DSH 的输入预算（窗口 − 输出 − 压缩保留量）随之回升，压缩阈值回到窗口的 80%。
- TeleAgent 修正了登录失败的误导性提示。

## 0.9.38（2026-12-12）

- **兼容 DSH 0.3.0-alpha.1**：`engines.dsh` 上界由 `<0.3.0-0` 放宽到 `<0.3.1-0`，0.3.0 线（含当前 0.3.0-alpha.1，其预发布号小于 `0.3.1-0`）不再被判 `incompatible-version`；下界与节点要求不变。对照 `v0.2.3-alpha.4 → 0.3.0-alpha.1` 的升级指南逐项核对：唯一可能触及本插件目录的是 pi-ai 1.9.0 模型目录变更，而本插件不消费 pi-ai 目录（`lib/pi-ai-catalog.js` 是自带快照）；`ctx.llm`、`ctx.credentials`、`ctx.sessionTitle`、`ctx.attachments` 与客户端 `settings.section` 槽在 0.3.0-alpha.1 均保留原形状。`node --test` 全部 1319 条通过。

## 0.9.37（2026-12-12）

- **新增天翼 AI 开放平台（按量）渠道**：接口基址 `https://api-maas.teleai.com.cn/v1`，OpenAI 兼容 chat/completions。目录 `GET /v1/models` 逐模型给 `protocols` 数组，只发布能走 OpenAI 协议的模型并排除生成类与 OCR 专用服务；实测发布 4 个 —— `xing4.1-preview`、`xing4.0-29b-a4b`、`xing4.0-29b-intent`（文本）与 `xing-vl2.0`（视觉理解）。思考方言是 OpenAI 的 `reasoning_effort`（`off` 出站映射 `none`）：实测 `xing4.1-preview` 与 `xing4.0-29b-intent` 的 low/medium/high 均产出 `reasoning_tokens`，另外两个在 OpenAI 协议下不思考，故不给档位。目录不给上下文与输出上限且不在 pi-ai 目录内，记 0 不编造；不写兜底 id。
- **多模态生成与 OCR 未接入**：`Xing-Image2.0`、`Xing-Video2.0`、`TeleOCR-*` 的文档指向 `/v1/async` + `/v1/asyncResult/query` 异步任务模型，实测在该网关 404（重写到 `/aipaas/lm/api/plan/v1/async` 后不存在）；官方另有 `X-App-Key` + HMAC `signature` 的签名认证文档，说明这类服务是另一套签名 API。边界记在 [API Key 渠道](docs/APIKEY-CHANNELS.md#天翼-ai-开放平台teleai)。

## 0.9.36（2026-12-12）

- **小浣熊每日积分改为手动领取**（客户端 1.3.0 起）：上游不再由 `setting_info` 自动发放，改成 `v2/daily-claim/prepare` → 阿里云滑块 → `v2/daily-claim` 的领取流程，`setting_info` 只返回 `daily_point_claim.{enabled,status}`。旧的自动签到在新版下必然空等，改为按状态如实回报：已领取直接确认；可领取时先按 `claim_token` 直接提交一次（服务端不强制人机验证时会直接到账），被要求验证则标 `actionRequired`；处理中保留待确认。插件不伪造 `captcha_param`、不模拟滑块，被拒即停手。
- **界面**：Raccoon 账号行新增「领取积分」（插件代领）与「去领取积分」（打开官方积分页）两个入口；`caps.autoCheckin` 置 false，不再参与自动签到调度，渠道分区的「自动每日签到」三选一随之移除。回归 `test/raccoon-checkin.test.mjs`（新增 5 条）+ `test/web-client.test.mjs`。

## 0.9.35（2026-12-11）

- **TRAE 模型目录多通道合并择优**（用户报障「1M 上下文的模型只读出 256K」）：同一模型会在多个 `function` 通道下各下发一份声明，`parseTraeBatchModelList` 原先在「两侧都没有推理档位」时直接后覆盖前，而上游把空档位的 `solo_work_lite` 等排在响应末尾——于是 `solo_agent` 里更完整的能力声明（`context_window_tokens.max = 1000000`、`display_config.max_mode = true`）被抹掉。现在按「推理档位 → 上下文完整度（有窗口数值 > 只有 Max 能力位 > 无声明）→ 通道优先级」三级择优。实测恢复：`Doubao-Seed-Evolving`、`mimo-v2.6-flash` / `mimo-v2.6-pro`、`minimax-m3` 原本丢失的 Max 档（1M / 981K）重新可见，其余 33 个模型不变。回归 `test/trae-catalog-merge.test.mjs`。

## 0.9.34（2026-12-11）

- **TRAE 推理恢复**（用户报障「TRAE 渠道恒返回 4011」）：`4011` 的成因不是账号风控，而是出站 `X-Device-Id` 的**形态**——旧实现发 32 位十六进制，官方客户端发 15 位纯数字，上游把前者判为异常客户端。登录改为生成 15 位数字设备号并持久化，出站统一取该值（旧存档的 32 hex 按 uid 派生兼容，不需要重新登录），推理 / 签到 / 付费状态三处同源、每账号独立（共用一个会互相占用签到配额）。`machine_id`、品牌、系统版本与客户端版本号均非判据。回归 `test/trae-auth-protocol.test.mjs`。
- **TRAE 错误分类与旧票检测**：`1001` / `1002` / `1003` / `4010` / `4011` 与 HTTP 401 标记「需重新授权」，不再换号或重发；5xx 即便夹带这些码也只判服务端错误。恢复文案改为「移除该账号后用「添加账号」重新授权」——设置页没有原位重登入口，行内「刷新凭据」只换原票。账号列表另按设备材料判定旧身份凭据（版本落后、缺私钥、或有私钥缺 DeviceInfo）并显示「需重新授权」。回归 `test/trae-errors.test.mjs` + `test/automation-and-ux.test.mjs`。
- **文档**：TRAE 线路的实现说明改为自有实测，去掉第三方来源引用；新增「实现边界」判据（不伪造凭证、不绕过鉴权），并记录两次反向教训，避免后续把正常形态对齐误判成伪造而停手。

## 0.9.33（2026-12-11）

- **白鹿 OpenAPI 思考档位与协议校正**（用户报障「依然缺少模型上下文 / 思考等级选择」）：复测确认 Anthropic Messages 端点拒绝一切思考字段（`thinking` / `effort` / `reasoning_effort` / `reasoning` / `output_config` 均 400），物理上无法提供思考档位；OpenAI chat 端点 `/openapi/v1/chat/completions` 是能力超集（思考档位逐请求真实生效、标准 `tool_calls`、视觉、SSE 流）。整渠道推理切到 chat（取代 12-09「只接 Anthropic」决定），并按上游目录逐模型 `reasoning.supported_efforts` / `default_effort` 发布思考档位（规范名，`off` 恒可选、出站映射 `none`），默认尊重上游声明。原 Messages 404 的 `bailu-2.8-free` / `bailu-apex-2.8` 在 chat 实测可用，恢复发布；非规范档位（`bailu-2.7-lite` 的 `instant`）不发布。上下文档位沿用共享口径：1M 模型可选 256K/500K/1M，256K 模型显示原生窗口。回归 `test/apikey-providers.test.mjs` + `test/apikey-llm.test.mjs`。

## 0.9.32（2026-12-10）

- **Qoder 中国版 CLI**：修复系统用户主目录带符号链接祖先时，`~/.qoder-cn/bin/qoderclicn/` 内置安装被「同目录真实目标」校验误拒、转而选中 PATH 中其他同名文件的问题。受信 home 先按真实路径规范化再拼固定安装层级；同目录真实目标、绝对 PATH、工作区限制与原生文件格式检查均不放宽，无 home 时仍回退 PATH。
- **测试稳健性**：临时目录路径断言统一为与库一致的真实路径口径，不再受符号链接 tmpdir 影响；image_read 授权用例改经文件别名发起、只批准目标真实路径，Qoder 增补 home 别名与双候选回归。

## 0.9.31（2026-12-10）

- **白鹿 OpenAPI**：使用平台 Key 读取上游聊天模型目录，推理走 Anthropic Messages。选择器里的「白鹿 OpenAPI」使用独立路由，可与已有「白鹿」同时启用。
- **请求兼容**：移除网关拒绝的 SDK 缓存提示，保留工具参数及 JSON Schema 中的同名业务字段。思考由上游决定，余额在官网控制台查看。

## 0.9.30（2026-12-09）

- **额度显示**：Go 总览不再保留已关闭提供方的余额、计数或复制摘要；旧会话也不会让它重新出现。启用中但读取失败的账号仍可显示上次结果。MiniMax Code 主读数按套餐和模型取窗口：M4 只看每周，M3.1-Flash 在 Go / Explore / Build 取 5 小时和每周，Scale 只看每周。赠送与购买积分作为辅助明细；缺少套餐读数不拿积分顶替。向 subusage 推送时同步处理已关来源与独立额度窗口。
- **推理与目录**：修复两条阶跃渠道能读目录却未注册为模型提供方、Qoder 已开始输出又整轮重发、Loomy 因累计普通错误而重发当前请求、WorkBuddy 停用后仍可能发出已排队的推理或签到。小浣熊统一模式保留未成功刷新的套餐路由及其实际模型 ID，TRAE 换号后也检查新账号的凭据有效期。目录读取失败不等于模型全部下架；首次采集与账号启停相撞时旧结果不能恢复已移除的模型。
- **账号与签到**：收紧跨日回执和不确定结果的处理，Qoder 明确未开通不再因其他余额入账被记为已签。删除账号会清理该本地账号的活动记录；读取自动化设置失败时暂停自动签到、领奖和任务，不静默恢复默认开启。Loomy 停用账号和身份自报的边界也已收紧。
- **共享状态与工具**：Loomy 实时额度与签到结果同步给设置页、药丸及 Go，切换控制台身份或索引暂不可读时不再假报新余额或空账号。统一生图工具接受声明的 `渠道/模型` 格式；宿主卸载过程中迟到的管理器只清理一次。

逐项触发条件及可重复的验证见[审查回归对照](reviews/0.9.30-regressions.md)。

## 0.9.29（2026-12-09）

- Loomy 对照当日领取回执与余额，确认两者不能相互替代。
- Loomy 的历史路由检测发现，单一模型的自报结果不足以确认实际服务模型。

## 0.9.28（2026-12-08）

- **全渠道模型参数审计**：修复千问办公声明低默认被共享策略提升、Raccoon/Qoder 输出上限未钳制、Qoder 禁用行过滤与图片能力回退、TRAE 工具结果图片能力与 regular 输出发布/出站不一致、WorkBuddy Claude Messages 思考档丢失、StepFun 按量档位裁剪、千帆 Flash 强度档缺失、商汤通用低/中档缺失、千帆字符串端点误判等问题。Loomy/CodeArts/StepFun 兜底参数按最近目录重采，StepFun 旧缓存通过修订号失效。

## 0.9.27（2026-12-08）

- **千问办公思考档位按桌面声明全量发布**（用户报障「档位比官方少、默认不对」）：桌面 `chat-modes` 的 `thinking_policy.levels` 每个 level（**含 `auto`**）都带自己的 wire effort；旧实现只取 low/high 两档经 controls/automatic 间接映射，auto 对应的 wire 档（Qwen3.8 系 medium、Qwen4 Max / GLM / DeepSeek / Kimi high、Step5 / M3.1-Flash medium）不可手动选择，默认「自动」还省略 `reasoning_effort` / `reasoning_budget_tokens` / `enable_thinking`。现发布全部声明 wire 档（DSH 规范名），默认 = `default_level` 的声明值；目录缓存修订 `thinking-policy-2` 强制旧缓存重采。活体探针实证（8 变体、`max_tokens=200`）：`low/medium/high/xhigh/max` 与 `none+enable_thinking=false` 在旧推理入口均被接受；省略 effort 时上游自行兜底≈auto，但那不是声明。
- **上下文凭据核对无缺陷**：发布档位与默认与上游 `context_config` 一致（取 `token_count` / `is_default`；上游标签 `20k` / `50K` 是笔误，不采信）；出站 `context_length` / `max_input_tokens` 跟随 DSH 所选档。核对过程与探针边界写入 [MANAGED-CHANNELS §5](MANAGED-CHANNELS.md#5-千问办公协议要点) 与[发行对照](AGENT-PROVIDER-PROTOCOL-AUDIT.md)。
- 回归：`test/qwenwork-data.test.mjs` 新增 auto 声明值进可选档 / 成为默认 / 同值去重用例，设置用例改锁「恢复声明默认」；`test/qwenwork-channel.test.mjs` 锁声明默认档进入实际请求体（medium→budget 8192、xhigh→49152）。

## 0.9.26（2026-12-08）

- **百炼目录按官方支持模型名单做白名单**：兼容模式目录端点只回 `id`（无类型/参数字段），视频生成模型 `happywan`（2026-12-08 目录缓存真拉）命名又不以 `wan*` / `happyhorse*` 开头，曾被当成聊天模型发布。现在内置官方「支持的模型」名单：**只发布名单内「文本生成」模型，名单外一律不发布**（图像/视频/语音/决策模型及上游误暴露的未知 id 都被过滤）；**读磁盘缓存时也过一遍**（`catalog.restore` 返回 `null` 即丢弃），旧缓存里的被过滤行不会复活。完整名单已写入 `docs/APIKEY-CHANNELS.md`。
- 回归：`test/apikey-providers.test.mjs` 的百炼目录用例加入 `happywan`，并锁住 `catalog.restore` 对它的丢弃与对正常行的透传。
- **吸顶页头与列表卡片同形**（2026-12-08 用户截图反馈）：0.9.25 为修透底把页头改成不透明白底后，留下一块没有边框圆角的裸白矩形，灰底工作区里其他白框都有边框圆角，唯独它突兀。页头改为白底卡片（`--eac-border` 边框 + `--eac-r` 圆角 + 内边距），删掉与卡片下边框重复的底部分隔线和 tab 轨道线；提示条间距、forced-colors 边框与窄屏内边距同步。亮色 / 暗色 / 384px 窄屏实截核对。
- **统一生图工具的会话卡补登记**：宿主生图工具统一为 `image_generate` 后，客户端 keyed `tool.call.toolview` 键表仍只有旧三渠道工具名 + `image_read`，统一工具的结果卡静默落回通用卡（丢灯箱 / 复制 / 再生成）。键表补 `image_generate`（旧名保留供历史会话），契约写明「宿主注册的工具名必须在键表里」。全 UI 审计（设置页各分区、全局设置、药丸与弹层、图像卡三态 × 亮暗 × 宽窄）确认其余面无亮暗 / 窄屏缺陷。
- 回归：`test/account-row-ux.test.mjs` 锁页头边框 + 圆角；`test/web-client.test.mjs` 键表用例锁 `image_generate` 在列。

## 0.9.25（2026-12-07）

- **修复吸顶页头透底**（0.9.24 引入的界面缺陷）：页头、分区 tab 与操作提示的吸顶容器用了 `--eac-subtle` 当底色，而它只是 4% 色调（近乎透明），账号行与展开区内容会整片从标题、按钮、分区 tab 后面透出来。改用不透明的 `--eac-surface` 并加底部分隔线；forced-colors 下补 `CanvasText` 边框。
- **窄屏压紧吸顶区**：页头收成一行（标题过长省略、按钮变小），极窄屏隐藏状态灯（卡片上的状态点仍在），吸顶区只占「一行 + 分区 tab」。
- 回归：`test/account-row-ux.test.mjs` 断言吸顶底色必须不透明且不得用 `--eac-subtle`，并锁住窄屏不换行与极窄屏隐藏状态灯；`npm test` 1168 项通过。

## 0.9.24（2026-12-07）

- **设置页操作逻辑重做**（UX 审查后的全面整改，规则同步进 [设计规范 §1.3](DESIGN-STANDARDS.md#13-账号行的动作分层与状态表达)）：
  - **死路清零**：签到失败现在能点——宿主允许重试的确定失败直接显示「重试签到」；被上游拒绝或今天不收重试的，按钮旁写明原因。禁用原因一律印在控件旁（可见小字），不再只靠触屏上看不到的 `title`。
  - **高频动作进到行内**：签到、结果未确认时的「查询状态」、一次性登录奖励直接放在账号行；已完成的动作不再出现（状态已在标签里）。Loomy / MiniMax 面板顶部教用户「管理 → 签到」的提示删除。
  - **展开区分层**：额度明细 → 备注表单 → 维护动作 → 显示顺序 → 危险区（移除账号独占一行），不再九个同权重按钮混排。
  - **排序**：「账号与额度」新增「调整顺序」开关，开启后每行直接给置顶 / 上移 / 下移并显示一行说明，末位账号一次点击到顶（原来要逐行展开）。
  - **刷新入口**：页头改「刷新渠道」，账号区「刷新额度」、模型区「刷新目录」，同一屏不再有同名按钮。
  - **骨架**：页头、分区 tab 与操作提示一起吸顶（不透明底），页头新增「切换渠道」一键回到渠道网格，选完渠道自动把工作区带回视野；「全局设置」移到工作区下方，不再把工作区挤出屏幕。
  - **标签减负**：路由标签只留结论，实际服务的模型名移到副行。
  - 回归：新增 `test/account-row-ux.test.mjs`（行内动作 / 禁用原因 / 危险区分层 / 排序模式 / 骨架），同步更新受布局影响的既有断言。
- **签到与自动化账本的真实缺陷修复**：
  - **自管渠道漏传 `rejected`**：上游风控拒绝被记成普通失败并反复重发，界面也显示不出「上游拒绝领取」。适配器与公开状态现在原样带出。
  - **公开状态如实表达手动策略**：`retryable` = 有退避票据，或 `failed`/`inactive`/`ineligible` 且未被拒（原来只看退避票据，已提交但失败的账号在界面上被禁用且无解释）。
  - **手动重试不再留空窗**：把确定失败**原子换成**新预留（写临时文件 + rename）。旧实现先删后建，进程在窗口里退出后重启，自动路径会看到空账本再提交一次，违反「每业务日至多一次自动提交」。
  - **预留原子发布**：先写完整临时文件再排他 `link`；崩溃留下的空预留既读不出内容也不许删（删了就是重放）。
  - **跨实例并发**：手动重试的「读 → 换预留」在进程内按账本路径串行，两个调度器实例共用账本也只提交一次。
  - **账号级账本采纳旧按日账本时 `.confirmed` 也算既成事实**并保留提交前基线（原来状态页显示已完成、真正 run 起来却会再提交）。
  - **余额增长兜底只用于结果不明**：上游明确给出待结算 / 可领未领 / 活动未开启等结论时不得覆盖——CodeArts 多活动里 A 已到账会把仍在结算的 B 误判成整批已签并永久落票据。
  - **自动任务提交后抛错记 `pending` 而非 `failed`**：结果不明才能进只读核实收敛。
- **客户端状态同步**：
  - 写操作成功后递增写版本并在释放锁之后重读；在途读取期间的重读排队补一次，不再出现「操作成功但界面还是旧状态」。
  - 「刷新额度」与「刷新渠道」同时等同一个在途读取时排队串行，不再有一方误报失败。
  - 旧宿主路径的 `refreshLight` 增加写版本校验，写前取到的旧状态不会迟到覆盖。
  - 共用模式下宿主没有登记任务适配器的渠道明确声明「不支持」，不再渲染永远点不动的任务入口与死开关。
- **额度展示去重**（本轮一并发布）：WorkBuddy 的 `Credits` / `Extra credits` 是 `Total credits` 的组成部分，详情不再把同一个数说三遍（参考窗口 `aside` 不单独成条）；纯余额窗口（无上限、剩余恰等于账号余额）不与余额行重复成条；商汤赠送积分为 0 时不占一行。回归 `test/quota-pill.test.mjs`。
- 回归：新增签到账本 5 条（rejected 透传 / 无空窗 / 双实例并发 / `.confirmed` 采纳 / 预留原子发布）、余额兜底边界 1 条、并发刷新 1 条、界面 5 条；`npm test` 1168 项通过。

## 0.9.23（2026-12-07）

- **移除 Qoder 官方客户端 WASM，加密推理改为纯 JS 实现**（298 KB 的 `qoder-auth-wasm.wasm` 来自 Qoder 官方客户端内嵌模块，再分发许可不明确，不再随包分发）：
  - **逆向与验证**：请求体不是加密，而是「标准 base64 → 按 `n = floor(L/3)` 切三段倒序 → 自定义 64 字符字母表 → `=` 换 `$`」（14/14 样本与 WASM 输出逐字节一致，含中文、emoji、1KB JSON）；COSY 签名公式与既有 `qoder-cosy.ts` 同式（实测 WASM 签名 == JS 计算结果）。
  - **运行时鉴权字段**：tempKey = UUID v4（随机 16 字节**倒序**后设版本/变体位）去横线前 16 字符；`key` = RSA PKCS#1 v1.5 加密 tempKey（128 字节，随机量 109 = PS 长度吻合）；`encrypt_user_info` = AES-128-CBC（key = IV = tempKey）+ PKCS7 加密身份 JSON 原字符串。已用受控随机源解密验证明文逐字节一致。
  - **落地**：新增 `vendor/channel-pack/src/qoder-request.ts` 与 `lib/managed-providers/qwenwork-request.js`，替换原 `qoder-wasm.ts` / `qwenwork-wasm.js`；删除 3 份 wasm 文件、构建复制、pack 清单条目与再分发门禁条目；NOTICE 的「Qoder WASM 二进制」段随之移除（不适用 MIT 的第三方材料降为两类云知声提示词）。
  - 回归：新增 `test/qoder-request.test.mjs`（body 编码样本 / 鉴权字段格式 / 两渠道请求形状），`npm test` 1147 项通过。

## 0.9.22（2026-12-07）

- Loomy 将明确拒绝领取与要求用户进一步验证的情况分开显示。明确拒绝时不重试。

## 0.9.21（2026-12-07）

- **签到/每日积分修复与自动策略调整**：
  - **Raccoon「分到账却天天未核实」修复**：实测发放落账晚于触发回包数秒（异步结算），旧实现触发后立即读账单读不到 → 永久 pending。现在先认触发回包自带的 `daily_point_claim`/`point_grant_popups` 上游回执；无回执时有界只读重读账单（绝不重新触发）；今日账单已在则早退。新增只读核实 `raccoon.checkinStatus`（当日收入账单，绝不触发领取）并接进适配器 `verify`，手动「查询状态」可确认 pending。
  - **自动签到策略（用户决定，疑似自动轮询触发上游风控）**：自动路径每业务日每账号至多一次提交；当日已有任何记录即停手——退避票据到期不自动重试、pending 不自动轮询核实。手动触发可重试确定失败（failed/inactive/ineligible）；pending 永不重放（手动也只核实）；done 直接应答；跨日自动恢复。
  - 复核 Loomy 不同账号的领取结果，确认同一操作可能被拒绝、需要验证或正常完成。
  - 回归：新增 `test/checkin-policy.test.mjs`（自动一次即停/手动重试/pending 不重放/只读核实接线）、`test/raccoon-checkin.test.mjs` 异步结算与回执用例；既有 5 条旧自动策略用例改写为新策略断言。`npm test` 1138 项通过。
- Loomy 复核消费记录时发现时间差，迟到的结果不能覆盖其他账号或新一轮结论。
- 回归：`test/loomy-route.test.mjs` 扩至 24 条、`test/web-client.test.mjs` 新增路由合并/相位/在途旧读 3 条、`test/channel-contract.test.mjs` 相位白名单 1 条；`npm test` 1128 项通过。

## 0.9.20（2026-12-06）

- **未识别失败兜底换号**：账号×模型连续 **5 次**「未识别」错误（SERVER / TRANSPORT / CLIENT / UNKNOWN 等，含未被分类覆盖的额度耗尽文案）即强制冷却该账号 5 分钟并切下一个可用账号；成功一次即清零计数。修复「额度用尽但上游文案未被识别时，既不标记也不换号，重试反复撞同一个坏号」。
  - 覆盖：账号池渠道（Raccoon / TRAE 走通用轮换层，Qoder 自有循环三处出口）与自管渠道（Loomy / CodeArts / MiniMax Code / 千问办公等，非 429 失败出口）。
  - 限流 / 额度 / 认证 / 风控 / 排队 / 内容不支持 / 凭据缺失等已有专属路径的错误不参与兜底计数，避免与适配器内部换号叠加；单请求兜底换号上限 3 次；已产出输出后不重放。
  - 单账号池不触发冷却（避免「无号可用」）；冷却到期自动恢复，不是永久封号；测试替身与共用模式外部池按能力检测安全跳过。
- 回归：`test/quota-fallback.test.mjs`；`npm test` 1113 项通过。

## 0.9.19（2026-12-06）

- **设置页死入口与事实错误**：`consoleQuotaUrl` 收编进客户端快照（原先宿主透出、客户端漏收编），Agnes / 云知声 / 千帆 / 百炼 / Step Plan 的「打开控制台」与额度行链接恢复可用；百炼工具行改回自身能力（此前误用云知声的多模态文案）；没有控制台会话入口的渠道不再显示「未配置控制台会话」；图像类工具开关在全局「图像生成」关闭时就地标注。
- **误操作与可读性**：模型 id 截断放宽（订阅侧 `-p` 后缀不再被吃掉）；路由检测轮询补 `setInterval` 守卫（Loomy 账号分区曾整页崩溃）；「全部禁用」改二次点击确认；非手动选号模式下「优先使用」禁用并说明；参数保存就地反馈（保存中锁控件、失败原因留在编辑器内）；账号池补自定义输出上限输入；操作提示条吸顶。
- **规范要求的直达入口**：模型分区在无可用账号时给出「添加账号」；Raccoon 签到失败 / 待确认时提供「查询状态」。
- **反馈口径统一**：账号池写操作补具体文案（不再一律「已应用。」）；「刷新目录」如实说明是宿主后台采集；商汤保存 Key 后自动启用、无 Key 时标注原因；渠道关闭态写进卡片文字；切换渠道时保留同名分区。
- **无障碍与主题**：可访问名改用可见文字（管理 / 配置 / 刷新额度 / 确认面板）；触屏点击区域 ≥36px、输入框 16px；状态色与主按钮对比度达标；`color-scheme` 修正（暗色主题下原生控件不再发亮）；渠道卡网格支持上下键；全局设置区分「读取中」与「读取失败」。
- **文案与规范**：删除说明性段落与内部字段名，修正「在账号行点签到」的错误位置；设计规范 §1.2 关于 MiniMax Code 额度的条文对齐实现（额度为官方 `/status`、`/usage` 的真实读数）。
- 回归：`npm test` 1107 项通过。

## 0.9.18（2026-12-06）

- **账号积分用尽统一换号（对齐 magpie 策略）**：额度耗尽拒单统一转「账号级 429 + retry-after」，管理器冷却该账号并切下一个启用账号；此前 402/400 形态的额度拒单不换号，坏号一直挡在队首。
  - **MiniMax Code**：402/403/429 + 明确额度文案 → 账号级 429（内部弱引用标记判 scope）；冷却取上游 `Retry-After`，缺失则到 UTC+8 次日 0 点。无额度信号的 429 是频率限制，原样透传、不换号（不照搬 magpie「所有 429 都换号」的粗口径）。
  - **Loomy** 的历史实现区分余额不足与临时限流。
  - **千问办公**：额度码（110–119/122）→ 账号级 429 + 每日重置冷却；其余 429 频控不换号。
  - **WorkBuddy**：14018 / credits exhausted / 额度已用尽（整码匹配）纳入既有 429 换号循环；其它 400 不换号。
  - 账号池渠道（Raccoon/Qoder/TRAE）本就把额度耗尽记到 UTC+8 日界并换号，无需改动；CodeArts 暂无已核实的额度拒单码，不凭猜测添加。
- 契约与回归见 [自管渠道契约](MANAGED-CHANNELS.md#推理响应兼容)；`test/minimax-code-native.test.mjs`、`test/loomy-route.test.mjs`、`test/qwenwork-channel.test.mjs`、`test/workbuddy.test.mjs`。

## 0.9.17（2026-12-06）

- **修复 MiniMax Code「请求地址无效」**：pi-ai 恒走 Anthropic SDK 的 `client.beta.messages.create`，即使没有 beta 特性，SDK 也会给请求附加 `?beta=true`（2026-12-06 实测，带不带工具同样）；传输层此前按完整 URL 严格相等校验，把宿主正常请求整轮拒掉。现按 origin + pathname 校验、只容忍这一个已知 query；**出站仍用裸官方端点**（官方 mcode 不带该参数，不把 SDK 附加 query 转发上游），其它 path / query / host 一律拒绝。回归 `test/minimax-code-native.test.mjs`。

## 0.9.16（2026-12-05）

- **Raccoon 出站形态对齐官方（社区对照核查）**：`x-client-os-version` 增加平台一致性门控——宿主真实 OS 与声明平台（`desktop-windows-x64`）不一致时省略该头（Android proot / Linux 容器不再发 Linux 内核串冒充 Windows；省略是官方 `_clean_header_value` 的既有形态，不伪造版本号）。对照官方公开源码（Raccoon-Office/Box-Agent）复核 `X-RACCOON-Call-Kind` 词表：主对话循环不发该头、辅助调用按 `title_generate` / `context_summary` / `utility` 映射，现有实现正确，证据落档 [AGENT-PROVIDER-PROTOCOL-AUDIT.md](AGENT-PROVIDER-PROTOCOL-AUDIT.md)。
- **Raccoon 账号风控冷却**：上游明确宣判 200108/200109（HTTP 拒单或 SSE 错误帧）时，该账号落 3 小时全号冷却（上游文案「几小时后自动解除」），后续选号跳过已知被限制的账号；仅文案兜底命中不标记（防误伤）。不重试、不换号，错误仍原样 `PERMISSION_DENIED`。
- **Raccoon 思考 `off` 省略字段**：托管档位模型选「关闭」时不再发字面量 `raccoon_thinking_level: "off"`（官方 `unified_thinking_params` 关闭时返回空参数集；上游实测不认 `"off"`，发了也关不掉默认思考的模型），改为省略字段交服务端默认。`can_disable=false` 的手改残留仍退默认档。
- **TRAE 设备指纹每账号固定**：`machine_id` / `device_id` 登录时生成后原样携带、绝不轮换（官方设备身份稳定，周期性换值制造设备漂移、更容易触发风控）。移除 `DSH_TRAE_ROTATE_MACHINE_ID` 推理轮换开关、签到 9074 设备代次机制（`deriveRotatingMachineId` / `deriveCheckinDeviceId` / `traeUgHeaders` / 账号池代次读写）；`traeCheckinDeviceGeneration` 仅作为废弃字段兼容旧落盘数据。回归 `test/trae-auth-protocol.test.mjs`。
- **其余渠道核查结论（不改动）**：Qoder/Qoder CN（cosy 签名 + 本机真实 machine token）、千问办公（真实平台/架构头 + 官方 WASM）、MiniMax Code（逐项对照 mcode 0.8.2）、CodeArts（官方 AK/SK 签名）出站形态干净；WorkBuddy 的提示词剥离/隐藏链属「对齐官方的必要删减」，保持现状。

## 0.9.15（2026-12-05）

- Loomy 历史回归区分账号、渠道和范围不明的限流响应。
- **TRAE 流式与工具**：区分真实结束帧与截断。收到工具分片，或已经输出正文、思考、用量后，不再重放；不从残缺的流执行工具。按结构化错误分类，不从报错原文猜额度。修复 draft-3 工具参数的必填字段与对象根。
- **TRAE 登录与签到**：新授权使用 PKCE S256 和本地生成的 P-256 密钥；刷新时用原设备密钥签署本次请求，票据只发给对应的官方端点。网络失败、429、5xx 和缺少有效凭据的回包不触发跨端点重放。签到提交后没有明确回执则保留待确认，不再次提交。
- **Raccoon**：默认走官方浏览器授权并回到本机。免费/订阅共池续期去重，但不同 profile 不共享结果。账号级限流涵盖该账号的新模型，单模型限流按实际上游 ID 处理；风控与未知范围不换号。收入账单用游标分页，截断时保留已见发放证据。没有回执的登录奖励不因总余额上涨而记为完成，关闭自动领奖时登录不会自行领取。促销按有效期计算。
- **登录与续期**：Raccoon、Qoder、TRAE 按发起授权时的账号代次写回；旧回调不会覆盖或删除重新添加的账号。Qoder、TRAE 旧票的续期响应也不会覆盖或停用已更新的新票。登录失败不再记录回调地址或上游原文。
- **WorkBuddy**：轮换后的凭据写盘失败时保留待补写值；同一账号重新挂载后先补写，不重复兑换旧票，不同账号和 profile 隔离。浏览器登录轮询受取消信号、单次及总时限约束。
- **客户端发行基线**：QwenWork 更新到 2.4.5、Qoder CLI 更新到 1.1.106；WorkBuddy 正式归档仍为 5.11.3，更新日志 5.12.3 按灰度记录。

## 0.9.14（2026-12-05）

- **账号与凭据生命周期**：WorkBuddy 索引变更串行化并按 `uid + enterpriseId` 去重；managed 注销优先 `unset`，清理失败可恢复；账号池登录占位、昵称回填与续期写回均绑定账号代次/墓碑，旧回调不能覆盖新凭据或重建 secret；AccountPool 持久化成功后再提交内存。
- **模型设置真值**：TRAE 单模型 `maxMode` 重启后保留；API Key 参数发布失败按完整快照恢复；全局图像生成开关在宿主与客户端双向往返；损坏的提供方状态失败关闭且不覆盖。
- Loomy 修正会话有效性、错误提示和多账号状态隔离，未确认的签到保留待核实。
- **工具与兼容性**：云知声输入/输出边界、流式上传与响应限额；`image_read` 本地路径受图像开关与批准目录控制；远程 CDP 只读取指定域 Cookie 并校验回环 WS。
- **设置页**：WorkBuddy 负载与额度陈旧状态正确保留；停用账号不计可用额度；路由检测不锁全局 busy；账号备注草稿不被行内开关清空；短信等待防重复且取消不误报。
- **发布与工程**：公开分发前增加 NOTICE 第三方材料声明闸门，Qoder WASM 与两类云知声提示词单独注明来源、版权归属且不适用本项目 MIT；残留检查支持显式 git base 并进入 CI；停用账号退出签到名单；生命周期取消不再写下永久 pending。
- **Astra 回归复审追加**：模型参数按字段原子合并、旧租约跨代次保护、CDP 单连接会话、TTS 唯一回滚、短信流程定向取消、managed 跨实例共享队列与持久提交标记、MiniMax 令牌 CAS、WorkBuddy 基线可读性、备注码点限长。

## 0.9.14-local.5（2026-12-05，未发布）

- 补上全局路由设置，同步渠道与全局偏好。

## 0.9.14-local.4（2026-12-05，未发布）

- Loomy 修正路由报告，区分已检测与已核实的数量。

## 0.9.14-local.2（2026-12-05，未发布）

- Loomy 复测短信登录，修正验证阶段的状态丢失问题。
- Loomy 比对所选模型与消费记录，发现部分请求实际服务模型不同。

## 0.9.10（2026-12-04）

- Loomy 对照 2.0 客户端的短信登录与每日积分流程，修正历史实现差异。

## 0.9.9（2026-12-04）

- **修复小浣熊手机回环登录「操作失败」**：回环 redirect 按 RFC 8252 改用 `http://localhost:<port>`（与已在同机验证可用的 kiro 登录同构，手机系统浏览器对 localhost 回环导航兼容性最好），接收器同时接受 `127.0.0.1:<port>` 与 `localhost:<port>` 两个 Host，仍拒绝任何非回环 host（保留 DNS 重绑定防护）；监听仍只绑 `127.0.0.1`。

## 0.9.8（2026-12-04）

- **小浣熊（Raccoon）手机登录**：无图形桌面（手机 proot / 无头容器）时，`RaccoonAuth.startLogin` 自动改走官方回环授权码链路（`desktop_callback=loopback`，外部 https 授权页 → 服务端把 code 重定向回本机 `127.0.0.1`），不再依赖内嵌登录页与本机 Chromium；桌面环境保持原扫码 / 短信本地页。
- Loomy 的移动端登录评估发现，网页版本变化会影响兼容性。

## 0.9.7（2026-12-04）

- **手机登录兼容性**：MiniMax Code、千问办公、CodeArts 不再在 Node 侧硬拉起 `xdg-open`（手机 proot 无此命令）。登录地址统一经 `onUrl` 回传，由设置页的登录链接交给宿主打开系统浏览器；自动拉起只在可用时尽力而为，失败不影响设备码轮询 / 回环回调。

## 0.9.6（2026-12-04）

- **TRAE 控件去重**：支持 Max 的模型上下文大小由「Max 模式」开关唯一决定，模型参数与会话输入栏不再重复显示上下文档位，只保留 Max 三段；不支持 Max 的模型维持原上下文档位。

## 0.9.5（2026-12-04）

- **MiniMax Code 思考深度**：M3.1-Flash 与 M4 的模型参数与会话选择器新增思考深度（默认 / 低 / 中 / 高 / 极高 / 最大，取自目录 `effort_options`）。选定档位时出站只发 `output_config.effort`，与官方 `mcode` 一致；「默认」不发 effort，由服务端按模型默认。

## 0.9.4（2026-12-04）

- **MiniMax Code 额度读取**：账号行与额度药丸显示积分、M Plan 档位与到期，以及 5 小时 / 每周窗口剩余，接口与字段对照官方 `mcode` 的 `/status`、`/usage`。积分取 `op_credit_summary.total_remaining_amount`（拆出赠送与购买），不用工作区行里恒为 0 的 `opcredit_balance`。

## 0.9.3（2026-12-04）

- **发布流程修复**：CI 与 Release 的打包校验抽成共用脚本 `scripts/verify-pack.mjs`，`scripts/` 的放行范围改从 `package.json` 的 `files` 读取。旧规则手抄在两个工作流里，`files` 收录维护脚本 `check-client-releases.mjs` 后两边同时失败，v0.9.2 因此没有产出 Release 与 npm 版本。本版内容与 0.9.2 相同。

## 0.9.2（2026-12-04，未发布到 npm）

- **Qoder 中国版上下文与输出默认值**：默认上下文改为该模型声明的最大档（目录通常是 200K / 400K / 1M，默认取 1M），不再取目录 `is_default` 的 200K，用户不必逐个调大；仍可在模型参数里改回 200K / 400K。输出上限按「目录声明 → 官方模型规格 → 64K 兜底」给出，设置页始终有输出档位可选；默认输出预算从 32K 提到 64K（不超过模型上限）。
- **TRAE 单模型 Max 模式**：支持 Max 档的模型在模型参数与会话输入栏各有「跟随 / Max / 常规」三段开关，单模型设置优先于全局「上下文扩展」开关，缺省跟随全局。
- **TRAE 上下文扩展开关**：渠道分区新增「上下文扩展」（官方 Max 模式，默认开启）。开启后，目录标了 `max_mode` 的模型路由到 Max 档（`strategy=max`），上下文切到 1M，输出上限取 Max 明细；关闭后全部回到常规档。切换即时生效并刷新目录。仍支持用 `DSH_TRAE_MAX_MODE=0` 在进程级关闭。
- **MiniMax Code 鉴权与模型调用改为原生实现**：登录、推理与签到按官方 `mcode` 0.8.2 的协议形态由插件直接完成，不再需要本机安装 CLI 或交互终端。旧版账号需重新登录。
- Loomy 历史实现切换到 2.0，移除旧版路径。
- Loomy 修正登录后的额度读取错误。
- **修复 `check:residue` 的两处误报**（工具缺陷，不是代码缺陷）：① 注释剥离用 `replace(/\/\*[\s\S]*?\*\//g)`，源码里只要出现字符串内的 `/*` 就会从假起点吞到下一个 `*/`，把中间的真实声明一并抹掉 —— `qwenwork.js` 因此让 `let openLoginBrowser` 被误报成「已删除却仍被引用」；现在改用状态机剥离（`scripts/strip-comments.mjs`），跳过字符串、模板串与正则字面量。② 模块说明符参与标识符匹配，`from './sse-frames.js'` 让已删除的 `frames` 看起来仍被引用；现在检索前先抹掉 `from '…'` / `import '…'`。回归 `test/strip-comments.test.mjs` + `test/vendor-residue.test.mjs`。
- **AStudio 停止支持**：已确认封号情况严重。卡片隐藏，停止登录、推理、后台采集与自动化；保留实现以及原有账号、凭据和渠道设置，不做退役清理。
- Loomy 对照当日活动记录，确认可领取与已领取必须分开显示。
- **MiniMax Code（国内版）模型提供方**：DSH 可选 M3.1-Flash（512,000 / 1,000,000 上下文）及 M4（400,000 / 1,000,000）；1M 是用量较高的运行档位。推理默认关闭，原有签到账号不会自动启用。支持手动、自动签到，只认官方回执，不查余额。两个型号中只有 M3.1-Flash 可用签到赠分；[套餐窗口另见对照表](MANAGED-CHANNELS.md#6-minimax-code国内版)。
- **国内客户端版本核验**：新增 `npm run check:client-releases`，按六家厂商的七个公开发行组件对比；不安装、不修改请求版本。桌面、原生 CLI、灰度与历史协议各自取证，见[发行版本对照](AGENT-PROVIDER-PROTOCOL-AUDIT.md#国内客户端发行与接入版本)。
- **模型开关不会因部分目录被清除**：小浣熊在统一模式只取到一侧目录、隐藏订阅分组或没有该侧账号时保留原有偏好。Qoder CN 兼容新版 CLI 仅列名称的目录，只展示可确认的调用 ID，遇未识别格式不覆盖上次完整目录。
- **TRAE**：旧 SOLO 路由报 `4001` 时提示核对当前账号可用的模型，不再推断一定要绑定外部供应商；没有切换计费或改用融合版桌面身份。
- **千问办公**：先确认当前账号是个人账号再读取个人钱包。企业、商务或未知身份不再误发这次查询；钱包单独拒绝访问时，保留刚核实的登录态和总余额。
- **WorkBuddy**：模型目录明确表示不支持工具时，带工具的请求或历史在本地停止，不静默删工具、换模型或发起出站请求。设置页负载按本次账号和目录读取，不沿用上次或其他账号的繁忙度，也不因此阻止选择模型。

## 0.8.42（2026-12-03）

- **CodeArts 原生适配**：修复完整末帧比已输出增量多几个字时，DSH 漏掉结尾的问题。重复快照不重放，意外断流不计为成功；未新增推理网关。
- **429 冷却**：按上游 `Retry-After` 指定的秒数或 HTTP 日期计算等待时间。明确的零不再被误判为缺失，自管账号仍保留本地最短冷却。
- **第三方来源**：随完整插件附上已核对的许可原文、署名和[未核实事项](../NOTICE.md)，CI 与发布流程检查这些材料实际进入分发包。

## 0.8.41（2026-12-03）

- **DSH Go 统一额度**：聊天中跟随当前模型，也可浏览全部渠道和明细；只重读当前配置的公开快照。区分真实零值、暂无读数和旧数据，复制摘要时保留读取失败提示。修正小浣熊免费/订阅账号、WorkBuddy 积分、CodeArts 免费模型与商汤积分池的额度归属。
- **模型发布与选号**：更换 API Key 后，旧目录响应不再覆盖新套餐；Key 已保存但模型未发布时分别提示。自管渠道的账号在排队期间被停用或退出后，尚未发出的请求不再使用该账号。
- **设置页**：修复目录刷新失败仍报成功、保存后旧快照导致配置回弹，以及 WorkBuddy 账号修改成功却报错。临时登录地址不再进入持久缓存，渠道卡的状态小字在亮暗主题下更清楚。
- 本地回归 762 项全部通过；详见[工作区审查记录](PROVIDER-UX-AUDIT.md)。

## 0.8.40（2026-12-02）

- **商汤 Token Plan 账号密码登录（免浏览器）**：接入 vendor 已有的 OIDC 密码登录（密码本机封 JWE、明文不上网），手机/无头环境填控制台账号密码即可拿令牌读额度，refresh token 自动续期；密码绝不落盘。设置页新增「账号密码登录」表单与 `plan.loginWithPassword` RPC，复用现有 grant 存储/续期/额度读取。
- **渠道登录方式审计**：自管渠道（Loomy 扫码 / CodeArts OAuth / 千问办公 / AStudio）、WorkBuddy、账号池渠道已有「打开登录页」设备流，手机系统浏览器打开即可完成，无需贴 token；云知声/千帆/Agnes 额度仅认控制台会话（平台固有约束）；百炼 AK:SK、Step Plan 推理 Key 直读均已就绪。
- 回归：新增商汤密码登录（grant 落盘/密码不落盘/空凭据拒绝/失败不写/管理器路由/客户端动作）测试，全部 735 项测试通过。

## 0.8.39（2026-12-02）

- **百炼控制台凭据保存修复**：支持网站实际复制的「AK 换行 SK」、阿里云 CSV、带标签（AccessKeyId/AccessKeySecret）格式，归一化为 AK:SK；此前这些形态被丢弃导致永远保存失败。
- **CLI 网关参数修复**：AK 路径补上 `cornerstoneParam`（此前缺失，即使权限齐全网关也回 Bad Request）。
- **拒绝原因透出**：mint 与网关的上游错误码映射为可读中文指引——`NoPermission` 指明缺 `GenerateCLIAccessToken`，`NotAuthorised` 列出 Token Plan 完整三项授权（AliyunTokenPlanReadOnlyAccess + AliyunBSSReadOnlyAccess + 百炼账号管理页权限），`InvalidAccessKeyId`/`SignatureDoesNotMatch` 分别提示 Id/Secret 问题；不再笼统报「会话无效或已过期」。
- **verify 收紧**：错误信封（successResponse:true 但 data.success:false / 带 errorCode）不再误判为会话有效。
- 回归：新增归一化多形态、网关参数、错误信封拒绝、NotAuthorised/NoPermission 指引与保存路径透出测试，全部 731 项测试通过。

## 0.8.38（2026-12-02）

- **DSH Go 全渠道额度面板去冗余**：账号池与 WorkBuddy 多账号不再重复顶部总积分，只列账号余额；CodeArts / 千问办公多账号不再混入首号窗口明细。
- **单账号与窗口统一**：额度包只显示分项；单窗口不再重复窗口名，剩余/总额/重置按「标签带单位、数值不带单位」显示；WorkBuddy 单账号不再重复顶部剩余积分。
- **API 与商汤标签统一**：云知声等多窗口使用「5 小时 · 剩余积分」等短标签，Step / 千帆单窗口保持「剩余 Credit / 剩余积分」；商汤单窗口同样去重。
- 回归：新增账号池、WorkBuddy、CodeArts、云知声、商汤单/多账号与单窗口回归，全部 725 项测试通过。

## 0.8.37（2026-12-02）

- **控制台登录受限环境回退**：direct-chroot / 无图形桌面 / 无 CDP 环境不再直接失败，改为返回官方登录页与 `manual` 标记；设置页显示「打开登录页」和粘贴 Cookie 指引，保留原有验证与凭据保存流程。
- **桌面自动登录不变**：有图形桌面或远程 CDP 时仍自动拉起独立浏览器并收割 Cookie。
- 回归：新增无浏览器环境回传登录页、管理器手动回退与 Client 提示测试，全部 720 项测试通过。

## 0.8.36（2026-12-02）

- **DSH Go 额度面板进一步精简**：移除与顶部重复的进度条百分比；单窗口详情不再重复窗口名与比例，只显示「剩余 / 总额 / 重置」，单位并入标签。
- **多窗口保持可区分**：只有同时存在多个窗口时才加「5 小时 / 周 / 月度」短前缀，避免单窗口满屏重复「月度 Credit」。
- 回归：Go 面板布局与 Step Plan 分行详情测试更新，全部 717 项测试通过。

## 0.8.35（2026-12-02）

- **DSH Go 额度面板排版优化**：套餐名移到指标 caption，不再占大卡片；窗口详情拆成「剩余 / 总额 / 比例 / 重置时间」独立行，避免长数字换行混乱。
- **移除空账号卡片**：多账号信息合并进额度明细，单账号不再显示空的「暂无数据」列表。
- **状态与摘要精简**：正常状态不再重复套餐名；复制摘要包含完整分项。Step Plan 等 API 窗口统一使用单数 Credit 标签。
- 回归：新增 Go 面板布局与分行详情测试，全部 717 项测试通过。

## 0.8.34（2026-12-02）

- **DSH Go 当前模型识别修复**：从官方会话事件 `model/selection` / `request/header` 还原当前模型，不再依赖 Go 桥接里不可用的 `agent.model.current()`；模型切换或请求落地时立即重推面板。
- **全部渠道概览补全**：渠道摘要从 12 个扩展到全部 24 个预算内，Step Plan 不再被截掉。
- 回归：新增会话模型还原、模型切换事件与 Step Plan 概览回归，Go 面板清单与视图检查通过。

## 0.8.33（2026-12-02）

- **Subusage 上报可读性**：窗口标签改为「5 小时积分 / 周积分 / 月度 Credit」等可读名称，不再暴露 `monthly-credits` 等内部 ID；账号、渠道前缀只出现在池标题，元素标签不再重复。
- **主次额度分离**：云知声与商汤的赠送额度改为 `amount.role: "bonus"`，不再作为可触发 `rate-limited` 的窗口；WorkBuddy 参考窗口继续排除，主余额与窗口保持独立。
- **池标题精简**：账号池、WorkBuddy 与自管渠道的 `poolLabel` 只显示账号名，稳定哈希仅保留在 `pool` ID 中。
- 回归：新增上报名称、云知声赠送额度与商汤 bonus 回归，全部 713 项测试通过。

## 0.8.32（2026-12-02）

- **DSH Go 原生额度面板**：复用 Unified Router 的公开额度快照，在聊天页「插件」弹层、对话详情与全部功能中提供「统一额度」面板。跟随当前会话的 Unified Router 模型显示摘要；非 Unified Router 模型显示全部渠道概览。
- **原生面板与 Web 同口径**：有积分余额优先显示真实积分，纯比例窗口显示百分比；WorkBuddy Token 窗口不冒充积分，CodeArts 按免费/付费模型分流，Loomy / 千问办公显示总积分。展开查看完整数字、重置时间与估算标记，支持重新读取与复制摘要。
- **只读快照**：不读取凭据、不发起上游请求；没有 dshGo 桥接时不影响 Web 设置页与推理。
- 回归：新增 `test/go-quota.test.mjs`，覆盖 Step Plan、WorkBuddy、Loomy、CodeArts、账号池与全渠道概览。

## 0.8.31（2026-12-02）

- **Step Plan 额度改为真实 Credit + 百分比**：上游 `total` / `remaining` 优先于 `used_percent`，设置页显示 M Credits 与比例，额度药丸只显示比例、展开显示完整数字；小额非零显示 `<0.01M`，积分包缺绝对额度时使用独立 `pack-percent` 窗口。
- **全渠道额度显示统一**：设置页账号行、额度药丸与展开详情共用同一窗口投影；有独立积分余额的渠道优先显示真实积分并支持多账号汇总，纯比例或免费 Token 窗口显示百分比。窗口详情统一为「剩余 X / Y 单位 · Z%」，已用量、估算、重置与到期信息分开呈现。
- **CodeArts / Loomy / 千问办公摘要修正**：CodeArts 付费面显示积分余额、免费面显示免费窗口比例；Loomy 与千问办公不再被赠送比例覆盖总积分，多账号汇总显示总余额并取最旧组件更新时间。
- **WorkBuddy 额度语义修复**：Token 窗口不再冒充积分；参考窗口不进入 subusage 限流判断；`freeTierExhausted` / `estimate` 完整透传，软失败保留旧读数时保留原更新时间并丢弃已过期的估算窗口。
- **共享额度投影收紧**：API Key 窗口越界值归一、优先用剩余量反推已用量，坏行不再挤掉合法窗口；百分比最多一位小数，未耗尽不显示 100%。金额补千分位，时间统一按 Asia/Shanghai 显示。
- **药丸信息修正**：无真实调用命中时首行标「默认查看」；悬浮提示枚举全部主窗口，迷你条最多三根。
- 回归：全部 702 项测试通过。

## 0.8.30（2026-12-02）

- **全渠道模型规格系统性核对（真实凭据只读拉取，非逐个等报障）**：用本机凭据拉取 StepFun / 千帆 / 百炼 / Agnes / 云知声五家目录，逐条比对上游字段与插件产出。
- **StepFun（Plan + 按量）**：`stepfunRow()` 改为**上游字段优先**（`max_input_tokens` / `max_output_tokens` / `enable_vision_input` / `reasoning_effort_support_list`）。旧实现只读本地 `STEPFUN_SPECS`：`step-5-preview` 上下文被写成 1048576（上游 1024000）、输出 65536（上游 64000）；`step-5` 不在表里故 ctx/out 记 0、五档思考被砍成三档。`reasoning` 不再由 `efforts.length` 反推（`enable_reason=true` 但无档位表的 `step-gui` / `step-router-v1` 会思考）。`positiveInt` 改为 **function declaration**（提升）——原先 `const` 箭头函数在模块初始化阶段被 `fallback.map` 调用会 TDZ 报错，导致**全部 API Key 渠道无法加载**。
- **千帆按量**：精确排除专用 OCR `unlimited-ocr-2`（官方确有 chat 端点，但只服务文档解析），不扩大 type 过滤。
- **百炼按量**：精确排除决策专用 `decision-model` / `decision-model-preview`（官方明确不生成文本），不按 `TG` 标签扩大过滤。
- **Agnes**：`supported_endpoint_types` 为 `["systemone"]` 的内部模型（`agnes-sys1-1.0`）不再误纳入；空数组仍挡。
- 回归：新增 `test/stepfun-key-quota.test.mjs` 等；`test/apikey-*` 共 105 条全过。


## 0.8.29（2026-12-02）

- **Step Plan 登录拿不到 token → 套餐额度改用推理 Key 查（真实事故）**：浏览器登录依赖收割平台域 `Oasis-Token`，但上游登录态也可经服务端会话成立（官网 bundle 有 `userInfo` 探针与 `/auth/callback`），收割不到就一直等到超时。官方另有[《查询套餐用量》](https://platform.stepfun.com/docs/zh/step-plan/usage)：`GET https://api.stepfun.com/step_plan/v1/usage`，Bearer 鉴权，**用推理 API Key 本身即可读套餐额度**。现在 `stepfun` 规格声明 `keyQuota`（`credential: 'apiKey'`），`readApiKeyQuota()` 支持按 Key 取数，控制台会话与 `consoleLogin` 一并移除（粘贴兜底仍保留）。
- 顺带修 `apiQuotaPlan()` 的字符类：套餐名常含连字符（`Token-Pro-季付-官方原价`），旧正则不含 `-`，整条套餐名被静默丢弃。
- 回归：新增 `test/stepfun-key-quota.test.mjs`（4 条，含 2026-12-02 真拉响应脱敏样本）；`test/apikey-providers.test.mjs`、`test/apikey-channel.test.mjs` 的 Step Plan 用例改为新口径。

## 0.8.28（2026-12-02）

- **小浣熊合并后仍显示「体验版」（真实事故）**：统一模型模式开启后，卡片标题仍是「Raccoon 体验版」，额度药丸标题同样带套餐后缀。合并的语义是「一个模型面」，标题里留套餐后缀会让人以为只服务免费账号（账号行的「体验版」标签本就有 `!unifiedModelsOn` 守卫，标题这条漏了）。现在渠道可用 `caps.unifiedTitle` 声明统一模式标题，provider 暴露 `titleFor(state)`，设置页卡片/页头与额度药丸都走它；规格表标题不变（共用模式仍需区分两侧）。
- 回归：新增 `test/raccoon-unified-title.test.mjs`（4 条）。

## 0.8.27（2026-12-02）

- **模型选择器显示裸 id 而非显示名（真实事故）**：设置页与模型选择器都按 `model.name` 渲染，而 API Key 渠道的行构造器（`agnesRow` / `qianfanRow` / `bailianRow` / `stepfunRow`）在策展表查不到时回落 `name: id`，于是选择器出现 `agnes-9.9-new`、`step-1o-turbo-vision`、`lingdt-3.0-flash` 这类技术串。本机快照实测 name==id 的比例：bailian-api 100/110、qianfan-api 12/18、stepfun-api 5/9。现在统一回落 `readableModelName(id)`（与 `lib/apikey-channel.js` 的目录缓存兜底同一口径）；千帆的 `model_name`、百炼的 `name` 仍优先。WorkBuddy 与自管渠道本就 `readableModelName(id, name)`，不受影响。
- 回归：新增 `test/apikey-display-name.test.mjs`（4 条，含「所有 API Key 渠道都不产出 name==id」的兜底断言）。

## 0.8.26（2026-12-02）

- **StepFun API 按量模型列表参数不对（真实事故，两个缺陷）**：2026-12-02 用真实 Key 拉 `/v1/models`（39 条）逐条核对，发现：
  - **chat 判据用的是词元黑名单，而非上游权威字段**。上游每条带 `model_type`（`大语言模型` / `语音合成` / `语音识别` / `实时语音`）与 `supported_protocols`。旧实现的黑名单误伤 `step-gui`（`大语言模型` + `supported_protocols:["chat","messages","responses"]`，被 `gui` 词元挡掉），也漏判无 `model_type` 的 `dr-search-api` / `search-image`。现在**上游字段最先判**：`model_type` 非「大语言模型」→ 排除；`supported_protocols` 明确列出时必须含 `chat`；两者都缺时才退回本地清单与词元表。
  - **完全忽略上游规格字段**。上游逐条给 `max_input_tokens` / `max_output_tokens` / `enable_reason` / `reasoning_effort_support_list` / `enable_vision_input`，旧实现只用本地策展表，于是表外模型（如 `step-1o-turbo-vision` 实测 32K 上下文 + 支持图片）ctx/out 记 0、图片能力丢失。现在**上游字段优先**，缺字段才回落策展表（不记 0）。
- 回归：新增 `test/stepfun-catalog-params.test.mjs`（6 条，含真拉字段断言）；`test/apikey-providers.test.mjs` 的 `step-3.5-flash-2603` 档位断言按上游真值更新为三档。

## 0.8.25（2026-12-02）

- **千帆 API 模型列表参数不对（真实事故，两个缺陷）**：2026-12-02 用真实 Key 拉 `/v2/models`（27 条）逐条核对，发现：
  - **`context_length` 是「输入+输出」的总预算，不是纯上下文窗口**。`ctx - max_tokens` 逐条恰好等于原厂窗口（1179648-131072=1048576、1441792-393216=1048576、294912-32768=262144、2097152-1048576=1048576、407552-65536=342016、248832-65536=183296）。旧实现直接拿 `context_length` 当窗口，**高估了一个输出预算**（1.375M 而非 1M），设置页的上下文分段与预算校验随之偏松。新增 `qianfanContextWindow()` 做减法，`max_tokens` 为 null 时退回原值（不编造）。
  - **`type` 词表比「chat」宽**。实测分布：`chat`(11) / `multimodal`(3) / `image2text`(4) / `embeddings`(6) / `text2image`(1) / `video`(2)。`multimodal`（`glm-5.3-flash`、`deepseek-v4.1-flash-1017`）与 `image2text`（`qwen3.5` 系列）**都是 `/v2/chat/completions` 上的对话模型**，旧实现只认 `chat` 会把它们整条丢掉 —— 27 条里只剩 11 条。现在 `QIANFAN_CHAT_TYPES = {chat, multimodal, image2text}`，embeddings / text2image / video 仍被挡。
- 回归：新增 `test/qianfan-catalog-params.test.mjs`（5 条，含真拉数值的减法断言与 type 分组断言）。

## 0.8.24（2026-12-02）

- **百炼 API · 按量无法保存 API Key（真实事故，真正的根因）**：官方[《Base URL 总览》](https://help.aliyun.com/zh/model-studio/base-url)明确按量付费有 DashScope 共享域名（`dashscope.aliyuncs.com`，接受**任意工作空间**的 API Key）与业务空间专属域名（`<workspace-id>.cn-beijing.maas.aliyuncs.com`）两种。旧实现**只**接受 `工作空间 ID:API Key` 形态，于是最常见的裸 `sk-…` Key 被本地校验直接挡掉；校验提示又被宿主通用 catch 吞成「操作失败。」，用户反复重填同一个格式也永远存不上。现在 `bailianWorkspaceConnection()` 两种形态都接受：裸 `sk-…` → DashScope 共享域名，`llm-…:sk-…` / `ws-…:sk-…` → 业务空间专属域名；错误文案改为「请输入百炼 API Key（形如 sk-…）」，并同步进宿主白名单。
- 回归：`test/apikey-input-notice.test.mjs` 改为覆盖「裸 Key / 工作空间形态都接受 + 坏形态给可行动提示」。

## 0.8.23（2026-12-02）

- **模型行的输出上限在自管 / API Key 渠道被静默丢弃**：`modelWire` / `modelView` 只认 `maxTokens`，而这两类渠道的 `modelTokenBudget()` 产出的是 `maxOutputLength` —— 字段名不一致导致输出上限**不报错地消失**，设置页看不到这一项。现在契约层两个字段名都接受（`maxTokens` 优先，回退 `maxOutputLength`）。
- **三个按量渠道的思考档位为空**：目录解析都没声明 `efforts`，设置页因此没有思考档位可选。现在千帆按量按官方《深度思考》支持清单逐条声明（`QIANFAN_API_EFFORTS`）：ERNIE Flash 含 off + 三档、ernie-light-dt-1.0 四档、deepseek 系列 high/max、glm-5.3 / 5.3-flash 仅开；表外模型保持无档位（不猜）。StepFun 按量沿用自家规格表；百炼按量官方未给逐模型档位表，保持不声明。
- 回归：`test/apikey-providers.test.mjs` 的 ERNIE 用例改为覆盖 off / 三档 / 「仅支持开启」模型收到 off 不发字段 / 表外模型无档位。

## 0.8.22（2026-12-02）

- **百炼 API Key 无法保存（真实事故，0.8.20 未修净）**：根因不在凭据写入，而在**宿主把所有异常压成「操作失败。」** —— 百炼按量要求「工作空间 ID:API Key」形态，`bailianWorkspaceConnection()` 抛出的可行动提示被通用 catch 吞掉，用户只看到「操作失败。」，反复重填同一个格式错误的值，永远保存不上（本机快照实测 `bailian-api` 的 `hasApiKey` 为 `false`）。现在宿主按**白名单前缀**透出本插件自己的输入校验文案（不含凭据、不含上游响应），其余错误仍走通用文案。
- **StepFun API · 按量模型列表混入非 chat 模型**：本机实测上游 `/v1/models` 返回 15 条，其中 8 条是音频 / 搜索 / GUI / 生图检索模型（`step-audio-2`、`step-1o-audio`、`dr-search-api`、`step-gui`、`search-image` 等）。旧前缀表只匹配 `stepaudio` 这类无连字符写法，漏掉带连字符的形态。现在按**词元**匹配（连字符 / 下划线 / 点切分后比对）并补明确清单，Plan 与按量共用同一判据；15 条 → 6 条 chat 模型。
- 回归：新增 `test/apikey-input-notice.test.mjs`（5 条，含本机真实 15 条 id 的过滤断言与宿主文案白名单断言）。

## 0.8.21（2026-12-01）

- **WorkBuddy「Hy4 flash」免费档仍是独立模型（真实事故，0.8.20 未修净）**：0.8.20 只删了离线兜底表里的 `hy4flash-free`，但设置页读的是上游 `/v3/config` 的真拉目录 —— 上游同时下发两行（`hy4flash-free` rate 0、`hy4flash` rate 0.03），兜底表压根没被用到。现在 `collectModels()` 过 `mergeFreeTierRows()` 把 `<base>-free` 折叠进 `<base>`：保留付费行的身份与规格，标 `freeTier: true` 表示「有免费额度面、用尽后自动按付费价继续」，不谎报 `free`；没有付费孪生的 `-free` 条目原样保留，不猜孪生。**读磁盘缓存时也过一遍**，旧缓存里那两行是折叠逻辑加上去之前写的。
- 回归：新增 `test/workbuddy-free-tier.test.mjs`（6 条，含一条用本机真实缓存形状：17 行折叠为 16 行、`hy4flash` 只出现一次）。

## 0.8.20（2026-12-01）

- **百炼 API Key 无法保存（真实事故）**：`apikey.setKey` 先写凭据、再拉目录/发布适配器；发布环节抛错会让整个调用失败，于是**凭据已落盘却报「操作失败」**，用户反复重填也无效。现在「已保存」与「已发布」分开：凭据写成功即返回 `{hasApiKey, published}`，发布失败只记警告并回 `published: false`。
- **三个按量 API 渠道（StepFun / 千帆 / 百炼）拉不到模型**：目录端点普遍只回 id，缺上下文/输出是常态。新增 `lib/pi-ai-catalog.js`（宿主 `@earendil-works/pi-ai` 的 38 条原厂规格，由 `scripts/gen-pi-ai-catalog.cjs` 从 asar 生成）按「只补上游缺的字段、不跨 provider 逐字段取最大」核对。同时修掉三处解析缺陷：千帆 `type` 是可选字段（旧写法把省略该字段的在线对话模型整条丢掉）、千帆 `endpoints` 形态不定（旧 `includes` 子串匹配既漏判也误收）、百炼分页字段回字符串时 `page + 1` 得 `"11"`（永远翻不到第 2 页）。
- **千帆 ERNIE Flash 思考方言**：官方口径（2026-12-01 直读官方 HTML）为三档 `low/medium/high`、默认 `high`、默认开启思考，且不建议同时使用多个思维链控制参数。按量渠道改为**单参数**：默认档只发 `thinking:{type:'enabled'}`（不依赖服务端默认值），`low`/`medium` 只发 `reasoning_effort`，`off` 才发 `disabled`。
- **WorkBuddy 免费档不是第二个模型**：免费是**该行此刻的价格**（上游 `credits` 为 `x0.00` / 促销 `discountedCredits`），不是并列的 `*-free` id —— 兜底表里的 `hy4flash-free` 已删（dsh-connect-workbuddy 5.35.1 同结论）。免费额度用尽后自动按付费价继续并提示，账号行显示「免费额度已用尽 · 已转付费」。
- **WorkBuddy 模型负载**：目录刷新后顺带问一次上游 `POST /v2/chat/busy`，把 `idle`/`normal`/`busy`/`congested`/`unavailable` 贴到设置页模型行。**只存内存、不落盘**（目录是跨重启的事实，负载是那一分钟的事实）；探针失败静默（国际网关实测 404），目录照常发布。选择器徽标槽只放倍率/免费，负载不进。
- **千问办公「PI-AI Error 返回了错误的工具参数」（真实事故）**：流规范化只在 `finish_reason === 'tool_calls'` 时导出工具，上游以 `stop`/`length` 收尾（千问办公实测会）就把整轮判成损坏。现在收尾词表与 pi-ai 的 `mapStopReason` 对齐（`tool_calls` 与 `function_call` 都算），参数完整时无论上游给什么都导出并把收尾改写成 `tool_calls`；明确以工具收尾但参数残缺仍必须拒。
- **生图工具合并为一个 `image_generate`**：原先 Agnes / 百炼 / 商汤各注册一个工具（`agnes_image_generate` / `bailian_image_generate` / `sensenova_image_generate`），工具数随渠道线性增长。新增 `lib/image-registry.js` 作为渠道侧图像能力注册表，渠道只声明**数据**（模型 / 尺寸档 / 比例档 / 请求构造），宿主注册唯一工具，`model` 参数形如 `provider/model` 并按当前可用渠道现算。**两个开关同时成立才出图**：全局「图像生成」+ 单渠道「渠道模型开关」。
- **图片卸载（IMAGE_OFFLOAD_REQUIRED）透传审计**：核对宿主 `@deepseek-ai/dsh-compaction-image-offload` 契约，确认本仓库各包装层均原样透传 `failure.offloadImages`（全树无 `new LlmError(` 重建点），并补 4 条回归锁死该契约。详见 [IMAGE-OFFLOAD-REQUIRED.md](IMAGE-OFFLOAD-REQUIRED.md)。
- 回归：新增 `test/image-generate-unified.test.mjs`（5 条）、`test/image-offload-passthrough.test.mjs`（4 条），扩充 `test/apikey-channel.test.mjs`、`test/apikey-providers.test.mjs`、`test/qwenwork-stream.test.mjs`、`test/workbuddy.test.mjs`、`test/agnes-image-tool.test.mjs`。

## 0.8.19（2026-11-30）

- **Agent 渠道风险提示升级为警示红**：所有 Agent 渠道的「模型提供方」开关统一改为红色警示块（`--eac-danger` 文字 + 淡红底 + 左侧红条），文案改为「通过第三方客户端调用，极有可能触发平台风控、限制调用或封号，使用后果自负。」AStudio 与 Loomy 依赖网页会话和模拟客户端形态，风险最高；风险提示只有一条全局文案，不按渠道分级，API 组仍不显示该提示。
- **文档同步**：README 新增「风险提示」小节；[设计规范](DESIGN-STANDARDS.md) 写清警示红与「使用后果自负」的文案规则；[提供商清单](providers.md) 与 [自管渠道契约](MANAGED-CHANNELS.md) 在 AStudio / Loomy 条目下补充风险说明（AStudio 的 `401 API_KEY_DISABLED` 永久停用与 Loomy 的出口 IP 风控）。
- 回归：`test/web-client.test.mjs` 风控提示用例新增「极有可能…封号」「使用后果自负」文案与警示红样式断言，覆盖全部 Agent 渠道。

## 0.8.18（2026-11-30）

- **浏览器登录支持复用已运行的浏览器**：新增 `UNIFIED_ROUTER_CDP_URL=ws://127.0.0.1:<port>`（只接受回环地址，配 `ssh -L <port>:127.0.0.1:<port>`）。设置后不再拉起本机 Chromium，只连对端 CDP 收割 Cookie，也不接管对端进程；无图形桌面（proot / 纯终端 / 容器）里这是唯一无需本机浏览器的自动路径。商汤的 OAuth 回调模式同样可用（找不到 `about:blank` 页时自动新建）。
- **受限运行时自动加启动参数**：检测到 proot / 容器（`PROOT_TMPDIR` / `container` / `/.dockerenv` 等）时追加 `--no-sandbox` / `--disable-setuid-sandbox` / `--disable-dev-shm-usage` —— 此前 Chromium 沙箱起不来会立即退出，表现为「闪退」后登录一直转圈。
- **AStudio 支持只粘网页会话**：粘贴 `ssoSessionId=…; account_id=…` Cookie 串或裸 `ssoSessionId`（UUID）即可，插件先调 `auth/bearer-token` 换取推理 Token 再校验目录；只给 `account_id` 或只给 `token` 仍不支持。
- 无图形桌面时的报错文案改为给出两条出路（设置 `UNIFIED_ROUTER_CDP_URL` 或改用粘贴凭据 / Cookie），不再只提示「无图形桌面」。

## 0.8.17（2026-11-30）

- **移除「云知声 API · 按量」卡片**（`unisound-api`）：规格、客户端卡片登记与对应测试一并删除，设置页从 18 张卡片降为 17 张（API 组 10 → 9）。云知声 U Plan 卡片、控制台会话与六个多模态工具（`lib/unisound-tools.js`）保持不变，仍用 `UNIFIED_ROUTER_UNISOUND_API_KEY`。
- 按维护者选择**保留本机磁盘数据**：不加入 `RETIRED_CHANNEL_IDS`，已有账号、模型黑名单与目录缓存留在原处，重新接入时可复用；凭据引用 `UNIFIED_ROUTER_UNISOUND_STANDARD_API_KEY` 成为孤儿条目，不再被读取。

## 0.8.16（2026-11-30）

- **AStudio 目录补齐 `clientVersion` 请求头**：上游 `model-manager/models` 不带该头时只回 6 条，带 `clientVersion`（桌面端由 `withClientVersionHeaders` 自动附加）才回完整 9 条 —— 此前 `zhipu/glm-5.3`、`zhipu/glm-5.3-flash`、`xdeepseek-flash-in` 三条整个不出现。兜底表按 2026-11-30 真拉重采为 9 条，目录缓存版本递增使旧 6 条缓存自动失效重采。
- **AStudio 账号被封不再让整轮对话失败**：上游对个别账号返回 `401 API_KEY_DISABLED`（账号因违反平台使用规范被停用，重新登录也解不开）。此前该 401 直接抛给会话，池里轮到坏号就整轮报「API 错误」。现在按账号冷却 10 分钟并自动换到下一个可用账号；普通凭据过期仍是原来的 401，不触发换号。
- **AStudio 世代归一补 5.3 系列**：`zhipu/glm-5.3` / `zhipu/glm-5.3-flash` 归一为 `glm-5-3` / `glm-5-3-flash`，否则品牌前缀让版本解析认不出，「旧版」标记会漏掉 GLM-5.2 → 5.3 这一跳。

## 0.8.15（2026-11-30）

- Loomy 复核用量记录时区分等待响应、等待入账和未核实。
- 渠道页头「刷新」等当前渠道的账号、订阅、额度和目录重新读取完成后再更新界面，区分全部成功和部分失败。独立的「刷新额度」不变。
- 多账号列表「管理」内可上移或下移。顺序保存在当前浏览器，不改自动选号。
- 阶跃、千帆、百炼和云知声新增独立按量 API 卡片，不和 Plan 混用凭据或额度。修复 Step Plan 控制台登录状态回填。
- 云知声 U Plan 与 Qoder 中国版显示上游确认的套餐；AStudio 会员信息查询成功但积分失败时仍保留已确认套餐。
- AStudio 不再把桌面目录或错误回包补成可调用模型，清理旧版目录缓存，并区分模型凭据失效与网关拒绝授权。

## 0.8.12（2026-11-30）

- Loomy 对照任务与对应账单，发现迟到记录、历史缓存、时间精度均可能影响核验。修复了旧记录被误当作本次结果的问题。
- 对照本机客户端发现版本差异，单次成功不足以证明长期兼容性。
- 补充 Loomy 历史回归，覆盖账单时间精度、记录关联和登录失效时的处理。

## 0.8.7（2026-11-29）

- **渠道升级迁移**：恢复有账号且未显式设置的旧渠道；保持新装默认关闭与用户显式关闭。账号读取失败不写完成标记，下次启动重试。
- **Loomy**：路由检测与账号行状态保持一致。
- **千帆 Token Plan**：只发送各模型支持的思考参数；关闭思考时不再发送通用 `reasoning_effort`。ERNIE 5.5 Flash 支持关闭和低、中、高档，默认高。
- **千帆预算**：保守采用国内文档的百万上下文口径；Flash 默认输出为 65,536，规格上限另行校验。已知模型的设置和出站请求不会超过对应上限，旧目录缓存自动应用新规格。不同文档对部分旧版 DeepSeek 的输出上限不一致，暂保留原有保守值。

## 0.8.6（2026-11-29）

- 在当时版本重新评估 Loomy 的账号登录、目录、额度和推理能力。
- **接入千问办公（QwenWork）个人版自管渠道**：浏览器设备码授权登录（PKCE S256），也可粘贴 device token；`qwork` 目录走 COSY 签名；个人版三档积分（每日 / 月度 / 长期）与剩余额度；推理用 `qoder-auth-wasm` 加密请求并解包嵌套信封流。无离线兜底目录、无签到。
- **思考循环保护完整设置项**：「全局设置 → 思考循环保护」分区提供自动续跑上限（不续跑 / 1–5 次）、监控事件广播开关与检测阈值表单（检测窗口、暂存/切断阈值、周期与子句池参数、重复占比），即点即存、无需重载插件，并支持一键恢复默认。广播默认关闭，负载只含元数据。
- **小浣熊订阅面开关修复**：Raccoon 卡片上的「思考循环保护」分渠道覆盖此前对订阅面（`raccoon-pro`）推理不生效——订阅面调用时 provider 为 `raccoon-pro`，写进 `providers.raccoon` 的覆盖查询不到。现在家族子面自动继承主卡片覆盖（子面自身覆盖优先）。
- **修复 WASM 内存泄漏与崩溃**：千问办公与 Qoder 的加密推理每条请求泄漏一个 WASM `QoderContext` 及请求结果内存（线性泄漏），且在 `memory.grow()` 后读取结果会因 detached ArrayBuffer 崩溃。现在逐次释放并修正读取时序（40 次 8KB 请求实测内存零增长）。
- **千问办公配额读取修复**：配额读取响应取消信号、并发请求时一侧 401 与另一侧 500 不再漏判登录失效、200 SSE 空 body 不再导致下游崩溃；并发 token 刷新按渠道实例隔离且不被单个调用方取消干扰。
- **Agent 提供方显式启停**：账号池渠道把提供方开关独立落盘（缺省关闭），关闭阻止全部出站且不覆盖账号与模型偏好；WorkBuddy 与自管渠道同样默认关闭、关闭即卸载推理适配器，启用需在「渠道」分区显式打开。提供方开关行提示平台风控风险。**升级后原有 Agent 渠道均为关闭状态，需要在各渠道的「渠道」分区打开一次模型提供方**（旧版没有独立开关字段，按安全口径一律落回关闭）。
- **WorkBuddy 多账号与目录**：索引化管理多账号（上限 8 个）、逐账号凭据与续期隔离、429 自动轮换；账号页增加统一的「刷新额度」按钮，等待宿主采集完成后立即回读。
- **签到查询更诚实**：CodeArts 与 AStudio 的只读签到查询区分「状态读取失败 / 可领未领 / 待结算」，查询失败不再伪装成「可领未领」，已提交待结算不再误报失败；一路读数失败但另一路已证实入账时按入账证据报告。
- **Loomy 登录与过期处理**：取消登录正确清理超时定时器与本地服务器连接；过期凭据（HTTP 401）正确识别为登录失效且不再请求上游。

## 0.8.5（2026-11-28）

- **全局设置**：在渠道卡片下方集中管理额度上报、智能选号和四项自动化默认值。额度上报不再放在小浣熊的渠道页。
- **设置保存**：额度上报开关重启后保留；保存后立即读取设置时显示新值。
- **渠道自动化**：自动签到、自动领取奖励、自动完成任务和思考循环保护统一使用「跟随全局 / 单独开启 / 单独关闭」。跟随时显示实际开关状态，修改全局默认值不会覆盖渠道的独立选择；手动领取、执行和查询仍可使用。

## 0.8.4（2026-11-28）

- **CodeArts**：模型列表和选择器显示目录返回的积分倍率；同一模型有不同计费档时显示区间。额度缺失时保持未知，明确的 0 照常显示。
- **小浣熊**：统一模式下，订阅独有模型直接走订阅账号；两侧共有的模型仍优先使用免费账号。统一与独立模式分别缓存目录。
- **AStudio / CodeArts**：手动模式按账号列表顺序选号；较晚返回的旧目录不覆盖较新的刷新结果。
- **WorkBuddy / 订阅用量**：修正已用百分比；超过接收上限时标记部分数据；确认渠道已无账号后撤回旧卡，读取失败时保留上次结果。
- **自动任务**：确认奖励或任务到账后立即通知设置页刷新状态。

## 0.8.3（2026-11-27）

- **额度推送按渠道拆源**：`source` 改为 `unified-router-<provider>`，每个渠道一张卡、卡标题是渠道名，条目才是账号名（此前所有渠道挤在一张卡里，接收端只看到一串账号名、无法识别 provider）。
- **新增全局开关 `quotaIngest`（默认关闭）**：设置页「向 subusage 推送额度：关 / 开」，开启后立即推一次；默认关闭，避免一次往接收端塞入多张卡。
- **推送频率与药丸/快照刷新对齐**：由 5 分钟改为 60 秒（宿主采集周期 `SNAPSHOT_INTERVAL_MS`）。
- 没有条目的卡不再产出（接收端 `parseIngestPayload` 会拒收空载荷，推过去只是白写日志）。
- 回归 `test/quota-ingest.test.mjs`（15 条，含拆源与开关口径）。

## 0.8.2（2026-11-27）

- **向 subusage 推送额度（ingest 被动接入）**：新增 `lib/quota-ingest.js`，宿主启动 20 秒后与每 5 分钟把**已采集的公开快照**翻译成 QuotaEntry 元素，经 `ctx.get('subUsage').ingest()` 推给 dsh-subusage（契约见该仓库 `docs/ingest-handoff.md`）。覆盖账号池（`credits.balances`）、商汤（`plan.snapshot` 的 `quota.pools`，带 5h/7d 周期与绝对 `resetAt`）、自管多账号（`managed.snapshot`）、WorkBuddy（额度窗口）与 API Key 渠道（`apikey.snapshot` 的 `quota` / `balance`）。**只消费快照、不发任何上游请求**；服务缺席静默跳过，推送被拒记一条 warn。
- **推送口径按独立复核收紧**：`receivedAt` 取保留项里**最旧**的数据时间（新快照不能把旧额度洗成 fresh）；`resetsAt` 由数据时间 + 相对值或上游绝对时间推出，不随推送时刻后移；控制台余额 0 优先且不借 API 的 USD/CNY 单位；`quota` 非 ready 仍报 API 余额；窗口带 `pool` / `poolLabel` / `poolScope:'independent'`，同渠道多账号不再合并；原始百分比 ≥100 才写 `status:'rate-limited'`（展示值夹到 ≤99.9，取整不造假限流）；id 用稳定短哈希、自由文本过秘密闸门、超 60KB 逐步丢尾并标 `partial`。
- **额度增长确认覆盖账号池**：宿主额度读取原先只认数字 `balance`，账号池的 `balance.total` 与 WorkBuddy 的窗口都不认，导致这些渠道永远拿不到基线。现在支持账号池总额；WorkBuddy 因窗口混着试用积分 / Token / 百分比、且有 429 合成的 0 余额，**保持未知**（否则合成额度消失会被误判成签到到账并永久确认）。
- **TRAE 缓存命中量夹取**：命中量不可能超过 `prompt_tokens`，上游异常时夹到 prompt，`inputTokens = prompt - cached`，可信 0 照常下发、未知才省略字段。
- 回归 `test/quota-ingest.test.mjs`（14 条）+ `test/trae-cache.test.mjs` + `test/web-client.test.mjs`。

## 0.8.1（2026-11-27）

- **TRAE 缓存命中率统计修复**：上游自 2026-10-27 起不再下发缓存命中计数——同前缀连发多次，`cache_read_input_tokens` 恒 0、`metadata.prompt_cache_pool_record` 恒 `null`，但账单显示同前缀第二次仍便宜约 3 倍（缓存真实生效、只是不上报）。适配器原先只认 3 个字段名、取不到就按 0 计，于是命中率恒为 0%。现在：① 候选字段扩到 6 个读取 / 4 个写入（Anthropic、OpenAI、DeepSeek 与 camelCase 命名）；② 解析 `metadata` 的缓存池声明，0 只在上游明确挂了缓存池时采信，否则按未知省略字段，不替上游编造 0%；③ 解析逻辑抽成纯函数 `vendor/channel-pack/src/trae-cache.ts`。设置页 TRAE 模型分区同步显示一行状态「缓存命中率：上游未上报（按 0 计）」。回归 `test/trae-cache.test.mjs` + `test/web-client.test.mjs`。
- **签到/领取的「待确认」可以用额度增长确认**：AStudio 与 CodeArts 的签到长期停在「签到待确认」——上游只读核实给不出入账证据（AStudio 只认今日积分流水里的 `GRANT + 每日/登录`，CodeArts 活动状态停在 `CLAIMED`），而账本铁律是 pending 只能由上游证据解除，于是永久卡住。现在提交前把该账号额度写成主记录基线，只读核实时若当前额度高于基线（增量在 `(0, 1_000_000]` 内）即按已到账确认，落 `.confirmed` 观察票据：签到显示「已签到 +N」，奖励/任务显示「奖励已领 +N」/「任务已完成 +N」。上游核实给不出 done 证据时兜底（待确认 / 无 `verify` 通道 / 查询失败）；额度没变、无基线、读不到额度、增量异常时保持原状态。主记录与「pending 绝不重放」铁律不变。回归 `test/balance-confirm.test.mjs`。
- **思维链守卫的事件广播默认关闭**：`unified-router/cot-loop-guard` 事件只供外部监控项目订阅，需显式配置 `cotLoopGuard.emitEvents: true` 才对外发；守卫本身的切断与续跑不受影响。回归 `test/cot-loop-guard.test.mjs`。
- **移除未使用的 `undici` 开发依赖**：源码没有任何引用，移除后消除 5 条 Dependabot 安全告警（4 high + 1 medium）。

## 0.8.0（2026-11-27）
- **TRAE 付费专用模型标注**：`qwen4-max`（Qwen4）、`glm-5.4`（GLM-5.4）、`kimi-k3.1-pro` / `kimi-k3.1-pro-highspeed`（K3.1 系列）只有付费订阅账号可调用，免费账号调用会被上游拒绝。这四个 id 挂「订阅限定」info 徽标（独立于倍率/免费徽标）。由于远端目录不下发订阅标志、`glm-5.4` 又不在离线兜底表里，新增 `TRAE_SUBSCRIPTION_ONLY_MODELS` id 集合在 `listAllModels()` 里统一标注。`Doubao-Seed-Evolving` 已开放普通账号，不再挂标。回归 `test/model-rate-badge.test.mjs`。
- **账号订阅类型（`planLabel`）在设置页与额度药丸可见**：TRAE 从只读端点 `POST /trae/api/v2/pay/ide_user_pay_status` 读取 `user_pay_identity_str`（`Free` / `Pro` / `Pro+` / `Ultra` / `Express`），`account.list` 时为启用账号附加 `planLabel`（按 uid 缓存 60 秒、并发去重、失败或凭据不可解析静默跳过，绝不影响账号列表）。新增 wire 契约字段 `planLabel`，设置页账号行（pack 卡）与额度药丸的账号行/详情都优先显示订阅类型；Raccoon 继续用 `plan` 枚举映射（体验版/订阅/未知），WorkBuddy 与自管渠道展示上游 `plan` 文案，Qoder 上游不下发订阅身份、不显示不编造。回归 `test/backend.test.mjs`、`test/quota-pill.test.mjs`、`test/web-client.test.mjs`、`test/channel-contract.test.mjs`。

## 0.7.0（2026-11-25）

- **旧版移除 Loomy 渠道**。0.7.0 曾清理当时的旧版数据。本次停用保留本地数据。
- **写后失效改成规则表**：`lib/channel-specs.js` 新增 `INVALIDATE_RULES`（渠道开关 / 模型参数 / 目录 / 账号变更 / 登录成功 / 领取签到五类），`updateSettingsSnapshots()` 不再按 `method.startsWith` 写分支，只保留乐观补丁。配套回归断言「每个写方法都有失效归属」，挡住「写了但界面不刷新」这类静默缺口。
- **账号池渠道按注册表装配**：新增 `src/backend/providers/pack-registry.ts`，从规格表派生挂载表；`packSlot` 字段与 `lib/pack-slots.js` 让 vendor 形参名可校验。四种不一致（缺实现 / 缺形参位 / 形参位重复 / 多登记实现）改为**加载期抛错**，`mountBackend` 不再手写渠道名与 slots 字面量。
- **静态核验脚本 `npm run check:residue`**：把 git HEAD 与当前源码的模块级声明做差，找出「已删除、当前无定义、仍被引用」的标识符。它抓出并修掉了三处真实残留：`usageBadge` 装配块被我误删（`usage.badge` 端点会 ReferenceError）、`account-probe.ts` 的 `ProbeCredential` 联合仍列着 4 个已删凭据类型（类型无效但能构建）、`queue-rotation.ts` 里调用已删 `pickSlot` 的身份槽死分支（同样是运行时 ReferenceError）。顺带清掉两处不会报错的死引用：`BADGE_PLAN_SELECTORS` 的 `zcode` 条目、`queue-rotation` 的 `zcode_jwt` 令牌字段分支。
- **vendor 整体裁剪**（用户决策「全部重写，不管上游」，推翻上一版的「不裁剪」）：删除 `lobsterai` / `cline` / `zcode` / `minimax` / `gemini` / `opencode` 六个国际渠道的实现与全部接线（含 `account-probe` 探测分支、`cline.quota` / `cline.requestLog` 两个端点、captcha 载体与供给槽、opencode 身份槽）。vendor 源文件 137 → 59，`lib/backend.js` **2.08 MB → 0.65 MB（−69%）**，vendor 位置形参 9 → 4，凭据前缀表 12 → 5。裁剪口径是 esbuild `metafile` 的可达性判定，不是手推 import 图。
- （已作废）不裁剪 vendor 的 6 个未注册国际渠道：用 esbuild `metafile` 量出它们在 2.17 MB 的 `lib/backend.js` 里共占 ≈310 KB（14.3%）。它们在两种部署里都是死代码，但移除要改 vendored 签名与数百行分支、与上游彻底分叉。14% 包体换真实回归风险不划算，故保留，理由与重估条件见 [渠道接入架构 §5](CHANNEL-ARCHITECTURE.md)。
- **客户端方法集不再手写**：`src/client/core.js` 的六张方法表改为由 `lib/channel-specs.js` 的 `clientMethodSets()` 派生（`channel-specs` 因此也拼进客户端产物）。客户端白名单按 `HOST_INTERNAL_METHODS` 收窄一档：`credits.status` / `onboarding.status` 是签到与奖励的只读核实端点，`raccoon.checkin` 是宿主每日签到调度专用 —— 三者都没有界面入口。新增 `test/channel-method-parity.test.mjs` 锁死「客户端声明的每个方法宿主都接受」「宿主只比客户端多这张内部表」「各分类集合与规格表逐项一致」「专属方法唯一归属」「退役渠道不得同时在规格表里」。
- **契约层硬化**：修掉 `modelWire` 的一个 wire 违规 —— 倍率形状像但文案不合法时，旧写法 `...(source.rate ? { rate: wireRate(source.rate) } : {})` 会产出 `{ rate: undefined }`（字段在、值为 undefined，正是 typert 会让整条作废的情形）。改为先算成值再决定是否展开。另外把此前只写不用的 `wireJson()` 真正接到 `publicResult()` 出口做深度净化兜底，并清掉 `CARD_SPECS` / `ACCOUNT_POOL_SPECS` 两个死导出。回归 `test/channel-contract.test.mjs`。
- **客户端首屏只读宿主持久化快照**：`provider.status` / `account.list` / `model.list` / `model.params` / `credits.balances` 与快照型渠道的方法一律带 `snapshot: true` 读宿主落盘的那份，**不再为打开设置页打上游**。宿主尚未采集（`at === null`，全新安装 / 刚加渠道）时才回落实时读取，并按渠道去重地请宿主补采一次（同渠道的账号 / 目录 / 参数各问一遍只补采一次；`provider.status` 不单独补采）。读取水位改记**数据新鲜度**（快照的 `at`）而非读取时刻 —— 记成 now 会把宿主下一轮采集判成陈旧而丢掉，界面白白停滞一轮。回归 `test/web-client.test.mjs` 的两条快照用例。
- **账号行/模型行的 wire 形状收敛为单一实现**（`lib/channel-contract.js`）：`accountWire/accountView/modelWire/modelView` 被宿主 `publicResult` 与客户端 `core.js` 共用，删除客户端重复的 `modelRateFrom`。wire 层缺席不写属性、view 层补 UI 缺省值；倍率徽标认 `rate`/`rateBadge` 两种来源。
- **退役渠道的磁盘清扫**（`lib/retired-channels.js` + `channel-specs.js` 的 `RETIRED_CHANNEL_IDS`）：独立模式启动时走 `AccountPool` 的公开 API 清掉退役渠道的账号与模型黑名单，并删除它自己的目录缓存与账本目录；幂等、绝不抛错、绝不阻塞启动。**共用模式不做**（那时 `channel-pack` 状态归原插件，删它的账号等于破坏别人的数据）。此前「删渠道」只删了代码，孤儿账号会永久躺在 `state.json` 里。回归 `test/retired-channels.test.mjs`。
- 增加针对旧版数据的手动清理工具，本次停用不使用该工具。
- **渠道清单收敛为单一事实源**（`lib/channel-specs.js`，纯数据，宿主与客户端共用）：`lib/rpc.js` 的 `PROVIDERS`、各方法集、`ALL_PROVIDER_IDS` 全部由它派生；RPC 门禁改为按「方法类别 + 规格声明的专属方法」判定，删除按渠道写死的 if 链。新增/移除渠道不再需要改中心分派文件。架构与分期见 [渠道接入架构](CHANNEL-ARCHITECTURE.md)。
- **vendor 位置形参收敛**：新增 `src/backend/pack-bridge.ts`，`registerChannelPackRpc` 的 12 个位置形参只在这一处出现（具名 `slots` 对象 → 按 `VENDOR_SLOT_ORDER` 展开）。Loomy 移除时 vendor 签名同步删掉它的形参位，桥接表随之从 10 位降为 9 位；实测一次「桥接表多传一位」会让 `nativeOnly` 丢失并错误装配 HTTP RPC，回归因此加在 `test/backend.test.mjs` 的装配用例里。
- **删除永久积分锁定机制**（唯一支持者 Loomy 已移除）：vendor 的 `permanent-lock-store.ts`、`AccountPool.permanentLocked/setPermanentLocked`、`state.json` 的 `loomyPermanentLocked` 镜像字段、备份载荷的 `permanentLocks` 字段与 `credits.permanentLock` RPC 一并删除。
- **删除 vendor 未使用的上游装配入口** `vendor/channel-pack/src/index.ts`（它装配本插件不接的国际渠道，从未进入构建）。
- **测试改写为渠道无关样本**：Loomy 的 3 个专测文件随实现删除；其余 12 个测试文件里「拿 Loomy 当样本渠道」的用例全部换成 Raccoon / Qoder 中国版 / TRAE，被跳过的「独立后端渠道的精选列表、启停恢复与持久化」装配用例恢复运行（改为在 qodercn/raccoon/trae 上验证选号、目录、黑名单与参数持久化）。全量 `npm test` 通过。

## 0.6.5（2026-11-24）

- 小浣熊「统一免费与订阅模型」开关打开后，界面不再区分免费/订阅：账号行去掉套餐标签，开关说明改为「合并为一个模型面 · 额度用尽自动切换账号」。合并的意义就是一个模型面，再挂套餐标签会让人以为还要按套餐挑账号。
- 修复测试载体：`loomy-route` 的后端装配用例随 Loomy 停用标记跳过，其余 4 项纯逻辑回归保留。

## 0.6.4（2026-11-24）

- WorkBuddy 补「被限流」信号：撞到 429 时按上游文案里的 `reset at <时间>` 记账（每账号一条，原子写 `workbuddy-limits.json`），额度面板多出一条「免费额度（token 窗口）· 已满 · 待重置」窗口，重置时刻过后自动失效；成功调用会清除该记账。
  - 记账发生在**换号之前**：换号成功后上层只看到 200，429 信号会丢失。
  - 该窗口标记 `estimate: true`，明确表示这是基于被拒信号的估算，不是精确 token 统计。
  - 为什么不做精确统计：vendor 的免费 token 窗口只读 Magpie 的 `usage.jsonl`，DSH 的调用不写那里，纯 DSH 环境下该窗口始终无数据。

## 0.6.3（2026-11-24）

- WorkBuddy 补齐两项账号能力：
  - **账号开关**：新增 `workbuddy.setAccountEnabled`，停用单个账号后它不再参与选号与 429 轮换（凭据保留，重新启用即恢复）；设置页账号行新增开关与「已停用」标记。
  - **429 自动换号**：推理请求在主账号额度用尽（上游回 429）时，按索引顺序自动切到下一个**已启用**账号，并跳过停用账号；只对 429 换号，请求体不可重放时不重试。修正了此前推理固定绑定「目录来源账号」导致单号耗尽即整个 provider 429 的问题。

## 0.6.2（2026-11-24）

- 小浣熊新增「自动每日签到」（渠道分区，默认跟随全局开关）。上游没有专门的签到端点：当日积分由服务端在收到带桌面端头的 `GET /api/web/office/v3/setting_info` 时发放，插件据此触发一次，再用 `points/v1/bills` 的当日新增账单回报本次得到多少积分（读不到账单时报「今日已签到」，不编造金额）。签到按账号调度，`raccoon-pro` 不重复签到。
- Loomy 复核样本表明，客户端展示的模型与用量记录可能不一致。
- **AStudio 停用**：上游无法回报正确积分——积分用尽后仍显示满值，用户据此以为还有额度却调不动，几乎无法正常使用。渠道从 `MANAGED_PROVIDERS` 移除、客户端卡片隐藏；`lib/managed-providers/astudio.js` 实现完整保留，恢复时登记回注册表即可。
- **Loomy 停用**。当时样本均出现账号受限和模型降级，暂停模型服务。

## 0.6.1（2026-11-23）

- 修复云知声 `u2-med` 无法直接附图聊天；该模型的图片能力此前被漏在声明列表之外。
- 修复云知声转售第三方模型的图片能力判定：`qwen3.8-max/3.8-flash`、`qwen3.7-plus`、`qwen3.6-plus/3.6-flash`、`qwen3.6-35b-a3b`、`kimi-k3/k2.5/k2.6`、`deepseek-v4.1-flash`、`minimax-m3`、`mimo-v2.6-pro/flash`、`glm-5.3-flash`、`doubao-seed-2.1-pro/turbo` 恢复附图；`glm-5` 系列、`deepseek-v4-pro/v4-flash-0731`、`qwen3.7-max`、`minimax-m2.5`、`hy3/hy4-preview` 按原厂能力标为纯文本。
- 修复小浣熊 `sn-glm-5-3` 的图片能力与离线兜底表不一致（同一模型在一处启用、一处禁用）。
- 修复 AStudio `DeepSeek-V4.1-Flash` 补漏条目缺少附图能力。
- 修复「默认输出上限」在账号池与商汤套餐渠道也显示，导致设置后不生效。
- 修复小浣熊凭据续期回退到另一账号时，出站模型标识未重新按新账号套餐计算。

## 0.6.0（2026-11-23）

- 小浣熊新增「统一免费与订阅模型」开关（渠道分区，默认关闭）。开启后免费与订阅模型合并为一组：同名模型只出现一次，优先使用免费账号，免费额度用尽自动改用订阅账号，额度药丸显示全部账号。关闭时恢复两组独立模型。
- 新增「智能选号模式」全局设置，四档：手动顺序、免费额度优先、临期额度优先、缓存优先（同一模型沿用当前账号，用尽或受限才切换）。原来的「优先使用赠送与临期额度」开关自动对应临期额度优先。
- 每个渠道新增「默认输出上限」设置（默认 / 64K / 128K / 256K），只在上游没有给出输出规格时生效；上游给出真实规格时按上游值显示。
- 修复云知声 `u2-med` 无法直接附图聊天。`u2-med`、`u2`、`u2-radimed` 的上下文与输出规格改用上游目录实测值。
- 输入栏额度药丸改为逐窗口余量条：收起态只显示最紧张窗口的一个数字，窗口明细与临时/永久分项移到悬浮提示。

## 0.5.16（2026-11-22）

- 新增输入栏上下文档位控件和渠道额度药丸。额度浮层显示套餐、用量、最紧张窗口和可用的重置时间，跟随当前模型切换。
- 对可追踪的多账号路由，额度浮层置顶当前或最近调用的账号，其他账号默认折叠。
- 新增「优先使用赠送与临期额度」全局开关（默认关闭）。支持的多账号渠道优先选择有每日、免费赠送或 7 天内到期余额的账号。
- 修复 CodeArts 切换模型时的会话释放和思考档位，CodeArts 推理使用 v2 接口；Loomy 仅提供低、中、高三档。
- 云知声新增语音和 OCR 工具、控制台额度接入；`u2-flash` 和 `u2-radimed` 支持直接附图聊天。图片抽取使用当前 U2 OCR 接口，修复旧请求返回 404。
- 优化模型目录、推荐和倍率徽标，统一解析思考档位和有效输出预算，并保留模型开关与手动参数设置。
- 输出快捷档最高提供 `512K`，上下文 `1M` 档位和已有自定义参数保持不变。
- 新增 Agnes 和商汤 Token Plan 的图像生成与编辑工具。可从当前对话引用图片，生成结果以对话附件返回。
- 移除 Coze（扣子）渠道的模型、账号设置和自动化任务。已有凭据和对话历史保留；原来选用 Coze 的对话可切换到其他模型继续。
- 移除豆包工作渠道。旧接口会创建豆包远端工作会话；原来选用该渠道的 DSH 对话可切换到其他模型继续，已有历史保留。

## 0.5.3（2026-11-20）

- 修复 Agnes、云知声重启后的注册恢复，以及自管渠道账号状态与详情文案不一致。
- CodeArts 使用系统默认浏览器登录；Coze 从官方桌面端登录后导入，支持在官方登录页选择火山账号。
- CodeArts 签到区分已领取、未查到记录、读取失败与领取待确认。
- 豆包工作补齐额度解析与任务状态展示；完成与领取在豆包工作中操作。
- 补齐新渠道旧版模型标记，以及 Agnes、云知声的控制台额度和限速倒计时。

## 0.5.2（2026-11-20）

### 真机联调问题修复与体验改进

- **修复 Coze 模型加载报错（`invalid reasoning metadata`）**：[managed-llm.js](<../lib/managed-llm.js>) 仅在模型声明了有效 `efforts` 时设置 `reasoning: true` 与 `thinkingLevelMap`，不再为无思考档位的 Coze 模型输出全 `null` 档位表。
- **修复自动任务与签到异常**：
  - **CodeArts 签到**：修正 `/v1/ops/delivery` 响应解析路径（`data.items`）并同时兼容 `channel=IDE`（`USER_LOGIN`）与 `channel=DESKTOP`（`daily_claim`），解决先前一直报 `inactive` 的问题。
  - **Coze 成就领奖**：`/api/achievement/*` 仅对带 Web Cookie 的浏览器登录账号调用，纯桌面 PAT 账号跳过该接口不再误报失败。
  - **豆包工作目录去重**：兜底表更新为真实 `model_item_key`，联网成功时直接返回上游目录，不再混拼重复条目。
- **模型目录中间态缓存与后台自动刷新**：自管多账号渠道启动即同步加载磁盘缓存 `*-catalog.json` 秒显并在后台静默刷新；账号池模型目录（`model.list`）纳入宿主快照持久化，宿主启动 8 秒后与每 30 分钟自动后台刷新远端目录，不再需要每次手动点击刷新。
- **参数设置按官方规格表单驱动档位快捷键**（见 [MODEL-SPECS.md](MODEL-SPECS.md) 与 `lib/model-catalog.js`）：
  - 上下文精选最多 4 档（`200K / 400K / 500K / 1M`，256K 模型自动以 `256K` 为顶档），`1_000_000` 与 `1_048_576` 均显示 `1M` 并按模型真实上限绑定；
  - 输出从 `64K` 起按官方输出上限与渠道协议硬上限精选 1–4 档：Kimi K3.1 Pro/K3/K2.8 支持 `64K / 128K / 256K / 1M`（`1_048_576`）、MiniMax M3.1 Flash 支持 `64K / 128K / 256K / 512K`（`524_288`）、DeepSeek V4.1/OpenPangu 2.1 支持 `64K / 128K / 256K / 384K`（`393_216`）、Doubao Seed 2.1/Qwen 4 Max 支持 `64K / 128K / 256K`、GLM 5.3/Qwen 3.8/MiMo 2.6 支持 `64K / 128K`、Hy4/Step 5/Agnes 支持 `64K`；CodeArts `/api/v1` 自动收口至协议硬上限 `32K`。

## 0.5.1（2026-11-20）

### 修复与补齐浏览器 OAuth / 独立窗口登录

- **通用浏览器登录与隔离收割器**（`lib/browser-login.js`）：新增独立临时 Profile Chrome/Edge 启动与 CDP Cookie 收割能力（零第三方依赖），支持多账号隔离登录；找不到 Chromium 时自动回退系统默认浏览器。
- **四个新渠道全部打通浏览器登录**：
  - **Coze**：新增 `browser` 登录（打开 `coze.cn` 登录后自动收割 Passport Cookie 并经 `impersonate_coze_user` 签发 10 分钟 PAT，到期自动用 Cookie 后台续签，不再依赖桌面端运行），`parseCredential` 同时支持粘贴 Cookie。
  - **豆包工作**：改用独立浏览器打开 `doubao.com/chat` 登录后自动收割完整会话 Cookie，修复先前扫码接口直接报错无法打开登录页的问题。
  - **AStudio**：改用独立浏览器打开 `agent.xfyun.cn/studio-credits`（支持手机验证码 / 微信扫码 / 密码登录），自动换取 3 年期 `modelBearerToken` JWT。
  - **CodeArts**：OAuth 授权地址生成后自动弹出隔离浏览器完成 PKCE + DPoP 回调。
- **登录后界面立即刷新**：修复写操作后重读被 Host 快照短路或被 `state.busy` 丢弃的问题；登录、导入、删号与启停后直接拉取实时状态并同步乐观补丁，无需关闭设置页重新进入。

## 0.5.0（2026-11-20）

### 模块化底座升级与四个自管多账号新渠道

- **自管多账号四层框架**：新增 `lib/managed-channel.js`、`lib/managed-models.js`、`lib/managed-llm.js` 与 `lib/managed-providers/`，客户端配套 `src/client/providers/managed.js`，支持多账号索引与独立凭据隔离、每账号固定随机 `deviceId`、三类接入方式（导入本机桌面端登录态、浏览器登录、粘贴凭据）、多账号故障切换与 429 限流标记，以及 `compat` 模型参数覆盖。
- **新增四个 CN 渠道**：**AStudio**（讯飞 Astron Studio，OpenAI Responses 协议 + 每日登录积分与弹窗领取）、**豆包工作**（SSR 实时目录 + 自定义 SSE 补丁流与工具调用解析 + 只读签到与显式任务领取）、**Coze 桌面端**（自动同步桌面端 PAT 续期 + 16 条实时倍率目录 + 成就领奖 + `coze-bridge` `modelToken` 推理）、**CodeArts**（华为云码道，本机 DPAPI 导入 + PKCE/DPoP 浏览器 OAuth + `SDK-HMAC-SHA256` 签名 + 每日签到与福利领取）。详情见 [MANAGED-CHANNELS.md](MANAGED-CHANNELS.md)。

### Host/Client 解耦、操作体验与自动化升级

- **客户端状态机拆分**：将原 `src/client/store.js` 拆分为 `src/client/store/{pending,cache,sync,index}.js`；Host 快照协议建立后切渠道直接消费内存快照，不再重置游标或重拉整页。
- **局部非阻塞状态锁**：按操作域（`models:*` / `account:*` / `channel:*` / `login:*` / `automation`）隔离进行中状态，不同操作域互不锁死。
- **动态自动化开关与统一任务调度**：新增 `lib/automation-settings.js` 与 `lib/auto-tasks.js`，持久化全局与分渠道的「自动每日签到」「自动领取奖励」「自动执行完成任务（默认关闭）」「思考循环保护（默认开启）」，设置页渠道分区支持实时开关与立即执行。

### 统一思维链循环保护与 TRAE 修复

- **接入统一思维链死循环保护**：集成 `lib/cot-loop-guard/`（周期 + 子句池三态滞回检测与有界自动续跑），在宿主 `llm/stream` 统一覆盖全部 provider，并移除原 `vendor/channel-pack/src/sse.ts` 内分散的旧行去重守卫，避免双重判定。
- **TRAE 思考等级与 `code=1005` 修复**：客户端版本对齐 `0.1.69` / `20260917`，兜底表补齐实测思考档位（`light` / `high` / `extra_high`）与视觉能力、中文档位标签与 `maxTokens`；遇到 `code=1005` 时先在同账号降级关闭 Max 模式并尝试备用 `function` 通道，再执行账号轮换并给出清晰提示。
- **WorkBuddy 每账号独立 `machineId`**：避免多账号上报共用本机硬件指纹。

## 0.4.0（2026-11-20）

### 新增 Agnes 与云知声两个 API Key 渠道

两个渠道共用同一套实现，差异只落在渠道规格对象里：

- **四层结构**：渠道规格（`lib/apikey-providers.js`）、管理器（`lib/apikey-channel.js`）、模型设置（`lib/apikey-models.js`）、推理适配器（`lib/apikey-llm.js`）。RPC 统一为 `apikey.*`，渠道 id 放在 `payload.provider`。
- **设置页分区**：每个渠道使用「模型」与「渠道」两个分区，模型分区承载目录、开关与参数，渠道分区承载提供方开关、API Key 与用量。
- **保存 Key 自动启用**：保存 API Key 后若提供方仍处于关闭状态，自动调用启用，用户填 Key 即视为要使用该渠道。
- **目录与额度**：有 Key 时拉取上游目录并缓存，拉取失败回落缓存、再回落兜底表；Agnes 读取 New API 账单接口的用量，云知声无公开余额接口，不显示用量。

### 公开发布清理

- **包元数据与 `files` 白名单**：整理 `package.json` 的包名、描述、关键字、`exports`、`files` 与 `dsh` 清单，发布内容与仓库结构对齐。
- **`NOTICE.md`**：补全内置第三方组件的来源、版本、许可证与本仓库路径，区分构建期内联与宿主注入的依赖。
- **CI 与发布工作流**：`ci.yml` 增加打包与产物校验，`release.yml` 增加标签校验、校验和与 npm OIDC 发布，两者共用同一段打包校验脚本。
- **第三方源码注释脱敏**：清理内置第三方源码中与公开发布无关的注释内容。

### 文档补全

- 新增 [architecture.md](architecture.md)、[development.md](development.md)、[publish.md](publish.md) 与本更新记录。
- 渠道接口契约整理为 [APIKEY-CHANNELS.md](APIKEY-CHANNELS.md)，界面与交互规则整理为 [DESIGN-STANDARDS.md](DESIGN-STANDARDS.md)。

## 0.3.0（2026-11-20）

首个公开版本，合并此前全部内部迭代。

### 渠道与统一设置页

- **六个渠道**：Loomy、Raccoon、Qoder 中国版、TRAE、商汤 Token Plan、WorkBuddy（腾讯 CodeBuddy 中国版）。只接入 CN 版，WorkBuddy AI、Trae Global、Qoder 国际版不接。
- **统一设置页骨架**：通过 `settings.section` 注册，渠道选择器是自动换行的小卡片网格；账号、模型、渠道分区由 `panels-core.js` 与 `kit/` 统一渲染，各渠道只提供数据与动作。
- **渠道级缓存与后台静默刷新**：切回已读渠道立即恢复该渠道上次读到的公开数据，后台按节奏静默刷新；首屏恢复浏览器缓存并读取宿主快照，页面聚焦与重新可见时补读。

### Raccoon 家族

- **单池双模型面**：一张卡片、一个 `raccoon` 账号池，拆成免费面 `raccoon` 与订阅面 `raccoon-pro` 两个模型 provider；两侧各用本侧账号凭据拉上游目录，不做倍率过滤。
- **逐模型思考档位**：按上游下发的 `params.raccoon_thinking` 分流——有托管档位的模型把档位发在请求体顶层，老模型继续走 `extra_body.thinking`，两套方言互斥。

### 目录与展示

- **Qoder 中国版目录借本机官方 CLI 真拉**：目录端点需要专有 WASM 签名，改为 spawn 官方 CLI `--list-models`，以 CLI 的 key 作为目录 id，能力属性与策展表合并。
- **模型倍率徽标**：用核心原生 `LlmModelInfo.badge` 在模型选择器与设置页显示当前生效倍率，`name` 不再拼倍率。
- **黑名单卫生**：模型目录只认上游的全量目录，黑名单只做显隐标记；远端真拉成功后剪掉目录里已不存在的黑名单键并落盘，避免把下架模型的残留开关记录复活成幽灵模型行。

### 命名与兼容

- **插件改名为 `dsh-unified-router`**：包名、插件 id、RPC 服务名与命名空间统一为 `unified-router`，路由为 `/api/unified-router`，凭据引用统一为 `UNIFIED_ROUTER_*`。
- **旧名读取回退**：改名前的引用名与状态目录保留回退读取，新值只写入新名字；旧名称下只允许「清除」类写动作，状态目录搬迁失败时本次运行继续读写旧目录并在下次启动重试。
