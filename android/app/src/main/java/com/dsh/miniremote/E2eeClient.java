package com.dsh.miniremote;

import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * 原生 E2EE 客户端。RK 只经 SecretStore 读取，不进入 JavascriptInterface 的返回值、日志或异常。
 * 所有回调都是异步的，并投递到构造时给出的 Executor（MainActivity 传 runOnUiThread）。
 */
final class E2eeClient {
    static final long SESSION_TTL_MS = 24L * 60L * 60L * 1000L;
    /** 握手锁：见 ensureSession() 上面那段说明。 */
    private final Object sessionLock = new Object();
    private static final long MAX_GAP = 65_536L;
    private static final int MAX_JSON_BODY = 1024 * 1024;
    private static final int BLOB_CHUNK = 256 * 1024;

    /** 向桥提供当前电脑的密钥与地址；实现方只返回当前项，不持久化副本。 */
    interface SecretStore {
        Config read();
    }

    /** 当前电脑的公开连接参数；rk 是 base64url，baseUrl 可为完整 /mini 地址。 */
    static final class Config {
        final String rk;
        final String keyId;
        final String baseUrl;

        Config(String rk, String keyId, String baseUrl) {
            this.rk = rk == null ? "" : rk;
            this.keyId = keyId == null ? "" : keyId;
            this.baseUrl = baseUrl == null ? "" : baseUrl;
        }
    }

    /** RPC 每次恰好回调一次；json 为 {ok:true,status,body} 或 {ok:false,error}。 */
    interface RpcCallback {
        void onResult(String requestId, String json);
    }

    /** SSE 每帧回调一次；json 为 {ok:true,event}、{ok:false,error} 或 {ok:true,done:true}。 */
    interface StreamCallback {
        void onEvent(String streamId, String json);
    }

    /** 页面与桥可见的稳定错误码，不包含秘密或原始网络堆栈。 */
    enum ErrorCode {
        FORMAT, NETWORK, TIMEOUT, EXPIRED, UNKNOWN_SESSION, SESSION_EXISTS,
        REPLAYED, BAD_TAG, BAD_PROOF, OUT_OF_ORDER, GAP_TOO_LARGE,
        CANCELLED, UNSUPPORTED, UPSTREAM, KEY_UNAVAILABLE, LEGACY, BAD_JSON
    }

    private static final class ClientException extends Exception {
        final ErrorCode code;

        ClientException(ErrorCode code) {
            super(code.name());
            this.code = code;
        }
    }

    private static final class Session {
        String id;
        String keyId;
        byte[] kc2s;
        byte[] ks2c;
        long expiresAt;
        final Map<String, Long> nextSeq = new HashMap<>();
        final Map<String, Long> lastSeq = new HashMap<>();
        final Map<String, Long> lastOrd = new HashMap<>();
        /** 见过的出站序号（按 方向|通道）。并发请求的响应会乱序回来，靠它区分"乱序"和"重放"。 */
        /** 每个方向/通道 65536 位的滑动接收窗口，允许乱序但拒绝同号重试。 */
        final Map<String, long[]> seenBits = new HashMap<>();
    }

    private static final class HttpResult {
        final int status;
        final String text;

        HttpResult(int status, String text) {
            this.status = status;
            this.text = text;
        }
    }

    private final SecretStore secrets;
    private final ExecutorService network;
    private final Executor callbackExecutor;
    private final Map<String, HttpURLConnection> connections = new HashMap<>();
    private final Map<String, RpcCallback> rpcCallbacks = new HashMap<>();
    private final Map<String, StreamCallback> streamCallbacks = new HashMap<>();
    private Session session;
    private String sessionState = "idle";
    private String lastErrorCode = "";
    private String lastErrorMessage = "";
    private long generation;
    private boolean closed;

    E2eeClient(SecretStore secrets, Executor callbackExecutor) {
        this(secrets, Executors.newCachedThreadPool(), callbackExecutor);
    }

    E2eeClient(SecretStore secrets, ExecutorService network, Executor callbackExecutor) {
        if (secrets == null || network == null || callbackExecutor == null) {
            throw new IllegalArgumentException("secrets/network/callbackExecutor 不能为空");
        }
        this.secrets = secrets;
        this.network = network;
        this.callbackExecutor = callbackExecutor;
    }

    /**
     * 异步执行一条加密 RPC。method 仅允许 GET/POST，path 必须是 /mini/api/ 内的路径。
     * 回调在 callbackExecutor 指定线程执行；GET 遇 unknown-session 可换新会话重试一次，POST 不重放。
     */
    void rpc(String requestId, String method, String path, String body, RpcCallback callback) {
        try {
            requireRequest(requestId, method, path, body);
            if (callback == null) throw new ClientException(ErrorCode.FORMAT);
            synchronized (this) {
                if (closed) throw new ClientException(ErrorCode.CANCELLED);
                rpcCallbacks.put(requestId, callback);
            }
            final long atGeneration;
            synchronized (this) { atGeneration = generation; }
            network.execute(() -> runRpc(requestId, method.toUpperCase(), path, body, atGeneration));
        } catch (ClientException error) {
            finishRpcError(requestId, error.code);
        }
    }

    /**
     * 异步上传一个原始字节分片。dataBase64 使用标准 base64，index 从 1 开始，total 为总片数。
     * 回调复用 RpcCallback：中间包为 {ok,ack,received,total}，末包为 {ok,status,body}。
     */
    void uploadChunk(String requestId, String batchId, String path, String contentType,
                     int index, int total, String dataBase64, RpcCallback callback) {
        try {
            requireRequest(requestId, "POST", path, null);
            if (batchId == null || batchId.isEmpty() || index < 1 || total < index || total > 8192 || callback == null) {
                throw new ClientException(ErrorCode.FORMAT);
            }
            byte[] raw = Base64.decode(dataBase64 == null ? "" : dataBase64, Base64.DEFAULT);
            if (raw.length > BLOB_CHUNK) throw new ClientException(ErrorCode.UNSUPPORTED);
            JSONObject inner = new JSONObject();
            inner.put("id", batchId);
            inner.put("path", path);
            inner.put("contentType", contentType == null || contentType.isEmpty() ? "application/octet-stream" : contentType);
            inner.put("index", index);
            inner.put("total", total);
            inner.put("data", dataBase64 == null ? "" : dataBase64);
            startBlob(requestId, "upload", inner, callback);
        } catch (ClientException error) {
            finishRpcError(requestId, error.code);
        } catch (Exception error) {
            finishRpcError(requestId, ErrorCode.FORMAT);
        }
    }

    /** 异步下载一个分片；index 从 0 开始，回调为 {ok,status,contentType,total,index,data,done}。 */
    void downloadChunk(String requestId, String path, int index, RpcCallback callback) {
        try {
            requireRequest(requestId, "GET", path, null);
            if (index < 0 || callback == null) throw new ClientException(ErrorCode.FORMAT);
            JSONObject inner = new JSONObject();
            inner.put("path", path);
            inner.put("index", index);
            startBlob(requestId, "download", inner, callback);
        } catch (ClientException error) {
            finishRpcError(requestId, error.code);
        } catch (Exception error) {
            finishRpcError(requestId, ErrorCode.FORMAT);
        }
    }

    /** 异步打开一条加密 SSE，每帧通过 callback 回调；断线最多换会话重试两次。 */
    void openStream(String streamId, String path, StreamCallback callback) {
        try {
            requireRequest(streamId, "GET", path, null);
            if (callback == null) throw new ClientException(ErrorCode.FORMAT);
            synchronized (this) {
                if (closed) throw new ClientException(ErrorCode.CANCELLED);
                streamCallbacks.put(streamId, callback);
            }
            final long atGeneration;
            synchronized (this) { atGeneration = generation; }
            network.execute(() -> runStream(streamId, path, atGeneration));
        } catch (ClientException error) {
            finishStreamError(streamId, error.code);
        }
    }

    /** 关闭一条流；其它 RPC 与流不受影响。 */
    void closeStream(String streamId) {
        cancel(streamId);
    }

    /** 取消一个请求或流，回调收到 CANCELLED，连接立即断开。 */
    void cancel(String requestId) {
        HttpURLConnection connection;
        RpcCallback rpc;
        StreamCallback stream;
        synchronized (this) {
            connection = connections.remove(requestId);
            rpc = rpcCallbacks.remove(requestId);
            stream = streamCallbacks.remove(requestId);
        }
        if (connection != null) connection.disconnect();
        JSONObject error = errorJson(requestId, ErrorCode.CANCELLED);
        if (rpc != null) post(() -> rpc.onResult(requestId, error.toString()));
        if (stream != null) post(() -> stream.onEvent(requestId, error.toString()));
    }

    /** 切电脑统一入口：取消全部请求、清空会话并使后续旧回调失效。 */
    void cancelAll() {
        List<String> ids;
        synchronized (this) {
            generation += 1;
            ids = new ArrayList<>();
            ids.addAll(rpcCallbacks.keySet());
            for (String id : streamCallbacks.keySet()) if (!ids.contains(id)) ids.add(id);
            for (String id : connections.keySet()) if (!ids.contains(id)) ids.add(id);
            session = null;
            sessionState = "idle";
        }
        for (String id : ids) cancel(id);
    }

    /** 页面销毁时调用；之后不再接受新请求。 */
    void close() {
        cancelAll();
        synchronized (this) { closed = true; }
        network.shutdownNow();
    }

    /**
     * 同步返回桥状态 JSON：mode=encrypted/legacy/unavailable，session=idle/connecting/ready/reconnecting，
     * 另有 keyId、sessionId、expiresAt、generation 与 lastError；绝不包含 RK、盐或 proof。
     */
    synchronized String status() {
        Config config = secrets.read();
        JSONObject out = new JSONObject();
        try {
            String mode = "encrypted";
            // 顺序不能反（2026-12-12 真机）：老配对**两样都没有**——没有 RK，也没有 keyId。
            // 先判 unavailable 会把老配对一律说成 unavailable，而 shim 只认 legacy 才放手，
            // 结果就是老配对上每个请求都拿 KEY_UNAVAILABLE，整页用不了。
            // 所以：没有 RK 但**有 keyId** 才算"该加密却读不到钥匙"；两样都空是旧配对。
            if (config.rk.isEmpty()) mode = config.keyId.isEmpty() ? "legacy" : "unavailable";
            if (config.baseUrl.isEmpty()) mode = "unavailable";
            out.put("ok", true);
            out.put("mode", mode);
            out.put("session", sessionState);
            out.put("keyId", config.keyId);
            out.put("sessionId", session == null ? JSONObject.NULL : session.id);
            out.put("expiresAt", session == null ? 0L : session.expiresAt);
            out.put("generation", generation);
            if (lastErrorCode.isEmpty()) {
                out.put("lastError", JSONObject.NULL);
            } else {
                JSONObject error = new JSONObject();
                error.put("code", lastErrorCode);
                error.put("message", lastErrorMessage);
                out.put("lastError", error);
            }
        } catch (JSONException ignored) {
            // 这些固定字段不会失败。
        }
        return out.toString();
    }

    private void runRpc(String requestId, String method, String path, String body, long atGeneration) {
        try {
            int attempts = 0;
            while (true) {
                try {
                    JSONObject result = rpcOnce(requestId, method, path, body, atGeneration);
                    finishRpc(requestId, result);
                    return;
                } catch (ClientException error) {
                    if (error.code == ErrorCode.UNKNOWN_SESSION && method.equals("GET") && attempts == 0) {
                        attempts += 1;
                        synchronized (this) { session = null; }
                        continue;
                    }
                    throw error;
                }
            }
        } catch (ClientException error) {
            finishRpcError(requestId, error.code);
        } catch (Exception error) {
            finishRpcError(requestId, ErrorCode.NETWORK);
        }
    }

    private void startBlob(String requestId, String type, JSONObject inner, RpcCallback callback) throws ClientException {
        synchronized (this) {
            if (closed) throw new ClientException(ErrorCode.CANCELLED);
            rpcCallbacks.put(requestId, callback);
        }
        final long atGeneration;
        synchronized (this) { atGeneration = generation; }
        network.execute(() -> {
            try {
                finishRpc(requestId, blobOnce(requestId, type, inner, atGeneration));
            } catch (ClientException error) {
                finishRpcError(requestId, error.code);
            } catch (Exception error) {
                finishRpcError(requestId, ErrorCode.NETWORK);
            }
        });
    }

    private JSONObject blobOnce(String requestId, String type, JSONObject inner, long atGeneration) throws Exception {
        if (isCancelled(requestId, atGeneration)) throw new ClientException(ErrorCode.CANCELLED);
        Session current = ensureSession();
        long seq = nextSeq(current, "c2s", type);
        JSONObject fields = envelopeFields(current, type, "c2s", seq, 0);
        JSONObject sealed = seal(current.kc2s, aad(fields), inner.toString().getBytes(StandardCharsets.UTF_8));
        fields.put("n", sealed.getString("n"));
        fields.put("data", sealed.getString("data"));
        JSONObject reply = requestJson(requestId, "POST", "/mini/e2e/v1/blob", fields, 30_000);
        if (!current.id.equals(reply.getString("sid")) || !"s2c".equals(reply.getString("d"))
                || !type.equals(reply.getString("t"))) {
            throw new ClientException(ErrorCode.FORMAT);
        }
        byte[] opened = open(current.ks2c, aad(reply), reply.getString("n"), reply.getString("data"));
        accept(current, "s2c", type, reply.getLong("seq"), reply.getLong("ord"));
        JSONObject result = new JSONObject(new String(opened, StandardCharsets.UTF_8));
        result.put("requestId", requestId);
        return result;
    }

    private JSONObject rpcOnce(String requestId, String method, String path, String body, long atGeneration) throws Exception {
        if (isCancelled(requestId, atGeneration)) throw new ClientException(ErrorCode.CANCELLED);
        Session current = ensureSession();
        long seq = nextSeq(current, "c2s", "rpc");
        JSONObject inner = new JSONObject();
        inner.put("method", method);
        inner.put("path", path);
        inner.put("body", body == null || body.trim().isEmpty() ? new JSONObject() : new JSONTokener(body).nextValue());
        JSONObject fields = envelopeFields(current, "rpc", "c2s", seq, 0);
        String aad = aad(fields);
        JSONObject sealed = seal(current.kc2s, aad, inner.toString().getBytes(StandardCharsets.UTF_8));
        fields.put("n", sealed.getString("n"));
        fields.put("data", sealed.getString("data"));
        JSONObject reply = requestJson(requestId, "POST", "/mini/e2e/v1/rpc", fields, 15_000);
        if (!current.id.equals(reply.getString("sid")) || !"s2c".equals(reply.getString("d"))) {
            throw new ClientException(ErrorCode.FORMAT);
        }
        String responseAad = aad(reply);
        byte[] opened = open(current.ks2c, responseAad, reply.getString("n"), reply.getString("data"));
        accept(current, "s2c", "rpc", reply.getLong("seq"), reply.getLong("ord"));
        JSONObject plain = new JSONObject(new String(opened, StandardCharsets.UTF_8));
        JSONObject result = new JSONObject();
        result.put("ok", true);
        result.put("requestId", requestId);
        result.put("status", plain.getInt("status"));
        result.put("contentType", "application/json");
        result.put("body", plain.getString("body"));
        return result;
    }

    private void runStream(String streamId, String path, long atGeneration) {
        int attempt = 0;
        try {
            while (true) {
                try {
                    streamOnce(streamId, path, atGeneration);
                    return;
                } catch (IOException error) {
                    if (attempt >= 2 || isCancelled(streamId, atGeneration)) throw new ClientException(ErrorCode.NETWORK);
                    attempt += 1;
                    synchronized (this) { session = null; sessionState = "reconnecting"; }
                } catch (ClientException error) {
                    boolean retry = error.code == ErrorCode.UNKNOWN_SESSION
                            || error.code == ErrorCode.NETWORK || error.code == ErrorCode.TIMEOUT;
                    if (!retry || attempt >= 2 || isCancelled(streamId, atGeneration)) throw error;
                    attempt += 1;
                    synchronized (this) { session = null; sessionState = "reconnecting"; }
                }
            }
        } catch (ClientException error) {
            finishStreamError(streamId, error.code);
        } catch (Exception error) {
            finishStreamError(streamId, ErrorCode.NETWORK);
        }
    }

    private void streamOnce(String streamId, String path, long atGeneration) throws Exception {
        Session current = ensureSession();
        long seq = nextSeq(current, "c2s", "stream");
        JSONObject fields = envelopeFields(current, "stream", "c2s", seq, 0);
        JSONObject inner = new JSONObject();
        inner.put("path", path);
        JSONObject sealed = seal(current.kc2s, aad(fields), inner.toString().getBytes(StandardCharsets.UTF_8));
        fields.put("n", sealed.getString("n"));
        fields.put("data", sealed.getString("data"));
        JSONObject opened = requestJson(streamId, "POST", "/mini/e2e/v1/stream/open", fields, 15_000);
        String ticket = opened.getString("ticket");
        String query = "/mini/e2e/v1/stream?sid=" + urlEncode(current.id) + "&ticket=" + urlEncode(ticket);
        HttpURLConnection connection = openConnection("GET", query, 15_000, 0);
        synchronized (this) { connections.put(streamId, connection); }
        try {
            connection.connect();
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) {
                throw serverError(readFully(connection.getErrorStream()));
            }
            BufferedReader reader = new BufferedReader(new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8));
            StringBuilder block = new StringBuilder();
            String line;
            while ((line = reader.readLine()) != null) {
                if (isCancelled(streamId, atGeneration)) throw new ClientException(ErrorCode.CANCELLED);
                if (line.isEmpty()) {
                    if (block.length() > 0) {
                        acceptSseBlock(current, streamId, block.toString());
                        block.setLength(0);
                    }
                } else {
                    block.append(line).append('\n');
                }
            }
            if (block.length() > 0) acceptSseBlock(current, streamId, block.toString());
            JSONObject done = new JSONObject();
            done.put("ok", true);
            done.put("done", true);
            finishStream(streamId, done);
        } finally {
            synchronized (this) { connections.remove(streamId); }
            connection.disconnect();
        }
    }

    private void acceptSseBlock(Session current, String streamId, String block) throws Exception {
        Map<String, String> values = new HashMap<>();
        for (String line : block.split("\\n")) {
            if (line.isEmpty() || line.startsWith(":")) continue;
            int colon = line.indexOf(':');
            String name = colon < 0 ? line : line.substring(0, colon);
            String value = colon < 0 ? "" : line.substring(colon + 1).replaceFirst("^ ", "");
            values.merge(name, value, (a, b) -> a + "\n" + b);
        }
        if (values.isEmpty()) return;
        String raw = values.get("data");
        if (raw == null) return;
        JSONObject envelope = new JSONObject(raw);
        byte[] opened = open(current.ks2c, aad(envelope), envelope.getString("n"), envelope.getString("data"));
        acceptStreamEvent(current, streamId, envelope.getLong("seq"), envelope.getLong("ord"));
        JSONObject event = new JSONObject();
        event.put("ok", true);
        event.put("streamId", streamId);
        event.put("event", new JSONObject(new String(opened, StandardCharsets.UTF_8)));
        finishStream(streamId, event);
    }

    /**
     * 保证"同一时刻只有一个线程在建会话"（2026-12-12 真机）。
     *
     * 原来第一个 synchronized 块只是读一下有没有会话，握手在锁外做——首屏几个请求
     * 同时到达时，两边都看见 session==null，就各建了一个会话，各自从 1 开始数序号，
     * 后一个被服务端判成 REPLAYED。表现是首屏偶尔冒一句「连接数据没有通过安全校验」。
     */
    private Session ensureSession() throws Exception {
        synchronized (this) {
            if (session != null && System.currentTimeMillis() < session.expiresAt) return session;
            sessionState = "connecting";
        }
        synchronized (sessionLock) {
            synchronized (this) {
                if (session != null && System.currentTimeMillis() < session.expiresAt) return session;
            }
            return establishSession();
        }
    }

    private Session establishSession() throws Exception {
        Config config = secrets.read();
        if (config.rk.isEmpty()) throw new ClientException(ErrorCode.LEGACY);
        if (config.keyId.isEmpty() || config.baseUrl.isEmpty()) throw new ClientException(ErrorCode.KEY_UNAVAILABLE);
        byte[] rk = decode(config.rk);
        if (rk.length != 32) throw new ClientException(ErrorCode.KEY_UNAVAILABLE);
        URI base = URI.create(config.baseUrl);
        String scheme = base.getScheme() == null ? "" : base.getScheme().toLowerCase();
        if (!scheme.equals("http") && !scheme.equals("https")) throw new ClientException(ErrorCode.FORMAT);
        if (base.getRawAuthority() == null || base.getRawUserInfo() != null) throw new ClientException(ErrorCode.FORMAT);
        String host = base.getRawAuthority().toLowerCase();
        String origin = scheme + "://" + base.getRawAuthority();

        JSONObject challengeRequest = new JSONObject();
        challengeRequest.put("keyId", config.keyId);
        JSONObject challengeReply = requestJson("", "POST", origin + "/mini/e2e/v1/challenge", challengeRequest, 15_000);
        String challenge = challengeReply.getString("challenge");
        String sid = randomText(16);
        String salt = randomText(16);
        String nonce = randomText(16);
        JSONArray message = new JSONArray();
        message.put("dsh-e2ee-session-v1");
        message.put(challenge);
        message.put(config.keyId);
        message.put(sid);
        message.put(salt);
        message.put(nonce);
        message.put(host);
        String proof = encode(hmac(rk, message.toString().getBytes(StandardCharsets.UTF_8)));
        JSONObject proofRequest = new JSONObject();
        proofRequest.put("keyId", config.keyId);
        proofRequest.put("challenge", challenge);
        proofRequest.put("sessionId", sid);
        proofRequest.put("sessionSalt", salt);
        proofRequest.put("clientNonce", nonce);
        proofRequest.put("proof", proof);
        JSONObject established = requestJson("", "POST", origin + "/mini/e2e/v1/session", proofRequest, 15_000);
        byte[] material = hkdf(rk, decode(salt), new JSONArray().put("dsh-e2ee-v1").put(config.keyId).put(sid).toString().getBytes(StandardCharsets.UTF_8), 32);
        Session created = new Session();
        created.id = established.getString("sessionId");
        created.keyId = config.keyId;
        created.kc2s = hkdf(material, new byte[0], "client-to-server".getBytes(StandardCharsets.UTF_8), 32);
        created.ks2c = hkdf(material, new byte[0], "server-to-client".getBytes(StandardCharsets.UTF_8), 32);
        created.expiresAt = System.currentTimeMillis() + SESSION_TTL_MS;
        synchronized (this) {
            session = created;
            sessionState = "ready";
        }
        return created;
    }

    private JSONObject requestJson(String requestId, String method, String path, JSONObject body, int timeoutMs) throws Exception {
        HttpURLConnection connection = openConnection(method, path, timeoutMs, timeoutMs);
        if (!requestId.isEmpty()) synchronized (this) { connections.put(requestId, connection); }
        try {
            if (body != null) {
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                byte[] raw = body.toString().getBytes(StandardCharsets.UTF_8);
                connection.setFixedLengthStreamingMode(raw.length);
                try (OutputStream out = connection.getOutputStream()) { out.write(raw); }
            }
            int status = connection.getResponseCode();
            String text = readFully(status >= 400 ? connection.getErrorStream() : connection.getInputStream());
            if (status < 200 || status >= 300) throw serverError(text);
            return new JSONObject(text);
        } finally {
            if (!requestId.isEmpty()) synchronized (this) { connections.remove(requestId); }
            connection.disconnect();
        }
    }

    private HttpURLConnection openConnection(String method, String path, int connectTimeout, int readTimeout) throws Exception {
        Config config = secrets.read();
        URI base = URI.create(config.baseUrl);
        String origin = base.getScheme() + "://" + base.getRawAuthority();
        URL url = path.startsWith("http://") || path.startsWith("https://") ? new URL(path) : new URL(origin + path);
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        connection.setRequestMethod(method);
        connection.setConnectTimeout(connectTimeout);
        connection.setReadTimeout(readTimeout);
        connection.setRequestProperty("Accept", "application/json, text/event-stream");
        connection.setRequestProperty("Accept-Encoding", "identity");
        return connection;
    }

    private static String readFully(InputStream input) throws IOException {
        if (input == null) return "";
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int count;
        while ((count = input.read(buffer)) >= 0) out.write(buffer, 0, count);
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    private static ClientException serverError(String text) {
        try {
            String code = new JSONObject(text).optString("code");
            return new ClientException(mapServerCode(code));
        } catch (Exception ignored) {
            return new ClientException(ErrorCode.UPSTREAM);
        }
    }

    private static ErrorCode mapServerCode(String code) {
        if (code == null) return ErrorCode.UPSTREAM;
        if (code.equals("unknown-session")) return ErrorCode.UNKNOWN_SESSION;
        if (code.equals("session-exists")) return ErrorCode.SESSION_EXISTS;
        if (code.equals("bad-tag")) return ErrorCode.BAD_TAG;
        if (code.equals("bad-proof")) return ErrorCode.BAD_PROOF;
        if (code.equals("replayed")) return ErrorCode.REPLAYED;
        if (code.equals("out-of-order")) return ErrorCode.OUT_OF_ORDER;
        if (code.equals("gap-too-large")) return ErrorCode.GAP_TOO_LARGE;
        if (code.equals("ticket-expired") || code.equals("challenge-expired")) return ErrorCode.EXPIRED;
        if (code.equals("unsupported")) return ErrorCode.UNSUPPORTED;
        if (code.equals("format") || code.equals("bad-json")) return ErrorCode.FORMAT;
        if (code.equals("timeout")) return ErrorCode.TIMEOUT;
        return ErrorCode.UPSTREAM;
    }

    private void requireRequest(String id, String method, String path, String body) throws ClientException {
        if (id == null || id.isEmpty() || method == null || path == null) throw new ClientException(ErrorCode.FORMAT);
        if (!method.equalsIgnoreCase("GET") && !method.equalsIgnoreCase("POST")) throw new ClientException(ErrorCode.FORMAT);
        if (!path.startsWith("/mini/api/") || path.contains("..") || path.contains("://")) throw new ClientException(ErrorCode.FORMAT);
        if (body != null && body.getBytes(StandardCharsets.UTF_8).length > MAX_JSON_BODY) throw new ClientException(ErrorCode.UNSUPPORTED);
    }

    private static JSONObject envelopeFields(Session session, String type, String direction, long seq, long ord) throws JSONException {
        JSONObject out = new JSONObject();
        out.put("v", 1);
        out.put("t", type);
        out.put("kid", session.keyId);
        out.put("sid", session.id);
        out.put("d", direction);
        out.put("seq", seq);
        out.put("ord", ord);
        return out;
    }

    private static String aad(JSONObject fields) throws JSONException {
        JSONArray out = new JSONArray();
        out.put("DSH-E2EE-v1");
        out.put(fields.getInt("v"));
        out.put(fields.getString("t"));
        out.put(fields.getString("kid"));
        out.put(fields.getString("sid"));
        out.put(fields.getString("d"));
        out.put(fields.getLong("seq"));
        out.put(fields.getLong("ord"));
        out.put(fields.getString("t"));
        return out.toString();
    }

    private static long nextSeq(Session session, String direction, String route) {
        // 必须原子（2026-12-12 真机）：首屏会同时发好几个请求，两个线程读到同一个
        // "下一个序号"时，后到的那个会被服务端判成 REPLAYED——页面看到的就是
        // 「连接数据没有通过安全校验」，而且只在并发那一刻出现，很难复现。
        synchronized (session) {
            String key = direction + "|" + route;
            long next = session.nextSeq.getOrDefault(key, 1L);
            session.nextSeq.put(key, next + 1);
            return next;
        }
    }

    /**
     * 出站序号采用 65536 位滑动窗口：乱序的新号允许，窗口内同号重试一律拒绝。
     * 位图按序号循环使用；最高号推进时清掉新号与过期号的旧位，内存固定为 8 KiB/通道。
     */
    private static void accept(Session session, String direction, String route, long seq, long ord) throws ClientException {
        synchronized (session) {
            String key = direction + "|" + route;
            acceptSequenceLocked(session, key, seq);
            if (ord < 0) throw new ClientException(ErrorCode.FORMAT);
            if (ord > 0) {
                long previous = session.lastOrd.getOrDefault(key, 0L);
                if (ord != previous + 1) throw new ClientException(ErrorCode.OUT_OF_ORDER);
                session.lastOrd.put(key, ord);
            }
        }
    }

    private static void acceptSequenceLocked(Session session, String key, long seq) throws ClientException {
        if (seq < 1) throw new ClientException(ErrorCode.FORMAT);
        long last = session.lastSeq.getOrDefault(key, 0L);
        long[] bits = session.seenBits.computeIfAbsent(key, (k) -> new long[(int) (MAX_GAP / 64)]);
        if (seq <= last) {
            if (seq <= last - MAX_GAP || bitGet(bits, seq)) throw new ClientException(ErrorCode.REPLAYED);
            bitSet(bits, seq);
            return;
        }
        if (seq > last + MAX_GAP) throw new ClientException(ErrorCode.GAP_TOO_LARGE);
        for (long number = last + 1; number <= seq; number++) {
            bitClear(bits, number);
            long expired = number - MAX_GAP;
            if (expired > 0) bitClear(bits, expired);
        }
        bitSet(bits, seq);
        session.lastSeq.put(key, seq);
    }

    private static int bitIndex(long seq) {
        return (int) (seq % MAX_GAP);
    }

    private static boolean bitGet(long[] bits, long seq) {
        int index = bitIndex(seq);
        return (bits[index >>> 6] & (1L << (index & 63))) != 0;
    }

    private static void bitSet(long[] bits, long seq) {
        int index = bitIndex(seq);
        bits[index >>> 6] |= 1L << (index & 63);
    }

    private static void bitClear(long[] bits, long seq) {
        int index = bitIndex(seq);
        bits[index >>> 6] &= ~(1L << (index & 63));
    }

    /**
     * 收一条流事件：**序号按路由算，帧序按流算**（2026-12-12 真机）。
     *
     * 服务端每条 SSE 连接都从 ord=1 重新数（见 lib/e2ee/http.js 的 stream()），而
     * seq 是同一个 (会话, 方向, route) 上递增的。原来两样都用同一个键，于是**第二条并发流**
     * 的 ord=1 撞上第一条流已经到 5，被判 OUT_OF_ORDER——现象是页面自己的推送好好的，
     * 再开一条流就报「连接数据没有通过安全校验」。
     */
    private static void acceptStreamEvent(Session session, String streamId, long seq, long ord) throws ClientException {
        synchronized (session) {
            String key = "s2c|stream";
            acceptSequenceLocked(session, key, seq);
            if (ord < 1) throw new ClientException(ErrorCode.FORMAT);
            String ordKey = key + "|" + streamId;
            long previous = session.lastOrd.getOrDefault(ordKey, 0L);
            if (ord != previous + 1) throw new ClientException(ErrorCode.OUT_OF_ORDER);
            session.lastOrd.put(ordKey, ord);
        }
    }

    private static JSONObject seal(byte[] key, String aad, byte[] plaintext) throws Exception {
        byte[] nonce = randomBytes(12);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, nonce));
        cipher.updateAAD(aad.getBytes(StandardCharsets.UTF_8));
        byte[] data = cipher.doFinal(plaintext);
        JSONObject out = new JSONObject();
        out.put("n", encode(nonce));
        out.put("data", encode(data));
        return out;
    }

    private static byte[] open(byte[] key, String aad, String nonceText, String dataText) throws Exception {
        byte[] nonce = decode(nonceText);
        byte[] data = decode(dataText);
        if (nonce.length != 12 || data.length < 16) throw new ClientException(ErrorCode.FORMAT);
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, nonce));
            cipher.updateAAD(aad.getBytes(StandardCharsets.UTF_8));
            return cipher.doFinal(data);
        } catch (GeneralSecurityException error) {
            throw new ClientException(ErrorCode.BAD_TAG);
        }
    }

    private static byte[] hkdf(byte[] ikm, byte[] salt, byte[] info, int length) throws GeneralSecurityException {
        byte[] effectiveSalt = salt.length == 0 ? new byte[32] : salt;
        byte[] prk = hmac(effectiveSalt, ikm);
        ByteArrayOutputStream okm = new ByteArrayOutputStream();
        byte[] previous = new byte[0];
        int counter = 1;
        while (okm.size() < length) {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(prk, "HmacSHA256"));
            mac.update(previous);
            mac.update(info);
            mac.update((byte) counter);
            previous = mac.doFinal();
            okm.write(previous, 0, previous.length);
            counter += 1;
        }
        byte[] out = new byte[length];
        System.arraycopy(okm.toByteArray(), 0, out, 0, length);
        return out;
    }

    private static byte[] hmac(byte[] key, byte[] data) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key, "HmacSHA256"));
            return mac.doFinal(data);
        } catch (GeneralSecurityException error) {
            throw new IllegalStateException(error);
        }
    }

    private String randomText(int bytes) {
        return encode(randomBytes(bytes));
    }

    private static byte[] randomBytes(int count) {
        byte[] out = new byte[count];
        new SecureRandom().nextBytes(out);
        return out;
    }

    private static String encode(byte[] value) {
        return Base64.encodeToString(value, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
    }

    private static byte[] decode(String value) {
        return Base64.decode(value, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
    }

    private static String urlEncode(String value) {
        try {
            return java.net.URLEncoder.encode(value, StandardCharsets.UTF_8.name()).replace("+", "%20");
        } catch (Exception error) {
            throw new IllegalStateException(error);
        }
    }

    private void finishRpc(String requestId, JSONObject result) {
        synchronized (this) { lastErrorCode = ""; lastErrorMessage = ""; }
        RpcCallback callback;
        synchronized (this) { callback = rpcCallbacks.remove(requestId); }
        if (callback != null) post(() -> callback.onResult(requestId, result.toString()));
    }

    private void finishRpcError(String requestId, ErrorCode code) {
        recordError(code);
        JSONObject error = errorJson(requestId, code);
        RpcCallback callback;
        synchronized (this) { callback = rpcCallbacks.remove(requestId); }
        if (callback != null) post(() -> callback.onResult(requestId, error.toString()));
    }

    private void finishStream(String streamId, JSONObject event) {
        synchronized (this) { lastErrorCode = ""; lastErrorMessage = ""; }
        StreamCallback callback;
        synchronized (this) {
            callback = event.optBoolean("done", false)
                    ? streamCallbacks.remove(streamId) : streamCallbacks.get(streamId);
        }
        if (callback != null) post(() -> callback.onEvent(streamId, event.toString()));
    }

    private void finishStreamError(String streamId, ErrorCode code) {
        recordError(code);
        JSONObject error = errorJson(streamId, code);
        StreamCallback callback;
        synchronized (this) { callback = streamCallbacks.remove(streamId); }
        if (callback != null) post(() -> callback.onEvent(streamId, error.toString()));
    }

    private void recordError(ErrorCode code) {
        synchronized (this) {
            lastErrorCode = code.name();
            lastErrorMessage = errorMessage(code);
        }
    }

    private static JSONObject errorJson(String id, ErrorCode code) {
        JSONObject out = new JSONObject();
        try {
            out.put("ok", false);
            out.put("requestId", id);
            out.put("streamId", id);
            JSONObject error = new JSONObject();
            error.put("code", code.name());
            error.put("message", errorMessage(code));
            out.put("error", error);
        } catch (JSONException ignored) {
            // 固定字段不会失败。
        }
        return out;
    }

    private static String errorMessage(ErrorCode code) {
        if (code == ErrorCode.CANCELLED) return "请求已取消。";
        if (code == ErrorCode.LEGACY) return "这台电脑仍在使用旧配对，连接未加密。";
        if (code == ErrorCode.KEY_UNAVAILABLE) return "手机读不到这台电脑的加密密钥，请重新扫码。";
        if (code == ErrorCode.BAD_TAG || code == ErrorCode.REPLAYED || code == ErrorCode.OUT_OF_ORDER) {
            return "连接数据没有通过安全校验，请重新连接。";
        }
        if (code == ErrorCode.FORMAT || code == ErrorCode.UNSUPPORTED) return "这个请求暂不支持加密通道。";
        if (code == ErrorCode.EXPIRED) return "安全连接已过期，请重新连接。";
        return "安全连接暂时中断，请重新连接。";
    }

    private boolean isCancelled(String id, long atGeneration) {
        synchronized (this) { return closed || generation != atGeneration; }
    }

    private void post(Runnable runnable) {
        callbackExecutor.execute(runnable);
    }
}
