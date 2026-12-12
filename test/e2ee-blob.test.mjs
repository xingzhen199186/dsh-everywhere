import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'

import { createE2eeHttp } from '../lib/e2ee/http.js'
import { createSessionManager } from '../lib/e2ee/session-manager.js'
import { deriveRootKey } from '../lib/e2ee/keys.js'
import { buildAad, deriveSession, open as pageOpen, seal as pageSeal } from '../lib/page-e2ee.js'

/**
 * 二进制的加密通道（上传 / 附件）：一包一次请求，接上就能用，断了只重发这一包。
 *
 * 客户端同样用手机网页要加载的那份 `lib/page-e2ee.js`——这条测试就是"页面侧和
 * 服务端对不上"的守门人，和 e2ee-interop 是同一个道理。
 */

const CHUNK = 256 * 1024

function b64(value) {
  return Buffer.from(value).toString('base64url')
}

/** 300 KB 的确定字节：跨两个分片，且能一眼看出顺序错了。 */
function sampleBytes() {
  const buffer = Buffer.alloc(300 * 1024)
  for (let i = 0; i < buffer.length; i += 1) buffer[i] = (i * 31 + 7) & 0xff
  return buffer
}

const SAMPLE = sampleBytes()

async function startUpstream() {
  const got = { uploads: [] }
  const server = createServer((req, res) => {
    if (req.url.startsWith('/mini/api/upload')) {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const body = Buffer.concat(chunks)
        got.uploads.push({ size: body.length, sha256: createHash('sha256').update(body).digest('hex'), type: req.headers['content-type'] })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, name: 'a.bin', bytes: body.length }))
      })
      return
    }
    if (req.url.startsWith('/mini/api/attachment')) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': SAMPLE.length })
      res.end(SAMPLE)
      return
    }
    res.writeHead(404).end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, base: `http://127.0.0.1:${server.address().port}`, got }
}

async function startProxy(t, { rk, keyId, upstreamBase }) {
  const manager = createSessionManager({ resolveKey: (kid) => (kid === keyId ? rk : null), sweepIntervalMs: 0 })
  t.after(() => manager.stop())
  const e2ee = createE2eeHttp({ token: 'tok', manager, baseUrl: () => upstreamBase })
  const proxy = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    e2ee.handle(req, res, url).catch(() => res.writeHead(500).end())
  })
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  t.after(() => proxy.close())
  return { base: `http://127.0.0.1:${proxy.address().port}` }
}

async function post(base, path, body) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, json: await res.json() }
}

/** 页面侧完整握手，返回会话 id、双向密钥与一个"发一包"的函数。 */
async function pageSession(base, { rk, keyId }) {
  const challenge = (await post(base, '/mini/e2e/v1/challenge', { keyId })).json.challenge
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
  const established = await post(base, '/mini/e2e/v1/session', {
    keyId, challenge, sessionId: b64(sessionId), sessionSalt: b64(sessionSalt), clientNonce: b64(clientNonce), proof,
  })
  assert.equal(established.status, 200, JSON.stringify(established.json))
  const sid = established.json.sessionId
  const keys = await deriveSession(rk, keyId, sessionId, sessionSalt)

  let seq = 0
  const send = async (route, inner, extraField) => {
    seq += 1
    const fields = { v: 1, t: route, kid: keyId, sid, d: 'c2s', seq, ord: 0, route }
    const sealed = await pageSeal({ key: keys.kc2s, aad: await buildAad(fields), plaintext: JSON.stringify(inner) })
    const reply = await post(base, '/mini/e2e/v1/blob', { ...fields, n: sealed.n, data: sealed.data })
    if (reply.status !== 200) throw new Error(`blob 失败 ${reply.status} ${JSON.stringify(reply.json)}`)
    const env = reply.json
    const backFields = { v: env.v, t: env.t, kid: env.kid, sid: env.sid, d: env.d, seq: env.seq, ord: env.ord, route }
    const plain = await pageOpen({ key: keys.ks2c, aad: await buildAad(backFields), n: env.n, data: env.data })
    return JSON.parse(new TextDecoder().decode(plain))
  }
  return { sid, send, keys, sessionId, sessionSalt }
}

test('加密上传：分两包传 300 KB，上游收到的是逐字节相同的一份', async (t) => {
  const upstream = await startUpstream()
  t.after(() => upstream.server.close())
  const root = deriveRootKey()
  const { base } = await startProxy(t, { rk: root.rk, keyId: root.keyId, upstreamBase: upstream.base })
  const { send } = await pageSession(base, { rk: new Uint8Array(root.rk), keyId: root.keyId })

  const total = Math.ceil(SAMPLE.length / CHUNK)
  let last = null
  for (let index = 1; index <= total; index += 1) {
    const slice = SAMPLE.subarray((index - 1) * CHUNK, index * CHUNK)
    last = await send('upload', {
      id: 'up-1',
      path: '/mini/api/upload?name=a.bin',
      contentType: 'application/octet-stream',
      index,
      total,
      data: slice.toString('base64'),
    })
  }
  assert.equal(last.ok, true)
  assert.equal(last.status, 200, '收齐之后服务端要把上游那句回话带回来')
  assert.equal(JSON.parse(last.body).bytes, SAMPLE.length)

  assert.equal(upstream.got.uploads.length, 1, '两包要合并成一次上游请求，不是两次')
  assert.equal(upstream.got.uploads[0].size, SAMPLE.length)
  assert.equal(upstream.got.uploads[0].sha256, createHash('sha256').update(SAMPLE).digest('hex'), '内容必须逐字节一致')
  assert.equal(upstream.got.uploads[0].type, 'application/octet-stream')
})

test('加密下载：按包取回附件，拼起来与原始字节一致', async (t) => {
  const upstream = await startUpstream()
  t.after(() => upstream.server.close())
  const root = deriveRootKey()
  const { base } = await startProxy(t, { rk: root.rk, keyId: root.keyId, upstreamBase: upstream.base })
  const { send } = await pageSession(base, { rk: new Uint8Array(root.rk), keyId: root.keyId })

  const pieces = []
  let index = 0
  let contentType = ''
  while (true) {
    const reply = await send('download', { path: '/mini/api/attachment?id=a1', index })
    contentType = reply.contentType
    pieces.push(Buffer.from(reply.data, 'base64'))
    if (reply.done) break
    index += 1
    assert.ok(index < 8, '不该要这么多包')
  }
  const joined = Buffer.concat(pieces)
  assert.equal(contentType, 'image/png')
  assert.equal(joined.length, SAMPLE.length)
  assert.equal(createHash('sha256').update(joined).digest('hex'), createHash('sha256').update(SAMPLE).digest('hex'))
})

test('加密上传：分片序号重复投递不会把内容算两遍', async (t) => {
  const upstream = await startUpstream()
  t.after(() => upstream.server.close())
  const root = deriveRootKey()
  const { base } = await startProxy(t, { rk: root.rk, keyId: root.keyId, upstreamBase: upstream.base })
  const { send } = await pageSession(base, { rk: new Uint8Array(root.rk), keyId: root.keyId })

  const total = Math.ceil(SAMPLE.length / CHUNK)
  const packet = (index) => ({
    id: 'up-dup',
    path: '/mini/api/upload?name=a.bin',
    contentType: 'application/octet-stream',
    index,
    total,
    data: SAMPLE.subarray((index - 1) * CHUNK, index * CHUNK).toString('base64'),
  })
  await send('upload', packet(1))
  await send('upload', packet(1))
  const last = await send('upload', packet(2))
  assert.equal(last.status, 200)
  assert.equal(upstream.got.uploads[0].size, SAMPLE.length, '同一包重复到达只算一次')
})

test('加密上传：路径不在白名单里一律拒绝', async (t) => {
  const upstream = await startUpstream()
  t.after(() => upstream.server.close())
  const root = deriveRootKey()
  const { base } = await startProxy(t, { rk: root.rk, keyId: root.keyId, upstreamBase: upstream.base })
  const { send } = await pageSession(base, { rk: new Uint8Array(root.rk), keyId: root.keyId })

  await assert.rejects(
    () => send('upload', { id: 'x', path: '/etc/passwd', index: 1, total: 1, data: '' }),
    /blob 失败 400/,
  )
  await assert.rejects(
    () => send('upload', { id: 'y', path: '/mini/api/../secret', index: 1, total: 1, data: '' }),
    /blob 失败 400/,
  )
  assert.equal(upstream.got.uploads.length, 0)
})
