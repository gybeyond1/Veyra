package com.veyra.gybeyond;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.text.TextPaint;
import android.view.View;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * 时间轴弹幕覆盖层。
 *
 * 数据来自 commentapi 的 comment_type=20（每条带 offset_time 毫秒），按 30 秒一段向后取，
 * 播放时整段喂进来。绘制按「已过时间 / 横穿时长」算横向位置，车道在灌数据时一次分好，
 * 不同字号/区域改动会重排车道。
 *
 * 没有任何写接口：只读、匿名、不登录。
 */
final class DanmakuView extends View {
    static final class Item {
        final String text;
        final long timeMS;
        int lane;
        float textWidth;
        long durationMS;

        Item(String text, long timeMS) {
            /* 弹幕里的 [爽] [赞] [笑哭] 等标记换成 Emoji，未识别的原样保留。 */
            this.text = EmojiText.convert(text);
            this.timeMS = timeMS;
        }
    }

    /** 一条弹幕从右侧进到左侧出所需的毫秒数。 */
    private static final long TRAVEL_MS = 9000L;

    private final List<Item> rawItems = new ArrayList<>();
    private final List<Item> items = new ArrayList<>();
    private final TextPaint fill = new TextPaint(Paint.ANTI_ALIAS_FLAG);
    private final TextPaint stroke = new TextPaint(Paint.ANTI_ALIAS_FLAG);
    private final Paint.FontMetrics metrics = new Paint.FontMetrics();

    private final float density;
    private int fontSize = 22;
    private int fixedLanes = 0;
    private String area = "top";
    private int alphaPercent = 85;
    private boolean merge = true;
    private boolean enabled = true;

    long positionMS = 0L;
    private long baseAt = 0L;
    private boolean animating = false;
    private boolean relayoutPending = false;

    private int laneCount = 6;
    private int topInsetPx = 0;
    private float laneHeight = 0f;
    private float areaTop = 0f;
    private float areaBottom = 0f;
    private long maxDurationMS = TRAVEL_MS;

    DanmakuView(Context context) {
        super(context);
        density = context.getResources().getDisplayMetrics().density;
        fill.setColor(Color.WHITE);
        stroke.setColor(Color.BLACK);
        stroke.setStyle(Paint.Style.STROKE);
        stroke.setStrokeJoin(Paint.Join.ROUND);
        fill.setTypeface(Typeface.DEFAULT_BOLD);
        stroke.setTypeface(Typeface.DEFAULT_BOLD);
        applyStyle();
        setWillNotDraw(false);
    }

    /** 开关：关掉时整层隐藏，也不再去画。 */
    void setDanmakuEnabled(boolean value) {
        enabled = value;
        setVisibility(value ? VISIBLE : GONE);
        invalidate();
    }

    boolean danmakuEnabled() { return enabled; }

    /** 顶部避让（手机端标题栏下方）：弹幕整体下移，不跟标题重叠。0=不避让。 */
    void setTopInsetPx(int px) {
        int value = Math.max(0, px);
        if (value == topInsetPx) return;
        topInsetPx = value;
        relayout();
    }

    void setFontSize(int sp) {
        fontSize = Math.max(12, Math.min(48, sp));
        applyStyle();
        relayout();
    }

    int fontSize() { return fontSize; }

    void setLanes(int value) {
        fixedLanes = Math.max(0, Math.min(20, value));
        relayout();
    }

    int lanes() { return fixedLanes; }

    void setArea(String value) {
        area = value == null ? "top" : value;
        relayout();
    }

    String area() { return area; }

    void setAlphaPercent(int value) {
        alphaPercent = Math.max(20, Math.min(100, value));
        applyStyle();
    }

    int alphaPercent() { return alphaPercent; }

    void setMerge(boolean value) {
        merge = value;
        relayout();
    }

    boolean merge() { return merge; }

    private void applyStyle() {
        fill.setTextSize(fontSize * density);
        stroke.setTextSize(fontSize * density);
        fill.setAlpha(Math.round(255 * alphaPercent / 100f));
        /* 描边别跟填充一起淡：旧版 3.2dp 粗描边+85% 透明度，字糊成一团。
           改细描边（约字号 7.5%）+ 描边保底 92% 不透明，白字边缘才利落。 */
        stroke.setStrokeWidth(Math.max(1.2f * density, fontSize * density * 0.075f));
        stroke.setAlpha(Math.round(255 * Math.max(alphaPercent, 92) / 100f));
        fill.getFontMetrics(metrics);
    }

    /** 整段替换（同一集换集时用）。 */
    void setItems(List<Item> values) {
        rawItems.clear();
        if (values != null) rawItems.addAll(values);
        rawItems.sort(Comparator.comparingLong(item -> item.timeMS));
        relayout();
        invalidate();
    }

    /** 追加下一段（30 秒一批）。 */
    void appendItems(List<Item> values) {
        if (values == null || values.isEmpty()) return;
        rawItems.addAll(values);
        rawItems.sort(Comparator.comparingLong(item -> item.timeMS));
        relayout();
        invalidate();
    }

    void clear() {
        rawItems.clear();
        items.clear();
        positionMS = 0L;
        baseAt = android.os.SystemClock.elapsedRealtime();
        invalidate();
    }

    /** 播放中开启：帧间自己按墙钟推算位置，滚动才连续。 */
    void setAnimating(boolean value) {
        long now = android.os.SystemClock.elapsedRealtime();
        positionMS = playhead();
        baseAt = now;
        animating = value;
        invalidate();
    }

    /** 当前播放位置：暂停时等于最后一次 setPosition，播放中按墙钟向前推。 */
    private long playhead() {
        if (!animating) return positionMS;
        return positionMS + Math.max(0L, android.os.SystemClock.elapsedRealtime() - baseAt);
    }

    void setPosition(long ms) {
        long now = android.os.SystemClock.elapsedRealtime();
        long value = Math.max(0L, ms);
        if (value == positionMS && animating) return;
        positionMS = value;
        baseAt = now;
        if (enabled) invalidate();
    }

    /** 车道与区域：字号/密度变化后重排，避免叠字。 */
    private void relayout() {
        if (getHeight() == 0 || getWidth() == 0) {
            /* 还没量到尺寸（或当前是 GONE）：等下一次布局，别排一串 post 空转。 */
            if (!relayoutPending && getVisibility() == VISIBLE && getWidth() == 0) {
                relayoutPending = true;
                post(() -> { relayoutPending = false; relayout(); });
            }
            return;
        }
        laneHeight = (fontSize * density) * 1.55f;
        float height = getHeight();
        switch (area == null ? "top" : area) {
            case "middle":
                areaTop = height * 0.30f;
                areaBottom = height * 0.72f;
                break;
            case "bottom":
                areaTop = height * 0.55f;
                areaBottom = height * 0.94f;
                break;
            case "full":
                areaTop = height * 0.04f;
                areaBottom = height * 0.94f;
                break;
            default:
                areaTop = height * 0.06f;
                areaBottom = height * 0.46f;
                break;
        }
        /* 顶部/全屏区域先让开标题栏；中间/底部区域本就在标题下方，不动 */
        if (("top".equals(area) || "full".equals(area)) && topInsetPx > areaTop) {
            areaTop = Math.min(topInsetPx, Math.max(areaTop, areaBottom - laneHeight));
        }
        int fit = Math.max(1, (int) ((areaBottom - areaTop) / laneHeight));
        laneCount = fixedLanes > 0 ? Math.min(fixedLanes, fit) : Math.min(fit, 8);

        /* 碰撞分配（参考 CommentCoreLibrary #77）：全轨忙就丢弃，绝不硬塞重叠；
           恒定像素速度（屏宽/9s），长弹幕只是走得久、不追尾短弹幕。
           同轨下一条必须等上一条尾巴完全进屏再留 28dp 间隔；同屏再设上限。 */
        float speedPxPerMs = Math.max(1f, getWidth()) / (float) TRAVEL_MS;
        float gapPx = 28f * density;
        int maxOnScreen = Math.max(12, laneCount * 3);
        List<Item> laneLast = new ArrayList<>();
        for (int i = 0; i < laneCount; i++) laneLast.add(null);
        List<Long> activeExitAt = new ArrayList<>();
        Map<String, Integer> merged = new HashMap<>();
        items.clear();
        maxDurationMS = TRAVEL_MS;
        for (Item raw : rawItems) {
            Item target = raw;
            if (merge) {
                Integer seen = merged.get(raw.text);
                if (seen != null) {
                    boolean exists = false;
                    for (int i = items.size() - 1; i >= 0 && i >= items.size() - 40; i--) {
                        if (items.get(i).text.startsWith(raw.text)) { exists = true; break; }
                    }
                    merged.put(raw.text, seen + 1);
                    if (exists) continue;
                    target = new Item(raw.text + " ×" + (seen + 1), raw.timeMS);
                } else {
                    merged.put(raw.text, 1);
                }
            }
            target.textWidth = fill.measureText(target.text);
            target.durationMS = Math.round((getWidth() + target.textWidth) / speedPxPerMs);
            final long itemTime = target.timeMS;
            activeExitAt.removeIf(exitAt -> exitAt <= itemTime);
            if (activeExitAt.size() >= maxOnScreen) continue;
            int lane = -1;
            for (int i = 0; i < laneCount; i++) {
                Item prev = laneLast.get(i);
                if (prev == null || target.timeMS >= prev.timeMS
                        + Math.round((prev.textWidth + gapPx) / speedPxPerMs)) {
                    lane = i;
                    break;
                }
            }
            if (lane < 0) continue; // 全轨忙：丢弃，不叠字
            target.lane = lane;
            laneLast.set(lane, target);
            activeExitAt.add(target.timeMS + target.durationMS);
            maxDurationMS = Math.max(maxDurationMS, target.durationMS);
            items.add(target);
        }
        items.sort(Comparator.comparingLong(item -> item.timeMS));
        invalidate();
    }

    @Override
    protected void onSizeChanged(int width, int height, int oldWidth, int oldHeight) {
        super.onSizeChanged(width, height, oldWidth, oldHeight);
        relayout();
    }

    @Override
    protected void onDraw(Canvas canvas) {
        super.onDraw(canvas);
        if (!enabled || getWidth() == 0) return;
        fill.setAlpha(Math.round(255 * alphaPercent / 100f));
        stroke.setAlpha(Math.round(255 * Math.max(alphaPercent, 92) / 100f));
        long now = playhead();
        if (!items.isEmpty()) {
            long from = now - maxDurationMS;
            float speedPxPerMs = Math.max(1f, getWidth()) / (float) TRAVEL_MS;
            int start = lowerBound(from);
            float width = getWidth();
            for (int i = start; i < items.size(); i++) {
                Item item = items.get(i);
                long elapsed = now - item.timeMS;
                if (elapsed < 0) break;
                if (elapsed > item.durationMS) continue;
                float x = width - speedPxPerMs * elapsed;
                float baseline = areaTop + item.lane * laneHeight
                        - metrics.ascent + (laneHeight - (metrics.descent - metrics.ascent)) / 2f;
                canvas.drawText(item.text, x, baseline, stroke);
                canvas.drawText(item.text, x, baseline, fill);
            }
        }
        if (animating) postInvalidateOnAnimation();
    }

    private int lowerBound(long timeMS) {
        int low = 0, high = items.size() - 1, answer = items.size();
        while (low <= high) {
            int mid = (low + high) >>> 1;
            if (items.get(mid).timeMS >= timeMS) { answer = mid; high = mid - 1; }
            else low = mid + 1;
        }
        return answer;
    }
}
