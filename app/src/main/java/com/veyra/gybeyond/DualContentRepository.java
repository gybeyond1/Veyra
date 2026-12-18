package com.veyra.gybeyond;

import android.content.Context;
import android.util.Log;

import org.json.JSONObject;

/**
 * 私密模式的内容仓库：后端网关 + 端侧解析两条路，公开模式只有红果。
 *
 * 为什么要两条路，以及为什么是「列表端侧优先、播放后端优先」：
 *  · 列表/详情：端侧直连源站更快，而且数据结构和后端同构（后端本来就是照端侧实现抄的），
 *    手机网络能通时没必要绕一圈服务器；端侧解析失败（站点改版 / 手机出口也被拦）
 *    立刻改走后端，不让人对着一片空白等。
 *  · 播放：统一走后端网关，和 WebUI 完全同一条链路（同一份解析、同一个令牌流、
 *    同一个代理出口）。以前这里端侧优先，结果出现「WebUI 能播、APP 播不了」
 *    这种谁都解释不清的分叉 —— 播放这种最容易坏的环节，只能有一份实现。
 *    后端不可达时才退回端侧本机网关（127.0.0.1）直连。
 */
final class DualContentRepository {
    private static final String TAG = "VeyraContent";

    private final String source;
    private final ContentMode mode;
    // 当前私密源 id（公开模式为空）
    private final String siteId;
    // 后端网关：解析与播放的主通道，私密源清单里的五个源都走它
    private final BackendSiteRepository remote;
    // 端侧实现：黄果旧版 / 黄果 AI / 帝果 / 剧果 能在手机上自己解析
    private final LocalSiteRepository local;
    private final HongguoRepository hongguo;
    private final Context context;

    private interface Fetcher {
        JSONObject run() throws Exception;
    }

    DualContentRepository(Context context) {
        this(context, ContentMode.get(context).active(), HotUpdateManager.get(context).currentSite());
    }

    DualContentRepository(Context context, String source, SiteProfile profile) {
        this.context = context.getApplicationContext();
        this.source = source;
        mode = ContentMode.get(context);
        String site = PrivateSite.get(context);
        siteId = site;
        local = LocalSiteRepository.supports(site) ? new LocalSiteRepository(context, site) : null;
        remote = new BackendSiteRepository(context, site);
        hongguo = new HongguoRepository();
        com.hongguotv.core.RelayPlayback.setProxyBaseUrl(ServerConfig.get(context));
        // 仅代理模式端侧取数也要经代理；直连/转发恢复系统栈
        com.veyra.gybeyond.localsrc.Net.setProxy(
                ProxySettings.mode(context) == ProxySettings.MODE_PROXY
                        ? ProxySettings.address(context) : "");
    }

    private boolean privateMode() {
        mode.require(source);
        return ContentMode.PRIVATE.equals(source);
    }

    /**
     * 封面要不要手机直连优先。
     *
     * 只有「图就是源站自己的普通图片」的源才这么干（帝果）：没有加密、不校验 Referer，
     * 直连比「手机 → 后端 → 源站 → 后端 → 手机」少一整圈。一屏二十多张、源站又在境外，
     * 这一圈就是几十秒的差距。黄果旧版/AI 的图要解乱码头，必须让后端先来。
     */
    private boolean coverDirectFirst() {
        return "dsd".equals(siteId);
    }

    /** 直连/代理模式：后端一个字节都不参与，失败即报错（后端关了也不许先撞它）。 */
    private boolean localOnly() {
        return ProxySettings.mode(context) != ProxySettings.MODE_BACKEND;
    }

    /** 列表类：手机直连优先，端侧失败再走后端（直连/代理模式只走端侧）。 */
    private JSONObject preferLocal(Fetcher localCall, Fetcher remoteCall) throws Exception {
        if (localOnly()) {
            if (local == null) throw new IllegalStateException("这个源还没有端侧直连实现");
            return localCall.run();
        }
        if (local != null) {
            try {
                return localCall.run();
            } catch (Exception error) {
                Log.w(TAG, "端侧解析失败，改走后端：" + error.getMessage());
            }
        }
        return remoteCall.run();
    }

    /** 播放：后端转发模式后端优先；直连/代理模式只走端侧取流+本机网关。 */
    private JSONObject preferBackend(Fetcher remoteCall, Fetcher localCall) throws Exception {
        if (localOnly()) {
            if (local == null) throw new IllegalStateException("这个源还没有端侧直连实现");
            return localCall.run();
        }
        try {
            return remoteCall.run();
        } catch (Exception error) {
            if (local == null) throw error;
            Log.w(TAG, "后端播放地址失败，改走本机直连：" + error.getMessage());
        }
        return localCall.run();
    }

    JSONObject home() throws Exception {
        if (!privateMode()) return hongguo.home();
        return preferLocal(() -> local.home(), () -> remote.home());
    }

    JSONObject category(String id, int page) throws Exception {
        if (!privateMode()) return hongguo.category(id, page);
        return preferLocal(() -> local.category(id, page), () -> remote.category(id, page));
    }

    JSONObject recommend(int page, boolean newest) throws Exception {
        if (!privateMode()) return hongguo.recommend(page, newest);
        return preferLocal(() -> local.recommend(page, newest), () -> remote.recommend(page, newest));
    }

    JSONObject search(String term, boolean suggest) throws Exception {
        /* 公开模式（电视默认）以前忽略 suggest 参数，联想也走完整网页搜索，按一个字母等 7~10 秒。
           现在透传到 HongguoRepository：suggest 走红果 suggestion 单接口 + 缓存。 */
        if (!privateMode()) return hongguo.search(term, suggest);
        /* Pad 私密源联想与手机同链：suggest 被私密链吞掉、跑源站全量搜索第一页
           （LocalSiteRepository/BackendSiteRepository 都忽略 suggest）。上一轮为治慢
           在这里直接返回空，结果 Gy 反馈搜索建议没了——联想不能砍，慢靠前端串行+
           加长防抖、原生 Pad 联想专用单线程隔离桥池来治（见 pad-main scheduleSuggest
           与 MainActivity suggestRequests）。 */
        return preferLocal(() -> local.search(term, suggest), () -> remote.search(term, suggest));
    }

    JSONObject detail(String id) throws Exception {
        if (!privateMode()) return hongguo.detail(id);
        return preferLocal(() -> local.detail(id), () -> remote.detail(id));
    }

    JSONObject episode(String id, int number) throws Exception {
        if (!privateMode()) return hongguo.episode(id, number);
        return preferBackend(() -> remote.episode(id, number), () -> local.episode(id, number));
    }

    /** 红果专用：后台把某集解析好并预热首片；私密模式没有这条链路。 */
    void prewarmEpisode(String id, int number) {
        if (!privateMode()) hongguo.prewarm(id, number);
    }

    String coverData(String url) throws Exception {
        if (!privateMode()) return hongguo.coverData(url);
        /* 直连/代理模式封面只在本机取+解密，后端关了也不许先撞它等超时。 */
        if (localOnly()) {
            if (local == null) throw new IllegalStateException("封面下载失败");
            return local.coverData(url);
        }
        /* 帝果这类纯图源：手机直连优先，省掉「后端中转」那一整圈（详见 coverDirectFirst）。 */
        if (coverDirectFirst() && local != null) {
            try { return local.coverData(url, 5000); }
            catch (Exception error) { Log.w(TAG, "封面直连失败，改走后端：" + error.getMessage()); }
        }
        /*
         * 私密封面改「后端优先」。
         *
         * 以前是端侧优先（手机出口更不容易被图床拦），但黄果旧版/黄果 AI 的图不是普通图片：
         * 旧版的 JPEG 头部被替换成乱码，AI 的部分图要按源站规则处理，服务端
         * /api/sources/{site}/cover 里有一整套解密 + 补头逻辑（WebUI 就是走它，所以那边一直正常），
         * 端侧只会把原始字节原样交给 <img> —— 表现就是「WebUI 有图，手机上全是灰块」。
         * 现在先请后端解，后端确实拿不到（断网/源站 403 且没配代理）再退回端侧直连。
         */
        try {
            return remote.coverData(url);
        } catch (AccountService.AccountApiException error) {
            /*
             * 503 = 后端明确说「这个图床现在整站取不到」（已经连续失败在熔断期）。
             * 手机出口一样不通，再直连只会把这条线程占住 8 秒，同屏其他封面全跟着排队。
             * 纯图源（帝果）例外：它认手机出口，后端不通不代表手机也不通。
             */
            if (error.status == 503) {
                if (coverDirectFirst() && local != null) return local.coverData(url, 5000);
                throw new IllegalStateException(error.getMessage());
            }
            Log.w(TAG, "后端封面失败，改走端侧直连：" + error.getMessage());
        } catch (Exception error) {
            Log.w(TAG, "后端封面失败，改走端侧直连：" + error.getMessage());
        }
        if (local != null) return local.coverData(url);
        throw new IllegalStateException("封面下载失败");
    }

    /*
     * 相关作品 / 制作方 / 评论 / 弹幕只有红果源有。
     * 私密模式返回空结构而不是抛错：前端照常渲染详情页，这几块显示「暂无」。
     */
    JSONObject related(String id, String title) throws Exception {
        if (privateMode()) return new JSONObject().put("id", id).put("items", new org.json.JSONArray());
        return hongguo.related(id, title);
    }

    JSONObject producer(String id) throws Exception {
        if (privateMode()) return new JSONObject().put("name", "").put("mediaId", "");
        return hongguo.producer(id);
    }

    JSONObject producerWorks(String name, String mediaId, int page) throws Exception {
        if (privateMode()) return new JSONObject().put("items", new org.json.JSONArray()).put("hasMore", false);
        return hongguo.producerWorks(name, mediaId, page);
    }

    JSONObject comments(String id, String episodeId, String cursor) throws Exception {
        if (privateMode()) return new JSONObject().put("items", new org.json.JSONArray()).put("hasMore", false);
        return hongguo.comments(id, episodeId, cursor);
    }

    JSONObject danmaku(String id, String episodeId, long start, long duration) throws Exception {
        if (privateMode()) return new JSONObject().put("items", new org.json.JSONArray()).put("nextMS", duration);
        return hongguo.danmaku(id, episodeId, start, duration);
    }

    /** 演员表：只有红果源有（本地 V5 签名直连，不依赖后端）。私密模式返回空。 */
    JSONObject cast(String id) throws Exception {
        if (privateMode()) return new JSONObject().put("contentType", 0).put("actors", new org.json.JSONArray());
        return new HongguoCaster().cast(id);
    }

    /** 演员参演作品：漫剧用 uid，真人剧用 encId。私密模式返回空。 */
    JSONObject castWorks(String uid, String encId) throws Exception {
        if (privateMode()) return new JSONObject().put("works", new org.json.JSONArray());
        return new JSONObject().put("works", new HongguoCaster().castWorks(uid, encId));
    }

    /** 演员头像：真人剧头像是带签名的 HEIC，原生解码成 JPEG 再交给 WebView。 */
    String avatarData(String url) throws Exception {
        return new HeicAvatar(new okhttp3.OkHttpClient()).load(url);
    }

    /**
     * 刷剧随机池：只有红果源有（从官网分类页随机取样）。私密模式返回空结构，
     * 前端会退回首页那两栏。
     */
    JSONObject bingeRandom(int want) throws Exception {
        if (privateMode()) return new JSONObject().put("items", new org.json.JSONArray());
        return hongguo.bingeRandom(want);
    }

    JSONObject tags() throws Exception {
        if (!privateMode()) return hongguo.tags();
        return preferLocal(() -> local.tags(), () -> remote.tags());
    }

    JSONObject tagListing(String slug, int page) throws Exception {
        if (!privateMode()) return hongguo.tagListing(slug, page);
        return preferLocal(() -> local.tagListing(slug, page), () -> remote.tagListing(slug, page));
    }

    org.json.JSONArray sequelCandidates(JSONObject item) throws Exception {
        org.json.JSONArray result = new org.json.JSONArray();
        if (privateMode()) return result;
        String title = item.optString("title"), query = SequelMatcher.query(title);
        if (query.isEmpty()) return result;
        org.json.JSONArray rows = hongguo.searchSequels(query).optJSONArray("items");
        if (rows == null) return result;
        for (int i = 0; i < rows.length(); i++) {
            JSONObject row = rows.optJSONObject(i);
            if (row == null || row.optString("id").equals(item.optString("id"))) continue;
            String category = item.optString("category");
            if (("short".equals(category) || "comic".equals(category)) && !category.equals(row.optString("category"))) continue;
            if (SequelMatcher.matches(title, row.optString("title"))) result.put(row);
        }
        return result;
    }

    void clearCovers() {
        if (!privateMode()) return;
        if (local != null) local.clearCovers();
        remote.clearCovers();
    }
}
