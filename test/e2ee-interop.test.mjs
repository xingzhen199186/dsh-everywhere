import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'

import { createE2eeHttp } from '../lib/e2ee/http.js'
import { createSessionManager } from '../lib/e2ee/session-manager.js'
import { deriveRootKey } from '../lib/e2ee/keys.js'
import {
  buildAad, deriveSession, open as pageOpen, seal as pageSeal,
} from '../lib/page-e2ee.js'

/**
 * 页面侧（WebCrypto）和服务端（node:crypto）真的能互通吗？
 *
 * 这条测试的客户端**故意不用** lib/e2ee 里那套 Node 实现，而是用手机网页会加载的
 * `lib/page-e2ee.js`：两套代码是分开写的，只有向量和这里能证明它们对得上。
 *
 * 顺带把 AAD 里的通道名钉死成 `rpc` / `stream`（而不是早期向量里的完整路径）：
 * 名字对不上时合法的密文也会认证失败，而那种失败看起来跟"密钥不对"一模一样，
 * 真机上极难分辨（2026-12-12 定下的口径）。
 */

function b64(value) {
  return Buffer.from(value).toString('base64url')
}

function fromB64(text) {
  return new Uint8Array(Buffer.from(text, 'base64url'))
}

/** 假上游：一个 JSON 接口 + 一条会吐两帧的 SSE。 */
async function startUpstream() {
  const server = createServer((req, res) => {
    if (req.url.startsWith('/mini/api/stream')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(': connected\n\n')
      res.write('event: snapshot\ndata: {"a":1}\n\n')
      res.write('data: {"a":2}\n\n')
      res.end()
      return
    }
    if (req.url.startsWith('/mini/api/version')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, version: '0.0.0-interop' }))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, base: `http://127.0.0.1:${server.address().port}` }
}

async function startProxy(t, { rk, keyId, upstreamBase }) {
  const manager = createSessionManager({
    resolveKey: (kid) => (kid === keyId ? rk : null),
    sweepIntervalMs: 0,
  })
  t.after(() => manager.stop())
  const e2ee = createE2eeHttp({ token: 'tok', manager, baseUrl: () => upstreamBase })
  const proxy = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    e2ee.handle(req, res, url).catch(() => {
      res.writeHead(500).end()
    })
  })
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  t.after(() => proxy.close())
  return { base: `http://127.0.0.1:${proxy.address().port}`, manager }
}

async function post(base, path, body) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, json: await res.json() }
}

/** 页面侧的完整握手：挑战 → 持钥证明 → 建会话 → 派生会话密钥。 */
async function pageHandshake(base, { rk, keyId }) {
  const challengeReply = await post(base, '/mini/e2e/v1/challenge', { keyId })
  assert.equal(challengeReply.status, 200)
  const challenge = challengeReply.json.challenge

  const sessionId = crypto.getRandomValues(new Uint8Array(16))
  const sessionSalt = crypto.getRandomValues(new Uint8Array(16))
  const clientNonce = crypto.getRandomValues(new Uint8Array(16))
  const host = new URL(base).host
  const message = new TextEncoder().encode(JSON.stringify([
    'dsh-e2ee-session-v1', challenge, keyId,
    b64(sessionId), b64(sessionSalt), b64(clientNonce), host,
  ]))
  const hmacKey = await crypto.subtle.importKey('raw', rk, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const proof = b64(new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, message)))

  const reply = await post(base, '/mini/e2e/v1/session', {
    keyId,
    challenge,
    sessionId: b64(sessionId),
    sessionSalt: b64(sessionSalt),
    clientNonce: b64(clientNonce),
    proof,
  })
  assert.equal(reply.status, 200, JSON.stringify(reply.json))
  assert.equal(reply.json.sessionId, b64(sessionId), '会话 ID 的形状要一致，别一边字节一边字符串')
  const keys = await deriveSession(rk, keyId, sessionId, sessionSalt)
  return { sid: reply.json.sessionId, keys, sessionId }
}

test('页面侧 WebCrypto 与服务端互通：握手 + 加密 RPC + 加密 SSE', async (t) => {
  const upstream = await startUpstream()
  t.after(() => upstream.server.close())

  const root = deriveRootKey()
  const { base } = await startProxy(t, { rk: root.rk, keyId: root.keyId, upstreamBase: upstream.base })
  const rk = new Uint8Array(root.rk)
  const { sid, keys } = await pageHandshake(base, { rk, keyId: root.keyId })

  // ---- 一条加密 RPC：页面侧封装，服务端回环转发，页面侧解开 ----
  const inner = JSON.stringify({ method: 'GET', path: '/mini/api/version' })
  const outFields = { v: 1, t: 'rpc', kid: root.keyId, sid, d: 'c2s', seq: 1, ord: 0, route: 'rpc' }
  const sealed = await pageSeal({ key: keys.kc2s, aad: await buildAad(outFields), plaintext: inner })
  const rpc = await post(base, '/mini/e2e/v1/rpc', { ...outFields, n: sealed.n, data: sealed.data })
  assert.equal(rpc.status, 200, JSON.stringify(rpc.json))

  const env = rpc.json
  const backFields = { v: env.v, t: env.t, kid: env.kid, sid: env.sid, d: env.d, seq: env.seq, ord: env.ord, route: 'rpc' }
  const plain = new TextDecoder().decode(await pageOpen({
    key: keys.ks2c, aad: await buildAad(backFields), n: env.n, data: env.data,
  }))
  const payload = JSON.parse(plain)
  assert.equal(payload.status, 200)
  assert.equal(JSON.parse(payload.body).version, '0.0.0-interop', '明文里应该是上游真实返回的业务 JSON')

  // ---- 同一条会话上开一条加密 SSE：ord 严格递增 ----
  const openFields = { v: 1, t: 'stream', kid: root.keyId, sid, d: 'c2s', seq: 2, ord: 0, route: 'stream' }
  const opened = await pageSeal({
    key: keys.kc2s, aad: await buildAad(openFields), plaintext: JSON.stringify({ path: '/mini/api/stream' }),
  })
  const ticketReply = await post(base, '/mini/e2e/v1/stream/open', { ...openFields, n: opened.n, data: opened.data })
  assert.equal(ticketReply.status, 200, JSON.stringify(ticketReply.json))

  const streamRes = await fetch(`${base}/mini/e2e/v1/stream?sid=${encodeURIComponent(sid)}&ticket=${encodeURIComponent(ticketReply.json.ticket)}`)
  assert.equal(streamRes.status, 200)
  const text = await streamRes.text()
  const frames = text.split('\n\n').filter((block) => block.startsWith('data: '))
  assert.equal(frames.length, 2)

  const events = []
  for (const frame of frames) {
    const streamEnv = JSON.parse(frame.slice('data: '.length))
    const aad = await buildAad({
      v: 1, t: 'stream', kid: root.keyId, sid, d: 's2c', seq: streamEnv.seq, ord: streamEnv.ord, route: 'stream',
    })
    events.push(JSON.parse(new TextDecoder().decode(await pageOpen({
      key: keys.ks2c, aad, n: streamEnv.n, data: streamEnv.data,
    }))))
  }
  assert.deepEqual(events[0], { event: 'snapshot', data: '{"a":1}' })
  assert.deepEqual(events[1], { data: '{"a":2}' })
})

test('AAD 的通道名必须是短名：写成完整路径的一律认证失败', async (t) => {
  const upstream = await startUpstream()
  t.after(() => upstream.server.close())

  const root = deriveRootKey()
  const { base } = await startProxy(t, { rk: root.rk, keyId: root.keyId, upstreamBase: upstream.base })
  const rk = new Uint8Array(root.rk)
  const { sid, keys } = await pageHandshake(base, { rk, keyId: root.keyId })

  // 早期向量里用的是 `/mini/e2e/v1/rpc` 这种完整路径。它正是"合法密文也失败"的
  // 那种坑：两端各写一套，谁都没错，就是认证不过。这里把口径钉死。
  const fields = { v: 1, t: 'rpc', kid: root.keyId, sid, d: 'c2s', seq: 1, ord: 0, route: '/mini/e2e/v1/rpc' }
  const sealed = await pageSeal({
    key: keys.kc2s, aad: await buildAad(fields), plaintext: JSON.stringify({ method: 'GET', path: '/mini/api/version' }),
  })
  const reply = await post(base, '/mini/e2e/v1/rpc', { ...fields, n: sealed.n, data: sealed.data })
  assert.equal(reply.status, 400)
  assert.equal(reply.json.code, 'bad-tag', '完整路径当通道名 → 认证失败（这就是要用短名的原因）')
})
