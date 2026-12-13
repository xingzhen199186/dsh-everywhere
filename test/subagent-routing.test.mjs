/**
 * 子代理模型路由（自 dsh-subagent-custom 并入）的验收测试。
 *
 * 对着张三定的三条硬标志写：
 *   1. 开关关着 → 请求字段逐字段一致（这里断言的是同一个对象，强于逐字段相等）；
 *   2. 开关打开 → provider/model/reasoningEffort 被改成判定值，日志里看得见「改之前 → 改之后」；
 *   3. 两个插件同时启用 → 只改写一次，不叠加、不报错。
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
const ROUTE = { role: 'junior', provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }

/** 调用方原本传下来的请求配置。 */
const callerConfig = () => ({
  provider: 'deepseek',
  model: 'deepseek-v4',
  reasoningEffort: 'medium',
  temperature: 0.3,
})

/** 一个子代理 agent 的最小形状：够 keyFor 找到父会话。 */
const childOf = (parentSession, childId = 'child-1') => ({
  options: { subagentDepth: 1 },
  session: { id: childId, header: { origin: 'subagent', parentSession } },
})

test('默认关闭：SUBAGENT_ROUTING_DEFAULTS.enabled 是 false', () => {
  assert.equal(SUBAGENT_ROUTING_DEFAULTS.enabled, false)
})

test('开关关着：请求原样返回，是同一个对象（强于逐字段相等）', async () => {
  const engine = createSubagentRouting({ routing: { ...SUBAGENT_ROUTING_DEFAULTS }, log: makeLog() })
  engine.setDecision('s1', ROUTE)
  const config = callerConfig()
  const out = await engine.enforceRequest({ agent: childOf('s1') }, config)
  assert.equal(out, config, '关着时必须原样返回同一个对象')
  assert.deepEqual(out, callerConfig(), '逐字段未变')
  assert.equal(engine.ledger.length, 0, '关着时不许记账')
})

test('开关打开但本轮没有判定：仍然原样返回，不自作主张', async () => {
  const engine = createSubagentRouting({ routing: { ...SUBAGENT_ROUTING_DEFAULTS, enabled: true }, log: makeLog() })
  const config = callerConfig()
  const out = await engine.enforceRequest({ agent: childOf('s1') }, config)
  assert.equal(out, config)
})

test('开关打开且有判定：provider/model/reasoningEffort 被改写，日志有「→」', async () => {
  const log = makeLog()
  const engine = createSubagentRouting({ routing: { ...SUBAGENT_ROUTING_DEFAULTS, enabled: true }, log })
  engine.setDecision('s1', ROUTE)

  const out = await engine.enforceRequest({ agent: childOf('s1') }, callerConfig())

  assert.equal(out.provider, ROUTE.provider)
  assert.equal(out.model, ROUTE.model)
  assert.equal(out.reasoningEffort, ROUTE.reasoningEffort)
  assert.equal(out.temperature, 0.3, '与本功能无关的字段必须原样保留')

  const line = log.lines.find((l) => l.includes('改写'))
  assert.ok(line, '日志里必须有改写记录')
  assert.match(line, /deepseek\/deepseek-v4\/medium → opencode-go\/deepseek-v4\.1-flash\/high/)

  assert.equal(engine.ledger.length, 1)
  assert.equal(engine.ledger[0].role, 'junior')
  assert.equal(engine.ledger[0].provider, ROUTE.provider)
})

test('判定里没有 reasoningEffort：把调用方传的那个删掉，而不是留着旧的', async () => {
  const engine = createSubagentRouting({ routing: { ...SUBAGENT_ROUTING_DEFAULTS, enabled: true }, log: makeLog() })
  engine.setDecision('s1', { role: 'junior', provider: 'opencode-go', model: 'deepseek-v4.1-flash' })

  const out = await engine.enforceRequest({ agent: childOf('s1') }, callerConfig())

  assert.equal(out.provider, ROUTE.provider)
  assert.equal('reasoningEffort' in out, false, '不该留下调用方的 medium')
})

test('幂等：已经是目标路由时不再改写，只记一行跳过', async () => {
  const log = makeLog()
  const engine = createSubagentRouting({ routing: { ...SUBAGENT_ROUTING_DEFAULTS, enabled: true }, log })
  engine.setDecision('s1', ROUTE)

  const already = { provider: ROUTE.provider, model: ROUTE.model, reasoningEffort: ROUTE.reasoningEffort }
  const out = await engine.enforceRequest({ agent: childOf('s1') }, already)

  assert.equal(out, already, '已是目标值就当没发生过')
  assert.equal(engine.ledger.length, 0, '不许重复记账')
  assert.ok(log.lines.some((l) => l.includes('跳过重复改写')))
})

test('两个插件同时启用：只改写一次，最终值等于判定值（不叠加、不报错）', async () => {
  const log = makeLog()
  const engine = createSubagentRouting({ routing: { ...SUBAGENT_ROUTING_DEFAULTS, enabled: true }, log })
  engine.setDecision('s1', ROUTE)

  // 模拟旧插件（dsh-subagent-custom）先跑一遍：它把请求改成同一个判定值。
  const legacyRewrite = (config) => ({ ...config, ...ROUTE, role: undefined })

  const payload = { agent: childOf('s1') }
  const afterLegacy = legacyRewrite(callerConfig())
  const afterOurs = await engine.enforceRequest(payload, afterLegacy)

  assert.equal(afterOurs, afterLegacy, '第二遍不该再造一个新对象')
  assert.deepEqual(
    { provider: afterOurs.provider, model: afterOurs.model, reasoningEffort: afterOurs.reasoningEffort },
    { provider: ROUTE.provider, model: ROUTE.model, reasoningEffort: ROUTE.reasoningEffort },
  )
  assert.equal(engine.ledger.length, 0, '两个插件同开时，账只记一次（这次由旧插件记）')
  assert.equal(
    log.lines.filter((l) => l.includes('改写') && !l.includes('跳过')).length,
    0,
    '我们这一侧不该出现第二次实际改写（只允许出现「跳过重复改写」那一行）',
  )
})

test('判型：开关关着时一次都不判，也不写判定', async () => {
  const engine = createSubagentRouting({ routing: { ...SUBAGENT_ROUTING_DEFAULTS }, log: makeLog() })
  await engine.classifyTurn({ agent: { session: { id: 's1', header: {} } }, messages: [] })
  assert.equal(engine.decisions.size, 0)
})

test('判型：mode 为 off 时同样不写判定（即使总开关是开的）', async () => {
  const engine = createSubagentRouting({
    routing: { ...SUBAGENT_ROUTING_DEFAULTS, enabled: true, mode: 'off' },
    log: makeLog(),
  })
  await engine.classifyTurn({ agent: { session: { id: 's1', header: {} } }, messages: [] })
  assert.equal(engine.decisions.size, 0)
})

test('注册路径：开关关着时两个钩子都放行，pre-step 返回原 decision', async () => {
  const handlers = new Map()
  const ctx = { on: (name, fn) => handlers.set(name, fn) }
  const routing = { ...SUBAGENT_ROUTING_DEFAULTS }
  applySubagentRouting(ctx, { routing, log: makeLog() })

  assert.ok(handlers.has('agent/pre-step'))
  assert.ok(handlers.has('agent/request'))

  const decision = { kind: 'enter', messages: [] }
  const pre = await handlers.get('agent/pre-step')({ agent: { session: { id: 's1', header: {} } } }, async () => decision)
  assert.equal(pre, decision)

  const config = callerConfig()
  const req = await handlers.get('agent/request')({ agent: childOf('s1') }, async () => config)
  assert.equal(req, config)
})

test('注册路径：开关打开时，改写发生在真实注册的钩子里', async () => {
  const handlers = new Map()
  const ctx = { on: (name, fn) => handlers.set(name, fn) }
  const routing = { ...SUBAGENT_ROUTING_DEFAULTS, enabled: true }
  const engine = applySubagentRouting(ctx, { routing, log: makeLog() })
  engine.setDecision('s1', ROUTE)

  const out = await handlers.get('agent/request')({ agent: childOf('s1') }, async () => callerConfig())
  assert.equal(out.provider, ROUTE.provider)
  assert.equal(out.model, ROUTE.model)
})

// ---------------- 两段系统提示（902 角色 / 903 判定） ----------------

/** AssembleContext 的最小形状：真正实现里就是 `{ session?, scope?, signal? }`。 */
const assembleContext = (parentSession = 's1', childId = 'child-1') => ({
  session: childOf(parentSession, childId).session,
})

test('角色段：开关关着 → 空串（按空文本准入规则不渲染）', () => {
  const engine = createSubagentRouting({ routing: { ...SUBAGENT_ROUTING_DEFAULTS }, log: makeLog() })
  engine.setDecision('s1', ROUTE)
  assert.equal(roleTextFor(engine, assembleContext()), '')
})

test('角色段：不是子代理会话 → 空串', () => {
  const engine = createSubagentRouting({ routing: { ...SUBAGENT_ROUTING_DEFAULTS, enabled: true }, log: makeLog() })
  engine.setDecision('s1', ROUTE)
  assert.equal(roleTextFor(engine, { session: { id: 's1', header: { origin: 'user' } } }), '')
})

test('角色段：是子代理但本轮没有判定 → 空串', () => {
  const engine = createSubagentRouting({ routing: { ...SUBAGENT_ROUTING_DEFAULTS, enabled: true }, log: makeLog() })
  assert.equal(roleTextFor(engine, assembleContext()), '')
})

test('角色段：子代理 + 判定 → 出现角色名与该角色职责', () => {
  const engine = createSubagentRouting({ routing: { ...SUBAGENT_ROUTING_DEFAULTS, enabled: true }, log: makeLog() })
  engine.setDecision('s1', ROUTE)
  const text = roleTextFor(engine, assembleContext())
  assert.match(text, /「junior」/)
  assert.ok(text.includes(ROLE_DUTY.junior), '职责原文要带上')
})

test('判定段：出现任务类别与所跑的 provider/model', () => {
  const engine = createSubagentRouting({ routing: { ...SUBAGENT_ROUTING_DEFAULTS, enabled: true }, log: makeLog() })
  engine.setDecision('s1', { ...ROUTE, taskClass: 'mechanical' })
  const text = verdictTextFor(engine, assembleContext())
  assert.match(text, /本轮任务类别：mechanical/)
  assert.match(text, /opencode-go\/deepseek-v4\.1-flash/)
})

test('两段都是幂等的：连着取两次文本一字不差（不消耗任何状态）', () => {
  const engine = createSubagentRouting({ routing: { ...SUBAGENT_ROUTING_DEFAULTS, enabled: true }, log: makeLog() })
  engine.setDecision('s1', { ...ROUTE, taskClass: 'mechanical' })
  const ctxObj = assembleContext()
  assert.equal(roleTextFor(engine, ctxObj), roleTextFor(engine, ctxObj))
  assert.equal(verdictTextFor(engine, ctxObj), verdictTextFor(engine, ctxObj))
})

test('挂载：两段以 902 / 903 注册，且回调在真实参数形状下产出中文文案', () => {
  const sections = []
  const ctx = {
    on: () => {},
    inject: (deps, fn) => {
      assert.deepEqual(deps, ['systemPrompt'])
      fn({ systemPrompt: { section: (s) => sections.push(s) } })
    },
  }
  const engine = createSubagentRouting({
    routing: { ...SUBAGENT_ROUTING_DEFAULTS, enabled: true },
    log: makeLog(),
  })
  // 预置一条判定：模拟"父轮已经判完、子代理现在要组装它的第一次提示"
  engine.setDecision('s1', { ...ROUTE, taskClass: 'mechanical' })
  registerPromptSections(ctx, engine, { log: makeLog() })

  assert.equal(sections.length, 2)
  assert.deepEqual(sections.map((s) => s.name), [
    'dsh-everywhere:subagent-role',
    'dsh-everywhere:subagent-verdict',
  ])
  assert.deepEqual(sections.map((s) => s.order), [902, 903])
  // 回调的入参就是 AssembleContext；不是子代理时不出文本
  assert.equal(typeof sections[0].text({}), 'string')
  assert.equal(sections[0].text({}), '')
  // 子代理的第一次组装：能从 session 认出来，并读到父轮写下的判定
  const childContext = assembleContext()
  assert.match(sections[0].text(childContext), /「junior」/)
  assert.match(sections[1].text(childContext), /本轮任务类别：mechanical/)
})

test('面板详情：改写过的子会话能用 child id 查回它的角色与模型', async () => {
  const engine = createSubagentRouting({ routing: { ...SUBAGENT_ROUTING_DEFAULTS, enabled: true }, log: makeLog() })
  engine.setDecision('s1', ROUTE)
  await engine.enforceRequest({ agent: childOf('s1', 'child-9') }, callerConfig())

  const found = engine.routeForChild('child-9')
  assert.deepEqual(found, { role: 'junior', provider: ROUTE.provider, model: ROUTE.model })
  // 没派发过的会话：查不到就返回 undefined，页面那边据此什么都不显示（不编"未知模型"）
  assert.equal(engine.routeForChild('child-never'), undefined)
})
