/**
 * 语音识别输入（吸收自 DeepSeek 开源 chat-demo，MIT，结合 dsh-everywhere 特性）：
 *
 * - 双通道采集：
 *   1) Android 原生壳优先走 `window.MiniAudio`（16kHz 单声道 16-bit PCM AudioRecord），
 *      即使在家庭局域网明文 HTTP 下也能直接录音并实时推送音量波形；
 *   2) 浏览器 HTTPS / localhost 走 `getUserMedia` + 16kHz `AudioContext` + `AnalyserNode`
 *      （100Hz–4000Hz 对数人声频谱）+ 纯 JS 编码 44 字节头 WAV。
 *   3) 浏览器明文 HTTP 非安全上下文明确提示「请改用 HTTPS 或 Android App」，不伪报权限被拒。
 * - 转写走电脑端 `/mini/api/asr`（裸 WAV 上行，本机转发 DeepSeek `/v1/tools/asr`），
 *   API Key 留在电脑端不下发；识别结果插入输入框当前光标处，由用户确认或继续补充后发送。
 * - 全程零新增 CSS `@keyframes`（录音脉冲与转写加载均用 SVG SMIL，遵循 prefers-reduced-motion）。
 */
  var ASR_SAMPLE_RATE = 16000;
  var ASR_MAX_SECONDS = 120;
  var ASR_BUFFER_SIZE = 4096;
  var ASR_FREQ_LOW = 100;
  var ASR_FREQ_HIGH = 4000;
  var ASR_DB_FLOOR = -80;
  var ASR_DB_CEIL = -25;
  var ASR_TILT_DB_PER_OCTAVE = 4;

  var ICON_MIC_OUTLINE = '<svg width="16" height="16" viewBox="-1.4937 -0.4304 16 16" fill="none" aria-hidden="true">'
    + '<path d="M13.1392 8.4347A6.8543 6.8543 0 0 1 0.0021 8.4347L1.3765 8.1186A5.4476 5.4476 0 0 0 11.7648 8.1186ZM10.243 6.9412C10.243 8.9694 8.5987 10.6137 6.5705 10.6137C4.5422 10.6137 2.8979 8.9694 2.8979 6.9412L2.8979 3.6725C2.8979 1.6443 4.5422 0 6.5705 0C8.5987 0 10.243 1.6443 10.243 3.6725ZM8.8364 3.6726C8.8364 2.4211 7.8219 1.4066 6.5705 1.4066C5.319 1.4066 4.3045 2.4211 4.3045 3.6726L4.3045 6.9411C4.3045 8.1925 5.319 9.207 6.5705 9.207C7.8219 9.207 8.8364 8.1925 8.8364 6.9411ZM5.8675 12.7393H7.2741V15.6391H5.8675Z" fill="currentColor"/>'
    + '</svg>';

  var ICON_MIC_FILL = '<svg width="16" height="16" viewBox="-1.9761 -1.2725 16 16" fill="none" aria-hidden="true">'
    + '<path d="M12.0479 7.71973L11.8184 8.33496C10.4226 10.4226 9.05179 11.9398 6.68066 12.1787V13.4551H5.36816V12.1787C2.99681 11.9399 1.00863 10.4227 0.229492 8.33496L0 7.71973L1.23047 7.26074L1.45996 7.87598C2.11043 9.61879 3.8931 10.9004 6.02441 10.9004C8.15571 10.9003 9.93844 9.6188 10.5889 7.87598L10.8184 7.26074L12.0479 7.71973Z" fill="currentColor"/>'
    + '<path d="M6.02441 0C7.88594 0.000147526 9.39453 1.50953 9.39453 3.37109V6.3584C9.39453 8.21996 7.88594 9.72934 6.02441 9.72949C4.16276 9.72949 2.65332 8.22005 2.65332 6.3584V3.37109C2.65332 1.50944 4.16276 0 6.02441 0Z" fill="currentColor"/>'
    + '</svg>';

  function voiceReducedMotion() {
    try {
      return !!(typeof window !== 'undefined' && window.matchMedia
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (e) {
      return false;
    }
  }

  function voiceSpinnerSvg() {
    if (voiceReducedMotion()) {
      return '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
        + '<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-opacity="0.28" stroke-width="1.6"/>'
        + '<path d="M8 2.5A5.5 5.5 0 0 1 13.5 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>'
        + '</svg>';
    }
    return '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
      + '<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-opacity="0.24" stroke-width="1.6"/>'
      + '<path d="M8 2.5A5.5 5.5 0 0 1 13.5 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">'
      + '<animateTransform attributeName="transform" type="rotate" from="0 8 8" to="360 8 8" dur="0.8s" repeatCount="indefinite"/>'
      + '</path></svg>';
  }

  function encodeWav16k(chunks, totalSamples) {
    var maxSamples = ASR_MAX_SECONDS * ASR_SAMPLE_RATE;
    var samples = Math.min(totalSamples || 0, maxSamples);
    var buffer = new ArrayBuffer(44 + samples * 2);
    var view = new DataView(buffer);
    function putStr(offset, s) {
      for (var i = 0; i < s.length; i += 1) view.setUint8(offset + i, s.charCodeAt(i));
    }
    putStr(0, 'RIFF');
    view.setUint32(4, 36 + samples * 2, true);
    putStr(8, 'WAVE');
    putStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, ASR_SAMPLE_RATE, true);
    view.setUint32(28, ASR_SAMPLE_RATE * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    putStr(36, 'data');
    view.setUint32(40, samples * 2, true);
    var offset = 44;
    var written = 0;
    for (var c = 0; c < chunks.length && written < samples; c += 1) {
      var chunk = chunks[c];
      for (var i = 0; i < chunk.length && written < samples; i += 1, written += 1) {
        var s = Math.max(-1, Math.min(1, chunk[i]));
        view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        offset += 2;
      }
    }
    return new Uint8Array(buffer);
  }

  function decodeBase64Bytes(b64) {
    var bin = atob(String(b64 || ''));
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }

  function hasNativeAudio() {
    return typeof window !== 'undefined' && !!(window.MiniAudio && typeof window.MiniAudio.start === 'function');
  }

  function hasBrowserAudio() {
    return typeof window !== 'undefined'
      && window.isSecureContext !== false
      && typeof navigator !== 'undefined'
      && !!(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function');
  }

  function voiceInputAvailable() {
    return hasNativeAudio() || hasBrowserAudio();
  }

  function asrErrorMessage(code, fallback) {
    var _t = typeof tr === 'function' ? tr : function (_, fb) { return fb; };
    if (code === 'tts_unconfigured') return _t('voiceUnconfigured', fallback || '尚未配置 DeepSeek 语音 API Key，请先在电脑端「设置 → 遥控设置 → 通知与集成」中填写');
    if (code === 'unauthorized') return _t('ttsUnauthorized', 'API Key 无效，请更换后重试');
    if (code === 'insufficient_balance') return _t('ttsBalance', '账户余额不足');
    if (code === 'rate_limited') return _t('ttsRateLimited', '操作过于频繁，请稍后再试');
    if (code === 'asr_too_long') return _t('voiceTooLong', '录音过长，请缩短后重试');
    if (code === 'asr_empty') return _t('voiceEmpty', '未识别到语音内容');
    if (code === 'permission_denied') return _t('voicePermissionDenied', '无法使用麦克风，请允许麦克风权限后重试');
    if (code === 'no_device') return _t('voiceNoDevice', '未检测到麦克风');
    if (code === 'requires_https') return _t('voiceRequiresHttps', '浏览器明文 HTTP 无法录音，请改用 HTTPS（Tailscale / 公网隧道）或 Android App');
    return _t('voiceFailed', fallback || '语音识别失败，请稍后再试');
  }

  var voiceState = { status: 'idle', seconds: 0 };
  var voiceOpId = 0;
  var voiceRecorder = null;
  var voiceController = null;
  var voiceTimer = null;
  var voiceStartedAt = 0;
  var voiceSpectrumRaf = 0;
  var voiceNativeLevel = 0;
  var voiceNativePending = null;

  function isVoiceBusy() {
    return voiceState.status !== 'idle';
  }

  function stopVoiceTimer() {
    if (voiceTimer) {
      clearInterval(voiceTimer);
      voiceTimer = null;
    }
  }

  function stopVoiceSpectrum() {
    if (voiceSpectrumRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(voiceSpectrumRaf);
    }
    voiceSpectrumRaf = 0;
    voiceNativeLevel = 0;
  }

  function buildSpectrumRanges(n, binWidth, binCount) {
    var ranges = [];
    var ratio = ASR_FREQ_HIGH / ASR_FREQ_LOW;
    for (var i = 0; i < n; i += 1) {
      var low = ASR_FREQ_LOW * Math.pow(ratio, i / n);
      var high = ASR_FREQ_LOW * Math.pow(ratio, (i + 1) / n);
      var from = Math.min(binCount - 1, Math.floor(low / binWidth));
      var to = Math.min(binCount, Math.max(from + 1, Math.ceil(high / binWidth)));
      ranges.push({ from: from, to: to, center: Math.sqrt(low * high) / binWidth });
    }
    return ranges;
  }

  function startVoiceSpectrum() {
    stopVoiceSpectrum();
    var root = typeof $ === 'function' ? $('voiceSpectrum') : null;
    if (!root) return;
    var width = root.clientWidth || 160;
    var count = Math.max(12, Math.min(36, Math.floor((width + 3) / 5)));
    var html = '';
    for (var i = 0; i < count; i += 1) html += '<span class="voice-sbar"></span>';
    root.innerHTML = html;
    if (voiceReducedMotion() || typeof requestAnimationFrame !== 'function') return;

    var bars = Array.prototype.slice.call(root.children || []);
    var levels = new Float32Array(count);
    var targets = new Float32Array(count);
    var tilts = new Float32Array(count);
    for (var k = 0; k < count; k += 1) {
      tilts[k] = ASR_TILT_DB_PER_OCTAVE * (Math.log(ASR_FREQ_HIGH / ASR_FREQ_LOW) / Math.LN2) * (k / count);
    }
    var freqData = new Float32Array(0);
    var ranges = [];
    var rangeKey = '';
    var phase = 0;

    function draw() {
      if (voiceState.status !== 'recording') {
        voiceSpectrumRaf = 0;
        return;
      }
      voiceSpectrumRaf = requestAnimationFrame(draw);
      phase += 0.16;
      var analyser = voiceRecorder && voiceRecorder.analyser ? voiceRecorder.analyser : null;
      if (analyser && typeof analyser.getFloatFrequencyData === 'function') {
        if (freqData.length !== analyser.frequencyBinCount) {
          freqData = new Float32Array(analyser.frequencyBinCount);
        }
        var sr = (analyser.context && analyser.context.sampleRate) || ASR_SAMPLE_RATE;
        var key = sr + ':' + analyser.fftSize;
        if (key !== rangeKey) {
          rangeKey = key;
          ranges = buildSpectrumRanges(count, sr / analyser.fftSize, freqData.length);
        }
        analyser.getFloatFrequencyData(freqData);
        for (var i = 0; i < count; i += 1) {
          var r = ranges[i];
          var peak = -Infinity;
          if (r.to - r.from <= 1) {
            var base = Math.min(freqData.length - 2, Math.floor(r.center));
            var w = r.center - base;
            peak = freqData[base] * (1 - w) + freqData[base + 1] * w;
          } else {
            for (var b = r.from; b < r.to; b += 1) {
              if (freqData[b] > peak) peak = freqData[b];
            }
          }
          var db = peak + tilts[i];
          targets[i] = Math.min(1, Math.max(0, (db - ASR_DB_FLOOR) / (ASR_DB_CEIL - ASR_DB_FLOOR)));
        }
      } else {
        // Android 原生录音通道：将实时 RMS 能量按人声包络分布到各频谱柱
        var amp = Math.min(1, Math.max(0, voiceNativeLevel));
        for (var j = 0; j < count; j += 1) {
          var pos = (j + 0.5) / count;
          var env = Math.sin(pos * Math.PI);
          var wave = 0.65 + 0.35 * Math.sin(phase + j * 0.65);
          targets[j] = amp > 0.02 ? Math.min(1, amp * env * wave) : 0;
        }
      }
      for (var m = 0; m < count; m += 1) {
        var prev = targets[Math.max(0, m - 1)];
        var next = targets[Math.min(count - 1, m + 1)];
        var smoothed = (prev + targets[m] * 2 + next) / 4;
        levels[m] += (smoothed - levels[m]) * (smoothed > levels[m] ? 0.8 : 0.35);
        var h = 4 + 20 * levels[m];
        if (bars[m]) bars[m].style.transform = 'scaleY(' + (h / 4).toFixed(3) + ')';
      }
    }
    voiceSpectrumRaf = requestAnimationFrame(draw);
  }

  function syncVoiceUI() {
    var _t = typeof tr === 'function' ? tr : function (_, fb) { return fb; };
    var btn = typeof $ === 'function' ? $('btnVoice') : null;
    var bar = typeof $ === 'function' ? $('voiceBar') : null;
    var meta = typeof $ === 'function' ? $('voiceMeta') : null;
    var spec = typeof $ === 'function' ? $('voiceSpectrum') : null;
    var cancelBtn = typeof $ === 'function' ? $('btnVoiceCancel') : null;
    var composer = typeof document !== 'undefined' && document.getElementById ? document.getElementById('miniComposer') : null;
    var avail = voiceInputAvailable();
    var st = voiceState.status;

    if (composer && composer.classList) {
      composer.classList.toggle('voice-recording', st === 'recording');
      composer.classList.toggle('voice-transcribing', st === 'transcribing');
    }
    if (bar) bar.hidden = st === 'idle';
    if (spec) spec.hidden = st !== 'recording';
    if (meta) {
      meta.textContent = st === 'recording'
        ? _t('voiceTimer', '录音中 {seconds}s', { seconds: voiceState.seconds })
        : (st === 'transcribing' ? _t('voiceTranscribing', '识别中…') : '');
    }
    if (cancelBtn) {
      var cancelLbl = _t('cancel', '取消');
      cancelBtn.setAttribute('aria-label', cancelLbl);
      cancelBtn.setAttribute('title', cancelLbl);
    }
    if (btn) {
      var lbl = !avail
        ? _t('voiceRequiresHttps', '浏览器明文 HTTP 无法录音，请改用 HTTPS（Tailscale / 公网隧道）或 Android App')
        : st === 'recording'
          ? _t('voiceStop', '结束录音并转写')
          : st === 'transcribing'
            ? _t('voiceCancel', '正在转写，点击取消')
            : _t('voiceInput', '语音输入');
      btn.setAttribute('aria-label', lbl);
      btn.setAttribute('title', lbl);
      btn.setAttribute('aria-pressed', st === 'recording' ? 'true' : 'false');
      btn.classList.toggle('recording', st === 'recording');
      btn.classList.toggle('transcribing', st === 'transcribing');
      btn.classList.toggle('unavail', !avail);
      var prevVisual = btn.getAttribute('data-voice-visual') || '';
      if (prevVisual !== st) {
        btn.setAttribute('data-voice-visual', st);
        btn.innerHTML = st === 'recording' ? ICON_MIC_FILL
          : (st === 'transcribing' ? voiceSpinnerSvg() : ICON_MIC_OUTLINE);
      }
    }
  }

  function insertTranscriptAtCursor(text) {
    if (typeof inputEl === 'undefined' || !inputEl) return;
    var current = inputEl.value || '';
    var start = typeof inputEl.selectionStart === 'number' ? inputEl.selectionStart : current.length;
    var end = typeof inputEl.selectionEnd === 'number' ? inputEl.selectionEnd : current.length;
    inputEl.value = current.slice(0, start) + text + current.slice(end);
    var nextPos = start + text.length;
    if (typeof autoGrow === 'function') autoGrow();
    var composer = typeof document !== 'undefined' && document.getElementById ? document.getElementById('miniComposer') : null;
    if (composer && composer.classList) {
      composer.classList.toggle('has-text', Boolean(inputEl.value.trim()));
    }
    try {
      inputEl.focus({ preventScroll: true });
      if (typeof inputEl.setSelectionRange === 'function') inputEl.setSelectionRange(nextPos, nextPos);
    } catch (e) {}
  }

  function startBrowserRecording(onLimit) {
    return navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    }).then(function (stream) {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      var context;
      var source;
      var processor;
      var analyser;
      var released = false;
      function release() {
        if (released) return;
        released = true;
        if (processor) processor.onaudioprocess = null;
        [processor, analyser, source].forEach(function (n) {
          try { if (n) n.disconnect(); } catch (e) {}
        });
        try {
          stream.getTracks().forEach(function (t) { t.stop(); });
        } catch (e) {}
        try { if (context && typeof context.close === 'function') context.close().catch(function () {}); } catch (e) {}
      }
      try {
        try { context = new Ctx({ sampleRate: ASR_SAMPLE_RATE }); }
        catch (e) { context = new Ctx(); }
        source = context.createMediaStreamSource(stream);
        processor = context.createScriptProcessor(ASR_BUFFER_SIZE, 1, 1);
        analyser = context.createAnalyser();
        analyser.fftSize = 512;
        analyser.smoothingTimeConstant = 0.2;
        var chunks = [];
        var length = 0;
        var limited = false;
        var actualRate = context.sampleRate || ASR_SAMPLE_RATE;
        processor.onaudioprocess = function (ev) {
          if (limited || released) return;
          var ch = ev.inputBuffer.getChannelData(0);
          // 若浏览器忽略了 16kHz 采样率，这里按线性插值降采样到 16kHz
          var data;
          if (actualRate > ASR_SAMPLE_RATE + 100) {
            var ratio = actualRate / ASR_SAMPLE_RATE;
            var outLen = Math.max(1, Math.floor(ch.length / ratio));
            data = new Float32Array(outLen);
            for (var i = 0; i < outLen; i += 1) {
              var idx = i * ratio;
              var lo = Math.floor(idx);
              var hi = Math.min(ch.length - 1, lo + 1);
              var f = idx - lo;
              data[i] = ch[lo] * (1 - f) + ch[hi] * f;
            }
          } else {
            data = new Float32Array(ch);
          }
          chunks.push(data);
          length += data.length;
          if (length >= ASR_MAX_SECONDS * ASR_SAMPLE_RATE) {
            limited = true;
            if (typeof onLimit === 'function') onLimit();
          }
        };
        source.connect(analyser);
        analyser.connect(processor);
        processor.connect(context.destination);
        if (context.state === 'suspended' && typeof context.resume === 'function') {
          try { context.resume().catch(function () {}); } catch (e) {}
        }
        return {
          analyser: analyser,
          stop: function () {
            release();
            return Promise.resolve(length > 0 ? encodeWav16k(chunks, length) : null);
          },
          cancel: release,
        };
      } catch (err) {
        release();
        throw err;
      }
    });
  }

  function startNativeRecording(opId, onLimit) {
    return new Promise(function (resolve, reject) {
      voiceNativePending = {
        opId: opId,
        onLimit: onLimit,
        resolveStart: function () {
          resolve({
            analyser: null,
            stop: function () {
              return new Promise(function (resStop, rejStop) {
                if (!voiceNativePending || voiceNativePending.opId !== opId) {
                  resStop(null);
                  return;
                }
                voiceNativePending.resolveStop = resStop;
                voiceNativePending.rejectStop = rejStop;
                try { window.MiniAudio.stop(String(opId)); }
                catch (e) { rejStop(e); }
              });
            },
            cancel: function () {
              if (voiceNativePending && voiceNativePending.opId === opId) voiceNativePending = null;
              try { window.MiniAudio.cancel(String(opId)); } catch (e) {}
            },
          });
        },
        rejectStart: reject,
      };
      try {
        var ret = String(window.MiniAudio.start(String(opId)) || '');
        if (ret === 'ok') {
          var p = voiceNativePending;
          if (p && p.resolveStart) {
            var fn = p.resolveStart;
            p.resolveStart = null;
            fn();
          }
        } else if (ret !== 'pending') {
          voiceNativePending = null;
          var err = new Error(ret || 'failed');
          err.voiceCode = ret === 'denied' ? 'permission_denied' : 'asr_failed';
          reject(err);
        }
      } catch (err) {
        voiceNativePending = null;
        reject(err);
      }
    });
  }

  if (typeof window !== 'undefined') {
    window.__miniAudioLevel = function (lvl) {
      var n = Number(lvl);
      if (isFinite(n)) voiceNativeLevel = Math.max(0, Math.min(1, n));
    };
    window.__miniAudioStarted = function (id) {
      if (!voiceNativePending || String(voiceNativePending.opId) !== String(id)) return;
      if (voiceNativePending.resolveStart) {
        var fn = voiceNativePending.resolveStart;
        voiceNativePending.resolveStart = null;
        fn();
      }
    };
    window.__miniAudioResult = function (id, b64) {
      if (!voiceNativePending || String(voiceNativePending.opId) !== String(id)) return;
      var p = voiceNativePending;
      voiceNativePending = null;
      if (p.resolveStop) {
        p.resolveStop(b64 ? decodeBase64Bytes(b64) : null);
      }
    };
    window.__miniAudioError = function (id, code) {
      if (!voiceNativePending || String(voiceNativePending.opId) !== String(id)) return;
      var p = voiceNativePending;
      voiceNativePending = null;
      var err = new Error(String(code || 'failed'));
      err.voiceCode = code === 'denied' ? 'permission_denied' : 'asr_failed';
      if (p.resolveStart && p.rejectStart) p.rejectStart(err);
      else if (p.rejectStop) p.rejectStop(err);
    };
    window.__miniAudioLimit = function (id) {
      if (!voiceNativePending || String(voiceNativePending.opId) !== String(id)) return;
      if (typeof voiceNativePending.onLimit === 'function') voiceNativePending.onLimit();
    };
  }

  function cancelVoiceInput() {
    voiceOpId += 1;
    stopVoiceTimer();
    stopVoiceSpectrum();
    if (voiceRecorder) {
      try { voiceRecorder.cancel(); } catch (e) {}
      voiceRecorder = null;
    }
    if (voiceNativePending) {
      try { if (hasNativeAudio()) window.MiniAudio.cancel(String(voiceNativePending.opId)); } catch (e) {}
      voiceNativePending = null;
    }
    if (voiceController) {
      try { voiceController.abort(); } catch (e) {}
      voiceController = null;
    }
    if (voiceState.status !== 'idle' || voiceState.seconds !== 0) {
      voiceState = { status: 'idle', seconds: 0 };
      syncVoiceUI();
    }
  }

  function finishVoiceRecording() {
    var rec = voiceRecorder;
    if (!rec) {
      cancelVoiceInput();
      return Promise.resolve();
    }
    var op = voiceOpId;
    voiceRecorder = null;
    stopVoiceTimer();
    stopVoiceSpectrum();
    voiceState = { status: 'transcribing', seconds: voiceState.seconds };
    syncVoiceUI();

    var stopPromise;
    try {
      stopPromise = Promise.resolve(rec.stop());
    } catch (e) {
      stopPromise = Promise.reject(e);
    }
    return stopPromise.then(function (wavBytes) {
      if (op !== voiceOpId) return;
      if (!wavBytes || !wavBytes.byteLength) {
        voiceState = { status: 'idle', seconds: 0 };
        syncVoiceUI();
        toast(asrErrorMessage('asr_empty'));
        return;
      }
      var controller = typeof AbortController === 'function'
        ? new AbortController()
        : { signal: { aborted: false }, abort: function () { this.signal.aborted = true; } };
      voiceController = controller;
      return fetch('/mini/api/asr', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'audio/wav' },
        body: wavBytes,
        signal: controller.signal,
      }).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (body) {
          if (!r.ok || !body || body.ok === false) {
            var err = new Error((body && body.error) || ('HTTP ' + r.status));
            err.voiceCode = body && body.code;
            throw err;
          }
          return typeof body.text === 'string' ? body.text : '';
        });
      }).then(function (text) {
        if (op !== voiceOpId || controller.signal.aborted) return;
        voiceController = null;
        voiceState = { status: 'idle', seconds: 0 };
        syncVoiceUI();
        var clean = String(text || '').trim();
        if (clean) insertTranscriptAtCursor(clean);
        else toast(asrErrorMessage('asr_empty'));
      });
    }).catch(function (err) {
      if (op !== voiceOpId) return;
      if (voiceController && voiceController.signal && voiceController.signal.aborted) return;
      voiceController = null;
      voiceState = { status: 'idle', seconds: 0 };
      syncVoiceUI();
      toast(asrErrorMessage(err && err.voiceCode, err && err.message));
    });
  }

  function describeRecordStartError(err) {
    if (err && err.voiceCode) return asrErrorMessage(err.voiceCode);
    var name = err && err.name;
    if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
      return asrErrorMessage('permission_denied');
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return asrErrorMessage('no_device');
    }
    return asrErrorMessage('asr_failed');
  }

  function toggleVoiceInput() {
    if (!voiceInputAvailable()) {
      toast(asrErrorMessage('requires_https'));
      return Promise.resolve();
    }
    if (voiceState.status === 'recording') {
      return finishVoiceRecording();
    }
    if (voiceState.status === 'transcribing') {
      cancelVoiceInput();
      return Promise.resolve();
    }
    if (typeof stopReadAloud === 'function') stopReadAloud();
    var op = ++voiceOpId;
    voiceState = { status: 'recording', seconds: 0 };
    syncVoiceUI();

    var onLimit = function () {
      if (op !== voiceOpId) return;
      var _t = typeof tr === 'function' ? tr : function (_, fb) { return fb; };
      toast(_t('voiceLimitReached', '已达到单次录音时长上限（120 秒）'));
      finishVoiceRecording();
    };
    var starter = hasNativeAudio()
      ? startNativeRecording(op, onLimit)
      : startBrowserRecording(onLimit);

    return starter.then(function (rec) {
      if (op !== voiceOpId) {
        try { rec.cancel(); } catch (e) {}
        return;
      }
      voiceRecorder = rec;
      voiceStartedAt = Date.now();
      stopVoiceTimer();
      voiceTimer = setInterval(function () {
        if (op !== voiceOpId || voiceState.status !== 'recording') {
          stopVoiceTimer();
          return;
        }
        voiceState.seconds = Math.floor((Date.now() - voiceStartedAt) / 1000);
        syncVoiceUI();
      }, 500);
      startVoiceSpectrum();
    }).catch(function (err) {
      if (op !== voiceOpId) return;
      cancelVoiceInput();
      toast(describeRecordStartError(err));
    });
  }
