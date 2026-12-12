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

  window.MiniE2eeCallbacks = {
    rpc: function (requestId, json) {
      var pending = requests.get(requestId);
      if (!pending) return;
      requests.delete(requestId);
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
})();
