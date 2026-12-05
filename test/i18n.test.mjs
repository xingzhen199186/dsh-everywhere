import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
// 清单是生成物、不进 git（见 .gitignore）。CI 里没有这个文件，就地扫一遍，
// 不能因为"文件不在"就把这道闸门跳过——那等于把翻译检查关掉了（2026-12-05）。
let inv = null
try {
  inv = JSON.parse(readFileSync(join(ROOT, 'i18n/inventory.json'), 'utf8'))
} catch {
  const { collect } = await import('../scripts/i18n-extract.mjs')
  inv = await collect()
}
const table = JSON.parse(readFileSync(join(ROOT, 'i18n/table.json'), 'utf8'))

test('界面文字：代码里出现的每一句都已登记进翻译表', () => {
  const missing = []
  for (const [src, list] of Object.entries(inv)) {
    for (const zh of list) if (!(zh in table)) missing.push(`${src}: ${zh}`)
  }
  assert.equal(missing.length, 0,
    `有 ${missing.length} 句没登记，先跑 node scripts/i18n-extract.mjs --write：\n` + missing.slice(0, 10).join('\n'))
})

// 清单来自"扫代码"，而有些句子是**运行时才拼出来的**（宿主给的、模板拼的），
// 扫不到却确实显示在界面上。这类键允许存在，但必须已经翻好——空壳才算问题。
test('界面文字：清单外的键允许存在，但不许是空壳', () => {
  const all = new Set(Object.values(inv).flat())
  const stray = Object.keys(table).filter(k => !all.has(k) && !String(table[k] || '').trim())
  assert.equal(stray.length, 0, '表外键里有没有翻译的：\n' + stray.slice(0, 10).join('\n'))
})
