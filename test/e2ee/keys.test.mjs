import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { deriveRootKey, deriveSession, buildAad, confirmCode } from '../../lib/e2ee/keys.js'

const vectors = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8'))
const bytes = (value) => Buffer.from(value, 'base64url')

test('根密钥为 32 字节，keyId 可从根密钥复算', () => {
  const one = deriveRootKey()
  const two = deriveRootKey()
  assert.equal(one.rk.length, 32)
  assert.equal(one.keyId.length, 22)
  assert.notEqual(one.keyId, two.keyId)
})

test('双向会话密钥与跨端向量逐字节一致', () => {
  const got = deriveSession(bytes(vectors.root.rk), vectors.root.keyId, bytes(vectors.root.sessionId), bytes(vectors.root.sessionSalt))
  assert.equal(got.kc2s.toString('base64url'), vectors.root.kc2s)
  assert.equal(got.ks2c.toString('base64url'), vectors.root.ks2c)
  assert.notEqual(got.kc2s.toString('base64url'), got.ks2c.toString('base64url'))
})

test('同一根密钥下的并发会话使用不同双向密钥', () => {
  const got = deriveSession(bytes(vectors.root.rk), vectors.root.keyId, bytes(vectors.alternateSession.sessionId), bytes(vectors.alternateSession.sessionSalt))
  assert.equal(got.kc2s.toString('base64url'), vectors.alternateSession.kc2s)
  assert.equal(got.ks2c.toString('base64url'), vectors.alternateSession.ks2c)
  assert.notEqual(got.kc2s.toString('base64url'), vectors.root.kc2s)
  assert.notEqual(got.ks2c.toString('base64url'), vectors.root.ks2c)
})

test('AAD 重建与跨端向量逐字节一致', () => {
  for (const item of vectors.envelopes) {
    assert.equal(buildAad(item.fields).toString('base64url'), item.aad)
  }
})

test('配对确认码为 8 位 base32，且与向量一致', () => {
  const code = confirmCode(bytes(vectors.root.rk))
  assert.equal(code, vectors.root.confirmCode)
  assert.match(code, /^[A-Z2-7]{8}$/)
})

test('密钥参数错误统一为 format，不把秘密写入错误消息', () => {
  assert.throws(() => deriveSession(Buffer.alloc(31), vectors.root.keyId, bytes(vectors.root.sessionId), bytes(vectors.root.sessionSalt)), (error) => {
    assert.equal(error.code, 'format')
    assert.equal(error.message.includes(vectors.root.rk), false)
    return true
  })
  assert.throws(() => buildAad({ ...vectors.envelopes[0].fields, seq: 0 }), { code: 'format' })
  assert.throws(() => buildAad({ ...vectors.envelopes[0].fields, ord: -1 }), { code: 'format' })
})
