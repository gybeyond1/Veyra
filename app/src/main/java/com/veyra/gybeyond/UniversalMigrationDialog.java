package com.veyra.gybeyond;

import android.app.Activity;
import android.app.Dialog;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;

import java.io.File;

/**
 * v0.31.329 分设备包（mobile/pad/tv/tvlegacy）最后一版的迁移引导全屏弹窗。
 *
 * <p>四 flavor 共用 src/main 一份原生实现，不进三套 assets：不依赖 WebView 加载与
 * 登录态，遥控器焦点与返回键都由原生 Dialog 管，API 22 老电视直接能跑。
 * 每次冷启动（进程内只弹一次）都弹，返回键 / 「稍后再说」可关，下次打开再弹；
 * 直到用户换到通用包（新包名 com.veyra.gybeyond.allinone）为止——通用包里没有
 * 这份弹窗代码。iOS 不加弹窗。</p>
 *
 * <p>主按钮走 {@link UpdateManager#downloadUniversal} 专用下载路径（现更新机制的
 * 渠道挑包与包名校验只认自己包名，通用包走不通），下载完交回 MainActivity 的
 * 现有 installUpdate 拉起系统安装页。</p>
 */
final class UniversalMigrationDialog {
    private UniversalMigrationDialog() { }

    /** 进程内只弹一次：从系统安装页返回、切后台再回来都不重弹，下次冷启动再弹。 */
    private static boolean shownInProcess;

    interface Installer { void install(File apk); }

    static void showOnce(final Activity activity, final UpdateManager updates,
                         final Installer installer) {
        if (shownInProcess) return;
        shownInProcess = true;
        try {
            new Panel(activity, updates, installer).show();
        } catch (Exception ignored) {
            // 弹窗本身绝不能挡住正常启动；这次没弹成，下次打开再试
            shownInProcess = false;
        }
    }

    private static final class Panel {
        private final Activity activity;
        private final UpdateManager updates;
        private final Installer installer;
        private final float density;
        private Dialog dialog;
        private TextView primary;
        private TextView secondary;
        private TextView status;
        private ProgressBar progress;
        private boolean downloading;

        Panel(Activity activity, UpdateManager updates, Installer installer) {
            this.activity = activity;
            this.updates = updates;
            this.installer = installer;
            this.density = activity.getResources().getDisplayMetrics().density;
        }

        void show() {
            LinearLayout panel = new LinearLayout(activity);
            panel.setOrientation(LinearLayout.VERTICAL);
            panel.setPadding(px(30), px(28), px(30), px(24));
            GradientDrawable shell = new GradientDrawable();
            shell.setColor(0xF2181B1F);
            shell.setCornerRadius(px(20));
            shell.setStroke(Math.max(1, px(1)), 0x26FFFFFF);
            panel.setBackground(shell);

            TextView heading = new TextView(activity);
            heading.setText("请更新到通用包");
            heading.setTextSize(24);
            heading.setTextColor(0xFFFFFFFF);
            heading.setTypeface(null, Typeface.BOLD);
            heading.setIncludeFontPadding(false);
            panel.addView(heading, new LinearLayout.LayoutParams(-1, -2));

            TextView body = new TextView(activity);
            body.setText("从 v0.31.330 起，安卓端只发布一个通用包，手机 / 平板 / 电视 / 老电视"
                    + "会自动识别形态，不再分设备发包。当前这个分设备包（手机 / Pad / TV / TV Legacy）"
                    + "后期不再维护，请尽快换到通用包，后续更新都在通用包里。\n\n"
                    + "通用包换了新包名（com.veyra.gybeyond.allinone），可以和当前旧包共存安装，"
                    + "但不能覆盖旧包；装好后需要重新登录，确认能正常使用后，再卸载旧包即可。\n\n"
                    + "通用包签名固定，后续可以正常覆盖更新。"
                    + "装过本地测试包的用户，需先卸载测试包一次，再安装正式通用包。");
            body.setTextSize(16);
            body.setTextColor(0xFFB4BCC5);
            body.setLineSpacing(px(6), 1f);
            body.setFocusable(false);
            ScrollView scroll = new ScrollView(activity);
            scroll.setFocusable(false);
            scroll.addView(body, new FrameLayout.LayoutParams(-1, -2));
            LinearLayout.LayoutParams scrollParams = new LinearLayout.LayoutParams(-1, 0, 1f);
            scrollParams.topMargin = px(14);
            panel.addView(scroll, scrollParams);

            status = new TextView(activity);
            status.setText("");
            status.setTextSize(14);
            status.setTextColor(0xFFCED3D8);
            status.setIncludeFontPadding(false);
            status.setVisibility(View.GONE);
            LinearLayout.LayoutParams statusParams = new LinearLayout.LayoutParams(-1, -2);
            statusParams.topMargin = px(16);
            panel.addView(status, statusParams);

            progress = new ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal);
            progress.setMax(100);
            progress.setProgress(0);
            progress.setVisibility(View.GONE);
            LinearLayout.LayoutParams progressParams = new LinearLayout.LayoutParams(-1, px(6));
            progressParams.topMargin = px(10);
            panel.addView(progress, progressParams);

            LinearLayout row = new LinearLayout(activity);
            row.setOrientation(LinearLayout.HORIZONTAL);
            row.setGravity(Gravity.END | Gravity.CENTER_VERTICAL);
            LinearLayout.LayoutParams rowParams = new LinearLayout.LayoutParams(-1, -2);
            rowParams.topMargin = px(24);
            panel.addView(row, rowParams);

            secondary = button("稍后再说", neutralStates(), 0xFFCED3D8, 0xFF12161A);
            primary = button("下载通用包", primaryStates(), 0xFF1A1405, 0xFF12161A);
            LinearLayout.LayoutParams secondaryParams = new LinearLayout.LayoutParams(px(140), px(50));
            secondaryParams.rightMargin = px(12);
            row.addView(secondary, secondaryParams);
            row.addView(primary, new LinearLayout.LayoutParams(px(160), px(50)));

            FrameLayout root = new FrameLayout(activity);
            root.setBackgroundColor(0xE60B0D10);
            int widthPixels = activity.getResources().getDisplayMetrics().widthPixels;
            int heightPixels = activity.getResources().getDisplayMetrics().heightPixels;
            FrameLayout.LayoutParams panelParams = new FrameLayout.LayoutParams(
                    Math.min(px(620), widthPixels - px(40)),
                    Math.min(px(560), heightPixels - px(40)),
                    Gravity.CENTER);
            root.addView(panel, panelParams);

            dialog = new Dialog(activity,
                    android.R.style.Theme_Translucent_NoTitleBar_Fullscreen);
            dialog.setContentView(root);
            dialog.setCanceledOnTouchOutside(false);
            // 返回键可关（下次打开再弹）；下载中不关，免得下完突然弹安装页吓人一跳
            dialog.setOnKeyListener((d, keyCode, event) -> {
                if (keyCode == KeyEvent.KEYCODE_BACK
                        && event.getAction() == KeyEvent.ACTION_DOWN) {
                    if (!downloading) d.dismiss();
                    return true;
                }
                return false;
            });
            secondary.setOnClickListener(view -> {
                if (!downloading) dialog.dismiss();
            });
            primary.setOnClickListener(view -> startDownload());
            // 遥控器焦点落在主按钮上，按确定键直接下载
            dialog.setOnShowListener(shown -> primary.requestFocus());

            Window window = dialog.getWindow();
            if (window != null) {
                window.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
                window.setLayout(WindowManager.LayoutParams.MATCH_PARENT,
                        WindowManager.LayoutParams.MATCH_PARENT);
            }
            dialog.show();
        }

        private void startDownload() {
            if (downloading) return;
            downloading = true;
            primary.setEnabled(false);
            primary.setAlpha(0.55f);
            secondary.setEnabled(false);
            secondary.setAlpha(0.55f);
            progress.setVisibility(View.VISIBLE);
            progress.setIndeterminate(true);
            showStatus("正在下载通用包…", false);
            new Thread(() -> {
                try {
                    File apk = updates.downloadUniversal(percent ->
                            activity.runOnUiThread(() -> {
                                if (percent > 0) {
                                    progress.setIndeterminate(false);
                                    progress.setProgress(percent);
                                }
                                showStatus("正在下载通用包… " + percent + "%", false);
                            }));
                    activity.runOnUiThread(() -> {
                        downloading = false;
                        if (activity.isFinishing()) return;
                        dialog.dismiss();
                        installer.install(apk);
                    });
                } catch (Exception error) {
                    final String message = error.getMessage() != null
                            ? error.getMessage() : "下载失败，请重试";
                    activity.runOnUiThread(() -> {
                        downloading = false;
                        if (activity.isFinishing() || !dialog.isShowing()) return;
                        progress.setVisibility(View.GONE);
                        showStatus(message, true);
                        primary.setText("重试下载");
                        primary.setEnabled(true);
                        primary.setAlpha(1f);
                        secondary.setEnabled(true);
                        secondary.setAlpha(1f);
                        primary.requestFocus();
                    });
                }
            }, "veyra-universal-download").start();
        }

        private void showStatus(String text, boolean error) {
            status.setText(text);
            status.setTextColor(error ? 0xFFFF9D8A : 0xFFCED3D8);
            status.setVisibility(View.VISIBLE);
        }

        private TextView button(String text, StateListDrawable background,
                                int normalText, int focusedText) {
            TextView view = new TextView(activity);
            view.setText(text);
            view.setTextSize(16);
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

        /** 主按钮常态金色实心（触屏没焦点也分得清主次），聚焦变白，与 VeyraDialog 同口径。 */
        private StateListDrawable primaryStates() {
            StateListDrawable states = new StateListDrawable();
            GradientDrawable focused = round(0xFFFFFFFF);
            focused.setStroke(Math.max(1, px(1)), 0x99FFFFFF);
            GradientDrawable normal = round(0xFFC89B3C);
            normal.setStroke(Math.max(1, px(1)), 0x66FFFFFF);
            states.addState(new int[]{android.R.attr.state_focused}, focused);
            states.addState(new int[]{}, normal);
            return states;
        }

        private StateListDrawable neutralStates() {
            StateListDrawable states = new StateListDrawable();
            GradientDrawable focused = round(0xFFFFFFFF);
            focused.setStroke(Math.max(1, px(1)), 0x99FFFFFF);
            GradientDrawable normal = round(0x1AFFFFFF);
            normal.setStroke(Math.max(1, px(1)), 0x33FFFFFF);
            states.addState(new int[]{android.R.attr.state_focused}, focused);
            states.addState(new int[]{}, normal);
            return states;
        }

        private GradientDrawable round(int color) {
            GradientDrawable drawable = new GradientDrawable();
            drawable.setColor(color);
            drawable.setCornerRadius(px(12));
            return drawable;
        }

        private int px(int value) {
            return Math.round(value * density);
        }
    }
}
