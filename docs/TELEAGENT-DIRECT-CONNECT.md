# TeleAgent 直连云端：签名实现与实测验证

2026-12-12 · 已打通 · 接续 [算法骨架](TELEAGENT-SIGNATURE-ALGORITHM.md)

## 结论

直连云端的签名**已实测通过**，服务器返回正常 chat completion：

```
POST /superCowork/sapi/api/v1/chat/completions
→ 200 {"choices":[{"index":0,"message":{"role":"assistant","content":"1 + 1","reasoning_content":"..."},"finish_reason":"length"}]}
```

此前所有 40101 失败的原因是**漏了两个请求头**：`X-SuperAgent-Install-Id` 和 `X-App-Version`。后者尤其容易漏——它是整套头里**唯一不带 `X-SuperAgent-` 前缀**的。

## 完整算法

```text
token      = AuthState.Token                 # 完整原文，保留 <tenant>: 前缀
installId  = AuthState.InstallID
deviceId   = AuthState.DeviceID              # 为空则不写该头
appVersion = SUPER_AGENT_APP_VERSION         # 为空则字面量 "unknown"
ts         = decimal(time.Now().Unix())      # 秒
nonce      = UUID 字符串（36 字符带横线）
uri        = req.URL.RequestURI()            # 含 query（如有）
bodyHash   = hex(SHA256(请求体原始字节))

key = strings.Split(token, ".", 3)[2]        # JWT 第 3 段

h1  = hex(HMAC-SHA256(key, join([
        "superagent-auth-v1", token, installId, ts, nonce
      ], "/")))

sig = hex(HMAC-SHA256(h1, join([
        "superagent-auth-v1", strings.ToUpper(method), uri, ts, nonce, appVersion, bodyHash
      ], "\n")))
```

两个要点：

- **第二次 HMAC 的 key 是第一轮的结果 `h1`**，不是 JWT 段。这是链式结构。
- 两轮分隔符不同：第一轮 `/`，第二轮 `\n`。

## 八个请求头

| 头名 | 值 | 说明 |
| --- | --- | --- |
| `X-Token` | token 原文 | 保留 `<tenant>:` 前缀，代码不切 |
| `X-SuperAgent-Timestamp` | Unix 秒 | 必须秒级，毫秒/微秒/纳秒会被判 40103 |
| `X-SuperAgent-Nonce` | UUID | 防重放 |
| `X-SuperAgent-Device-Id` | deviceId | 为空则跳过 |
| `X-SuperAgent-Install-Id` | installId | **强制**，为空则官方客户端不生成签名 |
| `X-SuperAgent-Sign-Version` | `v1` | 注意不是 `superagent-auth-v1`（那是 message 前缀） |
| `X-SuperAgent-Signature` | hex 64 字符 | 不是 base64 |
| `X-App-Version` | appVersion | **不带 `X-SuperAgent-` 前缀** |

`X-SuperAgent-Install-Id` 为空时，官方 `GatewaySigner.Sign` 在入口 `0x140d9dfbb` 检查 `AuthState+0x28`（InstallID.len），为 0 直接返回 nil map——即**根本不发请求**。

## 不参与验签的头

`RoundTrip` 在签名完成**之后**才写这些：

- `X-TeleAI-Run-Unit-Type` / `X-TeleAI-Run-Unit-ID`（`rununit.ApplyHeaders`）
- `X-Session-ID` / `X-Message-ID` / `X-TeleAI-Client-Type`（`requestmeta.ApplyHeaders`）
- `X-TeleAI-Upstream-Request-ID` / `X-Request-ID`

`parts1`/`parts2` 是固定数组，不含 header map，所以复刻时**不需要**这些头。

## 两套实现的差异

`super-agent-code` 与 `ais.exe` 的签名主体**一致**，差异只有三处：

1. `super-agent-code` 显式 `strings.ToUpper(method)`；`ais` 直接用 `req.Method`。方法本来大写则无差异
2. `super-agent-code` 额外写 `X-SuperAgent-Install-Id` 与 `X-App-Version`；`ais` 不写
3. `appVersion` 来源不同：
   - `super-agent-code`：`SUPER_AGENT_APP_VERSION`，空则字面量 `"unknown"`（`.rdata 0x14199d62a`）
   - `ais`：`AIS_PLATFORM_APP_VERSION`，空则 `AIS_SKILL_HUB_APP_VERSION`，**两者都空时没有第三层 fallback，保持空串**

## 关键地址（供复核）

`super-agent-code/bin/TeleAgent.exe`（51,019,968 字节，SHA-256 `b87c02d96d0c3f3b2b9cceec13ba8aff7c085377c07450ab23ac592595ce646b`）：

| 地址 | 内容 |
| --- | --- |
| `0x140d9f3c0` | `(*SuperAgentTransport).RoundTrip` |
| `0x140d9df60` | `(*GatewaySigner).Sign` |
| `0x140d85500` | `tool.CurrentAuthState` |
| `0x140da0260` | `jwtThirdSegment` |
| `0x140da02e0` | `sha256Hex` |
| `0x140da03e0` | `hmacHex` |
| `0x140d9e24b` / `0x140d9e2c2` | `X-Token` 的 LEA / mapassign |
| `0x140d9e308` / `0x140d9e388` | `X-SuperAgent-Timestamp` |
| `0x140d9e3cc` / `0x140d9e44c` | `X-SuperAgent-Nonce` |
| `0x140d9e4bc` / `0x140d9e539` | `X-SuperAgent-Device-Id` |
| `0x140d9e5a4` / `0x140d9e623` | `X-SuperAgent-Install-Id` |
| `0x140d9e668` / `0x140d9e6c8` | `X-SuperAgent-Sign-Version` |
| `0x140d9e70c` / `0x140d9e783` | `X-SuperAgent-Signature` |
| `0x140d9e7c8` / `0x140d9e848` | `X-App-Version` |

`tool.AuthState` 类型描述符 `0x1417d4340`：`Token +0x0`、`DeviceID +0x10`、`InstallID +0x20`。

## 错误码参考

| 码 | 触发条件（实测） |
| --- | --- |
| `40101`（security headers） | 缺 `X-SuperAgent-Timestamp` 等基础头 |
| `40103` | 时间戳非秒级（毫秒/微秒/纳秒都触发），提示"请检查系统时间" |
| `40104` | `Sign-Version` 值不在白名单（如填 `local-v1`、`superagent-auth-v1`） |
| `40105` | "疑似攻击请求"——高频失败后触发，需降频 |
| `40108` | `X-Token` 位置用错（如用 `Authorization: Bearer`） |

`40101` 的 `missing super agent signature headers` 与服务端验签失败共用同一错误，无法从响应区分。两个客户端二进制里都**没有**这个字符串，属服务端逻辑。

## 测试节奏

两次真实请求之间至少间隔 60 秒。连续高频失败会触发 `40105`（疑似攻击），届时需等待冷却。

## 计费实测（2026-12-12）

直连请求**确实由服务端扣减积分**，不是客户端上报模式。

### 额度查询接口

```text
GET https://agent.teleai.com.cn/meter/super-agent/user/portal/companyStore/userCenter
Header: X-Token: <完整 token>
```

**只需 token，不需要 `x-sa-*` 也不需要 `X-SuperAgent-*` 签名。**

返回：

```jsonc
{
  "code": 200,
  "data": {
    "plan_display_name": "个人标准版",
    "current_points_balance": "11229.46",
    "max_concurrent_tasks": 7,
    "activities": [
      { "name": "积分福利社", "remaining_activity_points": "5229.46", "total_activity_points": 6300, "usage_percent": "83.01%" },
      { "name": "订阅套餐",   "remaining_activity_points": "6000.00", "total_activity_points": 6000, "usage_percent": "100.00%" }
    ]
  }
}
```

`current_points_balance` 等于各 activity 的 `remaining_activity_points` 之和。

**路径分工要注意**：
- `/enterprise/console/points/summary` 是**企业**端点，个人账号返回 `{"businessCode":10001,"message":"暂无企业套餐"}`
- `/teleai-api/upms/user/points/summary` 是**主站**端点，不接受 agent 域的 token（返回 `4001 令牌不能为空`）
- 个人额度只在 `/meter/super-agent/user/portal/companyStore/userCenter`

### 实测数据

用 `chat-pro` 发一次中等长度推理（要求完整推导 + 枚举，实际输出约 6KB 含 `reasoning_content`）：

| | 积分福利社 | 订阅套餐 | 总计 |
| --- | --- | --- | --- |
| 推理前 | 5229.46 | 6000.00 | 11229.46 |
| 推理后 | 5228.67 | 6000.00 | 11228.67 |
| 变化 | **−0.79** | 0 | **−0.79** |

结论：

1. **扣减速率为客户端不可控** —— 走的是服务端计量，和官方客户端同一条路
2. **扣减顺序**：先扣活动积分池（积分福利社），订阅套餐额度不动
3. 一次中等推理 ≈ 0.79 积分

### 计量延迟

额度读取建议在推理结束后**等 8 秒以上**。实测立即读取时可能尚未反映，8 秒后稳定。

## 尚未验证的部分

- 流式响应（SSE）的格式与终止条件
- token 续期完整周期（`POST /superCowork/sapi/cowork/auth/token-refresh` 端点可用，但未做跨过期验证）
- 各模型的具体计费差异（只测了 `chat-pro`）