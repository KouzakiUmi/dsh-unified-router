# Agent 渠道协议与 Provider UX 核查

本文记录渠道接入边界、出站字段复核和历史协议对照。2026-12-12 的复核覆盖 8 张 Agent 卡片及 11 张 API 卡片的主要请求路径。AStudio 已停用，后文该行仅为历史记录。当前清单以渠道注册表为准，见[支持清单](../README.md#支持清单)。

## 实现边界

**使用范围**。Unified Router 为 DSH 客户端提供模型服务。用户用本人正常授权的账号、订阅或 API Key 调用，按平台规则消耗对应权益。多账号用于本人在 DSH 中管理和选择账号。项目不向外提供可供他人调用的反向代理或共享账号池 API。

**协议适配的红线是“不添加异常字段”。** 这条规则同时适用于自研、社区代码和后续更新。审查要看最终发出的请求，包含登录、续期、目录、推理、签到、额度和错误重试。按同一产品、地区、版本、端点和调用阶段对照。目录和推理的字段允许不同。

| 检查项 | 项目判据 |
| --- | --- |
| 标识改写与字段裁剪 | 允许按目标协议改写客户端标识，主动删除官方客户端不发送的内容。仅凭名称、版本、平台标识被改写，或请求与通用 SDK 不同，不判违规。 |
| 新增字段与值 | 核对字段用途、值的来源和发送条件。重点查无依据的自定义标记、空值被串化为 `"undefined"`、无依据的同意声明、与实际账号或目录冲突的权益参数。已有字段填入异常值同样要查。 |
| 鉴权 | 只用本人获准使用的凭据，按流程登录、换票和续期。不伪造授权、设备证明、人机验证结果，不借用他人或他机的凭据，不跳过鉴权。普通会话标识和设备证明分开审查。 |
| 计费 | 保持实际账号、模型、订阅与计费归属一致。不得伪造用量、改报权益、规避正常扣费或将按量费用静默转嫁给其他账号。服务端计量的渠道按官方形态出站即可，扣费由服务端完成；不在本地判定计费是否成功，也不因此暂停可用路径。已出站的请求不重发，避免重复扣分。客户端上报用量的渠道才需要核实上报回执。 |
| 证据不足 | 社区实现、请求成功、余额变化和本地 Token 统计分别记录。都不能单独证明官方协议一致、上游授权或正式结算。缺少同端点证据时标待核实，保留触发条件与反例。 |

**风险提示**。即使仅供本人使用，第三方客户端、协议适配和多账号行为仍可能触发平台风控。不能假定平台只限制公开反代。Agent 卡片「模型提供方」开关统一提示第三方调用可能触发平台风控、限制调用或封号；API Key 卡片不使用这条 Agent 警示。

## 2026-12-12 出站字段复核

修复前的插件基线为 `0fed0a9`。本轮先用合成目录和内存请求接收器复现问题，再对照本机安装包中的程序代码。没有读取本机账号凭据、发起真实签到、推理或账单提交。TeleAgent 的独立测试由交接方完成，最新证据及插件接入状态见[交接复核](#teleagent-交接复核)。

### 本机客户端对照与修复结果

下列哈希为所查文件的 SHA-256 前 16 位，供后续复核版本。证据覆盖客户端构造请求和插件交给传输层的参数。底层网络库追加的字段、服务端是否接受、最终扣款均未实测。

| 渠道 | 官方实现依据 | 插件改动与边界 |
| --- | --- | --- |
| TRAE CN 3.4.32 | `resources/app/product.json` 标记为国内 IDE。`out/main.js`（`10f7f4529108d547`）中的 `_requestCheckinCredits` 额外调用 `_applyUgDeviceHeaders`，`_doFetchServerData` 的余额和付费状态使用基础请求配置。 | [积分请求](../vendor/channel-pack/src/trae-credits.ts)与[头部构造](../vendor/channel-pack/src/trae.ts)按用途拆分。签到状态、领取和余额使用 IDE 的 `req_source: 1`。签到两条路径复用已有设备标识，产品版本存在才发 `X-App-Version`。余额和付费状态不加签到专用头。删除无依据的营销与会话字段，不补猜测的可选系统或品牌值。保留原有鉴权、单次提交和待核实策略。 |
| CodeArts 0.2.9 | `resources/app.asar`（`5d8d839a93b39ce7`）中 `out/main/index.js` 的 `getFreeBenefitModels`、`getGatewayConfigByChannel`、`requestChannelModels` 分开检查福利和教育开关。`out/renderer/assets/index-Cj73HJxu.js` 的 `flattenBuiltinModels`、`channelOf` 按明确类型选择权益。 | [目录与传输](../lib/managed-providers/codearts.js)分别检查账号的福利和教育配置，仅采纳启用且业务成功的对应权益目录。教育类型优先，其余仅明确的布尔 `is_free_benefit: true` 可标为福利。零倍率不触发权益头。刷新会增加逐账号只读请求。[账号管理器](../lib/managed-channel.js)按模型 ID 与权益类型共同选号，发送前再查一次。同名冲突时沿用合并目录首条，不能在换号时静默改走普通计费。 |
| 千问办公 2.5.1-26120807 | `resources/app.asar`（`7eb577528dfb9bf1`）里的 `DesktopChatModesV2CatalogProvider` 与办公 CLI 的目录分开。`bin/qoderclicn.exe`（`edd977d3cf7834f1`）中 `models.list` 走模型列表接口，登录处理读取 `data_policy_agreed`。随包旧版 CLI 的 `setDataPolicyFromPoll`、`getUserInfoForAuth` 也读写账号偏好。 | [账号处理](../lib/managed-providers/qwenwork.js)与[目录请求](../lib/managed-providers/qwenwork-cosy.js)使用插件内逐账号勾选值。默认未勾选。只有用户勾选并保存成功后，目录与推理才发送 `agree`。登录、续期、粘贴凭据和上游已有选择均不代勾。取消后恢复 `disagree`。 |
| Qoder 中国版 | 当前没有可用账号，按用户要求跳过。千问办公随包 CLI 的行为不能证明独立 Qoder 的协议。 | 原目录固定声明仍待核实，未修改、未登录或安装。 |

### 千问办公的同意选项与失败提示

- 「账号与额度」中展开对应账号的「管理」，勾选或取消「我同意千问办公的数据使用政策」即单独保存。选择仅用于本插件该账号后续的目录和对话请求，不改官方账号的全局偏好，不另行提交同意请求。旧账号默认未勾选。保存未获确认时界面保留原值并提示核对。
- 上游明确要求确认时，目录页列出受影响的账号并提供「管理账号」。即使另一个账号返回可用目录，仍保留上次被拒的提示。账号展开区可以「刷新目录」。新一轮目录读取更新提示。
- 普通推理错误和流式拒绝都给出账号与原因。已勾选仍被拒时提示核对官方授权。仅凭 403、空目录或网络失败不会提示需要勾选。已选择账号但尚未发送的请求若发现设置已变化，会停止并提示重新发起。
- [拒绝原因识别](../lib/managed-providers/qwenwork-policy.js)按明确的语义信号匹配，使用合成错误做回归。未取得线上拒绝样本，无依据确认固定错误码。无法分类的拒绝仍可能显示通用错误。只公开本地提示与受影响账号 ID，不保存拒绝原文。

### 修复前的复现记录

下表的行号与现象对应修复前的基线。当前处理结果以上表为准。

| 渠道 | 复核结果 | 修复验收 |
| --- | --- | --- |
| TRAE CN | **已复现异常值。** `vendor/channel-pack/src/trae-credits.ts:143–157` 给 `traeCheckinHeaders` 传空对象，`trae.ts:307` 读取缺失的版本。签到状态、签到领取、额度余额、付费状态四条路径经标准 `Headers` 转换后都得到字面量 `App-Version: undefined`。构建产物 `lib/backend.js:6017` 也有此调用。推理另用 `traeSOLOHeaders`。 | 传递真实产品配置，覆盖四条请求及包装函数，断言最终请求头。现有只传完整产品对象直测头生成器的用例漏掉了这个问题。不能据此归因历史错误码。 |
| CodeArts | **已复现计费字段冲突条件。** `lib/managed-providers/codearts.js:549–569,1137` 将零展示倍率映射到 `free`，发送时又用 `free` 添加权益类型。合成目录明确标为非权益、`is_free_benefit=false`、倍率为零时，仍发出 `maas_type=benefit`。同样目录改为非零倍率后该头缺席。 | 将展示倍率与权益依据分离。覆盖明确权益、明确非权益、类型缺失和独立权益目录四种输入。尚未确认生产目录出现过冲突组合，也无证据证明实际少扣费。 |
| Qoder 中国版、千问办公 | **已复现无条件声明，协议语义待核实。** `vendor/channel-pack/src/qoder-cosy.ts:140` 与 `lib/managed-providers/qwenwork-cosy.js:98` 在没有传入同意状态时，目录请求仍写 `Cosy-Data-Policy: agree`。推理端 `qoder-request.ts:538`、`qwenwork-request.js:284` 按布尔值处理，缺省为 `disagree`。 | 分别核实两家目录接口的字段语义和同意状态来源。若表达用户选择，不能替用户同意。若确为该端点固定协议值，记录同端点证据。不能用推理接口的样本替目录接口定案。 |

### 其余渠道与容易误判的地方

- **WorkBuddy 国内版**。原先对标识改写和删除内容的担忧不计入异常字段。临时会话头在 `vendor/workbuddy/index.mjs:869–871` 被移除。国际版的增长事件和活动报告受 `site.ai` 限制，国内配置为假，离线检查未添加增长事件。另有独立的消息语义风险，特定工具历史下会补空助手消息，个别重试会改变系统消息的角色。见同文件 `1134–1145,4435–4441,4924–4935`。这类变化可能改变模型对指令的理解，未发现它们构造了额度或扣费回执。
- **小浣熊、TRAE、CodeArts、商汤控制台**。部分路径使用固定桌面平台、版本或浏览器标识。按本项目约定归为兼容标识，单凭固定值不判越界。跨平台与跨版本差异仍需回归。小浣熊统一模型模式的上游型号按实际账号套餐选择，见 `src/backend/providers/raccoon.ts:389–396`。
- **Qoder 中国版、千问办公**。目录与推理采用不同的机器字段来源。应分别核实这些字段是普通客户端标识还是需要平台授予的证明。当前差异不足以认定伪造凭证。Qoder 的活动请求另走 `qoder-machine.ts:499–509`，不能将目录实现的结论直接套用到签到。
- **Loomy、MiniMax Code**。复核了模型会话、出站头及续期。Loomy 的会话标识与设备取证令牌用途不同。MiniMax 托管请求仍使用本账号 OAuth，项目已有协议记录解释其 SDK 占位字段。未发现本轮能确认的异常权益声明。见 `lib/managed-providers/loomy.js:772–802,1083–1094`、`minimax-code-transport.js:110–150`。
- **11 张 API 卡片**。核对商汤 Token Plan，以及 Agnes、云知声、千帆、百炼、StepFun、白鹿和天翼 AI 的 API Key 实现，包括三张独立按量卡。主要检查凭据引用、出站目标及请求体转换。未发现套餐失败后自动改用独立按量 Key 的逻辑。该结论不覆盖所有第三方 SDK 默认头和平台实际扣款。天翼 AI 开放平台与 TeleAgent 独立。

### 插件服务范围与验证

插件通过宿主注册推理适配器。`lib/web-host.js:33,1045–1064` 的 `/api/unified-router` 是管理入口。按当前注册表展开的 74 个公开方法中没有提供模型生成或开启代理网关的方法。社区依赖保留网关代码，本插件构建产物中的登录监听使用本机回环地址。未发现本插件主动启动对外推理代理。宿主监听范围、其他插件、端口转发与部署配置需另行核实。

风险文案来源见 `lib/channel-specs.js:21`，开关显示逻辑见 `src/client/panels-core.js:487–512`。回归已加入 [TRAE](../test/trae-auth-protocol.test.mjs)、[CodeArts](../test/managed-channels.test.mjs) 和[千问办公](../test/qwenwork-channel.test.mjs)，检查交给传输层的字段、目录撤回、同名换号和账号同意状态。

本机 `npm run build`、两个构建产物的 `node --check` 及 321 项针对性测试通过。使用虚构账号核对亮色、暗色和窄屏渲染。全量 `npm test` 共 1,341 项，1,334 项通过。7 项失败与修复前一致，集中在 `agnes-image-tool.test.mjs` 和 `unisound-tools.test.mjs` 的 Windows 符号链接权限、文件模式和路径分隔符检查。

## TeleAgent 交接复核

2026-12-12 · 客户端 3.2.0 · 对照 [交接记录](TELEAGENT-HANDOFF.md)（`b948883`）、[扣分样本](TELEAGENT-DIRECT-CONNECT.md#实测数据)（`35c34da`）和当前工作区。以下实测来自交接方。本次核对了余额差额，随后完善了自管渠道实现并做离线验证。未再次使用账号或产生扣费。

交接方已用独立程序完成云端推理，观察到服务端扣减活动积分。撤回此前“只能通过本地进程调用”和“直连没有成功样本”的判断。**DSH 尚未注册 TeleAgent，订阅池扣减、逐笔对账和跨期续期仍未验收。** 现有「天翼 AI · 按量」是另一项服务，不承接此账号的失败调用。

### 证据及其适用范围

| 环节 | 交接新增证据 | 仍需区别的情况 |
| --- | --- | --- |
| 访问与会话 | 独立程序获得了正常模型响应。跨平台方案选用云端直连，Windows 本地 AIS 只作架构参考。 | 旧的 `40108` 属于早期实验，无法据此推断还缺一把密钥。单次请求被接受也无法证明第三方客户端的正式授权范围或其他系统的兼容性。 |
| 流式返回 | [交接第 2.4 节](TELEAGENT-HANDOFF.md#24-流式响应实测通过)记录了 SSE 的正文、思考、终止标记及逐帧累计的 `usage`。 | 此记录更新了旧文档的“流式未验证”。同一响应只采纳最后有效的累计值，逐帧相加会重复计数。流中断时保留未完成状态，不能据此推算扣分。 |
| 个人额度 | `chat-pro` 一次调用前后，活动积分减少 **0.79**，总余额同额减少，订阅池无变化。约 8 秒后观察到更新。 | 支持此样本由服务端计量。无法外推固定单价、扣费顺序、到账时限、其他模型或活动积分用尽后的订阅扣减。 |
| 登录续期 | 交接时当前登录态可推理，续期返回 `40115 session not found`。 | 当前登录可用与可长期续期分别验收。早期资料所写“续期端点可用”不能作为续期成功证据。 |
| 目录及装配 | 已识别种子目录与账号云端目录两个来源。 | 已用模拟服务在真实管理器中验证合并、选号、启停、流式调用和对账。[渠道表](../lib/channel-specs.js)和[自管注册表](../lib/managed-providers/index.js)均未装配 TeleAgent。 |

**按“不添加异常字段”复核。** 交接材料对部分可选字段的必填性表述不一致。成功样本只覆盖当时使用的组合，不能推出所有字段都必填。当前没有已装配的 TeleAgent 推理适配器可检查最终出站内容，故此项仍待验收。保留账号本人授权、真实计量、无额外权益声明的要求。

### 计费复核与恢复行为

| 交接样本 | 调用前 | 调用后 | 变化 |
| --- | ---: | ---: | ---: |
| 积分福利社 | 5,229.46 | 5,228.67 | −0.79 |
| 订阅套餐 | 6,000.00 | 6,000.00 | 0.00 |
| 总积分 | 11,229.46 | 11,228.67 | −0.79 |

两次分池之和与总额一致。**账户余额能反映扣减，但不提供本次交互的唯一回执。** 交接材料没有给出直连响应与正式用量明细之间可核对的同一交互标识。并发任务、迟到的账单或赠分都可能干扰余额差。

| 场景 | 工作区当前行为 |
| --- | --- |
| 请求尚未交给发送函数，用户取消或授权已变 | 释放本次账号和交互预留，下一次请求可正常准备，不发送用量。 |
| 调用已交给发送函数，随后超时、取消或断流 | 仅核对原交互。发送结果不明时不重发推理，不把取消视为免单。 |
| 明细暂缺、重复或只有零值 | 分别返回待入账、明细冲突或零值待核实。下次读额度或再调用时重查已有记录，无独立轮询任务。 |
| 本次交互有明确免单回执 | 允许正式零费用结算。仅有零余额或零值明细仍待核实。 |
| 服务只提供结算回执，不显示金额 | 核对租户、账号、模型、交互及结算终态。匹配后恢复，不编造积分数。 |
| 只有账户总额且没有任何结算接口 | 保留额度展示。在本版适配器中，发送前提示缺少结算能力，避免执行后形成无法核对的预留。这是本地实现限制，尚未证实服务方提供何种结算凭证。 |
| 登录态失效 | 提示重新登录。明确失败的同一授权不反复续期，不用其他账号覆盖它。账号目录刷新确认失效后，已选中但未发送的旧模型也无法继续调用。 |

内置模型只读核对，不提交额外用量。外部模型的旧同步分支没有接入此渠道。只读核对即使遇到外部用量记录也不触发提交。对账与展示失败不会触发模型重放。上述回执和账号授权列表是项目内的服务接口约定，尚无证据证明服务端直接返回这些字段。

### 接手后的实现和验收

- [渠道工厂](../lib/managed-providers/teleagent.js)使用可注入的授权服务。服务负责浏览器授权、会话引用、续期和实际发送。插件校验账号归属，合并并发续期，用旧凭据版本校验写回。未接入生产服务，未开放登录入口、用户界面或公开 RPC。状态回调可报告本地原因，真实界面提示仍待对接。
- [目录和积分](../lib/managed-providers/teleagent-data.js)先合入种子，再去重云端模型，只发布本账号明确可用的 ID。缺少必要数据时保留缓存，明确空授权列表时撤回目录。个人余额与分池分别展示，不重复相加。
- [流式返回](../lib/managed-providers/teleagent-stream.js)保留正文、思考和工具增量。正常结束时只交付最后一份有效累计用量。中断时返回本地错误，不补成功标记。
- [计费记录](../lib/managed-providers/teleagent-billing.js)按账号与租户隔离，区分只读核对和确认未送达后的重试。模型提供方关闭后，启用账号仍能通过额度读取核对迟到账单。
- [渠道测试](../test/teleagent-channel.test.mjs)和[计费测试](../test/teleagent-billing.test.mjs)共 23 项通过。含其他渠道在内的 344 项相关测试全部通过。全量 1,352 项中 1,345 项通过，剩余 7 项为前文所列 Windows 既有问题。

```powershell
node --test test/teleagent-channel.test.mjs test/teleagent-billing.test.mjs
```

**生产接入尚缺的部分。** [官方个人套餐](https://ta.teleai.com.cn/pricing)介绍积分与产品权益，[接入 TeleAgent](https://www.teleai.com.cn/doc/efishKT14hYeEVR1FvYN/KoM0ZAIbiP6UkC0y1LHA)说明在客户端添加外部模型服务商。本次核对的资料没有给出 DSH 独立调用内置模型、绑定本人订阅及续期的官方开发者接口。当前服务契约只有模拟实现。真实续期、出站字段、计量归属和平台支持范围仍待核实。无需为验收主动耗尽活动积分。

## 历史协议与交互对照

早期 TRAE 使用旧 SOLO 配置，曾把固定平台信息混入其他宿主。后续已调整登录、推理设备字段和旧凭据识别。历史错误、版本差异和本轮发现分开记录。下表仅覆盖当时核查的功能，第三方资料用作交叉验证。

| 渠道 | 对照资料 | 核查结论 |
| --- | --- | --- |
| 千问办公 | [Buddy2api 协议说明](https://github.com/wicm84266964/Buddy2api/blob/main/README_EN.md#reasoning-effort)、本机官方桌面 2.3.3 目录实现、2026-12-08 目录与推理活体探针 | 旧推理接口的二态能力与桌面目录的分档政策分开。只给旧目录宣称能思考且桌面无分档政策的模型提供开关；桌面 `levels`（含 `auto`）声明的全部 wire 档位发布为可选档，默认取 `default_level` 的声明值（探针：各档与 off 均被旧入口接受；省略 effort 上游自行兜底≈auto）。有效上下文、图片能力进实际请求。工具参数按调用收集；只合并可证明是完整重复或累计快照的参数，冲突时整批拒绝。 |
| TRAE | 本机 TRAE CN 3.4.32 实测（请求形态与协议由本插件自建） | 仅声明真实常规/Max 档，切换同时影响宿主预算和实际请求。保留显式 partial_arguments，识别累计 arguments，遇到不一致的调用标识或独立参数对象不重组执行。 |
| Qoder 中国版 | [官方 SDK 样例](https://github.com/QoderAI/qoder-agent-sdk-samples/blob/main/python/model-selection/main.py)、[同类 DSH 插件](https://github.com/chilianxiao/dsh-qoder-connect) | 已按目录提供真实窗口和档位；显式值进入请求，并行工具与工具结果保留 ID。另一实现改走 CLI，非等价传输，不据此更换。 |
| 小浣熊 | [Pi 同类实现](https://pi.dev/packages/pi-provider-xhx) | 对照实现的请求字段来自另一条路由；当前直接路由有独立的档位声明与映射，不移植不同端点的字段。 |
| WorkBuddy | [OpenCode 实现](https://github.com/leezone/opencode-workbuddy-connect)、[Buddy2api](https://github.com/wicm84266964/Buddy2api/blob/main/README_EN.md) | 已读取目录的输出、上下文和推理档位；独立通道保留工具与思考历史，另有原生 Messages 分支。API Key 网关的档位不能套用。 |
| AStudio | [协议文档](https://github.com/keeptrue/astudio2api/blob/main/docs/PROTOCOL.md) | 支持目录的 max_tokens 输出别名，优先 max_output_tokens；继续走原生 Responses，不照搬 Chat Completions。 |
| CodeArts | [同类 DSH 插件](https://github.com/ipfans/dsh-connect-codearts)、[公开协议说明](https://github.com/2951461586/CodeArts2API/blob/main/docs/RECON.md) | 保留 thinking-variants 的 none 档，在请求里使用原 wire 值。上游仍可能回传思考，不能把这个档当作所有模型都无思考输出的保证。 |
| Loomy | [桌面链路协议说明](https://github.com/Patrick130306/loomy2api/blob/main/docs/PROTOCOL.md)（1.x 基线，仅作历史对照）、本机官方 2.0.0 运行时代码 | 2.0 改为官网浏览器 / 官方 Workspace 短信登录换短期模型会话 + `X-Loomy-Client`/`X-Loomy-Kernel` 身份头，目录按 `protocol` 分流 OpenAI / Anthropic；每日积分改走 Workspace 主动领取。旧版 1.x 会话/出站形态已移除。 |

验证边界：静态对照、目录样本、合成 SSE/参数与设置读写不等于生产账号实测。千问办公各 wire 档与 off 在旧推理入口的实际响应已于 2026-12-08 用最小探针（`max_tokens=200`、8 变体）实测接受；仍未核对：flash/pro 等无桌面政策模型的官方默认开关态、官方 UI 的档位命名与默认显示。

## 国内客户端发行与接入版本

**2026-12-05（UTC+8）** 复核公开发行元数据；下文 Windows 安装包和 CLI 实测仍是 12 月 4 日的对应版本。以下比较同产品、地区和发行渠道。版本的含义要看它的消费者：操作系统安装的程序、随包组件和适配器中的旧协议常量不是同一件事。重复核实公开发行可在项目或安装包目录运行 `npm run check:client-releases`；这个命令不读取账号、安装程序或写入适配器。

| 渠道 | 正式发行或迁移证据 | 路由如何使用 |
| --- | --- | --- |
| 商汤小浣熊 | [Windows x64 下载](https://xiaohuanxiong.com/download/catalog?platform=windows-x64)与[桌面更新清单](https://sta-volc.xiaohuanxiong.com/office-agent/win/latest.yml)均为 **1.2.7**；本机签名有效的桌面端亦为 1.2.7。随包 Box Agent 的运行时清单另标 1.0.0。 | 免费和订阅共用版本配置。移除未使用的旧 UA；积分用的 `v1.0.35` 没有同组件的替换依据，不冒充 1.2.7。[Box Agent 的 ACP](https://github.com/Raccoon-Office/Box-Agent/blob/main/docs/INTEGRATION.md)面向本机 Agent；[非流式文本辅助](https://github.com/Raccoon-Office/Box-Agent/blob/64ba9fee40dbaa9558b4fe5f00ae813a062ce42a/docs/ACP_PROTOCOL_CATALOG_MAIN_CN.md#L183-L191)也不能替代保留 DSH 账号选择、流式消息和工具权限的模型传输。 |
| WorkBuddy | [国内 Windows 正式归档](https://www.codebuddy.cn/docs/workbuddy/Download-History)：**5.11.3**（构建 43806934），本机同版内置 `@genie/agent-cli` **2.176.0**。[更新日志](https://www.codebuddy.cn/docs/workbuddy/Changelog)的 **5.12.3** 标注为灰度。 | 社区适配器内的 5.9.3 / 2.165.0 是旧协议取样，不是本次升级的客户端。桌面内置 CLI、公开 CodeBuddy Code CLI 和 Agent SDK 不同包；不把桌面账号切到 SDK 密钥或企业计费。 |
| 千问办公 | [国内桌面日志](https://docs.qwenwork.cn/release-notes/desktop.md)：**2.4.5**。Windows x64 安装程序构建号未在本轮复核；本机原启动器为 2.3.4.26113001。 | 上次隔离运行 2.4.4 安装包中的办公 CLI：它与 2.3.4 随包 CLI 报告相同的 `0.1.0-2f629b8-client`，帮助列出 `tools` 和 `user`，未列出独立聊天或模型目录入口。未原位安装；[标准版开放平台](https://help.aliyun.com/zh/qwenwork/cn-developer-standard-open-api)的应用会话也不能替代个人钱包的模型接口。 |
| Qoder 中国版 | [桌面](https://changelog.qoder.cn/app) **0.6.2**（本机 0.5.21，未原位升级）、[IDE](https://changelog.qoder.cn/ide) **1.42.2**、[原生 Windows CLI](https://static.qoder.com.cn/qoder-cli-cn/channels/manifest.json) **1.1.106**。CLI 日志的条目可能晚于实际发布。 | 结构化目录不可用才走 CLI。本机独立程序由 1.1.92 更新到 1.1.105，现有授权实测列出 **15 个纯显示名**，不是 15 个可直接用于推理的 ID。桌面随包 worker 的旧采样和 npm 兼容包不是对原生程序的锁定。见[官方 CLI 接入](QODER-CLI.md)。 |
| TRAE | 本机签名有效的 TRAE CN **3.4.32**（`packageType=TRAE_CN`，`quality=stable`，内置构建 **2.3.115364**，`product.json` 的 `traeVersionCode=20250325`）。旧 TraeWork / SOLO 的[官方迁移公告](https://forum.trae.cn/t/topic/184023)指定 **0.2.2**，不再作为本插件的登录客户端号。 | 新登录的实测可用身份是本机稳定版：客户端号 `ono9krqynydwx5`（旧 SOLO 的 `en1oxy7wnw8j9n` 已不再使用）、`x_app_version=3.4.32`、`x_app_type=stable`、`plugin_version=2.3.115364`、`auth_from=trae`、`login_channel=native_ide`，设备类型跟随宿主（本机 `windows`），聊天/目录版本码 `ideVersionCode=20260917`（`traeVersionCode=20250325` 是遥测值不作聊天版本码）。这些是**实测能跑通的组合**，不是穷举证明的「唯一必须值」：版本码门槛只验证过 `20250325` 失败、`20260917` 与 `20261201` 通过，临界值未穷举；旧客户端号能否授权也未被单独证伪。`llm_utils_chat` 的 `4011` 已定位为出站 `X-Device-Id` 的**形态**（32 hex 被判定异常客户端，官方桌面用 15 位数字），与客户端版本号、`machine_id`、品牌、系统版本都无关；`create_agent_task` 路径未取到推理成功样本，不并入该结论。详见 [probe 记录](trae-create-agent-task-probe.md) 的修正结论。[企业 CLI](https://docs.trae.cn/cli_about-trae-code-cli-2)的 [ACP](https://docs.trae.cn/cli_agent-client-protocol)是 Agent 接口，不代表个人模型订阅已开放给第三方。 |
| CodeArts 码道 | [华为官方下载](https://codearts.huaweicloud.com/download.html)仍列 Windows 桌面 Beta **0.2.9**；本机同版 `work` 产品清单的插件版本为 **5.1.0**。 | 两者与现用组件一致。IDE `26.11.302` 和独立扩展 `26.11.300` 不替换桌面内的插件。 |

该表不改变现有账号、积分、费用来源或启停设置。小浣熊、Qoder、TRAE 的仓库实现用于独立模式，共用模式继续由外部 channel-pack 提供。九张 API 卡和已停用渠道不追桌面版本；MiniMax Code 另按[官方运行时版本](MANAGED-CHANNELS.md#6-minimax-code国内版)验证。

### TRAE CN 3.4.32：桌面身份与插件推理路径

2026-12-11 核对本机签名有效的 TRAE CN 3.4.32（内置构建 2.3.115364，`traeVersionCode=20250325`）：Agent 组件同时包含 `/api/agent/v3/llm_utils_chat` 与 `/api/agent/v5/generate`、`/api/agent/v5/invoke` 等路径。静态标记无法确认桌面对话实际命中哪条路径。未发现官方发布的个人订阅模型替代接口。插件对话与目录走 v3，线路与请求形态由本插件按本机实测自建；登录 URL 与这两类请求头使用上表的稳定版身份。`machine_id` 只使用账号登录时保存的值、不从桌面日志复制；`device_id` 由插件自己生成并持久化（见下方修正结论，旧存档的 32 hex 会按 uid 派生 15 位兼容），同样不取桌面值。

同日使用本机已授权的插件账号直连 `/api/agent/v3/llm_utils_chat`：HTTP 200，SSE 业务码 `4011`，无 `Retry-After`、无模型完成事件。桌面补全扩展把该码命名为 `ABNORMAL_ACCOUNT_LIMIT`，与 `USER_REQUEST_LIMIT`（4007）分开；插件不把它当成可重试频控。登录与出站身份已对齐本机 TRAE CN 3.4.32（客户端号 `ono9krqynydwx5`），重新登录签发的新票同样返回 4011 —— 签发客户端不是决定因素（当时据此判断为账号级风控，该判断已被下方修正推翻）。

**2026-12-11 受控实验矩阵（同一账号、同一出口 IP，桌面端同账号可用）：**

| 变体 | 结果 |
|---|---|
| 旧 SOLO 票 + 旧请求头（0.1.69 / macos） | 4011 |
| 重新登录的 TRAE 票 + 对齐头（3.4.32 / windows） | 4011 |
| 上一行 + body 补 `conversation_id`/`access_type`/`is_remote_req`/`request_seq`/`user_id`/`device_id`/`ide_version` + `X-Request-ID` | 4011 |
| 按早期公开做法复现：`chat_v3` + `model`/`model_name` 带 `__dev` | 4011 |
| 上一行经本机 mihomo 代理（7890） | 4011 |
| 直连 vs 代理出口 IP（Cloudflare trace） | 相同（TUN 全局代理，桌面与插件同出口） |

补充实验：把 `function` 改成桌面实际用的 `utils`（含 `usage:optimize_user_input`）仍返回 `4011`，当时据此判断「整个 v3 端点对该账号被风控标记」——该判断已被修正（见节末），但「与 function 无关」这一观测仍然成立。

本机静态与实测观察：桌面 agent 聊天**不走** v3 `llm_utils_chat`；该端点只服务 `function:"utils"` 的短辅助调用（search_replace_fix、review judge、optimize_user_input、图像描述、分支名，120s 超时）。真正的 agent 聊天走 server-run task 协议 `/api/agent/v3/create_agent_task` / `commit_toolcall_result` / `resume_agent_task`（`harness/cloud-api/src/v4/cloud_client.rs`）与 `/api/agent/v5/generate` / `invoke`（`v5/src/request.rs`），服务端自建 prompt 与 tools，流可能 AES-GCM 加密，不是 OpenAI 式 chat。v5 裸路径在公网域名返回 TLB 502，本机 harness 无 HTTP 端口（仅 CDP），原生 Rust 直连不经 Chromium 网络栈。

**修正结论（同日复核）**：上述实验都只改版本号、body 字段与出口，**没有单独改 `X-Device-Id` 的形态**，因此把范围收窄到「只改一个头」做对照后结论反转 ——

| 组合 | 结果 |
|---|---|
| 插件设备（32 hex `X-Device-Id`）+ 插件版本码 | `4011` |
| 桌面设备（15 位数字）+ 桌面版本码（1.107.1 / 20260212） | `4001` 参数错误 |
| **桌面设备（15 位数字）+ 插件版本码（3.4.32 / 20260917）** | **正常输出** |
| 插件设备（32 hex）+ 桌面版本码 | `4011` |
| 按 uid 派生的 15 位数字 | 正常输出 |
| 随机 15 位数字 | 正常输出 |

结论（仅适用于 `llm_utils_chat`）：`4011` 只取决于 `X-Device-Id` 形态，`machine_id`（32 或 64 hex）、`X-Device-Brand`、`X-OS-Version` 都不是判据。版本码用插件现行的 `3.4.32 / 20260917` 是实测可用组合；照搬桌面的 `1.107.1 / 20260212` 会掉进 `4001`，但两者之间没有穷举临界值。修复只需形态对齐，**不需要读取或搬运桌面设备凭证**。端到端用插件自身代码构造的请求头已得到 HTTP 200 与完整事件链。`4011` 与 `1001`/`1002`/`1003`/`4010` 在适配器里按「需要重新授权」处理（换号与重发无意义），文案指向「移除该账号后用「添加账号」重新授权」——**这不是说 4011 都能靠重新授权修好**。另有一条未验证的兼容边界：旧 clientId 签发的 refresh_token 用新 clientId 续期是否被接受未实测（票面不含 client 字段，无法推断），若失败会走「请重新授权」，用户按文案移除重加即可得到新身份的新票。v4 / v5 逆向成果仍保留在 [v5-wire](trae-v5-wire.md) 与 [v5-transport](trae-v5-transport.md)，但不再是必要方向。

本机近期桌面日志能确认同一网关域名，但未记录可区分 v3 与 v5 的路径。官方 [TraeCode Plugin](https://docs.trae.cn/plugin_what-is-trae-plugin) 是面向受支持 IDE 的成品扩展；[CLI 2.0 的 ACP](https://docs.trae.cn/cli_agent-client-protocol) 是企业旗舰版的 Agent 会话入口。这两个官方入口没有提供 Unified Router 当前所需的个人订阅模型传输契约。

### 小浣熊：ACP 是官方运行时，不是加密黑箱

**2026-12-04 核验**：本机安装的 1.2.7 里，`resources/app.asar`（21183 个条目）与 `resources/box-agent-runtime/` 一起构成完整客户端。随包的 `bin/box-agent-acp.exe`（19,553,680 字节）是 **PyInstaller 打包的 Python**，可完整解出 3870 个模块（含 `openai` / `anthropic` / `httpx` SDK 与 270 个 `box_agent` 模块）。它**不含加密或请求签名**：全文检索 `x-signature` 只命中 `box_agent/kernel/loop.py` 的调试打印，上游请求没有 HMAC 签名层。因此「按官方形态发请求」是协议层工作，不涉及破解。

它同时**不是**单纯的传输协议：`box_agent/kernel/loop.py`（144,817 字节）、工具引擎、skills、memory、subagent、CUA 都在这个运行时里，与 DSH 的 agent loop 同层。本插件因此只对齐**Electron 主进程那一层**（登录/续期、`auth.json`、模型目录、积分、请求形态），agent loop 由 DSH 承担。

**已对齐的推理请求形态**（回归 `test/raccoon-acp-shape.test.mjs`）：

| 项 | 官方依据 | 插件 |
|---|---|---|
| 五个小写 `x-client-*` 头 | `client_info.py` 的 `ClientInfo.headers_for_url` | 已对齐 |
| `x-client-platform` 三段 `desktop-windows-x64` | 同上 + 主进程 `normalizeDesktopPlatform` | 已对齐 |
| `x-client-os-version` 平台一致性门控 | `headers_for_url` 对空值跳过（`_clean_header_value`） | 已对齐：宿主真实 OS 与声明平台不一致（Android proot / Linux 容器 × Windows 形态）时**省略**该头，不发 Linux 内核串冒充 Windows；同 OS 时 `os.release()` 现算（与官方 `getSystemVersion()` 同源），显式配置值优先 |
| **不发** `x-client-device-id` | `buildBoxAgentClientInfo` 只填 5 字段 | 已对齐 |
| `stream_options.include_usage` | `openai_client.py` 的 `_request_body_params` | 已对齐 |
| `X-RACCOON-Session-ID` | `llm/base.py` 的 `_agent_headers` | 已对齐（来源 `GenerateOptions.sessionId`） |
| `X-RACCOON-Call-Kind` | 同上 + `acp/__init__.py` 的 `_run_llm_prompt` 词表 | 已对齐（**不是**原样透传：`session-title`→`title_generate`、`compaction`→`context_summary`、其余→`utility`；空 purpose 不发）。**2026-12-05 复核官方公开源码**（`Raccoon-Office/Box-Agent` main：`llm/base.py` `_agent_headers` 只发非空项；`kernel/loop.py` 主对话循环 `call_kind` 默认空串；全仓库不存在 `session_turn` 这个头值——`turn_usage` 是 ACP 事件 type，不是 Call-Kind）。magpie 插件恒发 `X-RACCOON-Call-Kind: session_turn` 与官方 ACP 形态不符，不采纳 |
| `X-RACCOON-Turn-ID` / `-Title` | 同上 + `acp/__init__.py` 的 `f"{session_id}-turn-{turn_counter+1}"` | 已对齐：`GenerateOptions` 不携带这两个值，故由挂载层从宿主会话域注入 —— turn 号来自 `turn/start` 事件（`@deepseek-ai/dsh-session` 的 `SessionEventMap`），标题来自 `ctx.sessionTitle.get(session)` 快照；宿主服务缺席或无快照时**保持缺席**（官方同样只发非空项），绝不编造 |
| `X-Org-Code` 仅非空才发 | `auth.py` 的 `org_code`（空 / `personal` / 非 ASCII / 含控制字符 → 空串）+ `llm/base.py` 非空才发 | 已对齐（`raccoonOrgCode` 统一归一；推理、模型目录、积分 v1/v2、桌面端 v1 全部适用） |
| 非 ASCII 头值按 UTF-8 字节 | `_agent_headers` 的 `cleaned.encode('utf-8')` | 已对齐（latin1 视图，线上同一串字节，已按 hex 实测比对） |
| 含控制字符的头值 | —（官方 strip 后若仍有控制字符，httpx 会拒） | **跳过该头**：`fetch` 会抛 `ERR_INVALID_CHAR`，关联头不值得让整轮推理失败 |
| 托管思考 `off` 省略字段 | `llm/reasoning.py` 的 `unified_thinking_params`：关闭思考返回空参数集（交服务端默认） | 已对齐：`off` **不发** `raccoon_thinking_level`（上游实测不认字面量 `"off"`，magpie 实测发了也关不掉默认思考的模型）；`can_disable=false` 的手改残留仍退默认档（官方钳 `level_1`，本仓库口径宁可多思考） |
| 账号风控冷却 | 200109 文案「限制将在几小时后自动解除，期间不支持提前恢复」 | 明确码 200108/200109（HTTP 拒单或 SSE 错误帧）→ 该租约落 **3 小时**全号冷却（`RACCOON_RISK_COOLDOWN_MS`，同 magpie plugins#1839），后续选号跳过；仅文案兜底命中不标记（防误伤）；不重试、不换号，错误仍原样 `PERMISSION_DENIED` |

⚠️ **两套头不可合并**：积分端点走 `X-Client-Platform: desktop-windows`（两段，`desktopDeviceIdentity.js`），推理走 `x-client-platform: desktop-windows-x64`（三段）。前者大写两段、后者小写三段，合并会让某一侧取值变错。

**账单端点**：`GET /api/web/points/v2/bills`。签到和登录奖励只读收入流水（`type=income`），按 `paging.limit` 和返回的游标分页，不传 `paging.offset`，最多读取 10 页。不把不完整的账单当作未到账的证据。余额仍用 `points/v1/balance`；个人账号在 `points/v1`、`points/v2` 与 `desktop/v1` 都不发送 `X-Org-Code: personal`。

**登录链路**：从 0.9.15 起，独立模式的「添加账号」默认打开官方浏览器授权页（`desktop_callback=loopback`），不注册自定义系统协议。浏览器须能访问运行宿主设备的回环地址。接收端仅监听回环，核验来源、路径与本次登录的随机 `state`，在兑换前标记授权码已消费。旧扫码/短信本地页仅在调用方显式选择 `method: 'legacy'` 时使用，不因授权失败而自动切换。

**每日签到的边界**：官方 1.2.7 有需要用户在浏览器中完成验证的显式领取流程，也会读取 `GET /office/v3/setting_info`。插件保留后者，并以当日发放账单核实是否到账；没有正面回执时显示未核实，不模拟人机验证。

**异步结算与上游回执（2026-12-07 实测修正）**：四账号当日 `daily_grant` 500 分全部到账，但落账时间（00:00:25–00:01:13）晚于调度器触发后的立即读账单——旧实现因此天天「未核实」。现在 `checkInRaccoon`：①今日发放账单已在 → 早退 `already-claimed`，不再触发；②触发回包自带 `daily_point_claim`（`status:'claimed'` + 当日 `business_date_timestamp`）与 `point_grant_popups` 发放提示，先认这两个上游回执（金额取提示，取不到不报数）；③无回执且账单完整但无新增时，对账单做有界只读重读（默认累计 5/15/30s，绝不重新触发）。只读核实走 `checkinStatusRaccoon`（当日收入账单，内部端点 `raccoon.checkinStatus`），供调度器 verify 与手动「查询状态」；自动路径不再轮询核实（见 AGENTS.md 自动签到策略）。

**本次 Windows 验证可复核的部分：**


- Qoder 原生 1.1.105 的 x64 ZIP 与厂商清单的 SHA-256 相符：`4b12c0e9d53b666c3b7431fc37745aa8a6a2da7919178724f2049b72128421c2`。实际安装的 EXE 签名有效（BRIGHT ZENITH PRIVATE LIMITED），本机 SHA-256 为 `2237abdd3d80d3071c5a31f25b944f356bb6773ebba5af68c2d8ce0c85e609d6`。空用户目录正确提示未登录；已有登录返回 15 个显示名，插件在不读取历史缓存的情况下能映射其中 13 个。`MiniMax-M4` 与 `Step-5` 没有已确认的调用 ID，因此不猜、不转指预览版，也不据此清理开关。未验证各模型的调用权益。
- 千问办公 2.4.4 Windows x64 安装包为 439,914,880 字节；本机计算 SHA-256 `6c17a560cb2ee1e8013d3ec823039530fec50c355a0883f2f32d7263650a6ead`，不是厂商公布的摘要。安装包和提取出的 `qwenwork` CLI 均通过 DingTalk 签名核验，只跑了版本与帮助；没有运行安装程序，也没有读账号、钱包或发送推理。
