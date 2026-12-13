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
export function createSubagentRouting({ routing, log = console } = {}) {
  /** sessionId → { role, provider, model, reasoningEffort, at } | null（null = 本轮判为不派发） */
  const decisions = new Map()
  /** 最近若干次派发，供设置页/诊断读取。 */
  const ledger = []
  /** child 会话 id → 它的路由。面板详情按这个查（面板列的是子会话，不是父会话）。 */
  const childRoutes = new Map()

  const enabled = () => routing?.enabled === true

  /** 把设置映射成判型模块认识的配置。每次都现算，所以改设置不用重载插件。 */
  function buildConfig() {
    const r = routing ?? {}
    return resolveConfig({
      mode: r.mode ?? 'auto',
      provider: r.provider,
      endpoint: r.endpoint,
      apiPath: r.apiPath,
      apiKeyEnv: r.apiKeyEnv,
      model: r.model,
      timeoutMs: r.timeoutMs,
      stateChars: r.stateChars,
    })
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
      const verdict = await classify(config, state, log, (name) => resolveApiKeyFrom(null, name, log))
      outcome = decide(verdict, config)
    } catch (error) {
      // 超时、429、没密钥：这一轮不路由，原因进日志，绝不打断主流程。
      outcome = { action: 'error', reason: String(error?.message ?? error) }
    }

    const key = keyFor(agent)
    if (key === undefined) return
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

  /** 执行：把子代理请求改成判定的路由。 */
  async function enforceRequest(payload, config) {
    if (!enabled()) return config
    const agent = payload?.agent
    const depth = agent?.options?.subagentDepth
    if (typeof depth !== 'number' || depth < 1) return config

    const route = decisions.get(keyFor(agent))
    if (!route) return config

    const before = {
      provider: config.provider ?? '',
      model: config.model ?? '',
      reasoningEffort: config.reasoningEffort ?? '',
    }
    const sameEffort = route.reasoningEffort === undefined
      ? config.reasoningEffort === undefined
      : config.reasoningEffort === route.reasoningEffort
    if (before.provider === route.provider && before.model === route.model && sameEffort) {
      // 已经被改过一次（例如旧插件也在跑）：不再叠加，只记一行。
      log.info?.('[dsh-everywhere] subagent-routing 已是目标路由，跳过重复改写')
      return config
    }

    const overridden = { ...config, provider: route.provider, model: route.model }
    if (route.reasoningEffort !== undefined) overridden.reasoningEffort = route.reasoningEffort
    else delete overridden.reasoningEffort

    log.info?.(
      `[dsh-everywhere] subagent-routing 改写 ${before.provider}/${before.model}/${before.reasoningEffort || '-'}`
      + ` → ${route.provider}/${route.model}/${route.reasoningEffort ?? '-'}`,
    )
    ledger.push({
      at: new Date().toISOString(),
      role: route.role ?? '',
      provider: route.provider,
      model: route.model,
      child: agent?.session?.id ?? '',
    })
    const childId = agent?.session?.id
    if (typeof childId === 'string' && childId !== '') {
      childRoutes.set(childId, { role: route.role ?? '', provider: route.provider, model: route.model })
      if (childRoutes.size > LEDGER_LIMIT) childRoutes.delete(childRoutes.keys().next().value)
    }
    if (ledger.length > LEDGER_LIMIT) ledger.splice(0, ledger.length - LEDGER_LIMIT)
    return overridden
  }

  return {
    enabled,
    decisions,
    ledger,
    childRoutes,
    keyFor,
    classifyTurn,
    enforceRequest,
    /** 面板详情用：这个子会话跑在哪个角色/模型上；没有记录就返回 undefined。 */
    routeForChild(childId) {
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
  const engine = createSubagentRouting({ routing, log })

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      // 判型只看真正要进的那一步；被拒或中止的步骤不值得花一次判定。
      if (decision?.kind !== 'enter' || payload?.signal?.aborted) return decision
      await engine.classifyTurn(payload)
    } catch (error) {
      log.warn?.(`[dsh-everywhere] subagent-routing 判型异常，本轮放行：${error?.message ?? error}`)
    }
    return decision
  })

  ctx.on('agent/request', async (payload, next) => {
    const config = await next()
    try {
      return await engine.enforceRequest(payload, config)
    } catch (error) {
      log.warn?.(`[dsh-everywhere] subagent-routing 改写异常，原样放行：${error?.message ?? error}`)
      return config
    }
  })

  // 两段系统提示（902 角色、903 判定）。开关关着时它们的文案一律是空串，不渲染。
  registerPromptSections(ctx, engine, { log })

  return engine
}
