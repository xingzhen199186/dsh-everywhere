import test from 'node:test'
import assert from 'node:assert/strict'

import { TunnelSupervisor, classifyTunnelFailure } from '../lib/tunnel-supervisor.js'

function makeTimer() {
  let nextId = 0
  const pending = new Map()
  return {
    setTimeout(fn, ms) {
      const id = ++nextId
      pending.set(id, { id, fn, ms })
      return { id }
    },
    clearTimeout(timer) {
      if (timer) pending.delete(timer.id)
    },
    runNext() {
      const first = [...pending.values()].sort((a, b) => (a.ms - b.ms) || (a.id - b.id))[0]
      if (!first) return false
      pending.delete(first.id)
      first.fn()
      return true
    },
    get size() { return pending.size },
    get delays() { return [...pending.values()].map((one) => one.ms) },
  }
}

function makeStart() {
  const calls = []
  const handles = []
  const start = async (target) => {
    calls.push(target)
    const handle = {
      url: target.mode === 'named' ? target.publicUrl : 'https://quick.example',
      stopped: false,
      exitCb: null,
      stop() { this.stopped = true },
      onExit(cb) { this.exitCb = cb },
    }
    handles.push(handle)
    return handle
  }
  return { start, calls, handles }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

// ---------------------------------------------------------------------------
// ① 泄漏：重试之前必须把旧进程关掉
// ---------------------------------------------------------------------------

test('探测失败触发重试时，旧进程必须先被关掉', async () => {
  const timer = makeTimer()
  const fake = makeStart()
  const sup = new TunnelSupervisor({
    start: fake.start,
    probe: async () => ({ ok: false, kind: 'edge', detail: 'TLS 握手失败' }),
    timer,
    probeIntervalMs: 1,
    baseDelayMs: 1,
    probeFailures: 1,
  })
  await sup.start({ mode: 'quick', port: 3090 })

  // 一次「探测失败 → 退避到期 → 起新进程」
  timer.runNext(); await flush()
  timer.runNext(); await flush()

  assert.equal(fake.calls.length, 2, '应该起了第二个进程')
  assert.equal(fake.handles[0].stopped, true, '旧进程必须被关掉，否则会占着隧道配额')
  assert.equal(fake.handles[1].stopped, false, '新进程当然要活着')
  sup.stop()
})

test('连续多次重试不会攒下一堆没关的进程', async () => {
  const timer = makeTimer()
  const fake = makeStart()
  const sup = new TunnelSupervisor({
    start: fake.start,
    probe: async () => ({ ok: false, kind: 'edge', detail: 'TLS 握手失败' }),
    timer,
    probeIntervalMs: 1,
    baseDelayMs: 1,
    probeFailures: 1,
  })
  await sup.start({ mode: 'quick', port: 3090 })

  for (let i = 0; i < 4; i += 1) {
    timer.runNext(); await flush()
    timer.runNext(); await flush()
  }

  const alive = fake.handles.filter((one) => !one.stopped)
  assert.equal(alive.length, 1, `只该留一个活着的进程，实际 ${alive.length} 个`)
  sup.stop()
})

// ---------------------------------------------------------------------------
// ② 429 不该吃掉普通重试预算
// ---------------------------------------------------------------------------

test('429 归类为 rate，而不是落到 edge', () => {
  // cloudflared 的真实退出文案：注意它必然含 "cloudflared" 这个词。
  const real = new Error(
    'cloudflared 提前退出了（退出码 1）。它最后说的话：\n'
    + '2026-12-14T04:21:18Z INF Requesting new quick Tunnel on trycloudflare.com...\n'
    + 'quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed',
  )
  assert.equal(classifyTunnelFailure(real), 'rate')
  assert.equal(classifyTunnelFailure(new Error('HTTP 429 Too Many Requests')), 'rate')
  assert.equal(classifyTunnelFailure(new Error('rate limit exceeded')), 'rate')
  // 普通断线仍然归 edge，别把分类改坏
  assert.equal(classifyTunnelFailure(new Error('cloudflared 退出（退出码 1）')), 'edge')
})

test('连续 429 不会在 5 次之后就永久放弃', async () => {
  const timer = makeTimer()
  let attempts = 0
  const sup = new TunnelSupervisor({
    start: async () => {
      attempts += 1
      throw new Error('quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed')
    },
    probe: async () => ({ ok: true }),
    timer,
    baseDelayMs: 1,
  })
  await sup.start({ mode: 'quick', port: 3090 })

  // 把排队的重试全跑完
  for (let i = 0; i < 6; i += 1) {
    if (!timer.runNext()) break
    await flush()
  }

  assert.ok(attempts > 5, `限流期间应该继续重试，实际只试了 ${attempts} 次`)
  assert.notEqual(sup.snapshot().phase, 'paused', '限流不该让隧道永久停下')
  sup.stop()
})

// AGY 指摘：fail() 之后、spawn() 之前，旧进程还活着
test('【AGY 指摘1】退避等待期间旧进程必须已被关闭', async () => {
  const timer = makeTimer()
  const fake = makeStart()
  const sup = new TunnelSupervisor({
    start: fake.start,
    probe: async () => ({ ok: false, kind: 'edge', detail: 'TLS 握手失败' }),
    timer, probeIntervalMs: 1, baseDelayMs: 60_000, probeFailures: 1,
  })
  await sup.start({ mode: 'quick', port: 3090 })
  timer.runNext(); await flush()   // 探测失败 → fail() → scheduleRetry(60秒)
  // 此刻处于 restarting，退避 60 秒中
  console.log(`  phase=${sup.snapshot().phase} 旧进程 stopped=${fake.handles[0].stopped}`)
  assert.equal(sup.snapshot().phase, 'restarting')
  // 修复前这里是 false：旧进程在退避期一直活着，还占着隧道配额。
  assert.equal(fake.handles[0].stopped, true, '退避期间旧进程必须已关闭')
  sup.stop()
})

// AGY 指摘：预算耗尽进 paused 后，旧进程永久泄漏
test('【验证 AGY 指摘】进 paused 后旧进程是否永久泄漏', async () => {
  const timer = makeTimer()
  const fake = makeStart()
  const sup = new TunnelSupervisor({
    start: fake.start,
    probe: async () => ({ ok: false, kind: 'edge', detail: 'TLS 握手失败' }),
    timer, probeIntervalMs: 1, baseDelayMs: 1, probeFailures: 1, maxAttempts: 2,
  })
  await sup.start({ mode: 'quick', port: 3090 })
  for (let i = 0; i < 6; i++) { if (!timer.runNext()) break; await flush() }
  console.log(`  phase=${sup.snapshot().phase} 活着的进程=${fake.handles.filter(h => !h.stopped).length}`)
  assert.equal(sup.snapshot().phase, 'paused')
  const alive = fake.handles.filter((h) => !h.stopped)
  assert.equal(alive.length, 0, `【泄漏】paused 后还有 ${alive.length} 个进程活着`)
  sup.stop()
})

// AGY 指摘：普通错误消息里含 127.0.0.1，会截胡 rate 分类
test('【验证 AGY 指摘】真实 429 消息是否被 origin 截胡', async () => {
  const { classifyTunnelFailure } = await import('../lib/tunnel-supervisor.js')
  // 真实场景：cloudflared 启动日志里必然有 --url http://127.0.0.1:3090
  const real = new Error(
    'cloudflared 提前退出了（退出码 1）。它最后说的话：\n'
    + '2026-12-14T04:21:18Z INF Starting tunnel tunnelID=abc\n'
    + '2026-12-14T04:21:18Z INF |  http://127.0.0.1:3090  |\n'
    + '2026-12-14T04:21:18Z INF Requesting new quick Tunnel on trycloudflare.com...\n'
    + 'quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed',
  )
  const kind = classifyTunnelFailure(real)
  console.log(`  分类结果=${kind}`)
  assert.equal(kind, 'rate', `【分类错误】含 127.0.0.1 的真实 429 被归为 ${kind}`)
})
