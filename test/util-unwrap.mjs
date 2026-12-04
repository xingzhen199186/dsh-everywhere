/**
 * 测试辅助：把源码里的取词包装还原成"裸字符串"（2026-12-04）。
 *
 * 界面文案现在写成 `L('中文')`（取词即翻译，见 client/client.js 的 L）。
 * 有一批测试是**直接拿源码做字符串匹配**的（例如断言某个调用点还带着某句文案），
 * 这类断言关心的是"这句话还在不在"，不是"有没有被包一层"。
 * 所以断言前先把 L( … ) 的壳去掉，避免测试因为包装形式而误红。
 */
export function unwrapL(source) {
  let out = ''
  let i = 0
  while (i < source.length) {
    if (source[i] === 'L' && source[i + 1] === '(') {
      // 找到与这个左括号配对的右括号，跨字符串时按引号跳过
      let depth = 0
      let j = i + 1
      let quote = null
      for (; j < source.length; j += 1) {
        const c = source[j]
        if (quote) {
          if (c === '\\') { j += 1; continue }
          if (c === quote) quote = null
          continue
        }
        if (c === "'" || c === '"' || c === '`') { quote = c; continue }
        if (c === '(') depth += 1
        else if (c === ')') {
          depth -= 1
          if (depth === 0) break
        }
      }
      out += source.slice(i + 2, j)
      i = j + 1
      continue
    }
    out += source[i]
    i += 1
  }
  return out
}
