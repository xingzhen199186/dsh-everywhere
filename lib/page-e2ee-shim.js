/* 普通脚本，不是 ES module。只在原生 MiniE2ee 桥存在时接管业务请求；不含任何密钥。 */
(function () {
  'use strict';

  var bridge = window.MiniE2ee;
  var originalFetch = window.fetch;
  var OriginalXHR = window.XMLHttpRequest;
  var OriginalEventSource = window.EventSource;
  var counter = 0;
  var requests = new Map();
  var streams = new Map();
  var BLOB_CHUNK = 256 * 1024;
  var BLOB_MAX_TOTAL = 24 * 1024 * 1024;
  var TRANSPARENT_PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
  var imageCache = new Map();

  function mode() {
    if (!bridge) return 'off';
    try {
      var status = JSON.parse(bridge.status());
      // 老配对明确保留旧行为，UI 可用同一个 status() 显示“未加密”。
      if (status && status.mode === 'legacy') return 'off';
    } catch (_) {
      // 状态读不到也不能当作明文许可：桥存在时继续走加密失败路径。
    }
    return 'native';
  }

  window.__miniE2eeMode = mode();
  if (window.__miniE2eeMode !== 'native') return;

  function id(prefix) {
    counter += 1;
    return prefix + '-' + Date.now().toString(36) + '-' + counter.toString(36);
  }

  function errorFrom(reply) {
    var error = new Error(reply && reply.error && reply.error.message ? reply.error.message : '安全连接未能建立');
    error.code = reply && reply.error && reply.error.code ? reply.error.code : 'NETWORK';
    return error;
  }

  function parsePath(input) {
    try {
      var value = typeof input === 'string' ? input : (input && input.url ? input.url : String(input));
      var url = new URL(value, window.location.href);
      if (url.origin !== window.location.origin) return null;
      return url.pathname + url.search;
    } catch (_) {
      return null;
    }
  }

  function isBusiness(input) {
    var path = parsePath(input);
    return path !== null && path.indexOf('/mini/api/') === 0;
  }

  function callRpc(method, path, body) {
    var requestId = id('rpc');
    return new Promise(function (resolve, reject) {
      requests.set(requestId, { resolve: resolve, reject: reject });
      try {
        bridge.rpc(requestId, method, path, body == null ? '' : body);
      } catch (error) {
        requests.delete(requestId);
        reject(error);
      }
    });
  }

  function callPacket(kind, args, signal) {
    var requestId = id(kind);
    return new Promise(function (resolve, reject) {
      function aborted() {
        requests.delete(requestId);
        try { bridge.cancel(requestId); } catch (_) {}
        var error = new Error('请求已取消');
        error.code = 'CANCELLED';
        reject(error);
      }
      if (signal && signal.aborted) { aborted(); return; }
      requests.set(requestId, { resolve: resolve, reject: reject, signal: signal, aborted: aborted });
      if (signal) signal.addEventListener('abort', aborted, { once: true });
      try {
        bridge[kind].apply(bridge, [requestId].concat(args));
      } catch (error) {
        requests.delete(requestId);
        if (signal) signal.removeEventListener('abort', aborted);
        reject(error);
      }
    });
  }

  function base64FromBytes(bytes) {
    var binary = '';
    for (var offset = 0; offset < bytes.length; offset += 32768) {
      binary += String.fromCharCode.apply(null, bytes.subarray(offset, Math.min(offset + 32768, bytes.length)));
    }
    return btoa(binary);
  }

  function bytesFromBase64(value) {
    var binary = atob(value || '');
    var out = new Uint8Array(binary.length);
    for (var index = 0; index < binary.length; index++) out[index] = binary.charCodeAt(index);
    return out;
  }

  function singleUploadBlob(body) {
    if (typeof Blob !== 'undefined' && body instanceof Blob) return Promise.resolve(body);
    if (body instanceof ArrayBuffer) return Promise.resolve(new Blob([body]));
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(body)) {
      return Promise.resolve(new Blob([body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)]));
    }
    if (typeof FormData !== 'undefined' && body instanceof FormData) {
      var entries = Array.from(body.entries());
      if (entries.length !== 1 || !(entries[0][1] instanceof Blob)) {
        return Promise.reject(new Error('加密上传一次只支持一个文件'));
      }
      return Promise.resolve(entries[0][1]);
    }
    return Promise.reject(new Error('这个上传内容暂不支持'));
  }

  function uploadBlob(body, path, signal) {
    return singleUploadBlob(body).then(function (blob) {
      if (blob.size > BLOB_MAX_TOTAL) throw new Error('文件太大，这个版本还传不了');
      var total = Math.max(1, Math.ceil(blob.size / BLOB_CHUNK));
      var batchId = id('batch');
      var chain = Promise.resolve(null);
      for (var index = 1; index <= total; index++) {
        (function (one) {
          chain = chain.then(function () {
            if (signal && signal.aborted) throw new Error('请求已取消');
            var start = (one - 1) * BLOB_CHUNK;
            return blob.slice(start, Math.min(start + BLOB_CHUNK, blob.size)).arrayBuffer().then(function (buffer) {
              var data = base64FromBytes(new Uint8Array(buffer));
              return callPacket('uploadChunk', [batchId, path, blob.type || 'application/octet-stream', one, total, data], signal);
            });
          });
        })(index);
      }
      return chain.then(function (reply) {
        return new Response(reply && reply.body != null ? String(reply.body) : '', {
          status: reply && reply.status ? reply.status : 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8' }
        });
      });
    });
  }

  function downloadBlob(path, signal) {
    var chunks = [];
    var size = 0;
    var index = 0;
    function next() {
      return callPacket('downloadChunk', [path, index], signal).then(function (reply) {
        var bytes = bytesFromBase64(reply.data || '');
        size += bytes.length;
        if (size > BLOB_MAX_TOTAL) throw new Error('文件太大，这个版本还传不了');
        chunks.push(bytes);
        if (reply.done) {
          if (Number.isFinite(Number(reply.total)) && size !== Number(reply.total)) {
            throw new Error('下载字节数不完整');
          }
          return {
            blob: new Blob(chunks, { type: reply.contentType || 'application/octet-stream' }),
            status: Number(reply.status) || 200,
            contentType: reply.contentType || 'application/octet-stream'
          };
        }
        if (!bytes.length) throw new Error('下载分片没有结束');
        index += 1;
        return next();
      });
    }
    return next();
  }

  function downloadResponse(path, signal) {
    return downloadBlob(path, signal).then(function (result) {
      return new Response(result.blob, {
        status: result.status,
        headers: { 'Content-Type': result.contentType }
      });
    });
  }
  window.MiniE2eeCallbacks = {
    rpc: function (requestId, json) {
      var pending = requests.get(requestId);
      if (!pending) return;
      requests.delete(requestId);
      if (pending.signal && pending.aborted) pending.signal.removeEventListener('abort', pending.aborted);
      var reply;
      try { reply = JSON.parse(json); } catch (error) { pending.reject(error); return; }
      if (reply && reply.ok) pending.resolve(reply);
      else pending.reject(errorFrom(reply));
    },
    stream: function (streamId, json) {
      var current = streams.get(streamId);
      if (!current) return;
      var reply;
      try { reply = JSON.parse(json); } catch (_) { return; }
      current(reply || { ok: false, error: { code: 'FORMAT' } });
    }
  };

  function responseOf(reply) {
    var status = Number(reply.status);
    if (!Number.isInteger(status) || status < 200 || status > 599) status = 200;
    return new Response(reply.body == null ? '' : String(reply.body), {
      status: status,
      statusText: '',
      headers: { 'Content-Type': reply.contentType || 'application/json; charset=utf-8' }
    });
  }

  window.fetch = function (input, init) {
    if (!isBusiness(input)) return originalFetch.apply(this, arguments);
    init = init || {};
    var path = parsePath(input);
    var method = String(init.method || (input && input.method) || 'GET').toUpperCase();
    var pathname = path.split('?')[0];
    // 二进制上行：上传和语音识别（2026-12-13 真机根因）。
    //
    // `/mini/api/asr` 发的是裸 WAV，可这里原来只认 upload——它掉进 JSON 的 rpc 通道，
    // 字节被当成对象序列化，服务端收到的不是音频，于是手机永远只看到
    // 「语音识别失败，请稍后再试」。凡是"整个 body 就是字节"的 POST 都该走这条路。
    if (method === 'POST' && (pathname === '/mini/api/upload' || pathname === '/mini/api/asr')) {
      // 页面对 /mini/api/asr 声明的 Content-Type 是 audio/wav，而 body 常常是
      // Uint8Array（没有类型）——不把它带下去，服务端收到的是 application/octet-stream。
      var declaredType = '';
      try {
        var hdrs = init.headers || (typeof Request !== 'undefined' && input instanceof Request ? input.headers : null);
        if (hdrs) declaredType = (hdrs.get ? hdrs.get('content-type') : hdrs['Content-Type'] || hdrs['content-type']) || '';
      } catch (error) { declaredType = ''; }
      var typed = function (blob) {
        return declaredType && !blob.type ? blob.slice(0, blob.size, declaredType) : blob;
      };
      if (init.body === undefined && typeof Request !== 'undefined' && input instanceof Request) {
        return input.blob().then(function (blob) { return uploadBlob(typed(blob), path, init.signal); });
      }
      return uploadBlob(typed(init.body instanceof Blob ? init.body : new Blob([init.body])), path, init.signal);
    }
    if (method === 'GET' && pathname === '/mini/api/attachment') {
      return downloadResponse(path, init.signal);
    }
    if (method !== 'GET' && method !== 'POST') {
      return Promise.reject(new Error('这个请求暂不支持加密通道'));
    }
    var body = init.body;
    var prepare;
    if (body === undefined && typeof Request !== 'undefined' && input instanceof Request) {
      prepare = input.text();
    } else {
      prepare = Promise.resolve(body == null ? '' : body);
    }
    return prepare.then(function (text) {
      return callRpc(method, path, text).then(responseOf);
    });
  };

  function XhrShim() {
    this.delegate = null;
    this.business = false;
    this.method = 'GET';
    this.path = '';
    this.requestId = '';
    this.readyState = 0;
    this.status = 0;
    this.statusText = '';
    this.response = null;
    this.responseText = '';
    this.responseType = '';
    this.timeout = 0;
    this.withCredentials = false;
    this.onreadystatechange = null;
    this.onload = null;
    this.onerror = null;
    this.onabort = null;
    this.onloadend = null;
    this.listeners = {};
    this.upload = {
      addEventListener: function () {},
      removeEventListener: function () {}
    };
  }

  XhrShim.prototype.addEventListener = function (name, fn) {
    if (!this.listeners[name]) this.listeners[name] = [];
    if (this.listeners[name].indexOf(fn) < 0) this.listeners[name].push(fn);
  };
  XhrShim.prototype.removeEventListener = function (name, fn) {
    var list = this.listeners[name] || [];
    this.listeners[name] = list.filter(function (one) { return one !== fn; });
  };
  XhrShim.prototype.fire = function (name) {
    var event = { type: name, target: this };
    if (typeof this['on' + name] === 'function') this['on' + name](event);
    (this.listeners[name] || []).slice().forEach(function (fn) { fn(event); });
  };
  XhrShim.prototype.change = function (state) {
    this.readyState = state;
    this.fire('readystatechange');
  };
  XhrShim.prototype.open = function (method, url) {
    this.path = parsePath(url);
    this.business = isBusiness(url);
    if (!this.business) {
      this.delegate = new OriginalXHR();
      this.delegate.open.apply(this.delegate, arguments);
      return;
    }
    this.method = String(method || 'GET').toUpperCase();
    this.change(1);
  };
  XhrShim.prototype.setRequestHeader = function (name, value) {
    if (this.delegate) this.delegate.setRequestHeader(name, value);
  };
  XhrShim.prototype.getResponseHeader = function (name) {
    if (this.delegate) return this.delegate.getResponseHeader(name);
    return String(name).toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null;
  };
  XhrShim.prototype.getAllResponseHeaders = function () {
    if (this.delegate) return this.delegate.getAllResponseHeaders();
    return 'content-type: application/json; charset=utf-8\r\n';
  };
  XhrShim.prototype.abort = function () {
    if (this.delegate) return this.delegate.abort();
    if (this.requestId) bridge.cancel(this.requestId);
    this.change(4);
    this.fire('abort');
    this.fire('loadend');
  };
  XhrShim.prototype.send = function (body) {
    if (this.delegate) return this.delegate.send(body);
    var self = this;
    this.requestId = id('xhr');
    var promise = new Promise(function (resolve, reject) {
      requests.set(self.requestId, { resolve: resolve, reject: reject });
      bridge.rpc(self.requestId, self.method, self.path, body == null ? '' : body);
    });
    promise.then(function (reply) {
      self.status = Number(reply.status) || 200;
      self.responseText = reply.body == null ? '' : String(reply.body);
      self.change(2);
      self.change(3);
      if (self.responseType === 'json') {
        try { self.response = self.responseText ? JSON.parse(self.responseText) : null; }
        catch (_) { self.response = null; }
      } else if (self.responseType === 'arraybuffer') {
        self.response = new TextEncoder().encode(self.responseText).buffer;
      } else if (self.responseType === 'blob') {
        self.response = new Blob([self.responseText], { type: 'application/json' });
      } else {
        self.response = self.responseText;
      }
      self.change(4);
      self.fire('load');
      self.fire('loadend');
    }).catch(function () {
      self.change(4);
      self.fire('error');
      self.fire('loadend');
    });
  };

  window.XMLHttpRequest = XhrShim;
  ['UNSENT', 'OPENED', 'HEADERS_RECEIVED', 'LOADING', 'DONE'].forEach(function (name, value) {
    XhrShim[name] = value;
    XhrShim.prototype[name] = value;
  });

  function EventSourceShim(url) {
    if (!isBusiness(url)) return new OriginalEventSource(url);
    var self = this;
    this.url = url;
    this.path = parsePath(url);
    this.readyState = 0;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.listeners = {};
    this.streamId = id('sse');
    this.closed = false;
    this.retries = 0;
    streams.set(this.streamId, function (reply) { self.receive(reply); });
    this.open();
  }

  EventSourceShim.prototype.addEventListener = function (name, fn) {
    if (!this.listeners[name]) this.listeners[name] = [];
    this.listeners[name].push(fn);
  };
  EventSourceShim.prototype.removeEventListener = function (name, fn) {
    this.listeners[name] = (this.listeners[name] || []).filter(function (one) { return one !== fn; });
  };
  EventSourceShim.prototype.fire = function (name, data) {
    var event;
    if (name !== 'error') {
      try { event = new MessageEvent(name === 'message' ? 'message' : name, { data: data }); }
      catch (_) { event = { type: name, data: data }; }
    } else {
      event = { type: 'error' };
    }
    if (typeof this['on' + name] === 'function') this['on' + name](event);
    (this.listeners[name] || []).slice().forEach(function (fn) { fn(event); });
  };
  EventSourceShim.prototype.open = function () {
    this.readyState = 0;
    try { bridge.openStream(this.streamId, this.path); }
    catch (_) { this.fail({ code: 'NETWORK' }); }
  };
  EventSourceShim.prototype.receive = function (reply) {
    if (this.closed) return;
    if (reply.done) {
      this.readyState = 2;
      streams.delete(this.streamId);
      return;
    }
    if (!reply.ok) {
      var code = reply.error && reply.error.code;
      if (['NETWORK', 'TIMEOUT', 'UNKNOWN_SESSION', 'EXPIRED'].indexOf(code) >= 0 && this.retries < 2) {
        this.retries += 1;
        this.readyState = 0;
        var self = this;
        setTimeout(function () { if (!self.closed) self.open(); }, this.retries * 500);
      } else {
        this.fail(reply.error || { code: 'NETWORK' });
      }
      return;
    }
    if (this.readyState !== 1) {
      this.readyState = 1;
      this.fire('open');
    }
    var event = reply.event || {};
    this.fire('message', event.data == null ? '' : event.data);
    if (event.event && event.event !== 'message') this.fire(event.event, event.data == null ? '' : event.data);
  };
  EventSourceShim.prototype.fail = function () {
    this.readyState = 2;
    streams.delete(this.streamId);
    this.fire('error');
  };
  EventSourceShim.prototype.close = function () {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 2;
    streams.delete(this.streamId);
    bridge.closeStream(this.streamId);
  };
  EventSourceShim.CONNECTING = 0;
  EventSourceShim.OPEN = 1;
  EventSourceShim.CLOSED = 2;
  EventSourceShim.prototype.CONNECTING = 0;
  EventSourceShim.prototype.OPEN = 1;
  EventSourceShim.prototype.CLOSED = 2;
  window.EventSource = EventSourceShim;

  function attachmentPath(value) {
    var path = parsePath(value);
    return path && path.split('?')[0] === '/mini/api/attachment' ? path : null;
  }

  function cachedImage(path) {
    var cached = imageCache.get(path);
    if (cached) return cached.promise;
    var entry = { promise: null, url: '' };
    entry.promise = downloadBlob(path).then(async function (result) {
      // 404/500 也是"下载成功了一具尸体"：服务端把错误说明当 JSON 回来了。
      // 不挡住的话，图片会拿到一段 JSON 的 blob URL 显示成裂图，占位图那条路永远走不到
      // （2026-12-12 真机：附件不存在时正是这样）。
      if (Number(result.status) >= 400) throw new Error('附件读取失败');
      entry.url = window.URL.createObjectURL(result.blob);
      // 先拿到真实宽高再交给页面，后续重画可以按比例占位，不再从 1×1 开始。
      if (typeof window.Image === 'function') {
        var probe = new window.Image();
        probe.src = entry.url;
        if (typeof probe.decode === 'function') await probe.decode();
        entry.width = probe.naturalWidth;
        entry.height = probe.naturalHeight;
      }
      return entry.url;
    }).catch(function (error) {
      if (entry.url) window.URL.revokeObjectURL(entry.url);
      entry.url = '';
      imageCache.delete(path);
      throw error;
    });
    imageCache.set(path, entry);
    return entry.promise;
  }

  function installImageCapture() {
    var doc = window.document;
    var imageProto = window.HTMLImageElement && window.HTMLImageElement.prototype;
    var elementProto = window.Element && window.Element.prototype;
    if (!doc || !imageProto || !elementProto) return;
    var src = Object.getOwnPropertyDescriptor(imageProto, 'src');
    if (!src || !src.get || !src.set) return;
    var setAttribute = elementProto.setAttribute;
    var innerHTML = Object.getOwnPropertyDescriptor(elementProto, 'innerHTML');

    function loadInto(img, path) {
      if (!path || (img.__miniE2eePath === path && img.__miniE2eeState)) return;
      img.__miniE2eePath = path;
      img.__miniE2eeState = 'loading';
      if (img.style) {
        // 首次未知时只占一个保守位置；真图到位后立即释放，不改变最终版式。
        img.style.minHeight = '120px';
        img.style.aspectRatio = '4/3';
      }
      setAttribute.call(img, 'data-mini-e2ee-original', path);
      src.set.call(img, TRANSPARENT_PIXEL);
      cachedImage(path).then(function (url) {
        if (img.__miniE2eePath !== path) return;
        var entry = imageCache.get(path);
        if (img.style && entry && entry.width > 0 && entry.height > 0) {
          img.style.aspectRatio = entry.width + '/' + entry.height;
        }
        img.__miniE2eeState = 'done';
        src.set.call(img, url);
        if (img.style) {
          var clearPlaceholder = function () {
            if (img.naturalWidth > 1) img.style.removeProperty('min-height');
          };
          if (img.complete && img.naturalWidth > 1) clearPlaceholder();
          else img.addEventListener('load', clearPlaceholder);
        }
      }).catch(function () {
        if (img.__miniE2eePath !== path) return;
        // 不写回原地址，也不派发新的 error，避免页面重试形成循环。
        img.__miniE2eeState = 'error';
        if (img.style) {
          img.style.removeProperty('min-height');
          img.style.removeProperty('aspect-ratio');
        }
        setAttribute.call(img, 'data-mini-e2ee-error', '1');
        src.set.call(img, TRANSPARENT_PIXEL);
      });
    }

    Object.defineProperty(imageProto, 'src', {
      configurable: true,
      enumerable: src.enumerable,
      get: function () { return src.get.call(this); },
      set: function (value) {
        var path = attachmentPath(value);
        if (path) loadInto(this, path);
        else src.set.call(this, value);
      }
    });

    elementProto.setAttribute = function (name, value) {
      if (String(name).toLowerCase() === 'src' && String(this.tagName).toUpperCase() === 'IMG') {
        var path = attachmentPath(value);
        if (path) { loadInto(this, path); return; }
      }
      return setAttribute.apply(this, arguments);
    };

    function protectHtml(value) {
      if (typeof value !== 'string' || value.indexOf('/mini/api/attachment') < 0) return value;
      return value.replace(/src=(["'])([^"']*\/mini\/api\/attachment[^"']*)\1/g, function (_, quote, url) {
        return 'src=' + quote + TRANSPARENT_PIXEL + quote + ' data-mini-e2ee-original=' + quote + url + quote;
      });
    }
    if (innerHTML && innerHTML.set) {
      Object.defineProperty(elementProto, 'innerHTML', {
        configurable: true,
        enumerable: innerHTML.enumerable,
        get: function () { return innerHTML.get.call(this); },
        set: function (value) { innerHTML.set.call(this, protectHtml(value)); }
      });
    }

    function scan(root) {
      if (!root) return;
      if (String(root.tagName).toUpperCase() === 'IMG') {
        var own = root.getAttribute('data-mini-e2ee-original') || attachmentPath(root.getAttribute('src'));
        if (own) loadInto(root, own);
      }
      if (!root.querySelectorAll) return;
      Array.from(root.querySelectorAll('img')).forEach(function (img) {
        var path = img.getAttribute('data-mini-e2ee-original') || attachmentPath(img.getAttribute('src'));
        if (path) loadInto(img, path);
      });
    }
    if (typeof window.MutationObserver === 'function') {
      var observer = new window.MutationObserver(function (records) {
        records.forEach(function (record) {
          if (record.type === 'attributes') scan(record.target);
          Array.from(record.addedNodes || []).forEach(scan);
        });
      });
      observer.observe(doc.documentElement || doc, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'data-mini-e2ee-original'] });
    }
    if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', function () { scan(doc); });
    scan(doc);
    window.addEventListener('beforeunload', function () {
      imageCache.forEach(function (entry) { if (entry.url) window.URL.revokeObjectURL(entry.url); });
      imageCache.clear();
    });
  }
  installImageCapture();
})();
