import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createStore } from '../lib/store.js'
import { createMiniServer } from '../lib/server.js'
import { createSessionManager } from '../lib/e2ee/session-manager.js'
import { createE2eeHttp } from '../lib/e2ee/http.js'
import { base64url, open, seal } from '../lib/e2ee/envelope.js'
import { buildAad, deriveRootKey, deriveSession } from '../lib/e2ee/keys.js'

const TOKEN = 'e2eetoken0123456789abcdef012345'

function proofFor({ rk, challenge, keyId, sessionId, sessionSalt, clientNonce, host }) {
  const message = Buffer.from(JSON.stringify([
    'dsh-e2ee-session-v1', challenge, keyId,
    base64url(sessionId), base64url(sessionSalt), base64url(clientNonce), host,
  ]))
  return createHmac('sha256', rk).update(message).digest()
}

async function startE2eeServer() {
  const { rk, keyId } = deriveRootKey()
  const manager = createSessionManager({
    resolveKey: (kid) => (kid === keyId ? rk : null),
    sweepIntervalMs: 0,
  })
  let base = ''
  const e2ee = createE2eeHttp({ token: TOKEN, manager, baseUrl: () => base })
  const dir = mkdtempSync(join(tmpdir(), 'dsh-e2ee-'))
  const store = createStore({ file: join(dir, 'state.json'), maxHistory: 10 })
  const server = await createMiniServer({
    store,
    config: { port: 0, defaultMode: 'minimal' },
    bindAddresses: ['127.0.0.1'],
    token: TOKEN,
    e2ee,
  })
  base = `http://127.0.0.1:${server.port}`
  return { server, base, manager, rk, keyId }
}

async function handshake(base, { rk, keyId }) {
  const challengeRes = await fetch(`${base}/mini/e2e/v1/challenge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ keyId }),
  })
  assert.equal(challengeRes.status, 200)
  const { challenge } = await challengeRes.json()

  const sessionId = Buffer.from('0123456789abcdef')
  const sessionSalt = Buffer.from('fedcba9876543210')
  const clientNonce = Buffer.alloc(16, 3)
  const host = new URL(base).host
  const proof = proofFor({ rk, challenge, keyId, sessionId, sessionSalt, clientNonce, host })

  const res = await fetch(`${base}/mini/e2e/v1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      keyId, challenge,
      sessionId: base64url(sessionId),
      sessionSalt: base64url(sessionSalt),
      clientNonce: base64url(clientNonce),
      proof: base64url(proof),
    }),
  })
  assert.equal(res.status, 200)
  return { sid: base64url(sessionId), sessionSalt, keys: deriveSession(rk, keyId, sessionId, sessionSalt) }
}

function rpcEnvelope({ sid, keys, keyId, seq, inner }) {
  const aad = buildAad({ v: 1, t: 'rpc', kid: keyId, sid, d: 'c2s', seq, ord: 0, route: 'rpc' })
  const sealed = seal({ key: keys.kc2s, aad, plaintext: JSON.stringify(inner) })
  return { v: 1, t: 'rpc', kid: keyId, sid, d: 'c2s', seq, ord: 0, n: sealed.n, data: sealed.data }
}

test('E2EE：握手后用加密信封调用业务接口，明文请求进不来', async (t) => {
  const { server, base, rk, keyId } = await startE2eeServer()
  t.after(() => server.close())
  const { sid, keys } = await handshake(base, { rk, keyId })

  const envelope = rpcEnvelope({ sid, keys, keyId, seq: 1, inner: { method: 'GET', path: '/mini/api/pending' } })
  const res = await fetch(`${base}/mini/e2e/v1/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(envelope),
  })
  assert.equal(res.status, 200)
  const reply = await res.json()
  assert.equal(reply.d, 's2c', '响应也必须是信封')
  const aad = buildAad({ v: 1, t: 'rpc', kid: keyId, sid, d: 's2c', seq: reply.seq, ord: 0, route: 'rpc' })
  const plaintext = open({ key: keys.ks2c, aad, n: reply.n, data: reply.data }).toString('utf8')
  const inner = JSON.parse(plaintext)
  assert.equal(inner.status, 200)
  const body = JSON.parse(inner.body)
  assert.equal(body.ok, true)
  assert.ok(Array.isArray(body.questions), '业务响应应原样透传')
})

test('E2EE：同一个序号重放会被拒，且不会二次执行', async (t) => {
  const { server, base, rk, keyId } = await startE2eeServer()
  t.after(() => server.close())
  const { sid, keys } = await handshake(base, { rk, keyId })
  const envelope = rpcEnvelope({ sid, keys, keyId, seq: 1, inner: { method: 'GET', path: '/mini/api/pending' } })

  const first = await fetch(`${base}/mini/e2e/v1/rpc`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(envelope),
  })
  assert.equal(first.status, 200)

  const replay = await fetch(`${base}/mini/e2e/v1/rpc`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(envelope),
  })
  assert.equal(replay.status, 401)
  assert.equal((await replay.json()).code, 'replayed')
})

test('E2EE：越界路径与明文请求都不代理', async (t) => {
  const { server, base, rk, keyId } = await startE2eeServer()
  t.after(() => server.close())
  const { sid, keys } = await handshake(base, { rk, keyId })

  let seq = 0
  for (const path of ['/etc/passwd', '/mini/api/../secret', '/mini/other']) {
    const envelope = rpcEnvelope({ sid, keys, keyId, seq: ++seq, inner: { method: 'GET', path } })
    const res = await fetch(`${base}/mini/e2e/v1/rpc`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(envelope),
    })
    assert.equal(res.status, 400, path)
    assert.equal((await res.json()).code, 'format', path)
  }

  const plain = await fetch(`${base}/mini/e2e/v1/rpc`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
  })
  assert.equal(plain.status, 400)
})
