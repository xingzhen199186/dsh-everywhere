import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const inv = JSON.parse(readFileSync(join(ROOT, 'i18n/inventory.json'), 'utf8'))
const table = JSON.parse(readFileSync(join(ROOT, 'i18n/table.json'), 'utf8'))

test('界面文字：代码里出现的每一句都已登记进翻译表', () => {
  const missing = []
  for (const [src, list] of Object.entries(inv)) {
    for (const zh of list) if (!(zh in table)) missing.push(`${src}: ${zh}`)
  }
  assert.equal(missing.length, 0,
    `有 ${missing.length} 句没登记，先跑 node scripts/i18n-extract.mjs --write：\n` + missing.slice(0, 10).join('\n'))
})

test('界面文字：翻译表里不许有空壳条目以外的垃圾（键必须来自清单）', () => {
  const all = new Set(Object.values(inv).flat())
  const stray = Object.keys(table).filter(k => !all.has(k))
  assert.equal(stray.length, 0, '表里有清单中不存在的键：\n' + stray.slice(0, 10).join('\n'))
})
