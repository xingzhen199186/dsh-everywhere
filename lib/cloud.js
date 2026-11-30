/**
 * DeepSeek 云端文件上传（电脑侧中转，2026-11-30）。
 *
 * 分工：App 直连（见 android 的 CloudFiles.java），**网页版经电脑中转**——
 * 手机把文件传给电脑，电脑用它本机保存的 DeepSeek Key 上传，只把文件编号回给手机。
 * Key 永远不下发到手机。
 *
 * 与参考项目（MIT 的 chat-demo）一致：先 POST <origin>/anthropic/v1/files 拿 file_id，
 * 消息里再引用。这里只做"上传并拿回编号"。
 */

const DEFAULT_ORIGIN = 'https://api.deepseek.com'

/** 地址只许 https，或本机回环的 http——明文 http 指向外部主机会让 Key 过明文网。 */
export function isAllowedOrigin(origin) {
  if (typeof origin !== 'string') return false
  if (origin.startsWith('https://')) return origin.length > 8
  return origin.startsWith('http://127.0.0.1') || origin.startsWith('http://localhost')
}

export function normalizeOrigin(origin) {
  let o = typeof origin === 'string' ? origin.trim() : ''
  while (o.endsWith('/')) o = o.slice(0, -1)
  return isAllowedOrigin(o) ? o : DEFAULT_ORIGIN
}

/** 状态码翻成人话：网页与用户看到的就是这一句。 */
export function humanError(status, raw) {
  switch (status) {
    case 401: return 'Key 无效，请到电脑端遥控设置里重新填写'
    case 402: return 'DeepSeek 账户余额不足'
    case 413: return '文件太大，DeepSeek 拒收'
    case 429: return '请求太频繁，稍等一会儿再试'
    default:
      if (status >= 500) return `DeepSeek 服务暂时不可用（${status}）`
      return raw ? String(raw).slice(0, 200) : `上传失败（${status}）`
  }
}

/**
 * @param {object} opts
 * @param {string} opts.apiKey  电脑端保存的 DeepSeek Key
 * @param {string} [opts.apiOrigin]
 * @param {string} opts.fileName
 * @param {string} opts.mimeType
 * @param {Buffer|Uint8Array} opts.data
 * @param {string} [opts.purpose]  user_data | rich_layout_recognition
 * @returns {Promise<{ok:boolean, fileId?:string, error?:string, status?:number}>}
 */
export async function uploadFile({ apiKey, apiOrigin, fileName, mimeType, data, purpose }) {
  if (!apiKey || !String(apiKey).trim()) {
    return { ok: false, error: '还没有配置 DeepSeek API Key' }
  }
  const origin = normalizeOrigin(apiOrigin)
  const form = new FormData()
  form.append('purpose', purpose || 'user_data')
  const blob = new Blob([data], { type: mimeType || 'application/octet-stream' })
  form.append('file', blob, fileName || 'upload.bin')

  let res
  try {
    res = await fetch(`${origin}/anthropic/v1/files`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${String(apiKey).trim()}` },
      body: form,
    })
  } catch (e) {
    return { ok: false, error: '网络不通，检查电脑能不能访问 DeepSeek' }
  }

  const text = await res.text().catch(() => '')
  if (res.status === 200 || res.status === 201) {
    let id = ''
    try {
      const json = JSON.parse(text)
      id = json.id || json.file_id || ''
    } catch { /* 结构不认识时留空，交由上层提示 */ }
    if (!id) return { ok: false, status: res.status, error: '上传成功但没拿到文件编号' }
    return { ok: true, fileId: id, status: res.status }
  }
  return { ok: false, status: res.status, error: humanError(res.status, text) }
}
