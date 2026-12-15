// 图像模型注册表：各渠道把「自己会生图」这件事声明进来，宿主只注册**一个**工具。
//
// 为什么需要它：原先每个会生图的渠道各注册一个工具
// （`agnes_image_generate` / `bailian_image_generate` / `sensenova_image_generate`），
// 工具数量随渠道线性增长，模型选择器里三个几乎一样的条目，用户分不清该用哪个。
// 现在渠道只声明**数据**（模型 id、尺寸档、比例档、请求构造），由
// `lib/image-tools.js` 汇总成一个 `image_generate`，`model` 参数按当前
// 「已启用且有 Key」的渠道动态枚举。
//
// 分层纪律：本模块是纯数据注册表（无 Node 依赖、无网络），宿主与测试共用；
// 渠道差异只在各渠道规格里，这里不按渠道名分支。

const registry = new Map()

/**
 * 登记一个图像提供方。
 *
 * 两种执行形状（additive，legacy 条目完全不变）：
 * - **legacy**：`image.request(params, images)` 构造请求，共享执行器负责出站、
 *   解析 b64 响应与保存；可用性看 `resolveKey`。
 * - **账号绑定**（P2）：`image.execute(params, images, { signal, context })` 把
 *   「请求构造 + 出站 + 响应解析 +（必要时）无凭据下载」整段委托给渠道；
 *   此时 `image.request` 可省，可用性看 `resolveContext()`。校验、参考图读取、
 *   PNG 去元数据、保存与结果投影仍留在共享执行器（`lib/image-tools.js`）。
 *
 * @param {object} entry
 * @param {string} entry.id - 渠道 id（与 `CHANNEL_SPECS` 一致）。
 * @param {string} entry.title - 展示名。
 * @param {object} entry.image - 图像能力数据：`{ models, sizes, ratios, request?, execute? }`
 *   （`request` 与 `execute` 至少一个）。
 * @param {() => Promise<string|null>} [entry.resolveKey] - 取该渠道的 API Key（legacy 可用性判据）。
 * @param {() => Promise<object|null>} [entry.resolveContext] - 账号绑定可用性判据：
 *   返回 `{ id }`（非空字符串 id）表示可用，`null` 表示不可用。
 * @param {() => boolean} [entry.isEnabled] - 该渠道当前是否启用（缺省视为启用）。
 * @returns {() => void} 注销函数（幂等）。
 */
export function registerImageProvider(entry) {
  const id = typeof entry?.id === 'string' ? entry.id : ''
  const image = entry?.image
  if (!id || !image || typeof image !== 'object'
    || (typeof image.request !== 'function' && typeof image.execute !== 'function')) {
    throw new Error('图像提供方声明无效')
  }
  registry.set(id, Object.freeze({
    id,
    title: typeof entry.title === 'string' && entry.title ? entry.title : id,
    image,
    resolveKey: typeof entry.resolveKey === 'function' ? entry.resolveKey : async () => null,
    isEnabled: typeof entry.isEnabled === 'function' ? entry.isEnabled : () => true,
    ...(typeof entry.resolveContext === 'function' ? { resolveContext: entry.resolveContext } : {}),
  }))
  return () => { if (registry.get(id)?.image === entry.image) registry.delete(id) }
}

/** 当前登记的全部提供方（顺序即登记顺序）。 */
export function listImageProviders() {
  return [...registry.values()]
}

/**
 * 账号绑定上下文是否可用：必须是带非空字符串 `id` 的对象。
 * 可用性判据（`listUsableImageProviders`）与执行前复核（`image-tools.js`）共用这一条。
 * @returns {string} 可用返回上下文 id，否则返回空串。
 */
export function imageContextId(context) {
  return context && typeof context === 'object' && typeof context.id === 'string' && context.id ? context.id : ''
}

/**
 * 当前**可用**的图像提供方：已启用，且**能取到 Key**（legacy）或**能解析出账号上下文**
 * （声明了 `resolveContext` 的账号绑定条目）。
 *
 * 逐个取 Key 是顺序的：渠道数量少（个位数），并发取反而更难排查凭据问题。
 * 取不到 Key 的渠道静默跳过 —— 没配 Key 就不该出现在工具的可选项里。
 * 账号绑定条目同理：解析不出 `{ id }` 就不该出现在可选项里。
 * 两种判据互斥：声明了 `resolveContext` 的条目不再读 `resolveKey`。
 */
export async function listUsableImageProviders() {
  const usable = []
  for (const provider of registry.values()) {
    try {
      if (!provider.isEnabled()) continue
      if (provider.resolveContext) {
        if (!imageContextId(await provider.resolveContext())) continue
      } else if (!(await provider.resolveKey())) continue
      usable.push(provider)
    } catch { /* 凭据读失败按「不可用」处理 */ }
  }
  return usable
}

/** 仅供测试：清空注册表。 */
export function __resetImageProviders() {
  registry.clear()
}
