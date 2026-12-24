package com.veyra.gybeyond;

import android.app.Dialog;
import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * 统一的自绘确认框。
 *
 * <p>系统那套 {@code Theme_Material_Dialog_Alert} 在纯黑播放画面里会顶出一个灰白
 * 直角卡片，一眼就是 Android 4.x 的东西。这里改成深色圆角玻璃面板、当前主题的强调色
 * 主按钮，遥控器方向键能在两个按钮之间走，焦点有白色描边。</p>
 */
final class VeyraDialog {
    private VeyraDialog() { }

    /**
     * 面板本体（标题/正文/双按钮），Dialog 与活动内 overlay 共用同一套长相。
     * 按钮点击只回调，关窗/摘层由调用方负责。
     */
    private static LinearLayout buildPanel(Context context, String title, String message,
                                           String positiveText, String negativeText,
                                           Runnable onPositiveClick, Runnable onNegativeClick) {
        final float density = context.getResources().getDisplayMetrics().density;

        LinearLayout panel = new LinearLayout(context);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(px(density, 30), px(density, 26), px(density, 30), px(density, 22));
        GradientDrawable shell = new GradientDrawable();
        shell.setColor(0xF2181B1F);
        shell.setCornerRadius(px(density, 20));
        shell.setStroke(Math.max(1, px(density, 1)), 0x26FFFFFF);
        panel.setBackground(shell);

        TextView heading = new TextView(context);
        heading.setText(title);
        heading.setTextSize(20);
        heading.setTextColor(0xFFFFFFFF);
        heading.setTypeface(null, Typeface.BOLD);
        heading.setIncludeFontPadding(false);
        panel.addView(heading, new LinearLayout.LayoutParams(-1, -2));

        TextView body = new TextView(context);
        body.setText(message);
        body.setTextSize(15);
        body.setTextColor(0xFFB4BCC5);
        body.setLineSpacing(px(density, 6), 1f);
        LinearLayout.LayoutParams bodyParams = new LinearLayout.LayoutParams(-1, -2);
        bodyParams.topMargin = px(density, 12);
        panel.addView(body, bodyParams);

        LinearLayout row = new LinearLayout(context);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.END | Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams rowParams = new LinearLayout.LayoutParams(-1, -2);
        rowParams.topMargin = px(density, 26);
        panel.addView(row, rowParams);

        /* 两颗按钮完全同一套中性样式：常态半透明灰底 + 灰边 + 浅灰字，聚焦整块变白、
           字变深。不跟随主题——之前主按钮吃主题强调色，深色面板上一蓝一白两颗都像
           "已选中"，遥控器根本分不出焦点停在哪。现在亮块永远只有一颗。 */
        TextView negative = actionButton(context, density,
                negativeText == null ? "关闭" : negativeText, neutralStates(density), 0xFFCED3D8, 0xFF12161A);
        TextView positive = actionButton(context, density, positiveText,
                neutralStates(density), 0xFFCED3D8, 0xFF12161A);

        LinearLayout.LayoutParams negativeParams = new LinearLayout.LayoutParams(
                px(density, 124), px(density, 46));
        negativeParams.rightMargin = px(density, 12);
        row.addView(negative, negativeParams);
        row.addView(positive, new LinearLayout.LayoutParams(px(density, 124), px(density, 46)));

        negative.setOnClickListener(view -> { if (onNegativeClick != null) onNegativeClick.run(); });
        positive.setOnClickListener(view -> { if (onPositiveClick != null) onPositiveClick.run(); });
        /* 默认焦点落「取消/继续观看」：遥控器误按确定不会直接退出 */
        panel.setTag(negative);
        return panel;
    }

    static Dialog confirm(Context context, String title, String message,
                          String positiveText, String negativeText, Runnable onPositive) {
        final float density = context.getResources().getDisplayMetrics().density;
        final Dialog dialog = new Dialog(context,
                android.R.style.Theme_Translucent_NoTitleBar_Fullscreen);
        LinearLayout panel = buildPanel(context, title, message, positiveText, negativeText,
                () -> { dialog.dismiss(); if (onPositive != null) onPositive.run(); },
                dialog::dismiss);
        dialog.setContentView(panel);
        dialog.setCanceledOnTouchOutside(true);
        dialog.setOnShowListener(shown -> ((View) panel.getTag()).requestFocus());

        Window window = dialog.getWindow();
        if (window != null) {
            window.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            window.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
            WindowManager.LayoutParams attrs = window.getAttributes();
            attrs.dimAmount = 0.58f;
            window.setAttributes(attrs);
            window.setGravity(Gravity.CENTER);
            window.setLayout(Math.min(px(density, 430),
                    context.getResources().getDisplayMetrics().widthPixels - px(density, 48)),
                    WindowManager.LayoutParams.WRAP_CONTENT);
        }
        return dialog;
    }

    /**
     * 活动内 overlay 版确认框：整屏暗幕 + 居中面板，作为调用方根布局的顶层子 View 显示。
     *
     * <p>为什么不用 Dialog：通用包 TV 形态首页上，Dialog 独立半透明窗在 Gy 真机上
     * 完全不合成（暗幕和面板都看不到，页面还是首页），但焦点与按键都在（右键+确定
     * 能退出）；播放页同款 Dialog 却正常。首页原生层（splash/渲染自检）一直可见，
     * 说明活动窗口内顶层 View 这条渲染路径没问题——首页退出确认走这条，不再赌
     * Dialog 窗在各电视固件上的合成。调用方负责把返回的 View 加到根布局顶层、
     * 在 dispatchKeyEvent 里把方向/确定键交给焦点系统、返回键摘层。</p>
     */
    static View confirmOverlay(Context context, String title, String message,
                               String positiveText, String negativeText,
                               Runnable onPositive, Runnable onDismiss) {
        final float density = context.getResources().getDisplayMetrics().density;
        FrameLayout dim = new FrameLayout(context);
        dim.setBackgroundColor(0x94000000);
        dim.setClickable(true);
        dim.setFocusable(false);
        final boolean[] done = {false};
        Runnable dismiss = () -> {
            if (done[0]) return;
            done[0] = true;
            if (onDismiss != null) onDismiss.run();
        };
        LinearLayout panel = buildPanel(context, title, message, positiveText, negativeText,
                () -> { dismiss.run(); if (onPositive != null) onPositive.run(); },
                dismiss);
        panel.setClickable(true);
        int width = Math.min(px(density, 430),
                context.getResources().getDisplayMetrics().widthPixels - px(density, 48));
        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(
                width, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.CENTER);
        dim.addView(panel, params);
        dim.setOnClickListener(view -> dismiss.run());
        dim.addOnAttachStateChangeListener(new View.OnAttachStateChangeListener() {
            @Override public void onViewAttachedToWindow(View view) {
                ((View) panel.getTag()).requestFocus();
            }
            @Override public void onViewDetachedFromWindow(View view) { }
        });
        return dim;
    }

    private static TextView actionButton(Context context, float density, String text,
                                         StateListDrawable background,
                                         int normalText, int focusedText) {
        TextView view = new TextView(context);
        view.setText(text);
        view.setTextSize(15);
        view.setGravity(Gravity.CENTER);
        view.setTypeface(null, Typeface.BOLD);
        view.setIncludeFontPadding(false);
        view.setFocusable(true);
        view.setClickable(true);
        view.setBackground(background);
        view.setTextColor(new ColorStateList(
                new int[][]{new int[]{android.R.attr.state_focused}, new int[]{}},
                new int[]{focusedText, normalText}));
        return view;
    }

    /** 中性按钮：常态半透明灰，聚焦纯白。每次新建一份，两个按钮不共享 Drawable 状态。 */
    private static StateListDrawable neutralStates(float density) {
        StateListDrawable states = new StateListDrawable();
        GradientDrawable focused = round(density, 0xFFFFFFFF);
        focused.setStroke(Math.max(1, px(density, 1)), 0x99FFFFFF);
        GradientDrawable normal = round(density, 0x1AFFFFFF);
        normal.setStroke(Math.max(1, px(density, 1)), 0x33FFFFFF);
        states.addState(new int[]{android.R.attr.state_focused}, focused);
        states.addState(new int[]{}, normal);
        return states;
    }

    private static GradientDrawable round(float density, int color) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(color);
        drawable.setCornerRadius(px(density, 12));
        return drawable;
    }

    /** 实心 + 外圈白描边：遥控器聚焦时一眼能看出停在哪颗按钮上。 */
    private static GradientDrawable ring(float density, int color, int strokeColor) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(color);
        drawable.setCornerRadius(px(density, 12));
        drawable.setStroke(px(density, 3), strokeColor);
        return drawable;
    }

    private static int px(float density, int value) {
        return Math.round(value * density);
    }
}
