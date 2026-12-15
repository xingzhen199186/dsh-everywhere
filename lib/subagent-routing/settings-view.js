import { DEFAULT_PROFILES, DEFAULT_QUESTIONS, DEFAULT_ROLE_PROMPTS } from './config.mjs'

/**
 * 子代理模型路由的**设置数据层**（自 dsh-subagent-custom 并入后补齐）。
 *
 * 干什么：把判型配置里那些本来只存在于代码默认值中的东西（决策档位、触发词、
 * 路由表、任务类别表、日志开关、分类器高级参数）变成**可读、可局部改、有校验**的数据。
 * 界面那半边由别人接，这里只负责"读出来是什么样""写进去合不合法"。
 *
 * 两条设计决定，先写清楚免得后来人误解：
 *
 * 1. **存储只有一处**：全部落在 `settings.subagentRouting` 里，读的时候叠在模块默认值之上。
 *    不另开配置文件、不在别处留第二份真相——两份真相必然漂移。
 *
 * 2. **删角色时明确报错，不自动回落**（张三给的两个选项里选这个）。
 *    理由：类别指向哪个角色，决定的是"这个任务交给哪个模型"。自动回落到 `defaultRoute`
 *    等于**悄悄换了模型**——用户删掉一个角色，以为只是少了一个选项，实际某些任务从此
 *    跑在另一个模型上，而且没有任何提示。这种"半坏状态"最难查。宁可保存失败、说清
 *    "还有 N 个类别指着它"，让用户先改类别再删角色。
 */

/** 角色的出厂说明（一句话讲清"这个身份做什么"）。 */
export const ROLE_DESCRIPTIONS = {
  junior: '机械性改动：改名、格式化、样板代码、注释与文档字符串',
  implementer: '修一个原因已知的缺陷，改动范围受控',
  researcher: '查事实、读代码、比较方案，不改东西',
  reviewer: '审已经存在的东西，指出缺陷并报告，不代改',
  writer: '写或重写解释这项工作的文字',
}

/** 任务类别的中文名（英文说明在 `questions.task_class.criteria` 里）。 */
export const CATEGORY_LABELS = {
  mechanical: '机械性改动',
  bugfix: '修缺陷',
  feature_work: '做功能',
  refactor: '重构',
  research: '调研',
  review: '评审',
  documentation: '写文档',
  meta_chat: '闲聊与规划',
}

/** 决策档位的中文名。 */
export const LEVEL_LABELS = {
  auto: '宽松（多数任务都派）',
  careful: '更严格（只派机械活）',
}

const ID_RE = /^[a-z][a-z0-9_]*$/
const PROVIDERS = ['bai', 'openrouter', 'typesafe']

/** 把可能的 null/undefined/脏值收成对象，避免每处都写一遍防御。 */
const obj = (value) => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {})
const str = (value) => (typeof value === 'string' ? value : '')

/**
 * 2026-12-15：旧版把整份出厂 profiles 原样存进了 settings.json（auto：0.7 / 1.5 / 1.5 / 5 类）。
 * 新出厂值改过以后，如果原样把旧存储喂给引擎，新值永远不会生效。下面这份是旧出厂 auto 的
 * 指纹：只有存储仍然与它一模一样时才换成新出厂；用户手工改过的值原样保留。
 */
const LEGACY_AUTO = {
  confidenceMin: 0.7,
  effortMax: 1.5,
  blastRadiusMax: 1.5,
  taskClass: ['mechanical', 'bugfix', 'research', 'review', 'documentation'],
}

/**
 * 存储里的 profiles → 引擎该用的 profiles（旧的出厂 auto 升级成新出厂；其余原样）。
 * 不写盘；下一次保存设置时会顺带把升级后的值存下去。
 */
function effectiveProfiles(stored) {
  const profiles = obj(stored)
  if (Object.keys(profiles).length === 0) return structuredClone(DEFAULT_PROFILES)
  const auto = obj(profiles.auto)
  const del = obj(auto.delegate)
  const list = Array.isArray(del.taskClass) ? del.taskClass.map(String) : []
  const legacyAuto = auto.confidenceMin === LEGACY_AUTO.confidenceMin
    && auto.confidenceMarginMin === undefined
    && del.effortMax === LEGACY_AUTO.effortMax
    && del.blastRadiusMax === LEGACY_AUTO.blastRadiusMax
    && list.length === LEGACY_AUTO.taskClass.length
    && LEGACY_AUTO.taskClass.every((name) => list.includes(name))
  return {
    ...structuredClone(profiles),
    ...(legacyAuto ? { auto: structuredClone(DEFAULT_PROFILES.auto) } : {}),
  }
}

/**
 * 读：返回**完整可编辑结构**。
 *
 * @param {object} raw `settings.subagentRouting`（可能只有 9 个卡片字段，也可能什么都没有）
 * @returns {object} 见文件顶部示例
 */
export function readSettings(raw = {}) {
  const stored = obj(raw)
  const routes = {}
  const storedRoutes = obj(stored.routes)
  const baseRoutes = obj(storedRoutes)
  // 路由表：默认五个角色，存过的覆盖上去。
  const roles = new Set([...Object.keys(DEFAULT_ROLE_SEED), ...Object.keys(baseRoutes)])
  for (const role of roles) {
    const one = obj(baseRoutes[role])
    const seed = DEFAULT_ROLE_SEED[role] ?? { provider: '', model: '' }
    routes[role] = {
      provider: str(one.provider) || seed.provider,
      model: str(one.model) || seed.model,
      description: str(one.description) || ROLE_DESCRIPTIONS[role] || '',
      // 出厂提示词：用户自己写的优先；没写过就给这一份，不让新装用户面对空白。
      prompt: str(one.prompt) || DEFAULT_ROLE_PROMPTS[role] || '',
    }
  }

  // 任务类别表：默认八个类别，存过的覆盖上去。
  const storedCategories = obj(stored.categories)
  const categories = {}
  const classNames = new Set([...Object.keys(CATEGORY_LABELS), ...Object.keys(storedCategories)])
  for (const name of classNames) {
    const one = obj(storedCategories[name])
    categories[name] = {
      label: str(one.label) || CATEGORY_LABELS[name] || name,
      labelEn: str(one.labelEn) || str(DEFAULT_ENGLISH[name]),
      role: str(one.role) || str(DEFAULT_CATEGORY_ROLE[name]),
    }
  }

  const classifier = obj(stored.classifier)
  // 老版本把分类器字段直接存在顶层，这里一并认。
  const key = str(classifier.apiKeyEnv) || str(stored.apiKeyEnv)
  const looksLikeEnvName = /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)
  // 会话内的子代理模型选择（选择器写、改写链读）。按会话 id 存，互不影响。
  const selection = {}
  for (const [sessionId, one] of Object.entries(obj(stored.selection))) {
    const entry = obj(one)
    const mode = str(entry.mode)
    selection[sessionId] = {
      mode: mode === 'inherit' || mode === 'manual' ? mode : 'auto',
      provider: str(entry.provider),
      model: str(entry.model),
      reasoningEffort: str(entry.reasoningEffort),
    }
  }
  // 老界面（钱六那一版）读的是扁平字段；过渡期两套都给，值同源，不会漂移。
  const flat = {
    provider: str(classifier.provider) || str(stored.provider) || 'openrouter',
    endpoint: str(classifier.endpoint) || str(stored.endpoint) || 'https://openrouter.ai/api/v1',
    apiPath: str(classifier.apiPath) || str(stored.apiPath) || '/systemone',
    model: str(classifier.model) || str(stored.model) || 'jev-1.13',
    timeoutMs: Number.isFinite(classifier.timeoutMs) ? classifier.timeoutMs : (Number.isFinite(stored.timeoutMs) ? stored.timeoutMs : 4000),
    stateChars: Number.isFinite(classifier.stateChars) ? classifier.stateChars : (Number.isFinite(stored.stateChars) ? stored.stateChars : 1200),
  }

  return {
    enabled: stored.enabled === true,
    mode: str(stored.mode) || 'auto',
    level: str(stored.level) || 'auto',
    // 决策档位（含阈值与允许清单）也给界面/引擎一份：engine 要拿它做判定，
    // 之前 toEngineConfig 没把它传下去，用户改过的阈值与同步过的允许清单在运行时全不生效。
    profiles: effectiveProfiles(stored.profiles),
    triggers: Array.isArray(stored.triggers) && stored.triggers.length > 0
      ? stored.triggers.map((one) => str(one)).filter((one) => one !== '')
      : ['/route', '/jev'],
    routes,
    categories,
    logging: {
      includeConversationText: stored.logTurnText === true,
      dir: str(stored.logDir),
    },
    /** 会话 id → { mode, provider, model, reasoningEffort }；没有条目 = 按 auto（历史行为）。 */
    selection,
    classifier: {
      provider: flat.provider,
      endpoint: flat.endpoint,
      apiPath: flat.apiPath,
      model: flat.model,
      timeoutMs: flat.timeoutMs,
      stateChars: flat.stateChars,
      // 密钥永不回显：只给"是不是环境变量名"和"配了没配"。
      apiKeyEnvName: looksLikeEnvName ? key : '',
      keyConfigured: key !== '',
    },
    // —— 过渡期别名（与 classifier.* 同源）。老界面直接读这几个扁平字段。 ——
    ...flat,
    apiKeyEnvName: looksLikeEnvName ? key : '',
    keyConfigured: key !== '',
  }
}

/** 出厂的路由表（角色 → provider/model），和 config.mjs 的 DEFAULT_ROUTES 对齐。 */
const DEFAULT_ROLE_SEED = {
  junior: { provider: 'openrouter', model: 'qwen3.8-flash' },
  implementer: { provider: 'openrouter', model: 'deepseek-v4-flash' },
  researcher: { provider: 'openrouter', model: 'qwen3.8-flash' },
  reviewer: { provider: 'openrouter', model: 'qwen3.8-flash' },
  writer: { provider: 'openrouter', model: 'qwen3.8-flash' },
}

/** 出厂的类别 → 角色。 */
const DEFAULT_CATEGORY_ROLE = {
  mechanical: 'junior',
  bugfix: 'implementer',
  feature_work: 'implementer',
  refactor: 'implementer',
  research: 'researcher',
  review: 'reviewer',
  documentation: 'writer',
  meta_chat: '',
}

/** 出厂的类别英文说明（真身是 config.mjs 的 questions.task_class.criteria，这里只做默认投影）。 */
const DEFAULT_ENGLISH = {
  mechanical: 'Rename, reformat, boilerplate, comments or docstrings — mechanical edits with an unambiguous spec.',
  bugfix: 'Fix a failing thing whose cause is understood; the fix itself is contained.',
  feature_work: 'Add behavior that changes what the product does.',
  refactor: 'Restructure code without changing behavior; design decisions involved.',
  research: 'Gather facts, read code, compare options; change nothing.',
  review: 'Judge work that already exists — a change set, a diff, a plan — for defects, and report rather than fix.',
  documentation: 'Write or rewrite the prose that explains the work — a README, release notes, a changelog, user-facing docs — from the code and existing material, changing nothing else.',
  meta_chat: 'Conversation, questions, or planning; no code task in this turn.',
}

/** 字段级错误：`{ field, message }`，界面可以直接标在对应输入框上。 */
const fail = (field, message) => ({ ok: false, errors: [{ field, message }] })

/**
 * 把原插件（dsh-subagent-custom）存的那份配置摊成我们这一份。
 *
 * 用户问「默认的前置提示词是不是也要迁过来」——那些提示词**不是出厂默认**，
 * 是他在原插件里自己写的，存在原插件的配置里（`routes.<角色>.prompt`）。
 * 所以这里做的是一次性导入，而不是把人家的默认值抄一遍：
 * 出厂默认本来就没有提示词，硬塞一段等于替他写。
 *
 * 只搬"原插件里有、我们这边认得"的键；认不出的丢掉，不猜。
 */
export function fromLegacyConfig(legacy = {}) {
  const old = obj(legacy)
  const out = {}

  const mode = str(old.mode)
  if (mode !== '') {
    out.mode = mode
    // 原插件用 mode 表示开关；我们把它拆成 enabled + mode。
    out.enabled = mode !== 'off'
  }
  const activeProfile = str(old.activeProfile)
  if (activeProfile !== '') out.level = activeProfile === 'careful' ? 'careful' : 'auto'
  if (Array.isArray(old.triggers) && old.triggers.length > 0) {
    out.triggers = old.triggers.map(str).filter((one) => one !== '')
  }

  const routes = obj(old.routes)
  if (Object.keys(routes).length > 0) {
    out.routes = {}
    for (const [role, one] of Object.entries(routes)) {
      const target = obj(one)
      const entry = { provider: str(target.provider), model: str(target.model) }
      // 空值不写进来：原插件里没写提示词的角色，应当落到我们新加的出厂提示词上，
      // 而不是被一个空串覆盖掉。
      if (str(target.description) !== '') entry.description = str(target.description)
      if (str(target.prompt) !== '') entry.prompt = str(target.prompt)
      out.routes[role] = entry
    }
  }

  // 原插件按 "任务类别 → 角色" 存（routeFor）。我们这边是 categories 表，
  // 名称与说明沿用出厂值，只把指向搬过来。
  const routeFor = obj(old.routeFor)
  if (Object.keys(routeFor).length > 0) {
    out.categories = {}
    for (const [name, role] of Object.entries(routeFor)) out.categories[name] = { role: str(role) }
  }

  if (old.logDir !== undefined || old.logTurnText !== undefined) {
    out.logging = { dir: str(old.logDir), includeConversationText: old.logTurnText === true }
  }

  const classifier = {}
  for (const key of ['provider', 'endpoint', 'apiPath', 'model', 'apiKeyEnv', 'timeoutMs', 'stateChars']) {
    if (old[key] !== undefined) classifier[key] = old[key]
  }
  if (Object.keys(classifier).length > 0) out.classifier = classifier

  return out
}

/**
 * 写：接受**部分更新**（只传改动的字段），返回 `{ ok:true, next }` 或 `{ ok:false, errors }`。
 *
 * `routes` / `categories` 传整个表就整体替换（界面本来就是整表提交）。
 *
 * @param {object} raw 当前 `settings.subagentRouting`
 * @param {object} patch 改动
 */
export function applyPatch(raw = {}, patch = {}) {
  const current = readSettings(raw)
  const next = {
    ...obj(raw),
    enabled: patch.enabled === undefined ? current.enabled : patch.enabled === true,
    mode: patch.mode === undefined ? current.mode : str(patch.mode),
    level: patch.level === undefined ? current.level : str(patch.level),
    triggers: patch.triggers === undefined ? current.triggers : (Array.isArray(patch.triggers) ? patch.triggers.map(str) : patch.triggers),
    routes: patch.routes === undefined ? current.routes : patch.routes,
    categories: patch.categories === undefined ? current.categories : patch.categories,
    logTurnText: patch.logging === undefined ? current.logging.includeConversationText : obj(patch.logging).includeConversationText === true,
    logDir: patch.logging === undefined ? current.logging.dir : str(obj(patch.logging).dir),
  }

  // 分类器高级字段：和那 9 个卡片字段同源，逐项校验。
  const classifier = { ...obj(raw.classifier) }
  // 顶层那套旧字段先当初值，保证"没传就不动"。
  for (const key of ['provider', 'endpoint', 'apiPath', 'model', 'timeoutMs', 'stateChars', 'apiKeyEnv']) {
    if (classifier[key] === undefined && obj(raw)[key] !== undefined) classifier[key] = obj(raw)[key]
  }
  const incomingClassifier = patch.classifier === undefined ? {} : obj(patch.classifier)
  for (const key of ['provider', 'endpoint', 'apiPath', 'model', 'timeoutMs', 'stateChars', 'apiKeyEnv']) {
    if (incomingClassifier[key] !== undefined) classifier[key] = incomingClassifier[key]
    // 老界面把这几项直接放在顶层，同样收下。
    else if (patch[key] !== undefined) classifier[key] = patch[key]
  }
  // 密钥留空 = 沿用已保存的那一枚。
  if (str(classifier.apiKeyEnv) === '') {
    classifier.apiKeyEnv = str(obj(raw.classifier).apiKeyEnv) || str(raw.apiKeyEnv) || ''
  }
  next.classifier = classifier

  // —— 会话内的子代理模型选择：一次只动一个会话，别的会话一个字都不碰 ——
  if (patch.selection === undefined) {
    next.selection = current.selection
  } else {
    const want = obj(patch.selection)
    const sessionId = str(want.sessionId)
    if (sessionId === '') return fail('selection.sessionId', '缺会话 id，没法保存"这个会话"的选择')
    const selection = { ...current.selection }
    if (str(want.mode) === 'clear') {
      delete selection[sessionId]
    } else {
      const mode = str(want.mode) || 'auto'
      if (!['inherit', 'auto', 'manual'].includes(mode)) {
        return fail('selection.mode', `模式只能是 inherit / auto / manual，收到的是「${mode}」`)
      }
      const provider = str(want.provider)
      const model = str(want.model)
      if (mode === 'manual' && (provider === '' || model === '')) {
        return fail('selection.model', '手动模式必须选一个具体模型')
      }
      selection[sessionId] = { mode, provider, model, reasoningEffort: str(want.reasoningEffort) }
    }
    next.selection = selection
  }

  // —— 逐字段校验，错在哪就说哪 ——
  if (!['off', 'once', 'auto'].includes(next.mode)) {
    return fail('mode', `模式只能是 off / once / auto，收到的是「${next.mode}」`)
  }
  if (!['auto', 'careful'].includes(next.level)) {
    return fail('level', `决策档位只能是 auto / careful，收到的是「${next.level}」`)
  }
  if (!Array.isArray(next.triggers) || next.triggers.length === 0) {
    return fail('triggers', '触发词至少留一个，例如 /route')
  }
  for (const [index, trigger] of next.triggers.entries()) {
    if (typeof trigger !== 'string' || !trigger.startsWith('/') || trigger.length < 2) {
      return fail(`triggers.${index}`, `触发词必须以 / 开头且不止一个斜杠，收到的是「${String(trigger)}」`)
    }
  }

  const routes = obj(next.routes)
  if (Object.keys(routes).length === 0) return fail('routes', '至少要留一个角色')
  for (const [role, one] of Object.entries(routes)) {
    if (!ID_RE.test(role)) return fail(`routes.${role}`, `角色名只能用小写字母、数字和下划线，且以字母开头：「${role}」`)
    if (str(obj(one).provider) === '') return fail(`routes.${role}.provider`, `角色「${role}」缺 provider`)
    if (str(obj(one).model) === '') return fail(`routes.${role}.model`, `角色「${role}」缺模型名`)
  }

  // —— 先看"删角色"：这一类错误要解释"还有谁指着它"，比"角色不存在"有用得多 ——
  // 所以它排在逐类别校验之前（否则会先被"类别指向的角色不存在"抢掉）。
  const removedRoles = Object.keys(current.routes).filter((role) => !Object.prototype.hasOwnProperty.call(routes, role))
  for (const role of removedRoles) {
    const pointing = Object.entries(obj(next.categories))
      .filter(([, one]) => str(obj(one).role) === role)
      .map(([name]) => name)
    if (pointing.length > 0) {
      return fail(
        `routes.${role}`,
        `角色「${role}」还有 ${pointing.length} 个类别指着它（${pointing.join('、')}），先把它们改到别的角色再删`,
      )
    }
  }

  const categories = obj(next.categories)
  for (const [name, one] of Object.entries(categories)) {
    if (!ID_RE.test(name)) return fail(`categories.${name}`, `类别名只能用小写字母、数字和下划线，且以字母开头：「${name}」`)
    const role = str(obj(one).role)
    if (role === '') continue
    if (!Object.prototype.hasOwnProperty.call(routes, role)) {
      return fail(`categories.${name}.role`, `类别「${name}」指向的角色「${role}」不存在`)
    }
  }

  const dir = str(next.logDir)
  if (dir !== '' && !/[\\/]/.test(dir)) {
    return fail('logging.dir', `判定日志目录看起来不像一个路径：「${dir}」（留空表示关闭）`)
  }
  if (dir === '' && next.logTurnText === true) {
    // 不拦，只提醒：开了记录却没有目录，等于什么都不记。
    // 这里不改值，交给上层把这条提示带给界面。
    next.__warnings = ['开了「记录对话文本」但没设日志目录，实际不会记录任何东西']
  }

  // 分类器高级字段
  const provider = str(classifier.provider)
  if (!PROVIDERS.includes(provider)) {
    return fail('classifier.provider', `分类器 provider 只能是 ${PROVIDERS.join(' / ')}，收到的是「${provider}」`)
  }
  if (!/^https?:\/\//i.test(str(classifier.endpoint))) {
    return fail('classifier.endpoint', `端点必须是 http(s) 地址：「${str(classifier.endpoint)}」`)
  }
  if (!str(classifier.apiPath).startsWith('/')) {
    return fail('classifier.apiPath', `API 路径必须以 / 开头：「${str(classifier.apiPath)}」`)
  }
  if (str(classifier.model) === '') return fail('classifier.model', '分类器模型不能为空')
  if (!Number.isFinite(Number(classifier.timeoutMs)) || Number(classifier.timeoutMs) < 50) {
    return fail('classifier.timeoutMs', `调用超时不得小于 50 毫秒，收到的是「${String(classifier.timeoutMs)}」`)
  }
  if (!Number.isFinite(Number(classifier.stateChars)) || Number(classifier.stateChars) < 100) {
    return fail('classifier.stateChars', `状态上限不得小于 100 字符，收到的是「${String(classifier.stateChars)}」`)
  }
  if (str(classifier.apiKeyEnv) === '') return fail('classifier.apiKeyEnv', '分类器密钥不能为空（填环境变量名或密钥本身）')

  // —— 不变量：类别与两个决策档位的允许清单同步 ——
  // 差集要拿"用户上一次看到的结构"（`current`）当基准，不能拿原始存储：
  // 存储里没有 categories 时，出厂那八个类别并不算"新增"，否则两个档位会被塞满。
  const added = Object.keys(categories).filter((name) => !Object.prototype.hasOwnProperty.call(current.categories, name))
  const removed = Object.keys(current.categories).filter((name) => !Object.prototype.hasOwnProperty.call(categories, name))
  next.profiles = syncProfiles(effectiveProfiles(raw.profiles), added, removed)

  // 把可编辑结构摊回判型模块认识的形状（triggers / routes / routeFor / questions / logDir…）
  next.routeFor = {}
  for (const [name, one] of Object.entries(categories)) {
    const role = str(obj(one).role)
    if (role !== '') next.routeFor[name] = role
  }
  next.activeProfile = next.level
  next.profiles[levelKey(next.level)] = obj(next.profiles[levelKey(next.level)])

  // 允许清单与类别角色对齐：
  // · 角色为空（「不派发——留给主模型」）的类别必须从两个档位里去掉——否则 decide
  //   在 routeFor 里找不到它，会落到 defaultRoute（implementer），照样派出去。
  // · 有角色的类别在 auto（宽松）档必须放行——否则设置页把类别指到角色，运行时却
  //   永远不派（本机的 feature_work / refactor 就是这样被原厂 5 类清单漏掉的）。
  for (const [name, one] of Object.entries(categories)) {
    const role = str(obj(one).role)
    for (const pname of ['auto', 'careful']) {
      const delegate = obj(obj(next.profiles[pname]).delegate)
      const list = Array.isArray(delegate.taskClass) ? delegate.taskClass.map(String) : []
      if (role === '') delegate.taskClass = list.filter((item) => item !== name)
      else if (pname === 'auto' && !list.includes(name)) delegate.taskClass = [...list, name]
    }
  }

  return { ok: true, next }
}

const levelKey = (level) => (level === 'careful' ? 'careful' : 'auto')

/**
 * 新增类别 → 两个档位的允许清单都加；删除类别 → 两个档位都去掉。
 *
 * 这是文档里的原话（新类别会同时写进两个决策档位的允许清单）。既有类别的归属
 * **保持原样**：`careful` 本来就只派 `mechanical`，不该因为别人加了类别而被放宽。
 */
function syncProfiles(profiles, added, removed) {
  const base = obj(profiles)
  const out = {}
  for (const name of ['auto', 'careful']) {
    const one = { ...obj(base[name]) }
    const delegate = { ...obj(one.delegate) }
    const list = Array.isArray(delegate.taskClass) ? delegate.taskClass.map(String) : []
    const set = new Set(list)
    for (const name of added) set.add(name)
    for (const name of removed) set.delete(name)
    delegate.taskClass = [...set]
    one.delegate = delegate
    out[name] = one
  }
  return out
}

/**
 * 角色的模型下拉该给哪些选项——来自 DSH 的**子代理模型白名单**
 * （设置命名空间 `subagent-model-selection-settings` 的 `allowedModels`）。
 *
 * 为什么要从宿主侧给：白名单只有宿主读得到（浏览器那半边看不到它）。
 *
 * 三种状态要分开，界面据此显示不同的东西：
 *   `ok`          白名单有内容 → 下拉使用它
 *   `empty`       白名单是空的（服务在、但一条模型都没允许）→ 下拉只能给"未设置"，并提示去开白名单
 *   `unavailable` 拿不到那个命名空间（这台部署没装子代理设置那一块）→ 退回自由文本输入，别假装有下拉
 *
 * @param {unknown} entries `allowedModels` 的原始值
 * @returns {{ availableModels: Array<{provider: string, model: string, label: string}>, availableModelsSource: 'ok'|'empty'|'unavailable' }}
 */
export function collectAvailableModels(entries) {
  if (!Array.isArray(entries)) return { availableModels: [], availableModelsSource: 'unavailable' }
  const models = []
  const seen = new Set()
  for (const one of entries) {
    const provider = str(one?.provider)
    const model = str(one?.model)
    if (provider === '' || model === '') continue
    const label = `${provider}/${model}`
    if (seen.has(label)) continue
    seen.add(label)
    models.push({ provider, model, label })
  }
  return { availableModels: models, availableModelsSource: models.length > 0 ? 'ok' : 'empty' }
}

/**
 * 把设置摊成判型模块的配置输入（`resolveConfig` 认识的那些键）。
 * 数据层与执行层用同一份映射，避免"存下来的"和"真正跑起来的"两套口径。
 */
export function toEngineConfig(view = {}, raw = {}) {
  const v = obj(view)
  const classifier = obj(v.classifier)
  const categories = obj(v.categories)
  const routes = obj(v.routes)
  const routeFor = {}
  for (const [name, one] of Object.entries(categories)) {
    const role = str(obj(one).role)
    if (role !== '') routeFor[name] = role
  }
  // 注意：`resolveConfig` 对 `questions` 是"按 key 整体替换"，所以这里必须把
  // 出厂那份 `task_class` 整块带上（type / instructions 都在里面），只换 criteria。
  const questions = { task_class: { ...DEFAULT_QUESTIONS.task_class, criteria: {} } }
  for (const [name, one] of Object.entries(categories)) {
    questions.task_class.criteria[name] = str(obj(one).labelEn) || str(obj(one).label) || name
  }
  return {
    mode: str(v.mode) || 'auto',
    provider: str(classifier.provider) || 'openrouter',
    endpoint: str(classifier.endpoint),
    apiPath: str(classifier.apiPath),
    // 密钥两处都认：视图里只留了「环境变量名」（apiKeyEnvName），明文密钥被有意不回显
    // （在视图里是空串）。所以明文情况下必须回原始存储里取——否则校验会报
    // 「apiKeyEnv must name an environment variable」，运行时也拿不到密钥。
    apiKeyEnv: str(classifier.apiKeyEnv)
      || str(classifier.apiKeyEnvName)
      || str(obj(obj(raw).classifier).apiKeyEnv)
      || str(obj(raw).apiKeyEnv),
    model: str(classifier.model),
    timeoutMs: Number(classifier.timeoutMs),
    stateChars: Number(classifier.stateChars),
    triggers: Array.isArray(v.triggers) ? v.triggers : undefined,
    routes,
    routeFor,
    questions,
    activeProfile: str(v.level) || 'auto',
    profiles: obj(v.profiles),
    logDir: str(obj(v.logging).dir) || null,
    logTurnText: obj(v.logging).includeConversationText === true,
  }
}
