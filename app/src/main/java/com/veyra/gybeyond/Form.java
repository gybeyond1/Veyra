package com.veyra.gybeyond;

import android.content.Context;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.os.Build;

/**
 * 形态判定（330 通用包）。
 *
 * <p>universal 包运行时自动识别：手动锁定（旧测试包残留的 form-lock 桥，无入口）
 * 优先；leanback / 电视 uiMode / 无触摸屏 = TV（API&lt;26 为 legacy 老电视）；
 * API&lt;26 一律 legacy；最小宽度 ≥600dp = Pad；其余手机。
 *
 * <p>非 universal 的分设备包不探测：{@link #init} 直接按 BuildConfig 常量定形态，
 * 与 329 及以前逐字一致。静态初值同样按 BuildConfig 给，类在 Application.onCreate
 * 之前被加载（静态常量）也不会读到错形态。
 */
final class Form {
    static final String AUTO = "auto", PHONE = "phone", PAD = "pad", TV = "tv", LEGACY = "legacy";
    private static String current = BuildConfig.LEGACY ? LEGACY
            : BuildConfig.TV ? TV : BuildConfig.PAD ? PAD : PHONE;

    private Form() { }

    static synchronized void init(Context c) {
        if (!BuildConfig.UNIVERSAL) {
            current = BuildConfig.LEGACY ? LEGACY
                    : BuildConfig.TV ? TV : BuildConfig.PAD ? PAD : PHONE;
            return;
        }
        String lock = c.getSharedPreferences("form", Context.MODE_PRIVATE).getString("lock", AUTO);
        if (PHONE.equals(lock) || PAD.equals(lock) || TV.equals(lock) || LEGACY.equals(lock)) {
            current = lock;
            return;
        }
        PackageManager pm = c.getPackageManager();
        boolean leanback = pm.hasSystemFeature(PackageManager.FEATURE_LEANBACK);
        boolean touch = pm.hasSystemFeature(PackageManager.FEATURE_TOUCHSCREEN);
        Configuration cfg = c.getResources().getConfiguration();
        boolean tvUi = (cfg.uiMode & Configuration.UI_MODE_TYPE_MASK)
                == Configuration.UI_MODE_TYPE_TELEVISION;
        if (leanback || tvUi || !touch) {
            current = Build.VERSION.SDK_INT < 26 ? LEGACY : TV;
            return;
        }
        if (Build.VERSION.SDK_INT < 26) {
            current = LEGACY;
            return;
        }
        current = cfg.smallestScreenWidthDp >= 600 ? PAD : PHONE;
    }

    static synchronized void lock(Context c, String form) {
        c.getSharedPreferences("form", Context.MODE_PRIVATE).edit().putString("lock", form).apply();
        init(c);
    }

    static String current() { return current; }
    static boolean isTv() { return TV.equals(current) || LEGACY.equals(current); }
    static boolean isPad() { return PAD.equals(current); }
    static boolean isLegacy() { return LEGACY.equals(current); }
    static String uiDir() {
        return isLegacy() ? "ui-legacy" : isTv() ? "ui-tv" : isPad() ? "ui-pad" : "ui-mobile";
    }
    static String entry() { return isTv() ? "tv.html" : "app.html"; }
}
