import { randomBytes } from 'node:crypto'

import { E2EEError, base64url } from './envelope.js'
import { consumeChallenge, createChallenge, verifyProof, SessionStore } from './session.js'
import { deriveSession } from './keys.js'

/**
 * 允许出现在信封外层路由白名单里的通道名。
 *
 * 只认这几个：未知 route 直接拒绝，不能按请求自动创建 SessionStore——否则伪造
 * 通道名就能把会话表撑大。AAD 也会绑定 route，换通道搬运的密文认证必然失败。
 */
export const E2EE_ROUTES = Object.freeze(['rpc', 'stream', 'ws', 'upload', 'download'])

const SESSION_TTL_MS = 24 * 60 * 60 * 1000

/**
 * 服务端会话管理（接线层，2026-12-12）。
 *
 * 责任边界：
 * - 挑战的一次性语义与消费规则在 `session.js`（钱六的模块），这里只负责编排；
 * - 序号状态按 `(sessionId, direction, outerRoute)` 各存一份：RPC 与 SSE 走不同
 *   TCP 连接，若共用一个最高序号，先到的 SSE 会把后到的 RPC 响应判成重放；
 * - 挑战表与会话表都设上限，定时清扫（定时器 unref，不阻止进程退出）。
 *
 * @param {object} [options]
 * @param {Map} [options.challengeStore] 挑战表，默认新建。
 * @param {Map} [options.sessions] 会话表，默认新建。
 * @param {(keyId: string) => (Uint8Array|string|null)} [options.resolveKey] 按 keyId 取根密钥；取不到返回 null。
 * @param {() => number} [options.now] 可注入时钟。
 * @param {number} [options.maxChallenges] 挑战表上限，超出先清扫再拒绝。
 * @param {number} [options.maxSessions] 会话表上限，超出淘汰最旧。
 * @param {number} [options.sweepIntervalMs] 定时清扫间隔；0 表示不启动定时器。
 */
export function createSessionManager({
  challengeStore = new Map(),
  sessions = new Map(),
  resolveKey = null,
  now = () => Date.now(),
  maxChallenges = 2048,
  maxSessions = 512,
  sweepIntervalMs = 60_000,
} = {}) {
  if (!(challengeStore instanceof Map)) throw new TypeError('challengeStore 必须是 Map')
  if (!(sessions instanceof Map)) throw new TypeError('sessions 必须是 Map')
  if (typeof now !== 'function') throw new TypeError('now 必须是函数')
  if (!Number.isInteger(maxChallenges) || maxChallenges <= 0) throw new TypeError('maxChallenges 必须是正整数')
  if (!Number.isInteger(maxSessions) || maxSessions <= 0) throw new TypeError('maxSessions 必须是正整数')

  /** `${sid}|${direction}|${route}` → SessionStore */
  const counters = new Map()
  /** ticket → { sessionId, target, expiresAt } */
  const streamTickets = new Map()
  const STREAM_TICKET_TTL_MS = 30_000
  let timer = null

  const pruneChallenges = () => {
    const stamp = now()
    for (const [key, record] of challengeStore) {
      if (!record || record.used || stamp >= record.expiresAt) challengeStore.delete(key)
    }
  }

  const pruneSessions = () => {
    const stamp = now()
    for (const [sid, record] of sessions) {
      if (!record || stamp - record.createdAt >= SESSION_TTL_MS) {
        sessions.delete(sid)
        for (const key of counters.keys()) {
          if (key.startsWith(`${sid}|`)) counters.delete(key)
        }
      }
    }
  }

  const prune = () => {
    pruneChallenges()
    pruneSessions()
  }

  if (sweepIntervalMs > 0) {
    timer = setInterval(prune, sweepIntervalMs)
    if (typeof timer.unref === 'function') timer.unref()
  }

  const counterFor = (sessionId, direction, route) => {
    const key = `${sessionId}|${direction}|${route}`
    let store = counters.get(key)
    if (!store) {
      store = new SessionStore()
      counters.set(key, store)
    }
    return store
  }

  return {
    /**
     * 发一枚一次性挑战。先清扫过期项，再按上限拒绝（而不是无限增长）。
     * @param {{ip: string, keyId: string}} identity
     * @returns {{challenge: string, expiresAt: number}}
     */
    issueChallenge({ ip, keyId } = {}) {
      pruneChallenges()
      if (challengeStore.size >= maxChallenges) {
        throw new E2EEError('busy', '挑战太多，请稍后再试')
      }
      return createChallenge(challengeStore, ip, keyId, now())
    },

    /**
     * 完成握手：取密钥 → 消费挑战 → 验证明文证明 → 建立会话。
     *
     * 顺序固定：**先消费再验证**。验证失败也不能让同一枚挑战被重试，
     * 否则失败尝试可以无限复用挑战。
     *
     * @param {object} input
     * @returns {{sessionId: string, keyId: string, keys: {kc2s: Buffer, ks2c: Buffer}}}
     */
    establish({ ip, keyId, host, challenge, sessionId, sessionSalt, clientNonce, proof }) {
      if (typeof keyId !== 'string' || !keyId) throw new E2EEError('format', '缺少 keyId')
      const rk = typeof resolveKey === 'function' ? resolveKey(keyId) : null
      if (!rk) throw new E2EEError('unknown-key', '这台设备没有对应的加密密钥')
      const consumed = consumeChallenge(challengeStore, challenge, { ip, keyId, now: now() })
      if (!consumed.ok) throw new E2EEError(`challenge-${consumed.reason}`, '挑战无效或已过期')
      const ok = verifyProof({ rk, challenge, keyId, sessionId, sessionSalt, clientNonce, host, proof })
      if (!ok) throw new E2EEError('bad-proof', '持钥证明不正确')
      // 会话统一用 base64url 字符串做键（线上形状），避免调用方传 Buffer 时
      // 后续按字符串查不到。
      const sid = typeof sessionId === 'string' ? sessionId : base64url(sessionId)
      if (sessions.has(sid)) throw new E2EEError('session-exists', '这个会话 ID 已经用过')
      const keys = deriveSession(rk, keyId, sessionId, sessionSalt)
      sessions.set(sid, { keyId, keys, createdAt: now() })
      while (sessions.size > maxSessions) {
        const oldest = sessions.keys().next().value
        sessions.delete(oldest)
        for (const key of counters.keys()) {
          if (key.startsWith(`${oldest}|`)) counters.delete(key)
        }
      }
      return { sessionId: sid, keyId, keys }
    },

    /**
     * 校验并记录一条信封的序号；认证必须已在调用前完成。
     * @param {{sessionId: string, direction: 'c2s'|'s2c', route: string, seq: number, ord: number, streamId?: string}} input
     * @returns {{ok: true}|{ok: false, reason: string}}
     */
    accept({ sessionId, direction, route, seq, ord, streamId = '' } = {}) {
      if (!sessions.has(sessionId)) return { ok: false, reason: 'unknown-session' }
      if (direction !== 'c2s' && direction !== 's2c') return { ok: false, reason: 'format' }
      if (!E2EE_ROUTES.includes(route)) return { ok: false, reason: 'unknown-route' }
      return counterFor(sessionId, direction, route).accept(seq, ord, streamId)
    },

    /** 取会话密钥；不存在返回 null。 */
    keysFor(sessionId) {
      return sessions.get(sessionId)?.keys ?? null
    },

    /**
     * 为一条 SSE 流发一次性票据：票据不透明，中继看不到被代理的路径。
     * @param {string} sessionId
     * @param {string} target 以 `/` 开头的内层路径
     * @returns {string} base64url 票据
     */
    issueStreamTicket(sessionId, target) {
      if (!sessions.has(sessionId)) throw new E2EEError('unknown-session', '会话不存在')
      if (typeof target !== 'string' || !target.startsWith('/')) throw new E2EEError('format', '路径不合法')
      const ticket = randomBytes(24).toString('base64url')
      streamTickets.set(ticket, { sessionId, target, expiresAt: now() + STREAM_TICKET_TTL_MS })
      return ticket
    },

    /**
     * 消费一次性流票据；过期、已用或会话对不上都拒绝。
     * @param {string} ticket
     * @param {string} sessionId
     * @returns {{target: string}}
     */
    consumeStreamTicket(ticket, sessionId) {
      const record = streamTickets.get(ticket)
      if (!record) throw new E2EEError('ticket-not-found', '票据无效或已用过')
      streamTickets.delete(ticket)
      if (now() >= record.expiresAt) throw new E2EEError('ticket-expired', '票据已过期')
      if (record.sessionId !== sessionId) throw new E2EEError('ticket-mismatch', '票据不属于这个会话')
      return { target: record.target }
    },

    /** 取会话绑定的 keyId；不存在返回 null。 */
    keyIdFor(sessionId) {
      return sessions.get(sessionId)?.keyId ?? null
    },

    /**
     * 为服务端出站消息分配下一个序号并登记（ord 固定 0，流式另走 stream 路由）。
     * @param {string} sessionId
     * @param {'c2s'|'s2c'} direction
     * @param {string} route
     * @returns {number} 已登记的新序号
     */
    nextSeq(sessionId, direction, route) {
      if (!sessions.has(sessionId)) throw new E2EEError('unknown-session', '会话不存在')
      if (!E2EE_ROUTES.includes(route)) throw new E2EEError('unknown-route', '未知通道')
      const store = counterFor(sessionId, direction, route)
      const seq = store.highestSeq + 1
      const verdict = store.accept(seq, 0)
      if (!verdict.ok) throw new E2EEError(verdict.reason, '出站序号冲突')
      return seq
    },

    /** 撤销或断开时调用。 */
    close(sessionId) {
      sessions.delete(sessionId)
      for (const key of counters.keys()) {
        if (key.startsWith(`${sessionId}|`)) counters.delete(key)
      }
    },

    prune,

    counts() {
      return { challenges: challengeStore.size, sessions: sessions.size, counters: counters.size }
    },

    stop() {
      if (timer) clearInterval(timer)
      timer = null
    },
  }
}
