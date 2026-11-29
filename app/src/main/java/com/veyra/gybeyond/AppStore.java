package com.veyra.gybeyond;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

final class AppStore {
    private static final int HISTORY_LIMIT = 50;
    private static final int CONTENT_CACHE_LIMIT = 80;
    /*
     * 片单里的 id 不是「只有数字」这一种。
     *
     * 以前这里写的是 \d+，因为只有红果是纯数字 id；接了私密源之后：
     * 剧果是 slug-数字（xingchen-128）、禁果/黄果旧版是十六进制/短哈希、帝果是另一套数字。
     * 于是「收藏」直接抛「无效剧集」，「观看历史」被静默丢掉 —— 看起来就是私密模式
     * 片单整个不工作。这里只挡真正没法用的值（空、超长、带分隔符）。
     */
    private static final Pattern ID = Pattern.compile("[A-Za-z0-9_.:\\-]{1,160}");
    /** 源前缀与 id 的分隔符：JSON 的键里不会出现，用来做「这条记录属于哪个源」。 */
    private static final char SITE_SEP = '|';

    private final SharedPreferences preferences;
    final String source;
    private final Context context;

    AppStore(Context context) {
        this(context, ContentMode.get(context).active());
    }
    AppStore(Context context, String source) {
        this.source = source;
        this.context = context.getApplicationContext();
        preferences = context.getSharedPreferences(ContentMode.PRIVATE.equals(source) ? "huangguo-data" : "dual-data-hongguo", Context.MODE_PRIVATE);
    }

    /**
     * 当前私密源 id（公开模式为空）。
     *
     * 片单本来就按模式分开存（huangguo-data / dual-data-hongguo），但私密模式里五个源
     * 共用同一个存储 —— 不记 site 的话，禁果的观看记录会出现在帝果的「我的」里。
     * 每次写入都现取（切源后 store 不一定会重建，缓存下来就会记到上一个源头上）。
     */
    private String site() {
        return ContentMode.PRIVATE.equals(source) ? PrivateSite.get(context) : "";
    }

    private String scoped(String name) {
        String user = preferences.getString("activeUserId", "");
        return user.isEmpty() ? name : "user:" + user + ":" + name;
    }

    private JSONObject readObject(String key) {
        try { return new JSONObject(preferences.getString(key, "{}")); }
        catch (Exception ignored) { return new JSONObject(); }
    }

    synchronized void activateUser(String userId) throws Exception {
        String current = preferences.getString("activeUserId", "");
        if (current.equals(userId)) return;
        SharedPreferences.Editor editor = preferences.edit();
        if (current.isEmpty() && !userId.isEmpty()) {
            String prefix = "user:" + userId + ":";
            editor.putString(prefix + "bookmarks", mergeRecords(readObject("bookmarks"), readObject(prefix + "bookmarks"), "addedAt").toString());
            editor.putString(prefix + "progress", mergeRecords(readObject("progress"), readObject(prefix + "progress"), "updatedAt").toString());
            editor.remove("bookmarks").remove("progress").remove("bookmarkDeleted").remove("historyDeleted");
        }
        editor.putString("activeUserId", userId).apply();
    }

    private static JSONObject mergeRecords(JSONObject first, JSONObject second, String timestamp) throws Exception {
        JSONObject merged = new JSONObject(second.toString());
        for (java.util.Iterator<String> keys = first.keys(); keys.hasNext();) {
            String key = keys.next();
            JSONObject incoming = first.optJSONObject(key);
            JSONObject existing = merged.optJSONObject(key);
            if (incoming != null && (existing == null || incoming.optLong(timestamp) > existing.optLong(timestamp))) merged.put(key, incoming);
        }
        return merged;
    }

    /* ---------------- 片单存储键 ----------------
     * 私密模式五个源共用一份 bookmarks / progress，键以前是裸 id：
     * 帝果的 12345 和黄果 AI 的 12345 会互相覆盖，收藏一部另一部就变星标，
     * 取消一部另一部跟着消失。现在键形如 dsd|12345（历史是 dsd|12345:3），
     * 各源各存各的，互不影响。公开模式保持裸 id，行为和以前一致。
     */
    private String entryKey(String id) {
        String current = site();
        return current.isEmpty() ? id : current + SITE_SEP + id;
    }

    private static String keyFor(String site, String id) {
        return site == null || site.isEmpty() ? id : site + SITE_SEP + id;
    }

    /** 只认当前源的记录（公开模式全部认）。 */
    private boolean mine(String key, JSONObject item) {
        String current = site();
        if (current.isEmpty()) return true;
        if (key != null && key.startsWith(current + SITE_SEP)) return true;
        return item != null && current.equals(item.optString("site", ""));
    }

    private static String cleanId(String raw) {
        String id = raw == null ? "" : raw.trim();
        return ID.matcher(id).matches() ? id : "";
    }

    /**
     * 把「记源」之前存下的裸键记录归位。
     *
     * 0.31.72 才开始写 site：那之前的记录没有源前缀也没有 site 字段，严格按源过滤后
     * 就整批消失了（用户看到的就是「观看历史根本没了」）。这里读到就认领一次：
     * 记录自带 site 的按它归位，没有的归当前源，之后一条都不会再丢。
     */
    private boolean claimLegacy(JSONObject map, boolean progress) {
        String current = site();
        if (current.isEmpty()) return false;
        ArrayList<String> bare = new ArrayList<>();
        for (java.util.Iterator<String> keys = map.keys(); keys.hasNext();) {
            String key = keys.next();
            if (key.indexOf(SITE_SEP) < 0) bare.add(key);
        }
        if (bare.isEmpty()) return false;
        boolean changed = false;
        for (String key : bare) {
            JSONObject item = map.optJSONObject(key);
            if (item == null) continue;
            String owner = item.optString("site", "");
            if (owner.isEmpty()) owner = current;
            map.remove(key);
            try {
                item.put("site", owner);
                map.put(owner + SITE_SEP + key, item);
            } catch (Exception ignored) {
                continue;
            }
            changed = true;
        }
        return changed;
    }

    /** 在原表里按 id（可再按源）找一条记录，返回它当前的键。 */
    private static String findKey(JSONObject map, String id, String site) {
        for (java.util.Iterator<String> keys = map.keys(); keys.hasNext();) {
            String key = keys.next();
            JSONObject item = map.optJSONObject(key);
            if (item == null || !id.equals(item.optString("id"))) continue;
            String owner = item.optString("site", "");
            if (site == null || site.isEmpty() || owner.isEmpty() || site.equals(owner)) return key;
        }
        return null;
    }

    /** 历史按「id + 第几集」定位（键是 id:episode，值里的 id 不带集数）。 */
    private static String findProgressKey(JSONObject map, String id, int episode, String site) {
        for (java.util.Iterator<String> keys = map.keys(); keys.hasNext();) {
            String key = keys.next();
            JSONObject item = map.optJSONObject(key);
            if (item == null || !id.equals(item.optString("id")) || item.optInt("episode", 1) != episode) continue;
            String owner = item.optString("site", "");
            if (site == null || site.isEmpty() || owner.isEmpty() || site.equals(owner)) return key;
        }
        return null;
    }

    /**
     * 内容缓存键带上私密源 id。
     *
     * 缓存本来就按模式分库，但私密模式五个源共用一个库；分类 slug 又是各站自己的
     * （「全部」/「最新」这种通用值谁都有），不带 site 就会把上一个源的列表画到新源上 ——
     * 看起来像「切了源内容没变」。
     */
    private String cacheKey(String key) {
        String current = site();
        return current.isEmpty() ? key : current + ":" + key;
    }

    synchronized JSONObject cached(String key) {
        try {
            String value = preferences.getString("cache:" + cacheKey(key), null);
            return value == null ? null : new JSONObject(value);
        } catch (Exception ignored) { return null; }
    }

    synchronized void saveCache(String key, JSONObject data) throws Exception {
        JSONObject entry = new JSONObject().put("at", System.currentTimeMillis()).put("data", data);
        String scopedKey = cacheKey(key);
        String updatedKey = "cache:" + scopedKey;
        SharedPreferences.Editor editor = preferences.edit().putString(updatedKey, entry.toString());
        Map<String, Long> timestamps = new HashMap<>();
        for (Map.Entry<String, ?> saved : preferences.getAll().entrySet()) {
            String name = saved.getKey();
            if (!name.startsWith("cache:") || name.endsWith(":home") || "cache:home".equals(name) || name.equals(updatedKey)) continue;
            try { timestamps.put(name, new JSONObject(String.valueOf(saved.getValue())).optLong("at")); }
            catch (Exception invalid) { editor.remove(name); }
        }
        int capacity = scopedKey.endsWith("home") ? CONTENT_CACHE_LIMIT : CONTENT_CACHE_LIMIT - 1;
        if (timestamps.size() > capacity) {
            ArrayList<String> oldest = new ArrayList<>(timestamps.keySet());
            oldest.sort(Comparator.comparingLong(timestamps::get));
            int excess = timestamps.size() - capacity;
            for (int i = 0; i < excess; i++) editor.remove(oldest.get(i));
        }
        editor.apply();
    }

    synchronized void clearCache() {
        SharedPreferences.Editor editor = preferences.edit();
        for (String key : preferences.getAll().keySet()) if (key.startsWith("cache:")) editor.remove(key);
        editor.apply();
    }

    private JSONObject object(String key) {
        return readObject(scoped(key));
    }

    synchronized boolean toggleBookmark(JSONObject item) throws Exception {
        String id = cleanId(item.optString("id"));
        if (id.isEmpty()) throw new IllegalArgumentException("无效剧集");
        JSONObject all = object("bookmarks");
        JSONObject deleted = object("bookmarkDeleted");
        claimLegacy(all, false);   // 老键先归位，下面统一落盘
        String key = entryKey(id);
        if (all.has(key)) {
            all.remove(key);
            deleted.put(id, System.currentTimeMillis());
            preferences.edit().putString(scoped("bookmarks"), all.toString())
                    .putString(scoped("bookmarkDeleted"), deleted.toString()).apply();
            return false;
        }
        JSONObject saved = new JSONObject();
        saved.put("id", id);
        saved.put("title", item.optString("title"));
        saved.put("cover", item.optString("cover"));
        String site = site();
        if (!site.isEmpty()) saved.put("site", site);
        saved.put("addedAt", System.currentTimeMillis());
        all.put(key, saved);
        deleted.remove(id);
        preferences.edit().putString(scoped("bookmarks"), all.toString())
                .putString(scoped("bookmarkDeleted"), deleted.toString()).apply();
        return true;
    }

    synchronized boolean hasBookmark(String raw) {
        String id = cleanId(raw);
        if (id.isEmpty()) return false;
        JSONObject all = object("bookmarks");
        if (claimLegacy(all, false)) {
            preferences.edit().putString(scoped("bookmarks"), all.toString()).apply();
        }
        return all.has(entryKey(id));
    }

    synchronized JSONObject getProgress(String raw, int episode) {
        String id = cleanId(raw);
        if (id.isEmpty()) return null;
        JSONObject all = object("progress");
        if (claimLegacy(all, true)) {
            preferences.edit().putString(scoped("progress"), all.toString()).apply();
        }
        JSONObject hit = all.optJSONObject(entryKey(id) + ":" + episode);
        if (hit != null) return hit;
        // 归位之后还找不到，再逐步找一遍（老键的 id 可能带空格等历史差异）
        for (java.util.Iterator<String> keys = all.keys(); keys.hasNext();) {
            JSONObject item = all.optJSONObject(keys.next());
            if (item != null && id.equals(item.optString("id")) && item.optInt("episode", 1) == episode && mine(null, item)) return item;
        }
        return null;
    }

    synchronized JSONObject latestProgress(String raw) {
        String id = cleanId(raw);
        JSONObject all = object("progress");
        if (claimLegacy(all, true)) {
            preferences.edit().putString(scoped("progress"), all.toString()).apply();
        }
        JSONObject latest = null;
        for (java.util.Iterator<String> keys = all.keys(); keys.hasNext();) {
            String key = keys.next();
            JSONObject value = all.optJSONObject(key);
            if (value == null || !mine(key, value)) continue;
            if (id.isEmpty() || !id.equals(value.optString("id"))) continue;
            if (latest == null || value.optLong("updatedAt") > latest.optLong("updatedAt")) latest = value;
        }
        return latest;
    }

    synchronized void recordProgress(JSONObject input) throws Exception {
        String id = cleanId(input.optString("id"));
        int episode = input.optInt("episode", 1);
        long position = input.optLong("position");
        long duration = input.optLong("duration");
        if (id.isEmpty() || episode < 1 || duration <= 0) return;
        JSONObject all = object("progress");
        claimLegacy(all, true);
        JSONObject item = new JSONObject();
        item.put("id", id);
        item.put("episode", episode);
        item.put("episodeCount", input.optInt("episodeCount"));
        item.put("title", input.optString("title"));
        item.put("cover", input.optString("cover"));
        item.put("position", Math.max(0, Math.min(position, duration)));
        item.put("duration", duration);
        item.put("completed", input.optBoolean("completed"));
        String site = site();
        if (!site.isEmpty()) item.put("site", site);
        item.put("updatedAt", System.currentTimeMillis());
        all.put(entryKey(id) + ":" + episode, item);
        JSONObject deleted = object("historyDeleted");
        deleted.remove(id);
        for (String removed : trimProgress(all)) deleted.put(removed, System.currentTimeMillis());
        preferences.edit().putString(scoped("progress"), all.toString())
                .putString(scoped("historyDeleted"), deleted.toString()).apply();
    }

    private static Set<String> trimProgress(JSONObject all) {
        Map<String, Long> latest = new HashMap<>();
        for (java.util.Iterator<String> keys = all.keys(); keys.hasNext();) {
            JSONObject item = all.optJSONObject(keys.next());
            if (item == null) continue;
            String id = item.optString("id");
            latest.put(id, Math.max(latest.getOrDefault(id, 0L), item.optLong("updatedAt")));
        }
        if (latest.size() <= HISTORY_LIMIT) return new HashSet<>();
        ArrayList<String> ids = new ArrayList<>(latest.keySet());
        ids.sort((left, right) -> Long.compare(latest.get(right), latest.get(left)));
        Set<String> kept = new HashSet<>(ids.subList(0, HISTORY_LIMIT));
        ArrayList<String> removed = new ArrayList<>();
        Set<String> removedIds = new HashSet<>();
        for (java.util.Iterator<String> keys = all.keys(); keys.hasNext();) {
            String key = keys.next();
            JSONObject item = all.optJSONObject(key);
            if (item == null || !kept.contains(item.optString("id"))) {
                removed.add(key);
                if (item != null) removedIds.add(item.optString("id"));
            }
        }
        for (String key : removed) all.remove(key);
        return removedIds;
    }

    synchronized JSONObject library() throws Exception {
        JSONObject result = new JSONObject();
        JSONObject bookmarks = object("bookmarks");
        JSONObject progress = object("progress");
        boolean migrated = claimLegacy(bookmarks, false) | claimLegacy(progress, true);
        Set<String> removed = trimProgress(progress);
        if (migrated || !removed.isEmpty()) {
            JSONObject deleted = object("historyDeleted");
            for (String id : removed) deleted.put(id, System.currentTimeMillis());
            preferences.edit().putString(scoped("bookmarks"), bookmarks.toString())
                    .putString(scoped("progress"), progress.toString())
                    .putString(scoped("historyDeleted"), deleted.toString()).apply();
        }
        ArrayList<JSONObject> saved = new ArrayList<>();
        Map<String, JSONObject> latestByWork = new HashMap<>();
        for (java.util.Iterator<String> keys = bookmarks.keys(); keys.hasNext();) {
            String key = keys.next();
            JSONObject item = bookmarks.optJSONObject(key);
            if (item != null && mine(key, item)) saved.add(item);
        }
        for (java.util.Iterator<String> keys = progress.keys(); keys.hasNext();) {
            String key = keys.next();
            JSONObject item = progress.optJSONObject(key);
            if (item == null || !mine(key, item)) continue;
            if (!item.optBoolean("completed") && item.optLong("position") <= 5000) continue;
            String id = item.optString("id");
            JSONObject previous = latestByWork.get(id);
            if (previous == null || item.optLong("updatedAt") > previous.optLong("updatedAt")) latestByWork.put(id, item);
        }
        ArrayList<JSONObject> recent = new ArrayList<>(latestByWork.values());
        saved.sort(Comparator.comparingLong((JSONObject value) -> value.optLong("addedAt")).reversed());
        recent.sort(Comparator.comparingLong((JSONObject value) -> value.optLong("updatedAt")).reversed());
        JSONArray bookmarkArray = new JSONArray();
        JSONArray progressArray = new JSONArray();
        for (JSONObject item : saved) bookmarkArray.put(item);
        for (JSONObject item : recent) progressArray.put(item);
        result.put("bookmarks", bookmarkArray);
        result.put("progress", progressArray);
        return result;
    }

    /**
     * 上云的快照。
     *
     * 注意这里**不按源过滤**：云端按（账号, 模式）存一份 payload，私密模式五个源共用，
     * 切到某个源同步时只传这个源的记录，会把其他源上次传上去的整片抹掉。
     * 键仍用裸 id（WebUI / 电视 / 电脑都按裸 id 读），源记在每条记录的 site 字段里。
     */
    synchronized JSONObject cloudSnapshot() throws Exception {
        JSONObject all = object("bookmarks");
        JSONObject progress = object("progress");
        claimLegacy(all, false);
        claimLegacy(progress, true);
        JSONObject bookmarks = new JSONObject();
        JSONObject history = new JSONObject();
        for (java.util.Iterator<String> keys = all.keys(); keys.hasNext();) {
            JSONObject item = all.optJSONObject(keys.next());
            if (item != null) bookmarks.put(item.optString("id"), item);
        }
        Map<String, JSONObject> latestByWork = new HashMap<>();
        for (java.util.Iterator<String> keys = progress.keys(); keys.hasNext();) {
            JSONObject item = progress.optJSONObject(keys.next());
            if (item == null) continue;
            if (!item.optBoolean("completed") && item.optLong("position") <= 5000) continue;
            String id = item.optString("id");
            JSONObject previous = latestByWork.get(id);
            if (previous == null || item.optLong("updatedAt") > previous.optLong("updatedAt")) latestByWork.put(id, item);
        }
        for (JSONObject item : latestByWork.values()) history.put(item.optString("id"), item);
        return new JSONObject().put("bookmarks", bookmarks).put("history", history)
                .put("bookmarkDeleted", object("bookmarkDeleted"))
                .put("historyDeleted", object("historyDeleted"));
    }

    /**
     * 云端合并结果落盘。
     *
     * 本地表里是「源|id」多份记录，云端 payload 仍然按裸 id 走（WebUI / 电视 / 电脑
     * 都按裸 id 读），所以这里不能拿 merged 直接覆盖 —— 那会把别的源的记录一起抹掉，
     * 也会把键退回成没有源前缀的样子。逐条并进现有表，记录自己带 site 就按 site 归位。
     */
    synchronized void applyCloudSnapshot(JSONObject merged) throws Exception {
        JSONObject incomingBookmarks = merged.optJSONObject("bookmarks");
        JSONObject incomingHistory = merged.optJSONObject("history");
        JSONObject bookmarkDeleted = merged.optJSONObject("bookmarkDeleted");
        JSONObject historyDeleted = merged.optJSONObject("historyDeleted");
        JSONObject bookmarks = object("bookmarks");
        JSONObject progress = object("progress");
        claimLegacy(bookmarks, false);
        claimLegacy(progress, true);

        if (bookmarkDeleted != null) {
            ArrayList<String> gone = new ArrayList<>();
            for (java.util.Iterator<String> keys = bookmarks.keys(); keys.hasNext();) {
                String key = keys.next();
                JSONObject item = bookmarks.optJSONObject(key);
                if (item != null && bookmarkDeleted.optLong(item.optString("id")) >= item.optLong("addedAt")) gone.add(key);
            }
            for (String key : gone) bookmarks.remove(key);
        }
        if (historyDeleted != null) {
            ArrayList<String> gone = new ArrayList<>();
            for (java.util.Iterator<String> keys = progress.keys(); keys.hasNext();) {
                String key = keys.next();
                JSONObject item = progress.optJSONObject(key);
                if (item != null && historyDeleted.optLong(item.optString("id")) >= item.optLong("updatedAt")) gone.add(key);
            }
            for (String key : gone) progress.remove(key);
        }

        if (incomingBookmarks != null) for (java.util.Iterator<String> keys = incomingBookmarks.keys(); keys.hasNext();) {
            String id = keys.next();
            JSONObject item = incomingBookmarks.optJSONObject(id);
            if (item == null) continue;
            String owner = item.optString("site", "");
            String existingKey = findKey(bookmarks, id, owner);
            JSONObject existing = existingKey == null ? null : bookmarks.optJSONObject(existingKey);
            /* 云端记录是别的设备（或更早版本）上传的，可能没带 site：沿用本地同一条记录
               记下的源，本地也没有才归当前源。 */
            if (owner.isEmpty() && existing != null) owner = existing.optString("site", "");
            String current = site();
            if (owner.isEmpty()) owner = current;
            try { if (!owner.isEmpty()) item.put("site", owner); } catch (Exception ignored) { }
            if (existing != null && existing.optLong("addedAt") > item.optLong("addedAt")) continue;
            if (existingKey != null) bookmarks.remove(existingKey);
            bookmarks.put(keyFor(owner, id), item);
        }

        if (incomingHistory != null) for (java.util.Iterator<String> keys = incomingHistory.keys(); keys.hasNext();) {
            String id = keys.next();
            JSONObject item = incomingHistory.optJSONObject(id);
            if (item == null) continue;
            int episode = item.optInt("episode", 1);
            String owner = item.optString("site", "");
            String existingKey = findProgressKey(progress, id, episode, owner);
            JSONObject existing = existingKey == null ? null : progress.optJSONObject(existingKey);
            if (owner.isEmpty() && existing != null) owner = existing.optString("site", "");
            String current = site();
            if (owner.isEmpty()) owner = current;
            try { if (!owner.isEmpty()) item.put("site", owner); } catch (Exception ignored) { }
            if (existing != null && existing.optLong("updatedAt") > item.optLong("updatedAt")) continue;
            if (existingKey != null) progress.remove(existingKey);
            progress.put(keyFor(owner, id) + ":" + episode, item);
        }

        trimProgress(progress);
        /* 墓碑没随合并下来时保留本地那份，不能写成 {} 把删过的记录又放回来。 */
        JSONObject localBookmarkDeleted = object("bookmarkDeleted");
        JSONObject localHistoryDeleted = object("historyDeleted");
        preferences.edit()
                .putString(scoped("bookmarks"), bookmarks.toString())
                .putString(scoped("progress"), progress.toString())
                .putString(scoped("bookmarkDeleted"), bookmarkDeleted == null ? localBookmarkDeleted.toString() : bookmarkDeleted.toString())
                .putString(scoped("historyDeleted"), historyDeleted == null ? localHistoryDeleted.toString() : historyDeleted.toString())
                .apply();
    }

    /** 清空只清当前源的：私密模式里五个源各有各的历史与收藏。 */
    synchronized void clearHistory() {
        JSONObject progress = object("progress");
        JSONObject deleted = object("historyDeleted");
        long now = System.currentTimeMillis();
        ArrayList<String> gone = new ArrayList<>();
        for (java.util.Iterator<String> keys = progress.keys(); keys.hasNext();) {
            String key = keys.next();
            JSONObject item = progress.optJSONObject(key);
            if (item == null || !mine(key, item)) continue;
            try { deleted.put(item.optString("id"), now); } catch (Exception ignored) { }
            gone.add(key);
        }
        for (String key : gone) progress.remove(key);
        preferences.edit().putString(scoped("progress"), progress.toString())
                .putString(scoped("historyDeleted"), deleted.toString()).apply();
    }

    synchronized void clearBookmarks() {
        JSONObject bookmarks = object("bookmarks");
        JSONObject deleted = object("bookmarkDeleted");
        long now = System.currentTimeMillis();
        ArrayList<String> gone = new ArrayList<>();
        for (java.util.Iterator<String> keys = bookmarks.keys(); keys.hasNext();) {
            String key = keys.next();
            JSONObject item = bookmarks.optJSONObject(key);
            if (item == null || !mine(key, item)) continue;
            try { deleted.put(item.optString("id"), now); } catch (Exception ignored) { }
            gone.add(key);
        }
        for (String key : gone) bookmarks.remove(key);
        preferences.edit().putString(scoped("bookmarks"), bookmarks.toString())
                .putString(scoped("bookmarkDeleted"), deleted.toString()).apply();
    }
}
