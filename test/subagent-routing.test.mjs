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
  fromLegacyConfig,
} from '../lib/subagent-routing/index.js'
import { roleTextFor, verdictTextFor, registerPromptSections, ROLE_DUTY } from '../lib/subagent-routing/prompt-sections.js'
import { readSettings, applyPatch, toEngineConfig, collectAvailableModels } from '../lib/subagent-routing/settings-view.js'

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

// ---------------- 设置数据层（读 / 部分写 / 字段级校验 / 不变量） ----------------

/** 一份"出厂"的存储值：和 DEFAULTS 一致，包含密钥。 */
const storedBase = () => ({
  enabled: false,
  mode: 'auto',
  provider: 'openrouter',
  endpoint: 'https://openrouter.ai/api/v1',
  apiPath: '/systemone',
  apiKeyEnv: 'OPENROUTER_API_KEY',
  model: 'jev-1.13',
  timeoutMs: 4000,
  stateChars: 1200,
})

test('读：结构完整（档位 / 触发词 / 路由表 / 类别表 / 日志 / 分类器）', () => {
  const view = readSettings(storedBase())

  assert.equal(view.mode, 'auto')
  assert.equal(view.level, 'auto')
  assert.deepEqual(view.triggers, ['/route', '/jev'])

  assert.deepEqual(Object.keys(view.routes).sort(), ['implementer', 'junior', 'researcher', 'reviewer', 'writer'])
  assert.equal(view.routes.junior.provider, 'openrouter')
  assert.equal(view.routes.junior.model, 'qwen3.8-flash')
  assert.ok(view.routes.junior.description.length > 0, '角色要有一句话说明')
  assert.equal(typeof view.routes.junior.prompt, 'string', '前置提示词字段要在（可为空）')

  assert.equal(Object.keys(view.categories).length, 8)
  assert.equal(view.categories.mechanical.label, '机械性改动')
  assert.equal(view.categories.mechanical.role, 'junior')
  assert.ok(view.categories.mechanical.labelEn.startsWith('Rename'), '英文说明要在')

  assert.deepEqual(view.logging, { includeConversationText: false, dir: '' })
  assert.equal(view.classifier.model, 'jev-1.13')
  assert.equal(view.classifier.timeoutMs, 4000)
  assert.equal(view.classifier.stateChars, 1200)
})

test('读：密钥永不回显——只给"变量名"和"配了没配"', () => {
  const env = readSettings({ ...storedBase(), apiKeyEnv: 'OPENROUTER_API_KEY' })
  assert.equal(env.classifier.apiKeyEnvName, 'OPENROUTER_API_KEY')
  assert.equal(env.classifier.keyConfigured, true)
  assert.equal('apiKeyEnv' in env.classifier, false, '原始字段不许出现在返回里')

  const literal = readSettings({ ...storedBase(), apiKeyEnv: 'sk-or-v1-abcdef0123456789' })
  assert.equal(literal.classifier.apiKeyEnvName, '')
  assert.equal(literal.classifier.keyConfigured, true)
  assert.equal(JSON.stringify(literal).includes('sk-or-v1-abcdef0123456789'), false, '明文密钥不许出现在任何字段里')
})

test('写：部分更新只动传进来的那几项', () => {
  const before = storedBase()
  const out = applyPatch(before, { mode: 'once', level: 'careful' })

  assert.equal(out.ok, true)
  assert.equal(out.next.mode, 'once')
  assert.equal(out.next.level, 'careful')
  assert.equal(out.next.activeProfile, 'careful', '档位要摊给判型模块')
  assert.equal(out.next.apiKeyEnv, 'OPENROUTER_API_KEY', '没传的密钥保持不变')
  assert.equal(out.next.endpoint, before.endpoint, '没传的端点保持不变')
})

test('写：非法值给字段级错误，不是笼统 400', () => {
  const cases = [
    [{ mode: 'sometimes' }, 'mode', /off \/ once \/ auto/],
    [{ level: 'strict' }, 'level', /auto \/ careful/],
    [{ triggers: [] }, 'triggers', /至少留一个/],
    [{ triggers: ['route'] }, 'triggers.0', /必须以 \/ 开头/],
    [{ routes: { junior: { provider: 'openrouter', model: '' } } }, 'routes.junior.model', /缺模型名/],
    [{ routes: { junior: { provider: '', model: 'x' } } }, 'routes.junior.provider', /缺 provider/],
    [{ classifier: { timeoutMs: 10 } }, 'classifier.timeoutMs', /不得小于 50/],
    [{ classifier: { stateChars: 5 } }, 'classifier.stateChars', /不得小于 100/],
    [{ classifier: { endpoint: 'ftp://x' } }, 'classifier.endpoint', /http\(s\)/],
  ]
  for (const [patch, field, pattern] of cases) {
    const out = applyPatch(storedBase(), patch)
    assert.equal(out.ok, false, `${JSON.stringify(patch)} 应当被拒`)
    assert.equal(out.errors[0].field, field, `错误应指向 ${field}`)
    assert.match(out.errors[0].message, pattern)
  }
})

test('写：类别指向不存在的角色 → 明确报错', () => {
  const out = applyPatch(storedBase(), {
    categories: { mechanical: { label: '机械性改动', labelEn: 'x', role: 'ghost' } },
  })
  assert.equal(out.ok, false)
  assert.equal(out.errors[0].field, 'categories.mechanical.role')
  assert.match(out.errors[0].message, /角色「ghost」不存在/)
})

test('写：删角色时若还有类别指着它 → 拒绝并说清是哪几个（不自动回落）', () => {
  const seeded = applyPatch(storedBase(), {})
  assert.equal(seeded.ok, true)
  const routes = { ...seeded.next.routes }
  delete routes.junior

  const out = applyPatch(seeded.next, { routes })
  assert.equal(out.ok, false)
  assert.equal(out.errors[0].field, 'routes.junior')
  assert.match(out.errors[0].message, /还有 1 个类别指着它（mechanical）/)

  const moved = applyPatch(seeded.next, {
    categories: { ...seeded.next.categories, mechanical: { ...seeded.next.categories.mechanical, role: 'implementer' } },
  })
  assert.equal(moved.ok, true)
  const deleted = applyPatch(moved.next, { routes })
  assert.equal(deleted.ok, true)
  assert.equal('junior' in deleted.next.routes, false)
})

test('不变量：新类别同时进两个档位的允许清单，删掉时两边都去掉', () => {
  const seeded = applyPatch(storedBase(), {})
  const added = applyPatch(seeded.next, {
    categories: {
      ...seeded.next.categories,
      data_entry: { label: '录数据', labelEn: 'Fill in a spreadsheet', role: 'junior' },
    },
  })
  assert.equal(added.ok, true)
  assert.ok(added.next.profiles.auto.delegate.taskClass.includes('data_entry'), 'auto 要含新类别')
  assert.ok(added.next.profiles.careful.delegate.taskClass.includes('data_entry'), 'careful 也要含新类别')
  assert.deepEqual(added.next.profiles.careful.delegate.taskClass.filter((x) => x !== 'data_entry'), ['mechanical'],
    '既有归属不许被放宽')
  assert.equal(added.next.routeFor.data_entry, 'junior', '类别要摊成 routeFor')

  const categories = { ...added.next.categories }
  delete categories.data_entry
  const removed = applyPatch(added.next, { categories })
  assert.equal(removed.ok, true)
  assert.equal(removed.next.profiles.auto.delegate.taskClass.includes('data_entry'), false)
  assert.equal(removed.next.profiles.careful.delegate.taskClass.includes('data_entry'), false)
})

test('写：触发词与日志字段真的落到判型配置上', () => {
  const out = applyPatch(storedBase(), {
    triggers: ['/jev', '/delegate'],
    logging: { includeConversationText: true, dir: 'I:/tmp/jev-log' },
  })
  assert.equal(out.ok, true)
  const cfg = toEngineConfig(readSettings(out.next))
  assert.deepEqual(cfg.triggers, ['/jev', '/delegate'])
  assert.equal(cfg.logTurnText, true)
  assert.equal(cfg.logDir, 'I:/tmp/jev-log')
})

test('写：开了记录却没设目录 → 照存，但带一条提醒', () => {
  const out = applyPatch(storedBase(), { logging: { includeConversationText: true, dir: '' } })
  assert.equal(out.ok, true)
  assert.equal(out.next.__warnings.length, 1)
  assert.match(out.next.__warnings[0], /不会记录任何东西/)
})

test('兼容：老界面那套扁平字段既能读也能写', () => {
  const view = readSettings(storedBase())
  assert.equal(view.provider, 'openrouter', '扁平别名要在')
  assert.equal(view.timeoutMs, 4000)

  const out = applyPatch(storedBase(), { model: 'jev-1.14', timeoutMs: 6000 })
  assert.equal(out.ok, true)
  assert.equal(out.next.classifier.model, 'jev-1.14')
  assert.equal(out.next.classifier.timeoutMs, 6000)
})

test('兼容：密钥留空 = 沿用已保存的那一枚', () => {
  const out = applyPatch({ ...storedBase(), apiKeyEnv: 'sk-saved-key-123' }, { classifier: { model: 'jev-1.14', apiKeyEnv: '' } })
  assert.equal(out.ok, true)
  assert.equal(out.next.classifier.apiKeyEnv, 'sk-saved-key-123')
})

test('口径一致：数据层摊出来的配置，判型模块自己那一关也认', async () => {
  const { resolveConfig } = await import('../lib/subagent-routing/config.mjs')
  const view = readSettings(storedBase())
  const cfg = resolveConfig(toEngineConfig(view))

  assert.equal(cfg.mode, 'auto')
  assert.equal(cfg.activeProfile, 'auto')
  assert.deepEqual(Object.keys(cfg.routes).sort(), ['implementer', 'junior', 'researcher', 'reviewer', 'writer'])
  assert.equal(cfg.routeFor.mechanical, 'junior')
  assert.ok(Array.isArray(cfg.triggers) && cfg.triggers.includes('/route'))
})

// ---------------- 子代理模型白名单（角色下拉的选项来源） ----------------

test('白名单：转成下拉选项，label 是 provider/model', () => {
  const out = collectAvailableModels([
    { provider: 'openrouter', model: 'qwen3.8-flash' },
    { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
  ])
  assert.equal(out.availableModelsSource, 'ok')
  assert.deepEqual(out.availableModels, [
    { provider: 'openrouter', model: 'qwen3.8-flash', label: 'openrouter/qwen3.8-flash' },
    { provider: 'opencode-go', model: 'deepseek-v4.1-flash', label: 'opencode-go/deepseek-v4.1-flash' },
  ])
})

test('白名单：空数组 / 拿不到 / 脏数据 三种情况分开报，界面才知道该显示什么', () => {
  assert.equal(collectAvailableModels([]).availableModelsSource, 'empty')
  assert.equal(collectAvailableModels(undefined).availableModelsSource, 'unavailable')
  assert.equal(collectAvailableModels('nope').availableModelsSource, 'unavailable')

  // 缺字段的条目丢掉，剩下的照用；重复的合并
  const dirty = collectAvailableModels([
    { provider: 'openrouter', model: '' },
    { provider: '', model: 'x' },
    null,
    { provider: 'openrouter', model: 'qwen3.8-flash' },
    { provider: 'openrouter', model: 'qwen3.8-flash' },
  ])
  assert.equal(dirty.availableModelsSource, 'ok')
  assert.equal(dirty.availableModels.length, 1)
})

// ---------------- 会话内的子代理模型选择（inherit / auto / manual） ----------------

/** 造一个引擎，并在它的设置里预置某个会话的选择。 */
function engineWithSelection(sessionId, entry) {
  const routing = {
    ...SUBAGENT_ROUTING_DEFAULTS,
    enabled: true,
    selection: entry === null ? {} : { [sessionId]: entry },
  }
  const engine = createSubagentRouting({ routing, log: makeLog() })
  return engine
}

test('会话选择：inherit → 一个模型都不改（子代理沿用父会话）', () => {
  const engine = engineWithSelection('s1', { mode: 'inherit', provider: '', model: '', reasoningEffort: '' })
  engine.setDecision('s1', ROUTE)
  const { agent, selects } = makeAgent()

  assert.equal(engine.adoptCreatedAgent(agent).outcome, 'inherit')
  assert.equal(selects.length, 0, 'inherit 不许动子代理的模型')
  assert.equal(engine.routeForChild('child-1'), undefined, '没生效就不许在面板上显示模型')
})

test('会话选择：manual → 用用户选的那个模型，盖过任务类别的路由', () => {
  const engine = engineWithSelection('s1', {
    mode: 'manual', provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: '',
  })
  engine.setDecision('s1', ROUTE) // 类别路由指向别的模型
  const { agent, selects } = makeAgent()

  assert.equal(engine.adoptCreatedAgent(agent).outcome, 'applied')
  assert.deepEqual(selects, [{ provider: 'opencode-go', model: 'deepseek-v4.1-flash' }])
  assert.equal(engine.routeForChild('child-1').provider, 'opencode-go')
})

test('会话选择：manual 且带思考强度 → 一起写下去', () => {
  const engine = engineWithSelection('s1', {
    mode: 'manual', provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high',
  })
  const { agent, selects } = makeAgent()
  engine.adoptCreatedAgent(agent)
  assert.deepEqual(selects, [{ provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }])
})

test('会话选择：auto（或从没选过）→ 走任务类别路由，和并入前完全一致', () => {
  const auto = engineWithSelection('s1', { mode: 'auto', provider: '', model: '', reasoningEffort: '' })
  auto.setDecision('s1', ROUTE)
  const first = makeAgent()
  assert.equal(auto.adoptCreatedAgent(first.agent).outcome, 'applied')
  assert.deepEqual(first.selects, [{ provider: ROUTE.provider, model: ROUTE.model, reasoningEffort: ROUTE.reasoningEffort }])

  // 完全没有 selection 字段（老配置 / 没选过）
  const legacy = createSubagentRouting({ routing: { ...SUBAGENT_ROUTING_DEFAULTS, enabled: true }, log: makeLog() })
  legacy.setDecision('s1', ROUTE)
  const second = makeAgent()
  assert.equal(legacy.adoptCreatedAgent(second.agent).outcome, 'applied')
  assert.deepEqual(second.selects, [{ provider: ROUTE.provider, model: ROUTE.model, reasoningEffort: ROUTE.reasoningEffort }])
})

test('会话隔离：s1 选了 manual，s2 的子代理不受影响', () => {
  const engine = engineWithSelection('s1', {
    mode: 'manual', provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: '',
  })
  engine.setDecision('s1', ROUTE)
  engine.setDecision('s2', { ...ROUTE, provider: 'openrouter', model: 'qwen3.8-flash' })

  const one = makeAgent({ parentSession: 's1', childId: 'child-1' })
  const two = makeAgent({ parentSession: 's2', childId: 'child-2' })
  engine.adoptCreatedAgent(one.agent)
  engine.adoptCreatedAgent(two.agent)

  assert.equal(one.selects[0].provider, 'opencode-go', 's1 用自己的手动选择')
  assert.equal(two.selects[0].provider, 'openrouter', 's2 仍按它自己的类别路由')
})

test('写：selection 只动传进来的那个会话，别的会话一个字都不碰', () => {
  const seeded = applyPatch(storedBase(), {
    selection: { sessionId: 's1', mode: 'manual', provider: 'openrouter', model: 'qwen3.8-flash' },
  })
  assert.equal(seeded.ok, true)
  const both = applyPatch(seeded.next, {
    selection: { sessionId: 's2', mode: 'inherit' },
  })
  assert.equal(both.ok, true)
  assert.deepEqual(both.next.selection.s1, {
    mode: 'manual', provider: 'openrouter', model: 'qwen3.8-flash', reasoningEffort: '',
  })
  assert.equal(both.next.selection.s2.mode, 'inherit')

  // clear 只删这一条
  const cleared = applyPatch(both.next, { selection: { sessionId: 's1', mode: 'clear' } })
  assert.equal(cleared.ok, true)
  assert.equal('s1' in cleared.next.selection, false)
  assert.equal(cleared.next.selection.s2.mode, 'inherit')
})

test('写：selection 的非法值给字段级错误', () => {
  const bad = applyPatch(storedBase(), { selection: { sessionId: 's1', mode: 'sometimes' } })
  assert.equal(bad.ok, false)
  assert.equal(bad.errors[0].field, 'selection.mode')

  const noModel = applyPatch(storedBase(), { selection: { sessionId: 's1', mode: 'manual' } })
  assert.equal(noModel.ok, false)
  assert.equal(noModel.errors[0].field, 'selection.model')

  const noSession = applyPatch(storedBase(), { selection: { mode: 'auto' } })
  assert.equal(noSession.ok, false)
  assert.equal(noSession.errors[0].field, 'selection.sessionId')
})

test('读：selection 原样读回，脏数据按 auto 处理', () => {
  const view = readSettings({
    ...storedBase(),
    selection: { s1: { mode: 'manual', provider: 'a', model: 'b' }, s2: { mode: 'nonsense' } },
  })
  assert.equal(view.selection.s1.mode, 'manual')
  assert.equal(view.selection.s2.mode, 'auto')
})

test('从原插件导入：角色前置提示词、模型、类别指向、日志与分类器都搬过来', () => {
  const legacy = {
    mode: 'auto',
    activeProfile: 'careful',
    triggers: ['/route'],
    routes: {
      junior: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', prompt: '只做机械改动，不要顺手重构。' },
      reviewer: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', prompt: '只审不改。' },
    },
    routeFor: { mechanical: 'junior', review: 'reviewer' },
    logDir: 'D:/logs',
    logTurnText: true,
    endpoint: 'https://openrouter.ai/api/v1',
    apiPath: '/systemone',
    model: 'jev-1.13',
    timeoutMs: 4000,
    stateChars: 1200,
  }
  const imported = fromLegacyConfig(legacy)
  assert.equal(imported.mode, 'auto')
  assert.equal(imported.enabled, true)
  assert.equal(imported.level, 'careful')
  assert.deepEqual(imported.triggers, ['/route'])
  // **这就是用户问的“前置提示词”**：它在原插件的 routes.<角色>.prompt 里，必须搬过来。
  assert.equal(imported.routes.junior.prompt, '只做机械改动，不要顺手重构。')
  assert.equal(imported.routes.junior.model, 'deepseek-v4.1-flash')
  assert.equal(imported.routes.reviewer.prompt, '只审不改。')
  assert.equal(imported.categories.mechanical.role, 'junior')
  assert.equal(imported.logging.dir, 'D:/logs')
  assert.equal(imported.logging.includeConversationText, true)
  assert.equal(imported.classifier.model, 'jev-1.13')
})

test('从原插件导入：mode 为 off 时开关也是关的；没写的键不硬塞', () => {
  const imported = fromLegacyConfig({ mode: 'off' })
  assert.equal(imported.enabled, false)
  assert.equal(imported.mode, 'off')
  assert.equal(imported.routes, undefined)
  assert.equal(imported.classifier, undefined)
})

test('出厂自带角色前置提示词：新装用户五个角色都不是空白', () => {
  const view = readSettings({})
  const roles = ['junior', 'implementer', 'researcher', 'reviewer', 'writer']
  for (const role of roles) {
    assert.ok(view.routes[role], role + ' 应当在出厂角色里')
    assert.ok(String(view.routes[role].prompt || '').trim().length > 0, role + ' 应当自带前置提示词')
  }
  // 出厂提示词也要出现在“出厂值”里，否则「已覆盖 / 还原」会把它当成用户改过的。
  const defaultsView = readSettings({})
  assert.equal(defaultsView.routes.writer.prompt, view.routes.writer.prompt)
})

test('用户把提示词清空后，仍然能还原回出厂值', () => {
  const cleared = readSettings({ routes: { junior: { prompt: '' } } })
  const shipped = readSettings({})
  assert.ok(String(cleared.routes.junior.prompt).length > 0, '存的是空串时应当回落到出厂提示词')
  assert.equal(cleared.routes.junior.prompt, shipped.routes.junior.prompt)
})

test('先对目录：组合不在当前模型目录里 → 记 failed，不调 model.select', () => {
  const log = makeLog()
  const engine = createSubagentRouting({
    routing: { ...SUBAGENT_ROUTING_DEFAULTS, enabled: true },
    log,
    knownModel: () => false,
  })
  engine.setDecision('s1', ROUTE)
  const { agent, selects } = makeAgent()

  const result = engine.adoptCreatedAgent(agent)
  assert.equal(result.outcome, 'failed')
  assert.match(result.reason, /当前模型目录里没有这个组合/)
  assert.equal(selects.length, 0, '目录里没有就别去选')
  assert.equal(engine.ledger.at(-1).outcome, 'failed')
})

test('先对目录：组合在目录里（或目录未知）才照常选模型', () => {
  const inCatalog = createSubagentRouting({
    routing: { ...SUBAGENT_ROUTING_DEFAULTS, enabled: true },
    log: makeLog(),
    knownModel: () => true,
  })
  inCatalog.setDecision('s1', ROUTE)
  assert.equal(inCatalog.adoptCreatedAgent(makeAgent().agent).outcome, 'applied')

  const unknown = createSubagentRouting({
    routing: { ...SUBAGENT_ROUTING_DEFAULTS, enabled: true },
    log: makeLog(),
    knownModel: () => null,
  })
  unknown.setDecision('s1', ROUTE)
  assert.equal(unknown.adoptCreatedAgent(makeAgent().agent).outcome, 'applied')
})

test('明文密钥：视图不回显，但引擎配置与校验仍拿得到（保存不再报 apiKeyEnv must name …）', async () => {
  const { resolveConfig } = await import('../lib/subagent-routing/config.mjs')
  const raw = { ...storedBase(), apiKeyEnv: 'sk-or-v1-abc1234567890' }
  const view = readSettings(raw)
  // 对外视图仍然不回显密钥
  assert.equal('apiKeyEnv' in view.classifier, false, '视图里不能出现原始密钥字段')
  assert.equal(view.classifier.apiKeyEnvName, '', '看起来像密钥的值不能被当成环境变量名')
  // 摊成引擎配置时必须从原始存储里取回来
  const cfg = toEngineConfig(view, raw)
  assert.equal(cfg.apiKeyEnv, 'sk-or-v1-abc1234567890', '明文密钥要能进引擎配置')
  const resolved = resolveConfig(cfg)
  assert.equal(resolved.apiKeyEnv, 'sk-or-v1-abc1234567890')
})

test('判型：明文密钥会真的作为 Bearer 送出去（回调不带参数取密钥）', async () => {
  const origFetch = globalThis.fetch
  let auth = ''
  globalThis.fetch = async (url, init) => {
    auth = (init && init.headers && init.headers.authorization) || ''
    return { ok: true, json: async () => ({ answers: {} }) }
  }
  try {
    const engine = createSubagentRouting({
      routing: {
        ...SUBAGENT_ROUTING_DEFAULTS,
        enabled: true,
        mode: 'auto',
        classifier: {
          provider: 'openrouter', endpoint: 'https://openrouter.ai/api/v1', apiPath: '/systemone',
          model: 'jev-1.13', timeoutMs: 4000, stateChars: 1200, apiKeyEnv: 'sk-or-v1-test-1234567890',
        },
      },
      log: makeLog(),
    })
    await engine.classifyTurn({
      agent: { session: { id: 's1', header: {} } },
      messages: [{ role: 'user', content: '帮我把函数名 foo 改成 bar，只做重命名' }],
    })
    assert.equal(auth, 'Bearer sk-or-v1-test-1234567890', '明文密钥必须进 Authorization 头')
  } finally {
    globalThis.fetch = origFetch
  }
})

test('宽松档：七个有角色的类别都能派，普通置信度与中等爆炸半径不再被拦', async () => {
  const { decide } = await import('../lib/subagent-routing/verdict.mjs')
  const { resolveConfig } = await import('../lib/subagent-routing/config.mjs')
  const config = resolveConfig({ activeProfile: 'auto' })
  const build = (cls, conf, blast) => ({
    answers: {
      task_class: { value: cls, confidence: conf },
      effort: { value: 0.4 },
      blast_radius: { value: blast },
      needs_repo_context: { value: 0.1 },
      user_explicit: { value: 0.05 },
      risky: { value: 0 },
    },
    model: 'jev', usage: null, latencyMs: 1,
  })
  const pairs = [
    ['mechanical', 'junior'], ['bugfix', 'implementer'], ['feature_work', 'implementer'],
    ['refactor', 'implementer'], ['research', 'researcher'], ['review', 'reviewer'], ['documentation', 'writer'],
  ]
  for (const [cls, role] of pairs) {
    const d = decide(build(cls, 0.9, 1.6), config)
    assert.equal(d.action, 'delegate', cls + ' 应当派')
    assert.equal(d.role, role, cls + ' 应当派给 ' + role)
  }
  // meta_chat 没有角色，不该派
  assert.equal(decide(build('meta_chat', 0.9, 0.1), config).action, 'skip')
})

test('严格档不变：只派机械活，普通置信度仍被 0.85 门槛拦下', async () => {
  const { decide } = await import('../lib/subagent-routing/verdict.mjs')
  const { resolveConfig } = await import('../lib/subagent-routing/config.mjs')
  const config = resolveConfig({ activeProfile: 'careful' })
  const build = (cls, conf) => ({
    answers: {
      task_class: { value: cls, confidence: conf },
      effort: { value: 0.2 }, blast_radius: { value: 0.2 },
      needs_repo_context: { value: 0 }, user_explicit: { value: 0 }, risky: { value: 0 },
    },
    model: 'jev', usage: null, latencyMs: 1,
  })
  assert.equal(decide(build('documentation', 0.99), config).action, 'skip')
  assert.equal(decide(build('mechanical', 0.7), config).action, 'skip')
  assert.equal(decide(build('mechanical', 0.9), config).action, 'delegate')
})

test('置信度：标量低但类别分布分明 → 派；分布接近 → 不派', async () => {
  const { decide } = await import('../lib/subagent-routing/verdict.mjs')
  const { resolveConfig } = await import('../lib/subagent-routing/config.mjs')
  const config = resolveConfig({ activeProfile: 'auto' })
  const build = (value, confidence, probabilities) => ({
    answers: {
      task_class: { value, confidence, probabilities },
      effort: { value: 0.3 }, blast_radius: { value: 0.3 },
      needs_repo_context: { value: 0.1 }, user_explicit: { value: 0.1 }, risky: { value: 0.05 },
    },
    model: 'jev', usage: null, latencyMs: 1,
  })
  // 实测夹着闲聊的那句：confidence 0.53–0.61，但 documentation 0.59–0.66 对 meta_chat 0.30–0.36
  const clear = decide(build('documentation', 0.55, { documentation: 0.62, meta_chat: 0.34, research: 0.04 }), config)
  assert.equal(clear.action, 'delegate')
  assert.equal(clear.role, 'writer')
  // 两项几乎并列（0.42 对 0.40，差 0.02）→ 仍然犹豫，跳过
  const unsure = decide(build('documentation', 0.55, { documentation: 0.42, meta_chat: 0.40, research: 0.18 }), config)
  assert.equal(unsure.action, 'skip')
  // 所选类别概率不到一半（0.48）→ 不算分明，跳过
  assert.equal(decide(build('documentation', 0.55, { documentation: 0.48, meta_chat: 0.20, research: 0.32 }), config).action, 'skip')
  // 所选类别不是概率最高的那个 → 跳过
  assert.equal(decide(build('documentation', 0.55, { documentation: 0.2, meta_chat: 0.7, research: 0.1 }), config).action, 'skip')
})

test('置信度：严格档没有分布放行这条，仍只看标量 0.85', async () => {
  const { decide } = await import('../lib/subagent-routing/verdict.mjs')
  const { resolveConfig } = await import('../lib/subagent-routing/config.mjs')
  const config = resolveConfig({ activeProfile: 'careful' })
  const v = {
    answers: {
      task_class: { value: 'mechanical', confidence: 0.6, probabilities: { mechanical: 0.99, bugfix: 0.01 } },
      effort: { value: 0.2 }, blast_radius: { value: 0.2 },
      needs_repo_context: { value: 0 }, user_explicit: { value: 0 }, risky: { value: 0 },
    },
    model: 'jev', usage: null, latencyMs: 1,
  }
  assert.equal(config.profiles.careful.confidenceMarginMin, undefined)
  assert.equal(decide(v, config).action, 'skip')
})

test('决策档位真的透传给引擎：旧出厂 auto 升到新出厂，手工改过的阈值保留', async () => {
  const { resolveConfig } = await import('../lib/subagent-routing/config.mjs')
  const legacy = {
    enabled: true,
    classifier: { provider: 'openrouter', endpoint: 'https://openrouter.ai/api/v1', apiPath: '/systemone', model: 'jev-1.13', timeoutMs: 4000, stateChars: 1200, apiKeyEnv: 'sk-or-v1-test-1234567890' },
    profiles: {
      auto: {
        confidenceMin: 0.7,
        delegate: {
          taskClass: ['mechanical', 'bugfix', 'research', 'review', 'documentation'],
          effortMax: 1.5, blastRadiusMax: 1.5,
          maxNoul: { needs_repo_context: 0.5, user_explicit: 0.3, risky: 0.2 }, probabilityMax: {},
        },
      },
      careful: {
        confidenceMin: 0.85,
        delegate: {
          taskClass: ['mechanical'], effortMax: 0.5, blastRadiusMax: 0.5,
          maxNoul: { needs_repo_context: 0.2, user_explicit: 0.1, risky: 0.05 },
        },
      },
    },
  }
  const upgraded = resolveConfig(toEngineConfig(readSettings(legacy), legacy))
  assert.equal(upgraded.profiles.auto.confidenceMin, 0.7)
  assert.equal(upgraded.profiles.auto.confidenceMarginMin, 0.15)
  assert.equal(upgraded.profiles.auto.delegate.effortMax, 2)
  assert.equal(upgraded.profiles.auto.delegate.blastRadiusMax, 2)
  assert.ok(upgraded.profiles.auto.delegate.taskClass.includes('feature_work'))
  assert.ok(upgraded.profiles.auto.delegate.taskClass.includes('refactor'))
  // 用户手工改过的存储值不被“升级”覆盖，而且确实进了引擎配置
  const custom = structuredClone(legacy)
  custom.profiles.auto.confidenceMin = 0.66
  const customCfg = resolveConfig(toEngineConfig(readSettings(custom), custom))
  assert.equal(customCfg.profiles.auto.confidenceMin, 0.66)
})

test('保存设置：角色为空的类别移出允许清单，有角色的类别进入宽松档允许清单', () => {
  const raw = {
    enabled: true, mode: 'auto', level: 'auto',
    classifier: { provider: 'openrouter', endpoint: 'https://openrouter.ai/api/v1', apiPath: '/systemone', model: 'jev-1.13', timeoutMs: 4000, stateChars: 1200, apiKeyEnv: 'sk-or-v1-test-1234567890' },
    profiles: {
      auto: { confidenceMin: 0.7, delegate: { taskClass: ['mechanical', 'bugfix', 'research', 'review', 'documentation'], effortMax: 1.5, blastRadiusMax: 1.5 } },
      careful: { confidenceMin: 0.85, delegate: { taskClass: ['mechanical'], effortMax: 0.5, blastRadiusMax: 0.5 } },
    },
  }
  const view = readSettings(raw)
  const nextCategories = structuredClone(view.categories)
  nextCategories.documentation.role = ''
  const { selection: _omitSelection, ...draft } = view
  const result = applyPatch(raw, { ...draft, categories: nextCategories })
  assert.equal(result.ok, true, result.error)
  assert.equal(result.next.profiles.auto.delegate.taskClass.includes('documentation'), false, '不派发的类别不能留在宽松档允许清单里')
  assert.equal(result.next.profiles.auto.delegate.taskClass.includes('feature_work'), true, '有角色的类别要进宽松档允许清单')
  assert.equal(result.next.profiles.careful.delegate.taskClass.includes('feature_work'), false, '严格档不被放宽')
})

test('判定日志写到 logDir/verdicts.ndjson，可被离线回放读取', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const origFetch = globalThis.fetch
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ev-verdict-'))
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      model: 'jev-1.13',
      usage: { input_tokens: 10, output_tokens: 5 },
      answers: {
        task_class: {
          choice: 'documentation', confidence: 0.9,
          probabilities: { mechanical: 0.01, bugfix: 0.01, feature_work: 0.01, refactor: 0, research: 0.02, review: 0.05, documentation: 0.8, meta_chat: 0.1 },
        },
        effort: { score: 0.3, confidence: 0.9, probabilities: [0.7, 0.3, 0, 0] },
        blast_radius: { score: 0.3, confidence: 0.9, probabilities: [0.7, 0.3, 0, 0, 0] },
        needs_repo_context: { noul: 0.1 },
        user_explicit: { noul: 0.1 },
        risky: { noul: 0.05 },
      },
    }),
  })
  try {
    const engine = createSubagentRouting({
      routing: {
        ...SUBAGENT_ROUTING_DEFAULTS, enabled: true, mode: 'auto',
        classifier: { provider: 'openrouter', endpoint: 'https://openrouter.ai/api/v1', apiPath: '/systemone', model: 'jev-1.13', timeoutMs: 4000, stateChars: 1200, apiKeyEnv: 'sk-or-v1-test-1234567890' },
        logDir: dir, logTurnText: false,
      },
      log: makeLog(),
    })
    await engine.classifyTurn({
      agent: { session: { id: 's-log', header: {} } },
      messages: [{ role: 'user', content: '把这篇说明文档改得更清楚' }],
    })
    const text = await readFile(join(dir, 'verdicts.ndjson'), 'utf8')
    const lines = text.trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(lines.length, 1)
    assert.equal(lines[0].action, 'delegate')
    assert.equal(lines[0].role, 'writer')
    assert.equal(lines[0].session, 's-log')
    assert.equal(lines[0].turn, undefined, '没开 logTurnText 不该记录用户原话')
    assert.equal(lines[0].answers.task_class.value, 'documentation')
    assert.equal(typeof lines[0].confidence, 'number')
    const { replayRecord } = await import('../lib/subagent-routing/replay.mjs')
    const { resolveConfig } = await import('../lib/subagent-routing/config.mjs')
    const replayed = replayRecord(lines[0], resolveConfig({}))
    assert.equal(replayed.taskClass, 'documentation')
    assert.equal(replayed.changed, false)
  } finally {
    globalThis.fetch = origFetch
    await rm(dir, { recursive: true, force: true })
  }
})
