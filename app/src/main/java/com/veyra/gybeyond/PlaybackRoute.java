package com.veyra.gybeyond;

import android.content.Context;
import android.content.SharedPreferences;

/**
 * 红果取址策略：设置页「链路检测」里切换，立即生效，重启后保留。
 *
 * 三个维度互相独立：
 *   priority  LOCAL_FIRST（默认）：APK 本地签名三层优先，全空才问后端兜底。
 *             BACKEND_FIRST     ：先问后端（真实 so 签名），拿不到再回落到本地三层。
 *             后端关掉/没配置时 fetchFromBackend 直接返回 null，两种策略都能纯本地跑完。
 *   layout    LAYOUT_OPEN_EMULATOR（默认）：openhongguo v0.4.1 已验证的模拟器布局
 *             （flags=0800 / Status=369 / env 无真机 device block）。
 *             LAYOUT_VEYRA：本项目 11-25 那套 36 字段真机布局，保留用于回退与 A/B。
 *   shape     主接口 POST 的路径 / 请求体形态（只影响「本地主接口」「备用域名」两条，
 *             video_tab GET 那条永远不变）。用于实机验证站方到底放行哪种组合：
 *             SHAPE_LEGACY（默认）  原样，行为与 0.31.111 完全一致
 *             SHAPE_V5_PATH        换 openhongguo 的 V5 主路径，请求体不变
 *             SHAPE_PLAYER_FLAT    换播放器入口路径 + 扁平请求体
 *
 * 只作用于红果公开模式的播放取址；搜索/详情等接口签名固定走 Veyra 基线，不受影响。
 */
final class PlaybackRoute {
    private static final String PREFS = "chengzi-settings";
    private static final String KEY_PRIORITY = "hongguoPriority";
    private static final String KEY_LAYOUT = "hongguoMedusaLayout";
    private static final String KEY_SHAPE = "hongguoPrimaryShape";
    private static final String KEY_DETAIL_SIGN = "hongguoDetailSign";
    private static final String KEY_QUALITY = "hongguoQuality";

    static final int LOCAL_FIRST = 1;
    static final int BACKEND_FIRST = 2;

    /** 主接口 POST 的路径 / 请求体形态，默认原样。 */
    static final int SHAPE_LEGACY = 1;
    static final int SHAPE_V5_PATH = 2;
    static final int SHAPE_PLAYER_FLAT = 3;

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

    /** 主接口形态，默认原样（LEGACY），保证升级后行为不变。 */
    static int shape(Context context) {
        if (context == null) return SHAPE_LEGACY;
        int value = prefs(context).getInt(KEY_SHAPE, SHAPE_LEGACY);
        return (value == SHAPE_V5_PATH || value == SHAPE_PLAYER_FLAT) ? value : SHAPE_LEGACY;
    }

    static void setShape(Context context, int value) {
        if (context == null) return;
        int chosen = (value == SHAPE_V5_PATH || value == SHAPE_PLAYER_FLAT)
                ? value : SHAPE_LEGACY;
        prefs(context).edit().putInt(KEY_SHAPE, chosen).apply();
    }

    /** 分集列表签名，默认开：v5 全套签名优先，全空才回退旧的无签名读接口。 */
    static int detailSign(Context context) {
        if (context == null) return HongguoAppApi.DETAIL_SIGN_ON;
        int value = prefs(context).getInt(KEY_DETAIL_SIGN, HongguoAppApi.DETAIL_SIGN_ON);
        return (value == HongguoAppApi.DETAIL_SIGN_OFF)
                ? HongguoAppApi.DETAIL_SIGN_OFF : HongguoAppApi.DETAIL_SIGN_ON;
    }

    static void setDetailSign(Context context, int value) {
        if (context == null) return;
        int chosen = (value == HongguoAppApi.DETAIL_SIGN_OFF)
                ? HongguoAppApi.DETAIL_SIGN_OFF : HongguoAppApi.DETAIL_SIGN_ON;
        prefs(context).edit().putInt(KEY_DETAIL_SIGN, chosen).apply();
        HongguoAppApi.setDetailSign(chosen);   // 立即生效
    }

    /**
     * 红果画质：0=自动（最高档，默认），其余为目标档位 360/480/720/1080。
     * 只作用于红果公开模式取流，私密源不受限制。无该档时就近回退：
     * 不高于所选的最高档，没有则最低档（选档逻辑在 HongguoDirect）。
     */
    static int quality(Context context) {
        if (context == null) return 0;
        return normalizeQuality(prefs(context).getInt(KEY_QUALITY, 0));
    }

    static void setQuality(Context context, int value) {
        if (context == null) return;
        int chosen = normalizeQuality(value);
        prefs(context).edit().putInt(KEY_QUALITY, chosen).apply();
        com.hongguotv.core.HongguoSigner.qualityTarget = chosen;   // 立即生效
    }

    static int normalizeQuality(int value) {
        return (value == 360 || value == 480 || value == 720 || value == 1080) ? value : 0;
    }

    /** 传给后端的 quality 参数：auto / 360 / 480 / 720 / 1080。 */
    static String qualityParam(Context context) {
        int q = quality(context);
        return q == 0 ? "auto" : String.valueOf(q);
    }

    /** 冷启动把落盘的布局与分集签名档位喂给签名器。 */
    static void apply(Context context) {
        com.hongguotv.core.HongguoSigner.qualityTarget = quality(context);
        HongguoV5.setPlaybackLayout(layout(context));
        HongguoAppApi.setDetailSign(detailSign(context));
    }
}
