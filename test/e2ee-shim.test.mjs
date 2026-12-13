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
    FormData,
    ArrayBuffer,
    Uint8Array,
    btoa,
    atob,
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
    uploadChunk: (requestId, batchId, path, contentType, index, total, data) => {
      calls.push({ type: 'upload', requestId, batchId, path, contentType, index, total, data })
      const reply = index < total
        ? { ok: true, ack: index, received: index, total }
        : { ok: true, status: 200, body: JSON.stringify({ uploadId: 'upload-ok' }) }
      queueMicrotask(() => window.MiniE2eeCallbacks.rpc(requestId, JSON.stringify(reply)))
    },
    downloadChunk: (requestId, path, index) => {
      calls.push({ type: 'download', requestId, path, index })
      const text = index === 0 ? 'hello ' : 'world'
      const reply = {
        ok: true, status: 200, contentType: 'text/plain', total: 11, index,
        data: Buffer.from(text).toString('base64'), done: index === 1,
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

test('Blob 上传按 256 KiB 分包，最后返回上游 JSON', async () => {
  const { window } = makePage()
  const bridge = nativeBridge(window)
  window.MiniE2ee = bridge
  vm.runInContext(source, window)
  const bytes = new Uint8Array(256 * 1024 + 3)
  bytes.fill(7)
  const response = await window.fetch('/mini/api/upload?name=a.bin', {
    method: 'POST', body: new Blob([bytes], { type: 'application/x-test' }),
  })
  assert.deepEqual(await response.json(), { uploadId: 'upload-ok' })
  const packets = bridge.calls.filter((one) => one.type === 'upload')
  assert.equal(packets.length, 2)
  assert.equal(packets[0].index, 1)
  assert.equal(packets[0].total, 2)
  assert.equal(packets[0].contentType, 'application/x-test')
  assert.equal(Buffer.from(packets[0].data, 'base64').length, 256 * 1024)
  assert.equal(Buffer.from(packets[1].data, 'base64').length, 3)
})

test('FormData 单文件也走同一个分包上传', async () => {
  const { window } = makePage()
  const bridge = nativeBridge(window)
  window.MiniE2ee = bridge
  vm.runInContext(source, window)
  const form = new FormData()
  form.append('file', new Blob(['abc']), 'a.txt')
  const response = await window.fetch('/mini/api/upload?name=a.txt', { method: 'POST', body: form })
  assert.equal(response.ok, true)
  assert.equal(bridge.calls.filter((one) => one.type === 'upload').length, 1)
})

test('附件下载逐包取回并拼成原始 Response 字节', async () => {
  const { window } = makePage()
  const bridge = nativeBridge(window)
  window.MiniE2ee = bridge
  vm.runInContext(source, window)
  const response = await window.fetch('/mini/api/attachment?sessionId=s&id=a')
  assert.equal(await response.text(), 'hello world')
  assert.equal(response.headers.get('content-type'), 'text/plain')
  assert.deepEqual(bridge.calls.filter((one) => one.type === 'download').map((one) => one.index), [0, 1])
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

function FakeElement(tagName) {
  this.tagName = tagName
  this.attributes = {}
  this._innerHTML = ''
}
FakeElement.prototype.setAttribute = function (name, value) { this.attributes[name] = String(value) }
FakeElement.prototype.getAttribute = function (name) {
  return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null
}
Object.defineProperty(FakeElement.prototype, 'innerHTML', {
  configurable: true,
  get() { return this._innerHTML },
  set(value) { this._innerHTML = String(value) },
})
function FakeImage() {
  FakeElement.call(this, 'IMG')
  this._src = ''
  this.complete = false
  this.naturalWidth = 0
  this.naturalHeight = 0
  this.listeners = {}
  this.style = {
    values: {},
    set width(v) { this.values.width = v },
    set height(v) { this.values.height = v },
    set aspectRatio(v) { this.values.aspectRatio = v },
    set minHeight(v) { this.values.minHeight = v },
    removeProperty(name) { delete this.values[name.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] },
  }
  this.addEventListener = (name, fn) => { (this.listeners[name] || (this.listeners[name] = [])).push(fn) }
  this.removeEventListener = () => {}
}
FakeImage.prototype = Object.create(FakeElement.prototype)
FakeImage.prototype.constructor = FakeImage
Object.defineProperty(FakeImage.prototype, 'src', {
  configurable: true,
  get() { return this._src },
  set(value) { this._src = String(value); this.attributes.src = String(value) },
})

function installFakeDom(window) {
  window.HTMLImageElement = FakeImage
  window.Element = FakeElement
  window.document = {
    readyState: 'complete',
    documentElement: new FakeElement('html'),
    querySelectorAll: () => [],
    addEventListener: () => {},
  }
  window.MutationObserver = class { observe() {} }
  window.addEventListener = () => {}
  let serial = 0
  window.URL.createObjectURL = () => `blob:test-${++serial}`
  window.URL.revokeObjectURL = () => {}
  window.Image = class {
    async decode() { this.naturalWidth = 320; this.naturalHeight = 200 }
  }
}

async function waitFor(check) {
  for (let index = 0; index < 40; index++) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail('等待条件超时')
}

test('img.src 附件只换成 blob URL，innerHTML 也先改写再解析', async () => {
  const { window } = makePage()
  installFakeDom(window)
  const bridge = nativeBridge(window)
  window.MiniE2ee = bridge
  vm.runInContext(source, window)
  const img = new FakeImage()
  img.src = '/mini/api/attachment?sessionId=s&id=img'
  await waitFor(() => img.__miniE2eeState === 'done')
  assert.match(img.src, /^blob:test-/)
  assert.equal(img.getAttribute('data-mini-e2ee-original'), '/mini/api/attachment?sessionId=s&id=img')
  assert.equal(bridge.calls.filter((one) => one.type === 'download').length, 2)
  assert.equal(img.style.values.aspectRatio, '320/200', '按路径缓存的真实宽高交给页面')
  img.complete = true
  img.naturalWidth = 320
  img.listeners.load.forEach((fn) => fn())
  assert.equal(img.style.values.minHeight, undefined, '真图到位后释放占位高度')
  const body = new FakeElement('div')
  body.innerHTML = '<img src="/mini/api/attachment?id=next">'
  assert.match(body.innerHTML, /data-mini-e2ee-original=/)
  assert.doesNotMatch(body.innerHTML, /src="\/mini\/api\/attachment/)
})

test('附件失败保留占位图，重复写同一 src 不形成重试循环', async () => {
  const { window } = makePage()
  installFakeDom(window)
  const bridge = nativeBridge(window)
  bridge.downloadChunk = (requestId) => {
    queueMicrotask(() => window.MiniE2eeCallbacks.rpc(requestId, JSON.stringify({
      ok: false, error: { code: 'BAD_TAG', message: '认证失败' },
    })))
  }
  window.MiniE2ee = bridge
  vm.runInContext(source, window)
  const img = new FakeImage()
  img.src = '/mini/api/attachment?id=bad'
  await waitFor(() => img.__miniE2eeState === 'error')
  assert.match(img.src, /^data:image\/gif/)
  img.src = '/mini/api/attachment?id=bad'
  assert.equal(img.__miniE2eeState, 'error')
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
