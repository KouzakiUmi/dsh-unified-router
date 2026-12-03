# 凭据获取指引

这份文档只解决一类问题：**界面显示「待配置 Key」/「待连接」，或者填了却不生效。**

每个渠道给三条路：**去哪里获得凭据**、**在设置页哪里填**、**凭据存在哪（引用名）**。账号池/自管账号渠道与 API Key 渠道的凭据形态不同，先分清再填。

设置页入口：**设置 → 能力 → Unified Router**。

> **找不到 AStudio 卡片？** 该渠道因已确认的严重封号问题停止支持，不再接受登录或导入凭据。不是凭据过期或界面加载失败；原有本地账号与凭据保留。**Loomy 已按官方 2.0 形态恢复接入**，登录方式见下文「Loomy」。

---

## 先分清两类凭据

| | 账号池 / 自管账号 | API Key |
|---|---|---|
| 用什么 | 浏览器授权后的登录态，或本机导入的登录凭据 | 你在上游平台申请的 Key |
| 怎么拿 | 点「添加账号」，按该渠道支持的方式登录、导入或粘贴凭据 | 到平台控制台创建后复制 |
| 谁存 | DSH 按账号保存凭据引用；MiniMax Code 的登录令牌由官方 CLI 在该账号的专用目录管理 | DSH 凭据服务（一个渠道一个引用名） |
| 涉及渠道 | Raccoon、Qoder 中国版、TRAE、WorkBuddy、CodeArts、Loomy、千问办公、MiniMax Code | 商汤 Token Plan、Agnes、云知声、千帆 Token Plan、阿里云百炼、Step Plan，以及 StepFun、千帆、百炼的独立按量卡片 |

账号池渠道的登录地址由插件在设置页生成，页面不填写或显示系统密钥。**登录地址按授权流程临时读取**，凭据与上游响应原文均通过投影过滤，不进入账号或额度快照。

## 凭据存在哪

- 大多数渠道把凭据值交给宿主 `credentials` 服务，插件以引用名读取。MiniMax Code 只保存官方 CLI 专用账号目录的绑定信息。公开快照、日志和错误文案不包含 Key 或令牌。
- 账号与额度、状态的最近一次结果以公开字段投影写入 profile 状态目录的 `dsh-unified-router/settings.json`，不含凭据值。
- 商汤渠道的状态目录与凭据命名空间为 `dsh-unified-router-sensenova`。

---

## 一、商汤 Token Plan

**去哪里获得凭据**：商汤开放平台的 Token Plan 控制台创建 API Key。目录刷新与模型调用都使用这把 Key（`GET /v1/models`，Bearer 鉴权）。

**在设置页哪里填**：设置 → 能力 → Unified Router → **商汤 Token Plan** 卡片 → 「渠道」分区 → **模型 API Key** 输入框 → 保存。模型提供方开关在同分区，与 Key 分开保存。

**凭据存在哪**：引用名 `UNIFIED_ROUTER_SENSENOVA_API_KEY`。

**读取积分池**：同一「渠道」分区的「控制台额度」行提供「浏览器登录」。授权在商汤官网完成，控制台会话单独存入宿主凭据引用 `UNIFIED_ROUTER_SENSENOVA_CONSOLE_TOKEN`，授权允许时自动续期。模型调用仍使用上面的 API Key。

## 二、Agnes

**去哪里获得凭据**：国内站 [api.agnes-ai.cn](https://api.agnes-ai.cn) 申请 API Key。站点是 New API 分支，OpenAI 兼容端点 `POST /v1/chat/completions`，Bearer 鉴权。

**在设置页哪里填**：设置 → 能力 → Unified Router → **Agnes** 卡片 → 「渠道」分区 → **API Key** 输入框 → 保存。保存后点「刷新目录」拉取上游模型列表。

**凭据存在哪**：引用名 `UNIFIED_ROUTER_AGNES_API_KEY`。

**用量从哪来**：设置页「账户用量」读取该站点的 New API 账单接口（`/v1/dashboard/billing/subscription` 与 `/v1/dashboard/billing/usage`）。站点的账户信息接口（`/api/user/self`、`/api/usage/token`）被 Cloudflare 挡（403），不使用，用量从账单接口读取。

**图像工具**：「渠道」分区可打开「图像生成与编辑」，复用同一把 API Key。

## 三、云知声

**去哪里获得凭据**：登录 [maas.unisound.com](https://maas-api.unisound.com) 控制台，在 **U Plan（Token Plan）** 页面查看或创建 API Key。调用端点是 OpenAI 兼容的 `POST /v1/chat/completions`，Bearer 鉴权。「云知声 API · 按量」卡片已移除，按量 Key 与 U Plan Key[类型独立](https://maas.unisound.com/docs/token-plan/quickstart)、不通用，不要再按「按量计费 → API Key 管理」取 Key。

**在设置页哪里填**：设置 → 能力 → Unified Router → **云知声** 卡片 → 「渠道」分区 → **API Key** 输入框 → 保存。保存后点「刷新目录」拉取模型列表。

**凭据存在哪**：引用名 `UNIFIED_ROUTER_UNISOUND_API_KEY`。

**控制台会话**：设置页「渠道」分区提供「控制台会话」行，支持**浏览器登录**（直达 `maas.unisound.com` 登录页并收割会话）或**粘贴 Cookie**，会话存入 `UNIFIED_ROUTER_UNISOUND_CONSOLE`，用于读取 U Plan 的积分窗口与赠送额度。凭据会话优先于环境变量 `UNIFIED_ROUTER_UNISOUND_CONSOLE_COOKIE`。

**没有图形桌面时（proot / 纯终端 / 容器）**：「浏览器登录」需要本机 Chromium + CDP，这类环境里不可用。两条替代路径——① **粘贴 Cookie**（在系统浏览器登录 `maas.unisound.com` 后复制整段 Cookie）；② 设置 `UNIFIED_ROUTER_CDP_URL=ws://127.0.0.1:<port>`（只接受回环地址，配 `ssh -L <port>:127.0.0.1:<port>` 转发到已运行的浏览器），插件只收割 Cookie，不启动也不接管对端进程。

**多模态工具**：「渠道」分区可独立开关 U2 SkillHub 六个模型工具（ASR / TTS / 克隆 / OCR 等），复用同一把 API Key。

## 四、千帆 Token Plan

**去哪里获得凭据**：[百度千帆控制台](https://console.bce.baidu.com/qianfan/resource/token-plan) 创建 Token Plan 专属 API Key。端点是 OpenAI 兼容的 `POST /v2/tokenplan/personal/chat/completions`，Bearer 鉴权。

**在设置页哪里填**：设置 → 能力 → Unified Router → **千帆 Token Plan** 卡片 → 「渠道」分区 → **API Key** 输入框 → 保存。

**凭据存在哪**：引用名 `UNIFIED_ROUTER_QIANFAN_API_KEY`。

**控制台会话**：「控制台额度」行支持浏览器登录或粘贴 Cookie，存入 `UNIFIED_ROUTER_QIANFAN_CONSOLE`，按月度积分 / Token 制读取套餐额度。

## 五、阿里云百炼

**去哪里获得凭据**：[阿里云百炼控制台](https://bailian.console.aliyun.com/cn-beijing?tab=plan) 开通 Token Plan 并创建 `sk-sp-` 专属 API Key。端点是 OpenAI 兼容的 `POST /compatible-mode/v1/chat/completions`，Bearer 鉴权。

**在设置页哪里填**：设置 → 能力 → Unified Router → **阿里云百炼** 卡片 → 「渠道」分区 → **API Key** 输入框 → 保存。

**凭据存在哪**：引用名 `UNIFIED_ROUTER_BAILIAN_API_KEY`。

**控制台会话**：「控制台额度」行支持浏览器登录或粘贴 Cookie，存入 `UNIFIED_ROUTER_BAILIAN_CONSOLE`，读取 5 小时 / 周 / 月度百分比窗口。**不要**把控制台 Cookie 用于推理，推理始终用 `sk-sp-` Key。

**图像工具**：「渠道」分区可打开百炼生图工具，复用同一把 API Key。

## 六、Step Plan

**去哪里获得凭据**：[阶跃星辰平台](https://platform.stepfun.com/step-plan) 开通 Step Plan 并创建 API Key。端点是 OpenAI 兼容的 `POST /step_plan/v1/chat/completions`，Bearer 鉴权。

**在设置页哪里填**：设置 → 能力 → Unified Router → **Step Plan** 卡片 → 「渠道」分区 → **API Key** 输入框 → 保存。

**凭据存在哪**：引用名 `UNIFIED_ROUTER_STEPFUN_API_KEY`。

**控制台会话**：「控制台额度」行支持浏览器登录或粘贴 Cookie / 裸 `Oasis-Token`，存入 `UNIFIED_ROUTER_STEPFUN_CONSOLE`，读取周 / 月度百分比窗口。

## 七、账号池渠道（Raccoon、Qoder 中国版、TRAE）

这三个渠道都走 channel-pack 的账号池机制：每个渠道各自一个账号池，登录进入该渠道的池，凭据按账号保存，多账号按顺序轮换。

**去哪里获得凭据**：不需要先准备 Key。点卡片「账号与额度」分区的「添加账号」，插件会生成授权地址，在浏览器完成授权即可。

- **Raccoon（小浣熊）**：登录后插件探测套餐并写入账号的套餐标记，免费面与订阅面各自使用本侧账号的凭据拉目录。
- **Qoder 中国版**：HTTPS 授权页。优先使用账号的结构化目录；备用的独立 CLI 使用自己的登录。只有 CLI 明确报告未登录时才需要在官方程序里登录。
- **TRAE**：浏览器 OAuth，本机回调，无需粘贴。

**在设置页哪里填**：设置 → 能力 → Unified Router → 对应卡片 → 「账号与额度」→ **添加账号** → **打开登录页面** → 浏览器完成授权 → 点 **检查登录**，列表自动刷新。账号行的「刷新凭据」用于续期，「移除账号」需二次确认。

**凭据存在哪**：DSH 凭据服务，引用名按账号生成，形状为 `{渠道前缀}_ACCOUNT_{6 位十六进制}`：

| 渠道 | 凭据引用名前缀 |
|---|---|
| Raccoon / Raccoon 订阅版 | `RACCOON_ACCOUNT_` / `RACCOONPRO_ACCOUNT_` |
| Qoder 中国版 | `QODERCN_ACCOUNT_` |
| TRAE | `TRAE_ACCOUNT_` |

凭据续期由插件在设置页触发，续期只回写该账号自己的引用名，不串号。

## 八、自管账号渠道

不走账号池，由各自的独立多账号管理器持有账号索引与凭据。

**WorkBuddy**

- **去哪里获得凭据**：不需要先准备 Key。点「添加账号」后，主机向 WorkBuddy 申请登录页地址并持续轮询授权结果（最长约 5 分钟），在浏览器完成官方授权后自动继续。
- **在设置页哪里填**：设置 → 能力 → Unified Router → **WorkBuddy** 卡片 → 「账号与额度」→ **添加账号**。每个账号一行，签到与退出登录都按账号操作。
- **凭据存在哪**：
  - 账号索引：引用名 `UNIFIED_ROUTER_WORKBUDDY_ACCOUNTS`，存账号列表（每项含 id、凭据引用名、名称、uid 与创建时间）。
  - 每个账号的凭据：引用名 `UNIFIED_ROUTER_WORKBUDDY_ACCOUNT_<6 位大写十六进制>`，一个账号一个引用名。
  - 账号上限 8 个。
- 登录得到的令牌经 DSH 凭据服务保存，临期自动续期并只回写触发续期的那个账号。「退出登录」删除该账号的凭据与索引条目，其他账号不受影响。

**CodeArts**

- **去哪里获得凭据**：三种方式——**本机导入**（解密本机 CodeArts 桌面端的 `secretStorage`）、**浏览器授权**（PKCE + ES256 + DPoP，本机 `127.0.0.1` 回调）或**粘贴 JSON 凭据**。
- **在设置页哪里填**：设置 → 能力 → Unified Router → **CodeArts** 卡片 → 「账号与额度」→ **添加账号**，按界面选择导入 / 浏览器登录 / 粘贴。
- **凭据存在哪**：账号索引 `UNIFIED_ROUTER_CODEARTS_ACCOUNTS`，每账号凭据 `UNIFIED_ROUTER_CODEARTS_ACCOUNT_<6 位大写十六进制>`。
- **注意**：`refresh_token` 是一次性轮换，与本机桌面客户端共用同一会话刷新会导致对端需要重新登录。

**Loomy（讯飞）**

- **两种登录方式**：
  - **浏览器登录**（推荐）：点「添加账号 → 浏览器登录」，在弹出的官方登录页 `https://loomy.xunfei.cn/login` 完成扫码或短信登录。插件收割官网会话 Cookie（`loomy_web_session`），再向模型服务换取短期凭据。
  - **粘贴凭据**：粘贴官网会话 Cookie 的值，或 `{"website_session":"…"}`。插件会先向模型服务换票，换了才算有效。
- **在设置页哪里填**：设置 → 能力 → Unified Router → **Loomy** 卡片 → 「账号与额度」→ **添加账号**。
- **凭据存在哪**：账号索引 `UNIFIED_ROUTER_LOOMY_ACCOUNTS`，每账号凭据 `UNIFIED_ROUTER_LOOMY_ACCOUNT_<6 位大写十六进制>`。换票得到的模型会话是短期的，到期用同一份官网登录态自动再换。
- **注意**：**Core 报 401 不代表网站登录失效**——只有换票返回 401 才需要重新登录。第三方设备取证（`X-Loomy-Device-Token`）需要官方桌面端拉起取证窗口并留存同意，插件不伪造，也不影响请求。
- **旧版会话已不再支持**：实测 1.x 的 32 位会话换票会返回 `401 UNAUTHENTICATED`（2.0 只认官网登录态），且旧出站形态的风控足迹更高。旧账号请重新用官网登录。

**千问办公**：在卡片的「账号与额度」选择「添加账号」，可用浏览器设备码授权，也可粘贴已有的 device token。账号索引引用为 `UNIFIED_ROUTER_QWENWORK_ACCOUNTS`，凭据按账号分开保存。详见[千问办公协议要点](MANAGED-CHANNELS.md#5-千问办公协议要点)。

### MiniMax Code（国内版）

要在 DSH 对话中使用 MiniMax Code，请先登录国内账号，再单独启用模型提供方。只想签到可跳过启用步骤。无需开放平台按量 API Key，也不用粘贴令牌或复制桌面、默认 CLI 的登录目录。

1. **在运行 DSH 宿主的机器上安装固定版本**，不是只在打开设置页的电脑上安装。使用 [MiniMax Code 0.8.2](https://unpkg.com/@minimax-ai/code@0.8.2/README.md) 支持的 Node.js：22.x 从 22.19 起，或 24.x 至 26.x。

   ```sh
   npm install -g @minimax-ai/code@0.8.2 --allow-scripts=@minimax-ai/code,better-sqlite3 --registry=https://registry.npmjs.org/
   mcode --version
   ```

   常规全局安装不需要额外设置。如果使用自定义安装位置，可在 **DSH 宿主进程的环境变量**中设置以下路径，再让宿主使用新环境启动。它们不是卡片中的凭据字段：

   | 环境变量 | 应填的绝对路径 |
   |---|---|
   | `UNIFIED_ROUTER_MINIMAX_CODE_CLI` | 官方包的 `cli.js`。可用 `npm root -g` 找到全局包根，再接 `@minimax-ai/code/cli.js`；不要指向 `mcode.cmd`、`mcode.ps1` 或工作区脚本。 |
   | `UNIFIED_ROUTER_MINIMAX_CODE_NODE` | 受支持的 Node.js 可执行文件，例如 Windows 的 `C:\Program Files\nodejs\node.exe` 或 Linux 的 `/usr/bin/node`。 |

2. **登录国内账号**：设置 → 能力 → Unified Router → **MiniMax Code → 账号与额度 → 浏览器登录**。在国内官方页面完成授权；若官网要求输入用户码，请从正在登录的账号页读取并填写。插件不缓存用户码。每个账号有独立的 CLI 目录；不用重置或导入已有桌面登录（[官方桌面与 CLI 登录说明](https://code.minimax.cn/docs/code/help/faq.md)）。令牌由官方 CLI 保管，宿主凭据索引 `UNIFIED_ROUTER_MINIMAX_CODE_ACCOUNTS` 与每账号的 `UNIFIED_ROUTER_MINIMAX_CODE_ACCOUNT_<6 位大写十六进制>` 只记录账号与目录的绑定。
3. **启用并选择模型**：在卡片的「渠道」打开「模型提供方」，到「模型」确认要用的型号已启用。在 DSH 对话模型选择器的 **MiniMax Code** 分组选择 **M3.1-Flash**（默认 512,000）或 **M4**（默认 400,000）。需要 1,000,000 上下文时，在该模型行的「参数 → 上下文」选 `1M`，也可在会话输入栏切换。1M 用量较高。已有签到账号也需要手动开推理。
4. **按需签到**：手动在对应账号的「管理」中点「签到」。自动则在「渠道 → 自动每日签到」选择「单独开启」或跟随已开启的全局设置，保持该账号启用、宿主在后台运行。两种方式都需要宿主支持交互终端（PTY），不需要打开模型提供方。没有 PTY 时不会提交领取，仍可在官方 MiniMax Code 中签到。

「自动每日签到 → 查询状态」只重读本地签到记录；如果已提交但未收到明确回执，本周期保留「签到待确认」，不会再签一次。**签到赠分在这两个型号中只适用于 M3.1-Flash**；M Plan 的套餐窗口另算。核对实际用量请登录同一账号的[国内官网](https://agent.minimax.cn/)，插件不读余额。[赠分有效期、M4 限制与套餐窗口](MANAGED-CHANNELS.md#6-minimax-code国内版)

**Windows 的自定义长路径**：若使用很深的 `DSH_HOME` 或很长的 Profile 名，官方 `mcode` 交互终端可能在创建 SQLite 迁移备份时退出，尚未执行签到。此时可在官方 MiniMax Code 中签到；不要搬移已有登录目录或禁用备份。插件推理使用每次调用独占的短临时目录，不依赖账号目录的深度。

## 常见现象对照

| 界面提示 / 现象 | 处理 |
|---|---|
| 「待配置 Key」 | 该渠道还没有 Key。按上面对应小节到上游平台申请，再在「渠道」分区填入并保存。 |
| 「待连接」 | 账号池 / 自管账号渠道还没有登录账号。点「添加账号」，用浏览器完成授权后点「检查登录」。 |
| 填了 Key，模型仍是兜底目录 | 「模型」分区点「刷新目录」重新拉取上游目录；目录来源在分组标题旁标注。 |
| Qoder 中国版目录不全或显示上次目录 | 按提示区分原因。只有「CLI 未登录」需要运行 `qoderclicn login`；「模型 ID 未确认」或「目录格式未识别」时不需重登。安装或升级请用[国内官方 CLI](https://docs.qoder.cn/cli/installation)，再点「刷新目录」。 |
| 凭据过期标记 | 账号池渠道的账号行显示「凭据过期」。点该行的「刷新凭据」续期。 |
| 控制台额度显示「会话已过期」 | 到对应渠道的「渠道」分区重新「浏览器登录」，或粘贴新的控制台 Cookie。 |
| 删除某家凭据 | API Key 渠道重新填写并保存即覆盖原值；账号池渠道用账号行的「移除账号」，WorkBuddy 用账号行的「退出登录」（均需二次确认）。卸载插件不自动删除已保存的凭据。 |
