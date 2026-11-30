/**
 * DeepSeek 流式语音朗读（TTS）代理模块。
 *
 * 协议对齐 DeepSeek 开源 chat-demo（MIT）：
 *   - 合成：POST <apiOrigin>/v1/tools/tts
 *     Headers: Authorization: Bearer <apiKey>, Content-Type: application/json
 *     Body:    { text, voice_id: 'stella' | 'tide', format: 'pcm', filter_markdown: true }
 *     返回 24kHz、单声道、16-bit 小端裸 PCM 字节流，首帧到达即可开始排程播放。
 *   - 校验：GET <apiOrigin>/models（不产生费用），仅核对 Key 有效性。
 *
 * 安全边界：
 *   - API Key 仅由用户在电脑端「遥控设置」单独填写并留在电脑端，不读取 DSH 宿主凭据，
 *     也绝不下发给手机网页或写入自检/日志。
 *   - 自定义 API 地址只接受 https:// 或本机回环 http://，避免明文泄露 Key。
 */

export const DEFAULT_TTS_ORIGIN = 'https://api.deepseek.com'
export const TTS_SAMPLE_RATE = 24000
export const TTS_VOICES = ['stella', 'tide']
export const MAX_TTS_TEXT_LENGTH = 50000
export const ASR_SAMPLE_RATE = 16000
export const ASR_MAX_SECONDS = 120
export const MAX_ASR_AUDIO_BYTES = 8 * 1024 * 1024

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/** 规范并校验 TTS API 地址；留空使用 DeepSeek 官方默认地址。 */
export function normalizeTtsOrigin(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed) return { ok: true, origin: DEFAULT_TTS_ORIGIN }
  let url
  try {
    url = new URL(trimmed)
  } catch {
    return { ok: false, error: 'TTS API 地址格式不对，请输入完整地址（例如 https://api.deepseek.com）。' }
  }
  const proto = url.protocol.toLowerCase()
  const host = url.hostname.toLowerCase()
  const isLoopback = LOOPBACK_HOSTS.has(host)
  if (proto !== 'https:' && !(proto === 'http:' && isLoopback)) {
    return { ok: false, error: 'TTS API 地址必须使用 https://（仅本机回环允许 http://）。' }
  }
  if (url.search || url.hash) {
    return { ok: false, error: 'TTS API 地址不能包含查询参数或锚点。' }
  }
  const path = url.pathname.replace(/\/+$/, '')
  return { ok: true, origin: `${url.origin}${path}` }
}

/** 规范音色；默认海星（stella）。 */
export function normalizeTtsVoice(raw) {
  return String(raw ?? '').trim() === 'tide' ? 'tide' : 'stella'
}

/** 合并并校验要落盘的 TTS 配置。留空 apiKey 默认保留原值，除非显式传 clearApiKey: true。 */
export function normalizeTtsConfig(raw, existing = {}) {
  const originRes = normalizeTtsOrigin(
    raw && typeof raw.apiOrigin === 'string' ? raw.apiOrigin : existing?.apiOrigin,
  )
  if (!originRes.ok) return { ok: false, error: originRes.error }

  const typedKey = raw && typeof raw.apiKey === 'string' ? raw.apiKey.trim() : ''
  const clear = Boolean(raw && raw.clearApiKey === true)
  const apiKey = clear ? '' : (typedKey || String(existing?.apiKey ?? '').trim())
  const defaultVoice = normalizeTtsVoice(
    raw && typeof raw.defaultVoice === 'string' && raw.defaultVoice.trim()
      ? raw.defaultVoice
      : existing?.defaultVoice,
  )
  return {
    ok: true,
    config: {
      apiKey,
      apiOrigin: originRes.origin,
      defaultVoice,
    },
  }
}

/** 对外公开的 TTS 状态（绝对不包含 apiKey 明文）。 */
export function ttsPublicStatus(cfg) {
  const originRes = normalizeTtsOrigin(cfg?.apiOrigin)
  return {
    configured: Boolean(typeof cfg?.apiKey === 'string' && cfg.apiKey.trim()),
    apiOrigin: originRes.ok ? originRes.origin : DEFAULT_TTS_ORIGIN,
    defaultVoice: normalizeTtsVoice(cfg?.defaultVoice),
    sampleRate: TTS_SAMPLE_RATE,
    voices: [...TTS_VOICES],
  }
}

/** 将上游 HTTP 错误码映射为与 chat-demo 一致的错误分类。 */
export function classifyTtsHttpError(status, bodyText = '') {
  const text = String(bodyText || '').toLowerCase()
  if (status === 400) {
    return { status: 400, code: 'tts_unavailable', error: '这条回答暂时无法朗读' }
  }
  if (status === 401 || status === 403) {
    return { status: 401, code: 'unauthorized', error: 'API Key 无效，请更换后重试' }
  }
  if (status === 402 || (status === 429 && text.includes('balance'))) {
    return { status: 402, code: 'insufficient_balance', error: '账户余额不足' }
  }
  if (status === 429) {
    return { status: 429, code: 'rate_limited', error: '操作过于频繁，请稍后再试' }
  }
  return { status: 502, code: 'tts_failed', error: '朗读失败，请稍后再试' }
}

/** 用 GET <apiOrigin>/models 校验 DeepSeek API Key（不产生费用）。 */
export async function verifyTtsApiKey({ apiKey, apiOrigin, fetchImpl = fetch, signal } = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : ''
  if (!key) {
    return { ok: false, status: 400, code: 'tts_unconfigured', error: '请先填写 DeepSeek API Key。' }
  }
  const originRes = normalizeTtsOrigin(apiOrigin)
  if (!originRes.ok) {
    return { ok: false, status: 400, code: 'invalid_origin', error: originRes.error }
  }
  let res
  try {
    res = await fetchImpl(`${originRes.origin}/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}` },
      signal,
    })
  } catch (err) {
    return {
      ok: false,
      status: 502,
      code: 'network_error',
      error: `连不上 TTS 服务：${err?.message || String(err)}`,
    }
  }
  if (!res.ok) {
    const raw = await res.text().catch(() => '')
    const mapped = classifyTtsHttpError(res.status, raw)
    return { ok: false, ...mapped }
  }
  return { ok: true }
}

/** 请求 DeepSeek /v1/tools/tts，返回 24kHz 16-bit LE 裸 PCM 流。 */
export async function synthesizeTtsStream({
  apiKey,
  apiOrigin,
  text,
  voice,
  fetchImpl = fetch,
  signal,
} = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : ''
  if (!key) {
    return {
      ok: false,
      status: 503,
      code: 'tts_unconfigured',
      error: '尚未配置语音朗读 API Key，请先在电脑端「设置 → 遥控设置 → 通知与集成」中填写。',
    }
  }
  const originRes = normalizeTtsOrigin(apiOrigin)
  if (!originRes.ok) {
    return { ok: false, status: 400, code: 'invalid_origin', error: originRes.error }
  }
  const cleanText = typeof text === 'string' ? text.trim() : ''
  if (!cleanText) {
    return { ok: false, status: 400, code: 'tts_unavailable', error: '这条回答暂时无法朗读' }
  }
  const clipped = cleanText.length > MAX_TTS_TEXT_LENGTH
    ? cleanText.slice(0, MAX_TTS_TEXT_LENGTH)
    : cleanText
  const voiceId = normalizeTtsVoice(voice)

  let res
  try {
    res = await fetchImpl(`${originRes.origin}/v1/tools/tts`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text: clipped,
        voice_id: voiceId,
        format: 'pcm',
        filter_markdown: true,
      }),
      signal,
    })
  } catch (err) {
    if (signal?.aborted) {
      return { ok: false, status: 499, code: 'aborted', error: '已停止朗读' }
    }
    return {
      ok: false,
      status: 502,
      code: 'network_error',
      error: `朗读失败，请稍后再试（${err?.message || String(err)}）`,
    }
  }

  if (!res.ok) {
    const raw = await res.text().catch(() => '')
    const mapped = classifyTtsHttpError(res.status, raw)
    return { ok: false, ...mapped }
  }
  if (!res.body) {
    return { ok: false, status: 502, code: 'tts_failed', error: '朗读失败，请稍后再试' }
  }
  return {
    ok: true,
    stream: res.body,
    sampleRate: TTS_SAMPLE_RATE,
  }
}

/** 将 ASR 上游 HTTP 错误码映射为与 chat-demo 一致的错误分类。 */
export function classifyAsrHttpError(status, bodyText = '') {
  const text = String(bodyText || '').toLowerCase()
  if (status === 401 || status === 403) {
    return { status: 401, code: 'unauthorized', error: 'API Key 无效，请更换后重试' }
  }
  if (status === 402 || (status === 429 && text.includes('balance'))) {
    return { status: 402, code: 'insufficient_balance', error: '账户余额不足' }
  }
  if (status === 429) {
    return { status: 429, code: 'rate_limited', error: '操作过于频繁，请稍后再试' }
  }
  if (status === 413 || (status === 400 && /length|duration|long|size|limit|120/.test(text))) {
    return { status: status === 413 ? 413 : 400, code: 'asr_too_long', error: '录音过长，请缩短后重试' }
  }
  return { status: status === 400 ? 400 : 502, code: 'asr_failed', error: '语音识别失败，请稍后再试' }
}

/**
 * 请求 DeepSeek /v1/tools/asr，multipart 上传 WAV（16kHz 单声道 16-bit PCM）或 Ogg Opus，
 * 一次返回识别全文。
 */
export async function transcribeAsrAudio({
  apiKey,
  apiOrigin,
  audio,
  mimeType = 'audio/wav',
  fileName = 'recording.wav',
  fetchImpl = fetch,
  signal,
} = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : ''
  if (!key) {
    return {
      ok: false,
      status: 503,
      code: 'tts_unconfigured',
      error: '尚未配置 DeepSeek 语音 API Key，请先在电脑端「设置 → 遥控设置 → 通知与集成」中填写。',
    }
  }
  const originRes = normalizeTtsOrigin(apiOrigin)
  if (!originRes.ok) {
    return { ok: false, status: 400, code: 'invalid_origin', error: originRes.error }
  }
  const bytes = audio instanceof Uint8Array
    ? audio
    : (Buffer.isBuffer(audio) ? audio : null)
  if (!bytes || bytes.byteLength === 0) {
    return { ok: false, status: 400, code: 'asr_empty', error: '未识别到语音内容' }
  }
  if (bytes.byteLength > MAX_ASR_AUDIO_BYTES) {
    return { ok: false, status: 413, code: 'asr_too_long', error: '录音过长，请缩短后重试' }
  }

  const cleanMime = typeof mimeType === 'string' && mimeType.trim() ? mimeType.split(';')[0].trim() : 'audio/wav'
  const cleanName = typeof fileName === 'string' && fileName.trim() ? fileName.trim() : 'recording.wav'
  const form = new FormData()
  form.append('file', new Blob([bytes], { type: cleanMime }), cleanName)

  let res
  try {
    res = await fetchImpl(`${originRes.origin}/v1/tools/asr`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      signal,
    })
  } catch (err) {
    if (signal?.aborted) {
      return { ok: false, status: 499, code: 'aborted', error: '已取消语音识别' }
    }
    return {
      ok: false,
      status: 502,
      code: 'network_error',
      error: `语音识别失败，请稍后再试（${err?.message || String(err)}）`,
    }
  }

  const raw = await res.text().catch(() => '')
  if (!res.ok) {
    const mapped = classifyAsrHttpError(res.status, raw)
    return { ok: false, ...mapped }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, status: 502, code: 'asr_failed', error: '语音识别返回格式异常' }
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.text !== 'string') {
    return { ok: false, status: 502, code: 'asr_failed', error: '语音识别返回格式异常' }
  }
  return { ok: true, text: parsed.text }
}
