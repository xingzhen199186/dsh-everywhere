/**
 * 请求准入：在认人之前先挡掉"根本不该来的请求"。
 *
 * ## 为什么需要这一层（2026-12-07）
 *
 * 插件注册的是本机 HTTP 路由。浏览器里随便一个网页，都可以朝 `http://127.0.0.1:3090/…`
 * 发请求；如果服务器只看"你有没有我的凭据"，那么所有**还没配对**的入口（配对页、静态
 * 资源、配对接口）在理论上就是朝所有网页敞开的。发布到社区目录时维护者正是这么提的：
 *
 * > Its HTTP routes have no DSH access check, so a web page open in your browser could call them.
 *
 * DSH 自己的做法写在 `connection` 服务里（`isTrustedApiRequest`）：校验 Host 是不是本机
 * 承认的地址、拒绝 `Sec-Fetch-Site: cross-site`、Origin 必须与 Host 同源。这一层挡的是
 * **DNS 重绑定**与**跨站调用**，不负责认人。
 *
 * 我们照同一套语义实现一遍，理由有两条：
 *
 * 1. 老版本 DSH 没有 `connection.requestRejection`，照抄语义才能都护住；
 * 2. 有那个服务时它会把"没有 DSH 浏览器登录态"判成 401——而手机靠的是**我们的**设备
 *    凭据，本来就没有 DSH 的登录态。所以只把它的 **403**（栅栏判定不信任）当成拒绝，
 *    401 交回给我们自己的名册去认。
 */

/** 本机回环地址的几种写法。 */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

/**
 * 从 Host 头里取主机名（不带端口，统一小写）。
 *
 * 为什么不直接用 `new URL()`：Host 头在 HTTP/1.1 里允许没有 scheme，`new URL('a:3090')`
 * 会把 `a` 当成协议。这里只想要主机名，自己切更稳。
 */
export function hostnameOf(value) {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (!raw) return null
  // [::1]:3090 这种带方括号的 IPv6
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    if (end === -1) return null
    return raw.slice(0, end + 1).toLowerCase()
  }
  const colon = raw.lastIndexOf(':')
  // 只切一次冒号：裸 IPv6（多个冒号）当整串是地址
  if (colon !== -1 && raw.indexOf(':') === colon) return raw.slice(0, colon).toLowerCase()
  return raw.toLowerCase()
}

/** Host 头里的主机名是否属于"本机或本机公开地址"。 */
export function isKnownHost(hostname, known) {
  if (!hostname) return false
  if (LOOPBACK.has(hostname)) return true
  // 整个 127.0.0.0/8 都算回环
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true
  if (!known) return false
  for (const one of known) {
    if (typeof one !== 'string' || !one) continue
    if (one.toLowerCase() === hostname) return true
  }
  return false
}

/**
 * 只看请求本身能不能放行；返回 403 表示"不该来"，undefined 表示"过"。
 *
 * @param {object} req Node 的 IncomingMessage（只用 headers）。
 * @param {object} options
 * @param {Iterable<string>} [options.knownHosts] 本机承认的主机名：绑定的地址、隧道域名、配对地址里的域名。
 * @param {(req: object) => boolean} [options.hasCredential] 这次请求有没有带我们自己的凭据。
 * @returns {number|undefined}
 */
export function fenceRejection(req, { knownHosts, hasCredential } = {}) {
  const headers = req?.headers ?? {}
  const header = (name) => {
    const value = headers[name]
    return Array.isArray(value) ? value[0] : value
  }

  // ① 跨站请求直接拒。浏览器加的这个头最可靠：`cross-site` 就是"另一个网站发起的"。
  if (header('sec-fetch-site') === 'cross-site') return 403

  const host = header('host')
  const hostname = hostnameOf(host)

  // ② Origin 必须与 Host 同源。有 Origin 却是别人家，一律拒（表单跨站提交、fetch 带 Origin）。
  const origin = header('origin')
  if (origin !== undefined) {
    let originHost = null
    try {
      originHost = new URL(String(origin)).host.toLowerCase()
    } catch {
      return 403
    }
    if (!host || originHost !== String(host).toLowerCase()) return 403
  }

  // ③ Host 不是本机承认的地址时，只有带着我们自己的凭据才放行。
  //
  // 这一条是给中继/隧道留的口子：手机经中转回来时，Host 是那个公网域名，不是本机 IP。
  // 而攻击者（网页脚本、DNS 重绑定）拿不到设备凭据——凭据是 HttpOnly + SameSite=Lax
  // 的 cookie，跨站请求带不上。
  // 远端连接却声称自己是 127.0.0.1：这是最常见的 Host 伪装（局域网里手写一个头就能装成本机）。
  // 真本机的请求，socket 的对端地址本来就是回环。
  const remote = String(req?.socket?.remoteAddress ?? '')
  const remoteIsLoopback = remote === '' || remote === '::1' || /^127\./.test(remote) || /^::ffff:127\./.test(remote)
  const claimsLoopback = hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
    || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(String(hostname))
  if (claimsLoopback && !remoteIsLoopback) return 403

  if (!isKnownHost(hostname, knownHosts)) {
    // 凭据判断自己抛错时按"没有凭据"处理——这里必须保守，不能因为判断坏了就放行。
    let ok = false
    if (typeof hasCredential === 'function') {
      try {
        ok = Boolean(hasCredential(req))
      } catch {
        ok = false
      }
    }
    if (!ok) return 403
  }

  return undefined
}

/**
 * 组合出这一层真正用的判断。
 *
 * 顺序：先问 DSH 的准入服务（它认得 `trustedHosts` 配置和浏览器登录态），
 * 它说 **403** 就直接拒；它说 401 表示"没有 DSH 登录态"，那件事归我们自己的
 * 设备名册管，不当成拒绝。之后再跑我们自己的栅栏，把老版本 DSH 也护住。
 */
export function createAdmission({ connection, knownHosts, hasCredential } = {}) {
  const hosts = () => {
    try {
      return typeof knownHosts === 'function' ? knownHosts() : knownHosts
    } catch {
      return []
    }
  }

  // 允许传进来的是一个取值函数：`ctx.get('connection')` 在插件 apply 的那一刻常常还没就绪,
  // 拿下它之后服务可能被替换。每次请求现取一次，才跟得上宿主。
  const service = () => (typeof connection === 'function' ? connection() : connection)

  return function admission(req) {
    // 这里只跑我们自己的栅栏。
    //
    // 为什么不在这里调 `connection.requestRejection`：那个服务判的是**DSH 自己那个监听器**
    // 收到的请求（Host 是 127.0.0.1 / DSH 的 trustedHosts）。我们这个服务绑在局域网 IP 上，
    // 手机经中继回来时 Host 是公网域名——拿它的判决来卡我们，会把中继和局域网一起误伤。
    // 挂在 DSH 的 webServer 上的那几条路由另有 `createHostGuard`，用的是完整语义。
    void service
    return fenceRejection(req, { knownHosts: hosts(), hasCredential })
  }
}


/** 从一个请求头里取值（Node 的 headers 值可能是数组）。 */
function headerValue(headers, name) {
  const value = headers?.[name]
  return Array.isArray(value) ? value[0] : value
}

/**
 * 把 Node 的请求拼成 DSH 的 `ConnectionTrustRequest`——新版 `connection.admit()` 要的那一份。
 *
 * `url` 必须是**绝对地址**：新版准入拿它复核 Host 与 Origin 是不是同一个来源，只给一条
 * 路径它没得看。Host 头是请求自己说的，拼进去并不增加信任——它正是要被核对的那一项。
 * 拼不出来（没有 Host、或者 Host 里带了换行这类不能进 URL 的字符）就不给 `url`，
 * 让宿主按它自己的缺省规则判，我们不在这一层替它猜。
 *
 * `method` 与 `socket` 都是可选的；`socket` 那边只用到 `destroyed`（请求半路断了
 * 就不该再被准入），所以直接把 Node 的 socket 递进去就行。
 */
export function trustRequestOf(req) {
  const headers = req?.headers ?? {}
  const host = headerValue(headers, 'host')
  const target = typeof req?.url === 'string' && req.url ? req.url : '/'
  const trust = { headers }
  if (typeof req?.method === 'string' && req.method) trust.method = req.method
  if (typeof host === 'string' && host) {
    try {
      trust.url = new URL(target, `http://${host}`).toString()
    } catch {
      // Host 拼不成地址：不给 url，也不抛——交给宿主按缺省规则判。
    }
  }
  if (req?.socket) trust.socket = req.socket
  return trust
}

/**
 * 挂在 DSH 自己那个 webServer 上的路由用它。
 *
 * 与 3090 那个服务不同：那里的请求来自**桌面端浏览器**，没有 DSH 登录态就是不该来的人，
 * 所以 401 也要拒——这正是 `connection.requestRejection` 的完整语义。
 * 手机走的是我们自己的 3090 服务（手机只有我们的设备凭据，没有 DSH 登录态），
 * 那边不能套这一层，否则中继和局域网都会被误伤。
 *
 * ## 两代接口（2026-12-13，DSH 0.3.0-rc.1 实测）
 *
 * 新版把 `connection.requestRejection` 删了，换成 `connection.admit(request)`：
 * 返回 `{ peer }`（放行，附带认出来的身份）或者 `{ rejection: 401 | 403 | 503 }`。
 * 503 是"这台部署没有任何可用的授权决定"（没注册凭据校验器）——对挂在宿主
 * webServer 上的路由来说，它和拒绝是一回事：**不知道该放谁进来，就不放**。
 *
 * 401 仍然只是"没有 DSH 浏览器登录态"。调用点要把"带着我们自己的设备凭据"这一种
 * 情况接过来（手机镜像就靠这条），所以这里原样返回码，判断留在调用点。
 */
export function createHostGuard(connection) {
  const service = () => (typeof connection === 'function' ? connection() : connection)
  return function hostGuard(req) {
    const conn = service()
    if (!conn) return undefined

    // 新版：`admit(request)`。
    if (typeof conn.admit === 'function') {
      try {
        const admission = conn.admit(trustRequestOf(req))
        const rejection = admission && typeof admission === 'object' ? admission.rejection : undefined
        return rejection === 401 || rejection === 403 || rejection === 503 ? rejection : undefined
      } catch {
        // 服务在、但调用它抛错：按"不信任"处理，不能因为判断坏了就放行（2026-12-07）。
        return 403
      }
    }

    // 旧版兼容：这一段是 0.3.0 之前的形状，行为必须原样不动。
    if (typeof conn.requestRejection !== 'function') return undefined
    try {
      const verdict = conn.requestRejection(req)
      return verdict === 401 || verdict === 403 ? verdict : undefined
    } catch {
      // 服务在、但调用它抛错：按"不信任"处理，不能因为判断坏了就放行（2026-12-07）。
      // 「老版本没有这个服务」是另一回事——那种情况前面就直接 return undefined 了。
      return 403
    }
  }
}
