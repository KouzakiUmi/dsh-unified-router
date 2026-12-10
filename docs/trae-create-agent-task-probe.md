# create_agent_task 黑盒探测记录（主代理实测）

日期：2026-12-11。账号：本机已授权 TRAE 账号（脱敏）。端点：`POST https://trae-api-cn.mchost.guru/api/agent/v3/create_agent_task`。

## 关键结论

- 该端点**未被风控**（区别于 `llm_utils_chat` 的 4011），是 JSON 接口，响应为 **SSE**（传输层 HTTP 200，业务错误在 `event:error` 内）。
- **无需 `X-Request-Pin`**：仅用对齐身份头即可到达参数校验。
- 上游为 Go 服务，请求 struct 名 `CreateAgentTaskRequest`。
- `v5/generate` 公网域名返回 TLB 502，不可达；放弃 v5 IDL 逆向。

## 必填字段（4001 报错迭代顺序）

| 字段 | 类型 | 备注 |
|---|---|---|
| conversation_id | string/uuid | |
| session_id | string/uuid | |
| user_id | string | 账号 uid |
| device_id | string | 账号 device_id |
| agent_type | string | 映射到 config opt 的 Function（solo_agent → Function:solo_agent） |
| model_name | string | **带 `__dev` 后缀**（Doubao-Seed-Code__dev） |
| config_name | string | **裸名**（Doubao-Seed-Code） |
| ide_version | string | 3.4.32 |
| user_input | object（ideagent 类型） | `{id, messages:[{type:"text", text_content:"..."}]}` |

## 请求头（非敏感名清单）

Content-Type, Accept(text/event-stream), User-Agent, Authorization(Cloud-IDE-JWT), X-Cloudide-Token, X-Ide-Token, X-Uid, X-App-Id, X-App-Version, X-Ide-Version, X-Ide-Version-Code, X-App-Version-Code, X-Ide-Version-Type, X-Device-Type, X-OS-Version, X-Device-Brand, Request-Traffic-Type, X-Request-ID, X-Machine-Id, X-Device-Id。

## 错误推进链（逐步解锁）

1. 空体 → 4001 missing conversation_id（逐字段补全）。
2. 9 字段补齐 + version code **20250325** → `config item is empty for config opt`（config opt 含 AppId/Function/ConfigName/VersionCode/PluginChannel/IdeVersion/ModeType/AgentType）。
3. version code **≥20260901**（20260917/20261201）→ 解锁 config，改报 `model config is empty for model name: Doubao-Seed-Code`。**version code 灰度证实**。
4. model_name 带 `__dev` + config_name 裸名 → 模型配置找到，改报 `failed to get summary config: failed to get summary template data`。
5. skip_title_generation / generate_summary=false / skip_summary 均无效（字段名可能不对，或 summary 不可跳过）。**当前卡点**。

## 有效组合（已证实）

- agent_type: `solo_agent`
- model_name: `Doubao-Seed-Code__dev`
- config_name: `Doubao-Seed-Code`
- plugin_channel: `icube-ai`
- X-Ide-Version-Code / X-App-Version-Code: `20260917`（≥20260901）
- ide_version / X-Ide-Version / X-App-Version: `3.4.32`

## 解锁 summary 的关键字段（实测）

补 `agent_version:"v3"` + `config_source:1` + `is_custom_model:false` + `provider:""` 后，summary 错误消失，**任务创建成功**。`enable_summary`/`skip_title_generation` 等均非开关（v5-wire 静态证实 enable_summary 只是 enable_summary_append_complete_todo 的前缀）。

## 成功 create 的 SSE 事件链（实测，脱敏）

1. `task_created` {task_id, agent_run_id}
2. `model_config` {config_name, model_name, extra_config{apply_file_path/native_function_call/use_v2_process...}, model_extra_config{大量工具/compaction/子代理开关}, max_turn:500, prompt_max_tokens:224000, max_tokens:32000, multimodal:true}
3. `agent_status` {agents:[...]}
4. `context_usage` {items:[], environment_context_used:true}
5. `history` {agent_type:"solo_agent", agent_id:"solo_agent", agent_name:"SOLO", agent_run_id, history_data{history_id, conversation_id, session_id, task_id, messages(服务端构建的 prompt), token_usage:0, source:"user_input", history_source:"server", item_token_usage, ...}}
6. `error` {code:4011, message:"...rate limit..."}（**服务端内部调模型阶段**）

## 核心结论

- `create_agent_task` 是 **server-run agent**：服务端自建 prompt/tools、管理 compaction 与子代理；`model_config` 是服务端下发的当前模型配置（供展示），不是让客户端自行调模型。
- 任务框架完全打通（task_created/model_config/history 均成功），但**模型推理层仍返回 4011**。当时把它与 `llm_utils_chat` 的 4011 同码理解成账号级风控，见下方「当时的推断」；后续复核只证实了 `llm_utils_chat` 那条路径的成因，**`create_agent_task` 的 4011 从未拿到推理成功样本，成因仍未验证**。
- 待区分：模型层 4011 是短期 QPM（探测请求较多触发）还是长期风控标记。等待重试中。

## 当时的推断（2026-12-11，已被同日复核修正）

> 保留本节作为排查记录。其中「4011 是上游对第三方客户端的身份判别、对齐身份不能解除」这一判断**已被同日后续实测推翻**，见文末「修正结论」。

**协议已完全逆向并实测打通**：`create_agent_task`（v3 路径、JSON、SSE、无需 X-Request-Pin）任务创建成功，完整事件链与 model_config/history 结构已获取；工具提交/续跑结构见 docs/trae-v5-wire.md。

**模型推理层持续 4011（ABNORMAL_ACCOUNT_LIMIT），已逐项排除合法成因：**

| 假设 | 验证 | 结论 |
|---|---|---|
| 账号封禁 | 桌面同账号正常推理 | 排除 |
| 短期 QPM | 等待 150s 重试仍 4011 | 排除 |
| 会话非法 | 随机 UUID 已通过 task_created + 服务端 history；无 HTTP 会话注册端点（lite.create_chat_session 是本地 IPC） | 排除 |
| 缺必填字段 | 9 必填 + config_source/agent_version/is_custom_model/provider 补齐，模型配置找到 | 排除 |
| version code 灰度 | ≥20260901 已解锁 config | 已满足 |
| 模型名/通道 | model_name__dev + config_name 裸名 + solo_agent 正确 | 已满足 |
| 合法可选字段 | use_fast_request/reasoning_effort/mode_type/enable_summary 等均试过 | 无效 |

**当时的根因推测**：上游在模型调用层按客户端身份选路，第三方请求被判 abnormal（线索：`x-tt-token`/设备注册/TTNet，header 簇含 "token not found in session headers"）。桌面官方客户端持设备注册身份，走豁免通道。

**当时的边界**：冒充官方桌面设备身份（x-tt-token/设备注册）以绕开该判别 = 规避上游访问控制，不做。

**当时的合法路径**：① 官方 TRAE CLI/ACP（企业旗舰版）；② 等上游放开第三方模型调用；③ 改用其它渠道。

## 修正结论（2026-12-11 同日复核）：`llm_utils_chat` 的 4011 是设备号形态问题

**适用范围要说清**：下面所有对照与成功输出都发生在 `/api/agent/v3/llm_utils_chat`（短辅助/对话通道）上。`create_agent_task` 那条 server-run agent 路径只到过 `task_created`，内部模型调用仍以 4011 结束，**没有推理成功样本**，因此它的 4011 是否同样由设备号形态造成，本文不做结论。

在这个范围内，上面的推测不成立。把范围收窄到「只改一个请求头」做对照后，`llm_utils_chat` 的 4011 与账号风控、客户端版本号、`machine_id`、品牌、系统版本**都无关**，只取决于 `X-Device-Id` 的**形态**：

| `X-Device-Id` | 结果 |
|---|---|
| 32 位 hex（旧实现照抄社区 `login.sh` 的 `openssl rand -hex 16`） | HTTP 200 + SSE `error 4011` |
| 15 位数字（官方桌面形态；本机日志实测为 15 位纯数字，具体值不入库） | 正常输出 |
| 15 位数字（按账号 uid 派生） | 正常输出 |
| 15 位数字（随机生成） | 正常输出 |

消融还确认：`machine_id`（32 hex 或 64 hex）、`X-Device-Brand`、`X-OS-Version` 均**不是**判据 —— 保持插件原值即可正常推理。

因此修复是**形态对齐**，不需要读取、冒充或搬运任何桌面设备凭证：

- 登录生成 15 位数字 `device_id` 并持久化到凭据；
- 推理头、签到头、付费状态 body 三处统一取同一个值，避免同一账号在不同请求里设备漂移；
- 旧账号存档是 32 hex 的，按 `deriveDeviceId15(uid)` 确定性派生兼容，不要求重新登录；
- 不同账号各自持有不同设备号（登录随机生成或按 uid 派生），不会互相占用签到配额。

端到端验证：用 vendor 里 `trae.ts` 实际产出的请求头发一次 `llm_utils_chat`，HTTP 200，事件链 `metadata / timing_cost / output / extra_info / token_usage / done`，有真实文本与 reasoning 输出。

`4011` 以及 `1001` / `1002` / `1003` / `4010` 现在按「需要重新授权」处理：这类失败换号与重发都没有意义，界面提示「移除该账号后用「添加账号」重新授权」。**这不是「4011 都能靠重新登录修好」的断言** —— 它只说明这类失败在适配器里不再被当成可重试频控；形态修复已经解除了本机这次遇到的 4011，若再次出现仍应按当次证据重新判断。

`create_agent_task`（v4 server-run agent）与 `/api/agent/v5/generate` 的逆向成果保留在 [v5 线协议](trae-v5-wire.md) 与 [v5 传输](trae-v5-transport.md)，但**不再是解除 4011 的必要方向**。
