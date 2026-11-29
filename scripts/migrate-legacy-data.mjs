/**
 * 把旧插件 dsh-mini-remote 的配置搬到 dsh-everywhere（2026-11-29）。
 *
 * 为什么需要它：插件改名时数据目录也跟着改了（$DSH_HOME/dsh-mini-remote →
 * $DSH_HOME/dsh-everywhere），新插件读不到旧目录里的设备名册与设置，用户看上去
 * 就是"全部要重新配一遍"。这几份文件本来就是同一套东西，搬过去即可，不必重配。
 *
 * 搬什么：
 *   devices.json   已配对设备（搬了就不用重新扫码）
 *   settings.json  全部设置（隧道、自建中继、飞书、端口…）
 *   token          访问口令
 * 不搬什么：
 *   machine-id     每台机器的身份，跟机器走，不能从别处继承
 *   state.json 等  运行时状态，旧进程的，搬过来只会误导
 *
 * 安全：新目录里已有的同名文件先备份到 .bak-before-migrate-<时间>/，再覆盖。
 *
 * 用法：
 *   node scripts/migrate-legacy-data.mjs            迁移并把每步结果打出来
 *   node scripts/migrate-legacy-data.mjs --dry-run  只看会做什么，不写盘
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const FILES = ['devices.json', 'settings.json', 'token']
const OLD_NAME = 'dsh-mini-remote'
const NEW_NAME = 'dsh-everywhere'

const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')

function countDevices(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const list = Array.isArray(parsed) ? parsed : parsed?.devices
    return Array.isArray(list) ? list.length : null
  } catch {
    return null
  }
}

export function migrateLegacyData({ home = dshHome, dryRun = false, now = () => new Date() } = {}) {
  const oldDir = join(home, OLD_NAME)
  const newDir = join(home, NEW_NAME)
  const report = { oldDir, newDir, dryRun, copied: [], skipped: [], backedUp: [], backupDir: null, devices: null }

  if (!existsSync(oldDir)) {
    return { ok: false, reason: `没有找到旧插件的数据目录：${oldDir}`, ...report }
  }

  const present = FILES.filter((name) => existsSync(join(oldDir, name)))
  if (!present.length) {
    return { ok: false, reason: `旧目录里没有可搬的配置（找的是 ${FILES.join('、')}）`, ...report }
  }

  // 新目录已有同名文件才需要备份，避免制造一堆空目录
  const clash = present.filter((name) => existsSync(join(newDir, name)))
  if (clash.length) {
    const stamp = now().toISOString().replace(/[:.]/g, '-')
    report.backupDir = join(newDir, `.bak-before-migrate-${stamp}`)
    if (!dryRun) {
      mkdirSync(report.backupDir, { recursive: true })
      for (const name of clash) {
        copyFileSync(join(newDir, name), join(report.backupDir, name))
        report.backedUp.push(name)
      }
    } else {
      report.backedUp = clash
    }
  }

  if (!dryRun) mkdirSync(newDir, { recursive: true })
  for (const name of FILES) {
    if (!present.includes(name)) {
      report.skipped.push(name)
      continue
    }
    if (!dryRun) copyFileSync(join(oldDir, name), join(newDir, name))
    report.copied.push(name)
  }

  const devicesFile = join(newDir, 'devices.json')
  report.devices = existsSync(devicesFile) ? countDevices(devicesFile) : null
  return { ok: true, reason: '', ...report }
}

function main() {
  const dryRun = process.argv.includes('--dry-run')
  const result = migrateLegacyData({ dryRun })
  console.log(`DSH 数据目录：${dshHome}${dryRun ? '（试运行，不写盘）' : ''}`)
  if (!result.ok) {
    console.log(`\n✗ ${result.reason}`)
    console.log('  如果你从没装过旧插件，就不用迁移，直接按 README 安装新插件即可。')
    process.exitCode = 1
    return
  }
  if (result.backedUp.length) {
    console.log(`\n· 新目录里原有的 ${result.backedUp.join('、')} 已备份到：`)
    console.log(`  ${result.backupDir}`)
  }
  console.log(`\n· ${dryRun ? '会搬' : '已搬'}：${result.copied.join('、')}`)
  if (result.skipped.length) console.log(`· 旧目录里没有、跳过：${result.skipped.join('、')}`)
  if (typeof result.devices === 'number') {
    console.log(`· 新目录现在的设备名册：${result.devices} 台`)
  }
  console.log('\n下一步：重启 DSH，让新插件读到这些配置；然后在「设置 → 遥控设置」里确认配对信息。')
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main()
