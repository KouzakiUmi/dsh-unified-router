# TeleAgent：出站签名版本与算法

2026-12-12 · 第五轮 · 接续 [40108 复核](TELEAGENT-40108-FINDINGS.md) · Windows x64 · 客户端 3.2.0

## 一、要回答的问题

凭据已经拿到、头组已经打通，现在**只差签名版本取值与签名算法**：

1. `X-SuperAgent-Sign-Version` 的**合法取值**是什么？它从哪来（常量 / 运行时注入 / 云端下发）？
2. `X-SuperAgent-Signature` 的**计算方式**：用什么 key、对什么 message、什么编码？
3. 它是否复用本地鉴权那套（`local-v1` + `HMAC-SHA256` + base64url）？如果是，key 是什么？

## 二、本轮的关键突破：错误码链路

这一轮把上游网关的校验逐层剥开了。每一步只改一个变量：

| 请求头组合 | 响应 |
| --- | --- |
| `Authorization: Bearer <accessToken>` | `40108 invalid token` |
| `X-Token: <accessToken>` | `40101 missing super agent security headers` |
| `X-Token` + `X-SuperAgent-Sign-Version: v1` | `40101 missing super agent security headers` |
| `X-Token` + `Sign-Version` + `X-SuperAgent-Timestamp: <毫秒>` | `40101 missing super agent security headers` |
| 上一行 + `X-SuperAgent-Nonce` | **`40103 请检查您的系统时间是否与标准时间同步`** |
| 上一条 + `Device-Id` + `Install-Id` | `40103`（同上） |
| **把 Timestamp 改成秒** | **`40101 missing super agent signature headers`** |
| 上一条 + `Sign-Version: local-v1` + 自己算的 `Signature` | **`40104 unsupported sign version`** |

**三条确定的结论**：

1. **`X-Token` 是正确凭据头**（`Authorization` 不是），值取自浏览器 cookie 的 `x-token`
2. **`X-SuperAgent-Timestamp` 必须是秒**（毫秒/微秒/纳秒都报 40103 时间不同步）
3. 缺 `Signature` 时报 `40101 missing super agent signature headers`，说明前面 5 个头**已经通过校验**，只剩签名这一环

## 三、凭据来源（已实测可用）

浏览器 OAuth 登录后，cookie 里有：

```
agent.teleai.com.cn   x-token           664 字符，格式 <tenant前缀6字符>:<JWT>
.teleai.com.cn        operationToken    664 字符（与 x-token 完全相同）
.teleai.com.cn        operToken         376 字符
```

`x-token` 同时保存于 cookie 与 `app-auth/token.json` 的 DPAPI 密文里（后者解出同一份 646 字符串，长度差来自是否含前缀，待核）。

OAuth 链路（实测）：

```text
GET https://www.teleai.com.cn/teleai-api/upms/public/auth/authorize
    ?client_id=Z2veLLEHhZfq3hb5hWIwqJuPajIuasYi
    &redirect_uri=https://agent.teleai.com.cn/superCowork/sapi/cowork/auth?source=4&state=...
  → 302 /master-auth → 浏览器登录 → 回调 /cowork/auth → 落到 /teleagent
```

另有可用的刷新端点：

```http
POST https://agent.teleai.com.cn/superCowork/sapi/cowork/auth/token-refresh
Headers: X-Token / X-SuperAgent-Device-Id / X-Timestamp(秒) / X-Nonce / X-App-Version / X-OS-Type / X-Channel-Id / X-Runtime-Env
→ {"code":0,"data":{"accessToken":"<tenant>:<JWT>"}}
```

## 四、二进制的头名清单（已确认）

`super-agent-code/bin/TeleAgent.exe` 里出现的 `X-SuperAgent-*`：

```
X-SuperAgent-Sign-Version
X-SuperAgent-Timestamp
X-SuperAgent-Nonce
X-SuperAgent-Device-Id
X-SuperAgent-Install-Id
X-SuperAgent-Signature
X-SuperAgent-Forward-requestID
```

另有 `X-TeleAI-Run-Unit-Type`（紧邻 `X-SuperAgent-Signature` 出现）。

注意：`x-sa-sign-version` / `X-SA-Sign-Version` 也在同一二进制里，与本地鉴权那套共用了 `SA` = SuperAgent 缩写。

## 五、已试过的签名版本（全部失败）

| 版本值 | 响应 |
| --- | --- |
| `local-v1` | `40104 unsupported sign version` |
| `super-v1` / `sa-v1` / `cloud-v1` / `agent-v1` | `40104` |
| `v2` / `local-v2` / `teleagent-v1` / `superagent-v1` | `40104` |
| `v1`（无连字符） | `40101 missing super agent signature headers` |

**注意这个区别**：`local-v1` 这类带连字符的值会得到 `40104`（说明格式被识别、只是值不在白名单），而 `v1` 得到 `40101`（说明连格式都没被认出）。所以正确值**很可能是 `<词>-v<数字>` 形态**。

签名算法试过（都基于 `local-v1` 那种 message 结构）：

```text
message = "<version>\nPOST\n<path>\n<timestamp>\n<nonce>"
signature = base64url(HMAC-SHA256(key, message))
```

key 分别试过 `accessToken`、`installId`、`deviceId`，target 试过 `/superCowork/sapi/api/v1/chat/completions` 和带完整域名的形式。因为版本值本身被拒（40104），这几组无法区分对错。

## 六、搜索过的位置

| 位置 | 结果 |
| --- | --- |
| 二进制里 `*-v数字` 形态的短常量 | 只有 `local-v1`、`cert-v01`、`filelocal-v1`（拼接残留）、`go-v2`、`verify-v21` |
| `main.jsc`（12 MB 字节码） | `X-SuperAgent-*` 头名齐全，版本常量未找到 |
| 渲染包 `main-WB1nfB0-.js` | 无 `sign-version` |
| 客户端全部日志（`logs/main-*.log` 等） | 没有记录出站请求头 |
| `SignVersion` / `signVersion` 标识符 | 二进制里搜不到（可能是内联字符串） |

## 七、需要你输出

1. **`X-SuperAgent-Sign-Version` 的取值**：给出确定的字符串常量，或指出它由哪段代码/哪个字段计算得出。若在字节码里，给出可检索的锚点（相邻字符串、结构特征、调用顺序），不要只给变量名 —— 该构建的标识符可能已被压缩。
2. **`X-SuperAgent-Signature` 的计算**：HMAC key 是什么、message 的确切拼接格式（分隔符、字段顺序、是否含请求体哈希）、输出编码（base64url / hex / 是否去掉填充）。
3. **是否与本地鉴权共用实现**：二进制里 `x-sa-sign-version` 与 `X-SuperAgent-Sign-Version` 并存，两者是同一套代码的不同调用点，还是两套独立实现？
4. **`X-TeleAI-Run-Unit-Type`** 是否参与签名校验（它紧邻 `X-SuperAgent-Signature` 出现）。
5. 如果版本值由**运行时注入**（例如来自启动配置或云端响应），指出注入通道与字段名。

## 八、约束与环境

- 可对 `super-agent-code/bin/TeleAgent.exe`（51,019,968 字节，SHA-256 `b87c02d96d0c3f3b2b9cceec13ba8aff7c085377c07450ab23ac592595ce646b`）做任意地址范围静态反汇编
- 可对 `app.asar`（251,921,315 字节 / 14,472 文件）做任意文件提取；asar 布局：`[u32][u32 headerSize][u32][u32 jsonSize]` + JSON 索引，数据区基址 3,786,972
- 本机**非管理员**：不能改系统证书存储、不能用 `pktmon`、不能抓系统级流量
- 客户端**已退出**（10 个进程消失，4397 无监听），本轮所有请求均为直连 HTTP 测试，未经客户端
- 我**不会**对真实客户端进程做注入或调试器读写
- 所有测试只发送 `1+1=?` 这类中性短问，未触碰账号会话内容；测试中的 token 未写入任何文档