# TeleAgent 客户端架构总览

2026-12-12 · 三份专项文档的合并索引与结论汇总

## 文档关系

| 文档 | 内容 |
| --- | --- |
| [直连云端签名](TELEAGENT-DIRECT-CONNECT.md) | 签名算法、八个请求头、实测验证结果 |
| [客户端架构](TELEAGENT-CLIENT-ARCHITECTURE.md) | asar 静态分析：进程拓扑、配置注入、凭据链路、目录同步 |
| [AIS 架构](TELEAGENT-AIS-ARCHITECTURE.md) | ais.exe 静态逆向：出站 HTTP 面、gRPC 服务面、内部任务流 |

三份互为补充：客户端文档回答「配置与凭据怎么来」，AIS 文档回答「请求怎么发出去」，直连文档回答「怎么自己发同样的请求」。

## 一、进程拓扑

```text
Electron 主进程（main.jsc 字节码，集中保管 token）
├── super-agent-code   Go，本地 HTTP 127.0.0.1:<动态端口>，stdin 帧喂配置
└── ais                Go，npipe \\.\pipe\teleagent-ais 提供 gRPC

Electron 渲染进程（dist/assets/main-*.js）
└── 不直连内核，全部经主进程 aisTransport IPC 桥转发
```

`SERVER_PORT` 是动态分配，4397 只是观测到的实例值，不是固定端口。

## 二、两套互不相干的签名体系

这是最容易踩的坑。**用错一套必然全部失败**。

| | 本地 runtime | 云端 |
| --- | --- | --- |
| 函数 | `prepareRequest`（`0x140c24200`） | `signServiceRequest`（`0x140f82920`） |
| 头名 | `x-sa-sign-version` / `x-sa-timestamp` / `x-sa-nonce` / `x-sa-signature`（**小写**） | `X-SuperAgent-*`（**大写驼峰**） |
| 版本串 | `local-v1` | `superagent-auth-v1` |
| 输出 | **base64** | **hex** |
| nonce | crypto/rand 12 字节手工 hex（24 字符） | UUID v4 |
| 签名串 | `local-v1\n{METHOD大写}\n{path}\n{ts秒}\n{nonce}` | 两段式，含 `sha256(body)` 与 `RequestURI` |
| 密钥 | `AIS_RUNTIME_LOCAL_SESSION_KEY`（缺省常量 `ais-local-session-key`） | JWT 第 3 段 |
| 通道 | 127.0.0.1 本地特权 HTTP | agent.teleai.com.cn |

**xref 扫描证实两组头互不交叉**：本地流量绝不带 `X-SuperAgent-*`，云端流量绝不带 `x-sa-*`。

本地那套**不包含 body 哈希**（`prepareRequest` 里没有 `sha256.Sum256` 调用），云端那套才有。

## 三、配置注入链路

`defaultProvider` 是**主进程字节码内的内置构造**，不是云端下发：

```jsonc
{
  "NewApi": {
    "options": { "baseURL": "<relay>", "headers": { /* X-Runtime-Env 等 */ } },
    // useSuperAgentAuth 标记 —— 用 super-agent 凭据体系签名
    "models": { "chat-nano": …, "chat-lite": …, "tele-safety-answer": … }
  }
}
```

`baseURL` 可被 `user-agent-config.json` 的 `llmBaseUrl` / `apiBaseUrl` 覆盖。

**冷启动只有 3 个种子模型**，日志原文「Spawn NewApi models with system seeds only (catalog applied via interface update)」。真实目录走双通道汇合：

```text
启动种子 → TELEAGENT_CONFIG_CONTENT（stdin 帧）→ 内核
运行时目录 → model-options 接口 → modelCatalogReconcile 归一化
          → gRPC providerConfig.patchGlobalConfigJson → provider.NewApi.models
```

另有内置特殊渠道：`tianyi-token-plan`（`https://wishub-x6.ctyun.cn/v1`）、`ct-xinghai`。

## 四、凭据链路

主进程集中保管 token，渲染端不落盘（persist 只存 `kmsNextRefreshAt` / `user` / `lastAutoLoginDate`）。磁盘上是 owner 目录的 `auth.json`，用 `safeStorage`（Windows 即 DPAPI）加密。

传给两个 Go 子进程走**两条完全不同的路**：

| 子进程 | 方式 |
| --- | --- |
| super-agent-code | AES-256-GCM 加密的 `SUPER_AGENT_AUTH_STATE`，`key = sha256(sessionKey)`，随机 IV，base64url |
| ais | 明文 boot handoff，经 pipe 信封（`boot_token` / `user_token` / `device_id` / `install_id` 双写驼峰与蛇形） |

每个登录用户有独立 owner 目录与运行时，切换账号经 `owner:relaunch` 重启。

## 五、不过统一签名器的出站路径

这些**不从 `signServiceRequest` 走**，如果排查失败要注意区分：

- memory sync（`AIS_MEMORY_SYNC_BASE_URL`，`/api/v1/user-snapshot`）
- skillhub / experthub（`AIS_SKILL_HUB_URL` / `AIS_EXPERT_HUB_URL`）
- union 联邦（`AIS_UNION_ENDPOINT`）
- activity / analytics
- 视频下载（按签名 URL 下载）

另有 `x-superagent-forward` 前缀头机制：前端桌面端可经 gRPC metadata 把云端身份头转发进 AIS，`requestmeta.ForwardHeaders.Apply`（`0x1407d3ae0`）原样透传到出站 HTTP。**身份头可能来自上游调用方而非 AIS 自己生成**。

## 六、对插件实现的直接结论

1. **直连只需一套签名** —— 云端那套，已在 [直连文档](TELEAGENT-DIRECT-CONNECT.md) 验证通过
2. **不需要先启动官方客户端** —— 这是直连相对 AIS 路线的核心优势，也是选它的原因（AIS 的 npipe 是 Windows 专有）
3. **模型目录要接两处** —— 种子目录与云端目录，只接一个会缺模型
4. **凭据只需 token + installId + deviceId** —— 这三个值撑起全部八个头
5. **`useSuperAgentAuth` 是设计意图的说明** —— 官方内核本身就是用这套签名体系，我们复刻的不是绕过

## 七、尚未验证

- 流式响应（SSE）的格式与终止条件
- token 跨过期周期的续期
- 计费是否实际扣减（现在签名通了，具备实测条件）
- 额度查询入口

## 附：分析产物

三份文档的原始反汇编脚本在 `.tmp-ais/`（已加入 `.gitignore`，不入库）：

- `parse_functab.py` — pclntab 解析
- `disasm.py` — 指定地址反汇编
- `anastr.py` / `extract_strings.py` — 字符串提取

关键技巧：`VA = 0x140001000 + entryoff`，`entryoff` 是相对 `.text` 起点的偏移，漏掉 `0x1000` 会错位一整轮。