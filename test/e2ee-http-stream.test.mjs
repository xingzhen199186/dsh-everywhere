import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHmac } from 'node:crypto'

import { createE2eeHttp } from '../lib/e2ee/http.js'
import { createSessionManager } from '../lib/e2ee/session-manager.js'
import { base64url, open, seal } from '../lib/e2ee/envelope.js'
import { buildAad, deriveRootKey } from '../lib/e2ee/keys.js'

function proofFor({ rk, challenge, keyId, sessionId, sessionSalt, clientNonce, host }) {
  const message = Buffer.from(JSON.stringify([
    'dsh-e2ee-session-v1', challenge, keyId,
    base64url(sessionId), base64url(sessionSalt), base64url(clientNonce), host,
  ]))
  return createHmac('sha256', rk).update(message).digest()
}

/** 一个只会吐两帧 SSE 的假上游。 */
async function startUpstream() {
  const server = createServer((req, res) => {
    if (!req.url.startsWith('/mini/api/stream')) { res.writeHead(404).end(); return }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(': connected\n\n')
    res.write('event: snapshot\ndata: {"a":1}\n\n')
    res.write('data: {"a":2}\n\n')
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, base: `http://127.0.0.1:${server.address().port}` }
}

async function establish(manager, { rk, keyId }) {
  const host = '127.0.0.1:1'
  const { challenge } = manager.issueChallenge({ ip: '127.0.0.1', keyId })
  const sessionId = Buffer.from('0011223344556677')
  const sessionSalt = Buffer.from('8899aabbccddeeff')
  const clientNonce = Buffer.alloc(16, 5)
  const proof = proofFor({ rk, challenge, keyId, sessionId, sessionSalt, clientNonce, host })
  const out = manager.establish({ ip: '127.0.0.1', keyId, host, challenge, sessionId, sessionSalt, clientNonce, proof })
  return { sid: base64url(sessionId), keys: out.keys }
}

test('E2EE SSE：票据一次性、事件逐帧加密、插件能解出原始事件', async (t) => {
  const upstream = await startUpstream()
  t.after(() => upstream.server.close())

  const { rk, keyId } = deriveRootKey()
  const manager = createSessionManager({ resolveKey: (kid) => (kid === keyId ? rk : null), sweepIntervalMs: 0 })
  t.after(() => manager.stop())
  const e2ee = createE2eeHttp({ token: 'tok', manager, baseUrl: () => upstream.base })
  const proxy = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    e2ee.handle(req, res, url).catch(() => res.writeHead(500).end())
  })
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  t.after(() => proxy.close())
  const proxyBase = `http://127.0.0.1:${proxy.address().port}`

  const { sid, keys } = await establish(manager, { rk, keyId })

  const openAad = buildAad({ v: 1, t: 'stream', kid: keyId, sid, d: 'c2s', seq: 1, ord: 0, route: 'stream' })
  const opened = seal({ key: keys.kc2s, aad: openAad, plaintext: JSON.stringify({ path: '/mini/api/stream' }) })
  const ticketRes = await fetch(`${proxyBase}/mini/e2e/v1/stream/open`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ v: 1, t: 'stream', kid: keyId, sid, d: 'c2s', seq: 1, ord: 0, n: opened.n, data: opened.data }),
  })
  assert.equal(ticketRes.status, 200)
  const { ticket } = await ticketRes.json()

  const streamRes = await fetch(`${proxyBase}/mini/e2e/v1/stream?sid=${encodeURIComponent(sid)}&ticket=${encodeURIComponent(ticket)}`)
  assert.equal(streamRes.status, 200)
  const text = await streamRes.text()
  const frames = text.split('\n\n').filter((block) => block.startsWith('data: '))
  assert.equal(frames.length, 2, '两帧业务事件都应到达')

  const events = frames.map((frame) => {
    const envelope = JSON.parse(frame.slice('data: '.length))
    const aad = buildAad({
      v: 1, t: 'stream', kid: keyId, sid, d: 's2c', seq: envelope.seq, ord: envelope.ord, route: 'stream',
    })
    return JSON.parse(open({ key: keys.ks2c, aad, n: envelope.n, data: envelope.data }).toString('utf8'))
  })
  assert.deepEqual(events[0], { event: 'snapshot', data: '{"a":1}' })
  assert.deepEqual(events[1], { data: '{"a":2}' })

  const again = await fetch(`${proxyBase}/mini/e2e/v1/stream?sid=${encodeURIComponent(sid)}&ticket=${encodeURIComponent(ticket)}`)
  assert.equal(again.status, 400, '票据只能用一次')
})
