# TRAE CN 桌面 Agent 线协议：`CreateAgentTask` 与 V5 静态边界

本机安装的 Rust `harness.dll`（355,231,632 字节；文件修改时间 `2026-12-09T07:45:24Z`）保留了两套 Agent 路径：源码中的 **V4** 实现调用 `/api/agent/v3/create_agent_task` 等接口；另有 `/api/agent/v5/generate` 等新实现。本次可复现的任务创建走 **V4 实现、V3 URL、JSON 请求、SSE 响应**，而非 V3 `llm_utils_chat` 短辅助接口，也不是 OpenAI Chat Completions。

**实现状态：已能构造受测配置下的创建请求，并读出 `task_created`；尚不能据此实现完整可用的推理与工具循环。** 任务成功样本随后在内部模型调用处产生 SSE `error`（`code: 4011`、`message: "rate limit"`）；用户确认同一账号在官方桌面能正常推理，因此不能把 4011 解释为该账号的普遍限制。本次缺少成功的第三方推理样本，仍无法确定是会话状态、输入内容还是上游对调用方的分类造成分流。V5 `generate` 的公网探针返回网关 502，未取得 V5 业务层请求/响应样本。

证据分三类：**实测**＝同一任务主代理的脱敏 HTTP/SSE 观测；**静态**＝本机样本的字符串或明确机器码引用；**推断**＝静态线索能解释的候选，尚未在 HTTP/SSE 中核实。以下 `0x…` 都是该 DLL 的**文件字节偏移**，不是运行时地址。静态只读分析采用固定白名单和定向 PE 段交叉引用；本子任务没有运行桌面、发送上游请求、读取账户数据或导出响应原文。

## 1. 线路与序列化

| 线路 | 请求 | 响应 / 证据 |
|---|---|---|
| `/api/agent/v3/create_agent_task` | **实测**：`POST` JSON；解码错误使用 Go 类型名 `CreateAgentTaskRequest`。 | **实测**：HTTP 200 后使用 `event:` / `data:` SSE，已观察的 `data:` 是 JSON。业务错误可以出现在成功 HTTP 状态后的 `error` 事件中。**静态**：路由 `0x11a2b64b`，V4 `cloud_client.rs` `0x11a203b6`，`create_task` `0x11a20a0b`。 |
| `/api/agent/v5/generate`、`invoke`、`compact`、`stop` | **静态**：路由分别为 `0x108b07c8`、`0x108b07de`、`0x108b07f2`、`0x108b0807`，由同一机器码函数 `0x089aee70` 引用；`invalid IDL request headers` `0x108b1758`、`invalid V5 wire payload` `0x108b1cd7`。**未知**：实际 `Content-Type`、正文编码及 IDL 映射。 | **静态**：`v5/src/stream.rs` `0x108b69b8`，紧随其后的共享重试诊断 `stream ended without completion event` `0x108b71c8`，支持使用 SSE 相关基础设施的判断，但未证实 V5 的实际帧格式。 |
| `/api/agent/v5/report_traces` | **静态**：与 `application/x-protobuf` (`0x11bc3feb`) 同时被函数 `0x0dc64c10` 引用；该函数另引用 `gzip` (`0x11bc3fae`) 及 `Content-Type`/`Content-Encoding` (`0x11bc4467`)。 | **与 Generate 分开**：这是追踪上报端点，不能用它判断 V5 聊天请求使用 Protobuf。 |

未检出 `thrift`、`TCompactProtocol`、`TBinaryProtocol`、`application/x-thrift`、`application/protobuf` 或 `messagepack`；`serde_json` 和若干 `application/json` 字面量广泛存在，但不能由此确定 `generate` 的线格式。V5 `compact` 同时是操作名，不是 Thrift Compact 的证据。结论：**创建接口的 JSON + SSE 已实测；V5 Generate 是未定的 IDL/wire 契约，现有证据不足以在 JSON、Protobuf 或其他编码之间定论。**

## 2. `CreateAgentTaskRequest`

### 2.1 实测必填项和成功创建组合

空请求以及逐字段补齐触发过的错误形式为 `missing required parameter expr_path=<field>`，有些不匹配的 JSON 类型会触发 `cannot unmarshal … into Go struct field CreateAgentTaskRequest.<field> of type …`。下表记录观察到的配置，不把某次成功样本的所有字段误写成普遍必填。表中身份相关字段只有名称和类型。

| JSON 字段 | 类型 | 必填性 / 已观测含义 |
|---|---|---|
| `conversation_id` | string | 实测必填；送测为 UUID 形状，未核实服务端是否强制 UUID。 |
| `session_id` | string | 实测必填；送测为 UUID 形状，未核实服务端是否强制 UUID。 |
| `user_id`、`device_id` | string | 两者分别实测必填。 |
| `agent_type` | string | 实测必填；创建成功样本用 `solo_agent`。DLL 还列有 `solo_agent_remote` (`0x11c1de7d`) 与 `cloud_assistant` (`0x11c1df27`)，两者不是已验证的同配置替代值。 |
| `model_name` | string | 实测必填；成功样本用 `Doubao-Seed-Code__dev`。不得把这个后缀规则推广到其他模型。 |
| `config_name` | string | 实测必填；上述成功样本用裸名 `Doubao-Seed-Code`。 |
| `ide_version` | string | 实测必填；样本为 `3.4.32`。与服务端配置错误中的独立 `VersionCode` 不是同一字段。 |
| `user_input` | object | 实测必填；Go 嵌套类型错误带 `ideagent` 命名空间。下方是可通过创建的文本形状；内部每个键的缺省语义未逐项删除验证。 |
| `plugin_channel` | string | 可缺席到参数检查后的配置查找阶段；缺席在配置错误中体现为 `PluginChannel:null`。受测成功组合含 `icube-ai`。Rust 中有键名 `0x0fdf12b2`，没有 `icube-ai` 字面量；`icube_ai` 和 `trae_desktop` 的命中不足以证明是同一请求值。 |
| `agent_version` | string | 成功样本为 `"v3"`；字段键 `0x0fdf122d`。 |
| `config_source` | integer | 成功样本为 `1`；字段键 `0x0fdf1220`。枚举全表未确认。 |
| `is_custom_model` | boolean | 成功样本为 `false`；字段键 `0x0fdf12d8`。 |
| `provider` | string | 成功样本为 `""`；字段键 `0x0fdf12f3`。 |
| `mode_type` | integer（推断于 JSON；实测服务端配置项是数字） | `ModeType:0` 出现在配置错误；键 `0x0fdf134c`。没有观察到完整枚举，也未区分服务端默认值和零值。 |

实测能够通过此阶段的纯文本形状（删去示例中与类型无关的外层字段）：

```json
{
  "user_input": {
    "id": "<message-id>",
    "messages": [
      { "type": "text", "text_content": "<text>" }
    ]
  }
}
```

`type`、`text_content` 还出现在同一静态函数 `0x08a07c90` 的字符串引用中（`0x108b43c0`、`0x108b43c4`）。同一区域以及另一处 `UserMessage` 类型邻域都出现 `reference_id` (`0x108b43d8`、`0x11c4843c`)；这是消息级引用键候选，引用对象的来源、字段类型及可选性待验证。已观测的是 **`user_input.messages`**，而非顶层 OpenAI 风格 `messages`。`render_context` 静态出现在含 `user_input` 的创建请求字段簇，却未核实它也可内嵌于 `user_input`。`biz_context` 在附近的请求相关代码 (`0x108b42f6`) 有命中，但不足以确认其父对象；全样本有多组通用 `references`，不能把它当作创建请求已知键。包含图片、引用、附件的更多 `messages` 变体未验证。

### 2.2 可选项和未定项

下表字段名来自多个重复的序列化邻域，例如 `0x0fdf11c7–0x0fdf1368`、`0x0fc8236d–0x0fc824f9`、`0x0fe5a995–0x0fe5aaf6`。这里的**类型是推断，必填性未独立验证**；同一簇出现的更长字段不拆作短别名，例如 `force_tool_calls` 不单独当作 `tool_calls` 的证明。

| 候选键 | 推断类型 / 嵌套 | 线索 |
|---|---|---|
| `force_tool_calls`、`tool_list` | 工具约束或列表；元素结构未知 | `0x0fdf11e5`、`0x0fdf11f5`。没有证据支持直接塞入 OpenAI `tools[]`。 |
| `render_context`、`mcp_tool_list`、`mcp_tool_name` | 渲染上下文对象或序列、MCP 列表/名字；层级待验证 | `0x0fdf1249`、`0x0fdf1257`、`0x0fdf1264`。 |
| `extra`、`extra_config` | 扩展对象或字符串容器；值类型未知 | `0x0fdf11fe`、`0x0fdf1271`。响应的同名配置对象不能直接套作请求结构。 |
| `skill_list`、`skill_list_changed` | 列表、布尔候选 | `0x0fdf127d`、`0x0fdf1287`。 |
| `history_id`、`missing_history`、`tunnel_id` | 标识符、缺失历史数据/标志、标识符；需核对原始格式 | `0x0fdf123a`、`0x0fdf12c0`、`0x0fdf12cf`。 |
| `use_fast_request`、`queue_id`、`request_seq` | 布尔或模式值、标识符、序号候选 | `0x0fdf1299`、`0x0fdf132c`、`0x0fdf1321`。注意另有同名独立路由 `0x11a2b797`。 |
| `custom_model`、`custom_agent_list`、`custom_subagent_info`、`ab_info` | 自定义模型/Agent/实验配置对象或列表 | `0x0fdf12e7`、`0x0fdf1334`、`0x0fdf1355`、`0x0fdf1345`。 |
| `reasoning_effort`、`reasoning_effort_level` | 两代思考参数；当前类型和枚举未核对 | `0x0fdf12fb`、`0x0fdf130b`；V4 `create_task` 诊断明确两者并存时现代字段优先（`0x11a209c0`）；未证实旧版接受哪些值。 |

### 2.3 配置查找与摘要错误

- **实测**：服务端在模型配置缺失时报出 `AppId`、`Function`、`ConfigName`、`VersionCode`、`PluginChannel`、`IdeVersion`、`ModeType`、`AgentType`。这些是服务端诊断里的查表维度，不能按大写字段当作客户端 JSON 属性。观察到 `Function:"solo_agent"`。受测组合使用较新的版本代码（探针报告 `20260901` 或之后的受测值）、`plugin_channel:"icube-ai"` 和成对的 `config_name` / `model_name`。没有测出全局版本门槛。
- **实测**：部分组合找到了模型配置却报 `failed to get summary config: failed to get summary template data`；加 `enable_summary:false` 未改变结果。最后加入 `agent_version:"v3"`、`config_source:1`、`is_custom_model:false`、`provider:""` 的组合观察到 `task_created`。四字段未逐项消融，不能断定每一项都必需，也不能据此确定摘要模板的内部查表键。
- **静态**：`skip_title_generation` `0x0fc1f2cd`、`0x0fcae1e7` 与 `generate_project_name` 相邻，属于 `StartChatRequest` 相关区域，未在创建请求簇定位到。`enable_summary` 的命中是 `enable_summary_append_complete_todo` 等更长标识的前缀（例如 `0x11c2ecd4`）；未定位到独立的 `skip_summary`、`summary_config`、`summary_template` 请求键，或可用于修改摘要模板查找的 `extra_config` 子字段。`/api/agent/v3/generate_summary` 是另一路由（`0x11a2b7b4`）。

### 2.4 会话注册与历史引用

- **已验证边界**：使用 UUID 形状的 `conversation_id` / `session_id`，探针已拿到 `task_created` 和服务端构建的初始 `history`，因此这两个值至少通过了创建和首次历史返回阶段。报告没有脱敏证据可证明这些 ID 事先由可用的 HTTP 会话端点注册，也没有证据表明之后的 4011 是会话 ID 无效。因此不把本地会话创建当成上游必需步骤。
- **本地会话入口**：`lite.create_chat_session` (`0x0fcce997`) 是已定位的本地命令标识；`CreateChatSessionRequest` (`0x10292e04`) 在 Lite/serde 邻域，附近看见 `session_id` (`0x10292d0f`) 与 `project_id` (`0x10292d1f`)，但邻域不足以划定该请求的所有字段和必填性。没有定位到 `/api/remote/v1/chat_sessions`、`/api/agent/v3/create_chat_session` 或 `/chat_sessions` HTTP 字面量。`chat_sessions/` 与 `/handoffs/` 在 `harness/apiserver/src/handoff.rs` 附近共现 (`0x0fc36373–0x0fc3638f`)，不等同于远端会话注册。路由可能运行时拼接；当前无足够证据给出一个可调用的注册 URL。
- **历史值语义**：`history_id` 在已观测 `history.history_data` 中是服务端历史回执标识，不是 `task_id` 或 `session_id` 的别名。`missing_history` 出现在创建请求字段簇，`missing history page before task` (`0x1089580b`) 和 `missing history pre-sync reached round limit` (`0x1089582b`) 支持“恢复前同步缺失历史”的解释，未确认它是 ID 列表、记录数组还是标志位，也未确认如何区分缺席/空值。对首次创建不要填造历史值；对续跑应从真实历史回执获取标识，在授权样本确认 `query_history_state` / `sync_history_state` 形状后再回传。

## 3. 流式响应与任务状态机

### 3.1 已观测到的创建事件序列

读流时保持 SSE 事件边界：收集同一事件的全部 `data:` 行，再按事件类型解析 JSON；一个网络块可能只有半帧或含多帧。样本中请求的 HTTP 200 早于创建事件或业务错误。**不能以 200、首个文本字节或 EOF 单独判定推理成功。**

| 观测顺序 / SSE `event:` | `data:`，已观测字段 | 解释 |
|---|---|---|
| 1 `task_created` | `{task_id, agent_run_id}` | 任务创建回执，保存两种标识。`TaskCreatedPayload` 的二元素结构和 `task_id` 参与同一静态反序列化路径（`0x11c41a2d`、`0x0e8f8b80`）。 |
| 2 `model_config` | `{config_name, model_name, extra_config, model_extra_config, max_turn, prompt_max_tokens, max_tokens, multimodal}` | 服务端解析后的模型和运行配置；`model_extra_config` 样本内包含工具与压缩开关。数值随模型/配置变化，不能作为客户端默认值。 |
| 3 `agent_status` | `{agents:[…]}` | Agent 状态集合；元素 schema 未验证。 |
| 4 `context_usage` | `{items:[], environment_context_used:…}` | 上下文使用回执；本次 `items` 为空，未知元素形状。 |
| 5 `history` | `{agent_type,agent_id,agent_name,agent_run_id,history_data:{history_id,conversation_id,session_id,task_id,messages,token_usage,summary,source,history_source,…}}` | 观察到 `source:"user_input"`、`history_source:"server"`。`messages` 含服务端构建的提示上下文，验证这是服务端运行 Agent 的路径。不能把此事件整体当模型输出。 |
| 6 `error` | `{code:4011,message:"rate limit"}` | 本次终止于内部模型调用阶段；同账号的官方桌面可推理。上游的具体选路或校验差异尚不明确。 |

**尚未实测**：正常文本和思考增量的 SSE 事件名、工具事件的参数分片及 ID、成功终止帧、重试建议的类型和枚举。DLL 有 `ErrorPayloadWire` (`0x108b1ed0`、`0x11c18761`)、`ErrorRetryPolicy` (`0x11c18771`)、`TurnCompletionPayload` (`0x11c41f17`，诊断注明 7 个元素)、`ToolCallRevokePayload` (`0x11c41f58`，1 个元素) 和 `CloudDonePayload` (`0x11c188e9`)。`turn_completion` 字面量 (`0x1085deee`) 以及 `output_text` / `text_delta` (`0x10831dd3` / `0x10831dda`) 仍须与本端点的实际 SSE 帧对应，不能写成已经确认的事件名。全样本未检出 `[DONE]`；不要把它硬编码为这条线路的唯一结束判据。

### 3.2 状态转换与可复用的标识

| 操作与静态路径偏移 | 已知请求/响应 | 可实现程度 |
|---|---|---|
| `create_agent_task` `0x11a2b64b` | 见上文 JSON 和 SSE。初始输入与会话标识随创建，`task_id` / `agent_run_id` 来自回执，`history_id` 来自历史事件。 | 创建成功已验证；成功推理未验证。 |
| `commit_toolcall_result` `0x11a2b669` | V4 有 `commit_results ended without response headers` (`0x11a20b48`) 与带 `agent_run_id` / `history_id` 的遥测 (`0x11a20bca` / `0x11a20bd6`)，另有 `commit_results_without_stream ended before response headers` 和 `task_id` 遥测 (`0x11a20f88` / `0x11a2101a`)。`commit_results` 日志可处理图像结果 (`0x11a21796`)。这些是本地数据依赖，不能拿来定死提交 JSON 的必填集合；`tool_results` (`0x108b3f5a`) 与 `toolcall_results`（例如 `0x0feb5382`）也是不同上下文候选。 | 有流式与非流式代码分支的静态线索。批量键名、工具调用 ID 形状、提交回执及是否立即继续推理未从成功样本核实。 |
| `resume_agent_task` `0x11a2b6a2` | 空请求实测返回缺少 `task_id`；其余续跑定位键、游标与恢复帧未知。 | 恢复入口与首个必填项已验证；未验证是否必须先回传工具，或是否用于独立的断线/暂停恢复。 |
| `get_resume_agent_task_status` `0x11a2b6c0` | 静态路由，独立 `ResumeAgentTaskStatus` 操作名 `0x108b0a2c`。 | 请求体、状态枚举、何时调用未知。 |
| `query_history_state` `0x11a2b6e9`；`sync_history_state` `0x11a2b709` | V4 有 `get_history_state`/`history_count` 和 `sync_history_state`/`received_count`/`deleted_count` 诊断（`0x11a20d32`、`0x11a20dd8`、`0x11a20e5a`、`0x11a20e68`、`0x11a20f20`）。 | 历史同步与状态探查可独立存在；未证明必须经过这些步骤才能创建或恢复。 |
| `interrupt` `0x11a2b68c`；`compact` `0x11a2b728` | 静态有独立路由；`compact` 也出现两代思考档位兼容诊断 (`0x11a205e8`)。 | 未验证请求、响应和顺序。 |

可以据此建模为：`创建中 → 已创建/流式运行 → 业务错误或等待完成`；若后续捕获明确的工具请求，再进入 `等待工具执行 → 提交结果 → 继续当前流或按恢复契约续跑`。后半段是**待验证分支**，不是已经验证的 `create → commit → resume` 固定三步。保留 `task_id`、`agent_run_id`、`history_id` 与 SSE 游标的独立语义；不要用其中任意一个代替其他 ID。

### 3.3 SSE 内部的事件加密

**外层分帧与内容保护是不同层。** 本次创建样本可以明文 JSON 读取 `history_data`；`shared/event_encryption.rs` (`0x11a1d25c`) 静态证实桌面还具备处理加密事件/历史的代码。它记录 `event_type`、`encryption_version` (`0x11a1d2b3`、`0x11a1d2bd`)，存在 `plaintext_passthrough` (`0x11a1d7b8`)，拒绝不支持的版本 (`0x11a1d760`)。`history_data` 与 `encrypted_content` (`0x11a1d06d`、`0x11a1d0ab`) 关联到“明文与加密历史冲突”检查 `0x11a1d080`，不能把加密事件当作普通 JSON 历史直接投影。这些证据不意味着整个 SSE 响应都变成二进制流。

- **静态确定的字节切片**：解码函数 `0x0c9e9870` 在 `0x0c9e990f` 要求解码长度至少 28 字节；`0x0c9e9934–0x0c9e9943` 从开头取前 12 字节，`0x0c9e9961` 用 `base+12` 指向正文，`0x0c9e9965` 计算 `length-28`，`0x0c9e9947` 从包尾 `length-16` 取 16 字节。失败分支对应 `invalid ciphertext encoding` (`0x11a1d8a5`)、`truncated ciphertext` (`0x11a1d891`)、`ciphertext authentication failed` (`0x11a1d871`)、`decrypted content is not UTF-8` (`0x11a1d82f`)。
- **算法判断**：上述切片与 `nonce[12] || ciphertext[N] || tag[16]` 的 AEAD 布局一致；同一 DLL 有 AES-256-GCM 初始化/加密诊断 (`0x11a1b06d`–`0x11a1b0ab`)。由静态实现强推断该 SSE 处理路径的加密候选为 AES-256-GCM，未用真实受保护帧做独立解码验证，也未确认文本装甲格式、版本正文键、AAD 内容或初始化条件。
- **保护范围未知**：解密函数 `0x0c9f1db0` 还引用 `context_config`、`model_config`、`timing_cost`、`metadata`、`extra_info`、`response`、`reasoning_content` (`0x11a1da69–0x11a1dab1`)；这些是相关处理代码中的字段字面量，不能直接当作“这些 SSE 事件一定加密”。当下仅能确认历史存在明文/加密分支，尚缺具体版本下的加密事件与字段白名单。

## 4. Node 客户端验收缺口

1. **创建与配置**：在授权测试环境补一个正常文本回合；逐个删去四个追加配置字段，记录哪些影响模板查找、哪些影响最小创建体。若测试环境有文档化的会话创建接口，可在同一合法客户端身份下比较服务端分配的会话与直接创建两种路径，控制其余变量；若两路径均到达历史记录再报 4011，仅能把差异缩到后续阶段。测试不同模型时，把模型名、配置名、版本和渠道当独立配置维度。
2. **工具与恢复**：取得一个正常工具往返和独立的中断恢复回合，保留脱敏 SSE 事件序列与字段类型。确认工具调用 ID 来自哪一帧、结果数组键名、提交是否续用同一流、恢复请求必填项/游标、最终成功事件与连接关闭顺序。
3. **加密**：比较同一版本下的一条明文事件与受保护事件，记录非敏感外层键、版本、文本编码与解码后各段长度；优先用授权测试端的合成测试向量验证分片和认证行为。无需导出线上密钥、身份值或完整受保护历史。
4. **V5**：在可访问的授权测试环境取得一次真实到达业务层的 `/api/agent/v5/generate` 交换，核对去除 HTTP 传输编码后的 `Content-Type` / `Content-Encoding`、正文容器和第一帧类型。再确认 `control`、`scope` 的枚举与关联，因为在 `0x108b1cef` / `0x108b1d0f` 只看到校验失败诊断；`context` 拒绝、初始 HTTP 拒绝与整条 Generate 链失败则分别在 `0x108b1d4c`、`0x108b1d7e`、`0x108b1da2`。当前没有足够证据生成 V5 请求 schema 或 V5 解码器。
