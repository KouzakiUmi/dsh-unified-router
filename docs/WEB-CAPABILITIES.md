# 渠道网页搜索与抓取

> 实现日期：2026-12-29
> 目标：把 Unified Router 自己拥有的渠道搜索/抓取能力注册到 DSH 公共 `ctx.web`，由宿主统一选择、校验和展示。

## 1. 入口与配置

统一设置页新增 **扩展功能 → 工具** Tab：

- **网页搜索 / 网页获取**：全局默认开关，默认关闭。
- **默认网页提供方**：与 DSH 官方「网页搜索与获取」页共用同一份 `web.searchProvider` / `web.fetchProvider` 配置。
- **渠道网页提供方**：按渠道显示「跟随全局 / 单独开启 / 单独关闭」、登记状态与提供方 id。
- **测试**：用户显式输入搜索词或网址后才发起真实请求；打开页面和读取快照不出网。

账号、凭据、模型目录仍在「渠道」Tab 管理。扩展功能不保存 API Key、Token、Cookie 或上游响应原文。

## 2. 已接入渠道

| 渠道 | 搜索 | 抓取 | 提供方 id | 说明 |
|---|---|---|---|---|
| Raccoon | 是 | 否 | `unified-router-raccoon-search` | 托管 MCP 搜索，复用 Raccoon 账号池凭据 |
| Qoder 中国版 | 是 | 是 | `unified-router-qodercn-search` / `unified-router-qodercn-fetch` | 官方 `oneSearch` / `webFetch`，编码体与 COSY 签名复用现有纯 JS 实现 |
| WorkBuddy | 是 | 否 | `unified-router-workbuddy-search` | 官方 `/agenttool/v1/search`，复用 WorkBuddy 账号 transport |
| Step Plan | 是 | 否 | `unified-router-stepfun-search` | 官方 `/v1/search`，复用 Step Plan Key |
| StepFun API（按量） | 是 | 否 | `unified-router-stepfun-api-search` | 官方 `/v1/search`，复用按量 Key |
| 千帆 Token Plan | 是 | 是 | `unified-router-qianfan-search` / `unified-router-qianfan-fetch` | 官方百度搜索与网页抓取，复用千帆 Plan Key |
| 千帆 API（按量） | 是 | 是 | `unified-router-qianfan-api-search` / `unified-router-qianfan-api-fetch` | 官方百度搜索与网页抓取，复用按量 Key |

未验证的渠道不声明网页能力，也不显示死开关。TRAE 当前仍只保留账号与签到，不注册本地推理或网页提供方。提供方标题按渠道标题生成，套餐与按量渠道（如 Step Plan / StepFun API、千帆 Token Plan / 千帆 API）在设置页可区分。

## 3. 协议证据

- **Raccoon**：仓库内 `vendor/sensenova-token-plan/index.js` 已有 MCP-over-HTTP 搜索实现与 2026-10-04 连通记录；本次改为从 UR 账号池解析凭据，并通过公共 `ctx.web` 注册，不再使用私有 `searchProviderId` 接管逻辑。
- **Qoder 中国版**：官方 CLI 1.1.89 请求链与 2026-11-16 真实账号验证记录见 [Qoder 官方 Web 工具协议](https://github.com/shuishuipingan/qoder2api-hub/blob/566db04afc2b41ea8af8ed54f2bbae7639f7a14c/docs/official-web-tools.md)。端点 `https://gateway.qoder.com.cn/algo/api/v1/webSearch/oneSearch?Encode=1` 与 `/algo/api/v1/webFetch?Encode=1`。
- **WorkBuddy**：官方 CLI 同款 `/agenttool/v1/search`，请求体 `query/type/max_results`，扁平 `results[]` 响应；参见 [workbuddy2api-panel #213](https://github.com/linguo2625469/workbuddy2api-panel/pull/213)。
- **StepFun**：官方 [网页搜索 API](https://platform.stepfun.com/docs/zh/api-reference/search/search)，`POST https://api.stepfun.com/v1/search`，请求 `query/n/category`，响应 `results[]` 含 `title/snippet/content/time`。`n` 默认 10、上限 20；摘要缺失时使用网页正文。
- **千帆**：官方 [百度搜索](https://cloud.baidu.com/doc/qianfan-api/s/Jmwbl4qxs) 与 [网页抓取](https://cloud.baidu.com/doc/qianfan-api/s/3mx8os7sb)，端点分别为 `/v2/ai_search/web_search` 与 `/v2/ai_search/web_fetch`。搜索使用 `messages/search_source/resource_type_filter`，归一 `references[]`；抓取使用单 URL 与 Markdown 格式，并处理 `results` / `failed_results`。

本轮只做离线协议桩与构建回归，没有使用真实账号发起付费搜索或抓取。上线后可在扩展页逐渠道显式测试。

## 4. 运行边界

- DSH `ctx.web` 负责全局选择、工具 schema、结果上限与错误码；UR 只注册 provider。
- 提供方的 `available()` 服从对应渠道与能力的开关；关闭的提供方不参与宿主自动选择。切换默认提供方或网页开关后会触发 `web/providers-changed`，让宿主重新计算 `web_search` / `web_fetch` 的工具就绪状态。
- 搜索/抓取就绪检查只读本地配置与凭据，不发网络请求。
- 抓取只接受公网 HTTP/HTTPS，拒绝回环、私网、链路本地、用户信息、片段与异常端口；最终地址再次校验。
- 抓取结果按宿主契约保留 `statusCode`、`body.kind` 与 `truncated`：非 2xx 且正文为空仍作为结果返回；2xx 或未知状态且正文为空才报抓取失败。搜索 `truncated` 表示是否因 `maxResults` 丢弃了额外来源。
- 解析 Key、选号、续期以及真正发包前都会复核渠道开关与取消信号；等待响应与读取响应体阶段的取消归为 `WEB_ABORTED`，内部超时归为 `WEB_TIMEOUT`。
- Raccoon MCP 初始化或工具调用返回 JSON-RPC 错误、`result.isError` 或无法解析的末包时按安全格式错误处理，不把协议损坏当成空结果。
- 提供方抛出的 `WebError` 在安装到宿主 `ctx.web` 时会懒加载 `@deepseek-ai/dsh-llm` 的 `HarnessError` 桥接为宿主可识别的结构化错误（保留 `name='WebError'`、`code` 与 `cause`）；宿主错误包不可用时回退原错误。
- 已出站且结果不明的请求不自动重放。WorkBuddy 仅在明确 429 时尝试下一个账号。
- Raccoon / Qoder 只在独立模式注册；共用模式没有本地账号池凭据访问权。WorkBuddy 与 API Key 渠道在两种模式都按本地登记表注册。
- 关闭开关阻止新请求；正在执行的请求仍响应取消信号。
