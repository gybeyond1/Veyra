package com.veyra.gybeyond;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.provider.Settings;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.util.UUID;

/**
 * 设备上报 + 下载指令轮询：Web 管理台「下载到手机」的另一端。
 *
 * 只做三件事：上报设备信息（同时充当在线心跳）、领取指令、回执。
 * 真正的取流/下载/合并仍然走 DownloadManager 的本地逻辑，和手机上手动点下载完全一致。
 */
final class DeviceLink {
    private static final String PREFS = "veyra-device";
    private static final String KEY_ID = "deviceId";

    private final Context context;
    private final AccountService account;

    DeviceLink(Context context, AccountService account) {
        this.context = context.getApplicationContext();
        this.account = account;
    }

    /** 稳定设备标识：优先用 Android ID，换不到就用持久化随机串。 */
    static String deviceId(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String saved = prefs.getString(KEY_ID, "");
        if (saved != null && saved.matches("[A-Za-z0-9_-]{8,64}")) return saved;
        String seed = "";
        try {
            seed = Settings.Secure.getString(context.getContentResolver(), Settings.Secure.ANDROID_ID);
        } catch (Exception ignored) { }
        String id = "veyra" + String.valueOf(seed).replaceAll("[^A-Za-z0-9]", "");
        if (id.length() < 8) id = "veyra" + UUID.randomUUID().toString().replace("-", "");
        if (id.length() > 48) id = id.substring(0, 48);
        prefs.edit().putString(KEY_ID, id).apply();
        return id;
    }

    /** 展示名：厂商 + 型号（型号已含厂商时不重复）。 */
    private static String displayName() {
        String model = Build.MODEL == null ? "" : Build.MODEL.trim();
        String brand = Build.MANUFACTURER == null ? "" : Build.MANUFACTURER.trim();
        if (model.isEmpty()) return brand.isEmpty() ? "Android 设备" : brand;
        if (brand.isEmpty() || model.toLowerCase().startsWith(brand.toLowerCase())) return model;
        return brand + " " + model;
    }

    private String appVersion() {
        try {
            return context.getPackageManager().getPackageInfo(context.getPackageName(), 0).versionName;
        } catch (Exception ignored) {
            return "";
        }
    }

    /**
     * 本机下载任务摘要：告诉后端「这台机器上有哪些成品」，
     * 电脑 / 电视的下载页据此显示「手机 · 型号」那一栏。
     */
    private JSONArray taskSummary() {
        JSONArray out = new JSONArray();
        try {
            DownloadManager manager = DownloadManager.get(context);
            JSONArray all = manager.listAll();
            for (int i = 0; i < all.length() && i < 20; i++) {
                JSONObject task = all.optJSONObject(i);
                if (task == null) continue;
                String id = task.optString("id");
                if (id.isEmpty()) continue;
                boolean merged = false;
                JSONArray episodeNumbers = new JSONArray();
                try {
                    JSONObject files = manager.localFilesAny(id);
                    String file = files.optString("merged", "");
                    merged = !file.isEmpty() && new File(file).exists();
                    // 分集真实集号也上报：对面未合并也能逐集播（局域网 /file/<id>/<集号>）
                    JSONArray eps = files.optJSONArray("episodes");
                    for (int k = 0; eps != null && k < eps.length(); k++) {
                        JSONObject ep = eps.optJSONObject(k);
                        if (ep == null) continue;
                        int no = ep.optInt("index", 0);
                        String path = ep.optString("path", "");
                        if (no > 0 && !path.isEmpty() && new File(path).exists())
                            episodeNumbers.put(no);
                    }
                } catch (Exception ignored) { }
                out.put(new JSONObject()
                        .put("id", id)
                        .put("title", task.optString("title"))
                        .put("cover", task.optString("cover"))
                        .put("status", task.optString("status"))
                        .put("percent", task.optInt("percent"))
                        .put("doneCount", task.optInt("doneCount"))
                        .put("totalCount", task.optInt("totalCount"))
                        .put("episodeCount", task.optInt("totalCount"))
                        .put("merged", merged)
                        .put("episodes", episodeNumbers));
            }
        } catch (Exception ignored) { }
        return out;
    }

    JSONObject register() throws Exception {
        JSONObject body = new JSONObject()
                .put("id", deviceId(context))
                .put("name", displayName())
                .put("model", Build.MODEL == null ? "" : Build.MODEL)
                .put("brand", Build.MANUFACTURER == null ? "" : Build.MANUFACTURER)
                // 电视端单独标出来：手机投屏时只列 tv，不会把自己也列进去。
                // 用 isTvRole 而不是 isTv：TV 包装在平板上时没有 Leanback，
                // 按 isTv 会报成 android，手机端就永远搜不到这台「电视」。
                .put("platform", DeviceProfile.isTvRole(context) ? "tv" : "android")
                .put("android", Build.VERSION.RELEASE == null ? "" : Build.VERSION.RELEASE)
                .put("appVersion", appVersion())
                // 局域网媒体服务：电脑/电视/其它手机据此直连这台机器播成品
                .put("lan", LanMediaServer.ensure(context).info())
                .put("tasks", taskSummary())
                // 远程存储（SMB / WebDAV / FTP）：同账号共享，电脑和 WebUI 的「下载到」里能看到
                .put("remotes", RemoteStore.load(context));
        return account.postJson("api/devices/register", body);
    }

    JSONArray poll() throws Exception {
        JSONObject result = account.postJson("api/devices/poll", new JSONObject().put("id", deviceId(context)));
        JSONArray commands = result.optJSONArray("commands");
        return commands == null ? new JSONArray() : commands;
    }

    void ack(String commandId, boolean ok, String error) {
        try {
            account.postJson("api/devices/ack", new JSONObject()
                    .put("deviceId", deviceId(context))
                    .put("id", commandId)
                    .put("ok", ok)
                    .put("error", error == null ? "" : error));
        } catch (Exception ignored) { }
    }
}
