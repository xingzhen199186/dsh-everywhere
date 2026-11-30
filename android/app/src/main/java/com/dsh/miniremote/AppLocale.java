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

    static boolean isEn(Context context) {
        if (context != null) {
            SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            String saved = prefs.getString(KEY, null);
            if (EN.equals(saved)) {
                return true;
            }
            if (ZH.equals(saved)) {
                return false;
            }
        }
        String lang = Locale.getDefault().getLanguage();
        return lang != null && lang.toLowerCase(Locale.ROOT).startsWith("en");
    }

    static void setLocale(Context context, String locale) {
        if (context == null) {
            return;
        }
        String value = EN.equals(locale) ? EN : ZH;
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .edit()
                .putString(KEY, value)
                .apply();
    }

    static String t(Context context, String zh, String en) {
        return isEn(context) ? en : zh;
    }
}
