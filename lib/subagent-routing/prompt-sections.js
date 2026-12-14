/**
 * 两段系统提示（自 dsh-subagent-custom 并入）：
 *
 *   902  角色段   ——「你以什么身份做事」
 *   903  判定段   ——「这一轮被判成什么类别、跑在哪个模型上」
 *
 * 为什么走 `systemPrompt.section` 而不是往对话里插一条消息：
 *   插消息要 `@deepseek-ai/dsh-llm` 的用户消息工厂，而且会污染会话记录、让"这句话是谁说的"
 *   变模糊。section 是现成的缝，语义也对——它就是给系统提示加段落的。
 *
 * 为什么没有"只注入一次"的标记（张三 2026-12-13 的口径）：
 *   section 是**每次组装时重建**的，不是往对话里追加 ✗ ——所以根本不存在"注入了第二次"。
 *   只要求文案在每次重建时都成立。因此这里不藏任何状态，判断条件全部来自当次
 *   `AssembleContext.session` 与判定表；不适用就返回空串（按空文本准入规则不渲染）。
 *
 * 文案是**中文**、且不进 `i18n/`：`i18n/` 是给界面（人看）的，系统提示是给模型看的。
 * 这个插件里给模型看的注入（B 端、手机端那两段）本来就是中文，突然夹两段英文会让
 * 模型读到一份中英混杂的提示——那是理解成本，不是风格问题。
 */

/** 角色职责。一句话说清"这个身份该做什么、不该做什么"，不依赖上下文也能读通。 */
export const ROLE_DUTY = {
  junior: '做机械性改动——改名、格式化、样板代码、注释与文档字符串；规格明确，不需要设计判断。',
  implementer: '修一个有已知原因的缺陷；改动范围受控，不做顺手的大改。',
  researcher: '查事实、读代码、比较方案；不修改任何东西。',
  reviewer: '审已经存在的东西（变更集、diff、方案），指出缺陷并报告；不代改。',
  writer: '写或重写解释这项工作的文字——README、发布说明、CHANGELOG、面向用户的文档；除文字外不改别的。',
}

/** 这一段是不是在跟一个派发出去的子代理说话。 */
function subagentSession(context) {
  const session = context?.session
  return session?.header?.origin === 'subagent' ? session : undefined
}

/**
 * 角色段的文案。不适用就返回空串。
 *
 * @param {object} engine `createSubagentRouting` 的返回值
 * @param {object} context `AssembleContext`（`{ session?, scope?, signal? }`）
 */
export function roleTextFor(engine, context) {
  if (!engine?.enabled?.()) return ''
  const session = subagentSession(context)
  if (session === undefined) return ''
  const route = engine.decisions.get(engine.keyFor({ session }))
  const role = route?.role
  const duty = role === undefined ? undefined : ROLE_DUTY[role]
  if (duty === undefined) return ''
  return `你正在以子代理角色「${role}」工作：${duty}`
}

/**
 * 判定段的文案。不适用就返回空串。
 *
 * @param {object} engine
 * @param {object} context
 */
export function verdictTextFor(engine, context) {
  if (!engine?.enabled?.()) return ''
  const session = subagentSession(context)
  if (session === undefined) return ''
  const route = engine.decisions.get(engine.keyFor({ session }))
  if (!route) return ''
  // 模型名只在**真的换成功了**之后才说。
  //
  // `applied` = 我们改了；`already` = 它本来就是那个路由。其余（没赶上、版本不支持、
  // 切换失败）都没真正生效——这时只报任务类别，不报模型。宁可少说一句，
  // 也不能让模型和用户读到一句假话（2026-12-13 审计口径）。
  const childId = session.id
  const landed = typeof childId === 'string' && childId !== '' ? engine.childRoutes?.get?.(childId) : undefined
  const modelTookEffect = landed?.outcome === 'applied' || landed?.outcome === 'already'
  const parts = []
  if (typeof route.taskClass === 'string' && route.taskClass !== '') parts.push(`本轮任务类别：${route.taskClass}`)
  if (modelTookEffect) parts.push(`你这个子代理跑在 ${landed.provider}/${landed.model} 上`)
  if (parts.length === 0) return ''
  return `${parts.join('；')}。`
}

/**
 * 把两段挂到系统提示上。
 *
 * `order` 取 902 / 903：插件里现成的两段是 900（B 端）与 901（手机端），排在它们之后，
 * 不插到中间；判定段在角色段之后——先讲身份，再讲这一轮的情形，读起来才是一件件事。
 *
 * @param {object} ctx Cordis 上下文
 * @param {object} engine
 * @param {object} [opts]
 */
export function registerPromptSections(ctx, engine, { log = console } = {}) {
  if (typeof ctx?.inject !== 'function') return
  ctx.inject(['systemPrompt'], (spCtx) => {
    const sp = spCtx?.systemPrompt
    // 测试/无界面组合里可能没有这个服务；拿不到就只少两段提示，不能把插件带崩。
    if (!sp || typeof sp.section !== 'function') return
    try {
    sp.section({
      name: 'dsh-everywhere:subagent-role',
      order: 902,
      // 角色段文本来自设置里用户可改的前置提示词；必须关掉插值，
      // 否则用户写下 {{…}} 会让装配阶段直接失败（2026-12-14 DSH 0.3.0-rc.2 Cookbook）。
      interpolate: false,
      text: (context) => roleTextFor(engine, context),
      })
    sp.section({
      name: 'dsh-everywhere:subagent-verdict',
      order: 903,
      interpolate: false,
      text: (context) => verdictTextFor(engine, context),
      })
    } catch (error) {
      log.warn?.(`[dsh-everywhere] subagent-routing 提示段没挂上：${error?.message ?? error}`)
    }
  })
}
