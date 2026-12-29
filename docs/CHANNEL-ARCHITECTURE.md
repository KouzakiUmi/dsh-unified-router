# 渠道接入架构：声明式规格 + 统一契约 + 持久化中间层

> 本文是**渠道接线层**的唯一规则来源。渠道实现（认证、目录、选号）分别见
> [providers.md](providers.md)、[MANAGED-CHANNELS.md](MANAGED-CHANNELS.md)、[APIKEY-CHANNELS.md](APIKEY-CHANNELS.md)。
> 界面规则见 [DESIGN-STANDARDS.md](DESIGN-STANDARDS.md)。
>
> 范式参考：`dsh-subusage`（统一 wire 契约、声明式 recipe、条目暂存层、拉取与显示分离、
> 两端方法清单对齐）。本文只写**已经落地**的结构；尚未做的目标集中在 §5，不混进主干描述。

## 0. 为什么重构

2026-11-25 体检结论：**渠道「实现」是模块化的，「接入」不是**。

| 症状 | 证据 |
|---|---|
| 接线层集中分派 | `vendor/.../channel-pack-rpc.ts` 4246 行 / 54 个 `case`；加渠道必须改这个文件 |
| 位置形参 API | `registerChannelPackRpc` 12 个位置形参，源码自认「错位复发 6 次」 |
| 单渠道能力泄漏 | Loomy 路由检测散布 6 个共享模块（~150 行在 `core.js`）；`permanentLock` 写进 `AccountPool` 状态模型 |
| 写后更新 if 链 | `updateSettingsSnapshots()` 按 method 逐个手工分支 |
| 两端清单各写一遍 | 宿主 `lib/rpc.js` 的方法集与客户端 `core.js` 再抄一遍 |
| 清单分散 | 渠道 id 出现在多处集中清单，同步靠人记 |

根因：首个提交（三渠道）就是「一渠道一段」，之后 11 次提交全是加渠道。
`docs/ARCHITECTURE-REVIEW.md`（2026-11-18）只覆盖了客户端 UI 组合层。

## 1. 三条规则

1. **清单只有一份**：渠道、方法、能力位、退役状态都写在 `lib/channel-specs.js`（纯数据，
   宿主与客户端同一份），其它文件一律派生，不手写第二份。
2. **行形状只有一份**：账号行 / 模型行的字段、上限、白名单只写在 `lib/channel-contract.js`，
   宿主投影与客户端收编共用同一实现。
3. **读拉分离**：客户端首屏只读宿主持久化快照（零上游请求）；上游拉取只由显式刷新、
   写后失效与宿主定时采集驱动。

## 2. 实际分层

```
lib/
  channel-specs.js      ← 渠道清单 + 方法集（纯数据/纯函数，客户端拼进 lib/client.js）
  channel-contract.js   ← 账号行 / 模型行的唯一 wire 形状 + wireJson 深度净化
  rpc.js                ← 从规格派生 PROVIDERS / 方法集 / ALL_PROVIDER_IDS + guardedRpc 门禁
  settings-snapshots.js ← 持久化中间层（分钟级采集、原子写、游标增量、stale 标记）
  settings-providers.js ← 资源声明 + 写后失效 + 公开状态投影
  retired-channels.js   ← 退役渠道的磁盘清扫（独立模式启动时跑一次）
  web-host.js           ← DSH 装配 + publicResult 出口（过 wireJson）
src/backend/
  pack-bridge.ts        ← vendor channel-pack 位置形参的唯一映射点
  providers/*.ts        ← raccoon / qodercn / trae 的后端挂载
src/client/
  core.js               ← 方法集由 clientMethodSets() 派生；wire 收编走 channel-contract
  store/index.js        ← 首屏只读快照（snapshotReads）
  providers/*.js        ← 只声明元数据与视图描述（不含渠道 if 分支）
```

### 2.1 规格表（`lib/channel-specs.js`）

渠道规格字段（实际、全部可选字段都按需出现）：

| 字段 | 含义 |
|---|---|
| `id` / `title` | provider id 与标题 |
| `kind` | `pack` / `managed` / `apikey` / `plan` / `workbuddy`，决定共用哪组方法 |
| `card` | 是否显示独立卡片。`false` 可以是已注册的家族模型面（如 `raccoon-pro`）；仅隐藏卡片不会切断运行时。 |
| `registered` | `false` = 停用。运行时清单 `REGISTERED_CHANNEL_SPECS` 排除该规格，不开放 RPC、推理、快照采集、自动化和客户端入口。 |
| `claim` | 是否参与签到/领取调度（同一账号池只允许一个代表 id） |
| `accountPool` | 是否有独立账号池（`false` = 复用家族池） |
| `packSlot` | 账号池渠道在 vendor `registerChannelPackRpc` 里的形参名（合法值见 `lib/pack-slots.js`；加载期校验） |
| `family` | 同一卡片下的多个模型面 |
| `capabilities` | 能力声明（`accounts` / `models` / `quota` / `checkin` / `onboarding` / 月卡标签 / 统一模型…） |
| `methods.extra` | 该渠道专属方法（`<渠道>.<动作>` 形式），归属由声明它的渠道决定；当前没有渠道使用 |

MiniMax Code 分别声明模型、签到和额度能力：`models: true`、`modelParams: 'context-only'`、`quota: true`。`requireExplicitModelEnable` 要求首次推理前单独开启模型提供方；签到账号不参与旧渠道开关的升级采纳。关闭提供方不影响手动、自动签到，也不增加余额读取入口。

同文件导出的其它事实源：

- `KIND_METHODS`：每个 `kind` 的 `read` / `write` 方法集 —— **单渠道专属端点不放这里**，
  否则同类别新增渠道会被迫声明自己不需要的端点。
- `KIND_RESOURCES`：每个 `kind` 的快照资源（`quota` / `quotaResources` / `catalog` / `params`）与参数写入入口（`setParams`），供 `quota-channel-state.js`、`store/quota.js` 与 `context-pill.js` 共用，不再按渠道探测方法名。
- `GLOBAL_METHODS`：与渠道无关的全局方法（`settings.*` / `automation.*` / `extensions.*` / `relay.*`）。
- `HOST_INTERNAL_METHODS`：只给宿主的端点（签到/奖励的只读核实 `credits.status` / `onboarding.status`），
  客户端白名单因此比宿主窄一档。
- `clientMethodSets()`：客户端各分类集合，`core.js` 直接调用。
- `RETIRED_CHANNEL_IDS`：退役渠道，交给 `retired-channels.js` 清扫。
- `allChannelMethods()` / `methodsOfKind()` / `readMethodsOf()` / `writeMethodsOf()` / `channelSpec()`。
- `INVALIDATE_RULES` / `invalidationRule()`：**写后失效**规则（方法 → 要重采集的资源）。
  写成表而不是 `if (method.startsWith(...))`，是为了让「新增写方法却忘了刷新界面」变成
  可被用例发现的缺口，而不是静默不刷新。

### 2.2 行契约（`lib/channel-contract.js`）

```js
accountWire(raw)      // 宿主的公开 wire 形状：白名单字段、缺席不写属性
accountView(wire, id) // 客户端视图形状：补 UI 缺省值（昵称兜底、过期限流过滤）
modelWire(raw)        // 同上（能力字段缺席即未知；倍率不合法则整条不出现）
modelView(wire, id)   // 同上（产出 `provider:modelId` 组合键）
viewRate / wireRate   // 倍率徽标白名单（免费 / xN），未知形态不挂标
webProvidersWire / decisionProvidersWire / webProviderOptionsWire / webSelectionWire
                      // automation.status 扩展字段的共享投影与收编契约
wireJson(value)       // 深度净化：丢弃 undefined / NaN / ±Infinity，-0 归零
```

API Key 额度窗口的 `API_QUOTA_WINDOW_IDS` 与 `API_QUOTA_LABELS` 由
`lib/apikey-quota-projection.js` 单源导出；宿主白名单、设置页与额度药丸共同消费，
不再在客户端另维护窗口 ID → 文案映射。登录地址校验统一走
`lib/login-url.js` 的 `parseLoginUrl()`，宿主与客户端只保留各自错误文案。

规则：
- **wire 层字段缺席就不写属性**。宿主 typert 逐值校验返回值，嵌套的 `undefined` 会让
  整条 RPC 作废；`...(cond ? { x: f() } : {})` 在 `f()` 返回 `undefined` 时会写出该键，
  这是最容易踩的写法。
- **出口统一过 `wireJson()`**：`publicResult()` 内层只做逐 method 白名单挑选，出门净化。
- 客户端**不得**按渠道 id 分支；差异只能来自契约字段与行数据。

## 3. 持久化中间层与只读快照

**宿主侧**（`settings-snapshots.js` + `settings-providers.js`）：
按分钟采集每个资源（`<provider>/<method>` 键），原子写 `settings.json`，保留 `at` 与
`stale`；写操作后由 `updateSettingsSnapshots()` 先打乐观补丁再触发重采。

**客户端侧**（`store/index.js` 的 `snapshotReads`）：
`provider.status` / `account.list` / `model.list` / `model.params` / `credits.balances`
与快照型渠道（商汤 / WorkBuddy / API Key / 自管）的方法一律带 `snapshot: true` 读快照，
**不打上游**。仅当宿主从未采集过（`snapshot.at === null`）才回落实时读取，并按渠道去重地
发一次 `settings.refresh` 请宿主补采。读取水位记**数据新鲜度**（快照的 `at`）而不是读取
时刻 —— 记成 now 会把宿主下一轮采集判成陈旧而丢掉。显式刷新（`live: true`）与写后重读
仍走实时路径。

**单资源增量游标与消费层隔离**：`settings-snapshots.js` 为每个键维护独立的 `entryRevisions`；
`read(key)` 不传 `cursor` 维持旧的裸条目返回，传入 `cursor`（含 `null`）则返回 `{ cursor, entry }`，
未变更时 `entry: null`，其他渠道采集不会触发单资源消费者重拉。扩展页使用独立的
`createExtensionsStore`（`src/client/store/extensions.js`），只消费 `automation/automation.status`，
不挂载 19 渠道存储与 `localStorage` 渠道卡片缓存，并与 `createRouterStore` 共用
`createExtensionsActions` 与 `validateExtensionsRpc`。输入栏 `QuotaPill` 同样按资源维护游标，
`ContextTierPill` 读 `model.params` 时优先走 `snapshot: true`（仅 `snapshot.at === null` 回落实时）。
四个客户端入口统一经 `createRouterTransport(ctx)` 调用宿主 RPC。

**共用模式**下 RPC 经 `sharedTransport` 转发给原 channel-pack 插件，它不认 `snapshot: true`，
返回值里就没有 `snapshot.at`。客户端把这种返回当**实时数据**直接用：不回退重读、不反过来请
宿主补采、也不判读取失败（回归 `test/web-client.test.mjs` 的共用模式用例）。

## 4. 接入 / 移除一个渠道

**接入**：`channel-specs.js` 加规格 → `src/backend/providers/` 加挂载（或复用现有类别）→
`src/client/providers/` 加视图声明 + 登记 `scripts/build.mjs` 的 `clientModules` →
`settings-providers.js` 加资源声明 → 若引入新方法，更新 `KIND_METHODS` 并跑
`test/channel-method-parity.test.mjs`。

**停用但保留**。AStudio、TeleAgent 和 Loomy 仅保留规格和代码供技术参考，标记为 `registered: false`、`card: false`。旧状态即使标为开启也不装配，账号、凭据和设置不清理，不进入 `RETIRED_CHANNEL_IDS`。

**退役并清理**：删实现 + 从 `CHANNEL_SPECS` 删规格 + **往 `RETIRED_CHANNEL_IDS` 追加一行**
（独立模式启动时会清扫它的账号、黑名单、目录缓存与账本目录）。

## 5. 验收状态与仍未做

| 期 | 内容 | 状态 |
|---|---|---|
| P1 | 规格表 + 契约层 | ✅ `channel-specs.js`（清单 + `clientMethodSets()`）+ `channel-contract.js`（行形状 + `wireJson`） |
| P2 | RPC 门禁规格驱动 | ✅ `guardedRpc` 按「方法类别 + `methods.extra` 归属」判定 |
| P3 | 客户端只读快照 | ✅ 见 §3；回归 `test/web-client.test.mjs` 的两条快照用例 |
| P4 | Loomy、TeleAgent 自管实现 | 停止支持，代码仅供技术参考，不在退役表内。 |
| P5 | 位置形参收敛单点 | ✅ `src/backend/pack-bridge.ts`（实测拦下一次错位事故） |
| P6 | 文档与账本 | ✅ AGENTS.md / README / docs 同步 |

**第三轮补充（2026-11-25 同日）**：

| 项 | 结果 |
|---|---|
| 客户端方法集 | ✅ 改为 `clientMethodSets()` 派生，白名单按 `HOST_INTERNAL_METHODS` 收窄；回归 `test/channel-method-parity.test.mjs` |
| 行形状出口 | ✅ `modelWire` 不再产出 `rate: undefined`；`publicResult()` 出口接上 `wireJson()` 深度净化；回归 `test/channel-contract.test.mjs` |
| 写后失效 | ✅ 规则表 `INVALIDATE_RULES` 驱动（账号 / 模型 / 额度 / 登录 / 领取五类），`updateSettingsSnapshots` 只保留乐观补丁；回归断言「每个写方法都有失效归属」 |
| 账号池挂载 | ✅ 注册表 `src/backend/providers/pack-registry.ts` 从规格表派生；缺实现 / 缺 `packSlot` / 形参位重复 / 多登记实现一律在**加载期**抛错；形参顺序抽到 `lib/pack-slots.js` 供用例共用 |

**第二轮：vendor 整体裁剪（2026-11-25，用户决策「全部重写，不管上游」）**

原计划的「不裁剪、避免与上游分叉」被明确推翻 —— 本插件就是重写，vendor 只是原材料。
执行口径：用 esbuild `metafile` 的输入清单判定**可达性**（进入产物 = 可达），删掉不可达文件，
再把两个中心分派文件（`channel-pack-rpc.ts` / `account-probe.ts`）里对应渠道的分支、位置形参、
`REF_PREFIX_TO_PROVIDER` 条目与专属子系统（captcha 载体、opencode 身份槽）一并拆除。

| 项 | 结果 |
|---|---|
| 删除的国际渠道 | `lobsterai` / `cline` / `zcode` / `minimax` / `gemini` / `opencode` |
| vendor 源文件 | 137 → **59** 个 `.ts` |
| `lib/backend.js` | 2.08 MB → **0.65 MB**（−69%） |
| vendor 位置形参 | 9 → **4**：`qoder` / `qoderCn` / `trae` / `raccoon` |
| 凭据前缀表 | 12 → **5** 条（qoder / qodercn / trae / raccoon / raccoon-pro） |
| 连带移除 | `captcha-*`（载体与供给槽）、`opencode-*` 身份槽、`cline.quota` / `cline.requestLog` 两个端点、`isAutoCheckinExcluded` 的渠道判定 |

**这次裁剪踩到的两个真坑**（都写进了回归/纪律）：

1. **位置形参与 `VENDOR_SLOT_ORDER` 必须同步**。删完 `minimax` 形参却忘了收缩 slot 表，
   `modelAdapters` 就被顶到 `zcode` 的位置上 —— `test/backend.test.mjs` 当场报
   「native-only must not mount HTTP RPC」。这正是 `pack-bridge` 存在的意义。
2. **删分支会连带删掉同文件里的装配块**。删 Cline 时把紧随其后的 `usageBadge` 装配一起删了，
   而 `usage.badge` 端点仍在调 `usageBadge.read(...)` —— esbuild 不报错（当作全局）、
   414 条用例也不覆盖该端点，只有静态核验 / 人工复核才发现。教训：**删完一个渠道后，要 grep 它前后
   定义的每个局部符号是否仍被引用**（`enrichAccountIdentity`、`buildZcodeBalance`、
   `carrierCaptchaConfig`、`captchaDemand` 都要这样核一遍）。

3. **靠人工 grep 不够，已固化成脚本**。`npm run check:residue`（`scripts/check-vendor-residue.mjs`）
   把 git HEAD 与当前源码的模块级声明做差，找出「已删除、当前无定义、仍被引用」的名字。
   它后来又抓出两处同类残留：`account-probe.ts` 的 `ProbeCredential` 联合里仍列着 4 个已删凭据类型
   （**类型无效但 esbuild 完全不报**），以及 `queue-rotation.ts` 里调用已删 `pickSlot` 的身份槽死分支
   （运行时 ReferenceError）。**以后任何裁剪都先跑它。**
**仍未做（纯组织性，不影响产物与功能）**：`vendor/channel-pack/src/channel-pack-rpc.ts` 仍是单文件，
约 2600 行、42 个 `case`。按渠道/子域拆成 `rpc/<domain>.ts` 需要在每个 handler 之间传一份 deps 闭包
（ctx / pool / config / 家族判定 / 各 auth 实例），属于可做、但收益仅是**可读性**的重构。
本文档的口径是「先保证行为与产物正确，再谈文件切分」，因此排在裁剪与静态核验之后。

## 4.1 共享层不再认识渠道名

模块化最容易退化成「文件分开了，但加渠道还是得改共享层」。这一轮把**渠道专属行为**
从共享层搬进渠道自己的声明里，判据是「加一个新渠道要不要改共享文件」。

### 数据面（已清零）

`lib/apikey-quota.js` 原本是一串 `provider === 'agnes' ? … : …`：凭据形态（Bearer vs
Cookie）、鉴权头（XSRF 只给云知声）、成功码（`code:'200'` vs `errorCode:'0'`）、五个额度
窗口的解析，全都要么走 agnes 分支要么走 else 分支。现在这些全在规格里：

| 规格字段 | 承载什么 |
|---|---|
| `consoleQuota.consoleUrl` / `baseUrl` / `credentialEnv` / `headers(session)` | 控制台页面地址、API 基址、会话凭据来源与鉴权头形态 |
| `consoleQuota.paths` / `pick(json)` / `read(jsons)` / `expiredCodes` / `expiredPattern` | 取哪些路径、成功判据、窗口归一化、会话过期判据 |
| `rateLimit.scanOnOk` / `codes` | 2xx 是否也扫、业务码 → `rpm` / `tpm` 映射 |

执行器（`lib/apikey-quota.js`）只剩「取凭据 → 并发请求 → 归一化状态」，**零渠道名判断**。
控制台页面地址也不再在客户端存一份映射表：规格 → 快照的 `consoleQuotaUrl` → 客户端。

### 渲染面（apikey 已清零，其余登记待收敛）

`id === 'agnes'` 原本散在 `core.js` / `providers/apikey.js` / `store/quota.js`，现在换成
渠道视图上的能力声明：

| 能力位 | 语义 | 现持有者 |
|---|---|---|
| `freeTier` | 该渠道有「免费额度面」：额度恒为 0 是正常态，有 API Key 余额时余额优先显示 | Agnes |
| `preferCreditsWindows` | 同时下发 credits 与 requests 两类窗口时，credits 是主口径 | Agnes |

`isAgnesFreeQuota` 相应改名为 `isFreeTierIdle`（纯数据判据，与渠道名无关）。

### 客户端能力位总表（`providers/*.js` 的 `caps`）

共享层一律通过 `core.js` 的 `providerCaps(id)` 读声明，**不写 `id === '某个渠道'`**。

| 能力位 | 语义 | 现持有者 |
|---|---|---|
| `freeTier` | 有「免费额度面」：额度恒为 0 是正常态，有 API Key 余额时余额优先 | Agnes |
| `preferCreditsWindows` | credits / requests 两类窗口并存时以 credits 为主口径 | Agnes |
| `claimActionHint` | 领取结果需要用户去官方客户端开通时给的入口文案 | Qoder CN |
| `rewardName` / `rewardMessage` | 账号与渠道页的奖励名称，手动领取及只读查询的结果提示；区分本次发放和历史已领 | Raccoon |
| `checkinLabels` | 覆盖通用签到文案（如「未查到今日签到记录」） | CodeArts |
| `catalogIssue` | 渠道声明的目录诊断码与短文案映射；宿主投影只透出已知码，区分未登录、格式错误和可确认的部分目录 | Qoder CN |
| `modelNotice` | 模型分区的渠道说明，不作为账号余额或倍率 | MiniMax Code（赠分、套餐窗口和 1M 用量） |
| `catalogOutputHint` | 目录允许输出高于默认预算时，模型行摘要附「目录输出 X」 | CodeArts（v2 网关 64K 硬上限）/ QuWork（默认预算按上下文收口） |
| `permanentPackageNames` | 哪些包名在本渠道算「永久积分」 | Raccoon 家族 |
| `familySide` | 家族成员代表哪一侧（账号按 plan 分流用） | `raccoon` = free / `raccoon-pro` = pro |
| `quotaExtraResources` | 额度药丸要额外读的快照资源 | CodeArts（`managed.models`）/ Raccoon（`automation.status`） |
| `quotaWindow` | 额度窗口渲染：`creditUnit` / `noFraction` / `resetKind`（`reset`·`cycleEnd`·`none`） | WorkBuddy / CodeArts |
| `quotaAccount` | 账号额度行渲染：按模型权益选择窗口、汇总积分等 | CodeArts / 千问办公等自管渠道 |
| `defaultMaxOutput` | 接受「默认输出上限」设置；只开放上下文的渠道不接此项 | 有此能力的自管 / API Key 渠道、WorkBuddy |
| `mediaMountedGate` | 媒体许可行（语音能力 / 视频生成）除 `caps.media` 外还要求宿主的有效名单（`automation.status` 的 `mediaProviders`）确认对应模态已挂载；名单缺席按未挂载。用于媒体 provider 按账号动态注册、或在共用模式下不会挂载的渠道 | TRAE / WorkBuddy（能力位 `media` 探针通过后才声明） |

账号列表的位置也不用共享层猜结构：渠道各自提供 `accountsOf(state)`（`managed.js` 读
`state.managed[id]`，`workbuddy.js` 读 `state.workbuddy`）。

规格能力 `loginUrlEphemeral` 表示登录地址只能经 `managed.snapshot(localOnly: true)` 即时读取，普通快照与浏览器缓存必须留空。

### 有效媒体 provider 名单（`mediaProviders`）

静态 `caps.media` 只说明「本插件已实现该模态」，不等于后端此刻真的挂载了它。`automation.status`
因此带一份按模态的有效名单 `mediaProviders = { image: [], audio: [], video: [] }`：

- **语义 = 已注册（mounted）**，不是「此刻有凭据」。注册是装配事实，采集名单不做任何凭据 I/O；
  凭据可用性由工具执行时现算。
- 名单是**动态**的（懒加载管理器、账号增删、开关切换都会改变注册表），每次采集都重新读注册表，
  不缓存。媒体 provider 注册 / 释放后调用宿主的 `mediaProvidersChanged()` 让 `automation.status`
  快照失效。
- 入选条件：注册表里有条目 **且** 规格声明了该模态的 `capabilities.media`。**共用模式下 pack
  渠道恒为空**（其媒体由原插件管理）；WorkBuddy / API Key / 自管渠道由本插件自装配，两种模式都
  按注册表实际条目入选。
- 图像名单来自 `image-registry`，音频 / 视频来自 `media-registry`。legacy 图像工具**不**受名单
  gating（仍走全局 `imageGeneration` × 渠道 `toolsEnabled`）；名单只用于设置页显隐。
- 渠道以**别名**登记媒体 provider 时（规格的 `mediaRegistryIds`），名单计算先把注册表条目 id 归一
  成规格渠道 id（`mediaChannelIdOf`）。legacy 商汤图像登记为 `sensenova` —— 这是统一生图工具
  `provider/model` 与结果里的 provider，属公开契约，不改名 —— 名单里出现的是 `sensenova-token-plan`。
- 公开投影按「规格能力位 ∩ 来源数组」过滤（逐 id 校验字符串，规格表顺序）；来源缺席按空。
- 客户端 `automationFrom` 只做存在性收编；声明了 `caps.mediaMountedGate` 的渠道，媒体许可行按
  `caps.media.<模态> && 名单包含本渠道` 显隐，名单缺席一律隐藏（媒体是付费面，fail-closed）。
- 额度推送不消费这份名单。

**媒体闸门**（`lib/web-host.js` 的 `mediaEnabled`，WorkBuddy / API Key / 自管渠道与独立后端注入共用）
= **规格能力位** × 全局硬闸 × 渠道显式许可。能力位必须在闸门里显式检查：设置的**读取**路径不
校验能力位（只有写入校验），旧版本 / 迁移 / 手工编辑的 `automation.json` 可能预置「全局与分渠道
许可都为 true」。未完成真实探针的渠道不声明 `capabilities.media`，此时闸门恒关 —— 不读账号凭据、
不拉媒体目录、不进候选、不提交。

名单位于既有 `automation.status` 的返回值里，不新增 RPC，也不改 `KIND_METHODS` /
`INVALIDATE_RULES`。回归 `test/automation-media-generation.test.mjs`（投影与 live 计算）、
`test/host.test.mjs`（RPC / 快照 restore / 写后补丁 / 额度推送隔离 / 独立后端注入与迟到不挂载 /
legacy 图像别名归一）、`test/workbuddy-media.test.mjs`（预置旧配置时闸门仍恒关）、
`test/web-client.test.mjs`（客户端收编与许可行显隐）。

### 守护用例（`test/client-channel-agnostic.test.mjs`）

扫 `src/client/` 下**除 `providers/` 之外**的所有文件，禁止渠道名分派，`KNOWN_DEBT` 现已**清空**。

三类写法都要抓 —— 第一版只抓字面量，结果漏掉了比字面量还多的一类：

| 写法 | 例子 | 说明 |
|---|---|---|
| 字面量 | `id === 'agnes'`、`case 'unisound':` | 写死了名字，加渠道不会跟着适配 |
| 反向 | `'agnes' === id` | 同上，只是书写顺序不同 |
| **常量别名** | `id === WORKBUDDY_ID` | 常量本身是 `const X = '<渠道 id>'`，用例自动发现（扫 `src/client/` 与 `lib/`） |

**按 kind 分派是允许的**：某 kind 只注册了一个渠道时，用它的常量分派等价于按 `spec.kind`
分派。判据由用例自动推导，不需要手维护白名单。两个细节：

- **字面量不豁免**，哪怕 kind 唯一：`'codearts'` 把名字写死了，以后同 kind 加第二个渠道时
  这些分支不会跟着适配。只有**常量**才可能算「按 kind 分派」。
- **未注册的渠道不代表 kind**（`astudio` 是 `card:false` 且未注册），否则它能豁免自己。

另有一条反向校验用例（防止正则失配导致守护永远通过），以及一条「债务清单只能收缩」用例
（登记项在代码里已不存在就应删掉，否则清单会变成谎言）。

宿主 `lib/web-host.js` 的签到分派与 `onChange` 写后失效也已收敛：由 `lib/settings-providers.js` 的 `settingsCheckinAdapters` 在适配器上声明 `claimMethod` / `claimShape` / `writeMethod`，宿主只查表分派，不再按渠道名或具体签到方法名写分支。

### 验收

| 项 | 结果 |
|---|---|
| 接入新 API Key 渠道 | ✅ 只写规格数据；`test/apikey-new-channel.test.mjs` 用虚构渠道 `fixture-key` 走通全链路，共享层零改动 |
| 数据面渠道名判断 | 12 → **0** |
| 渲染面渠道名判断 | 字面量 22 处 + 常量别名若干 → **0**；`KNOWN_DEBT` 已清空 |
| 测试总数 | 414 → **423** |

## 6. 明确不做

- 不搬 vendor 里的渠道实现（认证/适配器由 vendored MIT 源码提供）。
- 不改 vendored 的函数签名（避免与上游分叉失控）；缺陷用防腐层隔离。
- 不做发布、不动已安装插件（属于安装/部署步骤，另行确认）。
