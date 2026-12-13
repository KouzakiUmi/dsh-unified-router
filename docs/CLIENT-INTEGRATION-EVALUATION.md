# 桌面客户端接入评估

初评于 2026-12-11。2026-12-13 复核六个客户端。本文只记录脱敏研究步骤和结论，实际支持范围见 [README](../README.md#支持清单)。

## 结论速查

**本轮仅将 QuWork 接入 Unified Router，作为默认关闭的实验性模型提供方。** 选择普通 DSH 独立登录，用户无需另装 QuWork 或社区插件。六个产品中，尚未验证任何一个能在独立 DSH 中完整使用个人订阅、保留本地工具和权限控制，并按官方规则结算。

| 产品与本机版本 | 公开处罚反馈 | 对 Unified Router 的判断 |
| --- | --- | --- |
| WPS 灵犀 1.3.65（初评） | DSH 插件作者自述灵犀权限被封，后恢复。WPS 社区有官方风控说明 | 停止订阅直连研究 |
| Perch AI / Perch Terminal 2.5.11 | 有用户自述用 DSH 跑任务后封号，原因未核实。官方明确警告可能停号 | 不用普通套餐做模型提供方 |
| DuMate 百度搭子 1.0.101 | 未找到可核实的封号个案。有模型级限流报告 | 官方合作 OpenAPI 最接近目标，需审核。企业 Agent API 可另做集成 |
| QuWork 1.8.0 | 未找到可核实的封号个案。有目录缺字段导致的调用故障 | UR 已做独立适配和离线验证。跨端登录、第三方使用许可及真实计费待核实 |
| 华为果办 OfficeAce 1.11.0.294 | 未找到可核实的封号个案。目录被拒、未订购套餐均有报告 | 有 DSH 流式和工具调用先例，账号权益、上报要求和外部接入许可待核实 |
| DeepAI Code 0.3.58 | 未找到可核实的封号个案。有网络条件和登录资格导致的拒绝 | Pro API 明确排除 Code，第三方应用需事先书面同意。另受项目国内版定位限制 |

## 研究方法

1. 核对产品名和别名，区分 QuWork 与千问办公、果办与码道、DeepAI Code 与通用 DeepAI API。检索 DSH、Magpie、OpenCode、2API 等社区项目的 README、Issues、讨论及公开论坛，交叉检索封号、限制、封禁、停用、ban、suspension 和错误码。未见个案只描述本次公开检索结果，无法覆盖私群、未公开的处罚或后续变化。
2. 优先找明确描述产品、第三方使用场景和账号后果的一手反馈。已有相关自述的渠道止于核实反馈、产品归属和官方限制。其余渠道先看社区实现，再检查本机发行包的清单、配置、随包说明和官方文档。社区作者报告的测试结果单独标明。
3. 以本人正常授权、原账号权益和 DSH 本地执行工具为目标，分别核对目录、系统指令、工具往返、取消、计量、额外上报和用户同意。沿用[项目协议审查边界](AGENT-PROVIDER-PROTOCOL-AUDIT.md#实现边界)。本轮未读取个人凭据，未安装或运行第三方插件，未向上游发起登录、推理、签到、订购或合作申请。

## 已有封禁自述的渠道

### WPS 灵犀

[dsh-plugin-lingxi 作者](https://github.com/mzhz666/dsh-plugin-lingxi)自述，2026-12-01 账号的灵犀权限受封禁，桌面、网页和手机同时失去使用权限，12-03 恢复。[WPS 官方社区的工作人员回复](https://bbs.wps.cn/topic/103035?chan=xt05)说明反代可能触发封禁并给出申诉渠道。这条回复解释了该现象，但没有裁定插件作者个案的触发原因，也没有证据表明整个 WPS 账号永久封禁。

12-11 初评能读到目录，但独立推理缺少客户端运行期会话。社区后来报告过推理成功，单纯以技术不通解释放弃已不充分。基于实际权限损失停止推进，未追加实号验证。

### Perch AI

2026-11-09，NodeLoc 同一发帖人在[第 11 楼自述已封号](https://www.nodeloc.com/t/117066#post-11)，并在[第 17 楼说明曾用 DSH 调用 Perch 跑任务](https://www.nodeloc.com/t/117066#post-17)。具体插件、调用方式、停号期限和平台归因均未知。[DSH 社区插件说明](https://github.com/iuaiti/dsh-provider-perchai/blob/main/README.zh.md#L57)与 [perch2api #1](https://github.com/jawkills/perch2api/issues/1)另记录了推理被拒，后者当时仍能读取账号及目录。这些拒绝记录不能单独证明封号。

本机 Perch Terminal 的应用清单指向 Perch AI。[官方定价页](https://www.perchai.app/pricing)和[条款第 6、7 节](https://www.perchai.app/terms)将 Starter、Pro、Ultra 的托管模型权益限定在官方网页、桌面和 CLI，直接调用需另获授权，反复尝试可能停号。官方 [CLI](https://www.perchai.app/docs/using-perch/cli) 有整任务执行与结构化输出能力，执行方是 Perch，不能据此承诺 DSH 本地工具逐次审批和执行。

## DuMate 百度搭子

**修正初评。** 旧报告只验证了客户端内部回环的限制。社区已有独立云端实现，百度还公布了两种面向开发者的接口，需要按各自的身份和计费范围分别判断。

### 社区实现及限流

- [magpie-dumate #18](https://github.com/R227BOUT/magpie-dumate/issues/18) 的标题询问 429 是否为封号，跟帖仍能用部分模型。[Magpie #9250](https://github.com/yetone/magpie/issues/9250) 记录等待后首次调用成功。[#9310](https://github.com/yetone/magpie/issues/9310) 记录一个模型限流后，宿主把冷却扩大到整个账号，同账号在官方端的其他模型仍正常。不能用这几例认定整号封禁。
- [dsh-dumate-provider 1.7.0](https://github.com/JieZhiF/dsh-dumate-provider) 声称支持个人账号、对话和积分，也提示有账号风险。[dsh-connect-dumate 0.3.6](https://github.com/danniod/dsh-connect-dumate) 的[适配器源码](https://github.com/danniod/dsh-connect-dumate/blob/main/src/provider.ts)处理系统消息、流式思考、工具调用及取消。作者标明新版云端流程尚未在真实宿主复测。
- 本机 1.0.101 的随包模型配置使用个人配额、兼容模型组件和本地回环。这只能解释桌面端内部结构。[个人付费协议](https://cloud.baidu.com/doc/Dumate/s/ymowkv4zo)第 5、7、8 节涉及本人使用、账号处置和技术限制。社区实现没有解决外部插件授权问题。

### 官方可行路径

| 核验点 | [标准化 OpenAPI](https://cloud.baidu.com/doc/Dumate/s/ymu8cfo0x) | [企业 Agent API](https://cloud.baidu.com/doc/Dumate/s/8mwc0j8yi) |
| --- | --- | --- |
| 申请与身份 | 文档涵盖硬件和软件，注册可用个人或企业实名。仍要申请合作、审核并区分沙盒与生产。首次关联依赖应用跳转的用户身份 | [企业管理后台授权](https://cloud.baidu.com/doc/Dumate/s/umtl6r27w)，在云端创建智能体和会话 |
| 目录和系统指令 | 第 3 节支持逐轮指定模型和系统提示词。还须确认可用模型及上下文档位的来源 | 有[企业模型目录和思考档位](https://cloud.baidu.com/doc/Dumate/s/mmx2qa69v)，支持定义智能体系统指令 |
| 工具与权限 | 可收流式事件、处理权限请求、取消并在断线后核对会话状态。旧工具开关已弃用，未找到任意 DSH 工具定义及本地执行回填的完整契约 | [创建智能体](https://cloud.baidu.com/doc/Dumate/s/Xmw96fzbo)支持调用方执行自定义工具并回填，工具总数上限 256。省略内置工具集配置会默认开放内置工具，应显式限制并验证执行方 |
| 计费与数据 | 第 6 节有 Pro/Max 档位、可用积分、每日积分、单条消息费用及消费流水，可用于交叉核对。沙盒不扣真实积分，生产环境扣费。未公布固定并发数 | [企业资源点与个人积分分开](https://cloud.baidu.com/doc/Dumate/s/smqi07a9i)。需要向用户说明云端会话、文件及工具结果的数据范围 |

**先核实合作资格。** [实际申请表](https://cloud.baidu.com/survey/dumate_hardware.html)要求填写公司和产品信息。需确认个人开发者的本地 DSH 插件是否受理、能否关联已有会员、凭据能否由本人独立持有，以及 DSH 能否保留工具定义、审批和执行。得到确认后可先用沙盒核对流式取消、拒绝权限和工具往返。沙盒无法证明生产订阅的扣费归属。企业路线应单列，不能把企业工具能力或限额套给个人账号。

## QuWork

### 社区实现

[@zjk01/dsh-connect-quwork 0.1.2](https://github.com/zjk648491625/dsh-connect-quwork) 提供目录、工具和积分显示。[另一份 DSH 实现](https://github.com/Haruka06317/dsh-connect-quwork)称会话每轮消耗积分并提示账号风险。[quwork-auth](https://www.npmjs.com/package/quwork-auth) 另有浏览器登录方案。这些资料能说明存在技术先例，无法证明获准在外部 DSH 消耗订阅或完成了逐轮对账。

12-11 的 [dsh-providers-hub #240](https://github.com/iJetLi/dsh-providers-hub/issues/240) 报告切换模型失败，次日维护者定位到新模型缺少上下文窗口，压缩预检失败。另查 [0.1.2 的目录实现](https://github.com/zjk648491625/dsh-connect-quwork/blob/main/lib/catalog.js#L69-L79)，缺窗口时回填 128,000，可用集合为空时将条目标为可用。移植时要区分读取失败、确认空目录和有权调用，避免猜测窗口或扩大权益。

### 本机与公开目录对照

1. 本机 QuWork 1.8.0 的 `resources/dsh-plugins` 清单列出 `qurwork-model-router` 1.0.3 和 `qurwork-dsh-bridge` 3.4.1。[官网](https://quwork.cn/)展示 DSH 插件生态。内部提供方拼写为 `qurwork`，与千问办公 `qwenwork` 独立。
2. 随包 DSH 是 0.2.3-alpha.3。按同版 [dsh-app-boot](https://www.npmjs.com/package/@deepseek-ai/dsh-app-boot/v/0.2.3-alpha.3) 的预发布版本规则检查，满足本项目 0.9.58 的 [engines.dsh](../package.json)。七项宿主同级依赖均在声明范围内，三个客户端注入包也存在。静态检查没有验证实际加载或插件可见权限。
3. 对照安装包的 `qurvis-desktop-model-config.json` 和[公开配置](https://img1.rrzuji.cn/qurvis-package/latest/qurvis-desktop-model-config.json)。两者都声明 OpenAI 兼容对话。随包第 9 版（12-02）共 10 项，全部启用。复核时公开第 11 版（12-11）共 13 项，启用 9 项、停用 4 项。新增的 Qwen4-Max 声明上下文 1,000,000、最大输出 128,000、无图片输入。公开配置会变动，条目数不能当成个人账号可用数。

### 独立插件与 UR 的分工

随包的官方路由插件依赖 QuWork 宿主提供账号和路由服务。通过 [DSH 公共模型服务](https://www.npmjs.com/package/@deepseek-ai/dsh-llm/v/0.2.3-alpha.3) 共用已注册模型，适用于已经运行 QuWork 的环境。另有社区 DSH 插件，但其中有的仍要先在本机登录 QuWork。未找到官方面向普通 DSH 单独发行、可独立完成账号授权的插件。

UR 自管渠道 `quwork` 使用专属路由 `unified-router-quwork`，避免同名插件占用同一模型入口或误记调用账号。用户自行完成人机验证并申请短信，在 UR 核对授权范围、主动勾选后才提交登录。UR 不导入客户端会话，不自动申请验证码。仅收到账号授权而未取得模型授权时，登录失败并说明原因。详见[账号与模型契约](MANAGED-CHANNELS.md#7-quwork)。

**短信校验复核**　用户报告旧入口可以通过人机验证，但短信校验失败。对照品牌官网、[QuWork Chat 登录页](https://quwork.cn/chat/login)、[社区插件说明](https://github.com/iJetLi/dsh-providers-hub)和本机 1.8.0 静态资源，确认桌面客户端使用内置登录界面，品牌首页与 Chat 是两个应用。UR 现改用 Chat 专用页和对应账号服务，保留旧账号的服务归属。社区插件在同一窗口完成登录，不能据此保证 UR 的跨端校验成功。此次未取得服务端拒绝原因。

**证据范围**　将官方公开配置第 11 版与覆盖全部型号的模拟账号目录合并后，得到 9 个启用型号，其中 6 个带积分提示。两个 DeepSeek 型号声明四档思考和默认高档。真实账号目录可能更小。离线测试覆盖账号隔离、撤销、流式回复、工具保留、积分读取与签到回执。没有实测短信跨端通用性、真实推理、扣费归属或额外上报要求，不能据此宣称与官方客户端完全一致。

[QuWork 服务协议](https://quwork.cn/terms)展示的版本于 12-07 更新，标注 **12-14 生效**。截至本次复核，按即将生效的版本记录。第 2.3.2、8.1、8.3 条涉及未授予权利、未授权访问、反向工程和暂停服务，未见对独立 DSH 使用其积分的明确许可。

## 华为果办 OfficeAce

**有推理先例，重点核对权益和用量上报。**

- [Magpie #1247](https://github.com/magpie-community/plugins/issues/1247) 有目录反复返回 401、同期聊天仍正常的记录。[#1682](https://github.com/magpie-community/plugins/issues/1682) 记录了未订购套餐导致签到被拒。不能因目录读取失败清除账号，也不能在登录、读余额或签到时替用户开通套餐。即使零元，订购仍需用户主动决定。
- [dsh-connect-officeAce 0.2.2](https://github.com/hxgh776/dsh-connect-officeAce) 作者报告流式回复、思考、工具调用和用量统计可用。11-19 的样本从 37 项目录中筛到 19 项疑似对话模型，实际仅 4 项可用。[目录代码](https://github.com/hxgh776/dsh-connect-officeAce/blob/master/src/catalog.ts)也标注了部分预算为推断值。[officeace-auth](https://www.npmjs.com/package/officeace-auth) 用计费清单筛选模型并展示积分。各实现的数量和推断值均不能固化为当前账号权益。
- 本机发行清单为默认版。安装目录 `channel-plugins/README.md` 与三份插件清单区分华为 OAuth、OpenAI 兼容模型和 AOM 用量上报。上报能力由发行配置决定。仅凭组件存在，无法确认该版本实际启用、是否参与结算或外部应用是否需要另报。流中的 Token 用量同样无法证明积分扣减。
- [官方计费](https://support.huaweicloud.com/price-officeace/officeace_05_0001.html)将预置模型、文件解析和工具等计入积分。[接入外部模型](https://support.huaweicloud.com/usermanual-officeace/officeace_02_0018.html)由对应模型服务商计费。该入口的调用方向是果办使用外部模型，不能据此推断果办积分对外开放。[服务声明](https://www.huaweicloud.com/declaration/officeace.html)第 2.3.6 条对反编译、自动提取等有限制，第 2.2.2 条涉及用户主动开启的数据改进选项。可选的数据分享不得作为默认计费步骤。

**继续核实的顺序**是独立应用权限、账号可计费目录、套餐状态、必报用量及回执，最后才是一次正常任务的工具回合与积分核对。果办与 CodeArts 的业务权益独立，不能因登录体系相近直接复用码道授权。

## DeepAI Code

[dsh-deepai-connector](https://github.com/REALOIYO/dsh-deepai-connector) 和 [dsh-deepai-freemodel](https://github.com/cheungray123/dsh-deepai-freemodel) 说明存在社区接入方案。[Magpie #13](https://github.com/aqiu817/magpie-deepaicode/issues/13) 记录网络限制被客户端误报为登录失效。[长上下文截断反馈](https://github.com/aqiu817/magpie-deepaicode/issues/11)涉及任务完整性。均无从证明账号被封。

本机 0.3.58 随包的服务组件声明指向[官方服务条款第 4 节](https://deepai.org/terms-of-service/terms-of-service)，其他应用与服务交互需取得事先书面同意。[开发文档](https://deepai.org/docs)和 [API 说明](https://www.deepai.org/apis)明确把 DeepAI Code 排除在 Pro API 权益外。初评只考虑了境外服务定位。即使将来扩大地区范围，也应等待 Code 专用接口或明确授权。

## 历史评估

- **TeleAgent 3.2.0 和 Loomy** 已停止支持。系统指令、工具集、账号风险和历史计量样本见[脱敏研究报告](TELEAGENT-PARITY-REVIEW.md)。本轮没有重启这两个渠道。
- **LobsterAI** 初评时仅发现卸载残留。**Motion Assistant 1.2.0.8** 为鼠标辅助工具。两项均未在本轮复核。
