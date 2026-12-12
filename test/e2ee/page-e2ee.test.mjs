import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { webcrypto } from 'node:crypto'
import { selfTest, deriveRootKey, deriveSession, buildAad, seal, open, verifyProof, SessionStore } from '../../lib/page-e2ee.js'

if (!globalThis.crypto) globalThis.crypto = webcrypto
const vectors = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8'))
const bytes = (value) => Buffer.from(value, 'base64url')

test('WebCrypto 根密钥为 32 字节且不同配对得到不同 keyId', async () => {
  const one = await deriveRootKey()
  const two = await deriveRootKey()
  assert.equal(one.rk.length, 32)
  assert.equal(one.keyId.length, 22)
  assert.notEqual(one.keyId, two.keyId)
})

test('WebCrypto 自检使用同一组跨端向量', async () => {
  assert.equal(await selfTest(vectors), vectors.envelopes.length)
})

test('WebCrypto 对中文、二进制与空正文往返一致', async () => {
  const session = await deriveSession(bytes(vectors.root.rk), vectors.root.keyId, bytes(vectors.root.sessionId), bytes(vectors.root.sessionSalt))
  const aad = await buildAad(vectors.envelopes[0].fields)
  for (const value of ['中文🐳', new Uint8Array([0, 255, 128]), new Uint8Array()]) {
    const sealed = await seal({ key: session.kc2s, aad, plaintext: value })
    const opened = await open({ key: session.kc2s, aad, n: sealed.n, data: sealed.data })
    assert.deepEqual(Buffer.from(opened), Buffer.from(value instanceof Uint8Array ? value : Buffer.from(value)))
  }
})

test('WebCrypto 篡改返回 bad-tag，HMAC proof 与向量一致', async () => {
  const session = await deriveSession(bytes(vectors.root.rk), vectors.root.keyId, bytes(vectors.root.sessionId), bytes(vectors.root.sessionSalt))
  const aad = await buildAad(vectors.envelopes[0].fields)
  const sealed = await seal({ key: session.kc2s, aad, plaintext: 'tamper' })
  const raw = bytes(sealed.data)
  raw[0] ^= 1
  await assert.rejects(open({ key: session.kc2s, aad, n: sealed.n, data: raw.toString('base64url') }), { code: 'bad-tag' })
  const valid = await verifyProof({
    rk: bytes(vectors.root.rk), challenge: vectors.proof.challenge, keyId: vectors.root.keyId,
    sessionId: bytes(vectors.root.sessionId), sessionSalt: bytes(vectors.root.sessionSalt),
    clientNonce: bytes(vectors.proof.clientNonce), host: vectors.proof.host, proof: vectors.proof.expected,
  })
  assert.equal(valid, true)
})

test('WebCrypto SessionStore 与 Node 一样允许乱序、拒绝同号重试', () => {
  const session = new SessionStore()
  assert.deepEqual(session.accept(2, 0), { ok: true })
  assert.deepEqual(session.accept(1, 0), { ok: true })
  assert.deepEqual(session.accept(1, 0), { ok: false, reason: 'replayed' })
  assert.deepEqual(session.accept(3, 1, 'a'), { ok: true })
  assert.deepEqual(session.accept(4, 1, 'b'), { ok: true })
})
