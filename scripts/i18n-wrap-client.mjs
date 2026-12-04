/**
 * 把界面中文改成"取词时翻译"（2026-12-04）。
 *
 * 行业常规：文字在生成那一刻就已经是目标语言，而不是画到屏幕上再改写。
 * 这个脚本把 `'中文句子'` 包成 `L('中文句子')`，其中：
 *   · L 在英文界面查表返回英文，中文界面原样返回 —— 双语都保住；
 *   · 查不到就返回原文，绝不出现空白；
 *   · 没有观察器、没有定时器、没有"先中文再刷新"的闪动。
 *
 * 只处理"完整的字符串字面量"，并避开几种会改坏语义的位置：
 *   比较运算（=== / !== / == / !=）、case 分支、对象键、含转义或 ${} 的。
 *
 * 用法：node scripts/i18n-wrap-client.mjs [--write]
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const write = process.argv.includes('--write')
const rel = 'client/client.js'
const path = join(ROOT, rel)
const table = JSON.parse(readFileSync(join(ROOT, 'i18n/table.json'), 'utf8'))
const src = readFileSync(path, 'utf8')
const CN = /[\u4e00-\u9fa5]/

/** 已经包过 L( 的句子不用再包 */
const already = new Set()
for (const m of src.matchAll(/L\((['"])(.*?)\1\)/g)) already.add(m[2])

/** 往前找最近的非空白字符，用来判断是不是比较运算 */
function prevSignificant(text, end) {
  let i = end - 1
  while (i >= 0 && /\s/.test(text[i])) i -= 1
  return i >= 0 ? text[i] : ''
}

/** 往后找最近的非空白字符，用来判断是不是对象键 */
function nextSignificant(text, start) {
  let i = start
  while (i < text.length && /\s/.test(text[i])) i += 1
  return i < text.length ? text[i] : ''
}

let out = ''
let i = 0
let sites = 0
const skipped = { compare: 0, objKey: 0, escape: 0, noTable: 0 }

while (i < src.length) {
  const ch = src[i]
  if (ch === "'" || ch === '"') {
    const quote = ch
    let j = i + 1
    let body = ''
    let closed = false
    let escaped = false
    while (j < src.length) {
      const c = src[j]
      if (c === '\\') { escaped = true; break }
      if (c === quote) { closed = true; break }
      if (c === '\n') break
      body += c
      j += 1
    }

    const key = body.trim()
    const before = prevSignificant(out, out.length)
    const after = nextSignificant(src, j + 1)
    const inCompare = before === '=' || before === '!' || before === '<' || before === '>'
    const inCase = /case\s*$/.test(out.slice(-12))
    const isObjKey = after === ':' && (before === '{' || before === ',')
    const usable = closed && !escaped && CN.test(body) && !body.includes('${') &&
      !already.has(body) && Object.prototype.hasOwnProperty.call(table, key)

    if (usable && !inCompare && !inCase && !isObjKey && !out.endsWith('L(')) {
      out += 'L(' + src.slice(i, j + 1) + ')'
      sites += 1
      i = j + 1
      continue
    }
    if (closed && CN.test(body)) {
      if (inCompare || inCase) skipped.compare += 1
      else if (isObjKey) skipped.objKey += 1
      else if (escaped) skipped.escape += 1
      else if (!Object.prototype.hasOwnProperty.call(table, key)) skipped.noTable += 1
    }
    out += src.slice(i, j + 1)
    i = j + 1
    continue
  }
  out += ch
  i += 1
}

console.log(`${rel}: 包 ${sites} 处${write ? '（已写）' : '（预览）'}`)
console.log(`跳过：比较/case ${skipped.compare}，对象键 ${skipped.objKey}，转义 ${skipped.escape}，表里没有 ${skipped.noTable}`)
if (write) writeFileSync(path, out)
