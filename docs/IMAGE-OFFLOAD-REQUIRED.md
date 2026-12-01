# IMAGE_OFFLOAD_REQUIRED 排查报告

- 状态：待处理（当前代码未复现同因，合并/重构时需要守住契约）
- 日期：2026-12-01
- 范围：`dsh-unified-router` 0.8.19 工作树；宿主 DSH NEXT（`@deepseek-ai/dsh-llm-pi-ai` + `@deepseek-ai/dsh-compaction-image-offload`）
- 关联修复：`dsh-volcengine-provider` 0.2.25 的 `src/ark-adapter.mjs`（同类缺陷已修复并加回归测试）

## 结论

1. `IMAGE_OFFLOAD_REQUIRED` 是宿主 pi-ai 适配器的**可恢复预算信号**，不是上游 API 错误，也不是插件抛出的。
2. 失败对象带 `failure.offloadImages = N`。宿主的 `compaction-image-offload` 只认这个字段；字段丢失后不会卸载图片，本轮以该错误结束。
3. Volcengine 插件确认存在「重建 `LlmError` 时丢 `failure`」的缺陷，已修复。
4. unified router 当前各包装层逐层核对**未发现**同类丢字段；但生图/读图链路与 Volcengine 一样会把图片放进工具结果，长会话同样会触发该信号。风险集中在合并后新增的统一错误包装，以及自建适配器改写错误的分支。

## 宿主契约

参考实现（宿主 asar 内）：

- `@deepseek-ai/dsh-llm-pi-ai`：`toPiContextWithImages()` 在每次请求装配后调用 `requestImageBudgetFailure()`，超预算时 `throw LlmError.fromFailure({ code: 'IMAGE_OFFLOAD_REQUIRED', message, offloadImages })`。
- `@deepseek-ai/dsh-llm`：`LlmError.failure` 是冻结的可序列化字段集合（`message`、`code`、`status`、`providerRetryAfterMs`、`requestId`、`offloadImages`）；`normalizeLlmFailure()` 在流终止时取 `error.failure`。
- `@deepseek-ai/dsh-compaction-image-offload`：监听 `agent/request-error`，条件是

  ```js
  failure.code === 'IMAGE_OFFLOAD_REQUIRED' && failure.offloadImages !== undefined
  ```

  命中后写一条 `image/offload` 事件、把最旧的 N 张替换为占位文本并重试；**这次重试不占提供方重试预算**。

预算默认值（pi-ai profile）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `maxRequestImageBytes` | 20 MiB | 请求内图片 base64 总字节上限 |
| `maxRequestImages` | 50 | 请求内保留图片**出现次数**上限 |
| `requestImageBudgetCount` | 20 | 固定分摊张数，决定单图额度 |
| `imageOffloadCountQuantum` | 10 | 数量超限时每次卸载的最旧张数 |

因此单图上限为 `floor(20 MiB / 20 / 4) * 3 = 786432` 原始字节（约 1 MiB base64），**20 张满尺寸图刚好占满预算**。

按宿主真实实现计算（每张都按上限编码）：

| 请求内图片出现次数 | 结果 |
|---|---|
| 20 | 恰好 20 MiB，不触发 |
| 21 | 要求卸载 1 张 |
| 30（Seedream 5.5 图层默认张数） | 要求卸载 10 张 |
| 50 | 要求卸载 30 张 |
| 100（图层上限） | 要求卸载 80 张 |
| 51 张小图 | 数量超限，按 10 张一档卸载 10 张 |

注意：预算按**出现次数**计。同一个附件在历史里出现两次就计两次（`uniqueRequestImageRefs` 只在编码时去重）。

## 已确认并修复的同类缺陷（volcengine）

`src/ark-adapter.mjs` 的 `safeError()` 在流式 `catch` 里重建错误：

```js
return new LlmError(message, code);
```

`LlmError` 的结构化字段在 `failure` 上，重建时不传 options 就整体丢失。实测：

```
before: {"code":"IMAGE_OFFLOAD_REQUIRED","offloadImages":10}
after : {"code":"IMAGE_OFFLOAD_REQUIRED"}
host offload handler would recover: false
```

修复：按 Core 的校验口径挑选字段后随新错误一起传回（`status` / `providerRetryAfterMs` / `requestId` / `offloadImages`），`message` 仍用脱敏后的版本。回归测试使用带 `failure` 的 `LlmError` 桩，并覆盖非法值与 getter 抛错的情况。

## unified router 审计

以下均为 0.8.19 工作树，pi-ai 路由（Agnes / 云知声 / 托管渠道 / SenseNova / Raccoon）会经过这些包装：

| 包装层 | 位置 | 行为 | 是否保留 `failure` |
|---|---|---|---|
| token ledger 流 | `lib/backend.js` `recordThroughStream` | `catch` 记录后 `throw error` | 是 |
| 失效模型剔除 | `lib/backend.js` `trackStream` | `catch` 记录后 `throw error` | 是 |
| 渠道总开关 | `lib/backend.js` `withProviderGate` | `yield* open()`，不 catch | 是 |
| 额度调用账号跟踪 | `lib/quota-call-account.js` | `finally` 只做迭代器回收 | 是 |
| 429 重判 | `vendor/sensenova-token-plan/llm-adapter-core.js` `reclassifyStream` | 只改 finish chunk 的 code，`...failure` 展开 | 是 |
| API Key 渠道流 | `lib/apikey-llm.js` `makeStreamWrapper` | 原样 `yield next.value` | 是 |
| CoT 死循环保护 | `lib/cot-loop-guard/stream.js` `guardStream` | 不 catch，仅 `finally` 关闭上游 | 是 |
| OpenAI 兼容传输 | `vendor/channel-pack/src/openai-compat.ts` | `if (error instanceof LlmError) throw error` | 是 |

自建 HTTP 适配器（Qoder / TRAE / Raccoon 自定义流）不经过 pi-ai 的图片预算，抛的是各自的上游错误；它们对非 `LlmError` 的传输错误做的重包装不影响该 code。

**结论：当前没有确认的丢字段点。** `PiAiAdapter` 是该 code 的唯一来源，只要外层不重造错误对象，字段就会完整到达宿主。

## 合并时的高风险点

1. **不要新增“统一错误包装”却不带 `failure`。** 这是本次缺陷的完整成因；合并两个插件时最容易在共用的 `safeError` / `normalizeError` 上重演。
2. **不要把 `IMAGE_OFFLOAD_REQUIRED` 归入配额/限流。** 它不是账号问题；改成 `QUOTA` / `QUEUE` 会同时丢掉字段并触发不必要的换号。
3. **保留 `status` / `providerRetryAfterMs` / `requestId`。** 丢 `providerRetryAfterMs` 会让 429 的 `Retry-After` 失效，丢 `requestId` 会让上游诊断断链。
4. **不要只保留 `message` + `code` 后再序列化。** `structuredClone` 会保留字段，但手工挑字段时容易漏。

## 生图/读图链路对预算的放大

- `lib/image-tools.js:296` 的生成工具每次返回 1 张图；`lib/image-tools.js:348` 的 `image_read` 会把**已有图片再次作为 image block 返回**，同一附件的出现次数 +1。
- `vendor/sensenova-token-plan/llm-adapter-core.js:382` 的 `imageBudgets()` 只声明了 20 MiB 总量、20 张分摊和 1 MiB 单图，没有声明 `maxRequestImages`，因此沿用宿主默认 50 张。
- 如果某渠道官方允许更多图片，可在 profile 增加 `maxRequestImages`；在确认上游限制前不要调高。

## 如何验证（宿主内）

1. **运行态**：长会话累积图片后看日志。出现 `image/offload` 事件 = 自动恢复生效；本轮直接报 `IMAGE_OFFLOAD_REQUIRED` = 字段在某层丢了。
2. **错误文案特征**：带 `N more oldest occurrence(s) must be offloaded.` 就是这条路径（该文案由 pi-ai 生成）。
3. **单元级**：注册一个假适配器，`stream` 抛 `LlmError.fromFailure({ code: 'IMAGE_OFFLOAD_REQUIRED', message: 'x', offloadImages: 10 })`，走 `ctx.llm.registerAdapter` 的同一条注册/包装路径，断言外层收到的 `error.failure.offloadImages === 10`。
4. **回归测试**：把 `LlmError` 桩写成带 `failure` 的真实契约（当前仓库若用裸 `{code}` 桩，这类缺陷不会被发现）。

## 修复清单（若在 unified router 复现）

- [x] 统一错误包装保留 `failure`（`offloadImages` / `status` / `providerRetryAfterMs` / `requestId`）—— 审计确认本仓库无重建点（全树无 `new LlmError(`）。
- [x] 增加 `IMAGE_OFFLOAD_REQUIRED` 透传的回归测试 —— `test/image-offload-passthrough.test.mjs`（4 条：包装层原样透传同一错误对象、源码不得重建 `LlmError`、429 重判只覆盖 `code`、不擅自声明 `maxRequestImages`）。
- [x] 复查账号轮换、429 重判、队列重试不会吞掉该 code —— 见 §unified router 审计表；`reclassifyFinish` 用 `{ ...failure, code }` 展开。
- [ ] （可选）按上游真实限制声明 `maxRequestImages` —— 保持宿主默认 50，在确认上游限制前不调高（回归测试锁死）。

## 回归（2026-12-01）

`node --test test/image-offload-passthrough.test.mjs` 4 条全过。核心断言是**同一个错误对象**穿过
`makeStreamWrapper` 后 `error.failure.offloadImages` 仍为 10：只要包装层不重建错误，字段就到得了宿主。
