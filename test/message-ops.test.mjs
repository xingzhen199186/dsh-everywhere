import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/**
 * 消息操作（2026-11-14）。
 *
 * 这一块只有两个动作是**现在就能真做的**：整条复制（已有）和引用追问（新）。
 * 「重新回答」和「从这条分叉」要宿主接口，当前没有——测试里只盯住能做的，
 * 不做假按钮（画了按下去没反应，比没有更坏）。
 */

const render = readFileSync(new URL('../lib/page-render.js', import.meta.url), 'utf8')
const app = readFileSync(new URL('../lib/page-app.js', import.meta.url), 'utf8')
const html = readFileSync(new URL('../lib/page.html', import.meta.url), 'utf8')
const css = readFileSync(new URL('../lib/page.css', import.meta.url), 'utf8')

test('每条消息都有复制和引用两个按钮', () => {
  assert.match(render, /data-copy="/)
  assert.match(render, /data-quote="/)
  // 两条渲染路径（自己发的、AI 回答）都要带上引用按钮。
  assert.ok((render.match(/quoteBtn\(m\.text\)/g) || []).length >= 1)
})

test('引用只取前两行，长回答不许把输入框撑满', () => {
  const { quoteText } = new Function(
    'escapeHtml', 'isLongUserText',
    `${render.slice(render.indexOf('function quoteText'), render.indexOf('function quoteBtn'))}\nreturn { quoteText };`,
  )((t) => t, () => false)
  const short = quoteText('就一句话')
  assert.equal(short, '> 就一句话\n\n')

  const many = Array.from({ length: 30 }, (_, i) => `第 ${i} 行`).join('\n')
  const quoted = quoteText(many)
  assert.match(quoted, /^> 第 0 行 第 1 行（前两行，共 30 行）/)
  assert.ok(quoted.length < 120, '引用太长会把要问的问题挤没')
})

test('点引用把内容塞进输入框并聚焦，不打乱已输入的字', () => {
  assert.match(app, /closest\('\[data-quote\]'\)/)
  assert.match(app, /input\.value = quoteText\(/)
  assert.match(app, /input\.focus\(\)/)
})

test('图片预览里有「存到手机」，落到下载目录', () => {
  assert.match(html, /id="imgViewSave"/)
  assert.match(app, /t\.id === 'imgViewSave'/)
  assert.match(app, /a\.download = '图片-/)
  // 不许画"存相册"却做不到。
  assert.doesNotMatch(app, /存相册/)
})

test('看图的按钮浮在图上，不参与排版（2026-11-29 真机：右侧一条黑边）', () => {
  // 它们曾经是 <img> 的兄弟节点，被 flex 行排到了图片右边，看起来像一条竖着的黑条。
  // 两枚按钮可以共用一条规则，所以这里按「选择器里含它」来匹配。
  const rule = css.match(/#imgViewSave[^{]*\{[^}]*\}/)
  assert.ok(rule, '要有 #imgViewSave 的样式')
  assert.match(rule[0], /position:\s*absolute/, '两个按钮都要绝对定位，不能参与 flex 排版')
  assert.match(css, /#imgViewSave\s*\{[^}]*bottom:/, '动作条落在底部，不占图片的位置')
  assert.match(css, /#imgViewClose\s*\{[^}]*top:\s*12px/, '关闭仍在右上角')
})

test('顶栏标题不折行、状态字可以省略号截断（2026-11-29 真机）', () => {
  assert.match(css, /\.brand\s*\{[^}]*white-space:\s*nowrap/, '标题不许折成两行')
  assert.match(css, /\.status\s*\{[^}]*min-width:\s*0/, '状态字要能被压缩，否则挤掉标题')
  assert.match(css, /\.status\s*\{[^}]*max-width:\s*6em/, '状态字要有上限，不能跟标题抢宽度')
})

test('做不到的两个动作不要画假按钮', () => {
  assert.doesNotMatch(render, /重新回答/)
  assert.doesNotMatch(render, /从这条分叉/)
})

test('「离底一屏内」也不许把人按到页尾（2026-11-14 跳动的直接原因）', () => {
  const render = readFileSync(new URL('../lib/page-render.js', import.meta.url), 'utf8')
  // 2026-12-13 滚动收敛之后，「要不要动他」只剩一条判据：chatSticky。
  // 「离底不到一屏也算跟着看」那条老口径连根拔掉了——它正是当年那次跳动的来源。
  // 所以这里改钉新的不变量：那一处判定（chatAfterContentChange）先看「用户走没走」
  // 和「停在第一行」，再看跟随状态；不跟随时别的一个字都不写。
  const start = render.indexOf('function chatAfterContentChange')
  assert.ok(start > 0, '找不到 chatAfterContentChange（滚动那唯一一处判定）')
  const body = render.slice(start, render.indexOf('\n  }', start) + 4)
  assert.match(body, /if \(chatLeft\) return;/, '用户自己翻走了：一个字都不写')
  assert.match(body, /if \(!chatSticky\) return;/, '不跟随就一个字都不写')
  assert.doesNotMatch(body, /atBottom\(\)/, '「离底多近」不再是判据：差一点没到底也不跟')
  assert.doesNotMatch(render, /离底部不到一屏/, '那条老口径（离底一屏内也算跟着看）不许回来')
})

test('判断「用户要走」之前必须先排除惯性滑行和程序写入（2026-12-13 真机口径）', () => {
  const render = readFileSync(new URL('../lib/page-render.js', import.meta.url), 'utf8')
  const start = render.indexOf('function chatOnScroll')
  assert.ok(start > 0, '找不到 chatOnScroll（判断用户滚动的唯一入口）')
  const body = render.slice(start, render.indexOf('\n  }', start) + 4)
  // ① 程序写入锁：自己写出来的那一次滚动事件只更新位置记忆，不改状态。
  assert.match(body, /if \(chatProgrammatic\)/, '程序写入造成的滚动必须先挡掉')
  assert.match(body, /return;/, '挡掉就是不动任何状态')
  // ② 手势：只有手指按着、或最近有滚轮，位移才可能是用户意图。
  assert.match(body, /if \(!chatUserMoving\(\)\) return;/, '惯性/夹取造成的位移不许改跟随状态')
  const moving = render.slice(render.indexOf('function chatUserMoving'),
    render.indexOf('\n  }', render.indexOf('function chatUserMoving')) + 4)
  assert.match(moving, /if \(chatFingerDown\) return true;/, '手指按着才算')
  assert.match(moving, /chatInertiaUntil/, '松手后的惯性窗口要显式拦一道')
  assert.match(moving, /chatWheelUntil/, '桌面滚轮也要算「人在滚」（它没有手指）')
  // 解锁不能用固定毫秒：用 rAF 兜底（scroll 事件在 rAF 之前派发，顺序正好）。
  const lock = render.slice(render.indexOf('function chatProgrammaticBegin'),
    render.indexOf('\n  }', render.indexOf('function chatProgrammaticBegin')) + 4)
  assert.match(lock, /requestAnimationFrame/, '用 rAF 解锁，不用固定毫秒的定时器')
  assert.doesNotMatch(lock, /setTimeout/, '固定毫秒在慢设备上会把真实滚动吞掉')
})

test('记录器不许自己调自己（会抛栈溢出、整页白屏）', () => {
  const probe = readFileSync(new URL('../lib/page-scrollprobe.js', import.meta.url), 'utf8')
  assert.doesNotMatch(probe, /function send\(body\)\s*\{\s*send\(body\)\s*\}/)
  assert.match(probe, /fetch\(LOG, \{/)
})
