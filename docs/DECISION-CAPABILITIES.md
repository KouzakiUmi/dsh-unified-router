# SystemOne 结构化决策

> 实现日期：2026-12-29
> 入口：设置 → 能力 → Unified Router → 扩展功能 → 工具

## 1. 统一工具

插件注册唯一工具 `decision`，不把决策模型加入聊天模型目录。工具接收：

- `provider`：`agnes` / `bailian` / `antmaas`，省略时选择第一个已开启且有可用 Key 的渠道。
- `model`：必须与渠道匹配，省略时使用该渠道默认模型。
- `state`：文本或可序列化的 JSON 对象。
- `questions`：命名问题对象，支持 `choice`、`noul`、`score`。

```json
{
  "provider": "agnes",
  "state": "用户反馈：套餐升级后发票金额不正确，请尽快核查。",
  "questions": {
    "route": {
      "type": "choice",
      "instructions": "这个请求应交给哪个团队？",
      "criteria": { "billing": "账单与费用", "technical": "技术支持" }
    },
    "urgent": { "type": "noul", "instructions": "用户是否要求尽快处理？" },
    "severity": { "type": "score", "criteria": ["轻微", "一般", "严重"] }
  }
}
```

返回 `provider`、`model`、`answers` 与可选 `usage` / `requestId` / `latencyMs`。`answers` 保留上游的 `choice`、`noul`、`score`、`probabilities`、`confidence`、`legend` 等字段，不把最大概率冒充置信度。

## 2. 渠道与凭据

| 渠道 | 默认模型 | 其他模型 | 端点 | 凭据 |
|---|---|---|---|---|
| Agnes | `agnes-sys1-1.0` | — | `https://api.agnes-ai.cn/v1/systemone` | `UNIFIED_ROUTER_AGNES_API_KEY` |
| 阿里云百炼 | `decision-model` | 旧 `decision-model-preview` 映射到 stable | Plan：`https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone`；按量：工作空间端点 + `/compatible-mode/v1/systemone` | 优先 `UNIFIED_ROUTER_BAILIAN_API_KEY`，其次 `UNIFIED_ROUTER_BAILIAN_STANDARD_API_KEY` |
| 蚂蚁数科 | `lingdt-decision-1.1-4b` | `lingdt-decision-1.1-27b`、`lingdt-decision-1.0`、`lingdt-decision-fast-1.0` | `https://maas-api.antdigital.com/v1/systemone` | `UNIFIED_ROUTER_ANTMAAS_API_KEY` |

百炼按量 Key 复用现有 `bailianWorkspaceConnection()` 解析：裸 `sk-…` 使用 DashScope 共享域名，`llm-…:sk-…` 使用对应北京工作空间域名。决策请求不会走 Chat Completions。

## 3. 配置与状态

- **结构化决策**：全局默认开关，默认关闭。
- **渠道覆盖**：跟随全局 / 单独开启 / 单独关闭，遵循现有自动化配置的覆盖规则。
- **决策模型**：按渠道保存，恢复默认时清除覆盖。
- **状态**：显示已开启、缺 Key、可用与当前模型；状态读取只访问本地凭据服务，不发上游请求。
- **测试**：只有显式点击「测试」才使用示例状态与问题发起真实请求。

配置保存在 `automation.json`，凭据仍只存宿主凭据服务。关闭渠道或全局默认后不会发起新请求；正在执行的请求响应取消信号。

## 4. 安全边界

- 请求与响应有超时、大小上限和取消处理；已出站且结果不明的请求不自动重放。
- 问题名、选项数与等级数在本地校验；蚂蚁公开元数据的上限为 32 题、255 选项。
- 响应会核对题名、题型与主字段：`choice` 在对象 `criteria` 下必须是选项键之一，`noul` / `score` 必须是有限数值；`usage` 只保留 `input_tokens` / `output_tokens` / `total_tokens` 的有限非负数值。
- 凭据解析完成后、真正提交请求前会再次复核渠道开关；解析途中关闭渠道不会出站。
- 错误只返回安全分类，不回显 Key、上游响应正文或原始网络错误。
- 输出经 lossless-JSON 净化，工具结果不携带凭据引用或端点私密信息。

## 5. 协议来源

- Agnes：[Agnes Sys1 1.0](https://www.agnes-ai.cn/zh-Hans/docs/agnes-sys1-10)
- 阿里云百炼：[决策模型 API](https://help.aliyun.com/zh/model-studio/decision-model-api)
- 蚂蚁数科：[LingDT-Decision API Guide](https://maas.antdigital.com/dt-maas-docs/lingdt-decision-api-guide) 与[公开模型元数据](https://maas.antdigital.com/models/modelservice-1793604168840001989)

本轮实现通过离线协议桩与宿主集成测试验证，没有使用真实账号发起付费决策调用。
