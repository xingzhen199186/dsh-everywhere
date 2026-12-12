package com.dsh.miniremote;

import android.util.Base64;

import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * 配对的端到端加密：从二维码片段里取根密钥，算出公开索引与人眼比对的确认码。
 *
 * 电脑把根密钥放在配对链接的 `#` 片段里。浏览器不会把 `#` 后面的东西发给服务器，
 * 所以中继、反代、日志都看不到它——这正是「电脑和手机之间只有它们自己知道」的来源。
 *
 * **确认码必须在本机算。** 如果直接显示服务端回的那一个，中途换过钥匙的一方也能让
 * 两端显示一致，那这行字就没有意义了。服务端回的值只用来核对，不拿来显示。
 *
 * 算法与电脑端逐字节一致（见 lib/e2ee/keys.js）：keyId = SHA-256(前缀‖rk) 取前 16 字节；
 * 确认码 = HKDF-SHA256 取 5 字节，再按 base32 编成 8 位。
 */
final class E2ee {
    /** 二维码片段前缀，后面跟着 `v1.`。 */
    private static final String PREFIX = "e2ee=v1.";
    private static final String BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

    private E2ee() {
    }

    /** 从二维码里解出来的一套东西；confirm 是本机算的，不是服务端给的。 */
    static final class Pair {
        final byte[] rk;
        final String keyId;
        final String confirm;

        Pair(byte[] rk, String keyId, String confirm) {
            this.rk = rk;
            this.keyId = keyId;
            this.confirm = confirm;
        }

        /** 存进本机加密存储时用的形状（和电脑端同一个 base64url）。 */
        String rkText() {
            return encode(rk);
        }
    }

    /**
     * 解析配对链接里的加密片段。
     *
     * @param fragment `#` 之后的那一段；老二维码没有片段，返回 null
     * @throws IllegalArgumentException 片段存在但内容不对（版本不认识、长度不对、密钥与索引对不上）
     */
    static Pair parse(String fragment) {
        if (fragment == null || fragment.isEmpty()) {
            return null;
        }
        if (!fragment.startsWith(PREFIX)) {
            throw new IllegalArgumentException(
                    UiText.t("配对码里的加密信息版本不认识，请升级电脑端插件后重新生成二维码。"));
        }
        String rest = fragment.substring(PREFIX.length());
        int dot = rest.lastIndexOf('.');
        if (dot <= 0 || dot == rest.length() - 1) {
            throw new IllegalArgumentException(UiText.t("配对码里的加密信息不完整，请重新生成二维码再扫。"));
        }
        byte[] rk = null;
        try {
            rk = decode(rest.substring(0, dot));
        } catch (IllegalArgumentException ignored) {
            // 落到下面统一报错
        }
        if (rk == null || rk.length != 32) {
            throw new IllegalArgumentException(UiText.t("配对码里的密钥格式不对，请重新生成二维码再扫。"));
        }
        String keyId = rest.substring(dot + 1);
        // 索引是密钥算出来的：两者对不上，说明这枚码在显示或传递时被改过（或被截断）。
        if (!keyIdOf(rk).equals(keyId)) {
            throw new IllegalArgumentException(UiText.t("配对码里的密钥和索引对不上，请回电脑上重新生成二维码。"));
        }
        return new Pair(rk, keyId, confirmOf(rk));
    }

    /**
     * 配对回来之后核对一次：电脑存下的钥匙，是不是二维码里这一把。
     *
     * 只比索引和确认码，不比密钥本身——密钥从来没上网，也没人该把它发出去。
     *
     * @param key 二维码里解出来的那套（老二维码为 null，此时无从核对，按不加密处理）
     * @param serverKeyId 电脑回来的 keyId
     * @param serverConfirm 电脑回来的确认码
     */
    static boolean matches(Pair key, String serverKeyId, String serverConfirm) {
        if (key == null) {
            return true;
        }
        return key.keyId.equals(serverKeyId == null ? "" : serverKeyId)
                && key.confirm.equals(serverConfirm == null ? "" : serverConfirm);
    }

    /** 公开索引：SHA-256("dsh-e2ee-keyid-v1" ‖ rk) 的前 16 字节，base64url 无填充。 */
    static String keyIdOf(byte[] rk) {        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            digest.update("dsh-e2ee-keyid-v1".getBytes(StandardCharsets.UTF_8));
            digest.update(rk);
            byte[] full = digest.digest();
            byte[] head = new byte[16];
            System.arraycopy(full, 0, head, 0, 16);
            return encode(head);
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException(e);
        }
    }

    /** 8 位确认码；和电脑面板上那行逐字比对。 */
    static String confirmOf(byte[] rk) {
        // HKDF-SHA256(ikm=rk, salt=空, info="dsh-e2ee-pair-confirm-v1") 取 5 字节。
        //
        // 盐写成 32 个零字节而不是空数组：HMAC 会先把密钥补零到 64 字节的分组长度，
        // 所以"32 个零"和"空"算出来完全一样；而 SecretKeySpec 见到空数组会直接抛
        // "Empty key"（2026-12-12 实测），拿空数组当盐这条路根本走不通。
        byte[] prk = hmac(new byte[32], rk);
        byte[] info = "dsh-e2ee-pair-confirm-v1".getBytes(StandardCharsets.UTF_8);
        byte[] block = new byte[info.length + 1];
        System.arraycopy(info, 0, block, 0, info.length);
        block[info.length] = 1;
        byte[] okm = hmac(prk, block);

        long value = 0L;
        for (int i = 0; i < 5; i++) {
            value = (value << 8) | (okm[i] & 0xFFL);
        }
        StringBuilder out = new StringBuilder(8);
        for (int i = 0; i < 8; i++) {
            out.append(BASE32.charAt((int) ((value >>> (35 - i * 5)) & 31L)));
        }
        return out.toString();
    }

    private static byte[] hmac(byte[] key, byte[] data) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key, "HmacSHA256"));
            return mac.doFinal(data);
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException(e);
        }
    }

    private static String encode(byte[] bytes) {
        return Base64.encodeToString(bytes, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
    }

    private static byte[] decode(String text) {
        return Base64.decode(text, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
    }
}
