# TeleAgent 登录链路与续期根因

2026-12-12 实测与静态取证。本文补齐 [交接文档](TELEAGENT-HANDOFF.md) 里标为「未查明」的两项：
网页登录的完整流程，以及 `token-refresh` 返回 `40115 session not found` 的原因。

## 一、凭据与设备标识的实际位置

**交接文档此前记错了根目录**：实际在 `%USERPROFILE%\.local\share\TeleAgent`，
不是 `%LOCALAPPDATA%\.local\share\TeleAgent`（后者不存在）。

| 文件 | 内容 |
| --- | --- |
| `app-auth/device-meta.json` | `installId`（36 字符 UUID）、`deviceId`（12 字符） |
| `desktop-device-id.json` | 另一个 `deviceId`（36 字符 UUID），与上者不同用途 |
| `Local State` | `os_crypt.encrypted_key`（base64，解码后以 `DPAPI` 五字节开头） |
| `users/v1_public_<accountId>/app-auth/token.json` | `encryptedToken` / `encryptedMeta` / `scheme` |
| `users/v1_public_<accountId>/model-catalog.json` | `state.catalog`：云端目录的本地缓存 |
| `users/v1_public_<accountId>/preset-context.json` | `state.contextLength`（实测 1000000） |
| `Network/Cookies` | Electron Cookie 库（网页登录会话在此） |

签名用的 `installId` / `deviceId` 取 `app-auth/device-meta.json` 那一对。

解密链与 CodeArts 同构，可直接复用 [codearts.js](../lib/managed-providers/codearts.js) 的
`dpapiUnprotectBase64` 口径：`Local State` 的 key 去掉 `DPAPI` 前缀 → DPAPI 当前用户解密得
32 字节 AES key → `encryptedToken` base64 解码后按 `v10`(3) + iv(12) + 密文 + tag(16)
做 AES-256-GCM。

## 二、网页登录是 Cookie 会话，不是 deeplink 回调

先前把 `teleai-cowork://` 当成登录回调是错的。证据：

- 注册表 `HKCU\Software\Classes\teleai-cowork` 确实注册了该协议，命令为
  `"C:\Program Files\TeleAgent\TeleAgent.exe" "%1"`；
- 但网页侧 `teleai-cowork://open` 只出现在**产品页的「打开客户端」按钮**里
  （点击后尝试调起客户端，失败则打开产品页），与登录无关。

真正的登录会话是网页 Cookie。meter 前端 bundle 里的关键常量与函数：

```js
B4  = 'operationToken'            // Cookie 名
j1  = 'user_token'                // localStorage 备用键
// 取会话凭据的优先序：Cookie operationToken → localStorage user_token → URL ?token=
M1() = cookie('operationToken') || localStorage.getItem('user_token') || query('token') || ''
```

登录相关端点（均为网页侧调用）：

| 端点 | 方法 | 说明 |
| --- | --- | --- |
| `/superCowork/sapi/api/v1/auth/session-code` | GET | 取 code，带 `x-Nonce` 与 `x-Timestamp`（Unix 秒） |
| `/superCowork/sapi/api/v1/auth/session?code=<code>` | GET | 用 code 换 `{ operationToken }` |
| `/meter/cowork/user_info` | GET | 用户信息 |
| `/meter/cowork/oper_token/match` | POST | body `{ operationToken }`，匹配用户 |
| `/superCowork/sapi/cowork/logout_auth` | POST | body `{ redirectUri }` |

登录页与回跳：

```text
https://agent.teleai.com.cn/meter/teleagent-login/login?redirect_url=<双重 encodeURIComponent>
/meter/teleagent-login/middle?code=<code>&redirect_url=<...>
/meter/teleagent-login/403?reason=<...>
```

拿到 `operationToken` 后写 Cookie：`expires: 3`（天）、`path: '/'`、`sameSite: 'None'`、`secure: true`。
**网页会话 3 天，agent 域 token 约 7 天**，两者寿命不同。

登出清除 `operationToken` Cookie 与 `user_token` / `user_id` / `user_name`。

## 三、40115 的根因：续期缺 operToken

主进程字节码的 auth 常量区（`main.jsc` 偏移约 2170000–2215000）含这些字符串：

```text
appAuth:hasPlatformLoginCookie
appAuth:renewToken
appAuth:commitRefreshedToken
appAuth:bootstrapTokenSync / adoptBootstrapToken
operToken
Invalid platform URL
Failed to resolve the cookie session for clearing the platform cookie
token-refresh succeeded ttl=<n> operTokenSeeded=<bool>
token-refresh response is missing a valid accessToken/expiresIn
SESSION_NOT_FOUND / session_not_found
SESSION_ABSOLUTE_EXPIRED / TOKEN_EXPIRED / SIGNATURE_INVALID
X-App-Version / X-OS-Type / X-SuperAgent-Device-Id
X-Device-OS / X-Device-OS-Version
```

`operToken` 与平台 Cookie 读取（`fromPartition` / `cookies` / `hasPlatformLoginCookie`）同区，
且成功日志带 `operTokenSeeded=`。结论：**`token-refresh` 是「用网页会话 Cookie 换 agent 域
accessToken」**，请求需携带 `operationToken`。此前只带 `X-Token` 去调，服务端找不到会话，
故回 `40115 session not found`——不是 token 过期，也不是缺那几个 `X-` 头。

成功回执含 `accessToken` / `expiresIn` / `absoluteExpiresAt`。

**已实测确认（2026-12-12，真实登录一次）**：`operationToken` 走 **`Cookie` 头**。

```text
POST https://agent.teleai.com.cn/superCowork/sapi/cowork/auth/token-refresh
Cookie: operationToken=<网页会话值>
X-App-Version: 3.2.0
X-OS-Type: windows | macos | linux
X-SuperAgent-Install-Id: <installId>
X-SuperAgent-Device-Id: <deviceId>        # 可空
Content-Type: application/json
body: {}

→ 200 {"code":0,"message":"ok","data":{"accessToken":"<tenant>:<JWT>","expiresIn":604799}}
```

`expiresIn` 是**秒**（604799 ≈ 7 天）。这条同时确证了 40115 的根因就是缺这份会话 Cookie。

登录后站点在 `.teleai.com.cn` 下发两份 Cookie：`operationToken`（实测 664 字符）与
`operToken`（376 字符）。换 token 用前者。

**换 token 不轮换旧票**：换取新 accessToken 后，本机原有 token 查额度仍 HTTP 200。
因此网页登录不会打断官方客户端，本机导入也继续可用。

**`session-code` 不是客户端发起登录的入口**：匿名调
`GET /superCowork/sapi/api/v1/auth/session-code` 实测回 `401` / `40112`，它需要既有网页会话，
属网页→客户端的交接路径。插件发起登录只走「打开登录页 → 收割 Cookie → 换 token」。

## 三之二、续期可长期自持（2026-12-12 实测）

同一份会话连做两次续期，都成功：

| 观察项 | 结果 |
| --- | --- |
| 会话 Cookie 实际有效期 | **29.00 天**（不是前端代码里写的 3 天） |
| 续期回执 set-cookie | **5 条**：`acw_tc` + 3 条 `operationToken` + `operToken` |
| 回执 body 字段 | 只有 `code` / `message` / `data{accessToken, expiresIn}` |
| 用回执里的**新** `operationToken` 再续一次 | HTTP 200，同样拿到 accessToken |

所以续期是**滚动**的：每次续期都下发新会话，把新会话存回凭据即可长期自持，
不存在「三天后必须重新登录」的问题。前端 `expires:3` 只是某条路径的写法，
服务端实际下发的会话寿命是 29 天。

插件实现（`teleagent.js` 的 `freshCredential`）：

- token 剩不到 **24 小时**时用凭据里的会话续一次；
- 从回执 set-cookie 取新的 `operationToken`（`rolledSession`，读 `Max-Age` 或 `Expires`），
  连同新 token 一起存回；回执没带新会话时保留原会话，不伪造；
- 按账号**单飞**：并发的目录、额度与推理共享同一次续期；
- 身份从**新 token** 重新解析并与原凭据比对，不一致就拒绝覆盖（防串号）；
- 没有会话的凭据（本机导入 / 粘贴）不续期：token 还有效就照用，过期则提示重新登录。

**一个真实缺陷（本次用例抓到）**：最初用 `{...cred, ...got}` 构造续期后的凭据，
而 `sanitizeTeleAgentCredential` 里 `raw.userId` 优先于 JWT payload——旧身份会盖住新 token 的身份，
使「换账号的回执」被判为同一账号。现在只传 token/installId/deviceId/到期/会话，身份一律从新 token 解。

## 四、对接入的影响

网页登录可在插件内完整实现，且跨平台、不依赖官方客户端已安装：

1. 取 `session-code`；
2. 用隔离浏览器打开登录页（项目已有 `launchIsolatedBrowserCookieLogin` 的 CDP 收割能力）；
3. 收割 `operationToken` Cookie；
4. 用它换 agent 域 accessToken（形态待实测，见上）。

本机导入是另一条独立入口：官方客户端已登录时直接读 `token.json` 与 `device-meta.json`，
无需再登录。两条入口产出同一份凭据。

`installId` 参与签名消息，且字节码有 `Install generation changed, forcing re-login`
——代次变化会强制重登，说明服务端对安装代次有绑定。因此优先用本机真实 `installId`，
不自行编造。

## 五、目录实测（本机缓存，云端同形）

`state.catalog` = `{ schemaVersion, version, lang, groups }`，`groups[].category` 区分组别
（**不是 `kind`**）。`presetContextLength` 覆盖 preset 组的上下文。

| 组 | id | 显示名 | context | output | 倍率 | 图片 |
| --- | --- | --- | --- | --- | --- | --- |
| preset | `chat-pro` | 智能 | 400000 | 65536 | 0.6 | 否 |
| preset | `chat-flagship` | 旗舰 | 400000 | 65536 | 1.0 | 否 |
| preset | `chat-flash` | 极速 | 400000 | 65536 | 0.2 | 否 |
| frontier | `xing4.1-preview` | Xing4.1-Preview | 1024000 | 128000 | 限时免费 | 否 |
| frontier | `qwen4-max` | Qwen4-Max | 200000 | 65536 | 2.1 | 是 |
| frontier | `kimi-k3.1-pro-a` | Kimi K3.1 Pro | 200000 | 65536 | 4.3 | 是 |

`xing4.1-preview` 另有 `limits.input = 896000`。`chat-pro` 带 `isDefault: true`。
`capabilities.input` 是 `{text,audio,image,video,pdf}` 布尔对象。

网页侧另有首登与月度赠分任务（`first_login` / `monthly_basic`，各 3000 积分），
领取入口尚未核实，暂不接入签到。

## 六、端到端实测（2026-12-12，经插件传输层）

用 `teleagent-local.js` 读本机凭据 → `teleagent-transport.js` 签名出站 → SSE 规范化，
对 `chat-flash` 发一次最小请求（`只回复两个字：收到`）：

| 项 | 结果 |
| --- | --- |
| HTTP | 200，`text/event-stream; charset=utf-8` |
| 帧数 | 81，末帧 `data: [DONE]` |
| 正文 | `收到` |
| usage | prompt 17 / completion 80（其中 reasoning 78）/ total 97 |

服务端计量随之扣减（请求后约 12 秒读取）：

| | 积分福利社 | 订阅套餐 | 总计 |
| --- | --- | --- | --- |
| 前 | 5228.54 | 6000.00 | 11228.54 |
| 后 | 5228.52 | 6000.00 | 11228.52 |

扣 **0.02 积分**，出自活动积分池，订阅额度未动。这验证了「插件只对齐出站形态、
计费由服务端完成」这条口径：本地不做计费核实，也不重发已出站请求。

`chat-flash` 对这种极短提示仍产生 78 个思考 token，属上游行为，不是传输层问题。
