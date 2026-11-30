/**
 * 手机端中英双语词典与即时切换（参考 DeepSeek chat-demo src/i18n 架构，MIT）。
 *
 * - 支持 `zh-CN`（默认）与 `en-US`，持久化在 `localStorage['dshMiniLocale']`，
 *   Android App 内自动通过 `DshMiniUi` 同步到原生层。
 * - `tr(key, fallback, params)` 用于 JS 动态文本，`applyLocale()` 原地刷新静态 DOM
 *   （`data-i18n*`）并触发界面重绘，切换语言无需刷新页面。
 */
  var I18N = {
    'zh-CN': {
      connecting: '连接中…', disconnected: '未连接', running: '运行中…', connected: '已连接',
      navTitle: '工作区与会话', subagents: '子智能体', settings: '设置', close: '关闭',
      refresh: '刷新', back: '返回', cancel: '取消', done: '完成', view: '查看', open: '打开',
      copy: '复制', copyAll: '复制全文', copied: '已复制', quote: '引用', quoteTitle: '引用这一条接着问',
      quotedToast: '已引用，接着问就行', expand: '展开', collapse: '收起', stop: '停止', stopped: '已停止',
      send: '发送', inputPlaceholder: '说点什么…', toBottom: '回到底部', working: '正在执行…',
      loadingHistory: '正在读取这个会话的记录…',
      minimalEmpty: '在下面输入一条指令，这里只会显示 AI 的最终回复。<br>中间的工具调用和执行过程不会传过来。',
      chatEmpty: '还没有对话记录。',
      loadEarlier: '往上滑看更早的',
      modeLabel: '显示模式', modeMinimal: '单帧', modeChat: '聊天', modeFull: '完整',
      modeHintMinimal: '单帧：只留最新一条回复', modeHintChat: '聊天：常规问答对话',
      modeHintFull: '完整：附加每一步过程',
      themeLabel: '外观', themeDark: '深色', themeLight: '浅色', themeAuto: '跟随系统',
      localeLabel: '语言', localeZh: '简体中文', localeEn: 'English',
      fontLabel: '字体大小', fontSmall: '小', fontNormal: '标准', fontLarge: '大',
      permLabel: '权限档位', permHint: '作用在当前会话上',
      busyEnterLabel: '繁忙时的发送行为', busyEnterHint: '智能体运行时发送按钮的行为',
      busyQueue: '排队发送', busySteer: '插话发送',
      streamingLabel: '流式输出', streamingHint: '回答一个字一个字地出来；关掉就等整段写完再显示',
      on: '开', off: '关',
      soundLabel: '提示音与震动', soundHint: '回复到达时提醒（需先点一次页面）',
      ttsVoiceLabel: '朗读音色', ttsVoiceHint: 'DeepSeek 流式语音，需在电脑端遥控设置填写 API Key',
      ttsVoiceStella: '海星（女声）', ttsVoiceTide: '暗潮（男声）',
      connLabel: '连接', reconnect: '重连',
      pluginsLabel: '插件', pluginsHint: '查看官方插件和已安装插件', pluginsLoading: '正在读取插件列表…',
      mirrorLabel: '进阶设置', mirrorHint: '打开电脑上的 DSH 界面，改那些手机上没有的设置',
      mirrorOpenLabel: '电脑端界面', mirrorOpenHint: '电脑端 DSH 完整页面',
      forgetToken: '重新输入令牌',
      addFiles: '添加文件', pickFiles: '选文件', takePhoto: '拍照', runCommands: '调用指令',
      filterCommands: '筛选指令…', uploading: '上传中…', uploadFailedRetry: '失败·重试', dropFile: '去掉',
      uploadingBlock: '还有 {count} 个文件正在上传，稍等一下',
      failedBlock: '有 {count} 个文件上传失败，点它重试或点 × 去掉',
      attachAria: '添加文件或调用指令',
      askPlaceholder: '用你自己的话回答……', askBack: '上一题', askOwn: '我自己说', askNext: '下一题',
      approveHead: '电脑被拦下来了，等你拍板', approveDeny: '拒绝', approveAllow: '同意',
      archiveTitle: '停止并归档此会话？', archiveOk: '停止并归档',
      fileTitle: '文件', treeTitle: '工作区文件', treeBack: '上一层', saveToPhone: '存到手机',
      trajTitle: '轨迹', trajDur: '时长', trajTurns: '轮次', trajCalls: '调用', search: '搜索',
      trajInput: '输入', trajModel: '模型', trajTool: '工具', overview: '概览', payload: '载荷',
      subagentDone: '子智能体完工', subagentsBack: '‹ 返回',
      gateTitle: '需要访问令牌', gateRevoked: '这台设备的授权已被移除，请重新扫码。',
      gateHint: '在电脑上打开 DSH 的「设置 → 遥控设置」，用手机重新扫一次二维码就能进来。或者把那一页上的链接整条复制到浏览器地址栏打开。',
      gatePlaceholder: '粘贴 token', gateEnter: '进入',
      ttsPlay: '朗读', ttsStop: '停止朗读',
      ttsUnconfigured: '尚未配置语音朗读 API Key，请先在电脑端「设置 → 遥控设置 → 通知与集成」中填写',
      ttsUnavailable: '这条回答暂时无法朗读',
      ttsUnauthorized: 'API Key 无效，请更换后重试',
      ttsBalance: '账户余额不足',
      ttsRateLimited: '操作过于频繁，请稍后再试',
      ttsFailed: '朗读失败，请稍后再试',
      ttsUnsupported: '当前浏览器不支持音频播放',
      voiceInput: '语音输入',
      voiceTimer: '{seconds}s',
      voiceTranscribing: '识别中…',
      voiceStop: '结束录音并转写',
      voiceCancel: '正在转写，点击取消',
      voicePermissionDenied: '无法使用麦克风，请允许麦克风权限后重试',
      voiceNoDevice: '未检测到麦克风',
      voiceTooLong: '录音过长，请缩短后重试',
      voiceFailed: '语音识别失败，请稍后再试',
      voiceEmpty: '未识别到语音内容',
      voiceLimitReached: '已达到单次录音时长上限（120 秒）',
      voiceRequiresHttps: '浏览器明文 HTTP 无法录音，请改用 HTTPS（Tailscale / 公网隧道）或 Android App',
      voiceUnconfigured: '尚未配置 DeepSeek 语音 API Key，请先在电脑端「设置 → 遥控设置 → 通知与集成」中填写',
      voiceBusyBlock: '正在语音输入，请先结束或取消录音',
    },
    'en-US': {
      connecting: 'Connecting...', disconnected: 'Disconnected', running: 'Running...', connected: 'Connected',
      navTitle: 'Workspaces & Sessions', subagents: 'Subagents', settings: 'Settings', close: 'Close',
      refresh: 'Refresh', back: 'Back', cancel: 'Cancel', done: 'Done', view: 'View', open: 'Open',
      copy: 'Copy', copyAll: 'Copy all', copied: 'Copied', quote: 'Quote', quoteTitle: 'Quote this reply',
      quotedToast: 'Quoted — keep typing to ask', expand: 'Expand', collapse: 'Collapse', stop: 'Stop', stopped: 'Stopped',
      send: 'Send', inputPlaceholder: 'Ask anything...', toBottom: 'Scroll to bottom', working: 'Working...',
      loadingHistory: 'Loading session history...',
      minimalEmpty: 'Send a message below — only the AI\'s final reply appears here.<br>Intermediate tool calls and steps are hidden.',
      chatEmpty: 'No messages yet.<br>Send a message below to get started.',
      loadEarlier: 'Scroll up for earlier messages',
      modeLabel: 'Display mode', modeMinimal: 'Minimal', modeChat: 'Chat', modeFull: 'Full',
      modeHintMinimal: 'Minimal: show only the latest reply', modeHintChat: 'Chat: keep full conversation history',
      modeHintFull: 'Full: conversation with tool calls and reasoning',
      themeLabel: 'Appearance', themeDark: 'Dark', themeLight: 'Light', themeAuto: 'System',
      localeLabel: 'Language', localeZh: '简体中文', localeEn: 'English',
      fontLabel: 'Font size', fontSmall: 'Small', fontNormal: 'Standard', fontLarge: 'Large',
      permLabel: 'Permission mode', permHint: 'Applies to current session',
      busyEnterLabel: 'Send while running', busyEnterHint: 'Send behavior while agent is running',
      busyQueue: 'Queue', busySteer: 'Steer',
      streamingLabel: 'Streaming', streamingHint: 'Stream replies token by token; off shows full text once done',
      on: 'On', off: 'Off',
      soundLabel: 'Sound & vibration', soundHint: 'Alert when replies arrive (tap page once first)',
      ttsVoiceLabel: 'Read-aloud voice', ttsVoiceHint: 'DeepSeek streaming TTS; set API Key in PC Remote Settings',
      ttsVoiceStella: 'Stella (female)', ttsVoiceTide: 'Tide (male)',
      connLabel: 'Connection', reconnect: 'Reconnect',
      pluginsLabel: 'Plugins', pluginsHint: 'View official and installed plugins', pluginsLoading: 'Loading plugins...',
      mirrorLabel: 'Advanced', mirrorHint: 'Open the full PC DSH interface for desktop-only settings',
      mirrorOpenLabel: 'Desktop UI', mirrorOpenHint: 'Full PC DSH web interface',
      forgetToken: 'Re-enter token',
      addFiles: 'Add files', pickFiles: 'Choose files', takePhoto: 'Take photo', runCommands: 'Commands',
      filterCommands: 'Filter commands...', uploading: 'Uploading...', uploadFailedRetry: 'Failed · Retry', dropFile: 'Remove',
      uploadingBlock: '{count} file(s) still uploading, please wait',
      failedBlock: '{count} file(s) failed to upload; tap to retry or × to remove',
      attachAria: 'Add files or run commands',
      askPlaceholder: 'Type your own answer...', askBack: 'Previous', askOwn: 'Custom', askNext: 'Next',
      approveHead: 'Action requires your approval', approveDeny: 'Deny', approveAllow: 'Allow',
      archiveTitle: 'Stop and archive session?', archiveOk: 'Stop & Archive',
      fileTitle: 'File', treeTitle: 'Workspace files', treeBack: 'Up', saveToPhone: 'Save',
      trajTitle: 'Trajectory', trajDur: 'Duration', trajTurns: 'Turns', trajCalls: 'Calls', search: 'Search',
      trajInput: 'Input', trajModel: 'Model', trajTool: 'Tool', overview: 'Overview', payload: 'Payload',
      subagentDone: 'Subagent finished', subagentsBack: '‹ Back',
      gateTitle: 'Access token required', gateRevoked: 'This device was revoked. Please scan the QR code again.',
      gateHint: 'Open DSH on your PC (Settings → Remote Settings) and scan the QR code, or paste the pairing link into your browser.',
      gatePlaceholder: 'Paste token', gateEnter: 'Enter',
      ttsPlay: 'Read aloud', ttsStop: 'Stop reading',
      ttsUnconfigured: 'Read-aloud API Key not configured. Set it in PC Settings → Remote Settings → Notifications & Integrations.',
      ttsUnavailable: 'This answer cannot be read aloud right now',
      ttsUnauthorized: 'Invalid API Key. Please change it and try again.',
      ttsBalance: 'Insufficient balance',
      ttsRateLimited: 'Too many requests. Please try again later.',
      ttsFailed: 'Failed to read aloud. Please try again later.',
      ttsUnsupported: 'Audio playback is not supported in this browser',
      voiceInput: 'Voice input',
      voiceTimer: '{seconds}s',
      voiceTranscribing: 'Transcribing...',
      voiceStop: 'Stop recording and transcribe',
      voiceCancel: 'Transcribing. Tap to cancel',
      voicePermissionDenied: 'Microphone permission denied. Please allow access and try again.',
      voiceNoDevice: 'No microphone detected',
      voiceTooLong: 'Recording is too long. Please shorten it and try again.',
      voiceFailed: 'Speech recognition failed. Please try again later.',
      voiceEmpty: 'No speech detected',
      voiceLimitReached: 'Maximum recording length reached (120s)',
      voiceRequiresHttps: 'Voice input in browser requires HTTPS (Tailscale / Tunnel) or the Android App',
      voiceUnconfigured: 'DeepSeek voice API Key not configured. Set it in PC Settings → Remote Settings → Notifications & Integrations.',
      voiceBusyBlock: 'Voice input is active — stop or cancel it before sending',
    },
  };

  function currentLocale() {
    return (typeof state !== 'undefined' && state && state.locale === 'en-US') ? 'en-US' : 'zh-CN';
  }

  function tr(key, fallback, params) {
    var table = I18N[currentLocale()] || I18N['zh-CN'];
    var tpl = (table && Object.prototype.hasOwnProperty.call(table, key))
      ? table[key]
      : (I18N['zh-CN'][key] || fallback || key);
    if (!params) return tpl;
    return String(tpl).replace(/\{(\w+)\}/g, function (ph, name) {
      return (typeof params[name] === 'string' || typeof params[name] === 'number') ? String(params[name]) : ph;
    });
  }

  function applyLocale() {
    var loc = currentLocale();
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.lang = loc;
    }
    if (typeof document !== 'undefined' && document.querySelectorAll) {
      Array.prototype.forEach.call(document.querySelectorAll('[data-i18n]'), function (el) {
        var key = el.getAttribute('data-i18n');
        if (key) el.textContent = tr(key, el.textContent);
      });
      Array.prototype.forEach.call(document.querySelectorAll('[data-i18n-placeholder]'), function (el) {
        var key = el.getAttribute('data-i18n-placeholder');
        if (key) el.setAttribute('placeholder', tr(key, el.getAttribute('placeholder') || ''));
      });
      Array.prototype.forEach.call(document.querySelectorAll('[data-i18n-aria]'), function (el) {
        var key = el.getAttribute('data-i18n-aria');
        if (key) el.setAttribute('aria-label', tr(key, el.getAttribute('aria-label') || ''));
      });
      Array.prototype.forEach.call(document.querySelectorAll('[data-i18n-title]'), function (el) {
        var key = el.getAttribute('data-i18n-title');
        if (key) el.setAttribute('title', tr(key, el.getAttribute('title') || ''));
      });
    }
    if (typeof $ === 'function' && $('btnSettingsClose')) {
      $('btnSettingsClose').textContent = tr('close', '关闭');
    }
    if (typeof INPUT_HINT !== 'undefined') INPUT_HINT = tr('inputPlaceholder', '说点什么…');
    if (typeof updateStatusUI === 'function') updateStatusUI();
    if (typeof syncSeg === 'function') syncSeg();
    if (typeof renderAttach === 'function') renderAttach();
    if (typeof render === 'function') render();
    if (typeof syncReadAloudButtons === 'function') syncReadAloudButtons();
    if (typeof syncVoiceUI === 'function') syncVoiceUI();
    if (typeof paintOps === 'function' && typeof opsOpen !== 'undefined' && opsOpen) paintOps();
    try { if (typeof watchNativeText === 'function') watchNativeText(); } catch (e) { /* 读不到就算了 */ }
  }

/* ---------- App 设置页里"由原生注入"的那几块（2026-12-01） ----------
   手机操控、App 更新、权限档位这些字是 Android 端拼好 HTML 再塞进来的，
   页面自己的 data-i18n 管不到它们。这里用一张"中文原句 → 英文"的表，
   在设置页范围内**按整段文字精确替换**，不碰用户内容（只认完全相等的文本节点）。

   为什么不改 Java 里的每一条：那些字符串散在几十处拼接里，一条条改要动几十个
   调用点；整段替换只维护一张表，漏了也只是一句没翻，不会把界面弄坏。 */
  var NATIVE_EN = {
    '手机操控': 'Phone control',
    '已连接': 'Connected',
    '手机桥': 'Phone bridge',
    '关闭': 'Off',
    '打开': 'On',
    '已连接：电脑可以与这台手机收发指令': 'Connected: the computer can send commands to this phone',
    '屏幕操作': 'Screen control',
    '已开启': 'On',
    '已关闭': 'Off',
    '手机终端': 'Phone terminal',
    '已配对；无线调试没开时暂时用不了，会退回 Termux。':
      'Paired. Without wireless debugging it falls back to Termux.',
    '手机执行命令（无线调试）': 'Run commands on the phone (wireless debugging)',
    '重新配对': 'Pair again',
    '已就绪。': 'Ready.',
    '工作文件夹': 'Working folder',
    '选择': 'Choose',
    '全盘模式（实验）': 'Full storage access (experimental)',
    '系统设置': 'System settings',
    '手机操控自检': 'Phone control self-check',
    '检查': 'Check',
    'App 更新': 'App update',
    '权限档位': 'Permission mode',
    '仅可查看': 'Read only',
    '工作区内修改': 'Workspace write',
    '完全权限': 'Full access',
    '自动审查': 'Auto review',
  };

  var nativeObserver = null;

  function translateNativeNodes(root) {
    if (!root || !root.childNodes) return;
    var en;
    try {
      // `state` 可能是用 let 声明的，在它初始化之前读会抛错；这里必须兜住，
      // 否则整段脚本会在加载时中断，页面直接白屏（2026-12-01 真机踩到）。
      en = (typeof state !== 'undefined' && state && state.locale === 'en-US');
    } catch (e) {
      return;
    }
    var walk = function (node) {
      for (var i = 0; i < node.childNodes.length; i++) {
        var child = node.childNodes[i];
        if (child.nodeType === 3) {
          var raw = child.nodeValue;
          var key = raw.trim();
          if (!key) { /* 空文本跳过 */ }
          else if (en) {
            // 只有英文模式才做「中→英」。中文模式下若也做，文字会在两种语言之间
            // 来回翻，观察器每次都收到变化，形成死循环——页面永远画不完（2026-12-01 白屏）。
            if (NATIVE_EN[key]) child.nodeValue = raw.replace(key, NATIVE_EN[key]);
          } else {
            // 中文模式：只做「英→中」的反查还原，别的一概不动。
            for (var zh in NATIVE_EN) {
              if (NATIVE_EN[zh] === key) { child.nodeValue = raw.replace(key, zh); break; }
            }
          }
        } else if (child.nodeType === 1) {
          walk(child);
        }
      }
    };
    walk(root);
  }

  /** 设置页一打开就扫一遍，之后靠观察器跟着原生重绘走。 */
  function watchNativeText() {
    // 测试环境里会整份求值这段脚本，没有 DOM 也没有观察器——安静退出。
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function'
      || typeof MutationObserver !== 'function') return;
    var sheet = document.getElementById('settings');
    if (!sheet || nativeObserver) return;
    translateNativeNodes(sheet);
    nativeObserver = new MutationObserver(function () {
      // 改文字本身也会产生变化通知：先摘掉观察器，改完再接上，
      // 否则自己触发自己（上面那条死循环的第二个入口）。
      try {
        nativeObserver.disconnect();
        translateNativeNodes(sheet);
      } finally {
        nativeObserver.observe(sheet, { childList: true, subtree: true, characterData: true });
      }
    });
    nativeObserver.observe(sheet, { childList: true, subtree: true, characterData: true });
  }


