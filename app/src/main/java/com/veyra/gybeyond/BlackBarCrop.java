package com.veyra.gybeyond;

import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Rect;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;

import androidx.media3.ui.AspectRatioFrameLayout;
import androidx.media3.ui.PlayerView;

/**
 * 视频自带黑边（烤进画面里的 letterbox/pillarbox）识别与裁切填充。
 *
 * 采样帧从四边向内找近纯黑行/列，得到真实画面矩形（占帧宽高比例）。
 * 布局时把 PlayerView 放大/平移，使真实画面左右贴满容器宽度——
 * 黑边被裁到容器外，优先左右贴边（横屏全屏不再四周黑框）。
 */
final class BlackBarCrop {
    private BlackBarCrop() { }

    /** 返回 {left, top, right, bottom} 比例矩形；无明显黑边返回 null。 */
    static float[] detect(Bitmap frame) {
        if (frame == null || frame.getWidth() < 32 || frame.getHeight() < 32) return null;
        int w = frame.getWidth(), h = frame.getHeight();
        int[] pixels = new int[w * h];
        frame.getPixels(pixels, 0, w, 0, 0, w, h);
        int top = 0, bottom = h - 1, left = 0, right = w - 1;
        // 行列交替收两轮：先行后列，再在列范围内复核行，避免角落黑块干扰。
        for (int round = 0; round < 2; round++) {
            while (top < h * 0.38f && isBlackRow(pixels, w, top, left, right)) top++;
            while (bottom > h * 0.62f && isBlackRow(pixels, w, bottom, left, right)) bottom--;
            while (left < w * 0.38f && isBlackCol(pixels, w, left, top, bottom)) left++;
            while (right > w * 0.62f && isBlackCol(pixels, w, right, top, bottom)) right--;
        }
        float l = left / (float) w, t = top / (float) h;
        float r = (right + 1) / (float) w, b = (bottom + 1) / (float) h;
        if (r - l < 0.35f || b - t < 0.35f) return null;
        float cropX = l + (1f - r), cropY = t + (1f - b);
        if (cropX < 0.03f && cropY < 0.03f) return null;
        return new float[]{l, t, r, b};
    }

    /* 阈值别卡太死：压缩后的黑边亮度常在 16~30、还可能压着台标/字幕，
       98.5%+平均<16 会整行漏检。放宽到 97.5%+平均<20，靠多帧一致防暗场误判。 */
    private static boolean isBlackRow(int[] pixels, int w, int y, int left, int right) {
        long sum = 0;
        int dark = 0, count = Math.max(1, right - left + 1);
        for (int x = left; x <= right; x++) {
            int lum = luminance(pixels[y * w + x]);
            sum += lum;
            if (lum < 32) dark++;
        }
        return dark >= count * 0.975f && sum / (float) count < 20f;
    }

    private static boolean isBlackCol(int[] pixels, int w, int x, int top, int bottom) {
        long sum = 0;
        int dark = 0, count = Math.max(1, bottom - top + 1);
        for (int y = top; y <= bottom; y++) {
            int lum = luminance(pixels[y * w + x]);
            sum += lum;
            if (lum < 32) dark++;
        }
        return dark >= count * 0.975f && sum / (float) count < 20f;
    }

    private static int luminance(int color) {
        return (Color.red(color) * 299 + Color.green(color) * 587 + Color.blue(color) * 114) / 1000;
    }

    static boolean close(float[] a, float[] b) {
        if (a == null || b == null) return a == b;
        for (int i = 0; i < 4; i++) if (Math.abs(a[i] - b[i]) > 0.02f) return false;
        return true;
    }

    /** 真实画面宽高比。 */
    static float effectiveAspect(float videoAspect, float[] rect) {
        if (rect == null) return videoAspect;
        return videoAspect * (rect[2] - rect[0]) / Math.max(0.01f, rect[3] - rect[1]);
    }

    /**
     * 按真实画面左右贴满容器宽度布局 PlayerView；rect 为 null 时恢复铺满。
     *
     * 246 真机教训：只放大/平移 PlayerView 不够——竖屏看横屏视频时整个
     * PlayerView 还落在父容器内部，烤进画面的上下黑边根本没被父容器裁掉，
     * 黑边照样显示（控件却已按裁后比例定位，于是跨在黑边和背景之间）。
     * 必须再给 PlayerView（及其 surface 子视图）设 clipBounds 到真实画面
     * 矩形，黑边才真被裁掉、透出底下的模糊背景。
     */
    static void layout(PlayerView view, int parentW, int parentH, float videoAspect, float[] rect) {
        if (view == null) return;
        FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) view.getLayoutParams();
        if (lp == null) lp = new FrameLayout.LayoutParams(-1, -1);
        if (rect == null || parentW <= 0 || parentH <= 0 || videoAspect <= 0) {
            if (lp.width != -1 || lp.height != -1 || lp.leftMargin != 0 || lp.topMargin != 0) {
                lp.width = -1; lp.height = -1; lp.leftMargin = 0; lp.topMargin = 0;
                view.setLayoutParams(lp);
            }
            setClip(view, null);
            return;
        }
        view.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FIT);
        float contentW = Math.max(0.05f, rect[2] - rect[0]);
        float contentH = Math.max(0.05f, rect[3] - rect[1]);
        /* 真实画面 fit-inside：优先左右贴满容器宽度（Gy 定版），但竖屏视频
           在横屏容器（Pad 全屏/手机横拿）里按宽贴满会让真实画面高度超屏、
           上下被切——那种情况改按高度贴满、左右居中，画面完整不丢。 */
        float effAspect = effectiveAspect(videoAspect, rect);
        float dispW = Math.min(parentW, parentH * effAspect);
        int viewW = Math.round(dispW / contentW);
        int viewH = Math.round(viewW / videoAspect);
        int left = Math.round((parentW - dispW) / 2f - rect[0] * viewW);
        int top = Math.round((parentH - contentH * viewH) / 2f - rect[1] * viewH);
        if (lp.width != viewW || lp.height != viewH || lp.leftMargin != left || lp.topMargin != top
                || lp.gravity != (Gravity.TOP | Gravity.LEFT)) {
            lp.width = viewW; lp.height = viewH; lp.leftMargin = left; lp.topMargin = top;
            lp.gravity = Gravity.TOP | Gravity.LEFT;
            view.setLayoutParams(lp);
        }
        /* 真裁：clipBounds 用视图本地坐标，正好圈住真实画面那一块。 */
        Rect clip = new Rect(Math.round(rect[0] * viewW), Math.round(rect[1] * viewH),
                Math.round(rect[2] * viewW), Math.round(rect[3] * viewH));
        setClip(view, clip);
    }

    private static void setClip(PlayerView view, Rect clip) {
        Rect current = view.getClipBounds();
        if (clip == null ? current != null : !clip.equals(current)) view.setClipBounds(clip);
        /* TextureView 是独立硬件层，祖先 clip 在个别机型上不一定压得住，
           给 surface 子视图同一矩形双保险（它与 PlayerView 同尺寸同原点）。 */
        View surface = view.getVideoSurfaceView();
        if (surface != null) {
            Rect surfaceClip = surface.getClipBounds();
            if (clip == null ? surfaceClip != null : !clip.equals(surfaceClip)) {
                surface.setClipBounds(clip == null ? null : new Rect(clip));
            }
        }
    }
}
