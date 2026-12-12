# 更新记录

> 按版本倒序排列。0.3.0 是首个公开版本，此前的内部迭代编号已合并进 0.3.0，不再逐版本罗列。

## 未发布

- 为 DSH `0.3.0-alpha.1` 补全宿主包的 peer 范围，保留 0.2.x 原有支持与开发依赖锁定；宿主通过版本检查后，包解析器仍须独立满足这些 peer 声明。尚未在实机宿主验证。

## 0.9.44–0.9.48（2026-12-12）

- TeleAgent 登录改为**系统浏览器转接**：插件起本地 HTTP+WebSocket 转发服务器，用户在系统浏览器中打开 `http://127.0.0.1:<port>` 即可看到官方登录页并正常操作（触摸、键盘、滑块均为原生交互），输入经 CDP 转发到无头 Chrome，插件检测会话 Cookie 后自动换 token 并保存账号。不再在设置面板内嵌画面。
- 转发页用 canvas 绘制截图避免 Android Chrome 图片全屏预览；CDP 输入用 `Input.dispatchTouchEvent` 匹配移动视口；WebSocket 用 `ws` 库替代手写握手以兼容 Node 26 undici 客户端。
- 新增运行时依赖 `ws`。

## 0.9.43（2026-12-12）

- 修复小浣熊「领取积分」按钮始终失败：`automation.run` 的 mode 校验缺少 `checkin` 分派，导致每日领取请求被拒（"任务类型无效"）。现直接走 `checkin.claim` → `raccoon.checkin` → `attemptDailyClaim`，服务端不要求滑块时直接到账。
- 小浣熊「去领取积分」外链改为「在插件内领取」转接面板：被要求人机验证时，在插件内打开官方积分页完成滑块，不再跳外部浏览器登录页。
- 浏览器转接升级为全局能力（`relay.start/frame/input/cancel`），TeleAgent 登录与小浣熊领取共用同一个转接会话管理器。

## 0.9.42（2026-12-12）

- TeleAgent 浏览器转接登录：proot 无 DISPLAY 时，用本机无头 Chrome 打开官方登录页，通过 CDP 把画面和输入转发到 DSH 设置页。用户在转接面板中完成本人账号登录（含滑块），插件检测会话 Cookie 后自动换 token 并保存账号。全程 127.0.0.1 回环，不记录键入内容，不自动解题。去掉无效的回环回调及其等待；按宿主能力显示浏览器授权及 Windows 导入。

## 0.9.41（2026-12-12）

- **TeleAgent 回跳端点改为官方 `callback/redirect`**：实测 `cowork/auth`（OAuth 换码端点）登录成功后只建立会话并跳官方网页版，**不按 `state` 回跳本机**，所以回环登录一直收不到回调。改用官方前端自己用的 `…/superCowork/sapi/cowork/callback/redirect?state=<本机回环>`（形状与前端 `rj()` 一致，不带 `source`），由它把浏览器带回 `127.0.0.1`。
- **文档补充 189 侧硬闸**：手机号登录的「手机号 tab」是 `open.e.189.cn` 的 iframe；189 会话可纯 HTTP 建立，但发码前 `smsNeedcaptcha.do` 恒要求验证码，且验证码是 21cn 行为滑块（需真实 canvas 指纹 + 真人轨迹），无浏览器无法 genuine 产生。teleai 侧 `smsLoginAndRegistrations` / `sendSmsNoVerificationCode` / `sendLoginSmsCode` 三个常量在全部 66 个 chunk 里零调用点（真发码只在注册与重置/绑定分支）。见 [docs/TELEAGENT-LOGIN-FLOW.md](docs/TELEAGENT-LOGIN-FLOW.md)。

## 0.9.40（2026-12-12）

- **TeleAgent 回环登录改用官方 `redirect_uri`**（修实机报「redirectUri不正确」）：`master-auth` 会校验 `redirect_uri` 白名单，直接填本机回环会被拒。改为与官方 `cowork/callback/redirect` 自己拼出的地址一致 —— `redirect_uri = https://agent.teleai.com.cn/superCowork/sapi/cowork/auth?source=4&state=<本机回环>`，登录完成后由官方端点逐层跳回 `127.0.0.1`。
- **回环回调交出整份 query**：不同官方入口带的票据名不同（`code` / `tokenCode` / `operationToken` / `token`），由调用方挑能用的那个；`state` / `source` 等纯路由参数被滤掉，避免「跳回来了但没有票据」被当成登录成功。

## 0.9.39（2026-12-12）

- **默认输出预算按上下文级别收口**（修「一直在异常触发上下文压缩」）：目录/上游声明的输出是**能力上限**，默认值不再直接取最大值，改为按窗口级别给合理档（1M 级含 960K → 128K、512K → 64K、256K → 32K、128K → 16K，更小窗口按 1/8），且一律不超过窗口 1/4；`≥250K` 的输出档只在 1M 级上下文出现。设置页的渠道默认输出同样受 1/4 约束。改动落在共享推导 `lib/model-catalog.js` 与全部渠道（自管、API Key、WorkBuddy、TRAE Max、Loomy、CodeArts、TeleAgent、Qoder、Raccoon、MiniMax Code）：1M 窗口模型的默认输出由 384K 降到 128K，DSH 的输入预算（窗口 − 输出 − 压缩保留量）随之回升，压缩阈值回到窗口的 80%。
- **TeleAgent 登录改为回环回调**（修「点浏览器登录却提示导入未完成」）：原先只走隔离浏览器 + CDP 收 Cookie，手机 proot 无图形桌面必然失败，真实原因又被渠道固定文案吞掉。现在 `launchLoopbackRedirectLogin` 在本机起 `127.0.0.1:<随机端口>/callback`，把官方授权地址交给设置页「打开登录页」，用户在**自己的浏览器**用官方任一方式登录，授权页把一次性 `code` 带回回环，插件再用 `GET /superCowork/sapi/api/v1/auth/session?code=` 换 `operationToken`，最后走既有 `token-refresh` 换 agent 域 token——不依赖图形浏览器、也不要用户复制 Cookie；CDP 只在回环失败时兜底。`SAFE_PUBLIC_ERROR_PREFIXES` 增 TeleAgent 前缀，失败原因不再被替换。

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

- **Loomy 官网已领的当日积分可随额度同步**。回设置页点「刷新额度」，已有官网查询如读到当天的 `claimed` 回执，会同步更新签到状态；不需要再点「签到」，不额外提交或轮询，不用余额变化推断已领。插件只报告官网签到剩余，不把它当成手机端每日登录赠送的余额，不合计两端的积分。
- **Loomy 路由检测不再拿 Spark 自测并报告「正常」**。只从账号目录选 DeepSeek Flash 1017（兼容新旧 ID）；缺少就不发探测。在独立会话提问，先从完整可见回答判断身份：命中 Spark / 星火 / X2.6（明确 Lite 除外）按规则判降级；清楚自报其他身份则判本次未检出 low。不要求固定句式，也不认自报供应商或版本。**空回答不代表正常，也不代表降级**；空白、截断或无法判断时，只查一次本轮台账，只有精确的 `spark-x2.6-low` 才是目标降级。没有本笔证据就显示「未核实」，不后台补判，普通推理超时也不更新检测结果；自动选号可沿用有效期内的历史受限证据，但不把它当成本次结果。见[检测判据](MANAGED-CHANNELS.md#44-路由检测)。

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

- **「无权限领取」纯终态标记**：Loomy 领取返回 403 `FREE_REWARD_REJECTED`（账号风控或活动已结束，上游同一拒绝码）时，账号行标记「无权限领取」（原「上游拒绝领取」），**自动与手动都不重试**、不给官网入口——重试无益且徒增上游击打；跨业务日自动再核一次。与 GT4「需到官网领取」（可官网恢复）明确区分。回归 `test/checkin-policy.test.mjs` + `test/loomy-client.test.mjs`。
- **Loomy 签到「去官网领取」浏览器入口**：签到被上游要求 GT4 人机验证（`actionRequired`）时，账号行新增「去官网领取」按钮，点击由 App 调起手机浏览器打开官网，用户在官网完成验证并领取（官网自带 GT4），插件不代做验证码；回来后手动「签到」即确认到账，不自动轮询。按渠道能力 `checkinHelpUrl` 渲染，共享层不按渠道名分支。回归 `test/loomy-client.test.mjs`；`npm test` 1139 项通过。

## 0.9.21（2026-12-07）

- **签到/每日积分修复与自动策略调整**：
  - **Raccoon「分到账却天天未核实」修复**：实测发放落账晚于触发回包数秒（异步结算），旧实现触发后立即读账单读不到 → 永久 pending。现在先认触发回包自带的 `daily_point_claim`/`point_grant_popups` 上游回执；无回执时有界只读重读账单（绝不重新触发）；今日账单已在则早退。新增只读核实 `raccoon.checkinStatus`（当日收入账单，绝不触发领取）并接进适配器 `verify`，手动「查询状态」可确认 pending。
  - **自动签到策略（用户决定，疑似自动轮询触发上游风控）**：自动路径每业务日每账号至多一次提交；当日已有任何记录即停手——退避票据到期不自动重试、pending 不自动轮询核实。手动触发可重试确定失败（failed/inactive/ineligible）；pending 永不重放（手动也只核实）；done 直接应答；跨日自动恢复。
  - **Loomy 拒绝原因专门文案**：上游 403 `FREE_REWARD_REJECTED`（账号级风控拒绝免费积分）映射终态 `failed + rejected`，账号行显示「上游拒绝领取」，与 GT4「需到官网领取」区分；全链路（规格→投影→账本→状态快照→客户端）结构化透出。
  - 取证：四账号实测见 `/sdcard/Download/DSH-Go/checkin-diagnosis-2026-12-07.md`；Loomy 三号被拒/要求验证、一号正常领取 5000，证明请求形态无错，是服务端账号级判定。
  - 回归：新增 `test/checkin-policy.test.mjs`（自动一次即停/手动重试/pending 不重放/只读核实接线）、`test/raccoon-checkin.test.mjs` 异步结算与回执用例；既有 5 条旧自动策略用例改写为新策略断言。`npm test` 1138 项通过。
- **Loomy 路由退避按实测完善（延迟台账补判）**：受限账号 TTFT 随时段变化（晚高峰 >60s、低峰 ~3.5s），台账最终一致；探测/推理「本地预算先赢」超时后不再只落 `unknown`，而是用同一 TurnId 安排后台只读 by-turn 复查（+1/+3/+10/+30min，每偏移一次 GET，抖动 ±10%，跨账号并发 ≤2，绝不重放探测）。异族回执 → restricted；有鉴别力的同族回执 → ready；spark 兜底族同族回执不清旧受限（实测改路由目标恒为 spark-x2.6-low）。
  - 代次守卫：手测递增代次、出站读取当前代次，同代允许 pending→终态，跨代/重登（官网 Cookie 哈希锚定）的迟到证据不得覆盖新结论；手测取代后台任务，后台超时合并只换 turn 不续租。
  - TTL 保持：补判在途时刚过期的受限标记在绝对上限（24h+30min，不续租）内继续避让；过期很久的旧磁盘结论不复活。pending/代次只存内存，重启无假 pending。
  - 明确边界：外部取消不种；SSE 已回包的流中停滞不覆盖；TTL 自身不触发复查，无人手测时到期后的首轮推理仍可能等满 300s（补判救后续轮次）。
  - 客户端：背景相位 `ledger-pending`（台账延迟 · 后台复核中）与结论标签并存；直播行存在即权威（含成功读到空），修复旧快照受限标签幽灵复活；跨越手测写操作的在途旧读作废。
  - 取证与评审：四账号实测报告 `/sdcard/Download/DSH-Go/loomy-device-id-comparison-2026-12-06.md`；Astra（gpt-6.2-astra）子代理三轮评审意见全部落实。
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
  - **Loomy**：积分不足（402 或 200 信封明确文案）→ 账号级 429，冷却到每日积分重置；路由检测分类不受影响。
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

- **Loomy**：HTTP 429 和 HTTP 200 的限流拒单均保留有效 `Retry-After`。只有明确的账号级拒单才换用本池下一个获授权账号；一次请求最多尝试 8 个不同账号。全局或范围不明的限流不换号，候选全在冷却时不再请求上游。
- **TRAE 流式与工具**：区分真实结束帧与截断。收到工具分片，或已经输出正文、思考、用量后，不再重放；不从残缺的流执行工具。按结构化错误分类，不从报错原文猜额度。修复 draft-3 工具参数的必填字段与对象根。
- **TRAE 登录与签到**：新授权使用 PKCE S256 和本地生成的 P-256 密钥；刷新时用原设备密钥签署本次请求，票据只发给对应的官方端点。网络失败、429、5xx 和缺少有效凭据的回包不触发跨端点重放。签到提交后没有明确回执则保留待确认，不再次提交。
- **Raccoon**：默认走官方浏览器授权并回到本机。免费/订阅共池续期去重，但不同 profile 不共享结果。账号级限流涵盖该账号的新模型，单模型限流按实际上游 ID 处理；风控与未知范围不换号。收入账单用游标分页，截断时保留已见发放证据。没有回执的登录奖励不因总余额上涨而记为完成，关闭自动领奖时登录不会自行领取。促销按有效期计算。
- **登录与续期**：Raccoon、Qoder、TRAE 按发起授权时的账号代次写回；旧回调不会覆盖或删除重新添加的账号。Qoder、TRAE 旧票的续期响应也不会覆盖或停用已更新的新票。登录失败不再记录回调地址或上游原文。
- **WorkBuddy**：轮换后的凭据写盘失败时保留待补写值；同一账号重新挂载后先补写，不重复兑换旧票，不同账号和 profile 隔离。浏览器登录轮询受取消信号、单次及总时限约束。
- **客户端发行基线**：QwenWork 更新到 2.4.5、Qoder CLI 更新到 1.1.106；WorkBuddy 正式归档仍为 5.11.3，更新日志 5.12.3 按灰度记录。

## 0.9.14（2026-12-05）

- **账号与凭据生命周期**：WorkBuddy 索引变更串行化并按 `uid + enterpriseId` 去重；managed 注销优先 `unset`，清理失败可恢复；账号池登录占位、昵称回填与续期写回均绑定账号代次/墓碑，旧回调不能覆盖新凭据或重建 secret；AccountPool 持久化成功后再提交内存。
- **模型设置真值**：TRAE 单模型 `maxMode` 重启后保留；API Key 参数发布失败按完整快照恢复；全局图像生成开关在宿主与客户端双向往返；损坏的提供方状态失败关闭且不覆盖。
- **Loomy**：可续期短会话不再被路由退避误跳过；路由 phase 按账号隔离；台账 401/403 只记未核实、不误标受限；签到结果不明保留 pending，仅明确拒单退避重试；403/401/额度错误分别映射；探测模型从账号目录选择；Cookie 域与手机号掩码收紧。
- **工具与兼容性**：云知声输入/输出边界、流式上传与响应限额；`image_read` 本地路径受图像开关与批准目录控制；远程 CDP 只读取指定域 Cookie 并校验回环 WS。
- **设置页**：WorkBuddy 负载与额度陈旧状态正确保留；停用账号不计可用额度；路由检测不锁全局 busy；账号备注草稿不被行内开关清空；短信等待防重复且取消不误报。
- **发布与工程**：公开分发前增加 NOTICE 第三方材料声明闸门，Qoder WASM 与两类云知声提示词单独注明来源、版权归属且不适用本项目 MIT；残留检查支持显式 git base 并进入 CI；停用账号退出签到名单；生命周期取消不再写下永久 pending。
- **Astra 回归复审追加**：模型参数按字段原子合并、旧租约跨代次保护、CDP 单连接会话、TTS 唯一回滚、短信流程定向取消、managed 跨实例共享队列与持久提交标记、MiniMax 令牌 CAS、WorkBuddy 基线可读性、备注码点限长。

## 0.9.14-local.5（2026-12-05，未发布）

- **补上全局路由退避开关**：「全局设置 → 自动化默认值」新增「自动避开有问题路由」，与 Loomy 渠道分区的三选一覆盖共用同一 `avoidRestrictedRoutes` 配置。

## 0.9.14-local.4（2026-12-05，未发布）

- **Loomy 路由报告更清楚**：账号行显示路由结论与 `by-turn` 返回的实际模型（如 `上游改路由或限制调用 · spark-x2.6-low`）；汇总改为「N 个账号已检测，X 个正常，Y 个异常」，不再把已检测数量写成「已核实」。

## 0.9.14-local.2（2026-12-05，未发布）

- **修复 Loomy 短信登录最终提交缺少挑战 Cookie**：`beginSmsLogin` 捕获的 `__Host-loomy_sms_owner` 现在只在内存中传给最终 `auth/login`，与官方 `credentials: 'include'` 的浏览器行为一致；不公开、不落盘、不写日志。实测登录成功。
- **恢复 Loomy 2.0 路由检测与自动避开**：最小探测后读取官网 `GET /api/workspace/points/by-turn?turnId=` 的实际 `modelName`，与请求模型族比较；实测可识别被降级到 `spark-x2.6-low` 的账号。设置页恢复单账号/批量检测，`avoidRestrictedRoutes` 默认开启并跳过已知受限账号，结果持久化到 `loomy-route-state.json`。回归 `test/loomy-route.test.mjs`。

## 0.9.10（2026-12-04）

- **Loomy 短信登录对齐本机官方 2.0.0**：新增「短信登录」，按官方 Workspace 的 `sms-challenges` → 人机验证页 → 状态轮询 → `sms-code` → `login` 链路建立 `loomy_web_session`，再换短期模型会话。挑战与验证码不落盘，不读取桌面登录态、不伪造验证结果、不使用账号平面私钥。浏览器登录与 Cookie 粘贴保持可用；proot 无 `xdg-open` 时仍回传官方链接，可复制到手机浏览器完成验证。
- **Loomy 官方链路校正**：每日积分改走 Workspace Cookie 平面的 `POST /api/workspace/points/daily-check-in`；普通聊天移除自定义 `X-Loomy-Request-Purpose` 与 UA，`ChatId` 优先使用 DSH 会话 ID；思考 `off` 经 pi-ai 映射官方 `reasoning_effort: none`。回归 `test/loomy-sms.test.mjs`、`test/loomy-client.test.mjs` 与扩展后的 Loomy 链路测试。

## 0.9.9（2026-12-04）

- **修复小浣熊手机回环登录「操作失败」**：回环 redirect 按 RFC 8252 改用 `http://localhost:<port>`（与已在同机验证可用的 kiro 登录同构，手机系统浏览器对 localhost 回环导航兼容性最好），接收器同时接受 `127.0.0.1:<port>` 与 `localhost:<port>` 两个 Host，仍拒绝任何非回环 host（保留 DNS 重绑定防护）；监听仍只绑 `127.0.0.1`。

## 0.9.8（2026-12-04）

- **小浣熊（Raccoon）手机登录**：无图形桌面（手机 proot / 无头容器）时，`RaccoonAuth.startLogin` 自动改走官方回环授权码链路（`desktop_callback=loopback`，外部 https 授权页 → 服务端把 code 重定向回本机 `127.0.0.1`），不再依赖内嵌登录页与本机 Chromium；桌面环境保持原扫码 / 短信本地页。
- **Loomy 手机登录评估结论**：官网短信登录是 Next.js Server Action（按构建变化的 `Next-Action` 哈希 + RSC 流式编码），非稳定 REST 端点，第三方硬编码会随官网发版失效，暂不实现；现有浏览器收割登录在有本机 Chromium 或 `UNIFIED_ROUTER_CDP_URL` 远程浏览器时仍可用。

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
- **Loomy 只保留官方 2.0 链路（旧版 1.x 功能整体移除）**：登录只走官网页（`loomy.xunfei.cn/login`）收割 `loomy_web_session` Cookie，经 `POST /api/workspace/auth/model-session` 换短期模型会话并自动续期；Core 请求带 `X-Loomy-Client: loomy-desktop/2.0.0`，执行类 POST 另带 `X-Loomy-Kernel: pi/1.4.0`、`traceparent` 与 `ChatId`/`MsgId`/`TurnId`；目录改读 `GET /desktop/models`，按 `protocol` 分流 OpenAI `/chat/completions` 与 Anthropic `/messages`。移除 1.x 会话/出站形态、微信扫码兜底、旧登录桥与路由检测（含 vendor `loomy-*` 源码与构建步骤）。设备取证头不伪造、账号级降级不保证解除。见[自管渠道契约](MANAGED-CHANNELS.md#4-loomy只保留官方-20-链路)。
- **修复 Loomy 登录后读不到额度**：官网 summary 的真实字段是 `permanent` / `daily` / `dailyCheckIn`（官方 `points-service.js` 同形），旧实现按 Core 流水字段（`availableBalance` / `dailyRemainingPoints`）读取导致全部落空。现在两种形状都认，实测 2.0 账号返回 43,712 积分（每日 4,975 + 永久 38,737）。
- **修复 `check:residue` 的两处误报**（工具缺陷，不是代码缺陷）：① 注释剥离用 `replace(/\/\*[\s\S]*?\*\//g)`，源码里只要出现字符串内的 `/*` 就会从假起点吞到下一个 `*/`，把中间的真实声明一并抹掉 —— `qwenwork.js` 因此让 `let openLoginBrowser` 被误报成「已删除却仍被引用」；现在改用状态机剥离（`scripts/strip-comments.mjs`），跳过字符串、模板串与正则字面量。② 模块说明符参与标识符匹配，`from './sse-frames.js'` 让已删除的 `frames` 看起来仍被引用；现在检索前先抹掉 `from '…'` / `import '…'`。回归 `test/strip-comments.test.mjs` + `test/vendor-residue.test.mjs`。
- **AStudio 停止支持**：已确认封号情况严重。卡片隐藏，停止登录、推理、后台采集与自动化；保留实现以及原有账号、凭据和渠道设置，不做退役清理。
- **Loomy 每日积分改为主动领取**：2.0 不再自动发每日积分。插件接入官方 `POST /points/daily-check-in`（body `{businessDate}`，UTC+8 换日），只认回执 `dailyCheckIn.status === 'claimed'` 且业务日为当天；`checkinStatus` 只读官网 summary 的同一份状态，没有官网会话就如实返回「未核实」。渠道声明 `checkinBalanceEvidence: false`（余额增长不算证据），需要 GT4 安全验证时明确提示到官网领取而不是假装成功。账号行出现「签到」按钮，`autoCheckin` 默认开启。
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

- Loomy：成功聊天后按本轮 TurnId 异步核对积分台账，不另发推理；手动检测才发最小请求。区分等待上游响应、等待入账及未核实；修复 Hy4 模型族、台账时间基线与缺凭据提示。
- 渠道页头「刷新」等当前渠道的账号、订阅、额度和目录重新读取完成后再更新界面，区分全部成功和部分失败。独立的「刷新额度」不变。
- 多账号列表「管理」内可上移或下移。顺序保存在当前浏览器，不改自动选号。
- 阶跃、千帆、百炼和云知声新增独立按量 API 卡片，不和 Plan 混用凭据或额度。修复 Step Plan 控制台登录状态回填。
- 云知声 U Plan 与 Qoder 中国版显示上游确认的套餐；AStudio 会员信息查询成功但积分失败时仍保留已确认套餐。
- AStudio 不再把桌面目录或错误回包补成可调用模型，清理旧版目录缓存，并区分模型凭据失效与网关拒绝授权。

## 0.8.12（2026-11-30）

- **Loomy 路由检测改用 `/points/by-turn` 精确回溯**：探测时铸一个独立 `TurnId` 随请求发出，再用它取回「本次调用实际由哪个模型服务」。此前判据取 `/points/records` 的最新一条 —— 那是分页副本，实测探测后 10 分钟仍看不到该笔记录，导致界面恒显示「路由未核实」（4 个已降级账号全部漏报）。现在真机能正确判出「上游改路由或限制调用」。
- **`pageSize=10` 命中上游边缘缓存页**：同一账号同一时刻，`pageSize=10` 返回 28 小时前的整页（`pageSize=9/11/20` 都是新鲜数据）。台账路径改为 `pageSize=9`，仅作 `by-turn` 的兜底。
- **毫秒与秒级时间戳混比**：台账 `createdAt` 是 epoch 秒，探测侧 `since` 是毫秒；归一后秒级整点永远小于毫秒尾数，刚落账的记录被判成「未落账」。新增 `ledgerSinceFloor` 把比较折到秒级并留 1s 容差。
- **Loomy 出站形态以本机客户端源码为准**（`resources/app.asar.unpacked/electron/`，0.9.39，此前按第三方逆向）：chat 的 `User-Agent` 改用内嵌 opencode(Bun) 串（`Loomy|Desktop|Electron|macOS` 是**账号网关**的 UA，误用到 chat）；`ChatId` 改为每请求新建（原来是按 uid 派生的固定值，与真实客户端「每轮新铸 `chat-<uuid>`」不符）；chat 不再发 `X-Session-Affinity`（该头属于账号网关）。业务端点（`/models`、`/points/*`）只发 `token`，去掉多余的 `Authorization` 与 `User-Agent`。**这三条只为对齐真实客户端形态，不是解封手段**：第三方实测结论是 chat 请求里没有任何设备字段，风控主要看出口 IP。
- **新增零积分会话探针**：检测链在付费的最小探测之前先打 `GET /user/identity`（实测四个账号前后 `availableBalance` 分文未动，45–134ms）。会话已失效的账号在这里定论，不再花 1 积分发一条必然失败的 chat。一次成功检测仍只扣 **1 积分**。
- 回归：`test/loomy.test.mjs` 新增「秒级时间戳不能把刚落账判成未落账」「by-turn 回执解析」「会话已失效时不发付费探测」三条用例，并把路由检测全链路用例切到 by-turn。

## 0.8.7（2026-11-29）

- **渠道升级迁移**：恢复有账号且未显式设置的旧渠道；保持新装默认关闭与用户显式关闭。账号读取失败不写完成标记，下次启动重试。
- **Loomy**：路由检测与账号行状态保持一致。
- **千帆 Token Plan**：只发送各模型支持的思考参数；关闭思考时不再发送通用 `reasoning_effort`。ERNIE 5.5 Flash 支持关闭和低、中、高档，默认高。
- **千帆预算**：保守采用国内文档的百万上下文口径；Flash 默认输出为 65,536，规格上限另行校验。已知模型的设置和出站请求不会超过对应上限，旧目录缓存自动应用新规格。不同文档对部分旧版 DeepSeek 的输出上限不一致，暂保留原有保守值。

## 0.8.6（2026-11-29）

- **接入 Loomy 自管渠道**（此前因上游静默降级在 0.7.0 移除，本版本按官方客户端形态重写接入）：微信扫码 / 手机验证码登录（本地页面，会话 14 天无续期）；目录、每日赠送与永久积分、推理按官方客户端形态带 `traceparent`/`ChatId`/`MsgId`/`X-Session-Affinity`/官方 UA/`$comment` 防风控。新增 `managed.routeCheck` 手动路由检测：只读拉目录 → 发一条 `max_tokens=1` 最小探测 → 读积分台账 `modelName` 与请求模型族比对，上游静默降级时账号行标记「上游改路由或限制调用」并暂停出站。判据只认台账模型族，响应回显不作证据。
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

- **旧版移除 Loomy 渠道**：当时的账号被降级到 `spark-x2.6-low`，该版移除了 vendor 实现、后端挂载、路由检测、卡片、专属 UI 和短信登录 RPC，并备份、清理了旧账号和路由数据。此条只记录 0.7.0 的退役处理；[当前停用](../README.md#支持清单)保留实现与本地数据，不执行清理。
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
- **手动清扫脚本** `scripts/cleanup-loomy.mjs`（幂等、先备份、支持 `--dry-run`）：清账号 / 快照资源 / 路由状态 / 目录缓存 / 账本目录，并提示凭据文件里残留的 `LOOMY_ACCOUNT_*` 引用（**不擅自改凭据**）。仅在 `DSH_HOME` 未被覆盖时才动 `~/.config/magpie` 的历史文件，避免演练误删真实数据。回归 `test/cleanup-loomy.test.mjs`。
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
- Loomy 请求按客户端形态发送（指纹头 + 形态字段），**仅为避免 429、保证能正常回复**。实测说明：上游对受限账号一律把请求落到 `spark-x2.6-low`（响应体仍谎报 `DeepSeek-V4.1-Flash`，只有积分账本能看出来），1:1 复制官方客户端请求同样被降级——**换 body 形态救不回账号级限制**。因此「简化请求体」开关**不再提供界面入口**（能力代码保留）。
- **AStudio 停用**：上游无法回报正确积分——积分用尽后仍显示满值，用户据此以为还有额度却调不动，几乎无法正常使用。渠道从 `MANAGED_PROVIDERS` 移除、客户端卡片隐藏；`lib/managed-providers/astudio.js` 实现完整保留，恢复时登记回注册表即可。
- **Loomy 停用**：全部账号被上游标记受限，请求一律落到 `spark-x2.6-low`（响应体仍谎报 `DeepSeek-V4.1-Flash`，只有积分账本能看出来），1:1 复制官方客户端请求同样被降级。停用方式为**不注册模型适配器**（`LOOMY_CHANNEL_ENABLED = false`），渠道内因此没有可用模型，模型选择器也不再出现 Loomy；认证、目录、余额选择器、路由检测、签到等实现完整保留。卡片暂时保留以维持既有回归覆盖，并沿用路由检测摘要显示「已被上游限制」。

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
