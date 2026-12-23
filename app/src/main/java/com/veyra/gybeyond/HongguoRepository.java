package com.veyra.gybeyond;

import android.util.Base64;
import com.hongguotv.core.CatalogPage;
import com.hongguotv.core.ContentRepository;
import com.hongguotv.core.ContentType;
import com.hongguotv.core.Detail;
import com.hongguotv.core.RankPosition;
import com.hongguotv.core.Series;
import com.hongguotv.core.StreamInfo;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import org.json.JSONArray;
import org.json.JSONObject;
import android.util.LruCache;

final class HongguoRepository {
    private final ContentRepository upstream = new ContentRepository(new OkHttpClient(), System::currentTimeMillis);
    /*
     * 详情/播放地址缓存必须是「进程级」的。
     *
     * 之前挂在实例上：MainActivity 里一个 HongguoRepository，PlayerActivity 每次又 new 一个，
     * 于是详情页辛苦预热好的播放地址，进播放页后新实例的缓存是空的，又去重新签名取流 ——
     * 拿到的是带新签名参数的新 URL，HongguoPlayback 池里按旧 URL 预热好的实例直接作废。
     * 表现就是「刚看过这一集，退出去再点进来还是要等」。
     */
    /* 封面磁盘缓存用的应用上下文：在 MainActivity.onCreate 里设置一次（进程级）。
       HongguoDirect.context() 在本工程里从未 init，拿不到 Context，所以单独存一份。 */
    private static volatile android.content.Context appContext;
    static void setContext(android.content.Context context) {
        if (context != null) appContext = context.getApplicationContext();
    }

    private static final LruCache<String, Detail> details = new LruCache<>(32);
    /** 各层详情分别拿到几集（只给空态诊断用，不进正常页面）。 */
    private static final java.util.Map<String, String> detailNotes =
            new java.util.concurrent.ConcurrentHashMap<>();
    private final HongguoGenres genres = new HongguoGenres(upstream.getHttp());
    private final HongguoSearch search = new HongguoSearch(upstream.getHttp());
    private final HongguoRandomFeed randomFeed = new HongguoRandomFeed(upstream.getHttp());
    /** 网页详情 404 时的兜底接口（不走网页，直接用 App 协议拿分集）。 */
    private final HongguoAppApi appApi = new HongguoAppApi();

    JSONObject tags() throws Exception { return genres.tags(); }
    JSONObject tagListing(String slug, int page) throws Exception { return genres.listing(slug, page); }

    private static JSONObject card(Series item, String category) throws Exception {
        JSONArray tags = new JSONArray();
        for (String tag : item.getTags().split(" · ")) if (!tag.isEmpty()) tags.put(tag);
        return new JSONObject().put("id", item.getId()).put("title", item.getTitle())
                .put("cover", item.getCover()).put("description", item.getDescription()).put("score", item.getScore())
                .put("episodeLabel", item.getBadge()).put("category", category).put("tags", tags);
    }
    private static final java.util.List<String> BOARDS =
            java.util.Arrays.asList("hot-drama", "hot-real-drama", "hot-comic-drama", "hot-ai-drama");

    private static JSONObject listing(CatalogPage page, int number, String category) throws Exception {
        JSONArray items = new JSONArray();
        // 只有榜单页带 positions（名次 + 热度）；普通分类这里是 null
        java.util.Map<String, RankPosition> positions =
                page.getRanking() == null ? null : page.getRanking().getPositions();
        for (Series item : page.getItems()) {
            JSONObject card = card(item, category);
            RankPosition position = positions == null ? null : positions.get(item.getId());
            if (position != null) {
                if (position.getRank() != null) card.put("rank", position.getRank());
                if (!position.getHeat().isEmpty()) card.put("heat", position.getHeat());
            }
            items.put(card);
        }
        return new JSONObject().put("items", items).put("nextPage", page.getHasMore() ? number + 1 : JSONObject.NULL);
    }
    /*
     * 榜单的翻页现实：官网每个榜固定 5 页 × 20 部 = 100 部，第 6 页直接 404。
     * 用户滑到第 100 部时如果显示「已经到底了」，这条流就断了；所以第 5 页先装作
     * 还有下一页，第 6 页起改接同形态的分类流（官网分类页最多 100 页），
     * 前端按 id 去重后续排，视觉上就是一直往下有内容。
     */
    private static final int RANK_PAGES_FALLBACK = 5;
    private static final java.util.Map<String, Integer> rankPages = new java.util.concurrent.ConcurrentHashMap<>();

    private static boolean comicBoard(String id) {
        return "hot-comic-drama".equals(id) || "hot-ai-drama".equals(id);
    }

    JSONObject category(String id, int page) throws Exception {
        if (BOARDS.contains(id)) {
            int last = rankPages.getOrDefault(id, RANK_PAGES_FALLBACK);
            if (page <= last) {
                try {
                    CatalogPage ranked = upstream.ranking(id, page);
                    if (ranked.getRanking() != null && ranked.getRanking().getTotalPages() > 0)
                        rankPages.put(id, ranked.getRanking().getTotalPages());
                    JSONObject result = listing(ranked, page, id);
                    if (page >= rankPages.getOrDefault(id, last)) result.put("nextPage", page + 1);
                    return result;
                } catch (Exception error) {
                    /* 榜单实际页数比记录少：最后一页别再抛「加载失败」，直接接分类流 */
                    if (page < last) throw error;
                }
            }
            int feedPage = Math.max(1, page - last);
            if (feedPage > 100)
                return new JSONObject().put("items", new JSONArray()).put("nextPage", JSONObject.NULL);
            /* 漫剧的分类流和短剧不是一个接口：home(COMIC) 其实是漫剧榜（同样只有 5 页），
               所以这里按题材接（comic:xxx），一个题材翻完换下一个。 */
            if (comicBoard(id)) return comicFeedPage(feedPage, page);
            return listing(upstream.home(feedPage, ContentType.SHORT), page, id);
        }
        if (!"short".equals(id) && !"comic".equals(id)) throw new IllegalArgumentException("无效分类");
        return listing(upstream.home(page, "comic".equals(id) ? ContentType.COMIC : ContentType.SHORT), page, id);
    }

    /* 漫剧题材缓存：题材列表要抓两个分类页，翻页时不该每次都拉。 */
    private static volatile JSONArray comicSlugs;
    private static volatile long comicSlugsAt;

    private JSONObject comicFeedPage(int feedPage, int page) throws Exception {
        JSONArray slugs = comicSlugs;
        if (slugs == null || slugs.length() == 0 || System.currentTimeMillis() - comicSlugsAt > 10 * 60 * 1000L) {
            JSONArray all = genres.tags().getJSONArray("items");
            JSONArray picked = new JSONArray();
            for (int i = 0; i < all.length(); i++) {
                JSONObject tag = all.getJSONObject(i);
                if ("comic".equals(tag.optString("group"))) picked.put(tag.optString("slug"));
            }
            comicSlugs = picked;
            comicSlugsAt = System.currentTimeMillis();
            slugs = picked;
        }
        JSONArray items = new JSONArray();
        if (slugs.length() > 0) {
            /* 一个题材约 34 页；翻满就换下一个题材，避免同一批海报无限重复 */
            final int perTopic = 30;
            int topic = ((feedPage - 1) / perTopic) % slugs.length();
            int topicPage = (feedPage - 1) % perTopic + 1;
            items = genres.listing(slugs.getString(topic), topicPage).getJSONArray("items");
        }
        return new JSONObject().put("items", items)
                .put("nextPage", items.length() > 0 ? page + 1 : JSONObject.NULL);
    }
    JSONObject home() throws Exception {
        JSONObject shorts = category("short", 1), comics = category("comic", 1);
        JSONArray featured = boardFeatured(shorts.getJSONArray("items"));
        return new JSONObject().put("featured", featured).put("items", shorts.getJSONArray("items"))
                .put("recommend", shorts).put("newest", comics);
    }
    /**
     * 首页轮播：热播 / 漫剧 / 真人 / AI 四个榜各取前 2，一共 6 张。
     *
     * 以前是「每个榜各塞 2 张、有几个算几个」，四个榜之间本来就有重叠
     * （热播榜里常有真人剧，漫剧榜和 AI 榜也会互相串），8 个位置里于是出现两个重复海报。
     * 现在按 id 去重，并且按用户看到的顺序（热播 → 漫剧 → 真人 → AI）依次补位，
     * 满 6 张就停；某个榜老半天不回（或整榜挂掉）也不影响其余三个。
     */
    private JSONArray boardFeatured(JSONArray fallback) {
        final String[] boards = {"hot-drama", "hot-comic-drama", "hot-real-drama", "hot-ai-drama"};
        final int total = 6;
        java.util.concurrent.ExecutorService pool = java.util.concurrent.Executors.newFixedThreadPool(boards.length);
        java.util.Map<String, java.util.concurrent.Future<JSONArray>> jobs = new java.util.HashMap<>();
        for (final String board : boards) {
            jobs.put(board, pool.submit(() -> {
                JSONArray picked = new JSONArray();
                try {
                    CatalogPage page = upstream.ranking(board, 1);
                    /* 一个榜多备几张：前两名如果和前面的榜撞了，还能往后顺延补位 */
                    for (int i = 0; i < Math.min(6, page.getItems().size()); i++)
                        picked.put(card(page.getItems().get(i), board));
                } catch (Exception ignore) { /* 单个榜失败不影响其余三个 */ }
                return picked;
            }));
        }
        JSONArray merged = new JSONArray();
        java.util.Set<String> seen = new java.util.HashSet<>();
        for (String board : boards) {
            java.util.concurrent.Future<JSONArray> job = jobs.get(board);
            int taken = 0;
            try {
                JSONArray part = job.get(8, java.util.concurrent.TimeUnit.SECONDS);
                for (int i = 0; i < part.length() && taken < 2 && merged.length() < total; i++) {
                    JSONObject item = part.optJSONObject(i);
                    String id = item == null ? "" : item.optString("id", "");
                    if (id.isEmpty() || !seen.add(id)) continue;
                    merged.put(item);
                    taken++;
                }
            } catch (Exception ignore) { job.cancel(true); }
        }
        pool.shutdownNow();
        /* 有榜重复/失败导致不足 6 张时，用短剧首页补齐（同样去重） */
        for (int i = 0; i < fallback.length() && merged.length() < total; i++) {
            try {
                JSONObject item = fallback.getJSONObject(i);
                if (item.optString("id", "").isEmpty() || !seen.add(item.optString("id"))) continue;
                merged.put(item);
            } catch (Exception ignore) { }
        }
        return merged;
    }
    JSONObject recommend(int page, boolean comics) throws Exception { return category(comics ? "comic" : "short", page); }
    /** 刷剧随机池：全库按题材随机取样，和首页榜单没有关系。 */
    JSONObject bingeRandom(int want) throws Exception { return randomFeed.sample(want); }
    JSONObject search(String keyword) throws Exception {
        return search.search(keyword);
    }
    /** 电视九宫格联想：suggest=true 时只打红果 suggestion 单接口，不跑完整搜索。 */
    JSONObject search(String keyword, boolean suggest) throws Exception {
        return suggest ? search.searchSuggest(keyword) : search.search(keyword);
    }
    JSONObject searchSequels(String keyword) throws Exception { return search.search(keyword, true); }
    JSONObject detail(String id) throws Exception {
        Detail detail = loadDetail(id);
        JSONObject result = card(detail.getSeries(), "");
        JSONArray episodes = new JSONArray();
        for (int i = 0; i < detail.getEpisodes().size(); i++)
            episodes.put(new JSONObject().put("number", i + 1).put("videoId", detail.getEpisodes().get(i)));
        result.put("episodes", episodes);
        if (episodes.length() == 0) {
            /* 一部剧一集都没有：站方还没上线（video_detail 回 episode_cnt=0），
               或者片源全下线。带上 unavailable，前端据此显示说明而不是空选集。 */
            String label = detail.getSeries().getBadge();
            result.put("episodeLabel", label == null || label.isEmpty() ? "暂无剧集" : label)
                    .put("unavailable", true);
            String note = detailNotes.get(id);
            if (note != null && !note.isEmpty()) result.put("detailNote", note);
        } else {
            result.put("episodeLabel", "共 " + episodes.length() + " 集");
        }
        return result;
    }

    /**
     * 网页详情拿不到时（HTTP 404）改用 App 详情接口凑一份。
     *
     * 2026-11 起站方网页版只收录了一部分片源：App 搜索能搜到、能播，但
     * https://hongguoduanju.com/detail?series_id=… 直接 404，表现就是「搜到点不进详情页」。
     * App 详情接口（video_detail）不走网页，返回同样的分集列表，用它兜底至少能进页面、能播。
     * 代价是封面/简介/相关推荐这些只有网页版才有的东西会缺，所以只作为兜底。
     */

    /** 网页详情分集可能是 v1_ 预览令牌（非数字 vid，取流报「分集编号无效」）：
     *  只有集数>3 且 vid 全数字才算可用全集，否则继续问 App/后端。 */
    private static boolean usableDetail(Detail d) {
        if (d == null || d.getEpisodes().size() <= 3) return false;
        for (String vid : d.getEpisodes()) if (vid == null || !vid.matches("[0-9]{1,30}")) return false;
        return true;
    }
    private Detail loadDetail(String id) throws Exception {
        Detail cached = details.get(id);
        if (cached != null) return cached;
        Detail detail = null;
        /* 三层各拿回多少集，写在详情里给空态用：0 集的时候能一眼看出卡在哪一层，
           不用再猜「是没上线还是软件坏了」。 */
        StringBuilder note = new StringBuilder();
        try {
            detail = upstream.detail(id);
            note.append("网页 ").append(detail.getEpisodes().size()).append(" 集");
        } catch (Exception ignored) {
            /* 网页详情 404：这批片源网页版没收录（UGC 合集、部分新剧），但 App 能播。
               下面按「App 详情 → 后端详情」接着问。 */
            note.append("网页 404");
        }
        if (!usableDetail(detail)) {
            Detail local = detailFromApp(id);
            note.append(" · 本地 ").append(local == null ? "取不到" : local.getEpisodes().size() + " 集");
            /* 把「分集列表」这一层到底走的哪条签名链写进空态：以前只写「取不到」，
               用户和我们都看不出是签名被拒、设备注册失败、还是回退到了旧路径。 */
            if (local == null || local.getEpisodes().isEmpty()) {
                note.append("（").append(HongguoAppApi.lastMode).append("）");
            }
            if (local != null && (usableDetail(local) || detail == null || local.getEpisodes().size() > detail.getEpisodes().size())) detail = local;
            else if (detail == null) detail = local;
        }
        if (!usableDetail(detail)) {
            /* 手机直连红果读接口被风控时（200 + 空正文），video_detail 和 album 都是空，
               但 NAS 后端走的是自己的出口，还能拿到分集：拿它兜住「详情打不开」。 */
            Detail remote = detailFromServer(id);
            note.append(" · 后端 ").append(remote == null ? "未启用/取不到" : remote.getEpisodes().size() + " 集");
            if (remote != null && (usableDetail(remote) || detail == null || remote.getEpisodes().size() > detail.getEpisodes().size())) detail = remote;
            else if (detail == null) detail = pendingDetail(id);
        }
        detailNotes.put(id, note.toString());
        /* 一集都没拿到时不要落缓存：详情页的「重新获取」必须能重新问一次上游，
           否则后端重新起来 / 签名链路修好了，点多少下都还是那句「暂无剧集」。 */
        if (detail != null && !detail.getEpisodes().isEmpty()) details.put(id, detail);
        else details.remove(id);
        return detail;
    }

    /**
     * 第三道兜底：问 Veyra 后端要一份分集列表。
     *
     * 只在前两道（网页详情、App 读接口）都拿不到任何一集时调用；没配服务器、
     * 连不上或后端也表示没片源时返回 null，不改原有失败文案。
     */
    private Detail detailFromServer(String id) {
        android.content.Context appContext = HongguoDirect.context();
        if (appContext == null) return null;
        String base;
        try {
            base = ServerConfig.get(appContext);
        } catch (Throwable ignored) { return null; }
        if (base == null || base.trim().isEmpty()) return null;
        String endpoint = base.trim().replaceAll("/+$", "") + "/api/web/hongguo/detail?id=" + id;
        try {
            Request request = new Request.Builder().url(endpoint)
                    .header("Accept", "application/json").get().build();
            try (Response response = upstream.getHttp().newCall(request).execute()) {
                if (!response.isSuccessful() || response.body() == null) return null;
                JSONObject json = new JSONObject(response.body().string());
                JSONArray vids = json.optJSONArray("vids");
                if (vids == null || vids.length() == 0) return null;
                java.util.List<String> episodes = new java.util.ArrayList<>(vids.length());
                for (int i = 0; i < vids.length(); i++) {
                    String vid = vids.optString(i, "");
                    if (vid.isEmpty()) return null;
                    episodes.add(vid);
                }
                if (json.optBoolean("album", false)) ALBUM_SERIES.add(id);
                JSONObject raw = json.optJSONObject("raw");
                JSONObject page = raw == null ? null : raw.optJSONObject("detail_page");
                JSONObject meta = page == null ? null : page.optJSONObject("seriesDetail");
                String title = meta == null ? "" : meta.optString("series_name", "");
                String cover = meta == null ? "" : meta.optString("series_cover", "");
                String intro = meta == null ? "" : meta.optString("series_intro", "");
                if (title.isEmpty()) title = "剧集 " + id;
                Series series = new Series(id, title, cover, intro, "共 " + episodes.size() + " 集", "", "");
                return new Detail(series, episodes);
            }
        } catch (Throwable ignored) { return null; }
    }

    /**
     * UGC 合集（个人创作者上传的多集视频）的 series id。
     *
     * 这类内容的分集取流要按 PUGC 分组走，和普通短剧不是一套语义：
     * 用短剧语义请求站方只会回 101000 或 200 + 空正文，表现就是「有 10 集，点哪集都不播」。
     * 详情走过 album 兜底就记下来，取流时告诉后端换语义。
     */
    private static final java.util.Set<String> ALBUM_SERIES =
            java.util.Collections.newSetFromMap(new java.util.concurrent.ConcurrentHashMap<String, Boolean>());

    /** 一集都没有的占位详情；标题/封面留空，前端用点进来时那张卡片补。 */
    private static Detail pendingDetail(String id) {
        return new Detail(new Series(id, "", "", "", "", "", ""), new java.util.ArrayList<String>(0));
    }

    /** App 详情接口兜底；连元信息都拿不到返回 null，由调用方退回占位详情。 */
    private Detail detailFromApp(String id) {
        JSONObject app = appApi.fetch(id);
        java.util.List<String> episodes = app == null
                ? new java.util.ArrayList<String>(0) : vidsOf(app);
        String title = app == null ? "" : app.optString("series_title", "");
        String cover = app == null ? "" : app.optString("series_cover", "");
        String intro = app == null ? "" : app.optString("series_intro", "");
        String label = app == null ? "" : app.optString("episode_label", "");
        if (episodes.isEmpty()) {
            /* video_detail 是个空壳时（content_type 1003、episode_cnt 0、video_list 空），
               多半是 UGC 合集——个人创作者上传的多集视频。它的分集挂在 album_detail 下，
               album_id 就是搜索给的那个 series_id，每集的 series_id 就是取流用的 vid。
               以前只看 video_detail，于是这类合集被当成「一集都没有」。 */
            JSONObject album = appApi.album(id);
            if (album != null) {
                episodes = vidsOf(album);
                if (!episodes.isEmpty()) ALBUM_SERIES.add(id);
                if (title.isEmpty()) title = album.optString("title", "");
                if (cover.isEmpty()) cover = album.optString("cover", "");
                if (intro.isEmpty()) intro = album.optString("intro", "");
                if (label.isEmpty()) label = album.optString("label", "");
            }
        }
        if (episodes.isEmpty() && title.isEmpty()) return null;
        if (title.isEmpty()) title = "剧集 " + id;
        if (label.isEmpty()) label = episodes.isEmpty() ? "暂无剧集" : "共 " + episodes.size() + " 集";
        return new Detail(new Series(id, title, cover, intro, label, "", ""), episodes);
    }

    /** 读接口里的 vids 数组；中间有空洞就当整份不可用（播放要按集序对齐）。 */
    private static java.util.List<String> vidsOf(JSONObject source) {
        java.util.List<String> out = new java.util.ArrayList<>();
        JSONArray vids = source.optJSONArray("vids");
        for (int i = 0; vids != null && i < vids.length(); i++) {
            String vid = vids.optString(i, "");
            if (vid.isEmpty()) return new java.util.ArrayList<>(0);
            out.add(vid);
        }
        return out;
    }
    /*
     * 播放地址缓存。
     *
     * 同一集反复点开（退出再进、切回上一集）不该每次都重新签名取流：
     * 一次 resolve 就是一次 device 参数拼装 + 签名 + 一次 HTTPS 往返，
     * 慢的时候一两秒。红果地址带时效，所以只留 8 分钟，过期就重新解析。
     */
    private static final long EPISODE_TTL_MS = 8 * 60 * 1000L;
    private static final LruCache<String, JSONObject> episodes = new LruCache<>(32);
    private static final java.util.Map<String, Long> episodeAt = new java.util.concurrent.ConcurrentHashMap<>();

    JSONObject episode(String id, int number) throws Exception {
        return episode(id, number, false);
    }

    /** @param background 详情页预热：取址失败不占冷却、不重试，少给上游添无效请求。 */
    JSONObject episode(String id, int number, boolean background) throws Exception {
        final String cacheKey = id + "#" + number + "#q" + PlaybackRoute.quality(appContext);
        JSONObject cached = episodes.get(cacheKey);
        Long at = episodeAt.get(cacheKey);
        if (cached != null && at != null && System.currentTimeMillis() - at < EPISODE_TTL_MS) return cached;
        Detail detail = loadDetail(id);
        if (detail.getEpisodes().isEmpty()) throw new IllegalArgumentException("这部剧暂时没有可播放的剧集");
        if (number < 1 || number > detail.getEpisodes().size()) throw new IllegalArgumentException("无效集数");
        StreamInfo info = resolveStream(id, detail.getEpisodes().get(number - 1), background);
        HongguoPlayback.register(info);
        JSONObject result = new JSONObject().put("id", id).put("episode", number)
                .put("source", info.getUrl())
                .put("mimeType", "video/mp4").put("quality", info.getQuality())
                .put("title", detail.getSeries().getTitle()).put("cover", detail.getSeries().getCover());
        byte[] key = info.getKey();
        if (key != null && key.length == 16) {
            StringBuilder hex = new StringBuilder();
            for (byte b : key) hex.append(String.format("%02x", b));
            result.put("key", hex.toString());
        }
        episodes.put(cacheKey, result);
        episodeAt.put(cacheKey, System.currentTimeMillis());
        return result;
    }

    /*
     * 预热点播。
     *
     * 用户从「看到详情页」到「点播放」之间通常有好几秒，这段时间足够把播放地址解析好、
     * 把 RemoteVideo prepare 好、首 4MB 铺进内存。点下去时播放器 open() 直接命中，
     * 首帧只剩解码器启动的时间 —— guoapp「一点就播」就是这么来的。
     */
    private static final java.util.concurrent.ExecutorService PREWARM_POOL =
            java.util.concurrent.Executors.newFixedThreadPool(2, runnable -> {
                Thread thread = new Thread(runnable, "hongguo-prewarm");
                thread.setDaemon(true);
                return thread;
            });
    private static final java.util.Set<String> PREWARMING =
            java.util.Collections.newSetFromMap(new java.util.concurrent.ConcurrentHashMap<String, Boolean>());

    void prewarm(String id, int number) {
        if (id == null || id.isEmpty() || number < 1) return;
        final String key = id + "#" + number + "#q" + PlaybackRoute.quality(appContext);
        if (!PREWARMING.add(key)) return;
        try {
            PREWARM_POOL.execute(() -> {
                try {
                    JSONObject data = episode(id, number, true);
                    HongguoPlayback.warm(data.optString("source"));
                } catch (Exception ignored) {
                    // 预热失败无所谓：真点播时还会走一次完整流程
                } finally {
                    PREWARMING.remove(key);
                }
            });
        } catch (Throwable error) {
            PREWARMING.remove(key);
        }
    }

    /*
     * 取流只走一条路：匿名注册 + Android v5 签名（HongguoDirect）。
     *
     * 2026-10-27 站方关掉了 551 Argus/Ladon（固定 HTTP 200 + 空正文），
     * 2026-11 又要求 v5 Medusa/Helios；中转后端是永久 HTTP 502。
     * 之前把三条串起来等，最坏要十几秒才报「没找到地址」，而且网页兜底只给
     * 前几集的 360p 试看片 —— 既慢又不对。现在单路 9 秒硬预算，失败立刻报原因。
     */
    private static final java.util.concurrent.ExecutorService RESOLVE_POOL =
            java.util.concurrent.Executors.newFixedThreadPool(3, runnable -> {
                Thread thread = new Thread(runnable, "hongguo-resolve");
                thread.setDaemon(true);
                return thread;
            });
    private static final long FRESH_TIMEOUT_MS = 9000L;

    private StreamInfo resolveStream(String id, String vid, boolean background) throws Exception {
        final boolean album = ALBUM_SERIES.contains(id);
        java.util.concurrent.Future<StreamInfo> task =
                RESOLVE_POOL.submit(() -> HongguoDirect.fetch(vid, background, album));
        StreamInfo info;
        try {
            info = task.get(FRESH_TIMEOUT_MS, java.util.concurrent.TimeUnit.MILLISECONDS);
        } catch (java.util.concurrent.TimeoutException error) {
            task.cancel(true);
            throw new java.io.IOException("红果取址超时（"
                    + (FRESH_TIMEOUT_MS / 1000) + " 秒），可能是网络或风控");
        } catch (java.util.concurrent.ExecutionException error) {
            Throwable cause = error.getCause() == null ? error : error.getCause();
            android.util.Log.w("Veyra", "红果 v5 取址失败: " + cause);
            throw new java.io.IOException(shortMessage(cause));
        } catch (InterruptedException error) {
            task.cancel(true);
            Thread.currentThread().interrupt();
            throw new java.io.IOException("取址被取消");
        }
        if (info == null || info.getUrl() == null || !info.getUrl().startsWith("http")) {
            throw new java.io.IOException("红果没有返回可播放的地址");
        }
        return info;
    }

    private static String shortMessage(Throwable error) {
        String text = error.getMessage();
        if (text == null || text.isEmpty()) text = error.getClass().getSimpleName();
        return text.length() > 160 ? text.substring(0, 160) : text;
    }

    /*
     * 详情页的四块附加内容：相关作品（其他季）、制作方、分集评论、时间轴弹幕。
     * 全部只读，签名在 HongguoApi 里，失败由前端降级成「暂无」，不影响播放。
     */
    JSONObject related(String id, String title) throws Exception {
        return new JSONObject().put("id", id).put("items", HongguoApi.related(id, title));
    }

    JSONObject producer(String id) throws Exception {
        return HongguoApi.producer(id);
    }

    JSONObject producerWorks(String name, String mediaId, int page) throws Exception {
        return HongguoApi.producerWorks(name, mediaId, page);
    }

    JSONObject comments(String id, String episodeId, String cursor) throws Exception {
        return HongguoApi.comments(id, episodeId, cursor);
    }

    JSONObject danmaku(String id, String episodeId, long start, long duration) throws Exception {
        return HongguoApi.danmaku(id, episodeId, start, duration);
    }

    String coverData(String url) throws Exception {
        if (!url.startsWith("https://")) throw new IllegalArgumentException("无效封面地址");
        /* 磁盘缓存：以前每次都从红果图床重下原图（最大 5MB）再转 base64 跨桥接，
           一屏几十张海报同时下载 + 大字符串堆在主线程，是卡顿和 OOM 闪退的主因。
           私密源（SiteRepository）早就有磁盘缓存，公开源一直裸奔 —— 这里补上。
           缓存只按 URL 路径存原图，缩放（CoverShrink.fit）仍由调用端按 w 决定。 */
        java.io.File cacheFile = coverCacheFile(url);
        if (cacheFile != null && cacheFile.isFile()) {
            try {
                byte[] cached = java.nio.file.Files.readAllBytes(cacheFile.toPath());
                if (cached.length > 0) {
                    cacheFile.setLastModified(System.currentTimeMillis());
                    return "data:" + sniffImage(cached) + ";base64," + Base64.encodeToString(cached, Base64.NO_WRAP);
                }
            } catch (Throwable ignore) { /* 缓存坏了就重下 */ }
        }
        /* 红果图床（*.byteimg.com）对纯 UA 的裸请求偶尔回 403，带上站点 Referer 更稳；
           其它域名的图带 Referer 也不敏感。 */
        Request request = new Request.Builder().url(url)
                .header("User-Agent", "Mozilla/5.0")
                .header("Referer", "https://hongguoduanju.com/")
                .build();
        try (Response response = upstream.getHttp().newCall(request).execute()) {
            if (!response.isSuccessful() || response.body() == null) throw new IllegalStateException("封面加载失败");
            byte[] bytes = response.body().bytes();
            if (bytes.length > 5 * 1024 * 1024) throw new IllegalStateException("封面过大");
            String type = response.header("Content-Type", "");
            String mime = type.isEmpty() ? sniffImage(bytes) : type.split(";")[0];
            if (!mime.startsWith("image/")) throw new IllegalStateException("封面不是图片");
            if (cacheFile != null) {
                try (java.io.FileOutputStream out = new java.io.FileOutputStream(cacheFile)) { out.write(bytes); }
                catch (Throwable ignore) { /* 写缓存失败不影响本次显示 */ }
                trimCoverCache(cacheFile.getParentFile());
            }
            return "data:" + mime + ";base64," + Base64.encodeToString(bytes, Base64.NO_WRAP);
        }
    }

    /** 缓存无上限会越攒越多：超过 300 张时按修改时间删掉最旧的一批，别让它反过来拖慢启动。 */
    private static void trimCoverCache(java.io.File dir) {
        if (dir == null) return;
        java.io.File[] files = dir.listFiles();
        if (files == null || files.length <= 300) return;
        java.util.Arrays.sort(files, (a, b) -> Long.compare(a.lastModified(), b.lastModified()));
        int remove = files.length - 240;   // 留 240，一次删掉多一批，免得每张都触发清理
        for (int i = 0; i < remove; i++) {
            try { files[i].delete(); } catch (Throwable ignore) { }
        }
    }

    /** 封面磁盘缓存路径：app cache/covers/<sha256前缀>.img；拿不到 Context 时返回 null（退化为不缓存）。 */
    private static java.io.File coverCacheFile(String url) {
        android.content.Context ctx = appContext;
        if (ctx == null) return null;
        java.io.File dir = new java.io.File(ctx.getCacheDir(), "hg-covers");
        if (!dir.isDirectory() && !dir.mkdirs()) return null;
        try {
            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
            byte[] hash = md.digest(url.getBytes(java.nio.charset.StandardCharsets.UTF_8));
            StringBuilder key = new StringBuilder();
            for (int i = 0; i < 16; i++) key.append(String.format("%02x", hash[i] & 0xff));
            return new java.io.File(dir, key + ".img");
        } catch (Throwable error) {
            return null;
        }
    }

    /** 有些图床把 Content-Type 写成 application/octet-stream，按文件头兜一层。 */
    private static String sniffImage(byte[] bytes) {
        if (bytes == null || bytes.length < 4) return "image/jpeg";
        if ((bytes[0] & 0xff) == 0xff) return "image/jpeg";
        if ((bytes[0] & 0xff) == 0x89 && bytes[1] == 'P') return "image/png";
        if (bytes[0] == 'G' && bytes[1] == 'I') return "image/gif";
        if (bytes[0] == 'R' && bytes[1] == 'I') return "image/webp";
        return "image/jpeg";
    }
}
