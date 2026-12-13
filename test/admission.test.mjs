import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fenceRejection, createAdmission, createHostGuard, hostnameOf, isKnownHost, trustRequestOf } from '../lib/admission.js'

const req = (headers, url = '/mini/api/state') => ({ headers, url })

test('Host 头解析：端口、IPv6、大小写', () => {
  assert.equal(hostnameOf('192.168.3.8:3090'), '192.168.3.8')
  assert.equal(hostnameOf('[::1]:3090'), '[::1]')
  assert.equal(hostnameOf('Remote.TZXWDSCB.icu'), 'remote.tzxwdscb.icu')
  assert.equal(hostnameOf('localhost'), 'localhost')
  assert.equal(hostnameOf(undefined), null)
})

test('本机地址认回环与名单里的域名', () => {
  assert.equal(isKnownHost('127.0.0.1', []), true)
  assert.equal(isKnownHost('127.9.9.9', []), true)
  assert.equal(isKnownHost('localhost', []), true)
  assert.equal(isKnownHost('remote.tzxwdscb.icu', ['remote.tzxwdscb.icu']), true)
  assert.equal(isKnownHost('evil.example.com', ['remote.tzxwdscb.icu']), false)
})

test('跨站请求一律拒——这是网页脚本调用本机接口的那条路', () => {
  const verdict = fenceRejection(req({ host: '127.0.0.1:3090', 'sec-fetch-site': 'cross-site' }), {
    knownHosts: [], hasCredential: () => true,
  })
  assert.equal(verdict, 403)
})

test('Origin 与 Host 不同源时拒（表单跨站提交、fetch 带 Origin）', () => {
  const verdict = fenceRejection(req({
    host: '127.0.0.1:3090', origin: 'https://evil.example.com',
  }), { knownHosts: [] })
  assert.equal(verdict, 403)
})

test('同源 Origin 放行', () => {
  const verdict = fenceRejection(req({
    host: '127.0.0.1:3090', origin: 'http://127.0.0.1:3090',
  }), { knownHosts: [] })
  assert.equal(verdict, undefined)
})

test('陌生 Host 且没有凭据 → 拒（DNS 重绑定就死在这一条）', () => {
  const verdict = fenceRejection(req({ host: 'evil.example.com:3090' }), {
    knownHosts: ['remote.tzxwdscb.icu'], hasCredential: () => false,
  })
  assert.equal(verdict, 403)
})

test('陌生 Host 但带着设备凭据 → 放行（中继/隧道就是这么回来的）', () => {
  const verdict = fenceRejection(req({
    host: 'remote.tzxwdscb.icu', cookie: 'dsh_mini_device=abc',
  }), { knownHosts: ['remote.tzxwdscb.icu'], hasCredential: (r) => r.headers.cookie.includes('dsh_mini_device=') })
  assert.equal(verdict, undefined)
})

test('旧版宿主接口：401 与 403 都拒（行为一个字节都不动）', () => {
  const deny403 = createHostGuard(() => ({ requestRejection: () => 403 }))
  assert.equal(deny403(req({ host: '127.0.0.1:19387' })), 403)
  const deny401 = createHostGuard(() => ({ requestRejection: () => 401 }))
  assert.equal(deny401(req({ host: '127.0.0.1:19387' })), 401)
  const pass = createHostGuard(() => ({ requestRejection: () => undefined }))
  assert.equal(pass(req({ host: '127.0.0.1:19387' })), undefined)
})

test('新版宿主接口（0.3.0-rc.1）：`admit` 的三档拒绝码都按拒绝算', () => {
  for (const code of [401, 403, 503]) {
    const guard = createHostGuard(() => ({ admit: () => ({ rejection: code }) }))
    assert.equal(guard(req({ host: '127.0.0.1:19387' })), code, `${code} 应当是拒绝`)
  }
  const ok = createHostGuard(() => ({ admit: () => ({ peer: { id: 'peer-1' } }) }))
  assert.equal(ok(req({ host: '127.0.0.1:19387' })), undefined, '认出来了就放行')
})

test('新版 `admit` 收到的请求形状：绝对 url、方法、headers、socket', () => {
  const seen = []
  const guard = createHostGuard(() => ({ admit: (request) => { seen.push(request); return { peer: {} } } }))
  const socket = { destroyed: false }
  guard({ headers: { host: '127.0.0.1:19387' }, method: 'GET', url: '/mini-remote/pairing?x=1', socket })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].url, 'http://127.0.0.1:19387/mini-remote/pairing?x=1', '必须是绝对地址')
  assert.equal(seen[0].method, 'GET')
  assert.deepEqual(seen[0].headers, { host: '127.0.0.1:19387' })
  assert.equal(seen[0].socket, socket, 'socket 原样递进去（宿主只用 destroyed）')
})

test('两代接口同时在时用新版（旧版成员早晚会被删干净）', () => {
  const guard = createHostGuard(() => ({
    admit: () => ({ peer: {} }),
    requestRejection: () => 401,
  }))
  assert.equal(guard(req({ host: '127.0.0.1:19387' })), undefined, '以 admit 的判决为准')
})

test('宿主服务缺失时放行（老版本 DSH 照常可用）；服务在但抛错时拒绝', () => {
  const none = createHostGuard(() => undefined)
  assert.equal(none(req({ host: '127.0.0.1:19387' })), undefined)
  const boom = createHostGuard(() => ({ requestRejection: () => { throw new Error('boom') } }))
  assert.equal(boom(req({ host: '127.0.0.1:19387' })), 403, '判断坏了要拒，不能静默放行')
  const boomNew = createHostGuard(() => ({ admit: () => { throw new Error('boom') } }))
  assert.equal(boomNew(req({ host: '127.0.0.1:19387' })), 403, '新版同样是：判断坏了要拒')
})

test('拼不出 Host 时不给 url，但不抛（交给宿主按缺省判）', () => {
  const trust = trustRequestOf({ headers: {}, method: 'GET', url: '/mini-remote/pairing' })
  assert.equal(trust.url, undefined)
  assert.equal(trust.method, 'GET')
  assert.equal(trustRequestOf({ headers: { host: '127.0.0.1' }, url: 'http://127.0.0.1/x' }).url,
    'http://127.0.0.1/x', '已经是绝对地址的别再拼一层')
})

test('畸形 % 编码的凭据按"没有凭据"处理，不放行', () => {
  const verdict = fenceRejection(req({ host: 'evil.example.com:3090', cookie: 'dsh_mini_device=%E0%A4%A' }), {
    knownHosts: [],
    hasCredential: () => false,
  })
  assert.equal(verdict, 403)
})

test('3090 那个服务不套宿主判决：它的 Host 是局域网 IP / 中继域名', () => {
  // 宿主服务即使说 401/403，也不该影响这里——中继与局域网靠的是我们自己的设备凭据。
  const admission = createAdmission({
    connection: null,
    knownHosts: () => ['remote.tzxwdscb.icu'],
    hasCredential: (r) => String(r.headers.cookie ?? '').includes('dsh_mini_device='),
  })
  assert.equal(admission(req({ host: '192.168.1.2:3090', cookie: 'dsh_mini_device=x' })), undefined)
  assert.equal(admission(req({ host: '192.168.1.2:3090' })), 403)
})

test('凭据判断自己抛错时按"没有凭据"处理，而不是放行', () => {
  const verdict = fenceRejection(req({ host: 'evil.example.com:3090' }), {
    knownHosts: [],
    hasCredential: () => { throw new Error('boom') },
  })
  assert.equal(verdict, 403)
})
