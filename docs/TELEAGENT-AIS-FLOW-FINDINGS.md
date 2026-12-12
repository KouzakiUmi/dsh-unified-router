# TeleAgent 3.2.0 交接复核与 AIS 任务流程

2026-12-12 · 接续[第六轮交接](TELEAGENT-SIGNATURE-ALGORITHM.md)与[边界复核](TELEAGENT-BOUNDARY-FINDINGS.md)

> **2026-12-12 后续复核**　交接方已取得独立推理、流式返回及活动积分扣减样本。下文记录当轮证据。当前结论与待验收项见[交接复核](AGENT-PROVIDER-PROTOCOL-AUDIT.md#teleagent-交接复核)。

**本轮补上的一段是 AIS 到本地任务后端的连接。** 安装包里的 AIS 程序有一条从会话发送、创建执行记录，到本地 HTTP 异步提交的完整实现路径。上一轮分别看到的会话 RPC 与本地 HTTP 可以出现在同一次任务的不同阶段。静态证据没有证明历史上每条请求都走这一实现，也没有证明云端已授权或已扣费。

## 对第六轮交接的复核

- 第一节将“计量开关缺省开启”写成“本条路径已确认服务端扣费”，证据不足。官方正常任务的按量计费说明和用户要求照常扣费都应保留，独立客户端的实际结算仍未验证。
- 第七节有多次拒绝记录，未见独立调用成功和同轮正式账单。相同业务码无法区分服务端内部失败分支，现有记录不足以判断哪一种解释更可能。
- 第八节涉及可直接构造真实云端认证请求的私有签名输入。此次未核验其算法、参数映射或请求体覆盖范围。保留为对方的静态推断，不能标为已通过云端验收。

## 本地任务流的新增证据

复核文件为 3.2.0 安装包中独立的 `ais/bin/ais.exe`，版本清单中的 AIS 版本为 `0.0.0-release-v3-2-0-20261204162232`，解包后文件 SHA-256 为 `16153441f3b9350800c3346aa119416860a62bc6f09659eb435333c02153e70d`。本轮对照了 Go 的接口方法表、实现类型、调用点及消息结构，未启动该程序。下表省略了公共包装层、条件分支和错误处理。

| 动作 | 核对到的路径 | 对插件的意义 |
| --- | --- | --- |
| 发送消息 | `sessionService.SendMessage` → `session.Actions.SendMessage` → `actions.sendMessage`。会话层包含命令校验、会话锁、重复提交检查以及为活跃任务补充指令的分支。 | 发送一次消息不一定产生一次新的独立执行。提交结果不明时应先核对任务状态。 |
| 开始执行 | 新执行路径调用 `execution.Service.Start`。对应的 `executiondefault.Store.Start` 经 `RuntimeProvider.ClientFor` 获取运行时客户端，调用 `runtime.Client.Prompt`。 | 模型请求与会话提交属于不同阶段。 |
| 交给后端 | `runtime.Client` 的实现表将 `Prompt` 对应到 `httpclient.Client.Prompt`。该方法组装提示内容，引用本地 `prompt_async` 操作并调用 HTTP 客户端。 | 异步受理成功只代表提交阶段完成。不能据此结束 DSH 的推理流。 |
| 订阅 | `sessionService.WatchSession` → `actions.WatchSession`，其中有时间线加载、快照组装和 `watchHub.Subscribe`。入口另有 `toProtoSessionUpdate`。 | 初始快照与增量共同描述会话。增量不是可直接追加的文字片段。 |
| 中止 | `sessionService.CancelExecution` → `actions.CancelExecution`，存在执行状态取消以及 `AbortRuntime` 分支。后者调用运行时客户端的 `Abort`。 | 停止监听不能代替用户取消任务。不能假定每次点击取消都已成功停止上游。 |

## 消息结构解决了哪些歧义

| 消息 | 字段核对 | 应用 |
| --- | --- | --- |
| `SendMessageResponse` | `SessionId / ExecutionId / UserMessageId / SnapshotVersion / Status / RunId` | 结构中没有最终回答正文。保留执行标识和用户消息标识，不以提交回执推断成功。 |
| `SessionUpdate` | `Payload / SnapshotVersion / ProjectionEpoch / BaseVersion` | 有版本基线。上一轮的离线验证显示，版本不符时订阅会报错。 |
| `SessionSnapshot` | 包含 `Messages / Execution / ActiveExecution / PendingInteractions / Phase` 等 | 可以分别表达内容、执行与待用户交互。某条消息出现不等于整轮结束。 |
| `Execution` | 包含 `Id / State / ProviderId / ModelId / FailureCode / FailureDetail / Retry` 等 | 诊断时按执行记录关联模型与失败状态。向用户展示前过滤原始失败详情。 |
| `CancelExecutionResponse` | `Execution / SnapshotVersion` | 取消有独立回执，结合后续快照核对终态。 |

### 项目验收建议

在纯模拟适配器中分别覆盖四种场景。提交已受理但随后失败、订阅断开但任务仍运行、同一快照重复投递、用户取消与正常结束同时到达。每个场景只向宿主发布一次最终状态，不能由于订阅重建重复发起模型调用。以上是待验收项，本轮没有实现或运行插件适配器。

本次没有读取账号文件、接触运行中进程、查找密钥或向本地服务及云端发送请求。AIS 内部接口的存在只说明官方客户端实现方式，不能据此判定第三方调用授权范围。
