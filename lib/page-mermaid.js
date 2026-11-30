/* ---------- Mermaid 图表（2026-11-30） ----------
   设计要点（与插件定位相关）：
   1. **不联网**：渲染库随插件发在 `/mini/asset/mermaid.js`，手机在纯内网也能画；
   2. **按需加载**：页面里出现 ```mermaid 才去取那 3.5MB，平时一点开销都没有；
   3. **失败不白屏**：库没加载上或语法有错，退回显示原始代码，并给一句人话；
   4. **只画看得见的**：靠 IntersectionObserver，滚动到附近才渲染。 */
(function () {
  var loading = null;
  var ready = false;

  function ensureLib() {
    if (ready) return Promise.resolve(true);
    if (loading) return loading;
    loading = new Promise(function (resolve) {
      var s = document.createElement('script');
      s.src = '/mini/asset/mermaid.js';
      s.onload = function () {
        ready = true;
        try {
          window.mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'strict',   // 禁止图里的 HTML 与点击链接
            theme: document.body.classList.contains('dark') ? 'dark' : 'default',
            fontFamily: 'inherit'
          });
        } catch (e) { /* 初始化失败也要 resolve，交给渲染处报错 */ }
        resolve(true);
      };
      s.onerror = function () { resolve(false); };
      document.head.appendChild(s);
    });
    return loading;
  }

  var seq = 0;

  function draw(box) {
    var src = box.getAttribute('data-mermaid') || '';
    if (!src.trim()) return;
    ensureLib().then(function (ok) {
      if (!ok) {
        box.classList.add('mermaid-failed');
        return;
      }
      var id = 'mmd-' + (++seq);
      try {
        window.mermaid.render(id, src).then(function (out) {
          var holder = document.createElement('div');
          holder.className = 'mermaid-svg';
          holder.innerHTML = out.svg;
          var fallback = box.querySelector('.mermaid-fallback');
          if (fallback) fallback.remove();
          box.appendChild(holder);
        }).catch(function () {
          box.classList.add('mermaid-failed');
        });
      } catch (e) {
        box.classList.add('mermaid-failed');
      }
    });
  }

  function scan(root) {
    var list = (root || document).querySelectorAll('.mermaid-block:not([data-drawn])');
    if (!list.length) return;
    if (!('IntersectionObserver' in window)) {
      Array.prototype.forEach.call(list, function (b) { b.setAttribute('data-drawn', '1'); draw(b); });
      return;
    }
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (!en.isIntersecting) return;
        io.unobserve(en.target);
        en.target.setAttribute('data-drawn', '1');
        draw(en.target);
      });
    }, { rootMargin: '200px 0px' });
    Array.prototype.forEach.call(list, function (b) { io.observe(b); });
  }

  // 消息是流式追加的，靠观察 DOM 新增节点触发扫描，比在每个渲染点埋钩子稳。
  var pending = 0;
  function schedule() {
    if (pending) return;
    pending = requestAnimationFrame(function () { pending = 0; scan(document); });
  }
  if (typeof MutationObserver !== 'function') return;  // 无 DOM 环境（如测试求值）直接退出
  var mo = new MutationObserver(function (list) {
    for (var i = 0; i < list.length; i++) {
      if (list[i].addedNodes && list[i].addedNodes.length) { schedule(); return; }
    }
  });
  function start() {
    mo.observe(document.body, { childList: true, subtree: true });
    scan(document);
  }
  if (document.readyState !== 'loading') start();
  else document.addEventListener('DOMContentLoaded', start);
})();
