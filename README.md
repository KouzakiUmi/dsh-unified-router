<div align="center">

# Unified Router

**一个设置页管理国内渠道的模型、账号与额度，包含 8 张 Agent 卡片和 12 张 API 卡片。**

[![license](https://img.shields.io/badge/license-MIT-64748b)](#来源与许可证)
[![DSH Core](https://img.shields.io/badge/DSH_Core-0.2.x-64748b)](#兼容性)
[![node](https://img.shields.io/badge/node-%3E%3D22.19-64748b)](#兼容性)

[快速开始](#快速开始) · [支持清单](#支持清单) · [安装](#安装) · [配置](#配置) · [文档](#文档)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/KouzakiUmi/dsh-unified-router/main/assets/preview/overview-dark.png">
  <img src="https://raw.githubusercontent.com/KouzakiUmi/dsh-unified-router/main/assets/preview/overview-light.png" width="560" alt="Unified Router 设置页：渠道卡片网格与 Agnes 的模型目录">
</picture>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/KouzakiUmi/dsh-unified-router/main/assets/preview/channel-dark.png">
  <img src="https://raw.githubusercontent.com/KouzakiUmi/dsh-unified-router/main/assets/preview/channel-light.png" width="560" alt="Agnes 渠道分区：模型提供方开关、API Key 与账户用量">
</picture>

<sub>真实组件 · 虚构数据 · 离线渲染，由 <code>scripts/render-preview.mjs</code> 生成</sub>

</div>

## 快速开始

```console
dsh plugin --profile <profile> add <路径>
```

`<profile>` 是目标 Profile，请替换为实际值。**Desktop 使用桌面壳自带的 DSH Desktop CLI**，不要从独立公共 CLI 管理保留的 `desktop` Profile。

1. **重载插件**：让 Host 与 Client 一起生效。只刷新页面不保证宿主侧代码已升级。
2. **打开设置页**：进入 **设置 → 能力 → Unified Router**，在渠道卡片网格里选择要配置的渠道。
3. **账号池渠道**（Raccoon、Qoder 中国版、TRAE；TRAE 只做账号签到）：点「添加账号」。手机上使用小浣熊时，如果出现内嵌画面，直接在画面中登录并确认授权，列表会自动刷新。如果显示「打开登录页」，在浏览器完成授权后回到设置页点「检查登录」。[凭据怎么拿](https://github.com/KouzakiUmi/dsh-unified-router/blob/main/docs/credentials.md)
4. **自管账号渠道**：在「账号与额度」添加账号，到「渠道」打开「模型提供方」。MiniMax Code 国内版默认关闭推理，已有签到账号也不会自动开启；只想签到可保持关闭。[MiniMax Code 配置步骤](docs/credentials.md#minimax-code国内版)
5. **API Key 渠道**：选择对应的套餐或按量卡片，在「渠道」分区填入 API Key 并保存。保存 Key 时，若模型提供方仍是关闭状态，插件会将其启用。
6. **核对结果**：有模型的渠道在「模型」分区核对目录与开关；账号状态与支持的用量信息在「账号与额度」查看。MiniMax Code 的签到记录、积分与 M Plan 窗口也在该分区查看。

## 功能

- **统一设置页**：账号渠道按实际能力提供「模型」「账号与额度」「渠道」分区，API Key 渠道提供模型和渠道设置。
- **DSH Go 原生额度面板**：安装后在下拉出的「插件」面板、对话详情与全部功能中提供「统一额度」，聊天中默认显示当前模型的剩余额度；全部功能中按渠道查看，可点进明细或复制带更新时间的摘要。重读失败保留上次结果，只读当前 Profile 的公开快照，不额外请求上游。
- **千问办公数据使用政策**。在「账号与额度」展开对应账号的「管理」，可勾选或取消「我同意千问办公的数据使用政策」。默认不勾选，修改后自动保存，只影响该账号在插件中的模型目录和对话请求。若服务端明确要求同意，插件会显示受影响的账号与原因。
- **多账号与每日签到**：Raccoon、Qoder 中国版、TRAE 各自使用账号池，提供方开关、额度与目录分渠道管理（TRAE 没有提供方开关和模型目录）。支持签到的渠道见下表；自动签到与手动签到共用同一份记录。
- **账号订阅类型**：账号行与额度药丸展示每个账号的订阅类型（WorkBuddy 与自管渠道的上游套餐文案，Raccoon 的体验版/订阅）。无数据源的渠道不显示，不编造。
- **付费专用模型标注**：仅付费订阅可用的模型挂「订阅限定」徽标，与倍率/免费徽标并存。
- **小浣熊统一免费与订阅模型**：开启后默认优先体验账号。两侧都支持当前计费模型且体验号积分不足时，开启低余额自动换号可在发送前优先使用积分充足的订阅号。关闭统一模式后，两侧独立选号、独立显示额度。
- **智能选号与默认输出上限**：可切换手动顺序、免费额度优先、临期额度优先、缓存优先四种选号方式；支持设置输出上限的渠道，可为缺规格模型选择默认 / 64K / 128K / 256K。
- **扩展功能 → 路由 → 低余额自动换号**（默认开）：第一次发送前，优先避开已知不足 50 积分或当前模型适用额度已用尽的账号。不额外查余额，不把 50 积分套到金额、百分比或 Token；只有一个可用账号或全部积分都低时保留原顺序。关闭后仍处理上游明确的额度耗尽和限流。详见[选号规则](docs/DESIGN-STANDARDS.md#34-智能选号模式)。
- **扩展功能 → 数据 → 向 subusage 推送额度**（默认关）：工具按渠道显示可用合计或最紧的套餐窗口，不推送账号名、逐号余额和账单明细。部分读取成功时只汇总已读数值并标注「部分额度数据」。详细余额仍在「账号与额度」查看；关闭推送会请求撤回摘要。
- **扩展功能 → 渠道网页搜索/抓取**：Raccoon、Qoder 中国版、WorkBuddy、Step Plan / StepFun API、千帆 Token Plan / 千帆 API 的官方网页能力统一注册到 DSH `ctx.web`，可在此设置全局开关、渠道覆盖、默认提供方并显式测试；与 DSH 官方网页设置共用同一份选择配置。见[渠道网页能力](docs/WEB-CAPABILITIES.md)。
- **结构化决策工具 `decision`**：Agnes、阿里云百炼与蚂蚁数科的 SystemOne 模型统一为一个工具，支持 `choice / noul / score`，返回概率、置信度与用量；不进入聊天模型选择器。见[结构化决策能力](docs/DECISION-CAPABILITIES.md)。
- **API Key 渠道的 Key 管理、模型目录、思考档位与参数**：设置页填 Key、开关模型、调整上下文与最大输出等参数，并按上游支持的档位配置思考深度。
- **图像生成与编辑**：Agnes、商汤 Token Plan 与阿里云百炼可在「渠道」分区打开图像工具。生成和编辑结果会作为对话图片，可继续用作参考；`image_read` 工具把参考图句柄印进结果，供改图使用。
- **模型启停与「恢复推荐」**：模型目录只认上游，本地开关只做显隐标记。模型分区提供「刷新目录」「恢复推荐」，「恢复推荐」清除本地开关覆盖，按[设计规范 §3](https://github.com/KouzakiUmi/dsh-unified-router/blob/main/docs/DESIGN-STANDARDS.md#3-模型目录与命名)重置推荐列表。
- **首屏恢复与后台静默刷新**：打开设置页先恢复上次查看的渠道与最近一次结果，页面可见时每 5 秒读取一次宿主快照，页头「刷新」触发后台采集，界面随下一次快照读取更新。
- **手动刷新额度**：支持查额度的渠道可在「账号与额度」点「刷新额度」，等待本轮采集完成后立即回读快照，不用等下一次轮询。
- **凭据与上游原文不进界面**：账号与额度快照走公开字段投影，凭据只以引用名保存，上游响应原文不回显；退出或移除账号需二次确认。

## 支持清单

> **TeleAgent、Loomy 和 AStudio 已停止支持。** 三个渠道仅保留代码供技术参考。升级后不再显示卡片，也不执行登录、推理或后台任务。原有账号、凭据和本地设置保留，旧开关不会恢复这些渠道。
>
**Agent** 组按账号管理；**API** 组的套餐和按量入口分开配置。

| 渠道 | 类型 | 登录或鉴权方式 | 额度或用量 | 签到 | 模型目录来源 |
|---|---|---|---|---|---|
| Raccoon（小浣熊） | 账号池 | 浏览器授权，手机支持内嵌转接（登录后按套餐分流） | 账号积分与额度包 | 每日积分在官方 App 领取（插件不代领） | 上游 `GET /api/web/llm/v2/model_catalog`，免费面与订阅面各用本侧账号凭据 |
| Qoder 中国版 | 账号池 | 浏览器授权登录；备用的官方 CLI 目录使用 CLI 自己的登录 | 账号积分 | 有（每日 10:00 UTC+8 进入新周期） | 优先账号的结构化目录，其次本机官方 CLI、上次目录或策展表 |
| TRAE | 账号池（仅签到） | 浏览器 OAuth 登录（本机回调） | 积分与余额 | 有 | 无（模型调用暂时不可用） |
| WorkBuddy | 自管账号 | 官方浏览器授权（主机轮询授权结果，最长约 5 分钟） | 套餐与积分窗口（Credits / Extra credits） | 有 | 上游 `GET /v3/config` 的 `agents[cli].models` |
| CodeArts | 自管账号 | 本机导入、浏览器授权或粘贴凭据 | 用量与免费日池 | 有 | 按账号合并内置模型、福利与教育权益目录 |
| 千问办公 | 自管账号 | 浏览器设备码授权（打开系统浏览器授权后自动完成）；也可粘贴 device token | 个人版三档积分（每日 / 月度 / 长期）与剩余额度 | 无；[每日赠分并非普遍权益](https://docs.qwenwork.cn/benefits/personal) | 上游 `qwork` 模型目录（COSY 签名） |
| [MiniMax Code（国内版）](docs/MANAGED-CHANNELS.md#6-minimax-code国内版) | 自管账号 | 官方 OAuth 浏览器登录（对齐 `mcode` 0.8.2），不需本机 CLI 或按量 Key | 积分、M Plan 档位与到期、5 小时 / 每周窗口 | 手动 / 自动 | 国内产品目录，仅 M3.1-Flash、M4、DeepSeek-Flash |
| [QuWork（实验性）](docs/MANAGED-CHANNELS.md#7-quwork) | 自管账号 | 推荐本机转接浏览器登录；也可从 QuWork Chat 登录页申请短信后回到插件确认 | 总积分、永久与限时积分、订阅余额 | 手动 / 自动 | 账号目录与产品启用清单的交集 |
| 商汤 Token Plan | API Key | 渠道页填 API Key；控制台额度用浏览器授权 | 配置控制台令牌后显示积分池、5 小时 / 7 天窗口与赠送额度 | 无 | 上游 `GET /v1/models`（`token.sensenova.cn`） |
| Agnes | API Key | 渠道页填 API Key | New API 账单接口（`hard_limit_usd` / `total_usage`）；仅在上游明确返回无限额度时标记 | 无 | 上游 `GET /v1/models` |
| 云知声 | API Key | 渠道页填 API Key；控制台会话读 U Plan 额度 | U Plan 积分和窗口重置倒计时 | 无 | 上游 `GET /anthropic/v1/models`（Anthropic 兼容模型列表） |
| 千帆 Token Plan | API Key | 渠道页填 API Key；控制台会话读额度 | 控制台按月度积分 / Token 制展示 | 无 | 上游 `GET /v2/tokenplan/personal/models`（OpenAI 兼容） |
| 阿里云百炼 | API Key | 套餐专属 Key；阿里云 AK/SK 或控制台 Cookie 读额度 | 5 小时 / 周 / 月度百分比窗口 | 无 | 上游 `GET /compatible-mode/v1/models`（OpenAI 兼容） |
| 蚂蚁数科 Token Plan | API Key | 套餐专属 Key；控制台会话读额度（支付宝扫码 / 浏览器登录 / 粘贴 Cookie） | Credit 余额与套餐到期时间 | 无 | `maas-api.antdigital.com/v1/models?limit=100`（仅发布 LLM，旧版默认移出推荐） |
| Step Plan | API Key | 渠道页填 API Key；推理 Key 直接读额度 | M Credits 与百分比；详情显示完整数字；DeepSeek 月度上限为月度总额度的 10% | 无 | 上游 `GET /step_plan/v1/models`（OpenAI 兼容） |
| StepFun API（按量） | API Key | 平台 API Key，与 Step Plan 分开 | 推理 Key 直读账户余额（`GET /v1/accounts`） | 无 | `api.stepfun.com/v1/models` |
| 千帆 API（按量） | API Key | 平台 API Key，与千帆 Token Plan 分开 | 不显示套餐额度 | 无 | `qianfan.baidubce.com/v2/models` |
| 百炼 API（按量） | API Key | 百炼普通 API Key，与百炼 Token Plan 分开 | 不显示套餐额度 | 无 | 百炼工作空间的文本生成模型目录 |
| 白鹿 OpenAPI | API Key | 平台 API Key（bailucode.com/api_platform 签发）；控制台会话读额度 | 门户会话 Cookie 读 credits / tokens 额度与定向包 | 无 | `GET /openapi/v1/models` 提供模型规格与思考档位；推理走 OpenAI 兼容 chat/completions |
| 天翼 AI（按量） | API Key | 开放平台 API Key（www.teleai.com.cn 签发） | 不显示套餐额度 | 无 | `GET /v1/models` 逐模型声明支持的协议，发布文本与视觉理解模型；推理走 OpenAI 兼容 chat/completions，思考经 `reasoning_effort` |

TRAE 模型调用暂时不可用：上游收紧了风控和验证步骤，本插件无法在合法的情况下同步官方客户端的实现。本渠道目前只保留账号签到。

只做 CN 版：WorkBuddy AI、Trae Global、Qoder 国际版、Step Plan 海外版不接入。各渠道的目录来源、思考档位方言、模型参数与限制见 [提供商清单](https://github.com/KouzakiUmi/dsh-unified-router/blob/main/docs/providers.md)。

**MiniMax Code 怎么选？** 在 DSH 对话的模型选择器中选 **MiniMax Code → M3.1-Flash、M4 或 DeepSeek-Flash**。M3.1-Flash 默认上下文为 512,000，M4 与 DeepSeek-Flash 为 400,000；如需 1,000,000，在卡片「模型 → 参数」选 `1M`。官方将该档标为用量较高，未公布精确倍率。

**赠送积分（含签到）只适用于 M3.1-Flash，已购积分适用于这三款模型。** M Plan 是另一种额度：Go / Explore / Build 的 M3.1-Flash 用 5 小时和周窗口，M4 与 DeepSeek V4.1 Flash 仅用周窗口；Scale 的所有模型仅用周窗口。[套餐规则](https://platform.minimax.cn/docs/m-plan/usage-rules.md) · [模型、赠分与用量对照](docs/MANAGED-CHANNELS.md#6-minimax-code国内版)

设置页、Go 额度和会话药丸按这个口径显示：例如 Build 的 5 小时剩 0%、本周剩 80% 时，**M4 / DeepSeek-Flash 仍显示周额度 80%**；账号里的签到赠分不会被显示成它们的可用额度。Go 的「全部渠道」不计已关闭的模型提供方，无需为了隐藏旧余额而删除账号。

### QuWork 登录与启用

QuWork 是 Unified Router 原生实现的**非官方实验性渠道**，可在独立 DSH 中使用，无需安装 QuWork 桌面端。尚未确认平台允许第三方接入，也未用真实账号验证登录、推理和计费。请先核对[使用范围与风险](docs/AGENT-PROVIDER-PROTOCOL-AUDIT.md#quwork-实验性接入)。

两条路，**都从 Chat 登录页取短信**（首页那个注册弹窗是网页版，验证码不适用于本流程）：

**A. 浏览器登录（转接，推荐）**　点「浏览器登录」，插件在独立临时 Profile 的本机浏览器里打开 [QuWork Chat 登录页](https://quwork.cn/chat/login)，并起一个**本机转接页**（`http://127.0.0.1:<随机端口>`）。点「打开登录页」用系统浏览器全屏打开它，在画面里正常点「获取验证码」、**拖动滑块**、填短信（或扫码微信登录）——每个点击都转发给那个真实浏览器会话；设置页同时也会镜像画面，两条路看到的是同一个会话。

滑块、发码、登录全在**同一个浏览器**里完成，人机验证与登录同源，不会出现「跨端验证码」或「滑块通过但服务端验签失败」。官网登录成功那一刻插件自动收割回执入库，不用再点确认。

**B. 短信登录**　无法使用本机浏览器时用。点「短信登录」和「打开 QuWork Chat 登录页」，在 [QuWork Chat 登录页](https://quwork.cn/chat/login)用本人已注册的手机号完成人机验证并申请登录短信（未注册的手机号可能自动创建账号），回到 UR 核对同一手机号、填写本次验证码，阅读协议并授权后点「验证并登录」。只提交一次，**不要把验证码交给他人**。跨端校验仍待真机确认；官网首页、注册页面或此前用过的验证码不适用于本流程。

登录凭据由 DSH 宿主保管。未获模型授权时，插件会说明原因（验证码过期、校验失败或 Chat 拒绝登录）。「模型提供方」默认关闭；需要对话时在「渠道」中手动开启，再核对「模型」分区。自动签到另受自动化设置控制。

## 风险提示

本插件供本人在 DSH 客户端使用，以本人授权的账号、订阅或 API Key 正常计费。插件不提供面向公众的推理代理或共享账号池 API。请另行检查宿主和部署环境的访问范围。

渠道适配允许改写客户端标识、删除官方客户端不发送的内容。**不添加异常字段**，不伪造凭证或权益，不绕过鉴权和计费。社区实现适用相同标准。已知问题与待核实项见[渠道实现边界与字段审查](docs/AGENT-PROVIDER-PROTOCOL-AUDIT.md#实现边界)。

通过 DSH 使用 Agent 渠道属于第三方接入，**极有可能触发平台风控、限制调用或封号**。即使某项操作由官方 CLI 执行，也不代表平台认可第三方集成。提供推理的 Agent 卡会在「模型提供方」开关下显示红色警示；API 组使用官方 API Key，不显示这条提示。

根据项目使用反馈，TeleAgent 严格检测系统提示词和工具集，使用非官方工具集会导致封号。Loomy 也有严格的风控和检测，曾出现模型降级、积分领取受限。项目已停止支持这两个渠道。详见[脱敏研究报告](docs/TELEAGENT-PARITY-REVIEW.md)。

## 安装

**目录直装**（把目录长期保留在 `$DSH_HOME/dsh-go/plugins/` 下）：

```sh
dsh plugin --profile <profile> add <路径>
```

**GitHub Release 压缩包**：在仓库 [Releases](https://github.com/KouzakiUmi/dsh-unified-router/releases) 页下载资产 `dsh-unified-router.tgz`（配套 `dsh-unified-router.tgz.sha256`），用下载后的本地路径安装：

```sh
dsh plugin --profile <profile> add <解压后的路径>
```

新装后会被引擎加载。若替换了已加载的宿主代码，应在插件详情里重新载入该插件；客户端界面需重新打开设置页或刷新网页。无需重新构建 APK，无需替代 Web 服务器。

**卸载**：

```sh
dsh plugin --profile <profile> remove dsh-unified-router
```

卸载只移除插件，原账号数据保留。**Desktop 请使用桌面壳自带的 DSH Desktop CLI**。

### 后端模式

后端模式在安装配置中选择。

- **`shared`（共用）**：复用同宿主中已在运行的 channel-pack 兼容插件的账号池，不重复启动账号池适配器，不另开账号数据库。账号池签到由原后端调度；自管账号的签到仍由 Unified Router 调度。
- **`standalone`（独立）**：本包独立后端注册 `raccoon` / `raccoon-pro` / `qodercn` 三个 channel-pack 提供方，TRAE 只挂载账号与签到。自管账号与 API Key 渠道由各自的管理器提供。检测到原账号池仍在运行时会拒绝启动，避免两个实例覆盖同一状态。

## 配置

**设置页路径**：**设置 → 能力 → Unified Router**。渠道选择器是自动换行的小卡片网格，打开设置页会进入上次查看的渠道。

**扩展功能路径**：**设置 → 能力 → Unified Router → 扩展功能**。工具、自动化、路由与数据默认值集中在同一设置页的 Tab 内；渠道账号、凭据和模型目录仍在「渠道」Tab 管理。

**各渠道怎么配**：每个渠道的凭据获取位置、设置页填写位置与凭据引用名见 [凭据获取指引](https://github.com/KouzakiUmi/dsh-unified-router/blob/main/docs/credentials.md)；各渠道的目录、档位、参数与额度语义见 [提供商清单](https://github.com/KouzakiUmi/dsh-unified-router/blob/main/docs/providers.md)。

**自动签到开关**：在「扩展功能 → 自动化」控制自动签到，也可按渠道覆盖；宿主配置项 `autoCheckin: false` 将默认值设为关闭。支持的渠道见上表。自动与手动签到共用记录，账号行显示「已签到」「签到失败」「签到待确认」等实际状态。

**状态与凭据的存放**：

- 凭据由宿主 `credentials` 服务按渠道、账号隔离存取。MiniMax Code 使用插件原生的官方设备码流程，不再从 CLI 目录读取令牌。Key 和令牌不进入设置快照、日志与错误文案。
- 最近一次的账号、额度与状态投影以公开字段原子写入 profile 状态目录的 `dsh-unified-router/settings.json`，部分失败时保留对应账号上一次成功的额度与更新时间。
- 商汤渠道的状态目录与凭据命名空间为 `dsh-unified-router-sensenova`。
- 浏览器 `localStorage` 用于跨次渲染与记忆上次查看的渠道。

## 兼容性

| 项 | 要求 |
|---|---|
| 插件 Node.js | `>=22.19.0`。DSH `0.2.3-alpha.3` 的独立 CLI 要求 `^24.22.3 \|\| >=26.13.1`，桌面版使用内置运行时。 |
| DSH Core（`engines.dsh`） | `>=0.2.1-rc.2` |
| DSH `0.2.3-alpha.3` 的宿主依赖 | Cordis `4.2.0-alpha.2`、Schemastery `3.20.0-alpha.2`，以及同版 `dsh-credentials`、`dsh-llm`、`dsh-llm-pi-ai`、`dsh-tools`。完整范围见 `package.json` 的 `peerDependencies`。 |
| `@earendil-works/pi-ai` | `>=0.85.0 <2.0.0` |

宿主版本只声明最低版本；DSH 的版本判定包含预发布版本。npm peer 范围保留已知预发行元组的下限，普通 npm SemVer 对新预发行元组仍有单独的规则。没有硬上限不代表未来运行时变更均已验证。

`package.json` 的 `dsh` 字段声明：`manifestVersion` 为 1，带 `cordis.patch.yml` 的 bundle 补丁；客户端平台为 `web`，注入 `@deepseek-ai/dsh-client-connection`、`@deepseek-ai/dsh-client-ui-settings` 与 `@deepseek-ai/dsh-client-ui-slots`。插件通过 `settings.section` 挂载设置页，不新增聊天、侧栏或原生设置胶囊入口。

## 文档

| 文档 | 内容 |
|---|---|
| [设计规范](https://github.com/KouzakiUmi/dsh-unified-router/blob/main/docs/DESIGN-STANDARDS.md) | 设置页信息架构、数据加载、模型目录与命名、文案与视觉的完整规则 |
| [渠道接入架构](https://github.com/KouzakiUmi/dsh-unified-router/blob/main/docs/CHANNEL-ARCHITECTURE.md) | 声明式规格、统一契约与持久化中间层 |
| [API Key 渠道契约](https://github.com/KouzakiUmi/dsh-unified-router/blob/main/docs/APIKEY-CHANNELS.md) | 商汤、Agnes、云知声、千帆、百炼、Step Plan 的接口契约、实测与官方文档事实、管理器与 RPC 投影 |
| [渠道网页能力](docs/WEB-CAPABILITIES.md) | Raccoon、Qoder、WorkBuddy、StepFun 与千帆的搜索 / 抓取 provider、配置与协议边界 |
| [结构化决策能力](docs/DECISION-CAPABILITIES.md) | Agnes、百炼与蚂蚁数科 SystemOne 统一工具、模型、凭据与配置 |
| [自管多账号渠道契约](https://github.com/KouzakiUmi/dsh-unified-router/blob/main/docs/MANAGED-CHANNELS.md) | CodeArts、千问办公、MiniMax Code、QuWork 的多账号框架与协议边界 |
| [Qoder 加密推理请求协议](docs/QODER-REQUEST-PROTOCOL.md) | 纯 JS 复现的请求体编码、COSY 签名与鉴权字段（原官方客户端 WASM 已移除） |
| [提供商清单](https://github.com/KouzakiUmi/dsh-unified-router/blob/main/docs/providers.md) | 各渠道的目录来源、思考档位方言、模型参数、额度 / 用量与限制 |
| [凭据获取指引](https://github.com/KouzakiUmi/dsh-unified-router/blob/main/docs/credentials.md) | 各渠道凭据的获取位置、设置页填写位置与引用名 |
| [架构](https://github.com/KouzakiUmi/dsh-unified-router/blob/main/docs/architecture.md) | 模块分层、RPC 与数据流 |
| [开发说明](https://github.com/KouzakiUmi/dsh-unified-router/blob/main/docs/development.md) | 构建、测试与验证约定 |
| [发布说明](https://github.com/KouzakiUmi/dsh-unified-router/blob/main/docs/publish.md) | 打包与发布流程 |
| [更新记录](https://github.com/KouzakiUmi/dsh-unified-router/blob/main/docs/changelog.md) | 版本变更记录 |
| [目录审计](https://github.com/KouzakiUmi/dsh-unified-router/blob/main/docs/CATALOG-AUDIT.md) | 硬编码目录与上游真实目录的逐条核对记录 |
| [国内客户端版本对照](https://github.com/KouzakiUmi/dsh-unified-router/blob/main/docs/AGENT-PROVIDER-PROTOCOL-AUDIT.md#国内客户端发行与接入版本) | 桌面正式版、内置组件与真实 CLI 的版本、发布来源和验证范围 |
| [Qoder CLI 接入](https://github.com/KouzakiUmi/dsh-unified-router/blob/main/docs/QODER-CLI.md) | Qoder 中国版借官方 CLI 拉目录的方案、降级链与风险 |
| [图像能力](https://github.com/KouzakiUmi/dsh-unified-router/blob/main/docs/IMAGE-CAPABILITIES.md) | 读图句柄、聊天模型图片输入与生图/编辑工具 |
| [模型规格](https://github.com/KouzakiUmi/dsh-unified-router/blob/main/docs/MODEL-SPECS.md) | 官方模型规格与参数档位表 |
| [目录策展原则](https://github.com/KouzakiUmi/dsh-unified-router/blob/main/MODEL-CURATION.md) | 模型目录来源与展示原则 |

## 来源与许可证

本项目自身代码采用 [MIT](LICENSE)。随包复制或改编的第三方文件按各自的许可与署名处理；根许可证不替第三方二进制或数据授予权利。来源、原许可正文和仍待核实的材料见 [第三方声明](NOTICE.md)，包括云知声提示词资产的独立授权问题。
