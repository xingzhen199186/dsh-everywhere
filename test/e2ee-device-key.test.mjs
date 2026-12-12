import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDevices } from '../lib/devices.js'

test('设备密钥：新配对能取回，老配对明确返回空', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-dev-'))
  const devices = createDevices({ file: join(dir, 'devices.json') })

  const plain = devices.register({ name: '老手机' })
  assert.equal(devices.e2eeOf(plain.credential), null, '老配对没有密钥就是 null')

  const secure = devices.register({ name: '新手机', e2ee: { keyId: 'kid-1', rk: 'cmstZXk=' } })
  assert.deepEqual(devices.e2eeOf(secure.credential), { keyId: 'kid-1', rk: 'cmstZXk=' })

  assert.equal(devices.e2eeOf('乱写的凭据'), null, '凭据不认就不给密钥')
})
