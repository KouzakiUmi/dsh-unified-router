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
 * @param {object} entry
 * @param {string} entry.id - 渠道 id（与 `CHANNEL_SPECS` 一致）。
 * @param {string} entry.title - 展示名。
 * @param {object} entry.image - 图像能力数据：`{ models, sizes, ratios, request }`。
 * @param {() => Promise<string|null>} entry.resolveKey - 取该渠道的 API Key。
 * @param {() => boolean} [entry.isEnabled] - 该渠道当前是否启用（缺省视为启用）。
 * @returns {() => void} 注销函数（幂等）。
 */
export function registerImageProvider(entry) {
  const id = typeof entry?.id === 'string' ? entry.id : ''
  if (!id || !entry.image || typeof entry.image.request !== 'function') {
    throw new Error('图像提供方声明无效')
  }
  registry.set(id, Object.freeze({
    id,
    title: typeof entry.title === 'string' && entry.title ? entry.title : id,
    image: entry.image,
    resolveKey: typeof entry.resolveKey === 'function' ? entry.resolveKey : async () => null,
    isEnabled: typeof entry.isEnabled === 'function' ? entry.isEnabled : () => true,
  }))
  return () => { if (registry.get(id)?.image === entry.image) registry.delete(id) }
}

/** 当前登记的全部提供方（顺序即登记顺序）。 */
export function listImageProviders() {
  return [...registry.values()]
}

/**
 * 当前**可用**的图像提供方：已启用且能取到 Key。
 *
 * 逐个取 Key 是顺序的：渠道数量少（个位数），并发取反而更难排查凭据问题。
 * 取不到 Key 的渠道静默跳过 —— 没配 Key 就不该出现在工具的可选项里。
 */
export async function listUsableImageProviders() {
  const usable = []
  for (const provider of registry.values()) {
    try {
      if (!provider.isEnabled()) continue
      if (!(await provider.resolveKey())) continue
      usable.push(provider)
    } catch { /* 凭据读失败按「不可用」处理 */ }
  }
  return usable
}

/** 仅供测试：清空注册表。 */
export function __resetImageProviders() {
  registry.clear()
}