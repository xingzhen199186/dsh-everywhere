package com.dsh.miniremote;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * DeepSeek 云端文件上传（2026-11-30）。
 *
 * 用户裁决：文件解析与 OCR 只走 DeepSeek 云端；**App 直连**，网页版走电脑中转。
 * 因此这里保存一把只属于 App 的 Key——存在 App 私有目录（SharedPreferences），
 * 网页只能问"配没配"，拿不到 Key 本身。
 *
 * 上传语义照参考项目（MIT 的 chat-demo）：先 POST &lt;apiOrigin&gt;/anthropic/v1/files
 * 拿 file_id，消息里再引用。本类只负责"上传并拿回编号"。
 */
final class CloudFiles {

    private static final String PREF = "mini_cloud";
    private static final String KEY_API = "apiKey";
    private static final String KEY_ORIGIN = "apiOrigin";
    private static final String DEFAULT_ORIGIN = "https://api.deepseek.com";

    private CloudFiles() {}

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREF, Context.MODE_PRIVATE);
    }

    static boolean hasKey(Context ctx) {
        String k = prefs(ctx).getString(KEY_API, "");
        return k != null && !k.trim().isEmpty();
    }

    static void setKey(Context ctx, String key) {
        prefs(ctx).edit().putString(KEY_API, key == null ? "" : key.trim()).apply();
    }

    static void clearKey(Context ctx) {
        prefs(ctx).edit().remove(KEY_API).apply();
    }

    static String origin(Context ctx) {
        String o = prefs(ctx).getString(KEY_ORIGIN, DEFAULT_ORIGIN);
        if (o == null || o.trim().isEmpty()) return DEFAULT_ORIGIN;
        o = o.trim();
        while (o.endsWith("/")) o = o.substring(0, o.length() - 1);
        return isAllowedOrigin(o) ? o : DEFAULT_ORIGIN;
    }

    static void setOrigin(Context ctx, String value) {
        String o = value == null ? "" : value.trim();
        while (o.endsWith("/")) o = o.substring(0, o.length() - 1);
        prefs(ctx).edit().putString(KEY_ORIGIN, isAllowedOrigin(o) ? o : DEFAULT_ORIGIN).apply();
    }

    /**
     * 地址只许两种：https:// 任何主机，或本机回环的 http://。
     * 明文 http 指向外部主机时，Key 会以明文过网——直接拒绝。
     */
    static boolean isAllowedOrigin(String o) {
        if (o == null) return false;
        if (o.startsWith("https://")) return o.length() > 8;
        return o.startsWith("http://127.0.0.1") || o.startsWith("http://localhost");
    }

    /** 错误码翻成人话：网页与用户看到的都是这一句，不用再猜状态码含义。 */
    static String humanError(int status, String raw) {
        switch (status) {
            case 401: return "Key 无效，请到 App 设置里重新填写";
            case 402: return "DeepSeek 账户余额不足";
            case 413: return "文件太大，DeepSeek 拒收";
            case 429: return "请求太频繁，稍等一会儿再试";
            default:
                if (status >= 500) return "DeepSeek 服务暂时不可用（" + status + "）";
                return raw != null && !raw.isEmpty() ? raw : ("上传失败（" + status + "）");
        }
    }

    /** 同步上传，调用方负责放到后台线程。返回的 JSON 直接交给网页。 */
    static String upload(Context ctx, String purpose, String fileName, String mimeType, byte[] data) {
        JSONObject out = new JSONObject();
        try {
            String key = prefs(ctx).getString(KEY_API, "");
            if (key == null || key.trim().isEmpty()) {
                out.put("ok", false);
                out.put("error", "还没有配置 DeepSeek API Key");
                return out.toString();
            }
            String boundary = "----dshMini" + System.currentTimeMillis();
            HttpURLConnection conn = (HttpURLConnection) new URL(origin(ctx) + "/anthropic/v1/files").openConnection();
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(120000);
            conn.setRequestProperty("Authorization", "Bearer " + key.trim());
            conn.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + boundary);

            String safeName = fileName == null || fileName.isEmpty() ? "upload.bin" : fileName;
            String safeType = mimeType == null || mimeType.isEmpty() ? "application/octet-stream" : mimeType;
            String safePurpose = purpose == null || purpose.isEmpty() ? "user_data" : purpose;

            ByteArrayOutputStream body = new ByteArrayOutputStream();
            write(body, "--" + boundary + "\r\n");
            write(body, "Content-Disposition: form-data; name=\"purpose\"\r\n\r\n" + safePurpose + "\r\n");
            write(body, "--" + boundary + "\r\n");
            write(body, "Content-Disposition: form-data; name=\"file\"; filename=\"" + safeName + "\"\r\n");
            write(body, "Content-Type: " + safeType + "\r\n\r\n");
            body.write(data);
            write(body, "\r\n--" + boundary + "--\r\n");

            try (OutputStream os = conn.getOutputStream()) {
                os.write(body.toByteArray());
            }

            int status = conn.getResponseCode();
            InputStream is = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String text = readAll(is);
            if (status == 200 || status == 201) {
                String id = "";
                try {
                    JSONObject json = new JSONObject(text);
                    id = json.optString("id", json.optString("file_id", ""));
                } catch (Exception ignored) { /* 结构不认识时留空，交由上层提示 */ }
                out.put("ok", !id.isEmpty());
                out.put("fileId", id);
                out.put("status", status);
                if (id.isEmpty()) out.put("error", "上传成功但没拿到文件编号");
            } else {
                out.put("ok", false);
                out.put("status", status);
                out.put("error", humanError(status, text));
            }
            conn.disconnect();
        } catch (Exception e) {
            try {
                out.put("ok", false);
                out.put("error", "网络不通：" + e.getClass().getSimpleName());
            } catch (Exception ignored) { /* JSONObject 不会失败 */ }
        }
        return out.toString();
    }

    private static void write(ByteArrayOutputStream out, String s) throws Exception {
        out.write(s.getBytes(StandardCharsets.UTF_8));
    }

    private static String readAll(InputStream is) {
        if (is == null) return "";
        try (InputStream in = is; ByteArrayOutputStream buf = new ByteArrayOutputStream()) {
            byte[] chunk = new byte[8192];
            int n;
            while ((n = in.read(chunk)) > 0) buf.write(chunk, 0, n);
            return new String(buf.toByteArray(), StandardCharsets.UTF_8);
        } catch (Exception e) {
            return "";
        }
    }
}
