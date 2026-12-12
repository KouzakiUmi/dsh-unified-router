# TeleAgent 接入：交接文档

2026-12-12 · 会话交接用。目标是把 TeleAgent 接成 DSH 的一个渠道。

## 一、用户目标与边界

**目标**：插件实现官方客户端同样的功能，只是把用户输入入口换成 DSH。用用户自己的账号、自己的积分。

**边界**（项目 `AGENTS.md`）：不伪造凭证、不绕过鉴权。用本机真实值对齐官方客户端形态不算伪造。用户本人 OAuth 登录、本人账号、正常扣费，在边界内。

**平台要求**：必须跨平台，因此**不走 AIS 的 npipe**（Windows 专有），走直连云端。

## 二、已完全打通

### 2.1 签名（实测通过）

```text
token      = AuthState.Token                 # 完整原文，保留 <tenant>: 前缀
installId  = AuthState.InstallID
deviceId   = AuthState.DeviceID              # 空则不写该头
appVersion = "3.2.0"                         # SUPER_AGENT_APP_VERSION，空则 "unknown"
ts         = str(int(time.time()))           # Unix 秒
nonce      = str(uuid.uuid4())
uri        = "/superCowork/sapi/api/v1/chat/completions"
bodyHash   = sha256(body).hex()

key = token.split(":")[1].split(".")[2]      # JWT 第 3 段

h1  = hmac_sha256_hex(key, "/".join([
        "superagent-auth-v1", token, installId, ts, nonce]))

sig = hmac_sha256_hex(h1,  "\n".join([
        "superagent-auth-v1", "POST", uri, ts, nonce, appVersion, bodyHash]))
```

**八个头**（少一个就是 40101）：

| 头 | 值 |
| --- | --- |
| `X-Token` | token 原文 |
| `X-SuperAgent-Timestamp` | Unix 秒 |
| `X-SuperAgent-Nonce` | uuid4 |
| `X-SuperAgent-Device-Id` | deviceId（可空） |
| `X-SuperAgent-Install-Id` | installId（**强制**） |
| `X-SuperAgent-Sign-Version` | `v1` |
| `X-SuperAgent-Signature` | hex 64 |
| `X-App-Version` | appVersion（**不带 X-SuperAgent- 前缀**） |

**两个关键坑**：
- 第二次 HMAC 的 key 是 **h1**，不是 JWT 段（链式）
- `X-App-Version` 是唯一不带 `X-SuperAgent-` 前缀的头

**`X-TeleAI-*` 那批头不参与验签**，它们在签名之后才写。

### 2.2 计费（实测确认）

服务端真实扣费。一次 `chat-pro` 中等推理（输出约 6KB）：

| | 积分福利社 | 订阅套餐 | 总计 |
| --- | --- | --- | --- |
| 前 | 5229.46 | 6000.00 | 11229.46 |
| 后 | 5228.67 | 6000.00 | 11228.67 |

消耗 **0.79 积分**，先扣活动积分池，订阅额度不动。

**计量延迟约 8 秒**，读完要等一下。

### 2.3 额度查询

```text
GET https://agent.teleai.com.cn/meter/super-agent/user/portal/companyStore/userCenter
Header: X-Token: <完整 token>          ← 不需要签名
```

返回 `plan_display_name` / `current_points_balance` / `activities[]`。

**三个易混端点**（都试过）：

- `/enterprise/console/points/summary` → 企业端点，个人账号报"暂无企业套餐"
- `/teleai-api/upms/user/points/summary` → 主站端点，不认 agent 域 token（`4001`）
- `/meter/super-agent/user/portal/companyStore/userCenter` → **个人额度在这里**

必须带前缀 `/meter/super-agent`，否则落到前端页面路由返回 HTML。

### 2.4 流式响应（实测通过）

标准 OpenAI SSE：

- `data: {json}` 每行一条，行间空行
- 结尾 `data: [DONE]`
- **无 `event:` 行**
- `usage` **每行都带累计值**（不是只在最后一行）
- `delta.content` 是正文，`delta.reasoning_content` 是思考
- `finish_reason` 出现在倒数第二条

字段：`id` / `model` / `created` / `object` / `choices` / `system_fingerprint` / `usage`。

`usage` 里有 `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` / `completion_tokens_details.reasoning_tokens`。

## 三、凭证获取

**位置**：`%USERPROFILE%\.local\share\TeleAgent\users\v1_public_<id>\app-auth\token.json`

> 2026-12-12 更正：根目录是用户主目录下的 `.local\share`，**不是** `%LOCALAPPDATA%`（后者不存在）。
> `installId` / `deviceId` 在同级的 `app-auth\device-meta.json`。
> 本文第四节的续期卡点已查明根因，见 [登录链路与续期根因](TELEAGENT-LOGIN-FLOW.md)。

**结构**：

```jsonc
{
  "version": 1,
  "encryptedToken": "<base64，904 字符>",
  "encrypted": true,
  "scheme": "<12 字符>",
  "encryptedMeta": "<base64，1056 字符>"
}
```

**解密链**：Electron safeStorage（DPAPI）→ AES-256-GCM（`v10` 前缀）→ JSON。

**`encryptedMeta` 内容**：`token` / `tokenIssuedAt` / `tokenExpiresAt` / `absoluteExpiresAt` / `generation`。

**没有 refresh_token**。token 是 HS256 JWT，payload 含 `exp` / `iat` / `nbf` / `jti` / `accountId` / `userId` / `tenant` 等，有效期约 **7 天**。

## 四、当前卡点：token 续期

**现象**：`POST /superCowork/sapi/cowork/auth/token-refresh` 返回 `{"code":40115,"message":"session not found"}`。

**已排除**：
- 不是 token 过期（实测还剩 6.8 天）
- 不是缺 `X-Timestamp` / `X-Nonce` / `X-SuperAgent-Device-Id` / `X-App-Version` / `X-OS-Type` 这些头（都带了）

**已知线索**：
- `main.jsc` 里有日志字符串「token-refresh delivered an unparsable absoluteExpiresAt; keeping the token」和「token-refresh delivered an absoluteExpiresAt in the past; not recording it」，说明成功时返回 `absoluteExpiresAt` 字段
- `main.jsc` 偏移 `0x21414a` 有头组 `X-App-Version` / `X-OS-Type` / `X-SuperAgent-Device-Id`
- `main.jsc` 偏移 `0x533aa1` 是内置种子区（`TELE-AGENT-AKID…` + `https://agent.teleai.com.cn/superCowork/sapi` + `/cowork/auth/token-refresh` + `/cowork/logout`）
- `renewal-schedule.json` 只有 `{"lastAttemptDay":"2026-12-12"}`

**未查明**：`40115 session not found` 是因为缺某个 session 标识，还是这个端点走的是另一套会话机制。

## 五、待完成

1. **token 续期**（卡点，见上）
2. **模型目录接入**（种子 + 云端双通道汇合）
3. **插件实现**（把上述能力封装成渠道）

## 六、二进制逆向的方法（复用）

**`ais.exe`**（37,628,096 字节，SHA-256 `16153441…e70d`）：
```
image_base = 0x140000000
.text vaddr=0x1000 rawptr=0x600 rawsize=0x1061e00
pclntab @ 0x15e6bc0（magic 0xFFFFFFF1）
+8 nfunc=40959  +32 funcnameOffset=0x48  +64 pclnOffset=0x6e56b0
VA = 0x140001000 + entryoff          ← 漏掉 0x1000 会错位一整轮
```

**`super-agent-code/bin/TeleAgent.exe`**（51,019,968 字节，SHA-256 `b87c02d9…646b`）：
```
image_base = 0x140000000
.text vaddr=0x1000 rawptr=0x600 rawsize=0x149c000
pclntab @ 0x1c1aec0
+8 nfunc=56670  +32 funcnameOffset=0x48  +64 pclnOffset=0x9042a0
```

**关键函数地址**：

| 地址 | 函数 |
| --- | --- |
| `0x140d9f3c0` | `(*SuperAgentTransport).RoundTrip` |
| `0x140d9df60` | `(*GatewaySigner).Sign` |
| `0x140f82920` | `ais` 的 `videogateway.signServiceRequest` |
| `0x140c24200` | `ais` 的 `prepareRequest`（本地 `x-sa-*` 签名） |

**两套签名体系别混**：本地 runtime 用 `x-sa-*` + `local-v1` + **base64** + 无 body 哈希；云端用 `X-SuperAgent-*` + `superagent-auth-v1` + **hex** + 含 body 哈希。

## 七、文档索引

- [直连云端签名](TELEAGENT-DIRECT-CONNECT.md) — 算法、八头、计费实测
- [架构总览](TELEAGENT-ARCHITECTURE-OVERVIEW.md) — 三份文档的合并索引
- [客户端架构](TELEAGENT-CLIENT-ARCHITECTURE.md) — asar 分析、`defaultProvider` 内置构造、凭据链路
- [AIS 架构](TELEAGENT-AIS-ARCHITECTURE.md) — 出站 HTTP 面、gRPC 服务面
- [AIS 兼容性](TELEAGENT-AIS-COMPATIBILITY.md) — 为什么没选 AIS 路线

## 八、工程现状

**已提交**（本地未推送）：
- `f9b8fd9` 直连签名
- `e3a9845` 架构文档
- `35c34da` 计费实测

**工作区有 Astra 的合规审计成果**（用户要求保留，未提交）：
- `lib/managed-providers/teleagent-billing.js`（含"计费未核实就暂停"的闸）
- `lib/managed-providers/qwenwork-policy.js`
- `test/teleagent-billing.test.mjs`
- `lib/channel-specs.js` 等 20 多个文件的改动

**注意**：`teleagent-billing.js` 里那个闸的理由是「计费未核实」，而现在计费已实测确认走服务端计量。是否放开需要用户决定。

**仓库是 PUBLIC**，提交前必须扫敏感模式。文档里的凭据已全部改为前缀加字符数的形式。

## 九、环境事实

- `%TEMP%\te-jsc\main.jsc` — 已从 asar 导出的主进程字节码（12MB）
- `%TEMP%\meter.js` — 从 `agent.teleai.com.cn` 抓的 meter 前端 bundle（5MB）
- 本地 `super-agent-code` 在 `127.0.0.1:4397`（端口动态，不是固定值）
- `.tmp-ais/` 有反汇编脚本（已 gitignore）

**测请求的节奏**：两次真实请求间隔至少 60 秒，否则触发 `40105`（疑似攻击）。
