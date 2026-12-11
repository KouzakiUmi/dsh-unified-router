# TeleAgent 3.2.0 本地鉴权复核与交接

2026-12-12 · 对应[原分析第六节的四个问题](TELEAGENT-LOCALAUTH-REVERSE.md#六需要你输出) · 限自建实例、自行指定的测试密钥

**结论**　原文的候选串都漏掉了至少一个必要字段。HTTP 方法与请求目标必须同时出现，输出采用无填充的 URL 安全 Base64。原文认作 `hmac.Equal` 的调用实际在做文本编码。完整格式已从安装包静态核对，两组离线样例已由 Go 和 Node.js 交叉验证。**尚未在运行中的服务上验收，也没有验证云端推理。**

## 1. 签名契约

```text
target  = Path() + (QueryString() 非空时追加 "?" 和 QueryString())
message = "local-v1\n" + ToUpper(method) + "\n" + target + "\n" + timestampText + "\n" + nonce
digest  = HMAC-SHA256(key = bytes(localSessionKey), data = bytes(message))
x-sa-signature = base64.RawURLEncoding.EncodeToString(digest)
```

- **字节**　`\n` 表示单字节 LF（`0A`）。共 5 行、4 个 LF，nonce 后没有换行。取毫秒时间戳头的原始文本，数值解析只用于时间校验。Host、scheme、端口、请求体和云端 token 都不在这八段里。
- **请求目标**　路径取 Hertz 的 `RequestContext.Path()`。它可能已经解码和规范化，不能假设等于 URL 原始路径。查询串取 `Request.QueryString()`，保留次序、重复键、大小写、`+` 和百分号转义。空查询串不带 `?`。参见 [Hertz v0.9.6 的 URI 解析](https://github.com/cloudwego/hertz/blob/v0.9.6/pkg/protocol/uri.go#L409-L439)及[路径规范化](https://github.com/cloudwego/hertz/blob/v0.9.6/pkg/protocol/uri.go#L471-L525)。
- **密钥**　使用后端配置实际读到的 `SUPER_AGENT_LOCAL_SESSION_KEY` 字符串字节。即便外观像 hex，也不先解码、不预做 SHA-256。云端 `SUPER_AGENT_AUTH_STATE` 的加密属另一条处理链。
- **编码**　对 32 字节原始摘要直接编码，结果恰好 43 个大小写敏感的 ASCII 字符，字母表含 `-`、`_`，无 `=`。对应 [Go RawURLEncoding](https://pkg.go.dev/encoding/base64#RawURLEncoding) 和 Node.js `base64url`。

### 八个字符串槽

以下均为十六进制偏移。`runtime.concatstrings` 的切片起点为 `rsp+0x1d8`，每个字符串占两个 8 字节槽。

| 元素 | rsp 偏移（指针 / 长度） | 实际内容 | 依据 |
| --- | --- | --- | --- |
| 0 | `1d8 / 1e0` | `local-v1\n` | 常量 RVA `0x19a297a`，长度 9 |
| 1 | `1e8 / 1f0` | 大写 HTTP 方法 | `0x141396e` 调 `strings.ToUpper`，空方法默认 `GET` |
| 2 | `1f8 / 200` | LF | 常量 RVA `0x1b95fd0`，长度 1 |
| 3 | `208 / 210` | 上述 target | `0x1413880` 取路径，非空查询串分支在 `0x1413921` 调 `runtime.concatstring3` |
| 4 | `218 / 220` | LF | 复用元素 2 的指针 |
| 5 | `228 / 230` | `x-sa-timestamp` 原文 | 来自 `1a8 / 158`，解析后的数值另存于 `150` |
| 6 | `238 / 240` | LF | 复用元素 2 的指针 |
| 7 | `248 / 250` | `x-sa-nonce` 原文 | 来自 `1c8 / 178` |

## 2. 可直接用于离线单测的固定样例

以下均为虚构数据。固定测试密钥为 `fixture-only-no-real-session`，时间戳为 `1700000000000`，nonce 为 `fixture-only`。时间戳已过期，样例只用于本地比对。代码块中展示转义写法，计算时每个 `\n` 占一个字节。

```text
A  local-v1\nGET\n/example\n1700000000000\nfixture-only
B  local-v1\nPOST\n/example?b=2&a=%2F&a=+\n1700000000000\nfixture-only
```

| 样例 | 输入字节数 | 预期输出 |
| --- | ---: | --- |
| A | 48 | `UZxOsjZETKz5-lfXnHeaezFSQd1LtIanpQ1R02OJXig` |
| B | 63 | `Qaw2NGHcREMZodFNK6k4kU8pdomfWb_vrG3-3KoVg7g` |

本次用 Go 1.27.4 逐段拼接、Node.js 24.22.3 按行连接，两个结果均逐字一致。A 可查末尾换行和空查询串，B 可查参数重排、二次转义以及 Base64 字母表。两份实现都来自本次复核，样例没有取自官方客户端。

## 3. 原文勘误与复核依据

核对对象为 `C:\Program Files\TeleAgent\resources\super-agent-code-win32-x64.tar.gz` 内的 `super-agent-code/bin/TeleAgent.exe`，版本 `v3.2.0-release-v3-2-0-20261204162340`，大小 51,019,968 字节。解包后 SHA-256 与 `runtimes.version.json` 的 `superAgentCodeHash` 一致。

```text
b87c02d96d0c3f3b2b9cceec13ba8aff7c085377c07450ab23ac592595ce646b
```

1. **函数名可恢复。** 这个构建的 Go 版本为 1.26.5，依赖 Hertz v0.9.6。PE 的 `.rdata` 中仍有 Go `pclntab`，文件偏移 `0x1c1aec0`，RVA `0x1c1b8c0`，共 56,670 个函数项。以 `.text` 的 RVA `0x1000` 加函数入口偏移，能直接核对下列名称。以下地址均为该构建的 RVA。
2. **首段没有错位。** `0x1413973` 的写长度指令占 12 字节，下一条 `lea` 在 `0x141397f`，原文第 3.5 节的 `0x141397b` 落在指令内部。版本头比较 8 字节，拼串常量含 LF 共 9 字节。其余 LF 的地址与首段末字节地址不同，只是值相同。这里没有跳转表。
3. **方法和查询串可按访问器验证。** `Request` 位于 `RequestContext+0x10`。对照 `(*Request).Method`（`0x1392780`）的 `+0x28/+0x30` 和 `(*Request).QueryString`（`0x1392840`）的 `+0x198/+0x1a0`，恰好对应校验函数中相对上下文的 `+0x38/+0x40` 和 `+0x1a8/+0x1b0`。`0x13d3720` 为 `(*RequestContext).Path`。
4. **密钥与算法有独立证据。** `config.Load` 在 `0x117f740` 读取配置，`0x117f828–0x117f837` 将其放入配置结构偏移 `+0x20`。`hertzserver.New` 将此字符串捕获进中间件，`0x142e7c0` 传给校验函数。`0x1413a80` 仅做 `runtime.stringtoslicebyte`，随后调用 `crypto/hmac.New`（`0x253940`）。函数值 `0x1b8f400` 的首个指针扣除镜像基址后为 `0x1d0840`，即 `crypto/sha256.New`。参见 [Go HMAC](https://go.dev/src/crypto/hmac/hmac.go)。
5. **编码和比较是两步。** `0x1413b15` 调用的 `0x142620` 是 `encoding/base64.(*Encoding).EncodeToString`。接收者来自 `0x2fb1578`。沿 `encoding/base64.init` 反查，`0x141f37` 引用以 `-_` 结尾的字母表，`0x142078` 取该编码器，`0x1420c3` 把副本的 padding 设为 `-1`，`0x1420ec` 写入上述全局槽。`0x1413b42` 先比较文本长度，`0x1413bdc–0x1413c04` 再逐字节异或、累积差异并判断。原文反汇编在 `0x1413b96` 前截断，遗漏了这段循环。

## 4. 交给接手 Agent 的验收顺序

1. 先把 A、B 固定成离线断言。原文第四节只试过方法或路径单独出现的情况，第二轮还固定为 hex，那些失败无法排除本结论。
2. 若离线一致而自建实例仍失败，优先核实**自建实例的配置来源**。随包 `app.asar` 中 `node_modules/@teleai-agent/server-mix/src/kernel.ts` 第 435、584、708–711、769–771 行显示，启动器生成会话配置并经 stdin 交付。Go 侧 `bootstrap.Initialize` 先调 `env.loadEnvFromStdin`，再调 `config.Load`。仅凭父进程环境变量无法断定服务端最终取值。只用自设测试值，日志仅记录是否一致。
3. 运行期验收应单独记录自建服务的正例与反例。使用同一受保护的只读测试操作，分别验证正确输入能进入业务处理、单字符错误被拒绝。各用独立的新 nonce，避免重放错误干扰结论。未做这一步前，状态保持为“静态确认、离线一致”。
4. 通过本地中间件只能说明本地会话认证成立。[已有接入评估](CLIENT-INTEGRATION-EVALUATION.md#teleagent) 中关于云端授权、独立推理入口和流式会话的判断仍需各自的证据。本次未启动或附加客户端，未读取真实会话凭据，未发起本地服务或云端推理请求，未改动路由器代码。
