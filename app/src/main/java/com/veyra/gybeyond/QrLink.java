package com.veyra.gybeyond;

import java.io.UnsupportedEncodingException;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.util.ArrayList;
import java.util.List;

/**
 * 统一二维码协议：一个码同时带「主地址 + 候选地址」，扫码端逐个尝试，谁通用谁。
 *
 * 为什么需要它：一个二维码只能编码一条字符串，但设备可能同时有公网 IPv6 和局域网 IPv4。
 *   - 主地址优先公网 IPv6：有 IPv6 的手机（含蜂窝）无论在外网还是同一 Wi-Fi 都能直连；
 *   - 候选地址带局域网 IPv4：手机没有 IPv6 或 IPv6 不通时回退，同 Wi-Fi 照常登录/搜索；
 *   - 设备完全没有 IPv6 时主地址直接是局域网 IPv4，行为与旧版一致。
 *
 * payload 形态（path 决定用途，kind 决定扫码端分流）：
 *   http://[IPv6]:port/web-login?t=<token>&k=login&c=<code>&n=<name>&s=<server>&a=<候选>
 *   http://[IPv6]:port/?t=<token>&k=search&n=<name>&a=<候选>
 *
 * 兼容旧码：veyra://tv-login?h=&p=&t=&c=&n=&s= 以及没有 k/a 的 http 登录码、搜索码。
 *
 * 纯 JDK 实现（不碰 android.*），便于在 JVM 上直接单测编解码往返。
 */
final class QrLink {
    static final String KIND_LOGIN = "login";
    static final String KIND_SEARCH = "search";

    /** host:port。IPv6 的 host 存不带方括号的形式，输出 authority 时再补。 */
    static final class Addr {
        final String host;
        final int port;

        Addr(String host, int port) {
            this.host = host == null ? "" : host.trim();
            this.port = port;
        }

        boolean isV6() { return host.indexOf(':') >= 0; }

        /** URL 里的 authority 部分，IPv6 必须有方括号，否则 URL 解析失败。 */
        String authority() { return (isV6() ? "[" + host + "]" : host) + ":" + port; }

        @Override public String toString() { return authority(); }

        static Addr parse(String raw) {
            if (raw == null) return null;
            String s = raw.trim();
            if (s.isEmpty()) return null;
            try {
                if (s.charAt(0) == '[') {                    // [IPv6]:port
                    int end = s.indexOf(']');
                    if (end < 0) return null;
                    String host = s.substring(1, end);
                    int colon = s.indexOf(':', end);
                    if (colon < 0) return null;
                    return new Addr(host, Integer.parseInt(s.substring(colon + 1)));
                }
                int colon = s.lastIndexOf(':');              // IPv4:port
                if (colon < 0) return null;
                return new Addr(s.substring(0, colon), Integer.parseInt(s.substring(colon + 1)));
            } catch (Exception ignored) {
                return null;
            }
        }
    }

    final Addr primary;
    final String path;
    final String kind;
    final String token;
    final String code;
    final String name;
    final String server;
    final List<Addr> alternates;
    final String raw;

    private QrLink(Addr primary, String path, String kind, String token, String code,
                   String name, String server, List<Addr> alternates, String raw) {
        this.primary = primary;
        this.path = path;
        this.kind = kind;
        this.token = token;
        this.code = code;
        this.name = name;
        this.server = server;
        this.alternates = alternates;
        this.raw = raw;
    }

    /** 主地址 + 候选地址，按优先级排好，扫码端依次尝试。 */
    List<Addr> addresses() {
        List<Addr> all = new ArrayList<Addr>();
        if (primary != null) all.add(primary);
        if (alternates != null) {
            for (Addr a : alternates) {
                if (a != null && !all.contains(a)) all.add(a);
            }
        }
        return all;
    }

    boolean isLogin() { return KIND_LOGIN.equals(kind); }
    boolean isSearch() { return KIND_SEARCH.equals(kind); }

    static String encode(Addr primary, String path, String kind, String token,
                         String code, String name, String server, List<Addr> alternates) {
        StringBuilder query = new StringBuilder();
        query.append("t=").append(enc(token));
        if (kind != null && !kind.isEmpty()) query.append("&k=").append(enc(kind));
        if (code != null && !code.isEmpty()) query.append("&c=").append(enc(code));
        if (name != null && !name.isEmpty()) query.append("&n=").append(enc(name));
        if (server != null && !server.isEmpty()) query.append("&s=").append(enc(server));
        if (alternates != null && !alternates.isEmpty()) {
            StringBuilder list = new StringBuilder();
            boolean first = true;
            for (Addr a : alternates) {
                if (a == null) continue;
                if (!first) list.append('~');
                list.append(a.authority());
                first = false;
            }
            if (!first) query.append("&a=").append(enc(list.toString()));
        }
        return "http://" + primary.authority() + (path == null ? "/" : path) + "?" + query;
    }

    static QrLink decode(String text) {
        if (text == null) return null;
        String raw = text.trim();
        if (raw.isEmpty()) return null;

        // 老格式深链：veyra://tv-login?h=&p=&t=&c=&n=&s=
        if (raw.startsWith("veyra://")) {
            java.util.Map<String, String> q = queryMap(raw);
            Addr primary = Addr.parse(q.get("h") + ":" + q.get("p"));
            if (primary == null || primary.host.isEmpty()) return null;
            String s = q.get("s");
            return new QrLink(primary, "/web-login", KIND_LOGIN, q.get("t"), q.get("c"),
                    q.get("n"), s, new ArrayList<Addr>(), raw);
        }

        int scheme = raw.indexOf("://");
        if (scheme < 0) return null;
        int slash = raw.indexOf('/', scheme + 3);
        if (slash < 0) slash = raw.length();
        String authority = raw.substring(scheme + 3, slash);
        Addr primary = Addr.parse(authority);
        if (primary == null || primary.host.isEmpty() || primary.port <= 0) return null;

        String path = slash < raw.length() ? raw.substring(slash, queryStart(raw, slash)) : "/";
        java.util.Map<String, String> q = queryMap(raw);
        String token = q.get("t");
        if (token == null || token.isEmpty()) return null;

        String kind = q.get("k");
        if (kind == null || kind.isEmpty()) {
            // 老码没有 k：路径里带 web-login 就是登录，其余（"/"）当搜索/文字码
            kind = path.indexOf("web-login") >= 0 ? KIND_LOGIN : KIND_SEARCH;
        }
        String code = q.get("c");
        String name = q.get("n");
        String server = q.get("s");

        List<Addr> alternates = new ArrayList<Addr>();
        String a = q.get("a");
        if (a != null && !a.isEmpty()) {
            for (String part : a.split("~")) {
                Addr addr = Addr.parse(part);
                if (addr != null && !addr.host.isEmpty() && addr.port > 0) alternates.add(addr);
            }
        }
        return new QrLink(primary, path, kind, token, code, name, server, alternates, raw);
    }

    private static int queryStart(String s, int from) {
        int q = s.indexOf('?', from);
        int h = s.indexOf('#', from);
        if (q < 0) q = s.length();
        if (h >= 0 && h < q) q = h;
        return q;
    }

    private static java.util.Map<String, String> queryMap(String raw) {
        java.util.Map<String, String> out = new java.util.HashMap<String, String>();
        int q = raw.indexOf('?');
        if (q < 0) return out;
        int end = raw.length();
        int hash = raw.indexOf('#', q);
        if (hash >= 0) end = hash;
        String query = raw.substring(q + 1, end);
        for (String pair : query.split("&")) {
            int eq = pair.indexOf('=');
            if (eq < 0) continue;
            out.put(dec(pair.substring(0, eq)), dec(pair.substring(eq + 1)));
        }
        return out;
    }

    private static String enc(String s) {
        if (s == null) return "";
        try { return URLEncoder.encode(s, "UTF-8"); }
        catch (UnsupportedEncodingException e) { return s; }
    }

    private static String dec(String s) {
        if (s == null) return "";
        try { return URLDecoder.decode(s, "UTF-8"); }
        catch (Exception e) { return s; }
    }
}
