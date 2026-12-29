# 架构总览

> 面向贡献者与维护者：整体分层、数据通路与已定的设计结论。界面与交互规则见 [DESIGN-STANDARDS.md](DESIGN-STANDARDS.md)，渠道接入见 [CHANNEL-ARCHITECTURE.md](CHANNEL-ARCHITECTURE.md)，API Key 渠道契约见 [APIKEY-CHANNELS.md](APIKEY-CHANNELS.md)，自管渠道见 [MANAGED-CHANNELS.md](MANAGED-CHANNELS.md)，目录与上游差异见 [CATALOG-AUDIT.md](CATALOG-AUDIT.md)，逐版本变更见 [changelog.md](changelog.md)，开发与验证见 [development.md](development.md)。

## 定位一句话

**统一的 CN 渠道设置页与账号、额度、模型管理层**。[已注册渠道](../README.md#支持清单)通过同一个宿主 RPC 服务读取设置快照。账号池复用 channel-pack，自管账号和 API Key 分别由对应管理器持有。AStudio、TeleAgent 和 Loomy 已停用，只保留代码供参考。旧账号、凭据和设置不作退役清理。

## 数据流

```mermaid
flowchart TD
  A["设置页（src/client）"] -->|"createRouterStore → /api/unified-router"| B{"lib/rpc.js 方法白名单与归属校验"}
  B -->|"账号池渠道"| C["channel-pack 后端（AccountPool）"]
  B -->|"WorkBuddy / CodeArts / 千问办公 / MiniMax Code"| D["lib/workbuddy.js / lib/managed-channel.js 多账号管理器"]
  B -->|"商汤 Token Plan"| E["lib/sensenova.js（plan.*）"]
  B -->|"其余套餐与按量 API Key 渠道"| F["lib/apikey-channel.js（apikey.*）"]
  C --> G["上游目录与账单"]
  D -->|"仅接入相应能力的渠道"| G
  D -->|"MiniMax Code"| K["官方 OAuth 账号（对齐 mcode 0.8.2）：HTTP 签到；模型提供方显式启用后 Anthropic Messages 直连托管网关"]
  E --> G
  F --> G
  B --> H["lib/web-host.js publicResult 公开字段投影"]
  H --> A
  B --> I["lib/settings-snapshots.js 每分钟采集"]
  I --> J["settings.json（临时文件 + rename 原子落盘）"]
  J --> A
```

设置页不直接访问上游。所有读数先经宿主 RPC，再由 `publicResult` 做公开字段投影，凭据引用与上游响应原文不进入浏览器。会改变凭据或注册状态的写操作（商汤与 API Key 渠道的写方法、WorkBuddy 与自管渠道的写方法、`settings.refresh`、`credits.claimAll`）在 RPC 层额外受同源与主机授权门禁。

## 目录地图

| 目录 | 职责 |
|---|---|
| `src/client/` | 设置页源码。`core.js` 共享常量与方法集（由 `clientMethodSets()` 派生）与 wire 收编，`store/{pending,cache,sync,index}.js` 组成 `createRouterStore`（RPC、状态、请求生命周期、快照同步与写操作），`styles.js` 提供设计令牌与全部组件样式，`ui.js` 是 UI 原语，`kit/` 是唯一允许拼 JSX 的组件层（通用原语、限流倒计时、登录转接画面），`panels-core.js` 渲染账号/模型/渠道分区，`settings.js` 是根组件与 `settings.section` 注册，`providers/*.js` 只提供各渠道的视图数据、能力与动作 |
| `src/client/quota-pill.js` | 会话输入栏的额度药丸：读公开快照与调用账号记录，展示账号额度、订阅类型与限流状态 |
| `src/client/image-tool-view.js` | 生图/编辑工具的会话卡片：状态徽标、规格行、灯箱与详情折叠 |
| `src/backend/providers/` | 独立推理后端的渠道挂载模块：`context.ts` 定义 `ProviderContext`，`raccoon.ts`、`qodercn.ts` 各自返回适配器与账号维护函数；`trae.ts` 只返回账号与续期，不挂适配器 |
| `src/backend.ts` | 独立后端入口 `mountBackend`：装配账号池、注入模型参数、包装图片偏好与模型选择器、注册渠道 RPC、启动后台维护定时器 |
| `lib/` | 手维护宿主模块与构建产物。`web-host.js`（RPC 接口与公开投影）、`rpc.js`（从规格派生方法白名单与路由守卫）、`channel-specs.js`（渠道清单与方法集，唯一事实源）、`channel-contract.js`（账号行/模型行的 wire 形状）、`login-url.js`（宿主与客户端共用的登录地址校验）、`retired-channels.js`（退役渠道清扫）、`settings-snapshots.js`、`settings-providers.js`、`sensenova.js`、`workbuddy.js`、`apikey-channel.js`、`apikey-llm.js`、`apikey-models.js`、`apikey-providers.js`、`managed-providers/`、`catalog-cache.js`、`model-catalog.js`、`daily-checkin.js`、`sensenova-params.js`、`quota-priority.js`、`quota-call-account.js`、`unisound-tools.js`、`image-tools.js`、`browser-login.js`、`cot-loop-guard/`、`web-provider-registry.js` / `web-provider-installer.js` / `web-providers/`（渠道网页提供方）；`client.js`、`backend.js` 由构建生成 |
| `vendor/` | 内置的第三方 MIT 实现。`channel-pack/src/`（账号池、qoder/qodercn/trae/raccoon 四个渠道的适配器与 RPC、目录与签到、Qoder CLI），`sensenova-token-plan/`（商汤认证、用量与适配器核心），`workbuddy/`（登录与用量原语） |
| `scripts/` | `build.mjs` 构建后端、拼接客户端并做语法自检；`render-preview.mjs` 离线渲染设置页预览；`cleanup-loomy.mjs` 只处理显式指定的旧版退役目录 |
| `test/` | 离线回归用例 `*.test.mjs` 与宿主契约桩 `kernel.mjs` |
| `docs/` | 设计规范、渠道契约、目录审计与本文档集 |

## 客户端模块拼接机制

浏览器端的 ModuleLoader 只接受一个工厂文件，因此客户端源码按依赖顺序拼接为 `lib/client.js`。

- 源码位于 `src/client/`，模块之间**不写 `import`**：拼接后共享同一个工厂作用域，跨模块标识符直接按名引用。
- 顺序表是 `scripts/build.mjs` 的 `clientModules`，顺序即依赖顺序：先是宿主与客户端**共用**的纯函数模块（`lib/sensenova-params.js`、`lib/model-catalog.js`、`lib/channel-contract.js`、`lib/channel-specs.js`、`lib/apikey-quota-projection.js`、`lib/cot-loop-guard/options.js`、`lib/login-url.js`），再是 `core.js` 起的 `src/client/*`，`settings.js` 在最后。新模块必须登记进该表（依赖在前）。
- 构建时逐模块剥掉行首 `export ` 前缀后拼接，产物用 `window.__ModuleLoader__.load` 注册，工厂返回 `{ name: 'dsh-unified-router', inject: ['slots', 'connection'], apply, createRouterStore, safeLoginUrl, filterModels, claimMessage }`。
- **构建期语法自检**有两道：行首 `export ` 前缀的数量必须等于行首 `export const/function/class` 的数量（模板字符串或注释里出现行首 `export` 会在构建期报错）；拼接结果再经 `new vm.Script(...)` 做一次语法校验，顺序或剥离错误不会拖到测试或加载时才暴露。`npm run check:generated` 在内存中生成后端与客户端并逐字比对，`test:run` 会先执行它，避免误测旧产物。
- 工作区分区是**普通函数直接调用**，不是 `h(Panel, props)` 元素；分区自身不持有 Hook，状态与动作由 `Settings` 注入。

## 宿主侧 RPC：`/api/unified-router`

`lib/web-host.js` 在 `host.connection.fetch` 上注册 `POST /api/unified-router`。请求信封是 `{ type: 'client-request', rpcId, method: 'unified-router', payload: { method, payload } }`，响应为 `{ type: 'server-response', rpcId, result }`。接口拒绝非 POST（405）、非 `application/json`（415）、超大请求体（413，`content-length` 与实际字节数双重检查）与非法 JSON（400）。

**方法白名单**（`lib/rpc.js`）不手写，全部从 `lib/channel-specs.js` 派生：

| 来源 | 内容 |
|---|---|
| `KIND_METHODS[kind]` | 每类渠道共用的 `read` / `write` 方法集（`pack` / `managed` / `apikey` / `plan` / `workbuddy`） |
| 规格的 `methods.extra` | 该渠道专属端点（`<渠道>.<动作>` 形式），归属由声明它的渠道决定；当前没有渠道使用 |
| `GLOBAL_METHODS` | `settings.*` 与 `automation.*` |

各类别的方法清单以 `lib/channel-specs.js` 为准（本文不复制，避免再次出现「文档与代码各写一份」）。`credits.permanentLock` 已随永久积分锁定机制一并删除；新增端点应加进 `KIND_METHODS` 而不是散落在门禁里。

`guardedRpc` 在转发前做归属校验，规则按**方法的类别**判而非按渠道名写 if：
- `provider.status` 要求 `payload.providers` 全部是账号池渠道；
- `automation.*` 的 `payload.provider` 可选，给了就必须在 `ALL_PROVIDER_IDS` 里；
- 声明在 `methods.extra` 的方法只接受**声明它的渠道**及其家族成员（Raccoon 免费/订阅共用一个账号池）;
- `plan.*` / `workbuddy.*` / `apikey.*` / `managed.*` 只认各自注册的渠道 id；
- 其余要求 `payload.provider` 是账号池渠道。

带 `accountId` 的账号方法先经 `account.list` 核对归属（`login.poll` 与 `workbuddy.*` 豁免，因为 WorkBuddy 的账号不在账号池里）。

**公开字段投影**由 `publicResult(method, value)` 完成：内层逐 method 只放行白名单字段，凭据引用、上游错误原文、内部字段名一律过滤；**出口统一过 `wireJson()` 深度净化**（嵌套的 `undefined` / `NaN` / `±Infinity` / `-0` 任一处都会让 typert 整条作废）。账号行与模型行的字段定义在 `lib/channel-contract.js`，客户端收编共用同一实现。`account.list` 的 `plan` 只接受 `free` / `pro` / `unknown` 枚举，`planLabel` 为订阅类型文案；模型行的倍率只经 `rate`/`rateBadge` 投影，`name` 不带倍率。

**写操作门禁**：写方法集合是 `plan.*` 写方法、`workbuddy.*` 写方法（`workbuddy.snapshot` 因续期会落盘新凭据，一并按写操作处理）、`apikey.*` 写方法、`managed.*` 写方法（`managed.snapshot` / `managed.models` 同样会续期与落盘缓存）、`automation.setConfig|run|query`、`settings.refresh`、`credits.claimAll`、`onboarding.claim`、`model.setParams`。这些方法要求请求同源（`Origin` 与 `Host` 一致，`Origin: null` 拒绝），且通过 `host.connection.requestRejection` 的主机授权检查。

**后端就绪等待**：独立后端是 `import('./backend.js')` + `mountBackend()` 的异步挂载，设置页通常先挂载完成。`dispatch` 在渠道后端为空时 `await Promise.race([ready, 15s])` 再转发，超时后才抛「渠道后端未就绪」；后端启动失败也调用 `markReady()`，避免请求空等到超时。

## 设置快照

宿主侧按分钟采集账号、额度与状态投影，设置页只读快照。

- 快照文件由 `settingsSnapshotFile(host)` 算出，路径为 `<DSH_HOME>/state/<profile>/dsh-unified-router/settings.json`。
- 资源键由 `settingsResourceKey(method, provider)` 生成，形如 `provider/method`，`provider.status` 用方法名本身。资源声明在 `lib/settings-providers.js`，采集与游标在 `lib/settings-snapshots.js`。
- `createSettingsSnapshots` 每 60 秒对全部资源采集一次，同一资源的在途任务合并，重复的写触发合并为一次采集。
- 落盘是**原子写**：先写带随机后缀的临时文件，再 `rename` 覆盖；目录权限 0700、文件权限 0600。
- 读取走 `settings.snapshot`：不带 `resource` 时返回 `{ cursor, entries }`，游标为 `实例:修订号`，游标未变时 `entries` 为 `null`（数据无变化不重复传输）；带 `resource` 时读单个资源。`settings.refresh` 接受 `{ provider }`，提交该渠道的后台采集。
- 写操作返回后由 `updateSettingsSnapshots` 打乐观补丁，再触发后台重采集。部分失败时保留对应账号上次成功的额度与更新时间，并标记 `stale`，界面据此显示「上次结果」。

## 渠道的四种形态

| 形态 | 渠道 | 数据通路 |
|---|---|---|
| 账号池渠道 | Raccoon（含 `raccoon-pro`）、Qoder 中国版、TRAE | 设置页 → 账号池渠道 RPC → `lib/rpc.js` → 独立后端 channel-pack RPC（共用模式走 `sharedTransport`，独立模式走 `mountBackend`）；账号池 `AccountPool` 负责选号、限流、凭据续期与账本归属 |
| 自管单渠道路由 | WorkBuddy | 设置页 → `workbuddy.*` RPC → `lib/workbuddy.js` 多账号管理器 → `vendor/workbuddy` 的登录与用量原语；账号索引凭据引用存账号列表，每账号一个 `WorkBuddyAuthPlugin` 实例，续期只回写本账号引用 |
| 自管多账号渠道 | CodeArts、千问办公、MiniMax Code、QuWork | 设置页 → `managed.*` RPC → `lib/managed-channel.js` → `lib/managed-providers/` 的渠道规格。MiniMax Code 从国内公开目录选取三个模型，按独立开关启用推理；账号额度读取积分与套餐窗口。详见[传输与计量边界](MANAGED-CHANNELS.md#6-minimax-code国内版)。 |
| API Key 渠道 | 商汤 Token Plan、Agnes、云知声、千帆 Token Plan、阿里云百炼、Step Plan、蚂蚁数科 Token Plan，以及 StepFun、千帆、百炼的独立按量卡片、白鹿 OpenAPI 与天翼 AI | 设置页 → `plan.*` / `apikey.*` RPC → `lib/sensenova.js` / `lib/apikey-channel.js` 管理器 → 上游目录与可用的用量接口；满足启用条件时注册推理适配器 |

## API Key 渠道的四层

除使用 `plan.*` 独立管理器的商汤 Token Plan 外，API 组其余渠道按规格共用以下四层：

| 层 | 文件 | 职责 |
|---|---|---|
| 渠道规格 | `lib/apikey-providers.js` | 端点、目录请求与解析、兜底表、思考方言、用量解析、控制台登录、限流识别；渠道差异全部收敛在这里 |
| 管理器 | `lib/apikey-channel.js` | Key 存取、目录拉取与缓存、适配器发布、状态落盘、快照与写操作 |
| 模型设置 | `lib/apikey-models.js` | 模型开关与参数的落盘存储（每渠道一个文件）与默认值推导 |
| 推理适配器 | `lib/apikey-llm.js` | 把启用的目录行装配成 pi-ai 适配器，限制请求地址，合并思考字段 |

```
设置页 apikey.snapshot
  └─ 管理器（lib/apikey-channel.js）
      ├─ 目录：spec.catalog.request / parse（lib/apikey-providers.js）
      │        → 远端 → 缓存（lib/catalog-cache.js）→ 兜底表
      ├─ 模型：lib/apikey-models.js 落盘 → describe → 行字段
      └─ 注册：lib/apikey-llm.js 装配 pi-ai 适配器 → llm.registerAdapter
设置页 apikey.setKey / setEnabled / setModelEnabled / setModelParams / resetModels 走同一条链路
```

`lib/web-host.js` 按 `APIKEY_PROVIDER_IDS` 为每个渠道建懒装配包装器，首次 `apikey.*` 调用时动态加载规格与管理器；RPC 投影与设置快照采集共用同一入口。客户端视图由 `src/client/providers/apikey.js` 的 `apiKeyChannel(config)` 生成，`agnes.js` / `unisound.js` / `qianfan.js` / `bailian.js` / `stepfun.js` / `bailu.js` / `teleai.js` 只声明 id、标题与端点；三张独立按量卡在注册表内联生成。商汤 Token Plan 的管理器是 `lib/sensenova.js`，协议与状态原语在 `vendor/sensenova-token-plan/`。

## Raccoon 家族

Raccoon 是**一张卡片 + 一个账号池 + 两个相互独立的模型 provider**：`raccoon` 是免费面，`raccoon-pro` 是订阅面。

- 账号只有一个池（`raccoon`）。登录一律进这个池，登录成功后由 `RaccoonAuth.fetchPlan` 探测套餐并写 `ProviderAccountEntry.plan`（`free` / `pro` / `unknown`，探测失败标 `unknown` 且不阻塞登录）。
- 选号按 plan 圈候选：免费侧只取 `plan !== 'pro'`（`free`、`unknown`、缺省都算免费侧），订阅侧只取 `plan === 'pro'`。实现是把对侧账号放进 `getAvailableAccount` 的 `excludeAccountIds`，选号核心不改。
- 目录完全独立：两侧各用**本侧账号的凭据**调用 `RaccoonAuth.fetchModelsWithCredential` 拉上游目录，上游返回什么就展示什么，不做任何倍率过滤。没有本侧账号时返回空，适配器回退本侧兜底表。
- `raccoon-pro` 的适配器拿到的是「按 plan 门控」的池视图（只覆盖 `hasLoggedInAccount`），其余方法转发真池；否则订阅面会因池为空在对话模型选择器里被整组隐藏。
- vendor 侧 RPC 按**家族**分派（`raccoonFamily` / `isRaccoonFamily` / `requireRaccoonFamily`），订阅版实例经 `ChannelPackRpcConfig.raccoonPro` 注入。两侧都有登录奖励（onboarding）；**每日积分领取已移除**（2026-12-13：上游强制阿里云滑块，插件内无法稳定通过，改由官方 App 领取）；都没有 permanentLock。

## 目录只认上游，黑名单只是显隐标记

- 目录的唯一来源是适配器的 `listAllModels()`（不套黑名单的全量目录）；黑名单只用于把模型标记为 `disabled`。
- `model.list` 不把「黑名单里有、目录里没有」的 id 补成裸行，避免把下架后残留的开关记录复活成幽灵模型行。
- 目录来自远端真拉时（适配器的 `isRemoteCatalog()` 为真），`model.list` 调 `pool.pruneDisabledModels()` 清掉目录里已不存在的黑名单键并落盘；兜底目录不剪，因为它只是精选子集。
- 已失效模型走独立的 dead 表路径（`dead: true` + `model.clearDead`）。
- 硬编码兜底表只服务拉不到上游的情形，只放确认存在的 id，取最近一次真拉结果。Qoder 中国版是唯一例外——目录端点需要 COSY 签名（纯 JS 实现），优先 spawn 本机官方 CLI（`vendor/channel-pack/src/qoder-cli.ts`），CLI 不可用时才回落策展表。

## 设计教训

以下结论来自既有实现与修复过程，改动相关代码前先对照：

1. **模块拼接不用 `import`，顺序表是唯一依赖声明**。跨模块标识符按名引用，新增模块必须登记进 `clientModules` 顺序表，否则拼接产物缺绑定或顺序错乱。
2. **账号不按套餐分池**。套餐会变，分池会让「登录时的选择」永久错配；正确做法是单池加 `plan` 标记，登录与选号解耦，选号只按 plan 排除对侧账号。
3. **目录不能只读同步缓存**。只读缓存加硬编码兜底会让设置页从不真拉上游；修复是适配器提供 `refreshRemoteModels()`、设置页提供「刷新目录」与来源标识，并在进入模型分区时自动后台补拉一次。
4. **后端异步就绪要等，不能直接抛**。独立后端挂载晚于设置页，未就绪时立即抛错会让首屏整批请求失败；正确做法是把「未就绪」变成带超时的就绪信号。
5. **黑名单补回逻辑会制造幽灵模型**。把目录里没有的黑名单 id 补成裸行，等于把下架模型的残留开关记录复活；目录只认上游，黑名单只做显隐标记，失效模型走 dead 表。
6. **CSS 模板字面量里不能出现反引号**。反引号会提前闭合模板字符串，后面的片段被当成 JS 执行；`node --check` 检查不出来，需由测试守住。
7. **先测量再改**。给渲染预览加上 RPC 序列记录，一次 dump 就能看清真实调用顺序，用于定位「点进去才刷新」这类行为问题。
8. **界面形状收敛到 kit 层**。渠道模块只提供数据与动作，分区、列表行、开关与空态由 `kit/` 与 `panels-core.js` 统一渲染，避免每接一个渠道就复制一套交互。
