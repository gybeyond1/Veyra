package com.veyra.gybeyond.localsrc;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/**
 * 禁果短剧（桌面 private/jinguoduanju.ts 的端侧版）。
 *
 * 以前这个源只有后端实现，CATALOG 里没有它：后端一关，列表/详情/播放全断。
 * 现在与桌面同协议本机解析：设备号换免登录 token，目录全量返回本地分页。
 */
public final class Jinguo implements LocalSource {

    private static final String[] BASES = {
            "https://jinguoduanju.app/api/v1",
            "https://jgdj.app/api/v1",
            "https://play.jinguoduanju.app/api/v1"};
    private static final String UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) "
            + "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
    private static final int PAGE_SIZE = 20;

    private volatile String base = "";
    private volatile String site = "";
    private volatile String token = "";
    private final String device = UUID.randomUUID().toString();
    private volatile JSONArray catalog;
    private volatile long catalogAt;
    private volatile JSONArray categoriesCache;
    private volatile long categoriesAt;
    private volatile String detailId = "";
    private volatile String detailTitle = "";
    private volatile String detailCover = "";
    private volatile JSONArray detailEpisodes;

    @Override public String id() { return "jinguoduanju"; }
    @Override public String name() { return "禁果短剧"; }

    private Map<String, String> headers() {
        Map<String, String> map = Net.headers(
                "Accept", "application/json, text/plain, */*",
                "Accept-Language", "zh-CN,zh;q=0.9",
                "User-Agent", UA,
                "Referer", site + "/",
                "Origin", site);
        if (!token.isEmpty()) map.put("Authorization", "Bearer " + token);
        return map;
    }

    private void login(String apiBase) throws Exception {
        String origin = originOf(apiBase);
        String body = new JSONObject()
                .put("deviceId", "h5:" + device)
                .put("channelCode", "")
                .put("attributionToken", "")
                .toString();
        Net.Res res = Net.postJson(apiBase + "/auth/device", Net.headers(
                "Content-Type", "application/json",
                "Accept", "application/json",
                "User-Agent", UA,
                "Origin", origin,
                "Referer", origin + "/"), body, 20000, 4L << 20);
        if (res.status < 200 || res.status >= 300) {
            throw new IllegalStateException("授权失败 " + res.status);
        }
        JSONObject payload = new JSONObject(res.text());
        JSONObject data = payload.optJSONObject("data");
        String value = data == null ? "" : data.optString("token", data.optString("accessToken", ""));
        if (value.isEmpty()) value = payload.optString("token", "");
        if (value.isEmpty() || value.length() > 8192 || !value.matches("[\\x21-\\x7e]+")) {
            throw new IllegalStateException("站点没有下发有效授权");
        }
        token = value;
        site = origin;
    }

    private Object api(String path) throws Exception {
        return api(path, false);
    }

    private Object api(String path, boolean retried) throws Exception {
        List<String> bases = new ArrayList<>();
        if (!base.isEmpty()) bases.add(base);
        for (String item : BASES) if (!item.equals(base)) bases.add(item);
        Exception last = null;
        for (String apiBase : bases) {
            try {
                if (token.isEmpty()) login(apiBase);
                else if (site.isEmpty()) site = originOf(apiBase);
                Net.Res res = Net.get(apiBase + path, headers(), 20000, 8L << 20);
                if (res.status == 401 && !retried) {
                    token = "";
                    return api(path, true);
                }
                if (res.status < 200 || res.status >= 300) {
                    throw new IllegalStateException("源站返回 " + res.status);
                }
                String text = res.text().trim();
                Object payload = text.startsWith("[") ? new JSONArray(text) : new JSONObject(text);
                base = apiBase;
                site = originOf(apiBase);
                return payload;
            } catch (Exception error) {
                last = error;
            }
        }
        throw new IllegalStateException("禁果短剧线路暂不可用（"
                + (last == null ? "全部线路无响应" : last.getMessage()) + "）");
    }

    private static Object unwrap(Object payload) {
        if (payload instanceof JSONObject) {
            JSONObject obj = (JSONObject) payload;
            if (obj.has("data") && !obj.isNull("data")) return obj.opt("data");
        }
        return payload;
    }

    private JSONArray rowsOf(Object data) throws Exception {
        if (data instanceof JSONArray) return (JSONArray) data;
        if (data instanceof JSONObject) {
            JSONObject obj = (JSONObject) data;
            for (String key : new String[]{"dramas", "list", "items", "records"}) {
                JSONArray rows = obj.optJSONArray(key);
                if (rows != null) return rows;
            }
        }
        throw new IllegalStateException("目录格式已变化");
    }

    private JSONArray catalog() throws Exception {
        long now = System.currentTimeMillis();
        if (catalog != null && now - catalogAt < 10L * 60 * 1000) return catalog;
        JSONArray rows = rowsOf(unwrap(api("/dramas?sort=latest&displayArea=HOME_FEED")));
        catalog = rows;
        catalogAt = now;
        return rows;
    }

    private String cover(String value) {
        String raw = value == null ? "" : value.trim();
        if (raw.isEmpty()) return "";
        if (raw.matches("(?i)^https?://.*")) return raw;
        return site + (raw.startsWith("/") ? "" : "/") + raw;
    }

    private JSONObject card(JSONObject row) throws Exception {
        JSONArray tags = new JSONArray();
        JSONArray rawTags = row.optJSONArray("tags");
        for (int i = 0; rawTags != null && i < rawTags.length() && tags.length() < 5; i++) {
            Object entry = rawTags.opt(i);
            String name = entry instanceof JSONObject
                    ? ((JSONObject) entry).optString("name", "") : String.valueOf(entry);
            if (!name.trim().isEmpty()) tags.put(name.trim());
        }
        double heat = row.optDouble("heat", 0);
        if (heat >= 10000 && tags.length() < 5) {
            tags.put(String.format(java.util.Locale.ROOT, "%.1f万热度", heat / 10000));
        }
        int episodes = row.optInt("episodeCount", 0);
        boolean finished = "COMPLETE".equalsIgnoreCase(row.optString("filmType", ""))
                || row.optBoolean("completed", false);
        return new JSONObject()
                .put("id", row.optString("id", ""))
                .put("title", cut(row.optString("title", ""), 200))
                .put("cover", cover(row.optString("coverUrl", "")))
                .put("description", cut(row.optString("description", row.optString("subtitle", "")), 4000))
                .put("score", "")
                .put("episodeLabel", episodes > 0 ? "共 " + episodes + " 集" : "")
                .put("category", "短剧")
                .put("tags", tags)
                .put("status", finished ? "finished" : "");
    }

    private JSONObject slice(JSONArray rows, int page) throws Exception {
        int start = Math.max(0, page - 1) * PAGE_SIZE;
        JSONArray items = new JSONArray();
        for (int i = start; i < Math.min(rows.length(), start + PAGE_SIZE); i++) {
            JSONObject row = rows.optJSONObject(i);
            if (row == null) continue;
            JSONObject item = card(row);
            if (!item.optString("id").isEmpty() && !item.optString("title").isEmpty()) items.put(item);
        }
        Object next = start + PAGE_SIZE < rows.length() ? page + 1 : JSONObject.NULL;
        return new JSONObject().put("items", items).put("nextPage", next);
    }

    private JSONObject list(Map<String, String> query, int page) throws Exception {
        StringBuilder path = new StringBuilder("/dramas?sort=latest");
        for (Map.Entry<String, String> entry : query.entrySet()) {
            if (entry.getValue() == null || entry.getValue().isEmpty()) continue;
            if ("sort".equals(entry.getKey())) {
                path = new StringBuilder("/dramas?sort=").append(enc(entry.getValue()));
                continue;
            }
            path.append("&").append(entry.getKey()).append("=").append(enc(entry.getValue()));
        }
        JSONArray rows = rowsOf(unwrap(api(path.toString())));
        JSONArray filtered = new JSONArray();
        for (int i = 0; i < rows.length(); i++) {
            JSONObject row = rows.optJSONObject(i);
            if (row != null && !row.optString("id").isEmpty() && !row.optString("title").isEmpty()) {
                filtered.put(row);
            }
        }
        return slice(filtered, page);
    }

    @Override public JSONObject home() throws Exception {
        JSONObject all = list(Collections.singletonMap("displayArea", "HOME_FEED"), 1);
        JSONArray rows = catalog();
        List<JSONObject> sorted = new ArrayList<>();
        for (int i = 0; i < rows.length(); i++) {
            JSONObject row = rows.optJSONObject(i);
            if (row != null) sorted.add(row);
        }
        sorted.sort(Comparator.comparingDouble((JSONObject row) -> row.optDouble("heat", 0)).reversed());
        JSONArray hot = new JSONArray();
        for (int i = 0; i < Math.min(20, sorted.size()); i++) {
            JSONObject item = card(sorted.get(i));
            if (!item.optString("id").isEmpty() && !item.optString("title").isEmpty()) hot.put(item);
        }
        JSONArray items = all.optJSONArray("items");
        return new JSONObject()
                .put("featured", sliceItems(hot, 5, true))
                .put("items", items)
                .put("homepageRecommend", sliceItems(hot, 6, false))
                .put("homepageNewest", sliceItems(items, 6, false))
                .put("recommend", new JSONObject().put("items", hot).put("nextPage", JSONObject.NULL))
                .put("newest", new JSONObject().put("items", items).put("nextPage", all.opt("nextPage")));
    }

    private static JSONArray sliceItems(JSONArray rows, int count, boolean fillDescription) {
        JSONArray out = new JSONArray();
        for (int i = 0; rows != null && i < Math.min(rows.length(), count); i++) {
            JSONObject row = rows.optJSONObject(i);
            if (row == null) continue;
            if (fillDescription && row.optString("description").isEmpty()) {
                try { row.put("description", row.optString("title")); } catch (Exception ignored) { }
            }
            out.put(row);
        }
        return out;
    }

    @Override public JSONArray categories() throws Exception {
        long now = System.currentTimeMillis();
        if (categoriesCache != null && now - categoriesAt < 6L * 3600 * 1000) return categoriesCache;
        JSONArray items = new JSONArray();
        items.put(new JSONObject().put("id", "").put("name", "全部"));
        items.put(new JSONObject().put("id", "latest").put("name", "最新"));
        items.put(new JSONObject().put("id", "heat").put("name", "最热"));
        Set<String> seen = new LinkedHashSet<>();
        seen.add(""); seen.add("latest"); seen.add("new"); seen.add("heat");
        try {
            Object nav = unwrap(api("/top-navigation"));
            if (nav instanceof JSONArray) {
                JSONArray rows = (JSONArray) nav;
                for (int i = 0; i < rows.length(); i++) {
                    JSONObject row = rows.optJSONObject(i);
                    if (row == null || row.optBoolean("active", true) == false
                            || row.optBoolean("valid", true) == false) continue;
                    if ("SYSTEM".equalsIgnoreCase(row.optString("targetType", ""))) continue;
                    pushCategory(items, seen, "nav:" + row.optString("id", ""), row.optString("frontendName", ""));
                }
            }
        } catch (Exception ignored) { /* 分类拿不到不影响首页 */ }
        try {
            Object filter = unwrap(api("/filter-config"));
            if (filter instanceof JSONArray) {
                JSONArray groups = (JSONArray) filter;
                for (int i = 0; i < groups.length() && items.length() < 40; i++) {
                    JSONObject group = groups.optJSONObject(i);
                    if (group == null || group.optBoolean("active", true) == false
                            || group.optBoolean("frontendVisible", true) == false) continue;
                    JSONArray tags = group.optJSONArray("tags");
                    for (int j = 0; tags != null && j < tags.length() && items.length() < 40; j++) {
                        JSONObject tag = tags.optJSONObject(j);
                        if (tag == null || tag.optBoolean("active", true) == false
                                || tag.optBoolean("frontendVisible", true) == false) continue;
                        pushCategory(items, seen, "tag:" + tag.optString("id", ""), tag.optString("name", ""));
                    }
                }
            }
        } catch (Exception ignored) { /* 标签拿不到就只用导航分类 */ }
        categoriesCache = items;
        categoriesAt = now;
        return items;
    }

    private static void pushCategory(JSONArray items, Set<String> seen, String id, String name) throws Exception {
        String label = cut(name, 24);
        if (id.isEmpty() || id.endsWith(":") || label.isEmpty() || seen.contains(id)) return;
        seen.add(id);
        items.put(new JSONObject().put("id", id).put("name", label));
    }

    @Override public JSONObject category(String slug, int page) throws Exception {
        String value = slug == null ? "" : slug.trim();
        Map<String, String> query = new java.util.LinkedHashMap<>();
        if (value.isEmpty()) query.put("displayArea", "HOME_FEED");
        else if ("latest".equals(value) || "new".equals(value)) query.put("sort", "latest");
        else if ("heat".equals(value)) query.put("sort", "heat");
        else if (value.startsWith("nav:")) query.put("navigationId", value.substring(4));
        else if (value.startsWith("tag:")) query.put("tags", value.substring(4));
        return list(query, page);
    }

    @Override public JSONObject search(String keyword, int page) throws Exception {
        return list(Collections.singletonMap("q", keyword == null ? "" : keyword.trim()), page);
    }

    @Override public JSONObject detail(String id) throws Exception {
        String key = id == null ? "" : id.trim();
        if (!key.matches("^\\d+$")) throw new IllegalArgumentException("无效剧集");
        Object data = unwrap(api("/dramas/" + enc(key)));
        if (!(data instanceof JSONObject)) throw new IllegalStateException("源站没有返回这部剧");
        JSONObject obj = (JSONObject) data;
        JSONObject row = obj.optJSONObject("drama");
        if (row == null) row = obj;
        JSONObject info = card(row);
        if (info.optString("id").isEmpty()) throw new IllegalStateException("源站没有返回这部剧");
        if (info.optString("description").isEmpty() && !obj.optString("description").isEmpty()) {
            info.put("description", cut(obj.optString("description"), 4000));
        }
        List<JSONObject> episodes = new ArrayList<>();
        JSONArray rows = obj.optJSONArray("episodes");
        for (int i = 0; rows != null && i < rows.length(); i++) {
            JSONObject item = rows.optJSONObject(i);
            if (item == null) continue;
            int number = item.optInt("number", 0);
            String episodeId = item.optString("id", "");
            if (number <= 0 || episodeId.isEmpty()) continue;
            episodes.add(new JSONObject()
                    .put("number", number)
                    .put("episodeId", episodeId)
                    .put("title", item.optString("title", "第 " + number + " 集")));
        }
        episodes.sort(Comparator.comparingInt(item -> item.optInt("number")));
        if (episodes.isEmpty()) throw new IllegalStateException("这一部没有可播放的分集");
        JSONArray listed = new JSONArray();
        for (JSONObject item : episodes) {
            listed.put(new JSONObject()
                    .put("number", item.optInt("number"))
                    .put("url", site + "/episode/" + item.optString("episodeId")));
        }
        detailId = key;
        detailTitle = info.optString("title");
        detailCover = info.optString("cover");
        detailEpisodes = new JSONArray(episodes);
        return new JSONObject()
                .put("id", key)
                .put("title", info.optString("title"))
                .put("cover", info.optString("cover"))
                .put("description", info.optString("description"))
                .put("score", info.optString("score"))
                .put("tags", info.optJSONArray("tags"))
                .put("episodeLabel", "共 " + episodes.size() + " 集")
                .put("episodes", listed);
    }

    @Override public JSONObject episode(String id, int number) throws Exception {
        String key = id == null ? "" : id.trim();
        if (!key.equals(detailId) || detailEpisodes == null) detail(key);
        String episodeId = "";
        for (int i = 0; i < detailEpisodes.length(); i++) {
            JSONObject item = detailEpisodes.optJSONObject(i);
            if (item != null && item.optInt("number") == number) episodeId = item.optString("episodeId");
        }
        if (episodeId.isEmpty()) throw new IllegalStateException("这一集不存在");
        Object data = unwrap(api("/episodes/" + enc(episodeId) + "/play"));
        if (!(data instanceof JSONObject)) throw new IllegalStateException("源站没有给出播放地址");
        JSONObject obj = (JSONObject) data;
        JSONObject allowance = obj.optJSONObject("allowance");
        if (allowance != null && !allowance.optBoolean("allowed", true)) {
            throw new IllegalStateException("这一集暂时无法观看");
        }
        String url = obj.optString("videoUrl", "");
        if (!url.matches("(?i)^https?://.*")) throw new IllegalStateException("源站没有给出播放地址");
        return new JSONObject()
                .put("url", url)
                .put("referer", site + "/")
                .put("title", detailTitle)
                .put("cover", detailCover);
    }

    private static String originOf(String apiBase) {
        try {
            java.net.URI uri = java.net.URI.create(apiBase);
            return uri.getScheme() + "://" + uri.getHost();
        } catch (Exception error) {
            return "";
        }
    }

    private static String cut(String value, int max) {
        String text = value == null ? "" : value.trim();
        return text.length() <= max ? text : text.substring(0, max);
    }

    private static String enc(String value) {
        try {
            return java.net.URLEncoder.encode(value == null ? "" : value, "UTF-8").replace("+", "%20");
        } catch (Exception error) {
            return value;
        }
    }
}
