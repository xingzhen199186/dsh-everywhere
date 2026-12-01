/**
 * 把翻译表编译成页面能直接用的一份数据（2026-12-01）。
 *
 * 为什么走这个中间层：`i18n/table.json` 是唯一事实来源（翻译只改这一份），
 * 页面里那份 `MINI_EN` 是它的产物。**产物不进人眼**——不要手改它，
 * 改完表跑一次本脚本即可。
 *
 * 用法：node scripts/i18n-build.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const table = JSON.parse(readFileSync(join(ROOT, 'i18n/table.json'), 'utf8'))

// 只收已经翻好的条目；空的留着也没用，还会让页面里多一万个键。
const entries = Object.entries(table).filter(([, en]) => typeof en === 'string' && en.trim())
entries.sort(([a], [b]) => a.localeCompare(b, 'zh-Hans-CN'))

const body = entries
  .map(([zh, en]) => `  ${JSON.stringify(zh)}: ${JSON.stringify(en)}`)
  .join(',\n')

const out = `/* 由 scripts/i18n-build.mjs 从 i18n/table.json 生成，不要手改。 */
var MINI_EN = {
${body}
};
`
writeFileSync(join(ROOT, 'lib/page-i18n-table.js'), out)
console.log(`已生成 lib/page-i18n-table.js：${entries.length} 条（表中总计 ${Object.keys(table).length} 条）`)
