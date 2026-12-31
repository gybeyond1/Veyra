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

    /**
     * 「这条记录是分表之后写的」标记。
     *
     * 光看 site 分不出「本来就是这个源的」和「老数据被旧版本盖章洗白的」——
     * 后者 site 也是当前源，但封面要么空、要么是别人家的域，用户点开就是「打不开」。
     * 分表后新写的记录带这个标记，据此可以把那批洗白的记录一次性清干净。
     */
    private static final String LEDGER = "ledger";
    private static final int LEDGER_V2 = 2;

    /** 表名与源 id 的分隔符：bookmarks@dsd。 */
    private static final char BUCKET_SEP = '@';
    /** 云端墓碑键里的源前缀：dsd|123（云端一份 payload 装五个源）。 */
    private static final char SITE_SEP = '|';

    private static final String[] LEDGERS = {"bookmarks", "progress", "bookmarkDeleted", "historyDeleted"};

    private final SharedPreferences preferences;
    final String source;
    private final Context context;
    /** 仅单测用：固定当前源，不走 PrivateSite。 */
    private final String fixedSite;
    /** 本次进程已经扫过旧表（每写一次播放进度都会走到这里，不必反复全表扫）。 */
    private boolean splitDone;

    AppStore(Context context) {
        this(context, ContentMode.get(context).active());
    }

    AppStore(Context context, String source) {
        this.source = source;
        this.context = context.getApplicationContext();
        this.fixedSite = null;
        preferences = context.getSharedPreferences(ContentMode.PRIVATE.equals(source) ? "huangguo-data" : "dual-data-hongguo", Context.MODE_PRIVATE);
    }

    /** 单测用：直接给存储和固定的源，绕开 Context / PrivateSite。 */
    AppStore(SharedPreferences preferences, String source, String siteId) {
        this.source = source;
        this.context = null;
        this.fixedSite = siteId;
        this.preferences = preferences;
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
        if (fixedSite != null) return fixedSite;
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
        if (owner != null && !owner.isEmpty()) {
            copy.put("site", owner);
            // 入云记录 owner 已由 ownerOfRemote 校验为已知源：补 ledger 标记，
            // 否则 iOS/WebUI 写的私密记录（无 ledger）落盘后被 belongs 过滤、
            // 界面上看不见（issue #37 私密跨端「同步了但没有」）
            copy.put(LEDGER, LEDGER_V2);
        }
        return copy;
    }

    /**
     * 这条记录到底属不属于当前源。判不出来就当它不属于 —— 宁可少一条，绝不串一条。
     *
     * 判定顺序：
     * <ol>
     *   <li>封面域名：各家图床是自己的域，比任何字段都可靠，而且能纠正被旧版本
     *       盖错 {@code site} 的记录；</li>
     *   <li>记录里的 {@code site}；</li>
     *   <li>都判不出来 —— 不属于任何源（老数据、占位封面）。</li>
     * </ol>
     *
     * 这里绝不能「补写 site」。0.31.78 之前的版本在输出前把空 site 的记录一律
     * 盖成当前源，等于把别的源的记录永久洗成了自己的 —— 越修越串，正是这样来的。
     */
    private static boolean belongs(JSONObject item, String current) {
        if (current == null || current.isEmpty()) return true;
        String byCover = LedgerSplit.siteOfCover(item.optString("cover", ""));
        if (!byCover.isEmpty()) return byCover.equals(current);
        String declared = item.optString("site", "");
        return current.equals(declared) && item.optInt(LEDGER, 0) >= LEDGER_V2;
    }

    /**
     * 逐条体检所有「源桶」，把串进去的记录搬回它自己的桶，判不出归属的直接抹掉。
     *
     * 0.31.77 / 0.31.78 那两次都是「拆表」思路：只在升级后扫一遍旧表。可旧表早就被
     * 0.31.77 删掉了，拆出来的桶里躺着被盖章洗过的记录，之后永远没人再检查 —— 所以
     * 装完依旧一堆别的源。这里改成每次读片单前都体检一遍：数据在，就一定会被查。
     */
    private synchronized void sanitize() {
        if (!privateMode()) return;
        List<String> ids = siteIds();
        Set<String> all = new HashSet<>(preferences.getAll().keySet());
        Map<String, JSONObject> pending = new LinkedHashMap<>();
        boolean dirty = false;
        String scope = scoped("");
        for (String key : all) {
            // 只体检当前账户空间：别的账户的表不归这次管，也不能搬进来
            if (scope.isEmpty() ? key.startsWith("user:") : !key.startsWith(scope)) continue;
            String tail = key;
            if (tail.startsWith("user:")) {
                int cut = tail.indexOf(':', 5);
                if (cut < 0) continue;
                tail = tail.substring(cut + 1);
            }
            int at = tail.indexOf(BUCKET_SEP);
            if (at <= 0) continue;
            String base = tail.substring(0, at);
            String bucketSite = tail.substring(at + 1);
            boolean bookmarks = "bookmarks".equals(base);
            if (!bookmarks && !"progress".equals(base)) continue;
            if (!LedgerSplit.known(bucketSite, ids)) continue;

            JSONObject table = readObject(key);
            ArrayList<String> drop = new ArrayList<>();
            for (Iterator<String> rows = table.keys(); rows.hasNext();) {
                String rowKey = rows.next();
                JSONObject item = table.optJSONObject(rowKey);
                if (item == null) { drop.add(rowKey); dirty = true; continue; }
                String byCover = LedgerSplit.siteOfCover(item.optString("cover", ""));
                String declared = item.optString("site", "");
                String owner = !byCover.isEmpty() ? byCover : (LedgerSplit.known(declared, ids) ? declared : "");
                if (owner.isEmpty()) {
                    /*
                     * 两面都判不出：老数据里那种连封面都没有的裸记录。留着它就一定会
                     * 出现在某个源的片单里 —— 用户点进去必然是「打不开」。宁可清掉。
                     * 分表之后新写的记录带 ledger 标记，它们本来就没封面，留着。
                     */
                    if (item.optInt(LEDGER, 0) >= LEDGER_V2 && bucketSite.equals(declared)) continue;
                    drop.add(rowKey);
                    dirty = true;
                    continue;
                }
                if (owner.equals(bucketSite)) continue;
                drop.add(rowKey);
                dirty = true;
                JSONObject target = pending.get(base + BUCKET_SEP + owner);
                if (target == null) {
                    target = readObject(scoped(base + BUCKET_SEP + owner));
                    pending.put(base + BUCKET_SEP + owner, target);
                }
                try {
                    JSONObject moved = copy(item, owner);
                    if (bookmarks) moved.put("id", item.optString("id"));
                    target.put(bookmarks ? moved.optString("id") : rowKey, moved);
                } catch (Exception ignored) { }
            }
            if (!drop.isEmpty()) {
                for (String rowKey : drop) table.remove(rowKey);
                pending.put(tail, table);
            }
        }
        if (!dirty) return;
        SharedPreferences.Editor editor = preferences.edit();
        for (Map.Entry<String, JSONObject> entry : pending.entrySet()) editor.putString(scoped(entry.getKey()), entry.getValue().toString());
        editor.apply();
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
        if (!privateMode() || splitDone) return;
        Set<String> keys = preferences.getAll().keySet();
        ArrayList<String> legacy = new ArrayList<>();
        for (String name : LEDGERS) {
            for (String key : keys) {
                if (key.equals(name) || key.endsWith(":" + name)) legacy.add(key);
            }
        }
        if (legacy.isEmpty()) { splitDone = true; return; }
        /*
         * 先全部拆到内存再落盘：旧表可能同时存在「未登录」和「user:xxx:」两份，
         * 逐张写盘的话第二张读不到第一张刚写进去的东西，会互相覆盖。
         */
        Map<String, JSONObject> pending = new LinkedHashMap<>();
        for (String legacyKey : legacy) {
            String name = "";
            for (String candidate : LEDGERS) {
                if (legacyKey.equals(candidate) || legacyKey.endsWith(":" + candidate)) name = candidate;
            }
            if (!name.isEmpty()) splitFrom(legacyKey, name, pending);
        }
        SharedPreferences.Editor editor = preferences.edit();
        for (Map.Entry<String, JSONObject> entry : pending.entrySet()) editor.putString(entry.getKey(), entry.getValue().toString());
        for (String legacyKey : legacy) editor.remove(legacyKey);
        editor.apply();
        splitDone = true;
    }

    /**
     * 拆一张旧表到 pending（键是目标存储键）。
     *
     * legacyKey 可能是 {@code bookmarks}，也可能是 {@code user:abc:bookmarks}。拆出来的桶
     * 一律落到**当前活跃账户**的命名空间 —— 读取永远走 scoped()，写到别处等于没写。
     *
     * 这里不看任何「已经拆过」的标记，表还在就拆。0.31.77 第一版栽在这个标记上：
     * 标记按 activeUserId 存，而启动那一刻账号还没读出来（activeUserId 为空），于是只把
     * 未登录空间那张空表拆了一遍、打了个勾；真正的旧表躺在 {@code user:xxx:bookmarks}
     * 里原封不动，被当成当前源的片单整张读了出来 —— 五个源全在里面，所以看着还是全串。
     */
    private void splitFrom(String legacyKey, String name, Map<String, JSONObject> pending) {
        JSONObject old;
        try { old = new JSONObject(preferences.getString(legacyKey, "{}")); }
        catch (Exception broken) { return; }
        boolean stamps = name.startsWith("bookmarkDeleted") || name.startsWith("historyDeleted");
        Map<String, JSONObject> buckets = stamps ? LedgerSplit.stamps(old, siteIds()) : LedgerSplit.records(old, siteIds());
        for (Map.Entry<String, JSONObject> entry : buckets.entrySet()) {
            String target = scoped(ledgerOf(name, entry.getKey()));
            JSONObject merged = pending.get(target);
            if (merged == null) {
                merged = readObject(target);
                pending.put(target, merged);
            }
            JSONObject incoming = entry.getValue();
            for (Iterator<String> keys = incoming.keys(); keys.hasNext();) {
                String key = keys.next();
                try { merged.put(key, incoming.get(key)); } catch (Exception ignored) { }
            }
        }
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
        /* 写入即存可靠封面：详情 cover 常是带时效签名的 HEIC，归一化成 byteimg JPEG
           模板再落库，同步到其他端也不会是坏图（与 Pad 修法一致）。 */
        saved.put("cover", HongguoApi.normalizeCover(item.optString("cover")));
        String current = site();
        if (!current.isEmpty()) saved.put("site", current);
        // 374 预约收藏：未上线剧收藏时带上排期信息，收藏页能显预计上线、
        // 点进详情按分集判定预约态/可播态。
        if (item.optBoolean("upcoming", false)) saved.put("upcoming", true);
        if (item.optLong("schedulePublishTime", 0) > 0)
            saved.put("schedulePublishTime", item.optLong("schedulePublishTime", 0));
        if (!item.optString("episodeLabel", "").isEmpty())
            saved.put("episodeLabel", item.optString("episodeLabel", ""));
        saved.put(LEDGER, LEDGER_V2);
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
        item.put("cover", HongguoApi.normalizeCover(input.optString("cover")));
        item.put("position", Math.max(0, Math.min(position, duration)));
        item.put("duration", duration);
        item.put("completed", input.optBoolean("completed"));
        String current = site();
        if (!current.isEmpty()) item.put("site", current);
        item.put(LEDGER, LEDGER_V2);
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
        sanitize();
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
            if (item == null || !belongs(item, current)) continue;
            // 副本 + 补 site：前端按 site 精确过滤，老记录可能没这个字段。
            // 只补返回值，不写回表里 —— 落盘洗白正是前几版越修越串的原因。
            saved.add(copy(item, current));
        }
        Map<String, JSONObject> latestByWork = new LinkedHashMap<>();
        for (Iterator<String> keys = progress.keys(); keys.hasNext();) {
            JSONObject item = progress.optJSONObject(keys.next());
            if (item == null || !belongs(item, current)) continue;
            if (!item.optBoolean("completed") && item.optLong("position") <= 5000) continue;
            String id = item.optString("id");
            JSONObject previous = latestByWork.get(id);
            if (previous == null || item.optLong("updatedAt") > previous.optLong("updatedAt")) latestByWork.put(id, copy(item, current));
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
        sanitize();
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
        // 云端那份是老版本混传的，落地后再体检一次：判不出归属的一条都不留
        sanitize();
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
