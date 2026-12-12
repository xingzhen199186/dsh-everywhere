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
  if (code === 'unknown-session' || code === 'replayed' || code === 'closed') return 401
  return 400
}

