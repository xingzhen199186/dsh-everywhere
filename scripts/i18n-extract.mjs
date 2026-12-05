/**
 * 界面文字提取器（2026-12-01）。
 *
 * 目的：把"要翻译的句子"从代码里一次性抽出来，而不是靠人眼在两千行里找。
 * 产出两份文件：
 *   i18n/inventory.json  按来源分组的全部中文显示串（唯一事实来源）
 *   i18n/table.json      中文→英文对照表（人工/批量填写，由 coverage 测试把关）
 *
 * 用法：node scripts/i18n-extract.mjs [--write]
 *   不带 --write 只打印统计；带上才写 inventory.json 并把新串登记进 table.json（英文留空）。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CN = /[\u4e00-\u9fa5]/

/** 去掉注释，避免把说明文字当成界面文字。 */
function stripComments(code) {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}

/** 抽字符串字面量（单双引号与 Java 文本块都认）。 */
function literals(code) {
  const out = []
  for (const m of code.matchAll(/'([^'\\\n]{1,120})'|"([^"\\\n]{1,120})"/g)) out.push(m[1] ?? m[2])
  for (const m of code.matchAll(/"""([\s\S]*?)"""/g)) {
    for (const n of m[1].matchAll(/>([^<>{}]{1,120})</g)) out.push(n[1])
  }
  return out
}

/** 显然不是给人看的：日志、异常、正则、命令行。 */
const NOISE = [
  /^[\w./:-]+$/,                     // 路径、命令、标识符
  /^(GET|POST|PUT|DELETE) /,
  /^(http|ws)s?:\/\//,
  /^[\d\s.:%]+$/,
  /^[a-z-]+$/,                       // 全小写英文键
]

/**
 * 是不是"给人看的文字"。宁严勿宽——**混进代码碎片会让翻译表变成垃圾场**，
 * 真漏掉的句子会由覆盖测试在下一轮逼出来，反而好补。
 */
function isUiString(s) {
  const t = s.trim()
  if (!t || !CN.test(t)) return false
  if (t.length > 80) return false
  // HTML / JS 碎片：带尖括号、花括号、分号结尾、或整段是标签
  if (/[<>{}]/.test(t)) return false
  if (/[;=]\s*$/.test(t)) return false
  // 日志、异常、命令行的前缀
  if (/^(err|warn|log|stream|echo|debug|trace)\s*[:：]/i.test(t)) return false
  // 代码碎片：整行 JS/Java 赋值、三元、字符串拼接、属性访问（2026-12-01）
  if (/[\w.]+\s*[:=]\s*[\w'"+\[]/.test(t)) return false
  if (/\?[^\s]*'[^']*'\s*:/.test(t)) return false
  if (/\btextContent\b|\bclassList\b|\bwindow\.|\bdocument\./.test(t)) return false
  // 测试用的字样（不会出现在界面上）
  if (/测试|不乱码|占位|示例文本/.test(t)) return false
  if (NOISE.some(re => re.test(t))) return false
  return true
}

const SOURCES = [
  { name: 'android', glob: 'android/app/src/main/java/com/dsh/miniremote', ext: '.java' },
  { name: 'desktop', files: ['client/client.js'] },
  { name: 'phone', glob: 'lib', ext: '.js', prefix: 'page' },
]

export async function collect() {
  const { readdirSync, statSync } = await import('node:fs')
  const groups = {}
  const walk = (dir, ext, out) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      const st = statSync(p)
      if (st.isDirectory()) { if (name !== 'vendor') walk(p, ext, out); continue }
      if (name.endsWith(ext)) out.push(p)
    }
    return out
  }
  for (const src of SOURCES) {
    const files = src.files
      ? src.files.map(f => join(ROOT, f))
      : walk(join(ROOT, src.glob), src.ext, []).filter(p => !src.prefix || p.includes(src.prefix))
    const set = new Set()
    for (const f of files) {
      if (!existsSync(f)) continue
      const code = stripComments(readFileSync(f, 'utf8'))
      for (const lit of literals(code)) if (isUiString(lit)) set.add(lit.trim())
    }
    groups[src.name] = [...set].sort()
  }
  return groups
}

// 被测试 import 时不要执行主流程（否则 process.exit 会把测试进程带走）。
const directRun = process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('i18n-extract.mjs')
const groups = directRun ? await collect() : {}
if (!directRun) {
  // 什么都不做：调用方自己拿 collect()
} else {

const total = Object.values(groups).reduce((n, list) => n + list.length, 0)

const inventoryPath = join(ROOT, 'i18n/inventory.json')
const tablePath = join(ROOT, 'i18n/table.json')

if (!process.argv.includes('--write')) {
  for (const [k, v] of Object.entries(groups)) console.log(`${k}: ${v.length} 句`)
  console.log(`合计：${total} 句（去重后按来源分组）`)
  process.exit(0)
}

mkdirSync(join(ROOT, 'i18n'), { recursive: true })
writeFileSync(inventoryPath, JSON.stringify(groups, null, 1) + '\n')

const table = existsSync(tablePath) ? JSON.parse(readFileSync(tablePath, 'utf8')) : {}
let added = 0
for (const list of Object.values(groups)) {
  for (const zh of list) if (!(zh in table)) { table[zh] = ''; added++ }
}
writeFileSync(tablePath, JSON.stringify(table, null, 1) + '\n')
const filled = Object.values(table).filter(Boolean).length
console.log(`inventory 已写：${total} 句`)
console.log(`table 现状：${Object.keys(table).length} 条，已翻 ${filled} 条，新增待翻 ${added} 条`)
}
