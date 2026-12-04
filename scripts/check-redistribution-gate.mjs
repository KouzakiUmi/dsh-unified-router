// 公开分发前的第三方材料声明闸门。只检查 NOTICE 是否单独列示三类材料，不替代法律判断。
// 本地开发与本地打包不受影响；GitHub Release / npm 等公开分发必须先通过。
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const SEPARATE_NOTICES = [
  { id: 'qoder-auth-wasm', pattern: /### Qoder WASM 二进制[\s\S]*?本项目 MIT 不覆盖该二进制/ },
  { id: 'unisound-medical-prompt', pattern: /### 云知声医疗文书分类提示词[\s\S]*?本项目 MIT 不覆盖该提示词/ },
  { id: 'unisound-ocr-prompt', pattern: /### 云知声通用 OCR 提示词[\s\S]*?本项目 MIT 不覆盖该提示词/ },
]

export function unresolvedRedistribution(noticeText) {
  const text = typeof noticeText === 'string' ? noticeText : ''
  if (!/## 不适用本项目 MIT 的第三方材料/.test(text)) return SEPARATE_NOTICES.map(rule => rule.id)
  return SEPARATE_NOTICES.filter(rule => !rule.pattern.test(text)).map(rule => rule.id)
}

export function assertRedistributionAllowed(noticeText) {
  const unresolved = unresolvedRedistribution(noticeText)
  if (unresolved.length) {
    throw new Error(`NOTICE 未单独列示不适用本项目 MIT 的第三方材料，禁止公开分发：${unresolved.join(', ')}`)
  }
  return true
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const notice = readFileSync('NOTICE.md', 'utf8')
    assertRedistributionAllowed(notice)
    console.log('第三方材料声明闸门通过')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
