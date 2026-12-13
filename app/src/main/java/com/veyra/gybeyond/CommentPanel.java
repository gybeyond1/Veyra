package com.veyra.gybeyond;

import android.content.Context;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 分集评论面板：右侧滑出的只读列表，20 条一页，用服务端下发的 cursor 续读。
 *
 * 只读匿名接口，没有发送/点赞，所以界面上也不给这些按钮 —— 免得点了没反应。
 */
final class CommentPanel extends LinearLayout {
    private final DualContentRepository repository;
    private final String seriesId;
    private final String episodeId;
    private final int episodeNumber;
    /** 电视端：三米外看，字号和行距都要放大，操作全交给遥控器。 */
    private final boolean tv;
    /** 平板：观看距离介于手机与电视之间，字号/行距只上调一档，不套电视那套。
     *  宽度上限不在这里——由 PlayerActivity.openComments 按方向与黑边宽度给。 */
    private final boolean tablet;

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "comment-panel");
        thread.setDaemon(true);
        return thread;
    });

    private final LinearLayout header;
    private final LinearLayout list;
    private final TextView status;
    private final TextView more;
    private View firstRow;
    private String cursor = "";
    private boolean busy = false;
    private boolean finished = false;
    private int loaded = 0;

    CommentPanel(Context context, DualContentRepository repository, String seriesId,
                 String episodeId, int episodeNumber, boolean tv) {
        super(context);
        this.repository = repository;
        this.seriesId = seriesId;
        this.episodeId = episodeId;
        this.episodeNumber = episodeNumber;
        this.tv = tv;
        this.tablet = !tv && DeviceProfile.isTablet(context);
        setOrientation(VERTICAL);
        setPadding(dp(pick(32, 20, 16)), dp(pick(28, 18, 14)), dp(pick(32, 20, 16)), dp(pick(22, 16, 12)));
        GradientDrawable background = new GradientDrawable();
        background.setColor(tv ? 0xFF121316 : 0xF2141519);
        background.setCornerRadius(dp(pick(22, 20, 18)));
        if (tv) background.setStroke(dp(2), 0xFF796D53);
        setBackground(background);

        header = new LinearLayout(context);
        header.setGravity(Gravity.CENTER_VERTICAL);
        TextView title = new TextView(context);
        title.setText("评论 · 第 " + episodeNumber + " 集");
        title.setTextSize(pick(26, 19, 17));
        title.setTypeface(null, android.graphics.Typeface.BOLD);
        title.setTextColor(Color.WHITE);
        header.addView(title, new LayoutParams(0, -2, 1));
        /* 不给关闭按钮：手机上点评论外面就收，电视上按返回就收。
           三米外多一颗只能靠遥控器挪过去点的按钮，纯粹是负担。 */
        addView(header, new LayoutParams(-1, -2));

        status = new TextView(context);
        status.setTextSize(pick(16, 13, 12));
        status.setTextColor(0xFF9AA0AA);
        status.setPadding(0, dp(pick(12, 8, 6)), 0, dp(pick(14, 10, 8)));
        status.setText("正在读取…");
        addView(status, new LayoutParams(-1, -2));

        list = new LinearLayout(context);
        list.setOrientation(VERTICAL);
        ScrollView scroll = new ScrollView(context);
        scroll.setVerticalScrollBarEnabled(false);
        scroll.setClipToPadding(false);
        scroll.addView(list, new LayoutParams(-1, -2));
        if (!tv) {
            /* 手机端：滑到底自动续页，和电视端焦点到底、电脑端距底 60px 一个意思 ——
               不再放一颗要用户专门去点的「加载更多」。距底 80dp 就预加载，还没停到底下一页已接上。 */
            scroll.setOnScrollChangeListener((v, scrollX, scrollY, oldScrollX, oldScrollY) -> {
                if (busy || finished) return;
                /* 回调里的 v 静态类型是 View，没有 getChildAt；用外层 ScrollView 引用取内容视图。 */
                View content = scroll.getChildAt(0);
                if (content != null && scrollY + v.getHeight() >= content.getMeasuredHeight() - dp(80)) load();
            });
        }
        addView(scroll, new LayoutParams(-1, 0, 1f));

        more = new TextView(context);
        more.setTextSize(pick(19, 14, 13));
        more.setGravity(Gravity.CENTER);
        more.setTextColor(Color.WHITE);
        GradientDrawable button = new GradientDrawable();
        button.setColor(0xFF262A31);
        button.setCornerRadius(dp(pick(16, 14, 12)));
        more.setBackground(button);
        more.setPadding(dp(12), dp(pick(18, 12, 10)), dp(12), dp(pick(18, 12, 10)));
        more.setText("加载更多");
        more.setVisibility(GONE);
        if (tv) {
            more.setFocusable(true);
            more.setFocusableInTouchMode(false);
            more.setOnFocusChangeListener((view, hasFocus) -> {
                GradientDrawable face = new GradientDrawable();
                face.setColor(hasFocus ? 0xFF3A4048 : 0xFF262A31);
                face.setCornerRadius(dp(16));
                if (hasFocus) face.setStroke(dp(2), 0xFFFFD45B);
                view.setBackground(face);
            });
        }
        more.setOnClickListener(view -> load());
        addView(more, new LayoutParams(-1, -2));

        load();
    }

    /** 打开面板时把遥控器焦点放到第一条评论上；一条都没有（加载失败）就落到「重试」。 */
    void focusDefault() {
        if (firstRow != null && firstRow.isAttachedToWindow()) { firstRow.requestFocus(); return; }
        if (more != null && more.getVisibility() == VISIBLE) more.requestFocus();
    }

    /** 嵌进平板平行侧栏时调用：侧栏已有 tab 头与玻璃底，这里撤掉自带标题与背景，
     *  只留状态行与列表，避免双层标题/双层圆角。手机/TV 独立抽屉不调用，样子不变。 */
    void setEmbedded() {
        setBackground(null);
        header.setVisibility(GONE);
        setPadding(dp(20), dp(2), dp(20), dp(16));
    }

    void destroy() {
        worker.shutdownNow();
        main.removeCallbacksAndMessages(null);
    }

    private void load() {
        if (busy || finished || episodeId == null || episodeId.isEmpty()) return;
        busy = true;
        /* 续页全靠滚动/焦点到底自动触发，按钮不再当「加载更多」用，加载中别再露出「正在读取…」。
           失败时才会把它翻出来当「重试」入口。 */
        more.setVisibility(GONE);
        more.setEnabled(false);
        final String requestCursor = cursor;
        worker.execute(() -> {
            JSONObject result = null;
            String failure = null;
            try {
                result = repository.comments(seriesId, episodeId, requestCursor);
            } catch (Exception error) {
                failure = error.getMessage();
            }
            final JSONObject data = result;
            final String error = failure;
            main.post(() -> {
                busy = false;
                more.setEnabled(true);
                if (data == null) {
                    status.setText(error == null ? "评论暂时无法读取" : error);
                    more.setText("重试");
                    more.setVisibility(VISIBLE);
                    return;
                }
                JSONArray items = data.optJSONArray("items");
                for (int i = 0; items != null && i < items.length(); i++) {
                    JSONObject item = items.optJSONObject(i);
                    if (item != null) addRow(item);
                    loaded += 1;
                }
                String next = data.optString("nextCursor", "");
                boolean hasMore = data.optBoolean("hasMore", false) && !next.isEmpty();
                cursor = next;
                finished = !hasMore;
                long total = data.optLong("total", 0);
                status.setText(loaded == 0 ? "这一集还没有评论"
                        : (total > 0 ? "共 " + total + " 条 · 已显示 " + loaded + " 条" : "已显示 " + loaded + " 条"));
                /* 按钮常隐藏：有下一页靠滚动/焦点到底自动续，到底了也不用「已经到底了」提示。
                   只有上面的失败分支会把 more 翻出来当「重试」。 */
                more.setVisibility(GONE);
            });
        });
    }

    private void addRow(JSONObject item) {
        LinearLayout row = new LinearLayout(getContext());
        row.setOrientation(VERTICAL);
        row.setPadding(dp(pick(20, 16, 12)), dp(pick(16, 12, 10)), dp(pick(20, 16, 12)), dp(pick(16, 12, 10)));
        GradientDrawable card = new GradientDrawable();
        card.setColor(0xFF1D2027);
        card.setCornerRadius(dp(pick(16, 14, 12)));
        row.setBackground(card);
        /* 电视端没有手指，只能靠遥控器上下走：每条评论自己可聚焦，ScrollView 才会自动滚。 */
        row.setFocusable(tv);
        row.setFocusableInTouchMode(false);
        GradientDrawable focused = new GradientDrawable();
        focused.setColor(0xFF262B33);
        focused.setCornerRadius(dp(pick(16, 14, 12)));
        focused.setStroke(dp(pick(3, 2, 2)), 0xFFFFD45B);
        row.setOnFocusChangeListener((view, hasFocus) -> {
            view.setBackground(hasFocus ? focused : card);
            /* 电视端：焦点走到列表底部就自动续页，和电脑端「滚到距底 60px 自动拉下一页」
               同一个体验 —— 不必再把遥控器挪到「加载更多」按钮上点一下。
               倒数两条就预加载：用户还在往下走，下一页已经接上，看不到等待。 */
            if (tv && hasFocus && nearBottom(view)) load();
        });

        LinearLayout head = new LinearLayout(getContext());
        head.setGravity(Gravity.CENTER_VERTICAL);
        TextView author = new TextView(getContext());
        author.setText(item.optString("author", "匿名用户"));
        author.setTextSize(pick(18, 13, 12));
        author.setTextColor(0xFFFFD45B);
        head.addView(author, new LayoutParams(0, -2, 1));
        TextView when = new TextView(getContext());
        when.setText(relative(item.optLong("created", 0)));
        when.setTextSize(pick(14, 12, 11));
        when.setTextColor(0xFF8A9099);
        head.addView(when);
        row.addView(head, new LayoutParams(-1, -2));

        TextView content = new TextView(getContext());
        /* [爽] [赞] [笑哭] 等源站表情标记换成 Emoji，未识别的原样保留。 */
        content.setText(EmojiText.convert(item.optString("content", "")));
        content.setTextSize(pick(19, 15, 13));
        content.setTextColor(0xFFE6E8EC);
        content.setLineSpacing(dp(pick(5, 3, 2)), 1f);
        content.setPadding(0, dp(pick(9, 6, 5)), 0, 0);
        row.addView(content, new LayoutParams(-1, -2));

        int likes = item.optInt("likes", 0);
        if (likes > 0) {
            TextView digg = new TextView(getContext());
            digg.setText("赞 " + likes);
            digg.setTextSize(pick(14, 12, 11));
            digg.setTextColor(0xFF8A9099);
            digg.setPadding(0, dp(pick(7, 5, 4)), 0, 0);
            row.addView(digg, new LayoutParams(-1, -2));
        }

        if (tv && firstRow == null) firstRow = row;
        LayoutParams params = new LayoutParams(-1, -2);
        params.bottomMargin = dp(pick(14, 10, 8));
        list.addView(row, params);
        if (tv && firstRow == row) {
            /* 面板先开、评论后到：数据回来时把焦点从「正在读取」挪到第一条评论上 */
            View current = getRootView().findFocus();
            if (current == null || current == more) row.post(row::requestFocus);
        }
    }

    /** 焦点是否落在列表倒数两条内。底部续页用：还没走到底就已经把下一页备好。 */
    private boolean nearBottom(View view) {
        int count = list.getChildCount();
        return count > 0 && list.indexOfChild(view) >= count - 2;
    }

    private static String relative(long seconds) {
        if (seconds <= 0) return "";
        long at = seconds > 1_000_000_000_000L ? seconds : seconds * 1000L;
        long diff = System.currentTimeMillis() - at;
        if (diff < 0) return "";
        long minute = 60_000L, hour = 60 * minute, day = 24 * hour;
        if (diff < hour) return Math.max(1, diff / minute) + " 分钟前";
        if (diff < day) return (diff / hour) + " 小时前";
        if (diff < 30 * day) return (diff / day) + " 天前";
        java.text.SimpleDateFormat format = new java.text.SimpleDateFormat("M 月 d 日");
        return format.format(new java.util.Date(at));
    }

    /** 三档尺寸：电视 / 平板 / 手机。手机值与改动前逐字一致。 */
    private int pick(int tvValue, int tabletValue, int phoneValue) {
        return tv ? tvValue : tablet ? tabletValue : phoneValue;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
