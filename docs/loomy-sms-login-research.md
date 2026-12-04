# Loomy 手机短信登录调研记录（2026-12-04）

> 目标：在手机 proot（无图形桌面、无本机 Chromium）上完成 Loomy 登录。
> 结论：**本机安装的 Loomy 2.0.0 源码表明，官方短信登录走 Workspace REST 与官方人机验证页，不是账号平面直连。** 插件已按该官方链路实现短信登录。

## 1. 为什么浏览器登录在手机上不可用

现有浏览器登录依赖本机 Chromium + CDP 收割 `loomy_web_session` Cookie；手机 proot 无图形桌面时不可用。短信登录不依赖 Chromium/CDP，设置页会把官方人机验证页交给手机浏览器打开，插件只轮询官方状态。

## 2. 未采用的账号平面方案

早期曾评估账号平面 REST 与固定客户端密钥，但本机官方 2.0.0 客户端不走这条链路。相关凭证、签名细节与替代登录步骤不再记录；插件不采用该方案，也不把它作为鉴权回退。

## 3. 已实现的官方接入形态

- Loomy 渠道新增 `sms` 登录入口，复用 `managed.login` 的两步载荷，不新增渠道专属 RPC。
- 第一步 `sms-challenges` 创建挑战，设置页展示官方 `sms-verification` 链接；用户完成人机验证后，插件轮询官方状态，`verified` 才请求 `sms-code`。
- 第二步提交 6 位验证码到 `auth/login`，从官网 `Set-Cookie` 取得 `loomy_web_session`，再经 `auth/me` 与 `auth/model-session` 建立现有 workspace 凭据。
- 挑战 ID 由宿主随机生成，`claimToken` / `pageToken` / 手机号只在登录内存中；公开投影只返回挑战 ID、到期时间、重发时间与掩码手机号。
- 人机验证链接只经 `managed.snapshot(localOnly: true)` 即时读取，不进入普通快照或浏览器缓存。
- 实现位于 `lib/managed-providers/loomy-sms.js` 与 `lib/managed-providers/loomy.js`，回归为 `test/loomy-sms.test.mjs` + `test/loomy-client.test.mjs`。

## 4. 网络边界

proot 下曾出现模型推理超时，但目录接口正常。登录、目录与推理的网络路径分开验证；推理超时不等于鉴权失效，也不能通过伪造客户端身份或绕过风控解决。

## 5. 本机官方 2.0.0 核验来源

- 安装目录：`C:\Program Files\Loomy`；`resources\loomy-release.json` 声明 `authProtocol: "workspace"`。
- `resources\app\src\adapters\auth\workspace-sms-verification.js`：挑战、验证页 URL 校验、状态轮询与取消。
- `resources\app\src\adapters\auth\auth-client.js` 与 `application\auth-service.js`：`sms-code` / `login` 两步与 60 秒重发口径。
- `resources\app\electron\auth-handlers.js`：`loomy_web_session` Cookie、`auth/me`、`auth/model-session` 与模型凭据缓存。
- `resources\app\src\adapters\points\points-client.js`：Workspace `points/daily-check-in`。
- `resources\app\src\adapters\models\model-proxy.js`、`core-fetch.js`、`official-provider-headers.js`：Core 身份头、会话标识与请求体透传。
