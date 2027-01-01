// 内置生图渠道规格（纯数据与请求构造方法）。
export const IMAGE_MODELS = ['agnes-image-2.5-flash', 'agnes-image-2.1-flash']
export const IMAGE_SIZES = ['1K', '2K', '3K', '4K']
export const IMAGE_RATIOS = ['1:1', '3:4', '4:3', '16:9', '9:16', '2:3', '3:2', '21:9']
const AGNES_IMAGE_ENDPOINT = 'https://api.agnes-ai.cn/v1/images/generations'

export const AGNES_IMAGE_SPEC = {
  title: 'Agnes', id: 'agnes', models: IMAGE_MODELS, sizes: IMAGE_SIZES, ratios: IMAGE_RATIOS,
  request: (params, images) => ({ url: AGNES_IMAGE_ENDPOINT, body: { ...params, ...(images.length ? { extra_body: { image: images, response_format: 'b64_json' } } : { return_base64: true }) } }),
}

/**
 * 阿里云百炼 Token Plan 的图像生成（DashScope 同步协议）。
 *
 * 已核实要点：
 * - 端点是 /api/v1/services/aigc/multimodal-generation/generation；
 * - 图生图参考图 {image} 必须放在 {text} 之前；
 * - response_format:'b64_json' 对千问图像系列（3.0 / 3.5）的 DashScope 同步协议有效；
 *   万相 2.7 图像 API 参数表没有该参数（只返回 URL），不登记。
 *
 * 2027-01-02 复核官方 Token Plan「接入图像生成模型」文档：
 * - 同一个 multimodal-generation/generation 端点列出 qwen-image-3.0-pro、qwen-image-3.5、
 *   qwen-image-2.0-pro/qwen-image-2.0（团队版专属）、wan2.7-image、wan2.7-image-pro。
 * - 个人版只新增 qwen-image-3.5（千问图像生成与编辑 API 参考：DashScope 协议支持
 *   response_format:'b64_json'，1K/2K 两档计费；文生图/图生图 1–10 张参考图）。
 * - wan2.7-image / wan2.7-image-pro 的官方 API 只返回图片 URL（参数表没有 response_format /
 *   b64_json），legacy 工具只解析 Base64 响应，因此暂不登记为可调用模型。
 */
export const BAILIAN_IMAGE_SPEC = {
  title: '阿里云百炼', id: 'bailian',
  models: ['qwen-image-3.0-pro', 'qwen-image-3.5'],
  // 输出像素面积 512*512 至 2048*2048：1K/2K 两档安全，3K/4K 会超。
  sizes: ['1K', '2K'],
  ratios: IMAGE_RATIOS,
  request({ model, prompt, size, ratio }, images) {
    const [w, h] = ratio.split(':').map(Number)
    const edge = Number(size[0]) * 1024
    const factor = edge / Math.max(w, h)
    const dimensions = [w, h].map(side => Math.max(512, Math.round(side * factor / 64) * 64)).join('*')
    return {
      url: 'https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
      body: {
        model,
        input: { messages: [{ role: 'user', content: [...images.map(image => ({ image })), { text: prompt }] }] },
        parameters: { size: dimensions, n: 1, response_format: 'b64_json' },
      },
    }
  },
}

export const SENSENOVA_IMAGE_SPEC = {
  // 2026-12-24 真拉 token.sensenova.cn/v1/models：生图模型已是 sensenova-u1.6-lite（官方文档同），u1.5 不再列出。
  title: '商汤 Token Plan', id: 'sensenova', models: ['sensenova-u1.6-lite'], sizes: IMAGE_SIZES,
  ratios: IMAGE_RATIOS.filter(ratio => ratio !== '21:9'),
  request({ ratio, size, ...params }, images) {
    const [w, h] = ratio.split(':').map(Number)
    const edge = Number(size[0]) * 1024
    const factor = edge / Math.max(w, h)
    const dimensions = [w, h].map(side => Math.round(side * factor / 32) * 32).join('x')
    return { url: `https://token.sensenova.cn/v1/images/${images.length ? 'edits' : 'generations'}`,
      body: { ...params, size: dimensions, n: 1, watermark: true, prompt_extend: false, response_format: 'b64_json',
        ...(images.length ? { images: images.map(image_url => ({ image_url })) } : { output_format: 'png' }) } }
  },
}
