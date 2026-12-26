# TRAE CN 新版 Agent 任务通道（create_agent_task）

日期：2026-12-24。现象：TRAE 渠道聊天请求全部失败，实测 `POST /api/agent/v3/llm_utils_chat`
返回 HTTP 403 `{"code":4011,"message":"access_rejected [U002]"}`；同一账号、同一凭据在
官方客户端仍可正常对话。

## 根因

TRAE CN 自 2026-12-21 起对受影响账号的 `llm_utils_chat` 返回 4011，与账号、模型、
设备号形态和函数无关。官方客户端（Trae CN 3.4.38 / build 2.3.118797 起）已改走
`POST /api/agent/v3/create_agent_task`，并把请求体按客户端格式做了 AES-256-GCM 密封。
实测同账号用密封请求打 `create_agent_task` 返回 HTTP 200 与完整 SSE 文本/工具输出。

## 协议要点（2026-12-24 本机账号实测）

- 端点：`{agentHost}/api/agent/v3/create_agent_task`（`agentHost` 仍为
  `https://trae-api-cn.mchost.guru`）。
- 头身份：`User-Agent: TraeClient/TTNet`，`X-App-Version` / `X-Ide-Version: 3.4.38`，
  `X-App-Version-Code` / `X-Ide-Version-Code: 20261124`，`X-Plugin-Channel` /
  `Package-Type: stable_cn`，`X-Harness: 1`，`X-Bridge-Transport: aha`，
  `X-User-Region: CN`，并带 `X-Custom-Trace-Id` / `Traceparent` /
  `X-Flow-Traceparent` / `X-Request-Id` / `X-Trae-Request-Id`。
- 请求体密封：`body = base64_std(nonce[12] || ciphertext || tag[16])`；
  AES-256-GCM 密钥为客户端内置 32 字节 key 的前 8 字节与随机 8 字节 salt 异或；
  `salt` 以 hex 放 `X-Request-Pin`，Unix 秒放 `X-Requested-At` 并作为 AAD。
  每次请求现生成 salt 与 nonce。
- 请求体：`agent_type/function = solo_agent`，`agent_version: v3`，
  `config_name` / `model_name` 为基础模型名（不把 `__dev` / `__max` 后缀当模型 ID）；
  系统提示写进 `raw_rules`（`SYSTEM_INSTRUCTIONS.md`, `always_apply`）与
  `render_context.variables.custom_agent_prompt`；整个会话摊平成单条 prompt
  （`query` 与 `user_input`）；工具映射为 MCP 服务器 `client`
  （`mcp_tool_list` / `mcp_tool_name`）；推理档位放 `reasoning_effort_level`。
- 响应事件：`thought`（`reasoning_content` 为思考、`thought` 为正文）、`tool_call`
  （`toolcall_id` / `tool_name: run_mcp` / `arguments`）、`token_usage`、
  `turn_completion`、`error`。`run_mcp` 的参数 `{server_name, tool_name, args}`
  需还原为声明里的工具名与参数对象。

## 适配器接线

- 只有当 `llm_utils_chat` 返回 4011 且 HTTP 状态是 403 或 200（SSE `error`）时才尝试
  Agent 任务；429 的 4011 仍按原频控/限制路径处理。
- 任务成功后再遇到该账号的请求时，1 小时内优先走 Agent 任务；任务失败则回到
  `llm_utils_chat`（账号级 4011/额度/凭据/5xx 清掉优先标记，本次请求级拒绝不清）。
- `llm_utils_chat` 已产出任何 chunk 后失败不回退，避免重复计费/重复工具调用。
- 任务拒绝本次请求（例如 4001）时透出它自己的错误码，不拿旧的 4011 覆盖。
- 账号级优先标记只存内存（1 小时），进程重启后首条请求会重新探测一次。

## 已知边界

- **图片输入**：当前轮内联图片先走 `get_resource_upload_url` → 对象存储 PUT →
  `commit_resource_upload_result`，再把资源 ID 写入 `query` 与 `user_input`；历史轮次
  图片按占位文本纳入 prompt。上传失败或远程 URL 无法上传时回退 `llm_utils_chat`。
- **Max 模式与参数**：Agent 任务体按官方实测只发基础模型与 `reasoning_effort_level`；
  Max 窗口字段、`temperature`、`stop`、`max_tokens` 不在任务体里发送。模型目录、
  思考档位展示与旧通道保持不变。
- 工具循环通过下一次请求把 assistant 工具调用与 tool 结果摊平进 prompt 实现；工具
  名称支持 `client_<name>` 前缀还原与大小写/标点唯一匹配。
- **缓存回读**：Agent 任务结束后按独立 `task.session_id` 读取商业用量记录，用
  `cache_read_token` 补齐 SSE 缺失的缓存计数；多模型调用按首帧 prompt 比例分摊。

## 证据与回归

- 本机真实账号经 `TraeAdapter.stream` 端到端验证：文本回复「你好」；工具调用返回
  `get_weather` + `{"city":"北京"}`，收尾 `tool-calls`；请求序列首条
  `llm_utils_chat → 403` 后转 `create_agent_task → 200`。
- 回归：`test/trae-agent-task.test.mjs`（密封固定向量、请求头/请求体、参数合并、
  run_mcp 解包、403 回退、1 小时直连、任务请求级错误）。
- 协议参考：magpie-community/opencode-trae-auth 0.2.90–0.2.93（MIT）的实测实现；
  本实现按本项目结构原生重写，不引入外部依赖。

## 2026-12-26 网关变化与实现边界

本机 5 个未过期账号复测：`llm_utils_chat` 与 `create_agent_task` 均返回 HTTP 403 /
4011；同一请求仅同时添加非空 `X-Helios` 与 `X-Medusa` 后，5/5 恢复 HTTP 200 SSE。
社区issue [#2998](https://github.com/magpie-community/plugins/issues/2998) 报告了相同现象。

上述对照仅记录插件请求的响应差异，无法据此确定官方客户端如何生成这两个字段。
默认路径仍按真实协议失败，不重放、不换设备伪装。

### TRAE 网关头（dsh-providers-hub 实现，默认关闭）

渠道分区的「TRAE 网关头（dsh-providers-hub 实现）」开关采用
[dsh-providers-hub](https://github.com/iJetLi/dsh-providers-hub) 的 TRAE 实现：开启后按该插件的
规则，用本次请求的 trace/span 自动生成 `X-Helios`（`1:<trace>:<span>`）与 `X-Medusa`
（`m<trace 前 16 位>`），与同请求的 `X-Custom-Trace-Id` / `Traceparent` 同源；只合并进
Agent 任务与非流式 JSON 接口的请求头，普通 SOLO 对话头不带。

- 默认关闭；关闭时不发送这两个头。
- 这两个值不是官方签名，由 dsh-providers-hub 的实现生成；是否使用由用户决定，后果自负。
- 界面明确提示：可能触发平台风控、限制调用或封号。
- 开关状态保存在本地 `automation.json`，不写入日志；共用模式不显示该开关。
- 旧版手动填写的 `traeGatewayHelios` / `traeGatewayMedusa` 字段不再读入或公开，开关状态原样沿用。

回归见 `test/trae-gateway-signature.test.mjs` 与 `test/trae-agent-task.test.mjs`。

官方 3.4.44（build 2.3.124243）静态核查确认：Windows 包通过 Aha DeviceService 注册设备，
再由 `metasecml.dll`/TTNet 原生层处理请求签名；Linux ARM64 包包含 `libsscronet.so` 的
`mssdk_dir`/`bypass_mssdk` 接口，但包内没有独立的 `libmetasecml.so` 或 `bdms.node`。
当前没有找到稳定、可跨平台调用的签名 API，因此不按平台猜测实现；后续只在官方 SDK 提供
真实可调用接口时接入，无模块环境明确降级。

### Linux ARM64 发行包复核（2026-12-26）

本地归档 `TRAE_CN-linux-arm64-3.4.44.tar.gz` 的 `resources/app/product.json`
标记为 TRAE_CN stable、Linux ARM64、3.4.44（2.3.124243）。
[官方桌面端系统要求](https://docs.trae.cn/ide_get-started-with-trae)列出了 Linux x64 和 ARM64。
本次仅核对 ARM64 桌面包。

直接从归档读取的两份同名网络库内容不同。下表中的摘要为 SHA-256 前 16 位。

| 归档路径 | 字节数 | 摘要 |
| --- | ---: | --- |
| `libsscronet.so` | 9,845,816 | `48a37998c7383efc` |
| `resources/app/modules/ai-agent/libsscronet.so` | 9,835,232 | `42e24204a47e4e34` |

归档目录只能证明两份文件随包分发。本次没有 Linux 桌面端同版本、同端点的运行记录，
无法确定推理请求实际使用哪份库、是否发送上述字段及其取值来源。Windows 的组件信息、
社区请求结果和 Linux 包中缺少某个独立文件，都不能证明 Linux 客户端使用随机值或省略签名。

### 官方 CLI 个人版与 ACP 实测（2026-12-26）

本次独立验证官方运行时能否直接接收请求。使用[官方安装程序](https://docs.trae.cn/cli_get-started-with-trae-cli)
下载 public stable 0.226.0 的 Linux ARM64 离线包，校验发行清单 SHA-256 后在临时目录运行。
CLI 使用独立的用户目录和空工作区。插件账号池没有参与登录和请求。

| 检查 | 实测结果 |
| --- | --- |
| 未登录的 ACP v1 | `initialize` 只列出三种企业登录方式，`session/new` 返回需要认证。 |
| 官方个人登录 | CLI 的 app-server 支持 `traePersonalBrowser`。用户本人在官网完成授权后，`account/read` 确认个人身份，`account/plan/read` 的账号与登录账号一致。 |
| 登录后的 ACP | 登录方式清单仍只有企业选项，但 `session/new` 已能复用个人会话。CLI 的 `model/list` 和 ACP 的模型选择器均返回 26 个选项，含 Auto。 |
| 默认 Auto | 一次最小文本请求，返回通用请求失败，未收到正文。没有足够证据进一步归因。 |
| 固定模型 | `session/set_config_option` 确认选中 `DeepSeek-V4.1-Flash` 后，另一次最小文本请求被拒，CLI 明确提示需要会员权益。 |

两个请求均由用户单独授权。未自动重试或换号，测试后退出临时登录。未核实实际扣费。
两次 ACP 错误都没有给出业务码 `4011`。不能据此判断桌面推理接口的签名状态，也不能把 CLI
的会员限制套用在桌面版上。

[TRAE CLI 概述](https://docs.trae.cn/cli_about-trae-cli)列出的个人版适用套餐为 Lite、Pro、Pro+ 和 Ultra。
[ACP](https://docs.trae.cn/cli_agent-client-protocol) 允许客户端调用官方 Agent 会话。
接入评估须分别核实登录身份、CLI 使用权益和实际推理结果。仅凭登录成功或模型出现在目录中，
无法确认当前账号能通过 CLI 推理。尚未验证有 CLI 权益的账号能否完成推理和 DSH 工具往返。
