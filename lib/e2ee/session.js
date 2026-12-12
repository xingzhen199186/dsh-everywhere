import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { asBytes, base64url, E2EEError } from './envelope.js'

const CHALLENGE_TTL_MS = 60_000
const MAX_GAP = 65_536

/**
 * 生成一次性 challenge 并存入调用方提供的 Map；有效期固定为 60 秒。
 *
 * @param {Map<string,{ip:string,keyId:string,expiresAt:number,used:boolean}>} store 内存挑战表。
 * @param {string} ip 请求来源 IP 的文字形式，仅用于绑定本次挑战。
 * @param {string} keyId 本次配对对应的公开 keyId。
 * @returns {{challenge:string,expiresAt:number}} base64url 挑战值与毫秒时间戳。
 * @throws {E2EEError} code=format：store、IP 或 keyId 形状错误。
 */
export function createChallenge(store, ip, keyId, now = Date.now()) {
  if (!(store instanceof Map)) throw new E2EEError('format', 'challenge store 必须是 Map')
  if (typeof ip !== 'string' || !ip || typeof keyId !== 'string' || !keyId) {
    throw new E2EEError('format', 'ip 与 keyId 不能为空')
  }
  let challenge
  do { challenge = randomBytes(32).toString('base64url') } while (store.has(challenge))
  const expiresAt = now + CHALLENGE_TTL_MS
  store.set(challenge, { ip, keyId, expiresAt, used: false })
  return { challenge, expiresAt }
}

/**
 * 校验并消费 challenge；只有成功时才会把记录标为已使用。
 *
 * @param {Map<string,{ip:string,keyId:string,expiresAt:number,used:boolean}>} store 内存挑战表。
 * @param {string} challenge 待消费的挑战值。
 * @param {{ip:string,keyId:string,now?:number}} identity 来源、keyId 与可选当前毫秒时间。
 * @returns {{ok:boolean,reason?:string}} 成功或 not-found / expired / replayed / mismatch。
 * @throws {E2EEError} code=format：参数形状错误。
 */
export function consumeChallenge(store, challenge, { ip, keyId, now = Date.now() } = {}) {
  if (!(store instanceof Map) || typeof challenge !== 'string' || !challenge) throw new E2EEError('format', '挑战参数不完整')
  const record = store.get(challenge)
  if (!record) return { ok: false, reason: 'not-found' }
  if (record.used) return { ok: false, reason: 'replayed' }
  if (!Number.isFinite(now) || now >= record.expiresAt) {
    store.delete(challenge)
    return { ok: false, reason: 'expired' }
  }
  if (record.ip !== ip || record.keyId !== keyId) return { ok: false, reason: 'mismatch' }
  record.used = true
  return { ok: true }
}

/**
 * 验证一次性挑战对应的 HMAC-SHA256 持钥证明，不执行 challenge 消费。
 *
 * @param {object} args 证明参数。
 * @param {Uint8Array|string} args.rk 32 字节根密钥。
 * @param {string} args.challenge 服务器给出的一次性挑战。
 * @param {string} args.keyId 公开 keyId。
 * @param {Uint8Array|string} args.sessionId 16 字节会话 ID。
 * @param {Uint8Array|string} args.sessionSalt 16 字节会话盐。
 * @param {Uint8Array|string} args.clientNonce 16 字节客户端随机数。
 * @param {string} args.host 当前请求的 Host；比较前转小写并去首尾空白。
 * @param {Uint8Array|string} args.proof 32 字节 HMAC。
 * @returns {boolean} 证明匹配为 true，Host、proof 或内容不匹配为 false。
 * @throws {E2EEError} code=format：除 proof 外的参数形状错误。
 */
export function verifyProof({ rk, challenge, keyId, sessionId, sessionSalt, clientNonce, host, proof }) {
  const root = asBytes(rk, 'rk', 32)
  if (typeof challenge !== 'string' || !challenge || typeof keyId !== 'string' || !keyId) {
    throw new E2EEError('format', 'challenge 与 keyId 不能为空')
  }
  const sid = asBytes(sessionId, 'sessionId', 16)
  const salt = asBytes(sessionSalt, 'sessionSalt', 16)
  const nonce = asBytes(clientNonce, 'clientNonce', 16)
  if (typeof host !== 'string' || !host.trim()) throw new E2EEError('format', 'host 不能为空')
  const message = Buffer.from(JSON.stringify([
    'dsh-e2ee-session-v1', challenge, keyId, base64url(sid), base64url(salt), base64url(nonce), host.trim().toLowerCase(),
  ]))
  const expected = createHmac('sha256', root).update(message).digest()
  let actual
  try { actual = asBytes(proof, 'proof', 32) } catch { return false }
  return timingSafeEqual(expected, actual)
}

/** 单个会话、单个方向、单个通道的序号与按流拆分的 ord 接收状态。 */
export class SessionStore {
  constructor() {
    this.highestSeq = 0
    this.lastOrd = 0
    this.lastOrdByStream = new Map()
    this.seenSeq = new Set()
    this.closed = false
  }

  /**
   * 校验并接收一组序号。允许最多 65536 的崩溃空洞，也允许并发响应/请求乱序到达。
   * 窗口内第一次见到的旧号收下，第二次才判重放；SSE/WS 的 ord 在每条流内严格连续。
   *
   * @param {number} seq 从 1 递增分配的会话序号；网络到达顺序可以不递增。
   * @param {number} ord 流内序号；普通消息为 0，流消息从 1 开始且每次加 1。
   * @param {string} [streamId] 流连接标识；不传则沿用单流模式。
   * @returns {{ok:true}|{ok:false,reason:string}} 接收结果；失败原因包括 format、replayed、gap-too-large、out-of-order、closed。
   */
  accept(seq, ord, streamId = '') {
    if (this.closed) return { ok: false, reason: 'closed' }
    if (!Number.isSafeInteger(seq) || seq < 1 || !Number.isSafeInteger(ord) || ord < 0) {
      return { ok: false, reason: 'format' }
    }
    if (seq <= this.highestSeq && (seq <= this.highestSeq - MAX_GAP || this.seenSeq.has(seq))) {
      return { ok: false, reason: 'replayed' }
    }
    if (seq > this.highestSeq + MAX_GAP) {
      this.closed = true
      return { ok: false, reason: 'gap-too-large' }
    }
    const previousOrd = streamId ? (this.lastOrdByStream.get(streamId) ?? 0) : this.lastOrd
    if (ord > 0 && ord !== previousOrd + 1) {
      this.closed = true
      return { ok: false, reason: 'out-of-order' }
    }
    if (seq > this.highestSeq) this.highestSeq = seq
    this.seenSeq.add(seq)
    if (ord > 0) {
      if (streamId) this.lastOrdByStream.set(streamId, ord)
      else this.lastOrd = ord
    }
    const floor = this.highestSeq - MAX_GAP
    if (floor > 0) for (const seen of this.seenSeq) if (seen <= floor) this.seenSeq.delete(seen)
    return { ok: true }
  }
}
