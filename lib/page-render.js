  // ---------------- 渲染 ----------------
  function setStatus(kind, text) {
    dotEl.className = 'dot ' + kind;
    statusEl.textContent = text;
  }
  function updateStatusUI() {
    var _t = typeof tr === 'function' ? tr : function (_, fb) { return fb; };
    if (!state.connected) { setStatus('err', _t('disconnected', '未连接')); return; }
    if (state.running) { setStatus('run', _t('running', '运行中…')); return; }
    setStatus('ok', _t('connected', '已连接'));
  }
  function setRunning(running) {
    state.running = !!running;
    // 这里原来会把输入框和发送按钮一起禁用。现在不禁了：跑着的时候**可以接着发**，
    // 那条会排队（见 send 的说明）。禁掉输入框等于把「排队」这条路从界面上封死，
    // 而 DSH 本身在跑着的时候是收的。
    updateStatusUI();
    // 放这里而不是 render() 里：SSE 的 status 事件只调 setRunning、不重绘，
    // 漏了这一处的话「运行中」变了而鲸鱼娘不出现。
    // 另外它也是**唯一**会调 paintWork 的地方，而 paintWork 还要看 state.live
    // （流式一露头就把鲸鱼娘收起来）。快照每次都带 running，所以 applySnapshot
    // 会走到这儿、live 的变化也就跟着生效了——别把这个调用挪走。
    paintWork();
  }

  /**
   * 单帧模式：「这一条回答」有没有已经带用户滚过顶了。
   *
   * **用 timestamp 当身份**，因为它是这里唯一稳定、且只在真推了一条新回答时才变的字段
   * （`pushReply` 每次都现取 `Date.now()`；重连、SSE 重推、切模式、从后台回来
   * 都只是把同一条回答重新渲染一遍，timestamp 不变）。
   *
   * 用户 2026-09-23 提的：「手机端的单帧模式，回答出现的时候，页面应该跳到顶部，
   * 方便用户阅读。」不记这个的话：一条长结论渲染出来，用户看到的是最后一行，
   * 得自己往上翻才读得到开头。
   *
   * 记成「已经为哪一条滚过顶」而不是一个「刚跳过」的布尔量，是为了不误伤上面那几种
   * 重新渲染——那些时候用户可能正读到一半，把他弹回顶部比不跳还烦人。
   * 初始值 0：开机第一次渲染时任何一条回答的 timestamp 都比它大，于是会跳一次，
   * 正好是「打开页面从最新那条的开头读起」。
   */
  var scrolledReplyAt = 0;

  function renderMinimal() {
    mainEl.classList.remove('center');
    var latest = state.latest;
    var live = state.live || '';
    var parts = [];
    // 「正在执行」不拼进这块 HTML——它是常驻的 #work，由 paintWork() 控制显隐。
    // 但它仍然显示在回答**下方**，不顶掉回答：原来它排在最前面并且直接 return，
    // 于是刚发完指令，上一步的结果就整块消失，用户看不到自己上一步得到了什么。
    if (latest && latest.text) {
      var _t = typeof tr === 'function' ? tr : function (_, fb) { return fb; };
      // 「已停止」留在正文**上方**：它是给正文打的预防针（你收到的只是半句），
      // 得在读到正文之前看到。
      // 复制按钮则挪到正文**下方、靠左**——原来在上面靠右，手机上拇指够不着，
      // 而且会比正文先入眼。
      var stopped = latest.interrupted ? '<span class="stopped">' + escapeHtml(_t('stopped', '已停止')) + '</span>' : '';
      var copyAllLabel = _t('copyAll', '复制全文');
      var ttsBtn = typeof ttsBtnHtml === 'function'
        ? ttsBtnHtml('latest:' + (state.boundSessionId || '') + ':' + (latest.timestamp || 0), latest.text)
        : '';
      parts.push((stopped ? '<div class="reply-bar">' + stopped + '</div>' : '')
        + '<div class="md">' + renderMasked(latest.text, mdToHtml) + '</div>'
        + '<div class="reply-foot">'
        + '<button class="copy" type="button" aria-label="' + escapeHtml(copyAllLabel) + '" title="' + escapeHtml(copyAllLabel) + '"'
        + ' data-copy="' + escapeHtml(latest.text) + '">' + ICON_COPY + '</button>'
        + ttsBtn
        + '</div>');
    }
    // 刚跑完的那条指令也要露出来（判据和为什么见 commandTail）。
    // 「正在执行」那块照旧：它是常驻的 #work，跟这里没关系。
    var tail = commandTail();
    if (tail) parts.push(commandBlock(tail));
    // 子智能体刚完工的那条通知同理（判据见 noticeTail）。它出现在这里的时机很窄——
    // 通知一到，父级通常会被唤醒作答，那条回答很快就会把它顶掉——但那一段空窗里
    // 屏幕上什么都不变的话，用户会以为子智能体那边没消息。
    var note = noticeTail();
    if (note) parts.push(noticeBlock(note));
    if (live) parts.push(liveBlock(live));
    if (parts.length) {
      // 「在不在底部」必须在改 innerHTML **之前**问：改写内容本身会把滚动位置顶回去，
      // 改完再问永远是「在」。
      var stick = atBottom();
      var imageBoxes = typeof captureChatImageBoxes === 'function' ? captureChatImageBoxes() : {};
      replyEl.innerHTML = parts.join('');
      if (typeof restoreChatImageBoxes === 'function') restoreChatImageBoxes(imageBoxes);
      if (typeof followChatImages === 'function') followChatImages();
      // 流式的时候得跟着往下滚，不然新写出来的内容在屏幕外面，看起来像卡住了。
      // 但只在用户本来就在底部时才跟——他翻上去看历史的时候别拽他回来。
      if (live && stick) {
        chatResumeFollow();
        chatScrollToBottom();
      }
      // 单帧模式专属：**答案落定的那一刻**跳到顶部，让人从第一行开始读。
      //
      // 判据是 timestamp 变了，不是「渲染了一次」——重连、SSE 重推、切模式、
      // 从后台回来都会重新渲染同一条回答，那些时候用户可能正读到一半，
      // 弹回顶部比不跳还烦人（见 scrolledReplyAt 的说明）。
      //
      // 和上面那条黏底不冲突，两者管的是不同时刻：流式那会儿（live 还在）
      // 答案没落定，该跟着往下走；落定之后才轮到这一条把它拉回开头。
      // 也别跟下面 send() 里那条「按了发送无条件回底部」搞混——那是用户自己的
      // 主动动作，他想看自己刚发出去的那条；这条是回答到了，他要读回答。
      if (latest && latest.timestamp && latest.timestamp !== scrolledReplyAt) {
        scrolledReplyAt = latest.timestamp;
        // 人本来就在底部（一直在看流式尾巴）：落定后留在底部，不拽回开头；
        // 其余情况照旧从第一行开始读（2026-11-03）。
        if (stick) {
          chatResumeFollow();
          chatScrollToBottom();
        } else {
          // 程序性导航（跳到开头读）：不是「跟随」，之后任何内容变化都不许再动。
          chatSticky = false;
          chatAnchor = '';
          chatSetTop(0);
        }
      }
      return;
    }
    if (state.running) {
      replyEl.innerHTML = '';
      return;
    }
    // 正在去读这个会话的记录：这时候说「在下面输入一条指令」是不对的——
    // 这个会话其实有历史，只是还没读完。单帧模式只显示最后一条回复，
    // 那一条也在这份记录里。
    var _t = typeof tr === 'function' ? tr : function (_, fb) { return fb; };
    if (state.historyLoading) {
      replyEl.innerHTML = '<div class="placeholder">' + escapeHtml(_t('loadingHistory', '正在读取这个会话的记录…')) + '</div>';
      return;
    }
    replyEl.innerHTML = '<div class="placeholder">'
      + _t('minimalEmpty', '在下面输入一条指令，这里只会显示 AI 的最终回复。<br>中间的工具调用和执行过程不会传过来。')
      + '</div>';
  }

  /**
   * 正在流出来的那一段。
   *
   * **刻意和答案画得不一样**：上面一条虚线，末尾一个一闪一闪的竖条，而且**没有
   * 复制按钮**。这三样都在说同一句话——「这不是最终答案，还会变」。等真正的答案
   * 落定，这一整块会被换掉。
   *
   * 为什么要区分得这么清楚：流式阶段拿不到完整内容，没法提前知道模型这一步会不会
   * 去调工具。服务端已经先用一小段「按兵不动」把绝大多数中间旁白挡在外面了
   * （见 lib/index.js 的 STREAM_GRACE_MS），但那是启发式、不是判据。万一漏过来
   * 一句旁白，它会被撤回——那时候用户看到的应该是「刚才那段是过程，不作数」，
   * 而不是「我的回答怎么没了」。
   */
  /** 流式正文里有没有真字：只有空格/换行时不该占位置。 */
  function hasLiveText() {
    return typeof state.live === 'string' && state.live.trim() !== '';
  }

  function liveBlock(text) {
    return '<div class="live"><div class="md">' + renderMasked(text, mdToHtml) + '</div></div>';
  }

  /**
   * 历史里的一条指令（`role:'command'`）：这个会话执行了 /xxx，跑到哪一步了。
   *
   * 为什么单独一种长相：它既不是用户说的话，也不是 AI 说的话，而是**会话做的一个
   * 动作**。套上气泡就成了一句人说的话，会被当成回答去读；给它复制按钮也没有意义
   * （「/compact 执行中…」没有拿走的必要）。所以收成一行紧凑的条目：名字用等宽字体，
   * 后面直接跟结果。
   *
   * 三种状态里只有 running 是「还不知道结果」：服务端在这一条上**不报进度**，
   * 所以只能说「执行中…」——编一个百分比就是撒谎。
   *
   * 这两个函数夹在 liveBlock 和 renderChat 中间是有原因的，**别挪**：page.test.mjs
   * 是按源码里的锚点串切片的——聊天模式那一套从 liveBlock 那一段切到 render 那一段，
   * 单帧模式那一套从 scrolledReplyAt 那一段切到 renderChat 那一段，两把刀的交集就是
   * 这里。放到交集外面，总有一套测试一跑就 ReferenceError。
   * （顺带一句：这段注释里**不能**写出那几个锚点串的完整样子，否则 indexOf 会先命中
   *   注释、把切片截断，报出来的是「SyntaxError」而不是人话。）
   */
  function commandBlock(m) {
    // args 是名字后面**原样**的输入（含分隔空格），可能为空串——所以直接拼，
    // 不自己补一个空格：补了就把「用户到底敲了什么」改样了。
    var line = '/' + (m.name || '') + (m.args || '');
    var kind = m.kind === 'error' ? 'error' : (m.kind === 'success' ? 'success' : 'running');
    var res = kind === 'error' ? (m.text || '没跑起来')
      : (kind === 'success' ? (m.text || '完成') : '执行中…');
    return '<div class="cmd ' + kind + '">'
      + '<span class="cmd-line">' + escapeHtml(line) + '</span>'
      + '<span class="cmd-res">' + escapeHtml(res) + '</span></div>';
  }

  /**
   * 单帧模式要跟着显示的那条指令：**历史里最后一条**，而且得真的是一条指令。
   *
   * 为什么要单独处理：单帧模式整屏只留最新一条回复，而指令**不产生回复**——用户点一下
   * /compact，这里要是什么都不画，屏幕上就是一动不动，看着像点了个没反应的按钮。
   *
   * 用「最后一条」而不是「最近一条指令」：中间要是夹了别的消息（指令跑完模型又答了
   * 一句），那条指令已经不是最新的事了，再把它贴在最下面就成了过期通知。
   *
   * 最后还有一道时间判断，别删。单帧模式的回答是走 SSE 的 reply 那条路来的，它
   * **不往 history 里塞东西**（只有聊天模式才塞），所以 history 的尾巴会一直停在那条
   * 指令上。不加这一道，新回答到了之后底下还挂着一条「执行中…」，看着像它卡住了。
   */
  function commandTail() {
    var h = state.history || [];
    var last = h.length ? h[h.length - 1] : null;
    if (!last || last.role !== 'command') return null;
    var lt = (state.latest && state.latest.timestamp) || 0;
    if (lt && last.timestamp && last.timestamp < lt) return null;
    return last;
  }

  /**
   * 一个会话 id 的「能区分人的那一段」。
   *
   * **不能直接取 id 的开头几位**：本机的会话 id 长这样 `session-80fd8f3c-…`，
   * 开头八位永远是 `session-`，一排子智能体就会全叫同一个名字。导航栏那边踩过
   * 同一个坑，page.test.mjs 里有一条守卫专门钉着它。所以先把 `session-` 这段
   * 人人相同的前缀去掉，再取一段开头——留下的才是真能区分它们的字符。
   */
  function shortSessionId(id) {
    var s = String(id || '');
    if (s.slice(0, 8) === 'session-') s = s.slice(8);
    if (!s) s = String(id || '');
    return s.slice(0, 8);
  }

  /**
   * 子智能体完工的那张卡片（聊天记录里的一种条目）。
   *
   * 它是**第三样东西**：不是用户说的话，也不是模型的回答，而是「这个会话派出去的
   * 一件事有结果了」。所以既不套用户气泡、也不画成回答正文——套上气泡就变成
   * 「我说过这句话」，混进正文又会被读成模型的话，两种都是假的。
   *
   * 展开/收起交给原生 `<details>`：不写一行脚本、不加一个关键帧，键盘和读屏也都认。
   *
   * 正文**原样贴出来**（`white-space: pre-wrap`，见 .sa-card .sa-body），不再解析：
   * 这段话是 DSH 生成的——它先说清「谁、为什么结束」，再把子智能体最后的原话接上。
   * 那是**转述**，不该由我们这边的渲染器再加工一遍。
   */
  function noticeBlock(m) {
    var _t = typeof tr === 'function' ? tr : function (_, fb) { return fb; };
    var who = m.senderSessionId ? shortSessionId(m.senderSessionId) : '';
    var when = m.timestamp ? timeLabel(m.timestamp) : '';
    return '<details class="sa-card"><summary><b>' + escapeHtml(_t('subagentDone', '子智能体完工')) + '</b>'
      + (who ? '<span>' + escapeHtml(who) + '</span>' : '')
      + (when ? '<span>' + escapeHtml(when) + '</span>' : '')
      + '</summary><div class="sa-body">' + escapeHtml(m.text || '') + '</div></details>';
  }

  /**
   * 单帧模式要跟着显示的那条通知：**历史里最后一条**，而且得真的是一条通知。
   *
   * 判据和 commandTail 完全一样，连那道时间判断都照抄，理由也一样：
   *   - 用「最后一条」而不是「最近一条」：中间要是夹了别的消息（父级被唤醒后又答了
   *     一句），那条通知已经不是最新的事了，再贴在最下面就成了过期通知；
   *   - 单帧模式的回答走 SSE 的 reply 那条路，**不往 history 里塞**，所以 history
   *     的尾巴会一直停在那条通知上——不挡一下，新回答到了之后底下还挂着它。
   */
  function noticeTail() {
    var h = state.history || [];
    var last = h.length ? h[h.length - 1] : null;
    if (!last || last.role !== 'notice') return null;
    var lt = (state.latest && state.latest.timestamp) || 0;
    if (lt && last.timestamp && last.timestamp < lt) return null;
    return last;
  }

  /* ================= 聊天页滚动：唯一权威（2026-12-13 重构） =================
   *
   * 用户口径四条，缺一不可：
   *   ① 流式回答在长的时候，页面跟着底部走；
   *   ② 回答正文第一行顶到视口顶部就**停住**，之后内容继续长、页面不动；
   *   ③ 回答落定（写完）不发生任何跳动，就停在原处；
   *   ④ 用户自己往上翻之后，重画、图片加载、键盘变化都不许抢位置；
   *      他自己把页面滑回底部，才恢复跟随。
   *
   * 改之前是**七个地方各写一次 scrollTop、各读自己那套旧状态**（renderChat /
   * renderFull / renderMinimal / 图片加载补偿 / 流式跟随 / 流式重画 /
   * stickBottomSoon / paintQueue / fit / 发送回显）。修一个，另外六个接着抢——
   * 真机上看到的就是「刚停住又被拽走」。现在照参考实现（deepseek chat-demo 的
   * MessageList 那一套 sticky + ResizeObserver）收敛成三条规矩：
   *
   *   1. **只有一个写入点**：chatSetTop()。别处一律不许再写 mainEl.scrollTop。
   *   2. **只有一种「别动」**：用户自己翻走的那种（chatLeft）——一个字都不写，
   *      直到他自己滑回底部。注意：**「停在回答第一行」不在此列**（见下一条）。
   *   3. **只有一处判定**：chatAfterContentChange()。内容尺寸一变（尺寸观察器或
   *      整块重画之后）都走它：跟随就往下走；第一行够到视口顶部就把它钉住。
   *
   * 「停在第一行」为什么要**一直钉**、而不是算一次就不动（2026-12-13 真机改口）：
   * 回答上方的东西还会变——工具调用摘要行出现、用户消息块重新排版、图片晚到——
   * 它们一变高，回答整体就被往下推。只算一次的话，那一截位移就永久留在那儿：
   * 真机量到落定后第一行低下去约 170px，上面露着用户消息的尾巴和工具行。
   * 所以冻结之后每一次尺寸变化都**重新量一遍**「让第一行落在视口顶上 12px 要滚到哪」，
   * 差超过 1px 就写回去（方向朝上也算）。视觉上那一行纹丝不动，才是用户要的「停住」。
   * 由此「冻结=零写入」那条旧口径作废：冻结期间可以有**补偿写入**，
   * 它存在的目的恰恰是让位置不变。
   */
  var chatSticky = true;        // 唯一权威：要不要跟随底部
  var chatLastTop = 0;          // 上一次已知位置：分清「用户动手」和「我们自己写」
  var chatLeft = false;         // 用户自己翻走的：在这之前，一个字节都不许写
  var chatAnchor = '';          // 冻结锚点：'' 没冻结 / 'live' 钉正在写的那段 / 'said' 钉落定那条
  var chatAnchorSaid = 0;       // 锚点是 .said 时它的条数（用来分清「落定」和「工具调用空窗」）
  var chatScrollGuard = false;  // 我们自己在写：那一次滚动事件不算用户动作
  var chatProgrammatic = false; // 同上，但覆盖**每一次** chatSetTop（不只重画那一段）
  var chatFingerDown = false;   // 手指（或指针）正按在列表上
  var chatInertiaUntil = 0;     // 松手之后的惯性窗口：这一段里的位移**不算**用户意图
  var chatWheelUntil = 0;       // 滚轮：没有手指，但也是人在滚（给同样长的窗口）
  var chatGestureFrom = 0;      // 按下那一刻的位置：松手时按净位移补判一次
  var chatResizeObserver = null;
  var chatBound = false;
  var chatRoundSeen = null;     // 已经认过的「这一轮」（见 chatNoticeNewContent）
  var CHAT_PIN_GAP = 12;        // 第一行停在视口顶上往下 12px：main 自己带 16px 内边距
  var CHAT_INERTIA_MS = 420;    // 松手后惯性滑行的窗口：这段位移不算「用户要走」

  /** 现在几点（毫秒）。页面里用 performance.now；测试替身可以塞一个假的进来。 */
  function chatNow() {
    if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') {
      return performance.now();
    }
    return Date.now();
  }

  /** 手指/指针按下：从这一刻起，列表上的位移才算「用户在动」。 */
  function chatGestureDown() {
    chatFingerDown = true;
    chatInertiaUntil = 0;
    chatGestureFrom = mainEl.scrollTop;
  }

  /**
   * 手指/指针离开：之后 `CHAT_INERTIA_MS` 是惯性滑行，不算用户意图。
   *
   * 松手这一刻还要按**净位移**补判一次：滚动事件在快速甩动时可能被合并，
   * 手指按着的那一段里一个事件都没来，全靠这里兜住，否则「他明明上滑了」会漏掉。
   */
  function chatGestureUp() {
    if (!chatFingerDown) return;
    chatFingerDown = false;
    chatInertiaUntil = chatNow() + CHAT_INERTIA_MS;
    var net = mainEl.scrollTop - chatGestureFrom;
    chatLastTop = mainEl.scrollTop;
    if (net < -8) {
      chatSticky = false;
      chatLeft = true;
      chatAnchor = '';
    }
  }

  /**
   * 这一次位移能不能当成「用户要走」。
   *
   * **只有手指按着时才算**（2026-12-13 真机口径）：松手之后的惯性滑行、
   * 以及我们自己/浏览器写出来的位移，都不是他要走。松手后的那 420ms 显式记成
   * 惯性窗口——它拦的就是「手一松、页面还在滑，跟随却被关掉」那种假动作。
   * 桌面上的滚轮没有手指，单独给同样长的窗口，否则鼠标用户一滚滚就被跟回底部。
   */
  function chatUserMoving() {
    if (chatFingerDown) return true;
    if (chatNow() < chatInertiaUntil) return false;
    return chatNow() < chatWheelUntil;
  }

  /**
   * 我们要写 scrollTop 了：下一次 scroll 事件是我们自己引起的，不许拿来反推用户意图。
   *
   * 用 rAF 兜底解锁，不用固定毫秒的定时器：滚动事件在「更新渲染」最早那一批派发，
   * rAF 回调排在它后面，所以这一帧的事件一定先到；慢设备上也不会把真实滚动吞掉。
   * （一个 scroll 事件都不发的情况——写入被夹回同一个值——就靠这一帧的 rAF 解开。）
   */
  function chatProgrammaticBegin() {
    chatProgrammatic = true;
    if (typeof requestAnimationFrame !== 'function') { chatProgrammatic = false; return; }
    requestAnimationFrame(function () { chatProgrammatic = false; });
  }

  /** 能滚到的最底下。 */
  function chatMaxTop() {
    return Math.max(0, mainEl.scrollHeight - (mainEl.clientHeight || 0));
  }

  /** 是不是贴着底部（40px 容差：手指惯性、地址栏收起都差几个像素）。 */
  function chatNearBottom() {
    return mainEl.scrollHeight - mainEl.scrollTop - (mainEl.clientHeight || 0) < 40;
  }

  /**
   * **唯一**允许写滚动位置的地方。
   *
   * 位置没变（差不到 1px）就一个字都不写：冻结那一下钉住之后，之后每一次尺寸变化
   * 都会重算目标位置，差在 1px 以内就不落笔——所以「位置不动」的时候不会有写入噪音，
   * 真有位移（上方内容变高）才补一笔。
   */
  function chatSetTop(top) {
    if (typeof top !== 'number' || !isFinite(top)) return;
    var target = Math.max(0, Math.min(top, chatMaxTop()));
    if (Math.abs(mainEl.scrollTop - target) < 1) { chatLastTop = mainEl.scrollTop; return; }
    chatProgrammaticBegin();
    mainEl.scrollTop = target;
    chatLastTop = mainEl.scrollTop;
  }

  /** 正在流出来的那一段的文字（没有就是空串）。只有它在长的时候才有「停住」这回事。 */
  function chatLiveText() {
    return typeof state.live === 'string' ? state.live.trim() : '';
  }

  /**
   * 把某一块的**正文第一行**顶到视口顶部（留 12px）要滚到哪：现读现算，不猜。
   *
   * 用两个矩形的差值算，而不是 `offsetTop`：`main` 上没有 `position: relative`，
   * `offsetTop` 会一路找到 body 去。矩形差值不管定位上下文怎么变都对。
   */
  function chatLineTop(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    if (typeof mainEl.getBoundingClientRect !== 'function') return null;
    var line = firstContentLine(el);
    if (!line || typeof line.getBoundingClientRect !== 'function') return null;
    var gap = line.getBoundingClientRect().top - mainEl.getBoundingClientRect().top;
    return mainEl.scrollTop + gap - CHAT_PIN_GAP;
  }

  /** 正在流出来的那一段的第一行：只有它才有「到顶就停」这条线。 */
  function chatLivePin() {
    if (!chatLiveText() || !replyEl || typeof replyEl.querySelector !== 'function') return null;
    return chatLineTop(replyEl.querySelector('.live'));
  }

  /**
   * 冻结锚点在**现在**的版面里是哪一行，以及要滚到哪才能把它顶在 12px。
   *
   * 两种锚点、一个切换点：
   *   · `'live'`——正在写的那一段。它还在就钉它。
   *   · `'said'`——落定之后那一条。切换的判据是**`.said` 多出来一条**：
   *     流式块消失有两种原因，只有这一种代表「写完了」。另一种是工具调用中间态
   *     （live 清空一会儿再长出来），那时候一条新的 .said 都还没出现，钉谁都错，
   *     所以什么都不做（返回 null，这一下不写）。
   *   · 又落了不止一条（比如别处唤醒出的新回答）：不认这个锚点了，免得把页面拽到
   *     别的回答上去——清掉，让下一次判定重新开始。
   */
  function chatAnchorTop() {
    if (!replyEl || typeof replyEl.querySelector !== 'function') return null;
    var saids = typeof replyEl.querySelectorAll === 'function' ? replyEl.querySelectorAll('.said') : [];
    var count = saids ? saids.length : 0;
    if (chatAnchor === 'live') {
      var liveEl = replyEl.querySelector('.live');
      if (liveEl) return chatLineTop(liveEl);
      if (count === chatAnchorSaid + 1) {
        chatAnchor = 'said';
        chatAnchorSaid = count;
      } else if (count !== chatAnchorSaid) {
        chatAnchor = '';
        return null;
      } else {
        // 工具调用把 live 清空了，还没落定：这一下没有锚点可钉。
        return null;
      }
    }
    if (chatAnchor !== 'said') return null;
    if (count !== chatAnchorSaid) { chatAnchor = ''; return null; }
    return count ? chatLineTop(saids[count - 1]) : null;
  }

  /**
   * 内容变了之后**唯一**的一次判定。
   *
   * 四种状态，各归各的：
   *   · 用户自己翻走的（chatLeft）→ 一个字都不动。
   *   · 停在回答第一行上的（chatAnchor）→ **钉住那一行**：重算位置，差 >1px 就补偿。
   *   · 跟随中、第一行还够不着顶     → 贴底（这就是「跟着长」）。
   *   · 跟随中、第一行够到顶了       → 钉在 12px，切进冻结锚点。
   *
   * 跟随阶段仍是只往下、不往上拉：内容变矮（流式块换成落定块、键盘收起）该由浏览器
   * 自己夹，我们回拉一次就是一次看得见的跳动。冻结阶段不受这条约束——那时候
   * 「往上补偿」正是为了不让画面动（上方内容变高把回答顶下来了）。
   */
  function chatAfterContentChange() {
    if (chatLeft) return;
    if (chatAnchor) {
      var anchor = chatAnchorTop();
      if (anchor !== null) chatSetTop(anchor);
      return;
    }
    if (!chatSticky) return;
    var max = chatMaxTop();
    var pin = chatLivePin();
    // 第一行正好顶到视口顶部（pin 落在当前位置或更下面，且上方还有内容可滚）：
    // 精确停在它上面 12px，这一轮到此为止。
    if (pin !== null && pin < max && pin >= mainEl.scrollTop) {
      chatSetTop(pin);
      chatSticky = false;
      var saids = typeof replyEl.querySelectorAll === 'function' ? replyEl.querySelectorAll('.said') : [];
      chatAnchor = 'live';
      chatAnchorSaid = saids ? saids.length : 0;
      return;
    }
    // 还没到（或者已经越过：重连补到的长段落、刚发出一条新指令而流式块还是上一轮的）
    // ——照旧贴底。越过时往上拉一次就是一次跳动，所以不做。
    if (max < mainEl.scrollTop) { chatLastTop = mainEl.scrollTop; return; }
    chatSetTop(max);
  }

  /**
   * 用户滚动：这是**唯一**能把「要不要跟随」关掉的入口。
   *
   * 三层闸门，缺一不可：
   *   ① **程序写入锁**（chatProgrammatic / chatScrollGuard）：这一次事件是我们自己写出来的，
   *      只更新位置记忆，不判断意图。不然就是自己触发自己。
   *   ② **手势**：只有手指按着、或者刚松手还在惯性窗口里，位移才算「用户在动」。
   *      松手后的惯性滑行不是意图（把惯性当成「他上翻了」，会出现「明明没动，它却不跟了」）。
   *   ③ **方向**：往上才算「他走了」；往下但没到底只是「他在往下读」，锚点作废但不记成走开。
   *
   * **滑回底部**恢复跟随（锚点作废——他要看的是页尾），但同样只认「人在动」：
   * 文档变矮（收起的执行区、换掉的一条回答）会把位置**夹**到底部附近，那不是他要跟；
   * 认成跟随的话，下一次内容变化就会从「停在第一行」跳回页尾——真机上真出现过
   * （2026-12-13：落定 44 秒后页面自己跳到底，写入的栈是 follow 那条）。
   */
  function chatOnScroll() {
    var top = mainEl.scrollTop;
    if (chatProgrammatic) {
      chatProgrammatic = false;
      chatLastTop = top;
      return;
    }
    if (chatScrollGuard) return;
    if (chatNearBottom()) {
      // 已经在跟随的保持跟随；否则要有人真在动（手指按着/刚滚过轮），才谈「回到跟随」。
      if (chatSticky || chatUserMoving()) {
        chatSticky = true;
        chatLeft = false;
        chatAnchor = '';
      }
      chatLastTop = top;
      return;
    }
    var moved = top - chatLastTop;
    chatLastTop = top;
    if (Math.abs(moved) <= 1) return;
    if (!chatUserMoving()) return;
    chatSticky = false;
    chatAnchor = '';
    if (moved < 0) chatLeft = true;
  }

  /**
   * 新的一轮开始了：重新开始跟随（对应参考实现里 `[session.id, lastMessageId]` 那一下）。
   *
   * `force` 只给用户自己的动作（按发送、点回到底部、换到一个没看过的会话）——
   * 那些动作的意思是「我要跟着它走」，他先前翻走的位置就此作废。
   * 其余调用（本地回显晚到、新的一轮从别处推来）都不带 force：他要是已经自己翻上去了，
   * 就当没这回事（2026-09-22 那条「别把翻历史的用户拽回来」）。
   */
  function chatResumeFollow(force) {
    if (!force && chatLeft) return;
    chatLeft = false;
    chatAnchor = '';
    chatSticky = true;
    chatLastTop = mainEl.scrollTop;
  }

  /** 跟随状态下的「到底」：不跟随就一个字都不动。 */
  function chatScrollToBottom() {
    if (!chatSticky) return;
    chatSetTop(chatMaxTop());
  }

  /**
   * 新回答到达时的判定，**只此一处**。
   *
   * 判据只有一样：**历史里的用户指令**（条数 + 最后一条的身份）。理由是另外两种信号
   * 单独出现时都不能当判据，而它们伴随新一轮出现时一定带着这条用户指令：
   *
   * · **新的 live** 不能单独算：一轮里工具调用前后 live 会先清空再长出来
   *   （见 applySnapshot 那条注释）。把它算成新一轮的话，页面刚在回答第一行停住，
   *   就会因为一次工具调用被拽回去——那正是这次要消灭的跳动。
   * · **新的 .said** 也不能单独算：那正是「回答落定」这一刻。它一到就重新跟随的话，
   *   页面会从停住的位置跳回页尾——用户 2026-12-13 说的「落定不许跳」就没了。
   *
   * 也就是说：新的 live / 新的 .said 只要**伴随着一条新的用户指令**，这里就一定会
   * 认出来（手机本地回显会往历史里塞那一条，别的设备发的那条会随快照一起下来）；
   * 而同一轮里的工具调用、落定这两件事，一个都不会被误当成新一轮。
   */
  function chatNoticeNewContent() {
    var h = state.history || [];
    var users = 0;
    var lastUser = '';
    for (var i = 0; i < h.length; i++) {
      var m = h[i];
      if (!m) continue;
      if (m.role === 'user') {
        users += 1;
        lastUser = String(m.id || m.timestamp || '');
      }
    }
    var key = users + ':' + lastUser;
    var seen = chatRoundSeen;
    chatRoundSeen = key;
    if (seen === null || seen === key) return false;
    chatResumeFollow();
    return true;
  }

  /**
   * 装一次就够的几根线：尺寸观察（内容一变就走那一次判定）+ 手势起止。重复调用无副作用。
   *
   * 滚动那条线**不在这里挂**：它已经在 page-app.js 上挂给 onMainScroll 了，
   * 权威状态从那里更新（见 onMainScroll）。同一件事挂两根线，只会让「这次滚动
   * 是谁引起的」更难查。
   *
   * 手势为什么必须记：只靠「scrollTop 变小」判断用户上翻，会把**松手后的惯性**、
   * 以及**我们自己写出来的滚动**都当成用户意图。前者表现为「明明没动，它却不跟了」，
   * 后者就是自己触发自己。触摸和指针都记（不同 WebView 给的事件不一样），
   * 指针设备（桌面上的浏览器、投屏）没有 touch，靠 pointer 那条。
   */
  function chatBindListeners() {
    if (chatBound) return;
    chatBound = true;
    var bind = function (el, type, fn, opts) {
      if (!el || typeof el.addEventListener !== 'function') return;
      try { el.addEventListener(type, fn, opts); } catch (e) { /* 测试替身没有这个事件 */ }
    };
    bind(mainEl, 'touchstart', chatGestureDown, { passive: true });
    bind(mainEl, 'touchend', chatGestureUp, { passive: true });
    bind(mainEl, 'touchcancel', chatGestureUp, { passive: true });
    bind(mainEl, 'pointerdown', chatGestureDown, { passive: true });
    bind(mainEl, 'pointerup', chatGestureUp, { passive: true });
    // **`pointercancel` 不能当成「手抬起来了」**（2026-12-13 真机踩到）：Chrome 一旦把这次
    // 触摸判定成滚动，就会发 pointercancel —— 手指明明还按在屏幕上拖着。把它当松手，
    // 整段拖动就落进「惯性窗口」，于是「他真的上滑了」反而漏判、跟随关不掉。
    // 松手的判据只认 touchend / pointerup（分别覆盖触摸和鼠标）。
    // 桌面上的滚轮：没有手指，但也确实是人在滚。给它一个窗口，避免"滚完立刻跟回底部"。
    bind(mainEl, 'wheel', function () { chatWheelUntil = chatNow() + CHAT_INERTIA_MS; }, { passive: true });
    if (typeof ResizeObserver !== 'function' || !replyEl) return;
    try {
      chatResizeObserver = new ResizeObserver(function () { chatAfterContentChange(); });
      chatResizeObserver.observe(replyEl);
      chatResizeObserver.observe(mainEl);
    } catch (e) { chatResizeObserver = null; }
  }

  function releaseChatScrollGuard() {
    var run = function () { chatScrollGuard = false; };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else setTimeout(run, 0);
  }

  function atBottom() {
    // 48px 是「差不多到底了」的容差。手指滚动的惯性、地址栏收起都会差几个像素，
    // 卡得太死会变成「我明明就在底部，它却不跟着走了」。
    return mainEl.scrollHeight - mainEl.scrollTop - (mainEl.clientHeight || 0) < 48;
  }

  /**
   * 「对齐开头」到底对齐谁：**正文第一行**，不是外面那层容器。
   *
   * 流式那段把虚线移到不占高度的 ::before 上，第一行和落定回答的第一行在同一高度；
   * 这条函数保证两边量的都是**正文第一行**，而不是外面那层容器。2026-10-22 真机报的
   * 「落定第一行往上跳 14px」就是按容器顶量出来的。
   *
   * 用户气泡没有 `.md`，它自己的内边距就是文字位置，直接返回气泡本身；
   * 被按停的回答前面有「已停止」那条，要让它露出来，不能只锚正文。
   */
  function firstContentLine(el) {
    if (!el || typeof el.querySelector !== 'function') return el;
    if (el.classList && el.classList.contains('bubble')) return el;
    var first = el.firstElementChild;
    if (first && first.classList && first.classList.contains('reply-bar')) return first;
    var md = el.querySelector('.md');
    if (!md) return el;
    return md.firstElementChild || md;
  }

  /**
   * 聊天记录**一次铺多少条**，以及这次已经铺到多少条。
   *
   * 用户 2026-09-30 报的：在导航栏点一个没选中的会话，切过去很慢。查下来不是网络、
   * 也不是服务端取数（本机实测那三个接口 168 / 36 / 107 毫秒），而是这一页**一次把
   * 推上来的 200 条记录全铺出来**。这 200 条本来就已经在页面手里了——所以「往上多放
   * 一点」是个纯本地动作，不用再问服务端，也该是瞬时的。
   *
   * 40 这个数：一屏通常放得下三到五段长回答，40 条够铺六七屏；首屏只干五分之一的活，
   * 而往上翻的人一次也就看一屏，翻不到边界。
   */
  var CHAT_PAGE = 40;
  var chatWindow = CHAT_PAGE;   // 从最新那条往回数，这次铺了多少条
  var chatWindowFor = null;     // 上面这个数是哪个会话的（换会话要收回首屏，见 renderChat）
  var chatLoaded = 0;           // 本地一共有多少条可铺（滤掉排队那条之后），由 renderChat 记
  var chatGrowArmed = true;     // 这一轮靠近顶部已经放过一屏没有（见 maybeGrowChat）

  /** 触发线：离顶一屏的四分之一以内。放一屏和那颗提示共用这一条，别写成两个数。 */
  function chatEdge() {
    return Math.min(160, Math.max(60, (mainEl.clientHeight || 0) / 4));
  }

  /** 顶上那颗「往上滑看更早的」的元素（没铺出来就没有）。 */
  function moreNoteEl() {
    return replyEl.querySelector ? replyEl.querySelector('.more-note') : null;
  }

  /**
   * 那句提示现在该不该露脸：**近了顶部、又不在底部**。
   *
   * 两个条件缺一不可——
   *   · 离顶远了它就没用：再往上滑一下就自动放一屏，用不着它催；
   *   · 在底部时它必须收起来（用户 2026-09-30 真机提的那条）：那句话是催人往上滑的，
   *     人已经在最底下读内容了，它挂在那儿只剩挡视线。
   */
  function chatNoteVisible() {
    if (atBottom()) return false;
    return mainEl.scrollTop <= chatEdge();
  }

  /**
   * 把提示的露 / 收跟当前位置对齐。
   *
   * 这是**滚动时**的那一半。重画只在快照来的时候发生，而用户从中间一路滑到底
   * 是不会等快照的——不在滚动里收，那条提示就会一直挂在顶上（真机就是这么发现的）。
   */
  function paintChatNote() {
    var el = moreNoteEl();
    if (!el || !el.classList || typeof el.classList.toggle !== 'function') return;
    el.classList.toggle('hide', !chatNoteVisible());
  }

  /** 这一条用户消息是不是长到该折叠。按字数与行数估，手机宽度下 240 字约十几行。 */
  /**
   * 「引用追问」（2026-11-14）：把这条消息折叠成几行引用，塞进输入框。
   *
   * 为什么不直接把原文全塞进去：一条回答常常几十行，整段塞进输入框会把
   * 你要问的问题挤到看不见的地方——引用只要**留下线索**就够。
   */
  function quoteText(text) {
    var lines = String(text || '').split('\n').map(function (one) { return one.trim(); }).filter(Boolean)
    var head = lines.slice(0, 2).join(' ')
    if (head.length > 80) head = head.slice(0, 80) + '…'
    var more = lines.length > 2 ? '（前两行，共 ' + lines.length + ' 行）' : ''
    return '> ' + head + more + '\n\n'
  }

  function quoteBtn(text) {
    var _t = typeof tr === 'function' ? tr : function (_, fb) { return fb; };
    var ql = _t('quote', '引用');
    var qt = _t('quoteTitle', '引用这一条接着问');
    return '<button class="quote-link" type="button" aria-label="' + escapeHtml(ql) + '" title="' + escapeHtml(qt) + '"'
      + ' data-quote="' + escapeHtml(text) + '">' + escapeHtml(ql) + '</button>'
  }

  function isLongUserText(text) {
    var s = text || '';
    if (s.length > 240) return true;
    return s.split('\n').length > 9;
  }

  /** 展开过的用户消息（键 = 会话 + 时间戳）。重画时靠它把「收起」状态留住。 */
  var expandedUserMsgs = Object.create(null);

  /**
   * 一条消息的 HTML。从 renderChat 的逐条循环里提出来：完整模式要把每轮的过程组
   * **穿插进这串消息的原位**（renderFull → trajInterleave），聊天模式直接按顺序拼——
   * 两边画同一条消息必须是同一段代码，两处各写一遍迟早走样。
   */
  /**
   * 这条用户消息带了哪些附件（2026-12-12）。
   *
   * 先看历史里带的：桌面重放出来的那份会带（见 lib/history.js）。
   * 手机自己发的那条历史里没有——它是"发出去那一刻"记的账，那时附件还没有编号。
   * 那就退一步按**轮号**去过程里找：过程那边每轮的用户条目本来就带着附件（lib/trajectory.js）。
   */
  function attachmentsOfMessage(m) {
    if (Array.isArray(m.attachments) && m.attachments.length) return m.attachments;
    var turns = (state.trajectory && state.trajectory.turns) || [];
    // 手机自己发的那条没有轮号（发出去时轮还没开），正文里那串「📎 文件名」也不一定还在
    // ——所以按**时间**找：离这条消息最近、且带附件的那条用户记录就是它。
    var best = null;
    var bestGap = Infinity;
    var at = Number(m.timestamp) || 0;
    for (var i = 0; i < turns.length; i++) {
      var entries = turns[i].entries || [];
      for (var j = 0; j < entries.length; j++) {
        var one = entries[j];
        if (!one || one.kind !== 'user' || !Array.isArray(one.attachments) || !one.attachments.length) continue;
        if (m.turn != null && String(turns[i].turn) === String(m.turn)) return one.attachments;
        var gap = Math.abs((Number(one.timestamp) || 0) - at);
        if (gap < bestGap) { bestGap = gap; best = one.attachments; }
      }
    }
    // 15 秒内算同一条：发出去到这一轮开起来，中间不会更久。
    if (best && bestGap <= 15000) return best;
    return [];
  }

  function chatMsgHtml(m) {
    // 指令行：这是会话做的一个动作，不是谁说的话，单独一种长相——
    // 不套气泡、不给复制按钮（见 commandBlock 的说明）。
    if (m.role === 'command') return commandBlock(m);
    // 子智能体完工的通知：同一类「会话做的事」，画成一张可展开的卡片
    // （见 noticeBlock 的说明）。它没有复制按钮，也没有气泡。
    if (m.role === 'notice') return noticeBlock(m);
    var _t = typeof tr === 'function' ? tr : function (_, fb) { return fb; };
    // 被按停的那一轮：标一句，别让人以为模型答到一半断了。
    var stopped = m.interrupted ? '<span class="stopped">' + escapeHtml(_t('stopped', '已停止')) + '</span>' : '';
    var copyLabel = _t('copy', '复制');
    // 两种消息都给复制按钮。自己敲的指令也常有「再发一遍」「拿去别处用」的时候，
    // 原来只给 AI 气泡，用户反馈自己的话复制不了。
    var copyBtn = '<button class="copy" type="button" aria-label="' + escapeHtml(copyLabel) + '" title="' + escapeHtml(copyLabel) + '"'
      + ' data-copy="' + escapeHtml(m.text) + '">' + ICON_COPY + '</button>'
      + quoteBtn(m.text);
    if (m.role === 'user') {
      // 自己的指令：仍然是气泡，靠右。自己敲的是纯文本，不走 markdown——
      // 不然打几个星号就变样了。
      // 长指令先折起来：露开头几行 + 一个「展开」，不让它把整屏撑满。
      var key = (state.boundSessionId || '') + '|' + (m.timestamp || 0);
      var longText = isLongUserText(m.text);
      var expanded = !!expandedUserMsgs[key];
      var bodyText = String(m.text || '');
      // 图片附件直接画出来（2026-12-12 用户要求）：以前只有一行「📎 文件名」，
      // 想看那张图还得回电脑。地址指向 /mini/api/attachment，走加密通道取字节
      // （App 里由页面最前面那层改道层接管，取回来换成 blob:）。
      //
      // **顺序要紧**：先把图画出来，再决定正文要不要吃掉那行附件清单——反过来的话
      // `pics` 还是空的，条件永远不成立，就成了"图和文件名一起显示"（2026-12-12 真机）。
      var pics = '';
      var picsList = attachmentsOfMessage(m);
      // 刚发出去那条：先用本地那份画（见 page-ui.js 的 _localPics）。
      if (Array.isArray(m._localPics) && m._localPics.length) {
        pics = '<div class="bubble-pics">' + m._localPics.map(function (url) {
          return '<img class="bubble-img" alt="' + escapeHtml(_t('image', '图片')) + '" src="' + escapeHtml(url) + '">';
        }).join('') + '</div>';
      } else if (picsList.length) {
        pics = picsList.map(function (one) {
          if (!one || !one.id) return '';
          // 手机上传的图片是 file 块，而且没有 mediaType（2026-12-12 实测：DSH 给的
          // 附件编号是 sha256:…，类型字段是空的）。按扩展名认图是为了以后能把它们画出来；
          // 但**取不到字节时不显示破图**——那种情况下面那行「📎 文件名」照旧留着。
          var isImage = one.kind === 'image' || /^image\//i.test(one.mediaType || '')
            || /\.(png|jpe?g|gif|webp|bmp|heic)$/i.test(one.name || '');
          if (!isImage) return '';
          return '<img class="bubble-img" alt="' + escapeHtml(one.name || _t('image', '图片')) + '"'
            + ' data-attach-image="' + escapeHtml(one.id) + '"'
            + ' src="' + escapeHtml(attachmentUrl(one.id)) + '">';
        }).join('');
        if (pics) pics = '<div class="bubble-pics">' + pics + '</div>';
      }
      // 图已经画出来了，「📎 文件名」那行就是重复的。但用户自己写的话要留着——
      // 只吃掉以 📎 开头的附件清单行。
      if (pics) {
        bodyText = bodyText.split('\n').filter(function (line) { return !/^\s*📎\s*/.test(line); }).join('\n').trim();
      }
      var body = bodyText.trim()
        ? '<div class="bubble-text'
          + (longText && !expanded ? ' clamped' : '') + '">' + renderMasked(bodyText, linkify) + '</div>'
        : '';
      // 一个字的正文都没有、也没画出图：给一行灰字说明，别留个空气泡
      // （2026-12-12 真机：只发图片的消息在历史里没有正文，气泡是空的）。
      if (!pics && !body) {
        body = '<div class="bubble-text muted">' + escapeHtml(_t('attachmentOnly', '📎 文件')) + '</div>';
      }
      var more = longText
        ? '<button class="bubble-more" type="button" data-more="' + escapeHtml(key)
          + '" aria-expanded="' + (expanded ? 'true' : 'false') + '">'
          + escapeHtml(expanded ? _t('collapse', '收起') : _t('expand', '展开')) + '</button>'
        : '';
      return '<div class="bubble user">' + pics + body + more
        + '<span class="meta">' + stopped + timeLabel(m.timestamp) + copyBtn + '</span></div>';
    }
    // AI 的回答：**不套气泡**（用户要求「参考单帧模式那样」）。
    // 于是一左一右、一个有框一个没框，正好分得清谁说的。
    var msgId = (state.boundSessionId || '') + '|' + (m.id || m.timestamp || '') + '|' + (m.turn || '');
    var ttsBtn = typeof ttsBtnHtml === 'function' ? ttsBtnHtml(msgId, m.text) : '';
    return '<div class="said">'
      + (stopped ? '<div class="reply-bar">' + stopped + '</div>' : '')
      + '<div class="md">' + renderMasked(m.text, mdToHtml) + '</div>'
      + '<div class="reply-foot">' + copyBtn + ttsBtn
      + '<span class="time">' + timeLabel(m.timestamp) + '</span></div></div>';
  }

  /**
   * 聊天那一串的「料」：滤掉排队那条、按窗口裁好、逐条变行。
   *
   * 返回的是**结构**（行数组 + 对应消息 + 滤后全量），不是拼好的字符串——
   * renderChat 直接按顺序拼；renderFull 拼之前要把每轮的过程组插进 rows 的
   * 原位（见 trajInterleave），只有结构在手才插得动。
   *
   * searchTurns 是「搜索命中的轮号」（只在完整模式搜索时给）：命中轮的消息
   * 哪怕在窗口外也要露出来（10.3-3，「命中组在原位强开」的原位得先在场）。
   */
  function buildChat(searchTurns) {
    // 换了会话就把窗口收回首屏：上一个会话铺到多少条都不该跟过来——那正是这次要修的慢。
    // 判据用会话 id 而不是 history 的引用：服务端每次推的都是整份新数组，比引用永远「变了」。
    if (chatWindowFor !== state.boundSessionId) {
      chatWindowFor = state.boundSessionId;
      chatWindow = CHAT_PAGE;
    }
    // **还在排队的那条不算「已发出」，这里要把它从聊天记录里滤掉。**
    //
    // 用户 2026-09-22 实机提的：「排队的指令在轮到之前不该出现在指令气泡里，
    // 就像发出去了一样，应该轮到再发出去。」
    //
    // 光在发送时不记账还不够。DSH 的一条排队消息可能被**领走一步、那一步又被驳回、
    // 于是退回队列**（dsh-agent 的原话：preserve queued and steering inbox items
    // instead of discarding them）。退回去的时候，早先那条「它开始跑了」的事件已经
    // 发过，聊天记录就此留下一笔——而队列里也还有它。实测抓到过同一个 id 两处都在。
    //
    // 所以判据不能是事件，得是**队列本身**：队列里有它，它就还没轮到。
    // 等它真跑起来、从队列里消失，这一笔自然就露出来了。
    var queuedIds = {};
    (state.queued || []).forEach(function (q) { if (q && q.id) queuedIds[q.id] = true; });
    var list = (state.history || []).filter(function (m) {
      return !(m.role === 'user' && m.id && queuedIds[m.id]);
    });
    // 先记「本地一共有多少条」再分支：下面那条「还没有对话记录」的路也要把数记成 0，
    // 不然中途清空一次（服务端正在重读）会留着一个旧的条数，让 maybeGrowChat 白忙一场。
    chatLoaded = list.length;
    if (!list.length && !state.running && !state.live && !(state.queued || []).length) {
      // 「正在读」和「确实没有」是两件事，分开说。点开一个插件没看过的会话时，
      // 服务端要去 DSH 的会话记录里读它那一段（最大的那条 20 MB、约半秒），
      // 这期间说「还没有对话记录」会让人以为这个会话本来就是空的。
      var _t = typeof tr === 'function' ? tr : function (_, fb) { return fb; };
      return {
        empty: state.historyLoading
          ? '<div class="placeholder">' + escapeHtml(_t('loadingHistory', '正在读取这个会话的记录…')) + '</div>'
          : '<div class="placeholder">' + _t('chatEmpty', '还没有对话记录。') + '</div>',
        moreNote: '', rows: [], list: [], all: [],
      };
    }
    // **只铺最近那几十条**，剩下的留在手里等用户往上滑（来由见 CHAT_PAGE 那段）。
    // 切在**滤掉排队那条之后**：不然被滤掉的那条会白占一个名额。
    var older = Math.max(0, chatLoaded - chatWindow);
    // 搜索命中轮把窗口上沿抬到自己（10.3-3）：不然命中的过程组按「组跟消息走」
    // 的规矩被裁在窗口外，搜得到、看不见。
    if (searchTurns && searchTurns.length) {
      for (var t = 0; t < list.length; t++) {
        if (list[t] && searchTurns.indexOf(String(list[t].turn)) >= 0 && t < older) {
          older = t;
          break;
        }
      }
    }
    var all = list;
    if (older) list = list.slice(older);
    // 「上面还有，往上滑」要贴在**看得到的顶上**，而且**离顶远了就收起来**——
    // 两处讲究见 .more-note 的样式注释。露 / 收在这里先按当前位置定一次，
    // 之后由滚动里的 paintChatNote 接着跟。
    var _t2 = typeof tr === 'function' ? tr : function (_, fb) { return fb; };
    var moreNote = older
      ? '<div class="more-note' + (chatNoteVisible() ? '' : ' hide') + '">' + escapeHtml(_t2('loadEarlier', '往上滑看更早的')) + '</div>'
      : '';
    return { empty: null, moreNote: moreNote, rows: list.map(chatMsgHtml), list: list, all: all };
  }

  /**
   * 合并重画（2026-12-01）。
   *
   * `receiveTrajectoryFrame` 与轨迹帧的回调一直这么调它，但**函数本身从来没定义过**
   * ——浏览器里异步报错被吞掉，页面照常显示；App 的 WebView 在首屏就撞上它，
   * 渲染中断，整页纯白。这是白屏的真凶。
   *
   * 语义按调用处的注释来：同一帧内多次请求只画一次（工具参数是一段段推过来的，
   * 每来一段就换整块 HTML 会导致"每一步都跳"）。
   */
  var renderSoonPending = false;

  function renderSoon() {
    if (renderSoonPending) return;
    renderSoonPending = true;
    var run = function () {
      renderSoonPending = false;
      // 合并的是“重画一次”，不是强制聊天模式：完整模式必须保留轨迹穿插。
      try { render(); } catch (e) { /* 重画失败不能把后续帧也拖垮 */ }
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else setTimeout(run, 16);
  }

  /** 同一张图在整块重画前后暂时保留原尺寸，避免浏览器先夹取滚动位置。 */
  function chatImageKey(img, seen) {
    var base = String(img.getAttribute('data-attach-image') || img.getAttribute('src') || img.getAttribute('alt') || 'img');
    seen[base] = (seen[base] || 0) + 1;
    return base + '#' + seen[base];
  }

  function captureChatImageBoxes() {
    var boxes = Object.create(null);
    var seen = Object.create(null);
    if (!replyEl.querySelectorAll) return boxes;
    Array.prototype.forEach.call(replyEl.querySelectorAll('img') || [], function (img) {
      if (!img.getBoundingClientRect) return;
      var rect = img.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) return;
      boxes[chatImageKey(img, seen)] = { width: rect.width, height: rect.height };
    });
    return boxes;
  }

  function restoreChatImageBoxes(boxes) {
    var seen = Object.create(null);
    if (!replyEl.querySelectorAll) return;
    Array.prototype.forEach.call(replyEl.querySelectorAll('img') || [], function (img) {
      var box = boxes[chatImageKey(img, seen)];
      if (!box) return;
      img.style.width = box.width + 'px';
      img.style.height = box.height + 'px';
      var release = function () {
        if (img.naturalWidth <= 1) return;
        img.style.removeProperty('width');
        img.style.removeProperty('height');
        img.removeEventListener('load', release);
      };
      if (img.complete && img.naturalWidth > 1) release();
      else img.addEventListener('load', release);
    });
  }

  /**
   * 图片加载完成之后的补偿（2026-12-13 真机抓到根因）。
   *
   * 调用栈证明"回答写到一半忽然跳到底部"就是这里干的：
   *   图片的 load 回调 → 一次「贴底」→ 直接写 scrollTop。
   *
   * 为什么错：当年这里自己判断「跟不跟随」，而那个判断只在**重画时**更新；流式期间
   * 页面根本不重画，它就一直停在"跟随"这个旧值上。于是内容已经长了两千像素、
   * 人早就不在底部了，一张历史图片加载完成照样把页面拽到底。
   *
   * 现在这里不再自己判断：图片撑高内容就是一次「内容变了」，交给那**唯一**一处判定。
   * 跟随就贴底；已经停住或者他翻上去了，那一次判定直接返回，图长多大都不动位置。
   */
  function followChatImages() {
    if (!replyEl.querySelectorAll) return;
    var images = replyEl.querySelectorAll('img');
    Array.prototype.forEach.call(images || [], function (img) {
      if (!img || typeof img.addEventListener !== 'function') return;
      var follow = function () {
        if (img.naturalWidth <= 1) return;
        img.removeEventListener('load', follow);
        chatAfterContentChange();
      };
      img.addEventListener('load', follow);
    });
  }

  /** 内容完全相同时不重写 DOM，避免图片被无谓重建。 */
  var chatHtmlBefore = null;
  function writeChatHtml(html) {
    if (html === chatHtmlBefore) return false;
    replyEl.innerHTML = html;
    chatHtmlBefore = html;
    return true;
  }

  function renderChat() {
    mainEl.classList.remove('center');
    var built = buildChat();
    if (built.empty) {
      replyEl.innerHTML = built.empty;
      return;
    }
    // 新的一轮开始了没有（用户发消息 / 新的回答出现）：只此一处判定。
    chatNoticeNewContent();
    // 重画会换掉整块 HTML：人要是正在往上读（不跟随），位置会被浏览器夹回去
    // （2026-11-14 用户报的跳动）。先记下位置，画完按原样还给他。
    var keepTop = chatSticky ? null : mainEl.scrollTop;
    var imageBoxes = captureChatImageBoxes();
    chatScrollGuard = true;
    if (writeChatHtml(chatFrame(built, built.rows.join(''), (state.live || '').trim() ? liveBlock(state.live) : ''))) {
      restoreChatImageBoxes(imageBoxes);
      followChatImages();
    }
    if (keepTop !== null) restoreScrollTop(keepTop);
    // 跟随：贴底，或者停在回答第一行（就这一次判定）；不跟随：上面刚还原过，一个字都不动。
    chatAfterContentChange();
    releaseChatScrollGuard();
  }

  /**
   * 往上滑到接近顶部，就再放一屏出来。
   *
   * 判据是「离顶部一屏的四分之一以内」，不要求真滑到 0：手机上惯性滚动会滑过头，
   * 卡在 0 反而要等一次回弹才触发。60 是下限（矮屏上四分之一太小，拇指一带就滑过），
   * 160 是上限（高屏上别放得太早，太早等于提前干了下一屏的活）。
   */
  function maybeGrowChat() {
    // 单帧模式那边也在往 main 上滚（回答落定要跳到页面顶端），别把那一下当成「他在往上翻」；
    // 本地都放完了也没什么可放的。完整模式画的也是这串聊天记录，翻页照旧要能放。
    if (state.mode === 'minimal' || chatLoaded <= 0) return;
    if (chatWindow >= chatLoaded) return;
    if (mainEl.scrollTop > chatEdge()) {
      // 滑下来了，这一轮重新装填：**一次靠近只放一屏**。
      // 不装填的话，万一位置校正没顶住（iOS 顶上那截橡皮筋会把人拽回 0），
      // 一次手势就能把 200 条连着放完——那正好把这个改动白做了。
      chatGrowArmed = true;
      return;
    }
    if (!chatGrowArmed) return;
    chatGrowArmed = false;
    growChat();
  }

  /**
   * main 每一次滚动：**先更新权威状态**，再对齐那句提示的露 / 收、看要不要再放一屏。
   *
   * 顺序要紧：maybeGrowChat 会重画，重画会问「跟不跟随」——权威状态要是还停在
   * 上一次滚动时的值，那一下就按错的状态滚了。
   *
   * 滚动这条线全页只有这一根（page-app.js 上挂给 onMainScroll）：chatOnScroll 也由
   * 这里喊，不再另挂一根——同一次滚动跑两遍，只会让「这次滚动是谁引起的」更难查。
   */
  function onMainScroll() {
    chatOnScroll();
    paintChatNote();
    maybeGrowChat();
  }

  /**
   * 往前多放一屏。纯本地动作：那些记录本来就在页面手里，不再问服务端。
   *
   * **放完必须立刻把位置校回来**，这是整件事最容易做坏的一步：往前面插内容，
   * 浏览器不会替你补偿，用户正看着的那一屏会被整个推下去一屏。
   *
   * 补偿用「离底部多远」：这次加的东西全在顶上，底部那一截一个字没动，
   * 所以只要这个距离不变，他眼前那几行就一格都不会走。别去量「原来那条消息」的
   * 矩形来对齐——重画是整块换 innerHTML，那条消息已经不在文档里了，量不着。
   */
  function growChat() {
    var fromBottom = mainEl.scrollHeight - mainEl.scrollTop;
    chatWindow += CHAT_PAGE;
    // 完整模式要走 render() 总分发：直画 renderChat 会把后面那块轨迹区抹掉。
    // （位置补偿和聊天同一套：轨迹区每次重画高度不变，底部那一截没动。）
    if (state.mode === 'full') render();
    else renderChat();
    chatSetTop(mainEl.scrollHeight - fromBottom);
  }

  /**
   * 三种模式各自的提示语。「完整」= 聊天那一串 **+ 每一轮的过程组**，所以三句话
   * 必须跟着模式一起改——收在一处是防两处走样（渲染处和点击处各写一遍的旧写法，
   * 加第三种模式时漏一处，用户看到的就是「点了完整、说明还写着聊天」）。
   */
  function modeHint() {
    var _t = typeof tr === 'function' ? tr : function (_, fb) { return fb; };
    if (state.mode === 'chat') return _t('modeHintChat', '聊天：常规问答对话');
    if (state.mode === 'full') return _t('modeHintFull', '完整：附加每一步过程');
    return _t('modeHintMinimal', '单帧：只留最新一条回复');
  }

  /**
   * 「完整」的底座：聊天那一串**全部照画**（分批、往上滑补页、滚动对齐都照旧），
   * 每一轮的过程组**穿插进它那轮对话的原位**——指令之后、回答之前（10.3-1，
   * 对齐 DSH 聊天视图的 turn-process 位置，2026-10-03 用户裁决「一定要让执行
   * 轨迹的逻辑符合DSH本身」）。三层折叠那套跟着组走，落点规则见 trajInterleave。
   * 但**「正在读取」和「没有过程」必须分清**：loading=true 是服务端还在读会话记录，
   * 不是这个会话没有过程。这期间什么都不说，人就会以为没有过程——所以那句注记
   * 照旧垫在最前面。没轨迹且不在 loading 时一个过程组都不画（这时完整模式和聊天
   * 长得一样，是预期）。
   */
  /**
   * 重画之后把阅读位置还原（2026-11-14）。
   *
   * 整块 HTML 换掉的那一刻，浏览器会先把 scrollTop 夹回合法范围，再重新布局——
   * 人正在往上读的时候，这一下就是"页面忽然跳了"。还原成原来的像素位置即可；
   * 内容真的变短到放不下时，夹到新的底部（那是没有别的选择）。
   *
   * 走同一个写入点：位置没变就不写（不留下一次假的「程序滚动」），
   * 顺手把「上一次已知位置」对齐——紧接着那次滚动事件才不会被当成「用户往上翻」。
   */
  function restoreScrollTop(top) {
    if (typeof top !== 'number') return;
    chatSetTop(top);
  }

  function renderFull() {
    // 换了会话，用户手动拨过的折叠开关就作废——和聊天窗 chatWindowFor 同一个道理：
    // 两场会话的轮号会撞在一起，留在手里的开关会去拨新会话的组。
    if (trajFor !== state.boundSessionId) {
      trajFor = state.boundSessionId;
      trajGroupOpen = {};
      trajEntryOpen = {};
    }
    mainEl.classList.remove('center');
    // 重绘会把展开组的组内滚动容器整个换掉（scrollTop 归零，看着像「每次更新都跳回最上」）。
    // 先记下每个组的位置，画完再还原（2026-11-03）。
    var innerScroll = captureTrajScroll();
    var built = buildChat();
    var html;
    if (built.empty) {
      // 一条消息都没有（正在读/确实没有）：手里有过程组就兜底页尾（10.3-1 d）。
      // 这一路不滚动，和 renderChat 的空态同口径。
      html = built.empty + trajInterleave([], [], built.all).join('');
    } else {
      // 新的一轮开始了没有（用户发消息 / 新的回答出现）：只此一处判定。
      chatNoticeNewContent();
      html = chatFrame(built, trajInterleave(built.rows, built.list, built.all).join(''),
        (state.live || '').trim() ? liveBlock(state.live) : '');
      // 不跟随（他在上面读）：先记下位置，画完按原样还给他（见 restoreScrollTop）。
      var keepTop = chatSticky ? null : mainEl.scrollTop;
      var imageBoxes = captureChatImageBoxes();
      chatScrollGuard = true;
      if (writeChatHtml(state.trajectoryLoading
        ? '<div class="history-note">正在读取这个会话的过程…</div>' + html
        : html)) {
        restoreChatImageBoxes(imageBoxes);
        followChatImages();
      }
      if (keepTop !== null) restoreScrollTop(keepTop);
      chatAfterContentChange();
      releaseChatScrollGuard();
      restoreTrajScroll(innerScroll);
      bindTraj();
      initTrajFade();
      return;
    }
    if (state.trajectoryLoading) {
      html = '<div class="history-note">正在读取这个会话的过程…</div>' + html;
    }
    replyEl.innerHTML = html;
    restoreTrajScroll(innerScroll);
    bindTraj();
    initTrajFade();
  }

  /** 轨迹区的点击走一次容器委托就够（重绘都是全新 HTML，逐个绑必漏）。 */
  function bindTraj() {
    if (trajBound) return;
    trajBound = true;
    replyEl.addEventListener('click', onTrajectoryClick);
  }

  /** 组内滚动位置的记与还：重画后 scrollTop 归零，不还就会「每次更新都跳回最上」。 */
  function captureTrajScroll() {
    var map = {};
    if (!replyEl.querySelectorAll) return map;
    var list = replyEl.querySelectorAll('.traj-entries[data-traj-scroll]');
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      var key = el.getAttribute('data-traj-scroll');
      if (key === null || key === '') continue;
      map[key] = {
        top: el.scrollTop,
        atBottom: el.scrollHeight - el.scrollTop - (el.clientHeight || 0) < 4,
      };
    }
    return map;
  }

  function restoreTrajScroll(map) {
    if (!replyEl.querySelectorAll || !map) return;
    var list = replyEl.querySelectorAll('.traj-entries[data-traj-scroll]');
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      var saved = map[el.getAttribute('data-traj-scroll')];
      if (!saved) continue;
      el.scrollTop = saved.atBottom ? el.scrollHeight : saved.top;
    }
  }

  /**
   * 过程组的限高窗口：量一下能不能滚，能滚才开渐隐；滚到顶/底时对应那一端关掉。
   * 重绘会换掉整块 HTML，所以每次 renderFull 之后都重新量一遍。
   */
  function syncTrajFade(el) {
    if (!el || !el.classList) return;
    var can = el.scrollHeight > el.clientHeight + 1;
    el.classList.toggle('can-scroll', can);
    if (!can) {
      el.classList.remove('at-top');
      el.classList.remove('at-bottom');
      return;
    }
    el.classList.toggle('at-top', el.scrollTop <= 1);
    el.classList.toggle('at-bottom', el.scrollTop + el.clientHeight >= el.scrollHeight - 1);
  }

  function initTrajFade() {
    if (!replyEl.querySelectorAll) return;
    var list = replyEl.querySelectorAll('.traj-entries');
    for (var i = 0; i < list.length; i++) {
      (function (el) {
        syncTrajFade(el);
        // scroll 不冒泡，但绑在容器自己身上就够；重绘会换新节点，不担心堆积。
        el.addEventListener('scroll', function () { syncTrajFade(el); }, { passive: true });
      })(list[i]);
    }
  }

  /**
   * 聊天那串的外框：截断说明排内容前面、流式那段接在最后、moreNote 贴顶。
   * 聊天与完整两个模式共用这一段——两处各写一遍的旧写法走样过（见 modeHint 的说明）。
   * liveHtml 由调用方给（完整模式的切片里没有 liveBlock，传空串就是「没有流式」）。
   *
   * 定义在 renderFull 之后是**测试切片的约束**：trajHarness 切的是
   * renderFull → applySnapshot，外框函数得在切片里才调得到；页面里函数提升，
   * 位置不影响 renderChat 调它。
   */
  function chatFrame(built, body, liveHtml) {
    var html = body;
    // 「这不是全部」要说在**内容前面**：用户往上翻到顶时，第一眼看到的就是它，
    // 免得以为这个会话只有这么点内容。读历史有上限（见服务端 HISTORY_MAX_*）。
    if (state.historyTruncated) {
      html = '<div class="history-note">'
        + escapeHtml(state.historyNote || '这个会话很大，只显示了最近一段。')
        + '</div>' + html;
    }
    // 「正在执行」不再追加一个气泡——它是常驻的 #work，排在整串消息下面。
    // 流式那段（live）接在所有行（含穿插的过程组）之后：过程在回答之前，
    // 正在流的半句就是「回答」那个位置（10.3-1）。
    if (liveHtml) html += liveHtml;
    return built.moreNote + html;
  }
