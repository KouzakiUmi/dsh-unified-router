# 非文本模型接入设计审查报告

> 审查日期：2026-12-15  
> 审查者：Astra（`kxyai/gpt-6.3-astra`，`high`）  
> 审查方式：只读对照设计稿、研究稿、仓库源码、测试与 DSH 0.3.0-rc.2 安装包契约。  
> 结论：**需修改后实施**。

主代理复核结果：P0 与 P1 均确认有效，已修订 [设计稿](NON-TEXT-MODEL-INTEGRATION-DESIGN.md)；P2 保留到账号池阶段。

## 1. 总体判断

设计方向正确：复用现有渠道与自动化开关、不新增 RPC、媒体工具按模态收敛、视频任务持久化、附件与 toolview 扩展，都符合插件现有结构。

但当前稿仍有 4 个阻断问题和若干首期缺口，直接实施会造成重复计费、换 Key 串号、全局开关失效或历史媒体不可播放。Astra 的问题已由主代理逐条复核，确认需要修订，不是误报。

## 2. P0：交付前必须改

### P0-1 提交幂等与任务找回不足

**位置**：设计 §7.6、§9。

**问题**：随机 UUID 排他创建只能防同名文件，不能证明同一次工具调用不会重复提交。取消或进程退出可能发生在 POST 已出站、远程 task id 尚未落盘之间，导致重复计费或任务丢失。

**复核**：确认。DSH `ToolRunContext` 已提供 `callId` / `rootCallId`，可直接作为调用级幂等身份；仓库 `lib/automation-journal.js` 已有“先预留、再提交、回执后转终态”的成熟模式。

**修订要求**：

- 提交前持久化 intent，键为 `provider + sessionId + rootCallId`。
- intent 分配本地 `mediaId`，状态先为 `submitting`。
- 支持幂等键的 provider 把该键写入请求头或请求体。
- 远程回执先落盘，再开始轮询。
- 已可能出站但结果不明时只查不重发；provider 不支持反查则保持 `submission-unknown`。
- `video_task_status` 省略 `task_id` 时列出当前会话最近任务，保证取消后仍可找回。

### P0-2 API Key 换 Key 后可能串账号恢复

**位置**：设计 §6.2–6.4、§9.2。

**问题**：媒体上下文使用固定 `'key'` 或 `spec.id`，无法区分同一渠道更换 API Key。恢复旧任务时可能用新 Key 查询旧身份任务。

**复核**：确认。`lib/apikey-channel.js` 已使用 `keyScope(key)` 作为目录与限流作用域，并在发送前复查 Key 未变化。

**修订要求**：

- API Key 媒体上下文 ID 使用非秘密稳定作用域，例如 `keyScope(key)`。
- 任务记录保存 `credentialScope`，不保存 Key 原文。
- 提交、轮询、恢复前重新解析上下文并比对作用域。
- 不匹配时返回 `auth-changed`，禁止静默换身份。
- 已保存附件的播放只验媒体绑定与会话权限，不依赖当前 Key。

### P0-3 全局关闭可被渠道开启覆盖

**位置**：设计 §5、§12.3。

**问题**：现有 `effective()` 是“渠道覆盖全局”，不是“全局 × 渠道”。渠道 `true` 能绕过全局 `false`，与设计中的双闸语义冲突；继承 `true` 还可能让仅保存 Key 的新渠道进入付费候选。

**复核**：确认。`lib/automation-settings.js:173–187` 明确返回渠道布尔覆盖。现有测试还断言 `imageGeneration` 是全局专属，provider patch 必须拒绝。

**修订要求**：

- P1 不动 `imageGeneration`，保持全局专属与现有测试。
- `audioTools` / `videoGeneration` 使用“全局硬闸 + 渠道显式许可”：
  - 全局关闭：所有渠道禁用。
  - 全局开启、渠道缺省：禁用。
  - 全局开启、渠道 `true`：启用。
  - 渠道 `false`：禁用。
- 旧 `toolsEnabled`、商汤 `enabled + Key`、云知声六工具语义不变。
- 配置读取失败或类型错误时付费媒体全关。

### P0-4 查询与播放缺少会话授权

**位置**：设计 §7.5、§10.2。

**问题**：请求中的 `sessionId` 与记录相等只证明参数匹配，不证明当前主体有权读取该会话。同源检查也不是会话归属检查。

**复核**：确认。当前 `connection` Fetch 回调只传 request，不能假定自动获得 peer；`Session` 接口也没有可直接用于路由的 principal 字段。

**修订要求**：

- `video_task_status` 从 `exec.agent.session` 取身份；缺席拒绝。
- 文件路由置于 Host 已鉴权通道内，并要求：
  - `sessionId` 匹配；
  - 不可猜 `mediaId`；
  - 每媒体随机 capability token，记录只存 hash；
  - token 通过 `presentationMeta` 交给客户端，不进入模型可见文本。
- 无法核验时拒绝，不降级为公开 URL。
- 明确跨会话、已删会话、fork 历史策略；P1 只允许原会话可见。

## 3. P1：首期必须补齐

### P1-1 状态机与并发

- 增加 `submitting`，区分 `submission-unknown`、轮询中断、下载中断、签名 URL 过期、远程任务过期。
- 有 `remoteTaskId` 的 pending 不得因为响应丢失变成 submission-unknown。
- 单任务合并的在途轮询 / 下载；版本校验防止迟到响应覆盖终态。
- `done` 不回退，`CANCELED` 是远程终态，`UNKNOWN` 继续有界查询。
- 签名 URL 过期只重新查询原任务。
- 前台预算必须小于宿主工具超时；取消只停止本地等待。
- 50 条保留上限只淘汰可清理终态；活跃任务满额时拒绝新建。

### P1-2 持久播放绑定与音频

- 音频没有远程 task id，不能复用仅按 taskId 播放的路由。
- 将临时任务记录与持久媒体绑定分离：
  - `media-bindings/<mediaId>.json`：附件、MIME、sessionId、token hash。
  - `media-tasks/...`：视频轮询生命周期。
- 音频直接创建 done 绑定；视频完成后创建绑定。
- 清理视频任务不删除媒体绑定，历史卡片仍可播放。
- 云知声旧工具复用同一次合成产物，不重新调用、不破坏旧字段。

### P1-3 响应协议与下载安全

- `parse(json)` 无法覆盖 Step TTS 二进制、Step ASR SSE、百炼 TTS URL JSON。
- Provider 规格改为声明响应类型，并由 `parseResponse(response, context)` 处理有界 JSON、二进制或 SSE。
- 音频增加下载白名单与字节上限。
- 签名下载统一无凭据、精确 host、禁止重定向。
- 第一方鉴权文件接口与外部 URL 下载分离，删除 `video.download.headers(url, context)` 这类可带入凭据的入口。
- 输入互斥、总字节、模式兼容在本地校验。
- 移除 `promptPreview`；错误码与 usage 逐项白名单投影，`wireJson` 不是脱敏器。

### P1-4 管理器接口与目录分流

- 懒包装器不自动转发新方法；媒体能力应在 manager 创建时注入实例级注册 / 释放回调。
- 现有聊天目录已过滤媒体行，必须在原始响应阶段同时交聊天解析器与媒体解析器。
- 媒体解析失败不得拖累聊天目录，也不得重复拉取。
- 区分空目录、失败、缓存回落；显式模型不存在时直接报错，不静默降级。
- 多个付费候选按规格顺序确定，不能按懒加载时序选择。
- `apikey-new-channel` 增加媒体调用链断言。

### P1-5 共用模式与有效能力

- 静态 `caps.media` 不能证明共用后端实际挂载了媒体 provider。
- P1 不声明任何 pack 媒体位。
- P2 开放 TRAE 时，在 `automation.status` 增加按模态的有效 provider 名单，贯通公开投影、写后同步、恢复与客户端收编。
- 因此“P1 不改 `settings-providers`”只能作为阶段结论，不能写成永久承诺。

### P1-6 工具卡与生命周期

- 图片卡的 `session.prompt` 是自然语言续跑，`session.cancel` 是取消整个会话，不等同单任务查询或单工具取消。
- P1 卡片只提供“复制任务号 / 复制查询指令”，不自动发送创建提示。
- TTS 与 ASR 分别可选注入，处理服务缺席、Key 更新、热重载与异步注销。
- 配置先持久化，语音 provider 刷新失败不得把已保存设置报成失败。
- 工具重名只让对应媒体能力失败，不拖垮整个路由或接管其它插件卡片。

### P1-7 客户端与构建测试

- 现有 `web-client` 断言五个图片键共用一个组件；新增媒体键必须拆分为旧键与新键分别断言，并检查总集、重复、历史无 meta、无 sessions、三态无顶层 Hook。
- 媒体根类加入变量作用域、亮暗与 reduced-motion 列表。
- `lib/backend.js` 与 `lib/client.js` 都重新生成并提交；禁止手改。
- 补齐取消恢复、换 Key、并发 late result、失效 URL 重查、历史播放、共用模式、脱敏与 Host 快照游标测试。
- `client-channel-agnostic` 不能证明 Host 执行器无渠道分支，需增加宿主侧断言。

## 4. P2：账号池阶段

### P2-1 TRAE 多步取图

现有图像注册表与执行器固定 Key、Bearer、单 POST、统一解析，无法直接支持 TRAE 的 `tool_text_to_image` + `get_resource_url`。P2 需要新增内部图像执行钩子，保持公开 `image_generate` 契约不变，并不改 vendor 位置参数。

### P2-2 WorkBuddy transport 重放

WorkBuddy 现有 transport 底层有 401 自动重发，推理层有 429 换号。媒体创建必须使用固定账号、禁重放的独立发送路径，并在原始 `/v3/config` 上分流媒体目录；否则升级为该阶段 P0。

## 5. 修订后的实施顺序

1. **先修 P0**：intent 幂等、凭据作用域、全局硬闸、会话与媒体授权。
2. **P1 API Key 媒体**：百炼、Agnes 文生视频、Step 音频、云知声附件化。
3. **P1 运行时补齐**：媒体绑定、状态机、流式响应、下载安全、工具卡与测试。
4. **P2 账号池**：WorkBuddy、TRAE；先完成图像执行钩子与禁重放 transport。
5. **P3/P4**：天翼、MiniMax、Google。

## 6. 未核实项

- 实时客户端 Slots 查询超时，客户端结论来自安装源码，未做 GUI 实测。
- 各 provider 的当前账号权益、真实计费与幂等键支持未做付费探针。
- Host 会话主体可见性没有直接 API，本修订采用 capability token + Host 鉴权 + sessionId 绑定。
- 共用模式有效 provider 名单尚未实现，P1 不开放 pack 媒体。

## 7. 审查声明

Astra 与主代理均未写代码、未改 profile、未调用付费接口、未运行会写构建产物的测试。本报告中的问题是设计风险，不是已发生事故。
