import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDevices } from '../lib/devices.js'

function fileFor(name) {
  return join(mkdtempSync(join(tmpdir(), 'dsh-mini-devices-')), name)
}

test('设备名册最多 5 台，超过时淘汰创建最早的一台（都没用过时按创建时间）', () => {
  const file = fileFor('devices.json')
  const devices = createDevices({ file })
  const ids = []
  for (let index = 0; index < 6; index += 1) {
    ids.push(devices.register({ name: `设备${index}` }).id)
  }
  const list = devices.list()
  assert.equal(list.length, 5)
  assert.equal(list.some((device) => device.id === ids[0]), false)
})

test('名册满了先淘汰「最近没用过」的，不是「创建最早」的（2026-11-29 真机）', () => {
  // 那晚一次合并把 6 台塞进名册，按创建时间排，2026-11-16 配对、每天在用的手机
  // 被 5 条当晚新建的浏览器记录挤掉，手机此后每次请求都是 401。
  const file = fileFor('devices.json')
  const now = Date.now()
  const day = 24 * 60 * 60 * 1000
  const record = (index, createdAt, lastSeen) => ({
    id: String(index).repeat(32).slice(0, 32),
    name: `设备${index}`,
    kind: 'phone',
    keyHash: `${index}`.repeat(64).slice(0, 64),
    createdAt,
    lastSeen,
  })
  writeFileSync(file, JSON.stringify({
    version: 1,
    devices: [
      // 创建最早，但一小时前还在用
      record(1, now - 30 * day, now - 60 * 60 * 1000),
      record(2, now - 5 * day, now - 5 * 24 * 60 * 60 * 1000),
      record(3, now - 4 * day, now - 4 * 24 * 60 * 60 * 1000),
      record(4, now - 3 * day, now - 3 * 24 * 60 * 60 * 1000),
      record(5, now - 2 * day, now - 2 * 24 * 60 * 60 * 1000),
      // 创建得比 #2 更早、但一次都没用过：它才是该走的那个
      record(6, now - 6 * day, 0),
    ],
  }))
  const devices = createDevices({ file })
  const ids = devices.list().map((device) => device.id)
  assert.equal(ids.length, 5)
  assert.ok(ids.includes(String(1).repeat(32).slice(0, 32)), '昨天还在用的老设备不许被新记录挤掉')
  assert.ok(!ids.includes(String(6).repeat(32).slice(0, 32)), '该走的是从没用过的那台')
})

test('名册满了时，新设备挤掉的是「最近没用过」的那台（2026-11-29 真机）', () => {
  // 真实经过：手机 11-16 配对、每天在用；当晚连开几个浏览器会话，每次登记一台，
  // 每登记一次就把手机踢掉一次——App 反复 401。该走的是那些开完就不用的会话。
  const file = fileFor('devices.json')
  const now = Date.now()
  const day = 24 * 60 * 60 * 1000
  const record = (index, createdAt, lastSeen) => ({
    id: String(index).repeat(32).slice(0, 32),
    name: `设备${index}`,
    kind: 'phone',
    keyHash: `${index}`.repeat(64).slice(0, 64),
    createdAt,
    lastSeen,
  })
  writeFileSync(file, JSON.stringify({
    version: 1,
    devices: [
      record(1, now - 20 * day, now - 2 * 60 * 1000), // 手机：两分钟前还在用
      record(2, now - 10 * day, now - 9 * day),       // 开完就没再用过
      record(3, now - 8 * day, now - 7 * day),
      record(4, now - 6 * day, now - 5 * day),
      record(5, now - 4 * day, now - 3 * day),
    ],
  }))
  const devices = createDevices({ file })
  devices.register({ name: '新会话' })
  const ids = devices.list().map((device) => device.id)
  assert.equal(ids.length, 5)
  assert.ok(ids.includes(String(1).repeat(32).slice(0, 32)), '每天在用的手机不许被新会话挤掉')
  assert.ok(!ids.includes(String(2).repeat(32).slice(0, 32)), '该走的是最久没用过的那台')
})

test('名册满了先请浏览器记录让位，不碰在用的手机（2026-11-29 真机）', () => {
  // 每打开一次手机页就登记一台 browser 设备；它们在名册里的地位该比真终端低。
  const file = fileFor('devices.json')
  const now = Date.now()
  const day = 24 * 60 * 60 * 1000
  const record = (index, origin, createdAt, lastSeen) => ({
    id: String(index).repeat(32).slice(0, 32),
    name: `设备${index}`,
    kind: 'phone',
    origin,
    keyHash: `${index}`.repeat(64).slice(0, 64),
    createdAt,
    lastSeen,
  })
  writeFileSync(file, JSON.stringify({
    version: 1,
    devices: [
      record(1, '', now - 20 * day, now - 60 * 1000), // 手机，一分钟前还在用
      record(2, 'web', now - 5 * day, now - 4 * day),
      record(3, 'web', now - 4 * day, now - 3 * day),
      record(4, 'web', now - 3 * day, now - 60 * 1000), // 浏览器，刚才还在用
      record(5, 'web', now - 2 * day, now - 2 * day),
    ],
  }))
  const devices = createDevices({ file })
  const fresh = devices.register({ name: '安卓客户端', kind: 'android-app' })
  const ids = devices.list().map((device) => device.id)
  assert.ok(ids.includes(String(1).repeat(32).slice(0, 32)), '真手机必须留下')
  assert.ok(ids.includes(fresh.id), '新设备要登记成功')
  // 走的是浏览器（最久没用的那台 = #2），即便 #4 刚刚还在用。
  assert.ok(!ids.includes(String(2).repeat(32).slice(0, 32)), '让位的是最久没用的浏览器记录')
  assert.ok(ids.includes(String(4).repeat(32).slice(0, 32)), '刚用过的浏览器记录不急着踢')
})

test('设备 30 天没有活动会被自动删除', () => {
  const file = fileFor('devices.json')
  const old = Date.now() - 31 * 24 * 60 * 60 * 1000
  writeFileSync(file, JSON.stringify({
    version: 1,
    devices: [{
      id: 'a'.repeat(32),
      name: '旧手机',
      kind: 'phone',
      keyHash: 'b'.repeat(64),
      createdAt: old,
      lastSeen: old,
    }],
  }))
  const devices = createDevices({ file })
  assert.deepEqual(devices.list(), [])
})
