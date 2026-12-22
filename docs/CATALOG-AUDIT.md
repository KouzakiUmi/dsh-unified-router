# 硬编码模型目录 vs 上游真实目录 —— 审计报告

> **Loomy 已停止支持。** 本文中该渠道的历史目录样本仅用于分析目录差异及缓存问题。

> 审计时间：2026-11-17 上午（Asia/Hong_Kong）。性质：**只读**（未改源码/配置/凭据，未触发登录/续期）。
> 方法：用各渠道已登录账号的**现存 token** 真拉上游目录端点，逐条比对生效兜底表。凭据全程脱敏，报告不含任何 token/key 原文。
> 上游端点：raccoon `GET /api/web/llm/v2/model_catalog`、sensenova `GET /v1/models`、workbuddy `GET /v3/config`、trae `POST /api/ide/v1/batch_get_detail_param`（该渠道目录端点本身是 POST 只读查询）。qoder 因 WASM 签名未实现无法真拉。
> 样本：raccoon 4 账号（2 free / 2 pro）、loomy 4、trae 4、workbuddy 4、sensenova API Key 1。结论限于本次采样账号。

## 1. Raccoon 免费面（`raccoon`）

- 兜底表 `RACCOON_FREE_FALLBACK_MODELS` **2 条**（`vendor/channel-pack/src/raccoon-product.ts`）；上游 **7 条**（2 个免费账号一致；chat 分类 10 条中 3 条 `visible:false` 内部模型）。已核验 HTTP 200 / code=0。
- **兜底有上游无**：无（2 条 id 逐字命中，ctx=256000 / maxOut=63999 一致）。
- **上游有兜底无**（5 条）：`sn-qwen4-max`（0.5，原价 0.75，discount）、`sn-glm-5-3`（0.75）、`sn-kimi-k3`（1）、`sn-glm-5-3-flash`（0.2）、`sn-deepseek-v4-1-flash-1017`（0.25）。免费面兜底只留 2 条是**有意的离线最小集**，不是缺陷，但离线时少 5 个可选。
- **倍率/展示**：兜底名写「· 免费」，上游实际 `limited_free`（原价 0.5 → 生效 0），兜底缺原价。倍率只是展示信息，不是归属判据。

## 2. Raccoon 订阅面（`raccoon-pro`）⚠️ 最严重的 id  mismatch

- 兜底表 `RACCOON_PRO_FALLBACK_MODELS` **4 条**；上游 **8 条**（2 个 pro 账号一致）。已核验。
- **兜底有上游无 —— 4/4 全部不匹配**：上游对**订阅账号**下发的 id 恒带 `-p` 后缀（真实 `model_name`，插件按 `model_name` 原样取 id，见 `raccoon-auth.ts` `parseRaccoonModelCatalog`/`normalizeRemoteModel`）：

  | 兜底 id | 上游订阅面实际 id |
  |---|---|
  | `sn-glm-5-3` | `sn-glm-5-3-p` |
  | `sn-kimi-k3` | `sn-kimi-k3-p` |
  | `sn-glm-5-3-flash` | `sn-glm-5-3-flash-p` |
  | `sn-deepseek-v4-1-flash-1017` | `sn-deepseek-v4-1-flash-1017-p` |

- **上游有兜底无**（8 条）：`sn-sensenova-6-8-flash-p`、`sn-sensenova-6-8-flash-lite-p`（限免，原价 0.5）、`sn-qwen4-max-p`（限免，原价 0.75）、`sn-glm-5-3-p`、`sn-kimi-k3-p`、**`sn-kimi-k3-1-pro-p`（Kimi K3.1 Pro，x1，兜底完全没有）**、`sn-glm-5-3-flash-p`、`sn-deepseek-v4-1-flash-1017-p`。
- **倍率漂移**：兜底名写 `GLM-5-3-Flash · x0.2→x0.1`，上游现 `billing_status=normal`、生效 0.2 → **促销已结束**，兜底仍展示 0.1 折后价。
- **id 语义（用户 2026-11-17 确认）**：`-p` 后缀 = **订阅专属模型**。故兜底表的无后缀 id（`sn-glm-5-3` 等）是免费面 id，订阅面兜底用它们是**确定的缺陷**（不再是「未核验」）：离线兜底命中时订阅面会给出免费面 id，与订阅账号上游目录不符。联机路径恒用上游目录（-p id），不受影响。修复方向：订阅面兜底表 id 改为 `-p` 版本（并补 `sn-kimi-k3-1-pro-p` 等真实订阅模型）。

## 3. Loomy

- 兜底表 `LOOMY_FALLBACK_MODELS` **10 条**（2026-09-26 快照）；上游 chat 6～7 条/账号，4 账号合并 7 条（`type=image` 3 条被过滤）。已核验 4/4。
- **兜底有上游无 —— 4 条**（表里均已标 stale）：`deepseek-v4-flash-0731`（被 `deepseek-v4-flash-1017` 取代）、`MiniMax-M3`、`Kimi-k2.6`、`qwen-3.8-max`。
- **上游有兜底无 —— 1 条**：`deepseek-v4-flash-1017`（显示名 "DeepSeek V4.1 Flash 1017"，x2.0），与 `DeepSeek-V4.1-Flash` 并存为两个 id。
- **参数漂移**：`mimo-v2.5` ctx 1048576 → **1024000**；`auto` 上游无 `context_length`（兜底多报）；其余一致。`maxTokens:393216` 仅兜底有（上游不下发）。
- **账号间差异**：2 个账号上游没有 `auto`（只 6 条 chat），兜底固定含 auto。
- 档位：上游 `default_reasoning_effort=low`，插件有意改 high（设计决定，非漂移）。

## 4. TRAE ⚠️ 最陈旧的一张表

- 兜底表 `TRAE_FALLBACK_MODELS` **32 条**；上游 22 通道 603 条原始 → 去重 113 id → 经插件四道过滤（通道白名单、`usage==='chat_completion'`、`config_switch`、`is_invisible_to_user`）后 **37 条有效**。已核验 4 账号一致。
- **32 条里只有 9 条仍在上游有效目录**。**兜底有上游有效目录无 —— 23 条**：
  - 彻底删除：`explore_sub_agent_v13`。
  - 上游仍在但全标 `is_invisible_to_user=true`（`qwen-3.7-plus` 例外：可见副本只在非白名单通道 builder/chat）：`DeepSeek-V4-Flash-Official`、`seed-code-pro-0430`、`glm-5.2`、`glm-5-turbo`、`kimi-k2.7-code`、`qwen-3.7-plus`、`sagitta`、`aquila`。
  - 兜底 isHidden / usage 不符被插件过滤（联机永远不可见，只可能出现在离线兜底）：`browser_use_subagent`、`explore_sub_agent_v2`、`summary`（usage=summary）、11 个 `custom_model_*`（usage=custom_model）。
- **上游有兜底无 —— 28 条**：`DeepSeek-V4-Pro-Official`、`Doubao-Seed-Code`、`Doubao-Seed-Evolving`、`code-review-judge`、`deepseek-V3`、`deepseek-V3.1`、`deepseek-v4.1-flash`、`doubao-2.0-mini`、`glm-4.7`、`glm-5.1`、`glm-5.3`、`glm-5.3-flash`、`glm-5.3-flashx`、`glm-5v-turbo`、`kimi-k2.5`、`kimi-k3.1-pro`、`kimi-k3.1-pro-highspeed`、`mimo-v2.6-flash`、`mimo-v2.6-pro`、`minimax-m2.7`、`minimax-m3.1-flash`、`multimodal_image_kimi-k2.5`、`qwen-3.5`、`qwen-3.6-plus`、`qwen3.8-flash`、`qwen3.8-max`、`qwen4-max`、`step-5-preview`。
- **参数漂移**：兜底把 32 条全写成 ctx=200000；上游按通道实为 116000/184000/200000/256000/232768/272000/96000/34096，另有 Max 模式 1M 档（兜底未表达）。交集 9 条中 `Doubao-Seed-2.1-Pro`/`-Turbo`（256k/116k/232768）、`Doubao-Seed-2.0-Code`（184k）不符，`minimax-m3` 部分不符，其余 5 条一致。
- 倍率：上游 `display_contact_config` 携倍率/活动，兜底无价格字段（信息缺失）。
- 后续宿主公开快照复核：`code-review-judge` 和 `multimodal_image_kimi-k2.5` 随公开对话条目返回，辨别须使用真实调用 ID，不能依赖显示名或上游隐藏标志。旧对话模型仍保留在设置目录，确认同目录有后继时不默认启用。

## 5. WorkBuddy

- 内置 `CN_MODELS` **15 条**（`vendor/workbuddy/index.mjs`）；上游 `GET https://copilot.tencent.com/v3/config` → `cfg.agents[cli].models` **16 条**（4 账号一致；`cfg.models` 明细 60 条，插件只投影 cli agent 的 16 条）。已核验 4/4。
- **内置有上游无 —— 8 条**：`hy4-preview-f`、`hy3`、`hy3-x`、`glm-5.1`、`glm-5v-turbo`、`minimax-m3`、`kimi-k2.7`、`kimi-k2.6`。
- **上游有内置无 —— 9 条**：`hy4std`（x0.29）、`hy4flash`（x0.03）、`hy4flash-free`（x0.00）、`space-bunny`（x0.08）、`minimax-m3.1-flash`（x0.08）、`kimi-k3.1-pro`（x0.97）、`kimi-k2.8-preview`（x0.77）、`step-5-preview`（x0.33）、`mimo-v2.6-pro`（x0.13）。
- **参数漂移**：`auto` ctx 168000 → **256000**、out 缺 → 32000；`kimi-k3-1` out 缺 → 32000；其余一致。
- 倍率：内置不含倍率；上游 credits x0.00～x1.62（含限免/夜间促销）。倍率非归属判据。

## 6. SenseNova Token Plan

- **无硬编码模型目录**（已核实）：`lib/sensenova.js` 只从 `llm-models.js` 取 `buildDescriptors`，目录走上游 `GET https://token.sensenova.cn/v1/models`（Bearer API Key）。`llm-models.js` 只有 `FALLBACK_CONTEXT_WINDOW=128e3` 等默认参数。
- 上游实测 HTTP 200，**8 条**：`deepseek-v4-flash`、`deepseek-flash`、`glm-5.2`、`glm-5.3`、`kimi-k3`、`sensenova-6.8-flash`、`sensenova-6.8-flash-lite`、`sensenova-u1.5-lite`（output=image）。无差异可比。

## 7. Qoder 中国版 —— 2026-11-17 历史快照

> **现行实现**：`refreshRemoteModels()` 优先读取账号结构化目录，失败后才尝试 CLI、缓存和策展表。实时目录可按 `promotion` 的起止时间重算错峰倍率。以下是当时的采样条件，不是接入限制。

- 硬编码表 `QODER_CN_FALLBACK_MODELS` **11 条**：`auto`、`fast`、`qmodel_38max`、`qfmodel`、`dmodel`、`dfmodel`、`gmodel`、`gfmodel`、`kmodel_latest`、`kmodel`、`mmodel`。
- 当时的 `QoderAdapter.refreshRemoteModels()` 仅返回 `{count, source:'fallback'}`，`listModels()` 只读 `product.fallbackModels`。
- 表内 isFree/priceFactor/促销窗口（qmodel_38max 错峰 4 折 22:00–08:00、qfmodel priceFactor 0 + 原价 0.1）与 dmodel/gmodel/kmodel 的 stale 标记全是编译期快照，**无法核验**。

## 8. 死代码与覆盖键失效

- **`vendor/sensenova-token-plan/raccoon-models.js` 的 `RACCOON_FALLBACK_MODELS`（6 条）对本插件是不可达的 vendor 残留**。引用链：raccoon-models.js ← index.js ← lib/sensenova.js（只取 sensenova 导出，不取 raccoon 半）。全仓 grep（lib/src/scripts/test，排除构建产物）：`fetchRaccoonCatalog`/`buildRaccoonDescriptors`/`RACCOON_FALLBACK_MODELS` 零引用；本插件 raccoon 走 channel-pack（backend.ts import raccoon-adapter.ts + raccoon-product.ts）。两张表差异：死代码 6 条混免费+付费、deepseek 用无后缀 `sn-deepseek-v4-1-flash`、maxOut 65536、sn-glm-5-3 vision=false；生效表 2+4 切分、deepseek 用 `-1017`、maxOut 100000、supportsImage=true。
- **`RACCOON_IMAGE_CAPABILITY_OVERRIDES` 覆盖键永不命中（潜在失效，当前无影响）**：键是 `sn-deepseek-v4-1-flash`（无日期后缀）与 `sn-glm-5-3-flash`（raccoon-product.ts），上游现用 `sn-deepseek-v4-1-flash-1017` / `-1017-p` → deepseek 覆盖键不命中；sn-glm-5-3-flash 免费面仍命中、订阅面（-p）不命中。今天无影响（上游 tags 已含 vision）；一旦上游把 vision 从 tags 撤掉，这条兜底失效。

## 9. 总结

**A. 明显过时（离线会给出上游不存在/不可用的模型）**
1. TRAE：32 条中 23 条不在有效目录，另缺 28 个上游新模型 → 建议整表重采。
2. Raccoon 订阅面：4/4 id 与上游命名不一致（-p 后缀），缺 4 个真实模型（含 sn-kimi-k3-1-pro-p）。
3. WorkBuddy：15 条中 8 条下架，缺 9 条在用模型。
4. Loomy：10 条中 4 条下架（均标 stale），缺 deepseek-v4-flash-1017。

**B. 快照漂移（归属仍对，参数/价格过期）**
- Loomy mimo-v2.5 ctx、auto 多报 ctx；WorkBuddy auto ctx；TRAE 全表 ctx 拍平 200k；Raccoon GLM-5-3-Flash 促销文案过期、免费两条缺原价。

**C. 无法核验**
- Qoder CN（WASM 未实现，恒兜底）；Raccoon -p id 实际可调用性（需计费推理，超出只读范围）。

**D. 无硬编码目录**：SenseNova Token Plan（纯上游，8 条）。

## 10. 未覆盖项

- 未验证任何模型能否真正推理（未发 chat/completion，避免计费与副作用）。
- 未审计范围外 product（lobsterai/cline/zcode/opencode/minimax/gemini，未接入）。
- src/client/ 无模型清单副本（grep 未命中模型 id 字面量，只有 provider 元数据与 MODEL_ALIASES 展示别名）。
- 未核验 Loomy 客户端对 spark-x 的 262144 本地覆盖、TRAE Max 模式实际可用性。
- Raccoon 每侧仅 2 账号样本，结论限于当前套餐下这两个账号一致。

## 11. 过程瑕疵披露

读取凭据文件做结构核验时，一段脱敏脚本曾把 `.credentials.yaml` 的 `refs:` 行**前 120 字符**输出到子代理工具日志（含 token 前缀片段，非完整凭据）。本报告与交付消息不含任何凭据值。建议不外传那次工具日志；如有顾虑可重新登录轮换相关凭据（属独立操作，需另行授权）。

## 12. 增补（2026-11-18 真拉）：Raccoon 官方更新逐模型思考深度

主会话用现存凭据真拉 pro/free 两侧 `model_catalog`（HTTP 200），确证两点：

**A. 上游目录已带逐模型思考配置 `params.raccoon_thinking`**（插件 `normalizeRemoteModel` 完全不解析、`raccoonReasoningInfo()` 仍硬编码两档，依据是旧实测「reasoning_effort 无效」——已经过时）：
```
params.raccoon_thinking = { managed:true, supported:true, can_disable:bool,
  display_levels:[{value:"level_1",label:"Minimal"} … {value:"level_5",label:"Max"}],
  default_level:"level_1"|"off" }
```
逐模型档位（free 无 -p / pro 带 -p 同形）：sensenova-6-8-flash 五档 Minimal/Low/Medium/High/Max、can_disable=false、默认 level_1；sensenova-6-8-flash-lite 四档（缺 Medium）、can_disable=true、默认 off；qwen4-max / glm-5-3 / kimi-k3-1-pro / glm-5-3-flash / deepseek-v4-1-flash-1017 多为三档 Minimal/Medium/Max；glm-5-3/kimi-k3-1-pro/glm-5-3-flash can_disable=false 默认 level_1，qwen4-max/deepseek-v4-1-flash-1017 can_disable=true 默认 off。ctx/maxTokens：sensenova 系 256000/63999，其余 1000000/100000。

**B. free/pro 账号上游各见 7 个可见 chat 模型**（不是兜底表的 2/4）：sensenova-6-8-flash、sensenova-6-8-flash-lite、qwen4-max、glm-5-3、kimi-k3-1-pro、glm-5-3-flash、deepseek-v4-1-flash-1017（pro 各带 -p）。兜底表「免费 2 / 订阅 4」是离线最小集且订阅 id 缺 -p，均过时。

**缺口**：目录只给展示档位 display_levels，**请求侧如何发 level 未知**（旧 extra_body.thinking.type 仅 enabled/disabled）。需查官方客户端请求构造或计费探针确证 wire 格式后才能接住逐模型档位（用户已选「查官方请求格式再实现」，raccoon-thinking-wire 子代理进行中）。
## 13. 增补（2026-11-18 实测）：思考档位 wire 格式 + CoT 泄漏根因 + 兜底表重采

### A. 请求字段：**顶层** `raccoon_thinking_level`（三层对照实测）

模型 `sn-qwen4-max-p`（pro 目录生效倍率 0，**本次探针不产生扣费**），判据为响应通道与 `reasoning_tokens`：

| 请求 | 结果 |
|---|---|
| 不发音思参数 | `delta.content` 有值、**无** `reasoning_content`，`reasoning_tokens=0` |
| 顶层 `raccoon_thinking_level:"level_3"` | ✅ `reasoning_content` 独立成通道，`reasoning_tokens=6` |
| `extra_body:{"raccoon_thinking_level":"level_3"}` | ❌ `HTTP 400 param raccoon_thinking_level invalid` |

官方客户端同口径（静态勘察）：box-agent 给 OpenAI SDK 传 `extra_body={'raccoon_thinking_level': level}`，SDK 把它**平铺进顶层 body**；托管路径上**跳过**旧的 `thinking.type` / `reasoning_effort`（两者互斥）。取值原样透传 `level_1`…`level_5`，客户端不做 token 映射。**`off` 不发字段**（2026-12-05 复核官方公开源码 `llm/reasoning.py` 的 `unified_thinking_params`：关闭思考返回空参数集、交服务端默认；magpie 实测字面量 `"off"` 上游不认——`sn-deepseek-v4-1-flash-1017` 发 `"off"` 452 思考 token、不发字段 409，发了也关不掉）。目录默认 off 的模型因此不思考；默认思考的模型保持自身默认。`can_disable=false` 的手改残留 off 仍退默认档（官方钳 `level_1`，本仓库口径宁可多思考）。

### B. 「CoT 泄漏到 assistant」的根因 = 思考实际处于关闭态

会话记录（2026-11-17~18，`sn-qwen4-max-p`）里有 **18 处**正文泄漏规划：`assistant` 消息**只有 `text` 块、没有 `reasoning` 块**，内容形如「Let me add the new design facts to AGENTS.md: 1. …」后接工具调用。

机制：该模型目录 `default_level: "off"`，而插件从未发过 `raccoon_thinking_level`（旧实现只发 `extra_body.thinking`，托管模型不认），于是每次请求都落在**思考关闭**档 —— 这类推理模型没有隐藏草稿区，规划就写进正文。探针 A 行（关闭态）复现：`reasoning_content` 完全为空、`reasoning_tokens=0`。

⇒ 探针的 `level_3` 让规划进入 `reasoning_content`（B 行）。上游默认关闭或偏低时，插件优先选择托管中档（`level_3`），`off` 仍可手动选择。

### C. 兜底表重采（2026-11-18 实测，两侧各 7 条）

免费面（无 `-p`）：`sn-sensenova-6-8-flash`(0×/0.5× 限免至11-30) · `sn-sensenova-6-8-flash-lite`(同) · `sn-qwen4-max`(0.5×/0.75× 折扣至11-22) · `sn-glm-5-3`(0.75×) · `sn-kimi-k3-1-pro`(1×) · `sn-glm-5-3-flash`(0.2×) · `sn-deepseek-v4-1-flash-1017`(0.25×)。

订阅面：同上 7 条但 **id 一律带 `-p`**；其中 `sn-qwen4-max-p` 为限免（0×，活动至11-22）、`sn-sensenova-*-p` 限免至11-30。

与旧表的差异：旧表「免费 2 / 订阅 4」是把同一份目录按倍率切开的历史产物，且订阅 id 缺 `-p`（发出去会走另一条模型线）。§8 记录的「`RACCOON_IMAGE_CAPABILITY_OVERRIDES` 覆盖键永不命中」已修：比对前先剥掉 `-p` 后缀，并补入 `-1017` 形态。

### D. 仍未覆盖

- 各 `level_N` 的服务端 token 预算语义（上游不映射，只能按档位名理解）。
- `off` 档在真实 agentic 长任务上的正文泄漏概率（本次只做了小样本复现，未做大样本统计）。

## 14. 更正与收尾（2026-11-18 二次真拉）：`qwen3.8-max` 从未在 Loomy 上游存在

复核用户报告的异常模型时，再次将当日账号可见目录与插件缓存逐项对比，确认旧开关可能让已下架的模型重新出现在设置页。

⇒ **本文 §… 的「上游有兜底无」里把 `qwen3.8-max` 算作 Loomy 上游模型是错误归因**（那一批清单混入了其它渠道的样本）；Loomy 上游从未下发该 id。当前兜底表 7 条与上游 chat 目录**逐条一致**（另有 3 条 image 模型不属本插件的 chat 目录）。

### 真正的根因：不是兜底表，是黑名单复活

- `~/.dsh/channel-pack/state.json` 的 `disabledModels.loomy` 里有历史残留 `{"qwen-3.8-max": true}`（旧兜底表时代的开关记录）。
- `model.list` 旧实现有一条「保底」逻辑：把「黑名单里有、当前目录里没有」的 id 用裸 id 补成一行（`catalog.push({ id, name: id })`）。
- ⇒ 一个**上游已不存在、兜底表里也没有**的 id，仅凭历史状态就被复活成设置页里的一行模型。

### 修法（内部迭代 0.9.3，已并入 0.3.0）

1. 删掉黑名单补回逻辑：目录只认适配器的 `listAllModels()`（不套黑名单的全量目录），黑名单只用于标记 `disabled`；「已失效」仍走独立 dead 表路径（`dead: true` + `model.clearDead`），那是用户恢复入口。
2. 目录来自**远端真拉**时（适配器 `isRemoteCatalog()`），`model.list` 调 `pool.pruneDisabledModels()` 把目录里已不存在的黑名单键删掉并落盘；兜底目录不剪（精选子集 ≠ 上游全量，剪了会误删表外模型偏好）。
3. 回归用例 `test/model-blacklist-hygiene.test.mjs`（3 条）：过期 id 不进列表 / 远端目录后剪枝且保留真实模型的偏好 / 退回兜底时不剪。

### 各渠道硬编码表当前状态（同日核对）

| 渠道 | 兜底表 | 与上游的核对结论 |
|---|---|---|
| Loomy | 7 条 | ✅ 与真拉 chat 目录逐条一致 |
| Raccoon | 免费 7 / 订阅 7 | ✅ 与真拉目录一致（订阅 id 带 `-p`） |
| TRAE | 20 条 | 2026-11-18 以 `solo_agent` 真拉重建（含上游仍在列的 `minimax-m3`） |
| WorkBuddy | 16 条 | 2026-11-18 按 live `agents[cli].models` + `cfg.models` join 重建 |
| Qoder CN | 12 条 | ⚠️ 目录端点需专有 WASM 签名，无法只读核验；优先走官方 CLI，表仅作 CLI 不可用时的策展目录 |
| 商汤 Token Plan | 无模型表 | 纯上游 `GET /v1/models` |

> 表中是当日历史快照，不代表当前安装版本。Qoder 中国版现行结构化目录、CLI、缓存的次序与仅有名称时的取舍见[目录说明](QODER-CLI.md)。兜底表只在「拉不到上游」（未登录 / 网络失败）时兜底；它不能替代账号当下的可用目录。

## 15. 增补（2026-12-17 真拉复核）：TRAE「异常窗口/输出数值」均为上游逐通道真实声明

用户报障「有些上下文窗口和最大输出数值异常」。本次用未过期账号**只读**真拉
`POST /api/ide/v1/batch_get_detail_param`（22 通道全量，HTTP 200），用插件自己的
`parseTraeBatchModelList` 重新解析并与磁盘缓存逐条对比：**39 条模型、0 差异**。
原始响应中逐字可见下列声明（`context_window_tokens` / `model_detail_list[].max_tokens`）：

| 模型 | 通道 | 上游原始声明 | 结论 |
|---|---|---|---|
| deepseek-V3 / doubao-2.0-mini | git_ai | `{dev:34096}`，输出 4096 | 上游原样，非解析错 |
| deepseek-V3.1 | code_reviewer | `{dev:136192}`，`__dev` 8192 | 上游原样 |
| minimax-m2.7 / qwen-3.6-plus / Doubao-Seed-2.1-Pro 等 | builder_v3 | `{dev:116000}`，输出 16000 | 上游原样 |
| Doubao-Seed-2.0-Code | solo_coder | `{dev:184000,max:184000}`，`__dev/__max` 均 16000，`max_mode:true` | 上游原样；max==dev 故不开放 Max 档（正确） |
| mimo-v2.6-flash / pro | solo_agent 等 | `{dev:200000,max:981504}`，`__max` 64000 | **981504 是上游写的数**，不是 1M 也不是解析错 |
| deepseek-v4.1-flash-1214 | chat_v3 | `{dev:116000,max:1000000}`，`__dev` 16000 / `__max` 64000 | 常规与 Max 差距大是上游原样 |
| glm-4.7 | code_review_summary | `{dev:116000}`，16000（其余通道均 hidden） | 上游原样 |

**外部对照（2026-12-17 获取）**：
- `autumnsentiment/Trae2api-cn` main（1248252，2026-12-12）`src/model_limits.py`：
  `descriptor_context_window` 读 `context_window_tokens.dev/max`、`descriptor_output_tokens`
  读 `__dev/__max` 明细的 `max_tokens`，与本插件同一套字段口径；`descriptor_max_profile`
  明确「不为目录未声明的模型合成 1M/预算」，`prompt_max_tokens = max_context - max_tokens`
  （**声明窗口是总窗口，输出从中预留**）。无逐模型静态数值表。
- `Ebony-Vinyl/dsh-our-free-model` v3.1.2（d83417d，2026-12-16）`docs/issue-1055-trae-auth-routing.md`：
  Max 默认关；关时「200,000 总窗口 + 32,000 输出 → 168,000 提示词」；Max 只用远端标记模型
  声明的窗口（至 1M）。其 fallback 数值自认是估值。**本插件 Max 默认开是用户要求的有意差异**
  （见 `trae-product.ts` 注释），不是漂移。
- 官方 CN 文档（docs.trae.cn 企业模型设置/内置模型/CLI Max）只给「未开 Max 200k、开 Max 1M」
  的模式级说明，无逐模型 token 数；国际版文档 Regular 最高 272K。34096/136192/981504/184000/116000
  在任何外部来源均无记录——它们是 live descriptor 值，不是静态规格。
- `connectedGraph/trae2api-web`（2026-12-14 起停止维护）与 `luckymiaow/trae-mate` v1.2.0 均无逐模型数值。

**唯一可议的插件行为（非解析缺陷，已修）**：`minimax-m2.7` 与 `qwen-3.6-plus` 同时在
`builder_v3`（116K/16K）与 `solo_coder`（200K/32K）可调用且**倍率相同**（0.27 / 0.26），
旧白名单顺序 builder_v3 在前，故发布并出站小档。经用户确认，2026-12-17 把
`solo_coder` 提到 `builder_v3` 之前（`resolveChannelList`），兜底表两条目同步改落
`solo_coder` 200K（常规输出走产品级 32000）。真拉快照端到端复验：仅这两个模型
改档，其余 37 条不变；`max_mode` 标记虽真但 max==dev / 缺 max，不开 Max。
回归 `test/trae-catalog-merge.test.mjs`（新增优先级用例）+
`test/trae-fallback-catalog.test.mjs`，全量 1937 条通过。

**上游脏数据（无实际影响）**：`solo_work_lite` / `solo_work_remote` 的 `Doubao-Seed-2.0-Code`
条目 cwt `{dev:232768}` 却挂 `Doubao-Seed-2.1-Turbo__dev:32768` 明细；`solo_design_*` 的
Doubao-Seed-2.1-Pro 条目明细名也是 Turbo。这些条目均 `is_invisible_to_user:true`，已被硬性过滤。

原始快照（3.6 MB，含 22 通道全量条目，不含凭据）本次存于会话临时目录 `/tmp/trae-probe/raw-batch.json`，
未入库；关键声明已摘录上表。

## 16. 增补（2026-12-17 桌面端/CLI 解包分析）：异常数值与接入方式无关

用户假设「异常数值是 CLI 接入方式造成的」。本次下载并解包官方桌面端与 CLI 逐段核对，
结论：**插件的目录接入与桌面端同端点、同字段、同语义；数值是服务端逐通道配置，与客户端无关。**

### A. 样本（全部官方 CDN，sha256 校验）

| 产物 | 版本 | 来源与校验 |
|---|---|---|
| TRAE CN Linux x64 tar.gz | 3.3.42（构建 2.3.17110，2026-03-28） | AUR `trae-cn-bin` PKGBUILD 的 CDN URL，sha256 逐字匹配 |
| TRAE CN Windows x64 exe | **3.4.32**（构建 2.3.115364，2026-12-09） | winget `ByteDance.Trae.CN` manifest，sha256 逐字匹配（Inno 6.4，innoextract 1.9 不支持，未用） |
| TRAE CN Linux arm64 tar.gz | **3.4.32**（同构建 2.3.115364） | 同版本目录 `…/stable/2.3.115364/linux/TRAE_CN-linux-arm64.tar.gz`（新命名无空格；旧命名 404） |
| traecli linux-aarch64 | 0.223.0（2026-12-16 发布） | `trae-cli/v2/public/stable/latest.json` 的 URL 与 sha256 |

3.3.42 是旧协议（`model_list` / `get_detail_param` / `llm_raw_chat`，无 `batch_get_detail_param`、
无 `context_window_tokens`），仅作架构参照；**结论以 3.4.32 为准——与插件 impersonate 的版本完全相同**。

### B. 桌面端 3.4.32 的目录接入与数值消费

目录逻辑在 `modules/ai-agent/libharness.so`（Rust，`harness/cloud-api/src/model_config.rs`）与
`node_modules/@byted-icube/ai-modules-chat`、`solo-lite` 的 JS 模块：

- `BatchGetConfigDetail` 请求体 `{functions, access_type, mode_type, agent_type,
  current_config_info, ab_force_vids, ab_autotest_advanced_mode, show_custom_model}` ——
  与插件 `fetchModelsUncached` 同形；网关 `trae-api-cn.mchost.guru`、appId
  `6eefa01c-1036-4c7e-9ca5-d891f63bfcd8` 与插件完全相同。
- **UI 显示窗口**：`getModelMaxModeOpen(model) ? context_window_tokens.max : .dev`
  （模型选择器与 Max 开关提示「Enable for a larger context window up to {maxContext}」）——
  与插件 `contextWindowFor` 的 dev/max 分流一致。
- **预算字段**：自定义模型面板 `tokenInput = prompt_max_tokens`、`tokenOutput = max_tokens`、
  `toolCallRounds = max_turn`；出站 `model_hyper_params` 成套带 `max_tokens` / `prompt_max_tokens`。
- **`prompt_max_tokens` 语义实证**（本次真拉原始数据逐通道成立）：
  `prompt_max_tokens = dev(或 max) − max_tokens`。怪数字因此都是「整数提示词预算 + 输出预算」：
  git_ai `30000+4096=34096`、code_reviewer `128000+8192=136192`、builder_v3/chat_v3
  `100000+16000=116000`、solo_coder Seed-2.0-Code `168000+16000=184000`、
  Max `936000+64000=1000000`、mimo `917504+64000=981504`。
  即 **dev/max 是总窗口（输入+输出）**，与 OFM issue-1055 的口径一致，插件把 dev 当
  DSH contextWindow（总窗口）发布是正确的。

### C. 官方 CLI（traecli 0.223.0，codex-rs fork）

- 聊天走 **`api/agent/v3/llm_utils_chat`**（内部名 `trae_utility_chat_http`， utility 短辅助接口），
  目录走 `batch_get_detail_param` —— **与插件同路**；不查询 `create_agent_task`。
  公共构建缺「utility request encryption material」（加密分支不可用），与插件明文请求可用一致。
- ToB 目录请求（`debug tob-config` 实测渲染）：`functions:["chat"]`、`access_type:4`、
  `app_id:7b3f9dc2-…`、`version_code:20260908` —— 企业专用窄请求，与桌面/插件的 IDE 身份不同；
  ToC 默认 `solo_agent`。登录 `auth_from=traecli`、`login_channel=native_ide`、
  `client_id=ono9krqynydwx5`（与 IDE 同一客户端号）。
- 自带 `bdms/libmetasecml.so`（字节设备安全）与 bwrap 沙箱；`debug models` 未登录时为空目录。

### D. 真正的差异与结论

1. **聊天传输不同**：桌面 Agent 模式走服务端 agent（`create_agent_task` / v5 `generate`，
   见 §v5 两份文档），插件与 CLI 走 `llm_utils_chat` 客户端循环。但**目录数值同源**——
   都是服务端按 function 下发的配置，接入方式不改变它们。
2. **目录范围不同**：桌面 Auto Mode 选择器只展示 `solo_agent` 通道模型（200K/256K + Max 1M）；
   插件目录是**全部可调用通道的超集**，所以 git_ai / code_reviewer / builder_v3 的小窗口模型
   （34096 / 136192 / 116000）才出现在列表里。桌面在对应功能（git 提交、代码审查、Builder）
   里用的就是这些值，不是异常。
3. 因此「CLI 接入方式造成数值异常」的假设**不成立**；唯一真实的择优缺陷（builder_v3 优先于
   solo_coder）已在 §15 修复。若要进一步比对桌面服务端 agent 的会话级预算
   （`create_agent_task` 的 `model_config` 事件），需一次计费的最小推理探针，另行授权。

解包产物存于会话临时目录 `/tmp/trae-desktop/`（app3432 = 3.4.32 桌面、cli = traecli、
app = 3.3.42 桌面），未入库。

## 17. 增补（2026-12-17 修复）：版本码过期挡住新目录——Coze-2.2-Turbo 与 350K 升级

用户报障「Coze-2.2-Turbo 插件读取不到，桌面端才能用」。根因**不是端点选择，而是
`ideVersionCode` 过期**：服务端按 `X-Ide-Version-Code` 选择配置版本。

### A. 实测证据（四账号一致，只读 batch 探针）

- 旧码 `20260917`（插件原值，2026-12-11 实测快照）：623 条原始条目，**无 Kuka-T**。
- `20260918` 仍无；**`20260925` 起出现**；`20261001` / `20261201` / `20261215` /
  `20261217` 均 636 条。Coze-2.2-Turbo 的内部 id 是 **`Kuka-T`**（3.4.32 harness
  路由表 `"Kuka-T": "doutops"` 佐证；按显示名搜 coze 会漏）。
- 新码下 `solo_agent` / `solo_agent_remote` 均可见 Kuka-T：`dev:350000`、
  `max:1064000`（remote 为 1000000）、`__dev:32000`、`__max:128000`（remote 64000）、
  `max_mode:true`、`multimodal:true`、`support_thinking:false`。
- **整个 solo_agent 主力目录同步升级**（新旧码逐值对比）：20 个 Max 模型
  `dev 200000→350000`、`max 1000000→1064000`（mimo `981504→1045504`，差值恒 18496）、
  `__max 64000→128000`；`deepseek-v4.1-flash-1214` 与 `doubao-seed-2.2-turbo` 从
  chat_v3 落 solo_agent（1214 升级为 350K/32K，Max 1064000/128000）。
- 桌面端动态取版本码：3.4.32 `extension.js` 的
  `x-ide-version-code = getDomainConfig().xVersionCode.toString()`（域配置下发），
  所以桌面能看到新目录；CLI 编译默认 20260728（ToC）/ 20260908（ToB）同样看不到。
- 聊天验证：新码 + Kuka-T + solo_agent 最小请求 HTTP 200 SSE，正常进入排队
  （queue position 135，试用模型拥堵），无 4001/4011——新码聊天路径可用。
  探针消耗 2 次试用次数（活动期 0 积分）。

### B. 官方活动背景

docs.trae.cn「Coze-2.2-Turbo 模型限时免费体验」：2026-12-03 12:00 至 **12-17 12:00**
（北京时间），个人版全体用户每日限次、0 积分，企业版不上线。因此 Kuka-T 是临时模型，
**不入永久兜底表**（结束后大概率下架）；版本码升级本身是永久修复。

### C. 修复内容

- `trae-product.ts`：`ideVersionCode` 20260917 → **20261217**（实测快照，注释注明
  门槛 ≥20260925 与桌面动态机制，需定期重测）；兜底表按新码重采（20 个 Max 模型
  350K/1064000/128K、mimo 1045504，1214 与 2.2-turbo 改落 solo_agent）。
- 推荐排除随之变化：2.2-turbo / 1214 与 2.1-Turbo / v4.1-flash 同通道后，按同族旧版
  正常顶替（`backend.test.mjs` 期望表更新；跨通道保护逻辑仍由合成 fixture 锁死）。
- 回归：`trae-fallback-catalog` / `trae-auth-protocol` / `trae-errors` /
  `automation-and-ux` / `backend` 更新断言；全量 1937 条通过，check:residue 干净。
- 生效需宿主重载插件；重载后目录刷新即见 Kuka-T（试用期内）与升级后的主力规格。
