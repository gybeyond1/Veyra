package com.veyra.gybeyond;

import com.hongguotv.core.ContentRepository;
import com.hongguotv.core.Signer;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.IOException;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Future;

/** Public website search covers both supported content kinds in one request. */
final class HongguoSearch {
    private static final int SITE_MAX_PAGES = 10;
    private static final int APP_MAX_PAGES = 4;
    /* 老电视探针降档（Gy 2026-12-15 取稳妥默认，搜索不卡优先；LEGACY 编译期常量，
       手机/TV/Pad 分支被 javac 折掉、行为不变）：
       结果驱动轮次 8→2、每轮补探系列 4→2、探针档位步长 5 季→10 季（只探 10/20/30…）、
       特殊篇探针 4 词→2 词（番外/特别篇）、初始逐季变体去掉冒号形态（查询数约减半）、
       并发池 6→3。代价：老电视长系列可能少补几季/番外，换搜索耗时与桥线程占用下降。 */
    private static final int PROBE_ROUNDS = Form.isLegacy() ? 2 : 8;
    private static final int PROBE_SERIES_MAX = Form.isLegacy() ? 2 : 4;
    private static final int PROBE_TIER_STEP = Form.isLegacy() ? 10 : 5;
    private static final java.util.concurrent.ExecutorService POOL =
            java.util.concurrent.Executors.newFixedThreadPool(Form.isLegacy() ? 3 : 6);
    private final OkHttpClient http;
    private final HongguoAppApi appApi;
    HongguoSearch(OkHttpClient http) { this.http = http; this.appApi = new HongguoAppApi(http); }
    private static final java.util.regex.Pattern SEASON_SUFFIX = java.util.regex.Pattern
            .compile("第\\s*([0-9零〇一二两兩三四五六七八九十百]+)\\s*([季部])[\\p{P}\\s]*$");

    /** 剥离"第N季/部"后缀得到剧名主体。无后缀原样返回。 */
    private static String seasonBase(String query) {
        java.util.regex.Matcher match = SEASON_SUFFIX.matcher(query);
        if (!match.find()) return query;
        String base = query.substring(0, match.start()).trim();
        while (!base.isEmpty()) {
            char c = base.charAt(base.length() - 1);
            if (!Character.isWhitespace(c) && Character.getType(c) != Character.START_PUNCTUATION
                    && Character.getType(c) != Character.END_PUNCTUATION
                    && Character.getType(c) != Character.OTHER_PUNCTUATION
                    && Character.getType(c) != Character.CONNECTOR_PUNCTUATION) break;
            base = base.substring(0, base.length() - 1).trim();
        }
        return base.isEmpty() ? query : base;
    }

    JSONObject search(String keyword) throws Exception { return search(keyword, false); }

    /* ============ 九宫格联想快路径 ============
       电视端按一个字母要等 7~10 秒的根因：suggest 请求走到这里被当成完整搜索，
       collectSite（翻页）+ collectApp（4 页）+ attachCredits + 出品方补全全套跑一遍。
       联想只需要「以这几个字母开头的剧名」，红果官方 /incent_resource/suggestion 单请求（原 /api/search/suggestion 已返回 200 空体，2026-12-14 实测）
       实测 0.1~0.8s 就能给全，前方再叠一层 5 分钟缓存，重复前缀直接内存命中。
       失败/没命中就返回空，候选区显示「没有匹配候选」，绝不降级成完整搜索。 */
    private static final java.util.LinkedHashMap<String, SuggestEntry> suggestCache = new java.util.LinkedHashMap<>();
    private static final long SUGGEST_TTL_MS = 5 * 60 * 1000;
    private static final int SUGGEST_MAX = 200;

    private static final class SuggestEntry {
        final long at;
        final JSONArray items;
        SuggestEntry(JSONArray items) { this.at = System.currentTimeMillis(); this.items = items; }
    }

    /** 轻量联想：单请求 + 5 分钟内存缓存，直接返回给电视九宫格候选。 */
    JSONObject searchSuggest(String keyword) throws Exception {
        String q = keyword == null ? "" : keyword.trim();
        if (q.isEmpty()) return new JSONObject().put("items", new JSONArray()).put("nextPage", JSONObject.NULL);
        synchronized (suggestCache) {
            SuggestEntry hit = suggestCache.get(q);
            if (hit != null && System.currentTimeMillis() - hit.at < SUGGEST_TTL_MS) {
                return new JSONObject().put("items", hit.items).put("nextPage", JSONObject.NULL);
            }
        }
        JSONArray items = suggestionItemsSingle(q);
        fillMissingCovers(items, null);
        synchronized (suggestCache) {
            suggestCache.put(q, new SuggestEntry(items));
            while (suggestCache.size() > SUGGEST_MAX) {
                java.util.Iterator<String> it = suggestCache.keySet().iterator();
                if (!it.hasNext()) break;
                it.next();
                it.remove();   /* LinkedHashMap 按插入顺序，淘汰最旧的一条 */
            }
        }
        return new JSONObject().put("items", items).put("nextPage", JSONObject.NULL);
    }

    /**
     * 搜索主路径：站点接口翻页 + App 接口补充，合并去重。
     *
     * 只用 App 接口（tab_type=11 短剧）会漏掉漫剧：那一格只放短剧，
     * 同名的漫剧（genre 205）全在别的 tab 里，界面上一部都看不到。
     * 站点接口一次给短剧和漫剧，还有 totalPages 可以老实翻页，所以以它为主。
     */
    JSONObject search(String keyword, boolean sequelLookup) throws Exception {
        keyword = keyword.trim();
        if (keyword.isEmpty()) return new JSONObject().put("items", new JSONArray()).put("nextPage", JSONObject.NULL);
        if (keyword.length() > 80) throw new IllegalArgumentException("搜索词过长");
        JSONArray merged = new JSONArray();
        Map<String, JSONObject> seen = new java.util.LinkedHashMap<>();
        /* donors：被标题过滤掉的同系列项不进结果，但封面可借给未上线项
           （搜全名时只有未上线项命中，已上线季全被过滤，donor 池是唯一封面来源，
           与后端 cgSearch 同策略） */
        List<JSONObject> donors = new ArrayList<>();
        Exception failure = null;
        /* 站点接口按页给 10 条、有 totalPages，而且短剧（203）和漫剧（205）在同一个结果里；
           App 接口只吃 tab_type=11 的短剧 tab，漏漫剧就是这么来的。
           两个都跑，站点为主、App 补充，按 series_id 去重。 */
        try {
            collectSite(keyword, merged, seen, donors);
        } catch (Exception error) {
            failure = error;
            android.util.Log.w("Veyra", "站点搜索失败：" + error);
        }
        try {
            collectApp(keyword, merged, seen, donors);
        } catch (Exception error) {
            if (failure == null) failure = error;
            android.util.Log.w("Veyra", "App 搜索失败：" + error);
        }
        /* 站点搜索接口实测 444、App 接口只吃短剧 tab：长系列正式搜索只回开头几季。
           联想接口单次上限 20 条，但按季号探针并集能拿全，所以正式搜索必须把
           联想穷举并进来补全，suggestionItems 以前是死代码没被调用。 */
        try {
            collectSuggestion(keyword, merged, seen, donors);
        } catch (Exception error) {
            if (failure == null) failure = error;
            android.util.Log.w("Veyra", "联想补全失败：" + error);
        }
        if (merged.length() == 0 && failure != null) throw failure;
        merged = dedupeByTitle(merged);
        fillOwnCovers(merged);
        fillMissingCovers(merged, donors);
        fillCategoryFromSiblings(merged);
        attachCredits(merged);
        return new JSONObject().put("items", merged).put("nextPage", JSONObject.NULL);
    }

    /**
     * 给结果补上制作方（author / media_id）。
     *
     * 光靠标题没法判断两条结果是不是同一部剧：同名真人短剧（genre 203）与漫剧
     * （genre 205）名字是包含关系，实际是两部作品 —— 按标题前缀合并就会把
     * 真人剧塞进漫剧系列里当第 1 季。
     * 制作方是署名，同一系列必然同一个 media_id，拿它当「能不能合并」的许可条件才靠谱。
     *
     * 详情接口一次吃 20 个 book_id，35 条结果两批并行就够；失败只是少了这个字段，
     * 前端会退回按标题判断，不影响搜索本身。
     */
    private void attachCredits(JSONArray items) {
        List<String> ids = new ArrayList<>();
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.optJSONObject(i);
            String id = item == null ? "" : item.optString("id");
            if (id.matches("[0-9]{1,30}")) ids.add(id);
        }
        if (ids.isEmpty()) return;
        List<Future<Map<String, JSONObject>>> futures = new ArrayList<>();
        for (int from = 0; from < ids.size(); from += 20) {
            final List<String> batch = new ArrayList<>(ids.subList(from, Math.min(ids.size(), from + 20)));
            futures.add(POOL.submit(new java.util.concurrent.Callable<Map<String, JSONObject>>() {
                @Override public Map<String, JSONObject> call() throws Exception { return HongguoApi.credits(batch); }
            }));
        }
        Map<String, JSONObject> credits = new java.util.LinkedHashMap<>();
        for (Future<Map<String, JSONObject>> future : futures) {
            try { credits.putAll(future.get(3, java.util.concurrent.TimeUnit.SECONDS)); }
            catch (Exception ignored) { }
        }
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.optJSONObject(i);
            JSONObject credit = item == null ? null : credits.get(item.optString("id"));
            if (credit == null) continue;
            String media = credit.optString("mediaId", "");
            String author = credit.optString("name", "").trim();
            try {
                if (media.matches("[1-9][0-9]{0,29}")) item.put("mediaId", media);
                if (!author.isEmpty()) item.put("author", author);
            } catch (Exception ignored) { }
        }
    }

    /** 站点搜索一页；totalPages / hasMore 都在响应里，可以老实翻页。 */
    private JSONObject sitePage(String query, int page) throws Exception {
        Request request = new Request.Builder()
                .url("https://hongguoduanju.com/api/search/result?query=" + Signer.Companion.encode(query)
                        + "&page=" + page + "&page_size=20")
                .header("User-Agent", "Mozilla/5.0")
                .header("Referer", "https://hongguoduanju.com/")
                .header("Accept", "application/json").build();
        try (Response response = http.newCall(request).execute()) {
            if (!response.isSuccessful() || response.body() == null) throw new IOException("搜索暂时无法连接，请重试");
            return new JSONObject(response.body().string());
        }
    }

    /**
     * 站点搜索：先拿第 1 页读出 totalPages，再把剩下几页并行拉回来。
     * 结果是模糊匹配（会掺进无关推荐），
     * 所以页数上限按「够把标题匹配的都翻出来」定，不追到第 21 页。
     */
    private void collectSite(String query, JSONArray out, Map<String, JSONObject> seen, List<JSONObject> donors) throws Exception {
        JSONObject first = sitePage(query, 1);
        int pages = Math.min(Math.max(1, first.optInt("totalPages", 1)), SITE_MAX_PAGES);
        List<JSONObject> responses = new ArrayList<>();
        responses.add(first);
        if (pages > 1) {
            List<Future<JSONObject>> futures = new ArrayList<>();
            for (int page = 2; page <= pages; page++) {
                final int target = page;
                futures.add(POOL.submit(new java.util.concurrent.Callable<JSONObject>() {
                    @Override public JSONObject call() throws Exception { return sitePage(query, target); }
                }));
            }
            for (Future<JSONObject> future : futures) {
                try { responses.add(future.get()); } catch (Exception ignored) { }
            }
        }
        for (JSONObject response : responses) {
            try { merge(parse(response, query, false), out, seen, donors); } catch (Exception ignored) { }
        }
    }

    /** App 接口：只吃短剧 tab，页数少，纯补充站点漏掉的条目。 */
    private void collectApp(String keyword, JSONArray out, Map<String, JSONObject> seen, List<JSONObject> donors) throws Exception {
        for (int page = 1; page <= APP_MAX_PAGES; page++) {
            JSONObject one = HongguoApi.search(keyword, page);
            JSONArray rows = one.optJSONArray("items");
            int added = 0;
            for (int i = 0; rows != null && i < rows.length(); i++) {
                JSONObject item = rows.optJSONObject(i);
                String id = item == null ? "" : item.optString("id");
                if (id.isEmpty()) continue;
                if (!item.optString("cover").isEmpty()) donors.add(item);
                JSONObject prev = seen.get(id);
                if (prev != null) { mergeSearchItem(prev, item); continue; }
                seen.put(id, item);
                out.put(item);
                added++;
            }
            /* 接口忽略 offset 时会反复回同一批，added == 0 兜住，不会空转。 */
            if (one.optInt("rawCount", 0) <= 0 || added == 0) break;
        }
    }

    private static void merge(JSONObject page, JSONArray out, Map<String, JSONObject> seen, List<JSONObject> donors) {
        JSONArray items = page.optJSONArray("items");
        for (int i = 0; items != null && i < items.length(); i++) {
            JSONObject item = items.optJSONObject(i);
            String id = item == null ? "" : item.optString("id");
            if (id.isEmpty()) continue;
            if (!item.optString("cover").isEmpty()) donors.add(item);
            JSONObject prev = seen.get(id);
            if (prev != null) { mergeSearchItem(prev, item); continue; }
            seen.put(id, item);
            out.put(item);
        }
    }

    /** 同 id 多路结果合并：先入项字段为空时用后到项补齐（与后端 cgMergeSearchItem 同策略）。
     *  主结果接口常先给出无封面版，联想/App 补充后到带封面，去重直接丢弃会全是占位图。 */
    private static void mergeSearchItem(JSONObject dst, JSONObject src) {
        if (dst == null || src == null) return;
        for (String k : new String[] { "cover", "description", "category", "title", "albumId" }) {
            if (dst.optString(k).isEmpty() && !src.optString(k).isEmpty()) {
                try { dst.put(k, src.optString(k)); } catch (Exception ignored) { }
            }
        }
        if (dst.optInt("seasonIndex", 0) <= 0 && src.optInt("seasonIndex", 0) > 0) {
            try { dst.put("seasonIndex", src.optInt("seasonIndex", 0)); } catch (Exception ignored) { }
        }
        /* 同一剧一路说待上线、一路已可播：以可播为准，清 upcoming，
           episodeLabel 的「待上线」换成可播那路的标签（可播路没标签就清掉，
           别留着「待上线」误导前端）。两路都待上线/都可播则不动。 */
        boolean dstUpcoming = dst.optBoolean("upcoming");
        boolean srcUpcoming = src.optBoolean("upcoming");
        if (dstUpcoming != srcUpcoming) {
            String playableLabel = dstUpcoming ? src.optString("episodeLabel")
                    : dst.optString("episodeLabel");
            try {
                dst.put("upcoming", false);
                if ("待上线".equals(dst.optString("episodeLabel"))
                        || dst.optString("episodeLabel").isEmpty()) {
                    dst.put("episodeLabel", "待上线".equals(playableLabel) ? "" : playableLabel);
                }
            } catch (Exception ignored) { }
        }
        for (String k : new String[]{"schedulePublishTime", "subscribeNum"}) {
            if (dst.optLong(k, 0) <= 0 && src.optLong(k, 0) > 0) {
                try { dst.put(k, src.optLong(k, 0)); } catch (Exception ignored) { }
            }
        }
        if (dst.optString("subInfo").isEmpty() && !src.optString("subInfo").isEmpty()) {
            try { dst.put("subInfo", src.optString("subInfo")); } catch (Exception ignored) { }
        }
        /* episodeLabel 单独处理：已上线项不能被后到的「待上线」污染 */
        if (dst.optString("episodeLabel").isEmpty() && !src.optString("episodeLabel").isEmpty()
                && (dst.optBoolean("upcoming") || !"待上线".equals(src.optString("episodeLabel")))) {
            try { dst.put("episodeLabel", src.optString("episodeLabel")); } catch (Exception ignored) { }
        }
        JSONArray dstTags = dst.optJSONArray("tags"), srcTags = src.optJSONArray("tags");
        if ((dstTags == null || dstTags.length() == 0) && srcTags != null && srcTags.length() > 0) {
            try { dst.put("tags", srcTags); } catch (Exception ignored) { }
        }
    }

    /** 标题键：归一 seasonBase + 季号；无季号用归一全名（番外/单季剧按全名对）。
     *  季号先认标题后缀「第N季/部」（现有 seasonNumber），标题没写再认 seasonIndex 字段；
     *  标题尾巴的「（全N集）」先剥掉再解析，不然后缀季号认不出来。
     *  不同季季号不同、键不同，不会误并；无季号的「剧名」与「剧名第一季」键也不同，
     *  不猜它就是第一季。归一除空白/大小写外再去标点，冒号/书名号形态差异不挡合并。 */
    private static String titleKey(JSONObject item) {
        String title = item == null ? "" : item.optString("title").trim();
        if (title.isEmpty()) return "";
        String cleaned = title.replaceAll("[（(【\\[]?[全共]?\\s*[0-9]{1,4}\\s*集[)）】\\]]?\\s*$", "");
        int season = seasonNumber(cleaned);
        if (season <= 0) season = item.optInt("seasonIndex", 0);
        String base = season > 0 ? seasonBase(cleaned) : cleaned;
        String key = normalize(base).replaceAll("[\\p{P}\\p{Z}]", "");
        if (key.isEmpty()) return "";
        return season > 0 ? key + "|" + season : key;
    }

    /** 最终结果按标题键去重：同季的待上线项与可播项常是两个 id（联想给预约 id、
     *  站点/App 给正式 id），只按 id 去重会同屏出现一可播一待上线两张卡。
     *  同键保留一条：可播优先替代 upcoming（位置不变，字段用 mergeSearchItem 互补），
     *  其余情况先到优先、后到只补空字段。两条 category 都已知且不同（同名真人/漫剧）
     *  视为两部作品不合并；category 未知（联想项）不挡合并。 */
    private static JSONArray dedupeByTitle(JSONArray items) {
        List<JSONObject> kept = new ArrayList<>();
        List<String> keys = new ArrayList<>();
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.optJSONObject(i);
            if (item == null) continue;
            String key = titleKey(item);
            int at = -1;
            if (!key.isEmpty()) {
                for (int j = 0; j < kept.size(); j++) {
                    if (!key.equals(keys.get(j))) continue;
                    String a = kept.get(j).optString("category");
                    String b = item.optString("category");
                    if (!a.isEmpty() && !b.isEmpty() && !a.equals(b)) continue;
                    at = j;
                    break;
                }
            }
            if (at < 0) {
                kept.add(item);
                keys.add(key);
                continue;
            }
            JSONObject prev = kept.get(at);
            if (prev.optBoolean("upcoming") && !item.optBoolean("upcoming")) {
                mergeSearchItem(item, prev);
                kept.set(at, item);
            } else {
                mergeSearchItem(prev, item);
            }
        }
        JSONArray out = new JSONArray();
        for (JSONObject item : kept) out.put(item);
        return out;
    }

    /** 未上线项上游 video_data 为空、根本不给封面，详情接口也 unavailable 无封面；
     *  同系列已上线季有封面，按标题最长公共前缀借一张（与后端 cgFillMissingCovers 同策略）。
     *  只借同系列（公共前缀够长），借不到保持空、客户端显示首字占位，不乱配图。
     *  donors 为被过滤掉的同系列项（不进结果、只借封面），可为 null。 */

    /** 未上线项联想行 video_data 为空无封面，但 video_detail 有本剧真实封面：
     *  先逐项补本剧封面，借同系列封面只作拿不到时的兜底，不得张冠李戴。 */
    private void fillOwnCovers(JSONArray items) {
        java.util.List<java.util.concurrent.Future<?>> futures = new java.util.ArrayList<>();
        for (int i = 0; i < items.length(); i++) {
            final JSONObject it = items.optJSONObject(i);
            if (it == null || !it.optString("cover").isEmpty()) continue;
            futures.add(POOL.submit(new Runnable() {
                @Override public void run() {
                    try {
                        JSONObject info = appApi.fetch(it.optString("id"));
                        if (info != null && !info.optString("series_cover").isEmpty()) {
                            it.put("cover", info.optString("series_cover"));
                        }
                    } catch (Exception ignored) { }
                }
            }));
        }
        for (java.util.concurrent.Future<?> f : futures) { try { f.get(); } catch (Exception ignored) { } }
    }

    private static void fillMissingCovers(JSONArray items, List<JSONObject> donors) {
        List<JSONObject> pool = new ArrayList<>();
        for (int i = 0; i < items.length(); i++) {
            JSONObject it = items.optJSONObject(i);
            if (it != null) pool.add(it);
        }
        if (donors != null) pool.addAll(donors);
        for (int i = 0; i < items.length(); i++) {
            JSONObject it = items.optJSONObject(i);
            if (it == null || !it.optString("cover").isEmpty()) continue;
            int[] title = normalize(it.optString("title")).codePoints().toArray();
            if (title.length < 4) continue;
            String baseText = normalize(seasonBase(it.optString("title")));
            int base = baseText.codePointCount(0, baseText.length());
            int bestScore = 0;
            String bestCover = "";
            for (JSONObject donor : pool) {
                String cover = donor.optString("cover");
                if (cover.isEmpty() || donor.optString("id").equals(it.optString("id"))) continue;
                int[] dt = normalize(donor.optString("title")).codePoints().toArray();
                int n = 0;
                while (n < title.length && n < dt.length && title[n] == dt[n]) n++;
                /* 公共前缀须覆盖较短标题的季名基底，或本身足够长，才算同系列 */
                String donorBase = normalize(seasonBase(donor.optString("title")));
                int dbase = donorBase.codePointCount(0, donorBase.length());
                if (n < 6 && n < Math.min(base, dbase)) continue;
                int score = n * 10;
                if (!donor.optBoolean("upcoming")) score += 5;
                if (donor.optString("episodeLabel").startsWith("全")) score += 3;
                if (score > bestScore) { bestScore = score; bestCover = cover; }
            }
            if (!bestCover.isEmpty()) {
                try { it.put("cover", bestCover); } catch (Exception ignored) { }
            }
        }
    }

    private static final String[] CN_NUM = { "一", "二", "三", "四", "五", "六", "七", "八", "九", "十" };

    /** 联想接口查询集：宽词 + 主体第 + 主体季 + 各"第N季" + 冒号"：第N季"（N=1..10）。
     *  实测单次返回不稳定、部分查询偶发 500，且个别季的长集版需带冒号变体
     *  （"剧名：N季"）才返回——穷举组合覆盖两种命名形态。 */
    private static java.util.LinkedHashSet<String> suggestionQueries(String base) {
        java.util.LinkedHashSet<String> queries = new java.util.LinkedHashSet<>();
        queries.add(base);
        if (base.length() <= 8) {
            queries.add(base + "第");
            queries.add(base + "季");
        }
        for (String n : CN_NUM) {
            if (base.length() + n.length() + 3 <= 12) {
                queries.add(base + "第" + n + "季");
                if (!Form.isLegacy()) queries.add(base + "：" + n + "季");
            }
        }
        /* 长剧名（>9 字）逐季变体查询串太长、联想窗口又只有 20 条，只靠原词必然截断
           长系列。先发前沿探针（5/10/15/20 季）+ 特殊篇探针探明系列规模，
           更大季号由结果驱动轮次按已见最大季号自适应外推，不预设系列总季数。
           短剧名已有逐季变体，不重复加。 */
        if (base.length() > 9) {
            for (int t : probeTiers(15)) queries.add(base + "第" + chineseNumber(t) + "季");
            for (String w : SPECIAL_PROBES) queries.add(base + w);
        }
        return queries;
    }

    /** 联想穷举补全：只收标题含剧名主体的条目，按 id 并入正式结果。
     *  第二阶段结果驱动补探针：短词不触发长名探针，但结果里会出现多个系列
     *  （主系列/各篇章子系列），各系列被联想 20 条窗口截断、
     *  番外/预约也不在内。看结果识别系列基名（同基名 ≥2 条且有显式季号），只对
     *  与查询词匹配、条数最多的前 4 个系列按完整基名补季号+番外探针；无系列的
     *  普通短词不发额外请求。探针档位按已见最大季号收（≤max+5），已发不重复；
     *  补完最大季号长高时下一轮多一档（最多两轮）。与 server/hongguo-content.js 同策略。 */
    private void collectSuggestion(String keyword, JSONArray out, Map<String, JSONObject> seen, List<JSONObject> donors) throws Exception {
        String base = seasonBase(keyword);
        String needle = normalize(base);
        java.util.LinkedHashSet<String> sent = suggestionQueries(base);
        mergeSuggestion(suggestionItems(sent), needle, null, out, seen, donors);
        /* 结果驱动轮次：每轮按已见最大季号外推一档探针，直到探针不再带来新条目
           或触熔断。轮数上限只是防失控，正常系列 1~3 轮收敛。 */
        for (int round = 0; round < PROBE_ROUNDS; round++) {
            SeriesProbes probe = seriesProbeQueries(out, needle, sent);
            if (probe.queries.isEmpty()) break;
            sent.addAll(probe.queries);
            int before = out.length();
            mergeSuggestion(suggestionItems(probe.queries), needle, probe.bases, out, seen, donors);
            if (out.length() == before) break;
        }
    }

    private static void mergeSuggestion(JSONArray items, String needle,
                                        java.util.List<String> onlyBases, JSONArray out,
                                        Map<String, JSONObject> seen, List<JSONObject> donors) {
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.optJSONObject(i);
            if (item == null) continue;
            String id = item.optString("id");
            if (id.isEmpty()) continue;
            if (!item.optString("cover").isEmpty()) donors.add(item);
            JSONObject prev = seen.get(id);
            if (prev != null) { mergeSearchItem(prev, item); continue; }
            String title = normalize(item.optString("title"));
            if (!needle.isEmpty() && !title.contains(needle)) continue;
            if (onlyBases != null) {
                /* 只收属于被补系列的条目：同基名，或以基名开头的预约/番外（无季号后缀） */
                boolean belongs = false;
                for (String b : onlyBases) {
                    String nb = normalize(b);
                    if (normalize(seasonBase(item.optString("title"))).equals(nb)
                            || (title.startsWith(nb) && (item.optBoolean("upcoming")
                                || specialRemainder(title.substring(nb.length()))))) { belongs = true; break; }
                }
                if (!belongs) continue;
            }
            seen.put(id, item);
            out.put(item);
        }
    }

    private static final class SeriesProbes {
        final java.util.List<String> bases = new ArrayList<>();
        final java.util.LinkedHashSet<String> queries = new java.util.LinkedHashSet<>();
    }

    private static SeriesProbes seriesProbeQueries(JSONArray items, String needle, Set<String> sent) {
        Map<String, int[]> groups = new java.util.LinkedHashMap<>(); // base -> [count, explicit, maxSeason, first]
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.optJSONObject(i);
            if (item == null) continue;
            String base = seasonBase(item.optString("title"));
            if (!normalize(base).contains(needle)) continue;
            int season = seasonNumber(item.optString("title"));
            int[] g = groups.get(base);
            if (g == null) { g = new int[] { 0, 0, 0, i }; groups.put(base, g); }
            g[0]++;
            if (season > 0) { g[1]++; g[2] = Math.max(g[2], season); }
        }
        java.util.List<Map.Entry<String, int[]>> picked = new ArrayList<>();
        for (Map.Entry<String, int[]> e : groups.entrySet()) {
            if (e.getValue()[0] >= 2 && e.getValue()[1] >= 1) picked.add(e);
        }
        picked.sort((a, b) -> a.getValue()[0] != b.getValue()[0]
                ? Integer.compare(b.getValue()[0], a.getValue()[0])
                : Integer.compare(a.getValue()[3], b.getValue()[3]));
        if (picked.size() > PROBE_SERIES_MAX) picked = picked.subList(0, PROBE_SERIES_MAX);
        SeriesProbes probe = new SeriesProbes();
        for (Map.Entry<String, int[]> e : picked) {
            probe.bases.add(e.getKey());
            for (int t : probeTiers(e.getValue()[2])) {
                probe.queries.add(e.getKey() + "第" + chineseNumber(t) + "季");
            }
            for (String w : SPECIAL_PROBES) probe.queries.add(e.getKey() + w);
        }
        probe.queries.removeAll(sent);
        return probe;
    }

    /** 通用中文数字解析：一~九、两、十、百组合（如一百零一、一百一十），不设季数上限。 */
    private static int cnNumber(String raw) {
        if (raw == null || raw.isEmpty()) return 0;
        if (raw.matches("[0-9]+")) return Integer.parseInt(raw);
        String digits = "零一二三四五六七八九";
        int total = 0, current = 0;
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (c == '两' || c == '兩') { current = 2; continue; }
            int d = digits.indexOf(c);
            if (d >= 0) { current = d; continue; }
            if (c == '十') { total += (current == 0 ? 1 : current) * 10; current = 0; continue; }
            if (c == '百') { total += (current == 0 ? 1 : current) * 100; current = 0; continue; }
            return 0;
        }
        return total + current;
    }

    /** 通用中文数字生成（探针档位用），支持任意正整数。 */
    private static String chineseNumber(int n) {
        String[] d = { "零", "一", "二", "三", "四", "五", "六", "七", "八", "九" };
        if (n < 10) return d[n];
        if (n < 100) return (n / 10 == 1 ? "" : d[n / 10]) + "十" + (n % 10 == 0 ? "" : d[n % 10]);
        int rest = n % 100;
        return d[n / 100] + "百" + (rest == 0 ? "" : (rest < 10 ? "零" + d[rest] : chineseNumber(rest)));
    }

    /* 探针安全上限：防异常数据把请求打爆的熔断值，不是业务季数上限；
       档位由已见最大季号自适应外推，正常系列远在熔断内。 */
    private static final int PROBE_SEASON_CAP = 200;
    private static final String[] SPECIAL_PROBES = Form.isLegacy()
            ? new String[] { "番外", "特别篇" } : new String[] { "番外", "外传", "前传", "特别篇" };

    /** 每 5 季一档的探针季号：5,10,15,… 一直外推到 maxSeason+5（熔断 200）。 */
    private static java.util.List<Integer> probeTiers(int maxSeason) {
        java.util.List<Integer> tiers = new ArrayList<>();
        for (int t = PROBE_TIER_STEP; t <= Math.min(maxSeason + PROBE_TIER_STEP, PROBE_SEASON_CAP); t += PROBE_TIER_STEP) tiers.add(t);
        return tiers;
    }

    /** 标题余部是否像特殊篇副题（番外/外传/前传/特别/续集/终章/完结篇等通用词表，
     *  或短副题且不以篇/传/纪/录结尾、不以之开头——后者多是子系列命名）。 */
    private static boolean specialRemainder(String remainder) {
        if (remainder == null || remainder.isEmpty()) return false;
        for (String w : new String[] { "番外", "外传", "前传", "特别", "续集", "终章", "完结" }) {
            if (remainder.contains(w)) return true;
        }
        return remainder.length() <= 10 && !remainder.startsWith("之")
                && !remainder.endsWith("篇") && !remainder.endsWith("传")
                && !remainder.endsWith("纪") && !remainder.endsWith("录");
    }

    private static int seasonNumber(String title) {
        java.util.regex.Matcher match = SEASON_SUFFIX.matcher(title == null ? "" : title);
        return match.find() ? cnNumber(match.group(1)) : 0;
    }

    /** 联想条目没有 genre/category，同系列已有条目是什么形态就继承什么，
     *  否则前端归并会把同一系列拆成 short/any 两组。 */
    private static void fillCategoryFromSiblings(JSONArray items) {
        Map<String, String> byBase = new java.util.HashMap<>();
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.optJSONObject(i);
            if (item == null) continue;
            String category = item.optString("category", "");
            if (!category.isEmpty()) {
                byBase.putIfAbsent(normalize(seasonBase(item.optString("title"))), category);
            }
        }
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.optJSONObject(i);
            if (item == null || !item.optString("category", "").isEmpty()) continue;
            String category = byBase.get(normalize(seasonBase(item.optString("title"))));
            if (category != null) {
                try { item.put("category", category); } catch (Exception ignored) { }
            }
        }
    }

    /** 九宫格联想专用：只打一个原始 query，不拼「第/季」变体（拼音首字母 jbxp 拼了反而查不到），
     *  单请求实测 0.1~0.8s。纯字母是拼音匹配，标题是汉字，不做 contains 过滤。 */
    private JSONArray suggestionItemsSingle(String query) throws Exception {
        Request request = new Request.Builder()
                .url("https://hongguoduanju.com/incent_resource/suggestion?app_id=8662&query="
                        + Signer.Companion.encode(query) + "&count=8")
                .header("User-Agent", "Mozilla/5.0")
                .header("Referer", "https://hongguoduanju.com/")
                .header("Accept", "application/json").build();
        JSONArray items = new JSONArray();
        try (Response response = http.newCall(request).execute()) {
            if (!response.isSuccessful() || response.body() == null) return items;
            JSONObject json = new JSONObject(response.body().string());
            JSONArray list = json.optJSONArray("suggest_list");
            if (list == null) list = json.optJSONArray("suggestionList");
            for (int i = 0; list != null && i < list.length(); i++) {
                JSONObject record = list.optJSONObject(i);
                if (record == null || !"short_play_name".equals(record.optString("word_type"))) continue;
                JSONObject video = record.optJSONObject("video_data");
                String id = video == null ? "" : video.optString("series_id");
                if (id.isEmpty() || !id.matches("[0-9]{1,30}")) continue;
                String title = record.optString("name");
                if (title.isEmpty() && video != null) title = video.optString("series_title");
                JSONArray tags = new JSONArray();
                if (video != null) {
                    JSONArray cats = video.optJSONArray("category_list");
                    for (int j = 0; cats != null && j < cats.length() && tags.length() < 5; j++) {
                        String n = cats.optJSONObject(j).optString("name");
                        if (!n.isEmpty()) tags.put(n);
                    }
                }
                JSONObject built = new JSONObject().put("id", id).put("title", title)
                        .put("cover", HongguoApi.coverOf(video))
                        .put("description", video == null ? "" : video.optString("series_intro"))
                        .put("episodeLabel", video == null ? "" : video.optString("episode_right_text"))
                        .put("category", "").put("score", "").put("tags", tags);
                JSONObject prev = null;
                for (int k = 0; k < items.length(); k++) {
                    JSONObject old = items.optJSONObject(k);
                    if (old != null && id.equals(old.optString("id"))) { prev = old; break; }
                }
                if (prev == null) items.put(built); else mergeSearchItem(prev, built);
            }
        }
        return items;
    }

    /** 红果联想接口（hongguoduanju.com/incent_resource/suggestion?app_id=8662，原 /api/search/suggestion 已空体下线）：
     *  按 suggestionQueries 穷举并行合并，suggestionList 过滤短剧名类型。
     *  覆盖搜索接口漏掉的全集版（341 集版第三季、100 集版第二季）。 */
    private JSONArray suggestionItems(java.util.LinkedHashSet<String> queries) throws Exception {
        final java.util.LinkedHashMap<String, JSONObject> seen = new java.util.LinkedHashMap<>();
        java.util.List<java.util.concurrent.Future<?>> futures = new java.util.ArrayList<>();
        for (final String q : queries) {
            futures.add(POOL.submit(new Runnable() {
                @Override public void run() {
                    Request request = new Request.Builder()
                            .url("https://hongguoduanju.com/incent_resource/suggestion?app_id=8662&query="
                                    + Signer.Companion.encode(q) + "&count=50")
                            .header("User-Agent", "Mozilla/5.0")
                            .header("Referer", "https://hongguoduanju.com/")
                            .header("Accept", "application/json").build();
                    try (Response response = http.newCall(request).execute()) {
                        if (!response.isSuccessful() || response.body() == null) return;
                        JSONObject json = new JSONObject(response.body().string());
                        JSONArray list = json.optJSONArray("suggest_list");
            if (list == null) list = json.optJSONArray("suggestionList");
                        synchronized (seen) {
                            for (int i = 0; list != null && i < list.length(); i++) {
                                JSONObject record = list.optJSONObject(i);
                                if (record == null || !"short_play_name".equals(record.optString("word_type"))) continue;
                                JSONObject video = record.optJSONObject("video_data");
                                String id = video == null ? "" : video.optString("series_id");
                                /* 预约/番外条目 video_data 是空的，id 放在 keyword 里
                                   （预约季/番外常见这种形态），不兜底就永远搜不到。 */
                                boolean upcoming = id.isEmpty();
                                if (upcoming) id = record.optString("keyword");
                                if (id.isEmpty() || !id.matches("[0-9]{1,30}")) continue;
                                String title = record.optString("name");
                                if (title.isEmpty() && video != null) title = video.optString("series_title");
                                JSONArray tags = new JSONArray();
                                if (video != null) {
                                    JSONArray cats = video.optJSONArray("category_list");
                                    for (int j = 0; cats != null && j < cats.length() && tags.length() < 5; j++) {
                                        String n = cats.optJSONObject(j).optString("name");
                                        if (!n.isEmpty()) tags.put(n);
                                    }
                                }
                                JSONObject built = new JSONObject().put("id", id).put("title", title)
                                        .put("cover", HongguoApi.coverOf(video))
                                        .put("description", video == null ? "" : video.optString("series_intro"))
                                        .put("episodeLabel", upcoming ? "待上线"
                                                : (video == null ? "" : video.optString("episode_right_text")))
                                        .put("upcoming", upcoming)
                                        .put("category", "").put("score", "").put("tags", tags);
                                JSONObject prev = seen.get(id);
                                if (prev == null) seen.put(id, built); else mergeSearchItem(prev, built);
                            }
                        }
                    } catch (Exception ignored) { }
                }
            }));
        }
        for (java.util.concurrent.Future<?> f : futures) { try { f.get(); } catch (Exception ignored) { } }
        JSONArray items = new JSONArray();
        for (JSONObject it : seen.values()) items.put(it);
        return items;
    }
    private static String normalize(String text) { return text.replaceAll("\\s+", "").toLowerCase(Locale.ROOT); }

    /** 并行补齐红果官方系列键（albumId/seasonIndex）：同一 related_album_id 即官方同系列，
     *  season_index 为官方季序号。App 接口失败时该项不带字段，前端按 albumId 存在才分组。 */
    private JSONObject decorate(JSONObject result) {
        JSONArray items = result.optJSONArray("items");
        if (items == null || items.length() == 0) return result;
        java.util.List<java.util.concurrent.Future<?>> futures = new java.util.ArrayList<>();
        for (int i = 0; i < items.length(); i++) {
            final int index = i;
            futures.add(POOL.submit(new Runnable() {
                @Override public void run() {
                    try {
                        JSONObject it = items.optJSONObject(index);
                        if (it == null) return;
                        JSONObject info = appApi.fetch(it.optString("id"));
                        if (info == null) return;
                        it.put("albumId", info.optString("album_id"));
                        it.put("seasonIndex", info.optInt("season_index", 0));
                        /* 未上线项联想行 video_data 为空无封面，但 video_detail 有本剧真实封面；
                           优先填本剧封面，借同系列封面只作拿不到时的兜底，不得张冠李戴。 */
                        if (it.optString("cover").isEmpty() && !info.optString("series_cover").isEmpty()) {
                            it.put("cover", info.optString("series_cover"));
                        }
                    } catch (Exception ignored) { }
                }
            }));
        }
        for (java.util.concurrent.Future<?> f : futures) { try { f.get(); } catch (Exception ignored) { } }
        return result;
    }
    static JSONObject parse(JSONObject section, String keyword) throws Exception { return parse(section, keyword, false); }
    private static String normalized(String value, boolean sequelLookup) {
        return sequelLookup ? normalize(value).replaceAll("[\\p{P}\\p{Z}]", "") : normalize(value);
    }
    private static JSONObject parse(JSONObject section, String keyword, boolean sequelLookup) throws Exception {
        if (!section.optBoolean("isSuccess", true)) throw new IOException("搜索服务暂不可用，请重试");
        JSONArray rows = section.getJSONArray("searchList"), items = new JSONArray();
        Set<String> ids = new HashSet<>();
        String query = normalized(keyword, sequelLookup);
        for (int i = 0; i < rows.length(); i++) {
            JSONObject row = rows.optJSONObject(i), video = row == null ? null : row.optJSONObject("video_data");
            if (video == null) continue;
            String id = video.optString("series_id"), title = video.optString("series_title", row.optString("name"));
            String genre = video.optString("genre");
            String type = "203".equals(genre) ? "short" : "205".equals(genre) ? "comic" : "";
            // The website may append unrelated recommendations; never present them as matches.
            if (type.isEmpty() || !id.matches("[0-9]{1,30}") || !normalized(title, sequelLookup).contains(query) || !ids.add(id)) continue;
            JSONArray tags = new JSONArray(), categories = video.optJSONArray("category_list");
            if (categories != null) for (int j = 0; j < categories.length(); j++) {
                JSONObject category = categories.optJSONObject(j);
                if (category != null && !category.optString("name").isEmpty()) tags.put(category.optString("name"));
            }
            items.put(new JSONObject().put("id", id).put("title", title).put("cover", HongguoApi.coverOf(video))
                    .put("description", video.optString("series_intro")).put("episodeLabel", video.optString("episode_right_text"))
                    .put("category", type).put("score", "").put("tags", tags));
        }
        return new JSONObject().put("items", items).put("nextPage", JSONObject.NULL);
    }
}
