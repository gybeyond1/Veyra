package com.veyra.gybeyond;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * 把「五个私密源共用一张片单表」的旧数据拆成每源一张表。
 *
 * 纯逻辑、不碰存储，方便单独测。判定顺序：
 * <ol>
 *   <li>键前缀（{@code dsd|123}）—— 0.31.76 写入的记录；</li>
 *   <li>记录里的 {@code site} 字段；</li>
 *   <li>封面域名 —— 各家自己的域，能纠正「被错认领成别的源」的记录；</li>
 *   <li>都判不出来 —— 进 {@link #ORPHAN}，不显示。</li>
 * </ol>
 *
 * 第 4 条是这次的关键：0.31.72 之前所有源混在一张表、键是裸 id，那批记录本来就分不出
 * 谁是谁。以前为了「不让历史消失」把它们认领给当前源，结果禁果的片单里堆着帝果的剧。
 * 现在认不出的就是一概不显示 —— 宁可空着，也不能串。
 */
final class LedgerSplit {
    /** 认不出来源的记录落这里。 */
    static final String ORPHAN = "orphan";
    private static final char SITE_SEP = '|';

    private LedgerSplit() { }

    static boolean known(String id, List<String> sites) {
        return id != null && !id.isEmpty() && sites.contains(id);
    }

    /**
     * 从封面地址反推源。只认各家自己的域名，误判概率极低。
     */
    static String siteOfCover(String cover) {
        String value = cover == null ? "" : cover.trim().toLowerCase(Locale.ROOT);
        if (value.isEmpty()) return "";
        if (value.contains("dsd901.lol") || value.contains("dsd.com.se")) return "dsd";
        if (value.contains("huangju.net")) return "huangju";
        if (value.contains("huangguoai.io") || value.contains("huangguodrama.io")) return "huangguoai";
        if (value.contains("jinguoduanju.app") || value.contains("jgdj.app")) return "jinguoduanju";
        if (value.contains("zdmhyg.cn") || value.contains("lkkwip.cn")
                || value.contains("dr6skssi3nxbk.cloudfront.net") || value.contains("d2pypzndaqisk.cloudfront.net")) {
            return "cloudfront";
        }
        return "";
    }

    static String stripOwner(String key, List<String> sites) {
        int sep = key.indexOf(SITE_SEP);
        if (sep <= 0) return key;
        return known(key.substring(0, sep), sites) ? key.substring(sep + 1) : key;
    }

    static String ownerOf(String key, String declared, List<String> sites) {
        int sep = key.indexOf(SITE_SEP);
        if (sep > 0) {
            String head = key.substring(0, sep);
            if (known(head, sites)) return head;
        }
        return known(declared, sites) ? declared : "";
    }

    /** 收藏 / 历史：值是记录对象。返回「源 id 或 orphan」→ 该源的整张表。 */
    static Map<String, JSONObject> records(JSONObject old, List<String> sites) {
        Map<String, JSONObject> buckets = new LinkedHashMap<>();
        for (Iterator<String> keys = old.keys(); keys.hasNext();) {
            String key = keys.next();
            JSONObject item = old.optJSONObject(key);
            if (item == null) continue;
            String owner = ownerOf(key, item.optString("site", ""), sites);
            String byCover = siteOfCover(item.optString("cover", ""));
            if (!byCover.isEmpty()) owner = byCover;
            String inner = stripOwner(key, sites);
            if (owner.isEmpty()) {
                inner = key;
            } else {
                try { item.put("site", owner); } catch (Exception ignored) { }
            }
            String bucketName = owner.isEmpty() ? ORPHAN : owner;
            JSONObject bucket = buckets.get(bucketName);
            if (bucket == null) {
                bucket = new JSONObject();
                buckets.put(bucketName, bucket);
            }
            try { bucket.put(inner, item); } catch (Exception ignored) { }
        }
        return buckets;
    }

    /** 墓碑：值是时间戳。返回「源 id 或 orphan」→ 该源的整张墓碑表。 */
    static Map<String, JSONObject> stamps(JSONObject old, List<String> sites) {
        Map<String, JSONObject> buckets = new LinkedHashMap<>();
        for (Iterator<String> keys = old.keys(); keys.hasNext();) {
            String key = keys.next();
            long at = old.optLong(key);
            if (at <= 0) continue;
            String owner = ownerOf(key, "", sites);
            String bucketName = owner.isEmpty() ? ORPHAN : owner;
            JSONObject bucket = buckets.get(bucketName);
            if (bucket == null) {
                bucket = new JSONObject();
                buckets.put(bucketName, bucket);
            }
            try { bucket.put(stripOwner(key, sites), at); } catch (Exception ignored) { }
        }
        return buckets;
    }

    /** 生成测试/日志用的源清单。 */
    static List<String> sitesOf(String... ids) {
        ArrayList<String> list = new ArrayList<>();
        for (String id : ids) list.add(id);
        return list;
    }
}
