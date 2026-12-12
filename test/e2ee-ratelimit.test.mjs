import test from 'node:test'
import assert from 'node:assert/strict'

import { createRateLimiter } from '../lib/e2ee/ratelimit.js'

function clock(start = 0) {
  let value = start
  return {
    now: () => value,
    advance(ms) { value += ms },
  }
}

test('限流：窗口内超过次数就拒，并给出还要等多久', () => {
  const time = clock()
  const limiter = createRateLimiter({ windowMs: 60_000, limit: 3, now: time.now })

  assert.deepEqual(limiter.take('1.2.3.4'), { allowed: true, retryAfterMs: 0 })
  assert.deepEqual(limiter.take('1.2.3.4'), { allowed: true, retryAfterMs: 0 })
  assert.deepEqual(limiter.take('1.2.3.4'), { allowed: true, retryAfterMs: 0 })

  const blocked = limiter.take('1.2.3.4')
  assert.equal(blocked.allowed, false)
  assert.ok(blocked.retryAfterMs > 0 && blocked.retryAfterMs <= 60_000)
})

test('限流：换一个 key 不受影响，不同来源各算各的', () => {
  const limiter = createRateLimiter({ limit: 1 })
  assert.equal(limiter.take('a').allowed, true)
  assert.equal(limiter.take('a').allowed, false)
  assert.equal(limiter.take('b').allowed, true)
})

test('限流：滑出窗口之后恢复', () => {
  const time = clock()
  const limiter = createRateLimiter({ windowMs: 1000, limit: 2, now: time.now })
  limiter.take('k')
  limiter.take('k')
  assert.equal(limiter.take('k').allowed, false)
  time.advance(1001)
  assert.equal(limiter.take('k').allowed, true)
})

test('限流：key 太多时淘汰最旧的，内存不跟着请求长', () => {
  const limiter = createRateLimiter({ limit: 100, maxKeys: 3 })
  for (const key of ['a', 'b', 'c', 'd', 'e']) limiter.take(key)
  assert.ok(limiter.size <= 3, `size=${limiter.size}`)
  // 最旧的被丢掉后，重新开始计数（近似 LRU，够用即可）
  assert.equal(limiter.remaining('e'), 99)
})

test('限流：reset 之后重新开始', () => {
  const limiter = createRateLimiter({ limit: 1 })
  limiter.take('x')
  assert.equal(limiter.remaining('x'), 0)
  limiter.reset('x')
  assert.equal(limiter.remaining('x'), 1)
})

test('限流：参数不合法时直接报错，不静默降级', () => {
  assert.throws(() => createRateLimiter({ windowMs: 0 }), TypeError)
  assert.throws(() => createRateLimiter({ limit: 0 }), TypeError)
  assert.throws(() => createRateLimiter({ maxKeys: 0 }), TypeError)
})
