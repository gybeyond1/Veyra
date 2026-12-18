package com.veyra.gybeyond;

import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.TreeMap;

/**
 * 红果 App 的读接口（api5-normal-sinfonline*.fqnovel.com）。
 *
 * 2026-10-15 起一度改成「无签名 + 固定设备参数」，因为那时签名接口被静默风控。
 * 但站方 2026-11-23 之后把「参数不全 / 缺 x-medusa」的请求一律判成非客户端
 * （HTTP 200 + 0 字节）：这条无签名读接口同样失效，表现就是「后端一关，整部剧
 * 一集都列不出来」。后端能出分集靠的是自己的完整签名链，本地却一直裸奔。
 *
 * 现在主路径改成 App 内已经验证能通的 v5 全套签名（{@link HongguoV5#sign}，
 * 和相关作品 / 搜索 / 制作方同一套）+ 同一台落盘设备，三个官方域名轮询；
 * 播放接口族还可能按模拟器布局校验，所以再补一轮 {@link HongguoV5#signPlayback}。
 * 三轮都拿不到正文才自动回退到原来的无签名路径 —— 不比旧版差，也不会把失败藏起来。
 */
final class HongguoAppApi {
    private static final String BASE = "https://api5-normal-sinfonlineb.fqnovel.com";
    private static final String UA = "com.phoenix.read/71532 (Linux; U; Android 9; SM-N9860; "
            + "Build/PQ3A.190705.10241111;tt-ok/3.12.13.20)";
    private static final MediaType JSON = MediaType.parse("application/json; charset=utf-8");

    /* 签名版主路径用的官方域名。签名只覆盖 query + body，与域名无关，
       所以签一次就能在三个域名上轮询，任一被放行即可出分集。 */
    private static final String[] SIGNED_HOSTS = {
            "https://api5-normal-sinfonlinea.fqnovel.com",
            "https://api5-normal-sinfonlineb.fqnovel.com",
            "https://api5-normal-sinfonlinec.fqnovel.com",
    };
    private static final String[] VERSION_KEYS = {
            "version_code", "manifest_version_code", "update_version_code", "pv_player"};

    /** 最近一次 post() 实际走的路径，只给链路检测/空态诊断显示，不参与业务判断。 */
    static volatile String lastMode = "未请求";

    /** 分集列表签名档位：默认开（v5 签名优先）；关掉则一律走旧的无签名路径，供实机 A/B。 */
    static final int DETAIL_SIGN_ON = 1;
    static final int DETAIL_SIGN_OFF = 2;
    private static volatile int detailSign = DETAIL_SIGN_ON;

    static void setDetailSign(int mode) {
        detailSign = (mode == DETAIL_SIGN_OFF) ? DETAIL_SIGN_OFF : DETAIL_SIGN_ON;
    }

    static int detailSign() { return detailSign; }

    private final OkHttpClient http;
    private final LinkedHashMap<String, JSONObject> cache = new LinkedHashMap<>(32, 0.75f, true);

    HongguoAppApi(OkHttpClient http) { this.http = http; }

    /** 独立使用场景（如 MainActivity 注入 vids）：自建客户端。 */
    HongguoAppApi() { this(new OkHttpClient()); }

    /** 取一部剧的官方系列信息；失败返回 null（调用方降级为不分组）。内存缓存避免重复请求。 */
    JSONObject fetch(String seriesId) {
        if (seriesId == null || !seriesId.matches("[0-9]{1,30}")) return null;
        synchronized (cache) {
            JSONObject hit = cache.get(seriesId);
            if (hit != null) return hit;
        }
        try {
            JSONObject result = doFetch(seriesId);
            if (result == null) return null;
            synchronized (cache) {
                cache.put(seriesId, result);
                while (cache.size() > 256) {
                    String oldest = cache.keySet().iterator().next();
                    cache.remove(oldest);
                }
            }
            return result;
        } catch (Exception ignored) { return null; }
    }

    private JSONObject doFetch(String seriesId) {
        JSONObject body = new JSONObject();
        try {
            body.put("series_id", seriesId);
        } catch (Exception ignored) { return null; }
        JSONObject json = post("/novel/player/video_detail/v1/", body);
        if (json == null) return null;
        try {
            JSONObject data = json.optJSONObject("data");
            JSONObject video = data == null ? null : data.optJSONObject("video_data");
            if (video == null) return null;
            // 解析每集 vid（vids[i] = 第 i+1 集），供 NAS 下载任务直推，绕开 NAS 端签名取流被风控
            JSONArray list = video.optJSONArray("video_list");
            JSONArray vids = new JSONArray();
            if (list != null) {
                for (int i = 0; i < list.length(); i++) {
                    JSONObject v = list.optJSONObject(i);
                    if (v != null && v.opt("vid") != null) vids.put(String.valueOf(v.opt("vid")));
                }
            }
            return new JSONObject()
                    .put("album_id", String.valueOf(video.optLong("related_album_id", 0L)))
                    .put("season_index", video.optInt("season_index", 0))
                    .put("episode_cnt", video.optInt("episode_cnt", 0))
                    .put("series_title", video.optString("series_title", ""))
                    // 网页详情 404 时要用这两项拼详情页（网页版才有封面/简介，App 接口里叫这个名字）
                    .put("series_cover", video.optString("series_cover", video.optString("cover_url", "")))
                    .put("series_intro", video.optString("series_intro", video.optString("video_desc", "")))
                    // 「更新至 0 集」这种状态就写在这，详情页拿它当待播提示
                    .put("episode_label", video.optString("episode_right_text", ""))
                    .put("vids", vids);
        } catch (Exception ignored) { return null; }
    }

    /**
     * UGC 合集：个人创作者上传的多集视频。
     *
     * 这类内容在 video_detail 里是个空壳（content_type 1003、episode_cnt 0、
     * video_list 空），照它判断就会被当成「还没上线」；实际上它的分集挂在
     * album_detail 下，album_id 就是搜索结果里给的那个 series_id。
     * 每集的 series_id_str 就是取流用的 vid（合集列表项的 video_list[0].vid 是空的，
     * 真正的 vid 只在 video_detail_data 里出现，所以这里两处都看，拿不到就用 series_id 顶上）。
     */
    JSONObject album(String albumId) {
        if (albumId == null || !albumId.matches("[0-9]{1,30}")) return null;
        JSONObject body = new JSONObject();
        try {
            body.put("album_id", albumId)
                    .put("need_video_detail_info", true)
                    .put("series_ids", new JSONArray())
                    .put("biz_param", new JSONObject().put("video_platform", 3));
        } catch (Exception ignored) { return null; }
        JSONObject json = post("/novel/player/album_detail/v1/", body);
        if (json == null) return null;
        try {
            JSONObject data = json.optJSONObject("data");
            JSONObject album = data == null ? null : data.optJSONObject("album_data");
            if (album == null) return null;
            JSONArray list = album.optJSONArray("video_detail_list");
            if (list == null || list.length() == 0) return null;
            JSONObject details = data.optJSONObject("video_detail_data");
            if (details == null) details = new JSONObject();
            /* 目录项自带的 video_list 里 vid 是空的，只有 video_detail_data 里那第一个
               子作品是真的。但实测每个子作品的 series_id_str 与它的 vid 完全一致
               （content_type 1001 的 PUGC 子作品，series 号就是播放号），其余项直接用它顶上。 */
            JSONArray vids = new JSONArray(), titles = new JSONArray();
            for (int i = 0; i < list.length(); i++) {
                JSONObject item = list.optJSONObject(i);
                String sid = seriesIdOf(item);
                JSONObject one = sid.isEmpty() ? null : details.optJSONObject(sid);
                JSONObject video = one == null ? null : one.optJSONObject("video_data");
                JSONArray wl = video == null ? null : video.optJSONArray("video_list");
                JSONObject first = wl == null ? null : wl.optJSONObject(0);
                String vid = first == null ? "" : first.optString("vid", "");
                if (vid.isEmpty()) vid = sid;
                if (vid.isEmpty()) continue;
                vids.put(vid);
                titles.put(item == null ? "" : item.optString("series_title", ""));
            }
            if (vids.length() == 0) return null;
            /* episode_entrance_text 是数组（["合集", 标题, "更新至10集"]），
               挑带「集」的那条当标签，比原样显示一个 JSON 数组好看。 */
            String label = labelWithEpisodeCount(album.optJSONArray("episode_entrance_text"));
            if (label.isEmpty()) label = labelWithEpisodeCount(album.optJSONArray("sub_title_list"));
            if (label.isEmpty()) label = "共 " + vids.length() + " 集";
            return new JSONObject()
                    .put("title", album.optString("title", ""))
                    .put("cover", album.optString("cover", ""))
                    .put("intro", album.optString("intro", ""))
                    .put("label", label)
                    .put("vids", vids)
                    .put("titles", titles);
        } catch (Exception ignored) { return null; }
    }

    /** 目录项的 series_id：接口有时给字符串、有时给数字，两个都认。 */
    private static String seriesIdOf(JSONObject item) {
        if (item == null) return "";
        String sid = item.optString("series_id_str", "");
        if (!sid.isEmpty()) return sid;
        long numeric = item.optLong("series_id", 0L);
        return numeric > 0 ? String.valueOf(numeric) : "";
    }

    /** 从 ["合集", 标题, "更新至10集"] 这种副标题数组里挑出带「集」的那条。 */
    private static String labelWithEpisodeCount(JSONArray list) {
        String picked = "";
        for (int i = 0; list != null && i < list.length(); i++) {
            String text = list.optString(i, "");
            if (text.contains("集")) picked = text;
        }
        return picked;
    }

    /** 无签名接口的固定设备参数（hongguo-dl 同款）：每次请求只变 _rticket。 */
    private static Map<String, String> deviceParams() {
        Map<String, String> params = new TreeMap<>();
        params.put("klink_egdi", "AAI29o4dI-eMiO73_SRSbZ_0By1v3fUSriNeu8-L951MoXhWT88pzj5B");
        params.put("iid", "3788260546453235"); params.put("device_id", "538083340353620");
        params.put("ac", "wifi"); params.put("channel", "oppo_8662_64"); params.put("aid", "8662");
        params.put("app_name", "novelread"); params.put("version_code", "71532");
        params.put("version_name", "7.1.5.32"); params.put("device_platform", "android");
        params.put("os", "android"); params.put("ssmix", "a"); params.put("device_type", "SM-N9860");
        params.put("device_brand", "Samsung"); params.put("language", "zh"); params.put("os_api", "28");
        params.put("os_version", "9"); params.put("manifest_version_code", "71532");
        params.put("resolution", "900*1600"); params.put("dpi", "320"); params.put("update_version_code", "71532");
        params.put("host_abi", "arm64-v8a"); params.put("dragon_device_type", "pad"); params.put("pv_player", "71532");
        params.put("compliance_status", "0"); params.put("need_personal_recommend", "1");
        params.put("player_so_load", "1"); params.put("is_android_pad_screen", "0");
        params.put("rom_version", "PQ3A.190705.10241111+release-keys");
        params.put("cdid", "b4f93387-5319-4134-aab9-2cd4e9279b8f");
        params.put("_rticket", String.valueOf(System.currentTimeMillis()));
        return params;
    }

    /**
     * 与 {@link HongguoApi#related} 完全同源的签名参数：基线设备参数 + 版本号改写，
     * 再换成同一台落盘设备。x-medusa 内部用的静态 DEVICE 也照旧，不自己另造一套，
     * 以免签名头里的设备身份和 query 对不上。
     */
    private static LinkedHashMap<String, String> signedValues() throws Exception {
        LinkedHashMap<String, String> values = new LinkedHashMap<>(HongguoV5.DEVICE);
        for (String key : VERSION_KEYS) values.put(key, "72232");
        values.put("version_name", "7.2.2.32");
        String[] who = HongguoApi.identity();
        values.put("iid", who[1]);
        values.put("device_id", who[0]);
        return values;
    }

    /** POST 一个 JSON body：v5 签名优先，三域名两轮布局都拿不到正文才自动回退旧路径。 */
    private JSONObject post(String path, JSONObject body) {
        byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
        if (detailSign == DETAIL_SIGN_ON) {
            for (int attempt = 0; attempt < 3; attempt++) {
                JSONObject signed = postSigned(path, payload);
                if (signed != null && signed.optJSONObject("data") != null
                        && signed.optJSONObject("data").optJSONObject("video_data") != null) return signed;
                if (signed != null && !path.contains("video_detail")) return signed;
                HongguoDirect.dropIdentity(); // 身份判死：换新身份重试，本地优先独立可用
            }
            /* 两轮签名全空：落盘身份可能已被上游判死（还没到 7 天过期）。
               网页详情现在只给 v1_ 预览令牌、本地分集全靠这条签名链，
               这里不换身份重试，后端一关详情就只剩「立即预约」。换新身份再试一轮。 */
            HongguoDirect.dropIdentityForRetry();
            signed = postSigned(path, payload);
            if (signed != null) return signed;
        } else {
            lastMode = "分集签名已关闭（链路检测里可开启）";
        }
        return postPlain(path, payload);
    }

    private JSONObject postSigned(String path, byte[] payload) {
        LinkedHashMap<String, String> values;
        try {
            values = signedValues();
        } catch (Exception error) {
            lastMode = "v5 签名不可用（设备身份注册失败）";
            return null;
        }
        /* 第一轮：读接口全套签名（和相关作品 / 搜索同族），三个官方域名轮询。 */
        for (String host : SIGNED_HOSTS) {
            try {
                HongguoV5.Signed signed = HongguoV5.sign(host + path, values, payload,
                        System.currentTimeMillis());
                String text = send(signed.url, signed.headers, payload);
                if (text != null) {
                    lastMode = "v5 全套签名 · " + shortHost(host);
                    return new JSONObject(text);
                }
            } catch (Exception ignored) {
                // 换下一个域名
            }
        }
        /* 第二轮：/novel/player/ 这一族接口也可能只认「模拟器布局」三头，补齐
           播放签名再试一遍。这是用户实机验证过能出 1080p 的那套头部组合。 */
        for (String host : SIGNED_HOSTS) {
            try {
                HongguoV5.Signed signed = HongguoV5.signPlayback(host + path, values, payload,
                        System.currentTimeMillis());
                LinkedHashMap<String, String> headers = new LinkedHashMap<>(signed.headers);
                headers.put("User-Agent", HongguoV5.APP_UA);
                headers.put("Accept", "application/json");
                headers.put("Content-Type", "application/json; charset=UTF-8");
                headers.put("x-ss-stub", HongguoV5.hexText(HongguoV5.md5(payload)).toUpperCase());
                headers.put("sdk-version", "2");
                headers.put("x-xs-from-web", "0");
                String text = send(signed.url, headers, payload);
                if (text != null) {
                    lastMode = "v5 模拟器布局签名 · " + shortHost(host);
                    return new JSONObject(text);
                }
            } catch (Exception ignored) {
                // 换下一个域名
            }
        }
        lastMode = "v5 签名三域名均无正文 → 已回退无签名";
        return null;
    }

    /** 发一次带签名的 POST；非 2xx / 空正文返回 null（风控就是 200 + 0 字节）。 */
    private String send(String url, Map<String, String> headers, byte[] payload) throws Exception {
        Request.Builder rb = new Request.Builder().url(url)
                .post(RequestBody.create(JSON, payload));
        for (Map.Entry<String, String> header : headers.entrySet()) {
            rb.header(header.getKey(), header.getValue());
        }
        // 不要手动设 Accept-Encoding: gzip，okhttp 只有在未显式设置时才会自动解压。
        try (Response response = http.newCall(rb.build()).execute()) {
            if (!response.isSuccessful() || response.body() == null) return null;
            String text = response.body().string();
            return text.isEmpty() ? null : text;
        }
    }

    /** 旧路径（无签名 + 固定设备参数），作为最后兜底保留：签名版不比它差。 */
    private JSONObject postPlain(String path, byte[] payload) {
        try {
            Request.Builder rb = new Request.Builder()
                    .url(BASE + path + "?" + goEncode(deviceParams()))
                    .post(RequestBody.create(JSON, payload))
                    .header("User-Agent", UA)
                    .header("Accept", "application/json");
            try (Response response = http.newCall(rb.build()).execute()) {
                if (!response.isSuccessful() || response.body() == null) return null;
                String text = response.body().string();
                if (text.isEmpty()) return null;
                if (lastMode.startsWith("v5 签名三域名") || "未请求".equals(lastMode)) {
                    lastMode = "无签名（旧路径）";
                }
                return new JSONObject(text);
            }
        } catch (Exception ignored) {
            return null;
        }
    }

    private static String shortHost(String host) {
        int at = host.indexOf("sinfonline");
        return at < 0 ? host : host.substring(at + "sinfonline".length()).replace(".fqnovel.com", "");
    }

    /**
     * 链路检测专用：用给定 id 打一次「分集列表」签名请求，只报告有没有拿到正文。
     * 站方风控的表现一律是 200 + 0 字节，所以「有正文」就等于「这层签名被放行」。
     */
    static JSONObject probe(String seriesId) {
        long started = System.currentTimeMillis();
        JSONObject body = new JSONObject();
        try {
            body.put("series_id", String.valueOf(seriesId));
        } catch (Exception ignored) {
            return probeRow(false, 0, "构造请求失败");
        }
        byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
        LinkedHashMap<String, String> values;
        try {
            values = signedValues();
        } catch (Exception error) {
            return probeRow(false, System.currentTimeMillis() - started,
                    "设备身份注册失败：" + error.getMessage());
        }
        for (String host : SIGNED_HOSTS) {
            try {
                HongguoV5.Signed signed = HongguoV5.sign(host + "/novel/player/video_detail/v1/",
                        values, payload, System.currentTimeMillis());
                String text = new HongguoAppApi().send(signed.url, signed.headers, payload);
                if (text != null) {
                    return probeRow(true, System.currentTimeMillis() - started,
                            "v5 签名已放行 · " + shortHost(host) + " · 正文 " + text.length() + "B");
                }
            } catch (Exception ignored) {
                // 换下一个域名
            }
        }
        return probeRow(false, System.currentTimeMillis() - started,
                "三域名均 200/0B（本地出口或设备态仍被风控）");
    }

    private static JSONObject probeRow(boolean ok, long ms, String detail) {
        JSONObject row = new JSONObject();
        try {
            row.put("ok", ok).put("ms", ms).put("detail", detail);
        } catch (Exception ignored) {
            // 常量 key
        }
        return row;
    }

    /** Go url.Values.Encode()：TreeMap 按键排序 + QueryEscape（空格→+、~ 保留、其余 %XX 大写）。 */
    private static String goEncode(Map<String, String> params) {
        StringBuilder sb = new StringBuilder();
        for (Map.Entry<String, String> e : params.entrySet()) {
            if (sb.length() > 0) sb.append('&');
            sb.append(goEscape(e.getKey())).append('=').append(goEscape(e.getValue()));
        }
        return sb.toString();
    }

    private static String goEscape(String s) {
        StringBuilder out = new StringBuilder();
        byte[] bytes = s.getBytes(StandardCharsets.UTF_8);
        for (byte b : bytes) {
            int c = b & 0xff;
            if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
                    || c == '-' || c == '_' || c == '.' || c == '~') out.append((char) c);
            else if (c == ' ') out.append('+');
            else out.append('%').append(String.format(Locale.ROOT, "%02X", c));
        }
        return out.toString();
    }
}
