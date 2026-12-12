package com.dsh.miniremote;

import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONObject;

/** WebView 注册名：MiniE2ee。只转交业务调用，不提供任何取 RK 或会话密钥的方法。 */
final class E2eeBridge {
    private final E2eeClient client;
    private final WebView webView;

    E2eeBridge(E2eeClient client, WebView webView) {
        if (client == null || webView == null) throw new IllegalArgumentException("client/webView 不能为空");
        this.client = client;
        this.webView = webView;
    }

    /** 异步 RPC；页面通过 window.MiniE2eeCallbacks.rpc(requestId, json) 收结果。 */
    @JavascriptInterface
    public void rpc(String requestId, String method, String path, String body) {
        client.rpc(requestId, method, path, body, this::postRpc);
    }

    /** 异步上传一片；结果仍走 MiniE2eeCallbacks.rpc，index 从 1 开始。 */
    @JavascriptInterface
    public void uploadChunk(String requestId, String batchId, String path, String contentType,
                            int index, int total, String dataBase64) {
        client.uploadChunk(requestId, batchId, path, contentType, index, total, dataBase64, this::postRpc);
    }

    /** 异步下载一片；结果仍走 MiniE2eeCallbacks.rpc，index 从 0 开始。 */
    @JavascriptInterface
    public void downloadChunk(String requestId, String path, int index) {
        client.downloadChunk(requestId, path, index, this::postRpc);
    }

    /** 异步打开 SSE；每帧通过 window.MiniE2eeCallbacks.stream(streamId, json) 推送。 */
    @JavascriptInterface
    public void openStream(String streamId, String path) {
        client.openStream(streamId, path, this::postStream);
    }

    /** 只关闭指定 streamId。 */
    @JavascriptInterface
    public void closeStream(String streamId) {
        client.closeStream(streamId);
    }

    /** 取消一个 RPC 或流；若是最后一项在途操作，该 ID 的回调为 CANCELLED。 */
    @JavascriptInterface
    public void cancel(String requestId) {
        client.cancel(requestId);
    }

    /** 切电脑统一调用：取消全部在途工作并清空当前会话。 */
    @JavascriptInterface
    public void cancelAll() {
        client.cancelAll();
    }

    /** 同步返回 E2eeClient.status() 的 JSON 字符串，字段不含密钥。 */
    @JavascriptInterface
    public String status() {
        return client.status();
    }

    /** 页面销毁时解除回调并停止客户端。 */
    void destroy() {
        client.close();
    }

    private void postRpc(String requestId, String json) {
        evaluate("rpc", requestId, json);
    }

    private void postStream(String streamId, String json) {
        evaluate("stream", streamId, json);
    }

    private void evaluate(String kind, String id, String json) {
        webView.post(() -> {
            String script = "if(window.MiniE2eeCallbacks&&window.MiniE2eeCallbacks." + kind + "){"
                    + "window.MiniE2eeCallbacks." + kind + "(" + JSONObject.quote(id) + "," + JSONObject.quote(json) + ");}";
            webView.evaluateJavascript(script, null);
        });
    }
}
