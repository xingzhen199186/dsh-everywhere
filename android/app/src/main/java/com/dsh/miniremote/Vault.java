package com.dsh.miniremote;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;

/**
 * 手机端保存的「多台电脑」（2026-12-09）。
 *
 * 一次配对只代表一台电脑；以前整份文件只有一台，所以「连第二台」只能覆盖第一台。
 * 这里把文件升级成数组：每台电脑各有自己的设备凭据和地址池，顶层只记住
 * `activeComputerId` —— 当前是哪一台只有这一个来源，避免两台都标成"当前"。
 *
 * 这个类**不碰 Android API**：加解密留在 PairingStore，出了事好单独测。
 */
final class Vault {
    static final int FORMAT_VERSION = 3;
    private static final String DEFAULT_NAME = "我的电脑";

    static final class Address {
        /** 多久没成功连上，就算"旧地址"（2026-12-09 定期清理用）。 */
        static final long STALE_AFTER_MS = 30L * 24 * 60 * 60 * 1000;
        final String kind;
        final String url;
        /** 最近一次真的连上是什么时候；0 表示从没成功过。 */
        long lastOkAt;

        Address(String kind, String url) {
            this(kind, url, 0L);
        }

        Address(String kind, String url, long lastOkAt) {
            this.kind = kind == null ? "" : kind;
            this.url = url == null ? "" : url;
            this.lastOkAt = lastOkAt;
        }

        boolean stale(long now) {
            // 0 = 继承/新配但还没真实连上，不等于坏，也不能因此把地址藏进“更多”。
            return lastOkAt > 0L && now - lastOkAt > STALE_AFTER_MS;
        }

        /** 选择与去重都用它：同一台电脑下 kind + 地址才算一条。 */
        String id() {
            return this.kind + "|" + this.url;
        }

        void write(StringBuilder json) {
            json.append('{');
            json.append(Json.quote("kind")).append(':').append(Json.quote(kind)).append(',');
            json.append(Json.quote("url")).append(':').append(Json.quote(url)).append(',');
            json.append(Json.quote("lastOkAt")).append(':').append(lastOkAt);
            json.append('}');
        }

        static Address read(Object value) throws IOException {
            if (!(value instanceof Map)) {
                throw new IOException(UiText.t("地址条目格式不正确。"));
            }
            Map<?, ?> object = (Map<?, ?>) value;
            String url = Json.string(object, "url");
            if (url.isEmpty()) {
                throw new IOException(UiText.t("地址条目缺少 url。"));
            }
            long lastOkAt = Json.number(object, "lastOkAt");
            // 缺时间 = 还没真实连上。旧版曾在这里填当前时间，整批迁移地址因此
            // 共享一个假“上次连通”时间；0 必须原样保留。
            return new Address(Json.string(object, "kind"), url, lastOkAt);
        }
    }

    static final class Computer {
        final String id;
        String name;
        boolean nameLocked;
        String deviceId;
        String deviceSecret;
        String keyId;
        String keyFp;
        /** 配对时从二维码里取到的根密钥（base64url）；空 = 这条配对没有启用加密。 */
        String e2eeRk = "";
        String serverMachineId;
        String selectedAddressId;
        final List<Address> addresses = new ArrayList<Address>();
        long createdAt;
        long lastUsedAt;
        long lastSeenAt;

        Computer(String id, String deviceId, String deviceSecret, String keyId, String keyFp, String name) {
            this.id = id;
            this.deviceId = deviceId;
            this.deviceSecret = deviceSecret;
            this.keyId = keyId == null ? "" : keyId;
            this.keyFp = keyFp == null ? "" : keyFp;
            this.name = name == null || name.isEmpty() ? DEFAULT_NAME : name;
        }

        String deviceCredential() {
            return deviceId + "." + deviceSecret;
        }

        Address address(String addressId) {
            for (Address one : addresses) {
                if (one.id().equals(addressId)) {
                    return one;
                }
            }
            return null;
        }

        Address selectedAddress() {
            Address hit = selectedAddressId == null ? null : address(selectedAddressId);
            return hit != null ? hit : (addresses.isEmpty() ? null : addresses.get(0));
        }

        String baseUrl() {
            Address address = selectedAddress();
            return address == null ? "" : address.url;
        }

        void write(StringBuilder json) {
            json.append('{');
            json.append(Json.quote("id")).append(':').append(Json.quote(id)).append(',');
            json.append(Json.quote("name")).append(':').append(Json.quote(name)).append(',');
            json.append(Json.quote("nameLocked")).append(':').append(nameLocked).append(',');
            json.append(Json.quote("deviceId")).append(':').append(Json.quote(deviceId)).append(',');
            json.append(Json.quote("deviceSecret")).append(':').append(Json.quote(deviceSecret)).append(',');
            json.append(Json.quote("keyId")).append(':').append(Json.quote(keyId)).append(',');
            json.append(Json.quote("keyFp")).append(':').append(Json.quote(keyFp)).append(',');
            json.append(Json.quote("e2eeRk")).append(':').append(Json.quote(e2eeRk)).append(',');
            json.append(Json.quote("serverMachineId")).append(':')
                    .append(serverMachineId == null ? "null" : Json.quote(serverMachineId)).append(',');
            json.append(Json.quote("selectedAddressId")).append(':')
                    .append(selectedAddressId == null ? "null" : Json.quote(selectedAddressId)).append(',');
            json.append(Json.quote("createdAt")).append(':').append(createdAt).append(',');
            json.append(Json.quote("lastUsedAt")).append(':').append(lastUsedAt).append(',');
            json.append(Json.quote("lastSeenAt")).append(':').append(lastSeenAt).append(',');
            json.append(Json.quote("addresses")).append(":[");
            for (int i = 0; i < addresses.size(); i++) {
                if (i > 0) {
                    json.append(',');
                }
                addresses.get(i).write(json);
            }
            json.append("]}");
        }

        /** 仅在读取 v2 旧账时调用；v3 起真实探测允许同毫秒完成，不再按重复值猜。 */
        void clearInheritedTimes() {
            java.util.Map<Long, Integer> counts = new java.util.HashMap<>();
            for (Address address : addresses) {
                if (address.lastOkAt > 0L) {
                    counts.put(address.lastOkAt, counts.getOrDefault(address.lastOkAt, 0) + 1);
                }
            }
            for (Address address : addresses) {
                if (address.lastOkAt > 0L && counts.getOrDefault(address.lastOkAt, 0) > 1) {
                    address.lastOkAt = 0L;
                }
            }
        }

        static Computer read(Object value) throws IOException {
            if (!(value instanceof Map)) {
                throw new IOException(UiText.t("电脑条目格式不正确。"));
            }
            Map<?, ?> object = (Map<?, ?>) value;
            String deviceId = Json.string(object, "deviceId");
            String deviceSecret = Json.string(object, "deviceSecret");
            if (deviceId.isEmpty() || deviceSecret.isEmpty()) {
                throw new IOException(UiText.t("电脑条目缺少设备凭据。"));
            }
            String id = Json.string(object, "id");
            if (id.isEmpty()) {
                id = java.util.UUID.randomUUID().toString();
            }
            Computer computer = new Computer(id, deviceId, deviceSecret,
                    Json.string(object, "keyId"), Json.string(object, "keyFp"), Json.string(object, "name"));
            computer.nameLocked = Json.bool(object, "nameLocked");
            // 老记录里没有这一项：读成空 = 那条配对没启用加密，不是错误。
            computer.e2eeRk = Json.string(object, "e2eeRk");
            String machineId = Json.string(object, "serverMachineId");
            computer.serverMachineId = machineId.isEmpty() ? null : machineId;
            String selected = Json.string(object, "selectedAddressId");
            computer.selectedAddressId = selected.isEmpty() ? null : selected;
            computer.createdAt = Json.number(object, "createdAt");
            computer.lastUsedAt = Json.number(object, "lastUsedAt");
            computer.lastSeenAt = Json.number(object, "lastSeenAt");
            Object rawAddresses = object.get("addresses");
            if (!(rawAddresses instanceof List)) {
                throw new IOException(UiText.t("电脑条目缺少地址池。"));
            }
            for (Object item : (List<?>) rawAddresses) {
                computer.addresses.add(Address.read(item));
            }
            return computer;
        }
    }

    String activeComputerId;
    final List<Computer> computers = new ArrayList<Computer>();

    static Vault empty() {
        return new Vault();
    }

    Computer active() {
        for (Computer one : computers) {
            if (one.id.equals(activeComputerId)) {
                return one;
            }
        }
        return computers.isEmpty() ? null : computers.get(0);
    }

    Computer byId(String id) {
        for (Computer one : computers) {
            if (one.id.equals(id)) {
                return one;
            }
        }
        return null;
    }

    List<Computer> ordered() {
        List<Computer> rest = new ArrayList<Computer>();
        Computer current = active();
        for (Computer one : computers) {
            if (current == null || !one.id.equals(current.id)) {
                rest.add(one);
            }
        }
        Collections.sort(rest, new java.util.Comparator<Computer>() {
            @Override
            public int compare(Computer a, Computer b) {
                return Long.compare(b.lastUsedAt, a.lastUsedAt);
            }
        });
        List<Computer> result = new ArrayList<Computer>();
        if (current != null) {
            result.add(current);
        }
        result.addAll(rest);
        return result;
    }

    /** 只改"当前是哪台"，不碰任何凭据和地址。 */
    void switchTo(String computerId) {
        if (byId(computerId) != null) {
            activeComputerId = computerId;
        }
    }

    void rename(String computerId, String name) {
        Computer computer = byId(computerId);
        if (computer == null || name == null || name.trim().isEmpty()) {
            return;
        }
        computer.name = name.trim();
        computer.nameLocked = true;
    }

    void remove(String computerId) {
        Computer computer = byId(computerId);
        if (computer == null) {
            return;
        }
        computers.remove(computer);
        if (computer.id.equals(activeComputerId)) {
            activeComputerId = computers.isEmpty() ? null : computers.get(0).id;
        }
    }

    /** 某条地址刚刚真的连上了：记住时间，定期清理据此把它留在主列表。 */
    void touchAddress(String computerId, String url, long when) {
        Computer computer = byId(computerId);
        if (computer == null) {
            return;
        }
        for (Address address : computer.addresses) {
            if (address.url.equals(url)) {
                address.lastOkAt = when;
            }
        }
    }

    void selectAddress(String computerId, String addressId) {
        Computer computer = byId(computerId);
        if (computer != null && computer.address(addressId) != null) {
            computer.selectedAddressId = addressId;
        }
    }

    /**
     * 一台电脑的新地址池（服务器回什么就存什么），保留用户当前选中的那条。
     * 只动这一台，别的电脑逐字节不变。
     */
    /** 同一台电脑重新配对：凭据整组换新，身份（名称、创建时间）不动。 */
    void replaceIdentity(String computerId, String deviceId, String deviceSecret,
                         String keyId, String keyFp, List<Address> addresses) {
        Computer computer = byId(computerId);
        if (computer == null) {
            return;
        }
        computer.deviceId = deviceId;
        computer.deviceSecret = deviceSecret;
        computer.keyId = keyId == null ? "" : keyId;
        computer.keyFp = keyFp == null ? "" : keyFp;
        updateAddresses(computerId, addresses);
    }

    void updateAddresses(String computerId, List<Address> next) {
        Computer computer = byId(computerId);
        if (computer == null || next == null) {
            return;
        }
        List<Address> merged = new ArrayList<Address>();
        for (Address one : next) {
            if (computer.address(one.id()) != null) {
                one.lastOkAt = computer.address(one.id()).lastOkAt;
            }
            boolean seen = false;
            for (Address kept : merged) {
                if (kept.id().equals(one.id())) {
                    seen = true;
                    break;
                }
            }
            if (!seen) {
                merged.add(one);
            }
        }
        computer.addresses.clear();
        computer.addresses.addAll(merged);
        if (computer.address(computer.selectedAddressId) == null) {
            computer.selectedAddressId = merged.isEmpty() ? null : merged.get(0).id();
        }
    }

    /**
     * 配对结果落库：同一台电脑更新，不同电脑新增。
     *
     * 判断"同一台"只认两件事：服务器给的稳定标识、设备凭据完全相同。
     * 地址有交集**不能**当成同一台（不同电脑完全可能共用同一个公网地址），
     * 那种情况交给界面问用户，不在这里静默合并。
     */
    Computer upsert(String deviceId, String deviceSecret, String keyId, String keyFp,
                    List<Address> addresses, String machineName, String machineId) {
        Computer hit = null;
        if (machineId != null && !machineId.isEmpty()) {
            for (Computer one : computers) {
                if (machineId.equals(one.serverMachineId)) {
                    hit = one;
                    break;
                }
            }
        }
        if (hit == null) {
            String credential = deviceId + "." + deviceSecret;
            for (Computer one : computers) {
                if (one.deviceCredential().equals(credential)) {
                    hit = one;
                    break;
                }
            }
        }
        long now = System.currentTimeMillis();
        if (hit == null) {
            hit = new Computer(java.util.UUID.randomUUID().toString(), deviceId, deviceSecret, keyId, keyFp,
                    machineName == null || machineName.trim().isEmpty() ? DEFAULT_NAME : machineName.trim());
            hit.createdAt = now;
            computers.add(hit);
            activeComputerId = hit.id;
        } else if (machineName != null && !machineName.trim().isEmpty() && !hit.nameLocked) {
            hit.name = machineName.trim();
        }
        if (machineId != null && !machineId.isEmpty()) {
            hit.serverMachineId = machineId;
        }
        updateAddresses(hit.id, addresses);
        return hit;
    }

    /** 旧格式（单台）迁移：地址与凭据原样搬进第一台，名称给一个能改的默认值。 */
    static Vault migrate(Object legacyRoot) throws IOException {
        if (legacyRoot == null) {
            return empty();
        }
        Map<?, ?> object = (Map<?, ?>) legacyRoot;
        String deviceId = Json.string(object, "deviceId");
        String deviceSecret = Json.string(object, "deviceSecret");
        if (deviceId.isEmpty() || deviceSecret.isEmpty()) {
            throw new IOException(UiText.t("旧配对数据缺少设备凭据。"));
        }
        List<Address> addresses = new ArrayList<Address>();
        Object raw = object.get("addresses");
        if (raw instanceof List) {
            for (Object item : (List<?>) raw) {
                if (!(item instanceof Map)) {
                    continue;
                }
                Map<?, ?> entry = (Map<?, ?>) item;
                String url = Json.string(entry, "url");
                if (url.isEmpty()) {
                    continue;
                }
                addresses.add(new Address(Json.string(entry, "type"), url));
            }
        }
        Vault vault = new Vault();
        Computer computer = new Computer(java.util.UUID.randomUUID().toString(), deviceId, deviceSecret,
                Json.string(object, "keyId"), Json.string(object, "keyFp"), DEFAULT_NAME);
        computer.createdAt = System.currentTimeMillis();
        computer.addresses.addAll(addresses);
        if (!addresses.isEmpty()) {
            computer.selectedAddressId = addresses.get(0).id();
        }
        vault.computers.add(computer);
        vault.activeComputerId = computer.id;
        return vault;
    }

    static Vault fromJson(String json) throws IOException {
        Object parsed = Json.parse(json);
        if (!(parsed instanceof Map)) {
            throw new IOException(UiText.t("连接信息格式不正确。"));
        }
        Map<?, ?> root = (Map<?, ?>) parsed;
        int version = (int) Json.number(root, "formatVersion");
        if (version < 2) {
            return migrate(root);
        }
        boolean clearInheritedTimes = version < 3;
        Vault vault = new Vault();
        Object rawComputers = root.get("computers");
        if (!(rawComputers instanceof List)) {
            throw new IOException(UiText.t("连接信息缺少电脑列表。"));
        }
        for (Object item : (List<?>) rawComputers) {
            Computer computer = Computer.read(item);
            if (clearInheritedTimes) computer.clearInheritedTimes();
            vault.computers.add(computer);
        }
        vault.activeComputerId = Json.string(root, "activeComputerId");
        if (vault.active() == null && !vault.computers.isEmpty()) {
            vault.activeComputerId = vault.computers.get(0).id;
        }
        return vault;
    }

    String toJson() {
        StringBuilder json = new StringBuilder(1024);
        json.append('{');
        json.append(Json.quote("formatVersion")).append(':').append(FORMAT_VERSION).append(',');
        json.append(Json.quote("activeComputerId")).append(':')
                .append(activeComputerId == null ? "null" : Json.quote(activeComputerId)).append(',');
        json.append(Json.quote("computers")).append(":[");
        for (int i = 0; i < computers.size(); i++) {
            if (i > 0) {
                json.append(',');
            }
            computers.get(i).write(json);
        }
        json.append("]}");
        return json.toString();
    }
}
