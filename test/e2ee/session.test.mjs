import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createChallenge, consumeChallenge, verifyProof, SessionStore } from '../../lib/e2ee/session.js'

const vectors = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8'))
const bytes = (value) => Buffer.from(value, 'base64url')

test('challenge 生成 32 字节随机值并保留 60 秒有效期', () => {
  const store = new Map()
  const before = Date.now()
  const one = createChallenge(store, '127.0.0.1', vectors.root.keyId)
  assert.ok(one.expiresAt >= before + 59_000 && one.expiresAt <= before + 61_000)
  assert.equal(Buffer.from(one.challenge, 'base64url').length, 32)
  assert.equal(store.size, 1)
})

test('challenge 只能消费一次，重复消费为 replayed', () => {
  const store = new Map()
  const one = createChallenge(store, '127.0.0.1', vectors.root.keyId)
  assert.equal(consumeChallenge(store, one.challenge, { ip: '127.0.0.1', keyId: vectors.root.keyId }).ok, true)
  assert.equal(consumeChallenge(store, one.challenge, { ip: '127.0.0.1', keyId: vectors.root.keyId }).reason, 'replayed')
})

test('过期、IP 不符与 keyId 不符分别拒绝', () => {
  const store = new Map()
  const one = createChallenge(store, '127.0.0.1', vectors.root.keyId)
  store.get(one.challenge).expiresAt = Date.now() - 1
  assert.equal(consumeChallenge(store, one.challenge, { ip: '127.0.0.1', keyId: vectors.root.keyId }).reason, 'expired')
  const two = createChallenge(store, '127.0.0.1', vectors.root.keyId)
  assert.equal(consumeChallenge(store, two.challenge, { ip: '127.0.0.2', keyId: vectors.root.keyId }).reason, 'mismatch')
  assert.equal(consumeChallenge(store, two.challenge, { ip: '127.0.0.1', keyId: 'other' }).reason, 'mismatch')
})

test('HMAC proof 与向量一致，伪造 Host 或 proof 都失败', () => {
  const args = {
    rk: bytes(vectors.root.rk),
    challenge: vectors.proof.challenge,
    keyId: vectors.root.keyId,
    sessionId: bytes(vectors.root.sessionId),
    sessionSalt: bytes(vectors.root.sessionSalt),
    clientNonce: bytes(vectors.proof.clientNonce),
    host: vectors.proof.host,
    proof: vectors.proof.expected,
  }
  assert.equal(verifyProof(args), true)
  assert.equal(verifyProof({ ...args, host: 'evil.example.com' }), false)
  assert.equal(verifyProof({ ...args, proof: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }), false)
})

test('SessionStore 允许崩溃空洞 65536，并拒绝重放', () => {
  const session = new SessionStore()
  assert.deepEqual(session.accept(1, 0), { ok: true })
  assert.deepEqual(session.accept(65_537, 0), { ok: true })
  assert.deepEqual(session.accept(65_537, 0), { ok: false, reason: 'replayed' })
  assert.deepEqual(session.accept(65_536, 0), { ok: true }, '空洞里的旧号第一次补到不算重放')
  assert.deepEqual(session.accept(65_536, 0), { ok: false, reason: 'replayed' })
})

test('超过空洞上限关闭会话，之后不能继续接收', () => {
  const session = new SessionStore()
  assert.equal(session.accept(1, 0).ok, true)
  assert.deepEqual(session.accept(65_538, 0), { ok: false, reason: 'gap-too-large' })
  assert.deepEqual(session.accept(2, 0), { ok: false, reason: 'closed' })
})

test('并发 RPC 乱序到达不误判，同号重试仍拒绝', () => {
  const session = new SessionStore()
  assert.deepEqual(session.accept(2, 0), { ok: true })
  assert.deepEqual(session.accept(1, 0), { ok: true })
  assert.deepEqual(session.accept(3, 0), { ok: true })
  assert.deepEqual(session.accept(1, 0), { ok: false, reason: 'replayed' })
  assert.deepEqual(session.accept(2, 0), { ok: false, reason: 'replayed' })
})

test('两条 SSE 交错时 seq 共用窗口，ord 各流独立', () => {
  const session = new SessionStore()
  assert.deepEqual(session.accept(1, 1, 'stream-a'), { ok: true })
  assert.deepEqual(session.accept(3, 2, 'stream-a'), { ok: true })
  assert.deepEqual(session.accept(2, 1, 'stream-b'), { ok: true })
  assert.deepEqual(session.accept(4, 2, 'stream-b'), { ok: true })
  assert.deepEqual(session.accept(2, 2, 'stream-b'), { ok: false, reason: 'replayed' })
})

test('SSE ord 必须连续，乱序后流关闭', () => {
  const session = new SessionStore()
  assert.equal(session.accept(1, 1).ok, true)
  assert.equal(session.accept(2, 2).ok, true)
  assert.deepEqual(session.accept(3, 4), { ok: false, reason: 'out-of-order' })
  assert.deepEqual(session.accept(4, 3), { ok: false, reason: 'closed' })
})

test('并发会话使用独立重放状态', () => {
  const one = new SessionStore()
  const two = new SessionStore()
  assert.equal(one.accept(1, 1).ok, true)
  assert.equal(two.accept(1, 1).ok, true)
  assert.equal(one.accept(1, 1).ok, false)
  assert.equal(two.accept(2, 2).ok, true)
})

test('seq 与 ord 的格式错误不会修改接收状态', () => {
  const session = new SessionStore()
  assert.deepEqual(session.accept(0, 0), { ok: false, reason: 'format' })
  assert.deepEqual(session.accept(1.5, 0), { ok: false, reason: 'format' })
  assert.deepEqual(session.accept(1, -1), { ok: false, reason: 'format' })
  assert.deepEqual(session.accept(1, 0), { ok: true })
})
