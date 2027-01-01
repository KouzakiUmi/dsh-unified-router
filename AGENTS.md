# Unified Router 项目约定

> **先读对应文档，再改代码：**
> - 界面 / 交互 / 数据加载 / 文案 / 目录命名：[docs/DESIGN-STANDARDS.md](docs/DESIGN-STANDARDS.md)（唯一来源，尤其 §4.1：不确定先查证并实现，不把开发缺口写成产品限制）
> - 新增或补全渠道：[docs/CHANNEL-ONBOARDING.md](docs/CHANNEL-ONBOARDING.md)（强制清单；`test/channel-onboarding.test.mjs` 守护，`KNOWN_GAPS` 只减不增）
> - 渠道架构、客户端能力位、接入契约：[docs/CHANNEL-ARCHITECTURE.md](docs/CHANNEL-ARCHITECTURE.md)
> - 渠道实现细节、历史事故、契约边界与回归索引：[docs/IMPLEMENTATION-NOTES.md](docs/IMPLEMENTATION-NOTES.md)（由本文件拆出的详细条款）
> - 发布流程：[docs/publish.md](docs/publish.md)；版本记录：[docs/changelog.md](docs/changelog.md)
>
> 本文只保留高信号工程约定；细节以链接文档与代码注释为准。

## 快速命令

```sh
npm run build                 # 构建 lib/backend.js 与 lib/client.js
npm test                      # 构建 + check:generated + 全量测试
npm run check:generated       # 生成物与源码一致
npm run check:residue         # vendor 裁剪残留
npm run check:redistribution  # 第三方材料/再分发声明
node --check lib/web-host.js && node --check lib/backend.js && node --check lib/client.js
npm pack --ignore-scripts --json > pack.json && node scripts/verify-pack.mjs pack.json
node scripts/check-packed-notices.mjs pack.json
```

- 修改 `src/client/` 或 `src/backend*` 后必须重新 `npm run build`；不要手改 `lib/client.js` / `lib/backend.js`。
- 视觉改动检查桌面亮色、桌面暗色与窄屏容器；不能只靠静态 CSS 断言。
- 安装、重新载入宿主插件、部署与重启不属于本地源码修改的默认步骤。
- `npm run check:client-releases` 只比较国内公开发行元数据；启动、构建、CI 测试不联网，也不改本机安装或请求参数。

## 项目地图

| 位置 | 职责 |
|---|---|
| `lib/channel-specs.js` | **渠道清单唯一来源**：`id/title/kind/card/registered/claim/accountPool/family/capabilities/methods`，派生 `PROVIDERS`、方法集、`INVALIDATE_RULES`、`KIND_RESOURCES` |
| `lib/rpc.js` | 宿主 RPC 白名单与分发；方法集由规格表派生 |
| `lib/web-host.js` | 宿主入口、RPC、公开字段投影、快照装配、媒体/自动化运行时 |
| `lib/extensions-host.js` | 扩展功能宿主装配：网页提供方、决策工具与对应 RPC |
| `src/backend.ts`、`src/backend/providers/` | 独立账号池后端源码；`scripts/build.mjs` 打包为 `lib/backend.js` |
| `src/client/` | 设置页与输入栏客户端源码；拼接为 `lib/client.js` |
| `lib/channel-contract.js` | 账号行/模型行 wire/view 契约唯一来源 |
| `lib/settings-providers.js` | 快照资源、写后失效、签到/任务适配器声明表 |
| `lib/automation-journal.js`、`lib/daily-checkin.js`、`lib/auto-tasks.js` | 自动化账本与调度 |
| `lib/apikey-*.js`、`lib/managed-*.js`、`lib/workbuddy*.js` | API Key、自管、WorkBuddy 渠道实现 |
| `vendor/channel-pack/`、`vendor/workbuddy/`、`vendor/sensenova-token-plan/` | 随包 vendor 实现（已裁剪到实际接入渠道） |
| `docs/`、`test/` | 设计/渠道/审计文档与离线回归；`test/` 不打包 |

## 核心不变量

### 1. 渠道与注册表
- `lib/channel-specs.js` 是唯一渠道清单；不要在别处手写渠道名清单。新增/移除渠道同步 `README` 支持清单、设置页测试与文档。
- 接入新 API Key 渠道 = 只写规格数据：`lib/apikey-providers.js` + `channel-specs.js` + `src/client/providers/<id>.js` + 登记 `providers/index.js`（新模块才需登记 `scripts/build.mjs`）。共享层不得改；`test/apikey-new-channel.test.mjs` 用虚构渠道守住。
- 共享层不得按渠道名分支：`src/client/` 下除 `providers/` 外都算共享层；差异写成 `provider.caps` / 规格能力位。`test/client-channel-agnostic.test.mjs` 会抓字面量、反向写法和常量别名。
- 账号池渠道按注册表装配：规格表加一条（含 `packSlot`）+ `pack-registry` 的 `MOUNTS` 加一条 + 写 `mount*`；缺实现/缺槽位/抢槽位/多登记都在加载期抛错。
- `settings.section` 只提供 CN 版；卡片以注册表为准；Raccoon 一个账号池、免费与订阅两个模型提供方，只占一张卡片。

### 2. 客户端与设置页
- `src/client/` 模块不写 `import`，拼接后共享同一工厂作用域；新模块必须按依赖顺序登记到 `scripts/build.mjs` 的 `clientModules`。
- 工作区分区是**普通函数直接调用**（不是 `h(Panel, props)` 元素），离线 React 桩不展开函数组件；分区自身不持有 Hook，状态与动作由 `Settings` 注入。
- 客户端首屏只读宿主持久化快照；`localStorage` 只用于跨次渲染缓存与记住上次渠道。可见时每 5 秒增量读宿主快照，聚焦/恢复可见时补读。
- `createRouterStore` 拆分为 `store/{pending,cache,sync,login-relay,index}.js`；写操作使用局部非阻塞 `pending` 锁，不同操作域互不锁死。
- 渠道选择器是自动换行小卡片网格；样式只用 `styles.js` 的 `--eac-*` 令牌；保留 DOM 测试钩子与 ARIA 属性。
- 宿主快照由 `settings-snapshots.js` 采集并原子保存；资源声明与写后更新归 `settings-providers.js`，写方法必须登记 `INVALIDATE_RULES`（`test/channel-method-parity.test.mjs` 核对）。

### 3. 宿主契约与公开投影
- 账号/模型 wire 形状只改 `lib/channel-contract.js`：wire 层字段缺席不写属性，view 层补 UI 缺省值；不要在两处各写一遍。
- 返回值出门统一过 `publicResult` / `wireJson`：`undefined`、`NaN`、`±Infinity`、`-0` 会让 typert 整条作废；契约层也不得产出值为 `undefined` 的属性。
- 凭据、Token、Cookie、上游原始错误、签名 URL 不得进入快照、日志、错误文案或对话；公开字段走白名单投影。
- 宿主错误用安全分类；网页提供方的 `WebError` 在安装到 `ctx.web` 时桥接为宿主 `HarnessError`（保留名称/错误码/cause），不可用时回退原错误。

### 4. 账号、登录与凭据
- 凭据只存宿主 credentials 服务；凭据引用 `UNIFIED_ROUTER_*`；旧命名空间只允许清除类写动作，不得向旧名写入。
- 登录地址按授权流程临时读取；`lib/login-url.js` 统一校验，回环 `http` 登录地址按同口径放行。
- 浏览器登录/控制台会话三路径（桌面收割、同源代理、跨域转接）按渠道能力位声明；未声明转接能力的渠道不得接转接。具体接线与易漏点见 [IMPLEMENTATION-NOTES](docs/IMPLEMENTATION-NOTES.md) 与 [CHANNEL-ARCHITECTURE](docs/CHANNEL-ARCHITECTURE.md)。
- QuWork、Raccoon 手机转接登录、Raccoon loopback 回环规则、WorkBuddy 多账号凭据隔离、各 API Key 渠道控制台会话均以各自规格与文档为准。

### 5. 自动化、签到与额度
- 配置持久化在 `<stateDir>/automation.json`；`automation.*` RPC 与 `automation/automation.status` 快照资源读写；全局写入不传 `provider`，恢复渠道继承传 `null`。
- **签到策略**：自动路径每业务日每账号至多一次提交，当日已有任何记录即停手（不自动重试、不自动轮询核实）。手动可重试确定失败（`failed`/`inactive`/`ineligible`）；`pending` 自动路径绝不重放，手动签到时若适配器有只读 `verify`，先核实一次，仅确认 `not-claimed`（可领未领）后以新 `attemptId` 原子替换 pending 预留并提交；核实为已领/未达成/失败/待结算则直接应答不提交；无 `verify` 的渠道保持锁定。`rejected` / `actionRequired` 不重试。
- 账本纪律：先写预留再出站；手动重试原子换预留，不先删后建；pending 替换核对 `attemptId`，跨实例只允许一个成功；预留原子发布；`query` 只读不改写主记录；余额增长兜底只用于结果不明，上游明确给出待结算/可领未领/活动未开启时不得覆盖。详细条款见 [IMPLEMENTATION-NOTES](docs/IMPLEMENTATION-NOTES.md)。
- Raccoon 每日积分领取已移除，改由官方 App/网页领取；登录奖励保留。TRAE 只保留账号与签到，模型提供方关闭。
- 额度读取优先复用已采集公开快照；`subusage` 推送只消费快照、不发上游请求；服务缺席静默跳过。
- 智能选号模式（`manual`/`free`/`expiring`/`sticky`）只重排已过滤候选，不新增账号、不触发上游查询；策略包名用真实 wire 名；每日包按 UTC+8 自然日推导失效时刻。见 [DESIGN-STANDARDS §3.4](docs/DESIGN-STANDARDS.md#34-智能选号模式)。
- 思考循环保护统一挂在 `llm/stream`（`cot-loop-guard`），广播默认关闭；字段变更与 `dsh-cot-loop-guard/monitor/collector` 同步。

### 6. 工具、媒体与扩展功能
- 图像：只有 `image_generate`（模型参数 `provider/model`）+ `image_read`；渠道只注册数据，不各注册一个工具。出图需全局 `imageGeneration` × 渠道 `toolsEnabled` 同时成立；PNG 单份保真，参考图只取当前会话可见消息。
- 音频/视频：统一 `audio_generate` / `audio_transcribe` / `video_generate` / `video_task_status`；`audioTools` / `videoGeneration` 是全局硬闸，渠道必须显式许可；工具总预算见 `lib/media-tools.js`（音频 720 秒）；TTS 产物附件化与媒体绑定复用同一次合成。
- 云知声：语音合成/转写并入统一音频工具（`unisound/u2-tts`、`unisound/u2-asr`）；其余能力为 `voice_list` / `voice_clone` / `document_parse` / `image_extract` 并带 `provider` 参数；凭据调用时从 credentials 读取。
- 网页搜索/抓取：经 `ctx.web` 注册，提供方 `available()` 服从开关，解析 Key/选号/续期/发包前复核开关与取消；错误与边界见 [WEB-CAPABILITIES](docs/WEB-CAPABILITIES.md)。
- 结构化决策：唯一 `decision` 工具，不混入聊天模型目录；响应校验题名/题型/主值/对象选项，`usage` 仅保留数值字段；模型覆盖按渠道白名单校验；见 [DECISION-CAPABILITIES](docs/DECISION-CAPABILITIES.md)。
- 扩展功能页复用主设置存储与快照轮询；测试动作使用非阻塞锁，通知互斥清理；渠道标题区分套餐与按量。
- 媒体与工具细节、历史事故、边界见 [IMPLEMENTATION-NOTES](docs/IMPLEMENTATION-NOTES.md) 与 [NON-TEXT-MODEL-INTEGRATION-DESIGN](docs/NON-TEXT-MODEL-INTEGRATION-DESIGN.md)。

### 7. 模型目录与能力
- 模型目录只认上游（`listAllModels()`），黑名单只是本地显隐标记；不得把黑名单里已下架的 id 复活成幽灵行；下架清理由 dead 表路径负责（`model.clearDead`）。
- 兜底表只放确实存在的 id，且来自最近一次真拉；上游缺字段时 pi-ai 索引只补齐、不覆盖，不跨 provider 逐字段取最大值；`attachment` 只在上游明确缺席时补 `true`。
- 图片能力判定优先级：上游结构化字段 → 策展/兜底表 → pi-ai 内置目录 → 保守不支持（可手动开）；渠道差异不互相否定。
- 倍率徽标用核心原生 `LlmModelInfo.badge`；`subscriptionOnly` 只认官方会员门槛/上游标志，不按倍率推断；`planLabel` 在账号行与额度药丸展示。
- 推理默认值走已解析模型元数据；思考档对外只用 `off/minimal/low/medium/high/xhigh/max`，私有名留在出站（`privateEffortFor`）；显式档位与短输出预算分别处理。
- 推理失败重试/换号规则见 [IMPLEMENTATION-NOTES](docs/IMPLEMENTATION-NOTES.md) 与 `test/managed-retry.test.mjs`、`test/low-balance-rotation.test.mjs` 等；已出站且结果不明的请求不自动重放。

### 8. 实现边界与停用渠道
- 两条红线：**不凭空捏造**账号/设备/凭据/授权/同意/验证/签名/权益/用量/计费信息；**不破坏计费归属**，不得隐藏、伪造、转移或规避正常计费。真实账号 + 官方协议流程 + 可正常计费是边界；已出站结果不明的请求不重放。详见 [AGENT-PROVIDER-PROTOCOL-AUDIT](docs/AGENT-PROVIDER-PROTOCOL-AUDIT.md#实现边界)。
- 停用渠道 AStudio、TeleAgent、Loomy 在 `channel-specs.js` 为 `registered: false`、`card: false`；旧开关不得恢复注册，也不清除既有数据；源码仅供研究，宿主不得导入、客户端不拼接、发布包排除三套实现。`RETIRED_CHANNEL_IDS` 只用于明确要清数据的退役渠道（三者不进退役表）。
- Agent 渠道开关保留统一风险提示；不对外提供推理反代、签名服务或共享账号池 API。

## 常见改动流程

1. **新增 API Key 渠道**：按 [CHANNEL-ONBOARDING](docs/CHANNEL-ONBOARDING.md) 逐项完成 → `apikey-providers.js` 加规格（含可选 `consoleQuota`/`rateLimit`）→ `channel-specs.js` 加规格 → `src/client/providers/<id>.js` 一行 `apiKeyChannel(...)` → 登记 `providers/index.js`（新模块才登记 `clientModules`）→ 同步 README 支持清单、文档与测试。
2. **新增账号池渠道**：`channel-specs.js` 加规格（含 `packSlot`）→ `src/backend/providers/pack-registry.ts` 的 `MOUNTS` 加实现 → 写 `mount*` → 客户端 provider/registry 与测试 → `test/channel-onboarding.test.mjs`。
3. **修改客户端**：改 `src/client/` 后运行 `npm run build` 与 `npm test`，再 `node --check lib/client.js`；不要改 `lib/client.js` 源码，不要绕过 React 桩约束。
4. **裁剪/删除 vendor**：用 esbuild `metafile` 判定可达性；同步位置形参（`lib/pack-slots.js`）、`REF_PREFIX_TO_PROVIDER`、装配残留；必须运行 `npm run check:residue`。
5. **发布**：更新 `package.json` 版本（含 `package-lock.json`）与 `docs/changelog.md` → `npm test` + 检查/打包校验 → 推送 `main` 并等 CI 通过 → 推送匹配 `v<版本>` 的标签 → 核验 GitHub Release 资产与 npm registry。发布包范围以 `package.json.files` 为唯一来源（排除 `src/`、`test/`、停用渠道实现等）。详见 [publish.md](docs/publish.md)。

## 验证清单

- 全量：`npm test`（自动构建并跑 `check:generated` 与所有测试）。
- 静态：`npm run check:residue`、`npm run check:redistribution`、三份入口 `node --check`、`git diff --check`。
- 发布包：`npm pack --ignore-scripts --json > pack.json` → `node scripts/verify-pack.mjs pack.json` → `node scripts/check-packed-notices.mjs pack.json`。
- 涉及客户端/交互：相关 UI 测试 + 窄屏/亮暗色目视检查；涉及渠道：对应渠道测试与 `test/channel-onboarding.test.mjs`；涉及自动化：签到/账本/额度回归。

## 文档索引

| 文档 | 内容 |
|---|---|
| [DESIGN-STANDARDS.md](docs/DESIGN-STANDARDS.md) | 界面、交互、数据加载、文案、目录命名唯一规范 |
| [CHANNEL-ONBOARDING.md](docs/CHANNEL-ONBOARDING.md) | 新渠道接入强制清单与验收 |
| [CHANNEL-ARCHITECTURE.md](docs/CHANNEL-ARCHITECTURE.md) | 渠道架构、客户端能力位、接入契约 |
| [IMPLEMENTATION-NOTES.md](docs/IMPLEMENTATION-NOTES.md) | 从原 AGENTS.md 拆出的渠道实现细则、事故与回归索引 |
| [MANAGED-CHANNELS.md](docs/MANAGED-CHANNELS.md) | CodeArts / QwenWork / MiniMax Code / QuWork 契约 |
| [APIKEY-CHANNELS.md](docs/APIKEY-CHANNELS.md) | Agnes / 云知声 / 千帆 / 百炼规格与实测 |
| [WEB-CAPABILITIES.md](docs/WEB-CAPABILITIES.md) | 渠道网页搜索/抓取边界 |
| [DECISION-CAPABILITIES.md](docs/DECISION-CAPABILITIES.md) | SystemOne 结构化决策工具 |
| [IMAGE-CAPABILITIES.md](docs/IMAGE-CAPABILITIES.md) | 图像能力边界与 PNG 保真 |
| [CATALOG-AUDIT.md](docs/CATALOG-AUDIT.md)、[MODEL-CURATION.md](MODEL-CURATION.md) | 目录审计与兜底表口径 |
| [AGENT-PROVIDER-PROTOCOL-AUDIT.md](docs/AGENT-PROVIDER-PROTOCOL-AUDIT.md) | 实现边界与出站字段审查 |
| [publish.md](docs/publish.md)、[changelog.md](docs/changelog.md) | 发布流程与版本记录 |
