package com.veyra.gybeyond;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * 把红果评论 / 弹幕里的方括号表情标记（[爽] [赞] [笑哭] …）替换成 Emoji。
 *
 * 源站下发的是文本占位符，不是图片：评论区直接显示 [爽] 就成了一串乱码样的方括号。
 * 这里做一张映射表，命中的替换成对应 Emoji，没命中的原样保留（新表情不断出新，
 * 保底不能把正文吃掉）。评论面板和弹幕覆盖层都走这里，两端表现一致。
 */
final class EmojiText {
    private EmojiText() { }

    private static final Map<String, String> EMOJI = new LinkedHashMap<>();
    static {
        // 高频斗图 / 情绪
        put("赞", "👍"); put("强", "💪"); put("爽", "😆"); put("笑哭", "😂");
        put("哈哈", "😄"); put("笑", "😄"); put("大笑", "😆"); put("偷笑", "🤭");
        put("可爱", "🥰"); put("爱心", "❤️"); put("心", "❤️"); put("玫瑰", "🌹");
        put("尴尬", "😳"); put("流泪", "😭"); put("哭", "😭"); put("难过", "😢");
        put("生气", "😠"); put("怒", "😡"); put("惊恐", "😱"); put("惊讶", "😲");
        put("思考", "🤔"); put("疑问", "❓"); put("问号", "❓"); put("叹气", "😮‍💨");
        put("困", "😴"); put("睡", "😴"); put("生病", "🤒"); put("吐", "🤮");
        put("鼓掌", "👏"); put("OK", "👌"); put("ok", "👌"); put("胜利", "✌️");
        put("抱拳", "🙏"); put("拜托", "🙏"); put("握手", "🤝"); put("加油", "💪");
        put("火", "🔥"); put("赞不绝口", "👍"); put("色", "😍"); put("流鼻血", "🤤");
        put("捂脸", "🤦"); put("扶额", "🤦"); put("鬼脸", "😜"); put("调皮", "😜");
        put("眨眼", "😉"); put("酷", "😎"); put("墨镜", "😎"); put("钱", "💰");
        put("礼物", "🎁"); put("烟花", "🎆"); put("蛋糕", "🎂"); put("星", "⭐");
        put("赞赞", "👍"); put("嘿哈", "😏"); put("呲牙", "😁"); put("憨笑", "😄");
        put("小眼睛", "👀"); put("白眼", "🙄"); put("哼", "😤"); put("哈欠", "🥱");
        put("烟花棒", "🎆"); put("打call", "📣"); put("吃瓜", "🍉"); put("柠檬", "🍋");
        put("啤酒", "🍺"); put("咖啡", "☕"); put("西瓜", "🍉"); put("赞哦", "👍");
    }

    private static void put(String key, String value) {
        EMOJI.put("[" + key + "]", value);
    }

    /** 命中 [xxx] 就换 Emoji，未命中的标记原样保留。 */
    static String convert(String text) {
        if (text == null || text.indexOf('[') < 0) return text;
        String out = text;
        for (Map.Entry<String, String> entry : EMOJI.entrySet()) {
            if (out.indexOf(entry.getKey()) >= 0) {
                out = out.replace(entry.getKey(), entry.getValue());
            }
        }
        return out;
    }
}
