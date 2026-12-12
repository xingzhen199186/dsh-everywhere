import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const java = readFileSync(new URL('../android/app/src/main/java/com/dsh/miniremote/MainActivity.java', import.meta.url), 'utf8')
const match = java.match(/private static final String CONN_SECTION_JS = """\n([\s\S]*?)\n\s*""";/)
assert.ok(match, '找到连接面板注入脚本')
const script = match[1]

function helpers() {
  const start = script.indexOf('function addressDot(')
  const end = script.indexOf("var ICON_DOWN", start)
  assert.ok(start >= 0 && end > start)
  const context = { Date: { now: () => 1_800_000_000_000 }, probeStates: Object.create(null) }
  vm.createContext(context)
  vm.runInContext(`var probeStates = this.probeStates; ${script.slice(start, end)}`, context)
  return context
}

test('线路灯：非当前且没有新探测结果为灰色未知', () => {
  const context = helpers()
  assert.equal(vm.runInContext("addressDot('http://a', false)", context), '')
  assert.equal(vm.runInContext("addressDot('http://a', true)", context), ' ok')
})

test('线路灯：只有真实探测结果决定绿色或红色，重画后仍保留', () => {
  const context = helpers()
  context.probeStates['http://a'] = { reachable: false }
  context.probeStates['http://b'] = { reachable: true, at: 1_800_000_000_000 }
  assert.equal(vm.runInContext("addressDot('http://a', false)", context), ' down')
  assert.equal(vm.runInContext("addressDot('http://b', false)", context), ' ok')
  assert.equal(vm.runInContext("lastOkText(0, false, probeStates['http://a'])", context), '还没检查过')
  assert.equal(vm.runInContext("lastOkText(0, false, probeStates['http://b'])", context), '上次连通：刚刚')
})

test('线路说明：旧时间只表示上次连通，不推断故障', () => {
  const context = helpers()
  const twoHoursAgo = 1_800_000_000_000 - 2 * 60 * 60 * 1000
  context.stamp = twoHoursAgo
  assert.equal(vm.runInContext('lastOkText(stamp, false, null)', context), '上次连通：2 小时前')
  assert.equal(vm.runInContext('lastOkText(stamp, true, null)', context), '使用中')
  assert.equal(vm.runInContext('lastOkText(0, false, null)', context), '还没检查过')
})

test('打开面板不再自动八连探，真实回调会缓存并更新说明', () => {
  assert.doesNotMatch(script, /bridge\.probe\(\)/)
  assert.match(script, /probeStates\[url\] = \{ reachable: reachable === true/)
  assert.match(script, /mini-last-ok/)
  assert.doesNotMatch(script, /刚检查/)
  assert.doesNotMatch(java, /#miniConnBlock \.row\{/)
})
