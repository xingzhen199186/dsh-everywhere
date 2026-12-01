/**
 * 合并各翻译分片（2026-12-01）。
 * 分片放在 i18n/parts/part-N.json，形如 {中文: 英文}；合并时只认非空值。
 * 用法：node scripts/i18n-merge.mjs
 */
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const tablePath = join(ROOT, 'i18n/table.json')
const table = JSON.parse(readFileSync(tablePath, 'utf8'))
const dir = join(ROOT, 'i18n/parts')
let merged = 0
let skipped = 0
let added = 0
if (existsSync(dir)) {
  for (const name of readdirSync(dir).filter(n => n.endsWith('.json'))) {
    const part = JSON.parse(readFileSync(join(dir, name), 'utf8'))
    for (const [zh, en] of Object.entries(part)) {
      if (typeof en !== 'string' || !en.trim()) continue
      // 分片里可能带来运行时才出现的新句子（扫代码扫不到），直接收进来。
      if (!(zh in table)) { table[zh] = en; added++; merged++; continue }
      // **不要 trim**（2026-12-01）：片段类译文靠首尾空格拼接
      // （如 `" configured"`），裁掉就会粘成 `12configured`。
      table[zh] = en
      merged++
    }
  }
}
writeFileSync(tablePath, JSON.stringify(table, null, 1) + '\n')
const filled = Object.values(table).filter(Boolean).length
console.log(`合并 ${merged} 条（其中新增 ${added} 条）；当前已翻 ${filled} / ${Object.keys(table).length}`)
