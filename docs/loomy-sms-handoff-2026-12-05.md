# Loomy 短信登录交接（2026-12-05 00:45）

## 当前状态（2026-12-05 05:45）

- 正式版 `0.9.14` 已完成源码修复与全量回归（1011/1011）；`0.9.14-local.6` 为本地测试包。助手未安装、未重启宿主，后续由用户手动处理。
- `local.3` 已由用户手动重启验证，路由检测入口可用。
- `local.4` 补齐账号行路由结论与实际模型（如 `spark-x2.6-low`），并把汇总改为「N 个账号已检测，X 个正常，Y 个异常」；已用安装包模块验证投影保留 `servedModel`。
- `local.5` 在「全局设置 → 自动化默认值」补上「自动避开有问题路由」开关，与 Loomy 渠道分区覆盖共用同一配置。
- 短信登录已修复：最终 `auth/login` 补回内存中的 `__Host-loomy_sms_owner`，用户实测登录成功。
- 路由检测已按 2.0 恢复：最小探测后读 `GET /api/workspace/points/by-turn?turnId=` 的 `modelName`；真实账号实测返回 `spark-x2.6-low`，已标记 `restricted`。
- 设置页恢复单账号/批量路由检测与「自动避开有问题路由」；结果写 `loomy-route-state.json`。
- 后续版本 `0.9.15` 新增 Loomy 限流换号；与前述短信登录实测分开，真实上游 429 仍待用户确认。全量验证见[审查报告](audit-2026-12-05.md)。未卸载插件；GitHub Release 与 npm 发布由 CI 执行。

## 重启后验收

1. 用户手动重启 DSH Go 宿主。
2. 进入 Unified Router → Loomy →「账号与额度」。
3. 每个已检测账号应显示路由标签；受限账号应显示「上游改路由或限制调用 · spark-x2.6-low」。
4. 检测汇总应显示「N 个账号已检测，X 个正常，Y 个异常」，不再出现「0 个已核实」。
5. 「全局设置 → 自动化默认值」应有「自动避开有问题路由」开关；Loomy「渠道」分区应有对应的跟随全局三选一。
6. 若标签或开关仍缺失，检查宿主是否仍运行旧 PID；不要由助手 kill 重启。

## 已修复现象（历史记录）

- 手机端 Loomy 短信登录已能打开官方人机验证页，并能正常收到短信验证码。
- 提交验证码后「验证失败」，尚未拿到官网 `loomy_web_session`。
- 发码阶段已通；失败点在第二步 `POST /api/workspace/auth/login` 或其后的 `auth/me` / `model-session`。

## 当时的运行/安装快照（0.9.14 发布前，非当前状态）

- 工作区：`/data/user/0/io.github.ccch1mneyyy.dsh_app/files/runtime/rootfs/root/workspace/dsh-unified-router`
- 手机当前安装：`0.9.14-local.4`（本地 tgz，不是 npm 线上版）
- 本地包：`/sdcard/Download/DSH-Go/dsh-unified-router-0.9.14-local.4.tgz`
- 当前宿主 PID：`17218`，仍为 local.4 安装前的进程；等待用户手动重启。
- npm 线上最新仍是 `0.9.13`
- Git 正式提交到 `6d5a73f`（v0.9.13）；当前工作区有未提交改动，见下。

## 已发布/已安装版本包含的修复

0.9.13（npm）：
- 短信挑战 owner Cookie 捕获与回传。
- `sms-code` 70 秒预算。
- 验证终态先于 `expiresAt` 校验。
- `SMS_SEND_UNCERTAIN` 语义与 60 秒手动冷却。
- 安全错误映射与公开前缀。

0.9.14-local.0（本地包，未发布）：
- 非阻塞短信等待不再锁整页。
- 「打开登录页 / 取消」按登录状态显示，不再依赖 `pending`。
- 发码阶段 stdout 脱敏摘要 `[loomy-sms]`。

## 工作区未提交改动（尚未安装）

`git status` 当前修改：
- `lib/managed-providers/loomy.js`
- `lib/managed-channel.js`
- `src/client/providers/managed.js`
- `lib/client.js`（构建产物）
- `test/loomy-client.test.mjs`
- `test/loomy-sms.test.mjs`
- `package.json`（版本 `0.9.14-local.0`）

新增内容：
1. 验证阶段诊断：`completeSmsLogin` 记录 `stage/httpStatus/businessCode/outcome/cookieIssued/meOk/modelSessionOk/totalElapsedMs`。
2. 文件日志：`${stateDir}/loomy-sms-diagnostics.log`，UTF-8 行式 JSON，只写白名单摘要，不写手机号、验证码、messageId、Cookie、token、URL、响应正文。
3. `auth/login` body 对齐官网通用 auth-client，补 `channel:''`、`visitedId:''`、`deviceId:''`。
4. `managed-channel` 给 `completeSmsLogin` 传 `logger`。

## 当前测试状态

- `npm test`：879 项，878 通过，1 失败。
- 唯一失败：`test/loomy-sms.test.mjs` 的「验证阶段诊断落盘」。
- 失败原因不是产品问题：测试正则 `/cookie|token/i` 误匹配了合法摘要字段名 `cookieIssued`。
- 下一步先把正则改为只匹配敏感**值**，例如 `/13800000000|message-secret|123456|cookie-secret|token-secret/i`，再跑全量。

## 关键协议证据

- 创建挑战响应会下发：
  `Set-Cookie: __Host-loomy_sms_owner=...; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Strict`
- 官网通用 auth-client 使用 `credentials:'same-origin'`，插件手动回传该 owner Cookie。
- `sms-code` 通用官网 body 是 `{phone, challengeId, claimToken}`；`pageToken` 只进验证页 hash，**不要**加进发码 body。
- `agreed:true` / `requestId` 属于另一套 desktop preview 流；**不要**给通用 Workspace 流伪造 `requestId`，也不要盲加 `agreed`。
- 官网 `sendSmsCode` 预算是 70 秒；网络中断/坏回执属于 `SMS_SEND_UNCERTAIN`，不能自动重放。
- 官网通用 `login` body 含 `phone/code/messageId/channel/visitedId/deviceId`，后三个可为空字符串。
- 官方源码取证日志：`/tmp/dsh-subprocess-1RZmBu/dsh-subprocess-12827-1-439443a550b6-stdout.log`（28–60 行有 helper/send/login 片段）。
- 官网 chunk：`/tmp/l-8841-98ecf3547cec8f89.js`。

## 历史操作记录（已过时，勿执行）

> 以下是 00:45 时的交接快照；其中版本、PID、测试数与重启步骤均已过时。禁止按这里的 `kill` 步骤操作，后续由用户手动重启。

1. 修正上述测试正则，运行 `npm test`，必须 879/879。
2. `npm version 0.9.14-local.1 --no-git-tag-version`
3. `npm pack --pack-destination /sdcard/Download/DSH-Go`
4. **不要卸载插件**。升级用：
   `dsh plugin --profile web add /sdcard/Download/DSH-Go/dsh-unified-router-0.9.14-local.1.tgz`
5. 重启宿主：找到 `dsh/lib/bin.js web` PID，`kill -TERM`，等待 dsh-go 自动拉起新进程。
6. 让用户重试短信登录。
7. 读取 `/root/.dsh/state/web/dsh-unified-router/loomy-sms-diagnostics.log` 最后一行，按 `stage/httpStatus/businessCode` 定位。
8. 未确认修复前**不要发布 npm**，不要卸载插件。

## 用户约束

- 禁止在本会话卸载插件。
- 修好之前不要发布。
- 使用本地构建安装测试。
- 不要粘贴 Cookie。
- 不输出/落盘任何 token、Cookie、验证码、手机号或上游响应正文。
- 用户反馈助手消息曾重复：已查上下文 seq 5775，同一段助手文本出现两次，但 bash 只执行一次；新会话注意观察是否复现。
