package com.veyra.gybeyond;

import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * 剧集演员表 / 参演作品：红果 App 官方接口，V5 全套签名直连（本地优先，不依赖后端）。
 *
 * 反编译 com.phoenix.read 7.3.9.32 + 真机实测（2026-12-12）：
 *   真人剧 content_type=1    → POST /novel/player/video_detail/v1/ 的 video_data.celebrities[]
 *   漫剧   content_type=1004 → GET  /reading/user/celebrity/list/v1/?series_id&list_type=3
 *                              的 main_creator_user_list（主演/配角/出品方分组）
 *   作品：漫剧用 GET /novel/commentapi/user/profile/{uid}/v1/ 的 data_list[].video
 *         真人剧用 GET /reading/user/celebrity/works/v1/?encrypted_celebrity_ids=
 *
 * 归一化输出契约（与 Web 后端 cast.js 完全一致）：
 *   { contentType, actors:[{name,duty,role,avatar,uid,encId,intro}] }
 *   { works:[{title,cover,seriesId,copyright,subTitle,playCnt}] }
 * 排序：出品方 → 主演 → 配角。失败返回空结构，调用方静默降级。
 */
final class HongguoCaster {
    private static final MediaType JSON = MediaType.parse("application/json; charset=utf-8");
    private static final String[] HOSTS = {
            "https://api5-normal-sinfonlinea.fqnovel.com",
            "https://api5-normal-sinfonlinec.fqnovel.com",
            "https://api5-normal-sinfonlineb.fqnovel.com",
    };
    private static final String[] VERSION_KEYS = {
            "version_code", "manifest_version_code", "update_version_code", "pv_player"};
    // 实测 celebrity 接口匹配的档位（cast_pipeline_v3.js 同款）
    private static final String VER = "73532";
    private static final String VER_NAME = "7.3.5.32";
    private static final String UA = "com.phoenix.read/73532 (Linux; U; Android 16; zh_CN; "
            + "25053RT47C; Build/BP2A.250605.031.A3)";

    private final OkHttpClient http;

    HongguoCaster(OkHttpClient http) { this.http = http; }
    HongguoCaster() { this(new OkHttpClient()); }

    private LinkedHashMap<String, String> values(Map<String, String> extra) {
        LinkedHashMap<String, String> v = new LinkedHashMap<>(HongguoV5.DEVICE);
        for (String k : VERSION_KEYS) v.put(k, VER);
        v.put("version_name", VER_NAME);
        /* 演员表固定用 HongguoV5.DEVICE 里的身份，不覆盖成落盘设备号。
           实测：用落盘 identity() 请求 video_detail 拿不到 celebrities，
           真人剧会掉进漫剧兜底，把「沈南乔/陆寒舟」这类角色名错显示成「主演/配角」。
           后端 cast.js 同样用固定 DEVICE，真机实测能正确拿到 role。 */
        if (extra != null) v.putAll(extra);
        return v;
    }

    /** 发一个签名请求；GET body=null，POST 传字节。空正文/非 2xx 返回 null。 */
    private String request(String path, Map<String, String> extra, byte[] body) {
        for (String host : HOSTS) {
            try {
                LinkedHashMap<String, String> v = values(extra);
                long now = System.currentTimeMillis();
                HongguoV5.Signed signed = HongguoV5.sign(host + path, v, body, now);
                Request.Builder rb = new Request.Builder().url(signed.url);
                for (Map.Entry<String, String> h : signed.headers.entrySet()) rb.header(h.getKey(), h.getValue());
                rb.header("User-Agent", UA).header("Accept", "application/json");
                rb.header("x-ss-dp", "8662").header("lc", "101");
                if (body != null) {
                    rb.post(RequestBody.create(body, JSON)).header("Content-Type", "application/json");
                }
                try (Response res = http.newCall(rb.build()).execute()) {
                    if (!res.isSuccessful() || res.body() == null) continue;
                    String text = res.body().string();
                    if (text.startsWith("{")) return text;
                }
            } catch (Exception ignored) { /* 换域名 */ }
        }
        return null;
    }

    private JSONObject getJson(String path, Map<String, String> extra) {
        String text = request(path, extra, null);
        if (text == null) return null;
        try { return new JSONObject(text); } catch (Exception e) { return null; }
    }

    private static String uidFromSchema(String schema) {
        try { return new java.net.URL(schema).getQuery().contains("uid=")
                ? schema.substring(schema.indexOf("uid=") + 4).split("&")[0] : ""; }
        catch (Exception e) { return ""; }
    }

    private static int dutyOrder(String duty) {
        if ("出品方".equals(duty)) return 0;
        if ("主演".equals(duty)) return 1;
        if ("配角".equals(duty)) return 2;
        return 9;
    }

    /** 取一部剧的演员表。 */
    JSONObject cast(String seriesId) throws org.json.JSONException {
        JSONObject out = new JSONObject();
        JSONArray actors = new JSONArray();
        out.put("contentType", 0).put("actors", actors);
        if (seriesId == null || !seriesId.matches("[0-9]{1,30}")) return out;

        // [1] video_detail：真人剧 celebrities；漫剧为空但能拿到 content_type
        String bodyText = new JSONObject().put("series_id", seriesId).toString();
        String vdText = request("/novel/player/video_detail/v1/", null,
                bodyText.getBytes(StandardCharsets.UTF_8));
        JSONObject vd = null;
        if (vdText != null) {
            try { vd = new JSONObject(vdText); } catch (Exception ignored) { }
        }
        JSONObject vdata = vd == null ? null : vd.optJSONObject("data");
        vdata = vdata == null ? null : vdata.optJSONObject("video_data");
        int contentType = vdata == null ? 0 : vdata.optInt("content_type", 0);
        out.put("contentType", contentType);

        JSONArray celebs = vdata == null ? null : vdata.optJSONArray("celebrities");
        if (celebs != null && celebs.length() > 0) {
            for (int i = 0; i < celebs.length(); i++) {
                JSONObject c = celebs.optJSONObject(i);
                if (c == null) continue;
                String name = optStr(c, "nickname", optStr(c, "name", ""));
                if (name.isEmpty()) continue;
                String role = optStr(c, "sub_title", optStr(c, "role_name", "")).replaceFirst("^饰\\s*", "");
                JSONObject a = new JSONObject();
                a.put("name", name).put("duty", "").put("role", role)
                        .put("avatar", https(optStr(c, "avatar", "")))
                        .put("uid", uidFromSchema(optStr(c, "schema", "")))
                        .put("encId", optStr(c, "encrypted_celebrity_id", ""))
                        .put("intro", optStr(c, "intro", ""));
                actors.put(a);
            }
        }

        /* [2] celebrity/list?list_type=3
           漫剧：video_detail 无 celebrities，这里取全部分组作为演员表；
           真人剧：video_detail 已给演员+角色，但不含出品方，这里只补「出品方」一组，
                  其余分组不要（否则和 role 演员重复、还会冒出编剧/导演）。
           实测真人剧该接口也返回出品方，演员名与 video_detail 一致。 */
        if (actors.length() == 0 || contentType == 1) {
            LinkedHashMap<String, String> ex = new LinkedHashMap<>();
            ex.put("series_id", seriesId);
            ex.put("list_type", "3");
            ex.put("offset", "0");
            ex.put("count", "50");
            JSONObject j = getJson("/reading/user/celebrity/list/v1/", ex);
            JSONObject data = j == null ? null : j.optJSONObject("data");
            JSONArray groups = data == null ? null : data.optJSONArray("main_creator_user_list");
            boolean producerOnly = actors.length() > 0;   // 真人剧已有演员 → 只补出品方
            java.util.Set<String> seen = new java.util.HashSet<>();
            for (int i = 0; i < actors.length(); i++) {
                JSONObject a = actors.optJSONObject(i);
                if (a != null) seen.add(optStr(a, "name", ""));
            }
            if (groups != null) {
                for (int g = 0; g < groups.length(); g++) {
                    JSONObject grp = groups.optJSONObject(g);
                    if (grp == null) continue;
                    String duty = optStr(grp, "group_type", "");
                    if (producerOnly && !"出品方".equals(duty)) continue;
                    JSONArray us = grp.optJSONArray("ugc_user_infos");
                    if (us == null) continue;
                    for (int u = 0; u < us.length(); u++) {
                        JSONObject ui = us.optJSONObject(u);
                        if (ui == null) continue;
                        JSONObject b = ui.optJSONObject("base_info");
                        b = b == null ? new JSONObject() : b;
                        String name = optStr(b, "user_name", "");
                        if (name.isEmpty() || seen.contains(name)) continue;
                        seen.add(name);
                        JSONObject a = new JSONObject();
                        a.put("name", name).put("duty", duty).put("role", "")
                                .put("avatar", https(optStr(b, "user_avatar", "")))
                                .put("uid", optStr(ui, "user_id", optStr(b, "user_id", "")))
                                .put("encId", "")
                                .put("intro", optStr(b, "description", ""));
                        actors.put(a);
                    }
                }
            }
        }

        // 排序：出品方 → 主演 → 配角（稳定排序，先收集再重建）
        java.util.List<JSONObject> sorted = new java.util.ArrayList<>();
        for (int i = 0; i < actors.length(); i++) sorted.add(actors.optJSONObject(i));
        sorted.sort((x, y) -> Integer.compare(
                dutyOrder(x == null ? "" : optStr(x, "duty", "")),
                dutyOrder(y == null ? "" : optStr(y, "duty", ""))));
        JSONArray ordered = new JSONArray();
        for (JSONObject a : sorted) if (a != null) ordered.put(a);
        out.put("actors", ordered);
        return out;
    }

    /** 点头像后取参演作品。 */
    JSONArray castWorks(String uid, String encId) throws org.json.JSONException {
        JSONArray out = new JSONArray();
        // 漫剧角色（uid）
        if (uid != null && uid.matches("[0-9]{1,30}")) {
            LinkedHashMap<String, String> ex = new LinkedHashMap<>();
            ex.put("aid", "8662");
            JSONObject j = getJson("/novel/commentapi/user/profile/" + uid + "/v1/", ex);
            JSONObject data = j == null ? null : j.optJSONObject("data");
            JSONArray dl = data == null ? null : data.optJSONArray("data_list");
            if (dl != null) {
                for (int i = 0; i < dl.length(); i++) {
                    JSONObject row = dl.optJSONObject(i);
                    JSONObject v = row == null ? null : row.optJSONObject("video");
                    if (v == null) continue;
                    JSONObject c = v.optJSONObject("common");
                    c = c == null ? new JSONObject() : c;
                    String title = optStr(c, "title", "");
                    String sid = optStr(v, "video_id", "");
                    if (title.isEmpty() || !sid.matches("[0-9]{1,30}")) continue;
                    JSONObject ex2 = v.optJSONObject("expand");
                    StringBuilder sub = new StringBuilder();
                    if (ex2 != null) {
                        JSONArray st = ex2.optJSONArray("sub_title_list");
                        if (st != null) for (int k = 0; k < st.length(); k++) {
                            JSONObject s = st.optJSONObject(k);
                            String t = s == null ? "" : optStr(s, "text", "");
                            if (!t.isEmpty()) { if (sub.length() > 0) sub.append("·"); sub.append(t); }
                        }
                    }
                    JSONObject stat = v.optJSONObject("stat");
                    JSONObject w = new JSONObject();
                    /* 作品封面是 p*-reading-sign 的带签名 HEIC，浏览器/原生 cover 桥都解不出；
                       与服务端 cast.js 同款换成 byteimg 的 JPEG 模板，作品弹窗封面才加载得出来。 */
                    w.put("title", title).put("cover", HongguoApi.normalizeCover(https(optStr(c, "cover", ""))))
                            .put("seriesId", sid).put("copyright", "")
                            .put("subTitle", sub.toString())
                            .put("playCnt", stat == null ? 0 : stat.optLong("play_cnt", 0));
                    out.put(w);
                }
            }
            if (out.length() > 0) return out;
        }
        // 真人剧演员（encrypted_celebrity_id）
        if (encId != null && !encId.isEmpty()) {
            LinkedHashMap<String, String> ex = new LinkedHashMap<>();
            ex.put("encrypted_celebrity_ids", encId);
            ex.put("offset", "0");
            ex.put("count", "20");
            ex.put("req_scene", "0");
            JSONObject j = getJson("/reading/user/celebrity/works/v1/", ex);
            JSONObject data = j == null ? null : j.optJSONObject("data");
            JSONObject works = data == null ? null : data.optJSONObject("works");
            if (works != null) {
                java.util.Iterator<String> keys = works.keys();
                while (keys.hasNext()) {
                    JSONObject wl = works.optJSONObject(keys.next());
                    JSONArray list = wl == null ? null : wl.optJSONArray("video_list");
                    if (list == null) continue;
                    for (int i = 0; i < list.length(); i++) {
                        JSONObject v = list.optJSONObject(i);
                        if (v == null) continue;
                        String title = optStr(v, "title", "");
                        if (title.isEmpty()) continue;
                        JSONObject w = new JSONObject();
                        /* 同上：真人剧作品封面也要 HEIC→JPEG，否则作品弹窗里是一片灰块。 */
                        w.put("title", title).put("cover", HongguoApi.normalizeCover(https(optStr(v, "cover", ""))))
                                .put("seriesId", optStr(v, "series_id", ""))
                                .put("copyright", optStr(v, "copyright", ""))
                                .put("subTitle", optStr(v, "sub_title", ""))
                                .put("playCnt", v.optLong("play_cnt", 0));
                        out.put(w);
                    }
                }
            }
        }
        return out;
    }

    private static String optStr(JSONObject o, String key, String def) {
        if (o == null) return def;
        String v = o.optString(key, def);
        return v == null || v.equals("null") ? def : v;
    }

    private static String https(String url) {
        return url == null ? "" : url.replaceFirst("^http:", "https:");
    }
}
