/**
 * 隧道监督器：管 cloudflared 的生命周期，不直接碰 HTTP 路由和设置页。
 *
 * 为什么单独一层：隧道有「进程活着」「边缘连上」「公网真的能访问」三种状态，
 * 把它们塞进 index.js 的开关函数里，最后一定会变成“看到进程在就报已连接”。
 * 这里只做一件事：根据目标、退出、探测结果，决定下一次动作。
 *
 * 不照搬任何外部项目的类结构；状态名、恢复预算和错误分类都是按本插件的
 * 使用方式定的。
 */
import { createHash } from 'node:crypto'

const DEFAULT_TIMER = {
  setTimeout: (fn, ms) => {
    const timer = setTimeout(fn, ms)
    timer.unref?.()
    return timer
  },
  clearTimeout: (timer) => clearTimeout(timer),
}

const ACTIVE_PHASES = new Set(['starting', 'running', 'degraded', 'restarting'])

/** 目标指纹：只用于比较，不写日志、不进二维码。 */
export function targetFingerprint(target) {
  const raw = [
    target?.mode ?? '',
    String(target?.port ?? ''),
    target?.publicUrl ?? '',
    target?.token ?? '',
    target?.originHostHeader ?? '',
    target?.edgeBindAddress ?? '',
  ].join('\n')
  return createHash('sha256').update(raw).digest('hex')
}

/**
 * 把一次失败归类。分类决定“要不要重试”，比错误原文更重要。
 *
 * **顺序即优先级**，宽泛的规则必须排在精确的后面：cloudflared 退出时会把最后
 * 500 字符的日志拼进错误消息，里面几乎必然出现 `http://127.0.0.1:端口` 这种行。
 * 若把 `origin`（含 `/127\.0\.0\.1/`）或 `edge`（含 `/cloudflared/`）排在前面，
 * 一条真正的 429 会被它们截走，限流就永远走不到该走的策略上。
 *
 * @returns {'config'|'auth'|'edge'|'dns'|'origin'|'hostname'|'rate'|'unknown'}
 */
export function classifyTunnelFailure(error) {
  const message = String(error?.message ?? error ?? '').toLowerCase()
  if (!message) return 'unknown'
  if (/缺少 token|missing token|publicurl|公网地址|invalid url|不是 https/.test(message)) return 'config'
  if (/invalid tunnel secret|unauthorized|forbidden|\b401\b|\b403\b|token.*(invalid|expired|wrong)/.test(message)) return 'auth'
  // Clash / TUN 的 fake-ip：cloudflared 把 Cloudflare 边缘解析成 198.18.x.x，
  // 这不是 token 错，也不是隧道坏，重试之前必须先让用户关掉代理。
  if (/198\.18\.|fake-ip|fake ip|clash|tun 模式/.test(message)) return 'proxy'
  // 429 / Tunnelstore 限流：特征极明确（限流会自己放行），**必须排在 dns/hostname/
  // origin/edge 之前**——那些规则里的 127.0.0.1、404、cloudflared 都会把它截胡。
  if (/\b429\b|too many requests|rate.?limit|限流|tunnelstore request failed/.test(message)) return 'rate'
  if (/enotfound|eai_again|getaddrinfo|dns|解析/.test(message)) return 'dns'
  if (/\b404\b|not found|public hostname|no route|路由/.test(message)) return 'hostname'
  if (/\b502\b|\b503\b|bad gateway|origin|127\.0\.0\.1|本机服务/.test(message)) return 'origin'
  if (/tls|handshake|edge|connection|cloudflared|econn|etimedout|eof/.test(message)) return 'edge'
  return 'unknown'
}

/** 指数退避，带一点抖动，避免所有客户端同一秒重连。 */
export function backoffDelay(attempt, options = {}) {
  const base = options.baseDelayMs ?? 5_000
  const max = options.maxDelayMs ?? 60_000
  const random = options.random ?? Math.random
  const raw = Math.min(max, base * 2 ** Math.max(0, attempt - 1))
  const jitter = 0.8 + random() * 0.4
  return Math.round(raw * jitter)
}

function redact(value, token) {
  const text = String(value ?? '')
  if (!token) return text
  return text.split(String(token)).join('[token]')
}

/**
 * @param {object} options
 * @param {(target: object) => Promise<{url: string, stop: () => void, onExit?: Function}>} options.start
 * @param {(url: string) => Promise<{ok: boolean, kind?: string, detail?: string}>} options.probe
 * @param {(snapshot: object) => void} [options.onChange]
 * @param {object} [options.log]
 * @param {object} [options.timer]
 * @param {() => number} [options.now]
 * @param {() => number} [options.random]
 */
export class TunnelSupervisor {
  constructor(options) {
    this.startImpl = options.start
    this.probeImpl = options.probe
    this.onChange = options.onChange
    this.log = options.log
    this.timer = options.timer ?? DEFAULT_TIMER
    this.now = options.now ?? Date.now
    this.random = options.random ?? Math.random
    this.autoRecover = options.autoRecover !== false
    this.maxAttempts = options.maxAttempts ?? 5
    /**
     * 限流（429）单独一份预算与退避窗口。
     *
     * 它和「连不上边缘」不是一回事：那是网络真的断了，重试几次不行就该停；
     * 限流是**对方让你等一下**，等够了自己会放行。共用 5 次预算的话，前 5 次
     * 都在冷却窗口里，结果就是「明明还能用，却被判成 paused」，而且再也不会
     * 自己好——用户唯一的出路是重启 DSH，而重启又会再申请一条新隧道，继续撞
     * 限流，形成死循环。
     */
    this.maxRateAttempts = options.maxRateAttempts ?? 8
    this.rateBaseDelayMs = options.rateBaseDelayMs ?? 30_000
    this.rateMaxDelayMs = options.rateMaxDelayMs ?? 300_000
    this.baseDelayMs = options.baseDelayMs ?? 5_000
    this.maxDelayMs = options.maxDelayMs ?? 60_000
    this.probeIntervalMs = options.probeIntervalMs ?? 60_000
    this.probeFailures = options.probeFailures ?? 2
    this.stableMs = options.stableMs ?? 300_000

    this.target = null
    this.fingerprint = null
    this.handle = null
    /**
     * 代次号：每进入一轮「运行」（start / retryNow / spawn）就 +1。
     *
     * 异步返回（startImpl 最长 30~45 秒、probe 最长 15 秒）之后必须核对代次，
     * 否则一轮已经作废的启动/探测会把结果盖到新一轮上——表现为「刚连上又被
     * 打回 restarting」，或者两个探测循环同时挂着。
     */
    this.generation = 0
    this.phase = 'idle'
    this.url = null
    this.publicUrl = null
    /**
     * 两套预算分开记，不共用 `attempts`。
     *
     * 原来只有 `attempts` 一个计数，限流也往上加：连着 5 次 429 之后，普通预算
     * 已被吃光，只要再来 1 次普通断线就判 paused——两种完全不同的失败互相拖累。
     */
    this.attempts = 0
    this.rateAttempts = 0
    this.nextRetryAt = null
    this.lastError = null
    this.lastErrorKind = null
    this.publicHealthy = null
    this.edgeConnected = false
    this.probeFails = 0
    this.stopped = false
    this.retryTimer = null
    this.probeTimer = null
    this.stableTimer = null
    /** onExit 返回的解绑函数：换进程时要主动摘掉，别让旧进程的退出通知打到新状态上。 */
    this.detachExit = null
  }

  snapshot() {
    return {
      phase: this.phase,
      mode: this.target?.mode ?? null,
      url: this.url,
      publicUrl: this.publicUrl ?? this.target?.publicUrl ?? null,
      attempts: this.attempts,
      nextRetryAt: this.nextRetryAt,
      lastError: this.lastError,
      lastErrorKind: this.lastErrorKind,
      publicHealthy: this.publicHealthy,
      edgeConnected: this.edgeConnected,
      autoRecover: this.autoRecover,
    }
  }

  emit() {
    try {
      this.onChange?.(this.snapshot())
    } catch (error) {
      this.log?.warn?.(`隧道状态回调出错：${error?.message ?? error}`)
    }
  }

  clearRetry() {
    if (this.retryTimer !== null) {
      this.timer.clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    this.nextRetryAt = null
  }

  clearProbe() {
    if (this.probeTimer !== null) {
      this.timer.clearTimeout(this.probeTimer)
      this.probeTimer = null
    }
    this.probeFails = 0
  }

  clearStable() {
    if (this.stableTimer !== null) {
      this.timer.clearTimeout(this.stableTimer)
      this.stableTimer = null
    }
  }

  /**
   * 收掉这一轮的一切：定时器、退出监听、以及**进程本身**。
   *
   * 为什么要有这么一个统一出口：清理原本散在 start / spawn / fail / stop 四处，
   * 每处各漏一点——最要命的是 `fail()` 从来不关进程，于是
   *   · 退避等待期间旧 cloudflared 还活着（最长 5 分钟），仍占着隧道配额；
   *   · 预算耗尽进 `paused`、或落进 `failed` 之后，那个进程**永久**留着。
   * 快速隧道按出口 IP 限流，这些残留就是后面一连串 429 的来源。
   *
   * 代次号在这里 +1：任何在途的异步回调回来时对不上，就自己作废。
   */
  teardownRun() {
    this.generation += 1
    this.clearRetry()
    this.clearProbe()
    this.clearStable()
    if (this.detachExit) {
      try {
        this.detachExit()
      } catch {
        // 已经退出了
      }
      this.detachExit = null
    }
    const previous = this.handle
    this.handle = null
    if (previous) {
      try {
        previous.stop?.()
      } catch {
        // 已经退了
      }
    }
  }

  async start(target) {
    const fingerprint = targetFingerprint(target)
    if (this.target && fingerprint === this.fingerprint && ACTIVE_PHASES.has(this.phase)) {
      return this.snapshot()
    }
    // 切目标/重开：把上一轮整个收干净，再重置两套预算。
    this.teardownRun()
    this.target = target
    this.fingerprint = fingerprint
    this.stopped = false
    this.attempts = 0
    this.rateAttempts = 0
    this.publicUrl = target.publicUrl ?? null
    this.lastError = null
    this.lastErrorKind = null
    this.publicHealthy = null
    this.edgeConnected = false
    await this.spawn()
    return this.snapshot()
  }

  async spawn() {
    if (this.stopped || !this.target) return
    // 先收掉可能还活着的上一轮（含进程），再开新的一轮。
    // 不能只在这里收：fail() 里也要收，否则退避期和 paused/failed 终态会漏。
    this.teardownRun()
    const gen = this.generation
    this.phase = 'starting'
    this.nextRetryAt = null
    this.emit()
    let handle
    try {
      handle = await this.startImpl(this.target)
    } catch (error) {
      // 这一轮已经作废（被 stop / 切目标 / 又一轮 spawn 顶掉）：不要拿过期的失败
      // 去污染当前状态——原来这里无条件 fail()，会把刚连上的新进程打回 restarting。
      if (this.stopped || gen !== this.generation) return
      this.fail(error)
      return
    }
    // 启动最长要 30~45 秒，这期间可能已经被 stop 或顶掉：迟到的 handle 当场销毁。
    if (this.stopped || gen !== this.generation) {
      try {
        handle?.stop?.()
      } catch {
        // 已经退出
      }
      return
    }
    this.handle = handle
    this.url = handle?.url ?? this.target.publicUrl ?? null
    this.edgeConnected = Boolean(this.url)
    this.phase = 'running'
    this.publicHealthy = null
    // 已经重新连上，上一次失败的原文不该继续挂在界面上；探测失败会再写回来。
    this.lastError = null
    this.lastErrorKind = null
    this.emit()
    this.log?.info?.(`隧道已连接：${this.url ?? '(未给地址)'}`)
    // 先挂退出监听，再做后续动作：反过来的话，emit 回调里若有人立刻 stop，
    // 这一轮的退出通知就漏掉了。
    this.detachExit = handle?.onExit?.((code) => this.onExit(handle, code)) ?? null
    this.armStable()
    this.startProbe()
  }

  onExit(handle, code) {
    if (this.stopped || this.handle !== handle) return
    this.handle = null
    this.edgeConnected = false
    this.clearProbe()
    this.clearStable()
    this.publicHealthy = false
    if (this.target?.mode === 'named') {
      this.url = this.target.publicUrl ?? null
    } else {
      this.url = null
    }
    this.fail(new Error(`cloudflared 退出（退出码 ${code}）`), 'edge')
  }

  /**
   * 这一轮失败了：先收干净（含进程），再决定下一步动作。
   *
   * **`teardownRun()` 必须在这里就调，不能拖到下一次 `spawn()`。** 拖着的代价是：
   * 退避等待期间（限流最长 5 分钟）旧 cloudflared 还活着、还占着隧道配额；而
   * 进 `paused`/`failed` 之后根本不会再有 `spawn()`，那个进程就永久留着了。
   * 快速隧道按出口 IP 限流，残留进程正是后续一连串 429 的直接原因。
   */
  fail(error, forcedKind) {
    const kind = forcedKind ?? classifyTunnelFailure(error)
    this.lastErrorKind = kind
    this.lastError = redact(error?.message ?? error, this.target?.token)
    this.publicHealthy = false
    this.teardownRun()
    if (kind === 'config' || kind === 'auth' || kind === 'hostname') {
      this.phase = 'failed'
      // 这几种错误下，固定地址本身也不可信；不要把死地址留在二维码里。
      this.url = null
      this.emit()
      return
    }
    // 限流：预算单算，退避也更长（等窗口过去，不急着再撞）。
    if (kind === 'rate') {
      this.rateAttempts += 1
      if (!this.autoRecover || this.rateAttempts >= this.maxRateAttempts) {
        this.phase = 'paused'
        this.emit()
        return
      }
      this.scheduleRetry('rate')
      return
    }
    this.attempts += 1
    if (!this.autoRecover || this.attempts >= this.maxAttempts) {
      this.phase = 'paused'
      this.emit()
      return
    }
    this.scheduleRetry('default')
  }

  /**
   * 按预算种类排下一次重试。
   *
   * `kind` 决定用哪套计数器算退避——原来一律用 `this.attempts`，于是「前面普通
   * 断线已经失败 4 次」时，第一次遇到限流就直接顶到 5 分钟，而不是从 30 秒起步。
   */
  scheduleRetry(kind = 'default') {
    if (this.stopped) return
    // 先清旧的：不清就会有两个 retryTimer 先后触发 spawn，后者会杀掉前者刚起好的进程。
    this.clearRetry()
    const rate = kind === 'rate'
    const count = rate ? this.rateAttempts : this.attempts
    const delay = backoffDelay(count, {
      baseDelayMs: rate ? this.rateBaseDelayMs : this.baseDelayMs,
      maxDelayMs: rate ? this.rateMaxDelayMs : this.maxDelayMs,
      random: this.random,
    })
    this.phase = 'restarting'
    this.nextRetryAt = this.now() + delay
    this.emit()
    this.retryTimer = this.timer.setTimeout(() => {
      this.retryTimer = null
      this.nextRetryAt = null
      void this.spawn()
    }, delay)
  }

  armStable() {
    this.clearStable()
    this.stableTimer = this.timer.setTimeout(() => {
      this.stableTimer = null
      // 稳定跑够 stableMs，说明上一次限流窗口确实过去了，两套预算都该还回来；
      // 否则连着几次限流攒满之后，这条隧道就再也起不来了。
      this.attempts = 0
      this.rateAttempts = 0
      this.lastError = null
      this.lastErrorKind = null
    }, this.stableMs)
  }

  startProbe() {
    this.clearProbe()
    if (!this.url || this.stopped) return
    const gen = this.generation
    const tick = async () => {
      if (this.stopped || !this.url) return
      let result
      try {
        result = await this.probeImpl(this.url)
      } catch (error) {
        result = { ok: false, kind: classifyTunnelFailure(error), detail: error?.message ?? String(error) }
      }
      // 探测最长 15 秒，这期间可能已经换了一轮：过期结果不许盖到新状态上，
      // 也不许再挂一个 timer（否则会同时存在两套探测循环）。
      if (this.stopped || gen !== this.generation) return
      if (result?.ok) {
        this.publicHealthy = true
        this.probeFails = 0
        const recovered = this.phase === 'degraded' || this.lastError !== null
        if (this.phase === 'degraded') this.phase = 'running'
        if (recovered) {
          this.lastError = null
          this.lastErrorKind = null
          this.emit()
        }
      } else {
        this.probeFails += 1
        if (this.probeFails >= this.probeFailures) {
          const kind = result?.kind ?? 'edge'
          this.publicHealthy = false
          this.lastErrorKind = kind
          this.lastError = redact(result?.detail ?? '公网探测失败', this.target?.token)
          this.phase = 'degraded'
          this.emit()
          if (kind === 'dns' || kind === 'dns-local' || kind === 'origin' || kind === 'hostname') {
            // 这三类不是隧道进程的问题：本机 DNS、本机服务、路由配置。
            // 不重启隧道，保留固定地址，继续探测等用户修好。
            this.log?.warn?.(`公网探测失败（${kind}），不重启隧道：${this.lastError}`)
          } else {
            this.fail(new Error(this.lastError), kind)
            return
          }
        }
      }
      if (!this.stopped) {
        this.probeTimer = this.timer.setTimeout(tick, this.probeIntervalMs)
      }
    }
    // 先立刻探一次：cloudflared 说“已连接”不等于公网真的能打开。
    // 第一个 60 秒周期太长了，用户会在这段时间里看到一个假的“已连接”。
    this.probeTimer = this.timer.setTimeout(tick, 0)
  }

  retryNow() {
    if (this.stopped || !this.target) return this.snapshot()
    this.clearRetry()
    this.clearProbe()
    this.clearStable()
    this.attempts = 0
    // 用户主动点「重试」就是明确表示「再试」：限流配额也一起还回来，
    // 否则 8 次耗尽后点重试几乎无效（一碰 429 又立刻 paused）。
    this.rateAttempts = 0
    this.phase = 'idle'
    this.lastError = null
    this.lastErrorKind = null
    void this.spawn()
    return this.snapshot()
  }

  stop() {
    this.stopped = true
    this.teardownRun()
    this.phase = 'stopped'
    this.url = null
    this.edgeConnected = false
    this.publicHealthy = null
    this.nextRetryAt = null
    this.emit()
  }
}
