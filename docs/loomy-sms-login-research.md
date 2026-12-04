# Loomy 手机短信登录调研记录（2026-12-04）

> 目标：在手机 proot（无图形桌面、无本机 Chromium）上完成 Loomy 登录。
> 结论先行：**账号平面的短信验证码登录已用真实手机号端到端验证通过，能拿到 14 天
> session；该 session 可直接访问 2.0 模型网关（loomyad）的目录接口。模型推理
> （chat/completions）在本机网络下超时未通，留待电脑环境复核。** 本文只记录取证，
> 尚未把短信登录接进插件。

## 1. 为什么现有浏览器登录在手机上不可用

- 现有 `lib/managed-providers/loomy.js` 的浏览器登录走 `launchIsolatedBrowserCookieLogin`，
  依赖 spawn 本机 Chromium + CDP 收割 `loomy_web_session` Cookie；手机 proot 无图形桌面，
  `hasAutomaticBrowser()` 为 false，直接报「无图形桌面」。
- 官网 `https://loomy.xunfei.cn/api/auth/*`（`sms-challenges` / `sms-code` /
  `sms-verification`）是 **Next.js 服务端组件/Server Action 形态**：
  - 裸 POST（无 RSC 头）被路由层挡成 404 HTML（`x-powered-by: Next.js`）；
  - 带 `RSC: 1` 等头进入 handler 后返回 500（缺 Server Action 运行时上下文 / `Next-Action` 哈希）。
  - 这些 `Next-Action` 哈希随官网每次构建变化，硬编码不可维护，故**放弃网页内短信流程**。

## 2. 可行路径：账号平面（account.xfinfr.com）的稳定 REST 短信接口

官方安卓 APK（`loomy_android_prod_0.0.8.apk`）与社区插件
（`road-kid/opencode-loomy-auth`、`MYCF711/magpie-loomy-auth`）都显示，短信登录真正走
讯飞统一账号服务，是带 HMAC 签名的普通 REST，不依赖网页运行时：

- 账号基址：`https://account.xfinfr.com`
- 模型网关基址（2.0 插件现用）：`https://loomyad.xunfei.cn/api/v1`
- AppID：`GM3LOOMY`

### 2.1 签名密钥（两套，按客户端平面区分）

| 平面 | accessKeyId（16 位） | accessKeySecret（32 位） | 用途 |
|---|---|---|---|
| 桌面 Electron（2.0） | `2thryby66wxi53sk` | `zsak6eadrbawz683wf5r3m2snrwj868r` | account.xfinfr.com 短信接口，**实测可用** |
| 安卓 App | `2e2n2d83rb8kefk3` | `2e2n2d83rb8kefk346f32si66kp4h7rc` | 实测签 account 接口返回 401 `HMAC signature cannot be verified`，疑似仅用于安卓其它平面，**勿用于此链路** |

> 注：桌面这套 key 与社区插件内置值一致；安卓 key 不能用于本地调用模型（产品约束），
> 故短信登录采用桌面 Electron 平面的密钥对。密钥来自官方客户端，属固定接入凭证而非每设备动态值。

### 2.2 签名算法（HMAC-SHA1，九行 string-to-sign）

与社区 `electron/xfyun/sign.js` 一致，已用真实请求验证通过：

```
stringToSign = 用 "\n" 拼接以下 9 行（末两行为空，故结尾有两个换行）：
  1. HTTP 方法大写（POST）
  2. 转义后的请求 path（前导 /、无尾 /，每段 RFC3986 编码且 !'()* 转 %XX）
  3. 空行（query 恒为空）
  4. body 的 base64(md5(utf8 JSON))
  5. Content-Type，恒为 "application/json"
  6. Date，RFC7231 UTC 字符串（new Date().toUTCString()）
  7. Nonce，随机 UUID（带连字符）
  8. 空行
  9. 空行
Authorization = "account {accessKeyId}:" + base64(HMAC_SHA1(accessKeySecret, stringToSign))
```

每个请求还带：`Date`、`Nonce`、`Content-MD5`（与第 4 行同值）、
`Content-Type: application/json`、`Accept: application/json`。

### 2.3 请求信封（base，字段顺序需保持）

```json
{
  "appid": "GM3LOOMY",
  "modelid": "Web",
  "version": "1.0.0",
  "devid": "web",
  "ua": "Loomy|Desktop|Electron|macOS",
  "traceid": "<32 位小写 hex，随机 16 字节>"
}
```

### 2.4 两步短信流程（真实手机号 158****4202 已验证）

第一步 发送验证码：

```
POST https://account.xfinfr.com/login/phone/sendMsgCode
body = { "base": {...信封}, "param": { "ccode": "86", "phone": "<11 位手机号>", "expire": 300 } }
成功响应（HTTP 200）：
{ "code": "000000", "desc": "成功", "data": { "msgid": "<32 位 hex>" } }
```

第二步 校验并换取 session（验证码 5 分钟有效，需带第一步的 msgid）：

```
POST https://account.xfinfr.com/login/phone/checkCode
body = { "base": {...信封},
         "param": { "ccode": "86", "phone": "<手机号>", "mcode": "<6 位短信码>",
                    "msgid": "<上一步 msgid>", "expire": 1209600 } }
成功响应（HTTP 200，code=000000）data 内含：
  session   —— 14 天（1209600 秒）会话 token，模型网关 Bearer 凭证
  userid、nickname、phone、ccode、headpic 等账户资料
业务失败码在顶层 code/desc；成功码恒为 "000000"。
```

实测 checkCode 成功返回示例（已脱敏）：
`data.session` 为 32 位 hex，`nickname` 为账户昵称，`isnew` 标识是否新用户。

## 3. session 与 2.0 插件凭证的关系（关键）

- 短信 `session` 是**账号/模型网关平面 token**，不是 `loomy_web_session` Cookie，
  不能拿去调 `loomy.xunfei.cn/api/workspace/*`（实测返回 401 UNAUTHENTICATED）。
- 但 2.0 插件的模型网关就是 `https://loomyad.xunfei.cn/api/v1`，与社区 1.x 同一网关。
  该 session 用双头 `token: <session>` + `Authorization: Bearer <session>` 可访问：
  - `GET /api/v1/models`：HTTP 200，~0.3s 返回模型目录（已验证）。
  - `GET /api/v1/desktop/models`：HTTP 200，返回 2.0 桌面目录（已验证），字段含
    `reasoning_efforts`、`protocol`（openai_chat / anthropic_messages）、
    `context_length`、`max_output_tokens`。
- 现有插件推理头 `workspaceChatHeaders` 只依赖 `access_token`（Bearer），不读
  `website_session`，故短信 session 在推理层可直接复用；Cookie 仅用于官网平面
  （workspace 续期、官网额度 summary、网页签到）。

## 4. 待解决 / 待复核（电脑环境）

1. **模型推理超时**：本机 proot 网络下
   `POST https://loomyad.xunfei.cn/api/v1/chat/completions` 连接正常（HTTP/2 stream 已建立、
   鉴权头被接受），但 90s 内无任何响应（HTTP 000）；同机 `models` 接口秒回。
   需在电脑网络复核是网关对该来源/该模型的限制、代理（FlClash/tun0）问题，还是缺少
   某个 2.0 必带头（如 `X-Loomy-Kernel`、`traceparent`、`ChatId/MsgId/TurnId`、
   `X-Loomy-Request-Purpose`）。现有插件的 chat 请求是带齐这些头的，接入时应复用
   `workspaceChatHeaders` 而不是裸 Bearer。
2. **session 续期**：短信 session 有效期 14 天且无 refresh token，到期需重新走短信流程；
   不适用现有基于 Cookie 的 `renewalAuth`。接入时要把该凭证标记为不可静默续期
   （类似「需重新登录」），避免续期逻辑误调 workspace 接口报 401。
3. **额度与签到**：社区实现用 session 走 loomyad 的
   `/api/v2/points/records` 与 `/api/v1/points/first-login`；现有 2.0 插件的额度/签到走
   workspace Cookie 平面，短信模式下这两条需改为网关 token 形态并单独验证。
4. **凭证模型**：需新增 `auth_mode: 'sms'`（区别于现有 `'workspace'`），
   `sanitizeCredential` 允许无 `website_session`；传输层按 auth_mode 选择网关头集合。

## 5. 建议的接入形态（未实现）

- 在 Loomy 渠道新增第三种 authMethod（如 `'sms'`），实现设备码式的两步交互 RPC：
  发起（手机号 → sendMsgCode → 回传 msgid 与「等待验证码」状态）+ 提交
  （mcode + msgid → checkCode → session）。客户端需要手机号/验证码输入 UI，
  可参考 MiniMax 设备码登录的 pending 状态机与千问办公的轮询交互。
- 凭证只存 `access_token=session`、`userid`、`phone`、`nickname`、14 天 `expires_at`，
  `auth_mode='sms'`；推理、目录复用现有 loomyad 网关代码。
- 签名与信封逻辑独立成 `loomy-sms.js`，密钥集中常量并允许环境变量覆盖，便于风控轮换。

## 参考来源

- 官方安卓包：`/sdcard/Download/loomy_android_prod_0.0.8.apk`（账号端点与 appId 取证）
- 社区实现：`github.com/road-kid/opencode-loomy-auth`、`MYCF711/magpie-loomy-auth`
  （签名算法、信封、两步短信序列）
- 现有插件：`lib/managed-providers/loomy.js`（2.0 网关、推理头、目录解析）
