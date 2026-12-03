// CI 与 Release 共用：许可证留在仓库但没有进入实际 tarball，仍视为缺失。
import { readdirSync, readFileSync } from 'node:fs'
import { posix } from 'node:path'

const [pack] = JSON.parse(readFileSync(process.argv[2] ?? 0, 'utf8'))
const packed = new Set(pack.files.map(file => file.path))
const required = new Set(['LICENSE', 'NOTICE.md'])
// 即使原文件误删，只要根声明还引用它，也要求包中能打开该文件。
for (const [, path] of readFileSync('NOTICE.md', 'utf8').matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
  if (!/^\w+:/.test(path)) required.add(posix.normalize(path))
}
function collect(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = posix.join(dir, entry.name)
    if (entry.isDirectory() && entry.name !== 'node_modules') collect(path)
    else if (entry.isFile() && (dir.startsWith('lib/third-party-licenses') || /^(?:licen[sc]e|notice|copying|third.party.notices)(?:[._-]|$)/i.test(entry.name))) required.add(path)
  }
}
collect('vendor')
collect('lib')
for (const path of required) {
  if (!packed.has(path)) throw new Error(`包内缺少第三方许可材料：${path}`)
}
console.log(`已核对 ${required.size} 份随包许可材料`)
