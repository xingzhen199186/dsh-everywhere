package com.dsh.miniremote;

import android.content.Context;
import android.content.SharedPreferences;

import java.util.Locale;

/**
 * Android 原生端双语助手：与网页端共用 `mini_ui_prefs` 里的 `dshMiniLocale`。
 *
 * - 网页端切到 English 时经 DshMiniUi 写入 `en-US`，原生页面、对话框、通知立即同步；
 * - 首次尚未显式选择时跟随系统语言（英文系统用英文，其余用简体中文）。
 */
final class AppLocale {
    static final String PREFS = "mini_ui_prefs";
    static final String KEY = "dshMiniLocale";
    static final String ZH = "zh-CN";
    static final String EN = "en-US";

    private AppLocale() {
    }

    /** 缓存当前是否英文（2026-12-01）：线程里没有 Context 时用它，值由 setLocale 维护。 */
    private static volatile boolean cachedEn = false;

    static boolean isEnCached() {
        return cachedEn;
    }

    /** 两句里挑一句：没有 Context 的地方用它把整句英文拼好，避免碎片直译。 */
    static String pick(String zh, String en) {
        return cachedEn ? en : zh;
    }

    static boolean isEn(Context context) {
        if (context == null) {
            return cachedEn;
        }
        String saved = null;
        try {
            saved = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, null);
        } catch (Exception ignored) {
            // 读不到就按缓存走，不要因为语言判断把功能弄断
        }
        if (EN.equals(saved)) {
            cachedEn = true;
            return true;
        }
        if (ZH.equals(saved)) {
            cachedEn = false;
            return false;
        }
        String lang = Locale.getDefault().getLanguage();
        cachedEn = lang != null && lang.toLowerCase(Locale.ROOT).startsWith("en");
        return cachedEn;
    }

    static void setLocale(Context context, String locale) {
        if (context == null) {
            return;
        }
        String value = EN.equals(locale) ? EN : ZH;
        cachedEn = EN.equals(value);
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .edit()
                .putString(KEY, value)
                .apply();
    }

    static String t(Context context, String zh, String en) {
        return isEn(context) ? en : zh;
    }
}
