# 渠道接入与补全清单（强制）

> 适用于**新增渠道**和**补全已有渠道**。每一项都要「查证 → 实现 → 回归」，不能以「上游没给」「待确认」结项（[设计规范 §4.1](DESIGN-STANDARDS.md#41-先查证再实现最后验收)）。
> 共享层已经把界面做完了：**模型行带什么数据，设置页和会话就渲染什么控件**。缺控件几乎都是规格层没产出数据，不要去改共享层补丁。
> 机器可查的部分由 `test/channel-onboarding.test.mjs` 守护；它的 `KNOWN_GAPS` 只许减少，不许为新渠道追加。

## 0. 先判断渠道类别，找参考实现

| 类别 | 规格位置 | 参考实现 |
|---|---|---|
| API Key（含控制台会话） | `lib/apikey-providers.js` + `lib/channel-specs.js` + `src/client/providers/<id>.js` | 百炼 `bailian`（思考方言分模型）、Step Plan `stepfun`（Key 额度 + 控制台增强）、蚂蚁 `antmaas`（跨域 SSO 转接 + 公开目录补全） |
| 自管多账号 | `lib/managed-providers/<id>.js` | MiniMax Code（精确上下文档位、思考深度）、QuWork（转接登录） |
| 账号池 | `vendor/channel-pack` + `src/backend/providers/` | TRAE（Max 模式）、Raccoon（双面、转接登录） |

接入步骤见 [渠道接入架构 §4](CHANNEL-ARCHITECTURE.md#4-接入--移除一个渠道)。本清单只管「做到什么程度才算完」。

## 1. 证据来源顺序（每个字段都按这个顺序找）

1. **官方文档**：接口参考、模型页、套餐与计费页。记下 URL 与抓取日期。
2. **官方结构化接口**：模型列表、官网公开的模型服务列表、控制台前端调用的只读接口（字段表可从控制台前端生成代码核实）。
3. **实测**：用本人凭据发**只读或最小**请求。参数取值用「非法值探测」拿上游校验报错里的允许清单，再用「逐档探测」核对是否真的生效（`usage.completion_tokens_details.reasoning_tokens`、`reasoning_content` 长度）。
4. **pi-ai 内置目录**（`lib/pi-ai-catalog.js`）：只补上游缺的字段。
5. 以上都没有：保守判不支持，并在交付说明列出已查来源与缺口。

## 2. 登录与凭据（所有平台都要能登上）

- **推理凭据**：API Key 保存即校验格式；账号类渠道桌面走官方 OAuth / 本机回调，手机走转接（`lib/relay-page.js`）。
- **控制台会话**（额度或增强数据需要时）必须三路齐全：
  - 桌面：`consoleLogin.url` + `cookieUrls` + `cookieDomains` + `verify`，由 `lib/browser-login.js` 收割。
  - 手机：同源站点声明 `consoleProxyLogin`；跨域 SSO 声明 `consoleRelayLogin`。两者都不适用（如 PoW 人机验证）必须在渠道文档写明实测原因。
  - 粘贴：Cookie / cURL / 裸 token 都能归一（`normalizeConsoleCookieInput`）。
- **入口 URL 是「为你要调的那个域建立会话」的页面**。跨子域 SSO 的站点要从业务平台页进入，让平台自己的回调写会话；直开账号中心登录页只登录账号中心（Step Plan 0.10.8 回归：登录后不读 Cookie、不关闭）。
- **Cookie 选择**：`cookieUrls` 只列业务域（`Network.getCookies` 按 URL 过滤，已含父域）；没有实测证据不要设 `cookieNames` 白名单（会话可能落在 HttpOnly 的其他名字上）；统计类 Cookie 用 `ignoreCookies` 排除，否则「两次收割一致才落盘」的复验永远不收口。
- **`verify`** 调额度读取同一个真实只读接口，要求正面证据（成功信封或已知字段），错误信封、登录页、空响应都算失败。请求头与官方前端一致（例：Step 的 `oasis-appid` / `oasis-platform`）。
- 回归：管理器端到端用例覆盖「登录前失败不落盘 → 登录后复验收口 → 落盘 → 释放转接会话」，参照 `test/apikey-channel.test.mjs` 的蚂蚁与 Step relay 用例。

## 3. 模型目录

- 目录只认上游；非对话模型优先按上游结构化字段过滤（`model_type`、`supported_protocols`、官网 `typeList`），词元表只兜底；读缓存时同样过滤（`catalog.restore`）。
- 显示名用上游 `display_name`，否则 `readableModelName`。
- 兜底表只放已核实的条目；没有可靠来源就不建兜底表（`fallback: []`）。
- 上游另有公开的结构化补充数据（如官网模型服务列表的输入模态）时，用 `catalog.supplement` 取一次，失败不影响主目录。

## 4. 模型参数（每条发布的对话模型都要过一遍）

共享编辑器 `ModelParams` 只在行里有数据时渲染对应控件；四项都缺时显示「该模型未上报可调能力」——**有能力却出现这句就是缺陷**。

| 控件 | 行字段 | 要求 |
|---|---|---|
| 上下文窗口选择器 | `context`（>0）；精确运行档位用 `contextOptions` | 上游字段 → 官方规格 → pi-ai。只有官方声明精确档位时才写 `contextOptions`，否则共享层按 256K/500K/1M 自动分档 |
| 输出上限 | `output`、可选 `defaultOutput` | 上游给多少写多少，默认值由共享层按上下文收口，不自己压 |
| 图片输入 | `attachment`（boolean） | 上游结构化模态字段优先（如官网 `INPUT_TYPE` 含 `IMAGE`），再策展表、pi-ai；`false` 只有在上游明确只收文本时才写 |
| 思考强度 | `efforts`（DSH 规范名 `off/minimal/low/medium/high/xhigh/max`）、`defaultEffort`、规格 `effortBody` | 见下 |

**思考档位的落实步骤**（缺一步都不算完成）：

1. 查文档的参数名与档位（`reasoning_effort` / `enable_thinking` / `thinking.type` / `output_config.effort`）。
2. 网关透传多家模型时，**逐模型**用非法值探测拿允许清单；清单因模型而异就写分模型表，不能一刀切。
3. 逐档实测：`off` 只在实测 `reasoning_tokens` 归零时才发布；参数被静默忽略（非法值也 200）的模型不发布档位。
4. 行里只放规范名；上游私有名（`none`、`minimum` 等）只在 `effortBody` 里翻译。
5. `defaultEffort` 会随每次请求发出：只在官方文档给出默认档时声明，否则交给 `defaultModelEffort` 选择。
6. 回归：断言代表模型的档位清单、`off → none` 映射、未知模型不发布档位。

## 5. 额度、计费与限流

- 额度：先找 Key 可读的接口（`keyQuota`），再找控制台接口（`consoleQuota`）；模型专属额度池用 `caps`（参照 Step Plan 的 DeepSeek 专属池）。计量单位按官方当前口径写（Credit / Token / 次数），套餐改版要同步。
- 倍率：上游或官方文档给出逐模型倍率时挂徽标；官方「参考倍率」用 `referenceRate`（单值或 `[低, 高]` 区间），显示「参考 xN」，不冒充本账号实价。
- 限流：`rateLimit` 必须声明，`codes` 写实测 429 里的错误码（如 `rpm_limit_exceeded`）。

## 6. 文档与交付

- 渠道事实写进 [APIKEY-CHANNELS.md](APIKEY-CHANNELS.md) 或 [MANAGED-CHANNELS.md](MANAGED-CHANNELS.md)：每条带来源和日期，实测写明条件。
- 交付说明按本清单逐项列出「已实现 / 证据 / 回归用例」，仍有缺口的列出已查来源与下一步。
