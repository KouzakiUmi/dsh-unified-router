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

- **当前轮带图**：Agent 任务需要单独上传步骤，本实现不伪造上传；带图请求仍走原
  `llm_utils_chat` 路径（受影响账号仍可能 4011）。历史轮次图片按占位文本纳入 prompt。
- **Max 模式与参数**：Agent 任务体按官方实测只发基础模型与 `reasoning_effort_level`；
  Max 窗口字段、`temperature`、`stop`、`max_tokens` 不在任务体里发送。模型目录、
  思考档位展示与旧通道保持不变。
- 工具循环通过下一次请求把 assistant 工具调用与 tool 结果摊平进 prompt 实现；工具
  名称支持 `client_<name>` 前缀还原与大小写/标点唯一匹配。

## 证据与回归

- 本机真实账号经 `TraeAdapter.stream` 端到端验证：文本回复「你好」；工具调用返回
  `get_weather` + `{"city":"北京"}`，收尾 `tool-calls`；请求序列首条
  `llm_utils_chat → 403` 后转 `create_agent_task → 200`。
- 回归：`test/trae-agent-task.test.mjs`（密封固定向量、请求头/请求体、参数合并、
  run_mcp 解包、403 回退、1 小时直连、任务请求级错误）。
- 协议参考：magpie-community/opencode-trae-auth 0.2.90（MIT）的 2026-12-16/21 实测实现；
  本实现按本项目结构原生重写，不引入外部依赖。