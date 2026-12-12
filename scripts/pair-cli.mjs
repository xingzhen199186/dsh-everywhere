#!/usr/bin/env node
/**
 * 终端配对：在没有屏幕的服务器上，把配对二维码直接打在命令行里。
 *
 * 为什么要有它：插件原来的配对只在网页设置页里，服务器没有浏览器就看不到二维码。
 * 这个脚本向本机 3090 服务要一份配对信息（那条接口只认回环、拒收浏览器请求），
 * 再把二维码以字符形式打印出来——手机对着终端一扫就配好。
 *
 * 用法：
 *   npx dsh-everywhere-pair                 # 默认端口 3090
 *   npx dsh-everywhere-pair --port 3091
 *   npx dsh-everywhere-pair --json          # 给脚本用
 *
 * 前置：DSH 已经在跑，且装了 dsh-everywhere（`dsh web --no-open` 或桌面端都行）。
 */

const args = process.argv.slice(2)
const wantJson = args.includes('--json')
const portArg = args.indexOf('--port')
const port = Number(portArg >= 0 ? args[portArg + 1] : (process.env.DSH_EVERYWHERE_PORT ?? 3090))

if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  console.error('端口不对：--port 要一个 1–65535 的整数。')
  process.exit(2)
}

const url = `http://127.0.0.1:${port}/mini/api/pair-cli`

let body
try {
  const res = await fetch(url, { headers: { accept: 'application/json' } })
  body = await res.json().catch(() => null)
  if (!res.ok || !body || body.ok !== true) {
    console.error(`取不到配对信息（HTTP ${res.status}）：${body?.error ?? '服务没回内容'}`)
    process.exit(1)
  }
} catch (err) {
  console.error(`连不上本机的 ${port} 端口：${err?.message ?? err}`)
  console.error('')
  console.error('先确认两件事：')
  console.error('  1. DSH 正在运行（例如：dsh web --no-open）')
  console.error('  2. 装了 dsh-everywhere，并且它的手机服务已经起来')
  console.error(`如果端口改过，用 --port 指定（当前试的是 ${port}）。`)
  process.exit(1)
}

if (wantJson) {
  console.log(JSON.stringify(body, null, 2))
  process.exit(0)
}

console.log('')
if (body.ascii) {
  console.log(body.ascii)
} else {
  console.log('（这台机器画不出二维码，直接用下面的链接。）')
}
console.log('')
console.log(`要连的这条路：${body.picked?.label || body.picked?.kind || ''}`)
console.log(`地址：${body.picked?.url ?? ''}`)
console.log('')
console.log('用手机 App 扫上面的二维码；扫不了就在 App 里粘贴那条地址。')
// 无屏机器上没法看面板，这一行就是「和手机对一下」的那个码。
const confirm = typeof body.e2ee?.confirm === 'string' ? body.e2ee.confirm : ''
if (confirm.length === 8) {
  console.log(`配对确认码：${confirm.slice(0, 4)} ${confirm.slice(4)}`)
  console.log('手机配对成功后会显示同一个码；对不上就别用这条配对。')
}
if (Array.isArray(body.others) && body.others.length) {
  console.log('')
  console.log('这台机器还能走这几条（需要时再试）：')
  for (const one of body.others) {
    console.log(`  · ${one.label || one.kind}：${one.url}`)
  }
}
console.log('')
