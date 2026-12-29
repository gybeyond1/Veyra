package com.veyra.gybeyond;

import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.media.ExifInterface;
import android.net.Uri;
import android.util.Base64;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.security.SecureRandom;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLHandshakeException;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;

/**
 * 账号与片单云同步（自建后端版）。
 *
 * 原实现依赖 Parse SDK / Back4App，本版改为调用 server/ 自建轻量后端
 * （Express，token 认证，scrypt 密码哈希）。接口契约与后端 server/README.md 一致。
 * 与旧版保持相同的方法签名，MainActivity / app.js 无需改动。
 */
final class AccountService {
    private static final String TAG = "VeyraAccount";
    private static final MediaType JSON = MediaType.get("application/json; charset=utf-8");
    private final Context context;
    private final AppStore store;
    private final OkHttpClient client;
    private volatile OkHttpClient relaxedClient;   // 老设备证书库过旧时的降级客户端（仅在证书校验失败时启用）
    private String baseUrl;   // 后端地址：登录/注册时可改（存 ServerConfig，通用部署）

    /** 当前后端地址（NAS 成品流式播放拼文件 URL 用）；未登录返回空串。 */
    public String baseUrl() { return baseUrl == null ? "" : baseUrl; }

    /** 当前登录 token（NAS 成品流式播放带 Bearer 鉴权用）。 */
    public String authToken() { return prefs.getString("token", ""); }
    private final SharedPreferences prefs;
    private volatile long lastProfileRefresh;
    private final AtomicBoolean refreshingProfile = new AtomicBoolean();

    AccountService(Context context, AppStore store) {
        this.context = context.getApplicationContext();
        this.store = store;
        this.baseUrl = ServerConfig.get(context);
        this.client = new OkHttpClient.Builder()
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(20, TimeUnit.SECONDS)
                .build();
        /* OkHttp 默认「同一 host 最多 5 个并发」。封面全部打同一个后端地址，
           不放开这条，哪怕线程池开到 8 也只有 5 路在跑，剩下 3 路干等。 */
        this.client.dispatcher().setMaxRequestsPerHost(16);
        this.prefs = context.getSharedPreferences("chengzi-auth", Context.MODE_PRIVATE);
    }

    boolean isLoggedIn() { return !prefs.getString("token", "").isEmpty(); }
    String userId() { return prefs.getString("userId", ""); }
    /** 当前角色（admin/user，本地缓存；进私密模式前请先 refreshProfileNow 拉最新）。 */
    String role() { return prefs.getString("role", "user"); }
    /** 私密模式是否已解锁（跟账号走，服务端记录，本地缓存）。 */
    boolean isPrivateUnlocked() { return prefs.getBoolean("huangguoUnlocked", false); }

    /** 强制从服务端刷新账号资料（角色/解锁状态），绕过 5 分钟节流；失败时回退本地缓存。 */
    JSONObject refreshProfileNow() {
        lastProfileRefresh = 0;
        try { return profile(true); }
        catch (Exception ignored) {
            try { return profile(false); }
            catch (Exception alsoIgnored) { return new JSONObject(); }
        }
    }

    JSONObject profile() throws Exception { return profile(false); }

    /**
     * 强校验（Gy 2026-12-15 改七天周期）：登录成功时在 applyAuth 记
     * lastVerifiedAt 时间戳；打开 App 时距上次成功校验满 7 天才真打一次
     * 后端 api/me 验证连通 + 登录态有效，未满 7 天不校验、不打后端。
     * 到期校验连不上 / 超时 / 登录态失效一律清本地登录态，返回
     * {loggedIn:false, kicked:true, reason}，前端踢回登录页并提示；
     * 校验成功或重新登录成功都重置七天周期。
     * 未登录（无 token）直接返回未登录，首次打开走正常登录流程；
     * 存量登录无时间戳（lastVerifiedAt=0）视为到期，打开即校验一次。
     * 超时单独收紧：连接 4s、读 6s、整单 8s，启动不无限转圈。
     * 后端地址（ServerConfig）不清，登录页预填照旧，方便重登。
     */
    private static final long VERIFY_INTERVAL_MS = 7L * 24 * 60 * 60 * 1000;

    synchronized JSONObject verifySessionOnLaunch() throws Exception {
        String token = prefs.getString("token", "");
        if (token.isEmpty()) return new JSONObject().put("loggedIn", false);
        long lastVerifiedAt = prefs.getLong("lastVerifiedAt", 0);
        long now = System.currentTimeMillis();
        if (lastVerifiedAt > 0 && lastVerifiedAt <= now && now - lastVerifiedAt < VERIFY_INTERVAL_MS)
            return profile(false);   // 未满七天：不校验、不打扰
        try {
            if (baseUrl == null || baseUrl.trim().isEmpty())
                throw new IllegalStateException("服务器地址未设置");
            OkHttpClient verifyClient = client.newBuilder()
                    .connectTimeout(4, TimeUnit.SECONDS)
                    .readTimeout(6, TimeUnit.SECONDS)
                    .callTimeout(8, TimeUnit.SECONDS)
                    .build();
            JSONObject user = call("GET", "api/me", null, true, verifyClient).getJSONObject("user");
            lastProfileRefresh = System.currentTimeMillis();
            prefs.edit().putString("userId", user.optString("id", prefs.getString("userId", "")))
                    .putString("username", user.optString("username", prefs.getString("username", "")))
                    .putBoolean("huangguoUnlocked", user.optBoolean("huangguoUnlocked", false))
                    .putLong("lastVerifiedAt", System.currentTimeMillis())   // 校验成功，重置七天周期
                    .putString("role", user.optString("role", "user")).apply();
            store.activateUser(prefs.getString("userId", ""));
            return profile(false).put("verified", true);
        } catch (Exception error) {
            int status = error instanceof AccountApiException ? ((AccountApiException) error).status : 0;
            String reason = (status == 401 || status == 403)
                    ? "登录已失效，已退出登录" : "无法连接后端，已退出登录";
            Log.w(TAG, "启动强校验失败，清除登录态 status=" + status + " error=" + error.getMessage());
            prefs.edit().clear().apply();
            store.activateUser("");
            return new JSONObject().put("loggedIn", false).put("kicked", true).put("reason", reason);
        }
    }

    JSONObject refreshProfile() throws Exception {
        if (!refreshingProfile.compareAndSet(false, true)) return profile(false);
        try { return profile(true); }
        finally { refreshingProfile.set(false); }
    }

    private JSONObject profile(boolean refreshRemote) throws Exception {
        String token = prefs.getString("token", "");
        if (token.isEmpty()) return new JSONObject().put("loggedIn", false);
        String userId = prefs.getString("userId", "");
        JSONObject user = null;
        if (refreshRemote && System.currentTimeMillis() - lastProfileRefresh > 5 * 60_000L) {
            try {
                user = call("GET", "api/me", null, true).getJSONObject("user");
                lastProfileRefresh = System.currentTimeMillis();
                prefs.edit().putString("username", user.optString("username"))
                        .putBoolean("huangguoUnlocked", user.optBoolean("huangguoUnlocked", false))
                        .putString("role", user.optString("role", "user")).apply();
            } catch (Exception ignored) { /* 离线时使用本地账号资料 */ }
        }
        String username = user == null ? prefs.getString("username", "") : user.optString("username");
        JSONObject result = new JSONObject().put("loggedIn", true)
                .put("username", username).put("userId", userId)
                .put("role", prefs.getString("role", "user"))
                .put("huangguoUnlocked", prefs.getBoolean("huangguoUnlocked", false));
        File avatar = new File(new File(context.getFilesDir(), "avatars"), userId + ".jpg");
        SharedPreferences markers = context.getSharedPreferences("huangguo-avatars", Context.MODE_PRIVATE);
        String remoteAvatar = user == null ? null : user.optString("avatar", "");
        if (refreshRemote && remoteAvatar != null && !remoteAvatar.isEmpty()
                && (!avatar.isFile() || !remoteAvatar.equals(markers.getString(userId, "")))) {
            try {
                byte[] data = download(remoteAvatar.startsWith("http") ? remoteAvatar : baseUrl + remoteAvatar.replaceFirst("^/", ""));
                saveAvatar(avatar, data);
                markers.edit().putString(userId, remoteAvatar).apply();
            } catch (Exception ignored) { /* 离线时先显示默认头像 */ }
        }
        if (avatar.isFile()) {
            byte[] data = java.nio.file.Files.readAllBytes(avatar.toPath());
            result.put("avatar", "data:image/jpeg;base64," + Base64.encodeToString(data, Base64.NO_WRAP));
        }
        return result;
    }

    private static void saveAvatar(File target, byte[] data) throws Exception {
        target.getParentFile().mkdirs();
        File temporary = File.createTempFile("avatar-", ".tmp", target.getParentFile());
        try {
            try (FileOutputStream output = new FileOutputStream(temporary)) { output.write(data); }
            java.nio.file.Files.move(temporary.toPath(), target.toPath(),
                    java.nio.file.StandardCopyOption.REPLACE_EXISTING, java.nio.file.StandardCopyOption.ATOMIC_MOVE);
        } finally { if (temporary.exists()) temporary.delete(); }
    }

    synchronized JSONObject register(String username, String password, String server, String code) throws Exception {
        validate(username, password);
        applyServerBase(server);
        JSONObject body = new JSONObject().put("username", username).put("password", password)
                .put("code", code == null ? "" : code).put("device", deviceModel());
        JSONObject result;
        try {
            result = call("POST", "api/register", body, false);
        } catch (AccountApiException error) {
            if (error.status == 409) throw new IllegalArgumentException("该账号已被注册");
            if (error.status == 403) throw new IllegalArgumentException(error.getMessage());
            throw error;
        }
        applyAuth(result);
        return profile(false);
    }

    synchronized JSONObject login(String username, String password, String server) throws Exception {
        validate(username, password);
        applyServerBase(server);
        JSONObject body = new JSONObject().put("username", username).put("password", password)
                .put("device", deviceModel());
        JSONObject result;
        try {
            result = call("POST", "api/login", body, false);
        } catch (AccountApiException error) {
            if (error.status == 401) throw new IllegalArgumentException("账号不存在或密码错误，请检查后重试");
            throw error;
        }
        applyAuth(result);
        return profile(false);
    }

    /** 扫码登录用：导出当前会话（服务器 + token + 用户），交给对端设备。 */
    synchronized JSONObject session() throws Exception {
        if (!isLoggedIn()) throw new IllegalStateException("请先登录账号");
        JSONObject user = new JSONObject()
                .put("id", prefs.getString("userId", ""))
                .put("username", prefs.getString("username", ""))
                .put("role", prefs.getString("role", "user"))
                .put("huangguoUnlocked", prefs.getBoolean("huangguoUnlocked", false));
        return new JSONObject().put("token", prefs.getString("token", ""))
                .put("server", baseUrl()).put("user", user);
    }

    /** 接收另一台设备扫码授权过来的会话：落盘后立即可用，不用再走一次登录接口。 */
    synchronized JSONObject adoptSession(String token, String server, JSONObject user) throws Exception {
        if (token == null || token.trim().isEmpty()) throw new IllegalArgumentException("凭据为空，请重新扫码");
        if (user == null || user.optString("id", "").isEmpty()) throw new IllegalArgumentException("凭据不完整，请重新扫码");
        String normalized = server == null || server.trim().isEmpty() ? baseUrl() : ServerConfig.normalize(server);
        if (normalized == null || normalized.isEmpty()) throw new IllegalArgumentException("缺少服务器地址，请先在手机上确认账号");
        ServerConfig.set(context, normalized);
        this.baseUrl = normalized;
        applyAuth(new JSONObject().put("token", token.trim()).put("user", user));
        lastProfileRefresh = 0;   // 换号了，资料必须重新拉一次
        try { return profile(true); } catch (Exception ignored) { return profile(false); }
    }

    /** 设置后端服务器地址（登录/注册页填写，持久化；传空表示沿用当前已配置地址）。 */    private void applyServerBase(String server) {
        if (server == null || server.trim().isEmpty()) {
            if (baseUrl.isEmpty()) throw new IllegalArgumentException("请填写服务器地址");
            return;
        }
        String normalized = ServerConfig.normalize(server);
        ServerConfig.set(context, normalized);
        this.baseUrl = normalized;
    }

    private void applyAuth(JSONObject result) throws Exception {
        String token = result.optString("token", "");
        JSONObject user = result.getJSONObject("user");
        if (token.isEmpty() || !user.has("id")) throw new IllegalStateException("后端返回数据异常，请稍后重试");
        prefs.edit().putString("token", token).putString("userId", user.getString("id"))
                .putString("username", user.optString("username", ""))
                .putString("role", user.optString("role", "user"))
                .putLong("lastVerifiedAt", System.currentTimeMillis())   // 登录成功，七天周期从此刻算
                .putBoolean("huangguoUnlocked", user.optBoolean("huangguoUnlocked", false)).apply();
        store.activateUser(user.getString("id"));
    }

    synchronized JSONObject changePassword(String oldPassword, String newPassword) throws Exception {
        if (!isLoggedIn()) throw new IllegalStateException("请先登录账号");
        if (oldPassword == null || oldPassword.isEmpty()) throw new IllegalArgumentException("请输入旧密码");
        if (newPassword == null || newPassword.length() < 1) throw new IllegalArgumentException("新密码不能为空");
        if (newPassword.equals(oldPassword)) throw new IllegalArgumentException("新密码不能与旧密码相同");
        JSONObject body = new JSONObject().put("oldPassword", oldPassword).put("newPassword", newPassword);
        JSONObject result = call("POST", "api/change-password", body, true);
        applyAuth(result);
        return profile();
    }

    /** 验证私密模式动态码（后端 OTP，需登录）。验证通过后服务端给该账号永久解锁（跟账号走）。 */
    synchronized void verifyOtp(String code) throws Exception {
        if (code == null || !code.matches("\\d{6}"))
            throw new IllegalArgumentException("动态码为 6 位数字");
        JSONObject body = new JSONObject().put("code", code);
        // 电视/老TV 是非纯私人设备：后端按「桌面/电视管理员免动态码」开关判定（issue #39）
        if (Form.isTv()) body.put("client", "tv");
        call("POST", "api/otp/verify", body, true);
        prefs.edit().putBoolean("huangguoUnlocked", true).apply();
    }

    /** 免码探针：空码问后端开关+角色，免码放行返回 true，要验码返回 false（不抛错给 UI 弹窗）。 */
    synchronized boolean verifyOtpExemptShared() {
        try {
            call("POST", "api/otp/verify",
                    new JSONObject().put("code", "").put("client", "tv"), true);
            prefs.edit().putBoolean("huangguoUnlocked", true).apply();
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    /** 注册前置动态码校验（无需登录）：验证通过即可，不解锁私密模式。 */
    synchronized void verifyOtpPublic(String code, String server) throws Exception {
        if (code == null || !code.matches("\\d{6}"))
            throw new IllegalArgumentException("动态码为 6 位数字");
        applyServerBase(server);
        call("POST", "api/otp/verify", new JSONObject().put("code", code), false);
    }

    private static void validate(String username, String password) {
        if (username == null || !username.matches("[A-Za-z0-9_]{3,24}"))
            throw new IllegalArgumentException("账号需为 3–24 位字母、数字或下划线");
        if (password == null || password.length() < 1)
            throw new IllegalArgumentException("密码不能为空");
    }

    private static String deviceModel() {
        return android.os.Build.MANUFACTURER + " " + android.os.Build.MODEL;
    }

    synchronized void logout() throws Exception {
        if (isLoggedIn()) {
            try { call("POST", "api/logout", null, true); } catch (Exception ignored) { }
            prefs.edit().clear().apply();
        }
        store.activateUser("");
    }

    synchronized JSONObject sync() throws Exception {
        if (!isLoggedIn()) return new JSONObject().put("loggedIn", false);
        store.activateUser(userId());
        String source = ContentMode.PRIVATE.equals(store.source) ? "huangguo" : "hongguo";
        JSONObject remote;
        try {
            remote = call("GET", "api/library?source=" + source, null, true);
        } catch (AccountApiException error) {
            if (error.status == 401) {
                /*
                 * 不能一次 401 就把登录态永久清空：onResume 每次回前台都同步，
                 * 后端偶发 401（瞬时故障/负载切换/代理抖动）就会把用户踢下线，
                 * 表现为「用一阵子突然掉登录」「重开 App 跳登录页」。
                 * 先用同一个 token 打一次 api/me 二次确认：
                 *   - api/me 也回 401 → token 确实失效，再清（真掉线，该重登）；
                 *   - api/me 成功 → token 有效，只是这次 library 失败，保留登录态，
                 *     把错误抛给上层「稍后重试」即可。
                 *   - 网络异常 → 无法判定，保守不清，避免误踢。
                 */
                boolean tokenReallyInvalid = false;
                try {
                    call("GET", "api/me", null, true);
                } catch (AccountApiException confirm) {
                    tokenReallyInvalid = confirm.status == 401;
                    Log.w(TAG, "sync 401 二次确认 api/me status=" + confirm.status
                            + " error=" + confirm.getMessage());
                } catch (Exception net) {
                    Log.w(TAG, "sync 401 二次确认 api/me 网络异常，保留登录态: " + net.getMessage());
                }
                if (tokenReallyInvalid) {
                    Log.w(TAG, "sync 401 确认 token 失效，清除登录态");
                    prefs.edit().clear().apply();
                    store.activateUser("");
                } else {
                    Log.w(TAG, "sync 401 未确认失效，保留登录态（首次 library error: "
                            + error.getMessage() + "）");
                }
            }
            throw error;
        }
        JSONObject local = store.cloudSnapshot();
        JSONObject merged = merge(local, remote.optJSONObject("payload") == null
                ? new JSONObject() : remote.getJSONObject("payload"));
        store.applyCloudSnapshot(merged);
        call("PUT", "api/library", new JSONObject().put("source", source).put("payload", merged), true);
        return new JSONObject().put("loggedIn", true).put("synced", true);
    }

    private static JSONObject merge(JSONObject local, JSONObject remote) throws Exception {
        JSONObject result = new JSONObject();
        mergeGroup(result, "bookmarks", "bookmarkDeleted", "addedAt", local, remote);
        mergeGroup(result, "history", "historyDeleted", "updatedAt", local, remote);
        /*
         * 历史只留最近 50 部，但要按源分组算。
         *
         * 云端是一份 payload 装五个源，按总数裁 50 会让禁果的播放把帝果的历史挤掉；
         * 裁下来的记录要在墓碑里写「源|id」——只写裸 id 的话，私密模式那边认不出是谁的，
         * 下次同步又整条回来。
         */
        JSONObject history = result.getJSONObject("history");
        JSONObject deleted = result.getJSONObject("historyDeleted");
        Map<String, ArrayList<String>> bySite = new HashMap<>();
        for (Iterator<String> keys = history.keys(); keys.hasNext();) {
            String id = keys.next();
            JSONObject item = history.optJSONObject(id);
            String site = item == null ? "" : item.optString("site", "");
            ArrayList<String> group = bySite.get(site);
            if (group == null) { group = new ArrayList<>(); bySite.put(site, group); }
            group.add(id);
        }
        for (Map.Entry<String, ArrayList<String>> entry : bySite.entrySet()) {
            ArrayList<String> ids = entry.getValue();
            ids.sort((a, b) -> Long.compare(history.optJSONObject(b).optLong("updatedAt"), history.optJSONObject(a).optLong("updatedAt")));
            for (int i = 50; i < ids.size(); i++) {
                String id = ids.get(i);
                JSONObject item = history.optJSONObject(id);
                String key = entry.getKey().isEmpty() ? id : entry.getKey() + "|" + id;
                deleted.put(key, Math.max(System.currentTimeMillis(), item == null ? 0 : item.optLong("updatedAt") + 1));
                history.remove(id);
            }
        }
        return result;
    }

    private static void mergeGroup(JSONObject result, String liveKey, String deleteKey, String timestamp,
                                   JSONObject local, JSONObject remote) throws Exception {
        JSONObject localLive = local.optJSONObject(liveKey), remoteLive = remote.optJSONObject(liveKey);
        JSONObject localDeleted = local.optJSONObject(deleteKey), remoteDeleted = remote.optJSONObject(deleteKey);
        if (localLive == null) localLive = new JSONObject();
        if (remoteLive == null) remoteLive = new JSONObject();
        if (localDeleted == null) localDeleted = new JSONObject();
        if (remoteDeleted == null) remoteDeleted = new JSONObject();
        JSONObject live = new JSONObject(), deleted = new JSONObject();
        Set<String> ids = new HashSet<>();
        for (JSONObject group : new JSONObject[]{localLive, remoteLive, localDeleted, remoteDeleted})
            for (Iterator<String> keys = group.keys(); keys.hasNext();) ids.add(keys.next());
        for (String id : ids) {
            JSONObject left = localLive.optJSONObject(id), right = remoteLive.optJSONObject(id);
            JSONObject newest = right == null || (left != null && left.optLong(timestamp) > right.optLong(timestamp)) ? left : right;
            long liveAt = newest == null ? 0 : newest.optLong(timestamp);
            long deletedAt = Math.max(localDeleted.optLong(id), remoteDeleted.optLong(id));
            if (deletedAt >= liveAt && deletedAt > 0) deleted.put(id, deletedAt);
            else if (newest != null) live.put(id, newest);
        }
        result.put(liveKey, live).put(deleteKey, deleted);
    }

    synchronized JSONObject setAvatar(Uri uri) throws Exception {
        if (!isLoggedIn()) throw new IllegalStateException("请先登录");
        byte[] bytes = cropAvatar(uri);
        JSONObject body = new JSONObject().put("data",
                Base64.encodeToString(bytes, Base64.NO_WRAP));
        JSONObject result = call("POST", "api/avatar", body, true);
        String remoteAvatar = result.getJSONObject("user").optString("avatar", "");
        File local = new File(new File(context.getFilesDir(), "avatars"), userId() + ".jpg");
        saveAvatar(local, bytes);
        context.getSharedPreferences("huangguo-avatars", Context.MODE_PRIVATE)
                .edit().putString(userId(), remoteAvatar).apply();
        return profile();
    }

    private byte[] cropAvatar(Uri uri) throws Exception {
        int orientation = ExifInterface.ORIENTATION_NORMAL;
        try (InputStream input = context.getContentResolver().openInputStream(uri)) {
            orientation = new ExifInterface(input).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL);
        } catch (Exception ignored) { }
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inJustDecodeBounds = true;
        try (InputStream input = context.getContentResolver().openInputStream(uri)) { BitmapFactory.decodeStream(input, null, options); }
        int sample = 1;
        while (Math.max(options.outWidth, options.outHeight) / sample > 768) sample *= 2;
        options.inJustDecodeBounds = false;
        options.inSampleSize = sample;
        Bitmap source;
        try (InputStream input = context.getContentResolver().openInputStream(uri)) { source = BitmapFactory.decodeStream(input, null, options); }
        if (source == null) throw new IllegalArgumentException("无法读取这张图片");
        int rotation = orientation == ExifInterface.ORIENTATION_ROTATE_90 ? 90 :
                orientation == ExifInterface.ORIENTATION_ROTATE_180 ? 180 :
                        orientation == ExifInterface.ORIENTATION_ROTATE_270 ? 270 : 0;
        if (rotation != 0) {
            Matrix matrix = new Matrix();
            matrix.postRotate(rotation);
            Bitmap rotated = Bitmap.createBitmap(source, 0, 0, source.getWidth(), source.getHeight(), matrix, true);
            source.recycle();
            source = rotated;
        }
        int side = Math.min(source.getWidth(), source.getHeight());
        Bitmap square = Bitmap.createBitmap(source, (source.getWidth() - side) / 2, (source.getHeight() - side) / 2, side, side);
        Bitmap resized = Bitmap.createScaledBitmap(square, 256, 256, true);
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        resized.compress(Bitmap.CompressFormat.JPEG, 85, output);
        if (resized != square) resized.recycle();
        if (square != source) square.recycle();
        source.recycle();
        return output.toByteArray();
    }

    /** 供设备/存储类接口复用：带登录态调用后端，非 2xx 抛 AccountApiException。 */
    JSONObject api(String method, String path, JSONObject body) throws Exception {
        return call(method, path, body, true);
    }

    /** 后端 HTTP 调用。非 2xx 抛 AccountApiException（带服务端 error 文案）；网络异常原样抛出。 */
    /**
     * 老设备（Android 5.1 / API 22 的电视）系统 CA 库停在 2015 年前后，不信任
     * Let's Encrypt ISRG Root X1 这类新根证书，TLS 握手抛
     * "Trust anchor for certification path not found"。正常设备/正常证书走默认校验，
     * 只有确认是证书信任失败时才降级到宽松客户端重试一次，兼顾安全与老设备兼容。
     */
    private static boolean isCertTrustFailure(Throwable error) {
        Throwable e = error;
        while (e != null) {
            if (e instanceof SSLHandshakeException) return true;
            String msg = e.getMessage();
            if (msg != null && (msg.contains("Trust anchor") || msg.contains("certification path")
                    || msg.contains("CertPathValidator") || msg.contains("PKIX path"))) return true;
            e = e.getCause();
        }
        return false;
    }

    private OkHttpClient relaxedClient() {
        OkHttpClient cached = relaxedClient;
        if (cached != null) return cached;
        synchronized (this) {
            if (relaxedClient != null) return relaxedClient;
            try {
                final X509TrustManager trustAll = new X509TrustManager() {
                    @Override public void checkClientTrusted(X509Certificate[] chain, String authType) { }
                    @Override public void checkServerTrusted(X509Certificate[] chain, String authType) { }
                    @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
                };
                SSLContext ssl = SSLContext.getInstance("TLS");
                ssl.init(null, new TrustManager[]{trustAll}, new SecureRandom());
                relaxedClient = client.newBuilder()
                        .sslSocketFactory(ssl.getSocketFactory(), trustAll)
                        .hostnameVerifier((host, session) -> true)
                        .build();
            } catch (Exception error) {
                relaxedClient = client;   // 构建失败就退回默认，行为不变
            }
            return relaxedClient;
        }
    }

    /** 执行一次请求；仅当证书信任失败时用宽松客户端重试一次。 */
    private Response execute(OkHttpClient http, Request request) throws IOException {
        try {
            return http.newCall(request).execute();
        } catch (IOException error) {
            if (isCertTrustFailure(error)) {
                Log.w(TAG, "证书链校验失败，老设备兼容模式重试: " + error.getMessage());
                return relaxedClient().newCall(request).execute();
            }
            throw error;
        }
    }

    private JSONObject call(String method, String path, JSONObject body, boolean auth) throws Exception {
        return call(method, path, body, auth, client);
    }

    private JSONObject call(String method, String path, JSONObject body, boolean auth, OkHttpClient http) throws Exception {
        if (baseUrl == null || baseUrl.trim().isEmpty()) {
            throw new IllegalStateException("服务器地址未设置：请到登录页重新填写服务器地址并登录，再使用下载到 NAS");
        }
        Request.Builder builder = new Request.Builder().url(baseUrl + path);
        if (body != null) builder.method(method, RequestBody.create(JSON, body.toString()));
        else builder.method(method, null);
        if (auth) builder.header("Authorization", "Bearer " + prefs.getString("token", ""));
        try (Response response = execute(http, builder.build())) {
            String text = response.body() == null ? "" : response.body().string();
            JSONObject json = null;
            try { if (!text.isEmpty()) json = new JSONObject(text); } catch (Exception ignored) { }
            if (!response.isSuccessful()) {
                String message = json != null ? json.optString("error", "") : "";
                if (message.isEmpty()) message = "后端请求失败（HTTP " + response.code() + "）";
                throw new AccountApiException(response.code(), message);
            }
            if (json == null) return new JSONObject();
            return json;
        }
    }

    /** 登录态后端请求（NAS 下载任务等），给 MainActivity dispatch 使用。 */    /** 账号名下的远程服务器配置（含口令）：重装/换机后回填本机，配置跟账号走。 */
    JSONArray restoreRemotes() throws Exception {
        if (!isLoggedIn()) return new JSONArray();
        JSONObject result = getJson("api/storages/restore");
        JSONArray arr = result.optJSONArray("storages");
        return arr == null ? new JSONArray() : arr;
    }

    JSONObject postJson(String path, JSONObject body) throws Exception {
        if (!isLoggedIn()) throw new IllegalStateException("请先登录");
        return call("POST", path, body, true);
    }
    JSONObject getJson(String path) throws Exception {
        if (!isLoggedIn()) throw new IllegalStateException("请先登录");
        return call("GET", path, null, true);
    }
    void deleteJson(String path) throws Exception {
        if (!isLoggedIn()) throw new IllegalStateException("请先登录");
        call("DELETE", path, null, true);
    }

    /** 登录态流式下载到文件（转发模式：手机从 NAS 拉取已转码的单集 mp4）。
     *  边读边写，不再把整集 60~500MB 读进 byte[]（老实现必然 OOM）。
     *  目标文件已有内容时带 Range 续传：服务器返回 206 就接着写，返回 200 说明不支持续传则从头覆盖。
     *  @return 写入后的文件总字节数 */
    long getToFile(String path, java.io.File out) throws Exception {
        if (!isLoggedIn()) throw new IllegalStateException("请先登录");
        long offset = out.exists() ? out.length() : 0;
        Request.Builder builder = new Request.Builder().url(baseUrl + path)
                .header("Authorization", "Bearer " + prefs.getString("token", ""));
        if (offset > 0) builder.header("Range", "bytes=" + offset + "-");
        // 常规接口 20s 读超时，拉整集文件太紧：单独放宽到 2 分钟（按「相邻两次读到数据」计，不是总时长）
        OkHttpClient io = client.newBuilder().readTimeout(120, TimeUnit.SECONDS).build();
        try (Response response = execute(io, builder.build())) {
            if (!response.isSuccessful()) {
                String message = "";
                try { if (response.body() != null) message = new JSONObject(response.body().string()).optString("error", ""); } catch (Exception ignored) { }
                if (message.isEmpty()) message = "拉取失败（HTTP " + response.code() + "）";
                throw new AccountApiException(response.code(), message);
            }
            if (response.body() == null) throw new java.io.IOException("拉取内容为空");
            boolean resume = offset > 0 && response.code() == 206;
            try (java.io.InputStream in = response.body().byteStream();
                 java.io.RandomAccessFile raf = new java.io.RandomAccessFile(out, "rw")) {
                if (!resume) { raf.setLength(0); offset = 0; }
                raf.seek(offset);
                byte[] buffer = new byte[256 * 1024];
                long total = offset;
                int k;
                while ((k = in.read(buffer)) > 0) {
                    raf.write(buffer, 0, k);
                    total += k;
                }
                return total;
            }
        }
    }

    /** 登录态二进制下载（保留给旧调用方；大文件请用 getToFile）。 */
    byte[] getBytes(String path) throws Exception {
        if (!isLoggedIn()) throw new IllegalStateException("请先登录");
        Request.Builder builder = new Request.Builder().url(baseUrl + path);
        builder.header("Authorization", "Bearer " + prefs.getString("token", ""));
        try (Response response = execute(client, builder.build())) {
            if (!response.isSuccessful()) {
                String message = "";
                try { if (response.body() != null) message = new JSONObject(response.body().string()).optString("error", ""); } catch (Exception ignored) { }
                if (message.isEmpty()) message = "拉取失败（HTTP " + response.code() + "）";
                throw new AccountApiException(response.code(), message);
            }
            if (response.body() == null) throw new java.io.IOException("拉取内容为空");
            return response.body().bytes();
        }
    }

    private byte[] download(String address) throws Exception {
        Request request = new Request.Builder().url(address).build();
        try (Response response = execute(client, request)) {
            if (!response.isSuccessful() || response.body() == null)
                throw new IllegalStateException("头像下载失败（HTTP " + response.code() + "）");
            return response.body().bytes();
        }
    }

    /* 包内可见：调用方要按状态码区分「服务器网络问题」和「源站确实没图」 */
    static final class AccountApiException extends Exception {
        final int status;
        AccountApiException(int status, String message) {
            super(message);
            this.status = status;
        }
    }
}
