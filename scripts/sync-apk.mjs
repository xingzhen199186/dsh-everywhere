/**
 * 把刚构建好的 APK 摆到"电脑端给手机取包"的那个位置（2026-12-05）。
 *
 * 为什么需要它：调试包的自更新**不从服务器取**，而是问电脑要；电脑给的是仓库里
 * 固定路径下的那一份。那个位置没人维护时就会一直躺着旧包——手机一看内容不同，
 * 就"下载"（其实是命中缓存）并弹安装器，用户看到的是"点检查就跳安装界面"。
 *
 * 用法：node scripts/sync-apk.mjs [apk路径]
 *   默认取 dist/DSH-Everywhere-0.1.0-debug.apk，复制到 android/app/build/... 那个位置。
 */
import { copyFileSync, existsSync, readFileSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = process.argv[2]
  ? process.argv[2]
  : join(ROOT, 'dist/DSH-Everywhere-0.1.0-debug.apk')
const dst = join(ROOT, 'android/app/build/outputs/apk/bridge/debug/app-bridge-debug.apk')

if (!existsSync(src)) {
  console.error(`找不到源 APK：${src}`)
  process.exit(1)
}

copyFileSync(src, dst)
const hash = createHash('sha256').update(readFileSync(dst)).digest('hex').slice(0, 16)
console.log(`已同步：${src}`)
console.log(`      → ${dst}（${(statSync(dst).size / 1048576).toFixed(1)} MB，sha256 ${hash}…）`)
