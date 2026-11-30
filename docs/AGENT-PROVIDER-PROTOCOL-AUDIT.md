# Agent 渠道协议与 Provider UX 核查

范围：当前注册的 Agent 渠道，不含停用渠道或 API Key 套餐渠道。第三方文档只用于交叉验证，不把不同端点或产品的字段当作同一协议。

| 渠道 | 对照资料 | 核查结论 |
| --- | --- | --- |
| 千问办公 | [Buddy2api 协议说明](https://github.com/wicm84266964/Buddy2api/blob/main/README_EN.md#reasoning-effort)、本机官方桌面 2.3.3 目录实现 | 旧推理接口的二态能力与桌面目录的分档政策分开。只给旧目录宣称能思考的模型提供开关；仅当同源桌面目录为同一 ID 声明不同的有效 wire 档位才补低/高，默认自动不翻译成关闭。有效上下文、图片能力进实际请求。工具参数按调用收集；只合并可证明是完整重复或累计快照的参数，冲突时整批拒绝。 |
| TRAE | [trae-cn-provider 协议](https://github.com/JsonLing/trae-cn-provider/blob/main/PROTOCOL.md) | 仅声明真实常规/Max 档，切换同时影响宿主预算和实际请求。保留显式 partial_arguments，识别累计 arguments，遇到不一致的调用标识或独立参数对象不重组执行。 |
| Qoder 中国版 | [官方 SDK 样例](https://github.com/QoderAI/qoder-agent-sdk-samples/blob/main/python/model-selection/main.py)、[同类 DSH 插件](https://github.com/chilianxiao/dsh-qoder-connect) | 已按目录提供真实窗口和档位；显式值进入请求，并行工具与工具结果保留 ID。另一实现改走 CLI，非等价传输，不据此更换。 |
| 小浣熊 | [Pi 同类实现](https://pi.dev/packages/pi-provider-xhx) | 对照实现的请求字段来自另一条路由；当前直接路由有独立的档位声明与映射，不移植不同端点的字段。 |
| WorkBuddy | [OpenCode 实现](https://github.com/leezone/opencode-workbuddy-connect)、[Buddy2api](https://github.com/wicm84266964/Buddy2api/blob/main/README_EN.md) | 已读取目录的输出、上下文和推理档位；独立通道保留工具与思考历史，另有原生 Messages 分支。API Key 网关的档位不能套用。 |
| AStudio | [协议文档](https://github.com/keeptrue/astudio2api/blob/main/docs/PROTOCOL.md) | 支持目录的 max_tokens 输出别名，优先 max_output_tokens；继续走原生 Responses，不照搬 Chat Completions。 |
| CodeArts | [同类 DSH 插件](https://github.com/ipfans/dsh-connect-codearts)、[公开协议说明](https://github.com/2951461586/CodeArts2API/blob/main/docs/RECON.md) | 保留 thinking-variants 的 none 档，在请求里使用原 wire 值。上游仍可能回传思考，不能把这个档当作所有模型都无思考输出的保证。 |
| Loomy | [桌面链路协议说明](https://github.com/Patrick130306/loomy2api/blob/main/docs/PROTOCOL.md) | 显式禁用工具不再改回自动；会话明确支持的思考档优先于协议序列化后的值。未看到可确认的强制工具协议，没新增此能力。 |

验证边界：静态对照、目录样本、合成 SSE/参数与设置读写不等于生产账号实测。尤其千问办公桌面目录的权限以及低/高档在旧推理入口的实际响应，还需要用具备对应权限的账号单独验证。
