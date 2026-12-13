package com.veyra.gybeyond;

import android.app.Activity;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.SeekBar;
import android.widget.TextView;
import android.widget.Toast;

import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.Player;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.ui.AspectRatioFrameLayout;
import androidx.media3.ui.PlayerView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.util.Collections;
import java.util.Locale;

/**
 * 本地成品播放器：播 Download/Veyra/&lt;剧名&gt; 下已下载/已合并的 mp4；NAS 模式流播 NAS 成品。
 *
 * UI 与在线 PlayerActivity（正常刷短剧）对齐：
 *  - 顶部：返回 + 剧名 · 第N集（共X集）；
 *  - 底部圆角控制栏：播放/暂停、上一集、下一集、时间/时长、倍速、选集；细进度条在栏上方；
 *  - 点画面显隐控制栏（3 秒自动隐藏）；
 *  - 上/下滑跟手切集（当前层平移 + 相邻集预览 + 阈值切换/回弹），播完自动连播；
 *  - 已合并的整剧播合并产物（整集，无切集）。
 * NAS 模式（nasMode=true）：带 Bearer 鉴权流式播 NAS 成品（合并产物优先，404 回退逐集）。
 */
public final class LocalPlayerActivity extends Activity {

    private ExoPlayer player;
    private PlayerView view;
    private FrameLayout root;
    private FrameLayout mediaLayer;
    private FrameLayout incoming;
    private TextView incomingLabel;
    private FrameLayout topBar;
    private LinearLayout bottomZone;
    /* 平板判定与 PlayerActivity 一致：!TV && smallestScreenWidthDp>=600，onCreate 定一次 */
    private boolean tabletMode;
    private View bottomBar, progressLine;
    private TextView titleView;
    private ImageButton playPauseBtn, prevBtn, nextBtn;
    private TextView timeView, speedBtn, episodesBtn;
    private SeekBar seekBar;
    private LinearLayout episodePanel;
    private View episodeScrim;
    private FrameLayout.LayoutParams panelParams;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private JSONArray episodes = new JSONArray();
    private int index = 0;
    private boolean merged = false;
    private boolean nasMode = false;
    private String auth = "";
    private String title = "";
    private float manualSpeed = 1f;
    private static final float[] SPEEDS = {0.75f, 1f, 1.25f, 1.5f, 2f, 3f};

    // ---- 竖滑切集手势 ----
    private static final int GESTURE_PENDING = 0, GESTURE_VERTICAL = 2;
    private int gestureMode = GESTURE_PENDING;
    private boolean dragging = false;
    private boolean switching = false;
    private boolean controlsVisible = true;
    private float touchStartX, touchStartY;
    private float dragY;
    private int incomingDirection = 0;
    private long lastToastAt = 0;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        tabletMode = !BuildConfig.TV && DeviceProfile.isTablet(this);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        hideSystemBars();

        title = getIntent().getStringExtra("title");
        String path = getIntent().getStringExtra("path");
        merged = getIntent().getBooleanExtra("merged", false);
        nasMode = getIntent().getBooleanExtra("nasMode", false);
        auth = getIntent().getStringExtra("auth");
        String raw = getIntent().getStringExtra("episodes");
        try { if (raw != null && !raw.isEmpty()) episodes = new JSONArray(raw); } catch (Exception ignored) { }

        boolean isLocal = !nasMode;
        if (isLocal) {
            String resolved = resolveLocalPath(path);
            if (resolved == null) {
                Toast.makeText(this, "本地文件不存在或不可读，可能已被删除", Toast.LENGTH_LONG).show();
                finish();
                return;
            }
            path = resolved;
        }
        if (nasMode && (path == null || path.isEmpty())) {
            Toast.makeText(this, "NAS 播放地址无效", Toast.LENGTH_LONG).show();
            finish();
            return;
        }

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        root.setFitsSystemWindows(true);

        // 播放器层（竖滑时整体平移）
        mediaLayer = new FrameLayout(this);
        view = new PlayerView(this);
        view.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FIT);
        view.setUseController(false);   // 控制权交给自己的顶栏/底栏（与在线播放器一致）
        mediaLayer.addView(view, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT));
        root.addView(mediaLayer, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT));

        // 相邻集预览层（竖滑时从屏幕外跟手滑入）
        incoming = new FrameLayout(this);
        incoming.setBackgroundColor(Color.BLACK);
        incoming.setVisibility(View.GONE);
        incomingLabel = new TextView(this);
        incomingLabel.setTextColor(Color.WHITE);
        incomingLabel.setTextSize(tabletMode ? 17f : 15f);
        incomingLabel.setGravity(Gravity.CENTER);
        incoming.addView(incomingLabel, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.CENTER));
        root.addView(incoming, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT));

        buildTopBar();
        buildBottomBar();

        ExoPlayer.Builder builder = new ExoPlayer.Builder(this)
                .setRenderersFactory(PlaybackDecoders.factory(this));
        if (nasMode) {
            DefaultHttpDataSource.Factory httpFactory = new DefaultHttpDataSource.Factory()
                    .setAllowCrossProtocolRedirects(true)
                    .setConnectTimeoutMs(10000)
                    .setReadTimeoutMs(30000);
            if (auth != null && !auth.isEmpty())
                httpFactory.setDefaultRequestProperties(Collections.singletonMap("Authorization", "Bearer " + auth));
            builder.setMediaSourceFactory(new DefaultMediaSourceFactory(httpFactory));
        }
        player = builder.build();
        view.setPlayer(player);
        player.addListener(new Player.Listener() {
            @Override public void onPlaybackStateChanged(int state) {
                if (state == Player.STATE_ENDED) advance(1);
                if (state == Player.STATE_READY) refreshTime();
            }
            @Override public void onIsPlayingChanged(boolean playing) {
                playPauseBtn.setImageResource(playing ? R.drawable.player_pause : R.drawable.player_play);
            }
            @Override public void onPlayerError(androidx.media3.common.PlaybackException error) {
                // NAS 模式首播失败：合并产物可能不存在（任务未合并）→ 回退第 1 集逐集播
                if (nasMode && index == 0 && merged && episodes.length() > 0) {
                    merged = false;
                    prevBtn.setVisibility(View.VISIBLE);
                    JSONObject ep = episodes.optJSONObject(0);
                    String url = ep == null ? "" : ep.optString("url", "");
                    if (!url.isEmpty()) { play(url, false); revealControls(); return; }
                }
                toast("播放失败：" + describeError(error));
            }
        });
        play(path, true);
        setContentView(root);

        root.setOnTouchListener((target, event) -> handleGesture(event));
        showControls();
    }

    // ---- UI 构建 ----

    private TextView label(String text, float size, int color) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextColor(color);
        tv.setTextSize(size);
        return tv;
    }

    private GradientDrawable background(int color, int radiusDp) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        d.setCornerRadius(dp(radiusDp));
        return d;
    }

    private void buildTopBar() {
        topBar = new FrameLayout(this);
        GradientDrawable bg = new GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM,
                new int[]{0xAA000000, 0x00000000});
        topBar.setBackground(bg);
        topBar.setPadding(dp(tabletMode ? 14 : 10), dp(tabletMode ? 18 : 14),
                dp(tabletMode ? 22 : 16), dp(tabletMode ? 30 : 26));
        topBar.setClickable(true);

        ImageButton back = new ImageButton(this);
        back.setImageResource(R.drawable.player_back);
        back.setBackground(null);
        int backPadding = tabletMode ? 12 : 8;
        back.setPadding(dp(backPadding), dp(backPadding), dp(backPadding), dp(backPadding));
        back.setOnClickListener(v -> finish());
        int backSize = tabletMode ? 52 : 42;
        topBar.addView(back, new FrameLayout.LayoutParams(dp(backSize), dp(backSize),
                Gravity.START | Gravity.CENTER_VERTICAL));

        titleView = label("", tabletMode ? 18f : 15f, Color.WHITE);
        titleView.setSingleLine(true);
        titleView.setEllipsize(android.text.TextUtils.TruncateAt.END);
        titleView.setPadding(dp(tabletMode ? 70 : 56), dp(tabletMode ? 14 : 12), dp(8), 0);
        topBar.addView(titleView, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.CENTER_VERTICAL));

        root.addView(topBar, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.TOP));
    }

    private void buildBottomBar() {
        LinearLayout zone = new LinearLayout(this);
        zone.setOrientation(LinearLayout.VERTICAL);
        zone.setGravity(Gravity.BOTTOM);

        // 细进度条（栏上方）
        progressLine = new SeekBar(this);
        ((SeekBar) progressLine).setMax(1000);
        ((SeekBar) progressLine).setProgress(0);
        ((SeekBar) progressLine).setThumb(null);
        ((SeekBar) progressLine).setProgressTintList(android.content.res.ColorStateList.valueOf(0xFFE8C268));
        ((SeekBar) progressLine).setProgressBackgroundTintList(android.content.res.ColorStateList.valueOf(0x66FFFFFF));
        ((SeekBar) progressLine).setPadding(0, 0, 0, 0);
        zone.addView(progressLine, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(tabletMode ? 16 : 10)));

        // 圆角控制栏
        LinearLayout bar = new LinearLayout(this);
        bottomBar = bar;
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setBackground(background(0xE622201E, 14));
        int h = dp(tabletMode ? 18 : 14);
        bar.setPadding(h, dp(tabletMode ? 10 : 6), h, dp(tabletMode ? 10 : 6));
        bar.setClickable(true);

        playPauseBtn = icon(R.drawable.player_pause, v -> {
            if (player != null) player.setPlayWhenReady(!player.getPlayWhenReady());
        });
        bar.addView(playPauseBtn, barLp());

        prevBtn = icon(R.drawable.player_next, v -> advance(-1));
        if (merged) prevBtn.setVisibility(View.GONE);
        prevBtn.setRotation(180f);
        bar.addView(prevBtn, barLp());

        nextBtn = icon(R.drawable.player_next, v -> advance(1));
        bar.addView(nextBtn, barLp());

        timeView = label("00:00 / 00:00", tabletMode ? 14f : 12f, 0xFFC9C4B8);
        timeView.setPadding(dp(8), 0, dp(4), 0);
        bar.addView(timeView, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        speedBtn = label("1×", tabletMode ? 15f : 13f, Color.WHITE);
        speedBtn.setGravity(Gravity.CENTER);
        speedBtn.setOnClickListener(v -> {
            int next = 0;
            for (int i = 0; i < SPEEDS.length; i++) if (SPEEDS[i] == manualSpeed) { next = (i + 1) % SPEEDS.length; break; }
            manualSpeed = SPEEDS[next];
            if (player != null) player.setPlaybackParameters(new androidx.media3.common.PlaybackParameters(manualSpeed));
            speedBtn.setText(speedLabel(manualSpeed));
        });
        bar.addView(speedBtn, barLp());

        episodesBtn = label("选集", tabletMode ? 15f : 13f, Color.WHITE);
        episodesBtn.setGravity(Gravity.CENTER);
        episodesBtn.setSingleLine(true);
        episodesBtn.setPadding(dp(4), 0, dp(4), 0);
        episodesBtn.setOnClickListener(v -> toggleEpisodes());
        // 比图标按钮宽一点：38dp 放两个 13sp 汉字会折行成竖排「选 / 集」
        bar.addView(episodesBtn, new LinearLayout.LayoutParams(
                dp(tabletMode ? 60 : 48), dp(tabletMode ? 48 : 38)));
        // 没有可播分集（合并产物且分集已清理）时不占位
        episodesBtn.setVisibility(playableEpisodeCount() > 0 ? View.VISIBLE : View.GONE);

        zone.addView(bar, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT));
        int m = dp(tabletMode ? 16 : 10);
        zone.setPadding(m, 0, m, dp(tabletMode ? 24 : 18));
        bottomZone = zone;
        /* 平板横屏底栏不通栏：与 PlayerActivity 同一上限 920dp 居中，
           旋转时 onConfigurationChanged 按新窗口宽重算。手机仍 MATCH_PARENT。 */
        int zoneWidth = tabletMode
                ? Math.min(dp(920), getResources().getDisplayMetrics().widthPixels)
                : FrameLayout.LayoutParams.MATCH_PARENT;
        root.addView(zone, new FrameLayout.LayoutParams(zoneWidth,
                FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL));

        seekBar = (SeekBar) progressLine;
        seekBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(SeekBar s, int p, boolean fromUser) {
                if (fromUser && player != null && player.getDuration() > 0)
                    player.seekTo((long) (p / 1000.0 * player.getDuration()));
            }
            @Override public void onStartTrackingTouch(SeekBar s) { revealControls(); }
            @Override public void onStopTrackingTouch(SeekBar s) { revealControls(); }
        });
    }

    private ImageButton icon(int res, View.OnClickListener l) {
        ImageButton b = new ImageButton(this);
        b.setImageResource(res);
        b.setBackground(null);
        int iconPadding = tabletMode ? 10 : 6;
        b.setPadding(dp(iconPadding), dp(iconPadding), dp(iconPadding), dp(iconPadding));
        b.setOnClickListener(l);
        return b;
    }

    private LinearLayout.LayoutParams barLp() {
        int size = tabletMode ? 48 : 38;
        return new LinearLayout.LayoutParams(dp(size), dp(size));
    }

    private String speedLabel(float s) {
        return s == (long) s ? String.format(Locale.US, "%d×", (long) s) : String.format(Locale.US, "%.2f×", s).replaceAll("0×$", "×");
    }

    private void toggleEpisodes() {
        /* 合并版只要分集还在，也允许选集：点某一集就切回分集播放。
         * 判定必须看「文件是否真的还在」而不是 episodes 数组长度 —— 合并后
         * 后端/本地会清掉分集，但任务里的集号列表还留着。 */
        java.util.List<Integer> usable = new java.util.ArrayList<>();
        for (int i = 0; i < episodes.length(); i++) if (episodePlayable(i)) usable.add(i);
        if (usable.isEmpty()) {
            toast(merged ? "整集合并版没有分集文件" : "本剧没有选集");
            return;
        }
        if (episodePanel != null) { closeEpisodes(); return; }
        revealControls();

        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(dp(tabletMode ? 18 : 14), dp(tabletMode ? 16 : 12),
                dp(tabletMode ? 18 : 14), dp(tabletMode ? 16 : 12));
        panel.setBackground(background(0xF0242320, 12));
        panel.setElevation(dp(14));
        panel.setClickable(true);

        TextView heading = label("选集", tabletMode ? 18f : 16f, Color.WHITE);
        heading.setTypeface(null, android.graphics.Typeface.BOLD);
        panel.addView(heading, new LinearLayout.LayoutParams(-1, dp(tabletMode ? 36 : 30)));

        ScrollView scroll = new ScrollView(this);
        android.widget.GridLayout grid = new android.widget.GridLayout(this);
        grid.setColumnCount(5);
        for (int k = 0; k < usable.size(); k++) {
            final int n = usable.get(k);
            TextView btn = label(String.valueOf(episodeNo(n)), tabletMode ? 15f : 13f,
                    n == index ? Color.BLACK : Color.WHITE);
            btn.setGravity(Gravity.CENTER);
            btn.setBackground(background(n == index ? 0xFFE8C268 : 0xFF373D40, 9));
            android.widget.GridLayout.LayoutParams p = new android.widget.GridLayout.LayoutParams();
            p.width = dp(tabletMode ? 62 : 46); p.height = dp(tabletMode ? 48 : 40);
            p.setMargins(dp(3), dp(3), dp(3), dp(3));
            grid.addView(btn, p);
            btn.setOnClickListener(v -> {
                closeEpisodes();
                if (!merged && n == index) return;
                String src = epSource(n);
                if (src == null) { toast("第 " + episodeNo(n) + " 集文件不可读"); return; }
                // 从「整集合并版」切到某一集：退出合并态，恢复上一集按钮，顶栏改回「第 N 集」
                merged = false;
                prevBtn.setVisibility(View.VISIBLE);
                index = n;
                play(src, false);
                refreshTitle();
            });
        }
        scroll.addView(grid);
        panel.addView(scroll, new LinearLayout.LayoutParams(-1, dp(tabletMode ? 300 : 236)));
        /* 打开面板就滚到当前这一集：一季几十集时，用户滑到第 80 集再打开还得从头翻。 */
        final android.widget.GridLayout gridRef = grid;
        final int scrollPos = Math.max(0, usable.indexOf(index));
        scroll.post(() -> {
            View cur = gridRef.getChildAt(scrollPos);
            if (cur != null) scroll.smoothScrollTo(0, Math.max(0, cur.getTop() - dp(6)));
        });

        episodeScrim = new View(this);
        episodeScrim.setOnClickListener(v -> closeEpisodes());
        root.addView(episodeScrim, new FrameLayout.LayoutParams(-1, -1));
        panelParams = new FrameLayout.LayoutParams(dp(tabletMode ? 380 : 268), -2,
                Gravity.BOTTOM | Gravity.END);
        panelParams.bottomMargin = dp(tabletMode ? 96 : 78);
        panelParams.rightMargin = dp(tabletMode ? 16 : 10);
        root.addView(panel, panelParams);
        episodePanel = panel;
    }

    private void closeEpisodes() {
        if (episodePanel == null) return;
        root.removeView(episodePanel);
        root.removeView(episodeScrim);
        episodePanel = null;
        episodeScrim = null;
    }

    // ---- 播放控制 ----

    private void play(String pathOrUrl, boolean first) {
        Uri uri = pathOrUrl.startsWith("http") ? Uri.parse(pathOrUrl) : Uri.fromFile(new File(pathOrUrl));
        MediaItem item = new MediaItem.Builder().setUri(uri).setMimeType(MimeTypes.VIDEO_MP4).build();
        player.setMediaItem(item);
        player.prepare();
        player.setPlayWhenReady(true);
        player.setPlaybackParameters(new androidx.media3.common.PlaybackParameters(manualSpeed));
        refreshTitle();
    }

    private void refreshTitle() {
        String base = title == null || title.isEmpty() ? "本地播放" : title;
        if (merged) {
            titleView.setText(base + " · 整集合并版");
            return;
        }
        /* 集号用真实集号：只下载 4~9 集时显示「第 4 集（共 6 集）」，不是「第 1 集」 */
        titleView.setText(base + " · 第 " + episodeNo(index) + " 集（共 " + episodes.length() + " 集）");
    }

    private void refreshTime() {
        if (player == null) return;
        long cur = Math.max(0, player.getCurrentPosition());
        long dur = Math.max(0, player.getDuration());
        timeView.setText(String.format(Locale.US, "%s / %s", mmss(cur), mmss(dur)));
        if (dur > 0 && !seekBar.isPressed())
            seekBar.setProgress((int) Math.min(1000, cur * 1000 / dur));
    }

    private static String mmss(long ms) {
        long s = ms / 1000;
        return String.format(Locale.US, "%d:%02d", s / 60, s % 60);
    }

    /** 分集播放：播完自动连播。合并版没有下一集。 */
    private void advance(int delta) {
        if (merged || episodes.length() == 0) {
            if (merged) toastOnce("整集合并版没有分集，拖进度条即可");
            return;
        }
        int next = index + delta;
        if (next < 0) next = 0;
        if (next >= episodes.length()) {
            toastOnce("已播完最后一集");
            return;
        }
        String src = epSource(next);
        if (src == null) { toast("第 " + episodeNo(next) + " 集文件不可读"); return; }
        index = next;
        play(src, false);
        revealControls();
    }

    /** 本地分集路径解析：精确文件不可读时，按「第NN集」前缀在同目录模糊匹配
     *  （兼容 ROM 的 MediaStore 给文件名加时间戳尾巴导致的漂移，避免漏集）。 */
    private String resolveLocalPath(String expected) {
        if (expected == null || expected.isEmpty()) return null;
        File f = new File(expected);
        if (f.canRead()) return expected;
        File dir = f.getParentFile();
        if (dir == null || !dir.isDirectory()) return null;
        String name = f.getName();
        java.util.regex.Matcher pm = java.util.regex.Pattern.compile("^(第\\d+集)").matcher(name);
        String prefix = pm.find() ? pm.group(1) : null;
        File best = null;
        long bestTime = -1;
        File[] kids = dir.listFiles();
        if (kids == null) return null;
        for (File c : kids) {
            if (!c.isFile() || !c.canRead()) continue;
            if (c.getName().equals(name)) { best = c; bestTime = c.lastModified(); break; }
            if (prefix != null && c.getName().startsWith(prefix) && c.getName().endsWith(".mp4")) {
                long t = c.lastModified();
                if (best == null || t > bestTime) { best = c; bestTime = t; }
            }
        }
        return best != null ? best.getAbsolutePath() : null;
    }

    /** 第 i 个可播分集的「真实集号」。
     *  episodes 里带的是下载时的真实集号（只下 4~9 集时是 4,5,6,7,8,9），
     *  以前这里一律用数组下标 +1，于是顶栏把第 4 集写成「第 1 集」、选集面板也列成 1~6。
     *  老数据/异常数据没有 index 字段时才退回下标，避免显示 0。 */
    private int episodeNo(int i) {
        JSONObject ep = episodes.optJSONObject(i);
        int n = ep == null ? 0 : ep.optInt("index", 0);
        return n > 0 ? n : i + 1;
    }

    /** 该集是否真的能播：本地要求文件还能读，NAS 要求地址有效。
     *  合并版在服务端/本地把分集清掉后，任务里的集号列表仍会留着，
     *  以前面板照列表全列出来，点一集就是「文件不存在」。 */
    private boolean episodePlayable(int i) {
        JSONObject ep = episodes.optJSONObject(i);
        if (ep == null) return false;
        if (nasMode) return !ep.optString("url", "").isEmpty();
        String p = ep.optString("path", "");
        return !p.isEmpty() && new File(p).canRead();
    }

    private int playableEpisodeCount() {
        int n = 0;
        for (int i = 0; i < episodes.length(); i++) if (episodePlayable(i)) n++;
        return n;
    }

    private String epSource(int i) {
        JSONObject ep = episodes.optJSONObject(i);
        String s = ep == null ? "" : ep.optString(nasMode ? "url" : "path", "");
        if (nasMode) return s.isEmpty() ? null : s;
        if (s.isEmpty()) return null;
        return resolveLocalPath(s);
    }

    // ---- 遥控器 ----
    /* 电视上没有触屏：OK 暂停/继续，左右快退快进 10 秒，上下切上一集/下一集。
       手机端保持原样（走手势，不进这里）。 */
    @Override public boolean dispatchKeyEvent(KeyEvent event) {
        if (event.getAction() != KeyEvent.ACTION_DOWN) return super.dispatchKeyEvent(event);
        if (!DeviceProfile.isTv(this)) return super.dispatchKeyEvent(event);
        int code = event.getKeyCode();
        boolean center = code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER
                || code == KeyEvent.KEYCODE_NUMPAD_ENTER || code == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE;
        if (center) {
            if (player != null) {
                if (player.isPlaying()) player.pause(); else player.play();
            }
            revealControls();
            return true;
        }
        if (code == KeyEvent.KEYCODE_DPAD_LEFT) { seekBy(-10_000); return true; }
        if (code == KeyEvent.KEYCODE_DPAD_RIGHT) { seekBy(10_000); return true; }
        if (code == KeyEvent.KEYCODE_DPAD_UP || code == KeyEvent.KEYCODE_MEDIA_PREVIOUS) { advance(-1); return true; }
        if (code == KeyEvent.KEYCODE_DPAD_DOWN || code == KeyEvent.KEYCODE_MEDIA_NEXT) { advance(1); return true; }
        return super.dispatchKeyEvent(event);
    }

    private void seekBy(long delta) {
        if (player == null) return;
        long duration = player.getDuration();
        long target = Math.max(0, player.getCurrentPosition() + delta);
        if (duration > 0 && target > duration - 1000) target = Math.max(0, duration - 1000);
        player.seekTo(target);
        refreshTime();
        revealControls();
    }

    // ---- 控制栏显隐 ----

    private final Runnable hideControls = () -> {
        if (episodePanel != null || !controlsVisible) return;
        controlsVisible = false;
        topBar.animate().alpha(0).setDuration(200).start();
        bottomBar.animate().alpha(0).setDuration(200).start();
        seekBar.animate().alpha(0).setDuration(200).start();
    };

    private void showControls() {
        controlsVisible = true;
        topBar.animate().alpha(1).setDuration(180).start();
        bottomBar.animate().alpha(1).setDuration(180).start();
        seekBar.animate().alpha(1).setDuration(180).start();
        handler.removeCallbacks(hideControls);
        handler.postDelayed(hideControls, 3200);
    }

    private void revealControls() { showControls(); }

    // ---- 竖滑切集：跟手平移 + 相邻集预览 + 阈值切换/回弹 ----

    private int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    private String epLabel(int i) {
        String base = title == null || title.isEmpty() ? "本剧" : title;
        return base + " · 第" + String.format(Locale.US, "%02d", episodeNo(i)) + "集";
    }

    private boolean handleGesture(MotionEvent event) {
        switch (event.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                if (switching) return true;
                mediaLayer.animate().cancel();
                incoming.animate().cancel();
                touchStartX = event.getX();
                touchStartY = event.getY();
                dragY = 0;
                dragging = true;
                gestureMode = GESTURE_PENDING;
                return true;
            case MotionEvent.ACTION_MOVE: {
                if (!dragging) return true;
                float dx = event.getX() - touchStartX;
                float dy = event.getY() - touchStartY;
                if (gestureMode == GESTURE_PENDING) {
                    int slop = Math.max(dp(10), ViewConfiguration.get(this).getScaledTouchSlop());
                    if (Math.hypot(dx, dy) < slop) return true;
                    gestureMode = Math.abs(dx) > Math.abs(dy) ? GESTURE_PENDING : GESTURE_VERTICAL;
                    if (gestureMode != GESTURE_VERTICAL) { dragging = false; return true; }
                }
                if (gestureMode != GESTURE_VERTICAL) return true;
                dragY = Math.max(-root.getHeight(), Math.min(root.getHeight(), event.getY() - touchStartY));
                int direction = dragY < 0 ? 1 : -1;
                int target = index + direction;
                String src = (!merged && episodes.length() > 0 && target >= 0 && target < episodes.length())
                        ? epSource(target) : null;
                mediaLayer.setTranslationY(dragY);
                if (src != null) {
                    if (incoming.getVisibility() != View.VISIBLE || incomingDirection != direction) {
                        incomingDirection = direction;
                        incomingLabel.setText(epLabel(target));
                        incoming.setTranslationY(direction > 0 ? root.getHeight() : -root.getHeight());
                        incoming.setVisibility(View.VISIBLE);
                    }
                    incoming.setTranslationY((direction > 0 ? root.getHeight() : -root.getHeight()) + dragY);
                } else incoming.setVisibility(View.GONE);
                return true;
            }
            case MotionEvent.ACTION_UP:
            case MotionEvent.ACTION_CANCEL: {
                if (!dragging) return true;
                dragging = false;
                boolean cancelled = event.getActionMasked() == MotionEvent.ACTION_CANCEL;
                if (gestureMode != GESTURE_VERTICAL) {
                    gestureMode = GESTURE_PENDING;
                    if (!cancelled) showControls();   // 轻点画面：显隐控制栏
                    else showControls();
                    return true;
                }
                gestureMode = GESTURE_PENDING;
                int moveDirection = dragY < 0 ? 1 : -1;
                int target = index + moveDirection;
                String src = (!merged && episodes.length() > 0 && target >= 0 && target < episodes.length())
                        ? epSource(target) : null;
                if (!cancelled && Math.abs(dragY) > Math.max(dp(76), root.getHeight() * 0.12f) && src != null) {
                    switching = true;
                    int height = root.getHeight();
                    if (player != null) player.pause();
                    final String nextSrc = src;
                    final int nextIndex = target;
                    mediaLayer.animate().translationY(moveDirection > 0 ? -height : height).setDuration(260).start();
                    incoming.animate().translationY(0).setDuration(260).withEndAction(() -> {
                        index = nextIndex;
                        play(nextSrc, false);
                        mediaLayer.setTranslationY(0);
                        mediaLayer.animate().setDuration(1).withEndAction(() -> switching = false).start();
                        incoming.setVisibility(View.GONE);
                        showControls();
                    }).start();
                } else {
                    mediaLayer.animate().translationY(0).setDuration(220).start();
                    incoming.animate().translationY(moveDirection > 0 ? root.getHeight() : -root.getHeight())
                            .setDuration(220).withEndAction(() -> incoming.setVisibility(View.GONE)).start();
                    if (!cancelled && Math.abs(dragY) > dp(76)) {
                        if (merged) toastOnce("整集合并版没有分集");
                        else if (moveDirection > 0) toastOnce("已经是最后一集");
                        else toastOnce("已经是第一集");
                    }
                    showControls();
                }
                return true;
            }
        }
        return true;
    }

    private void toast(String msg) { Toast.makeText(this, msg, Toast.LENGTH_SHORT).show(); }

    /**
     * 把 ExoPlayer 的错误翻成人能看懂的一句话。
     *
     * 顶层 message 只有一句 "Source error"，真正的状态码藏在 cause 链里（
     * InvalidResponseCodeException.responseCode）。以前直接把顶层 message 弹出来，
     * 用户和开发者都看不出是 404 还是 401。
     */
    private String describeError(androidx.media3.common.PlaybackException error) {
        if (error == null) return "未知错误";
        for (Throwable t = error.getCause(); t != null; t = t.getCause()) {
            if (t instanceof androidx.media3.datasource.HttpDataSource.InvalidResponseCodeException) {
                androidx.media3.datasource.HttpDataSource.InvalidResponseCodeException http =
                        (androidx.media3.datasource.HttpDataSource.InvalidResponseCodeException) t;
                if (http.responseCode == 404) return "服务器上找不到这个文件（可能已被清理或还没合并）";
                if (http.responseCode == 401 || http.responseCode == 403) return "没有权限读取，请重新登录后再试";
                return "服务器返回 HTTP " + http.responseCode;
            }
            if (t instanceof java.io.FileNotFoundException) return "文件不存在";
            String msg = t.getMessage();
            if (msg != null && !msg.isEmpty() && !msg.startsWith("Source error")) return msg;
        }
        // 拿不到细节时至少给出错误类别，比如 ERROR_CODE_IO_NETWORK_CONNECTION_FAILED
        return error.getErrorCodeName() == null ? "未知错误" : error.getErrorCodeName();
    }

    private void toastOnce(String msg) {
        long now = System.currentTimeMillis();
        if (now - lastToastAt < 1200) return;
        lastToastAt = now;
        toast(msg);
    }

    @Override public boolean onTouchEvent(MotionEvent event) { return handleGesture(event) || super.onTouchEvent(event); }

    @Override public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        if (!tabletMode) return;
        hideSystemBars();
        if (bottomZone != null) {
            FrameLayout.LayoutParams params =
                    (FrameLayout.LayoutParams) bottomZone.getLayoutParams();
            params.width = Math.min(dp(920), getResources().getDisplayMetrics().widthPixels);
            bottomZone.setLayoutParams(params);
        }
    }

    @Override protected void onResume() {
        super.onResume();
        if (player != null) player.setPlayWhenReady(true);
        hideSystemBars();
        handler.post(tick);
    }
    @Override protected void onPause() { super.onPause(); if (player != null) player.setPlayWhenReady(false); }

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            if (player != null) refreshTime();
            handler.postDelayed(this, 500);
        }
    };

    @Override protected void onDestroy() {
        super.onDestroy();
        handler.removeCallbacksAndMessages(null);
        if (view != null) view.setPlayer(null);
        if (player != null) player.release();
        player = null;
    }

    @SuppressWarnings("deprecation")
    private void hideSystemBars() {
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_FULLSCREEN
                | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
    }
}
