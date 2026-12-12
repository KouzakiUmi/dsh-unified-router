# TeleAgent 出站签名：已破译的算法骨架与剩余缺口

2026-12-12 · 第六轮 · 接续 [边界说明](TELEAGENT-BOUNDARY-REQUEST.md)

## 一、目标与边界（未变）

让 DSH 以**官方客户端同样的鉴权形态**调用模型服务：用户本人在浏览器完成 OAuth 登录，用自己账号的凭据，按自己账户的积分计费。

边界：不伪造凭证、不冒用他人身份、不注入进程、不改用户数据、不改系统配置。计费已在[上一轮](TELEAGENT-BOUNDARY-REQUEST.md)确认走服务端 `metering` 模式（`metering_billing_enabled` 由服务端下发，默认 `true`）。

## 二、这一轮的结果：算法骨架已完整挖出

签名实现位于 `internal/infra/einoprovider/superagent_transport.go`，函数 `(*GatewaySigner).Sign`。**已确认的流程**：

```text
key   = jwtThirdSegment(accessToken)          // 用 "." 分割，取第 3 段（JWT 签名段）
VER   = "superagent-auth-v1"                  // 18 字节，写死在代码里

parts1 = [ VER, a, b, c, d ]                  // 5 个元素
h1     = hmacHex(key, strings.Join(parts1, "/"))

parts2 = [ VER, strings.ToUpper(h1), e, c, d, f, g ]   // 7 个元素
sig    = hmacHex(key, strings.Join(parts2, "\n"))
```

关键点：

- **HMAC key 不是会话密钥，而是 accessToken 里 JWT 的第三段**（43 字符，base64url 形态的签名段）
- `hmacHex` 输出 **hex**，不是 base64url
- 两轮 HMAC：第一轮的结果经 `ToUpper` 后作为第二轮 message 的第 2 个元素
- 两轮分隔符不同：`/` 与 `\n`
- `superagent-auth-v1` 是 **message 前缀**，不是请求头的值

`parts1` 与 `parts2` 共享 `c` 和 `d` 两个元素（汇编里是同一份寄存器/栈槽复用到两个 slice）。

## 三、完整函数地址表（可直接接手）

二进制 `super-agent-code/bin/TeleAgent.exe`，51,019,968 字节，SHA-256 `b87c02d96d0c3f3b2b9cceec13ba8aff7c085377c07450ab23ac592595ce646b`。

| 地址 | 函数 |
| --- | --- |
| `0x140d97e80` | `(*CompatProvider).SetSuperAgentAuth` |
| `0x140d9df60` | **`(*GatewaySigner).Sign`** ← 签名主体 |
| `0x140d9e920` | `(*AKSKSigner).Sign` |
| `0x140d9f120` | `NewSuperAgentTransport` |
| `0x140d9f3c0` | **`(*SuperAgentTransport).RoundTrip`** ← 组装头、调用 Sign |
| `0x140da0260` | `jwtThirdSegment` |
| `0x140da02e0` | `sha256Hex` |
| `0x140da03e0` | **`hmacHex`** |
| `0x140da0580` | `randomUUID` |
| `0x140d839e0` | `requestmeta.ApplyHeaders` |
| `0x140d845a0` | `rununit.ApplyHeaders` |

## 四、签名器写出哪些头

`GatewaySigner.Sign` 返回一个 header map，逐个 `CanonicalMIMEHeaderKey` + `mapassign_faststr` 写入（汇编 `0x140d9e224` 起）：

```text
X-Token
X-SuperAgent-Timestamp
X-SuperAgent-Device-Id
X-SuperAgent-Nonce
X-SuperAgent-Signature
X-SuperAgent-Sign-Version
```

`X-SuperAgent-Sign-Version` 的头值在 `RoundTrip` 里设置（`0x140d9e69a`）：

```asm
mov [rax+8], 2                  ; 值长度 = 2
lea rcx, [rip+0xbf717d]         ; 指向 "v1%d-c--..."
mov [rax], rcx                  ; 值 = 前 2 字节 = "v1"
```

**头值是 `v1`**，不是 `superagent-auth-v1`。

`RoundTrip` 里另外还写一批 `X-TeleAI-*` 头，走的是 `requestmeta.ApplyHeaders` 和 `rununit.ApplyHeaders` 两个独立函数（不在签名器内）：

```text
X-TeleAI-Run-Unit-Type       X-TeleAI-Run-Unit-ID
X-Session-ID                 X-Message-ID
X-TeleAI-Client-Type         X-TeleAI-Query-ID
X-TeleAI-Root-Session-ID     X-TeleAI-Upstream-Request-ID
X-Request-ID
```

## 五、`parts1` / `parts2` 的元素来源（部分确认）

`RoundTrip` 在 `0x140d9f5a3`–`0x140d9f61d` 准备参数并间接 `call rdx`（接口方法）。可确认的局部变量（栈槽，`rbp` 帧）：

| 栈槽 | 内容 | 来源 |
| --- | --- | --- |
| `[rsp+0x130]` / `[rsp+0xa0]` | 请求 URI | `net/url.(*URL).RequestURI` @ `0x140d9f561` |
| `[rsp+0x118]` / `[rsp+0x98]` | 格式化时间戳 | `fmt.Sprintf("%d", ...)` @ `0x140d9f512`，格式串为 `"%d"` |
| `[rsp+0x138]` / `[rsp+0xa8]` | UUID #1 | `randomUUID` @ `0x140d9f527` |
| `[rsp+0x110]` / `[rsp+0x90]` | UUID #2 | `randomUUID` @ `0x140d9f540` |
| `[rsp+0xf8]` | 鉴权状态结构 | `tool.CurrentAuthState` @ `0x140d9f3ee` |
| `[rsp+0x170]` / `[rsp+0xc8]` / `[rsp+0xd0]` | **请求体切片** | `io.ReadAll` @ `0x140d9ff6e` 之后赋值（`0x140d9ff7b/ff83/ff8b`），三元组 = slice 的 ptr/len/cap |

两条已核实：

- **时间戳格式是 `"%d"`**（`0x141995828` 处的前 2 字节，紧接 `-c--rgsh-lon` 等无关串），即 Unix **秒**，与实测「毫秒/微秒/纳秒都被 40103 拒绝」一致
- **`sha256Hex` 的输入是请求体**（`io.ReadAll` 的返回值作为 slice 三元组传入），不是 URI

`time.Now()` 的返回值在 `0x140d9f485`–`0x140d9f495` 被解构进 `[rsp+0xc8]` / `[rsp+0xd0]` / `[rsp+0x170]`；同一组栈槽在 `0x140d9ff7b` 之后被请求体覆盖，所以 `sha256Hex` 用的是后者。

`Sign` 收到的第 5 个参数（`[rsp+0x188]`，即调用者的 `[rsp+0x20]`）指向 `CurrentAuthState` 结构；`Sign` 从中取 `[+0x0]/[+0x8]` 和 `[+0x20]/[+0x28]` 两对字符串，作为 `parts1` 的第 2、3 元素（对应 `parts1 = [VER, a, b, ...]`）。**这两对很可能是 deviceId 与 installId，但未证实。**

## 六、我卡在哪

**无法确定 `a`–`g` 七个元素各自对应哪个字段。** 静态上它是参数传递链：

```asm
0x140d9f5a3: mov rdx, [rdx+0x18]        ; 接口方法
0x140d9f5f1: mov rdi, [rsp+0x130]       ; URI ptr
0x140d9f5f9: mov r9,  rbx
0x140d9f5fc: mov r10, [rsp+0x118]       ; timestamp ptr
0x140d9f604: mov r11, [rsp+0x98]        ; timestamp len
0x140d9f60c: mov rbx, r8
0x140d9f60f: mov r8,  rax
0x140d9f612: mov rax, rsi
0x140d9f615: mov rsi, [rsp+0xa0]        ; URI len
0x140d9f61d: call rdx
```

寄存器在这 0x70 字节里被反复重叠赋值，人工追溯容易出错。

## 七、实测记录（供对照）

| 组合 | 结果 |
| --- | --- |
| `Authorization: Bearer <token>` | `40108 invalid token` |
| `X-Token` 单独 | `40101 missing super agent security headers` |
| `+ X-SuperAgent-Nonce` | `40103 请检查系统时间` |
| 时间戳毫秒/微秒/纳秒 | `40103` |
| **时间戳用秒** | `40101 missing super agent signature headers` |
| `Sign-Version: v1` + 各种签名 | `40101 missing super agent signature headers` |
| `Sign-Version: superagent-auth-v1` | `40104 unsupported sign version` |
| `Sign-Version: local-v1` / 其他九个候选 | `40104` |

**关键矛盾**：汇编证明头值是 `v1`，但带 `v1` 时服务端报"缺签名头"。两种解释：

1. `40101 missing ... signature headers` 实际是**验签失败**的笼统报错（服务端不区分缺头与签名错）
2. 还有必需的头没给

第 1 种更可能——因为我给了 `X-SuperAgent-Signature` 头，它仍说 missing。

## 八、需要你补的部分

1. **`parts1`（5 项）与 `parts2`（7 项）的逐项对应**：给我 `a`–`g` 分别取自哪个栈槽/寄存器，我就能直接构造。
2. **请求体哈希是否进入签名 message**：`sha256Hex(body)` 在 `RoundTrip` 里算出来后存到哪、是否作为 `parts1`/`parts2` 的某个元素参与 `Join`。我在 `GatewaySigner.Sign` 里没看到它被直接使用，但 `parts2` 的元素来源还没完全对上，所以不能排除。
3. 如果判断 `parts1`/`parts2` 里还有我没发现的东西，请指明。

## 九、PE / pclntab 解析方法（省你重来）

原二进制已被 strip（COFF 符号表为空），但 **Go pclntab 完好**，可恢复全部 56,670 个函数名：

```text
image_base      = 0x140000000
.text           vaddr=0x00001000  rawptr=0x00000600  rawsize=0x0149c000
.rdata          vaddr=0x0149d000  rawptr=0x0149c600
pclntab         文件偏移 0x1c1aec0（magic 0xFFFFFFF1）
```

pclntab header 字段偏移（相对 pclntab 起点）：

```text
+8   nfunc = 56670
+16  nfiles = 3145
+24  textStart = 0            ← PE 里存 0，别当成 VA
+32  funcnameOffset = 0x48
+40  cuOffset = 0x4088a0
+48  filetabOffset = 0x431968
+56  pctabOffset = 0x462d98
+64  pclnOffset = 0x9042a0
```

解析步骤：

1. `functab[i] = {entryoff u32, funcoff u32}`，位于 `pclntab_off + pclnOffset + i*8`
2. `_func` 位于 `pclntab_off + pclnOffset + funcoff`
3. `nameOff` 是 `_func + 4` 处的 int32，相对 `pclntab_off + funcnameOffset`
4. **`entryoff` 是相对 `.text` 起点的偏移**，所以 `VA = image_base + 0x1000 + entryoff`

第 4 条我一开始漏了 0x1000，导致反汇编错位了一整轮。

另：字符串常量在 `.rdata`，`LEA reg,[rip+disp]` 的目标 = `指令地址 + 指令长度 + disp`（x64 指令固定 7 字节）。

## 十、约束

- 可对二进制做任意地址范围静态反汇编（Capstone 就绪）
- 可对 `app.asar` 做任意文件提取（251,921,315 字节 / 14,472 文件）
- 本机**非管理员**：不能改证书存储、不能用 `pktmon`
- **客户端主动禁用代理**（日志：`System proxy is disabled for TeleAgent runtime; cleared HTTP(S)_PROXY env`），抓包这条路已排除
- 不做进程注入、不做内存 dump、不改用户数据
- 所有测试只发 `1+1=?` 这类中性短问
