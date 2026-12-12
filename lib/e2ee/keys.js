import { createHash, hkdfSync, randomBytes } from 'node:crypto'
import { asBytes, base64url, E2EEError } from './envelope.js'

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

function hkdf(ikm, salt, info) {
  return Buffer.from(hkdfSync('sha256', ikm, salt, info, 32))
}

/**
 * 生成一对客户端与电脑使用的独立随机根密钥和公开 keyId。
 *
 * @returns {{rk:Buffer,keyId:string}} 32 字节根密钥与 16 字节 keyId 的 base64url。
 */
export function deriveRootKey() {
  const rk = randomBytes(32)
  const digest = createHash('sha256').update(Buffer.concat([Buffer.from('dsh-e2ee-keyid-v1'), rk])).digest().subarray(0, 16)
  return { rk, keyId: digest.toString('base64url') }
}

/**
 * 按契约从根密钥、会话 ID 和随机会话盐派生双向 AES 密钥。
 *
 * @param {Uint8Array|string} rk 32 字节根密钥。
 * @param {string} keyId 配对时生成的公开 keyId。
 * @param {Uint8Array|string} sessionId 16 字节随机会话 ID。
 * @param {Uint8Array|string} sessionSalt 16 字节随机会话盐。
 * @returns {{kc2s:Buffer,ks2c:Buffer}} 客户端到服务端、服务端到客户端的 32 字节密钥。
 * @throws {E2EEError} code=format：密钥、ID 或盐长度错误。
 */
export function deriveSession(rk, keyId, sessionId, sessionSalt) {
  const root = asBytes(rk, 'rk', 32)
  if (typeof keyId !== 'string' || !keyId) throw new E2EEError('format', 'keyId 不能为空')
  const sid = asBytes(sessionId, 'sessionId', 16)
  const salt = asBytes(sessionSalt, 'sessionSalt', 16)
  const info = Buffer.from(JSON.stringify(['dsh-e2ee-v1', keyId, base64url(sid)]))
  const material = hkdf(root, salt, info)
  return {
    kc2s: hkdf(material, Buffer.alloc(0), Buffer.from('client-to-server')),
    ks2c: hkdf(material, Buffer.alloc(0), Buffer.from('server-to-client')),
  }
}

/**
 * 以有序 JSON 数组重建跨端一致的 AAD，避免分隔符和字段顺序歧义。
 *
 * @param {{v:number,t:string,kid:string,sid:string,d:string,seq:number,ord:number,route:string}} fields 信封头字段。
 * @returns {Buffer} AAD 的 UTF-8 字节。
 * @throws {E2EEError} code=format：必填字段缺失、序号无效或方向/通道为空。
 */
export function buildAad(fields) {
  if (!fields || typeof fields !== 'object') throw new E2EEError('format', 'AAD 字段缺失')
  const { v, t, kid, sid, d, seq, ord, route } = fields
  if (!Number.isSafeInteger(v) || v < 1) throw new E2EEError('format', 'v 必须是正整数')
  for (const [name, value] of Object.entries({ t, kid, sid, d, route })) {
    if (typeof value !== 'string' || !value) throw new E2EEError('format', `${name} 不能为空`)
  }
  if (!Number.isSafeInteger(seq) || seq < 1) throw new E2EEError('format', 'seq 必须是正整数')
  if (!Number.isSafeInteger(ord) || ord < 0) throw new E2EEError('format', 'ord 必须是非负整数')
  return Buffer.from(JSON.stringify(['DSH-E2EE-v1', v, t, kid, sid, d, seq, ord, route]))
}

/**
 * 生成供用户在电脑与手机两端核对的 8 位 base32 配对确认码。
 *
 * @param {Uint8Array|string} rk 32 字节根密钥。
 * @returns {string} RFC 4648 base32 字母表中的 8 位确认码。
 * @throws {E2EEError} code=format：根密钥长度错误。
 */
export function confirmCode(rk) {
  const root = asBytes(rk, 'rk', 32)
  const material = Buffer.from(hkdfSync('sha256', root, Buffer.alloc(0), Buffer.from('dsh-e2ee-pair-confirm-v1'), 5))
  let value = 0n
  for (const byte of material) value = (value << 8n) | BigInt(byte)
  let output = ''
  for (let index = 0; index < 8; index++) {
    output += BASE32[Number((value >> BigInt(35 - index * 5)) & 31n)]
  }
  return output
}

