# TeleAgent 本地鉴权（local_auth）签名格式逆向

## 一、任务

破解一个 Go 二进制里 HTTP 中间件的 HMAC 签名格式。已经拿到全部外围信息（头部名称、版本常量、时间窗、密钥来源、签名比较点），只差**被签名的字符串的确切拼装方式**。

目标是能构造出通过校验的 `x-sa-signature` 头。

## 二、被分析对象

- 程序：`TeleAgent.exe`（`@teleai-agent/super-agent-code-windows-x64`，版本 `v3.2.0-release-v3-2-0-20261204162340`）
- 语言：Go，编译时 `-ldflags "-s -w"`（符号表与 pclntab 均已剥离，`go tool nm` / `objdump` 不可用）
- HTTP 框架：Hertz（响应头 `Server: hertz`）
- 服务：本地 HTTP 服务，监听 `127.0.0.1:4397`（客户端实例）或 `127.0.0.1:8080`（独立实例）
- 反汇编方式：手工解析 PE 节表 + Capstone 反汇编，以下地址均为 **RVA**（image base `0x140000000`）

## 三、已经确认的事实（都有实测或反汇编证据）

### 3.1 四个请求头（已从反汇编提取到确切字符串）

| 头名 | 长度 | 提取地址 |
|---|---|---|
| `x-sa-sign-version` | 17 | `0x19b4470` |
| `x-sa-timestamp` | 14 | `0x19ad50d` |
| `x-sa-nonce` | 10 | `0x19a4c16` |
| `x-sa-signature` | 14 | `0x19ad51b` |

写在 `validateLocalAuth` 里，分别位于 `0x141347b` / `0x14134b4` / `0x14134ed` / `0x1413523`，均通过 `call 0x1387540`（Hertz 的取头函数）读取，长度以 `mov ecx, <len>` 传入。

### 3.2 校验顺序与对应错误码（实测确认）

| 条件 | 返回 |
|---|---|
| 四个头不全 | `local_auth_missing` |
| version 值不等于 `local-v1` | `local_auth_version_invalid` |
| timestamp 超出时间窗 | `local_auth_timestamp_invalid` |
| nonce 重放 | `local_auth_replay_detected` |
| 签名不匹配 | `local_auth_signature_invalid` |

### 3.3 常量

- version 值必须是 **`local-v1`**（8 字节，`0x14135a7` 的 `movabs rdx, 0x31762d6c61636f6c` 即小端 `"local-v1"`，前面 `0x14135a1` 是 `cmp rdx, 8`）
- timestamp **必须是毫秒**（实测：用秒级会返回 `timestamp_invalid`）
- 时间窗 **±300000 ms（5 分钟）**（`0x14136a0` 的 `cmp rdx, 0x493e0`）
- 签名比较用 **`hmac.Equal`**（`0x1413b15` → `call 0x142620`），即**按字节比较原始摘要**，所以客户端发送的 `x-sa-signature` 必是摘要的某种文本编码

### 3.4 密钥来源

- 服务端从环境变量 `SUPER_AGENT_LOCAL_SESSION_KEY` 拿到一个**客户端随机生成的字符串**（我自建实例时可控，当前测试值 `0123456789abcdef0123456789abcdef01234567`）
- 同一进程另有一个 `SUPER_AGENT_AUTH_STATE`（AES-256-GCM 加密的云端 token），与本签名无关

### 3.5 签名输入的构造痕迹（关键）

在 `0x1413a59` 有一处 `call 0x6b0a0`（Go 的 `runtime.concatstrings`），参数 `ecx=8` → **8 个字符串元素**，数组位于 `[rsp+0x1d8]`（每元素 16 字节：ptr+len）。

已识别的元素：

| 元素 | 来源 | 说明 |
|---|---|---|
| 0 | `0x141397b` `lea rdx, [rip+0x58eff4]` → `"local-v1"` | 但 `0x1413973` 另行写了 `[rsp+0x1e0]=9`，与 8 不符，**该处对齐存疑** |
| 2 | `0x14139aa` `lea rdx, [rip+0x78261f]` → `b"\n"`，len=1 | 换行分隔符 |
| 4 | `0x14139e5` 复用同一 `"\n"`，len=1 | 换行分隔符 |
| 6 | `0x1413a0d` `[rsp+0x240]=1` + `0x1413a19` `[rsp+0x238]=rdx` | 疑似又一个 1 字符 |
| 其余 | `0x141396e` 前的 `[rdx+0x40]` 字段经 `call 0x1492e0` 转换、`[rsp+0x1a8]`（timestamp 值）、`[rsp+0x1c8]`（nonce 值） | 待定 |

**重要线索（字符串表连续性）**：该 LEA 实际解析出的目标字节是

```
b'local-v1\ndirectory/tool/'
```

即 `local-v1` 在只读段中后面**紧跟**一个 `\n`，再接 `directory/tool/`。而 `0x14139aa` 与 `0x14139e5` 引用的 `"\n"` 正指向这个位置。这强烈提示**元素 0 是 9 字节的 `"local-v1\n"`（含换行）**，恰好对上 `0x1413973` 写入的 `[rsp+0x1e0]=9`。但按此假设构造的签名仍未通过（见第四节），说明元素 1、3、5、7 里还有未识别的字段。

在 `0x1413a8e` 有一处 `lea rax, [rip+0x77b96b]`（指向 `0x1b8f400`）随后 `call 0x253940`，再在 `0x1413ae2` / `0x1413b00` 通过接口偏移 `+0x38` / `+0x30` 间接调用两次（形如 `hash.Write` / `hash.Sum`），最终 `0x1413b15` 调用比较函数。

## 四、已经排除的假设（都实测过，均返回 `signature_invalid`）

密钥用法：`sessionKey` 原文、`sha256(sessionKey)`

签名算法：`HMAC-SHA256`、`SHA256(key + msg)`

输入组合（分隔符含无分隔、`:`、`\n`）：
- `ts + nonce`
- `ver + ts + nonce`
- `ts + nonce + ver`
- `nonce + ts + ver`
- `nonce + ts + ver`（带冒号）
- 上述各种加 host 前缀（`127.0.0.1` / `localhost`）× 4 种字段顺序

编码：小写 hex、大写 hex、标准 base64、URL-safe base64

合计 44 种组合全部失败。

第二轮（确认分隔符为 `\n` 之后）额外排除，以 `HMAC-SHA256(sessionKey, X)` 的小写 hex 发送：

- `local-v1\n<ts>\n<nonce>`
- `local-v1\n<ts><nonce>`
- `local-v1\n<nonce>\n<ts>`
- `local-v1\n<ts>\n<nonce>\n`
- `GET\nlocal-v1\n<ts>\n<nonce>`
- `POST\nlocal-v1\n<ts>\n<nonce>`
- `/session\nlocal-v1\n<ts>\n<nonce>`

> 注：所有测试均在**自建实例**上进行，`SUPER_AGENT_LOCAL_SESSION_KEY` 由我指定为
> `0123456789abcdef0123456789abcdef01234567`，因此密钥内容是已知且可控的。
> 若这些格式都不对，问题就在未被识别的元素上，而不在密钥或算法。

## 五、完整反汇编

以下为 `validateLocalAuth` 全函数（RVA `0x1413420`–`0x1413b96`），以及两个被调用函数的开头（`0x253940`、`0x142620`）。字符串引用已用 `; "..."` 标注，无法解码为明文时标 `; bytes=...`。

```asm

===== validateLocalAuth  [0x1413420 - 0x1413b96] =====
0x01413420  lea      r12, [rsp - 0x260]
0x01413428  cmp      r12, qword ptr [r14 + 0x10]
0x0141342c  jbe      0x1413c93
0x01413432  push     rbp
0x01413433  mov      rbp, rsp
0x01413436  sub      rsp, 0x2d8
0x0141343d  movq     qword ptr [rsp + 0x2d0], xmm15
0x01413447  mov      qword ptr [rsp + 0x2e8], rax
0x0141344f  mov      qword ptr [rsp + 0x2f0], rbx
0x01413457  mov      qword ptr [rsp + 0x2f8], rcx
0x0141345f  mov      byte ptr [rsp + 0x7f], 0
0x01413464  movups   xmmword ptr [rsp + 0x190], xmm15
0x0141346d  test     byte ptr [rax], al
0x0141346f  add      rax, 0x10
0x01413473  mov      qword ptr [rsp + 0x2b8], rax
0x0141347b  lea      rbx, [rip + 0x5a0fee]   ; bytes=b'x-sa-sign-versionX-SA-Si'
0x01413482  mov      ecx, 0x11
0x01413487  call     0x1387540
0x0141348c  mov      rcx, rbx
0x0141348f  mov      rbx, rax
0x01413492  lea      rax, [rsp + 0x5f]
0x01413497  call     0x6b900
0x0141349c  mov      qword ptr [rsp + 0x148], rbx
0x014134a4  mov      qword ptr [rsp + 0x1a0], rax
0x014134ac  mov      rax, qword ptr [rsp + 0x2b8]
0x014134b4  lea      rbx, [rip + 0x59a052]   ; bytes=b'x-sa-timestampx-sa-signa'
0x014134bb  mov      ecx, 0xe
0x014134c0  call     0x1387540
0x014134c5  mov      rcx, rbx
0x014134c8  mov      rbx, rax
0x014134cb  lea      rax, [rsp + 0x3f]
0x014134d0  call     0x6b900
0x014134d5  mov      qword ptr [rsp + 0x1a8], rax
0x014134dd  mov      qword ptr [rsp + 0x158], rbx
0x014134e5  mov      rax, qword ptr [rsp + 0x2b8]
0x014134ed  lea      rbx, [rip + 0x591722]   ; bytes=b'x-sa-nonceX-SA-Nonceprov'
0x014134f4  mov      ecx, 0xa
0x014134f9  call     0x1387540
0x014134fe  mov      rcx, rbx
0x01413501  mov      rbx, rax
0x01413504  xor      eax, eax
0x01413506  call     0x6b900
0x0141350b  mov      qword ptr [rsp + 0x1c8], rax
0x01413513  mov      qword ptr [rsp + 0x178], rbx
0x0141351b  mov      rax, qword ptr [rsp + 0x2b8]
0x01413523  lea      rbx, [rip + 0x599ff1]   ; bytes=b'x-sa-signatureX-SA-Times'
0x0141352a  mov      ecx, 0xe
0x0141352f  call     0x1387540
0x01413534  mov      rcx, rbx
0x01413537  mov      rbx, rax
0x0141353a  lea      rax, [rsp + 0x120]
0x01413542  call     0x6b900
0x01413547  mov      rdx, qword ptr [rsp + 0x148]
0x0141354f  test     rdx, rdx
0x01413552  je       0x1413577
0x01413554  mov      rsi, qword ptr [rsp + 0x158]
0x0141355c  nop      dword ptr [rax]
0x01413560  test     rsi, rsi
0x01413563  je       0x1413577
0x01413565  mov      r8, qword ptr [rsp + 0x178]
0x0141356d  test     r8, r8
0x01413570  je       0x1413577
0x01413572  test     rbx, rbx
0x01413575  jne      0x14135a1
0x01413577  lea      rax, [rip + 0x5a336c]   ; bytes=b'local_auth_missingenv re'
0x0141357e  mov      qword ptr [rsp + 0x190], rax
0x01413586  mov      qword ptr [rsp + 0x198], 0x12
0x01413592  mov      ebx, 0x12
0x01413597  add      rsp, 0x2d8
0x0141359e  pop      rbp
0x0141359f  nop      
0x014135a0  ret      
0x014135a1  cmp      rdx, 8
0x014135a5  jne      0x14135be
0x014135a7  movabs   rdx, 0x31762d6c61636f6c
0x014135b1  mov      r9, qword ptr [rsp + 0x1a0]
0x014135b9  cmp      qword ptr [r9], rdx
0x014135bc  je       0x14135e7
0x014135be  lea      rax, [rip + 0x5b5ef1]   ; bytes=b'local_auth_version_inval'
0x014135c5  mov      qword ptr [rsp + 0x190], rax
0x014135cd  mov      qword ptr [rsp + 0x198], 0x1a
0x014135d9  mov      ebx, 0x1a
0x014135de  add      rsp, 0x2d8
0x014135e5  pop      rbp
0x014135e6  ret      
0x014135e7  mov      qword ptr [rsp + 0x160], rbx
0x014135ef  mov      qword ptr [rsp + 0x1b0], rax
0x014135f7  mov      rax, qword ptr [rsp + 0x1a8]
0x014135ff  mov      rbx, rsi
0x01413602  mov      ecx, 0xa
0x01413607  mov      edi, 0x40
0x0141360c  call     0x98380
0x01413611  test     rbx, rbx
0x01413614  jne      0x14137d5
0x0141361a  nop      word ptr [rax + rax]
0x01413620  test     rax, rax
0x01413623  jle      0x14137d5
0x01413629  mov      qword ptr [rsp + 0x150], rax
0x01413631  call     0x101e60
0x01413636  nop      
0x01413637  bt       rax, 0x3f
0x0141363c  jae      0x1413654
0x0141363e  lea      rcx, [rax + rax]
0x01413642  shr      rcx, 0x1f
0x01413646  movabs   rdx, 0xdd7b17f80
0x01413650  lea      rbx, [rcx + rdx]
0x01413654  imul     rcx, rbx, 0x3e8
0x0141365b  and      eax, 0x3fffffff
0x01413660  movsxd   rdx, eax
0x01413663  movabs   rax, 0x8637bd05af6c69b6
0x0141366d  mul      rdx
0x01413670  shr      rdx, 0x13
0x01413674  add      rcx, rdx
0x01413677  mov      rdx, qword ptr [rsp + 0x150]
0x0141367f  sub      rcx, rdx
0x01413682  movabs   rdx, 0xffffc77cedd32800
0x0141368c  add      rcx, rdx
0x0141368f  mov      rdx, rcx
0x01413692  neg      rcx
0x01413695  test     rdx, rdx
0x01413698  cmovl    rdx, rcx
0x0141369c  nop      dword ptr [rax]
0x014136a0  cmp      rdx, 0x493e0
0x014136a7  jg       0x14137ac
0x014136ad  call     0x101e60
0x014136b2  nop      
0x014136b3  bt       rax, 0x3f
0x014136b8  jae      0x14136d0
0x014136ba  lea      rdx, [rax + rax]
0x014136be  shr      rdx, 0x1f
0x014136c2  movabs   rsi, 0xdd7b17f80
0x014136cc  lea      rbx, [rdx + rsi]
0x014136d0  imul     rdx, rbx, 0x3e8
0x014136d7  and      eax, 0x3fffffff
0x014136dc  movsxd   rsi, eax
0x014136df  movabs   rax, 0x8637bd05af6c69b6
0x014136e9  mov      rcx, rdx
0x014136ec  mul      rsi
0x014136ef  shr      rdx, 0x13
0x014136f3  add      rdx, rcx
0x014136f6  mov      qword ptr [rsp + 0x188], rdx
0x014136fe  nop      
0x014136ff  movabs   rsi, 0xffffc77cedd32800
0x01413709  add      rsi, rdx
0x0141370c  mov      qword ptr [rsp + 0x140], rsi
0x01413714  nop      
0x01413715  xor      eax, eax
0x01413717  lea      rdi, [rip + 0x1c012d2]   ; bytes=b'\xa5\xc1\xe5\x000\xc0\x0b\x05\xc0\xc1\xe5\x00\x9d\xc4\xe5\x00\x00\xc0\x0b\x05\xa0\xc4\xe5\x00'
0x0141371e  mov      r8d, 1
0x01413724  lock cmpxchg dword ptr [rdi], r8d
0x01413729  sete     dil
0x0141372d  test     dil, dil
0x01413730  jne      0x141373e
0x01413732  lea      rax, [rip + 0x1c012b7]   ; bytes=b'\xa5\xc1\xe5\x000\xc0\x0b\x05\xc0\xc1\xe5\x00\x9d\xc4\xe5\x00\x00\xc0\x0b\x05\xa0\xc4\xe5\x00'
0x01413739  call     0x9b8a0
0x0141373e  lea      rdx, [rip + 0x57b]   ; bytes=b'I;f\x10v)UH\x89\xe5H\x83\xec\x10H\x8bB\x08\x90\xbb\xff\xff\xff\xff'
0x01413745  mov      qword ptr [rsp + 0x2c0], rdx
0x0141374d  lea      rdx, [rip + 0x1c0129c]   ; bytes=b'\xa5\xc1\xe5\x000\xc0\x0b\x05\xc0\xc1\xe5\x00\x9d\xc4\xe5\x00\x00\xc0\x0b\x05\xa0\xc4\xe5\x00'
0x01413754  mov      qword ptr [rsp + 0x2c8], rdx
0x0141375c  lea      rdx, [rsp + 0x2c0]
0x01413764  mov      qword ptr [rsp + 0x2d0], rdx
0x0141376c  mov      byte ptr [rsp + 0x7f], 1
0x01413771  mov      rbx, qword ptr [rip + 0x1b9daa8]   ; bytes=b'\x18\xc0\x0b\x05\x00\x14\x00\x00>\x14\x00\x00\x18\xc0\x0b\x05@\x14\x00\x00\x1e\x15\x00\x00'
0x01413778  nop      
0x01413779  lea      rcx, [rsp + 0x258]
0x01413781  movups   xmmword ptr [rcx], xmm15
0x01413785  movups   xmmword ptr [rcx + 0x10], xmm15
0x0141378a  movups   xmmword ptr [rcx + 0x20], xmm15
0x0141378f  movups   xmmword ptr [rcx + 0x30], xmm15
0x01413794  movups   xmmword ptr [rcx + 0x40], xmm15
0x01413799  movups   xmmword ptr [rcx + 0x50], xmm15
0x0141379e  lea      rax, [rip + 0x2d447b]   ; bytes=b'\x08\x00\x00\x00\x00\x00\x00\x00\x08\x00\x00\x00\x00\x00\x00\x00\xfb\x8ca,"\x08\x08\x15'
0x014137a5  call     0x232a0
0x014137aa  jmp      0x141380b
0x014137ac  lea      rax, [rip + 0x5bb0d0]   ; bytes=b'local_auth_timestamp_inv'
0x014137b3  mov      qword ptr [rsp + 0x190], rax
0x014137bb  mov      qword ptr [rsp + 0x198], 0x1c
0x014137c7  mov      ebx, 0x1c
0x014137cc  add      rsp, 0x2d8
0x014137d3  pop      rbp
0x014137d4  ret      
0x014137d5  lea      rax, [rip + 0x5bb0a7]   ; bytes=b'local_auth_timestamp_inv'
0x014137dc  mov      qword ptr [rsp + 0x190], rax
0x014137e4  mov      qword ptr [rsp + 0x198], 0x1c
0x014137f0  mov      ebx, 0x1c
0x014137f5  add      rsp, 0x2d8
0x014137fc  pop      rbp
0x014137fd  ret      
0x014137fe  lea      rax, [rsp + 0x258]
0x01413806  call     0x23300
0x0141380b  mov      rdx, qword ptr [rsp + 0x258]
0x01413813  test     rdx, rdx
0x01413816  je       0x1413849
0x01413818  mov      rsi, qword ptr [rsp + 0x260]
0x01413820  mov      r8, qword ptr [rsp + 0x140]
0x01413828  cmp      qword ptr [rsi], r8
0x0141382b  jg       0x14137fe
0x0141382d  mov      rcx, qword ptr [rdx]
0x01413830  mov      rdi, qword ptr [rdx + 8]
0x01413834  mov      rbx, qword ptr [rip + 0x1b9d9e5]   ; bytes=b'\x18\xc0\x0b\x05\x00\x14\x00\x00>\x14\x00\x00\x18\xc0\x0b\x05@\x14\x00\x00\x1e\x15\x00\x00'
0x0141383b  lea      rax, [rip + 0x2d43de]   ; bytes=b'\x08\x00\x00\x00\x00\x00\x00\x00\x08\x00\x00\x00\x00\x00\x00\x00\xfb\x8ca,"\x08\x08\x15'
0x01413842  call     0xdc20
0x01413847  jmp      0x14137fe
0x01413849  mov      rbx, qword ptr [rip + 0x1b9d9d0]   ; bytes=b'\x18\xc0\x0b\x05\x00\x14\x00\x00>\x14\x00\x00\x18\xc0\x0b\x05@\x14\x00\x00\x1e\x15\x00\x00'
0x01413850  lea      rax, [rip + 0x2d43c9]   ; bytes=b'\x08\x00\x00\x00\x00\x00\x00\x00\x08\x00\x00\x00\x00\x00\x00\x00\xfb\x8ca,"\x08\x08\x15'
0x01413857  mov      rcx, qword ptr [rsp + 0x1c8]
0x0141385f  mov      rdi, qword ptr [rsp + 0x178]
0x01413867  call     0xd3c0
0x0141386c  test     bl, bl
0x0141386e  jne      0x1413b50
0x01413874  mov      rax, qword ptr [rsp + 0x2e8]
0x0141387c  nop      dword ptr [rax]
0x01413880  call     0x13d3720
0x01413885  mov      rcx, rbx
0x01413888  mov      rbx, rax
0x0141388b  lea      rax, [rsp + 0x100]
0x01413893  call     0x6b900
0x01413898  mov      qword ptr [rsp + 0x1c0], rax
0x014138a0  mov      qword ptr [rsp + 0x170], rbx
0x014138a8  mov      rax, qword ptr [rsp + 0x2e8]
0x014138b0  add      rax, 0x10
0x014138b4  call     0x1392600
0x014138b9  mov      rcx, qword ptr [rsp + 0x2e8]
0x014138c1  mov      rbx, qword ptr [rcx + 0x1a8]
0x014138c8  mov      rcx, qword ptr [rcx + 0x1b0]
0x014138cf  lea      rax, [rsp + 0xe0]
0x014138d7  call     0x6b900
0x014138dc  nop      dword ptr [rax]
0x014138e0  test     rbx, rbx
0x014138e3  jne      0x14138f7
0x014138e5  mov      rbx, qword ptr [rsp + 0x170]
0x014138ed  mov      rax, qword ptr [rsp + 0x1c0]
0x014138f5  jmp      0x1413926
0x014138f7  mov      rcx, qword ptr [rsp + 0x170]
0x014138ff  lea      rdi, [rip + 0x7828d2]   ; "?"
0x01413906  mov      esi, 1
0x0141390b  mov      r8, rax
0x0141390e  mov      r9, rbx
0x01413911  lea      rax, [rsp + 0xc0]
0x01413919  mov      rbx, qword ptr [rsp + 0x1c0]
0x01413921  call     0x6b340
0x01413926  mov      qword ptr [rsp + 0x1c0], rax
0x0141392e  mov      qword ptr [rsp + 0x170], rbx
0x01413936  mov      rdx, qword ptr [rsp + 0x2e8]
0x0141393e  mov      rsi, qword ptr [rdx + 0x40]
0x01413942  test     rsi, rsi
0x01413945  jne      0x1413957
0x01413947  mov      rdx, qword ptr [rip + 0x1b23c72]   ; bytes=b'\xceC\xccB\x01\x00\x00\x00\x03\x00\x00\x00\x00\x00\x00\x00\x03\x00\x00\x00\x00\x00\x00\x00'
0x0141394e  mov      rsi, qword ptr [rip + 0x1b23c73]   ; bytes=b'\x03\x00\x00\x00\x00\x00\x00\x00\x03\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00'
0x01413955  jmp      0x141395b
0x01413957  mov      rdx, qword ptr [rdx + 0x38]
0x0141395b  lea      rax, [rsp + 0xa0]
0x01413963  mov      rbx, rdx
0x01413966  mov      rcx, rsi
0x01413969  call     0x6b900
0x0141396e  call     0x1492e0
0x01413973  mov      qword ptr [rsp + 0x1e0], 9
0x0141397f  lea      rdx, [rip + 0x58eff4]   ; bytes=b'local-v1\ndirectory/tool/'
0x01413986  mov      qword ptr [rsp + 0x1d8], rdx
0x0141398e  mov      qword ptr [rsp + 0x1f0], rbx
0x01413996  mov      qword ptr [rsp + 0x1e8], rax
0x0141399e  mov      qword ptr [rsp + 0x200], 1
0x014139aa  lea      rdx, [rip + 0x78261f]   ; bytes=b'\n\x00\x00\x00\x00\x00\x00\x000\x00\x00\x00\x00\x00\x00\x00U\x00\x00\x00\x00\x00\x00\x00'
0x014139b1  mov      qword ptr [rsp + 0x1f8], rdx
0x014139b9  mov      rsi, qword ptr [rsp + 0x170]
0x014139c1  mov      qword ptr [rsp + 0x210], rsi
0x014139c9  mov      rsi, qword ptr [rsp + 0x1c0]
0x014139d1  mov      qword ptr [rsp + 0x208], rsi
0x014139d9  mov      qword ptr [rsp + 0x220], 1
0x014139e5  mov      qword ptr [rsp + 0x218], rdx
0x014139ed  mov      rsi, qword ptr [rsp + 0x158]
0x014139f5  mov      qword ptr [rsp + 0x230], rsi
0x014139fd  mov      rsi, qword ptr [rsp + 0x1a8]
0x01413a05  mov      qword ptr [rsp + 0x228], rsi
0x01413a0d  mov      qword ptr [rsp + 0x240], 1
0x01413a19  mov      qword ptr [rsp + 0x238], rdx
0x01413a21  mov      rdx, qword ptr [rsp + 0x178]
0x01413a29  mov      qword ptr [rsp + 0x250], rdx
0x01413a31  mov      rdx, qword ptr [rsp + 0x1c8]
0x01413a39  mov      qword ptr [rsp + 0x248], rdx
0x01413a41  lea      rax, [rsp + 0x80]
0x01413a49  lea      rbx, [rsp + 0x1d8]
0x01413a51  mov      ecx, 8
0x01413a56  mov      rdi, rcx
0x01413a59  call     0x6b0a0
0x01413a5e  mov      qword ptr [rsp + 0x1b8], rax
0x01413a66  mov      qword ptr [rsp + 0x168], rbx
0x01413a6e  xor      eax, eax
0x01413a70  mov      rbx, qword ptr [rsp + 0x2f0]
0x01413a78  mov      rcx, qword ptr [rsp + 0x2f8]
0x01413a80  call     0x6bac0
0x01413a85  mov      rdi, rcx
0x01413a88  mov      rcx, rbx
0x01413a8b  mov      rbx, rax
0x01413a8e  lea      rax, [rip + 0x77b96b]   ; bytes=b'@\x08\x1d@\x01\x00\x00\x00\xc0\xef\xd2@\x01\x00\x00\x00`y\x01@\x01\x00\x00\x00'
0x01413a95  call     0x253940
0x01413a9a  mov      qword ptr [rsp + 0x180], rax
0x01413aa2  mov      qword ptr [rsp + 0x1d0], rbx
0x01413aaa  xor      eax, eax
0x01413aac  mov      rbx, qword ptr [rsp + 0x1b8]
0x01413ab4  mov      rcx, qword ptr [rsp + 0x168]
0x01413abc  nop      dword ptr [rax]
0x01413ac0  call     0x6bac0
0x01413ac5  mov      rdx, qword ptr [rsp + 0x180]
0x01413acd  mov      rdx, qword ptr [rdx + 0x38]
0x01413ad1  mov      rdi, rcx
0x01413ad4  mov      rcx, rbx
0x01413ad7  mov      rbx, rax
0x01413ada  mov      rax, qword ptr [rsp + 0x1d0]
0x01413ae2  call     rdx
0x01413ae4  mov      rdx, qword ptr [rsp + 0x180]
0x01413aec  mov      rdx, qword ptr [rdx + 0x30]
0x01413af0  mov      rax, qword ptr [rsp + 0x1d0]
0x01413af8  xor      ebx, ebx
0x01413afa  xor      ecx, ecx
0x01413afc  mov      rdi, rcx
0x01413aff  nop      
0x01413b00  call     rdx
0x01413b02  mov      rdx, qword ptr [rip + 0x1b9da6f]   ; bytes=b'`\x99\x00\x00\xdd\x9c\x00\x00$\xc0\x0b\x05\xe0\x9c\x00\x00n\x9e\x00\x00$\xc0\x0b\x05'
0x01413b09  mov      rdi, rcx
0x01413b0c  mov      rcx, rbx
0x01413b0f  mov      rbx, rax
0x01413b12  mov      rax, rdx
0x01413b15  call     0x142620
0x01413b1a  test     rax, rax
0x01413b1d  jne      0x1413b26
0x01413b1f  lea      rax, [rip + 0x1c00bba]   ; bytes=b' \xe3\xe4\x00V\xe3\xe4\x00\x0c\xc0\x0b\x05`\xe3\xe4\x008\xe4\xe4\x00$\xc0\x0b\x05'
0x01413b26  mov      rsi, qword ptr [rsp + 0x1b0]
0x01413b2e  test     rsi, rsi
0x01413b31  jne      0x1413b3a
0x01413b33  lea      rsi, [rip + 0x1c00ba6]   ; bytes=b' \xe3\xe4\x00V\xe3\xe4\x00\x0c\xc0\x0b\x05`\xe3\xe4\x008\xe4\xe4\x00$\xc0\x0b\x05'
0x01413b3a  mov      r8, qword ptr [rsp + 0x160]
0x01413b42  cmp      rbx, r8
0x01413b45  jne      0x1413b96
0x01413b47  xor      ecx, ecx
0x01413b49  xor      edx, edx
0x01413b4b  jmp      0x1413bef
0x01413b50  lea      rax, [rip + 0x5b5979]   ; bytes=b'local_auth_replay_detect'
0x01413b57  mov      qword ptr [rsp + 0x190], rax
0x01413b5f  mov      qword ptr [rsp + 0x198], 0x1a
0x01413b6b  mov      byte ptr [rsp + 0x7f], 0
0x01413b70  mov      rdx, qword ptr [rsp + 0x2d0]
0x01413b78  mov      rax, qword ptr [rdx]
0x01413b7b  call     rax
0x01413b7d  mov      rax, qword ptr [rsp + 0x190]
0x01413b85  mov      rbx, qword ptr [rsp + 0x198]
0x01413b8d  add      rsp, 0x2d8
0x01413b94  pop      rbp
0x01413b95  ret      

===== fn_0x253940  [0x253940 - 0x2539c0] =====
0x00253940  cmp      rsp, qword ptr [r14 + 0x10]
0x00253944  jbe      0x253a6a
0x0025394a  push     rbp
0x0025394b  mov      rbp, rsp
0x0025394e  sub      rsp, 0x40
0x00253952  mov      qword ptr [rsp + 0x58], rbx
0x00253957  mov      qword ptr [rsp + 0x60], rcx
0x0025395c  mov      qword ptr [rsp + 0x68], rdi
0x00253961  nop      
0x00253962  lea      r8, [rip + 0x137]   ; bytes=b'I;f\x10vsUH\x89\xe5H\x83\xec H\x8bR\x08H\x8b\x02\xff\xd0H'
0x00253969  mov      qword ptr [rsp + 0x28], r8
0x0025396e  mov      qword ptr [rsp + 0x30], rax
0x00253973  lea      r8, [rip + 0x19502a6]   ; bytes=b'\x80\xbd]A\x01\x00\x00\x00\xa0\xbevA\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00'
0x0025397a  mov      qword ptr [rsp + 0x38], r8
0x0025397f  cmp      byte ptr [rip + 0x2dc0d9e], 0   ; bytes=b'$\xc0\x0b\x05 \xe7\xe4\x009\xea\xe4\x00\x00\xc0\x0b\x05@\xea\xe4\x00v\xea\xe4\x00'
0x00253986  jne      0x25398c
0x00253988  xor      eax, eax
0x0025398a  jmp      0x2539a3
0x0025398c  call     0x81b60
0x00253991  xor      eax, 1
0x00253994  mov      rcx, qword ptr [rsp + 0x60]
0x00253999  mov      rbx, qword ptr [rsp + 0x58]
0x0025399e  mov      rdi, qword ptr [rsp + 0x68]
0x002539a3  test     al, al
0x002539a5  je       0x253a19
0x002539a7  cmp      rcx, 0xe
0x002539ab  jl       0x253a56
0x002539b1  mov      rax, qword ptr [rsp + 0x28]
0x002539b6  lea      rdx, [rsp + 0x28]
0x002539bb  call     rax
0x002539bd  nop      dword ptr [rax]

===== fn_0x142620  [0x142620 - 0x1426a0] =====
0x00142620  cmp      rsp, qword ptr [r14 + 0x10]
0x00142624  jbe      0x14275f
0x0014262a  push     rbp
0x0014262b  mov      rbp, rsp
0x0014262e  sub      rsp, 0x78
0x00142632  mov      qword ptr [rsp + 0x90], rbx
0x0014263a  cmp      dword ptr [rax + 0x140], -1
0x00142641  jne      0x142685
0x00142643  mov      rdx, rax
0x00142646  movabs   rax, 0xaaaaaaaaaaaaaaab
0x00142650  mov      rsi, rdx
0x00142653  mul      rcx
0x00142656  shr      rdx, 1
0x00142659  lea      r10, [rdx + rdx*2]
0x0014265d  mov      r8, rcx
0x00142660  sub      rcx, r10
0x00142663  shl      rcx, 3
0x00142667  lea      r10, [rcx + 5]
0x0014266b  movabs   rax, 0xaaaaaaaaaaaaaaab
0x00142675  mov      rcx, rdx
0x00142678  mul      r10
0x0014267b  shr      rdx, 2
0x0014267f  lea      rdx, [rdx + rcx*4]
0x00142683  jmp      0x1426b8
0x00142685  lea      r10, [rcx + 2]
0x00142689  mov      r11, r10
0x0014268c  sar      r10, 0x3f
0x00142690  mov      rdx, rax
0x00142693  movabs   rax, 0xaaaaaaaaaaaaaaab
0x0014269d  mov      rsi, rdx
```

## 六、需要你输出

1. `x-sa-signature` 的**确切构造方式**：被签名字符串由哪些字段、按什么顺序、用什么分隔符拼成（元素 0..7 各自的确切内容）
2. 密钥使用的是 `SUPER_AGENT_LOCAL_SESSION_KEY` 原文还是其 `sha256`（或其它派生）
3. 摘要算法（HMAC-SHA256 / 其它）与最终文本编码（hex / base64 / base64url / 大小写）
4. 如果反汇编中存在我误判的对齐（尤其 `0x1413973`–`0x14139a0` 之间疑似跳转表数据），请指出正确边界并重新解读

## 七、约束

- 不能运行该二进制做交互式调试（服务需要特定 stdin 环境引导，调试器 attach 会挂起）
- 但可以要求我补充**任意地址范围**的反汇编、字符串、或实际运行时的寄存器/内存快照
