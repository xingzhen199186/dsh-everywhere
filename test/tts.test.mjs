import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_TTS_ORIGIN,
  TTS_SAMPLE_RATE,
  normalizeTtsOrigin,
  normalizeTtsVoice,
  normalizeTtsConfig,
  ttsPublicStatus,
  classifyTtsHttpError,
  classifyAsrHttpError,
  verifyTtsApiKey,
  synthesizeTtsStream,
  transcribeAsrAudio,
  MAX_ASR_AUDIO_BYTES,
} from '../lib/tts.js'
import { createMiniServer } from '../lib/server.js'

test('tts: normalizeTtsOrigin 校验默认地址、https、回环 http 与非法输入', () => {
  assert.deepEqual(normalizeTtsOrigin(''), { ok: true, origin: DEFAULT_TTS_ORIGIN })
  assert.deepEqual(normalizeTtsOrigin('  https://api.deepseek.com/  '), {
    ok: true,
    origin: 'https://api.deepseek.com',
  })
  assert.deepEqual(normalizeTtsOrigin('https://proxy.example.com/deepseek/'), {
    ok: true,
    origin: 'https://proxy.example.com/deepseek',
  })
  assert.deepEqual(normalizeTtsOrigin('http://127.0.0.1:8787/'), {
    ok: true,
    origin: 'http://127.0.0.1:8787',
  })
  assert.deepEqual(normalizeTtsOrigin('http://localhost:9000'), {
    ok: true,
    origin: 'http://localhost:9000',
  })

  const nonLoopbackHttp = normalizeTtsOrigin('http://api.deepseek.com')
  assert.equal(nonLoopbackHttp.ok, false)
  assert.match(nonLoopbackHttp.error, /https:\/\//)

  const withQuery = normalizeTtsOrigin('https://api.deepseek.com?x=1')
  assert.equal(withQuery.ok, false)
  assert.match(withQuery.error, /查询参数|锚点/)

  const invalid = normalizeTtsOrigin('not-a-url')
  assert.equal(invalid.ok, false)
})

test('tts: normalizeTtsVoice、normalizeTtsConfig 与 ttsPublicStatus 不泄露明文 Key', () => {
  assert.equal(normalizeTtsVoice(''), 'stella')
  assert.equal(normalizeTtsVoice('stella'), 'stella')
  assert.equal(normalizeTtsVoice('tide'), 'tide')
  assert.equal(normalizeTtsVoice('unknown'), 'stella')

  const first = normalizeTtsConfig({
    apiKey: '  sk-test-123  ',
    apiOrigin: 'https://api.deepseek.com/',
    defaultVoice: 'tide',
  })
  assert.equal(first.ok, true)
  assert.deepEqual(first.config, {
    apiKey: 'sk-test-123',
    apiOrigin: 'https://api.deepseek.com',
    defaultVoice: 'tide',
  })

  // 留空 apiKey 默认保留原值
  const kept = normalizeTtsConfig({ apiKey: '', defaultVoice: 'stella' }, first.config)
  assert.equal(kept.ok, true)
  assert.equal(kept.config.apiKey, 'sk-test-123')
  assert.equal(kept.config.defaultVoice, 'stella')

  // 显式 clearApiKey: true 才清除
  const cleared = normalizeTtsConfig({ clearApiKey: true }, first.config)
  assert.equal(cleared.ok, true)
  assert.equal(cleared.config.apiKey, '')

  // 公开状态绝对不能含 apiKey 明文
  const pub = ttsPublicStatus(first.config)
  assert.equal(pub.configured, true)
  assert.equal(pub.defaultVoice, 'tide')
  assert.equal(pub.sampleRate, TTS_SAMPLE_RATE)
  assert.deepEqual(pub.voices, ['stella', 'tide'])
  assert.equal('apiKey' in pub, false)
  assert.ok(!JSON.stringify(pub).includes('sk-test-123'))
  assert.equal(ttsPublicStatus(cleared.config).configured, false)
})

test('tts: classifyTtsHttpError 精确映射 DeepSeek 错误码', () => {
  assert.equal(classifyTtsHttpError(400).code, 'tts_unavailable')
  assert.equal(classifyTtsHttpError(401).code, 'unauthorized')
  assert.equal(classifyTtsHttpError(403).code, 'unauthorized')
  assert.equal(classifyTtsHttpError(402).code, 'insufficient_balance')
  assert.equal(classifyTtsHttpError(429, 'Insufficient Balance').code, 'insufficient_balance')
  assert.equal(classifyTtsHttpError(429, 'rate limit').code, 'rate_limited')
  assert.equal(classifyTtsHttpError(500).code, 'tts_failed')
})

test('tts: verifyTtsApiKey 走 GET /models 且不产生费用', async () => {
  const empty = await verifyTtsApiKey({ apiKey: '' })
  assert.equal(empty.ok, false)
  assert.equal(empty.code, 'tts_unconfigured')

  const seen = []
  const ok = await verifyTtsApiKey({
    apiKey: 'sk-verify-1',
    apiOrigin: 'https://api.deepseek.com/',
    fetchImpl: async (url, init) => {
      seen.push({ url, method: init.method, auth: init.headers.Authorization })
      return new Response(JSON.stringify({ data: [] }), { status: 200 })
    },
  })
  assert.equal(ok.ok, true)
  assert.deepEqual(seen, [{
    url: 'https://api.deepseek.com/models',
    method: 'GET',
    auth: 'Bearer sk-verify-1',
  }])

  const bad = await verifyTtsApiKey({
    apiKey: 'sk-bad',
    fetchImpl: async () => new Response('invalid api key', { status: 401 }),
  })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'unauthorized')
})

test('tts: synthesizeTtsStream 发送标准载荷并返回 24kHz PCM 流', async () => {
  const noKey = await synthesizeTtsStream({ apiKey: '', text: 'hello' })
  assert.equal(noKey.ok, false)
  assert.equal(noKey.status, 503)
  assert.equal(noKey.code, 'tts_unconfigured')

  const emptyText = await synthesizeTtsStream({ apiKey: 'sk-1', text: '   ' })
  assert.equal(emptyText.ok, false)
  assert.equal(emptyText.status, 400)
  assert.equal(emptyText.code, 'tts_unavailable')

  let captured = null
  const pcmChunk = new Uint8Array([0x00, 0x10, 0x00, 0x20, 0xff, 0x7f, 0x01, 0x80])
  const res = await synthesizeTtsStream({
    apiKey: 'sk-stream-1',
    apiOrigin: 'https://api.deepseek.com',
    text: '你好，世界',
    voice: 'tide',
    fetchImpl: async (url, init) => {
      captured = { url, method: init.method, headers: init.headers, body: JSON.parse(init.body) }
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(pcmChunk.slice(0, 4))
          controller.enqueue(pcmChunk.slice(4))
          controller.close()
        },
      })
      return new Response(stream, { status: 200 })
    },
  })
  assert.equal(res.ok, true)
  assert.equal(res.sampleRate, 24000)
  assert.equal(captured.url, 'https://api.deepseek.com/v1/tools/tts')
  assert.equal(captured.method, 'POST')
  assert.equal(captured.headers.Authorization, 'Bearer sk-stream-1')
  assert.deepEqual(captured.body, {
    text: '你好，世界',
    voice_id: 'tide',
    format: 'pcm',
    filter_markdown: true,
  })

  const out = []
  const reader = res.stream.getReader()
  while (true) {
    const step = await reader.read()
    if (step.done) break
    out.push(...step.value)
  }
  assert.deepEqual(Uint8Array.from(out), pcmChunk)
})

test('server: /mini/api/tts/status 与 /mini/api/tts 鉴权、流式转发 PCM 与未配置 503', async (t) => {
  const token = 'test-tts-token-123456'
  let configured = false
  let lastTtsCall = null
  const pcmBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])

  const srv = await createMiniServer({
    store: { snapshot: () => ({ boundSessionId: 's1', running: false, latest: null, history: [] }) },
    config: { port: 0 },
    bindAddresses: ['127.0.0.1'],
    token,
    log: { info: () => {}, warn: () => {} },
    ttsStatus: () => ({
      configured,
      apiOrigin: DEFAULT_TTS_ORIGIN,
      defaultVoice: 'stella',
      sampleRate: 24000,
      voices: ['stella', 'tide'],
    }),
    onTts: async ({ text, voice }) => {
      lastTtsCall = { text, voice }
      if (!configured) {
        return { ok: false, status: 503, code: 'tts_unconfigured', error: '未配置 API Key' }
      }
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(pcmBytes.slice(0, 3))
          controller.enqueue(pcmBytes.slice(3))
          controller.close()
        },
      })
      return { ok: true, stream, sampleRate: 24000 }
    },
  })
  const { port } = srv
  t.after(() => srv.close())
  const base = `http://127.0.0.1:${port}`

  // 1) 未带凭据被拒
  const unauth = await fetch(`${base}/mini/api/tts/status`)
  assert.equal(unauth.status, 401)
  const unauthPost = await fetch(`${base}/mini/api/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'hi' }),
  })
  assert.equal(unauthPost.status, 401)

  const authHeaders = { 'x-mini-token': token }

  // 2) 未配置时状态为 false，朗读返回 503 + tts_unconfigured
  const st0 = await fetch(`${base}/mini/api/tts/status`, { headers: authHeaders })
  assert.equal(st0.status, 200)
  const st0Body = await st0.json()
  assert.equal(st0Body.configured, false)
  assert.equal(st0Body.sampleRate, 24000)

  const fail = await fetch(`${base}/mini/api/tts`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '测试未配置', voice: 'stella' }),
  })
  assert.equal(fail.status, 503)
  const failBody = await fail.json()
  assert.equal(failBody.code, 'tts_unconfigured')

  // 3) 配置完成后流式输出 24kHz PCM，带齐不缓存/不缓冲头
  configured = true
  const st1 = await fetch(`${base}/mini/api/tts/status`, { headers: authHeaders })
  assert.equal((await st1.json()).configured, true)

  const ok = await fetch(`${base}/mini/api/tts`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '朗读测试', voice: 'tide' }),
  })
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get('content-type'), 'application/octet-stream')
  assert.equal(ok.headers.get('x-tts-sample-rate'), '24000')
  assert.equal(ok.headers.get('cache-control'), 'no-store')
  assert.equal(ok.headers.get('x-accel-buffering'), 'no')
  const got = new Uint8Array(await ok.arrayBuffer())
  assert.deepEqual(got, pcmBytes)
  assert.deepEqual(lastTtsCall, { text: '朗读测试', voice: 'tide' })
})

test('asr: classifyAsrHttpError 与 transcribeAsrAudio 校验边界并上传 multipart WAV', async () => {
  assert.equal(classifyAsrHttpError(401).code, 'unauthorized')
  assert.equal(classifyAsrHttpError(402).code, 'insufficient_balance')
  assert.equal(classifyAsrHttpError(429, 'rate').code, 'rate_limited')
  assert.equal(classifyAsrHttpError(413).code, 'asr_too_long')
  assert.equal(classifyAsrHttpError(400, 'audio duration exceeds 120s limit').code, 'asr_too_long')
  assert.equal(classifyAsrHttpError(500).code, 'asr_failed')

  const noKey = await transcribeAsrAudio({ apiKey: '', audio: new Uint8Array([1, 2]) })
  assert.equal(noKey.ok, false)
  assert.equal(noKey.status, 503)
  assert.equal(noKey.code, 'tts_unconfigured')

  const empty = await transcribeAsrAudio({ apiKey: 'sk-1', audio: new Uint8Array(0) })
  assert.equal(empty.ok, false)
  assert.equal(empty.status, 400)
  assert.equal(empty.code, 'asr_empty')

  const oversized = await transcribeAsrAudio({
    apiKey: 'sk-1',
    audio: new Uint8Array(MAX_ASR_AUDIO_BYTES + 1),
  })
  assert.equal(oversized.ok, false)
  assert.equal(oversized.status, 413)
  assert.equal(oversized.code, 'asr_too_long')

  let seen = null
  const wav = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00])
  const ok = await transcribeAsrAudio({
    apiKey: 'sk-asr-1',
    apiOrigin: 'https://api.deepseek.com/',
    audio: wav,
    fetchImpl: async (url, init) => {
      const file = init.body.get('file')
      seen = {
        url,
        method: init.method,
        auth: init.headers.Authorization,
        fileName: file.name,
        fileType: file.type,
        bytes: new Uint8Array(await file.arrayBuffer()),
      }
      return new Response(JSON.stringify({ text: '帮我查一下今天日程' }), { status: 200 })
    },
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.text, '帮我查一下今天日程')
  assert.equal(seen.url, 'https://api.deepseek.com/v1/tools/asr')
  assert.equal(seen.method, 'POST')
  assert.equal(seen.auth, 'Bearer sk-asr-1')
  assert.equal(seen.fileName, 'recording.wav')
  assert.equal(seen.fileType, 'audio/wav')
  assert.deepEqual(seen.bytes, wav)
})

test('server: /mini/api/asr 鉴权、空体/超限拦截、未配置 503 与正常转写', async (t) => {
  const token = 'test-asr-token-123456'
  let configured = false
  let received = null

  const srv = await createMiniServer({
    store: { snapshot: () => ({ boundSessionId: 's1', running: false, latest: null, history: [] }) },
    config: { port: 0 },
    bindAddresses: ['127.0.0.1'],
    token,
    log: { info: () => {}, warn: () => {} },
    onAsr: async ({ audio, mimeType, fileName }) => {
      received = { len: audio.length, mimeType, fileName }
      if (!configured) {
        return { ok: false, status: 503, code: 'tts_unconfigured', error: '未配置 API Key' }
      }
      return { ok: true, text: '打开项目设置' }
    },
  })
  t.after(() => srv.close())
  const base = `http://127.0.0.1:${srv.port}`

  const unauth = await fetch(`${base}/mini/api/asr`, {
    method: 'POST',
    headers: { 'Content-Type': 'audio/wav' },
    body: new Uint8Array([1, 2, 3, 4]),
  })
  assert.equal(unauth.status, 401)

  const authHeaders = { 'x-mini-token': token, 'Content-Type': 'audio/wav' }

  const empty = await fetch(`${base}/mini/api/asr`, { method: 'POST', headers: authHeaders, body: new Uint8Array(0) })
  assert.equal(empty.status, 400)
  assert.equal((await empty.json()).code, 'asr_empty')

  const unconf = await fetch(`${base}/mini/api/asr`, { method: 'POST', headers: authHeaders, body: new Uint8Array([1, 2, 3, 4]) })
  assert.equal(unconf.status, 503)
  assert.equal((await unconf.json()).code, 'tts_unconfigured')

  configured = true
  const ok = await fetch(`${base}/mini/api/asr`, {
    method: 'POST',
    headers: authHeaders,
    body: new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00]),
  })
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), { ok: true, text: '打开项目设置' })
  assert.deepEqual(received, { len: 6, mimeType: 'audio/wav', fileName: 'recording.wav' })
})
