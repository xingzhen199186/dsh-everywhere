/**
 * 更新清单上传（2026-12-01）。
 *
 * 为什么要有它：App 的「检查更新」读的是 R2 上的 `app-update.json`，
 * 里面写着版本号、大小、SHA-256 和下载地址。**只换 APK 不换清单，App 会一直以为
 * 自己是最新的**——12-01 就是这个坑：APK 已经 28，清单还停在 10。
 *
 * 用法：node scripts/publish-manifest.mjs <apk路径>
 *   自动算出 size / sha256 / versionCode，写进清单并上传。
 */
import { createHash, createHmac } from 'node:crypto'
import { readFileSync, statSync, existsSync } from 'node:fs'

const [, , apkPath] = process.argv
if (!apkPath || !existsSync(apkPath)) {
  console.error('用法：node scripts/publish-manifest.mjs <apk路径>')
  process.exit(1)
}

const envFile = process.env.R2_ENV_FILE || 'I:/极简遥控器/keys/r2-upload.env'
const env = {}
for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/)
  if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
}
const account = process.env.R2_ACCOUNT || env.R2_ACCOUNT || env.CLOUDFLARE_ACCOUNT_ID
const accessKey = env.R2_ACCESS_KEY_ID
const secretKey = env.R2_SECRET_ACCESS_KEY
if (!account || !accessKey || !secretKey) {
  console.error('缺少账号 ID 或密钥（检查 r2-upload.env）')
  process.exit(1)
}

const bucket = 'dsh-everywhere'
const key = 'app-update.json'
const publicBase = 'https://pub-d07b53ae593c42e295ea5482d0860d37.r2.dev'
// 文件名跟着将要上传的那份走（2026-12-06）：版本变了就该换名字，
// 否则 0.1.1 的包会挂在 0.1.0 的名字下面，翻日志时对不上。
const apkName = process.env.APK_NAME || 'DSH-Everywhere-0.1.1.apk'

// 从 APK 里读版本号：宁可读文件，也不手填（手填过一次就错过一次）。
const { execFileSync } = await import('node:child_process')
const aapt = process.env.AAPT || 'D:/Android/Sdk/build-tools/34.0.0/aapt2.exe'
let versionCode = 0
let versionName = ''
try {
  const badging = execFileSync(aapt, ['dump', 'badging', apkPath], { encoding: 'utf8' })
  const m = badging.match(/versionCode='(\d+)' versionName='([^']*)'/)
  if (m) { versionCode = Number(m[1]); versionName = m[2] }
} catch {
  console.error('读不到 APK 版本号（检查 aapt2 路径）')
  process.exit(1)
}
if (!versionCode) { console.error('APK 版本号为空'); process.exit(1) }

const bytes = readFileSync(apkPath)
const sha256 = createHash('sha256').update(bytes).digest('hex')
const manifest = {
  version: versionName || '0.1.0',
  versionCode,
  size: statSync(apkPath).size,
  sha256,
  url: `${publicBase}/${apkName}`,
  // 指到这一版自己的 Release：更新卡片里「看看改了什么」直接落到对应说明（2026-12-11）。
  notesUrl: `https://github.com/xingzhen199186/dsh-everywhere/releases/tag/v${versionName || '0.1.0'}`,
  releasedAt: new Date().toISOString().slice(0, 10),
}
const body = Buffer.from(JSON.stringify(manifest, null, 2) + '\n')

const host = `${account}.r2.cloudflarestorage.com`
const url = `https://${host}/${bucket}/${key}`
const payloadHash = createHash('sha256').update(body).digest('hex')
const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '')
const dateStamp = amzDate.slice(0, 8)
const contentType = 'application/json'
// 清单必须每次现取：CDN 缓存住旧清单时，App 会判断"有新版本"却下到上一版（2026-12-05 真机）。
const cacheControl = 'no-store'
const canonicalHeaders = [
  `cache-control:${cacheControl}`,
  `content-type:${contentType}`,
  `host:${host}`,
  `x-amz-content-sha256:${payloadHash}`,
  `x-amz-date:${amzDate}`,
].join('\n')
const signedHeaders = 'cache-control;content-type;host;x-amz-content-sha256;x-amz-date'
const canonicalRequest = ['PUT', `/${bucket}/${key}`, '', canonicalHeaders, '', signedHeaders, payloadHash].join('\n')
const scope = `${dateStamp}/auto/s3/aws4_request`
const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, createHash('sha256').update(canonicalRequest).digest('hex')].join('\n')
const hmac = (k, d) => createHmac('sha256', k).update(d).digest()
let signingKey = hmac(`AWS4${secretKey}`, dateStamp)
signingKey = hmac(signingKey, 'auto')
signingKey = hmac(signingKey, 's3')
signingKey = hmac(signingKey, 'aws4_request')
const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex')

const res = await fetch(url, {
  method: 'PUT',
  body,
  headers: {
    'cache-control': cacheControl,
    'content-type': contentType,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  },
})
if (!res.ok) {
  console.error(`清单上传失败：HTTP ${res.status} ${(await res.text()).slice(0, 200)}`)
  process.exit(1)
}
console.log(`已更新清单：versionCode=${versionCode} size=${manifest.size} sha256=${sha256.slice(0, 12)}…`)
