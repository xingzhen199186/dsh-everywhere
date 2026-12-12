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
  assert.equal(vm.runInContext("addressDot('http://a', true)", context), ' ok')
})

test('线路灯：真实结果决定绿色或红色，重画后仍保留', () => {
  const context = helpers()
  context.probeStates['http://a'] = { reachable: false }
  context.probeStates['http://b'] = { reachable: true, at: 1_800_000_000_000 }
  assert.equal(vm.runInContext("addressDot('http://a', false)", context), ' down')
  assert.equal(vm.runInContext("addressDot('http://b', false)", context), ' ok')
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

test('线路只留圆点状态，不再输出时间或检查说明', () => {
  assert.doesNotMatch(script, /mini-last-ok|lastOkText|上次连通|还没检查过|检查中…|这次没连上/)
  assert.match(script, /'<div class="hint">' \+ esc\(a\.url\)/, '线路 URL 保留')
  assert.match(script, /未配置 · 点进来填地址或扫码/, '其它说明不动')
})

test('并行检查使用短超时，不改列表版式', () => {
  assert.match(script, /bridge\.probeFor\(machineId\)/)
  assert.match(java, /setConnectTimeout\(2500\)/)
  assert.match(java, /setReadTimeout\(2500\)/)
  assert.doesNotMatch(java, /#miniConnBlock \.row\{/)
})
