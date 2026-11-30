/**
 * 回复语音朗读（吸收自 DeepSeek 开源 chat-demo，MIT）。
 *
 * 通过电脑端 `/mini/api/tts` 代理请求 DeepSeek `/v1/tools/tts`，流式接收 24kHz 单声道
 * 16-bit 小端裸 PCM，用 AudioContext 边收边排程播放，首帧到达即出声。
 * - 同一时间只朗读一条回复；再次点击同一条即停止。
 * - 发送、停止生成、切换会话时调用 `stopReadAloud()` 自动收尾。
 * - 加载/播放 4 竖条动效均采用 SVG SMIL `<animate>`（不新增 CSS `@keyframes`），
 *   并在 `prefers-reduced-motion: reduce` 下退化为静态帧。
 */
  var TTS_SAMPLE_RATE = 24000;
  var TTS_START_DELAY = 0.1;
  var ICON_TTS_PLAY = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
    + '<path d="M9.31006 14.8936C9.30005 14.9767 9.26249 15.2257 9.03858 15.4171C8.95084 15.492 8.84784 15.5468 8.73682 15.5782C8.45324 15.6584 8.22543 15.5514 8.15088 15.5137C8.07158 15.4737 7.98931 15.4174 7.95068 15.3917L3.15479 12.1944H2.86572C2.50642 12.1944 2.18033 12.195 1.91358 12.1661C1.63391 12.1357 1.33732 12.0666 1.0669 11.8702C0.922729 11.7654 0.795709 11.6383 0.690919 11.4942C0.494309 11.2236 0.424376 10.9264 0.394044 10.6466C0.365138 10.3798 0.365724 10.0538 0.365724 9.69441V6.29206C0.365723 5.933 0.365196 5.60754 0.394044 5.34089C0.42437 5.06099 0.494281 4.76388 0.690919 4.49323C0.795763 4.34895 0.922602 4.22209 1.0669 4.11726C1.33741 3.92073 1.6338 3.85073 1.91358 3.82038C2.18033 3.79148 2.50642 3.79206 2.86572 3.79206H3.71826L7.91065 0.647532C7.95088 0.617359 8.03247 0.555178 8.11084 0.509836C8.18041 0.469607 8.41182 0.341459 8.71045 0.41511C8.79681 0.436447 8.87927 0.471498 8.95361 0.519602L9.0249 0.57136L9.10498 0.647532C9.27169 0.829111 9.30067 1.03833 9.30908 1.10847C9.31986 1.19842 9.31885 1.30131 9.31885 1.35163V14.6593C9.31885 14.7057 9.32069 14.8054 9.31006 14.8936ZM1.76611 9.69441C1.76611 10.0846 1.76686 10.3213 1.78565 10.4952C1.79436 10.5757 1.805 10.6216 1.81299 10.6466C1.81667 10.658 1.81947 10.6644 1.8208 10.6671C1.8219 10.6693 1.82275 10.671 1.82275 10.671C1.84121 10.6964 1.86377 10.7189 1.88916 10.7374C1.88916 10.7374 1.8908 10.7382 1.89307 10.7393C1.89569 10.7406 1.90216 10.7435 1.91358 10.7471C1.93852 10.7551 1.98446 10.7658 2.06494 10.7745C2.23879 10.7933 2.47538 10.795 2.86572 10.795H3.57959L7.91943 13.6876V2.3907L4.18408 5.19245H2.86572C2.47542 5.19245 2.23878 5.19317 2.06494 5.21198C1.98446 5.2207 1.93852 5.23134 1.91358 5.23933C1.90209 5.24302 1.8957 5.24584 1.89307 5.24714C1.89068 5.24833 1.88916 5.25007 1.88916 5.25007C1.86389 5.26851 1.84114 5.29117 1.82275 5.31648L1.8208 5.31941C1.8195 5.32203 1.81666 5.3285 1.81299 5.33991C1.805 5.36486 1.79436 5.4108 1.78565 5.49128C1.76682 5.66512 1.76611 5.90173 1.76611 6.29206V9.69441Z" fill="currentColor"/>'
    + '<path d="M11.2036 4.90008C12.9119 6.60839 12.9118 9.37826 11.2036 11.0866L10.2133 10.0964C11.3748 8.93476 11.3749 7.05189 10.2133 5.89032L11.2036 4.90008Z" fill="currentColor"/>'
    + '<path d="M13.4306 2.67302C16.3689 5.61129 16.3688 10.3753 13.4306 13.3136L12.4404 12.3234C14.8319 9.93183 14.8319 6.0548 12.4404 3.66326L13.4306 2.67302Z" fill="currentColor"/>'
    + '</svg>';

  var TTS_BAR_XS = [1, 5, 9, 13];
  var TTS_WAVE_BEGINS = ['0s', '-1.2s', '-0.8s', '-0.4s'];
  var TTS_LOAD_BEGINS = ['0s', '0.25s', '0.5s', '0.75s'];
  var TTS_STATIC_HEIGHTS = [7, 14, 4, 10];
  var TTS_SPLINES = '0.42 0 0.58 1;0.42 0 0.58 1';

  var ttsState = { messageId: null, status: 'idle' };
  var ttsCurrent = null;

  function ttsReducedMotion() {
    try {
      return !!(typeof window !== 'undefined' && window.matchMedia
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (e) {
      return false;
    }
  }

  function readingBarsSvg(mode) {
    var playing = mode === 'playing';
    var reduced = ttsReducedMotion();
    var rects = TTS_BAR_XS.map(function (x, i) {
      var h = playing ? (reduced ? TTS_STATIC_HEIGHTS[i] : 14) : 4;
      var y = (16 - h) / 2;
      if (playing && !reduced) {
        return '<rect class="tts-bar" x="' + x + '" y="' + y + '" width="2" height="' + h + '" rx="1">'
          + '<animate attributeName="height" values="14;4;14" keyTimes="0;0.5;1" calcMode="spline" keySplines="' + TTS_SPLINES + '" dur="1.6s" begin="' + TTS_WAVE_BEGINS[i] + '" repeatCount="indefinite"/>'
          + '<animate attributeName="y" values="1;6;1" keyTimes="0;0.5;1" calcMode="spline" keySplines="' + TTS_SPLINES + '" dur="1.6s" begin="' + TTS_WAVE_BEGINS[i] + '" repeatCount="indefinite"/>'
          + '</rect>';
      }
      if (!playing && !reduced) {
        return '<rect class="tts-bar" x="' + x + '" y="' + y + '" width="2" height="' + h + '" rx="1" fill-opacity="0.3">'
          + '<animate attributeName="fill-opacity" values="0.25;0.95;0.25" dur="1.5s" begin="' + TTS_LOAD_BEGINS[i] + '" repeatCount="indefinite"/>'
          + '</rect>';
      }
      return '<rect class="tts-bar" x="' + x + '" y="' + y + '" width="2" height="' + h + '" rx="1"/>';
    }).join('');
    return '<svg class="tts-bars ' + (playing ? 'playing' : 'loading') + '" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">' + rects + '</svg>';
  }

  function pcm16ToFloat32(bytes) {
    var samples = new Float32Array(bytes.length >> 1);
    var view = new DataView(bytes.buffer, bytes.byteOffset, samples.length * 2);
    for (var i = 0; i < samples.length; i += 1) {
      samples[i] = view.getInt16(i * 2, true) / 0x8000;
    }
    return samples;
  }

  function ttsErrorMessage(code, fallback) {
    var _t = typeof tr === 'function' ? tr : function (_, fb) { return fb; };
    if (code === 'tts_unconfigured') return _t('ttsUnconfigured', fallback || '尚未配置语音朗读 API Key，请先在电脑端「设置 → 遥控设置 → 通知与集成」中填写');
    if (code === 'tts_unavailable') return _t('ttsUnavailable', '这条回答暂时无法朗读');
    if (code === 'unauthorized') return _t('ttsUnauthorized', 'API Key 无效，请更换后重试');
    if (code === 'insufficient_balance') return _t('ttsBalance', '账户余额不足');
    if (code === 'rate_limited') return _t('ttsRateLimited', '操作过于频繁，请稍后再试');
    return _t('ttsFailed', fallback || '朗读失败，请稍后再试');
  }

  function ttsFinish(controller) {
    if (!ttsCurrent || ttsCurrent.controller !== controller) return;
    try {
      if (ttsCurrent.context && typeof ttsCurrent.context.close === 'function') {
        ttsCurrent.context.close().catch(function () {});
      }
    } catch (e) {}
    ttsCurrent = null;
    ttsState = { messageId: null, status: 'idle' };
    syncReadAloudButtons();
  }

  function stopReadAloud() {
    if (!ttsCurrent) return;
    var controller = ttsCurrent.controller;
    try { controller.abort(); } catch (e) {}
    ttsFinish(controller);
  }

  function syncReadAloudButtons() {
    if (typeof replyEl === 'undefined' || !replyEl || typeof replyEl.querySelectorAll !== 'function') return;
    var _t = typeof tr === 'function' ? tr : function (_, fb) { return fb; };
    Array.prototype.forEach.call(replyEl.querySelectorAll('.tts-btn'), function (btn) {
      var id = btn.getAttribute('data-tts-id');
      var st = (ttsState.messageId && ttsState.messageId === id) ? ttsState.status : 'idle';
      var label = st === 'idle' ? _t('ttsPlay', '朗读') : _t('ttsStop', '停止朗读');
      btn.setAttribute('aria-label', label);
      btn.setAttribute('title', label);
      btn.classList.toggle('loading', st === 'loading');
      btn.classList.toggle('playing', st === 'playing');
      var prevSt = btn.getAttribute('data-tts-state') || 'idle';
      if (prevSt !== st) {
        btn.setAttribute('data-tts-state', st);
        btn.innerHTML = st === 'idle' ? ICON_TTS_PLAY : readingBarsSvg(st);
        var svg = btn.querySelector ? btn.querySelector('svg') : null;
        if (svg && typeof svg.unpauseAnimations === 'function') {
          try { svg.unpauseAnimations(); } catch (e) {}
        }
      }
    });
  }

  function ttsBtnHtml(messageId, text) {
    if (!text) return '';
    var _t = typeof tr === 'function' ? tr : function (_, fb) { return fb; };
    var id = String(messageId || '');
    var st = (ttsState.messageId && ttsState.messageId === id) ? ttsState.status : 'idle';
    var label = st === 'idle' ? _t('ttsPlay', '朗读') : _t('ttsStop', '停止朗读');
    var cls = 'tts-btn' + (st === 'idle' ? '' : (' ' + st));
    return '<button class="' + cls + '" type="button" data-tts-id="' + escapeHtml(id) + '"'
      + ' data-tts-text="' + escapeHtml(text) + '" data-tts-state="' + st + '"'
      + ' aria-label="' + escapeHtml(label) + '" title="' + escapeHtml(label) + '">'
      + (st === 'idle' ? ICON_TTS_PLAY : readingBarsSvg(st)) + '</button>';
  }

  function toggleReadAloud(messageId, text) {
    var id = String(messageId || '');
    var prev = ttsState.messageId;
    stopReadAloud();
    if (prev && prev === id) return;

    var Ctx = typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
    if (!Ctx) {
      toast(ttsErrorMessage('tts_unsupported', '当前浏览器不支持音频播放'));
      return;
    }
    var controller = typeof AbortController === 'function'
      ? new AbortController()
      : { signal: { aborted: false, addEventListener: function () {} }, abort: function () { this.signal.aborted = true; } };
    var context;
    try {
      context = new Ctx({ sampleRate: TTS_SAMPLE_RATE });
    } catch (e) {
      context = new Ctx();
    }
    if (context.state === 'suspended' && typeof context.resume === 'function') {
      try { context.resume().catch(function () {}); } catch (e) {}
    }
    ttsCurrent = { controller: controller, context: context };
    ttsState = { messageId: id, status: 'loading' };
    syncReadAloudButtons();

    var voice = (state && state.ttsVoice === 'tide') ? 'tide' : 'stella';
    var nextTime = 0;
    var lastSource = null;
    var rest = new Uint8Array(0);
    var sampleRate = TTS_SAMPLE_RATE;

    function pushChunk(value) {
      if (!value || !value.length || controller.signal.aborted) return;
      var bytes = new Uint8Array(rest.length + value.length);
      bytes.set(rest);
      bytes.set(value, rest.length);
      var samples = pcm16ToFloat32(bytes);
      rest = bytes.slice(samples.length * 2);
      if (!samples.length) return;
      var buffer = context.createBuffer(1, samples.length, sampleRate);
      if (typeof buffer.copyToChannel === 'function') buffer.copyToChannel(samples, 0);
      else buffer.getChannelData(0).set(samples);
      var source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      nextTime = Math.max(nextTime, context.currentTime + (lastSource ? 0 : TTS_START_DELAY));
      source.start(nextTime);
      nextTime += buffer.duration;
      lastSource = source;
      if (ttsCurrent && ttsCurrent.controller === controller && ttsState.status === 'loading') {
        ttsState = { messageId: id, status: 'playing' };
        syncReadAloudButtons();
      }
    }

    fetch('/mini/api/tts', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: text, voice: voice }),
      signal: controller.signal,
    }).then(function (r) {
      if (!r.ok) {
        return r.json().catch(function () { return {}; }).then(function (body) {
          var err = new Error((body && body.error) || ('HTTP ' + r.status));
          err.code = body && body.code;
          throw err;
        });
      }
      var hdrRate = r.headers && typeof r.headers.get === 'function' ? Number(r.headers.get('X-TTS-Sample-Rate')) : 0;
      if (hdrRate > 0) sampleRate = hdrRate;
      if (r.body && typeof r.body.getReader === 'function') {
        var reader = r.body.getReader();
        if (controller.signal && typeof controller.signal.addEventListener === 'function') {
          controller.signal.addEventListener('abort', function () {
            try { reader.cancel().catch(function () {}); } catch (e) {}
          });
        }
        function pump() {
          return reader.read().then(function (step) {
            if (step.done || controller.signal.aborted) return;
            pushChunk(step.value);
            return pump();
          });
        }
        return pump();
      }
      return r.arrayBuffer().then(function (buf) {
        pushChunk(new Uint8Array(buf));
      });
    }).then(function () {
      if (controller.signal.aborted) return;
      if (lastSource) {
        lastSource.onended = function () { ttsFinish(controller); };
      } else {
        ttsFinish(controller);
      }
    }).catch(function (err) {
      if (controller.signal.aborted) return;
      ttsFinish(controller);
      toast(ttsErrorMessage(err && err.code, err && err.message));
    });
  }
