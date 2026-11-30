import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isAllowedOrigin, normalizeOrigin, humanError, uploadFile } from '../lib/cloud.js'

test('云端上传：地址只许 https 或本机回环，明文 http 到外部一律拒绝', () => {
  assert.equal(isAllowedOrigin('https://api.deepseek.com'), true)
  assert.equal(isAllowedOrigin('http://127.0.0.1:8080'), true)
  assert.equal(isAllowedOrigin('http://localhost:9000'), true)
  assert.equal(isAllowedOrigin('http://api.deepseek.com'), false, '明文 http 会让 Key 过明文网')
  assert.equal(isAllowedOrigin('ftp://x'), false)
  assert.equal(normalizeOrigin('http://evil.example.com'), 'https://api.deepseek.com', '不合格地址要退回默认')
  assert.equal(normalizeOrigin('https://api.deepseek.com///'), 'https://api.deepseek.com')
})

test('云端上传：错误码翻成人话', () => {
  assert.match(humanError(401, ''), /Key 无效/)
  assert.match(humanError(402, ''), /余额不足/)
  assert.match(humanError(413, ''), /文件太大/)
  assert.match(humanError(429, ''), /频繁/)
  assert.match(humanError(503, ''), /暂时不可用/)
})

test('云端上传：没配 Key 时直接给一句人话，不发请求', async () => {
  const r = await uploadFile({ apiKey: '', fileName: 'a.txt', mimeType: 'text/plain', data: Buffer.from('x') })
  assert.equal(r.ok, false)
  assert.match(r.error, /API Key/)
})
