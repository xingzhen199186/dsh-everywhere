/**
 * 子代理模型路由（自 dsh-subagent-custom 并入）。
 *
 * 干什么：每一轮先让 Jev 判型（任务类别 / 工作量 / 爆炸半径 / 高危），再把**子代理自己的
 * 请求**里的 provider、model、reasoningEffort 改写成该类别映射到的值。改写发生在
 * `agent/request` 瀑布上，覆盖调用方的默认传参——所以是硬改写，不是建议。
 *
 * 为什么并进来而不是两个插件各挂一遍：两个插件挂在同一个瀑布上，谁先谁后、会不会
 * 重复改写没有权威答案，这种冲突最终会以「有时候模型不对」的形式冒出来。合成一份，
 * 顺序才有唯一答案。
 *
 * 默认关闭（`subagentRouting.enabled: false`）。关着时不注册任何行为，请求逐字段原样通过。
 */
import { resolveConfig } from './config.mjs'
import { classify, resolveApiKeyFrom } from './jev.mjs'
import { buildState, decide, findTrigger } from './verdict.mjs'
import { registerPromptSections } from './prompt-sections.js'
import { readSettings, toEngineConfig } from './settings-view.js'
import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

// 数据层的出入口（设置页用）。判型逻辑不碰它们，但对外只暴露这一个模块，调用方少记一条路径。
export {
  readSettings as readRoutingSettings,
  applyPatch as patchRoutingSettings,
  toEngineConfig,
  collectAvailableModels,
  fromLegacyConfig,
} from './settings-view.js'

/** 设置里的默认值；`lib/index.js` 的 DEFAULTS 会带进来一份。 */
export const SUBAGENT_ROUTING_DEFAULTS = {
  enabled: false,
  /** 'off' 完全不判；'auto' 每轮都判；'once' 只在显式 /route、/jev 时判。 */
  mode: 'auto',
  provider: 'openrouter',
  endpoint: 'https://openrouter.ai/api/v1',
  apiPath: '/systemone',
  /** 写环境变量名（如 OPENROUTER_API_KEY）或直接写密钥；两者都支持。 */
  apiKeyEnv: 'OPENROUTER_API_KEY',
  model: 'jev-1.13',
  timeoutMs: 4000,
  stateChars: 1200,
}

/** 一次派发的记账上限，只用于界面/诊断，不参与判定。 */
const LEDGER_LIMIT = 200

/**
 * 纯逻辑工厂：不碰 ctx，方便单测直接驱动。
 *
 * @param {object} opts
 * @param {object} opts.routing 设置里的 `subagentRouting` 组（读的是活对象，改设置即时生效）
 * @param {object} [opts.log] 日志对象，默认 console
 */
export function createSubagentRouting({ routing, log = console, knownModel = null, resolveApiKey = null } = {}) {
  /** sessionId → { role, provider, model, reasoningEffort, at } | null（null = 本轮判为不派发） */
  const decisions = new Map()
  /** 最近若干次派发，供设置页/诊断读取。 */
  const ledger = []
  /** child 会话 id → 它的路由。面板详情按这个查（面板列的是子会话，不是父会话）。 */
  const childRoutes = new Map()

  const enabled = () => routing?.enabled === true

  /**
   * 判定日志（2026-12-15 补上）：设置里开了 `logging.dir` 就把每次判定写成 NDJSON
   * `verdicts.ndjson`，供 `lib/subagent-routing/replay.mjs` 离线回放、用真实分布调阈值。
   * 之前这两个设置项能存能读，但没有任何写日志的代码，开了也是空。写失败只提醒，不打断对话。
   * 只有 `logTurnText` 开着才记用户原话（已脱敏、截断）；否则只有判定本身。
   */
  async function writeVerdictLog(config, record) {
    const dir = typeof config.logDir === 'string' ? config.logDir : ''
    if (dir === '') return
    try {
      await mkdir(dir, { recursive: true })
      await appendFile(join(dir, 'verdicts.ndjson'), `${JSON.stringify(record)}\n`, 'utf8')
    } catch (error) {
      log.warn?.(`[dsh-everywhere] subagent-routing 判定日志写入失败：${error?.message ?? error}`)
    }
  }

  /** 把设置映射成判型模块认识的配置。每次都现算，所以改设置不用重载插件。 */
  function buildConfig() {
    // 走数据层同一份映射：设置页存下来的结构，和判型真正用的配置，不能是两套口径。
    return resolveConfig(toEngineConfig(readSettings(routing ?? {}), routing ?? {}))
  }

  /**
   * 一个会话的路由该记在哪个 key 下。
   *
   * 优先用子会话 header 里的 parentSession（那才是派发它的会话），找不到再沿
   * header 链往上走一层，最后退回自己的 id。判定（pre-step）与执行（request）
   * 必须用同一套候选顺序，否则会写在一个 id、查在另一个 id 上，表现为「判了但没生效」。
   */
  function keyFor(agent) {
    const seen = new Set()
    const queue = [agent?.session?.header?.parentSession, agent?.session?.id]
    while (queue.length > 0) {
      const id = queue.shift()
      if (typeof id !== 'string' || id === '' || seen.has(id)) continue
      seen.add(id)
      if (decisions.has(id)) return id
      const parent = agent?.session?.header?.parentSession
      if (typeof parent === 'string' && parent !== id) queue.push(parent)
      break
    }
    // 没有任何既有判定时，返回第一个可用候选：调用方据此判断「本轮没判过」。
    return typeof agent?.session?.header?.parentSession === 'string'
      ? agent.session.header.parentSession
      : (typeof agent?.session?.id === 'string' ? agent.session.id : undefined)
  }

  /** 判型：写下本轮该用哪个角色/模型。失败一律放行，不阻断对话。 */
  async function classifyTurn({ agent, messages, signal }) {
    if (!enabled()) return
    let config
    try {
      config = buildConfig()
    } catch (error) {
      // 设置填坏（比如 provider 写了个不存在的名字、密钥字段空着）：这一轮不判，
      // 原因进日志。绝不能因为一段可选功能把整轮对话打断。
      log.warn?.(`[dsh-everywhere] subagent-routing 设置不可用，本轮不判：${error?.message ?? error}`)
      return
    }
    if (config.mode === 'off') return
    if (signal?.aborted) return
    if (config.skipSubagentSessions && agent?.session?.header?.origin === 'subagent') return

    const trigger = findTrigger(messages, config)
    if (config.mode === 'once' && trigger === null) return

    const state = buildState(
      messages,
      agent?.cwd ?? process.cwd(),
      config.stateChars,
      config.redactPatterns,
      trigger?.task ?? '',
    )
    if (state === '') return

    let outcome
    try {
      // 注意 classify 调 resolveApiKey 时是**不带参数**的（它只要一个值）；
      // 之前写成了 `(name) => …`，于是 name 恒为 undefined → 永远“没有密钥”，
      // 切了明文密钥也判不了型（2026-12-14 实测：no API key for "sk-…"）。
      const keyName = config.apiKeyEnv
      const resolver = typeof resolveApiKey === 'function'
        ? () => resolveApiKey(keyName)
        : () => resolveApiKeyFrom(null, keyName, log)
      const verdict = await classify(config, state, log, resolver)
      outcome = decide(verdict, config)
    } catch (error) {
      // 超时、429、没密钥：这一轮不路由，原因进日志，绝不打断主流程。
      outcome = { action: 'error', reason: String(error?.message ?? error) }
    }

    const key = keyFor(agent)
    if (key === undefined) return
    await writeVerdictLog(config, {
      at: new Date().toISOString(),
      id: randomUUID(),
      session: agent?.session?.id ?? null,
      mode: config.mode,
      trigger: trigger?.action ?? null,
      ...(config.logTurnText ? { turn: state } : {}),
      action: outcome.action,
      reason: outcome.reason ?? null,
      confidence: outcome.confidence ?? null,
      route: outcome.route ?? null,
      role: outcome.role ?? null,
      model: outcome.model ?? null,
      usage: outcome.usage ?? null,
      latencyMs: outcome.latencyMs ?? null,
      answers: outcome.answers ?? null,
    })
    if (outcome.action === 'delegate') {
      decisions.set(key, {
        role: outcome.role,
        provider: outcome.route.provider,
        model: outcome.route.model,
        ...(typeof outcome.answers?.task_class?.value === 'string' ? { taskClass: outcome.answers.task_class.value } : {}),
        ...(outcome.route.reasoningEffort !== undefined ? { reasoningEffort: outcome.route.reasoningEffort } : {}),
        at: new Date().toISOString(),
      })
      log.info?.(`[dsh-everywhere] subagent-routing 判定 → ${outcome.role} (${outcome.route.provider}/${outcome.route.model})`)
    } else {
      // 撤回上一轮的路由：auto 模式下绝不沿用过期推荐。
      decisions.set(key, null)
      log.info?.(`[dsh-everywhere] subagent-routing 本轮不派发（${outcome.reason ?? outcome.action}）`)
    }
  }

  /** 记一条"这个子代理最后到底怎样了"。`applied`/`already` 才算真的生效。 */
  function record(agent, route, outcome, detail) {
    const childId = agent?.session?.id
    const entry = {
      role: route.role ?? '',
      provider: route.provider,
      model: route.model,
      outcome,
      ...(detail !== undefined ? { detail } : {}),
    }
    if (typeof childId === 'string' && childId !== '') {
      childRoutes.set(childId, entry)
      if (childRoutes.size > LEDGER_LIMIT) childRoutes.delete(childRoutes.keys().next().value)
    }
    ledger.push({ at: new Date().toISOString(), child: typeof childId === 'string' ? childId : '', ...entry })
    if (ledger.length > LEDGER_LIMIT) ledger.splice(0, ledger.length - LEDGER_LIMIT)
  }

  /**
   * 执行：在子代理**建好、还没走任何一步**的时候把它的模型定下来。
   *
   * 为什么不在 `agent/request` 上改：DSH 0.3.0 起那个 hook 只允许调整控制参数，
   * **改不了 provider/model**（升级指南原话："cannot change provider or model, or add,
   * change, or clear reasoning effort"）；而且官方明确「不要新增 `agent/request` 监听器」。
   * 它虽然还在（`runtime-types.ts` 里仍声明着），但拿它改模型是静默无效的——这比报错更坑。
   *
   * 官方时点：「Plugins must select provider, model, and optional explicit reasoning
   * effort **before prompt assembly**」，而 `assemble()` 在 `agent/pre-step` **之前**跑。
   * 所以 `agent/pre-step` 对外层会话已判定、子代理一创建就选，是唯一早得够的时点：
   * 父会话 pre-step（判型写入）→ 派发子代理 → `agent/created`（这里选模型）→ 它的第一步组装。
   *
   * 不做的事：不 await `agent.whenIdle()`（创建期监听器等它等于自己等自己）。
   */
  function adoptCreatedAgent(agent) {
    if (!enabled()) return { outcome: 'disabled' }
    const header = agent?.session?.header
    const depth = header?.delegationDepth
    const isSubagent = header?.origin === 'subagent' || (typeof depth === 'number' && depth >= 1)
    if (!isSubagent) return { outcome: 'not-subagent' }

    // 先看这个会话自己的选择（会话内的选择器写的）。没有条目 = auto，也就是历史行为。
    const key = keyFor(agent)
    const sessionSelection = readSettings(routing ?? {}).selection[key]
    const mode = sessionSelection?.mode ?? 'auto'
    if (mode === 'inherit') {
      // 明确要求"跟父会话一样"：什么都不改，也不记账成生效。
      record(agent, { role: '', provider: '', model: '' }, 'inherit')
      return { outcome: 'inherit' }
    }
    // manual → 用户选的模型；auto（或没有条目）→ 按任务类别路由。
    const route = mode === 'manual' && sessionSelection.provider !== '' && sessionSelection.model !== ''
      ? {
        role: '',
        provider: sessionSelection.provider,
        model: sessionSelection.model,
        ...(sessionSelection.reasoningEffort !== '' ? { reasoningEffort: sessionSelection.reasoningEffort } : {}),
      }
      : decisions.get(key)
    if (!route) return { outcome: 'no-decision' }

    let current
    try {
      current = typeof agent.model?.current === 'function' ? agent.model.current() : undefined
    } catch (error) {
      log.warn?.(`[dsh-everywhere] subagent-routing 读不到当前模型：${error?.message ?? error}`)
      current = undefined
    }
    const before = {
      provider: current?.provider ?? '',
      model: current?.model ?? '',
      reasoningEffort: current?.reasoningEffort ?? '',
    }
    const sameEffort = route.reasoningEffort === undefined
      ? current?.reasoningEffort === undefined
      : current?.reasoningEffort === route.reasoningEffort
    if (current && before.provider === route.provider && before.model === route.model && sameEffort) {
      record(agent, route, 'already')
      log.info?.(`[dsh-everywhere] subagent-routing 已是目标路由 ${before.provider}/${before.model}，跳过`)
      return { outcome: 'already' }
    }

    if (typeof agent.model?.select !== 'function') {
      record(agent, route, 'unavailable', '这个版本没有 agent.model.select')
      log.warn?.('[dsh-everywhere] subagent-routing 拿不到 agent.model.select，这个子代理按原模型跑')
      return { outcome: 'unavailable' }
    }

    // **先对目录**（2026-12-14 审计 B1）：DSH 0.3.0-rc.2 起，路由里写一个目录里没有的
    // provider/model，要么在选择时抛错、要么拖到第一轮请求才报「missing catalog entry」。
    // 两种都会表现成「路由没生效、也不知道为什么」。这里先问一句目录，不命中就记成
    // failed 并留下原因——面板上看得到，不用猜。
    let known = null
    try {
      known = typeof knownModel === 'function' ? knownModel(route.provider, route.model) : null
    } catch { known = null }
    if (known === false) {
      const reason = `当前模型目录里没有这个组合：${route.provider}/${route.model}`
      record(agent, route, 'failed', reason)
      log.warn?.(`[dsh-everywhere] subagent-routing 跳过选模型：${reason}`)
      return { outcome: 'failed', reason }
    }

    const selection = { provider: route.provider, model: route.model }
    if (route.reasoningEffort !== undefined) selection.reasoningEffort = route.reasoningEffort
    try {
      agent.model.select(selection)
    } catch (error) {
      const reason = String(error?.message ?? error)
      record(agent, route, 'failed', reason)
      log.warn?.(`[dsh-everywhere] subagent-routing 选模型失败，按原模型跑：${reason}`)
      return { outcome: 'failed', reason }
    }

    record(agent, route, 'applied')
    log.info?.(
      `[dsh-everywhere] subagent-routing 改写 ${before.provider || '-'}/${before.model || '-'}/${before.reasoningEffort || '-'}`
      + ` → ${route.provider}/${route.model}/${route.reasoningEffort ?? '-'}`,
    )
    return { outcome: 'applied' }
  }

  return {
    enabled,
    decisions,
    ledger,
    childRoutes,
    keyFor,
    classifyTurn,
    adoptCreatedAgent,
    /**
     * 面板详情用：这个子会话**真的**跑在哪个角色/模型上。
     *
     * 只回报生效过的（`applied` 改成功、`already` 本来就是这个路由）。切换失败或没赶上的
     * 一律返回 undefined——面板宁可空白，也不能显示一个没生效的模型名。
     */
    routeForChild(childId) {
      const entry = childRoutes.get(childId)
      if (!entry) return undefined
      if (entry.outcome !== 'applied' && entry.outcome !== 'already') return undefined
      return { role: entry.role, provider: entry.provider, model: entry.model }
    },
    /** 诊断用：连结果一起给（applied / already / failed / unavailable / no-decision …）。 */
    outcomeForChild(childId) {
      return childRoutes.get(childId)
    },
    /** 测试与后续界面用：直接预置一条判定。 */
    setDecision(sessionId, route) {
      decisions.set(sessionId, route)
    },
    /** 测试与后续界面用：清空。 */
    reset() {
      decisions.clear()
      ledger.length = 0
      childRoutes.clear()
    },
  }
}

/**
 * 校验一组设置。设置卡片用它——**和运行时判型同一套规则**，所以"卡片上存得下去"
 * 等价于"运行时用得起来"，不会出现存了却不生效的静默差。
 *
 * @param {object} input 候选设置
 * @returns {{ ok: true } | { ok: false, error: string }}
 */
export function validateSubagentRouting(input = {}) {
  try {
    resolveConfig({
      mode: input.mode,
      provider: input.provider,
      endpoint: input.endpoint,
      apiPath: input.apiPath,
      apiKeyEnv: input.apiKeyEnv,
      model: input.model,
      timeoutMs: input.timeoutMs,
      stateChars: input.stateChars,
    })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

/**
 * 挂到 Cordis 上下文。开关关着时两个钩子都直接放行，请求逐字段不变。
 *
 * @param {object} ctx Cordis 上下文
 * @param {object} opts
 * @param {object} opts.routing 活的设置对象（`settings.subagentRouting`）
 * @param {object} [opts.log]
 */
export function applySubagentRouting(ctx, { routing, log = console } = {}) {
  // 当前模型目录的快照（Set<"provider/model">）。用于选模型之前先对一遍目录：
  // 不命中就记 failed，而不是等 DSH 在请求前抛错。拿不到目录时保持 null（=不校验），
  // 与旧行为一致。刷新放在 pre-step（异步、天然低频），一分钟一次足够。
  let catalogModels = null
  let catalogAt = 0
  const refreshCatalog = async () => {
    try {
      const mc = ctx.get('modelController')
      if (!mc || typeof mc.catalog !== 'function') return
      const cat = await mc.catalog()
      const next = new Set()
      for (const group of cat?.groups ?? []) {
        for (const model of group.models ?? []) {
          if (group.id && model?.id) next.add(`${group.id}/${model.id}`)
        }
      }
      if (next.size > 0) catalogModels = next
      catalogAt = Date.now()
    } catch (error) {
      log.warn?.(`[dsh-everywhere] subagent-routing 读模型目录失败（跳过校验）：${error?.message ?? error}`)
    }
  }
  const engine = createSubagentRouting({
    routing,
    log,
    knownModel: (provider, model) => (catalogModels ? catalogModels.has(`${provider}/${model}`) : null),
    // 有 credentials 服务（DSH 的凭据库）时优先问它，再回退环境变量/明文密钥。
    resolveApiKey: (name) => resolveApiKeyFrom(ctx, name, log),
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      // 判型只看真正要进的那一步；被拒或中止的步骤不值得花一次判定。
      if (decision?.kind !== 'enter' || payload?.signal?.aborted) return decision
      if (routing?.enabled === true && Date.now() - catalogAt > 60000) await refreshCatalog()
      await engine.classifyTurn(payload)
    } catch (error) {
      log.warn?.(`[dsh-everywhere] subagent-routing 判型异常，本轮放行：${error?.message ?? error}`)
    }
    return decision
  })

  // 子代理一建好就把模型定下来。**不要再挂 `agent/request`**：0.3.0 起它改不了
  // provider/model（升级指南明确写着不要新增该监听器），挂了也是静默无效。
  ctx.on('agent/created', ({ agent } = {}) => {
    try {
      engine.adoptCreatedAgent(agent)
    } catch (error) {
      // 创建期监听器抛出会拖累整个创建流程，这里一律兜住：最坏结果是这个子代理按原模型跑。
      log.warn?.(`[dsh-everywhere] subagent-routing 接管子代理失败，按原模型继续：${error?.message ?? error}`)
    }
  })

  // 两段系统提示（902 角色、903 判定）。开关关着时它们的文案一律是空串，不渲染。
  registerPromptSections(ctx, engine, { log })

  return engine
}
