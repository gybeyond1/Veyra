package com.veyra.gybeyond;

import android.content.Context;
import android.content.SharedPreferences;

/**
 * 黄果网络通道设置（仅黄果/私密模式生效；红果永远直连，不走本设置）。
 * 三态模式（无自动判定，显式选择，切换立即生效）：
 *   MODE_DIRECT  仅直连：只用系统网络栈（VPN/全局代理自然生效），失败即报错
 *   MODE_PROXY   仅代理：只用配置的代理地址，失败即报错
 *   MODE_BACKEND 走后端：黄果内容（含视频分片）全部经后端 /api/huangguo-proxy 转发
 * 每次请求实时读取，切换模式立即生效（无需重建/重启）。默认走后端转发。
 */
final class ProxySettings {
    private static final String PREFS = "chengzi-settings";
    private static final String KEY = "huangguoProxy";
    private static final String KEY_MODE = "huangguoMode";

    static final int MODE_DIRECT = 1;
    static final int MODE_PROXY = 2;
    static final int MODE_BACKEND = 3;

    private ProxySettings() { }

    /** 当前代理地址，未设置返回空字符串。 */
    static String address(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, "").trim();
    }

    static void set(Context context, String address) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .edit().putString(KEY, String.valueOf(address).trim()).apply();
    }

    /** 当前黄果通道模式（1 直连 / 2 代理 / 3 转发），默认走后端转发；旧版 0=自动 一并兜底为转发。 */
    static int mode(Context context) {
        int mode = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getInt(KEY_MODE, MODE_BACKEND);
        if (mode < MODE_DIRECT || mode > MODE_BACKEND) mode = MODE_BACKEND;
        return mode;
    }

    static void setMode(Context context, int mode) {
        if (mode < MODE_DIRECT || mode > MODE_BACKEND) mode = MODE_BACKEND;
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putInt(KEY_MODE, mode).apply();
    }

    /**
     * 「仅代理」时本机取数用的 java.net.Proxy（页 / 封面 / 清单 / 分片 / 密钥全走它）。
     * 地址允许 host:port、http://host:port、socks5://host:port；没填返回 null。
     * 以前这个地址只被转交给后端代取，手机自己的解析（Net / 本机播放网关）压根不走它：
     * 「仅代理」下帝果的页面照样从手机直连源站（被拦），播放就去撞后端的局域网代理（连不上）。
     */
    static java.net.Proxy proxy(Context context) {
        String raw = address(context);
        if (raw.isEmpty()) return null;
        boolean socks = false;
        String value = raw;
        java.util.regex.Matcher scheme = java.util.regex.Pattern.compile("(?i)^(https?|socks5)://(.*)$").matcher(raw);
        if (scheme.matches()) {
            socks = "socks5".equalsIgnoreCase(scheme.group(1));
            value = scheme.group(2);
        }
        value = value.replaceAll("/+$", "");
        int at = value.lastIndexOf('@');
        if (at >= 0) value = value.substring(at + 1);   // 代理账号密码本机通道暂不支持，先按匿名连
        String host = value;
        int port = socks ? 1080 : 80;
        int colon = value.lastIndexOf(':');
        if (colon >= 0) {
            try {
                port = Integer.parseInt(value.substring(colon + 1));
                host = value.substring(0, colon);
            } catch (NumberFormatException ignored) { /* 没有端口就按默认 */ }
        }
        if (host.isEmpty()) return null;
        try {
            return new java.net.Proxy(socks ? java.net.Proxy.Type.SOCKS : java.net.Proxy.Type.HTTP,
                    new java.net.InetSocketAddress(host, port));
        } catch (Exception error) {
            return null;
        }
    }
}
