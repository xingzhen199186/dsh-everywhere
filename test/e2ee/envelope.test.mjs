import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { seal, open } from '../../lib/e2ee/envelope.js'
import { buildAad } from '../../lib/e2ee/keys.js'

const vectors = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8'))
const bytes = (value) => Buffer.from(value, 'base64url')
const plaintext = (item) => item.plaintext.encoding === 'utf8'
  ? Buffer.from(item.plaintext.value, 'utf8')
  : bytes(item.plaintext.value)

for (const [index, item] of vectors.envelopes.entries()) {
  test(`已知密文 ${index}：中文/二进制/空正文与 SSE 向量可解`, () => {
    const key = bytes(vectors.root.kc2s)
    const got = open({ key, aad: bytes(item.aad), n: item.nonce, data: item.data })
    assert.deepEqual(got, plaintext(item))
    const sealed = seal({ key, aad: buildAad(item.fields), plaintext: plaintext(item) })
    assert.equal(sealed.n.length, 16)
    assert.deepEqual(open({ key, aad: bytes(item.aad), n: sealed.n, data: sealed.data }), plaintext(item))
  })
}

test('随机 nonce 不应在 100 次封装中重复', () => {
  const key = bytes(vectors.root.kc2s)
  const aad = buildAad(vectors.envelopes[0].fields)
  const seen = new Set()
  for (let i = 0; i < 100; i++) seen.add(seal({ key, aad, plaintext: 'nonce-check' }).n)
  assert.equal(seen.size, 100)
})

test('密文任一字节被篡改都返回 bad-tag', () => {
  const item = vectors.envelopes[0]
  const raw = bytes(item.data)
  raw[5] ^= 1
  assert.throws(() => open({ key: bytes(vectors.root.kc2s), aad: bytes(item.aad), n: item.nonce, data: raw.toString('base64url') }), { code: 'bad-tag' })
})

test('错误 key、nonce、AAD、方向与通道都不能通过认证', () => {
  const item = vectors.envelopes[0]
  const base = { key: bytes(vectors.root.kc2s), aad: bytes(item.aad), n: item.nonce, data: item.data }
  assert.throws(() => open({ ...base, key: bytes(vectors.root.ks2c) }), { code: 'bad-tag' })
  assert.throws(() => open({ ...base, n: Buffer.alloc(12, 1).toString('base64url') }), { code: 'bad-tag' })
  assert.throws(() => open({ ...base, aad: buildAad({ ...item.fields, d: 's2c' }) }), { code: 'bad-tag' })
  assert.throws(() => open({ ...base, aad: buildAad({ ...item.fields, route: '/mini/e2e/v1/stream' }) }), { code: 'bad-tag' })
})

test('nonce 长度、密文长度和输入类型的格式错误与认证错误分开', () => {
  const item = vectors.envelopes[0]
  assert.throws(() => open({ key: bytes(vectors.root.kc2s), aad: bytes(item.aad), n: 'AA', data: item.data }), { code: 'format' })
  assert.throws(() => open({ key: bytes(vectors.root.kc2s), aad: bytes(item.aad), n: item.nonce, data: 'AA' }), { code: 'format' })
  assert.throws(() => seal({ key: Buffer.alloc(31), aad: Buffer.alloc(0), plaintext: '' }), { code: 'format' })
})
