# Unified Router 全面审查与模块化优化（2026-12-27）

> 基线：`cd2ff1d` / `0.10.20`。范围：宿主 RPC 与安全门禁、账号池与自管渠道、设置快照与自动化、客户端 UI/UX、图像/语音/视频、DSH Go 与 Subusage 额度、构建与发布。
>
> 方式：四条并行只读审查 + 主代理复核 + 独立工作树实施 + 主树整合回归。未访问真实上游或账号，未触发付费媒体，未安装或重启插件。

## 1. 结论

现有模块化骨架是健康的：渠道规格、RPC 白名单、wire/view 契约、快照中间层、API Key 工厂和客户端顺序拼接都已成立。本轮没有推翻这些结构，也没有重写 vendor；修复集中在**可复现的业务边界、计费安全、状态竞态、UI 反馈和重复判据**。

- 基线 `npm test`：2016 通过 / 0 失败。
- 最终 `npm test`：**2047 通过 / 0 失败**。
- 最终发布 dry-run：167 个文件，包含 `lib/login-url.js`、`lib/client.js`、`lib/backend.js`。
- `check:generated`、`check:residue`、`check:redistribution`、三份入口语法检查和 `git diff --check` 均通过。

## 2. 已修复：业务与安全

### 2.1 宿主与账号池

- `workbuddy.models` 的实时读取会续期并落盘凭据，此前未进入敏感读门禁；现在仅 `snapshot:true` 的缓存读免门禁，实时读在管理器前拒绝。
- WorkBuddy `raceAbort` 正常完成时不移除监听器，分钟采集会持续累积；现在成功、失败、取消都统一清理。
- Qoder 目录直连在池内有停用/不可用账号时仍可能回退旧默认凭据；现在池内有账号即禁止默认 ref，真正空池的单凭据模式保持兼容。
- API Key 响应正文原先先 `arrayBuffer()` 再检查上限；现在按 `cap + 1` 流式读取并取消，错误正文单独限制为 4 KiB。
- Raccoon 会话 turn 缓存从无界 Map 改为 512 条 LRU，读取刷新 recent，新会话淘汰最旧。
- WorkBuddy 重登乐观补丁原先 filter 后 append，会打乱账号顺序；现在按 id 原位替换，仅新账号追加。

### 2.2 媒体与计费边界

- 图片失败卡不再无条件显示“重试”；只有宿主明确返回 `retryable:true` 才显示，`outcome-unknown`、`download-failed` 等结果不明路径默认隐藏。
- 图片/音频完整产物收到后，取消不再阻止保存与绑定；音频 URL 产物也会继续取回，避免已计费结果被丢弃。
- 视频 `retryable` 已贯通任务账本、输出 schema、`presentationMeta` 与视图；只有 POST 前失败为 true。
- 视频 POST 前凭据解析、任务创建等确定性失败会收编为 `failed + retryable`，不再遗留 `submitting` 占槽或假报 `submission-unknown`。
- 同 `rootCallId` 的并发重入现在共享胜者执行，避免竞争者在胜者尚未拿到远程回执时把在途提交误判为结果不明；不同 prompt/model 的并发重入仍本地拒绝。
- ASR 删除共享层粗粒度 MIME 预过滤，FLAC/AAC/AMR/WebM 等交由 provider 的 `audioInputOf` 统一识别。
- 媒体文件路由同源判断改为完整 origin 比较，包含 protocol。
- 账号池汇总时间任一参与账号缺失有效时间时 `at=null`，完整时取最旧组件时间。
- 云知声宿主 ASR 超长转写临时全文文件在读回后清理，读取失败也走 finally。

### 2.3 签到与快照

- Raccoon 套餐刷新、Qoder 10:00 日界、TRAE/Qoder 只读核实、Raccoon 登录奖励适配器改为从渠道规格能力声明派生，共享工厂不再按渠道名写元数据。
- `publicCheckinStatus` 的 `resetHour` 也从规格读取，不再保留 `=== 10` 的渠道特判。

## 3. 已修复：UI/UX 与可访问性

- 账号池「全部领取」禁用时区分“没有启用账号”和“今日动作均已处理”，原因直接显示在按钮旁。
- 转接面板抽到 `src/client/kit/relay-panel.js`：保留既有 `eac-relay-frame` 类契约，补齐文字输入 `aria-label` 与画面说明，并用帧代次标记防止旧 `Image.onload` 覆盖新帧。
- 上下文与输出冲突不再只写 `title`，参数区显示可见原因。
- API Key 控制台长登录改为局部非阻塞锁，页头刷新与取消仍可用。
- MiniMax Code 删除教用户导航的说明，只保留“模型提供方默认关闭；签到与模型设置独立”的事实。
- WorkBuddy 卡片补 `totalAccounts` 与“启用 X / 总数 Y”口径。
- 全局设置读取中不再显示「重新读取」，仅失败态提供重试。
- 转接画布、控制台 iframe、额度警告与底部按钮的几何/颜色迁入 `styles.js` 和设计令牌。
- `ApiKeyCooldown` 抽到 `src/client/kit/cooldown.js`；provider 层只返回 `{kind:'cooldown', limit}`，新增静态门禁禁止 provider 直接调用 `h()`。
- 控制台粘贴表单改为能力驱动的通用文案，不再错误声称浏览器登录仅限桌面。
- context-only 模型默认摘要使用渠道默认思考档，当前覆盖只保留在“自定义”标签与编辑器选中态。

## 4. 已修复：模块化与工程治理

- 新增 `lib/login-url.js` 的 `parseLoginUrl()`，RPC、自管渠道、WorkBuddy、浏览器打开器和客户端共用同一套 HTTPS/回环/用户信息规则；调用方保留各自错误文案。
- Raccoon 统一模型判据统一调用 `unifiedModelsMode()`，开关名从规格 `catalogSwitch` 读取；旧快照缺少可用名单时的兼容行为与宿主一致。
- API Key 额度窗口 ID 与标签由 `lib/apikey-quota-projection.js` 单源导出，设置页与额度药丸共同消费。
- API Key / 自管客户端 provider 标题默认从 `channelSpec(id).title` 派生；API Key 适配器标题也从规格读取。
- 构建新增 `--check` 模式，在内存中生成并逐字比对 `lib/backend.js` / `lib/client.js`；`test:run` 先执行该检查，避免误测旧产物。已用人为漂移探针验证会失败。
- Release 工作流新增与 CI 相同的 `npm run check:residue`。
- 同步更新 `docs/architecture.md`、`docs/ARCHITECTURE-REVIEW.md`、`docs/CHANNEL-ARCHITECTURE.md`、`docs/development.md`、`docs/publish.md`。

## 5. 保留风险与后续建议

1. **媒体重启恢复尚未接线**：`listSubmitting/listRecoverable` 已实现，但宿主启动时没有自动恢复作业；重启后 pending/running/interrupted 仍需手动查询。后续应增加有界、只读、绝不重发 POST 的启动恢复。
2. **图像渠道规格仍耦在共享执行器**：Agnes/百炼/商汤的 URL 与协议仍在 `image-tools.js`；音视频已采用 `media-providers/*` 模式，图像可后续对齐。
3. **三套模型设置存储仍有重复**：`apikey-models.js`、`managed-models.js`、`workbuddy-models.js` 的原子写/队列/变更骨架相似，但模型语义不同；只宜抽公共存储骨架，不宜强行合并策略。
4. **懒装载生命周期仍有两套实现**：`web-host.js` 的 manager 装载/失效闭包可抽 `createLazyManager`，需覆盖并发单飞、失败重试、加载中 dispose 和 invalidate。
5. **vendor RPC 单文件仍较大**：拆分收益主要是可读性，且需要显式传递 deps 闭包；本轮不做高风险重排。
6. **转接登录完整键盘替代未实现**：当前手机方案依赖本机回环转接，规范又要求不显示普通链接/复制/检查入口；本轮补齐可访问名称与文字输入，但滑块和页面按钮仍依赖指针，需要单独设计可完成的键盘路径。

## 6. 验证边界

- 全量测试使用虚构账号、桩网络和临时目录，不访问真实上游。
- 未做真实浏览器登录、真实推理、付费媒体探针或跨进程崩溃压测。
- 当前 Client inspect 请求超时，未获得可用浏览器控制；亮/暗/窄屏几何、读屏、触屏热区和转接滑块手感仍需实机验收。
- 未安装、启用或重启插件，也未发布 npm；以上结论只针对当前工作树与离线回归。
