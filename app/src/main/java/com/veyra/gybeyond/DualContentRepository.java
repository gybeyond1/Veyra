package com.veyra.gybeyond;

import android.content.Context;
import android.util.Log;

import org.json.JSONObject;

/**
 * 私密模式的内容仓库：后端网关 + 端侧解析两条路，公开模式只有红果。
 *
 * 网络模式是用户在设置里明确选的，这里严格按它走，不再自动兜底：
 *  · 仅直连：列表 / 详情 / 搜索 / 封面 / 播放全部在手机上直连源站；
 *  · 仅代理：同上，全部从设置里的代理出去（Net 与本机播放网关都认这个代理），服务器一个字节都不参与；
 *  · 后端转发：全部由服务器代取（解析、令牌流、取流），和 WebUI 完全同一条链路。
 * 没有本机实现的源（禁果短剧）在仅直连 / 仅代理下仍由后端「解析」，但播放地址拿的是源站
 * 真实地址（net=1），清单 / 分片 / 密钥由本机网关按自己的通道去取，媒体流量不过服务器。
 *
 * 以前不分模式一律「列表本机优先、失败再后端；播放后端优先、失败再本机」，而且「仅代理」
 * 的代理地址只被转交给后端 —— 关掉 Wi-Fi 用流量时仍然「能播」，其实是后端兜的底；
 * 帝果则先在后端撞一次、再退回本机直连（代理根本没生效），最后报「没有解析到播放地址」。
 */
final class DualContentRepository {
    private static final String TAG = "VeyraContent";

    private final String source;
    private final ContentMode mode;
    private final Context context;
    // 当前私密源 id（公开模式为空）
    private final String siteId;
    // 后端网关：解析与播放的主通道，私密源清单里的五个源都走它
    private final BackendSiteRepository remote;
    // 端侧实现：黄果旧版 / 黄果 AI / 帝果 / 剧果 能在手机上自己解析
    private final LocalSiteRepository local;
    private final HongguoRepository hongguo;

    private interface Fetcher {
        JSONObject run() throws Exception;
    }

    DualContentRepository(Context context) {
        this(context, ContentMode.get(context).active(), HotUpdateManager.get(context).currentSite());
    }

    DualContentRepository(Context context, String source, SiteProfile profile) {
        this.source = source;
        this.context = context.getApplicationContext();
        mode = ContentMode.get(context);
        String site = PrivateSite.get(context);
        siteId = site;
        local = LocalSiteRepository.supports(site) ? new LocalSiteRepository(context, site) : null;
        remote = new BackendSiteRepository(context, site);
        hongguo = new HongguoRepository();
        com.hongguotv.core.RelayPlayback.setProxyBaseUrl(ServerConfig.get(context));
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

    private int netMode() {
        return ProxySettings.mode(context);
    }

    private static String label(int mode) {
        return mode == ProxySettings.MODE_DIRECT ? "仅直连" : mode == ProxySettings.MODE_PROXY ? "仅代理" : "后端转发";
    }

    /** 「仅代理」没填地址：没有第二条路，直接说清楚。 */
    private void requireProxy() {
        if (ProxySettings.address(context).isEmpty()) {
            throw new IllegalStateException("仅代理模式需要先在「设置 → 网络」里填写代理地址");
        }
    }

    /**
     * 列表类：按模式选路，不自动兜底。
     * 后端转发 → 后端；仅直连 / 仅代理 → 本机（没有本机实现的源才让后端解析），失败就把原因报出来。
     */
    private JSONObject byMode(Fetcher localCall, Fetcher remoteCall) throws Exception {
        int mode = netMode();
        if (mode == ProxySettings.MODE_BACKEND) return remoteCall.run();
        if (mode == ProxySettings.MODE_PROXY) requireProxy();
        if (local != null) {
            try {
                return localCall.run();
            } catch (Exception error) {
                String reason = error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage();
                throw new IllegalStateException(label(mode) + "：手机" + (mode == ProxySettings.MODE_PROXY ? "经代理" : "直连")
                        + "连不上源站（" + reason + "）");
            }
        }
        return remoteCall.run();
    }

    /**
     * 播放：按模式选路。
     * 后端转发 → 后端签发的 stream 地址（与 WebUI 同一条链路），后端拒绝就把后端的原话报出来；
     * 仅直连 / 仅代理 → 本机解析 + 本机网关取流（没有本机实现的源才让后端下发真实地址）。
     */
    private JSONObject playByMode(String id, int number) throws Exception {
        int mode = netMode();
        if (mode == ProxySettings.MODE_BACKEND) {
            try {
                return remote.episode(id, number);
            } catch (Exception error) {
                String reason = error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage();
                throw new IllegalStateException("后端转发：服务器没能解析出这一集（" + reason + "）");
            }
        }
        if (mode == ProxySettings.MODE_PROXY) requireProxy();
        if (local != null) return local.episode(id, number);
        return remote.episode(id, number);
    }

    JSONObject home() throws Exception {
        if (!privateMode()) return hongguo.home();
        return byMode(() -> local.home(), () -> remote.home());
    }

    JSONObject category(String id, int page) throws Exception {
        if (!privateMode()) return hongguo.category(id, page);
        return byMode(() -> local.category(id, page), () -> remote.category(id, page));
    }

    JSONObject recommend(int page, boolean newest) throws Exception {
        if (!privateMode()) return hongguo.recommend(page, newest);
        return byMode(() -> local.recommend(page, newest), () -> remote.recommend(page, newest));
    }

    JSONObject search(String term, boolean suggest) throws Exception {
        if (!privateMode()) return hongguo.search(term);
        return byMode(() -> local.search(term, suggest), () -> remote.search(term, suggest));
    }

    JSONObject detail(String id) throws Exception {
        if (!privateMode()) return hongguo.detail(id);
        return byMode(() -> local.detail(id), () -> remote.detail(id));
    }

    JSONObject episode(String id, int number) throws Exception {
        if (!privateMode()) return hongguo.episode(id, number);
        return playByMode(id, number);
    }

    /** 红果专用：后台把某集解析好并预热首片；私密模式没有这条链路。 */
    void prewarmEpisode(String id, int number) {
        if (!privateMode()) hongguo.prewarm(id, number);
    }

    String coverData(String url) throws Exception {
        if (!privateMode()) return hongguo.coverData(url);
        int mode = netMode();
        /*
         * 仅直连 / 仅代理：封面在本机取（仅代理经代理）。帝果是纯图源，直连比「后端中转」少一整圈；
         * 黄果旧版 / AI 的密文封面本机解不开时（字节认不出图片类型）才让后端解一次 —— 封面只是图，
         * 不算把内容请求交给了后端；其余失败一律按模式报错，不悄悄换路。
         * 后端转发：只让后端取（它会解密 / 补头），后端不通就按后端原话报错。
         */
        if (mode != ProxySettings.MODE_BACKEND) {
            if (mode == ProxySettings.MODE_PROXY) requireProxy();
            if (local != null) {
                try {
                    return local.coverData(url);
                } catch (IllegalStateException error) {
                    // 「封面不是可识别的图片」= 密文 / 乱码头，本机解不开；其它失败直接报
                    if (!String.valueOf(error.getMessage()).contains("不是可识别")) throw error;
                    Log.w(TAG, "本机解不开这张封面，改让后端解：" + error.getMessage());
                }
            }
            try {
                return remote.coverData(url);
            } catch (AccountService.AccountApiException error) {
                throw new IllegalStateException(label(mode) + "：后端也取不到这张封面（" + error.getMessage() + "）");
            }
        }
        try {
            return remote.coverData(url);
        } catch (AccountService.AccountApiException error) {
            /* 503 = 后端明确说「这个图床现在整站取不到」（熔断期）；
               纯图源（帝果）例外：它认手机出口，后端不通不代表手机也不通。 */
            if (error.status == 503 && coverDirectFirst() && local != null) return local.coverData(url, 5000);
            throw new IllegalStateException("后端转发：封面取不到（" + error.getMessage() + "）");
        }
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
        return byMode(() -> local.tags(), () -> remote.tags());
    }

    JSONObject tagListing(String slug, int page) throws Exception {
        if (!privateMode()) return hongguo.tagListing(slug, page);
        return byMode(() -> local.tagListing(slug, page), () -> remote.tagListing(slug, page));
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
