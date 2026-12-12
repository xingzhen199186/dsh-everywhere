import { asBytes, E2EEError } from './envelope.js'
import { confirmCode } from './keys.js'

/** 二维码/链接里 `#e2ee=` 后面的版本前缀。 */
const PREFIX = 'e2ee=v1.'

/**
 * 把根密钥与 keyId 编成链接片段（放在 `#` 后面：浏览器不会把它发给服务器）。
 *
 * @param {{rk: Uint8Array|Buffer|string, keyId: string}} key
 * @returns {string} `e2ee=v1.<base64url(rk)>.<keyId>`
 */
export function formatE2eeFragment({ rk, keyId }) {
  const bytes = asBytes(rk, 'rk', 32)
  if (typeof keyId !== 'string' || !keyId) throw new E2EEError('format', 'keyId 不能为空')
  return `${PREFIX}${bytes.toString('base64url')}.${keyId}`
}

/**
 * 解析链接片段里的密钥；格式不对、版本不认识都拒绝。
 *
 * @param {string} fragment 不带 `#` 的片段，或整条 URL（会自动取 `#` 之后）。
 * @returns {{rk: Buffer, keyId: string, confirm: string}} 根密钥、公开索引与 8 位确认码。
 */
export function parseE2eeFragment(fragment) {
  if (typeof fragment !== 'string' || !fragment) throw new E2EEError('format', '缺少加密片段')
  const hash = fragment.indexOf('#')
  const raw = hash >= 0 ? fragment.slice(hash + 1) : fragment
  if (!raw.startsWith(PREFIX)) throw new E2EEError('format', '加密片段版本不认识')
  const rest = raw.slice(PREFIX.length)
  const dot = rest.lastIndexOf('.')
  if (dot <= 0) throw new E2EEError('format', '加密片段不完整')
  const rk = asBytes(rest.slice(0, dot), 'rk', 32)
  const keyId = rest.slice(dot + 1)
  if (!keyId) throw new E2EEError('format', '加密片段缺少 keyId')
  return { rk, keyId, confirm: confirmCode(rk) }
}
