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
  const context = {
    clock: 1_800_000_000_000,
    probeStates: Object.create(null), probeMeta: Object.create(null), calls: 0,
  }
  context.Date = { now: () => context.clock }
  vm.createContext(context)
  vm.runInContext(`var probeStates = this.probeStates; var probeMeta = this.probeMeta; var PROBE_TTL = 60000;
    var body = { querySelectorAll: function(){ return []; } };
    var bridge = { probeFor: function(){ globalThis.calls += 1; } };
    function updateRetryHint(){} function updateTailnetHint(){}
    ${script.slice(start, end)}`, context)
  return context
}

test('线路灯：灰色只表示检查中，当前线路无检查任务时仍绿', () => {
  const context = helpers()
  context.probeStates['http://checking'] = { checking: true }
  assert.equal(vm.runInContext("addressDot('http://checking', false)", context), '')
  assert.equal(vm.runInContext("lastOkText(0, false, probeStates['http://checking'])", context), '检查中…')
  assert.equal(vm.runInContext("addressDot('http://a', true)", context), ' ok')
})

test('线路灯：只有真实探测结果决定绿色或红色，重画后仍保留', () => {
  const context = helpers()
  context.probeStates['http://a'] = { reachable: false }
  context.probeStates['http://b'] = { reachable: true, at: 1_800_000_000_000 }
  assert.equal(vm.runInContext("addressDot('http://a', false)", context), ' down')
  assert.equal(vm.runInContext("addressDot('http://b', false)", context), ' ok')
  assert.equal(vm.runInContext("lastOkText(0, false, probeStates['http://a'])", context), '这次没连上')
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

test('展开即检查：同一台 60 秒内复用，超过节流期才重查', () => {
  const context = helpers()
  vm.runInContext("probeMachine('machine-a')", context)
  vm.runInContext("probeMachine('machine-a')", context)
  assert.equal(context.calls, 1)
  context.clock += 60_001
  vm.runInContext("probeMachine('machine-a')", context)
  assert.equal(context.calls, 2)
  vm.runInContext("probeMachine('machine-b')", context)
  assert.equal(context.calls, 3, '不同电脑分别计时')
})

test('并行检查使用短超时，结果回调持久缓存且没有旧刚检查措辞', () => {
  assert.match(script, /bridge\.probeFor\(machineId\)/)
  assert.match(script, /probeStates\[url\] = \{ reachable: reachable === true/)
  assert.match(script, /mini-last-ok/)
  assert.match(java, /setConnectTimeout\(2500\)/)
  assert.match(java, /setReadTimeout\(2500\)/)
  assert.doesNotMatch(script, /刚检查/)
  assert.doesNotMatch(java, /#miniConnBlock \.row\{/)
})
