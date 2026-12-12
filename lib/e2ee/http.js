import { E2EEError, open, seal } from './envelope.js'
import { buildAad } from './keys.js'

/**
 * E2EE 的 HTTP 入口（接线层，2026-12-12）。
 *
 * 三条路由：
 * - `POST /mini/e2e/v1/challenge`：发一次性挑战；
 * - `POST /mini/e2e/v1/session`：验明持钥身份，建立会话；
 * - `POST /mini/e2e/v1/rpc`：一条加密业务请求。
 *
 * RPC 不做业务分派：把信封内的 `{ method, path, body }` 原样转给本机回环上的
 * 同一台服务（带上服务自己的令牌），再把响应套信封返回。**这样现有的全部接口
 * 不需要为加密改一遍**，也不会出现“加密入口偷偷少鉴权”的第二套实现。
 *
 * 边界：只允许 `GET/POST`，路径必须以 `/mini/api/` 开头且不含 `..`；只代理
 * JSON 响应，流式与二进制留给后续的 stream/transfer 路由。
 */

const MAX_BODY = 1.5 * 1024 * 1024

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new E2EEError('too-large', '请求体太大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function json(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(body)
}

/**
 * 在自建服务里挂三条 E2EE 路由。
 *
 * @param {object} options
 * @param {string} options.token 服务自己的入场令牌，供回环代理内部鉴权。
 * @param {ReturnType<import('./session-manager.js').createSessionManager>} options.manager 会话管理。
 * @param {(ip:string,keyId:string)=>boolean} [options.enabled] 是否启用（默认启用）；返回 false 时一律 404。
 * @param {(path:string)=>boolean} [options.allowPath] 代理路径白名单，默认 `/mini/api/` 前缀。
 * @param {() => string} options.baseUrl 回环基地址（`http://127.0.0.1:<port>`）。
 */
export function createE2eeHttp({ token, manager, baseUrl, allowPath = (path) => path.startsWith('/mini/api/'), log = () => {} }) {
  if (!token) throw new Error('e2ee 需要服务自己的令牌做回环代理')
  if (!manager) throw new Error('e2ee 需要 session manager')
  if (typeof baseUrl !== 'function') throw new Error('e2ee 需要 baseUrl 函数')

  const clientIp = (req) => {
    const forwarded = req.headers['x-forwarded-for']
    if (typeof forwarded === 'string' && forwarded) return forwarded.split(',')[0].trim()
    return req.socket?.remoteAddress ?? ''
  }

  /**
   * 二进制包的临时状态（2026-12-12）。
   *
   * 上传按 `会话|客户端给的 id` 攒分片，收齐了才转给回环；下载按 `会话|路径` 缓存一份
   * 完整字节，客户端按包序号来取。两样都有寿命：会话断了、或者超过 10 分钟没人取，
   * 就一起烂掉——不靠客户端记得来清理。
   */
  const uploads = new Map()
  const downloads = new Map()
  const BLOB_TTL_MS = 10 * 60 * 1000
  const BLOB_CHUNK = 256 * 1024
  const BLOB_MAX_TOTAL = 24 * 1024 * 1024

  function pruneBlobs() {
    const now = Date.now()
    for (const [key, one] of uploads) if (now - one.at > BLOB_TTL_MS) uploads.delete(key)
    for (const [key, one] of downloads) if (now - one.at > BLOB_TTL_MS) downloads.delete(key)
  }

  async function uploadBlob({ sid, target, inner, reply }) {
    const id = typeof inner.id === 'string' ? inner.id : ''
    if (!id) throw new E2EEError('format', '上传缺少 id')
    const index = Number(inner.index)
    const total = Number(inner.total)
    if (!Number.isSafeInteger(index) || index < 1 || !Number.isSafeInteger(total) || total < index || total > 8192) {
      throw new E2EEError('format', '分片序号不对')
    }
    const raw = Buffer.from(String(inner.data ?? ''), 'base64')
    if (raw.length > BLOB_CHUNK) throw new E2EEError('too-large', '单个分片太大')

    const key = `${sid}|${id}`
    let state = uploads.get(key)
    if (!state) {
      state = {
        chunks: new Array(total),
        received: 0,
        size: 0,
        contentType: typeof inner.contentType === 'string' && inner.contentType ? inner.contentType : 'application/octet-stream',
        at: Date.now(),
      }
      uploads.set(key, state)
    }
    if (state.chunks.length !== total) throw new E2EEError('format', '同一次上传的分片总数前后不一致')
    if (!state.chunks[index - 1]) {
      state.chunks[index - 1] = raw
      state.size += raw.length
      state.received += 1
      state.at = Date.now()
      if (state.size > BLOB_MAX_TOTAL) {
        uploads.delete(key)
        throw new E2EEError('too-large', '文件太大')
      }
    }
    if (state.received < total) return reply({ ok: true, ack: index, received: state.received, total })

    uploads.delete(key)
    const body = Buffer.concat(state.chunks)
    const url = new URL(target, baseUrl())
    url.searchParams.set('token', token)
    const upstream = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': state.contentType },
      body,
    })
    const text = await upstream.text()
    return reply({ ok: true, status: upstream.status, body: text })
  }

  async function downloadBlob({ sid, target, inner, reply }) {
    const index = Number(inner.index)
    if (!Number.isSafeInteger(index) || index < 0) throw new E2EEError('format', '分片序号不对')
    const key = `${sid}|${target}`
    let state = downloads.get(key)
    if (!state) {
      const url = new URL(target, baseUrl())
      url.searchParams.set('token', token)
      const upstream = await fetch(url)
      const buffer = Buffer.from(await upstream.arrayBuffer())
      if (buffer.length > BLOB_MAX_TOTAL) throw new E2EEError('too-large', '文件太大，这个版本还传不了')
      state = {
        status: upstream.status,
        contentType: upstream.headers.get('content-type') ?? 'application/octet-stream',
        buffer,
        at: Date.now(),
      }
      downloads.set(key, state)
    }
    state.at = Date.now()
    const start = index * BLOB_CHUNK
    const slice = state.buffer.subarray(start, Math.min(start + BLOB_CHUNK, state.buffer.length))
    return reply({
      ok: true,
      status: state.status,
      contentType: state.contentType,
      total: state.buffer.length,
      index,
      data: slice.toString('base64'),
      done: start + slice.length >= state.buffer.length,
    })
  }

  return {
    /**
     * 处理 `/mini/e2e/*`；返回 false 表示不是这条前缀。
     * @param {import('node:http').IncomingMessage} req
     * @param {import('node:http').ServerResponse} res
     * @param {URL} url
     */
    async handle(req, res, url) {
      const path = url.pathname
      if (!path.startsWith('/mini/e2e/')) return false

      if (req.method === 'POST' && path === '/mini/e2e/v1/challenge') {
        let input
        try { input = JSON.parse(await readBody(req)) } catch { return json(res, 400, { ok: false, code: 'bad-json' }), true }
        if (typeof input?.keyId !== 'string' || !input.keyId) {
          return json(res, 400, { ok: false, code: 'format' }), true
        }
        try {
          const issued = manager.issueChallenge({ ip: clientIp(req), keyId: input.keyId })
          return json(res, 200, { ok: true, challenge: issued.challenge, expiresAt: issued.expiresAt }), true
        } catch (error) {
          const code = error instanceof E2EEError ? error.code : 'error'
          return json(res, code === 'busy' ? 429 : 400, { ok: false, code }), true
        }
      }

      if (req.method === 'POST' && path === '/mini/e2e/v1/session') {
        let input
        try { input = JSON.parse(await readBody(req)) } catch { return json(res, 400, { ok: false, code: 'bad-json' }), true }
        try {
          const session = manager.establish({
            ip: clientIp(req),
            keyId: input.keyId,
            host: req.headers.host ?? '',
            challenge: input.challenge,
            sessionId: input.sessionId,
            sessionSalt: input.sessionSalt,
            clientNonce: input.clientNonce,
            proof: input.proof,
          })
          return json(res, 200, { ok: true, sessionId: session.sessionId, keyId: session.keyId }), true
        } catch (error) {
          const code = error instanceof E2EEError ? error.code : 'error'
          return json(res, statusOf(code), { ok: false, code }), true
        }
      }

      // 二进制进出（附件、上传）：一条一包，包内是 base64。
      // 为什么不分块成"一条连接传到底"：客户端是 WebView 里的桥，长连接中途断掉
      // 没法续传；一包一次请求，断了只重发这一包。
      if (req.method === 'POST' && path === '/mini/e2e/v1/blob') {
        let envelope
        try { envelope = JSON.parse(await readBody(req)) } catch { return json(res, 400, { ok: false, code: 'bad-json' }), true }
        try {
          const reply = await this.blob(envelope)
          return json(res, 200, reply), true
        } catch (error) {
          const code = error instanceof E2EEError ? error.code : 'error'
          log(`[e2ee] blob 失败：${code}`)
          return json(res, statusOf(code), { ok: false, code }), true
        }
      }

      // 打开一条加密 SSE：先发一次性票据（票据不透明，中继看不到被代理的路径），
      // 再用 GET 连上来。业务路径只出现在加密信封里。
      if (req.method === 'POST' && path === '/mini/e2e/v1/stream/open') {
        let envelope
        try { envelope = JSON.parse(await readBody(req)) } catch { return json(res, 400, { ok: false, code: 'bad-json' }), true }
        try {
          const reply = await this.openStream(envelope)
          return json(res, 200, reply), true
        } catch (error) {
          const code = error instanceof E2EEError ? error.code : 'error'
          return json(res, statusOf(code), { ok: false, code }), true
        }
      }

      if (req.method === 'GET' && path === '/mini/e2e/v1/stream') {
        try {
          await this.stream(req, res, url)
        } catch (error) {
          const code = error instanceof E2EEError ? error.code : 'error'
          log(`[e2ee] stream 失败：${code}`)
          json(res, statusOf(code), { ok: false, code })
        }
        return true
      }

      if (req.method === 'POST' && path === '/mini/e2e/v1/rpc') {
        let envelope
        try { envelope = JSON.parse(await readBody(req)) } catch { return json(res, 400, { ok: false, code: 'bad-json' }), true }
        try {
          const reply = await this.rpc(envelope, req)
          return json(res, 200, reply), true
        } catch (error) {
          const code = error instanceof E2EEError ? error.code : 'error'
          log(`[e2ee] rpc 失败：${code}`)
          return json(res, statusOf(code), { ok: false, code }), true
        }
      }

      json(res, 404, { ok: false, code: 'not-found' })
      return true
    },

    /**
     * 二进制包：**一次请求一个包**（2026-12-12）。
     *
     * 为什么不把一整个文件塞进一条加密连接：客户端是 WebView 里的原生桥，长连接
     * 中途断掉没法接着传；一包一次请求，断了只重发这一包。代价是每包一个信封头。
     *
     * 内层明文（c2s）：
     *   上传一包 `{ id, path, contentType, index, total, data }`
     *   下载一包 `{ path, index }`
     * 外层 `t` 就是通道名（`upload` / `download`），也进 AAD——拿上传的信封去发下载的包，
     * 认证直接不过。
     */
    async blob(envelope) {
      const { v, t, kid, sid, d, seq, ord, n, data } = envelope ?? {}
      if (v !== 1 || typeof kid !== 'string' || typeof sid !== 'string' || d !== 'c2s') {
        throw new E2EEError('format', '信封头不完整')
      }
      if (t !== 'upload' && t !== 'download') throw new E2EEError('format', '这条通道只收 upload / download')
      const route = t
      const keys = manager.keysFor(sid)
      if (!keys) throw new E2EEError('unknown-session', '会话不存在或已过期')
      if (manager.keyIdFor(sid) !== kid) throw new E2EEError('bad-key-id', '信封里的 keyId 与这个会话不符')

      const plaintext = open({ key: keys.kc2s, aad: buildAad({ v, t: route, kid, sid, d, seq, ord, route }), n, data })
      const verdict = manager.accept({ sessionId: sid, direction: 'c2s', route, seq, ord })
      if (!verdict.ok) throw new E2EEError(verdict.reason, '序号不合法')

      let inner
      try { inner = JSON.parse(plaintext.toString('utf8')) } catch { throw new E2EEError('format', '包内容不是 JSON') }
      const target = inner?.path
      if (typeof target !== 'string' || !target.startsWith('/') || target.includes('..') || !allowPath(target)) {
        throw new E2EEError('format', '路径不在允许范围内')
      }

      const reply = (payload) => {
        const outSeq = manager.nextSeq(sid, 's2c', route)
        const outAad = buildAad({ v: 1, t: route, kid, sid, d: 's2c', seq: outSeq, ord: 0, route })
        const sealed = seal({ key: keys.ks2c, aad: outAad, plaintext: Buffer.from(JSON.stringify(payload), 'utf8') })
        return { v: 1, t: route, kid, sid, d: 's2c', seq: outSeq, ord: 0, n: sealed.n, data: sealed.data }
      }

      pruneBlobs()
      return route === 'upload'
        ? await uploadBlob({ sid, target, inner, reply })
        : await downloadBlob({ sid, target, inner, reply })
    },

    /**
     * 校验一条 `stream/open` 信封并签发一次性票据。
     * @param {object} envelope 客户端信封，内层 `{ path }` 指向要订阅的流
     */
    async openStream(envelope) {
      const { v, t, kid, sid, d, seq, ord, n, data } = envelope ?? {}
      if (v !== 1 || t !== 'stream' || d !== 'c2s' || typeof kid !== 'string' || typeof sid !== 'string') {
        throw new E2EEError('format', '信封头不完整')
      }
      const keys = manager.keysFor(sid)
      if (!keys) throw new E2EEError('unknown-session', '会话不存在或已过期')
      if (manager.keyIdFor(sid) !== kid) throw new E2EEError('bad-key-id', '信封里的 keyId 与这个会话不符')
      const aad = buildAad({ v, t, kid, sid, d, seq, ord, route: 'stream' })
      const inner = JSON.parse(open({ key: keys.kc2s, aad, n, data }).toString('utf8'))
      const verdict = manager.accept({ sessionId: sid, direction: 'c2s', route: 'stream', seq, ord })
      if (!verdict.ok) throw new E2EEError(verdict.reason, '序号不合法')
      const target = inner?.path
      if (typeof target !== 'string' || !target.startsWith('/') || target.includes('..') || !allowPath(target)) {
        throw new E2EEError('format', '路径不在允许范围内')
      }
      const ticket = manager.issueStreamTicket(sid, target)
      return { ok: true, ticket }
    },

    /**
     * 消费票据、代理上游 SSE，并把每个事件单独套信封发回。
     * @param {import('node:http').IncomingMessage} req
     * @param {import('node:http').ServerResponse} res
     * @param {URL} url
     */
    async stream(req, res, url) {
      const sid = url.searchParams.get('sid') ?? ''
      const ticket = url.searchParams.get('ticket') ?? ''
      const keys = manager.keysFor(sid)
      if (!keys) throw new E2EEError('unknown-session', '会话不存在或已过期')
      const kid = manager.keyIdFor(sid)
      const { target } = manager.consumeStreamTicket(ticket, sid)

      const upstreamUrl = new URL(target, baseUrl())
      upstreamUrl.searchParams.set('token', token)
      const upstream = await fetch(upstreamUrl, { headers: { accept: 'text/event-stream' } })
      if (!upstream.ok || !upstream.body) throw new E2EEError('upstream', '上游流没接上')

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      res.write(': e2ee connected\n\n')

      let ord = 0
      let buffer = ''
      const decoder = new TextDecoder()
      try {
        for await (const chunk of upstream.body) {
          buffer += decoder.decode(chunk, { stream: true })
          let cut = buffer.indexOf('\n\n')
          while (cut >= 0) {
            const block = buffer.slice(0, cut)
            buffer = buffer.slice(cut + 2)
            cut = buffer.indexOf('\n\n')
            const fields = {}
            for (const line of block.split('\n')) {
              if (!line || line.startsWith(':')) continue
              const colon = line.indexOf(':')
              const name = colon < 0 ? line : line.slice(0, colon)
              const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
              fields[name] = fields[name] ? `${fields[name]}\n${value}` : value
            }
            if (!Object.keys(fields).length) continue
            ord += 1
            const seq = manager.nextSeq(sid, 's2c', 'stream')
            const aad = buildAad({ v: 1, t: 'stream', kid, sid, d: 's2c', seq, ord, route: 'stream' })
            const sealed = seal({ key: keys.ks2c, aad, plaintext: JSON.stringify(fields) })
            res.write(`data: ${JSON.stringify({ v: 1, t: 'stream', kid, sid, d: 's2c', seq, ord, n: sealed.n, data: sealed.data })}\n\n`)
          }
        }
      } finally {
        res.end()
      }
    },

    /**
     * 处理一条加密 RPC：认证 → 序号 → 回环转发 → 加密返回。
     * @param {object} envelope 客户端信封
     * @param {import('node:http').IncomingMessage} req
     */
    async rpc(envelope, req) {
      const { v, t, kid, sid, d, seq, ord, n, data } = envelope ?? {}
      if (v !== 1 || t !== 'rpc' || d !== 'c2s' || typeof kid !== 'string' || typeof sid !== 'string') {
        throw new E2EEError('format', '信封头不完整')
      }
      const keys = manager.keysFor(sid)
      if (!keys) throw new E2EEError('unknown-session', '会话不存在或已过期')
      if (manager.keyIdFor(sid) !== kid) throw new E2EEError('bad-key-id', '信封里的 keyId 与这个会话不符')
      const aad = buildAad({ v, t, kid, sid, d, seq, ord, route: 'rpc' })
      const plaintext = open({ key: keys.kc2s, aad, n, data })
      const verdict = manager.accept({ sessionId: sid, direction: 'c2s', route: 'rpc', seq, ord })
      if (!verdict.ok) throw new E2EEError(verdict.reason, '序号不合法')

      let inner
      try { inner = JSON.parse(plaintext.toString('utf8')) } catch { throw new E2EEError('format', '业务请求不是 JSON') }
      const method = inner?.method
      const target = inner?.path
      if (method !== 'GET' && method !== 'POST') throw new E2EEError('format', '只代理 GET/POST')
      if (typeof target !== 'string' || !target.startsWith('/') || target.includes('..') || !allowPath(target)) {
        throw new E2EEError('format', '路径不在允许范围内')
      }

      const url = new URL(target, baseUrl())
      url.searchParams.set('token', token)
      const upstream = await fetch(url, {
        method,
        headers: method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
        body: method === 'POST' ? JSON.stringify(inner.body ?? {}) : undefined,
      })
      const text = await upstream.text()
      if (!/application\/json/i.test(upstream.headers.get('content-type') ?? '')) {
        throw new E2EEError('unsupported', '这条接口不是 JSON，暂不支持加密代理')
      }

      const out = Buffer.from(JSON.stringify({ status: upstream.status, body: text }), 'utf8')
      const outSeq = manager.nextSeq(sid, 's2c', 'rpc')
      const outAad = buildAad({ v: 1, t, kid, sid, d: 's2c', seq: outSeq, ord: 0, route: 'rpc' })
      const sealed = seal({ key: keys.ks2c, aad: outAad, plaintext: out })
      return { v: 1, t, kid, sid, d: 's2c', seq: outSeq, ord: 0, n: sealed.n, data: sealed.data }
    },
  }
}

function statusOf(code) {
  if (code === 'challenge-expired' || code === 'challenge-not-found' || code === 'challenge-replayed') return 400
  if (code === 'unknown-key' || code === 'bad-proof') return 403
  if (code === 'busy') return 429
  if (code === 'too-large') return 413
  if (code === 'unknown-session' || code === 'replayed' || code === 'closed') return 401
  return 400
}

