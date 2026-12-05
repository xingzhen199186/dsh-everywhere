/**
 * Android 原生界面的英文（2026-12-04）。
 *
 * 桌面端和手机页都已经做到"文字生成时就决定语言"。App 自己的设置页还差一截：
 * 759 处中文字面量里，只有 101 处走过了本地化。
 *
 * 做法与桌面端一致：把每处中文字面量包成 `UiText.t("中文")`。
 *   · 英文界面返回译文，中文界面原样返回 —— 双语都保住；
 *   · 查不到就返回原文，绝不显示空白；
 *   · 纯机械替换，可批量、可回滚。
 *
 * 安全边界：跳过注释、跳过 `case "…"`（switch 要求编译期常量）、跳过已经有
 * AppLocale.pick/t 或 UiText.t 包着的、跳过没有对应译文的。
 *
 * 用法：node scripts/android-i18n.mjs [--write]
 */
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const write = process.argv.includes('--write')
const SRC = join(ROOT, 'android/app/src/main/java/com/dsh/miniremote')
const table = JSON.parse(readFileSync(join(ROOT, 'i18n/table.json'), 'utf8'))
const CN = /[\u4e00-\u9fa5]/

/** 把 Java 源码里的转义还原成真实文字（表是按真实文字建的键） */
function unescape(body) {
  return body.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"')
    .replace(/\\'/g, "'").replace(/\\\\/g, '\\')
}
/** 反向：真实文字写回 Java 字面量 */
function escape(text) {
  return text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t')
}

const used = new Map() // zh -> en

// 文本块（"""..."""）里的句子扫不到引号，这里补上必须进词表的几条。
const ALWAYS = [' 条已配置', '当前版本 ', ' · 点检查看有没有新版']
let sites = 0
const skipped = { comment: 0, caseLabel: 0, already: 0, noTable: 0 }

for (const name of readdirSync(SRC).filter(n => n.endsWith('.java') && n !== 'AppLocale.java' && n !== 'UiText.java')) {
  const path = join(SRC, name)
  const src = readFileSync(path, 'utf8')
  let out = ''
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    // 注释：原样保留
    if (ch === '/' && src[i + 1] === '/') {
      const end = src.indexOf('\n', i)
      const stop = end === -1 ? src.length : end
      out += src.slice(i, stop)
      i = stop
      skipped.comment += 1
      continue
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2)
      const stop = end === -1 ? src.length : end + 2
      out += src.slice(i, stop)
      i = stop
      continue
    }
    if (ch === '"') {
      let j = i + 1
      let body = ''
      let closed = false
      while (j < src.length) {
        const c = src[j]
        if (c === '\\') { body += c + (src[j + 1] ?? ''); j += 2; continue }
        if (c === '"') { closed = true; break }
        if (c === '\n') break
        body += c
        j += 1
      }
      const literal = src.slice(i, j + 1)
      if (!closed) { out += literal; i = j + 1; continue }

      const text = unescape(body)
      const before = out.slice(-24)
      const after = src.slice(j + 1, j + 3)
      const inCase = /case\s*$/.test(out.slice(-12))
      const alreadyWrapped = /(AppLocale\.(pick|t)|UiText\.t)\(\s*$/.test(before)
      const en = table[text.trim()]

      // 只要表里有译文就收进词表——**已包过的也要收**，否则重跑一次词表就被洗空
      if (CN.test(text) && typeof en === 'string' && en.trim() && !inCase) {
        used.set(text.trim(), en)
      }
      if (CN.test(text) && !inCase && !alreadyWrapped && typeof en === 'string' && en.trim()) {
        out += 'UiText.t(' + literal + ')'
        sites += 1
        i = j + 1
        continue
      }
      if (CN.test(text)) {
        if (inCase) skipped.caseLabel += 1
        else if (alreadyWrapped) skipped.already += 1
        else skipped.noTable += 1
      }
      out += literal
      i = j + 1
      continue
    }
    out += ch
    i += 1
  }
  if (write && out !== src) writeFileSync(path, out)
}

console.log(`包了 ${sites} 处，涉及 ${used.size} 条不同文案${write ? '（已写）' : '（预览）'}`)
console.log(`跳过：case 标签 ${skipped.caseLabel}，已包过 ${skipped.already}，表里没有 ${skipped.noTable}`)

for (const key of ALWAYS) {
  if (table[key]) used.set(key, table[key])
}

if (write) {
  // 生成 UiText.java：一张静态表 + 一个查表函数
  const entries = [...used.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  const lines = []
  lines.push('package com.dsh.miniremote;')
  lines.push('')
  lines.push('import java.util.HashMap;')
  lines.push('import java.util.Map;')
  lines.push('')
  lines.push('/**')
  lines.push(' * 界面文案的英文对照表（2026-12-04 生成，勿手改）。')
  lines.push(' *')
  lines.push(' * 源表在仓库 i18n/table.json，由 scripts/android-i18n.mjs 生成。')
  lines.push(' * 英文界面返回译文，其他语言原样返回——查不到绝不显示空白。')
  lines.push(' */')
  lines.push('public final class UiText {')
  lines.push('    private static final Map<String, String> EN = new HashMap<>();')
  lines.push('')
  lines.push('    static {')
  for (const [zh, en] of entries) {
    lines.push(`        EN.put("${escape(zh)}", "${escape(en)}");`)
  }
  lines.push('    }')
  lines.push('')
  lines.push('    private UiText() {')
  lines.push('    }')
  lines.push('')
  lines.push('    /** 取当前语言的文案；没有译文就返回原文。 */')
  lines.push('    public static String t(String zh) {')
  lines.push('        if (zh == null) {')
  lines.push('            return null;')
  lines.push('        }')
  lines.push('        if (!AppLocale.isEnCached()) {')
  lines.push('            return zh;')
  lines.push('        }')
  lines.push('        String en = EN.get(zh);')
  lines.push('        return en != null ? en : zh;')
  lines.push('    }')
  lines.push('}')
  writeFileSync(join(SRC, 'UiText.java'), lines.join('\n') + '\n')
  console.log(`已生成 UiText.java：${entries.length} 条`)
}
