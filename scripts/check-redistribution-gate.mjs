// 公开分发前的再分发授权闸门。只读取 NOTICE 的未决声明，不替代法律判断。
// 本地开发与本地打包不受影响；GitHub Release / npm 等公开分发必须先通过。
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const RULES = [
  { id: 'qoder-auth-wasm', pattern: /\*\*未核实该二进制的独立再分发授权\*\*/ },
  { id: 'unisound-medical-prompt', pattern: /云知声医疗文书分类提示词[\s\S]*?未查到提示词的再分发许可/ },
  { id: 'unisound-ocr-prompt', pattern: /云知声通用 OCR 提示词[\s\S]*?未查到再分发许可/ },
]

export function unresolvedRedistribution(noticeText) {
  const text = typeof noticeText === 'string' ? noticeText : ''
  return RULES.filter(rule => rule.pattern.test(text)).map(rule => rule.id)
}

export function assertRedistributionAllowed(noticeText) {
  const unresolved = unresolvedRedistribution(noticeText)
  if (unresolved.length) {
    throw new Error(`NOTICE 仍有未核实的再分发授权，禁止公开分发：${unresolved.join(', ')}`)
  }
  return true
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const notice = readFileSync('NOTICE.md', 'utf8')
    assertRedistributionAllowed(notice)
    console.log('再分发授权闸门通过')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
