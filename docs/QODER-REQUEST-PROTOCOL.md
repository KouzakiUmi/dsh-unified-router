# Qoder / 千问办公加密推理请求协议（纯 JS 实现）

> 2026-12 起，本插件不再随包分发 Qoder 官方客户端的 `qoder-auth-wasm.wasm`（298 KB，wasm-bindgen 产物，再分发许可不明确），改为纯 JS 复现它在推理链路里的全部行为。本文记录协议细节、实现位置、等价性证据与重新核对方法。
>
> 实现：`vendor/channel-pack/src/qoder-request.ts`（Qoder 中国版）、`lib/managed-providers/qwenwork-request.js`（千问办公）。两者算法相同，只有客户端身份常量不同。

## 1. 为什么替换

- 原实现直接调用 Qoder 官方客户端内嵌的 WASM 生成请求：`generate_runtime_auth_fields`（鉴权字段）、`qodercontext_new` + `qodercontext_prepareInferRequest`（请求信封）、`model_cache_decrypt`（离线核对目录缓存）。
- 该二进制的再分发许可不明确（NOTICE 曾把它单列为「不适用本项目 MIT」），且 WASM 的维护成本（导出面、内存泄漏、`memory.grow()` 后 detached buffer 崩溃）都高于收益。
- 2026-12 逆向确认：它在**推理请求**里只做编码与 COSY 鉴权，**没有任何需要提取的密钥**。请求体不是加密，鉴权字段用的是公开的 COSY 协议（RSA 公钥 + AES 对称密钥）。

## 2. 请求总览

| 项 | Qoder 中国版 | 千问办公 |
|---|---|---|
| Host | `api2.qoder.sh`（加密端点，**不是**公开的 `api2-v2.qoder.sh`） | `gateway.qwenwork.cn` |
| 路径 | `/algo/api/v2/service/pro/sse/agent_chat_generation` | 同左 |
| 查询串 | `?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1` | 同左 |
| 方法 | `POST` | 同左 |
| `Cosy-Version` | `1.2.9`（官方 CLI 1.2.9 身份） | `1.1.32` |
| `Cosy-ClientType` | `5` | `6` |
| `Cosy-Business-Product` | `cli` | `qoder_work` |
| `session_type`（请求体） | 默认 `qodercli`（国际版口径） | `qoder_work` |
| 响应 | 嵌套信封 SSE：`data:{"headers":…,"body":"<OpenAI chunk JSON>","statusCodeValue":200}` | 同左 |

请求体是**目录 key**（`qfmodel` / `dmodel` / `qwork` 等）对应的加密端点，不是公开 OpenAI 兼容端点的通用模型名 —— 这是「能拿到 Qwen3.8 系列」的原因。

## 3. 请求体编码（不是加密）

规则：

1. 明文 JSON 按 UTF-8 转字节，做**标准 base64**；
2. 设 `L = base64.length`、`n = floor(L / 3)`，切成三段 `[0, n)`、`[n, L-n)`、`[L-n, L)`，按**后、中、前**顺序拼接；
3. 每个 base64 字符换成自定义字母表里的同索引字符；
4. padding 的 `=` 换成 `$`。

```ts
const BODY_ALPHABET = '_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!'
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function encodeInferBody(plaintext: string): string {
  const b64 = Buffer.from(plaintext, 'utf8').toString('base64')
  const n = Math.floor(b64.length / 3)
  const reordered = b64.slice(-n) + b64.slice(n, -n) + b64.slice(0, n)
  let out = ''
  for (const ch of reordered) {
    out += ch === '=' ? '$' : BODY_ALPHABET[BASE64_ALPHABET.indexOf(ch)]
  }
  return out
}
```

**没有密钥、没有随机 IV**：同一明文永远得到同一输出。实测样本（与 WASM 输出逐字节一致）：

| 明文 | body |
|---|---|
| `a` | `$p$#` |
| `ab` | `$SB#` |
| `abc` | `MSK#` |
| `abcd` | `$$KMD_#S` |
| `hello` | `q$FruHPH` |
| `hello world` | `YuHp$Hq&J(WPHFru` |
| `A`×16 | `pagdpp$$pagdpagdpagdpagd` |

> 早期实现把这个变换误认为「WASM 加密」，因此把 WASM 视为不可替代的黑盒。实际它只是编码：服务端按同一规则反转即可解析。

## 4. COSY 签名

```
Authorization: Bearer COSY.<payloadB64>.<sig>
sig = md5(payloadB64 + '\n' + cosyKey + '\n' + date + '\n' + 编码后body + '\n' + pathSig)
```

- `payloadB64` = base64(`{"version":"v1","requestId":"<uuid>","info":"<encrypt_user_info>","cosyVersion":"<版本>","ideVersion":""}`)，字段顺序与官方一致（服务端只验签，不关心顺序，但保持一致便于排查）。
- `cosyKey` = 请求头 `Cosy-Key`（见 §5 的 RSA 密文，base64）。
- `date` = 秒级 Unix 时间戳（请求头 `Cosy-Date`）。
- `pathSig` = 去掉 `/algo` 前缀的路径：`/api/v2/service/pro/sse/agent_chat_generation`。
- **签名覆盖的是编码后的 body**，不是明文 —— 用明文算签名会 403。

与 `vendor/channel-pack/src/qoder-cosy.ts` 的 `signRequest` 同式（实测：用同一份 payload/cosyKey/date/body/path 计算，JS 结果 == WASM 生成的签名）。

## 5. 运行时鉴权字段（`generate_runtime_auth_fields`）

输出 `{ encrypt_user_info, key }`，并用在 `Cosy-Key` 头与 `Authorization` 载荷里。**每次 `create` 生成一份**，同一实例的多次 `prepareInfer` 复用它（两个渠道的调用点都是「每请求 create 一次」，等价于每请求一份）。

### 5.1 tempKey（每 `create` 一份）

```
随机 16 字节 → 整串倒序 → 设置 UUID v4 版本位（第 7 字节 0x40）与变体位（第 9 字节 0x80）
→ 32 位小写 hex → 去横线 → 取前 16 个字符（ASCII 16 字节 = tempKey）
```

> 倒序是官方实现的字节序（`Uuid::new_v4` 之后按内存序取），不是 UUID 标准文本顺序；这一步不影响服务端解密，但保持等价便于逐字节核对。

### 5.2 `encrypt_user_info`（身份）

```
明文 = JSON.stringify({
  uid, security_oauth_token,
  organization_id: 实际值或 '',
  organization_tags: 实际数组或 [],
  data_policy_agreed: 布尔
})
                                  // 字段顺序是协议的一部分
密文 = AES-128-CBC(key = tempKey, IV = tempKey, PKCS7 填充)
encrypt_user_info = base64(密文)
```

WASM 导出**不解析 JSON**：它加密的是调用方传入的原字符串。桥接方（`buildAuthFieldsPlaintext`）按上面的字段顺序构造，两者等价。

### 5.3 `key`（RSA 密文）

```
key = base64( RSAES-PKCS1-v1_5(1024 位公钥, tempKey 的 16 ASCII 字节) )   // 128 字节 → 172 字符
```

- 公钥是**公开算法的一部分**（与 `qoder-cosy.ts` 同一把），不是本机私钥。
- 填充：`EM = 0x00 || 0x02 || PS(109 字节非零随机) || 0x00 || M(16 字节)`；Rust 侧 PS 一次随机填充，遇 0 逐字节重试；Node 的 `publicEncrypt(..., RSA_PKCS1_PADDING)` 行为等价。
- **不是 OAEP**。WASM 里虽然出现过 `RSA-OAEP encrypt failed` 字符串，但那是 `profile_encrypt` 等未接入功能的代码路径。

## 6. 请求头（`prepareInfer` 显式返回的部分）

| 头 | 值 |
|---|---|
| `Accept` | `text/event-stream` |
| `Authorization` | `Bearer COSY.<payloadB64>.<sig>` |
| `Cache-Control` | `no-cache` |
| `Connection` | `keep-alive` |
| `Content-Type` | `application/json` |
| `Cosy-Business-Product` | 产品 metadata（Qoder `cli` / 千问办公 `qoder_work`） |
| `Cosy-Business-Type` | `agent` |
| `Cosy-ClientType` | `5`（Qoder）/ `6`（千问办公） |
| `Cosy-Data-Policy` | `agree` / `disagree`（取 `data_policy_agreed`） |
| `Cosy-Date` | 与签名相同的秒级时间戳 |
| `Cosy-Key` | §5.3 的 RSA 密文 |
| `Cosy-MachineId` | 凭据里的 `machine_id`（原样） |
| `Cosy-MachineToken` | 同上（WASM 侧就是原样透传） |
| `Cosy-MachineType` | `5`（固定常量，**不是**设备派生值） |
| `Cosy-Scene` | `assistant` |
| `Cosy-User` | 凭据 `uid` |
| `Cosy-Version` | 见 §2 |
| `Login-Version` | `v2` |
| `X-Model-Key` | 目录 key（如 `qwork`） |
| `X-Model-Source` | `system`（默认） |
| `Cosy-Organization-Id` | 组织 id（**有值才发**；个人版不发） |
| `Cosy-Organization-Tags` | 组织标签，逗号分隔（**数组非空即发**；`['']` 会产生值为空的头，与 WASM 一致） |

> 上表是 `prepareInfer` 返回的头。**调用方还会追加渠道自己的头**：
> - 千问办公（`qwenwork.js` 的 `sendInfer`）：`User-Agent: qoderwork/<版本>`、`X-QwenWork-Version` / `-Release-Version` / `-Build` / `-Platform` / `-Arch` / `-Channel` / `-App-Mode`（7 个）与 `x-internal-model-key`。
> - Qoder 中国版（`qoder-adapter.ts`）：在原样透传 `prepared.headers` 之外由账号池/适配器补充鉴权与追踪头。
>
> 这些追加头不属于本协议的核心签名面，但排查请求形态时要一起看。

> 组织字段：实测 WASM 在 `organization_id='org'`、`organization_tags=['a','b']` 时发 `Cosy-Organization-Id: org` 与 `Cosy-Organization-Tags: a,b`；无组织时两个头都不发。本插件按值决定是否发送（个人版通常不发）。组织信息同时会进入身份 JSON。

## 7. 与 WASM 的等价性证据

| 项目 | 方法 | 结果 |
|---|---|---|
| 请求体 | 14 个样本（ASCII、中文、emoji、1KB JSON）对比 WASM 输出 | 逐字节一致 |
| 签名 | 用 JS 重算 WASM 生成的签名 | 完全一致 |
| `encrypt_user_info` | 受控随机源 + AES-128-CBC 解密 | 完整还原明文 JSON（含数组与布尔） |
| `key` | 受控随机 + 手动模幂（`EM^e mod n`） | **MATCH**（PKCS#1 v1.5，M = tempKey，PS 正序） |
| 请求头 | 键集合与取值对比 WASM 探针 | 一致 |

回归用例：`test/qoder-request.test.mjs`（body 编码样本、鉴权字段长度/确定性、两渠道 URL 与头部形状）。

## 8. 实现位置与调用关系

```
Qoder 中国版
  src/backend.ts → vendor/channel-pack/src/qoder-adapter.ts
    → qoder-request.ts（QoderEncryptedInfer.create / prepareInfer）
    → 出站：加密端点（本文）

千问办公
  lib/managed-providers/qwenwork.js（sendInfer）
    → qwenwork-request.js（QwenworkEncryptedInfer.create / prepareInfer）
    → 出站：gateway.qwenwork.cn（本文）
```

两个模块的公开 API 与旧实现完全一致：`create({ user, machineId, metadata, host, clientVersion? })`、`prepareInfer(ask) → { url, headers, body }`、`dispose()`（空操作，仅为兼容旧调用点）。`metadata`（`client_type` / `business_product` / `business_type` / `scene`）在 **Qoder 侧必填**（决定 `Cosy-ClientType` 等头）；千问办公侧没有该参数，固定为 `6` / `qoder_work` / `agent` / `assistant`。

**已移除的导出**：`decryptModelCatalog`（原 `model_cache_decrypt`，仅用于离线核对目录缓存，仓库里没有调用点）、`__testing.wasmPath`。

## 9. 重新核对方法

上游升级协议时（本插件不会自动跟随，需人工核对），按以下顺序复核：

1. **body 编码**：取 `encodeInferBody('hello')`，与官方客户端新版抓包对比；规则只依赖 base64、`floor(L/3)` 与字母表。
2. **签名**：核对 `md5(payloadB64\ncosyKey\ndate\nbody\npathSig)` 公式与 `pathSig` 的 `/algo` 前缀处理。
3. **鉴权字段**：解密 `encrypt_user_info`（用 `Cosy-Key` 对应的 tempKey —— 若手中没有私钥，改用受控随机源的 WASM 探针复核），确认 AES 模式/IV/明文字段顺序。
4. **RSA**：确认仍是 PKCS#1 v1.5 且明文是 tempKey 16 字节；若上游换成 OAEP，需同步改 `publicEncrypt` 的 padding 常量与 hash。
5. **头部**：逐项对比 §6 表；`Cosy-MachineType` / `Cosy-Scene` / `Login-Version` 最容易漏。

## 10. 边界与风险

- **服务端接受度**：本地只能证明与旧客户端**逐字节同构**；真实网络请求需要账号，按发布前的实测清单跑一轮 Qoder / 千问办公对话即可确认。
- **model_cache_decrypt 已移除**：它只用于离线核对官方目录缓存，插件从未在生产路径调用；若以后要做目录核对，改为读取官方缓存文件的明文或按需再逆向。
- **版本常量**：`Cosy-Version` 与 metadata 是硬编码的客户端身份；上游调整版本门（例如升到 1.1.5x）时，先看是否需要同步，不要盲目跟版本号。
- **千问办公与 Qoder 共用算法但身份不同**：`client_type`、`business_product`、`session_type`、版本号按渠道区分，不要互相套用。
- **组织身份**：头已实现（`organization_id` 非空发 `Cosy-Organization-Id`、标签数组非空发 `Cosy-Organization-Tags`，`['']` 会发空值头，与 WASM 一致）。本插件只接个人版；接组织账号时另需核对服务端是否要求组织头。

## 11. 附：与旧 WASM 的对照速查

| 旧 WASM 导出 | 本插件用途 | 替代 |
|---|---|---|
| `generate_runtime_auth_fields` | 鉴权字段 | §5 纯 JS（AES + RSA） |
| `qodercontext_new` + `qodercontext_prepareInferRequest` | 请求信封 | §3–§6 纯 JS |
| `model_cache_decrypt` | 离线核对（无调用点） | 已移除 |
| `qodercontext_prepareRequest` / `refreshAuthFields` / `credential_storage_*` / `profile_encrypt` / `build_httpdns_url` | 未接入 | 不实现 |
