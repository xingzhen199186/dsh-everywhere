import test from 'node:test'
import assert from 'node:assert/strict'

import { formatE2eeFragment, parseE2eeFragment } from '../lib/e2ee/pairing-fragment.js'
import { deriveRootKey, confirmCode } from '../lib/e2ee/keys.js'

test('配对片段：编进去再解出来，密钥与确认码一字不差', () => {
  const { rk, keyId } = deriveRootKey()
  const fragment = formatE2eeFragment({ rk, keyId })
  assert.ok(fragment.startsWith('e2ee=v1.'))
  const parsed = parseE2eeFragment(`https://host/mini/pair?grant=x#${fragment}`)
  assert.equal(parsed.rk.toString('base64url'), rk.toString('base64url'))
  assert.equal(parsed.keyId, keyId)
  assert.equal(parsed.confirm, confirmCode(rk))
  assert.equal(parsed.confirm.length, 8)
})

test('配对片段：版本不对、缺字段、长度不对都拒绝', () => {
  for (const bad of ['', '#e2ee=v2.abc.def', '#e2ee=v1.abc', '#abc']) {
    assert.throws(() => parseE2eeFragment(bad), (err) => err.code === 'format', JSON.stringify(bad))
  }
})
