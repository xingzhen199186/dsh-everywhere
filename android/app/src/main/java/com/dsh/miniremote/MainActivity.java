package com.dsh.miniremote;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Log;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.TextView;
import android.widget.Toast;

import androidx.core.content.FileProvider;
import androidx.webkit.ProxyConfig;
import androidx.webkit.ProxyController;
import androidx.webkit.WebViewFeature;

import java.io.File;
import java.io.IOException;
import java.security.GeneralSecurityException;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** 手机页 WebView 壳：恢复配对凭据、探测地址、按地址写设备 Cookie。 */
public final class MainActivity extends Activity {
    /** 点「后台连接被挂起」那条通知进来时带上：强制再弹一次引导。 */
    static final String EXTRA_BACKGROUND_HINT = "backgroundHint";

    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private PairingStore.Credentials credentials;
    /** 多台电脑的账本；`credentials` 永远是"当前那台"，两者同步由 applyActive() 负责。 */
    private Vault vault;
    private AddressPool addressPool;
    private WebView webView;
    private String loadedBase;
    /**
     * 加密通道（2026-12-12）：根密钥只在这一层用，页面拿不到。
     * 桥只把业务结果递给页面；换页面时 cancelAll，销毁时 close。
     */
    private E2eeClient e2eeClient;
    private E2eeBridge e2eeBridge;
    private boolean probing;
    /** 探测失败后的自动重试计数（2026-11-29）：一次探不成就整屏报错，假报警太多。 */
    private int probeRetries;
    /** 自动重试两轮、每轮隔两秒：一次探不成就整屏报错，真机上的假报警太多。 */
    private static final int PROBE_RETRY_LIMIT = 2;
    private static final long PROBE_RETRY_DELAY_MS = 2000L;
    private boolean destroyed;
    private int loadGeneration;
    /** 系统分享进来的内容，等地址就绪后发出去（2026-11-06）。 */
    private ShareSender.Payload pendingShare;
    /** 页面加载完了没有：分享要等页面能接收才注入。 */
    private boolean pageReady;
    private String pendingShareJson;
    /** 网页里 <input type="file"> 的回调与相机输出位置（2026-11-06）。 */
    private ValueCallback<Uri[]> fileCallback;
    private Uri cameraOutput;
    /** 前台轮询待审批：把锁屏推送唤起后的通知画出来。 */
    private PendingPoller poller;
    /** 内置 Tailscale：WebView 的代理是否已经切到本地内核。 */
    private boolean tailProxyOn;
    /** 界面现在是不是在前台（用于判断用户是否在看这一页）。 */
    private boolean isResumed;
    /** 内置内核正在启动：这期间别让探测把线路换掉。 */
    private volatile boolean tailNetStarting;
    /** 这一轮里内置线路确实起不来，允许退回别的线路（下次启动再试）。 */
    private volatile boolean tailNetGivenUp;
    /** 离开内置线路后，多久没人用它就把内核停掉（省电）。 */
    private static final long TAILNET_IDLE_STOP_MS = 5 * 60 * 1000L;
    /** 等代理生效后再执行的动作（换地址/加载页面）。 */
    private Runnable pendingAfterProxy;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // 先把语言读进来（2026-12-05）：注入脚本里的文案靠 AppLocale 的缓存判断中英，
        // 缓存没预热时一律按中文拼，于是页面已经切英文、那几行还是中文。
        AppLocale.isEn(this);
        applyWakeIntent(getIntent());
        PairingStore store = new PairingStore(this);
        try {
            try {
                vault = store.loadVault();
            } catch (java.io.IOException | RuntimeException e) {
                // 迁移失败不挡人：账本留空，下面仍按旧读法把当前电脑拿出来用。
                vault = null;
            }
            credentials = store.load();
        } catch (GeneralSecurityException | IOException e) {
            showFatalMessage(UiText.t("本机配对凭据读取失败。请重新打开应用；若仍失败，请重新配对。"));
            return;
        }
        if (credentials == null) {
            startActivity(new Intent(this, PairActivity.class));
            finish();
            return;
        }

        addressPool = new AddressPool(credentials.addresses);
        // 一起床就开始扫"无线调试口"（2026-11-15，自连 ADB 的第一层）。
        // 它只读 mDNS 广播，不连接、不改设置；没开无线调试时什么也扫不到。
        AdbDiscover.start(this);
        webView = new WebView(this);
        setContentView(webView);
        // 调试版才开远程调试（chrome://inspect / adb forward），发布版不留这个口子。
        // 2026-11-06 加：页面连不上推送流时要能在电脑上看到 WebView 的控制台与网络。
        boolean debuggable = (getApplicationInfo().flags
                & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        if (debuggable) {
            WebView.setWebContentsDebuggingEnabled(true);
        }
        webView.getSettings().setJavaScriptEnabled(true);
        webView.getSettings().setDomStorageEnabled(true);
        // 设置页「连接」那一块的数据源：线路清单、切换、增删（2026-11-07）。
        webView.addJavascriptInterface(new ConnectionBridge(), "MiniConn");
        webView.addJavascriptInterface(new UiPrefsBridge(), "DshMiniUi");
        webView.addJavascriptInterface(new AppUpdateBridge(), "MiniUpdate");
        webView.addJavascriptInterface(new NotifyBridge(), "MiniNotify");
        webView.addJavascriptInterface(new ProbeBridge(), "MiniProbe");
        webView.addJavascriptInterface(new BridgeBridge(), "MiniBridge");
        voiceRecorder = new VoiceRecorder();
        webView.addJavascriptInterface(new AudioBridge(), "MiniAudio");
        // 加密通道（2026-12-12）：页面通过 MiniE2ee 发业务请求，密钥留在 Java 这边。
        // 桥要是建不起来，页面会看到 __miniE2eeMode=off 并继续走原来的明文路——
        // 强制加密的那一天再把它改成"没桥就不发请求"。
        e2eeClient = new E2eeClient(this::e2eeConfig, this::runOnUiThread);
        e2eeBridge = new E2eeBridge(e2eeClient, webView);
        webView.addJavascriptInterface(e2eeBridge, "MiniE2ee");
        hookBridgeCallback();
        webView.setWebViewClient(new PairedHostClient());
        webView.setWebChromeClient(new FileChooserClient());
        // Android 13 起通知要运行时授权；不申请的话，锁屏提醒和「批准/拒绝」按钮
        // 会被系统静默丢掉，前台服务等于白跑（2026-11-06 补）。
        if (android.os.Build.VERSION.SDK_INT >= 33
                && checkSelfPermission("android.permission.POST_NOTIFICATIONS")
                != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] { "android.permission.POST_NOTIFICATIONS" }, 1);
        }
        android.content.IntentFilter screenFilter =
                new android.content.IntentFilter();
        screenFilter.addAction(Intent.ACTION_SCREEN_ON);
        screenFilter.addAction(Intent.ACTION_SCREEN_OFF);
        registerReceiver(screenReceiver, screenFilter);

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(webView, false);
        // 上次选中的是 tailnet 地址、并且存了授权密钥：先把内置内核拉起来，
        // 代理就绪后再去探测，否则探测会走公网直接失败（2026-11-08）。
        final String preferredUrl = Connections.preferred(this);
        if (preferredUrl != null && Net.isTailnetAddress(preferredUrl) && TailNet.hasSession(this)) {
            // 不走自动探测：用户选的就是这条，直接用它。
            ensureTailNetThen(new Runnable() {
                @Override
                public void run() {
                    selectAddress(preferredUrl);
                }
            });
        } else {
            probeAddresses();
        }
        if (getIntent().getBooleanExtra(EXTRA_BACKGROUND_HINT, false)) {
            getIntent().removeExtra(EXTRA_BACKGROUND_HINT);
            explainBackground(true);
        } else {
            explainBackground(false);
        }
        // 系统分享进来的内容：等地址探测完（selectAddress）再发，这里先收下。
        pendingShare = ShareSender.parse(getIntent());
        if (pendingShare != null) {
            deliverPendingShare();
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        applyWakeIntent(intent);
        if (intent != null && intent.getBooleanExtra(EXTRA_BACKGROUND_HINT, false)) {
            intent.removeExtra(EXTRA_BACKGROUND_HINT);
            explainBackground(true);
        }
        ShareSender.Payload shared = ShareSender.parse(intent);
        if (shared != null) {
            pendingShare = shared;
            deliverPendingShare();
        }
    }

    /** 分享内容要等拿到地址、写好 Cookie 之后再发；早到的就等 selectAddress 来叫。 */
    private void deliverPendingShare() {
        final ShareSender.Payload payload = pendingShare;
        if (payload == null || loadedBase == null || credentials == null) {
            return;
        }
        pendingShare = null;
        final String base = loadedBase;
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    org.json.JSONObject result = ShareSender.upload(MainActivity.this, base,
                            credentials.deviceCredential(), payload);
                    injectShare(result.toString());
                } catch (Exception err) {
                    ShareSender.toast(MainActivity.this, UiText.t("分享失败：") + err.getMessage());
                }
            }
        }, "mini-share").start();
    }


    /** 连接清单的固定槽位，顺序就是显示顺序。 */
    private static final String[] SLOT_KINDS = {
            "lan", "tailscale", "tailscale-https", "public-relay",
            "public", "b-relay", "self-relay", "multi-relay",
    };

    /** 从 LineConfigActivity 回来：刷新清单；如果改的是当前在用的地址，重新探测加载。 */
    private static final int REQUEST_LINE_CONFIG = 0x4d56;
    /** 让用户选一个工作文件夹（系统原生选择器，商店认可的方式）。 */
    private static final int REQUEST_WORK_TREE = 0x4d57;
    /** 语音输入（DeepSeek ASR）运行时录音权限请求码。 */
    private static final int REQUEST_RECORD_AUDIO = 0x4d58;
    private VoiceRecorder voiceRecorder;
    private String pendingVoiceOpId;

    /**
     * 设置页里的「连接」区块，只有 App 里才有（2026-11-07）。
     *
     * 默认收起；展开后是一张线路清单：当前那条标「使用中」，其它可以一键切换，
     * 底下能手动加地址、也能删。数据全部来自外壳（window.MiniConn），
     * 页面自己的设置项一个都没碰。
     *
     * 整行可点进入配置页；行内按钮（切换/删除）不冒泡。
     */
    /**
     * 「连接」这一块的英文替换表（2026-12-01）。
     *
     * 为什么不搬进 strings.xml：这些字是**拼在一段注入脚本里**的，一条条搬要改十几处
     * 调用点，还容易把引号弄坏。改成"注入前整段替换"——英文时把中文原句换掉，
     * 中文时一个字不动，风险最小，也好回退。
     */
    private static final String[][] CONN_EN = {
        {UiText.t("连接"), "Connection"},
        {UiText.t("展开"), "Expand"},
        {UiText.t("收起"), "Collapse"},
        {UiText.t("条已配置"), " configured"},
        {UiText.t("· 使用中"), " · in use"},
        {UiText.t("正在用"), "In use"},
        {UiText.t("切换到这条"), "Switch to this one"},
        {UiText.t("未配置 · 点进来填地址或扫码"), "Not set up · tap to enter an address or scan"},
        {UiText.t("配置"), "Set up"},
        {UiText.t("连不上？到电脑端把这条关一次、再打开试试。"),
         "Cannot connect? Turn this line off and on again on the computer."},
        {UiText.t("它坏了"), "It is not responding"},
        {UiText.t("内置 Tailscale 没在跑"), "Built-in Tailscale is not running"},
        {UiText.t("账号地址都配好"), "Account and address are ready"},
        {UiText.t("启动激活内置 Tailscale"), "Start and activate built-in Tailscale"},
        {UiText.t("使用中"), "In use"},
        {UiText.t("还没检查过"), "Not checked yet"},
        {UiText.t("检查中…"), "Checking…"},
        {UiText.t("这次没连上"), "Unreachable this time"},
        {UiText.t("上次连通："), "Last connected: "},
        {UiText.t("刚刚"), "just now"},
        {UiText.t(" 分钟前"), " min ago"},
        {UiText.t(" 小时前"), " hr ago"},
        {UiText.t(" 天前"), " days ago"},
    };

    /** 英文时把注入脚本里的中文原句换掉；中文时原样返回。 */
    private String localizeConnScript(String script) {
        if (!AppLocale.isEn(MainActivity.this)) {
            return script;
        }
        String out = script;
        for (String[] pair : CONN_EN) {
            out = out.replace(pair[0], pair[1]);
        }
        return out;
    }

    private static final String CONN_SECTION_JS = """
            (function(){
              if (window.__miniConnUi) return;
              var bridge = window.MiniConn;
              if (!bridge) return;
              var host = document.querySelector('#settings .sheet-body');
              if (!host) return;
              window.__miniConnUi = 1;

              var block = document.createElement('div');
              block.id = 'miniConnBlock';
              block.innerHTML =
                '<div class="row"><div>'
                + '<div class="label">连接</div>'
                + '<div class="hint" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">'
                + '<span id="miniConnStatus"></span><span id="miniConnSep" hidden>·</span><span id="miniConnSummary"></span>'
                + '</div></div>'
                + '<div id="miniConnActions" style="display:flex;gap:8px;flex:0 0 auto"></div>'
                + '</div>'
                + '<div id="miniConnBody" hidden></div>';
              host.insertBefore(block, host.firstChild);

              var body = block.querySelector('#miniConnBody');
              var summary = block.querySelector('#miniConnSummary');
              var statusSlot = block.querySelector('#miniConnStatus');
              // 「条已配置」由 Java 侧按当前语言替换占位符（这段是注入脚本，页面词表管不到）
              var SUFCN = '__SUFCN__';
              var actions = block.querySelector('#miniConnActions');

              // 箭头式展开（2026-12-06 用户要求）：和下面「手机操控」同一套手势——
              // 同一支箭头，展开时转 90°，不再是一个带边框的「展开」方块。
              var toggle = document.createElement('button');
              toggle.className = 'mini-ico';
              toggle.type = 'button';
              toggle.setAttribute('aria-expanded', 'false');
              toggle.style.transition = 'transform .15s';
              toggle.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none"'
                + ' stroke="currentColor" stroke-width="2.2" stroke-linecap="round"'
                + ' stroke-linejoin="round"><path d="M9 5l7 7-7 7"/></svg>';

              // 页面本来那条「连接」（状态 + 重连）搬进来，旧行藏掉：设置里只留一处。
              var reconnect = document.getElementById('btnReconnect');
              var connHint = document.getElementById('connHint');
              var oldRow = reconnect ? reconnect.closest('.row') : null;
              // 页面自己那条「连接状态」搬进来。搬不到就把这一格整个收掉——
              // 留一个「—」等于告诉用户"这里本来有状态"，比不显示更糟（2026-12-06 用户发现）。
              // 页面那条状态有时还没渲染出来（设置页是异步画的）：等它一会儿，
              // 两秒内还不出现就把这一格收掉，绝不留一个「—」（2026-12-06 用户发现）。
              // 不搬页面那个节点：它是页面自己管的，一搬走它重画时就报错、连节点都没了
              // （2026-12-06 真机）。改成**照抄它的字**——它变一次，这边跟一次。
              (function adoptHint(tries){
                var hint = document.getElementById('connHint');
                if (hint && statusSlot) {
                  statusSlot.textContent = hint.textContent;
                  var sep = block.querySelector('#miniConnSep');
                  if (sep) sep.hidden = false;
                  if (typeof MutationObserver === 'function') {
                    new MutationObserver(function(){
                      statusSlot.textContent = hint.textContent;
                    }).observe(hint, { childList: true, characterData: true, subtree: true });
                  }
                  return;
                }
                if (tries > 0) {
                  setTimeout(function(){ adoptHint(tries - 1); }, 100);
                } else if (statusSlot && statusSlot.parentNode) {
                  statusSlot.parentNode.removeChild(statusSlot);
                }
              })(20);
              if (reconnect) actions.appendChild(reconnect);
              actions.appendChild(toggle);
              if (oldRow) oldRow.hidden = true;

              toggle.addEventListener('click', function(){
                var open = !body.hidden;
                body.hidden = open;
                toggle.setAttribute('aria-expanded', open ? 'false' : 'true');
                toggle.style.transform = open ? '' : 'rotate(90deg)';
              });

              function esc(v){
                return String(v == null ? '' : v).replace(/[&<>"]/g, function(c){
                  return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];
                });
              }
              var ICON_SWITCH = '<svg viewBox="0 0 24 24"><path d="M4 12h13"/><path d="M12 6l6 6-6 6"/></svg>';
              var ICON_DELETE = '<svg viewBox="0 0 24 24"><path d="M4 7h16"/><path d="M9 7V5h6v2"/><path d="M7 7l1 12h8l1-12"/></svg>';
              var ICON_CHECK = '<svg viewBox="0 0 24 24"><path d="M5 13l4 4L19 7"/></svg>';
              // 只有真实探测结果才把灯变绿/红；重画面板时保留，不让旧时间戳冒充故障。
              var probeStates = Object.create(null);
              var probeMeta = Object.create(null);
              var PROBE_TTL = 60000;

              function row(label, hint, buttons, url, current, kind){
                return '<div class="row" data-url="' + esc(url) + '" data-kind="' + esc(kind) + '" data-current="' + (current ? '1' : '') + '" style="cursor:pointer">'
                  + '<div style="display:flex;gap:10px;align-items:flex-start;min-width:0">'
                  + '<span class="mini-dot' + (current ? ' ok' : '') + '"></span>'
                  + '<div style="min-width:0">'
                  + '<div class="label">' + esc(label) + '</div>'
                  + '<div class="hint">' + hint + '</div></div></div>'
                  + '<div class="mini-acts">' + buttons + '</div></div>';
              }

              function shortUrl(url){
                var text = String(url || '').replace(/^https?:\\/\\//, '');
                if (text.length > 46) text = text.slice(0, 45) + '…';
                return text;
              }
              function addressDot(url, selected){
                var state = probeStates[url];
                if (state) return state.checking ? '' : (state.reachable ? ' ok' : ' down');
                // 非当前线路没有新探测结果就是未知（灰），不能用 lastOkAt 的旧推断它坏了。
                return selected ? ' ok' : '';
              }
              function lastOkText(lastOkAt, selected, state){
                if (state && state.checking) return '检查中…';
                if (selected && !state) return '使用中';
                var stamp = state && state.reachable ? state.at : (Number(lastOkAt) || 0);
                if (!stamp) return state && !state.reachable ? '这次没连上' : '还没检查过';
                var elapsed = Math.max(0, Date.now() - stamp);
                if (elapsed < 60000) return '上次连通：刚刚';
                if (elapsed < 3600000) return '上次连通：' + Math.floor(elapsed / 60000) + ' 分钟前';
                if (elapsed < 86400000) return '上次连通：' + Math.floor(elapsed / 3600000) + ' 小时前';
                return '上次连通：' + Math.floor(elapsed / 86400000) + ' 天前';
              }
              function probeMachine(machineId){
                var now = Date.now();
                if (probeMeta[machineId] && now - probeMeta[machineId] < PROBE_TTL) return;
                probeMeta[machineId] = now;
                Array.prototype.forEach.call(body.querySelectorAll('[data-pick-address]'), function(row){
                  if (row.getAttribute('data-pick-machine') !== machineId) return;
                  var url = row.getAttribute('data-url');
                  if (!url) return;
                  probeStates[url] = { checking: true, at: now };
                  var dot = row.querySelector('.mini-dot');
                  if (dot) dot.classList.remove('ok', 'down');
                  var note = row.querySelector('.mini-last-ok');
                  if (note) note.textContent = ' · 检查中…';
                  updateRetryHint(row, true);
                  updateTailnetHint(row, true);
                });
                bridge.probeFor(machineId);
              }
              function probeVisibleMachines(){
                Array.prototype.forEach.call(body.querySelectorAll('[data-expand]'), function(btn){
                  var machineId = btn.getAttribute('data-expand');
                  var box = document.getElementById('miniMach-' + machineId);
                  if (box && !box.hidden) probeMachine(machineId);
                });
              }
              var ICON_DOWN = '<svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>';
              var ICON_PLUS = '<svg viewBox="0 0 24 24"><path d="M12 5v14"/><path d="M5 12h14"/></svg>';
              // 这台电脑认得、但还没配的线路 + 一条「手动加」的入口（2026-12-12）。
              //
              // 多台电脑那一版把这块收成了「地址列表 + 扫码添加电脑」，于是每条线路
              // 自己的入口没了：想加一条 Tailscale、或者给某条路单独扫码，找不到地方。
              // 这里把入口按线路还原回来，而且**认准是哪一台电脑**——凭据、保存都不串台。
              function slotsHtml(it){
                var slots = it.slots || [];
                var html = slots.map(function(s){
                  return '<div class="row" data-add-line="' + esc(it.id) + '" data-line-kind="' + esc(s.kind) + '" style="cursor:pointer">'
                    + '<div style="display:flex;gap:10px;align-items:flex-start;min-width:0">'
                    + '<span class="mini-dot"></span>'
                    + '<div style="min-width:0"><div class="label">' + esc(s.label) + '</div>'
                    + '<div class="hint">未配置 · 点进来填地址或扫码</div></div></div>'
                    + '<div class="mini-acts"><button class="mini-ico" type="button" title="__T_ADD_LINE__">' + ICON_PLUS + '</button></div></div>';
                }).join('');
                html += '<div class="row" data-add-line="' + esc(it.id) + '" style="cursor:pointer"><div>'
                  + '<div class="label">＋ 添加线路</div>'
                  + '<div class="hint">手动填地址，或者扫电脑上的二维码。加进来的线路不影响别的电脑。</div></div></div>';
                return html;
              }

              // 多台电脑（2026-12-09）：以"电脑"为单位，当前这台置顶，其余按上次使用排。
              // 加密状态（2026-12-12）：只显示，不改任何行为。
              //
              // 页面走不走加密，是页面加载时由改道层定的；这里读同一个 status()，
              // 只是把"此刻这台电脑是加密还是明文"如实写在摘要后面。没有桥（比如
              // 老系统）就什么都不显示，不写"未加密"去吓人。
              function e2eeStatus(){
                try {
                  if (!window.MiniE2ee || typeof window.MiniE2ee.status !== 'function') return null;
                  return JSON.parse(window.MiniE2ee.status());
                } catch (e) { return null; }
              }
              function lockMode(){
                var st = e2eeStatus();
                return st && st.mode ? st.mode : '';
              }
              function lockLabel(){
                var mode = lockMode();
                if (mode === 'encrypted') return ' · 已加密';
                if (mode === 'legacy') return ' · 未加密';
                return '';
              }

              function render(){
                var data = {};
                try { data = JSON.parse(bridge.computers() || '{}'); } catch (e) { data = {}; }
                var items = data.items || [];
                var html = '';
                items.forEach(function(it){
                  var cur = it.current === true;
                  var sub = it.url
                    ? (it.label ? it.label + ' · ' : '') + shortUrl(it.url)
                    : '还没保存地址';
                  var acts = cur
                    ? '<button class="mini-ico" type="button" disabled title="__T_IN_USE__">' + ICON_CHECK + '</button>'
                    : '<button class="mini-ico" type="button" data-use-machine="' + esc(it.id) + '" title="__T_USE_MACHINE__">' + ICON_SWITCH + '</button>';
                  // 改名与删除跟电脑这一行走：它们属于这台电脑，不该沉到地址列表最底下。
                  html += '<div class="row" data-machine="' + esc(it.id) + '" data-url="' + esc(it.url || '') + '">'
                    + '<div style="display:flex;gap:10px;align-items:flex-start;min-width:0">'
                    + '<span class="mini-dot' + (cur ? ' ok' : '') + '"></span>'
                    + '<div style="min-width:0"><div class="label"><span class="mini-name" data-rename="' + esc(it.id) + '"'
                    + ' data-name="' + esc(it.name || '') + '" title="__T_RENAME__">'
                    + esc(it.name || '电脑') + '</span>' + (cur ? ' · 当前' : '') + '</div>'
                    + '<div class="hint">' + esc(sub) + '</div></div></div>'
                    + '<div class="mini-acts">' + acts
                    + '<button class="mini-ico" type="button" data-remove-machine="' + esc(it.id) + '" title="__T_REMOVE__">' + ICON_DELETE + '</button>'
                    + '<button class="mini-ico" type="button" data-expand="' + esc(it.id) + '" title="__T_EXPAND__">' + ICON_DOWN + '</button>'
                    + '</div></div>'
                    + '<div id="miniMach-' + esc(it.id) + '" hidden style="padding:2px 0 6px 14px">'
                    + (it.addresses || []).map(function(a){
                        return '<div class="row" data-pick-machine="' + esc(it.id) + '" data-pick-address="' + esc(a.id) + '" data-url="' + esc(a.url) + '" data-current="' + (a.selected ? '1' : '') + '" data-last-ok="' + esc(a.lastOkAt || 0) + '" style="cursor:pointer">'
                          + '<div style="display:flex;gap:10px;align-items:flex-start;min-width:0">'
                          + '<span class="mini-dot' + addressDot(a.url, a.selected) + '"></span>'
                          + '<div style="min-width:0"><div class="label">' + esc(a.label) + '</div>'
                          + '<div class="hint">' + esc(a.url) + '<span class="mini-last-ok"> · ' + esc(lastOkText(a.lastOkAt, a.selected, probeStates[a.url])) + '</span></div></div></div>'
                          + '<div class="mini-acts">' + (a.selected ? ICON_CHECK : '') + '</div></div>';
                      }).join('')
                    + ((it.more || []).length
                        ? ('<div class="row" data-more-toggle="' + esc(it.id) + '" style="cursor:pointer"><div>'
                          + '<div class="label">更多地址（' + (it.more || []).length + '）</div>'
                          + '<div class="hint">30 天没连上过的，收在这里</div></div></div>'
                          + '<div id="miniMore-' + esc(it.id) + '" hidden>'
                          + (it.more || []).map(function(a){
                              return '<div class="row" data-pick-machine="' + esc(it.id) + '" data-pick-address="' + esc(a.id) + '" data-url="' + esc(a.url) + '" style="cursor:pointer">'
                                + '<div style="min-width:0"><div class="label">' + esc(a.label) + '</div>'
                                + '<div class="hint">' + esc(a.url) + '</div></div></div>';
                            }).join('')
                          + '</div>')
                        : '')
                    + slotsHtml(it)
                    + '</div>';
                });
                html += '<div class="row" id="miniAddComputer" style="cursor:pointer"><div>'
                  + '<div class="label">＋ 扫码添加电脑</div>'
                  + '<div class="hint">添加新电脑不会覆盖已有电脑。</div></div></div>';
                if (lockMode() === 'legacy') {
                  // 老配对：说清"现在能正常用，只是没加密"，并给一条升级路径。
                  html += '<div class="row"><div>'
                    + '<div class="label">这台电脑还没启用加密</div>'
                    + '<div class="hint">想启用：在电脑上打开配对二维码，用 App 重新扫一次即可。'
                    + '旧配对照常能用，只是手机和电脑之间的流量没加密。</div></div></div>';
                }
                body.innerHTML = html;
                summary.textContent = items.length + ' 台' + lockLabel();

                Array.prototype.forEach.call(body.querySelectorAll('[data-use-machine]'), function(btn){
                  btn.addEventListener('click', function(ev){
                    ev.stopPropagation();
                    btn.disabled = true;
                    bridge.useMachine(btn.getAttribute('data-use-machine'));
                  });
                });
                Array.prototype.forEach.call(body.querySelectorAll('[data-expand]'), function(btn){
                  btn.addEventListener('click', function(ev){
                    ev.stopPropagation();
                    var box = document.getElementById('miniMach-' + btn.getAttribute('data-expand'));
                    if (!box) return;
                    box.hidden = !box.hidden;
                    btn.style.transform = box.hidden ? '' : 'rotate(180deg)';
                    if (!box.hidden) probeMachine(btn.getAttribute('data-expand'));
                  });
                });
                Array.prototype.forEach.call(body.querySelectorAll('[data-more-toggle]'), function(rowEl){
                  rowEl.addEventListener('click', function(ev){
                    ev.stopPropagation();
                    var box = document.getElementById('miniMore-' + rowEl.getAttribute('data-more-toggle'));
                    if (box) box.hidden = !box.hidden;
                  });
                });
                Array.prototype.forEach.call(body.querySelectorAll('[data-pick-address]'), function(rowEl){
                  rowEl.addEventListener('click', function(){
                    bridge.pick(rowEl.getAttribute('data-pick-machine'), rowEl.getAttribute('data-pick-address'));
                  });
                });
                Array.prototype.forEach.call(body.querySelectorAll('[data-add-line]'), function(rowEl){
                  rowEl.addEventListener('click', function(){
                    // 行和行内那个「＋」是同一件事：点按钮冒泡上来，也只走这一次。
                    bridge.configFor(rowEl.getAttribute('data-add-line'), '', false,
                            rowEl.getAttribute('data-line-kind') || '');
                  });
                });
                Array.prototype.forEach.call(body.querySelectorAll('.mini-name[data-rename]'), function(nameEl){
                  nameEl.addEventListener('click', function(ev){
                    ev.stopPropagation();
                    bridge.askRename(nameEl.getAttribute('data-rename'), nameEl.getAttribute('data-name') || '');
                  });
                });
                Array.prototype.forEach.call(body.querySelectorAll('[data-remove-machine]'), function(btn){
                  btn.addEventListener('click', function(ev){
                    ev.stopPropagation();
                    bridge.askRemove(btn.getAttribute('data-remove-machine'));
                  });
                });
                var addRow = document.getElementById('miniAddComputer');
                if (addRow) addRow.addEventListener('click', function(){ bridge.add(); });
                window.__miniConnRefresh = render;
              }

              // Cloudflare 那两条固定地址：连不上时最常见的原因是隧道进程还在、
              // 但连接已经死了，关一次再打开就能救回来（2026-11-07 用户要求提醒）。
              var FIXED_RELAYS = { 'public-relay': 1, 'b-relay': 1 };

              window.miniConnStatus = function(url, reachable){
                if (!url) return;
                probeStates[url] = { reachable: reachable === true, at: Date.now() };
                var rows = body.querySelectorAll('.row[data-url]');
                for (var i = 0; i < rows.length; i++) {
                  if (rows[i].getAttribute('data-url') !== url) continue;
                  var row = rows[i];
                  var dot = row.querySelector('.mini-dot');
                  if (!dot) continue;
                  dot.classList.remove('ok', 'down');
                  dot.classList.add(reachable ? 'ok' : 'down');
                  updateRetryHint(row, reachable);
                  updateTailnetHint(row, reachable);
                  var lastOk = row.querySelector('.mini-last-ok');
                  if (lastOk) {
                    lastOk.textContent = ' · ' + lastOkText(row.getAttribute('data-last-ok'),
                      row.getAttribute('data-current') === '1', probeStates[url]);
                  }
                }
              };

              function updateRetryHint(row, reachable){
                var existing = row.querySelector('.mini-retry-hint');
                var fixed = FIXED_RELAYS[row.getAttribute('data-kind')];
                if (reachable || !fixed) {
                  if (existing) existing.remove();
                  return;
                }
                if (existing) return;
                var hint = row.querySelector('.hint');
                if (!hint) return;
                var tip = document.createElement('span');
                tip.className = 'mini-retry-hint';
                tip.textContent = '连不上？到电脑端把这条关一次、再打开试试。';
                hint.appendChild(tip);
              }

              // 内置 Tailscale 的状态，render 时从桥里取一次。

              /**
               * Tailscale 那两条线是红的、而账号其实早就配好了 —— 这种情况下能不能连上
               * 只取决于内置 Tailscale 有没有启动。用户看到的只是"它坏了"，所以在这里
               * 明说一句该做什么（2026-11-09 用户要求）。
               */
              function updateTailnetHint(row, reachable){
                var existing = row.querySelector('.mini-tailnet-hint');
                var kind = row.getAttribute('data-kind');
                var isTail = kind === 'tailscale' || kind === 'tailscale-https';
                // 条件就是用户说的那两句：**这条线是红的**，而且**地址已经填好**。
                // 之前我还额外要求"内置 Tailscale 没在跑"，结果真机上红着却不出提示——
                // 那个条件是我自己加的、也没有证据支撑，去掉。没填地址的行本来就会显示
                // 「未配置」，所以"账号地址都配好"这半句已经被它覆盖了。
                var configured = !!row.getAttribute('data-url');
                if (!(isTail && !reachable && configured)) {
                  if (existing) existing.remove();
                  return;
                }
                if (existing) return;
                var hint = row.querySelector('.hint');
                if (!hint) return;
                var tip = document.createElement('span');
                tip.className = 'mini-tailnet-hint';
                tip.textContent = '启动激活内置 Tailscale';
                hint.appendChild(tip);
              }

              var settingsButton = document.getElementById('btnSettings');
              if (settingsButton) {
                settingsButton.addEventListener('click', function(){
                  setTimeout(function(){
                    var sheet = document.getElementById('settings');
                    if (sheet && sheet.classList.contains('open')) probeVisibleMachines();
                  }, 0);
                });
              }
              window.miniConnRerender = render;
              render();
            })();
            """;

    /**
     * 状态栏/导航栏跟页面底色对齐（2026-11-06）。
     *
     * 壳默认给的是系统主题色，和页面的浅蓝底摆在一起能看出一条分界。这里问一下页面
     * 的 body 底色，把两条系统栏染成同一个颜色，界面就连成一整片了。
     */
    private void matchSystemBars() {
        if (webView == null) {
            return;
        }
        webView.evaluateJavascript(
                "(function(){try{return getComputedStyle(document.body).backgroundColor||''}catch(e){return ''}})()",
                new ValueCallback<String>() {
                    @Override
                    public void onReceiveValue(String value) {
                        int color = parseCssColor(value);
                        if (color == 0) {
                            // 页面 body 常常是透明的（底色画在 html 或别处），这时候退回
                            // 一个浅色，别把状态栏染成黑的。
                            color = 0xFFF4F7FB;
                        }
                        getWindow().setStatusBarColor(color);
                        getWindow().setNavigationBarColor(color);
                        // 浅底配深色图标，否则时间/电量会看不见。
                        View decor = getWindow().getDecorView();
                        decor.setSystemUiVisibility(decor.getSystemUiVisibility()
                                | View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR);
                    }
                });
    }

    /** 把页面里的 rgb(...) / #rrggbb 解析成颜色；认不出来返回 0。 */
    private static int parseCssColor(String raw) {
        if (raw == null) {
            return 0;
        }
        String value = raw.replace("\"", "").trim();
        try {
            if (value.startsWith("#") && (value.length() == 7 || value.length() == 4)) {
                if (value.length() == 4) {
                    StringBuilder long_form = new StringBuilder("#");
                    for (int i = 1; i < 4; i += 1) {
                        long_form.append(value.charAt(i)).append(value.charAt(i));
                    }
                    value = long_form.toString();
                }
                return 0xFF000000 | Integer.parseInt(value.substring(1), 16);
            }
            if (value.startsWith("rgb")) {
                String inside = value.substring(value.indexOf('(') + 1, value.indexOf(')'));
                String[] parts = inside.split(",");
                int r = Integer.parseInt(parts[0].trim());
                int g = Integer.parseInt(parts[1].trim());
                int b = Integer.parseInt(parts[2].trim());
                if (parts.length >= 4) {
                    // 全透明的底色不能拿来染系统栏，否则就是一片黑。
                    double alpha = Double.parseDouble(parts[3].trim());
                    if (alpha <= 0.01) {
                        return 0;
                    }
                }
                return 0xFF000000 | (r << 16) | (g << 8) | b;
            }
        } catch (Exception ignored) {
            // 页面给了个怪颜色就当没拿到，保持系统默认。
        }
        return 0;
    }

    /**
     * 只给安卓壳用的样式补丁（2026-11-06）。
     *
     * 页面本来是按浏览器/桌面端设计的，套进手机壳后底部输入框贴着屏幕下沿、太挤。
     * 这里在页面加载完后注入一小段 CSS——只活在这个 WebView 里，网页端完全不受影响。
     */
    private void injectAppOnlyStyle() {
        if (webView == null) {
            return;
        }
        String css = "footer{"
                // 底栏本身只负责留白；真正的「框」是下面那个包裹层。
                + "padding:10px 14px calc(env(safe-area-inset-bottom,0px) + 26px) !important;"
                + "display:block !important;"
                + "}"
                // 输入框 + 工具栏同属一个圆角框：图标在里、框只有一层边。
                + "#miniConnBlock .btn{white-space:nowrap !important;}"
                // 状态圆点：灰=没探到/不知道，绿=通，红=不通。
                + "#miniConnBlock .mini-name{border-bottom:1px dashed rgba(0,0,0,.28);"
                + "padding-bottom:1px;cursor:pointer}"
                + "#miniConnBlock .mini-dot{"
                + "width:9px !important;height:9px !important;border-radius:50% !important;"
                + "background:#c6d4e6 !important;margin-top:8px !important;flex:0 0 auto !important;"
                + "}"
                + "#miniConnBlock .mini-dot.ok{background:#2fbf71 !important;"
                + "box-shadow:0 0 0 3px rgba(47,191,113,.16) !important;}"
                // 「启动激活内置 Tailscale」：不是故障说明，是下一步该做什么，所以用强调色。
                + "#miniConnBlock .mini-tailnet-hint{display:block !important;margin-top:4px !important;"
                + "color:#c2410c !important;font-weight:600 !important;}"
                + "#miniConnBlock .mini-dot.down{background:#e05b57 !important;}"
                // 右侧图标按钮
                + "#miniConnBlock .mini-acts{"
                + "display:flex !important;gap:4px !important;flex:0 0 auto !important;align-items:center !important;"
                + "}"
                + "#miniConnBlock .mini-ico{"
                + "width:34px !important;height:34px !important;padding:0 !important;border:none !important;"
                + "border-radius:10px !important;background:transparent !important;color:var(--muted) !important;"
                + "display:flex !important;align-items:center !important;justify-content:center !important;"
                + "}"
                + "#miniConnBlock .mini-ico.danger{color:#c0453f !important;}"
                + "#miniConnBlock .mini-ico:disabled{opacity:.45 !important;}"
                + "#miniConnBlock .mini-retry-hint{"
                + "display:block !important;margin-top:6px !important;"
                + "font-size:12px !important;line-height:1.5 !important;color:#c0453f !important;"
                + "}"
                + "#miniConnBlock .mini-ico svg{"
                + "width:18px !important;height:18px !important;stroke:currentColor !important;"
                + "fill:none !important;stroke-width:1.8 !important;"
                + "stroke-linecap:round !important;stroke-linejoin:round !important;"
                + "}"
                + "#miniConnBlock .hint{overflow-wrap:anywhere !important;}"
                /* 设置页右上那个「关闭」按钮在 App 里去掉（2026-11-10 用户要求）：
                 * 手机上用手指从边缘往右一滑就能关，按钮是多余的。
                 * **只在这里隐藏**，网页版照旧留着——浏览器里没有这个手势。
                 */
                + "#btnSettingsClose{display:none !important;}"
                /* 设置页页眉改成"左边返回、中间标题"（2026-11-10 用户要求）：
                 * 手机上从边缘滑一下就能返回，那个位置的按钮改成返回箭头更符合习惯。
                 * 同样只在 App 里生效——网页版仍是原来的「设置 + 关闭」。
                 */
                + ".sheet-head{position:relative !important;}"
                + ".sheet-head h2{text-align:center !important;flex:1 !important;}"
                + "#miniBackBtn{position:absolute !important;left:6px !important;top:50% !important;"
                + "transform:translateY(-50%) !important;background:transparent !important;"
                + "border:0 !important;color:var(--fg,#1a1a1a) !important;font-size:24px !important;"
                + "line-height:1 !important;padding:8px 12px !important;cursor:pointer !important;}"
                + "@media (prefers-color-scheme: dark){#miniBackBtn{color:var(--fg,#eee) !important;}}"
                /* 「屏幕操作（无障碍）」做成手机桥的从属行：缩进 + 左侧一道细线，
                 * 读起来是"桥的能力之一"，而不是另一件不相干的事（2026-11-10 李四定的版式）。 */
                // 2026-11-12：这一块现在管三件事（无障碍、手机终端、工作文件夹），
                // 与「手机桥」平级，不再是桥的从属行，所以去掉那道缩进。
                + "#miniA11yRow{margin:2px 0 0 0 !important;align-items:flex-start !important;gap:12px !important;}"
                // 字号与字重交给页面自己的 .label，跟「手机桥」那些分类完全一致
                // （2026-11-12 用户反馈：这里被写死成 13px，比别的分类小一号）。
                + "#miniA11yHead{display:flex !important;align-items:center !important;gap:8px !important;"
                + "cursor:pointer !important;user-select:none !important;}"
                + "#miniA11yState{margin-left:auto !important;margin-right:8px !important;font-size:12px !important;"
                + "font-weight:400 !important;color:var(--muted,#8a8a8a) !important;white-space:nowrap !important;}"
                // 箭头单独占一格固定宽度并居中：之前它紧跟在状态文字后面，字数一变位置就漂（2026-11-12 用户反馈）。
                + "#miniA11yChev{flex:0 0 18px !important;width:18px !important;height:18px !important;"
                + "display:flex !important;align-items:center !important;justify-content:center !important;"
                + "color:var(--muted,#8b93a1) !important;transition:transform .15s !important;}"
                // 展开时把同一支箭头转 90°：字形要换一个字符的话，高矮又对不上了。
                + "#miniA11yHead[aria-expanded=\"true\"] #miniA11yChev{transform:rotate(90deg) !important;}"
                + "#miniA11yBody{margin-top:6px !important;}"
                + "#miniA11yPath{margin-top:4px !important;}"
                + "#miniA11yBody .btn{margin-top:8px !important;}"
                + "#miniA11yRow .hint{line-height:1.5 !important;}"
                + "#miniA11yRow [hidden]{display:none !important;}"
                + "#miniBridgeBlock{align-items:flex-start !important;gap:12px !important;}"
                + "#miniBridgeError{margin:4px 0 8px !important;padding:6px 8px !important;"
                + "border-radius:6px !important;color:#b42318 !important;background:#fff1f0 !important;"
                + "line-height:1.5 !important;white-space:normal !important;}"
                + "#miniBridgeError[hidden]{display:none !important;}"
                // 「手机操控」分组（2026-11-17 用户要求）：把桥、屏幕操作、终端、执行命令、
                // 工作文件夹、全盘模式、自检七行收进一个可折叠的组，默认收起。
                + "#miniPhoneCtlHead{display:flex !important;align-items:center !important;gap:8px !important;"
                + "cursor:pointer !important;user-select:none !important;}"
                + "#miniPhoneCtlState{margin-left:auto !important;margin-right:8px !important;font-size:12px !important;"
                + "font-weight:400 !important;color:var(--muted,#8a8a8a) !important;white-space:nowrap !important;}"
                + "#miniPhoneCtlChev{flex:0 0 18px !important;width:18px !important;height:18px !important;"
                + "display:flex !important;align-items:center !important;justify-content:center !important;"
                + "color:var(--muted,#8b93a1) !important;transition:transform .15s !important;}"
                + "#miniPhoneCtlHead[aria-expanded=\"true\"] #miniPhoneCtlChev{transform:rotate(90deg) !important;}"
                + "#miniPhoneCtlBody{margin-top:6px !important;}"
                + "#miniPhoneCtlBody[hidden]{display:none !important;}";
        String js = "(function(){"
                + "if(document.getElementById('mini-app-only-style'))return;"
                + "var s=document.createElement('style');"
                + "s.id='mini-app-only-style';"
                + "s.textContent=" + org.json.JSONObject.quote(css) + ";"
                + "(document.head||document.documentElement).appendChild(s);"
                + "})();";
        // 这行曾经在重构「重写注入块」时被一起删掉：样式没进来，注入的按钮全成了系统默认方块（2026-12-06 用户发现）。
        webView.evaluateJavascript(js, null);
        injectSettingsBlocks();
        webView.evaluateJavascript(BACK_UI_JS, null);
        webView.evaluateJavascript(SETTINGS_UI_JS, null);
        applyBridgeArm();
    }

    /**
     * 把输入框和两个按钮装进同一个容器（2026-11-06）。
     *
     * 页面原本把它们当成三个并排的独立元素；要做出「一整个圆角框、图标在里面」的效果，
     * 只能在外壳这边补一层容器。元素本身没换，页面绑的事件照旧。
     */
    /**
     * 一直贴着底部走（2026-11-08 用户报「发送后跳到上面去」）。
     *
     * 网页版没问题、App 里有问题，差别在壳这边：输入框会在「图标嵌在框里」和
     * 「图标落到下面一行」两种形态之间切换，两种形态高度差三十多像素；键盘一收，
     * 聊天区跟着变高变矮。页面自己那套贴底逻辑只在它自己的动作里跑，管不到这种
     * 由外壳引起的尺寸变化。
     *
     * 这里补一个常驻观察：只要内容长高、视野变矮，就重新贴到底；用户一旦自己往上
     * 划过（不在底部了），就停手，不跟他抢。
     */
    /**
     * 只在「输入框那块改高度」时补一次贴底（2026-11-08）。
     *
     * 为什么范围这么窄：正文流式生成、结束落定，这些滚动都该由页面自己管
     * （它会把回答第一行对齐、满一屏停住）。之前这里盯着整个聊天区的尺寸和内容变化，
     * 结果正文一长就被拉回底部——满屏后继续往下滚就是这么来的。
     *
     * 外壳真正需要插手的只有一件事：输入框在两种形态间切换、键盘起落时，可视区高度变了，
     * 页面那套逻辑管不到。所以这里只盯着 footer 的高度变化。
     */
    private static final String STICKY_BOTTOM_JS = "(function(){"
            + "if(window.__miniSticky)return;"
            + "var m=document.getElementById('main');"
            + "var f=document.querySelector('footer');"
            + "if(!m||!f)return;"
            + "window.__miniSticky=1;"
            + "var pinned=true,lastTouch=0,programmatic=0;"
            + "function userActive(){return Date.now()-lastTouch<600;}"
            + "function atBottom(){return m.scrollHeight-m.scrollTop-(m.clientHeight||0)<60;}"
            + "['touchstart','touchmove','pointerdown','wheel'].forEach(function(n){"
            + "m.addEventListener(n,function(){lastTouch=Date.now();},{passive:true});"
            + "});"
            + "m.addEventListener('scroll',function(){"
            + "if(Date.now()<programmatic)return;"
            + "if(!userActive())return;"
            + "pinned=atBottom();"
            + "},{passive:true});"
            + "function pin(){"
            + "if(!pinned)return;"
            + "programmatic=Date.now()+150;"
            + "m.scrollTop=m.scrollHeight;"
            + "}"
            + "function pinSoon(){"
            + "if(window.requestAnimationFrame)requestAnimationFrame(pin);else setTimeout(pin,16);"
            // 再补一次：输入框变小的那一帧，新消息可能还没进 DOM，只贴一次会停在旧的底部。
            + "setTimeout(pin,260);"
            + "}"
            + "if(window.ResizeObserver){new ResizeObserver(pinSoon).observe(f);}"
            // 发出后输入框被清空：这是「刚发了一条」最可靠的信号。
            // 但新气泡是**服务器回话之后**才插进 DOM 的（页面自己先回显、也可能晚一步），
            // 只在那一刻贴一次常常贴早了——所以开一个三秒的小窗口，窗口里内容一变就再贴；
            // 一旦正文开始流式长出来就停手，把滚动交回页面（2026-11-08 用户报的）。
            + "function streaming(){return !!document.querySelector('#reply .live');}"
            + "var watchTimer=null,watchObs=null;"
            + "function stopWatch(){"
            + "if(watchObs){watchObs.disconnect();watchObs=null;}"
            + "if(watchTimer){clearTimeout(watchTimer);watchTimer=null;}"
            + "}"
            + "function armWatch(){"
            + "stopWatch();"
            + "if(!window.MutationObserver)return;"
            + "var armedAt=Date.now();"
            + "watchObs=new MutationObserver(function(){"
            // 头一秒先别让位：刚发出时正文可能还没开始，页面那套「对齐回答开头」会拿
            // **上一条回答**当目标，人就被带回去了。等过了这一秒，再交给页面。
            + "if(streaming()&&Date.now()-armedAt>1200){stopWatch();return;}"
            + "if(window.requestAnimationFrame)requestAnimationFrame(pin);else setTimeout(pin,16);"
            + "});"
            + "watchObs.observe(m,{childList:true,subtree:true});"
            + "watchTimer=setTimeout(stopWatch,3000);"
            + "}"
            + "var i=document.getElementById('input');"
            + "if(i){var had=false;"
            + "i.addEventListener('input',function(){"
            + "var now=!!i.value;"
            + "if(had&&!now){pinned=true;pinSoon();armWatch();}"
            + "had=now;"
            + "});}"
            + "})();";

    /**
     * 设置页里那一行「手机桥」（P2 第一步）。
     *
     * 只有一个开关和一句话状态。**这不是装饰**：桥关着的时候，电脑那边根本看不到
     * 这台手机，后面所有 `phone_*` 工具都不会出现——所以这个开关就是授权的意思。
     */
    private static final String BRIDGE_UI_JS = "(function(){"
            + "if(window.__miniBridgeUi)return;"
            + "var host=document.querySelector('#settings .sheet-body');"
            + "if(!host)return;"
            + "window.__miniBridgeUi=1;"
            + "var block=document.createElement('div');"
            + "block.id='miniBridgeBlock';"
            + "block.className='row';"
            + "block.innerHTML='<div style=\"flex:1;min-width:0\">"
            + "<div class=\"label\">手机桥</div>"
            + "<div class=\"hint\" id=\"miniBridgeHint\">正在读状态…</div>"
            + "</div><div style=\"flex:0 0 auto\"><button class=\"btn\" id=\"miniBridgeBtn\">打开</button></div>';"
            // 位置：紧跟在「连接」那一块下面（2026-11-10 用户要求）。
            // 「连接」是"手机怎么连上电脑"，「手机桥」是"连上之后电脑能做什么"，
            // 两件事前后脚，放一起才读得顺。连接块还没出来就等它一会儿。
            // 错误行：平时隐藏，有具体原因时才出现（不覆盖正常状态）
            + "var err=document.createElement('div');"
            + "err.id='miniBridgeError';err.className='hint';err.setAttribute('role','alert');"
            + "err.setAttribute('hidden','');"
            // 无障碍：桥的从属能力，做成常驻次级行——**任何状态下都在**，
            // 只是文字和按钮变。原来开着就整块消失，读者会以为这一项坏了（2026-11-10 李四建议）。
            + "var a11y=document.createElement('div');"
            + "a11y.id='miniA11yRow';a11y.className='row';"
            // 默认收起，只留一行"标题 + 当前状态"；点一下才展开细节和按钮
            //（2026-11-10 用户要求：这一项大多数时候不用管，摊开讲反而是噪音）。
            + "a11y.innerHTML='<div style=\"flex:1;min-width:0\">"
            + "<div id=\"miniA11yHead\" class=\"label\" role=\"button\" tabindex=\"0\""
            + " aria-expanded=\"false\" aria-controls=\"miniA11yBody\">"
            + "<span>屏幕操作</span>"
            + "<span id=\"miniA11yState\">未开启</span>"
            + "<span id=\"miniA11yChev\" aria-hidden=\"true\">"
            + "<svg viewBox=\"0 0 24 24\" width=\"14\" height=\"14\" fill=\"none\" stroke=\"currentColor\""
            + " stroke-width=\"2.2\" stroke-linecap=\"round\" stroke-linejoin=\"round\">"
            + "<path d=\"M9 5l7 7-7 7\"/></svg></span></div>"
            + "<div id=\"miniA11yBody\" hidden>"
            // 展开后三块并列：无障碍 / 确认档位 / 最近操作（2026-11-12 用户定的层次）。
            + "<div class=\"label\" style=\"font-size:12px;margin-top:8px;color:var(--muted,#8a8a8a)\">无障碍</div>"
            + "<div class=\"hint\">允许电脑读取屏幕控件，并按编号点击。</div>"
            + "<div class=\"hint\" id=\"miniA11yMask\">文字会打码，截图仍是原始画面。</div>"
            // 三档确认（2026-11-11 重写后重新放出）：确认走**通知按钮**，
            // 每道题一个随机 action、划掉即拒绝、到点由系统撤。
            // 曾经的卡死来自"在锁里做系统调用"，那条路径已经改掉。
            + "<div class=\"label\" style=\"font-size:12px;margin-top:12px;color:var(--muted,#8a8a8a)\">确认档位</div>"
            + "<div class=\"hint\" id=\"miniConfirmLabel\">电脑操作手机前：</div>"
            + "<div id=\"miniConfirmSeg\" style=\"display:flex;gap:6px;flex-wrap:wrap;margin:6px 0 2px\">"
            + "<button class=\"btn\" data-mode=\"off\">始终免确认</button>"
            + "<button class=\"btn\" data-mode=\"task\">本任务免确认</button>"
            + "<button class=\"btn\" data-mode=\"each\">每次都问</button></div>"
            + "<div class=\"hint\" id=\"miniConfirmHint\">电脑操作手机时不打扰你。</div>"
            + "<div class=\"hint\" id=\"miniA11yPath\">设置 → 辅助功能 → 无障碍 → DSH 手机桥（实验）</div>"
            + "<button class=\"btn\" id=\"miniA11yGo\">开无障碍</button>"
            + "<div class=\"label\" style=\"font-size:12px;margin-top:12px;color:var(--muted,#8a8a8a)\">最近操作</div>"
            + "<div id=\"miniIdleNote\" class=\"hint\" style=\"margin-top:6px\" hidden></div>"
            + "<div id=\"miniActionLog\" style=\"margin-top:8px\"></div>"

            + "</div>"
            + "</div></div>';"
            // 「手机操控」：把下面七行收进一个可折叠的组（2026-11-17 用户要求）。
            // 默认收起——平时只看见一行标题，要看细节再点开。标题右边带一句桥的状态，
            // 收起时不至于完全不知道"电脑现在能不能用这台手机"。
            + "var phoneCtl=document.createElement('div');"
            + "phoneCtl.id='miniPhoneCtl';phoneCtl.className='row';"
            + "phoneCtl.innerHTML='<div style=\"flex:1;min-width:0\">"
            + "<div id=\"miniPhoneCtlHead\" class=\"label\" role=\"button\" tabindex=\"0\""
            + " aria-expanded=\"false\" aria-controls=\"miniPhoneCtlBody\">"
            + "<span>手机操控</span>"
            + "<span id=\"miniPhoneCtlState\"></span>"
            + "<span id=\"miniPhoneCtlChev\" aria-hidden=\"true\">"
            + "<svg viewBox=\"0 0 24 24\" width=\"14\" height=\"14\" fill=\"none\" stroke=\"currentColor\""
            + " stroke-width=\"2.2\" stroke-linecap=\"round\" stroke-linejoin=\"round\">"
            + "<path d=\"M9 5l7 7-7 7\"/></svg></span></div>"
            + "<div id=\"miniPhoneCtlBody\" hidden></div>"
            + "</div>';"
            // 「手机终端」「工作文件夹」和「屏幕操作」平级：三件事各管一摊，不该藏在谁里面（2026-11-12）。
            + "var termuxRow=document.createElement('div');"
            + "termuxRow.id='miniTermuxRow';termuxRow.className='row';termuxRow.style.marginTop='10px';"
            + "termuxRow.innerHTML='<div style=\"flex:1;min-width:0\">"
            + "<div class=\"label\">手机终端</div>"
            + "<div id=\"miniTermuxState\" class=\"hint\">正在读状态…</div>"
            + "<div class=\"hint\" id=\"miniTermuxHow\" style=\"font-size:12px;margin-top:4px\">"
            + UiText.t("通过 F-Droid 或 GitHub Releases 安装 Termux，装好后回来点右边按钮授权。")
            + "</div>"
            + "</div><div style=\"flex:0 0 auto\">"
            + "<button class=\"btn\" id=\"miniTermuxGo\" hidden>去授权</button></div>';"
            + "var workRow=document.createElement('div');"
            + "workRow.id='miniWorkRow';workRow.className='row';workRow.style.marginTop='10px';"
            + "workRow.innerHTML='<div style=\"flex:1;min-width:0\">"
            + "<div class=\"label\">工作文件夹</div>"
            + "<div id=\"miniWorkState\" class=\"hint\">还没有选</div>"
            + "</div><div style=\"flex:0 0 auto\">"
            + "<button class=\"btn\" id=\"miniWorkPick\">选择</button></div>';"
            // 全盘模式是实验开关：必须由用户去系统设置手动授予「所有文件访问」。
            // 默认不选它也能用；默认路径仍是 app:/work:（2026-11-17）。
            + "var allFilesRow=document.createElement('div');"
            + "allFilesRow.id='miniAllFilesRow';allFilesRow.className='row';allFilesRow.style.marginTop='10px';"
            + "allFilesRow.innerHTML='<div style=\"flex:1;min-width:0\">"
            + "<div class=\"label\">全盘模式（实验）</div>"
            + "<div id=\"miniAllFilesState\" class=\"hint\">关闭：只搜 App 私有目录和你选的工作文件夹。</div>"
            + "<div class=\"hint\" style=\"font-size:12px;margin-top:4px\">开启后要到系统设置允许「所有文件访问」；能搜 Download、Documents 等公共目录，但仍看不到其他 App 的 Android/data。</div>"
            + "</div><div style=\"flex:0 0 auto\">"
            + "<button class=\"btn\" id=\"miniAllFilesGo\">去开启</button></div>';"

            + "function place(){"
            + "var conn=document.getElementById('miniConnBlock');"
            + "if(!conn){setTimeout(place,500);return;}"
            + "if(err.previousElementSibling!==block){"
            // 分组容器插在「连接」下面，七行都进它的 body（2026-11-17）。
            + "conn.insertAdjacentElement('afterend',phoneCtl);"
            + "var pbody=document.getElementById('miniPhoneCtlBody');"
            + "pbody.appendChild(block);"
            + "block.insertAdjacentElement('afterend',err);"
            + "err.insertAdjacentElement('afterend',a11y);"
            + "var a11yBody=document.getElementById('miniA11yBody');"
            + "a11y.insertAdjacentElement('afterend',termuxRow);"
            + "termuxRow.insertAdjacentElement('afterend',workRow);"
            + "workRow.insertAdjacentElement('afterend',allFilesRow);"
            + "var checkRow=document.createElement('div');"
            + "checkRow.id='miniCheckRow';checkRow.className='row';checkRow.style.marginTop='10px';"
            + "checkRow.innerHTML='<div style=\"flex:1;min-width:0\">"
            + "<div class=\"label\">手机操控自检</div>"
            + "<div id=\"miniCheckState\" class=\"hint\">正在读状态…</div>"
            + "</div><div style=\"flex:0 0 auto\">"
            + "<button class=\"btn\" id=\"miniCheckGo\">检查</button></div>';"
            + "allFilesRow.insertAdjacentElement('afterend',checkRow);"
            // 「手机执行命令（无线调试）」：自连 ADB 的正式引导（2026-11-15）。
            // 2026-11-17 用户改名：原来叫「免 Termux」，只说结果、没说清靠什么，
            // 还容易和下面「手机终端」那一行混起来。
            // 未配对时一行说清"为什么/做什么/多久"；已配对显示"已就绪"，不再催促。
            // 配对过程有进度：等待端口→看到端口→正在配对→成功/失败，失败给下一步。
            + "var adbRow=document.createElement('div');"
            + "adbRow.id='miniAdbRow';adbRow.className='row';adbRow.style.marginTop='10px';"
            + "adbRow.innerHTML='<div style=\"flex:1;min-width:0\">"
            + "<div class=\"label\" id=\"miniAdbLabel\">手机执行命令（无线调试）</div>"
            + "<div id=\"miniAdbState\" class=\"hint\">电脑让手机跑命令时，不必安装 Termux。配对一次即可，约 1 分钟。</div>"
            // 普通人最容易卡在"为什么要去开发者选项里开无线调试"——一句话说清（2026-11-15）。
            + "<div id=\"miniAdbWhy\" class=\"hint\" style=\"margin-top:2px\">"
            + "为什么要在开发者选项里开无线调试：那是手机自己连自己的唯一通路，不用电脑、不用数据线。</div>"
            + "</div><div style=\"flex:0 0 auto\">"
            + "<button class=\"btn\" id=\"miniAdbGo\">开始配对</button></div>';"
            // 顺序（2026-11-17 用户）：执行命令紧跟在「手机终端」下面——
            // 两行都在讲"手机上怎么跑命令"，放一起才读得顺；工作文件夹那几行往后排。
            + "termuxRow.insertAdjacentElement('afterend',adbRow);"
            + "var adbGo=document.getElementById('miniAdbGo');"
            + "var adbLabel=document.getElementById('miniAdbLabel');"
            + "var adbState=document.getElementById('miniAdbState');"
            + "var adbWhy=document.getElementById('miniAdbWhy');"
            // 已配对：显示「已就绪」；无线调试没开时说明会自动退回 Termux。
            + "function paintAdbPaired(connectPort){"
            + "adbLabel.textContent='手机执行命令（无线调试）';"
            + "if(connectPort){"
            + "adbState.textContent='已就绪。';"
            + "if(adbWhy)adbWhy.hidden=true;"
            + "}else{"
            + "adbState.textContent='已配对；无线调试没开时暂时用不了，会自动退回 Termux。';"
            + "}"
            + "adbGo.textContent='重新配对';"
            + "adbGo.disabled=false;"
            + "}"
            // 未配对：恢复引导文案。
            + "function paintAdbIdle(){"
            + "adbLabel.textContent='手机执行命令（无线调试）';"
            + "adbState.textContent='电脑让手机跑命令时，不必安装 Termux。配对一次即可，约 1 分钟。';"
            + "adbGo.textContent='开始配对';"
            + "adbGo.disabled=false;"
            + "}"
            // 配对中：按 phase 显示进度，失败给下一步。
            + "function paintAdbRunning(r){"
            + "adbLabel.textContent='手机执行命令（无线调试）';"
            + "var msg=r.message||'';"
            + "if(r.phase==='waiting-port'){"
            + "adbState.textContent='第 1 步：去开发者选项里打开「使用配对码配对设备」。App 在后台等端口……';"
            + "}else if(r.phase==='waiting-code'){"
            + "adbState.textContent='第 2 步：看到端口了。在通知里填 6 位配对码……';"
            + "}else if(r.phase==='pairing'){"
            + "adbState.textContent='正在配对……';"
            + "}else if(r.phase==='ok'){"
            + "adbState.textContent='配对成功！电脑现在可以直接指挥这台手机。';"
            + "}else if(r.phase==='failed'||r.phase==='timeout'){"
            + "adbState.textContent=msg+'。点「开始配对」再来一次。';"
            + "}else{"
            + "adbState.textContent=msg;"
            + "}"
            + "}"
            // 启动时先读一次：已经配过就直接显示「已就绪」。
            + "try{"
            + "var initState=JSON.parse(window.MiniProbe.pairingWatchState()||'{}');"
            + "if(initState.paired){paintAdbPaired(initState.connectPort||0);}"
            + "}catch(e){}"
            // **顺序**：先让 App 在后台等，用户再去开配对对话框（对话框一离开就关）。
            + "if(adbGo)adbGo.addEventListener('click',function(){"
            // **先给反馈，再干活**（2026-11-15 用户报"点了没反应"）。
            + "adbState.textContent='已经开始了，正在等配对端口……';"
            + "adbGo.textContent='等待中…';"
            + "adbGo.disabled=true;"
            + "setTimeout(function(){"
            + "try{window.MiniProbe.startPairingWatch();}"
            + "catch(e){adbState.textContent='起不来：'+e;adbGo.textContent='开始配对';adbGo.disabled=false;return;}"
            + "var timer=setInterval(function(){"
            + "var r={};try{r=JSON.parse(window.MiniProbe.pairingWatchState()||'{}');}catch(e){return;}"
            + "paintAdbRunning(r);"
            + "if(!r.running){"
            + "clearInterval(timer);"
            + "if(r.phase==='ok'){paintAdbPaired(r.connectPort||0);}"
            + "else{adbGo.textContent='开始配对';adbGo.disabled=false;}"
            + "}"
            + "},1000);"
            + "},30);"
            + "});"
            + "}"
            + "if(typeof paintTermux==='function')paintTermux();"
            + "if(typeof paintWork==='function')paintWork();"
            + "}"
            + "place();"
            // 「手机操控」折叠开关（2026-11-17）：
            // 记住这次会话里的展开状态（页面重载也还在），但 App 重开就回到收起——
            // 所以存 sessionStorage，不用 localStorage：后者会跨重启一直记着。
            + "function setPhoneCtlOpen(open){"
            + "var b=document.getElementById('miniPhoneCtlBody');"
            + "var h=document.getElementById('miniPhoneCtlHead');"
            + "if(!b||!h)return;"
            + "window.__miniPhoneCtlOpen=open;"
            + "if(open){b.removeAttribute('hidden');}else{b.setAttribute('hidden','');}"
            + "h.setAttribute('aria-expanded',open?'true':'false');"
            + "try{sessionStorage.setItem('mini_phone_ctl_open',open?'1':'0');}catch(e){}"
            + "}"
            + "var phead=document.getElementById('miniPhoneCtlHead');"
            + "if(phead&&!phead.__wired){phead.__wired=1;"
            + "phead.addEventListener('click',function(){setPhoneCtlOpen(!window.__miniPhoneCtlOpen);});"
            + "phead.addEventListener('keydown',function(e){"
            + "if(e.key==='Enter'||e.key===' '){e.preventDefault();setPhoneCtlOpen(!window.__miniPhoneCtlOpen);}});"
            + "}"
            + "var savedOpen=false;"
            + "try{savedOpen=sessionStorage.getItem('mini_phone_ctl_open')==='1';}catch(e){}"
            + "setPhoneCtlOpen(savedOpen);"
            + "var btn=document.getElementById('miniBridgeBtn');"
            + "var hint=document.getElementById('miniBridgeHint');"
            + "function paint(s){"
            // 这张表原来声明在用它之后（var 提升成 undefined），一读就抛错，
            // 外层 catch 又把错误说成"状态读不到"——于是点了允许也像没开（2026-12-06 真机）。
            + "var TXA={on:" + jsText("已连接：电脑可以与这台手机收发指令")
            + ",retry:" + jsText("已开启，但还没连上电脑，正在自动重连")
            + ",linking:" + jsText("正在连接电脑…")
            + ",off:" + jsText("关着时，电脑看不到这台手机")
            + ",open:" + jsText(UiText.t("打开")) + ",close:" + jsText(UiText.t("关闭"))
            + ",onShort:" + jsText(UiText.t("已连接")) + ",linkingShort:" + jsText(UiText.t("连接中"))
            + ",offShort:" + jsText(UiText.t("未开启")) + "};"
            + "var armed=s&&s.armed===true;"
            + "var online=s&&s.online===true;"
            + "btn.textContent=armed?TXA.close:TXA.open;"
            + "var fails=(s&&s.failures)||0;"
            + "hint.textContent=armed"
            + "?(online?TXA.on:(fails>=2?TXA.retry:TXA.linking))"
            + ":TXA.off;"
            // 收起时也要能看出电脑现在能不能用这台手机，所以在组标题上带一句（2026-11-17）。
            + "var gs=document.getElementById('miniPhoneCtlState');"
            + "if(gs)gs.textContent=armed?(online?TXA.onShort:TXA.linkingShort):TXA.offShort;"
            + "}"
            // 无障碍那一行：开着说清能力，关着给路径；任何情况都给一个去设置的入口
            + "function paintA11y(){"
            + "var box=document.getElementById('miniA11yHint');"
            + "var go=document.getElementById('miniA11yGo');"
            + "var state=document.getElementById('miniA11yState');"
            + "var path=document.getElementById('miniA11yPath');"
            + "if(!go||!state||!path)return;"
            // 只改三处：状态词、要不要显示路径、按钮文字（2026-11-10 李四重做的版式）。
            + "var on=false,unknown=false;"
            + "try{on=JSON.parse(window.MiniProbe.status()||'{}').running===true;}"
            + "catch(e){unknown=true;}"
            + "if(unknown){state.textContent='状态读不到';path.removeAttribute('hidden');"
            + "go.textContent='去设置';return;}"
            + "state.textContent=on?'已开启':'未开启';"
            + "go.textContent=on?'去设置':'开无障碍';"
            + "if(on)path.setAttribute('hidden','');else path.removeAttribute('hidden');"
            + "}"
            + "function setOpen(open){"
            + "var body=document.getElementById('miniA11yBody');"
            + "var head=document.getElementById('miniA11yHead');"
            + "var chev=document.getElementById('miniA11yChev');"
            + "if(!body||!head||!chev)return;"
            + "window.__miniA11yOpen=open;"
            + "if(open){body.removeAttribute('hidden');}"
            + "else{body.setAttribute('hidden','');}"
            + "head.setAttribute('aria-expanded',open?'true':'false');"
            + "}"
            + "var head=document.getElementById('miniA11yHead');"
            + "if(head&&!head.__wired){head.__wired=1;"
            + "head.addEventListener('click',function(){setOpen(!window.__miniA11yOpen);});"
            + "head.addEventListener('keydown',function(e){"
            + "if(e.key==='Enter'||e.key===' '){e.preventDefault();setOpen(!window.__miniA11yOpen);}});"
            + "}"
            + "setOpen(window.__miniA11yOpen===true);"
            + "var goBtn=document.getElementById('miniA11yGo');"
            + "if(goBtn){goBtn.setAttribute('onclick','MiniProbe.openSettings()');}"
            // 档位选择器已停用（见上方那句说明），这里不再绑定任何按钮。
            + "paintA11y();"
            + "setInterval(paintA11y,2000);"
            // 最近操作记录 + 空闲自动停止提示（D1/C1）。
            + "var TOOL_NAME={phone_observe:'读屏',phone_tap:'点击',phone_open:'打开App',"
            + "phone_back:'返回',phone_swipe:'滑动',phone_input:'输入',phone_screenshot:'截图',"
            + "phone_notify:'通知',phone_status:'状态',phone_send_file:'送文件',"
            + "phone_set_clipboard:'剪贴板',phone_wake:'亮屏'};"
            + "function paintLog(){"
            + "var box=document.getElementById('miniActionLog');"
            + "if(!box)return;"
            + "try{"
            + "var idle=window.MiniProbe.lastIdleStop?window.MiniProbe.lastIdleStop():0;"
            + "var note=document.getElementById('miniIdleNote');"
            + "if(note){"
            + "if(idle&&Date.now()-idle<30*60*1000){note.hidden=false;"
            + "note.textContent='最近一个任务已自动停止：连续 10 分钟没有手机操作（桥仍连着，新任务可照常开始）。';}"
            + "else{note.hidden=true;}"
            + "}"
            + "var list=JSON.parse(window.MiniProbe.actionLog()||'[]');"
            + "if(!list.length){box.innerHTML='';return;}"
            + "var html='<div class=\"hint\" style=\"margin-bottom:4px\">最近操作：</div>';"
            + "for(var i=0;i<list.length;i++){var e=list[i];"
            + "var name=TOOL_NAME[e.tool]||e.tool;"
            + "var ok=e.ok?'':' <span style=\"color:#b42318\">（失败）</span>';"
            + "html+='<div class=\"hint\" style=\"font-size:12px;line-height:1.5\">'+e.time+' · '+name"
            + "+(e.target?'「'+e.target+'」':'')+ok+'</div>';}"
            + "box.innerHTML=html;"
            + "}catch(e){}"
            + "}"
            + "paintLog();"
            + "setInterval(paintLog,4000);"
            // 手机终端：没装 / 已授权 / 去授权（授权必须由 App 发起，设置里的说明弹窗不会授予）
            + "function paintTermux(){"
            + "var go=document.getElementById('miniTermuxGo');"
            + "var txt=document.getElementById('miniTermuxState');"
            + "var how=document.getElementById('miniTermuxHow');"
            + "if(!go||!txt||!window.MiniProbe.termuxState)return;"
            + "try{"
            + "var st=JSON.parse(window.MiniProbe.termuxState()||'{}');"
            // 装好了就别再讲怎么装——那句只对还没装的人有意义（2026-11-12）。
            + "if(how)how.hidden=st.installed===true;"
            // 三种情况：自连通道 / Termux / 都没有（2026-11-15）。
            + "if(st.backend==='adb'){"
            + "txt.textContent='走自连通道：电脑执行命令不需要 Termux。';"
            + "go.hidden=true;return;}"
            + "if(st.paired&&!st.adbReady){"
            + "txt.textContent='已配对；无线调试没开时暂时用不了，会退回 Termux。';"
            + "go.hidden=true;return;}"
            + "if(st.backend==='termux'){"
            + "txt.textContent='走 Termux 执行命令。';"
            + "go.hidden=true;return;}"
            + "txt.textContent='还不能执行命令：既没配对自连通道，也没装 Termux。';"
            + "if(!st.termuxInstalled){txt.textContent='没有检测到 Termux。要用手机终端，先在手机装 Termux。';go.hidden=true;return;}"
            + "if(st.termuxPermitted){txt.textContent='已授权，可以在手机上执行命令。';go.hidden=true;return;}"
            + "txt.textContent='还没授权。点下面按钮，系统会弹一个「允许 / 拒绝」的框。';"
            + "if(!go.__wired){go.__wired=1;go.addEventListener('click',function(){"
            + "try{window.MiniProbe.requestTermuxPermission();}catch(e){}"
            + "setTimeout(paintTermux,1200);});}"
            + "go.hidden=false;"
            + "}catch(e){}"
            + "}"
            + "paintTermux();"
            + "setInterval(paintTermux,3000);"
            + "function paintWork(){"
            + "var pick=document.getElementById('miniWorkPick');"
            + "var txt=document.getElementById('miniWorkState');"
            + "if(!pick||!txt||!window.MiniProbe.fsState)return;"
            + "try{"
            + "function paintCheck(){"
            + "try{var c=JSON.parse(window.MiniProbe.selfCheck()||'{}');"
            + "var parts=[];"
            + "parts.push(c.accessibility?'无障碍 ✓':'无障碍 ✗');"
            + "parts.push(c.notifications?'通知 ✓':'通知 ✗');"
            + "parts.push(c.batteryOk?'后台 ✓':'后台 ✗');"
            + "parts.push(c.screenshot?'截图 ✓':'截图 ✗');"
            + "var el=document.getElementById('miniCheckState');"
            + "if(el) el.textContent=parts.join(' · ');"
            + "}catch(e){}"
            + "}"
            + "try{paintCheck();}catch(e){}"
            + "try{document.getElementById('miniCheckGo').onclick=function(){window.MiniProbe.openSelfCheck();setTimeout(paintCheck,600);};}catch(e){}"
            + "var st=JSON.parse(window.MiniProbe.fsState()||'{}');"
            + "txt.textContent=st.work?('当前：'+st.work):'还没有选。选了之后，电脑只能在这个文件夹里读写你的文件。';"
            + "if(!pick.__wired){pick.__wired=1;pick.addEventListener('click',function(){"
            + "try{window.MiniProbe.pickWorkFolder();}catch(e){}"
            + "setTimeout(paintWork,2000);});}"
            + "}catch(e){}"
            + "}"
            + "paintWork();"
            // 全盘模式状态：只反映系统是否已授权，不在 App 内伪造一个开关。
            + "function paintAllFiles(){"
            + "var go=document.getElementById('miniAllFilesGo');"
            + "var txt=document.getElementById('miniAllFilesState');"
            + "if(!go||!txt||!window.MiniProbe.fsState)return;"
            + "try{var st=JSON.parse(window.MiniProbe.fsState()||'{}');"
            + "var on=st.allFiles===true;"
            + "txt.textContent=on?'已开启：能搜 Download、Documents 等公共目录；仍看不到其他 App 的 Android/data。':'关闭：只搜 App 私有目录和你选的工作文件夹。';"
            + "go.textContent=on?'系统设置':'去开启';"
            + "if(!go.__wired){go.__wired=1;go.addEventListener('click',function(){"
            + "try{window.MiniProbe.openAllFilesSettings();}catch(e){}"
            + "setTimeout(paintAllFiles,1500);});}"
            + "}catch(e){}"
            + "}"
            + "paintAllFiles();"
            + "setInterval(paintAllFiles,3000);"

            // 三档切换：点一下存一次，文案跟着变；**从下一轮任务生效**（跑到一半不换规则）。
            + "function paintConfirm(){"
            + "var hint=document.getElementById('miniConfirmHint');"
            + "var seg=document.getElementById('miniConfirmSeg');"
            + "if(!hint||!seg)return;"
            + "var mode='off';"
            + "try{mode=(JSON.parse(window.MiniProbe.confirmMode()||'{}').mode)||'off';}catch(e){}"
            + "var btns=seg.querySelectorAll('button');"
            + "for(var i=0;i<btns.length;i++){"
            + "var b=btns[i];var on=b.getAttribute('data-mode')===mode;"
            + "b.style.background=on?'#2f6fed':'#fff';b.style.color=on?'#fff':'#1a1a1a';"
            + "b.style.borderColor=on?'#2f6fed':'#d8dce3';"
            + "if(!b.__wired){b.__wired=1;b.addEventListener('click',function(){"
            + "try{window.MiniProbe.confirmMode(this.getAttribute('data-mode'));}catch(e){}"
            + "paintConfirm();});}"
            + "}"
            + "hint.textContent=mode==='each'?'每个动作都会先问一次（通知栏点允许）。'"
            + ":(mode==='task'?'每轮任务只问一次，下一轮重新问。':'电脑操作手机时不打扰你。');"
            + "}"
            + "paintConfirm();"
            + "setInterval(paintConfirm,3000);"
            + "function read(){try{paint(JSON.parse(window.MiniBridge.state()||'{}'));}"
            + "catch(e){try{console.error('[miniBridge] read failed',e);}catch(_){}"
            + "var h=document.getElementById('miniBridgeHint');"
            + "if(h)h.textContent='状态读不到（界面与手机可能已断开）';}}"
            + "window.miniBridgeStatus=function(){read();};"
            // 点击绑在 document 上，不绑某个按钮节点（2026-12-06 真机）：
            // 设置页重画一次，旧节点就成孤儿，绑在它上面的点击永远收不到。
            + "if(!window.__miniBridgeClick){window.__miniBridgeClick=1;"
            + "document.addEventListener('click',function(ev){"
            + "var t=ev.target&&ev.target.closest?ev.target.closest('#miniBridgeBtn'):null;"
            + "if(!t)return;"
            + "var now={};try{now=JSON.parse(window.MiniBridge.state()||'{}');}catch(e){}"
            + "var next=!(now&&now.armed===true);"
            + "try{paint(JSON.parse(window.MiniBridge.arm(next)||'{}'));}catch(e){}"
            + "setTimeout(read,1200);"
            + "});}"
            + "read();"
            // 光靠"状态变化时推一次"不够：心跳上线的那一刻页面可能还没准备好，
            // 那一次推送就落空了，而之后再没有变化、也就不会再推——界面永远停在
            // 「正在连接电脑…」（2026-11-09 真机实测：状态本身是对的，只有界面不动）。
            + "setInterval(read,3000);"
            + "})();";

    /**
     * 设置页里那一行「App 更新」（2026-11-09）。
     *
     * 放在 App 壳里，不改网页：网页版没有"安装包"这回事。
     * 顺序要有讲究——**先比指纹，再决定下不下**，不能一点就下几十兆。
     */
    /**
     * 让页面配合"返回手势"：把最上层的浮层关掉（2026-11-10）。
     *
     * 顺序是"最上面的先关"：先设置面板，再镜像，最后才是别的。
     * 没有任何浮层时返回 false，交给系统按原样处理（翻页或退出）。
     *
     * 关法不写死具体按钮：先找面板里的"关闭"按钮点它（保持页面自己的状态一致），
     * 找不到才退而求其次把面板隐藏起来。
     */
    /**
     * 设置页页眉左侧的返回按钮（2026-11-10）。
     *
     * 点它就等于点页面原本那个「关闭」——不另写一套关闭逻辑，免得两处行为不一致。
     * 只在 App 里插；网页版没有这段。
     */
    private static final String SETTINGS_UI_JS = "(function(){"
            + "function mount(){"
            + "var head=document.querySelector('#settings .sheet-head');"
            + "if(!head){setTimeout(mount,500);return;}"
            + "if(document.getElementById('miniBackBtn'))return;"
            + "var b=document.createElement('button');"
            + "b.id='miniBackBtn';b.type='button';b.textContent='\u2039';"
            + "b.setAttribute('aria-label','返回');"
            + "b.addEventListener('click',function(){"
            + "var c=document.getElementById('btnSettingsClose');"
            + "if(c){c.click();return;}"
            + "var sh=document.getElementById('settings');"
            + "if(sh)sh.classList.remove('open');"
            + "});"
            + "head.insertBefore(b,head.firstChild);"
            + "}"
            + "mount();"
            + "})();";

    private static final String BACK_UI_JS = "(function(){"
            + "if(window.miniCloseTop)return;"
            // 注意：固定定位（position:fixed）的元素 offsetParent 恒为 null，
            // 用它是查不出"看得见"的——第一版就这么写错了，结果返回手势照样退出 App。
            + "function visible(el){return !!el && !el.hasAttribute('hidden') && el.getClientRects().length>0;}"
            + "function closeByText(host){"
            + "if(!host)return false;"
            + "var btns=host.querySelectorAll('button,.btn,[role=button]');"
            + "for(var i=0;i<btns.length;i++){"
            + "if((btns[i].textContent||'').trim()==='关闭'){btns[i].click();return true;}"
            + "}"
            + "return false;"
            + "}"
            + "window.miniCloseTop=function(){"
            // 页面里的各层面板：按"最上面那层先关"的顺序，跟设置页走同一条返回逻辑（2026-11-12）。
            + "function shown(el){if(!el||el.hasAttribute('hidden'))return false;"
            + "var st=getComputedStyle(el);return st.display!=='none'&&st.visibility!=='hidden'&&el.getClientRects().length>0;}"
            + "var saBack=document.getElementById('subagentsBack');"
            + "if(shown(saBack)){saBack.click();return true;}"
            + "var sa=document.getElementById('subagents');"
            + "if(sa&&sa.classList.contains('open')&&closeByText(sa))return true;"
            + "var ops=document.getElementById('ops');"
            + "if(ops&&ops.classList.contains('open')&&closeByText(ops))return true;"
            + "var fv=document.getElementById('fileView');"
            + "if(fv&&fv.classList.contains('open')&&closeByText(fv))return true;"
            // **先认设置页/镜像页自己的关闭按钮**（2026-11-15 第二次修）：
            // 下面那段"在最上层里找写着关闭的按钮"会先命中设置页里的**手机桥开关**
            // （桥开着时它就写着「关闭」），于是返回变成了关桥。顺序错了，改细节没用。
            + "var settings=document.getElementById('settings');"
            + "if(visible(settings)){"
            + "var sc=document.getElementById('btnSettingsClose');"
            + "if(sc){sc.click();return true;}"
            + "settings.setAttribute('hidden','');return true;}"
            + "var mirror=document.getElementById('mirror');"
            + "if(visible(mirror)){ if(closeByText(mirror))return true; mirror.setAttribute('hidden',''); return true; }"
            // 代码里现建的面板（模型选择那类）：取最上面一层里写着「关闭」的按钮。
            + "var best=null,top=-1,kids=document.body.children;"
            + "for(var i=0;i<kids.length;i++){if(!shown(kids[i]))continue;"
            + "var z=parseInt(getComputedStyle(kids[i]).zIndex,10);if(!(z>top))continue;"
            + "var bs=kids[i].querySelectorAll('button');"
            + "for(var k=0;k<bs.length;k++){if((bs[k].textContent||'').trim()==='关闭'&&shown(bs[k])){best=bs[k];top=z;break;}}}"
            + "if(best){best.click();return true;}"
            // **设置页要认自己的关闭按钮，不能按文字找**（2026-11-15 用户报的）：
            // 设置页里第一个写着「关闭」的按钮是「手机桥」那个开关（开着时就显示关闭），
            // 按文字找会把它点了——于是返回手势变成了关桥，而不是退回会话页。
            + "return false;"
            + "};"
            + "})();";

    private static final String UPDATE_UI_JS = "(function(){"
            + "if(window.__miniUpdateUi&&document.getElementById('miniUpdateBlock'))return;"
            + "var host=document.querySelector('#settings .sheet-body');"
            + "if(!host)return;"
            + "window.__miniUpdateUi=1;"
            + "var block=document.createElement('div');"
            + "block.id='miniUpdateBlock';"
            + "block.innerHTML='<div class=\"row\"><div>"
            + "<div class=\"label\">App 更新</div>"
            + "<div class=\"hint\" id=\"miniUpdateHint\">检查这台手机上的版本是不是最新的</div>"
            + "</div><div style=\"flex:0 0 auto\"><button class=\"btn\" id=\"miniUpdateBtn\">检查</button></div></div>';"
            // 位置：挪到「权限档位」之前（2026-11-10 李四审完的顺序）。
            // 更新是偶发维护，占着首屏会让人以为"现在就该更新"；
            // 日常要改的是连接、显示、提醒，那些应该在前面。
            + "function place(){"
            + "var perm=document.getElementById('permBlock');"
            + "if(!perm){setTimeout(place,500);return;}"
            // 先把「权限档位」挪到「进阶设置」之前：两件都改电脑能做什么，放在一起才顺；
            // 夹在日常交互设置里反而像普通偏好（2026-11-10 李四审完的顺序）。
            // **顺序有讲究**：得先挪它，再把更新插到它前面，否则更新会停在交互设置的上面。
            + "var adv=document.getElementById('rowMirror')||document.getElementById('rowMirrorOpen');"
            + "if(adv&&perm.nextElementSibling!==adv){adv.parentNode.insertBefore(perm,adv);}"
            + "if(block.nextElementSibling!==perm)perm.parentNode.insertBefore(block,perm);"
            + "}"
            + "place();"
            + "var btn=document.getElementById('miniUpdateBtn');"
            // **每次都按 id 现查**（2026-12-05 真机）：页面重绘会把旧节点换掉，
            // 抓住不放的引用就成了"往空气里写字"——界面永远停在「正在查询…」。
            + "function say(t){var el=document.getElementById('miniUpdateHint');if(el)el.textContent=t;}"
            + "function setBusy(on){var b=document.getElementById('miniUpdateBtn');if(b)b.disabled=on;}"
            // **把"我现在是哪个版本"写在脸上**（2026-11-09）。之前反复出现"到底装没装上"
            // 的扯皮：界面只回答"是不是最新"，不回答"我是谁"。这里显示本机安装包的指纹前 8 位，
            // 和电脑端报的那串一比，一眼就能看出是不是同一份。
            + "var TXU={down:'__UD__',latest:'__UL__',latestTail:'__ULT__',start:'__US__',switching:'__UW__',none:'__UN__',unsupported:'__UU__',diff:'__UX__',vname:'__VNAME__'};"
            + "var selfTag='';"
            + "try{var hh=window.MiniUpdate&&window.MiniUpdate.selfHash?window.MiniUpdate.selfHash():'';"
            + "if(hh)selfTag=hh.slice(0,8);}catch(e){}"
            + "var TXC={ver:'__VERP__',hint:'__VERH__'};"
            + "if(selfTag)say(TXC.ver+(__DEBUG__?selfTag:TXU.vname)+TXC.hint);"
            + "btn.addEventListener('click',function(){"
            + "if(!window.MiniUpdate){say(TXU.unsupported);return;}"
            + "setBusy(true);say('正在查询…');"
            + "var raw='';try{raw=window.MiniUpdate.checkUpdate();}catch(e){raw='';}"
            + "var o=null;try{o=JSON.parse(raw||'{}');}catch(e){o=null;}"
            + "(function(){"
            + "if(!o||!o.ok){say((o&&o.error)||TXU.none);setBusy(false);return;}"
            + "var mine=window.MiniUpdate.selfHash?window.MiniUpdate.selfHash():'';"
            // **按包的性质分流**（2026-11-16）：调试包比内容（版本号常年不动），
            // 正式包比版本号（否则同一份源码重打一次就误报"有新版本"）。
            + "var tag=o.localDebug?selfTag:('v'+(o.localVersion||'?'));"
            + "var src=o.source==='release'?'更新服务器':'电脑';"
            + "var decide=o.decide||'';"
            + "var fresh;"
            + "if(decide==='compare-hash'){fresh=!!(mine&&o.sha256&&mine===o.sha256);}"
            + "else{fresh=decide==='same-version'||decide==='same-version-different-content';}"
            + "if(fresh){"
            + "if(decide==='same-version-different-content'){say(TXU.diff);}"
            + "else{say(TXU.latest+tag+TXU.latestTail);}"
            + "setBusy(false);return;}"
            + "var remoteTag=o.localDebug?String(o.sha256||'').slice(0,8):('v'+(o.version||'?'));"
            + "say(TXU.start+tag+' → '+src+' '+remoteTag+' ('+(Math.round((o.size||0)/1048576))+' MB)…');"
            + "window.__miniUpdateProgress=function(p,mb){say(TXU.down+p+'%'+(mb?' ('+mb+')':'')+'…');};"
            + "window.__miniUpdateSwitch=function(){say(TXU.switching);};"
            + "window.__miniUpdateFail=function(detail){say(detail);};"
            + "window.MiniUpdate.install(o.url, o.size||0, o.sha256||'');"
            // 原来这里会再写一句"下载完成后会弹出安装界面"（2026-11-10 用户要求去掉）：
            // 进度百分比本身已经说明在下载，安装器弹出来是自然的事，多一句只是噪音。
            + "setTimeout(function(){setBusy(false);},1200);"
            + "})();"
            + "});"
            + "})();";



    /**
     * 设置页里的「连接」区块，只有 App 里才有（2026-11-07）。
     *
     * 默认收起；展开后是一张线路清单：当前那条标「使用中」，其它可以一键切换，
     * 底下能手动加地址、也能删。数据全部来自外壳（window.MiniConn），
     * 页面自己的设置项一个都没碰。
     */
    

    /** 把文件挂进网页那边的输入框；页面还没加载好就先存着，onPageFinished 再来一次。 */
    private void injectShare(final String json) {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (!pageReady || webView == null) {
                    pendingShareJson = json;
                    return;
                }
                webView.evaluateJavascript(
                        "(typeof window.miniComposeShare === 'function')"
                                + " ? window.miniComposeShare(" + json + ") : -1",
                        new ValueCallback<String>() {
                            @Override
                            public void onReceiveValue(String value) {
                                boolean ok = value != null && !"null".equals(value) && !"-1".equals(value);
                                ShareSender.toast(MainActivity.this,
                                        ok ? UiText.t("已放入输入框") : UiText.t("页面还没更新，请重启 DSH 后重试"));
                            }
                        });
            }
        });
    }

    /**
     * 锁屏提醒的前提：系统不能把本应用冻结在后台（2026-11-06 真机结论）。
     * 荣耀实测：不放行时前台服务还在、通知也在，但连接被挂起，审批收不到。
     * 首次进主界面提醒一次；后台连接反复失败时点通知进来，force=true 再提醒一次。
     */
    private void explainBackground(boolean force) {
        if (Build.VERSION.SDK_INT < 23) {
            return;
        }
        SharedPreferences prefs = getSharedPreferences("mini.prefs", MODE_PRIVATE);
        if (!force && prefs.getBoolean("backgroundHintShown", false)) {
            return;
        }
        prefs.edit().putBoolean("backgroundHintShown", true).apply();
        new AlertDialog.Builder(this)
                .setTitle(AppLocale.t(this, UiText.t("锁屏提醒需要一项系统设置"), "Background permission needed for lock-screen alerts"))
                .setMessage(AppLocale.t(this,
                        "国产手机默认会冻结后台应用，锁屏后就收不到审批提醒。\n\n"
                                + UiText.t("请在系统的「电池 → 应用启动管理」里把「DSH Everywhere」改成")
                                + UiText.t("允许后台活动；点「去设置」会打开本应用的详情页。"),
                        "Android OEMs often freeze background apps when locked, preventing approval alerts.\n\n"
                                + "Allow background activity for DSH Everywhere under Battery / App launch settings. Tap Settings to open App Info."))
                .setPositiveButton(AppLocale.t(this, UiText.t("去设置"), "Settings"), (dialog, which) -> openBatterySettings())
                .setNegativeButton(AppLocale.t(this, UiText.t("知道了"), "Got it"), null)
                .show();
    }

    private void openBatterySettings() {
        // 2026-11-06 真机：荣耀不认 REQUEST_IGNORE_BATTERY_OPTIMIZATIONS（能解析但页面立刻关掉），
        // 应用详情页则一定存在。所以直接开详情页，用户从那里进「电池 / 耗电管理」。
        try {
            startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:" + getPackageName())));
        } catch (Exception ignored) {
            // 连详情页都打不开就什么也不做，别让用户卡在一个空对话框上。
        }
    }

    /**
     * 被"亮屏"通知叫起来时（2026-11-10）：
     * 允许在有锁屏时把自己显示出来，并把熄着的屏幕点亮。
     *
     * **只是亮屏 + 显示，不是解锁**——有密码的话仍然停在锁屏上，用户得自己滑开。
     */
    private void applyWakeIntent(android.content.Intent intent) {
        if (intent == null || !intent.getBooleanExtra("wakeup", false)) {
            return;
        }
        if (android.os.Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        } else {
            getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                    | android.view.WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
        }
        intent.removeExtra("wakeup");
    }

    @Override
    protected void onResume() {
        reloadVaultIfChanged();
        refreshAddressesIfStale();
        super.onResume();
        isResumed = true;
        // 回到前台时重新按地址池顺序探测；网络切换后的首次操作不会长期困在旧地址。
        if (addressPool != null) {
            probeAddresses();
        }
        if (poller != null && loadedBase != null) {
            startPolling(loadedBase);
        }
        // 回到前台：如果刚才有"被系统拦住"的说明没来得及讲，现在弹出来。
        if (pendingGuide != null) {
            final String text = pendingGuide;
            pendingGuide = null;
            new android.app.AlertDialog.Builder(this)
                    .setTitle(AppLocale.t(this, UiText.t("打开 App 被系统拦住了"), "App launch blocked by system"))
                    .setMessage(text)
                    .setPositiveButton(AppLocale.t(this, UiText.t("知道了"), "OK"), null)
                    .show();
        }
        // 回前台：前台轮询接手，长连接让位——两条同时跑只会重复提醒。
        MiniForegroundService.stop(this);
        // 桥的心跳也从服务手里收回界面这边（2026-11-09 加固）。
        applyBridgeArm();
    }

    @Override
    protected void onPause() {
        super.onPause();
        isResumed = false;
        // 退到后台就停轮询；改由前台服务保持一条推送连接，否则锁屏后什么都收不到。
        final boolean taskRunning = poller != null && poller.taskRunning();
        if (poller != null) {
            poller.stop();
        }
        /* 退到后台时**一律接过后台盯着**（2026-11-09 用户要求）。
         *
         * 原来只在"页面已经知道有任务在跑"时才接过去。可真实的使用顺序偏偏相反：
         * 发完一句话就锁屏——那一刻页面还没收到"开始跑"的状态，于是服务根本没启动，
         * 任务跑完了也没有任何通知。这正是"通知从来不弹"的真正原因。
         *
         * 现在的分工：壳这边不判断，交给服务自己判断——它先盯着，**看到有任务在跑就继续盯，
         * 一直没任务就几分钟后自己收摊**（它那条常驻通知是 MIN 级，不占状态栏）。
         */
        if (loadedBase != null && credentials != null) {
            // 把桥的心跳一起交给服务：界面可能被系统回收，心跳不能跟着断。
            MiniForegroundService.start(this, loadedBase, credentials.deviceCredential(), bridgeArmed());
        } else {
            MiniForegroundService.stop(this);
        }
        // 界面这边先停掉自己那条，免得同一台手机开两条心跳。
        if (bridgeArmed()) {
            bridgePoller.stop();
        }
        if (taskRunning) {
            // 页面此刻确实在跑：什么都不用额外做，服务接上了就会等到它结束。
        }
    }

    /**
     * 用户此刻是否正看着这一页：应用在最前面、屏幕也亮着（2026-11-08）。
     *
     * 只按 onResume/onPause 判断不够——屏幕自动熄掉时 Activity 不会暂停，
     * 那时人已经走了，却仍被当成"在看着"，于是什么提醒都不发。
     */
    private boolean userIsLooking() {
        if (!isResumed) {
            return false;
        }
        android.os.PowerManager pm = (android.os.PowerManager) getSystemService(POWER_SERVICE);
        return pm == null || pm.isInteractive();
    }

    /** 屏幕亮起/熄灭：熄屏后要把后台连接顶上，亮屏且在前台就撤掉。 */
    private final android.content.BroadcastReceiver screenReceiver =
            new android.content.BroadcastReceiver() {
                @Override
                public void onReceive(android.content.Context context, Intent intent) {
                    boolean on = Intent.ACTION_SCREEN_ON.equals(intent.getAction());
                    if (!on) {
                        startBackgroundServiceIfTaskRunning();
                    } else if (isResumed) {
                        MiniForegroundService.stop(MainActivity.this);
                    }
                }
            };

    private void startBackgroundServiceIfTaskRunning() {
        boolean taskRunning = poller != null && poller.taskRunning();
        if (taskRunning && loadedBase != null && credentials != null) {
            try {
                MiniForegroundService.start(this, loadedBase, credentials.deviceCredential());
            } catch (RuntimeException e) {
                // 安卓 14 起对「从后台拉起前台服务」管得严，被拒时不能让整个 App 崩掉：
                // 退回到前台轮询那条路，通知会晚一点，但不会没有（2026-11-08）。
            }
        }
    }

    private void probeAddresses() {
        if (probing || destroyed || addressPool == null) {
            return;
        }
        // 内核还在启动：这时的探测必然失败（代理还没挂上），
        // 让它跑只会把线路换成别的、并在 tailnet 地址上留一个错误页（2026-11-08）。
        if (tailNetStarting) {
            return;
        }
        // 内置 Tailscale 已连上、并且用户选的就是 tailnet 线路：这就是他要的路，
        // 不再去探测别的线路。否则内网地址会经隧道「同样可达」而被抢走首选，
        // 代理也会因为切到非 tailnet 地址被撤掉（2026-11-08 实测踩到）。
        final String chosen = Connections.preferred(this);
        if (chosen != null && Net.isTailnetAddress(chosen) && holdsTailnetLine()) {
            enableTailProxy(new Runnable() {
                @Override
                public void run() {
                    selectAddress(chosen);
                }
            });
            return;
        }
        probing = true;
        final String deviceCredential = credentials.deviceCredential();
        final String preferred = Connections.preferred(this);
        Thread thread = new Thread(new Runnable() {
            @Override
            public void run() {
                // 用户在「连接」里指定过线路：先试它。不通再退回自动探测，
                // 所以挑错了最多慢一次，不会连不上（2026-11-07）。
                if (preferred != null && preferredInPool(preferred) && probeOnce(preferred, deviceCredential)) {
                    mainHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            if (destroyed) {
                                return;
                            }
                            probing = false;
                            selectAddress(preferred);
                        }
                    });
                    return;
                }
                final int[] lastStatus = {0};
                final java.util.List<String> alive = new java.util.ArrayList<String>();
                final AddressPool.ProbeResult result = addressPool.probe(new AddressPool.Prober() {
                    @Override
                    public boolean probe(String baseUrl) {
                        try {
                            Net.Response response = Net.get(
                                    baseUrl + "/mini/api/version", deviceCredential);
                            lastStatus[0] = response.status;
                            if (response.isSuccess()) {
                                alive.add(baseUrl);
                            }
                            return response.isSuccess();
                        } catch (IOException e) {
                            return false;
                        }
                    }
                });
                touchAddresses(alive);
                mainHandler.post(new Runnable() {
                    @Override
                    public void run() {
                        if (destroyed) {
                            return;
                        }
                        probing = false;
                        if (result.alreadyProbing) {
                            return;
                        }
                        if (result.current != null) {
                            probeRetries = 0;
                            selectAddress(result.current.baseUrl);
                        } else if (probeRetries < PROBE_RETRY_LIMIT) {
                            // 三条线路里常有两条本来就不可达（出门在外时内网必然不通），
                            // 探一次没成不代表真断——隔两秒再探，最多两轮。
                            probeRetries++;
                            mainHandler.postDelayed(new Runnable() {
                                @Override
                                public void run() {
                                    if (!destroyed) {
                                        probeAddresses();
                                    }
                                }
                            }, PROBE_RETRY_DELAY_MS);
                        } else if (loadedBase == null) {
                            probeRetries = 0;
                            // 401 说明"路通了、但凭据不认"——这跟网络不通是两回事，
                            // 让人去查网络只会白跑（2026-11-29 真机：三路全 401，却一句话都没说清）。
                            if (lastStatus[0] == 401 || lastStatus[0] == 403) {
                                showPageMessage(UiText.t("这台手机的配对已失效"),
                                        AppLocale.pick("电脑回应「凭据不认」（HTTP " + lastStatus[0] + "）。",
                                        "The computer rejected the credential (HTTP " + lastStatus[0] + ").")
                                                + UiText.t("多半是插件改名/搬过配置，旧凭据没跟过来。")
                                                + UiText.t("请回电脑上刷新二维码，再在 App 的「连接 → 重新配对」里扫一次。"),
                                        true);
                            } else {
                                showPageMessage(UiText.t("暂时连不上电脑"),
                                        UiText.t("内网、Tailscale 和固定地址都探测失败。请检查电脑端服务与手机网络，再点下面的「重新探测」。"),
                                        true);
                            }
                        } else {
                            Toast.makeText(MainActivity.this,
                                    UiText.t("所有配对地址暂时都不可用，请稍后重试。"), Toast.LENGTH_LONG).show();
                        }
                    }
                });
            }
        }, "mini-address-probe");
        thread.start();
    }


    /**
     * 设置页「连接」的数据源（2026-11-07）。
     *
     * 页面在手机壳里运行时才会挂上这个接口，所以网页端拿不到它，也就不用担心
     * 桌面浏览器里冒出一个只给 App 用的东西。方法都在 JS 线程被调用，
     * 凡是碰界面、改凭据的都丢回主线程。
     */
    private final class ConnectionBridge {
        /** 「多台电脑」清单：当前置顶，其余按上次使用时间倒序（2026-12-09）。 */
        @JavascriptInterface
        public String computers() {
            JSONObject root = new JSONObject();
            try {
                if (vault == null) {
                    root.put("ok", true);
                    root.put("activeId", "");
                    root.put("items", new JSONArray());
                    return root.toString();
                }
                Vault.Computer active = vault.active();
                root.put("ok", true);
                root.put("activeId", active == null ? "" : active.id);
                JSONArray items = new JSONArray();
                for (Vault.Computer one : vault.ordered()) {
                    JSONObject item = new JSONObject();
                    item.put("id", one.id);
                    item.put("name", one.name);
                    item.put("current", active != null && one.id.equals(active.id));
                    Vault.Address selected = one.selectedAddress();
                    item.put("url", selected == null ? "" : selected.url);
                    item.put("kind", selected == null ? "" : selected.kind);
                    item.put("label", selected == null ? "" : Connections.labelOf(MainActivity.this, selected.kind));
                    item.put("lastUsedAt", one.lastUsedAt);
                    // 同一类地址只显示一条（正在用的那条优先）：台电脑底下可能攒着几十条
                    // 过期的一次性隧道，全列出来没法看（2026-12-09 用户截图）。
                    java.util.LinkedHashMap<String, Vault.Address> bySlot = new java.util.LinkedHashMap<>();
                    java.util.LinkedHashMap<String, Vault.Address> stale = new java.util.LinkedHashMap<>();
                    long now = System.currentTimeMillis();
                    for (Vault.Address address : one.addresses) {
                        String slot = Connections.slotOf(address.kind);
                        boolean isSelected = selected != null && selected.id().equals(address.id());
                        boolean isLoaded = address.url.equals(loadedBase);
                        if (!isSelected && !isLoaded && address.stale(now)) {
                            if (!stale.containsKey(slot)) {
                                stale.put(slot, address);
                            }
                            continue;
                        }
                        Vault.Address prev = bySlot.get(slot);
                        if (prev == null || isSelected) {
                            bySlot.put(slot, address);
                        }
                    }
                    JSONArray addresses = new JSONArray();
                    for (Vault.Address address : bySlot.values()) {
                        addresses.put(addressRow(address, selected));
                    }
                    JSONArray more = new JSONArray();
                    for (Vault.Address address : stale.values()) {
                        more.put(addressRow(address, selected));
                    }
                    item.put("more", more);
                    item.put("addresses", addresses);
                    // 这台电脑认得、但还没配的线路（2026-12-12）：展开就能逐条去配。
                    // 已配的那条不重复列——它就在上面的地址列表里。
                    JSONArray slots = new JSONArray();
                    java.util.Set<String> configuredSlots = new java.util.HashSet<>();
                    for (Vault.Address address : one.addresses) {
                        configuredSlots.add(Connections.slotOf(address.kind));
                    }
                    for (String slot : SLOT_KINDS) {
                        if (configuredSlots.contains(slot)) {
                            continue;
                        }
                        JSONObject slotRow = new JSONObject();
                        slotRow.put("kind", slot);
                        slotRow.put("label", Connections.labelOf(MainActivity.this, slot));
                        slots.put(slotRow);
                    }
                    item.put("slots", slots);
                    items.put(item);
                }
                root.put("items", items);
            } catch (org.json.JSONException e) {
                return "{\"ok\":false}";
            }
            return root.toString();
        }

        /** 切到某台电脑（成功会重载页面）。 */
        @JavascriptInterface
        public String useMachine(final String computerId) {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    useComputer(computerId);
                }
            });
            return "ok";
        }

        /** 在某台电脑里换地址：只改那台的选择，然后按它加载。 */
        @JavascriptInterface
        public String pick(final String computerId, final String addressId) {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    if (vault == null) {
                        return;
                    }
                    Vault.Computer computer = vault.byId(computerId);
                    if (computer == null) {
                        return;
                    }
                    Vault.Address address = computer.address(addressId);
                    if (address == null) {
                        return;
                    }
                    vault.selectAddress(computerId, addressId);
                    if (computerId.equals(vault.activeComputerId)) {
                        saveVaultQuietly();
                        applyActive();
                        selectAddress(address.url);
                    } else {
                        saveVaultQuietly();
                    }
                }
            });
            return "ok";
        }

        /** 改名：WebView 没有原生 prompt，这里自己弹一个带输入框的对话框。 */
        @JavascriptInterface
        public String askRename(final String computerId, final String current) {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    if (destroyed || vault == null) {
                        return;
                    }
                    Vault.Computer target = vault.byId(computerId);
                    if (target == null) {
                        return;
                    }
                    MiniDialog.rename(MainActivity.this, target.name, new MiniDialog.OnRename() {
                        @Override
                        public void onRename(String name) {
                            renameComputer(computerId, name);
                            refreshConnUi();
                            toastOnUi(UiText.t("已改名为「") + name + UiText.t("」。"));
                        }
                    });
                }
            });
            return "ok";
        }

        /** 删除前的确认也走原生对话框：只删本机保存项，不动电脑端。 */
        @JavascriptInterface
        public String askRemove(final String computerId) {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    if (destroyed || vault == null) {
                        return;
                    }
                    final Vault.Computer target = vault.byId(computerId);
                    if (target == null) {
                        return;
                    }
                    MiniDialog.remove(MainActivity.this, target.name, new MiniDialog.OnRemove() {
                        @Override
                        public void onRemove() {
                            String name = target.name;
                            boolean wasActive = target.id.equals(vault == null ? "" : vault.activeComputerId);
                            int left = vault == null ? 0 : vault.computers.size();
                            removeComputer(computerId);
                            refreshConnUi();
                            if (left <= 1) {
                                toastOnUi(UiText.t("已删除「") + name + UiText.t("」。需要使用时，可以扫码添加一台电脑。"));
                            } else if (wasActive) {
                                toastOnUi(UiText.t("已删除「") + name + UiText.t("」。请选择下一台要使用的电脑。"));
                            } else {
                                toastOnUi(UiText.t("已删除「") + name + UiText.t("」。"));
                            }
                        }
                    });
                }
            });
            return "ok";
        }

        @JavascriptInterface
        public String add() {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    addComputer();
                }
            });
            return "ok";
        }

        public String state() {
            JSONObject root = new JSONObject();
            try {
                root.put("current", loadedBase == null ? "" : loadedBase);
                JSONArray items = new JSONArray();
                // 先按固定槽位排（2026-11-07 用户要求）：清空的那条仍然占一个位置，
                // 显示成「未配置」，随时能重新填。
                java.util.Set<String> usedSlots = new java.util.HashSet<>();
                for (String slot : SLOT_KINDS) {
                    AddressPool.Entry found = null;
                    for (AddressPool.Entry entry : credentials.addresses) {
                        if (slot.equals(Connections.slotOf(entry.type))) {
                            found = entry;
                            break;
                        }
                    }
                    usedSlots.add(slot);
                    JSONObject item = new JSONObject();
                    item.put("kind", slot);
                    item.put("label", Connections.labelOf(MainActivity.this, slot));
                    item.put("url", found == null ? "" : found.baseUrl);
                    item.put("type", found == null ? slot : found.type);
                    item.put("configured", found != null);
                    item.put("current", found != null && found.baseUrl.equals(loadedBase));
                    items.put(item);
                }
                // 槽位之外的（比如手动加的），原样附在后面。
                for (AddressPool.Entry entry : credentials.addresses) {
                    if (usedSlots.contains(Connections.slotOf(entry.type))) {
                        continue;
                    }
                    JSONObject item = new JSONObject();
                    item.put("kind", Connections.slotOf(entry.type));
                    item.put("label", Connections.labelOf(MainActivity.this, entry.type));
                    item.put("url", entry.baseUrl);
                    item.put("type", entry.type);
                    item.put("configured", true);
                    item.put("current", entry.baseUrl.equals(loadedBase));
                    items.put(item);
                }
                root.put("items", items);
                // 内置 Tailscale 的两件事，页面要用它们决定要不要提示「启动激活」：
                //   session   —— 账号/身份已经就位（登录过，不是没登录）
                //   connected —— 内核此刻在跑
                JSONObject tailnet = new JSONObject();
                tailnet.put("session", TailNet.hasSession(MainActivity.this));
                tailnet.put("connected", TailNet.isConnected());
                root.put("tailnet", tailnet);
            } catch (JSONException e) {
                return "{}";
            }
            return root.toString();
        }

        @JavascriptInterface
        public String use(String url) {
            if (url == null || url.isEmpty()) {
                return "err:地址为空";
            }
            final String target = url;
            Connections.setPreferred(MainActivity.this, target);
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    if (!destroyed) {
                        selectAddress(target);
                    }
                }
            });
            return "ok";
        }

        @JavascriptInterface
        public String add(String url) {
            if (url == null || url.trim().isEmpty()) {
                return "err:先把地址填上";
            }
            try {
                AddressPool.Entry entry = new AddressPool.Entry(url.trim(), "manual");
                for (AddressPool.Entry existing : credentials.addresses) {
                    if (existing.baseUrl.equals(entry.baseUrl)) {
                        return "err:这条线路已经在列表里了";
                    }
                }
                List<AddressPool.Entry> next = new ArrayList<>(credentials.addresses);
                next.add(entry);
                return saveAddresses(next);
            } catch (IllegalArgumentException e) {
                String reason = e.getMessage();
                return "err:" + (reason == null ? UiText.t("地址格式不对") : reason);
            }
        }

        @JavascriptInterface
        public String remove(String url) {
            if (url == null || url.isEmpty()) {
                return "err:地址为空";
            }
            List<AddressPool.Entry> next = new ArrayList<>();
            boolean removed = false;
            for (AddressPool.Entry entry : credentials.addresses) {
                if (entry.baseUrl.equals(url)) {
                    removed = true;
                    continue;
                }
                next.add(entry);
            }
            if (!removed) {
                return "err:没找到这条线路";
            }
            if (next.isEmpty()) {
                return "err:至少要留一条线路";
            }
            if (url.equals(Connections.preferred(MainActivity.this))) {
                Connections.setPreferred(MainActivity.this, null);
            }
            return saveAddresses(next);
        }

        /** 兼容旧调用：检查当前这台。 */
        @JavascriptInterface
        public String probe() {
            Vault.Computer active = vault == null ? null : vault.active();
            return active == null ? "err:没有电脑" : probeFor(active.id);
        }

        /** 展开哪台就并行检查哪台；每种线路最多一条，避免历史地址攒成几十条后全扫。 */
        @JavascriptInterface
        public String probeFor(String computerId) {
            final Vault.Computer target = vault == null ? null : vault.byId(computerId);
            if (target == null) return "err:没找到这台电脑";
            final String deviceCredential = target.deviceCredential();
            final Vault.Address selected = target.selectedAddress();
            java.util.LinkedHashMap<String, Vault.Address> bySlot = new java.util.LinkedHashMap<>();
            for (Vault.Address address : target.addresses) {
                String slot = Connections.slotOf(address.kind);
                boolean isSelected = selected != null && selected.id().equals(address.id());
                if (!bySlot.containsKey(slot) || isSelected) bySlot.put(slot, address);
            }
            for (final Vault.Address entry : bySlot.values()) {
                Thread thread = new Thread(new Runnable() {
                    @Override
                    public void run() {
                        final boolean reachable = reachableQuick(entry.url, deviceCredential);
                        mainHandler.post(new Runnable() {
                            @Override
                            public void run() {
                                if (destroyed || webView == null) return;
                                if (reachable) {
                                    // 归属按被展开的电脑，不按当前电脑；失败绝不写时间。
                                    vault.touchAddress(target.id, entry.url, System.currentTimeMillis());
                                    saveVaultQuietly();
                                }
                                webView.evaluateJavascript(
                                        "window.miniConnStatus && window.miniConnStatus("
                                                + org.json.JSONObject.quote(entry.url) + "," + reachable + ")", null);
                            }
                        });
                    }
                }, "mini-line-probe");
                thread.start();
            }
            return "ok";
        }

        /** 打开某条线路的配置页；空字符串表示添加新地址。 */
        @JavascriptInterface
        public String config(String url, boolean current, String kind) {
            final String target = url == null ? "" : url;
            final boolean isCurrent = current;
            final String slot = kind == null ? "" : kind;
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    if (destroyed) {
                        return;
                    }
                    Intent intent = new Intent(MainActivity.this, LineConfigActivity.class);
                    if (!target.isEmpty()) {
                        intent.putExtra(LineConfigActivity.EXTRA_URL, target);
                    }
                    intent.putExtra(LineConfigActivity.EXTRA_CURRENT, isCurrent);
                    intent.putExtra(LineConfigActivity.EXTRA_KIND, slot);
                    startActivityForResult(intent, REQUEST_LINE_CONFIG);
                }
            });
            return "ok";
        }

        /**
         * 给**指定的那台电脑**配一条线路（2026-12-12）。
         *
         * 和上面的 config() 的差别只有一处：带上是哪一台。多台电脑之后，"加一条线路"
         * 到底加到谁身上必须说清楚——不说清楚就会把 A 的地址塞进 B 里。
         */
        @JavascriptInterface
        public String configFor(String machineId, String url, boolean current, String kind) {
            final String target = url == null ? "" : url;
            final boolean isCurrent = current;
            final String slot = kind == null ? "" : kind;
            final String machine = machineId == null ? "" : machineId;
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    if (destroyed) {
                        return;
                    }
                    Intent intent = new Intent(MainActivity.this, LineConfigActivity.class);
                    if (!target.isEmpty()) {
                        intent.putExtra(LineConfigActivity.EXTRA_URL, target);
                    }
                    intent.putExtra(LineConfigActivity.EXTRA_CURRENT, isCurrent);
                    intent.putExtra(LineConfigActivity.EXTRA_KIND, slot);
                    intent.putExtra(LineConfigActivity.EXTRA_MACHINE, machine);
                    startActivityForResult(intent, REQUEST_LINE_CONFIG);
                }
            });
            return "ok";
        }

        /** 增删之后把凭据与地址池一起换掉，重启后仍然是这一份。 */
        private String saveAddresses(List<AddressPool.Entry> next) {
            try {
                PairingStore.Credentials updated = credentials.withAddresses(next);
                new PairingStore(MainActivity.this).save(updated);
                credentials = updated;
                if (!preferredInPool(String.valueOf(Connections.preferred(MainActivity.this)))) {
                    Connections.setPreferred(MainActivity.this, null);
                }
                addressPool = new AddressPool(updated.addresses);
                return "ok";
            } catch (GeneralSecurityException | IOException e) {
                return "err:保存失败，请重试";
            }
        }
    }

    /**
     * 回到前台时重读账本（2026-12-09）：去配对页走一趟回来，可能多了一台电脑、
     * 也可能当前这台换了地址。读到的当前地址与页面正在用的不同就切过去。
     */
    private void reloadVaultIfChanged() {
        try {
            Vault fresh = new PairingStore(this).loadVault();
            if (fresh == null) {
                return;
            }
            String before = vault == null || vault.active() == null ? "" : vault.active().id;
            vault = fresh;
            applyActive();
            Vault.Computer active = vault.active();
            Vault.Address address = active == null ? null : active.selectedAddress();
            if (address != null && !address.url.equals(loadedBase)) {
                selectAddress(address.url);
            }
        } catch (GeneralSecurityException | IOException e) {
            // 读不到就继续用内存里那份，不把当前页面弄没。
            android.util.Log.w("DSH", "重读多台电脑失败：" + e.getMessage());
        }
    }

    /** 改完名字/删完电脑后让设置页里的连接块重画一次。 */
    private void refreshConnUi() {
        if (webView == null) {
            return;
        }
        webView.post(new Runnable() {
            @Override
            public void run() {
                webView.evaluateJavascript(
                        "window.__miniConnRefresh&&window.__miniConnRefresh()", null);
            }
        });
    }

    /** 把账本里"当前那台"同步成界面与网络层在用的那份。 */
    private void applyActive() {
        if (vault == null) {
            return;
        }
        Vault.Computer active = vault.active();
        if (active == null) {
            credentials = null;
            return;
        }
        credentials = PairingStore.credentialsOf(active);
        addressPool = new AddressPool(credentials.addresses);
        Vault.Address address = active.selectedAddress();
        Connections.setPreferred(this, address == null ? null : address.url);
    }

    private void saveVaultQuietly() {
        if (vault == null) {
            return;
        }
        try {
            new PairingStore(this).saveVault(vault);
        } catch (GeneralSecurityException | IOException e) {
            // 落盘失败不阻断当前这次切换：内存里的账本仍然可用，下次操作会再试。
            android.util.Log.w("DSH", "保存多台电脑失败：" + e.getMessage());
        }
    }

    private static final int TARGET_OK = 0;
    private static final int TARGET_DENIED = 1;
    private static final int TARGET_UNREACHABLE = 2;

    /** 切换前的连通性预检：三种结论分开，后面才能说人话（2026-12-09）。 */
    private int probeComputer(Vault.Computer computer) {
        Vault.Address address = computer.selectedAddress();
        if (address == null || address.url.isEmpty()) {
            return TARGET_UNREACHABLE;
        }
        try {
            Net.Response res = Net.getLong(address.url + "/mini/api/version",
                    computer.deviceCredential(), 5000);
            if (res.status == 401 || res.status == 403) {
                return TARGET_DENIED;
            }
            return res.isSuccess() ? TARGET_OK : TARGET_UNREACHABLE;
        } catch (IOException e) {
            return TARGET_UNREACHABLE;
        }
    }

    /**
     * 切到另一台电脑：**先预检、成功了才切**（2026-12-09）。
     *
     * 连不上就留在原来那台，不把页面清掉；401 单独说，提醒回电脑重新扫码。
     */
    private void useComputer(final String computerId) {
        if (vault == null) {
            return;
        }
        final Vault.Computer target = vault.byId(computerId);
        if (target == null) {
            return;
        }
        Vault.Address address = target.selectedAddress();
        if (address == null || address.url.isEmpty()) {
            toastOnUi(UiText.t("这台电脑还没保存地址，先点开它配一条。"));
            return;
        }
        Vault.Computer current = vault.active();
        final String currentName = current == null ? UiText.t("原来的电脑") : current.name;
        toastOnUi(UiText.t("正在连接「") + target.name + UiText.t("」…"));
        final String targetName = target.name;
        new Thread(new Runnable() {
            @Override
            public void run() {
                final int verdict = probeComputer(target);
                mainHandler.post(new Runnable() {
                    @Override
                    public void run() {
                        if (destroyed) {
                            return;
                        }
                        if (verdict == TARGET_DENIED) {
                            toastOnUi(UiText.t("这台电脑不再接受本手机的配对信息。请在它上面重新打开二维码再扫一次；其它电脑不受影响。"));
                            return;
                        }
                        if (verdict == TARGET_UNREACHABLE) {
                            toastOnUi(UiText.t("现在连不上「") + targetName
                                    + UiText.t("」。你仍在「") + currentName + UiText.t("」，原有设置没有改变。"));
                            return;
                        }
                        vault.switchTo(computerId);
                        target.lastUsedAt = System.currentTimeMillis();
                        saveVaultQuietly();
                        applyActive();
                        Vault.Address chosen = target.selectedAddress();
                        if (chosen != null) {
                            selectAddress(chosen.url);
                        }
                        toastOnUi(UiText.t("已切换到「") + targetName + UiText.t("」。"));
                    }
                });
            }
        }, "mini-precheck").start();
    }

    private void removeComputer(final String computerId) {
        if (vault == null) {
            return;
        }
        Vault.Computer target = vault.byId(computerId);
        if (target == null) {
            return;
        }
        boolean wasActive = target.id.equals(vault.activeComputerId);
        vault.remove(computerId);
        saveVaultQuietly();
        if (vault.computers.isEmpty()) {
            startActivity(new Intent(this, PairActivity.class));
            finish();
            return;
        }
        if (wasActive || vault.active() == null) {
            vault.switchTo(vault.computers.get(0).id);
            saveVaultQuietly();
            applyActive();
            Vault.Address address = vault.active().selectedAddress();
            if (address != null) {
                selectAddress(address.url);
            }
        }
    }

    private void renameComputer(final String computerId, final String name) {
        if (vault == null) {
            return;
        }
        vault.rename(computerId, name);
        saveVaultQuietly();
    }

    /** 扫码添加一台：不会覆盖已有电脑（save() 按身份 upsert）。 */
    private void addComputer() {
        startActivity(new Intent(this, PairActivity.class));
    }

    /** 地址列表里的一行（供「多台电脑」清单与「更多地址」共用）。 */
    private JSONObject addressRow(Vault.Address address, Vault.Address selected) throws org.json.JSONException {
        JSONObject row = new JSONObject();
        row.put("id", address.id());
        row.put("type", address.kind);
        row.put("kind", Connections.slotOf(address.kind));
        row.put("label", Connections.labelOf(this, address.kind));
        row.put("url", address.url);
        row.put("selected", selected != null && selected.id().equals(address.id()));
        row.put("lastOkAt", address.lastOkAt);
        return row;
    }

    /** 刚连上的地址记一笔时间，定期清理靠它判断"这条还用不用得着"。 */
    private void touchAddresses(java.util.Collection<String> urls) {
        if (vault == null || urls == null || urls.isEmpty()) {
            return;
        }
        Vault.Computer active = vault.active();
        if (active == null) {
            return;
        }
        long now = System.currentTimeMillis();
        for (String url : urls) {
            vault.touchAddress(active.id, url, now);
        }
        saveVaultQuietly();
    }

    private boolean preferredInPool(String url) {
        for (AddressPool.Entry entry : credentials.addresses) {
            if (entry.baseUrl.equals(url)) {
                return true;
            }
        }
        return false;
    }

    /**
     * 判断一条地址是不是真的「我们自己那台电脑」（2026-11-07）。
     *
     * 早先只连端口，结果闹了个笑话：没装 Tailscale 的手机上，
     * desktop-xxx.ts.net 被本机 VPN 客户端解析成了公网地址，端口有人应答，
     * 圆点就绿了——那不是我们的服务。所以这里真的去问一次版本接口，
     * 只有它按我们的约定回话，才算这条线通。
     *
     * 超时压得比正常请求短：圆点是「大致能用」的提示，不该让界面等十几秒。
     */
    private static boolean reachableQuick(String baseUrl, String deviceCredential) {
        java.net.HttpURLConnection connection = null;
        try {
            // 走 Net.open：tailnet 地址要过内置内核的代理，否则清单上的圆点
            // 永远红着，明明页面已经能打开（2026-11-08 用户反馈）。
            connection = Net.open(baseUrl + "/mini/api/version");
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(2500);
            connection.setReadTimeout(2500);
            connection.setUseCaches(false);
            connection.setInstanceFollowRedirects(false);
            connection.setRequestProperty("X-Mini-Device", deviceCredential);
            int status = connection.getResponseCode();
            return status >= 200 && status < 300;
        } catch (Exception e) {
            return false;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    private boolean probeOnce(String baseUrl, String deviceCredential) {
        try {
            Net.Response response = Net.get(baseUrl + "/mini/api/version", deviceCredential);
            return response.isSuccess();
        } catch (IOException e) {
            return false;
        }
    }

    /**
     * 把 WebView 的流量切到内置内核的本地代理（2026-11-08）。
     *
     * 只挂代理、不加直连兜底：这个模式下我们要的就是「全部走隧道」，
     * 直连兜底会让本该走隧道的请求悄悄走公网，反而更难查。
     */
    private void enableTailProxy(final Runnable after) {
        if (webView == null) {
            if (after != null) after.run();
            return;
        }
        if (tailProxyOn) {
            if (after != null) after.run();
            return;
        }
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
            Toast.makeText(this, UiText.t("这个系统不支持给应用内网页设代理，内置 Tailscale 用不了。"),
                    Toast.LENGTH_LONG).show();
            if (after != null) after.run();
            return;
        }
        ProxyConfig config = new ProxyConfig.Builder()
                .addProxyRule(TailNet.PROXY_HOST + ":" + TailNet.PROXY_PORT)
                .build();
        pendingAfterProxy = after;
        ProxyController.getInstance().setProxyOverride(config, mainHandler::post, new Runnable() {
            @Override
            public void run() {
                tailProxyOn = true;
                Net.setTailnetProxy(new java.net.Proxy(java.net.Proxy.Type.HTTP,
                        new java.net.InetSocketAddress(TailNet.PROXY_HOST, TailNet.PROXY_PORT)));
                Log.i("MiniTailProxy", UiText.t("代理已设到 ") + TailNet.PROXY_HOST + ":" + TailNet.PROXY_PORT);
                Runnable next = pendingAfterProxy;
                pendingAfterProxy = null;
                if (next != null) {
                    next.run();
                }
            }
        });
    }

    /**
     * 切到 tailnet 线路前，确认内置内核在跑（2026-11-08）。
     *
     * 内核是应用进程的子进程，进程被杀、或者用户之前切到别的线路，
     * 它都可能已经没了；这时只设代理会让页面直接报「无法访问」。
     */
    /**
     * 等隧道真的能走通再打开页面（2026-11-08）。
     *
     * 后端说「已连接」不等于第一包就通得过：刚连上时还要选路径（直连或中继），
     * 这期间发出去的第一个请求会失败。启动即加载页面就会撞上它，页面停在一个
     * 错误页上再也回不来。
     */
    private void whenTailnetReachable(final Runnable after) {
        final String target = Connections.preferred(this);
        if (target == null || target.isEmpty()) {
            after.run();
            return;
        }
        final String credential = credentials == null ? "" : credentials.deviceCredential();
        new Thread(new Runnable() {
            @Override
            public void run() {
                for (int i = 0; i < 20; i++) {
                    try {
                        Net.Response response = Net.get(target + "/mini/api/version", credential);
                        if (response.isSuccess() || response.status == 401 || response.status == 403) {
                            break; // 通了（401/403 也说明服务端在答话）
                        }
                    } catch (IOException ignored) {
                        // 再等一秒重试。
                    }
                    try {
                        Thread.sleep(1000);
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        break;
                    }
                }
                mainHandler.post(after);
            }
        }, "mini-tailnet-ready").start();
    }

    /** 现在是不是该由内置线路说了算：正在启动，或者已经连上，都算。 */
    private boolean holdsTailnetLine() {
        return !tailNetGivenUp && (tailNetStarting || TailNet.isConnected());
    }

    private void ensureTailNetThen(final Runnable after) {
        if (TailNet.isConnected()) {
            cancelTailNetIdleStop();
            enableTailProxy(after);
            return;
        }
        if (!TailNet.hasSession(this)) {
            Toast.makeText(this, UiText.t("这条线路要用内置 Tailscale，先在它的配置页填授权密钥。"),
                    Toast.LENGTH_LONG).show();
            if (after != null) after.run();
            return;
        }
        Toast.makeText(this, UiText.t("正在启动内置 Tailscale……"), Toast.LENGTH_SHORT).show();
        cancelTailNetIdleStop();
        tailNetStarting = true;
        new Thread(new Runnable() {
            @Override
            public void run() {
                final String failure = TailNet.startBlocking(MainActivity.this);
                mainHandler.post(new Runnable() {
                    @Override
                    public void run() {
                        tailNetStarting = false;
                        if (destroyed) {
                            return;
                        }
                        if (failure != null) {
                            // 内核起不来就别硬往 tailnet 地址上撞：这一轮放弃内置线路，
                            // 退回自动探测，至少让用户还能用别的线路（2026-11-08）。
                            Toast.makeText(MainActivity.this,
                                    UiText.t("内置 Tailscale 没起来：") + failure, Toast.LENGTH_LONG).show();
                            tailNetGivenUp = true;
                            probeAddresses();
                            return;
                        }
                        enableTailProxy(new Runnable() {
                            @Override
                            public void run() {
                                whenTailnetReachable(after);
                            }
                        });
                    }
                });
            }
        }, "mini-tailnet-ensure").start();
    }

    /**
     * 离开内置线路后计时停内核（2026-11-08）。
     *
     * 内核是个常驻进程，一直跑着白耗电；但也不能切走就立刻停——用户常常是
     * 来回切着比一比。所以留五分钟宽限，期间切回来就撤销。
     */
    private final Runnable tailNetIdleStop = new Runnable() {
        @Override
        public void run() {
            if (destroyed || tailNetStarting) {
                return;
            }
            String chosen = Connections.preferred(MainActivity.this);
            if (chosen != null && Net.isTailnetAddress(chosen)) {
                return; // 又切回 tailnet 了，别停。
            }
            new Thread(new Runnable() {
                @Override
                public void run() {
                    Log.i("MiniTailNet", UiText.t("空闲超时，停掉内置内核"));
                    TailNet.stop();
                }
            }, "mini-tailnet-idle-stop").start();
        }
    };

    private void scheduleTailNetIdleStop() {
        mainHandler.removeCallbacks(tailNetIdleStop);
        mainHandler.postDelayed(tailNetIdleStop, TAILNET_IDLE_STOP_MS);
    }

    private void cancelTailNetIdleStop() {
        mainHandler.removeCallbacks(tailNetIdleStop);
    }

    /** 离开 tailnet 地址时把代理撤掉，免得别的线路被它挡住。 */
    private void disableTailProxy(Runnable after) {
        if (webView == null || !tailProxyOn) {
            if (after != null) after.run();
            return;
        }
        ProxyController.getInstance().clearProxyOverride(mainHandler::post, new Runnable() {
            @Override
            public void run() {
                tailProxyOn = false;
                Net.setTailnetProxy(null);
                if (after != null) {
                    after.run();
                }
            }
        });
    }

    /** 轮询只在前台跑；地址换一条就按新地址重开一轮。 */
    private void startPolling(String baseUrl) {
        if (poller == null) {
            poller = new PendingPoller(this, this::userIsLooking);
        }
        poller.stop();
        poller.start(baseUrl, credentials.deviceCredential());
    }

    /** Cookie 按 base URL 的主机隔离，所以每次换地址都必须重新写一次。 */
    /**
     * 拉一次最新的地址池并并入本地（2026-11-29）。
     *
     * 配对那一刻拿到的地址是**快照**：之后才配好的线路（自建中继、新开的隧道、换了域名）
     * 它永远不会知道，于是"电脑明明通着、App 却三路全失败"。这里在每次选中线路时
     * 顺手取一份最新地址池，只做**并集**（不删用户手动加的），有变化才落盘。
     */
    /** 上次成功更新地址池的时刻（2026-12-05）：用来判断"这份名单还新不新"。 */
    private static volatile long addressesRefreshedAt = 0L;

    /**
     * 回到前台时按需刷新地址池（2026-12-05）。
     *
     * 为什么不是每次打开设置页都问：那属于把简单的事做贵了。行业里的通行做法是
     * **缓存 + TTL + 失败再发现**——平时用缓存，过期了才后台核一次，连不上时立刻重来。
     * 这里取十分钟：够短，能跟上换网段/换域名；够长，正常使用几乎不产生请求。
     */
    private void refreshAddressesIfStale() {
        if (credentials == null || loadedBase == null || loadedBase.isEmpty()) {
            return;
        }
        long now = System.currentTimeMillis();
        if (now - addressesRefreshedAt < 10 * 60 * 1000L) {
            return;
        }
        addressesRefreshedAt = now;
        refreshAddressesFromServer(loadedBase);
    }

    private void refreshAddressesFromServer(final String baseUrl) {
        final PairingStore.Credentials snapshot = credentials;
        if (snapshot == null || baseUrl == null) {
            return;
        }
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    Net.Response res = Net.get(baseUrl + "/mini/api/addresses", snapshot.deviceCredential());
                    if (!res.isSuccess()) {
                        return;
                    }
                    org.json.JSONArray list = new org.json.JSONObject(res.body)
                            .optJSONArray("addresses");
                    if (list == null) {
                        return;
                    }
                    List<AddressPool.Entry> next = new ArrayList<AddressPool.Entry>(snapshot.addresses);
                    for (int i = 0; i < list.length(); i++) {
                        org.json.JSONObject one = list.optJSONObject(i);
                        if (one == null) {
                            continue;
                        }
                        String base = one.optString("url", "").trim();
                        while (base.endsWith("/")) {
                            base = base.substring(0, base.length() - 1);
                        }
                        if (base.isEmpty()) {
                            continue;
                        }
                        boolean known = false;
                        for (AddressPool.Entry entry : next) {
                            if (entry.baseUrl.equalsIgnoreCase(base)) {
                                known = true;
                                break;
                            }
                        }
                        if (known) {
                            continue;
                        }
                        try {
                            next.add(new AddressPool.Entry(base, one.optString("kind", "auto")));
                        } catch (IllegalArgumentException badUrl) {
                            // 服务端给的一条地址不合法：跳过它，别拖垮整次刷新。
                        }
                    }
                    // 一次性隧道每换一次网址就多一条，几个月下来会攒成一屏"公网"。
                    // 服务器这次报了几条，就只留这几条隧道；正在使用的那条无论如何保留。
                    java.util.Set<String> liveTunnels = new java.util.HashSet<>();
                    for (int i = 0; i < list.length(); i++) {
                        org.json.JSONObject one = list.optJSONObject(i);
                        String url = one == null ? "" : one.optString("url", "").trim();
                        while (url.endsWith("/")) {
                            url = url.substring(0, url.length() - 1);
                        }
                        if (!url.isEmpty() && "tunnel".equals(Connections.slotOf(one.optString("kind", "auto")))) {
                            liveTunnels.add(url);
                        }
                    }
                    boolean pruned = false;
                    if (!liveTunnels.isEmpty()) {
                        java.util.Iterator<AddressPool.Entry> it = next.iterator();
                        while (it.hasNext()) {
                            AddressPool.Entry entry = it.next();
                            if (!"tunnel".equals(Connections.slotOf(entry.type))) {
                                continue;
                            }
                            if (liveTunnels.contains(entry.baseUrl) || entry.baseUrl.equals(loadedBase)) {
                                continue;
                            }
                            it.remove();
                            pruned = true;
                        }
                    }
                    if (next.size() == snapshot.addresses.size() && !pruned) {
                        return;
                    }
                    final PairingStore.Credentials updated = snapshot.withAddresses(next);
                    new PairingStore(MainActivity.this).save(updated);
                    touchAddresses(java.util.Collections.singletonList(baseUrl));
                    mainHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            if (destroyed) {
                                return;
                            }
                            credentials = updated;
                            addressPool = new AddressPool(updated.addresses);
                        }
                    });
                } catch (Exception ignored) {
                    // 失败就清掉时间戳：下次回前台立刻再试一次，而不是干等十分钟。
                    addressesRefreshedAt = 0L;
                    // 地址池刷新是锦上添花：失败就沿用已有的池子，不打扰用户。
                }
            }
        }).start();
    }

    /**
     * 加密客户端从哪儿读钥匙：**只读当前这台，且每次现读**。
     *
     * 读到空串表示这台电脑没有启用加密（老配对）——客户端据此回 legacy，
     * 而不是自己编一把。钥匙字符串出了这个方法就只进加解密函数，不进日志。
     */
    private E2eeClient.Config e2eeConfig() {
        PairingStore.Credentials current = credentials;
        String base = loadedBase == null ? "" : loadedBase;
        if (current == null) {
            return new E2eeClient.Config("", "", base);
        }
        // 注意**不要把 baseUrl 也一起清空**：老配对（没有钥匙）要靠它被认成 legacy；
        // 地址也空着的话客户端只能报 unavailable，而 shim 只认 legacy 才放手，
        // 结果是老配对上每个请求都失败（2026-12-12 真机踩到）。
        return new E2eeClient.Config(current.e2eeRk, current.keyId, base);
    }

    private void selectAddress(final String baseUrl) {
        // 同样的理由：内置线路在用的时候，别让探测结果把它顶掉。
        final String chosen = Connections.preferred(this);
        if (chosen != null && Net.isTailnetAddress(chosen) && holdsTailnetLine()
                && !chosen.equals(baseUrl)) {
            return;
        }
        if (baseUrl.equals(loadedBase)) {
            return;
        }
        // 换地址＝换一个页面：上一页在途的加密请求与流全部作废。不清的话，
        // A 电脑的响应会写进 B 电脑的界面（钱的方案里专门点过这一条）。
        if (e2eeClient != null) {
            e2eeClient.cancelAll();
        }
        refreshAddressesFromServer(baseUrl);
        final int generation = ++loadGeneration;
        final CookieManager cookies = CookieManager.getInstance();
        StringBuilder cookie = new StringBuilder("dsh_mini_device=")
                .append(credentials.deviceCredential())
                // Path 必须是 `/`（2026-11-30 真机）：写成 `/mini` 时，页面自己能用，但镜像里的电脑端界面会去要 `/mini-remote/pairing`——那不在 `/mini` 底下，cookie 不带，服务端回 401，面板就显示成"这台电脑暂时没有手机能连上的地址"。
                .append("; Path=/; HttpOnly; SameSite=Lax");
        if (baseUrl.toLowerCase(Locale.ROOT).startsWith("https:")) {
            cookie.append("; Secure");
        }
        cookies.setCookie(baseUrl, cookie.toString(), new ValueCallback<Boolean>() {
            @Override
            public void onReceiveValue(Boolean accepted) {
                // setCookie 完成后先 flush，再加载页面，避免首请求抢在 Cookie 落盘前发出。
                mainHandler.post(new Runnable() {
                    @Override
                    public void run() {
                        if (destroyed || generation != loadGeneration) {
                            return;
                        }
                        cookies.flush();
                        final Runnable load = new Runnable() {
                            @Override
                            public void run() {
                                if (destroyed || generation != loadGeneration) {
                                    return;
                                }
                                loadedBase = baseUrl;
                                pageReady = false;
                                // 带上 app=1（2026-11-30）：网页端靠这个参数区分"我在 App 里"，不再靠 UA 猜——Edge 安卓也是 WebView 内核，UA 里同样有 "; wv"。
                                webView.loadUrl(baseUrl + "/mini/?app=1");
                                startPolling(baseUrl);
                                deliverPendingShare();
                            }
                        };
                        // tailnet 地址必须走内置内核的代理；其它地址要把代理撤掉，
                        // 否则一条不可达的隧道会把所有线路都拖死（2026-11-08）。
                        if (Net.isTailnetAddress(baseUrl)) {
                            ensureTailNetThen(load);
                        } else {
                            cancelTailNetIdleStop();
                            disableTailProxy(new Runnable() {
                                @Override
                                public void run() {
                                    scheduleTailNetIdleStop();
                                    load.run();
                                }
                            });
                        }
                    }
                });
            }
        });
    }

    private void showPageMessage(String title, String detail) {
        showPageMessage(title, detail, false);
    }

    /**
     * @param retryable true 时多一枚「重新探测」按钮（2026-11-29）。
     * 那一页原来是死路：三条线路都探失败就只能切走再切回来，用户没法在原地重试。
     */
    private void showPageMessage(String title, String detail, boolean retryable) {
        if (webView == null) {
            showFatalMessage(title + "。\n" + detail);
            return;
        }
        String button = retryable
                ? "<p style='margin-top:22px'><a href='dsh-retry://probe' "
                + "style='display:inline-block;padding:12px 22px;border-radius:10px;"
                + "background:#2f6bd8;color:#fff;text-decoration:none'>重新探测</a></p>"
                : "";
        String html = "<!doctype html><html><head><meta charset='utf-8'>"
                + "<meta name='viewport' content='width=device-width,initial-scale=1'></head>"
                + "<body style='font-family:sans-serif;padding:32px;line-height:1.7'>"
                + "<h2>" + title + "</h2><p>" + detail + "</p>" + button + "</body></html>";
        webView.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null);
    }

    private void showFatalMessage(String message) {
        TextView view = new TextView(this);
        view.setText(message);
        view.setTextSize(17);
        int padding = Math.round(24 * getResources().getDisplayMetrics().density);
        view.setPadding(padding, padding, padding, padding);
        setContentView(view);
    }

    /** 只允许导航到配对地址池中的源，避免页面把设备 Cookie 带到陌生主机。 */
    private boolean isPairedOrigin(Uri uri) {
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if (scheme == null || host == null
                || !("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme))) {
            return false;
        }
        for (AddressPool.Entry entry : addressPool.getEntries()) {
            Uri allowed = Uri.parse(entry.baseUrl);
            if (scheme.equalsIgnoreCase(allowed.getScheme())
                    && host.equalsIgnoreCase(allowed.getHost())
                    && effectivePort(uri) == effectivePort(allowed)) {
                return true;
            }
        }
        return false;
    }

    private static int effectivePort(Uri uri) {
        if (uri.getPort() >= 0) {
            return uri.getPort();
        }
        return "https".equalsIgnoreCase(uri.getScheme()) ? 443 : 80;
    }

    /**
     * 手机上的显示设置（显示模式、外观、字号、流式等）跟着这台手机走，不跟着线路走。
     *
     * 这些值页面本来存在 localStorage 里，而 localStorage 是按地址（源）隔离的：
     * 换一条线路就等于换了个地址，设置全丢。所以在壳里存一份，页面一加载就写回去，
     * 页面里改的也回写到这里。**只存在手机上**，不往电脑端写，所以桌面端不受影响。
     */
    private static final String[] UI_PREF_KEYS = {
            "dshMiniMode", "dshMiniSound", "dshMiniStreaming",
            "dshMiniTheme", "dshMiniFont", "dshMiniNotify",
            "dshMiniLocale", "dshMiniTtsVoice",
    };

    private static boolean isUiPrefKey(String key) {
        if (key == null) {
            return false;
        }
        for (String allowed : UI_PREF_KEYS) {
            if (allowed.equals(key)) {
                return true;
            }
        }
        return false;
    }

    private android.content.SharedPreferences uiPrefs() {
        return getSharedPreferences("mini_ui_prefs", MODE_PRIVATE);
    }

    /** 页面能调的那一端：读一份全量、写单个键、删单个键。 */

    /**
     * 重新把「连接 / 手机桥 / App 更新」这三块塞进设置页（2026-12-06）。
     *
     * 为什么需要它：页面切换语言时，这三块是 App 写进去的，React 重画管不到。
     * 以前的办法是**整页重载**——正确，但会丢掉滚动位置和展开状态。
     * 现在改成：删掉旧的、按新语言重写一遍，页面不动。
     */
    private void injectSettingsBlocks() {
        // 设置页由页面自己重画：语言一换，节点会被换掉，此刻注入就白注了（2026-12-06 真机）。
        // 所以先确认容器在，再动手；不在就等一会儿重试，最多等两秒。
        injectSettingsBlocks(20);
    }

    private void injectSettingsBlocks(final int retries) {
        webView.evaluateJavascript(
                "(function(){return !!document.querySelector('#settings .sheet-body');})()",
                new android.webkit.ValueCallback<String>() {
                    @Override
                    public void onReceiveValue(String value) {
                        if (value != null && value.contains("true")) {
                            injectSettingsBlocksNow();
                        } else if (retries > 0) {
                            mainHandler.postDelayed(new Runnable() {
                                @Override
                                public void run() {
                                    injectSettingsBlocks(retries - 1);
                                }
                            }, 100);
                        }
                    }
                });
    }

    private void injectSettingsBlocksNow() {
        // 这些行各自独立挂在设置页上，不在 miniBridgeBlock 里面（2026-12-06 真机发现）：
        // 只删容器会把它们留下，于是每重写一次就多出五条「手机操控」。
        String clear = "(function(){['miniConnBlock','miniBridgeBlock','miniBridgeError','miniPhoneCtl',"
                + "'miniTermuxRow','miniWorkRow','miniCheckRow','miniUpdateBlock']"
                + ".forEach(function(id){var e=document.getElementById(id);if(e&&e.parentNode)e.parentNode.removeChild(e);});"
                + "window.__miniConnUi=0;window.__miniBridgeUi=0;window.__miniUpdateUi=0;"
                + "window.__miniConnProbe=null;})();";
        webView.evaluateJavascript(clear, null);
        webView.evaluateJavascript(STICKY_BOTTOM_JS, null);
        String connJs = CONN_SECTION_JS.replace("__SUFCN__", UiText.t(" 条已配置").replace("'", "\\'"))
                .replace("__T_IN_USE__", UiText.t("正在用").replace("\"", "&quot;"))
                .replace("__T_SWITCH__", UiText.t("切换到这条").replace("\"", "&quot;"))
                .replace("__T_SETUP__", UiText.t("配置").replace("\"", "&quot;"))
                .replace("__T_USE_MACHINE__", UiText.t("切到这台电脑").replace("\"", "&quot;"))
                .replace("__T_EXPAND__", UiText.t("展开地址").replace("\"", "&quot;"))
                .replace("__T_RENAME__", UiText.t("改名").replace("\"", "&quot;"))
                .replace("__T_REMOVE__", UiText.t("删除这台电脑").replace("\"", "&quot;"));
        webView.evaluateJavascript(localizeConnScript(connJs), null);
        // 占位符在这里替换：常量是类加载时拼的，那时语言还没定，直接拼会永远得到中文。
        String updateJs = UPDATE_UI_JS
                .replace("__VERP__", UiText.t("当前版本 ").replace("'", "\\'"))
                .replace("__VERH__", UiText.t(" · 点检查看有没有新版").replace("'", "\\'"))
                .replace("__UD__", UiText.t("正在下载 ").replace("'", "\\'"))
                .replace("__UL__", UiText.t("已经是最新版本（").replace("'", "\\'"))
                .replace("__ULT__", UiText.t("）。").replace("'", "\\'"))
                .replace("__US__", UiText.t("发现新版本：本机 ").replace("'", "\\'"))
                .replace("__UW__", UiText.t("这条线路整块传不动，改成分段下载…").replace("'", "\\'"))
                .replace("__UN__", UiText.t("电脑端暂时没有可发的安装包。").replace("'", "\\'"))
                .replace("__UU__", UiText.t("这个版本还不支持自动更新。").replace("'", "\\'"))
                .replace("__VNAME__", "v" + BuildConfig.VERSION_NAME)
                // 调试包显示指纹（开发时认"是不是刚打的那份"）；正式包显示版本名。
                .replace("__DEBUG__", String.valueOf((getApplicationInfo().flags
                        & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0))
                .replace("__UX__", UiText.t("已是最新（同版本号），但电脑上那份内容不同——发布时应先改版本号。").replace("'", "\\'"));
        webView.evaluateJavascript(updateJs, null);
        // 桥那一组（手机操控、终端、工作文件夹、自检）在同一个函数里补回：
        // 先清空、再由别处注入，顺序一乱就只剩空壳（2026-12-06 真机）。
        webView.evaluateJavascript(BRIDGE_UI_JS, null);
    }

    private final class UiPrefsBridge {
        /** 页面切语言后调用：不重载页面，只把 App 写进去的那几块按新语言重写（2026-12-06）。 */
        @android.webkit.JavascriptInterface
        public void rerenderBlocks() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    injectSettingsBlocks();
                }
            });
        }

        @android.webkit.JavascriptInterface
        public String all() {
            org.json.JSONObject out = new org.json.JSONObject();
            android.content.SharedPreferences prefs = uiPrefs();
            for (String key : UI_PREF_KEYS) {
                String value = prefs.getString(key, null);
                if (value != null) {
                    try {
                        out.put(key, value);
                    } catch (org.json.JSONException ignored) {
                        // 键是固定常量，不会失败。
                    }
                }
            }
            return out.toString();
        }

        @android.webkit.JavascriptInterface
        public void save(String key, String value) {
            if (!isUiPrefKey(key) || value == null) {
                return;
            }
            uiPrefs().edit().putString(key, value).apply();
        }

        @android.webkit.JavascriptInterface
        public void remove(String key) {
            if (isUiPrefKey(key)) {
                uiPrefs().edit().remove(key).apply();
            }
        }
    }

    /** 手机桥（P2 第一步）：武装开关 + 心跳。整个 Activity 一份。 */
    private final BridgePoller bridgePoller = new BridgePoller();

    /** 武装状态由统一控制器读写，设置页与停止胶囊才能看到同一个结果。 */
    private boolean bridgeArmed() {
        return BridgeControl.isArmed(this);
    }

    /**
     * 手机桥（P2 第一步，2026-11-09）。
     *
     * **武装**是用户自己的动作：只有在这里打开，桥才开始心跳；关掉立刻停。
     * 第一步只有"在线/离线"，没有任何工具——所以这一页只回答一件事：
     * "电脑知道这台手机在不在"。
     */
    /** JavaScript 调用不等于本人授权；敏感入口必须在原生界面里再确认一次。 */
    private boolean confirmOnPhone(String title, String message) {
        if (destroyed || !isResumed) return false;
        final java.util.concurrent.CountDownLatch latch = new java.util.concurrent.CountDownLatch(1);
        final boolean[] approved = { false };
        final AlertDialog[] dialog = new AlertDialog[1];
        runOnUiThread(() -> {
            if (destroyed) {
                latch.countDown();
                return;
            }
            try {
                dialog[0] = new AlertDialog.Builder(this)
                        .setTitle(title)
                        .setMessage(message)
                        .setPositiveButton(UiText.t("允许"), (d, w) -> {
                            approved[0] = true;
                            latch.countDown();
                        })
                        .setNegativeButton(UiText.t("拒绝"), (d, w) -> latch.countDown())
                        .setOnCancelListener(d -> latch.countDown())
                        .create();
                dialog[0].show();
            } catch (Exception err) {
                Log.w("MiniBridge", UiText.t("原生确认框显示失败"), err);
                latch.countDown();
            }
        });
        try {
            if (!latch.await(30, java.util.concurrent.TimeUnit.SECONDS)) {
                runOnUiThread(() -> {
                    if (dialog[0] != null) dialog[0].dismiss();
                });
                return false;
            }
        } catch (InterruptedException err) {
            Thread.currentThread().interrupt();
            return false;
        }
        return approved[0];
    }

    private final class BridgeBridge {
        @android.webkit.JavascriptInterface
        public String state() {
            JSONObject root = new JSONObject();
            try {
                root.put("armed", bridgeArmed());
                root.put("online", bridgePoller.isOnline());
                root.put("failures", bridgePoller.failures());
            } catch (JSONException ignored) {
                return "{}";
            }
            return root.toString();
        }

        @android.webkit.JavascriptInterface
        public String arm(boolean armed) {
            if (armed && !confirmOnPhone(UiText.t("开启手机桥？"),
                    UiText.t("开启后，电脑可以按你的授权读取手机状态、发送通知和文件，并在你确认后写剪贴板。实验版还可能读取非敏感界面的控件。是否允许？"))) {
                toastOnUi(UiText.t("未开启手机桥：没有获得本机确认"));
                return "{\"armed\":false,\"error\":\"没有获得本机确认\"}";
            }
            // **必须真的去告诉电脑**（2026-11-09 修）：电脑那边的武装状态只由这条 POST 写。
            // 原来只在本机存了个开关就去轮询，于是每次问回来的都是"没武装"，
            // 心跳按"已被关掉"处理、立刻停——界面就永远停在"正在连接电脑"。
            final String base = loadedBase;
            final String cred = credentials == null ? null : credentials.deviceCredential();
            // 设置页和停止胶囊共用同一个控制器；离线停止也不会被远端回执翻盘。
            BridgeControl.setArmed(MainActivity.this, armed, base, cred, message -> {
                applyBridgeArm();
                Log.w("MiniBridge", UiText.t("武装状态提交失败：") + message);
                toastOnUi(UiText.t("手机桥状态提交失败，已在本机停止：") + message);
            });
            applyBridgeArm();
            // 注入有时赶在页面真正稳定之前，会被下一次导航清掉（2026-11-09 实测：
            // 探针脚本一次都没执行）。延迟再补一次，脚本自己是幂等的。
            webView.postDelayed(() -> {
                if (webView != null) {
                    // 返回手势那个钩子同样要补一次：第一次注入常常赶在页面稳定前被导航冲掉。
                    webView.evaluateJavascript(BACK_UI_JS, null);
                    webView.evaluateJavascript(SETTINGS_UI_JS, null);
                }
            }, 2_000L);
            JSONObject root = new JSONObject();
            try {
                root.put("armed", armed);
                root.put("online", bridgePoller.isOnline());
            } catch (JSONException ignored) {
                return "{}";
            }
            return root.toString();
        }
    }

    /** 按当前武装状态开/停心跳；页面加载完、切线路、开关变化都走这里。 */
    /**
     * 等着给用户看的说明（2026-11-10）。
     *
     * 被系统拦住的那一刻，前台是别的 App，我们弹窗也看不见——所以先记下来，
     * 等用户回到我们界面时再弹。**弹出去的东西必须是用户主动回到这里才出现的**，
     * 不是凭空盖在别人头上。
     */
    static volatile String pendingGuide;

    /** 心跳上线/掉线时，页面上的状态跟着变。 */
    private void hookBridgeCallback() {
        bridgePoller.attach(this);
        bridgePoller.setOnChange(this::pushBridgeStatus);
    }

    private void applyBridgeArm() {
        BridgeControl.syncPoller(this, bridgePoller, loadedBase,
                credentials == null ? null : credentials.deviceCredential());
        pushBridgeStatus();
    }

    /** 把"在线/离线"推给页面，免得界面自己去猜。 */
    private void pushBridgeStatus() {
        if (webView == null) {
            return;
        }
        final String online = bridgePoller.isOnline() ? "true" : "false";
        runOnUiThread(() -> webView.evaluateJavascript(
                "window.miniBridgeStatus&&window.miniBridgeStatus(" + online + ")", null));
    }

    /**
     * P0 探针（2026-11-09）：只验证「开无障碍 → 截图 → 点一下」这条路通不通。
     *
     * 实现放在 bridge 构建版本里（standard 版根本没有那个类），所以这里用反射找它——
     * 标准版调用这些方法只会得到"这个版本没有探针"，不会崩。
     *
     * **没有任何远程入口**：每一次截图/点击都必须是用户在设置页上亲手点的。
     */
    private static volatile String shellResult = "{\"running\":false}";

    private final class ProbeBridge {
        private Class<?> serviceClass() {
            try {
                return Class.forName("com.dsh.miniremote.BridgeAccessibilityService");
            } catch (ClassNotFoundException err) {
                return null;
            }
        }

        /** 手机操控自检的状态摘要：无障碍、通知、电池、截图各自能不能用。 */
        @android.webkit.JavascriptInterface
        public String selfCheck() {
            return SelfCheck.state(MainActivity.this).toString();
        }

        /**
         * 自连 ADB：第二步第一层（只在自检页里试一下，先不接进产品流程）。
         *
         * 找到配对端口 → 用它自己的钥匙建一条 TLS 1.3 双向连接 → 立刻断开。
         * 只握手、不发业务包：配对端口是一次性的，乱发半截数据会把配对服务顶掉。
         */
        @android.webkit.JavascriptInterface
        public String pairingTls() {
            org.json.JSONObject out = new org.json.JSONObject();
            try {
                // **先重扫**：配对端口是一次性的，旧记录连不上就会报 ECONNREFUSED，
                // 看起来像程序坏了（2026-11-15 真机踩过）。
                AdbDiscover.refresh(MainActivity.this);
                try {
                    Thread.sleep(900);           // 给 mDNS 一点时间解析出新端口
                } catch (InterruptedException ignored) {
                }
                String host = "";
                int port = 0;
                for (AdbDiscover.Endpoint one : AdbDiscover.snapshot()) {
                    if (AdbDiscover.PAIRING.equals(one.type)) {
                        host = one.host;
                        port = one.port;
                        break;
                    }
                }
                if (port == 0) {
                    out.put("ok", false);
                    out.put("error", UiText.t("没找到配对端口：先在开发者选项里点「使用配对码配对设备」，然后马上回来点这里"));
                    return out.toString();
                }
                AdbPairingTls.Result result = AdbPairingTls.probe(MainActivity.this, host, port, 6000);
                out.put("ok", result.ok);
                out.put("port", port);
                if (result.ok) {
                    out.put("protocol", result.protocol);
                    out.put("cipher", result.cipher);
                    out.put("peer", result.peer);
                } else {
                    out.put("error", result.error);
                }
            } catch (Exception err) {
                try {
                    out.put("ok", false);
                    out.put("error", err.getMessage() == null ? UiText.t("内部错误") : err.getMessage());
                } catch (Exception ignored) {
                }
            }
            return out.toString();
        }

        /** 第三步的结果（界面每秒来问一次）。 */
        @android.webkit.JavascriptInterface
        public String shellState() {
            return shellResult;
        }

        /**
         * 自连 ADB 第三步：用配对好的钥匙跑一条命令（2026-11-15）。
         * 放后台线程：握手 + 认证可能要几秒，不能卡住页面。
         */
        @android.webkit.JavascriptInterface
        public void runShell(final String command) {
            shellResult = "{\"running\":true,\"output\":\"\",\"error\":\"连着呢……\"}";
            new Thread(() -> {
                org.json.JSONObject out = new org.json.JSONObject();
                try {
                    AdbDiscover.Endpoint endpoint = AdbShell.connectEndpoint(MainActivity.this);
                    if (endpoint == null) {
                        out.put("running", false);
                        out.put("ok", false);
                        out.put("error", UiText.t("没找到无线调试的连接口：确认无线调试开着"));
                    } else {
                        AdbShell.Result result = AdbShell.run(MainActivity.this, endpoint.host, endpoint.port, command);
                        out.put("running", false);
                        out.put("ok", result.ok);
                        out.put("port", endpoint.port);
                        out.put("output", result.output);
                        out.put("error", result.error);
                    }
                } catch (Exception err) {
                    try {
                        out.put("running", false);
                        out.put("ok", false);
                        out.put("error", err.getMessage() == null ? UiText.t("内部错误") : err.getMessage());
                    } catch (Exception ignored) {
                    }
                }
                shellResult = out.toString();
            }, "mini-adb-shell").start();
        }

        /**
         * 自连 ADB：先让 App 在后台等配对端口（2026-11-15）。
         * 顺序不能反：配对对话框一离开就关，端口随之消失。
         */
        @android.webkit.JavascriptInterface
        public void startPairingWatch() {
            AdbPairingWatcher.begin(MainActivity.this);
        }

        /** 等待/握手的状态（界面每秒来问一次）。 */
        @android.webkit.JavascriptInterface
        public String pairingWatchState() {
            // 把 context 传进去：冷启动时流程还没跑过，不带 context 就取不到"已配对"。
            return AdbPairingWatcher.stateJson(MainActivity.this);
        }

        /** 自家那把 adb 钥匙的状态（生成没生成、公钥指纹头几位）。 */
        @android.webkit.JavascriptInterface
        public String adbKey() {
            org.json.JSONObject out = new org.json.JSONObject();
            try {
                AdbKey.Keys keys = AdbKey.loadOrCreate(MainActivity.this);
                out.put("ok", keys != null);
                if (keys != null) {
                    out.put("fingerprint", AdbKey.fingerprint(keys.cert));
                    out.put("subject", keys.cert.getSubjectX500Principal().getName());
                }
            } catch (Exception err) {
                try {
                    out.put("ok", false);
                    out.put("error", err.getMessage() == null ? UiText.t("内部错误") : err.getMessage());
                } catch (Exception ignored) {
                }
            }
            return out.toString();
        }

        /** 打开自检对话框：一页看全，三个按钮跳到系统里能改它的地方。 */
        @android.webkit.JavascriptInterface
        public void openSelfCheck() {
            runOnUiThread(() -> SelfCheck.show(MainActivity.this));
        }

        /** 工作文件夹的状态：选了没有、叫什么。 */
        @android.webkit.JavascriptInterface
        public String fsState() {
            JSONObject out = new JSONObject();
            try {
                out.put("work", NativeFiles.describe(MainActivity.this));
                out.put("allFiles", NativeFiles.allFilesAllowed(MainActivity.this));
            } catch (Exception ignored) {
                return "{}";
            }
            return out.toString();
        }

        /** 拉起系统选择器让用户挑一个工作文件夹。 */
        @android.webkit.JavascriptInterface
        public void pickWorkFolder() {
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
                    intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                            | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                            | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
                    startActivityForResult(intent, REQUEST_WORK_TREE);
                } catch (Exception ignored) {
                    // 没有文件管理器之类的系统组件时静默失败，界面上会显示仍未选择。
                }
            });
        }

        /** 打开系统「所有文件访问」页；全盘模式只在这里由用户手动开启。 */
        @android.webkit.JavascriptInterface
        public void openAllFilesSettings() {
            runOnUiThread(() -> {
                if (android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.R) {
                    toastOnUi(UiText.t("这台手机的系统不支持「所有文件访问」"));
                    return;
                }
                try {
                    Intent intent = new Intent(
                            android.provider.Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                            Uri.parse("package:" + getPackageName()));
                    startActivity(intent);
                } catch (Exception first) {
                    try {
                        startActivity(new Intent(
                                android.provider.Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION));
                    } catch (Exception ignored) {
                        toastOnUi(UiText.t("打不开系统设置"));
                    }
                }
            });
        }

        /** 手机终端（Termux）这条路的状态：装没装、授权没有。 */
        @android.webkit.JavascriptInterface
        public String termuxState() {
            // 现在走的是哪条通道（自连 ADB / Termux / 都没有），以及为什么。
            // 只读现成结果，不触发扫描，界面每 3 秒问一次也安全。
            return ShellBackend.backendState(MainActivity.this);
        }

        /**
         * 主动发起一次 Termux 命令权限的请求（2026-11-12）。
         *
         * 为什么必须由 App 发起：设置页里那个权限只有一句说明，点「知道了」不会授予。
         * 只有应用自己 requestPermissions，系统才会弹出真正带「允许 / 拒绝」的框。
         */
        @android.webkit.JavascriptInterface
        public void requestTermuxPermission() {
            runOnUiThread(() -> {
                try {
                    requestPermissions(new String[]{"com.termux.permission.RUN_COMMAND"}, 4041);
                } catch (Exception err) {
                    // 拿不到就算了：界面上会显示仍是未授权。
                }
            });
        }

        /** 最近几条操作记录（D1），给设置页回看用。 */
        @android.webkit.JavascriptInterface
        public String actionLog() {
            return ActionLog.recent(MainActivity.this, 8);
        }

        /** 最近一次因空闲被停下的时刻（C1）；0 表示没有。 */
        @android.webkit.JavascriptInterface
        public long lastIdleStop() {
            return BridgePoller.lastIdleStopAt;
        }

        @android.webkit.JavascriptInterface
        public String status() {
            JSONObject out = new JSONObject();
            try {
                Class<?> cls = serviceClass();
                out.put("available", cls != null);
                out.put("running", cls != null && (boolean) cls.getDeclaredMethod("isRunning")
                        .invoke(null));
            } catch (Exception err) {
                try {
                    out.put("available", false);
                    out.put("error", String.valueOf(err.getMessage()));
                } catch (JSONException ignored) {
                    return "{}";
                }
            }
            return out.toString();
        }

        @android.webkit.JavascriptInterface
        public String confirmMode() {
            try {
                JSONObject out = new JSONObject();
                // 界面按钮只反映**用户自己选的那一档**。点过"允许"之后内部会临时压成
                // 免确认，但那不该让按钮跳走（2026-11-11 用户要求）。
                out.put("mode", ConfirmationControl.chosenMode(MainActivity.this));
                return out.toString();
            } catch (JSONException err) {
                return "{\"mode\":\"off\"}";
            }
        }

        /**
         * 切档只写设置，**不打断正在跑的那一轮**（2026-11-10 用户要求）：
         * 新档位从下一个任务编号开始生效，手机侧 ConfirmationState 会一直用旧档跑完当前轮。
         */
        @android.webkit.JavascriptInterface
        public void confirmMode(String mode) {
            ConfirmationControl.setSelectedMode(MainActivity.this, mode);
        }

        @android.webkit.JavascriptInterface
        public void openSettings() {
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(android.provider.Settings.ACTION_ACCESSIBILITY_SETTINGS);
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(intent);
                } catch (Exception ignored) {
                    // 打不开就算了：界面上的状态会显示"未开启"。
                }
            });
        }

        @android.webkit.JavascriptInterface
        public String shot() {
            Class<?> cls = serviceClass();
            if (cls == null) {
                return UiText.t("这个版本没有探针");
            }
            try {
                return (String) cls.getDeclaredMethod("takeShot", java.io.File.class)
                        .invoke(null, new java.io.File(getCacheDir(), "probe"));
            } catch (Exception err) {
                return UiText.t("错误：") + err.getMessage();
            }
        }

        /**
         * 跳到系统的「应用跳转提醒」开关那儿（2026-11-10）。
         *
         * 安卓没给第三方 App 改这个开关的权限，只能带用户过去；而且荣耀用的是自家设置，
         * 页面入口未必是标准那个——所以**依次试几个，都不行就退到设置首页**，
         * 界面上写清页面名字让人自己找。假装能一键关掉才是骗人。
         */
        /** 跳到系统的「全屏通知」授权页（安卓 14 起才有这一页）。 */
        @android.webkit.JavascriptInterface
        public void openFullScreenSettings() {
            runOnUiThread(() -> {
                if (android.os.Build.VERSION.SDK_INT >= 34) {
                    try {
                        Intent intent = new Intent(android.provider.Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT);
                        intent.setData(android.net.Uri.parse("package:" + getPackageName()));
                        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(intent);
                        return;
                    } catch (Exception ignored) {
                        // 跳不过去就退到应用详情页，让用户自己找。
                    }
                }
                try {
                    Intent fallback = new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                    fallback.setData(android.net.Uri.parse("package:" + getPackageName()));
                    fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(fallback);
                } catch (Exception ignored) {
                    toastOnUi(UiText.t("打不开系统设置"));
                }
            });
        }

        @android.webkit.JavascriptInterface
        public boolean canWakeScreen() {
            return Notifier.canWakeScreen(this_());
        }

        private android.content.Context this_() {
            return MainActivity.this;
        }

        @android.webkit.JavascriptInterface
        public void openPrivacySettings() {
            runOnUiThread(() -> {
                String[] candidates = {
                        "android.settings.PRIVACY_SETTINGS",
                        "android.settings.SECURITY_SETTINGS",
                        "android.settings.APPLICATION_SETTINGS",
                };
                for (String action : candidates) {
                    try {
                        Intent intent = new Intent(action);
                        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(intent);
                        return;
                    } catch (Exception ignored) {
                        // 这个入口不存在，试下一个。
                    }
                }
                try {
                    Intent fallback = new Intent(android.provider.Settings.ACTION_SETTINGS);
                    fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(fallback);
                } catch (Exception ignored) {
                    toastOnUi(UiText.t("打不开系统设置"));
                }
            });
        }

        @android.webkit.JavascriptInterface
        public String observe() {
            Class<?> cls = serviceClass();
            if (cls == null) {
                return "{\"ok\":false,\"error\":\"这个版本没有探针\"}";
            }
            try {
                return (String) cls.getDeclaredMethod("observe").invoke(null);
            } catch (Exception err) {
                return "{\"ok\":false,\"error\":\"" + String.valueOf(err.getMessage()).replace("\"", "'") + "\"}";
            }
        }

        @android.webkit.JavascriptInterface
        public String tap(float x, float y) {
            Class<?> cls = serviceClass();
            if (cls == null) {
                return UiText.t("这个版本没有探针");
            }
            try {
                return (String) cls.getDeclaredMethod("tap", float.class, float.class)
                        .invoke(null, x, y);
            } catch (Exception err) {
                return UiText.t("错误：") + err.getMessage();
            }
        }
    }


    /**
     * 发一条通知（2026-11-09）。
     *
     * 现在**没有界面入口**：设置页那行「通知 · 发一条」是排障时临时加的，通知通了
     * 就撤掉了。这个接口保留是因为 P2 的 `phone_notify` 要走的正是这条路径——
     * 到时候它会被重新接上，不该为了一行界面而删掉。
     *
     * 起因：真机上"任务跑完"那条通知一次都没弹过，而**弹不出来有五六种可能**——
     * 系统通知权限被关、渠道被关、服务没在跑、轮询没连上、通知被建但立刻取消。
     * 让用户分辨这些不现实。这个桥只做两件事：**立刻发一条**，并把"系统到底允不允许"
     * 一起报出来。能不能弹出，就不再靠猜。
     */
    private final class NotifyBridge {
        @android.webkit.JavascriptInterface
        public String test() {
            try {
                android.app.NotificationManager manager = getSystemService(android.app.NotificationManager.class);
                boolean allowed = manager != null && manager.areNotificationsEnabled();
                if (!allowed) {
                    return UiText.t("系统把这台设备的通知关掉了：到「设置 → 应用 → DSH Everywhere → 通知」里打开");
                }
                Notifier.showDone(MainActivity.this, "这是一条测试通知 · 如果你看到它，说明通知这条路是通的");
                return UiText.t("已发送。没看到的话，检查一下是否被下拉栏折叠进了「其他通知」");
            } catch (Exception err) {
                return UiText.t("发送失败：") + err.getMessage();
            }
        }
    }

    /**
     * App 内检查更新（2026-11-09 用户要求）。
     *
     * 流程：页面问电脑端要安装包的指纹 → 和**本机这一份**的指纹比 → 不一样就下载并
     * 唤起系统安装器。全线走现有那条带凭据的连接，不需要数据线。
     *
     * 为什么比指纹而不是版本号：读 APK 里的版本号要解析二进制清单，代价大、还容易
     * 随打包方式变化；内容不一样就说明包换了，对"要不要更新"已经足够。
     */
    private final class AppUpdateBridge {
        /** 本机安装包的指纹（算一次就记住：几十兆，没必要每次摸）。 */
        private String selfHash;

        /**
         * 设备凭据（2026-11-11）：页面请求更新时带上它，和手机桥同一身份。
         *
         * 为什么必须带：cookie 只认域名——切到自建中继/换地址后，配对时那个域名下的
         * cookie 根本不会被带上，于是更新请求被 401。设备凭据存在本机、不随地址变，
         * 所以走哪条线路都认（isAuthorized 同时接受 cookie 与 X-Mini-Device）。
         */
        @android.webkit.JavascriptInterface
        public String deviceCredential() {
            return credentials == null ? "" : credentials.deviceCredential();
        }

        /**
         * 检查更新（2026-11-11）：**走原生 Net，不走网页 fetch**。
         *
         * 网页 fetch 用页面自己的源和 cookie，切到中继后 cookie 失效、源也可能和桥不一致，
         * 于是"对话正常、更新却查询失败"。这里和桥用同一个 baseUrl、同一个设备凭据，
         * 鉴权和线路天然一致；响应体原样返回，页面能看到真实的错误。
         */
        @android.webkit.JavascriptInterface
        public String checkUpdate() {
            // 正式版直接读公开更新清单，不向电脑要开发包；调试版保持原来的电脑端流程。
            if (!isDebuggable()) {
                return checkRemoteUpdate();
            }
            final String base = loadedBase;
            final String cred = credentials == null ? null : credentials.deviceCredential();
            if (base == null) {
                return "{\"ok\":false,\"error\":\"还没连上电脑\"}";
            }
            try {
                Net.Response r = Net.get(base + "/mini/api/app-update?flavor=" + BuildConfig.FLAVOR, cred);
                if (r.body == null) {
                    return "{\"ok\":false,\"error\":\"空回应\"}";
                }
                return withLocalFacts(r.body);
            } catch (Exception err) {
                String msg = String.valueOf(err.getMessage()).replace("\"", "'");
                return "{\"ok\":false,\"error\":\"查询失败：" + msg + "\"}";
            }
        }

        private boolean isDebuggable() {
            return (getApplicationInfo().flags
                    & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        }

        private String localVersionName() {
            try {
                String name = getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
                return name == null ? "" : name;
            } catch (Exception err) {
                return "";
            }
        }

        private int localVersionCode() {
            try {
                return getPackageManager().getPackageInfo(getPackageName(), 0).versionCode;
            } catch (Exception err) {
                return 0;
            }
        }

        /**
         * 正式版更新：读 R2 上的公开清单，按 versionCode 判断新旧，再下载清单里的正式包。
         *
         * 为什么不走电脑：正式版用户电脑上未必有正式安装包，电脑端的默认路径指向开发目录；
         * 即使找到调试包，签名也不同，装不上去。公开清单把“哪一版、下哪个文件、哈希是多少”
         * 一次讲清，手机直接取。
         */
        private String checkRemoteUpdate() {
            try {
                String url = BuildConfig.APP_UPDATE_MANIFEST
                        + "?t=" + System.currentTimeMillis();
                Net.Response response = Net.get(url, null);
                if (response.body == null || !response.isSuccess()) {
                    return "{\"ok\":false,\"error\":\"更新清单暂时取不到，请检查网络后重试。\"}";
                }
                org.json.JSONObject manifest = new org.json.JSONObject(response.body);
                String version = manifest.optString("version", "");
                int versionCode = manifest.optInt("versionCode", 0);
                String sha256 = manifest.optString("sha256", "");
                long size = manifest.optLong("size", 0);
                String apkUrl = manifest.optString("url", "");
                boolean validUrl = apkUrl.startsWith("https://") || apkUrl.startsWith("http://");
                if (version.isEmpty() || sha256.length() != 64 || size <= 0 || !validUrl) {
                    return "{\"ok\":false,\"error\":\"更新清单不完整，暂时不能检查更新。\"}";
                }
                org.json.JSONObject out = new org.json.JSONObject();
                out.put("ok", true);
                out.put("version", version);
                out.put("versionCode", versionCode);
                out.put("sha256", sha256);
                out.put("size", size);
                out.put("url", apkUrl);
                out.put("source", "release");
                out.put("localVersion", localVersionName());
                out.put("localDebug", false);

                int localCode = localVersionCode();
                String decide;
                if (versionCode > localCode) {
                    decide = "new-version";
                } else if (versionCode < localCode) {
                    // 清单比本机旧：不降级，也不谎报最新之外的结论。
                    decide = "same-version";
                } else if (!selfHash().isEmpty()
                        && !sha256.equalsIgnoreCase(selfHash())) {
                    decide = "same-version-different-content";
                } else {
                    decide = "same-version";
                }
                out.put("decide", decide);
                return out.toString();
            } catch (Exception err) {
                String msg = String.valueOf(err.getMessage()).replace("\"", "'");
                return "{\"ok\":false,\"error\":\"检查更新失败：" + msg + "\"}";
            }
        }

        /**
         * 把"本机是什么包"和"该怎么比"补进服务端的回应（2026-11-16）。
         *
         * 为什么分两种规则：调试包是我们自己天天重打的，**版本号不动**，
         * 只有比内容才知道"电脑上那份是不是更新的"；而正式包给用户，
         * 必须比版本号，否则同一份源码重打一次就会误报"有新版本"。
         */
        private String withLocalFacts(String body) {
            try {
                org.json.JSONObject json = new org.json.JSONObject(body);
                String localVersion = "";
                try {
                    localVersion = getPackageManager()
                            .getPackageInfo(getPackageName(), 0).versionName;
                } catch (Exception ignored) {
                }
                boolean localDebug = (getApplicationInfo().flags
                        & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0;
                json.put("localVersion", localVersion == null ? "" : localVersion);
                json.put("localDebug", localDebug);
                String remote = json.optString("version", "");
                String decide;
                if (localDebug) {
                    // 调试包：内容不同就是不同，交给页面对指纹。
                    decide = "compare-hash";
                } else if (remote.isEmpty()) {
                    // 服务端读不到版本号时不敢断言"最新"，退回对指纹——宁可能装一次。
                    decide = "compare-hash";
                } else if (!remote.equals(localVersion)) {
                    decide = "new-version";
                } else if (!selfHash().isEmpty()
                        && !json.optString("sha256", "").isEmpty()
                        && !selfHash().equals(json.optString("sha256", ""))) {
                    // 同版本号、内容不同：多半是发布前忘了改版本号，界面要如实提醒。
                    decide = "same-version-different-content";
                } else {
                    decide = "same-version";
                }
                json.put("decide", decide);
                return json.toString();
            } catch (Exception err) {
                // 补不上就算了：页面拿不到 decide 时会退回对指纹，不会因此装错东西。
                return body;
            }
        }
        /** 页面告诉我们的总字节数（用来算百分比）；0 表示不知道。 */
        private volatile long expectedBytes;
        /** 上一次报过的百分比，避免同一个数字刷屏。 */
        private volatile int lastPct = -1;
        /** 是否正在下载：防止连点开出几个线程写同一个文件。 */
        private volatile boolean downloading;

        @android.webkit.JavascriptInterface
        public String selfHash() {
            if (selfHash != null) {
                return selfHash;
            }
            try {
                String path = getPackageManager()
                        .getPackageInfo(getPackageName(), 0).applicationInfo.sourceDir;
                java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
                try (java.io.InputStream in = new java.io.FileInputStream(path)) {
                    byte[] buf = new byte[64 * 1024];
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        md.update(buf, 0, n);
                    }
                }
                StringBuilder sb = new StringBuilder();
                for (byte b : md.digest()) {
                    sb.append(String.format("%02x", b));
                }
                selfHash = sb.toString();
                return selfHash;
            } catch (Exception err) {
                return "";
            }
        }

        /** 下载并唤起安装器。参数是站内路径（如 `/mini/api/app.apk`）。 */
        @android.webkit.JavascriptInterface
        public void install(String path, double totalBytes) {
            install(path, totalBytes, "");
        }

        /**
         * @param expectedSha256 查询更新时服务端给的指纹；**残包按它命名**，下完按它校验。
         *        这样"同一个文件"一定对应同一份内容，不会把别的版本的残段拼进来。
         */
        @android.webkit.JavascriptInterface
        public void install(String path, double totalBytes, String expectedSha256) {
            if (path == null || path.isEmpty()) {
                return;
            }
            // 正式版清单给的是完整 HTTPS 地址；调试版仍是电脑上的站内路径。
            final boolean remoteSource = path.startsWith("https://") || path.startsWith("http://");
            final String base = loadedBase;
            if (!remoteSource && base == null) {
                return;
            }
            if (downloading) {
                // 连点两次不该起两条下载线程写同一文件。
                return;
            }
            downloading = true;
            expectedBytes = (long) totalBytes;
            lastPct = -1;
            final String target = remoteSource ? path : base + path;
            final String cred = credentials == null ? null : credentials.deviceCredential();
            // 下载期间**别让屏幕熄**（2026-11-11 真机）：26MB 要下好几分钟，
            // 中途熄屏后系统会收走这台 App 的网络，于是每次都断在 99%。
            // 这不是"网不稳"，是我们自己没撑住。
            runOnUiThread(() -> {
                if (getWindow() != null) {
                    getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                }
            });
            android.os.PowerManager.WakeLock updateLock = null;
            try {
                android.os.PowerManager pm = (android.os.PowerManager) getSystemService(POWER_SERVICE);
                if (pm != null) {
                    updateLock = pm.newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, "mini:update");
                    updateLock.setReferenceCounted(false);
                    updateLock.acquire(10 * 60 * 1000L);
                }
            } catch (Exception ignored) {
                // 拿不到锁也照常下：这只是保险，不是前提。
            }
            final android.os.PowerManager.WakeLock heldLock = updateLock;
            new Thread(new Runnable() {
                @Override
                public void run() {
                    try {
                        java.io.File dir = new java.io.File(getCacheDir(), "update");
                        // 文件名带上总大小（2026-11-11）：换版本就是换文件，
                        // 所以上次的残包不会被拿来拼——大小对不上根本不会用同一个路径。
                        String tag = (expectedSha256 == null || expectedSha256.isEmpty())
                                ? String.valueOf((long) totalBytes)
                                : expectedSha256.substring(0, Math.min(16, expectedSha256.length()));
                        java.io.File out = new java.io.File(dir, "app-" + tag + ".apk");
                        // 缓存里那份对不上指纹就别用（2026-12-01 真机）：下载器看到
                        // "文件已经在、长度也对"会直接跳过下载，于是把旧包送去安装——
                        // 用户看到的就是"点了检查更新，弹出来的是上一次那个包"。
                        if (out.exists() && expectedSha256 != null && !expectedSha256.isEmpty()) {
                            String cached = sha256Of(out);
                            if (!expectedSha256.equalsIgnoreCase(cached)) {
                                android.util.Log.i("MiniBridge", UiText.t("缓存包指纹不符，删掉重下"));
                                //noinspection ResultOfMethodCallIgnored
                                out.delete();
                            }
                        }
                        final long total = expectedBytes;
                        // 服务器可能不认分段：那种情况下 total 未知，也照样能下完。
                        Net.DownloadOutcome outcome = Net.downloadPreferWhole(target, remoteSource ? null : cred, out, total, written -> {
                            if (total <= 0) {
                                return;
                            }
                            final int pct = (int) Math.min(100, written * 100 / total);
                            if (pct == lastPct) {
                                return;
                            }
                            lastPct = pct;
                            runOnUiThread(() -> webView.evaluateJavascript(
                                    "window.__miniUpdateProgress&&window.__miniUpdateProgress(" + pct
                                            + "," + org.json.JSONObject.quote(String.format(
                                                    java.util.Locale.US, "%.1f / %.1f MB",
                                                    written / 1048576.0, total / 1048576.0)) + ")", null));
                        }, () -> runOnUiThread(() -> webView.evaluateJavascript(
                                "window.__miniUpdateSwitch&&window.__miniUpdateSwitch()", null)));
                        if (!outcome.ok) {
                            // 用户在外面用流量，必须知道是"该换网络"还是"再点一次就行"。
                            String detail;
                            if (!outcome.connected) {
                                detail = UiText.t("连不上") + (remoteSource ? UiText.t("更新服务器") : UiText.t("电脑"))
                                        + UiText.t("。手机能上网吗？稍后再试一次。");
                            } else {
                                detail = UiText.t("下载没完成（已收 ") + (outcome.written / 1024) + UiText.t(" KB / 共 ")
                                        + (total / 1024) + UiText.t(" KB）。再点一次会接着下。");
                            }
                            // 落到更新那一行，而不是一闪而过的提示（之前只 toast，界面看着像卡死）。
                            runOnUiThread(() -> {
                                if (webView != null) {
                                    webView.evaluateJavascript(
                                            "window.__miniUpdateFail&&window.__miniUpdateFail("
                                                    + org.json.JSONObject.quote(detail) + ")", null);
                                }
                            });
                            toastOnUi(detail);
                            return;
                        }
                        // 下完先验内容（2026-11-11）：只比长度不够——长度对了也可能拼错包。
                        // 指纹对不上就删掉、如实报错，绝不把来路不明的包交给安装器。
                        if (expectedSha256 != null && !expectedSha256.isEmpty()) {
                            String actual = sha256Of(out);
                            if (!expectedSha256.equalsIgnoreCase(actual)) {
                                // 不删文件：留着给续传排查；但**绝不安装**。
                                toastOnUi(UiText.t("下载的安装包内容对不上（可能中途换过包），没有安装。请再点一次检查。"));
                                return;
                            }
                        }
                        launchInstaller(out);
                    } catch (Exception err) {
                        toastOnUi(UiText.t("安装包下载失败：") + err.getMessage());
                    } finally {
                        downloading = false;
                        if (heldLock != null && heldLock.isHeld()) {
                            heldLock.release();
                        }
                        runOnUiThread(() -> {
                            if (getWindow() != null) {
                                getWindow().clearFlags(
                                        android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                            }
                        });
                    }
                }
            }, "mini-update").start();
        }
    }

    /** 算一个文件的 SHA-256；读不出来返回空串（调用方据此判失败，不猜）。 */
    private static String sha256Of(java.io.File file) {
        try (java.io.InputStream in = new java.io.FileInputStream(file)) {
            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) {
                md.update(buf, 0, n);
            }
            StringBuilder sb = new StringBuilder();
            for (byte b : md.digest()) {
                sb.append(String.format("%02x", b));
            }
            return sb.toString();
        } catch (Exception err) {
            return "";
        }
    }

    /** 把下载好的包装上：交给系统安装器，我们只管把文件地址递过去。 */
    private void launchInstaller(java.io.File apk) {
        runOnUiThread(() -> {
            try {
                android.net.Uri uri = androidx.core.content.FileProvider.getUriForFile(
                        this, getPackageName() + ".fileprovider", apk);
                Intent intent = new Intent(Intent.ACTION_VIEW);
                intent.setDataAndType(uri, "application/vnd.android.package-archive");
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(intent);
            } catch (Exception err) {
                Toast.makeText(this, UiText.t("打不开安装器：") + err.getMessage(), Toast.LENGTH_LONG).show();
            }
        });
    }

    private void toastOnUi(String text) {
        runOnUiThread(() -> Toast.makeText(this, text, Toast.LENGTH_SHORT).show());
    }

    /**
     * 把外壳存的那份设置灌进当前线路的 localStorage，并把页面的改动回写。
     *
     * 页面在启动时就把这些值读进内存了，所以写完要刷一次；用 sessionStorage 记一下
     * 已经刷过，避免来回跳。
     */
    private void applyUiPrefs() {
        if (webView == null) {
            return;
        }
        String keys = "'dshMiniMode','dshMiniSound','dshMiniStreaming',"
                + "'dshMiniTheme','dshMiniFont','dshMiniNotify'";
        String js = "(function(){"
                + "var b=window.DshMiniUi;if(!b)return;"
                + "var K=[" + keys + "];"
                + "var stored={};try{stored=JSON.parse(b.all()||'{}')||{};}catch(e){}"
                + "var changed=false;"
                + "for(var i=0;i<K.length;i++){var k=K[i],v=stored[k];"
                + "if(v===undefined||v===null){"
                // 外壳没有这个值：把页面当前的记下来，换线路时才有的继承。
                + "var cur=localStorage.getItem(k);"
                + "if(cur!==null){try{b.save(k,cur);}catch(e){}}"
                + "continue;}"
                + "if(localStorage.getItem(k)!==v){localStorage.setItem(k,v);changed=true;}}"
                + "if(!window.__miniUiPatched){window.__miniUiPatched=1;"
                + "var set=localStorage.setItem.bind(localStorage);"
                + "localStorage.setItem=function(k,v){set(k,v);"
                + "if(K.indexOf(k)>=0){try{b.save(k,String(v));}catch(e){}}};"
                + "var rem=localStorage.removeItem.bind(localStorage);"
                + "localStorage.removeItem=function(k){rem(k);"
                + "if(K.indexOf(k)>=0){try{b.remove(k);}catch(e){}}};}"
                + "if(changed&&sessionStorage.getItem('__miniUiApplied')!=='1'){"
                + "sessionStorage.setItem('__miniUiApplied','1');location.reload();return;}"
                + "sessionStorage.setItem('__miniUiApplied','1');"
                + "})();";
        webView.evaluateJavascript(js, null);
    }

    private final class PairedHostClient extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri target = request.getUrl();
            // 错误页上的「重新探测」走伪协议，不外跳（2026-11-29）。
            if (target != null && "dsh-retry".equals(target.getScheme())) {
                if (!probing) {
                    probeRetries = 0;
                    probeAddresses();
                }
                return true;
            }
            if (isPairedOrigin(target)) {
                return false;
            }
            // 外链交给系统浏览器：在壳里既打不开也没法后退，等于点了没反应。
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, target));
            } catch (Exception err) {
                Toast.makeText(MainActivity.this, UiText.t("这台手机打不开这个链接。"), Toast.LENGTH_SHORT).show();
            }
            return true;
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            pageReady = true;
            injectAppOnlyStyle();
            /* 页面连上之后很可能再整页重载一次（鉴权/跳转），
             * 那样 onPageFinished 里注入的东西会被新文档冲掉——表现就是
             * 「品牌名没变、设置页样式没生效」。所以隔几秒补几次，页面稳了就自然停。
             * 2026-11-10 真机撞上：注入全丢，只有接口还在（接口是按 WebView 注册的）。
             */
            for (int delay = 2000; delay <= 14000; delay += 3000) {
                webView.postDelayed(() -> {
                    if (destroyed || webView == null) {
                        return;
                    }
                    injectAppOnlyStyle();
                    webView.evaluateJavascript(BACK_UI_JS, null);
                    webView.evaluateJavascript(SETTINGS_UI_JS, null);
                }, delay);
            }
            applyUiPrefs();
            // **页面真正就绪后**再武装一次：注入那一刻往往还没有 base 地址，
            // 那一次会直接跳过；而之后再没有别的时机去启动心跳，于是"开关是开的、
            // 心跳却没跑"，界面永远停在"正在连接电脑"（2026-11-09 真机实测）。
            applyBridgeArm();
            matchSystemBars();
            if (pendingShareJson != null) {
                String json = pendingShareJson;
                pendingShareJson = null;
                injectShare(json);
            }
        }
    }

    private static final int REQUEST_FILE_CHOOSER = 0x4d55;

    /**
     * 页面里「选文件 / 拍照」点的是 <input type="file">；WebView 默认不处理，
     * 宿主不接就一点反应都没有（2026-11-06 真机反馈）。
     *
     * 两条路分开走：拍照进**应用内相机**（荣耀封了第三方调用系统相机，2026-11-06
     * 真机确认 Permission Denial），选文件仍走系统文件管理器。
     */
    private final class FileChooserClient extends WebChromeClient {
        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                         FileChooserParams params) {
            if (fileCallback != null) {
                fileCallback.onReceiveValue(null);
            }
            fileCallback = callback;
            if (params.isCaptureEnabled()) {
                // 优先用系统相机：画质、变焦、HDR 都是手机原生的。
                // 前提是我们已经拿到运行时相机授权——声明了 CAMERA 却没授权时，
                // 安卓会直接拒绝这条 Intent（Permission Denial: revoked permission）。
                if (checkSelfPermission(android.Manifest.permission.CAMERA)
                        == android.content.pm.PackageManager.PERMISSION_GRANTED) {
                    Intent camera = systemCaptureIntent();
                    if (camera != null) {
                        try {
                            startActivityForResult(camera, REQUEST_FILE_CHOOSER);
                            return true;
                        } catch (Exception err) {
                            cameraOutput = null;
                        }
                    }
                }
                // 没有授权或系统相机起不来，就用应用内相机兜底。
                try {
                    startActivityForResult(new Intent(MainActivity.this, CaptureActivity.class),
                            REQUEST_FILE_CHOOSER);
                    return true;
                } catch (Exception err) {
                    android.util.Log.w("MiniCamera", "in-app capture failed", err);
                }
            }
            Intent content = new Intent(Intent.ACTION_GET_CONTENT);
            content.addCategory(Intent.CATEGORY_OPENABLE);
            String type = "*/*";
            String[] accepts = params.getAcceptTypes();
            if (accepts != null && accepts.length > 0 && accepts[0] != null && !accepts[0].isEmpty()) {
                type = accepts[0];
            }
            content.setType(type);
            content.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            if (params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) {
                content.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            }
            try {
                startActivityForResult(Intent.createChooser(content,
                        AppLocale.t(MainActivity.this, "选择文件", "Choose files")), REQUEST_FILE_CHOOSER);
            } catch (Exception err) {
                fileCallback = null;
                return false;
            }
            return true;
        }
    }

    /** 系统相机：照片写到 FileProvider 缓存，拍完拿回来。 */
    private Intent systemCaptureIntent() {
        try {
            File dir = new File(getCacheDir(), "camera");
            if (!dir.exists() && !dir.mkdirs()) {
                return null;
            }
            File file = File.createTempFile("shot-", ".jpg", dir);
            Uri target = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", file);
            Intent camera = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
            camera.addCategory(Intent.CATEGORY_DEFAULT);
            camera.putExtra(MediaStore.EXTRA_OUTPUT, target);
            camera.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                    | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            cameraOutput = target;
            return camera;
        } catch (Exception err) {
            return null;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQUEST_WORK_TREE) {
            if (resultCode == RESULT_OK && data != null && data.getData() != null) {
                Uri uri = data.getData();
                try {
                    // 取持久授权：重启 App、重启手机之后仍然有效，不然每次都要重选。
                    getContentResolver().takePersistableUriPermission(
                            uri, Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                    String name = uri.getLastPathSegment();
                    NativeFiles.setWork(this, uri, name == null ? "" : name);
                } catch (Exception err) {
                    NativeFiles.setWork(this, null, "");
                }
            }
            return;
        }
        if (requestCode == REQUEST_LINE_CONFIG) {
            if (resultCode == RESULT_OK && data != null
                    && data.getBooleanExtra(LineConfigActivity.EXTRA_TAILNET_SIGNED_OUT, false)) {
                // 刚退出登录：撤掉代理、别的线路照旧探测，别把页面留在死隧道上。
                cancelTailNetIdleStop();
                disableTailProxy(new Runnable() {
                    @Override
                    public void run() {
                        probeAddresses();
                    }
                });
                return;
            }
            if (resultCode == RESULT_OK && data != null
                    && data.getStringExtra(LineConfigActivity.EXTRA_TAILNET_URL) != null) {
                // 配置页已经把内置内核拉起来了：先设代理，再按这条地址加载。
                final String tailUrl = data.getStringExtra(LineConfigActivity.EXTRA_TAILNET_URL);
                enableTailProxy(new Runnable() {
                    @Override
                    public void run() {
                        selectAddress(tailUrl);
                    }
                });
                return;
            }
            if (resultCode == RESULT_OK) {
                // 配置页改完了：刷新清单；如果改的是当前在用的地址，重新探测加载。
                try {
                    credentials = new PairingStore(this).load();
                } catch (GeneralSecurityException | IOException e) {
                    // 凭据读不出来就按原样继续，下次启动再处理。
                }
                if (credentials != null) {
                    addressPool = new AddressPool(credentials.addresses);
                }
                if (webView != null) {
                    webView.evaluateJavascript(
                            "window.miniConnRerender && window.miniConnRerender()",
                            null);
                }
                probeAddresses();
            }
            return;
        }
        if (requestCode != REQUEST_FILE_CHOOSER || fileCallback == null) {
            return;
        }
        Uri[] result = parseFileChooserResult(resultCode, data);
        fileCallback.onReceiveValue(result);
        fileCallback = null;
        cameraOutput = null;
    }

    /**
     * 解析文件选择器返回（支持多图/多文件）：WebChromeClient.FileChooserParams.parseResult()
     * 只认单个 data.getData()，多选时系统把文件放在 ClipData 里；部分 ROM 还会同时填
     * data.getData()（第 1 项）和 ClipData（全部），因此必须优先拆 ClipData。
     */
    private Uri[] parseFileChooserResult(int resultCode, Intent data) {
        if (resultCode != RESULT_OK) {
            return null;
        }
        if (data != null && data.getClipData() != null) {
            ClipData clip = data.getClipData();
            int count = clip.getItemCount();
            if (count > 0) {
                List<Uri> uris = new ArrayList<Uri>(count);
                for (int i = 0; i < count; i += 1) {
                    Uri uri = clip.getItemAt(i).getUri();
                    if (uri != null) {
                        uris.add(uri);
                    }
                }
                if (!uris.isEmpty()) {
                    return uris.toArray(new Uri[0]);
                }
            }
        }
        Uri[] result = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
        if (result != null && result.length > 0) {
            return result;
        }
        if (data != null && data.getData() != null) {
            return new Uri[] { data.getData() };
        }
        if (cameraOutput != null && sizeOf(cameraOutput) > 0) {
            return new Uri[] { cameraOutput };
        }
        return null;
    }

    private long sizeOf(Uri uri) {
        try (android.content.res.AssetFileDescriptor fd =
                     getContentResolver().openAssetFileDescriptor(uri, "r")) {
            return fd == null ? -1 : fd.getLength();
        } catch (Exception err) {
            return -1;
        }
    }

    /**
     * 系统返回手势/返回键（2026-11-10）。
     *
     * 手机上从边缘往右滑会触发"返回"，但设置面板是我们网页里的一层浮层，
     * 原来这个手势会直接把页面往回翻甚至退出 App——**看起来像是滑动返回失灵**。
     * 现在先问页面一句"有没有打开的浮层"，有就关掉，没有才走原来的逻辑。
     */
    @Override
    public void onBackPressed() {
        if (webView == null) {
            super.onBackPressed();
            return;
        }
        webView.evaluateJavascript(
                "(function(){try{return !!(window.miniCloseTop&&window.miniCloseTop());}catch(e){return false;}})()",
                value -> {
                    if ("true".equals(value)) {
                        return; // 页面自己收掉了浮层，这一下返回就到此为止
                    }
                    if (webView != null && webView.canGoBack()) {
                        webView.goBack();
                    } else {
                        MainActivity.super.onBackPressed();
                    }
                });
    }

    /** 原生 16kHz 语音录音桥（供网页端 page-asr.js 在局域网 HTTP 与 HTTPS 下统一调用）。 */
    private final class AudioBridge {
        @JavascriptInterface
        public String start(final String opId) {
            if (destroyed || voiceRecorder == null || opId == null || opId.isEmpty()) {
                return "failed";
            }
            if (Build.VERSION.SDK_INT >= 23
                    && checkSelfPermission("android.permission.RECORD_AUDIO")
                    != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                pendingVoiceOpId = opId;
                mainHandler.post(new Runnable() {
                    @Override
                    public void run() {
                        if (!destroyed) {
                            requestPermissions(
                                    new String[] { "android.permission.RECORD_AUDIO" },
                                    REQUEST_RECORD_AUDIO);
                        }
                    }
                });
                return "pending";
            }
            return startNativeVoice(opId) ? "ok" : "failed";
        }

        @JavascriptInterface
        public void stop(final String opId) {
            if (voiceRecorder != null && opId != null) {
                voiceRecorder.stop(opId);
            }
        }

        @JavascriptInterface
        public void cancel(final String opId) {
            if (opId != null && opId.equals(pendingVoiceOpId)) {
                pendingVoiceOpId = null;
            }
            if (voiceRecorder != null) {
                voiceRecorder.cancel();
            }
        }
    }

    private boolean startNativeVoice(final String opId) {
        if (voiceRecorder == null) {
            return false;
        }
        return voiceRecorder.start(opId, new VoiceRecorder.Listener() {
            @Override
            public void onLevel(final float level) {
                evalVoiceJs("if(window.__miniAudioLevel)window.__miniAudioLevel("
                        + String.format(Locale.US, "%.3f", level) + ");");
            }

            @Override
            public void onLimitReached(final String id) {
                evalVoiceJs("if(window.__miniAudioLimit)window.__miniAudioLimit("
                        + JSONObject.quote(id) + ");");
            }

            @Override
            public void onResult(final String id, final String wavBase64) {
                evalVoiceJs("if(window.__miniAudioResult)window.__miniAudioResult("
                        + JSONObject.quote(id) + "," + JSONObject.quote(wavBase64) + ");");
            }

            @Override
            public void onError(final String id, final String code) {
                evalVoiceJs("if(window.__miniAudioError)window.__miniAudioError("
                        + JSONObject.quote(id) + "," + JSONObject.quote(code) + ");");
            }
        });
    }

    private void evalVoiceJs(final String js) {
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                if (!destroyed && webView != null) {
                    webView.evaluateJavascript(js, null);
                }
            }
        });
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQUEST_RECORD_AUDIO) {
            final String opId = pendingVoiceOpId;
            pendingVoiceOpId = null;
            if (opId == null) {
                return;
            }
            boolean granted = grantResults != null && grantResults.length > 0
                    && grantResults[0] == android.content.pm.PackageManager.PERMISSION_GRANTED;
            if (granted && startNativeVoice(opId)) {
                evalVoiceJs("if(window.__miniAudioStarted)window.__miniAudioStarted("
                        + JSONObject.quote(opId) + ");");
            } else {
                evalVoiceJs("if(window.__miniAudioError)window.__miniAudioError("
                        + JSONObject.quote(opId) + "," + JSONObject.quote(granted ? "failed" : "denied") + ");");
            }
        }
    }

    @Override
    protected void onDestroy() {
        destroyed = true;
        if (voiceRecorder != null) {
            voiceRecorder.cancel();
        }
        try {
            unregisterReceiver(screenReceiver);
        } catch (IllegalArgumentException ignored) {
            // 没注册成功就注销不掉，忽略。
        }
        loadGeneration++;
        if (e2eeBridge != null) {
            e2eeBridge.destroy();
            e2eeBridge = null;
            e2eeClient = null;
        }
        if (webView != null) {
            webView.stopLoading();
            webView.destroy();
        }
        super.onDestroy();
    }
    /**
     * 把一句话按当前语言取好，再安全地嵌进注入的 JS（2026-12-05）。
     *
     * 这些脚本是在页面里拼字符串的，翻不了页面里的词表；所以由 Java 这边
     * 先把中英文选好、再用 JSON 转义塞进去，页面上就不会出现中英混排。
     */
    private static String jsText(String zh) {
        return org.json.JSONObject.quote(UiText.t(zh));
    }

}
