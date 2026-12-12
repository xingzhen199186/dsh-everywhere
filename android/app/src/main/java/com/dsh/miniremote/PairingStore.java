package com.dsh.miniremote;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import java.io.IOException;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** 用 Android Keystore 中的 AES-GCM 密钥加密整份配对凭据，再存入 SharedPreferences。 */
public final class PairingStore {
    private static final String PREFERENCES = "mini_remote_pairing";
    private static final String PAYLOAD = "encrypted_credentials";
    private static final String KEY_ALIAS = "com.dsh.miniremote.pairing.v1";

    private final SharedPreferences preferences;

    public PairingStore(Context context) {
        preferences = context.getApplicationContext()
                .getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE);
    }

    /** v2 的组织方式：一份密文里放多台电脑；当前是哪台只有顶层这一个来源。 */
    private static final String PAYLOAD_BACKUP = "encrypted_credentials_v1_backup";

    /**
     * 读出整个"电脑数组"（v2）。
     *
     * 旧格式（单台）会在这里**就地迁移**：先写一份密文备份，再按 v2 存回去；
     * 迁移不成功就抛异常，原密文不动（调用方会继续用旧流程）。
     */
    public Vault loadVault() throws GeneralSecurityException, IOException {
        String payload = preferences.getString(PAYLOAD, null);
        if (payload == null || payload.isEmpty()) {
            return null;
        }
        String json = decrypt(payload);
        Vault vault = Vault.fromJson(json);
        int version = (int) Json.number(Json.parseObject(json), "formatVersion");
        boolean legacy = version < 2;
        if (legacy) {
            if (!preferences.contains(PAYLOAD_BACKUP)) {
                preferences.edit().putString(PAYLOAD_BACKUP, payload).apply();
            }
        }
        if (version < Vault.FORMAT_VERSION) {
            // v2 → v3：继承时间清成 0 后立刻落盘；以后真实探测同毫秒也不再清。
            saveVault(vault);
        }
        return vault;
    }

    public void saveVault(Vault vault) throws GeneralSecurityException, IOException {
        if (vault == null) {
            throw new IllegalArgumentException(UiText.t("不能保存空数据。"));
        }
        preferences.edit().putString(PAYLOAD, encrypt(vault.toJson())).apply();
    }

    /** 适配层：把当前这台电脑按旧形状交出去，现有界面不用改就能继续用。 */
    public Credentials load() throws GeneralSecurityException, IOException {
        try {
            Vault vault = loadVault();
            Vault.Computer active = vault == null ? null : vault.active();
            return active == null ? null : credentialsOf(active);
        } catch (IOException | RuntimeException e) {
            // 升级到多台失败时退到旧读法：界面照常可用，原密文一个字没动（2026-12-09）。
            String payload = preferences.getString(PAYLOAD, null);
            if (payload == null || payload.isEmpty()) {
                return null;
            }
            return Credentials.fromJson(decrypt(payload));
        }
    }

    /**
     * 适配层：按**身份**落库，不再整份替换（2026-12-09 多台电脑）。
     *
     * - 凭据与本机已有某台相同 → 更新那台（改名/换地址），当前是哪台不变；
     * - 凭据是新的 → 作为一台新电脑加入，并切到它（用户刚扫的就是这台）。
     */
    public void save(Credentials credentials) throws GeneralSecurityException, IOException {
        save(credentials, true);
    }

    /**
     * @param activate false = 只保存、不切过去（新电脑加进来，但仍留在原来那台）。
     */
    public void save(Credentials credentials, boolean activate) throws GeneralSecurityException, IOException {
        if (credentials == null) {
            throw new IllegalArgumentException(UiText.t("不能保存空凭据。"));
        }
        Vault vault = loadVault();
        String previous = vault == null ? null : vault.activeComputerId;
        if (vault == null) {
            vault = Vault.empty();
        }
        String want = credentials.deviceId + "." + credentials.deviceSecret;
        Vault.Computer same = null;
        for (Vault.Computer one : vault.computers) {
            if (one.deviceCredential().equals(want)) {
                same = one;
                break;
            }
        }
        Vault.Computer saved;
        if (same != null) {
            vault.replaceIdentity(same.id, credentials.deviceId, credentials.deviceSecret,
                    credentials.keyId, credentials.keyFp, addressesOf(credentials));
            saved = same;
        } else {
            saved = vault.upsert(credentials.deviceId, credentials.deviceSecret,
                    credentials.keyId, credentials.keyFp, addressesOf(credentials),
                    credentials.machine, null);
            if (!activate && previous != null) {
                vault.switchTo(previous);
            }
        }
        // 根密钥只留在本机这份加密存储里：电脑那边存的是同一把，但线上只出现过它的索引。
        saved.e2eeRk = credentials.e2eeRk == null ? "" : credentials.e2eeRk;
        saveVault(vault);
    }

    private static List<Vault.Address> addressesOf(Credentials credentials) {
        List<Vault.Address> result = new ArrayList<Vault.Address>();
        for (AddressPool.Entry entry : credentials.addresses) {
            result.add(new Vault.Address(entry.type, entry.baseUrl));
        }
        return result;
    }

    /** 把一台电脑按旧形状交出去（界面与网络层都还用这个形状）。 */
    public static Credentials credentialsOf(Vault.Computer active) {
        return new Credentials(active.deviceId, active.deviceSecret, entriesOf(active),
                active.keyId, active.keyFp, active.name, active.e2eeRk);
    }

    static List<AddressPool.Entry> entriesOf(Vault.Computer computer) {
        List<AddressPool.Entry> result = new ArrayList<AddressPool.Entry>();
        for (Vault.Address address : computer.addresses) {
            result.add(new AddressPool.Entry(address.url, address.kind));
        }
        return result;
    }

    private String decrypt(String payload) throws GeneralSecurityException, IOException {
        String[] parts = payload.split("\\.", 2);
        if (parts.length != 2) {
            throw new IOException(UiText.t("本机配对数据不完整，请重新配对。"));
        }
        final byte[] iv;
        final byte[] encrypted;
        try {
            iv = Base64.decode(parts[0], Base64.NO_WRAP);
            encrypted = Base64.decode(parts[1], Base64.NO_WRAP);
        } catch (IllegalArgumentException e) {
            throw new IOException(UiText.t("本机配对数据无法读取，请重新配对。"), e);
        }
        javax.crypto.SecretKey key = getKey(false);
        if (key == null) {
            throw new GeneralSecurityException(UiText.t("本机加密密钥已丢失，请重新配对。"));
        }
        javax.crypto.Cipher cipher = javax.crypto.Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(javax.crypto.Cipher.DECRYPT_MODE, key, new javax.crypto.spec.GCMParameterSpec(128, iv));
        return new String(cipher.doFinal(encrypted), "UTF-8");
    }

    private String encrypt(String json) throws GeneralSecurityException {
        javax.crypto.SecretKey key = getKey(true);
        javax.crypto.Cipher cipher = javax.crypto.Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(javax.crypto.Cipher.ENCRYPT_MODE, key);
        byte[] encrypted = cipher.doFinal(json.getBytes(java.nio.charset.StandardCharsets.UTF_8));
        return Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP)
                + "." + Base64.encodeToString(encrypted, Base64.NO_WRAP);
    }

    /** 返回 null 表示尚未配对；解密或数据校验失败时抛出异常，不静默清除原数据。 */




    /** 清除密文和对应的 Keystore 密钥；服务器端设备名额需要另行在配对面板撤销。 */
    public void clear() throws GeneralSecurityException {
        try {
            KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
            keyStore.load(null);
            keyStore.deleteEntry(KEY_ALIAS);
        } catch (IOException e) {
            throw new GeneralSecurityException(UiText.t("无法清除本机加密密钥。"), e);
        }
        preferences.edit().remove(PAYLOAD).apply();
    }

    private javax.crypto.SecretKey getKey(boolean create) throws GeneralSecurityException {
        try {
            KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
            keyStore.load(null);
            if (keyStore.getKey(KEY_ALIAS, null) instanceof javax.crypto.SecretKey) {
                return (javax.crypto.SecretKey) keyStore.getKey(KEY_ALIAS, null);
            }
        } catch (IOException e) {
            throw new GeneralSecurityException(UiText.t("无法打开 Android Keystore。"), e);
        }
        if (!create) {
            return null;
        }
        javax.crypto.KeyGenerator generator = javax.crypto.KeyGenerator.getInstance(
                KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build());
        return generator.generateKey();
    }

    /** 与 POST /mini/api/native-pair 的响应字段一一对应。 */
    public static final class Credentials {
        public final String deviceId;
        public final String deviceSecret;
        public final List<AddressPool.Entry> addresses;
        public final String keyId;
        public final String keyFp;
        /** 服务器报的机器名，只用于给新加入的电脑起名（可空）。 */
        public final String machine;
        /** 配对时从二维码里取到的根密钥（base64url）；空 = 这条配对没有启用加密。 */
        public final String e2eeRk;

        public Credentials(String deviceId, String deviceSecret, List<AddressPool.Entry> addresses,
                           String keyId, String keyFp) {
            this(deviceId, deviceSecret, addresses, keyId, keyFp, "");
        }

        public Credentials(String deviceId, String deviceSecret, List<AddressPool.Entry> addresses,
                           String keyId, String keyFp, String machine) {
            this(deviceId, deviceSecret, addresses, keyId, keyFp, machine, "");
        }

        public Credentials(String deviceId, String deviceSecret, List<AddressPool.Entry> addresses,
                           String keyId, String keyFp, String machine, String e2eeRk) {
            if (deviceId == null || deviceId.isEmpty() || deviceSecret == null || deviceSecret.isEmpty()) {
                throw new IllegalArgumentException(UiText.t("设备凭据不能为空。"));
            }
            if (addresses == null || addresses.isEmpty()) {
                throw new IllegalArgumentException(UiText.t("配对地址池不能为空。"));
            }
            this.deviceId = deviceId;
            this.deviceSecret = deviceSecret;
            this.addresses = Collections.unmodifiableList(new ArrayList<AddressPool.Entry>(addresses));
            this.keyId = keyId == null ? "" : keyId;
            this.keyFp = keyFp == null ? "" : keyFp;
            this.machine = machine == null ? "" : machine;
            this.e2eeRk = e2eeRk == null ? "" : e2eeRk;
        }

        /** 补上二维码里的根密钥（服务端不知道它，所以只能在这里补）。 */
        public Credentials withE2eeRk(String rootKey) {
            return new Credentials(deviceId, deviceSecret, addresses, keyId, keyFp, machine, rootKey);
        }

        /**
         * 只换地址池，其余原样带走。
         *
         * 专门留这个方法是因为"手工抄一遍字段"漏过东西：加地址、清空线路这些地方原来
         * 自己拼 Credentials，后来加了根密钥就漏在构造函数外，一存就把加密悄悄关掉了。
         */
        public Credentials withAddresses(List<AddressPool.Entry> next) {
            return new Credentials(deviceId, deviceSecret, next, keyId, keyFp, machine, e2eeRk);
        }

        /** Cookie 与 X-Mini-Device 共用的 id.密钥格式。 */
        public String deviceCredential() {
            return deviceId + "." + deviceSecret;
        }

        public static Credentials fromJson(String json) throws IOException {
            Object parsed = Json.parse(json);
            if (!(parsed instanceof Map)) {
                throw new IOException(UiText.t("配对响应不是 JSON 对象。"));
            }
            Map<?, ?> root = (Map<?, ?>) parsed;
            String deviceId = requiredString(root, "deviceId");
            String deviceSecret = requiredString(root, "deviceSecret");
            String keyId = optionalString(root, "keyId");
            String keyFp = optionalString(root, "keyFp");
            String machine = optionalString(root, "machine");
            String e2eeRk = optionalString(root, "e2eeRk");
            List<AddressPool.Entry> addresses = readAddresses(root.get("addresses"));
            return new Credentials(deviceId, deviceSecret, addresses, keyId, keyFp, machine, e2eeRk);
        }

        private String toJson() {
            StringBuilder json = new StringBuilder(512);
            json.append('{');
            appendField(json, "deviceId", deviceId);
            json.append(',');
            appendField(json, "deviceSecret", deviceSecret);
            json.append(',');
            appendField(json, "keyId", keyId);
            json.append(',');
            appendField(json, "keyFp", keyFp);
            json.append(',');
            appendField(json, "e2eeRk", e2eeRk);
            json.append(",\"addresses\":[");
            for (int i = 0; i < addresses.size(); i++) {
                if (i > 0) {
                    json.append(',');
                }
                AddressPool.Entry entry = addresses.get(i);
                json.append('{');
                appendField(json, "url", entry.baseUrl);
                json.append(',');
                appendField(json, "type", entry.type);
                json.append('}');
            }
            json.append("]}");
            return json.toString();
        }

        private static void appendField(StringBuilder json, String name, String value) {
            json.append(jsonQuote(name)).append(':').append(jsonQuote(value));
        }

        private static String requiredString(Map<?, ?> object, String name) throws IOException {
            String value = optionalString(object, name);
            if (value.isEmpty()) {
                throw new IOException(UiText.t("配对响应缺少字段：") + name);
            }
            return value;
        }

        private static String optionalString(Map<?, ?> object, String name) {
            Object value = object.get(name);
            return value instanceof String ? (String) value : "";
        }

        private static List<AddressPool.Entry> readAddresses(Object value) throws IOException {
            if (!(value instanceof List)) {
                throw new IOException(UiText.t("配对响应缺少地址池。"));
            }
            List<AddressPool.Entry> result = new ArrayList<AddressPool.Entry>();
            for (Object item : (List<?>) value) {
                String url = null;
                String type = "";
                if (item instanceof String) {
                    url = (String) item;
                } else if (item instanceof Map) {
                    Map<?, ?> entry = (Map<?, ?>) item;
                    url = firstString(entry, "url", "base", "address");
                    type = firstString(entry, "type", "kind");
                }
                if (url == null || url.trim().isEmpty()) {
                    throw new IOException(UiText.t("配对响应里有一条无效地址。"));
                }
                try {
                    result.add(new AddressPool.Entry(url, type));
                } catch (IllegalArgumentException e) {
                    throw new IOException(UiText.t("配对响应里有一条无效地址。"), e);
                }
            }
            if (result.isEmpty()) {
                throw new IOException(UiText.t("配对响应中的地址池为空。"));
            }
            return result;
        }

        private static String firstString(Map<?, ?> object, String... names) {
            for (String name : names) {
                Object value = object.get(name);
                if (value instanceof String) {
                    return (String) value;
                }
            }
            return null;
        }
    }

    /** 供少量原生请求手工构造 JSON 使用。 */
    static String jsonQuote(String value) {
        if (value == null) {
            return "null";
        }
        StringBuilder out = new StringBuilder(value.length() + 2);
        out.append('"');
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '"':
                    out.append("\\\"");
                    break;
                case '\\':
                    out.append("\\\\");
                    break;
                case '\b':
                    out.append("\\b");
                    break;
                case '\f':
                    out.append("\\f");
                    break;
                case '\n':
                    out.append("\\n");
                    break;
                case '\r':
                    out.append("\\r");
                    break;
                case '\t':
                    out.append("\\t");
                    break;
                default:
                    if (c < 0x20) {
                        String hex = Integer.toHexString(c);
                        out.append("\\u");
                        for (int padding = hex.length(); padding < 4; padding++) {
                            out.append('0');
                        }
                        out.append(hex);
                    } else {
                        out.append(c);
                    }
            }
        }
        return out.append('"').toString();
    }

}
