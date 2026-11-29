import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { migrateLegacyData } from '../scripts/migrate-legacy-data.mjs'

const roots = []
function tempHome() {
  const root = mkdtempSync(join(tmpdir(), 'legacy-migrate-'))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true }) } catch {}
  }
})

const devices = (n) => JSON.stringify({ devices: Array.from({ length: n }, (_, i) => ({ id: 'd' + i })) }, null, 2)

test('把设备、设置、口令搬到新目录，并报出设备台数', () => {
  const home = tempHome()
  mkdirSync(join(home, 'dsh-mini-remote'), { recursive: true })
  writeFileSync(join(home, 'dsh-mini-remote', 'devices.json'), devices(3))
  writeFileSync(join(home, 'dsh-mini-remote', 'settings.json'), '{"port":3090}')
  writeFileSync(join(home, 'dsh-mini-remote', 'token'), 'secret')

  const out = migrateLegacyData({ home })
  assert.equal(out.ok, true)
  assert.deepEqual(out.copied.sort(), ['devices.json', 'settings.json', 'token'])
  assert.equal(out.devices, 3)
  assert.equal(readFileSync(join(home, 'dsh-everywhere', 'settings.json'), 'utf8'), '{"port":3090}')
})

test('不搬 machine-id：机器身份跟机器走，不能继承', () => {
  const home = tempHome()
  mkdirSync(join(home, 'dsh-mini-remote'), { recursive: true })
  writeFileSync(join(home, 'dsh-mini-remote', 'machine-id'), 'old-machine')
  writeFileSync(join(home, 'dsh-mini-remote', 'devices.json'), devices(1))

  migrateLegacyData({ home })
  assert.equal(existsSync(join(home, 'dsh-everywhere', 'machine-id')), false)
})

test('新目录已有同名文件时先备份，再覆盖', () => {
  const home = tempHome()
  mkdirSync(join(home, 'dsh-mini-remote'), { recursive: true })
  mkdirSync(join(home, 'dsh-everywhere'), { recursive: true })
  writeFileSync(join(home, 'dsh-mini-remote', 'devices.json'), devices(2))
  writeFileSync(join(home, 'dsh-everywhere', 'devices.json'), devices(9))

  const out = migrateLegacyData({ home, now: () => new Date('2026-11-29T12:00:00Z') })
  assert.deepEqual(out.backedUp, ['devices.json'])
  const backup = join(out.backupDir, 'devices.json')
  assert.equal(JSON.parse(readFileSync(backup, 'utf8')).devices.length, 9, '备份的是被覆盖掉的旧新值')
  assert.equal(out.devices, 2)
})

test('试运行不写盘', () => {
  const home = tempHome()
  mkdirSync(join(home, 'dsh-mini-remote'), { recursive: true })
  writeFileSync(join(home, 'dsh-mini-remote', 'devices.json'), devices(1))

  const out = migrateLegacyData({ home, dryRun: true })
  assert.equal(out.ok, true)
  assert.equal(existsSync(join(home, 'dsh-everywhere', 'devices.json')), false)
})

test('没有旧目录时如实说明，不假装迁移成功', () => {
  const home = tempHome()
  const out = migrateLegacyData({ home })
  assert.equal(out.ok, false)
  assert.match(out.reason, /没有找到旧插件的数据目录/)
})
