/**
 * 子代理模型路由（自 dsh-subagent-custom 并入）的验收测试。
 *
 * 2026-12-13 审计后改过契约：DSH 0.3.0 起 `agent/request` **改不了 provider/model**
 * （升级指南："cannot change provider or model, or add, change, or clear reasoning effort"，
 * 且明确要求不要新增该监听器）。所以改写从"请求层"挪到"子代理建成那一刻"：
 * `agent/created` → `agent.model.select(...)`，官方时点是「before prompt assembly」。
 *
 * 这份测试钉的正是新契约，外加一条防回归：**不许再注册 `agent/request`**。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  applySubagentRouting,
  createSubagentRouting,
  SUBAGENT_ROUTING_DEFAULTS,
} from '../lib/subagent-routing/index.js'
import { roleTextFor, verdictTextFor, registerPromptSections, ROLE_DUTY } from '../lib/subagent-routing/prompt-sections.js'

/** 收集日志，用来验证「改之前 → 改之后」确实被写出来。 */
function makeLog() {
  const lines = []
  return {
    lines,
    info: (m) => lines.push(String(m)),
    warn: (m) => lines.push(`WARN ${String(m)}`),
  }
}

/** 一条判定的形状（判定侧写进 Map 的就是这个）。 */
const ROUTE = { role: 'junior', provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high', taskClass: 'mechanical' }

/** 调用方原本传下来的路由。 */
const CALLER_ROUTE = { provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'medium' }

/**
 * 造一个 agent：`agent.model.current()/select()` 是 0.3.0 的真契约。
 * select 会把现值真的换掉，并记下每次调用的参数。
 */
function makeAgent({
  parentSession = 's1',
  childId = 'child-1',
  origin = 'subagent',
  current = CALLER_ROUTE,
  hasModel = true,
  selectThrows = null,
} = {}) {
  const selects = []
  const state = { current }
  const model = hasModel
    ? {
      current: () => state.current,
      select: (selection) => {
        if (selectThrows) throw new Error(selectThrows)
        selects.push(selection)
        state.current = selection
      },
    }
    : undefined
  return {
    selects,
    state,
    agent: {
      session: {
        id: childId,
        header: {
          origin,
          parentSession,
          delegationDepth: origin === 'subagent' ? 1 : 0,
        },
      },
      ...(model ? { model } : {}),
    },
  }
}

const engineOn = (log = makeLog()) => createSubagentRouting({
  routing: { ...SUBAGENT_ROUTING_DEFAULTS, enabled: true },
  log,
})

test('默认关闭：SUBAGENT_ROUTING_DEFAULTS.enabled 是 false', () => {
  assert.equal(SUBAGENT_ROUTING_DEFAULTS.enabled, false)
})

test('开关关着：一个子代理都不接管，model.select 一次都不调', () => {
  const engine = createSubagentRouting({ routing: { ...SUBAGENT_ROUTING_DEFAULTS }, log: makeLog() })
  engine.setDecision('s1', ROUTE)
  const { agent, selects } = makeAgent()

  assert.equal(engine.adoptCreatedAgent(agent).outcome, 'disabled')
  assert.equal(selects.length, 0)
  assert.equal(engine.ledger.length, 0)
})

test('开关打开但这一轮没判定：不接管，也不乱选模型', () => {
  const engine = engineOn()
  const { agent, selects } = makeAgent()

  assert.equal(engine.adoptCreatedAgent(agent).outcome, 'no-decision')
  assert.equal(selects.length, 0)
})

test('父会话（不是子代理）绝不动它的模型', () => {
  const engine = engineOn()
  engine.setDecision('s1', ROUTE)
  const { agent, selects } = makeAgent({ origin: 'user', childId: 's1', parentSession: undefined })

  assert.equal(engine.adoptCreatedAgent(agent).outcome, 'not-subagent')
  assert.equal(selects.length, 0)
})

test('子代理建成时：model.select 收到判定的 provider/model/reasoningEffort', () => {
  const log = makeLog()
  const engine = engineOn(log)
  engine.setDecision('s1', ROUTE)
  const { agent, selects } = makeAgent()

  assert.equal(engine.adoptCreatedAgent(agent).outcome, 'applied')
  assert.deepEqual(selects, [{ provider: ROUTE.provider, model: ROUTE.model, reasoningEffort: ROUTE.reasoningEffort }])

  const line = log.lines.find((l) => l.includes('改写'))
  assert.ok(line, '日志里必须有改写记录')
  assert.match(line, /deepseek\/deepseek-v4\/medium → opencode-go\/deepseek-v4\.1-flash\/high/)
})

test('判定里没有 reasoningEffort：选择里就不带这一项，也不保留调用方的旧值', () => {
  const engine = engineOn()
  engine.setDecision('s1', { role: 'junior', provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
  const { agent, selects } = makeAgent()

  engine.adoptCreatedAgent(agent)
  assert.deepEqual(selects, [{ provider: 'opencode-go', model: 'deepseek-v4.1-flash' }])
  assert.equal('reasoningEffort' in selects[0], false)
})

test('已经是目标路由：不再 select 一次，记为 already', () => {
  const engine = engineOn()
  engine.setDecision('s1', ROUTE)
  const { agent, selects } = makeAgent({
    current: { provider: ROUTE.provider, model: ROUTE.model, reasoningEffort: ROUTE.reasoningEffort },
  })

  assert.equal(engine.adoptCreatedAgent(agent).outcome, 'already')
  assert.equal(selects.length, 0)
  assert.equal(engine.outcomeForChild('child-1').outcome, 'already')
})

test('版本里没有 agent.model.select：如实记 unavailable，不假装改过', () => {
  const engine = engineOn()
  engine.setDecision('s1', ROUTE)
  const { agent } = makeAgent({ hasModel: false })

  assert.equal(engine.adoptCreatedAgent(agent).outcome, 'unavailable')
  assert.equal(engine.outcomeForChild('child-1').outcome, 'unavailable')
  assert.equal(engine.routeForChild('child-1'), undefined, '没生效就不许在面板上显示模型')
})

test('切换抛错：记为 failed，面板照样不显示模型', () => {
  const log = makeLog()
  const engine = engineOn(log)
  engine.setDecision('s1', ROUTE)
  const { agent } = makeAgent({ selectThrows: 'route rejected' })

  const result = engine.adoptCreatedAgent(agent)
  assert.equal(result.outcome, 'failed')
  assert.match(result.reason, /route rejected/)
  assert.equal(engine.outcomeForChild('child-1').outcome, 'failed')
  assert.equal(engine.routeForChild('child-1'), undefined)
  assert.ok(log.lines.some((l) => l.includes('选模型失败')))
})

test('面板详情：只回报真的生效过的子会话', () => {
  const engine = engineOn()
  engine.setDecision('s1', ROUTE)
  const { agent } = makeAgent({ childId: 'child-9' })
  engine.adoptCreatedAgent(agent)

  assert.deepEqual(engine.routeForChild('child-9'), {
    role: 'junior', provider: ROUTE.provider, model: ROUTE.model,
  })
  assert.equal(engine.routeForChild('child-never'), undefined)
})

// ---------------- 注册路径（防回归的重点） ----------------

/** 记下 apply 里注册了哪些事件。 */
function makeCtx() {
  const handlers = new Map()
  return {
    handlers,
    ctx: {
      on: (name, fn) => handlers.set(name, fn),
      inject: () => {},
    },
  }
}

test('注册的是 agent/pre-step + agent/created，**不是** agent/request', () => {
  const { ctx, handlers } = makeCtx()
  applySubagentRouting(ctx, { routing: { ...SUBAGENT_ROUTING_DEFAULTS }, log: makeLog() })

  assert.ok(handlers.has('agent/pre-step'), '判型要挂在 pre-step')
  assert.ok(handlers.has('agent/created'), '改写要挂在 created')
  // 0.3.0 起 agent/request 改不了模型；挂了就是静默无效，所以不许再挂。
  assert.equal(handlers.has('agent/request'), false, 'agent/request 已在 0.3.0 失能，不许再注册')
})

test('注册路径：created 回调真的会调 model.select', () => {
  const { ctx, handlers } = makeCtx()
  const routing = { ...SUBAGENT_ROUTING_DEFAULTS, enabled: true }
  const engine = applySubagentRouting(ctx, { routing, log: makeLog() })
  engine.setDecision('s1', ROUTE)

  const { agent, selects } = makeAgent()
  handlers.get('agent/created')({ agent })

  assert.deepEqual(selects, [{ provider: ROUTE.provider, model: ROUTE.model, reasoningEffort: ROUTE.reasoningEffort }])
})

test('注册路径：created 回调里抛错也不能把创建流程带崩', () => {
  const { ctx, handlers } = makeCtx()
  const routing = { ...SUBAGENT_ROUTING_DEFAULTS, enabled: true }
  const engine = applySubagentRouting(ctx, { routing, log: makeLog() })
  engine.setDecision('s1', ROUTE)
  const broken = { session: { id: 'child-x', header: { origin: 'subagent', parentSession: 's1', delegationDepth: 1 } }, get model() { throw new Error('boom') } }

  assert.doesNotThrow(() => handlers.get('agent/created')({ agent: broken }))
})

test('注册路径：开关关着时 pre-step 原样放行', async () => {
  const { ctx, handlers } = makeCtx()
  const routing = { ...SUBAGENT_ROUTING_DEFAULTS }
  applySubagentRouting(ctx, { routing, log: makeLog() })

  const decision = { kind: 'enter', messages: [] }
  const out = await handlers.get('agent/pre-step')({ agent: makeAgent().agent }, async () => decision)
  assert.equal(out, decision)
})

// ---------------- 两段系统提示（902 角色 / 903 判定） ----------------

const assembleContext = (parentSession = 's1', childId = 'child-1', origin = 'subagent') => ({
  session: { id: childId, header: { origin, parentSession, delegationDepth: origin === 'subagent' ? 1 : 0 } },
})

test('角色段：开关关着 → 空串', () => {
  const engine = createSubagentRouting({ routing: { ...SUBAGENT_ROUTING_DEFAULTS }, log: makeLog() })
  engine.setDecision('s1', ROUTE)
  assert.equal(roleTextFor(engine, assembleContext()), '')
})

test('角色段：不是子代理 → 空串', () => {
  const engine = engineOn()
  engine.setDecision('s1', ROUTE)
  assert.equal(roleTextFor(engine, assembleContext('s1', 's1', 'user')), '')
})

test('角色段：子代理 + 判定 → 出现角色名与该角色职责', () => {
  const engine = engineOn()
  engine.setDecision('s1', ROUTE)
  const text = roleTextFor(engine, assembleContext())
  assert.match(text, /「junior」/)
  assert.ok(text.includes(ROLE_DUTY.junior))
})

test('判定段：模型还没换成时，只说任务类别，**不说模型**', () => {
  const engine = engineOn()
  engine.setDecision('s1', ROUTE)
  // 注意：这里没有 adoptCreatedAgent，等于"还没换上"
  const text = verdictTextFor(engine, assembleContext())
  assert.match(text, /本轮任务类别：mechanical/)
  assert.doesNotMatch(text, /跑在/)
})

test('判定段：真的换成功之后才写模型名', () => {
  const engine = engineOn()
  engine.setDecision('s1', ROUTE)
  engine.adoptCreatedAgent(makeAgent().agent)

  const text = verdictTextFor(engine, assembleContext())
  assert.match(text, /本轮任务类别：mechanical/)
  assert.match(text, /opencode-go\/deepseek-v4\.1-flash/)
})

test('判定段：切换失败时只报类别，不报那个没生效的模型', () => {
  const engine = engineOn()
  engine.setDecision('s1', ROUTE)
  engine.adoptCreatedAgent(makeAgent({ selectThrows: 'nope' }).agent)

  const text = verdictTextFor(engine, assembleContext())
  assert.match(text, /本轮任务类别：mechanical/)
  assert.doesNotMatch(text, /跑在/)
})

test('两段都是幂等的：连着取两次一字不差', () => {
  const engine = engineOn()
  engine.setDecision('s1', ROUTE)
  engine.adoptCreatedAgent(makeAgent().agent)
  const ctxObj = assembleContext()
  assert.equal(roleTextFor(engine, ctxObj), roleTextFor(engine, ctxObj))
  assert.equal(verdictTextFor(engine, ctxObj), verdictTextFor(engine, ctxObj))
})

test('挂载：两段以 902 / 903 注册', () => {
  const sections = []
  const ctx = {
    on: () => {},
    inject: (deps, fn) => {
      assert.deepEqual(deps, ['systemPrompt'])
      fn({ systemPrompt: { section: (s) => sections.push(s) } })
    },
  }
  const engine = engineOn()
  engine.setDecision('s1', ROUTE)
  registerPromptSections(ctx, engine, { log: makeLog() })

  assert.deepEqual(sections.map((s) => s.name), [
    'dsh-everywhere:subagent-role',
    'dsh-everywhere:subagent-verdict',
  ])
  assert.deepEqual(sections.map((s) => s.order), [902, 903])
  assert.equal(sections[0].text({}), '')
  const childContext = assembleContext()
  assert.match(sections[0].text(childContext), /「junior」/)
})

// ---------------- 判型本身 ----------------

test('判型：开关关着时一次都不判', async () => {
  const engine = createSubagentRouting({ routing: { ...SUBAGENT_ROUTING_DEFAULTS }, log: makeLog() })
  await engine.classifyTurn({ agent: { session: { id: 's1', header: {} } }, messages: [] })
  assert.equal(engine.decisions.size, 0)
})

test('判型：mode 为 off 时同样不写判定', async () => {
  const engine = createSubagentRouting({
    routing: { ...SUBAGENT_ROUTING_DEFAULTS, enabled: true, mode: 'off' },
    log: makeLog(),
  })
  await engine.classifyTurn({ agent: { session: { id: 's1', header: {} } }, messages: [] })
  assert.equal(engine.decisions.size, 0)
})
