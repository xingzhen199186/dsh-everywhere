/**
 * 简单的滑动窗口限流（2026-12-12）。
 *
 * 只给认证之前就能调到的入口用（E2EE 的 challenge 接口）：中继或攻击者可以反复
 * 请求它，每换一次挑战就要消耗一次服务端内存。这里按来源 IP 与 keyId 各记一份，
 * 超限回 429，而不是让内存跟着请求长。
 *
 * 刻意保持无依赖、可注入时钟：测试里不 sleep。
 */
export function createRateLimiter({
  windowMs = 60_000,
  limit = 10,
  maxKeys = 4096,
  now = () => Date.now(),
} = {}) {
  if (!Number.isFinite(windowMs) || windowMs <= 0) throw new TypeError('windowMs 必须是正数')
  if (!Number.isInteger(limit) || limit <= 0) throw new TypeError('limit 必须是正整数')
  if (!Number.isInteger(maxKeys) || maxKeys <= 0) throw new TypeError('maxKeys 必须是正整数')

  /** key → 命中时间戳数组（升序） */
  const hits = new Map()

  const prune = (key, stamp) => {
    const list = hits.get(key)
    if (!list) return []
    while (list.length && stamp - list[0] >= windowMs) list.shift()
    if (!list.length) hits.delete(key)
    return list
  }

  const evictIfNeeded = () => {
    if (hits.size <= maxKeys) return
    // Map 按插入顺序：删最旧的一批，避免被海量随机 IP 撑爆内存。
    const drop = hits.size - maxKeys
    let removed = 0
    for (const key of hits.keys()) {
      hits.delete(key)
      if (++removed >= drop) break
    }
  }

  return {
    /**
     * 记一次尝试；`false` 表示这一次已经超限，调用方应回 429。
     * @param {string} key
     * @returns {{ allowed: boolean, retryAfterMs: number }}
     */
    take(key) {
      const stamp = now()
      const list = prune(String(key), stamp)
      if (list.length >= limit) {
        const retryAfterMs = Math.max(0, windowMs - (stamp - list[0]))
        return { allowed: false, retryAfterMs }
      }
      list.push(stamp)
      hits.set(String(key), list)
      evictIfNeeded()
      return { allowed: true, retryAfterMs: 0 }
    },

    /** 只读：这个 key 现在还能试几次（测试与自检用）。 */
    remaining(key) {
      const list = prune(String(key), now())
      return Math.max(0, limit - list.length)
    },

    /** 清空（撤销配对、测试收尾）。 */
    reset(key) {
      if (key === undefined) hits.clear()
      else hits.delete(String(key))
    },

    get size() {
      return hits.size
    },
  }
}
