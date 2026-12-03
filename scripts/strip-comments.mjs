// 只剥离**真正的**注释：按状态机跳过字符串、模板串与正则字面量里的 `/*`、`//`。
// 旧实现用 `replace(/\/\*[\s\S]*?\*\//g)`：源码里若出现字符串内的 `/*`（例如 URL、
// 文档片段），它会从那个假起点一直吞到下一个 `*/`，把中间的真实声明一并抹掉，
// 于是检查器把**还在定义的符号**误报成「已删除」。真实事故：`qwenwork.js` 里的
// 假 `/*` 吞掉了 `let openLoginBrowser`，`check:residue` 因此恒报该符号残留。
export function stripComments(text) {
  const out = []
  let i = 0
  const n = text.length
  // 前一个非空白字符，用来判断 `/` 是除号还是正则起点。
  let prevSignificant = ''
  const templateDepth = []
  while (i < n) {
    const ch = text[i]
    const next = text[i + 1]
    // 行注释
    if (ch === '/' && next === '/') {
      while (i < n && text[i] !== '\n') i += 1
      continue
    }
    // 块注释
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i += 1
      i += 2
      out.push(' ')
      continue
    }
    // 字符串
    if (ch === '"' || ch === "'") {
      const quote = ch
      out.push(ch); i += 1
      while (i < n) {
        if (text[i] === '\\') { out.push(text[i], text[i + 1] ?? ''); i += 2; continue }
        out.push(text[i])
        if (text[i] === quote) { i += 1; break }
        i += 1
      }
      prevSignificant = quote
      continue
    }
    // 模板串（含 ${} 嵌套；简化处理：遇到 ${ 就恢复正常模式，遇到对应 } 回到模板）
    if (ch === '`') {
      out.push(ch); i += 1
      let closed = false
      while (i < n) {
        if (text[i] === '\\') { out.push(text[i], text[i + 1] ?? ''); i += 2; continue }
        if (text[i] === '`') { out.push(text[i]); i += 1; closed = true; break }
        if (text[i] === '$' && text[i + 1] === '{') {
          // 表达式里可能出现注释与字符串；交给外层循环处理到匹配的 }
          out.push('${'); i += 2
          let depth = 1
          while (i < n && depth > 0) {
            const c = text[i]
            if (c === '{') depth += 1
            else if (c === '}') depth -= 1
            if (depth === 0) break
            out.push(c); i += 1
          }
          if (i < n && text[i] === '}') { out.push('}'); i += 1 }
          continue
        }
        out.push(text[i]); i += 1
      }
      void closed
      prevSignificant = '`'
      continue
    }
    // 正则字面量：`/` 出现在运算符/开头位置时视为正则起点
    if (ch === '/' && (prevSignificant === '' || /[=(,:[!&|?{};+\-*%^~<>]/.test(prevSignificant) || /\b(?:return|typeof|case|in|of|new|delete|void|instanceof)$/.test(out.join('').slice(-12)))) {
      out.push(ch); i += 1
      let inClass = false
      while (i < n) {
        const c = text[i]
        if (c === '\\') { out.push(c, text[i + 1] ?? ''); i += 2; continue }
        if (c === '[') inClass = true
        else if (c === ']') inClass = false
        else if (c === '/' && !inClass) { out.push(c); i += 1; break }
        else if (c === '\n') break
        out.push(c); i += 1
      }
      prevSignificant = '/'
      continue
    }
    if (!/\s/.test(ch)) prevSignificant = ch
    out.push(ch)
    i += 1
  }
  void templateDepth
  return out.join('')
}
