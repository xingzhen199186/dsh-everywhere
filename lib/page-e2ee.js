/* E2EE 浏览器/WebCrypto 纯函数：不访问 DOM，不依赖 Node Buffer。 */

/** 浏览器侧结构化 E2EE 错误，错误码与 Node 实现一致。 */
export class E2EEError extends Error {
  /**
   * @param {string} code 机器可读错误码，例如 format / bad-tag。
   * @param {string} message 不含秘密的错误说明。
   */
  constructor(code, message) {
    super(message)
    this.name = 'E2EEError'
    this.code = code
  }
}

const encoder = new TextEncoder()
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const MAX_GAP = 65_536

function cryptoApi() {
  if (!globalThis.crypto || !globalThis.crypto.subtle) throw new E2EEError('unsupported', '当前环境没有 WebCrypto')
  return globalThis.crypto
}

function base64url(value) {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function bytes(value, name = 'value', expectedLength) {
  let out
  if (typeof value === 'string') {
    if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) throw new E2EEError('format', `${name} 不是有效的 base64url`)
    let binary
    try { binary = atob(value.replace(/-/g, '+').replace(/_/g, '/')) } catch { throw new E2EEError('format', `${name} 不是有效的 base64url`) }
    out = Uint8Array.from(binary, (char) => char.charCodeAt(0))
    if (base64url(out) !== value) throw new E2EEError('format', `${name} 不是 canonical base64url`)
  } else if (value instanceof Uint8Array) {
    out = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  } else {
    throw new E2EEError('format', `${name} 必须是字节或 base64url`)
  }
  if (expectedLength !== undefined && out.length !== expectedLength) throw new E2EEError('format', `${name} 必须是 ${expectedLength} 字节`)
  return out
}

function bodyBytes(value) {
  return typeof value === 'string' ? encoder.encode(value) : bytes(value, 'plaintext')
}

function equalBytes(left, right) {
  if (left.length !== right.length) return false
  let difference = 0
  for (let index = 0; index < left.length; index++) difference |= left[index] ^ right[index]
  return difference === 0
}

async function digest(value) {
  return new Uint8Array(await cryptoApi().subtle.digest('SHA-256', value))
}

async function hkdf(ikm, salt, info, length = 32) {
  const key = await cryptoApi().subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits'])
  const material = await cryptoApi().subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8)
  return new Uint8Array(material)
}

async function hmac(key, message) {
  const imported = await cryptoApi().subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return new Uint8Array(await cryptoApi().subtle.sign('HMAC', imported, message))
}

async function aesKey(raw) {
  return cryptoApi().subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

function aadFields(fields) {
  if (!fields || typeof fields !== 'object') throw new E2EEError('format', 'AAD 字段缺失')
  const { v, t, kid, sid, d, seq, ord, route } = fields
  if (!Number.isSafeInteger(v) || v < 1) throw new E2EEError('format', 'v 必须是正整数')
  for (const [name, value] of Object.entries({ t, kid, sid, d, route })) {
    if (typeof value !== 'string' || !value) throw new E2EEError('format', `${name} 不能为空`)
  }
  if (!Number.isSafeInteger(seq) || seq < 1) throw new E2EEError('format', 'seq 必须是正整数')
  if (!Number.isSafeInteger(ord) || ord < 0) throw new E2EEError('format', 'ord 必须是非负整数')
  return ['DSH-E2EE-v1', v, t, kid, sid, d, seq, ord, route]
}

/**
 * 使用 WebCrypto 生成 32 字节根密钥及公开 keyId。
 *
 * @returns {Promise<{rk:Uint8Array,keyId:string}>} 与 Node deriveRootKey 对应的字节和 ID。
 */
export async function deriveRootKey() {
  const rk = cryptoApi().getRandomValues(new Uint8Array(32))
  const digestValue = await digest(new Uint8Array([...encoder.encode('dsh-e2ee-keyid-v1'), ...rk]))
  return { rk, keyId: base64url(digestValue.subarray(0, 16)) }
}

/**
 * 使用 WebCrypto 派生与 Node 完全一致的双向会话密钥。
 *
 * @param {Uint8Array|string} rk 32 字节根密钥。
 * @param {string} keyId 公开 keyId。
 * @param {Uint8Array|string} sessionId 16 字节会话 ID。
 * @param {Uint8Array|string} sessionSalt 16 字节会话盐。
 * @returns {Promise<{kc2s:Uint8Array,ks2c:Uint8Array}>} 双向 32 字节密钥。
 * @throws {E2EEError} code=format：参数形状错误。
 */
export async function deriveSession(rk, keyId, sessionId, sessionSalt) {
  const root = bytes(rk, 'rk', 32)
  if (typeof keyId !== 'string' || !keyId) throw new E2EEError('format', 'keyId 不能为空')
  const sid = bytes(sessionId, 'sessionId', 16)
  const salt = bytes(sessionSalt, 'sessionSalt', 16)
  const info = encoder.encode(JSON.stringify(['dsh-e2ee-v1', keyId, base64url(sid)]))
  const material = await hkdf(root, salt, info)
  return {
    kc2s: await hkdf(material, new Uint8Array(), encoder.encode('client-to-server')),
    ks2c: await hkdf(material, new Uint8Array(), encoder.encode('server-to-client')),
  }
}

/**
 * 使用与 Node 相同的有序 JSON 规则重建 AAD。
 *
 * @param {{v:number,t:string,kid:string,sid:string,d:string,seq:number,ord:number,route:string}} fields 信封头字段。
 * @returns {Promise<Uint8Array>} AAD 的 UTF-8 字节。
 * @throws {E2EEError} code=format：字段或序号无效。
 */
export async function buildAad(fields) {
  return encoder.encode(JSON.stringify(aadFields(fields)))
}

/**
 * 使用 WebCrypto 生成 8 位 base32 配对确认码。
 *
 * @param {Uint8Array|string} rk 32 字节根密钥。
 * @returns {Promise<string>} 与 Node confirmCode 一致的确认码。
 */
export async function confirmCode(rk) {
  const material = await hkdf(bytes(rk, 'rk', 32), new Uint8Array(), encoder.encode('dsh-e2ee-pair-confirm-v1'), 5)
  let value = 0n
  for (const byte of material) value = (value << 8n) | BigInt(byte)
  let output = ''
  for (let index = 0; index < 8; index++) output += BASE32[Number((value >> BigInt(35 - index * 5)) & 31n)]
  return output
}

/**
 * 使用 AES-256-GCM 和随机 12 字节 nonce 封装明文。
 *
 * @param {object} args 参数。
 * @param {Uint8Array|string} args.key 32 字节 AES 密钥。
 * @param {Uint8Array|string} args.aad buildAad 生成的 AAD。
 * @param {Uint8Array|string} args.plaintext 明文；字符串按 UTF-8 编码。
 * @returns {Promise<{n:string,data:string}>} base64url nonce 与“密文+标签”。
 * @throws {E2EEError} code=format：输入形状错误。
 */
export async function seal({ key, aad, plaintext }) {
  const raw = bytes(key, 'key', 32)
  const additional = bytes(aad, 'aad')
  const nonce = cryptoApi().getRandomValues(new Uint8Array(12))
  const encrypted = await cryptoApi().subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: additional, tagLength: 128 },
    await aesKey(raw),
    bodyBytes(plaintext),
  )
  return { n: base64url(nonce), data: base64url(new Uint8Array(encrypted)) }
}

/**
 * 使用 WebCrypto 验证并解封信封，认证失败抛 code=bad-tag 且不返回部分明文。
 *
 * @param {object} args 参数。
 * @param {Uint8Array|string} args.key 32 字节 AES 密钥。
 * @param {Uint8Array|string} args.aad 与封装一致的 AAD。
 * @param {Uint8Array|string} args.n 12 字节 nonce。
 * @param {Uint8Array|string} args.data “密文+16 字节标签”。
 * @returns {Promise<Uint8Array>} 验证通过后的明文。
 * @throws {E2EEError} code=format：输入形状错误；code=bad-tag：认证失败。
 */
export async function open({ key, aad, n, data }) {
  const raw = bytes(key, 'key', 32)
  const additional = bytes(aad, 'aad')
  const nonce = bytes(n, 'n', 12)
  const sealed = bytes(data, 'data')
  if (sealed.length < 16) throw new E2EEError('format', 'data 缺少 16 字节认证标签')
  try {
    const opened = await cryptoApi().subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: additional, tagLength: 128 },
      await aesKey(raw),
      sealed,
    )
    return new Uint8Array(opened)
  } catch {
    throw new E2EEError('bad-tag', '信封认证失败')
  }
}

/**
 * 生成一次性 challenge；浏览器侧与 Node 使用相同 Map 记录结构。
 *
 * @param {Map<string,{ip:string,keyId:string,expiresAt:number,used:boolean}>} store 内存挑战表。
 * @param {string} ip 来源 IP。
 * @param {string} keyId 公开 keyId。
 * @returns {Promise<{challenge:string,expiresAt:number}>} 挑战值与过期时间。
 * @throws {E2EEError} code=format：参数形状错误。
 */
export async function createChallenge(store, ip, keyId) {
  if (!(store instanceof Map)) throw new E2EEError('format', 'challenge store 必须是 Map')
  if (typeof ip !== 'string' || !ip || typeof keyId !== 'string' || !keyId) throw new E2EEError('format', 'ip 与 keyId 不能为空')
  let challenge
  do { challenge = base64url(cryptoApi().getRandomValues(new Uint8Array(32))) } while (store.has(challenge))
  const expiresAt = Date.now() + 60_000
  store.set(challenge, { ip, keyId, expiresAt, used: false })
  return { challenge, expiresAt }
}

/**
 * 校验并消费一次性 challenge；失败原因与 Node 一致。
 *
 * @param {Map<string,{ip:string,keyId:string,expiresAt:number,used:boolean}>} store 内存挑战表。
 * @param {string} challenge 待消费挑战值。
 * @param {{ip:string,keyId:string,now?:number}} identity 来源、keyId 与可选当前时间。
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
 * 使用 WebCrypto 验证 HMAC-SHA256 持钥证明。
 *
 * @param {object} args 与 Node verifyProof 相同的字段。
 * @returns {Promise<boolean>} 证明一致为 true，Host 或 proof 不匹配为 false。
 * @throws {E2EEError} code=format：除 proof 外的参数形状错误。
 */
export async function verifyProof({ rk, challenge, keyId, sessionId, sessionSalt, clientNonce, host, proof }) {
  const root = bytes(rk, 'rk', 32)
  if (typeof challenge !== 'string' || !challenge || typeof keyId !== 'string' || !keyId) throw new E2EEError('format', 'challenge 与 keyId 不能为空')
  const sid = bytes(sessionId, 'sessionId', 16)
  const salt = bytes(sessionSalt, 'sessionSalt', 16)
  const nonce = bytes(clientNonce, 'clientNonce', 16)
  if (typeof host !== 'string' || !host.trim()) throw new E2EEError('format', 'host 不能为空')
  const message = encoder.encode(JSON.stringify([
    'dsh-e2ee-session-v1', challenge, keyId, base64url(sid), base64url(salt), base64url(nonce), host.trim().toLowerCase(),
  ]))
  const expected = await hmac(root, message)
  let actual
  try { actual = bytes(proof, 'proof', 32) } catch { return false }
  return equalBytes(expected, actual)
}

/** 浏览器侧单会话、单方向接收状态。 */
export class SessionStore {
  constructor() {
    this.highestSeq = 0
    this.lastOrd = 0
    this.lastOrdByStream = new Map()
    this.seenSeq = new Set()
    this.closed = false
  }

  /**
   * 校验并接收序号，规则与 Node SessionStore 完全一致。
   *
   * @param {number} seq 会话序号；并发网络到达可以乱序。
   * @param {number} ord 流内序号；普通消息为 0。
   * @param {string} [streamId] 流连接标识。
   * @returns {{ok:true}|{ok:false,reason:string}} 接收结果。
   */
  accept(seq, ord, streamId = '') {
    if (this.closed) return { ok: false, reason: 'closed' }
    if (!Number.isSafeInteger(seq) || seq < 1 || !Number.isSafeInteger(ord) || ord < 0) return { ok: false, reason: 'format' }
    if (seq <= this.highestSeq && (seq <= this.highestSeq - MAX_GAP || this.seenSeq.has(seq))) return { ok: false, reason: 'replayed' }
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

/**
 * 用跨端 vectors.json 自检密钥、AAD、已知密文和 HMAC proof。
 *
 * @param {{root:object,envelopes:Array<object>,proof:object}} vectors 从 vectors.json 解析出的普通 JSON 对象。
 * @returns {Promise<number>} 成功验证的密文向量数量；任何不一致都会抛错。
 * @throws {E2EEError|Error} 向量不一致、认证失败或参数格式错误。
 */
export async function selfTest(vectors) {
  const root = vectors.root
  const session = await deriveSession(bytes(root.rk), root.keyId, bytes(root.sessionId), bytes(root.sessionSalt))
  if (base64url(session.kc2s) !== root.kc2s || base64url(session.ks2c) !== root.ks2c) throw new E2EEError('vector-mismatch', '会话密钥与向量不一致')
  if (await confirmCode(bytes(root.rk)) !== root.confirmCode) throw new E2EEError('vector-mismatch', '确认码与向量不一致')
  if (vectors.alternateSession) {
    const alternate = await deriveSession(bytes(root.rk), root.keyId, bytes(vectors.alternateSession.sessionId), bytes(vectors.alternateSession.sessionSalt))
    if (base64url(alternate.kc2s) !== vectors.alternateSession.kc2s || base64url(alternate.ks2c) !== vectors.alternateSession.ks2c) {
      throw new E2EEError('vector-mismatch', '并发会话密钥与向量不一致')
    }
    if (base64url(alternate.kc2s) === root.kc2s || base64url(alternate.ks2c) === root.ks2c) {
      throw new E2EEError('vector-mismatch', '并发会话错误地复用了会话密钥')
    }
  }
  for (const item of vectors.envelopes) {
    const aad = await buildAad(item.fields)
    if (base64url(aad) !== item.aad) throw new E2EEError('vector-mismatch', 'AAD 与向量不一致')
    const opened = await open({ key: session.kc2s, aad: bytes(item.aad), n: item.nonce, data: item.data })
    const expected = item.plaintext.encoding === 'utf8' ? encoder.encode(item.plaintext.value) : bytes(item.plaintext.value)
    if (!equalBytes(opened, expected)) throw new E2EEError('vector-mismatch', '明文与向量不一致')
  }
  const valid = await verifyProof({
    rk: bytes(root.rk), challenge: vectors.proof.challenge, keyId: root.keyId,
    sessionId: bytes(root.sessionId), sessionSalt: bytes(root.sessionSalt),
    clientNonce: bytes(vectors.proof.clientNonce), host: vectors.proof.host, proof: vectors.proof.expected,
  })
  if (!valid) throw new E2EEError('vector-mismatch', 'HMAC proof 与向量不一致')
  return vectors.envelopes.length
}
