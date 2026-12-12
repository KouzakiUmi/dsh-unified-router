// 测试用 TS 源码转换：让单测能直接 import `vendor/channel-pack/src/*.ts`。
//
// 为什么不用 Node 内置 `stripTypeScriptTypes(source, { mode: 'transform' })`：
// 该模式在 Node 22.13+/24 可用，但 **Node 26 起被移除**（只接受 'strip'，
// 传 'transform' 直接抛 ERR_INVALID_ARG_VALUE），而 strip-only 又处理不了
// `raccoon-auth.ts` 的 constructor parameter properties。生产构建走 esbuild
//（完整 transform），这里用同一套 esbuild 同步转换，语义与产物一致、跨 Node
// 版本稳定。esbuild 本就是开发依赖（quota-fallback 等测试已在用）。
import { transformSync } from 'esbuild'

export function transformTsSource(source, filename) {
  return transformSync(source, { loader: 'ts', format: 'esm', target: 'node22', sourcefile: filename }).code
}