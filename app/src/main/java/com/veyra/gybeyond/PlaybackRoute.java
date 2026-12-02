package com.veyra.gybeyond;

import android.content.Context;
import android.content.SharedPreferences;

/**
 * 红果取址策略：设置页「链路检测」里切换，立即生效，重启后保留。
 *
 * 两档互相独立：
 *   priority  LOCAL_FIRST（默认）：APK 本地签名三层优先，全空才问后端兜底。
 *             BACKEND_FIRST     ：先问后端（真实 so 签名），拿不到再回落到本地三层。
 *             后端关掉/没配置时 fetchFromBackend 直接返回 null，两种策略都能纯本地跑完。
 *   layout    LAYOUT_OPEN_EMULATOR（默认）：openhongguo v0.4.1 已验证的模拟器布局
 *             （flags=0800 / Status=369 / env 无真机 device block）。
 *             LAYOUT_VEYRA：本项目 11-25 那套 36 字段真机布局，保留用于回退与 A/B。
 *
 * 只作用于红果公开模式的播放取址；搜索/详情等接口签名固定走 Veyra 基线，不受影响。
 */
final class PlaybackRoute {
    private static final String PREFS = "chengzi-settings";
    private static final String KEY_PRIORITY = "hongguoPriority";
    private static final String KEY_LAYOUT = "hongguoMedusaLayout";

    static final int LOCAL_FIRST = 1;
    static final int BACKEND_FIRST = 2;

    private PlaybackRoute() { }

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** 取址顺序，默认本地优先后端兜底。 */
    static int priority(Context context) {
        if (context == null) return LOCAL_FIRST;
        int value = prefs(context).getInt(KEY_PRIORITY, LOCAL_FIRST);
        return (value == BACKEND_FIRST) ? BACKEND_FIRST : LOCAL_FIRST;
    }

    static void setPriority(Context context, int value) {
        if (context == null) return;
        prefs(context).edit().putInt(KEY_PRIORITY,
                (value == BACKEND_FIRST) ? BACKEND_FIRST : LOCAL_FIRST).apply();
    }

    /** 播放 x-medusa 布局，默认模拟器布局（现成方案已验证可出 1080p）。 */
    static int layout(Context context) {
        if (context == null) return HongguoV5.LAYOUT_OPEN_EMULATOR;
        int value = prefs(context).getInt(KEY_LAYOUT, HongguoV5.LAYOUT_OPEN_EMULATOR);
        return (value == HongguoV5.LAYOUT_VEYRA)
                ? HongguoV5.LAYOUT_VEYRA : HongguoV5.LAYOUT_OPEN_EMULATOR;
    }

    static void setLayout(Context context, int value) {
        if (context == null) return;
        int chosen = (value == HongguoV5.LAYOUT_VEYRA)
                ? HongguoV5.LAYOUT_VEYRA : HongguoV5.LAYOUT_OPEN_EMULATOR;
        prefs(context).edit().putInt(KEY_LAYOUT, chosen).apply();
        HongguoV5.setPlaybackLayout(chosen);   // 立即生效，不用重启 App
    }

    /** 冷启动把落盘的布局喂给签名器。 */
    static void apply(Context context) {
        HongguoV5.setPlaybackLayout(layout(context));
    }
}
