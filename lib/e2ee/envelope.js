import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

/** E2EE 的结构化错误；code 用于区分格式错误、认证失败与协议状态错误。 */
export class E2EEError extends Error {
  /**
   * @param {string} code 机器可读错误码，例如 format / bad-tag。
   * @param {string} message 不含密钥、密文或凭据的错误说明。
   */
  constructor(code, message) {
    super(message)
    this.name = 'E2EEError'
    this.code = code
  }
}

/**
 * 将 Uint8Array、Buffer 或 base64url 字符串转成 Buffer。
 *
 * @param {Uint8Array|string} value 输入字节；字符串必须是 canonical base64url。
 * @param {string} name 参数名，仅用于错误说明。
 * @param {number} [expectedLength] 要求的字节数，不提供则不限制。
 * @returns {Buffer} 校验后的字节。
 * @throws {E2EEError} code=format：类型、base64url 或长度不符合要求。
 */
export function asBytes(value, name = 'value', expectedLength) {
  let out
  if (typeof value === 'string') {
    if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) {
      throw new E2EEError('format', `${name} 不是有效的 base64url`)
    }
    out = Buffer.from(value, 'base64url')
    if (out.toString('base64url') !== value) throw new E2EEError('format', `${name} 不是 canonical base64url`)
  } else if (value instanceof Uint8Array) {
    out = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  } else {
    throw new E2EEError('format', `${name} 必须是字节或 base64url`)
  }
  if (expectedLength !== undefined && out.length !== expectedLength) {
    throw new E2EEError('format', `${name} 必须是 ${expectedLength} 字节`)
  }
  return out
}

/**
 * 将字节编码为不带 padding 的 base64url。
 *
 * @param {Uint8Array} value 输入字节。
 * @returns {string} canonical base64url。
 */
export function base64url(value) {
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64url')
}

/**
 * 使用 AES-256-GCM 封装明文。nonce 为每次调用新生成的 12 字节随机值。
 *
 * @param {object} args 参数。
 * @param {Uint8Array|string} args.key 32 字节 AES 密钥。
 * @param {Uint8Array|string} args.aad buildAad 生成的附加认证数据。
 * @param {Uint8Array|string} args.plaintext 明文；字符串按 UTF-8 编码。
 * @returns {{n:string,data:string}} base64url nonce 与“密文+16 字节认证标签”。
 * @throws {E2EEError} code=format：密钥、AAD 或明文形状错误。
 */
export function seal({ key, aad, plaintext }) {
  const secret = asBytes(key, 'key', 32)
  const additional = asBytes(aad, 'aad')
  const body = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : asBytes(plaintext, 'plaintext')
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', secret, nonce)
  cipher.setAAD(additional)
  const data = Buffer.concat([cipher.update(body), cipher.final(), cipher.getAuthTag()])
  return { n: nonce.toString('base64url'), data: data.toString('base64url') }
}

/**
 * 使用 AES-256-GCM 解封并验证信封。认证失败不会返回部分明文。
 *
 * @param {object} args 参数。
 * @param {Uint8Array|string} args.key 32 字节 AES 密钥。
 * @param {Uint8Array|string} args.aad 与封装时完全一致的附加认证数据。
 * @param {Uint8Array|string} args.n 12 字节 nonce。
 * @param {Uint8Array|string} args.data “密文+16 字节认证标签”。
 * @returns {Buffer} 验证通过后的明文。
 * @throws {E2EEError} code=format：输入形状错误；code=bad-tag：密钥、AAD、nonce 或密文认证失败。
 */
export function open({ key, aad, n, data }) {
  const secret = asBytes(key, 'key', 32)
  const additional = asBytes(aad, 'aad')
  const nonce = asBytes(n, 'n', 12)
  const sealed = asBytes(data, 'data')
  if (sealed.length < 16) throw new E2EEError('format', 'data 缺少 16 字节认证标签')
  const body = sealed.subarray(0, sealed.length - 16)
  const tag = sealed.subarray(sealed.length - 16)
  try {
    const decipher = createDecipheriv('aes-256-gcm', secret, nonce)
    decipher.setAAD(additional)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(body), decipher.final()])
  } catch {
    throw new E2EEError('bad-tag', '信封认证失败')
  }
}
