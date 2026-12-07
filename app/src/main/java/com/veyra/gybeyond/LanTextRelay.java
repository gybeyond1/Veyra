package com.veyra.gybeyond;

import android.os.Build;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Enumeration;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 局域网文本中继：在手机上开一个极小的 HTTP 服务，同一 Wi-Fi 下的任意设备扫码打开页面，
 * 把文字发过来，直接填进 App 当前聚焦的输入框。电视上遥控器打字困难时用这个。
 *
 * 只用 JDK 自带的 ServerSocket，不引第三方框架；端口 8765 起顺延，最多试 20 个。
 * 每次进程启动生成一次性 token，二维码 URL 里带上，别人即使知道地址也发不进来。
 */
final class LanTextRelay {
    interface Listener {
        /** 收到文本（任意线程回调，调用方自行切主线程）。 */
        void onText(String text);
    }

    /** 扫码登录：另一台设备把会话推过来（任意线程回调）。 */
    interface LoginListener {
        void onLogin(String server, String token, org.json.JSONObject user);
    }

    /** 扫码搜索：另一台设备把关键词推过来，电视直接发起搜索（任意线程回调）。 */
    interface SearchListener {
        void onSearch(String keyword);
    }

    /** 自定义背景：手机把原图整张传上来，落成临时文件后回调（任意线程）。 */
    interface BgListener {
        void onImage(File file);
    }

    /**
     * 网页扫码登录：微信等普通扫码工具打开 /web-login 页面，输入服务器地址 + 账号 + 密码。
     * 凭据只在这条局域网通道里传给电视，由电视端调用 account.login 落地，浏览器不碰后端、
     * 因此不受跨域限制。回调返回给页面的提示文案（任意线程调用）。
     */
    interface WebLoginListener {
        org.json.JSONObject login(String server, String username, String password) throws Exception;
    }

    private static final int FIRST_PORT = 8765;
    private static final int LAST_PORT = 8784;
    private static final int MAX_TEXT = 4000;

    private final Listener listener;
    private final LoginListener loginListener;
    private volatile WebLoginListener webLoginListener;
    private final String token;
    private final ExecutorService pool = Executors.newFixedThreadPool(4, runnable -> {
        Thread thread = new Thread(runnable, "veyra-relay");
        thread.setDaemon(true);
        return thread;
    });

    private volatile ServerSocket server;
    private volatile int port;
    private volatile boolean running;
    private volatile String address = "";
    /** 公网 IPv6（2000::/3），有则用做二维码主地址；没有就留空，二维码退回局域网 IPv4。 */
    private volatile String globalIPv6 = "";
    private volatile SearchListener searchListener;
    private volatile long receivedAt;
    /** 二维码里的一次性登录码：过了有效期或已用掉就作废。 */
    private volatile String loginCode = "";
    private volatile long loginCodeExpiresAt;
    /** 背景上传：目标目录由调用方给（App 的 cache 目录），没设置就不提供这条路径。 */
    private volatile BgListener bgListener;
    private volatile File bgDir;

    LanTextRelay(Listener listener) {
        this(listener, null);
    }

    LanTextRelay(Listener listener, LoginListener loginListener) {
        this.listener = listener;
        this.loginListener = loginListener;
        this.token = String.format("%06x", (int) (Math.random() * 0xFFFFFF));
    }

    /** 打开「扫码换背景」：给一个能落盘的目录和一个收图回调。 */
    void setBackgroundSink(File dir, BgListener listener) {
        this.bgDir = dir;
        this.bgListener = listener;
    }

    /** 打开网页扫码登录：/web-login 页面收到账号密码后回调这里落地。 */
    void setWebLoginListener(WebLoginListener listener) {
        this.webLoginListener = listener;
    }

    /** 打开扫码搜索：/search 端点收到关键词后回调这里，由电视发起搜索。 */
    void setSearchListener(SearchListener listener) {
        this.searchListener = listener;
    }

    /** 换背景页面的地址（二维码就画这个）；服务没起来时为空串。 */
    String backgroundUrl() {
        return address.isEmpty() || port == 0 ? "" : primaryBase() + "/bg?t=" + token;
    }

    /** 二维码主地址 authority：有公网 IPv6 用 [v6]:port，否则局域网 IPv4:port。 */
    private String primaryAuthority() {
        String host = globalIPv6.isEmpty() ? address : globalIPv6;
        return (globalIPv6.isEmpty() ? host : "[" + host + "]") + ":" + port;
    }

    private String primaryBase() { return "http://" + primaryAuthority(); }

    /** 候选地址列表：把主地址之外的可达地址都带上，供扫码端 failover。 */
    private java.util.List<QrLink.Addr> alternateAddresses() {
        java.util.List<QrLink.Addr> list = new java.util.ArrayList<QrLink.Addr>();
        if (address.isEmpty() || port == 0) return list;
        if (!globalIPv6.isEmpty()) {
            // 主地址是 IPv6，候选带局域网 IPv4
            list.add(new QrLink.Addr(address, port));
        }
        return list;
    }

    /** 搜索码 payload：扫码端识别 k=search，弹出输入框推关键词过来。 */
    String searchUrl(String name) {
        if (address.isEmpty() || port == 0) return "";
        QrLink.Addr primary = new QrLink.Addr(globalIPv6.isEmpty() ? address : globalIPv6, port);
        return QrLink.encode(primary, "/", QrLink.KIND_SEARCH, token, null, name, null, alternateAddresses());
    }

    /** 登录码 payload：扫码端识别 k=login，直接授权。保留 s= 后端地址做网页预填。 */
    String loginUrl(String name, String server) {
        if (address.isEmpty() || port == 0) return "";
        QrLink.Addr primary = new QrLink.Addr(globalIPv6.isEmpty() ? address : globalIPv6, port);
        return QrLink.encode(primary, "/web-login", QrLink.KIND_LOGIN, token, currentLoginCode(), name, server, alternateAddresses());
    }

    private String currentLoginCode() { return loginCodeUsable() ? loginCode : ""; }

    void start() {
        if (running) return;
        running = true;
        Thread thread = new Thread(this::serve, "veyra-relay-accept");
        thread.setDaemon(true);
        thread.start();
    }

    void stop() {
        running = false;
        ServerSocket socket = server;
        server = null;
        port = 0;
        if (socket != null) {
            try { socket.close(); } catch (IOException ignored) { }
        }
        pool.shutdownNow();
    }

    /** 扫码输入（文字回填）页地址。保持旧格式，微信扫开就是输入文字的网页。 */
    String url() {
        return address.isEmpty() || port == 0 ? "" : primaryBase() + "/?t=" + token;
    }

    String address() { return address; }

    /** 当前解析到的公网 IPv6（可能为空，表示只能局域网访问）。 */
    String globalIPv6() { return globalIPv6; }

    int port() { return port; }

    long lastReceivedAt() { return receivedAt; }

    /** 局域网地址里的会话口令（也是 /login 的鉴权参数）。 */
    String token() { return token; }

    /** 下发一个一次性登录码，写进二维码；ttlMillis 之后自动失效。 */
    void issueLoginCode(String code, long ttlMillis) {
        loginCode = code == null ? "" : code;
        loginCodeExpiresAt = System.currentTimeMillis() + Math.max(30_000L, ttlMillis);
    }

    void clearLoginCode() {
        loginCode = "";
        loginCodeExpiresAt = 0;
    }

    boolean loginCodeUsable() {
        return !loginCode.isEmpty() && System.currentTimeMillis() < loginCodeExpiresAt;
    }

    private void serve() {
        globalIPv6 = resolveGlobalIPv6Address();
        for (int candidate = FIRST_PORT; candidate <= LAST_PORT && running; candidate++) {
            ServerSocket socket = null;
            try {
                socket = new ServerSocket();
                socket.setReuseAddress(true);
                // 必须显式绑 :: 双栈：new ServerSocket()/bind(new InetSocketAddress(port)) 默认
                // 走 0.0.0.0（实测 IPv4-only），公网 IPv6 的扫码就进不来。绑 :: 后 IPv4 以
                // IPv4-mapped 形式一并接收，局域网老设备不受影响；系统禁用 IPv6 时回退 IPv4。
                try {
                    socket.bind(new InetSocketAddress("::", candidate), 8);
                } catch (IOException v6fail) {
                    socket.close();
                    socket = new ServerSocket();
                    socket.setReuseAddress(true);
                    socket.bind(new InetSocketAddress("0.0.0.0", candidate), 8);
                    // 绑定失败到 IPv4：说明系统没有可用 IPv6，清掉主地址里的 IPv6
                    globalIPv6 = "";
                }
                server = socket;
                port = candidate;
                address = resolveLanAddress();
                break;
            } catch (IOException ignored) {
                if (socket != null) { try { socket.close(); } catch (IOException ignored2) { } }
                // 端口被占（常见于同时开了别的调试服务），换下一个
            }
        }
        ServerSocket socket = server;
        if (socket == null) return;
        while (running) {
            try {
                Socket client = socket.accept();
                pool.execute(() -> handle(client));
            } catch (IOException error) {
                if (!running) return;
            }
        }
    }

    private void handle(Socket client) {
        try (Socket socket = client) {
            socket.setSoTimeout(8000);
            InputStream input = new BufferedInputStream(socket.getInputStream());
            String head = readHead(input);
            if (head == null) return;
            String[] lines = head.split("\r\n");
            if (lines.length == 0) return;
            String[] request = lines[0].split(" ");
            if (request.length < 2) return;
            String method = request[0];
            String target = request[1];

            int contentLength = 0;
            for (int i = 1; i < lines.length; i++) {
                int colon = lines[i].indexOf(':');
                if (colon <= 0) continue;
                if ("content-length".equalsIgnoreCase(lines[i].substring(0, colon).trim())) {
                    try { contentLength = Integer.parseInt(lines[i].substring(colon + 1).trim()); } catch (NumberFormatException ignored) { }
                }
            }

            int queryIndex = target.indexOf('?');
            String path = queryIndex < 0 ? target : target.substring(0, queryIndex);
            String query = queryIndex < 0 ? "" : target.substring(queryIndex + 1);

            if ("GET".equals(method) && ("/".equals(path) || "/index.html".equals(path))) {
                if (!tokenMatches(query)) {
                    respond(socket, 403, "text/html; charset=utf-8", page("链接已失效", "<p class=\"hint\">请回到 App 重新打开二维码。</p>"));
                    return;
                }
                respond(socket, 200, "text/html; charset=utf-8", inputPage(token));
                return;
            }
            if ("POST".equals(method) && "/send".equals(path)) {
                if (!tokenMatches(query)) {
                    respond(socket, 403, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"token\"}");
                    return;
                }
                byte[] body = readBody(input, contentLength);
                String text = new String(body, StandardCharsets.UTF_8).trim();
                if (text.length() > MAX_TEXT) text = text.substring(0, MAX_TEXT);
                if (text.isEmpty()) {
                    respond(socket, 400, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"empty\"}");
                    return;
                }
                receivedAt = System.currentTimeMillis();
                listener.onText(text);
                respond(socket, 200, "application/json; charset=utf-8", "{\"ok\":true}");
                return;
            }
            // 扫码搜索：手机扫搜索码后把关键词推过来，电视直接发起搜索。
            if ("POST".equals(method) && "/search".equals(path)) {
                if (!tokenMatches(query)) {
                    respond(socket, 403, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"token\"}");
                    return;
                }
                SearchListener search = searchListener;
                if (search == null) {
                    respond(socket, 500, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"unsupported\"}");
                    return;
                }
                byte[] body = readBody(input, contentLength);
                String keyword = new String(body, StandardCharsets.UTF_8).trim();
                if (keyword.length() > MAX_TEXT) keyword = keyword.substring(0, MAX_TEXT);
                if (keyword.isEmpty()) {
                    respond(socket, 400, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"empty\"}");
                    return;
                }
                receivedAt = System.currentTimeMillis();
                search.onSearch(keyword);
                respond(socket, 200, "application/json; charset=utf-8", "{\"ok\":true}");
                return;
            }
            // 扫码登录：另一台设备（手机）把它的会话推给这台机器（电视）。
            // 走同一条局域网通道，不依赖后端新增接口；凭据只在本网内、且窗口很短。
            if ("POST".equals(method) && "/login".equals(path)) {
                if (!tokenMatches(query)) {
                    respond(socket, 403, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"token\"}");
                    return;
                }
                if (loginListener == null || !loginCodeUsable()) {
                    respond(socket, 410, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"expired\"}");
                    return;
                }
                org.json.JSONObject payload = null;
                try {
                    payload = new org.json.JSONObject(new String(readBody(input, contentLength), StandardCharsets.UTF_8));
                } catch (Exception ignored) { }
                if (payload == null) {
                    respond(socket, 400, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"json\"}");
                    return;
                }
                if (!loginCode.equals(payload.optString("code", ""))) {
                    respond(socket, 403, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"code\"}");
                    return;
                }
                String accountToken = payload.optString("token", "");
                org.json.JSONObject user = payload.optJSONObject("user");
                if (accountToken.isEmpty() || user == null || user.optString("id", "").isEmpty()) {
                    respond(socket, 400, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"payload\"}");
                    return;
                }
                clearLoginCode();
                respond(socket, 200, "application/json; charset=utf-8", "{\"ok\":true}");
                loginListener.onLogin(payload.optString("server", ""), accountToken, user);
                return;
            }
            /*
             * 网页扫码登录（微信等普通扫码工具的入口）：
             * GET  /web-login?t=<token>          → 和 WebUI 同款的登录卡（服务器地址 + 账号 + 密码）
             * POST /web-login?t=<token>&c=<code> → 电视端 account.login 落地并授权本机
             * 与 apk 直接授权共用同一个一次性登录码 c；短信道复用，凭据不经过后端中转。
             */
            if ("GET".equals(method) && "/web-login".equals(path)) {
                if (!tokenMatches(query)) {
                    respond(socket, 403, "text/html; charset=utf-8", page("链接已失效", "<p class=\"hint\">请回到电视上重新打开登录二维码。</p>"));
                    return;
                }
                respond(socket, 200, "text/html; charset=utf-8", webLoginPage(query));
                return;
            }
            if ("POST".equals(method) && "/web-login".equals(path)) {
                if (!tokenMatches(query)) {
                    respond(socket, 403, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"token\"}");
                    return;
                }
                WebLoginListener webLogin = webLoginListener;
                if (webLogin == null) {
                    respond(socket, 500, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"unsupported\"}");
                    return;
                }
                org.json.JSONObject payload = null;
                try {
                    payload = new org.json.JSONObject(new String(readBody(input, contentLength), StandardCharsets.UTF_8));
                } catch (Exception ignored) { }
                if (payload == null) {
                    respond(socket, 400, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"json\"}");
                    return;
                }
                String server = payload.optString("server", "").trim();
                String username = payload.optString("username", "").trim();
                String password = payload.optString("password", "");
                if (username.isEmpty() || password.isEmpty()) {
                    respond(socket, 400, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"empty\"}");
                    return;
                }
                try {
                    org.json.JSONObject profile = webLogin.login(server, username, password);
                    clearLoginCode();
                    respond(socket, 200, "application/json; charset=utf-8", "{\"ok\":true,\"user\":" + profile.toString() + "}");
                } catch (Exception error) {
                    String message = error.getMessage() == null ? "登录失败" : error.getMessage();
                    respond(socket, 400, "application/json; charset=utf-8",
                            "{\"ok\":false,\"error\":" + org.json.JSONObject.quote(message) + "}");
                }
                return;
            }
            // 自定义背景：手机扫电视上的二维码打开这个页面，选图后 POST 原图上来。
            // 只在这条通道里放宽超时（大图在 2.4G Wi-Fi 上要传一阵），其余路径保持 8 秒。
            if ("GET".equals(method) && "/bg".equals(path)) {
                if (!tokenMatches(query)) {
                    respond(socket, 403, "text/html; charset=utf-8", page("链接已失效", "<p class=\"hint\">请回到电视上重新打开二维码。</p>"));
                    return;
                }
                if (bgListener == null) {
                    respond(socket, 404, "text/html; charset=utf-8", page("暂不支持", "<p class=\"hint\">当前版本没有开启自定义背景。</p>"));
                    return;
                }
                respond(socket, 200, "text/html; charset=utf-8", backgroundPage(token));
                return;
            }
            if ("POST".equals(method) && "/bg".equals(path)) {
                if (!tokenMatches(query)) {
                    respond(socket, 403, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"token\"}");
                    return;
                }
                BgListener receiver = bgListener;
                File dir = bgDir;
                if (receiver == null || dir == null) {
                    respond(socket, 500, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"off\"}");
                    return;
                }
                if (contentLength <= 0) {
                    respond(socket, 400, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"empty\"}");
                    return;
                }
                if (!dir.isDirectory() && !dir.mkdirs() && !dir.isDirectory()) {
                    respond(socket, 500, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"dir\"}");
                    return;
                }
                socket.setSoTimeout(180000);
                File upload = new File(dir, "bg-" + System.currentTimeMillis() + ".upload");
                long left = contentLength;
                FileOutputStream output = new FileOutputStream(upload);
                try {
                    byte[] chunk = new byte[64 * 1024];
                    while (left > 0) {
                        int read = input.read(chunk, 0, (int) Math.min(chunk.length, left));
                        if (read < 0) break;
                        output.write(chunk, 0, read);
                        left -= read;
                    }
                } finally {
                    try { output.close(); } catch (IOException ignored) { }
                }
                if (left > 0) {
                    // 中途断线：文件是残的，别拿去解码
                    try { upload.delete(); } catch (Exception ignored) { }
                    respond(socket, 400, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"truncated\"}");
                    return;
                }
                respond(socket, 200, "application/json; charset=utf-8", "{\"ok\":true}");
                receiver.onImage(upload);
                return;
            }
            if ("GET".equals(method) && "/favicon.ico".equals(path)) {
                respond(socket, 204, "text/plain", "");
                return;
            }
            respond(socket, 404, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"not found\"}");
        } catch (Exception ignored) {
            // 局域网里各种半开连接、浏览器预连接都会走到这里，静默丢弃
        }
    }

    private boolean tokenMatches(String query) {
        for (String pair : query.split("&")) {
            int eq = pair.indexOf('=');
            if (eq > 0 && "t".equals(pair.substring(0, eq))) {
                return token.equals(pair.substring(eq + 1));
            }
        }
        return false;
    }

    /** 读到空行为止（\r\n\r\n），返回纯 ASCII 头；body 仍留在流里等 readBody。 */
    private static String readHead(InputStream input) throws IOException {
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        int state = 0;
        while (buffer.size() < 8192) {
            int b = input.read();
            if (b < 0) return null;
            buffer.write(b);
            if (b == '\r') state = state == 2 ? 3 : 1;
            else if (b == '\n') state = state == 1 ? 2 : (state == 3 ? 4 : 0);
            else state = 0;
            if (state == 4) break;
        }
        return new String(buffer.toByteArray(), StandardCharsets.ISO_8859_1);
    }

    private static byte[] readBody(InputStream input, int length) throws IOException {
        int size = Math.max(0, Math.min(length, 64 * 1024));
        byte[] data = new byte[size];
        int offset = 0;
        while (offset < size) {
            int read = input.read(data, offset, size - offset);
            if (read < 0) break;
            offset += read;
        }
        return data;
    }

    private static void respond(Socket socket, int status, String type, String body) throws IOException {
        byte[] payload = body.getBytes(StandardCharsets.UTF_8);
        String header = "HTTP/1.1 " + status + " " + statusText(status) + "\r\n"
                + "Content-Type: " + type + "\r\n"
                + "Content-Length: " + payload.length + "\r\n"
                + "Cache-Control: no-store\r\n"
                + "Connection: close\r\n\r\n";
        OutputStream output = socket.getOutputStream();
        output.write(header.getBytes(StandardCharsets.ISO_8859_1));
        output.write(payload);
        output.flush();
    }

    private static String statusText(int status) {
        switch (status) {
            case 200: return "OK";
            case 204: return "No Content";
            case 400: return "Bad Request";
            case 403: return "Forbidden";
            case 404: return "Not Found";
            case 405: return "Method Not Allowed";
            case 410: return "Gone";
            case 500: return "Internal Server Error";
            default: return "OK";
        }
    }

    /**
     * 取本机全局单播 IPv6（2000::/3，可在公网被手机直连）。
     * 排除回环 ::1、链路本地 fe80、唯一本地 fc00::/7（fc/fd 开头）、IPv4 映射 ::ffff。
     * 只保留首字符 2 或 3 —— 和桌面端 qrlogin.ts 的 globalIPv6Address() 同一套判据。
     * 没有可用 IPv6 时返回空串，二维码自动退回局域网 IPv4。
     */
    static String resolveGlobalIPv6Address() {
        try {
            Enumeration<NetworkInterface> interfaces = NetworkInterface.getNetworkInterfaces();
            while (interfaces != null && interfaces.hasMoreElements()) {
                NetworkInterface network = interfaces.nextElement();
                if (!network.isUp() || network.isLoopback()) continue;
                String name = network.getName() == null ? "" : network.getName();
                if (name.startsWith("rmnet") || name.startsWith("ccmni")) continue; // 蜂窝 IPv6 通常不可被入站直连
                for (InterfaceAddress entry : network.getInterfaceAddresses()) {
                    InetAddress addr = entry.getAddress();
                    if (!(addr instanceof java.net.Inet6Address)) continue;
                    if (addr.isLoopbackAddress() || addr.isLinkLocalAddress() || addr.isAnyLocalAddress()) continue;
                    String raw = addr.getHostAddress();
                    int scope = raw.indexOf('%');           // 去掉 %wlan0 之类作用域后缀
                    if (scope > 0) raw = raw.substring(0, scope);
                    String lower = raw.toLowerCase();
                    if (lower.startsWith("fe80") || lower.startsWith("::ffff")) continue;
                    if (lower.startsWith("fc") || lower.startsWith("fd")) continue; // fc00::/7 私有
                    if (lower.startsWith("2") || lower.startsWith("3")) return raw;  // 2000::/3 全局
                }
            }
        } catch (Exception ignored) { }
        return "";
    }

    static String resolveLanAddress() {
        String fallback = "";
        try {
            Enumeration<NetworkInterface> interfaces = NetworkInterface.getNetworkInterfaces();
            while (interfaces != null && interfaces.hasMoreElements()) {
                NetworkInterface network = interfaces.nextElement();
                if (!network.isUp() || network.isLoopback()) continue;
                String name = network.getName() == null ? "" : network.getName();
                if (name.startsWith("rmnet") || name.startsWith("ccmni") || name.startsWith("p2p")) continue; // 蜂窝/热点直连不算同一局域网
                for (InterfaceAddress entry : network.getInterfaceAddresses()) {
                    InetAddress address = entry.getAddress();
                    if (!(address instanceof Inet4Address) || address.isLoopbackAddress()) continue;
                    if (address.isSiteLocalAddress()) return address.getHostAddress();
                    if (fallback.isEmpty()) fallback = address.getHostAddress();
                }
            }
        } catch (Exception ignored) { }
        return fallback;
    }

    private static String page(String title, String body) {
        return "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">"
                + "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
                + "<title>" + title + "</title><style>"
                + "body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;"
                + "background:#12141a;color:#f3efe4;font:16px/1.6 -apple-system,\"PingFang SC\",\"Noto Sans CJK SC\",sans-serif;padding:24px}"
                + ".card{width:100%;max-width:520px;background:#1b1e26;border:1px solid #2c313c;border-radius:18px;padding:24px}"
                + "h1{font-size:19px;margin:0 0 6px}p.sub{margin:0 0 18px;color:#9aa2b1;font-size:13px}"
                + "textarea{width:100%;min-height:132px;box-sizing:border-box;background:#12141a;color:#f3efe4;border:1px solid #2c313c;"
                + "border-radius:12px;padding:12px;font:16px/1.5 inherit;outline:none;resize:vertical}"
                + "textarea:focus{border-color:#c89b3c}"
                + "button{width:100%;margin-top:14px;background:#c89b3c;color:#231a06;border:none;border-radius:12px;padding:13px;"
                + "font-size:16px;font-weight:700}"
                + "button:disabled{opacity:.5}"
                + ".status{margin-top:12px;font-size:13px;color:#9aa2b1;min-height:20px}"
                + ".status.ok{color:#4cc17a}.status.err{color:#e26a6a}"
                + ".hint{color:#9aa2b1;font-size:14px}</style></head><body><div class=\"card\">"
                + body + "</div></body></html>";
    }

    private String inputPage(String token) {
        String device = Build.MODEL == null ? "设备" : Build.MODEL;
        String body = "<h1>发送到 " + escapeHtml(device) + "</h1>"
                + "<p class=\"sub\">文字会直接填入 App 里正在输入的框</p>"
                + "<textarea id=\"t\" autofocus placeholder=\"在这里输入或粘贴，发送后 App 立即收到\"></textarea>"
                + "<button id=\"send\">发送</button><div class=\"status\" id=\"s\"></div>"
                + "<script>(function(){var ta=document.getElementById('t'),btn=document.getElementById('send'),"
                + "st=document.getElementById('s'),tk=" + jsString(token) + ";"
                + "function say(msg,cls){st.textContent=msg;st.className='status '+(cls||'')}"
                + "function send(){var text=ta.value;if(!text.trim()){say('内容为空','err');return}"
                + "btn.disabled=true;say('发送中…');"
                + "fetch('/send?t='+encodeURIComponent(tk),{method:'POST',body:text})"
                + ".then(function(r){return r.json()}).then(function(d){"
                + "if(d&&d.ok){say('已发送，可以继续修改再发','ok');btn.disabled=false}"
                + "else{say('发送失败：'+(d&&d.error||'未知'),'err');btn.disabled=false}})"
                + ".catch(function(){say('连不上手机，确认在同一 Wi-Fi','err');btn.disabled=false})}"
                + "btn.addEventListener('click',send);"
                + "ta.addEventListener('keydown',function(e){if((e.ctrlKey||e.metaKey)&&e.key==='Enter'){e.preventDefault();send()}});"
                + "})();</script>";
        return page("Veyra 输入", body);
    }

    /**
     * 「换电视背景」手机页：选图 → 预览 → 上传。
     * 不小图压缩、不限制大小 —— 收下来之后由 TvBackground 统一缩到长边 1920 再压 JPEG，
     * 所以用户拿原始照片（哪怕几十兆）直接传就行。
     */
    private String backgroundPage(String token) {
        String body = """
<h1>换电视背景</h1>
<p class="sub">选一张图传到电视，电视首页马上换上。尺寸不限，大图会自动压缩。</p>
<label class="pick" id="pick">
  <span id="pickText">点这里选图片</span>
  <input type="file" id="f" accept="image/*">
</label>
<img id="pv" alt="">
<button id="up" disabled>上传到电视</button>
<div class="status" id="s"></div>
<style>
.pick{display:block;text-align:center;padding:34px 12px;border:1px dashed #3b4250;border-radius:14px;color:#9aa2b1;cursor:pointer}
.pick input{display:none}
#pv{display:none;width:100%;margin:14px 0 0;border-radius:14px}
</style>
<script>(function(){
var tk=__TOKEN__,f=document.getElementById('f'),pv=document.getElementById('pv'),
btn=document.getElementById('up'),st=document.getElementById('s'),pt=document.getElementById('pickText'),
pick=document.getElementById('pick'),file=null;
function say(msg,cls){st.textContent=msg;st.className='status '+(cls||'')}
pick.addEventListener('click',function(e){if(e.target!==f){f.click();e.preventDefault();}});
f.addEventListener('change',function(){
  file=f.files&&f.files[0];
  if(!file){return}
  pt.textContent='已选择：'+(file.name||'图片')+'（'+(file.size/1048576).toFixed(1)+' MB）';
  btn.disabled=false;
  try{pv.src=URL.createObjectURL(file);pv.style.display='block';}catch(e){}
  say('点下面的按钮开始上传');
});
btn.addEventListener('click',function(){
  if(!file){return}
  btn.disabled=true;say('上传中… 0%');
  var xhr=new XMLHttpRequest();
  xhr.open('POST','/bg?t='+encodeURIComponent(tk));
  xhr.setRequestHeader('Content-Type',file.type||'application/octet-stream');
  xhr.upload.onprogress=function(e){if(e.lengthComputable){say('上传中… '+Math.round(e.loaded/e.total*100)+'%')}};
  xhr.onload=function(){
    var d=null;try{d=JSON.parse(xhr.responseText)}catch(e){}
    if(xhr.status===200&&d&&d.ok){say('上传完成，看一眼电视就换好了','ok');btn.disabled=false}
    else{say('上传失败：'+((d&&d.error)||('HTTP '+xhr.status)),'err');btn.disabled=false}
  };
  xhr.onerror=function(){say('连不上电视，确认手机和电视在同一个 Wi-Fi','err');btn.disabled=false};
  xhr.send(file);
});
})();</script>
""";
        body = body.replace("__TOKEN__", jsString(token));
        return page("Veyra 换背景", body);
    }

    /**
     * 微信等普通扫码工具打开的同款登录页：服务器地址 + 账号 + 密码。
     * 视觉照搬 WebUI 登录卡（浅色卡 + 青色主按钮 + veyra 品牌），手机浏览器上直接用。
     * query 里带 t=<token>，提交时原样回传做鉴权；预填服务器地址省得手机再输一遍。
     */
    private String webLoginPage(String query) {
        String token = "";
        String server = "";
        String device = "";
        for (String pair : query.split("&")) {
            int eq = pair.indexOf('=');
            if (eq <= 0) continue;
            String key = pair.substring(0, eq);
            String value = pair.substring(eq + 1);
            if ("t".equals(key)) token = value;
            else if ("s".equals(key)) server = value;
            else if ("n".equals(key)) device = value;
        }
        String head = "<h2>欢迎登录</h2>"
                + "<p class=\"login-tip\">登录 " + escapeHtml(device.isEmpty() ? "Veyra 电视" : device)
                + "，账号与观看记录立即同步</p>";
        String body = """
<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>登录 Veyra</title><style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;
 background:radial-gradient(120%% 85%% at 50%% 30%%,#0b0e16 0%%,#121826 60%%,#0b0e16 100%%);
 font:15px/1.6 -apple-system,"PingFang SC","Noto Sans CJK SC",sans-serif}
.card{width:100%%;max-width:400px;background:linear-gradient(155deg,#fff 0%%,#f2f4fb 100%%);
 border-radius:22px;padding:34px 30px 24px;color:#1a1d29;
 box-shadow:0 0 0 1.5px rgba(176,107,255,.55),0 0 26px rgba(176,107,255,.35),0 30px 80px rgba(0,0,0,.5)}
.brand{display:flex;align-items:center;gap:10px;justify-content:center;margin-bottom:20px}
.brand img{width:34px;height:34px;border-radius:9px}
.brand b{font-size:20px;font-weight:900;letter-spacing:-.5px;
 background:linear-gradient(120deg,#12e3c8,#7de2ff);-webkit-background-clip:text;background-clip:text;color:transparent}
.card h2{text-align:center;font-size:24px;margin:0 0 8px;color:#4a5163;font-weight:750}
.login-tip{text-align:center;font-size:13px;color:#9aa1b2;margin:0 0 24px}
input{width:100%%;background:#fff;border:1.5px solid #dfe3ec;color:#1a1d29;border-radius:11px;
 padding:13px 14px;font-size:15px;outline:none;margin-bottom:12px}
input:focus{border-color:#12e3c8}
button{width:100%%;background:linear-gradient(120deg,#0fbfa8,#12d8c0);color:#fff;border:none;
 border-radius:24px;padding:14px;font-size:16px;font-weight:700;cursor:pointer;margin-top:2px}
button:disabled{opacity:.5}
.foot{text-align:center;font-size:11px;color:#c0c6d3;margin-top:16px;letter-spacing:1px}
.status{text-align:center;font-size:13px;min-height:18px;margin-top:8px;color:#e03b3b}
.status.ok{color:#0f9f7a}
.done{display:none;text-align:center;padding:10px 0}
.done .tick{font-size:44px;color:#0fbfa8}
</style></head><body><div class="card">
<div class="brand"><img src="/logo.png" alt="" onerror="this.style.display='none'"><b>veyra</b></div>
__HEAD__
<div id="form">
<input id="server" placeholder="服务器地址（如 192.168.1.5:8888）" autocomplete="off" spellcheck="false">
<input id="user" placeholder="账号" autocomplete="username" spellcheck="false">
<input type="password" id="pass" placeholder="登录密码" autocomplete="current-password">
<button id="btn">登录并授权电视</button>
</div>
<div class="status" id="st"></div>
<div class="done" id="done"><div class="tick">✓</div><h2>授权成功</h2>
<p class="login-tip">回到电视上即可继续观看</p></div>
<div class="foot">veyra · 局域网安全登录</div>
</div><script>(function(){
var tk=__TOKEN__,sv=__SERVER__,btn=document.getElementById('btn'),st=document.getElementById('st');
document.getElementById('server').value=sv;
function say(m,ok){st.textContent=m;st.className='status'+(ok?' ok':'')}
btn.addEventListener('click',function(){
  var server=document.getElementById('server').value.trim(),
      user=document.getElementById('user').value.trim(),
      pass=document.getElementById('pass').value;
  if(!user||!pass){say('请填写账号和密码');return}
  btn.disabled=true;say('正在登录…');
  fetch('/web-login?t='+encodeURIComponent(tk),{method:'POST',
    headers:{'Content-Type':'application/json; charset=utf-8'},
    body:JSON.stringify({server:server,username:user,password:pass})})
  .then(function(r){return r.json().then(function(d){return {ok:r.ok,d:d}})})
  .then(function(x){
    if(x.ok&&x.d.ok){say('已授权',true);document.getElementById('form').style.display='none';
      document.getElementById('done').style.display='block';
      document.querySelector('.login-tip').style.display='none';}
    else{say((x.d&&x.d.error)||'登录失败，请检查地址/账号/密码');btn.disabled=false}})
  .catch(function(){say('连不上电视，确认手机和电视在同一 Wi-Fi');btn.disabled=false})
});
})();</script></body></html>
""";
        body = body.replace("__TOKEN__", jsString(token))
                .replace("__SERVER__", jsString(server))
                .replace("__HEAD__", head)
                .replace("%%", "%");   // Java 文本块里用 %% 写 CSS 百分号，这里还原成单个 %
        return body;
    }

    private static String escapeHtml(String value) {
        return value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;");
    }

    private static String jsString(String value) {
        StringBuilder builder = new StringBuilder("\"");
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c == '"' || c == '\\') builder.append('\\').append(c);
            else if (c < 0x20) builder.append(String.format("\\u%04x", (int) c));
            else builder.append(c);
        }
        return builder.append('"').toString();
    }
}
