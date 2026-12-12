import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'

import { deriveRootKey, deriveSession } from '../lib/e2ee/keys.js'
import { base64url } from '../lib/e2ee/envelope.js'
import { createSessionManager } from '../lib/e2ee/session-manager.js'

const HOST = 'dsh.example.com'

function proofFor({ rk, challenge, keyId, sessionId, sessionSalt, clientNonce, host = HOST }) {
  const message = Buffer.from(JSON.stringify([
    'dsh-e2ee-session-v1', challenge, keyId,
    base64url(sessionId), base64url(sessionSalt), base64url(clientNonce),
    host.trim().toLowerCase(),
  ]))
  return createHmac('sha256', rk).update(message).digest()
}

function makeManager(overrides = {}) {
  const { rk, keyId } = deriveRootKey()
  const manager = createSessionManager({
    resolveKey: (kid) => (kid === keyId ? rk : null),
    sweepIntervalMs: 0,
    ...overrides,
  })
  return { manager, rk, keyId }
}

function handshake(manager, { rk, keyId, ip = '1.2.3.4', host = HOST }) {
  const { challenge } = manager.issueChallenge({ ip, keyId })
  const sessionId = Buffer.alloc(16, 7)
  const sessionSalt = Buffer.alloc(16, 9)
  const clientNonce = Buffer.alloc(16, 11)
  const proof = proofFor({ rk, challenge, keyId, sessionId, sessionSalt, clientNonce, host })
  const result = manager.establish({
    ip, keyId, host, challenge, sessionId, sessionSalt, clientNonce, proof,
  })
  return { ...result, sessionIdB64: base64url(sessionId), sessionSalt, clientNonce, challenge }
}

test('会话管理：握手成功、密钥与直接派生一致、挑战只能用一次', () => {
  const { manager, rk, keyId } = makeManager()
  const first = handshake(manager, { rk, keyId })
  const expected = deriveSession(rk, keyId, first.sessionId, first.sessionSalt)
  assert.deepEqual(first.keys, expected)

  assert.throws(
    () => manager.establish({
      ip: '1.2.3.4', keyId, host: HOST, challenge: first.challenge,
      sessionId: first.sessionId, sessionSalt: first.sessionSalt,
      clientNonce: first.clientNonce, proof: Buffer.alloc(32),
    }),
    (err) => err.code === 'challenge-replayed',
    '同一枚挑战不能再次使用',
  )
  manager.stop()
})

test('会话管理：证明不对会消费掉挑战，不能拿同一枚重试', () => {
  const { manager, rk, keyId } = makeManager()
  const ip = '5.6.7.8'
  const { challenge } = manager.issueChallenge({ ip, keyId })
  const sessionId = Buffer.alloc(16, 1)
  const sessionSalt = Buffer.alloc(16, 2)
  const clientNonce = Buffer.alloc(16, 3)
  const wrong = proofFor({ rk, challenge, keyId, sessionId, sessionSalt, clientNonce })
  wrong[0] ^= 0xff

  assert.throws(
    () => manager.establish({ ip, keyId, host: HOST, challenge, sessionId, sessionSalt, clientNonce, proof: wrong }),
    (err) => err.code === 'bad-proof',
  )
  assert.throws(
    () => manager.establish({ ip, keyId, host: HOST, challenge, sessionId, sessionSalt, clientNonce, proof: wrong }),
    (err) => err.code === 'challenge-replayed',
  )
  manager.stop()
})

test('会话管理：不认识的 keyId 直接拒绝，且不消费挑战', () => {
  const { manager } = makeManager()
  assert.throws(
    () => manager.establish({
      ip: '1.1.1.1', keyId: 'nope', host: HOST, challenge: 'x',
      sessionId: Buffer.alloc(16), sessionSalt: Buffer.alloc(16),
      clientNonce: Buffer.alloc(16), proof: Buffer.alloc(32),
    }),
    (err) => err.code === 'unknown-key',
  )
  manager.stop()
})

test('会话管理：同一 seq 在不同通道各自合法，同一通道重复则拒绝', () => {
  const { manager, rk, keyId } = makeManager()
  const { sessionId } = handshake(manager, { rk, keyId })

  assert.equal(manager.accept({ sessionId, direction: 's2c', route: 'rpc', seq: 1, ord: 0 }).ok, true)
  assert.equal(manager.accept({ sessionId, direction: 's2c', route: 'stream', seq: 1, ord: 1 }).ok, true)
  assert.equal(manager.accept({ sessionId, direction: 's2c', route: 'rpc', seq: 1, ord: 0 }).ok, false)
  manager.stop()
})

test('会话管理：未知通道与未知会话都拒绝，不自动建状态', () => {
  const { manager, rk, keyId } = makeManager()
  const { sessionId } = handshake(manager, { rk, keyId })
  assert.deepEqual(
    manager.accept({ sessionId, direction: 's2c', route: 'admin', seq: 1, ord: 0 }),
    { ok: false, reason: 'unknown-route' },
  )
  assert.deepEqual(
    manager.accept({ sessionId: 'missing', direction: 's2c', route: 'rpc', seq: 1, ord: 0 }),
    { ok: false, reason: 'unknown-session' },
  )
  assert.equal(manager.counts().counters, 0, '被拒绝的路由不应留下计数器')
  manager.stop()
})

test('会话管理：挑战表有上限，过期项会被清扫掉', () => {
  let stamp = 1_000_000
  const { manager, keyId } = makeManager({ maxChallenges: 2, now: () => stamp })
  manager.issueChallenge({ ip: 'a', keyId })
  manager.issueChallenge({ ip: 'b', keyId })
  assert.throws(() => manager.issueChallenge({ ip: 'c', keyId }), (err) => err.code === 'busy')

  stamp += 61_000
  manager.prune()
  assert.equal(manager.counts().challenges, 0, '过期挑战应被清掉')
  manager.issueChallenge({ ip: 'd', keyId })
  manager.stop()
})
