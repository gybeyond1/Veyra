package com.veyra.gybeyond;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 把红果评论 / 弹幕里的方括号表情标记（[微笑] [尬笑] [舔屏] …）替换成 Emoji。
 *
 * 精确词表按用户给的官方表情表逐个对应（52 个），和网页端 / 源站一致。
 * 另外留两层兜底，防止源站以后新增表情时在评论区漏出一串方括号：
 *   1) 精确词表：官方 52 个标记 → 对应 Emoji；
 *   2) 关键字模糊：没精确命中的中文标记按语义猜一个 Emoji；
 *   3) 终极兜底：还不行就去掉方括号、保留词本身（"[新表情]"→"新表情"）。
 * 纯英文/数字标记（[VIP] [1]）原样保留，不误伤正文里的正常括号。
 *
 * 评论面板和弹幕覆盖层都走这里，两端表现一致。
 */
final class EmojiText {
    private EmojiText() { }

    private static final Map<String, String> EMOJI = new LinkedHashMap<>();
    static {
        /* ===== 用户给的官方表情表：精确对应，不改词只换 Emoji ===== */
        put("微笑", "🙂"); put("偷笑", "🤭"); put("笑", "😄"); put("什么", "❓");
        put("害羞", "🥰"); put("爱慕", "😍"); put("飞吻", "😘"); put("奸笑", "😏");
        put("尬笑", "😅"); put("思考", "🤔"); put("撇嘴", "😙"); put("做鬼脸", "😜");
        put("酷", "😎"); put("翻白眼", "🙄"); put("惊呆", "😱"); put("震惊", "😲");
        put("送心", "🫰"); put("委屈", "🥺"); put("快哭了", "😢"); put("笑哭", "😂");
        put("哭", "😭"); put("大笑", "😆"); put("舔屏", "😍"); put("怒", "😡");
        put("捂脸", "🤦"); put("吐", "🤮"); put("恐惧", "😨"); put("抓狂", "😤");
        put("敬礼", "🫡"); put("石化", "🗿"); put("OK", "👌"); put("赞", "👍");
        put("爱心", "❤️"); put("伤心", "💔"); put("KISS", "💋"); put("懂了", "🤓");
        put("探究", "🧐"); put("重拳出击", "👊"); put("吃瓜", "🍉"); put("盯", "👀");
        put("你细品", "🧐"); put("赶稿中", "✍️"); put("注意", "⚠️"); put("饱了", "🤤");
        put("码住", "📌"); put("学会了", "📝"); put("顶帖", "📢"); put("求爆更", "📣");
        put("求关注", "🙏"); put("爽", "😆"); put("没看够", "🥺"); put("送花", "🌹");
        put("鼓掌", "👏"); put("点赞", "👍");
    }

    /* 关键字模糊表：长词在前，先匹配长词再匹配单字。只处理含中文的标记。
       仅在精确表没命中时兜底，保证新表情也不会漏出方括号。 */
    private static final String[][] KEYWORDS = {
        {"重拳出击", "👊"}, {"求爆更", "📣"}, {"求关注", "🙏"}, {"你细品", "🧐"},
        {"做鬼脸", "😜"}, {"翻白眼", "🙄"}, {"没看够", "🥺"}, {"赶稿中", "✍️"},
        {"学会了", "📝"}, {"顶帖", "📢"}, {"码住", "📌"}, {"送心", "🫰"},
        {"快哭了", "😢"}, {"惊呆", "😱"}, {"震惊", "😲"}, {"笑哭", "😂"},
        {"尬笑", "😅"}, {"舔屏", "😍"}, {"偷笑", "🤭"}, {"奸笑", "😏"},
        {"大笑", "😆"}, {"捂脸", "🤦"}, {"恐惧", "😨"}, {"抓狂", "😤"},
        {"敬礼", "🫡"}, {"石化", "🗿"}, {"思考", "🤔"}, {"撇嘴", "😙"},
        {"委屈", "🥺"}, {"愤怒", "😡"}, {"伤心", "💔"}, {"懂了", "🤓"},
        {"探究", "🧐"}, {"吃瓜", "🍉"}, {"注意", "⚠️"}, {"饱了", "🤤"},
        {"害羞", "🥰"}, {"爱慕", "😍"}, {"飞吻", "😘"}, {"送花", "🌹"},
        {"微笑", "🙂"}, {"什么", "❓"}, {"酷", "😎"}, {"怒", "😡"},
        {"吐", "🤮"}, {"哭", "😭"}, {"笑", "😄"}, {"盯", "👀"},
        {"赞", "👍"}, {"爽", "😆"}, {"爱心", "❤️"},
        {"鼓掌", "👏"}, {"点赞", "👍"},
    };

    /* 只匹配「中文内容的方括号标记」，长度 1~10。英文/数字标记不碰。 */
    private static final Pattern TAG = Pattern.compile("\\[([^\\]\\[]{1,10})\\]");

    private static void put(String key, String value) {
        EMOJI.put("[" + key + "]", value);
    }

    /** 命中 [xxx] 就换 Emoji；未命中按关键字模糊；还不行去掉方括号；纯英文数字原样保留。 */
    static String convert(String text) {
        if (text == null || text.indexOf('[') < 0) return text;
        /* 1) 精确词表替换 */
        String out = text;
        for (Map.Entry<String, String> entry : EMOJI.entrySet()) {
            if (out.indexOf(entry.getKey()) >= 0) {
                out = out.replace(entry.getKey(), entry.getValue());
            }
        }
        /* 2) 剩余标记：模糊匹配 + 终极兜底 */
        Matcher m = TAG.matcher(out);
        StringBuffer sb = new StringBuffer();
        while (m.find()) {
            String rep = fuzzy(m.group(1));
            m.appendReplacement(sb, Matcher.quoteReplacement(rep == null ? m.group(0) : rep));
        }
        m.appendTail(sb);
        return sb.toString();
    }

    private static String fuzzy(String inner) {
        /* 只处理含中文的标记，避免误伤 [1] [VIP] [abc] 这类正文括号 */
        boolean cjk = false;
        for (int i = 0; i < inner.length(); i++) {
            char c = inner.charAt(i);
            if (c >= 0x4e00 && c <= 0x9fff) { cjk = true; break; }
        }
        if (!cjk) return null;
        for (String[] kv : KEYWORDS) {
            if (inner.contains(kv[0])) return kv[1];
        }
        /* 终极兜底：保留词本身，去掉方括号 */
        return inner;
    }
}
