import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../lib/page-e2ee-shim.js', import.meta.url), 'utf8')

class FakeXhr {
  open() {}
  send() {}
  setRequestHeader() {}
  abort() {}
}
class FakeEventSource {}

function makePage({ bridge = null } = {}) {
  const calls = []
  const window = {
    location: new URL('https://relay.example.com/mini/'),
    MiniE2ee: bridge,
    fetch: async (path) => ({ original: true, path }),
    XMLHttpRequest: FakeXhr,
    EventSource: FakeEventSource,
    Response,
    Request,
    MessageEvent,
    TextEncoder,
    Blob,
    URL,
    Map,
    Promise,
    setTimeout,
    clearTimeout,
    queueMicrotask,
  }
  window.window = window
  vm.createContext(window)
  return { window, calls }
}

function nativeBridge(window, { mode = 'encrypted', rpcReply } = {}) {
  const calls = []
  return {
    calls,
    status: () => JSON.stringify({ ok: true, mode }),
    rpc: (requestId, method, path, body) => {
      calls.push({ type: 'rpc', requestId, method, path, body })
      const reply = rpcReply ? rpcReply({ requestId, method, path, body }) : {
        ok: true, status: 200, contentType: 'application/json', body: JSON.stringify({ echoed: body ? JSON.parse(body) : null }),
      }
      queueMicrotask(() => window.MiniE2eeCallbacks.rpc(requestId, JSON.stringify(reply)))
    },
    openStream: (streamId, path) => {
      calls.push({ type: 'open', streamId, path })
      queueMicrotask(() => window.MiniE2eeCallbacks.stream(streamId, JSON.stringify({
        ok: true, event: { event: 'snapshot', data: '{"n":1}' },
      })))
    },
    closeStream: (streamId) => calls.push({ type: 'close', streamId }),
    cancel: (requestId) => calls.push({ type: 'cancel', requestId }),
  }
}

test('没有桥时 mode=off，原有网络函数完全不被替换', () => {
  const { window } = makePage()
  const originalFetch = window.fetch
  const originalXhr = window.XMLHttpRequest
  vm.runInContext(source, window)
  assert.equal(window.__miniE2eeMode, 'off')
  assert.equal(window.fetch, originalFetch)
  assert.equal(window.XMLHttpRequest, originalXhr)
  assert.equal(window.EventSource, FakeEventSource)
})

test('native 模式只改道 /mini/api，静态请求仍走原 fetch', async () => {
  const { window } = makePage()
  const bridge = nativeBridge(window)
  window.MiniE2ee = bridge
  vm.runInContext(source, window)
  assert.equal(window.__miniE2eeMode, 'native')
  const response = await window.fetch('/mini/api/version')
  assert.deepEqual(await response.json(), { echoed: null })
  assert.equal(bridge.calls[0].path, '/mini/api/version')
  const other = await window.fetch('/mini/art/work.webp')
  assert.equal(other.original, true)
})

test('XHR 复用同一 RPC 回调，能还原 JSON 与 DONE 状态', () => {
  const { window } = makePage()
  const bridge = nativeBridge(window)
  window.MiniE2ee = bridge
  vm.runInContext(source, window)
  const xhr = new window.XMLHttpRequest()
  xhr.open('POST', '/mini/api/state')
  xhr.responseType = 'json'
  xhr.send('{"a":1}')
  return new Promise((resolve, reject) => {
    xhr.onloadend = () => {
      try {
        assert.equal(xhr.readyState, 4)
        assert.equal(JSON.stringify(xhr.response), JSON.stringify({ echoed: { a: 1 } }))
        assert.equal(bridge.calls[0].body, '{"a":1}')
        resolve()
      } catch (error) {
        reject(error)
      }
    }
  })
})

test('SSE 每帧回调 message，close 只关闭当前流', () => {
  const { window } = makePage()
  const bridge = nativeBridge(window)
  window.MiniE2ee = bridge
  vm.runInContext(source, window)
  const stream = new window.EventSource('/mini/api/stream')
  return new Promise((resolve) => {
    stream.onmessage = (event) => {
      assert.equal(event.data, '{"n":1}')
      stream.close()
      assert.equal(stream.readyState, 2)
      assert.equal(bridge.calls.at(-1).type, 'close')
      resolve()
    }
  })
})

test('legacy 明确 mode=off，不把旧配对当成加密连接', () => {
  const { window } = makePage()
  const bridge = nativeBridge(window, { mode: 'legacy' })
  window.MiniE2ee = bridge
  const originalFetch = window.fetch
  vm.runInContext(source, window)
  assert.equal(window.__miniE2eeMode, 'off')
  assert.equal(window.fetch, originalFetch)
})

test('认证失败不会退回原始 fetch', async () => {
  const { window } = makePage()
  const bridge = nativeBridge(window, {
    rpcReply: () => ({ ok: false, error: { code: 'BAD_TAG', message: '认证失败' } }),
  })
  window.MiniE2ee = bridge
  vm.runInContext(source, window)
  await assert.rejects(window.fetch('/mini/api/state'), (error) => {
    assert.equal(error.code, 'BAD_TAG')
    return true
  })
})
