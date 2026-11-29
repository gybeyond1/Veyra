package com.veyra.gybeyond;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * 片单（收藏 / 观看历史）与内容缓存的本地存储。
 *
 * <h3>私密源的片单是「一个源一张表」</h3>
 *
 * 0.31.76 之前五个私密源共用一张 bookmarks / progress 表，靠键前缀区分。
 * 前缀是会写错的：老数据没有前缀，读取时又为了「不让历史消失」把无主记录
 * 认领给当前源，于是禁果的片单里堆满帝果、黄果的剧 —— 越修越串。
 *
 * 现在从结构上断开：私密模式下每张表按源拆开存，键名是 {@code bookmarks@dsd}、
 * {@code progress@jinguoduanju}。读只读当前源那一张，写只写那一张，搬云端回来
 * 也按记录自带的 site 落回各自的表。没有任何一步需要「猜这条记录属于谁」，
 * 也就没有串的可能。
 *
 * 认不出来源的旧记录统一放进 {@code @orphan} 表：留在盘上不占界面，谁都不显示。
 */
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

    /** 表名与源 id 的分隔符：bookmarks@dsd。 */
    private static final char BUCKET_SEP = '@';
    /** 云端墓碑键里的源前缀：dsd|123（云端一份 payload 装五个源）。 */
    private static final char SITE_SEP = '|';
    /** 分表迁移是否已经跑过（按账户命名空间各记一次）。 */
    private static final String SPLIT_FLAG = "ledgerSplit";

    private static final String[] LEDGERS = {"bookmarks", "progress", "bookmarkDeleted", "historyDeleted"};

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

    private boolean privateMode() {
        return ContentMode.PRIVATE.equals(source);
    }

    /**
     * 当前私密源 id（公开模式为空串）。
     *
     * 每次现取，不缓存：切换源时 store 实例不会重建，缓存下来就会把记录写到上一个源头上。
     */
    private String site() {
        return privateMode() ? PrivateSite.get(context) : "";
    }

    private String scoped(String name) {
        String user = preferences.getString("activeUserId", "");
        return user.isEmpty() ? name : "user:" + user + ":" + name;
    }

    private JSONObject readObject(String key) {
        try { return new JSONObject(preferences.getString(key, "{}")); }
        catch (Exception ignored) { return new JSONObject(); }
    }

    /* ---------------- 分表的表名 ---------------- */

    private static String ledgerOf(String name, String siteId) {
        return siteId == null || siteId.isEmpty() ? name : name + BUCKET_SEP + siteId;
    }

    private String ledgerOf(String name) {
        return ledgerOf(name, site());
    }

    private JSONObject table(String name) {
        return readObject(scoped(ledgerOf(name)));
    }

    private void save(String name, JSONObject value) {
        preferences.edit().putString(scoped(ledgerOf(name)), value.toString()).apply();
    }

    private static List<String> siteIds() {
        ArrayList<String> ids = new ArrayList<>();
        for (String[] row : com.veyra.gybeyond.localsrc.LocalSources.SITES) ids.add(row[0]);
        return ids;
    }

    private static boolean knownSite(String id) {
        return id != null && !id.isEmpty() && com.veyra.gybeyond.localsrc.LocalSources.known(id);
    }

    private static String cleanId(String raw) {
        String id = raw == null ? "" : raw.trim();
        return ID.matcher(id).matches() ? id : "";
    }

    private static String stampKey(String owner, String id) {
        return owner == null || owner.isEmpty() ? id : owner + SITE_SEP + id;
    }

    private static JSONObject copy(JSONObject item, String owner) throws Exception {
        JSONObject copy = new JSONObject(item.toString());
        if (owner != null && !owner.isEmpty()) copy.put("site", owner);
        return copy;
    }

    /**
     * 输出给前端前盖上来源码。
     *
     * 前端按 site 精确过滤（{@code entry.site === 当前源}），桶里的记录虽然一定属于
     * 当前源，但字段可能为空或者带着上一个版本留下的错值 —— 一律覆盖成当前源，
     * 不给自己留「明明在桶里却显示不出来」的坑。
     */
    private static void stamp(JSONObject item, String owner) {
        if (owner == null || owner.isEmpty()) return;
        try { item.put("site", owner); } catch (Exception ignored) { }
    }

    /* ---------------- 一次性分表 ---------------- */

    /**
     * 把「五个源共用一张表」的旧数据拆成每源一张表。只跑一次，标记存在账户命名空间里。
     *
     * 归属判定顺序：
     * 1. 键前缀（dsd|123）或记录里的 site 字段；
     * 2. 封面域名（更可信，能纠正被误认领成别的源的记录）；
     * 3. 都没有 —— 进 orphan，不显示。
     *
     * 三条都不猜。0.31.72 之前所有源混在一张表、键是裸 id，那批记录本来就分不出谁是谁，
     * 硬塞给任何一个源都会让用户看到「禁果里有帝果的剧」，所以宁可留空。
     */
    private synchronized void ensureSplit() {
        if (!privateMode()) return;
        String flag = scoped(SPLIT_FLAG);
        if (preferences.getBoolean(flag, false)) return;
        SharedPreferences.Editor editor = preferences.edit();
        moveRecords(editor, "bookmarks");
        moveRecords(editor, "progress");
        moveStamps(editor, "bookmarkDeleted");
        moveStamps(editor, "historyDeleted");
        editor.putBoolean(flag, true).apply();
    }

    private void moveRecords(SharedPreferences.Editor editor, String name) {
        String raw = preferences.getString(scoped(name), null);
        if (raw == null) return;
        JSONObject old;
        try { old = new JSONObject(raw); } catch (Exception broken) { return; }
        Map<String, JSONObject> buckets = LedgerSplit.records(old, siteIds());
        for (Map.Entry<String, JSONObject> entry : buckets.entrySet()) {
            String target = scoped(ledgerOf(name, entry.getKey()));
            JSONObject merged = entry.getValue();
            JSONObject existing = readObject(target);
            for (Iterator<String> keys = existing.keys(); keys.hasNext();) {
                String key = keys.next();
                if (!merged.has(key)) {
                    try { merged.put(key, existing.get(key)); } catch (Exception ignored) { }
                }
            }
            editor.putString(target, merged.toString());
        }
        editor.remove(scoped(name));
    }

    private void moveStamps(SharedPreferences.Editor editor, String name) {
        String raw = preferences.getString(scoped(name), null);
        if (raw == null) return;
        JSONObject old;
        try { old = new JSONObject(raw); } catch (Exception broken) { return; }
        Map<String, JSONObject> buckets = LedgerSplit.stamps(old, siteIds());
        for (Map.Entry<String, JSONObject> entry : buckets.entrySet()) {
            String target = scoped(ledgerOf(name, entry.getKey()));
            JSONObject merged = entry.getValue();
            JSONObject existing = readObject(target);
            for (Iterator<String> keys = existing.keys(); keys.hasNext();) {
                String key = keys.next();
                try { merged.put(key, Math.max(merged.optLong(key), existing.optLong(key))); } catch (Exception ignored) { }
            }
            editor.putString(target, merged.toString());
        }
        editor.remove(scoped(name));
    }

    /* ---------------- 账户命名空间 ---------------- */

    synchronized void activateUser(String userId) throws Exception {
        String current = preferences.getString("activeUserId", "");
        if (current.equals(userId)) return;
        SharedPreferences.Editor editor = preferences.edit();
        if (current.isEmpty() && !userId.isEmpty()) {
            ensureSplit();
            String prefix = "user:" + userId + ":";
            for (String name : ledgerNames()) {
                String targetKey = prefix + name;
                boolean stamps = name.startsWith("bookmarkDeleted") || name.startsWith("historyDeleted");
                JSONObject local = readObject(name);
                if (local.length() > 0) {
                    JSONObject target = readObject(targetKey);
                    if (stamps) {
                        for (Iterator<String> keys = local.keys(); keys.hasNext();) {
                            String key = keys.next();
                            try { target.put(key, Math.max(target.optLong(key), local.optLong(key))); } catch (Exception ignored) { }
                        }
                    } else {
                        String timestamp = name.startsWith("progress") ? "updatedAt" : "addedAt";
                        target = mergeRecords(local, target, timestamp);
                    }
                    editor.putString(targetKey, target.toString());
                }
                editor.remove(name);
            }
            editor.putBoolean(prefix + SPLIT_FLAG, true);
        }
        editor.putString("activeUserId", userId).apply();
    }

    private static List<String> ledgerNames() {
        ArrayList<String> names = new ArrayList<>();
        for (String name : LEDGERS) {
            names.add(name);
            for (String siteId : siteIds()) names.add(ledgerOf(name, siteId));
        }
        return names;
    }

    private static JSONObject mergeRecords(JSONObject first, JSONObject second, String timestamp) throws Exception {
        JSONObject merged = new JSONObject(second.toString());
        for (Iterator<String> keys = first.keys(); keys.hasNext();) {
            String key = keys.next();
            JSONObject incoming = first.optJSONObject(key);
            JSONObject existing = merged.optJSONObject(key);
            if (incoming != null && (existing == null || incoming.optLong(timestamp) > existing.optLong(timestamp))) merged.put(key, incoming);
        }
        return merged;
    }

    /* ---------------- 内容缓存 ---------------- */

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

    /* ---------------- 收藏 ---------------- */

    synchronized boolean toggleBookmark(JSONObject item) throws Exception {
        ensureSplit();
        String id = cleanId(item.optString("id"));
        if (id.isEmpty()) throw new IllegalArgumentException("无效剧集");
        JSONObject all = table("bookmarks");
        JSONObject deleted = table("bookmarkDeleted");
        if (all.has(id)) {
            all.remove(id);
            deleted.put(id, System.currentTimeMillis());
            save("bookmarks", all);
            save("bookmarkDeleted", deleted);
            return false;
        }
        JSONObject saved = new JSONObject();
        saved.put("id", id);
        saved.put("title", item.optString("title"));
        saved.put("cover", item.optString("cover"));
        String current = site();
        if (!current.isEmpty()) saved.put("site", current);
        saved.put("addedAt", System.currentTimeMillis());
        all.put(id, saved);
        deleted.remove(id);
        save("bookmarks", all);
        save("bookmarkDeleted", deleted);
        return true;
    }

    synchronized boolean hasBookmark(String raw) {
        ensureSplit();
        String id = cleanId(raw);
        if (id.isEmpty()) return false;
        return table("bookmarks").has(id);
    }

    /* ---------------- 观看历史 ---------------- */

    synchronized JSONObject getProgress(String raw, int episode) {
        ensureSplit();
        String id = cleanId(raw);
        if (id.isEmpty()) return null;
        JSONObject all = table("progress");
        JSONObject hit = all.optJSONObject(id + ":" + episode);
        if (hit != null) return hit;
        for (Iterator<String> keys = all.keys(); keys.hasNext();) {
            JSONObject item = all.optJSONObject(keys.next());
            if (item != null && id.equals(item.optString("id")) && item.optInt("episode", 1) == episode) return item;
        }
        return null;
    }

    synchronized JSONObject latestProgress(String raw) {
        ensureSplit();
        String id = cleanId(raw);
        if (id.isEmpty()) return null;
        JSONObject all = table("progress");
        JSONObject latest = null;
        for (Iterator<String> keys = all.keys(); keys.hasNext();) {
            JSONObject value = all.optJSONObject(keys.next());
            if (value == null || !id.equals(value.optString("id"))) continue;
            if (latest == null || value.optLong("updatedAt") > latest.optLong("updatedAt")) latest = value;
        }
        return latest;
    }

    synchronized void recordProgress(JSONObject input) throws Exception {
        ensureSplit();
        String id = cleanId(input.optString("id"));
        int episode = input.optInt("episode", 1);
        long position = input.optLong("position");
        long duration = input.optLong("duration");
        if (id.isEmpty() || episode < 1 || duration <= 0) return;
        JSONObject all = table("progress");
        JSONObject item = new JSONObject();
        item.put("id", id);
        item.put("episode", episode);
        item.put("episodeCount", input.optInt("episodeCount"));
        item.put("title", input.optString("title"));
        item.put("cover", input.optString("cover"));
        item.put("position", Math.max(0, Math.min(position, duration)));
        item.put("duration", duration);
        item.put("completed", input.optBoolean("completed"));
        String current = site();
        if (!current.isEmpty()) item.put("site", current);
        item.put("updatedAt", System.currentTimeMillis());
        all.put(id + ":" + episode, item);
        JSONObject deleted = table("historyDeleted");
        deleted.remove(id);
        for (String removed : trimProgress(all)) deleted.put(removed, System.currentTimeMillis());
        save("progress", all);
        save("historyDeleted", deleted);
    }

    private static Set<String> trimProgress(JSONObject all) {
        Map<String, Long> latest = new HashMap<>();
        for (Iterator<String> keys = all.keys(); keys.hasNext();) {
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
        for (Iterator<String> keys = all.keys(); keys.hasNext();) {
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
        ensureSplit();
        JSONObject bookmarks = table("bookmarks");
        JSONObject progress = table("progress");
        Set<String> removed = trimProgress(progress);
        if (!removed.isEmpty()) {
            JSONObject deleted = table("historyDeleted");
            for (String id : removed) deleted.put(id, System.currentTimeMillis());
            save("progress", progress);
            save("historyDeleted", deleted);
        }
        String current = site();
        ArrayList<JSONObject> saved = new ArrayList<>();
        for (Iterator<String> keys = bookmarks.keys(); keys.hasNext();) {
            JSONObject item = bookmarks.optJSONObject(keys.next());
            if (item == null) continue;
            stamp(item, current);
            saved.add(item);
        }
        Map<String, JSONObject> latestByWork = new LinkedHashMap<>();
        for (Iterator<String> keys = progress.keys(); keys.hasNext();) {
            JSONObject item = progress.optJSONObject(keys.next());
            if (item == null) continue;
            if (!item.optBoolean("completed") && item.optLong("position") <= 5000) continue;
            stamp(item, current);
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
        return new JSONObject().put("bookmarks", bookmarkArray).put("progress", progressArray);
    }

    /**
     * 上云的快照。
     *
     * 云端按（账号, 模式）存一份 payload，私密模式五个源共用，所以这里把所有源的表
     * 拼成一份：键用裸 id（WebUI / 电视 / 电脑都按裸 id 读），每条记录带自己的 site。
     * 墓碑键带源前缀（{@code dsd|123}）—— 裸 id 的墓碑会把别的源同 id 的剧一起删掉，
     * 那正是「串源」的另一面。
     */
    synchronized JSONObject cloudSnapshot() throws Exception {
        ensureSplit();
        JSONObject bookmarks = new JSONObject();
        JSONObject history = new JSONObject();
        JSONObject bookmarkDeleted = new JSONObject();
        JSONObject historyDeleted = new JSONObject();
        List<String> owners = privateMode() ? siteIds() : Collections.singletonList("");
        for (String owner : owners) {
            JSONObject saved = readObject(scoped(ledgerOf("bookmarks", owner)));
            for (Iterator<String> keys = saved.keys(); keys.hasNext();) {
                String id = keys.next();
                JSONObject item = saved.optJSONObject(id);
                if (item == null) continue;
                JSONObject copy = copy(item, owner);
                JSONObject kept = bookmarks.optJSONObject(id);
                if (kept == null || copy.optLong("addedAt") > kept.optLong("addedAt")) bookmarks.put(id, copy);
            }
            JSONObject progress = readObject(scoped(ledgerOf("progress", owner)));
            Map<String, JSONObject> latest = new HashMap<>();
            for (Iterator<String> keys = progress.keys(); keys.hasNext();) {
                JSONObject item = progress.optJSONObject(keys.next());
                if (item == null) continue;
                if (!item.optBoolean("completed") && item.optLong("position") <= 5000) continue;
                String id = item.optString("id");
                JSONObject previous = latest.get(id);
                if (previous == null || item.optLong("updatedAt") > previous.optLong("updatedAt")) latest.put(id, item);
            }
            for (JSONObject item : latest.values()) {
                JSONObject copy = copy(item, owner);
                JSONObject kept = history.optJSONObject(copy.optString("id"));
                if (kept == null || copy.optLong("updatedAt") > kept.optLong("updatedAt")) history.put(copy.optString("id"), copy);
            }
            JSONObject bmDeleted = readObject(scoped(ledgerOf("bookmarkDeleted", owner)));
            for (Iterator<String> keys = bmDeleted.keys(); keys.hasNext();) {
                String key = keys.next();
                bookmarkDeleted.put(stampKey(owner, key), bmDeleted.optLong(key));
            }
            JSONObject hiDeleted = readObject(scoped(ledgerOf("historyDeleted", owner)));
            for (Iterator<String> keys = hiDeleted.keys(); keys.hasNext();) {
                String key = keys.next();
                historyDeleted.put(stampKey(owner, key), hiDeleted.optLong(key));
            }
        }
        return new JSONObject().put("bookmarks", bookmarks).put("history", history)
                .put("bookmarkDeleted", bookmarkDeleted).put("historyDeleted", historyDeleted);
    }

    /**
     * 云端合并结果落盘。
     *
     * 只按记录自带的 site 往对应的表里放；没写源、或者写了个不认识的源，一律丢掉。
     * 以前这里是「没写源就归当前源」—— 云端那份是五个源混装的，每次同步就把别的源的剧
     * 倒进当前源，怎么修都串。宁可少一条，也不再猜。
     */
    synchronized void applyCloudSnapshot(JSONObject merged) throws Exception {
        ensureSplit();
        Map<String, JSONObject> bookmarkTables = new HashMap<>();
        Map<String, JSONObject> progressTables = new HashMap<>();
        applyStamps(merged.optJSONObject("bookmarkDeleted"), "bookmarks", bookmarkTables);
        applyStamps(merged.optJSONObject("historyDeleted"), "progress", progressTables);

        JSONObject incomingBookmarks = merged.optJSONObject("bookmarks");
        if (incomingBookmarks != null) {
            for (Iterator<String> keys = incomingBookmarks.keys(); keys.hasNext();) {
                String id = keys.next();
                JSONObject item = incomingBookmarks.optJSONObject(id);
                if (item == null) continue;
                String owner = ownerOfRemote(item);
                if (owner == null) continue;
                JSONObject bucket = bucket(bookmarkTables, "bookmarks", owner);
                JSONObject existing = bucket.optJSONObject(id);
                if (existing != null && existing.optLong("addedAt") > item.optLong("addedAt")) continue;
                bucket.put(id, copy(item, owner));
            }
        }

        JSONObject incomingHistory = merged.optJSONObject("history");
        if (incomingHistory != null) {
            for (Iterator<String> keys = incomingHistory.keys(); keys.hasNext();) {
                JSONObject item = incomingHistory.optJSONObject(keys.next());
                if (item == null) continue;
                String owner = ownerOfRemote(item);
                if (owner == null) continue;
                String id = cleanId(item.optString("id"));
                if (id.isEmpty()) continue;
                int episode = item.optInt("episode", 1);
                JSONObject bucket = bucket(progressTables, "progress", owner);
                String rowKey = id + ":" + episode;
                JSONObject existing = bucket.optJSONObject(rowKey);
                if (existing != null && existing.optLong("updatedAt") > item.optLong("updatedAt")) continue;
                JSONObject copy = copy(item, owner);
                copy.put("id", id);
                bucket.put(rowKey, copy);
            }
        }

        flush(bookmarkTables, "bookmarks");
        flush(progressTables, "progress");
    }

    /** 云端记录属于哪个源；私密模式下判定不出来返回 null（丢弃）。 */
    private String ownerOfRemote(JSONObject item) {
        if (!privateMode()) return "";
        // 云端那份是历史上五个源混传的，site 字段本身也可能被错标过：
        // 封面域名比它可靠，先按封面判，判不出来再看 site
        String byCover = LedgerSplit.siteOfCover(item.optString("cover", ""));
        if (!byCover.isEmpty()) return byCover;
        String owner = item.optString("site", "");
        return knownSite(owner) ? owner : null;
    }

    private JSONObject bucket(Map<String, JSONObject> cache, String name, String owner) {
        JSONObject hit = cache.get(owner);
        if (hit != null) return hit;
        JSONObject loaded = readObject(scoped(ledgerOf(name, owner)));
        cache.put(owner, loaded);
        return loaded;
    }

    private void flush(Map<String, JSONObject> cache, String name) {
        if (cache.isEmpty()) return;
        SharedPreferences.Editor editor = preferences.edit();
        for (Map.Entry<String, JSONObject> entry : cache.entrySet()) {
            editor.putString(scoped(ledgerOf(name, entry.getKey())), entry.getValue().toString());
        }
        editor.apply();
    }

    private void applyStamps(JSONObject stamps, String liveName, Map<String, JSONObject> cache) {
        if (stamps == null) return;
        String timestamp = "bookmarks".equals(liveName) ? "addedAt" : "updatedAt";
        for (Iterator<String> keys = stamps.keys(); keys.hasNext();) {
            String key = keys.next();
            long at = stamps.optLong(key);
            if (at <= 0) continue;
            String owner;
            String id;
            int sep = key.indexOf(SITE_SEP);
            if (sep > 0 && knownSite(key.substring(0, sep))) {
                owner = key.substring(0, sep);
                id = key.substring(sep + 1);
            } else {
                // 老格式的墓碑是裸 id：不知道属于哪个源，删了就可能是别的源的剧
                if (privateMode()) continue;
                owner = "";
                id = key;
            }
            JSONObject table = bucket(cache, liveName, owner);
            if ("bookmarks".equals(liveName)) {
                JSONObject item = table.optJSONObject(id);
                if (item != null && at >= item.optLong(timestamp)) table.remove(id);
                continue;
            }
            // 历史表的键是「id:集数」，墓碑一般只写裸 id（删整部剧），也可能精确到某一集
            JSONObject direct = table.optJSONObject(id);
            if (direct != null && at >= direct.optLong(timestamp)) {
                table.remove(id);
                continue;
            }
            String workId = id.indexOf(':') > 0 ? id.substring(0, id.indexOf(':')) : id;
            ArrayList<String> gone = new ArrayList<>();
            for (Iterator<String> inner = table.keys(); inner.hasNext();) {
                String rowKey = inner.next();
                JSONObject item = table.optJSONObject(rowKey);
                if (item != null && workId.equals(item.optString("id")) && at >= item.optLong(timestamp)) gone.add(rowKey);
            }
            for (String rowKey : gone) table.remove(rowKey);
        }
    }

    /** 清空只清当前源的：私密模式里五个源各有各的历史与收藏。 */
    synchronized void clearHistory() {
        ensureSplit();
        JSONObject progress = table("progress");
        JSONObject deleted = table("historyDeleted");
        long now = System.currentTimeMillis();
        for (Iterator<String> keys = progress.keys(); keys.hasNext();) {
            JSONObject item = progress.optJSONObject(keys.next());
            if (item == null) continue;
            try { deleted.put(item.optString("id"), now); } catch (Exception ignored) { }
        }
        save("progress", new JSONObject());
        save("historyDeleted", deleted);
    }

    synchronized void clearBookmarks() {
        ensureSplit();
        JSONObject bookmarks = table("bookmarks");
        JSONObject deleted = table("bookmarkDeleted");
        long now = System.currentTimeMillis();
        for (Iterator<String> keys = bookmarks.keys(); keys.hasNext();) {
            JSONObject item = bookmarks.optJSONObject(keys.next());
            if (item == null) continue;
            try { deleted.put(item.optString("id"), now); } catch (Exception ignored) { }
        }
        save("bookmarks", new JSONObject());
        save("bookmarkDeleted", deleted);
    }
}
