import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMiniServer } from '../lib/server.js'

/** 极小的手机服务：只关心「终端配对」那条路由。 */
async function boot(t, onPairCli) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mini-pair-cli-'))
  const instance = await createMiniServer({
    store: { snapshot: () => ({}), state: {} },
    config: { port: 0, defaultMode: 'minimal' },
    token: 'testtoken0123456789abcdef012345',
    bindAddresses: ['127.0.0.1'],
    log: { info: () => {}, warn: () => {} },
    build: 'test',
    onPairCli,
  })
  t.after(async () => { await instance.close() })
  return `http://127.0.0.1:${instance.port}`
}

test('终端配对：本机命令行取得到，内容和回调一致', async (t) => {
  const base = await boot(t, async () => ({
    picked: { kind: 'lan', label: '内网', url: 'http://192.168.1.2:3090/mini/pair?grant=x' },
    ascii: 'ASCII-QR',
    others: [],
  }))
  const res = await fetch(`${base}/mini/api/pair-cli`)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.ascii, 'ASCII-QR')
  assert.equal(body.picked.kind, 'lan')
})

test('终端配对：浏览器发起的请求一律拒绝（带 Origin 就不行）', async (t) => {
  const base = await boot(t, async () => ({ picked: { url: 'x' }, ascii: 'y', others: [] }))
  const res = await fetch(`${base}/mini/api/pair-cli`, { headers: { origin: 'https://evil.example.com' } })
  assert.equal(res.status, 403, '这条接口只给本机命令行，网页不能读')
})

test('终端配对：没接线时如实报"还没准备好"，不是 500 空白', async (t) => {
  const base = await boot(t, undefined)
  const res = await fetch(`${base}/mini/api/pair-cli`)
  assert.equal(res.status, 503)
  const body = await res.json()
  assert.match(body.error, /还没准备好/)
})
