package com.veyra.gybeyond;

import android.app.Activity;
import android.app.PictureInPictureParams;
import android.animation.ValueAnimator;
import android.util.Rational;
import android.os.Build;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.graphics.Rect;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Matrix;
import android.graphics.Color;
import android.graphics.ColorMatrix;
import android.graphics.ColorMatrixColorFilter;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Base64;
import android.util.Log;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.animation.PathInterpolator;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;
import android.widget.FrameLayout;
import android.widget.GridLayout;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.SeekBar;
import android.widget.TextView;
import android.widget.Toast;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.core.graphics.PathParser;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.C;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.SeekParameters;
import androidx.media3.ui.PlayerView;
import androidx.media3.ui.AspectRatioFrameLayout;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Set;
import java.util.concurrent.Future;
import android.view.TextureView;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@androidx.annotation.OptIn(markerClass = androidx.media3.common.util.UnstableApi.class)
public final class PlayerActivity extends Activity {
    private static final int YELLOW = Color.rgb(255, 212, 91);
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newFixedThreadPool(3);
    private final Map<String, JSONObject> episodeCache = new LinkedHashMap<String, JSONObject>() {
        @Override protected boolean removeEldestEntry(Map.Entry<String, JSONObject> eldest) { return size() > 32; }
    };
    /* 预取/预热各用独立线程池：单线程时只要有一集取流卡住（接口超时 20s），
       后面所有预取都排在它后面，表现就是「这几集怎么切都转圈」 */
    private final ExecutorService prefetchWorker = Executors.newFixedThreadPool(2);
    private final ExecutorService warmWorker = Executors.newFixedThreadPool(2);
    private final Set<String> warming = Collections.synchronizedSet(new HashSet<String>());
    private Future<?> sourceTask;
    private Future<?> sequelTask;
    private final Map<String, JSONArray> sequelCache = new HashMap<>();
    private JSONArray sequelCandidates = new JSONArray();
    private LinearLayout sequelOverlay;
    private boolean seasonEnded;
    private boolean openingSequel;
    private Future<?> prefetchTask;
    private String prefetchKey;
    private int prefetchToken;
    private boolean foreground;
    private boolean destroyed;
    private boolean activeFirstFrame;
    private boolean switching;
    /** 上一集自然播完，这次切集是「连播」——不要加载圈、不要骨架屏 */
    private boolean seamlessNext;
    /** 无缝连播后的一小段缓冲期：这期间即使 STATE_BUFFERING 也不弹加载圈 */
    private long suppressLoadingUntil;
    /**
     * 复用预取播放器的看门狗。
     *
     * 预取的播放器（standby）在后台已经 prepare 到 READY，切集时直接提升为主播放器，
     * 省掉重建解码器的时间。但电视盒子上复用一个「一直是暂停状态」的播放器时，
     * 提升后偶尔不输出首帧，界面就永远停在加载中 —— 切回上一集再切回来（走重建
     * 路径）又好了，正是这个原因。这里放一个 2.5 秒的兜底：到点还没出首帧，
     * 立刻退回「重建播放器 + 已解析好的地址」，保证不会一直转圈。
     */
    private ExoPlayer reuseGuardPlayer;
    private final Runnable reuseGuard = new Runnable() {
        @Override public void run() {
            ExoPlayer guarded = reuseGuardPlayer;
            reuseGuardPlayer = null;
            if (guarded == null || destroyed || isFinishing()) return;
            if (guarded != player || activeFirstFrame) return;
            /* 已在播/进度在走/READY 且有视频尺寸 = 画面其实出来了，只是
               onRenderedFirstFrame 没再回调（standby 暂停时已渲染过首帧，
               提升后老电视不再回调）。这种不能误杀重建，那等于把无缝切集
               亲手拆掉、从头等一遍。 */
            if (guarded.isPlaying() || guarded.getCurrentPosition() > 300
                    || (guarded.getPlaybackState() == Player.STATE_READY
                        && guarded.getVideoSize().width > 0)) {
                activeFirstFrame = true;
                showActiveFrame();
                Log.d("HuangGuoPlayback", "reuse-guard-ok " + cacheKey(currentId, currentEpisode)
                        + " state=" + guarded.getPlaybackState() + " pos=" + guarded.getCurrentPosition());
                return;
            }
            Log.w("HuangGuoPlayback", "reuse-timeout " + cacheKey(currentId, currentEpisode)
                    + " state=" + guarded.getPlaybackState());
            rebuildCurrentEpisode();
        }
    };
    private long switchStartedAt;
    private int incomingDirection;
    private ExoPlayer standbyPlayer;
    private EpisodeLoadControl standbyLoadControl;
    private String standbyKey;
    private String standbySource;
    private String failedStandbyKey;
    private long failedStandbyAt;
    private long standbyPreparedAt;
    private boolean standbyFirstFrame;
    /** 「从头播放」：只在本次起播的第一集生效，用来跳过 resumePosition */
    private boolean restartPending;
    /** 手机投屏带过来的起播位置：只在第一集生效，之后照常按本地进度续播 */
    private boolean startPositionPending;
    private long startPosition;
    private PlayerView activeView;
    private PlayerView standbyView;
    private final Map<String, Bitmap> posterCache = new HashMap<>();
    private DualContentRepository repository;
    private AppStore store;
    private ExoPlayer player;
    private ExoPlayer previewPlayer;
    private FrameLayout root;
    private FrameLayout mediaLayer;
    private ShimmerView skeleton;
    private ImageView poster;
    private ImageView backdrop;
    private View backdropScrim;
    private ImageView incoming;
    /* 切集动画结束时 incoming 的首帧/海报转交 poster 占位：后台静默加载，
       首帧到之前就显示这张图，不再闪骨架屏和黄色加载圈。 */
    private boolean posterPlaceholder;
    private ProgressBar loading;
    private TextView title;
    private TextView episodeText;
    private TextView timeText;
    private TextView message;
    private ImageButton playButton;
    private ImageButton centerToggle;
    private SeekBar seekBar;
    private LinearLayout previewBubble;
    private PlayerView previewView;
    private ProgressBar previewLoading;
    private TextView previewTime;
    private TextView previewHint;
    private ImageButton fullscreenButton;
    private ImageButton castButton;
    /* 画中画按钮只在 Pad 创建；上下滑切集的集数提示牌也只在 Pad 用。 */
    private ImageButton pipButton;
    private TextView padEpisodeHint;
    private boolean pipActive;
    /* PiP 叉掉判定：叉小窗与点小窗回应用都会走 onPictureInPictureModeChanged(false)，
       区别在后续——回应用走 onResume，叉掉走 onStop（两回调先后顺序各 OEM 不一，
       两个顺序都覆盖）。pipExitPending=已退 PiP 等 onResume/onStop 定性；
       stoppedInPip=还在 PiP 时先收到 onStop，等 modeChanged(false) 确认叉掉。 */
    private boolean pipExitPending;
    private boolean stoppedInPip;
    /* Pad 融合页出品方作品抽屉（原生，挂 fusionOuter 右侧，同评论抽屉几何） */
    private FrameLayout studioHost;
    /* ---- 弹幕 / 分集评论 ---- */
    private ImageButton danmakuButton;
    private ImageButton commentButton;
    private DanmakuView danmakuView;
    private LinearLayout danmakuPanel;
    private View danmakuScrim;
    private FrameLayout commentHost;
    private CommentPanel commentPanel;
    private final ExecutorService danmakuWorker = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "danmaku");
        thread.setDaemon(true);
        return thread;
    });
    private SharedPreferences danmakuPrefs;
    private boolean danmakuOn = true;
    private int danmakuSize = 22;
    private int danmakuLanes = 6;
    private String danmakuArea = "top";
    private int danmakuAlpha = 85;
    private boolean danmakuMerge = true;
    private int danmakuChipSeq;
    private long danmakuCursor;
    private int danmakuToken;
    private boolean danmakuBusy;
    private boolean danmakuExhausted;
    private boolean danmakuHinted;
    private LinearLayout titleBar;
    private LinearLayout controls;
    private FrameLayout miniProgress;
    private View miniProgressFill;
    private float miniProgressFraction;
    private boolean controlsShown = true;
    private int controlTransitionToken;
    private LinearLayout episodePanel;
    private View episodeScrim;
    /* 投屏设备面板：跟选集同一套皮（深色圆角、贴右下角、点空白收起） */
    private LinearLayout castPanel;
    private View castScrim;
    private ImageButton episodeTrigger;
    private FrameLayout speedTrigger;
    private ImageView speedIcon;
    private TextView speedValue;
    /* ---- 电视端：暂停后的控件条 / 分组选集面板（遥控器专用，手机端不创建） ---- */
    private LinearLayout tvBar;
    private final java.util.List<TvBarItem> tvBarItems = new java.util.ArrayList<>();
    private TextView tvTime;
    private int tvBarIndex;
    private boolean tvBarShown;
    private FrameLayout tvEpPanel;
    private final java.util.List<TextView> tvEpGroups = new java.util.ArrayList<>();   /* 下拉里的分组项（固定 5 行 slot） */
    private final java.util.List<TextView> tvEpCells = new java.util.ArrayList<>();
    private TextView tvEpTrigger;      /* 「1-20 ▾」当前分组按钮 */
    private View tvEpDrop;             /* 分组下拉容器（展开时才可见，固定 5 行、就地换文字） */
    private boolean tvEpDropOpen;
    private int tvEpDropIndex;         /* 当前高亮的组号（全局） */
    private int tvEpDropWindow;        /* 下拉窗口顶部对应的组号 */
    private int tvEpDropRows;          /* 下拉可见行数 */
    private int tvEpFocusArea;   /* 0 = 分组按钮，1 = 集数网格（下拉展开时另算） */
    private int tvEpIndex;
    private int tvEpGroup;
    private int tvEpPageCount;      /* 当前分组实际有几集（最后一组可能不满 20） */
    private TextView tvEpSub;
    private android.widget.GridLayout tvEpGrid;
    private static final int TV_EP_PAGE = 20;
    private View speedScrim;
    private LinearLayout speedPanel;
    private JSONArray queue;
    private JSONArray episodes;
    private JSONObject currentItem;
    private String group;
    private String currentId;
    private int currentEpisode;
    private int queueIndex;
    private int loadToken;
    private long lastSaved;
    private long lastCloudSyncAt;
    private volatile boolean cloudSyncing;
    private AccountService cloudAccount;
    private boolean seeking;
    private String currentSource;
    private String currentMime = MimeTypes.APPLICATION_M3U8;
    /** 当前这一集的取流信息（含 headers），寄存播放器时一起带着走。 */
    private JSONObject lastMedia;
    /** 当前播放器挂的监听器，交还播放器前要摘掉，否则旧 Activity 会被一直引用。 */
    private Player.Listener engineListener;
    private Player.Listener standbyListener;
    private String standbyMime = MimeTypes.APPLICATION_M3U8;
    private long previewTarget;
    private long previewBucket = -1;
    private long lastPreviewRequest;
    private boolean previewSeekScheduled;
    private final Runnable previewSeek = () -> {
        previewSeekScheduled = false;
        if (!seeking || currentSource == null || player == null || player.getDuration() <= 0) return;
        long bucket = Math.min(player.getDuration(), (previewTarget / 5000) * 5000);
        if (bucket == previewBucket) return;
        previewBucket = bucket;
        lastPreviewRequest = SystemClock.uptimeMillis();
        if (previewPlayer == null) ensurePreviewPlayer();
        else {
            // 切过通道模式后按当前模式重建数据源与预览项，保证预览走当前通道
            MediaItem previewItem = new MediaItem.Builder().setUri(currentSource).setMimeType(currentMime).build();
            previewPlayer.setMediaSource(VideoPlaybackCache.sources(this).createMediaSource(previewItem));
            previewPlayer.pause();
            previewPlayer.seekTo(bucket);
            previewPlayer.prepare();
        }
    };
    private static final int GESTURE_PENDING = 0;
    private static final int GESTURE_VERTICAL = 1;
    private static final int GESTURE_HORIZONTAL = 2;
    private static final int GESTURE_HOLD = 3;
    private static final float[] SPEEDS = {0.5f, 0.75f, 1f, 1.25f, 1.5f, 2f, 3f};
    private float manualSpeed = 1f;
    private boolean speedLocked;
    private boolean speedHoldActive;
    private boolean holdToggled;
    private int gestureMode = GESTURE_PENDING;
    private float touchStartX;
    private float touchStartY;
    private float dragY;
    private boolean dragging;
    private boolean doubleTapCandidate;
    private long gestureSeekStart;
    private long gestureSeekTarget;
    private long lastTapAt;
    private float lastTapX;
    private float lastTapY;
    private final Runnable singleTap = () -> {
        if (tvMode) {
            /* 电视包也会装到平板上当触摸屏用：点一下画面等同于遥控器确定键，
               唤出/收起底部控件条。以前这里只弹一条标题，控件条只能靠遥控器，
               平板上就等于「点了没反应、也没有控件」。 */
            if (tvEpPanel != null) { closeTvEpisodes(); showTvBar(); return; }
            if (danmakuPanel != null) { closeDanmakuPanel(); showTvBar(); return; }
            if (commentPanel != null) { closeComments(); showTvBar(); return; }
            if (tvBarShown) hideTvBar(); else showTvBar();
            return;
        }
        if (controlsShown) concealControls();
        else revealControls();
    };
    private final Runnable longPress = () -> {
        if (!dragging || gestureMode != GESTURE_PENDING) return;
        gestureMode = GESTURE_HOLD;
        lastTapAt = 0;
        holdToggled = false;
        if (player == null || !player.isPlaying()) return;
        if (!speedLocked) {
            speedHoldActive = true;
            applyPlaybackSpeed(2f);
        }
        revealControls();
    };
    private boolean episodesOpen;
    private int sourceRetryCount;
    /* 取址偶发空正文（站方对连续取流短时限流）：自动重试的次数，切集时归零 */
    private int sourceAutoRetry;
    private boolean fullscreenMode;
    private boolean videoLandscape;
    private boolean videoSizeKnown;
    private int titleTopInset;
    /* ---- Pad 融合页（档 C）：左原生舞台 + 全屏 WebView 垫底画右栏/下方选集。
       padMode 是编译期常量：mobile/tv/tvlegacy 里下面所有融合分支被 javac 折掉，
       播放器行为逐字不变；只有 Pad 包会建 WebView、缩舞台。见 FUSION.md。 ---- */
    private static final boolean padMode = Form.isPad();
    private FrameLayout fusionOuter;
    private WebView fusionWeb;
    private boolean fusionReady;
    private boolean fusionFallback;
    private boolean fusionDownloadSelecting;
    private boolean fusionOpeningRelated;
    private JSONObject fusionDetail;
    private float fusionAspect = 9f / 16f;
    /* 视频自带黑边：rawAspect 是帧比例，fusionAspect 是裁黑边后的真实画面比例 */
    private float rawAspect = 9f / 16f;
    private float[] cropRect;
    private float[] cropCandidate;
    private int cropStableSamples;
    private int cropToken;
    private int cropScheduledToken = -1;
    private int fusionTopInset;
    private int fusionBottomInset;
    private int fusionLeftInset;
    private int fusionRightInset;
    private String fusionGeometrySent = "";
    private View gestureView;
    /* 融合页的封面/相关/下载走独立池：绝不能排在播放取流的 worker 前面拖慢切集 */
    private final ExecutorService fusionWorker = Executors.newFixedThreadPool(2);
    private int navigationInsetBottom;
    private OnBackInvokedCallback backCallback;

    /* ---- 电视端：没有触摸、没有焦点导航，只有遥控器按键和一个常显的进度条 ----
       编译期常量而不是运行时探测：tvMode 一旦是常量，javac 会把 if (tvMode) 折叠掉，
       手机包里不会留下电视那半边代码，电视包里也不会留下手机那半边。 */
    private static final boolean tvMode = Form.isTv();
    private boolean tvInfoShown;
    private android.app.Dialog exitDialog;
    private final Runnable hideTvInfo = () -> {
        if (!tvInfoShown) return;
        tvInfoShown = false;
        updateTitleVisibility();
    };

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            if (player != null && player.getDuration() > 0) {
                long position = player.getCurrentPosition();
                long duration = player.getDuration();
                if (!seeking) seekBar.setProgress((int) Math.min(1000, position * 1000 / duration));
                updateMiniProgress(position, duration);
                timeText.setText(clock(position) + " / " + clock(duration));
                if (danmakuView != null) {
                    danmakuView.setPosition(position);
                    maybeFetchDanmaku(position);
                }
                if (tvBarShown) paintTvBar();
                if (tvTime != null && tvTime.getVisibility() == View.VISIBLE) {
                    tvTime.setText(clock(position) + " / " + clock(duration));
                }
                if (System.currentTimeMillis() - lastSaved > 5000) saveProgress(false);
                // issue #42：播放中每 30 秒把进度同步到云端，不再等退出播放器；
                // 本地 5 秒落盘照旧，关机/划后台最多丢 30 秒云端进度。
                syncProgressToCloud(false);
                maybePrepareNext();
            }
            handler.postDelayed(this, 500);
        }
    };

    private static final class Selection {
        final JSONObject item;
        final int index;
        final int episode;
        Selection(JSONObject item, int index, int episode) {
            this.item = item; this.index = index; this.episode = episode;
        }
    }

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON,
                WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN);
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);
        if (Build.VERSION.SDK_INT >= 29) getWindow().setNavigationBarContrastEnforced(false);
        if (Build.VERSION.SDK_INT >= 30) getWindow().setDecorFitsSystemWindows(false);
        // 不再一进来就锁竖屏：平板横着用的时候，播放页跟着横过来，别又缩成一列
        updateSystemBars();
        if (Build.VERSION.SDK_INT >= 33) {
            backCallback = this::handlePlayerBack;
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, backCallback);
        }
        repository = new DualContentRepository(this);
        store = new AppStore(this);
        try {
            JSONObject payload = new JSONObject(getIntent().getStringExtra("payload"));
            ContentMode.get(this).require(payload.optString("source", ContentMode.get(this).active()));
            currentItem = payload.optJSONObject("item");
            if (currentItem == null) throw new IllegalArgumentException("没有影片信息");
            group = payload.optString("group");
            queue = payload.optJSONArray("queue");
            if (queue == null) queue = new JSONArray();
            episodes = payload.optJSONArray("episodes");
            if (episodes == null && payload.optJSONObject("detail") != null) {
                episodes = payload.optJSONObject("detail").optJSONArray("episodes");
            }
            if (episodes == null) episodes = new JSONArray();
            queueIndex = payload.optInt("index", 0);
            currentId = currentItem.optString("id");
            currentEpisode = payload.optInt("episode", 1);
            restartPending = payload.optBoolean("restart", false);
            startPosition = Math.max(0, payload.optLong("position", 0));
            startPositionPending = startPosition > 0;
            fusionDetail = payload.optJSONObject("detail");
            if (!tvMode) { fusionAspect = guessFusionAspect(); rawAspect = fusionAspect; videoLandscape = fusionAspect >= 1f; }
        } catch (Exception error) { finish(); return; }

        buildUi();
        /* 刚从播放页退出来、几秒内又点同一集：直接接管那个播放器。
           解码器已经 configure 好、缓冲还在原位，画面几乎立刻出来 —— 这是「秒播」和
           「每次重新起一遍」的差别。接管失败就老老实实新建，不影响功能。 */
        PlayerKeeper.Session kept = null;
        try {
            kept = PlayerKeeper.take(ContentMode.get(this).active() + "#" + cacheKey(currentId, currentEpisode));
        } catch (Throwable ignored) { }
        if (kept != null && attachKeptPlayer(kept)) {
            handler.post(tick);
            return;
        }
        player = createEpisodePlayer(false);
        activeView.setPlayer(player);
        loadSelection();
        handler.post(tick);
    }

    /** 接管寄存的播放器：UI 重新挂一遍，媒体源和解码器保持原样。 */
    private boolean attachKeptPlayer(PlayerKeeper.Session kept) {
        try {
            player = kept.player;
            currentSource = kept.source;
            currentMime = kept.mime;
            activeFirstFrame = kept.firstFrame;
            MediaRequestContext.set(kept.media, currentSource);
            switchStartedAt = SystemClock.elapsedRealtime();
            title.setText(currentItem.optString("title") + " · 第 " + currentEpisode + " 集");
            episodeText.setText(isAiQueue() ? "AI 作品" : "第 " + currentEpisode + " 集");
            updateBookmarkButton();
            if (padMode) onFusionSelectionChanged(currentId);
            lastMedia = kept.media;
            resetDanmaku();
            engineListener = buildEngineListener(player);
            player.addListener(engineListener);
            activeView.setPlayer(player);
            applyPlaybackSpeed(speedLocked ? 2f : manualSpeed);
            if (activeFirstFrame) {
                showActiveFrame();
            } else {
                skeleton.setVisibility(View.VISIBLE);
                loadPoster(currentItem, poster);
                showLoading();
            }
            // 上一集刚好播完就退出的话，回来从头开始，别停在 ENDED 不动
            if (player.getPlaybackState() == Player.STATE_ENDED) {
                player.seekTo(0);
                player.prepare();
            }
            player.setPlayWhenReady(true);
            armReuseGuard(player);
            maybePrepareNext();
            Log.d("HuangGuoPlayback", "adopt " + cacheKey(currentId, currentEpisode)
                    + " pos=" + kept.position + " frame=" + activeFirstFrame);
            return true;
        } catch (Throwable error) {
            Log.w("HuangGuoPlayback", "adopt failed", error);
            try { PlayerKeeper.release(); } catch (Throwable ignored) { }
            return false;
        }
    }

    private ExoPlayer createEpisodePlayer(boolean standby) {
        EpisodeLoadControl control = new EpisodeLoadControl(standby);
        ExoPlayer engine = new ExoPlayer.Builder(this)
                .setRenderersFactory(PlaybackDecoders.factory(this))
                .setLoadControl(control)
                .setMediaSourceFactory(VideoPlaybackCache.sources(this)).build();
        if (standby) standbyLoadControl = control;
        Player.Listener listener = buildEngineListener(engine);
        if (standby) standbyListener = listener; else engineListener = listener;
        engine.addListener(listener);
        return engine;
    }

    /** 监听器单独抽出来：接管寄存的播放器时要给新实例重新挂一份。 */
    private Player.Listener buildEngineListener(ExoPlayer engine) {
        return new Player.Listener() {
            @Override public void onPlaybackStateChanged(int state) {
                if (engine != player || currentSource == null || destroyed) return;
                if (state == Player.STATE_READY) {
                    if (seasonEnded) { seasonEnded=false; hideSequelEnd(); }
                    if (hasVisibleFrame()) loading.setVisibility(View.GONE);
                    message.setVisibility(View.GONE);
                    maybePrepareNext();
                } else if (state == Player.STATE_BUFFERING) {
                    /* 连播那一下会短暂 BUFFERING，此时弹加载圈等于每集闪一次 */
                    if (SystemClock.elapsedRealtime() > suppressLoadingUntil) {
                        showLoading();
                    }
                    // 这里原来会 cancelPrefetch()：主播放器稍一卡顿，刚预取好的下一集就被丢掉，
                    // 切集时只能从头重新拉，表现就是「切下一集要等很久」。standby 自己有
                    // 5s / 4MB 的上限，不会无限抢带宽，留着它更划算。
                } else if (state == Player.STATE_ENDED) {
                    saveProgress(true);
                    syncProgressToCloud(true);
                    if (!isAiQueue()) {
                        Selection next = adjacent(1);
                        /* 下一集已经预取好了，直接接上：不弹加载、不显示海报 */
                        if (next != null) {
                            seamlessNext = true;
                            Log.d("HuangGuoPlayback", "auto-next ep=" + next.episode
                                    + " standby=" + (standbyPlayer != null)
                                    + " standbyKey=" + standbyKey);
                            switchTo(next);
                        }
                        else if (isHongguoFinalEpisode()) { seasonEnded = true; showSequelEnd(false); }
                    }
                }
            }
            @Override public void onRenderedFirstFrame() {
                if (destroyed) return;
                if (engine == standbyPlayer) { standbyFirstFrame = true; return; }
                if (engine != player || currentSource == null) return;
                activeFirstFrame = true;
                disarmReuseGuard();
                showActiveFrame();
                scheduleBlackBarDetect();
                /* 首帧一到就先问一次预取：电视端看短剧基本不会等满 5 秒缓冲，
                   只在 tick 里碰运气的话常常整集都没预取到下一集。 */
                maybePrepareNext();
                scheduleWarmNeighbors();
                Log.d("HuangGuoPlayback", "first-frame " + cacheKey(currentId, currentEpisode)
                        + " after " + (SystemClock.elapsedRealtime() - switchStartedAt) + "ms");
            }
            @Override public void onIsPlayingChanged(boolean playing) {
                if (engine != player || destroyed) return;
                if (playing) disarmReuseGuard();
                if (danmakuView != null) danmakuView.setAnimating(playing && foreground);
                playButton.setImageResource(playing ? R.drawable.player_pause : R.drawable.player_play);
                centerToggle.setImageResource(playing ? R.drawable.player_pause : R.drawable.player_play);
                if (tvMode) {
                    /* 只在真正开播时收控件条。暂停不在这里弹：自动切下一集时
                       loadSelection() 内部会 player.pause()，从这儿弹就是每集结束
                       闪一次控件条；用户按暂停键走 tvTogglePlay，那里已经显式弹了。 */
                    if (playing || player.getPlayWhenReady()) hideTvBar();
                }
                /* 切集/自动下一集不自动显控件（融合/全屏同）：用户点画面才唤出。 */
            }
            @Override public void onVideoSizeChanged(androidx.media3.common.VideoSize size) {
                if (engine == standbyPlayer) resizeVideo(standbyView, size);
                if (engine == player) updateVideoGeometry(size);
            }
            @Override public void onPlayerError(PlaybackException error) {
                if (engine == standbyPlayer) {
                    failedStandbyKey = standbyKey;
                    failedStandbyAt = SystemClock.elapsedRealtime();
                    releaseStandby();
                    Log.w("HuangGuoPlayback", "standby-error " + failedStandbyKey
                            + " code=" + error.errorCode, error);
                    return;
                }
                if (engine != player || currentSource == null || destroyed) return;
                /* 解码器初始化失败 / 解码出错的片源：硬解多半是「声称支持、实际解不动」。
                   自动换软解重建一次（只切一次，软解还不行就走下面原有的失败提示），
                   不用用户自己去按菜单键。 */
                if (isCodecFailure(error) && PlaybackDecoders.mode(PlayerActivity.this) == PlaybackDecoders.MODE_AUTO) {
                    PlaybackDecoders.setMode(PlayerActivity.this, PlaybackDecoders.MODE_SOFT);
                    showLoading();
                    message.setVisibility(View.GONE);
                    Toast.makeText(PlayerActivity.this, "解码失败，已切到兼容（软解）重试", Toast.LENGTH_SHORT).show();
                    try { saveProgress(false); } catch (Throwable ignored) { }
                    rebuildCurrentEpisode();
                    return;
                }
                synchronized (episodeCache) { episodeCache.remove(cacheKey(currentId, currentEpisode)); }
                cancelPrefetch();
                if (hasTimeout(error) && sourceRetryCount < 2) {
                    int attempt = ++sourceRetryCount;
                    int token = loadToken;
                    long position = engine.getCurrentPosition();
                    showLoading();
                    message.setVisibility(View.GONE);
                    handler.postDelayed(() -> {
                        if (token != loadToken || engine != player || destroyed || isFinishing()) return;
                        engine.prepare();
                        engine.seekTo(position);
                        engine.setPlayWhenReady(foreground);
                    }, 700L * attempt);
                    return;
                }
                loading.setVisibility(View.GONE);
                message.setText("播放失败，点击重试");
                message.setVisibility(View.VISIBLE);
                message.setOnClickListener(view -> loadSelection());
                Log.e("HuangGuo", "Player error", error);
            }
        };
    }

    private void resizeVideo(PlayerView view, androidx.media3.common.VideoSize size) {
        // 统一 FIT：竖屏短剧视频完整显示、保持原始比例，不做 ZOOM 裁剪。
        // 此前竖屏视频（宽/高 < 0.9）走 ZOOM 会放大铺满 view，左右/上下溢出部分被裁掉，丢画面。
        view.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FIT);
    }

    private void updateVideoGeometry(androidx.media3.common.VideoSize size) {
        resizeVideo(activeView, size);
        if (size.width > 0 && size.height > 0) {
            boolean wasLandscape = videoLandscape;
            rawAspect = (float) (size.width * size.pixelWidthHeightRatio / size.height);
            videoLandscape = BlackBarCrop.effectiveAspect(rawAspect, cropRect) >= 1f;
            videoSizeKnown = true;
            updateBackdropVisibility();
            if (fullscreenMode) applyFullscreenOrientation();
            if (!tvMode) {
                float aspect = BlackBarCrop.effectiveAspect(rawAspect, cropRect);
                if (aspect > 0.2f && aspect < 5f) {
                    boolean changed = Math.abs(aspect - fusionAspect) / fusionAspect > 0.02f;
                    fusionAspect = aspect;
                    if (changed && padMode) applyFusionLayout();
                    /* PiP 里切到不同比例的集：小窗宽高比跟着换 */
                    if (changed && pipActive && Build.VERSION.SDK_INT >= 26) {
                        try { setPictureInPictureParams(pipParams()); }
                        catch (Exception ignored) { }
                    }
                    /* 手机全屏钮/标题位置按视频本身横竖判，尺寸一到就纠正首帧前的猜测 */
                    if (!padMode && (changed || wasLandscape != videoLandscape)) {
                        updateControlLayout();
                        layoutTitleBar();
                    }
                    if (changed) layoutControls();
                    applyCropLayout();
                }
            }
        }
    }

    private void showActiveFrame() {
        scheduleBlackBarDetect();
        poster.setVisibility(View.GONE);
        posterPlaceholder = false;
        poster.setScaleType(ImageView.ScaleType.CENTER_CROP);
        skeleton.setVisibility(View.GONE);
        loading.setVisibility(View.GONE);
        sourceRetryCount = 0;
    }

    /** 画面上已经有东西可看（首帧 / 海报 / 切集预览帧）时不许再弹黄色加载圈：
        后台静默加载，好了直接播。什么都还没有（首次打开）才显示。 */
    private boolean hasVisibleFrame() {
        return activeFirstFrame
                || (poster != null && poster.getVisibility() == View.VISIBLE
                        && poster.getDrawable() != null)
                || (incoming != null && incoming.getVisibility() == View.VISIBLE
                        && incoming.getDrawable() != null);
    }

    private void showLoading() {
        loading.setVisibility(hasVisibleFrame() ? View.GONE : View.VISIBLE);
    }

    /** 当前视频窗口的实际显示高度（FIT + 裁黑边后的真实画面，与 layoutControls 同公式）。
        Pad 时 root 是融合舞台，取的也是舞台内的窗口高。 */
    private float videoWindowHeight() {
        if (root == null || root.getWidth() <= 0 || root.getHeight() <= 0) return 1f;
        float aspect = Math.max(0.2f, Math.min(5f, fusionAspect));
        return Math.max(1f, Math.min(root.getHeight(), root.getWidth() / aspect));
    }

    /** incoming 预览图内容在 root 内的实际显示高度：首帧图 FIT_CENTER 按图比例，
        海报图 CENTER_CROP 铺满整高；图还没到时按当前视频窗口高估。 */
    private float incomingContentHeight() {
        if (root == null || root.getHeight() <= 0) return 1f;
        android.graphics.drawable.Drawable drawable = incoming == null ? null : incoming.getDrawable();
        if (drawable == null || drawable.getIntrinsicWidth() <= 0
                || drawable.getIntrinsicHeight() <= 0) return videoWindowHeight();
        if (incoming.getScaleType() == ImageView.ScaleType.CENTER_CROP) return root.getHeight();
        float imageAspect = drawable.getIntrinsicWidth() / (float) drawable.getIntrinsicHeight();
        return Math.max(1f, Math.min(root.getHeight(), root.getWidth() / Math.max(0.2f, imageAspect)));
    }

    /**
     * 上下滑切集时 incoming 的位移映射（切集判定/阈值不变，只改预览怎么走）：
     * 起点在屏幕外——下一集预览内容顶边贴 root 底边（手机即屏幕底部，Pad 为舞台底部），
     * 刚开始滑就从底部露头上升，绝不与当前视频窗口拼接；上一集对称从顶部进入。
     * 跟手移动，但预览内容顶边（下一集）/底边（上一集）升到 root 中点后钳制停住，
     * 手再往下滑预览也不再继续移。松手过原阈值照旧吸附切集动画到 0。
     */
    private float incomingDragTranslation(int direction, float drag) {
        float contentH = incomingContentHeight();
        float rest = (root.getHeight() + contentH) / 2f;
        float translation = (direction > 0 ? rest : -rest) + drag;
        float clamp = contentH / 2f;
        return direction > 0 ? Math.max(translation, clamp) : Math.min(translation, -clamp);
    }

    private int dp(float value) { return (int) (value * getResources().getDisplayMetrics().density + 0.5f); }

    private void updateSystemBars() {
        int flags = View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN |
                View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION;
        if (fullscreenMode && Build.VERSION.SDK_INT < 30) flags |= View.SYSTEM_UI_FLAG_FULLSCREEN;
        getWindow().getDecorView().setSystemUiVisibility(flags);
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller != null) {
                controller.setSystemBarsAppearance(0,
                        WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS |
                                WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS);
                controller.show(WindowInsets.Type.navigationBars());
                if (fullscreenMode) controller.hide(WindowInsets.Type.statusBars());
                else controller.show(WindowInsets.Type.statusBars());
            }
        }
    }

    private void applyFullscreenOrientation() {
        // 只有「全屏 + 横版视频」才明确要横屏；退出全屏就交还给系统，
        // 平板本来横着用，不该被这一下翻回竖屏
        int target = fullscreenMode && videoLandscape ? ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE
                : ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED;
        if (getRequestedOrientation() != target) setRequestedOrientation(target);
    }

    private void setFullscreenMode(boolean enabled) {
        if (fullscreenMode == enabled) return;
        fullscreenMode = enabled;
        fullscreenButton.setImageResource(enabled ? R.drawable.player_shrink : R.drawable.player_fullscreen);
        fullscreenButton.setContentDescription(enabled ? "退出全屏" : "全屏");
        updateSystemBars();
        applyFullscreenOrientation();
        root.requestApplyInsets();
        if (padMode) {
            /* 融合 ⇄ 全屏：舞台撑满/缩回 + 控件排布/标题随之切换，播放不中断 */
            applyFusionLayout();
            updateControlLayout();
            updateTitleVisibility();
        } else if (!tvMode) {
            /* 手机进/出全屏后全屏钮显隐（竖屏视频全屏中要留退出钮）与标题位置跟着切 */
            updateControlLayout();
            layoutTitleBar();
        }
        updateBackdropVisibility();
        revealControls();
    }

    private boolean isLandscapeFullscreen() {
        return fullscreenMode && getResources().getConfiguration().orientation == Configuration.ORIENTATION_LANDSCAPE;
    }

    private int collapsedProgressBottomMargin(int navigationInset) {
        float remainingGap = isLandscapeFullscreen() ? 0.30f : 0.50f;
        return Math.max(dp(1), Math.round((navigationInset + dp(7)) * remainingGap));
    }

    private boolean edgeGestureStart(float y) {
        int top = padMode ? 0 : dp(64);
        int bottom = padMode ? 0 : dp(88);
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsets insets = root.getRootWindowInsets();
            if (insets != null) {
                android.graphics.Insets gestures = insets.getInsets(WindowInsets.Type.systemGestures());
                android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars());
                top = Math.max(top, Math.max(gestures.top, bars.top) + dp(padMode ? 4 : 24));
                bottom = Math.max(bottom, Math.max(gestures.bottom, bars.bottom) + dp(padMode ? 4 : 24));
            }
        }
        return y < top || y > root.getHeight() - bottom;
    }

    private GradientDrawable background(int color, int radius) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(color);
        drawable.setCornerRadius(dp(radius));
        return drawable;
    }

    private TextView label(String value, int size, int color) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextSize(size);
        view.setTextColor(color);
        view.setGravity(Gravity.CENTER_VERTICAL);
        return view;
    }

    private ImageButton icon(int resource, String description) {
        ImageButton button = new ImageButton(this);
        button.setImageResource(resource);
        /* ImageButton 默认 ScaleType.CENTER 不缩放：位图图标(192px nodpi)会按
           原尺寸居中画、爆出槽位与邻居重叠，矢量图有 24dp 固有尺寸看着正常。
           必须 FIT_CENTER 把所有图标收进槽位内边距后的盒子（真机 242 实测）。 */
        button.setScaleType(ImageView.ScaleType.FIT_CENTER);
        button.setColorFilter(Color.WHITE);
        button.setContentDescription(description);
        button.setBackground(background(0x7A000000, 18));
        button.setPadding(dp(8), dp(8), dp(8), dp(8));
        return button;
    }

    private void buildUi() {
        root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        if (padMode) {
            /* 融合页：WebView 全屏垫底（右栏详情 + 下方选集/相关，fusion.html），
               原有 root 整体降格为「左视频舞台」——控件/手势/弹幕/选集面板全在
               root 里，缩 root 一处就全对齐，不用逐个控件改坐标。全屏时 root
               撑满、WebView 藏起，退回原全屏播放器。 */
            fusionOuter = new FrameLayout(this);
            fusionOuter.setBackgroundColor(0xFF0E1116);
            fusionWeb = buildFusionWebView();
            fusionOuter.addView(fusionWeb, new FrameLayout.LayoutParams(-1, -1));
            GradientDrawable stageBg = background(Color.BLACK, 14);
            root.setBackground(stageBg);
            root.setClipToOutline(true);
            root.setOutlineProvider(new android.view.ViewOutlineProvider() {
                @Override public void getOutline(View view, android.graphics.Outline outline) {
                    outline.setRoundRect(0, 0, view.getWidth(), view.getHeight(), dp(14));
                }
            });
            fusionOuter.addView(root, new FrameLayout.LayoutParams(-1, -1));
            fusionOuter.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, orr, ob) -> {
                if (r - l != orr - ol || b - t != ob - ot) applyFusionLayout();
            });
            setContentView(fusionOuter);
        } else {
            setContentView(root);
        }
        /* 播放背景复用详情页模糊背景：封面 blur16/saturate1.4/brightness1.05
           固定铺满，横竖视频未填满的区域不再是纯黑。垫在 mediaLayer 之下。 */
        backdrop = new ImageView(this);
        backdrop.setScaleType(ImageView.ScaleType.CENTER_CROP);
        backdrop.setScaleX(1.14f);
        backdrop.setScaleY(1.14f);
        /* 详情页 .detail-blur-bg 底色 #171210 + ::after 暗色遮罩
           linear-gradient(180deg, rgba(14,11,10,.34) 0, .36 22%, .42 55%, .60 100%)。
           246 只抄了 filter 没抄遮罩，橙色封面直接过曝成一片橙。 */
        if (!padMode) root.setBackgroundColor(0xFF171210);
        root.addView(backdrop, new FrameLayout.LayoutParams(-1, -1));
        backdropScrim = new View(this);
        GradientDrawable scrim = new GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM,
                new int[]{0x570E0B0A, 0x5C0E0B0A, 0x6B0E0B0A, 0x990E0B0A});
        if (Build.VERSION.SDK_INT >= 29) {
            scrim.setColors(new int[]{0x570E0B0A, 0x5C0E0B0A, 0x6B0E0B0A, 0x990E0B0A},
                    new float[]{0f, 0.22f, 0.55f, 1f});
        }
        backdropScrim.setBackground(scrim);
        root.addView(backdropScrim, new FrameLayout.LayoutParams(-1, -1));
        mediaLayer = new FrameLayout(this);
        activeView = (PlayerView) getLayoutInflater().inflate(R.layout.episode_player, mediaLayer, false);
        standbyView = (PlayerView) getLayoutInflater().inflate(R.layout.episode_player, mediaLayer, false);
        standbyView.setAlpha(0f);
        /* PlayerView 默认黑底会盖住模糊背景：快门与底色全透明，
           视频 FIT 之外的区域透出 backdrop。 */
        activeView.setBackgroundColor(Color.TRANSPARENT);
        standbyView.setBackgroundColor(Color.TRANSPARENT);
        activeView.setShutterBackgroundColor(Color.TRANSPARENT);
        standbyView.setShutterBackgroundColor(Color.TRANSPARENT);
        mediaLayer.addView(activeView);
        mediaLayer.addView(standbyView);
        skeleton = new ShimmerView(this);
        mediaLayer.addView(skeleton, new FrameLayout.LayoutParams(-1, -1));
        poster = new ImageView(this);
        poster.setScaleType(ImageView.ScaleType.CENTER_CROP);
        poster.setVisibility(View.INVISIBLE);
        mediaLayer.addView(poster, new FrameLayout.LayoutParams(-1, -1));
        root.addView(mediaLayer, new FrameLayout.LayoutParams(-1, -1));
        incoming = new ImageView(this);
        incoming.setScaleType(ImageView.ScaleType.CENTER_CROP);
        // 预览层透明：画面外透出常驻背景（横屏模糊/竖屏黑底），只滑视频本身，不带灰团
        incoming.setBackgroundColor(Color.TRANSPARENT);
        incoming.setVisibility(View.GONE);
        root.addView(incoming, new FrameLayout.LayoutParams(-1, -1));

        /* 弹幕层压在画面之上、手势层之下：不接触摸、不抢焦点。 */
        danmakuView = new DanmakuView(this);
        danmakuView.setClickable(false);
        danmakuView.setFocusable(false);
        danmakuView.setSoundEffectsEnabled(false);
        root.addView(danmakuView, new FrameLayout.LayoutParams(-1, -1));
        loadDanmakuSettings();

        View gesture = new View(this);
        gestureView = gesture;
        root.addView(gesture, new FrameLayout.LayoutParams(-1, -1));
        gesture.setOnTouchListener((target, event) -> handleGesture(event));

        LinearLayout top = new LinearLayout(this);
        titleBar = top;
        top.setGravity(Gravity.CENTER_VERTICAL);
        /* 返回交给系统手势 / 返回键：标题栏里那颗按钮既不常用，又把标题挤得偏右 */
        top.setPadding(dp(18), dp(12), dp(16), dp(10));
        title = label("", tvMode ? 21 : 16, Color.WHITE);
        title.setTypeface(null, Typeface.BOLD);
        title.setSingleLine(true);
        title.setEllipsize(android.text.TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams titleParams = new LinearLayout.LayoutParams(0, dp(tvMode ? 52 : 42), 1);
        titleParams.leftMargin = dp(12);
        top.addView(title, titleParams);
        /* 弹幕 / 评论不再挂标题栏右上角：它们跟播放/选集一样是「播放操作」，
           统一收进底部控件条，控件收起时一起消失，画面只有一个标题。 */
        FrameLayout.LayoutParams topParams = new FrameLayout.LayoutParams(-1, dp(tvMode ? 86 : 70), Gravity.TOP);
        topParams.topMargin = dp(24);
        root.addView(top, topParams);

        loading = new ProgressBar(this);
        loading.setIndeterminateTintList(android.content.res.ColorStateList.valueOf(YELLOW));
        root.addView(loading, new FrameLayout.LayoutParams(dp(44), dp(44), Gravity.CENTER));
        centerToggle = icon(R.drawable.player_play, "播放或暂停");
        /* 电视端暂停时的中心提示：半透明圆底 + 白色三角，不抢画面，
           但一眼能看出「现在是停着的」。手机端仍是原来的小圆钮。 */
        GradientDrawable centerBackground = background(tvMode ? 0x59101114 : 0xA8101114, 34);
        centerBackground.setStroke(dp(1), tvMode ? 0x40FFFFFF : 0x99FFFFFF);
        centerToggle.setBackground(centerBackground);
        centerToggle.setPadding(dp(tvMode ? 26 : 8), dp(tvMode ? 26 : 8),
                dp(tvMode ? 26 : 8), dp(tvMode ? 26 : 8));
        centerToggle.setElevation(dp(10));
        centerToggle.setVisibility(View.GONE);
        centerToggle.setOnClickListener(buttonView -> {
            if (player != null) player.setPlayWhenReady(!player.getPlayWhenReady());
            revealControls();
        });
        int centerSize = tvMode ? 116 : 62;
        root.addView(centerToggle, new FrameLayout.LayoutParams(dp(centerSize), dp(centerSize), Gravity.CENTER));
        message = label("", tvMode ? 18 : 14, Color.WHITE);
        message.setGravity(Gravity.CENTER);
        message.setBackground(background(0xCC16191B, 10));
        message.setPadding(dp(16), dp(10), dp(16), dp(10));
        message.setVisibility(View.GONE);
        root.addView(message, new FrameLayout.LayoutParams(-2, -2, Gravity.CENTER));
        if (padMode) {
            /* Pad 上下滑切集提示：拖动中实时告诉用户松手会去哪一集、
               还差多少过阈值（防误触靠阈值，防误判靠这块牌）。 */
            padEpisodeHint = label("", 14, Color.WHITE);
            padEpisodeHint.setGravity(Gravity.CENTER);
            padEpisodeHint.setTypeface(null, Typeface.BOLD);
            padEpisodeHint.setBackground(background(0xCC16191B, 10));
            padEpisodeHint.setPadding(dp(16), dp(9), dp(16), dp(9));
            padEpisodeHint.setVisibility(View.GONE);
            FrameLayout.LayoutParams hintParams = new FrameLayout.LayoutParams(-2, -2,
                    Gravity.TOP | Gravity.CENTER_HORIZONTAL);
            hintParams.topMargin = dp(84);
            root.addView(padEpisodeHint, hintParams);
        }

        controls = new LinearLayout(this);
        controls.setOrientation(LinearLayout.VERTICAL);
        controls.setGravity(Gravity.CENTER_HORIZONTAL);
        controls.setPadding(dp(15), dp(38), dp(15), dp(16));
        /* 不给控件条整幅渐变底：点出控件时下方一整条背景变色、还有硬边，
           Gy 明确去掉。胶囊自带半透明底，进度/时间靠阴影保可读。 */
        controls.setBackgroundColor(Color.TRANSPARENT);
        episodeText = label("", 13, 0xFFFFD45B);
        episodeText.setVisibility(View.GONE);
        LinearLayout timeline = new LinearLayout(this);
        timeline.setGravity(Gravity.CENTER_VERTICAL);
        seekBar = new SeekBar(this);
        seekBar.setMax(1000);
        seekBar.setProgressTintList(android.content.res.ColorStateList.valueOf(YELLOW));
        seekBar.setThumbTintList(android.content.res.ColorStateList.valueOf(YELLOW));
        seekBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onStartTrackingTouch(SeekBar bar) { startSeekPreview(bar); }
            @Override public void onStopTrackingTouch(SeekBar bar) { finishSeekPreview(bar); }
            @Override public void onProgressChanged(SeekBar bar, int progress, boolean fromUser) {
                if (fromUser && seeking) updateSeekPreview(bar, progress);
            }
        });
        timeText = label("0:00 / 0:00", 11, Color.WHITE);
        timeText.setShadowLayer(dp(2), 0, dp(1), 0xCC000000);
        timeline.addView(seekBar, new LinearLayout.LayoutParams(0, dp(34), 1f));
        /* 时间文本放进度条右边，不占控件行 */
        LinearLayout.LayoutParams timeParams = new LinearLayout.LayoutParams(dp(78), dp(34));
        timeText.setTextSize(11);
        timeText.setGravity(Gravity.CENTER_VERTICAL | Gravity.RIGHT);
        timeline.addView(timeText, timeParams);
        LinearLayout buttons = new LinearLayout(this);
        buttons.setGravity(Gravity.CENTER_VERTICAL);
        buttons.setPadding(dp(5), 0, dp(5), 0);
        GradientDrawable remote = background(0x66292720, padMode ? 28 : 26);
        remote.setStroke(dp(1), 0xFF796D53);
        buttons.setBackground(remote);
        buttons.setElevation(dp(12));
        /* 手机控件照电视 redesign3：纯图标胶囊一排——播放/暂停、选集、倍速、
           弹幕、评论、投屏、全屏。下一集钮去掉（上下滑/选集切集），
           音量钮去掉（系统音量键）；Pad 门控显隐逻辑不变，只是图标换统一描边风。 */
        playButton = icon(R.drawable.player_play, "播放或暂停");
        playButton.setBackgroundColor(Color.TRANSPARENT);
        playButton.setOnClickListener(v -> { if (player != null) player.setPlayWhenReady(!player.getPlayWhenReady()); revealControls(); });
        buttons.addView(playButton, flexLp());
        episodeTrigger = icon(R.drawable.player_episodes, "选集");
        episodeTrigger.setColorFilter(null);
        episodeTrigger.setBackgroundColor(Color.TRANSPARENT);
        episodeTrigger.setOnClickListener(v -> showEpisodes());
        buttons.addView(episodeTrigger, flexLp());
        speedTrigger = new FrameLayout(this);
        speedTrigger.setContentDescription("播放倍速");
        speedTrigger.setClickable(true);
        speedIcon = new ImageView(this);
        speedIcon.setScaleType(ImageView.ScaleType.FIT_CENTER);
        speedIcon.setImageResource(R.drawable.player_speed_1);
        /* 倍速状态图标（Gy 图标包 0.5/1/1.5/2 四档）是横排文字图，
           384x144 宽画布、字高与整行图标同级；图标盒按画布比例加宽，
           否则方盒里字会被压得比邻居小一截。七档同字体同字高同笔画。 */
        FrameLayout.LayoutParams speedIconParams = new FrameLayout.LayoutParams(
                dp(padMode ? 72 : 64), dp(padMode ? 27 : 24), Gravity.CENTER);
        speedTrigger.addView(speedIcon, speedIconParams);
        speedValue = label("1×", 15, Color.WHITE);
        speedValue.setTypeface(null, Typeface.BOLD);
        speedValue.setGravity(Gravity.CENTER);
        speedValue.setIncludeFontPadding(false);
        FrameLayout.LayoutParams speedValueParams = new FrameLayout.LayoutParams(-2, -2, Gravity.CENTER);
        speedTrigger.addView(speedValue, speedValueParams);
        speedTrigger.setOnClickListener(v -> showSpeedPanel());
        buttons.addView(speedTrigger, flexLp());
        if (!tvMode) {
            danmakuButton = icon(danmakuOn ? R.drawable.player_danmaku_on : R.drawable.player_danmaku_off, "弹幕设置");
            danmakuButton.setColorFilter(null);
            danmakuButton.setBackgroundColor(Color.TRANSPARENT);
            danmakuButton.setOnClickListener(v -> { showDanmakuPanel(); revealControls(); });
            buttons.addView(danmakuButton, flexLp());
            commentButton = icon(R.drawable.player_comment, "本集评论");
            commentButton.setColorFilter(null);
            commentButton.setBackgroundColor(Color.TRANSPARENT);
            commentButton.setOnClickListener(v -> toggleComments());
            buttons.addView(commentButton, flexLp());
        }
        castButton = icon(R.drawable.player_cast, "投到电视");
        castButton.setColorFilter(null);
        castButton.setBackgroundColor(Color.TRANSPARENT);
        castButton.setOnClickListener(v -> { showCastDevices(); revealControls(); });
        buttons.addView(castButton, flexLp());
        if (!tvMode) {
            /* 画中画：Pad 半屏/全屏都保留（Gy 指定的三颗之一），手机同套图标加钮。
               manifest 的 supportsPictureInPicture 在 pad/mobile 源集声明，TV 不进 PiP。 */
            pipButton = icon(R.drawable.player_pip, "画中画");
            pipButton.setColorFilter(null);
            pipButton.setBackgroundColor(Color.TRANSPARENT);
            pipButton.setOnClickListener(v -> enterPip());
            buttons.addView(pipButton, flexLp());
        }
        fullscreenButton = icon(R.drawable.player_fullscreen, "全屏");
        fullscreenButton.setColorFilter(null);
        fullscreenButton.setBackgroundColor(Color.TRANSPARENT);
        fullscreenButton.setOnClickListener(v -> setFullscreenMode(!fullscreenMode));
        buttons.addView(fullscreenButton, flexLp());
        /* 一排要塞十个控件：图标位统一收到弹性槽里，内边距压到 2dp，
           让 24dp 的图标尽量占满槽位，窄屏也不会把右边两颗挤出屏幕。 */
        for (int i = 0; i < buttons.getChildCount(); i++) {
            View child = buttons.getChildAt(i);
            if (child instanceof ImageButton) child.setPadding(dp(2), dp(2), dp(2), dp(2));
        }
        /* 按钮少了底栏就跟着收短：固定槽位 + 整条居中收成胶囊，
           不再弹性均分摊满通栏超出画面（Pad 52dp、手机 37dp+倍速 64dp，
           手机 8 颗共约 330dp，竖屏窄机也放得下不超画面）。 */
        buttons.setGravity(Gravity.CENTER);
        buttons.setPadding(dp(8), 0, dp(8), 0);
        for (int i = 0; i < buttons.getChildCount(); i++) {
            View child = buttons.getChildAt(i);
            LinearLayout.LayoutParams params = (LinearLayout.LayoutParams) child.getLayoutParams();
            /* 倍速槽加宽装横排文字图，字高才能与整行一样大 */
            if (params.weight > 0) params.width = dp(child == speedTrigger
                    ? (padMode ? 72 : 64) : (padMode ? 52 : 37));
            params.weight = 0;
            params.leftMargin = 0;
            child.setLayoutParams(params);
            if (child instanceof ImageButton) {
                int pad = padMode ? 10 : 3;
                child.setPadding(dp(pad), dp(pad), dp(pad), dp(pad));
            }
        }
        controls.addView(buttons, new LinearLayout.LayoutParams(-2, dp(padMode ? 56 : 52)));
        /* 播放进度条放最底部（按钮行下面）：横竖屏同一条通栏进度，
           按钮行不再塞横屏小进度+音量滑杆，整条收短；调进度靠左右滑屏。 */
        controls.addView(timeline, new LinearLayout.LayoutParams(-1, dp(37)));
        root.addView(controls, new FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM));
        // 电视端整条控件栏都不要：遥控器上左右是拖进度、确定是暂停，没有用鼠标去点按钮的场景
        if (tvMode) controls.setVisibility(View.GONE);
        buildSeekPreview();
        miniProgress = new FrameLayout(this);
        miniProgress.setVisibility(View.GONE);
        miniProgressFill = new View(this);
        miniProgressFill.setBackgroundColor(YELLOW);
        miniProgress.addView(miniProgressFill, new FrameLayout.LayoutParams(0, -1, Gravity.LEFT));
        // 电视端这条黄条是常显的（也是唯一保留的进度反馈），做粗一点、通栏
        FrameLayout.LayoutParams miniParams = new FrameLayout.LayoutParams(-1, dp(tvMode ? 5 : 3), Gravity.BOTTOM);
        miniParams.leftMargin = dp(tvMode ? 28 : 5);
        /* 电视端时间文本在进度条右边，进度条给它让位 */
        miniParams.rightMargin = dp(tvMode ? 150 : 5);
        miniParams.bottomMargin = collapsedProgressBottomMargin(0);
        root.addView(miniProgress, miniParams);
        buildCommentHost();
        root.setOnApplyWindowInsetsListener((viewRoot, insets) -> {
            int topInset = Build.VERSION.SDK_INT >= 30
                    ? insets.getInsets(WindowInsets.Type.statusBars()).top : insets.getSystemWindowInsetTop();
            int bottomInset = Build.VERSION.SDK_INT >= 30
                    ? insets.getInsets(WindowInsets.Type.navigationBars()).bottom : insets.getSystemWindowInsetBottom();
            navigationInsetBottom = bottomInset;
            if (padMode) {
                fusionTopInset = topInset;
                fusionBottomInset = bottomInset;
                if (Build.VERSION.SDK_INT >= 30) {
                    android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars());
                    fusionLeftInset = bars.left;
                    fusionRightInset = bars.right;
                }
                /* 融合态舞台不在屏幕底边：控件/迷你进度不该再让导航栏的位 */
                if (!fullscreenMode && !fusionFallback) bottomInset = 0;
                fusionOuter.post(this::applyFusionLayout);
            }
            titleTopInset = topInset;
            layoutTitleBar();
            layoutControls();
            FrameLayout.LayoutParams progressLayout = (FrameLayout.LayoutParams) miniProgress.getLayoutParams();
            int progressMargin = collapsedProgressBottomMargin(bottomInset);
            if (progressLayout.bottomMargin != progressMargin) {
                progressLayout.bottomMargin = progressMargin;
                miniProgress.setLayoutParams(progressLayout);
            }
            return insets;
        });
        root.requestApplyInsets();
        if (!tvMode) {
            root.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, orr, ob) -> {
                if (r - l != orr - ol || b - t != ob - ot) { layoutTitleBar(); layoutControls(); applyCropLayout(); }
            });
        }
        updateSystemBars();
        updateBackdropVisibility();
        updateControlLayout();
        layoutTitleBar();
        if (tvMode) {
            /* 起播先露 4 秒标题，之后自动收掉；想再看按一下确定键。
               底部那条常显的黄进度条不再画：整块压在画面上太破坏沉浸感，
               拖进度时靠标题条 + 左右键松开后的时间气泡做反馈。 */
            tvInfoShown = true;
            updateTitleVisibility();
            handler.postDelayed(hideTvInfo, 4000);
            buildTvBar();
        }
    }

    private static String speedLabel(float speed) {
        return (speed == (int) speed ? String.valueOf((int) speed) : String.valueOf(speed)) + "×";
    }

    /** 倍速状态图标资源；包内没有的档位返回 0，走文字兜底。 */
    private static int speedIconResource(float speed) {
        if (Math.abs(speed - 0.5f) < .01f) return R.drawable.player_speed_0_5;
        if (Math.abs(speed - 0.75f) < .01f) return R.drawable.player_speed_0_75;
        if (Math.abs(speed - 1f) < .01f) return R.drawable.player_speed_1;
        if (Math.abs(speed - 1.25f) < .01f) return R.drawable.player_speed_1_25;
        if (Math.abs(speed - 1.5f) < .01f) return R.drawable.player_speed_1_5;
        if (Math.abs(speed - 2f) < .01f) return R.drawable.player_speed_2;
        if (Math.abs(speed - 3f) < .01f) return R.drawable.player_speed_3;
        return 0;
    }

    private void applyPlaybackSpeed(float speed) {
        if (player != null) player.setPlaybackSpeed(speed);
        if (speedIcon != null) {
            int res = speedIconResource(speedLocked ? 2f : speed);
            speedIcon.setVisibility(res != 0 ? View.VISIBLE : View.GONE);
            if (res != 0) speedIcon.setImageResource(res);
            if (speedValue != null) {
                speedValue.setVisibility(res != 0 && !speedLocked ? View.GONE : View.VISIBLE);
                speedValue.setText(speedLocked ? "锁" : speedLabel(speed));
                speedValue.setTextSize(speedLocked ? 10 : 18);
            }
        }
        if (tvBar != null) paintTvBar();
    }

    private void closeSpeedPanel() {
        if (speedPanel == null) return;
        root.removeView(speedPanel);
        root.removeView(speedScrim);
        speedPanel = null;
        speedScrim = null;
        revealControls();
    }

    private void showSpeedPanel() {
        if (speedPanel != null) { closeSpeedPanel(); return; }
        revealControls();
        handler.removeCallbacks(hideControls);
        speedScrim = new View(this);
        speedScrim.setOnClickListener(v -> closeSpeedPanel());
        root.addView(speedScrim, new FrameLayout.LayoutParams(-1, -1));
        speedPanel = new LinearLayout(this);
        speedPanel.setOrientation(LinearLayout.VERTICAL);
        speedPanel.setPadding(dp(10), dp(9), dp(10), dp(10));
        GradientDrawable background = background(0xF326292A, 13);
        background.setStroke(dp(1), 0xFF796D53);
        speedPanel.setBackground(background);
        speedPanel.setElevation(dp(18));
        TextView heading = label("播放速度", 13, Color.WHITE);
        heading.setGravity(Gravity.CENTER);
        speedPanel.addView(heading, new LinearLayout.LayoutParams(-1, dp(28)));
        GridLayout grid = new GridLayout(this);
        grid.setColumnCount(3);
        for (float speed : SPEEDS) {
            TextView option = label(speedLabel(speed), 13, speed == manualSpeed ? Color.BLACK : Color.WHITE);
            option.setGravity(Gravity.CENTER);
            option.setBackground(background(speed == manualSpeed ? YELLOW : 0xFF3B4042, 8));
            GridLayout.LayoutParams params = new GridLayout.LayoutParams();
            params.width = dp(67);
            params.height = dp(39);
            params.setMargins(dp(2), dp(2), dp(2), dp(2));
            grid.addView(option, params);
            option.setOnClickListener(v -> {
                manualSpeed = speed;
                if (danmakuPrefs != null) danmakuPrefs.edit().putFloat("speed", speed).apply();
                speedLocked = false;
                speedHoldActive = false;
                applyPlaybackSpeed(speed);
                closeSpeedPanel();
            });
        }
        speedPanel.addView(grid);
        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
        params.bottomMargin = navigationInsetBottom + dp(90);
        root.addView(speedPanel, params);
    }

    /* ================= 弹幕与分集评论 =================
     *
     * 两块都走匿名只读接口：弹幕按 30 秒一段向后取（comment_type=20，每条带 offset_time 毫秒），
     * 评论按服务端 cursor 翻页（comment_source=4/18）。只有红果源有，私密模式返回空结构。
     */

    private void loadDanmakuSettings() {
        if (danmakuPrefs == null) danmakuPrefs = getSharedPreferences("player-danmaku", MODE_PRIVATE);
        danmakuOn = danmakuPrefs.getBoolean("on", true);
        manualSpeed = danmakuPrefs.getFloat("speed", 1f); // 倍速跟设备走不跟账号，换剧换集保持
        danmakuSize = danmakuPrefs.getInt("size", 22);
        danmakuLanes = danmakuPrefs.getInt("lanes", 6);
        danmakuArea = danmakuPrefs.getString("area", "top");
        danmakuAlpha = danmakuPrefs.getInt("alpha", 85);
        danmakuMerge = danmakuPrefs.getBoolean("merge", true);
        applyDanmakuSettings();
    }

    private void saveDanmakuSettings() {
        if (danmakuPrefs == null) danmakuPrefs = getSharedPreferences("player-danmaku", MODE_PRIVATE);
        danmakuPrefs.edit().putBoolean("on", danmakuOn).putInt("size", danmakuSize)
                .putInt("lanes", danmakuLanes).putString("area", danmakuArea)
                .putInt("alpha", danmakuAlpha).putBoolean("merge", danmakuMerge).apply();
    }

    private void applyDanmakuSettings() {
        if (danmakuView == null) return;
        /* 电视在客厅看，同一档字号要再放大一截，否则三米外就是一排糊字 */
        danmakuView.setFontSize(tvMode ? Math.round(danmakuSize * 1.45f) : danmakuSize);
        danmakuView.setLanes(danmakuLanes);
        danmakuView.setArea(danmakuArea);
        danmakuView.setAlphaPercent(danmakuAlpha);
        danmakuView.setMerge(danmakuMerge);
        danmakuView.setDanmakuEnabled(danmakuOn);
        updateDanmakuButton();
        if (tvBar != null) paintTvBar();
        if (padMode) pushFusionPlayback();
    }


    /* 控件图标统一来自 Gy 图标包：24视口/192画布、内容最大边75%、纯白居中；
       弹幕开=「弹」字图、关=关闭弹幕矢量，倍速 0.5/1/1.5/2 四档状态图，
       手机/Pad/TV 共用同一批 drawable 资源。 */
    private void updateDanmakuButton() {
        if (danmakuButton == null) return;
        danmakuButton.setColorFilter(null);
        danmakuButton.setImageResource(danmakuOn ? R.drawable.player_danmaku_on : R.drawable.player_danmaku_off);
        danmakuButton.setContentDescription(danmakuOn ? "弹幕设置（已开启）" : "弹幕设置（已关闭）");
    }

    /** 当前这一集的剧集 id：评论和弹幕的 group_id 都靠它。 */
    private String currentEpisodeId() {
        JSONArray rows = episodes;
        if ((rows == null || rows.length() == 0) && currentItem != null) rows = currentItem.optJSONArray("episodes");
        for (int i = 0; rows != null && i < rows.length(); i++) {
            JSONObject row = rows.optJSONObject(i);
            if (row == null || row.optInt("number", -1) != currentEpisode) continue;
            String id = row.optString("videoId", "");
            if (id.isEmpty()) id = row.optString("itemId", "");
            if (id.isEmpty()) id = row.optString("id", "");
            return id;
        }
        return "";
    }

    /** 换集：清画布、作废在途请求、从 0 重新取。 */
    private void resetDanmaku() {
        danmakuToken += 1;
        danmakuCursor = 0;
        danmakuBusy = false;
        danmakuExhausted = false;
        danmakuHinted = false;
        if (danmakuView != null) {
            danmakuView.clear();
            danmakuView.setPosition(0);
        }
        if (commentPanel != null) closeComments();
        /* 第一段固定按 3 分钟估：这时候新一集的时长还没探到，用 player.getDuration() 会拿到上一集的 */
        if (danmakuOn) fetchDanmaku(0, 180_000L);
    }

    /**
     * 播放位置逼近「已取到的末尾」时补下一段。
     * 一段 30 秒，提前 12 秒取，正常播放看不到断档。
     */
    private void maybeFetchDanmaku(long position) {
        if (!danmakuOn || danmakuBusy || danmakuExhausted || destroyed) return;
        if (danmakuView == null || currentItem == null) return;
        long duration = player == null ? 0 : player.getDuration();
        /* 时长还没探到（刚切集）时按 3 分钟估一段，别拿上一集的时长把整集判成「到头了」 */
        if (duration > 0 && danmakuCursor >= duration - 1_500L) { danmakuExhausted = true; return; }
        if (duration <= 0) duration = Math.max(180_000L, position + 180_000L);
        if (danmakuCursor > 0 && position + 12_000L < danmakuCursor) return;
        fetchDanmaku(danmakuCursor, duration);
    }

    private void fetchDanmaku(long start, long duration) {
        final String episodeId = currentEpisodeId();
        if (episodeId.isEmpty()) { danmakuExhausted = true; return; }
        final String seriesId = currentId;
        final int token = danmakuToken;
        danmakuBusy = true;
        danmakuWorker.execute(() -> {
            JSONObject data = null;
            String failure = null;
            try {
                data = repository.danmaku(seriesId, episodeId, start, duration);
            } catch (Exception error) {
                failure = error.getMessage();
            }
            final JSONObject result = data;
            final String error = failure;
            runOnUiThread(() -> {
                if (destroyed || isFinishing() || token != danmakuToken) return;
                danmakuBusy = false;
                if (result == null) {
                    danmakuExhausted = true;
                    Log.w("HongGuo", "弹幕未取到：" + error);
                    return;
                }
                JSONArray rows = result.optJSONArray("items");
                java.util.List<DanmakuView.Item> batch = new java.util.ArrayList<>();
                for (int i = 0; rows != null && i < rows.length(); i++) {
                    JSONObject row = rows.optJSONObject(i);
                    if (row == null) continue;
                    String text = row.optString("text", "");
                    if (text.isEmpty()) continue;
                    batch.add(new DanmakuView.Item(text, row.optLong("timeMS", 0)));
                }
                long next = result.optLong("nextMS", start);
                if (next <= start) {
                    /* 服务端不再往后给，就是这一集到底了 */
                    danmakuExhausted = true;
                    next = start;
                }
                danmakuCursor = next;
                if (danmakuView != null) danmakuView.appendItems(batch);
                if (start == 0 && batch.isEmpty() && !danmakuHinted) {
                    danmakuHinted = true;
                    Log.d("HongGuo", "第 " + currentEpisode + " 集没有时间轴弹幕");
                }
            });
        });
    }

    /* 弹幕面板有两套尺寸：手机是贴底的小条，电视是三米外能看清的居中大板。
       电视那套每个选项都是真的可聚焦控件，遥控器左右走、确认键切换。 */
    private LinearLayout danmakuRow(String name) {
        LinearLayout row = new LinearLayout(this);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(0, dp(tvMode ? 9 : 3), 0, dp(tvMode ? 9 : 3));
        TextView heading = label(name, tvMode ? 18 : 11, 0xFFB9BCC4);
        row.addView(heading, new LinearLayout.LayoutParams(dp(tvMode ? 104 : 44), dp(tvMode ? 58 : 32)));
        return row;
    }

    private void danmakuChip(LinearLayout row, String text, boolean active, Runnable action) {
        TextView chip = label(text, tvMode ? 18 : 12, active ? Color.BLACK : Color.WHITE);
        chip.setGravity(Gravity.CENTER);
        chip.setPadding(dp(tvMode ? 24 : 10), 0, dp(tvMode ? 24 : 10), 0);
        chip.setBackground(background(active ? YELLOW : 0xFF3B4042, tvMode ? 12 : 8));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-2, dp(tvMode ? 58 : 30));
        params.rightMargin = dp(tvMode ? 10 : 6);
        row.addView(chip, params);
        chip.setClickable(true);
        /* 重建面板后靠这个 tag 把焦点放回原处 */
        chip.setTag("dchip:" + (++danmakuChipSeq));
        if (tvMode) {
            /* 遥控器只能落到 focusable 的视图上。选中项描金边 + 轻微放大，
               和播放控件条的焦点反馈保持一致。 */
            chip.setFocusable(true);
            chip.setFocusableInTouchMode(false);
            chip.setOnFocusChangeListener((view, hasFocus) -> {
                view.setBackground(background(hasFocus ? (active ? 0xFFFFE49A : 0xFF5A616B)
                        : (active ? YELLOW : 0xFF3B4042), 12));
                view.setScaleX(hasFocus ? 1.06f : 1f);
                view.setScaleY(hasFocus ? 1.06f : 1f);
            });
        }
        chip.setOnClickListener(v -> {
            action.run();
            saveDanmakuSettings();
            applyDanmakuSettings();
            renderDanmakuPanel();
        });
    }

    private void closeDanmakuPanel() {
        if (danmakuPanel != null) root.removeView(danmakuPanel);
        if (danmakuScrim != null) root.removeView(danmakuScrim);
        danmakuPanel = null;
        danmakuScrim = null;
    }

    private void showDanmakuPanel() {
        if (danmakuPanel != null) { closeDanmakuPanel(); return; }
        renderDanmakuPanel();
    }

    private void renderDanmakuPanel() {
        /** 选中项会重建整个面板，先把焦点记下来，重建后放回同一个选项上。 */
        String keepTag = null;
        if (danmakuPanel != null) {
            View focused = danmakuPanel.findFocus();
            if (focused != null && focused.getTag() instanceof String) keepTag = (String) focused.getTag();
            root.removeView(danmakuPanel);
            danmakuPanel = null;
        } else {
            danmakuScrim = new View(this);
            danmakuScrim.setOnClickListener(v -> { closeDanmakuPanel(); if (tvMode) showTvBar(); else revealControls(); });
            root.addView(danmakuScrim, new FrameLayout.LayoutParams(-1, -1));
        }
        danmakuChipSeq = 0;
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(dp(tvMode ? 30 : 12), dp(tvMode ? 26 : 10),
                dp(tvMode ? 30 : 12), dp(tvMode ? 22 : 10));
        GradientDrawable shell = background(0xF326292A, tvMode ? 20 : 13);
        shell.setStroke(dp(tvMode ? 2 : 1), 0xFF796D53);
        panel.setBackground(shell);
        panel.setElevation(dp(18));

        if (tvMode) {
            /* 电视上先给个标题，不然一屏色块看不出这是干什么的 */
            TextView heading = label("弹幕设置", 26, Color.WHITE);
            heading.setTypeface(null, Typeface.BOLD);
            LinearLayout.LayoutParams headingParams = new LinearLayout.LayoutParams(-1, -2);
            headingParams.bottomMargin = dp(10);
            panel.addView(heading, headingParams);
        }

        LinearLayout head = danmakuRow(tvMode ? "弹幕显示" : "弹幕");
        TextView badge = label(danmakuOn ? (tvMode ? "已开启" : "开") : (tvMode ? "已关闭" : "关"),
                tvMode ? 18 : 12, danmakuOn ? Color.BLACK : Color.WHITE);
        badge.setGravity(Gravity.CENTER);
        badge.setPadding(dp(tvMode ? 26 : 14), 0, dp(tvMode ? 26 : 14), 0);
        badge.setBackground(background(danmakuOn ? YELLOW : 0xFF3B4042, tvMode ? 12 : 8));
        badge.setClickable(true);
        badge.setTag("dchip:" + (++danmakuChipSeq));
        if (tvMode) {
            badge.setFocusable(true);
            badge.setFocusableInTouchMode(false);
            badge.setOnFocusChangeListener((view, hasFocus) -> {
                view.setBackground(background(hasFocus ? 0xFFFFE49A : (danmakuOn ? YELLOW : 0xFF3B4042),
                        tvMode ? 12 : 8));
                view.setScaleX(hasFocus ? 1.06f : 1f);
                view.setScaleY(hasFocus ? 1.06f : 1f);
            });
        }
        badge.setOnClickListener(v -> {
            danmakuOn = !danmakuOn;
            saveDanmakuSettings();
            applyDanmakuSettings();
            if (danmakuOn) maybeFetchDanmaku(player == null ? 0 : player.getCurrentPosition());
            renderDanmakuPanel();
        });
        head.addView(badge, new LinearLayout.LayoutParams(-2, dp(tvMode ? 58 : 30)));
        panel.addView(head, new LinearLayout.LayoutParams(-1, -2));

        LinearLayout sizeRow = danmakuRow("字号");
        int[] sizes = {16, 22, 28, 34};
        String[] sizeLabels = {"小", "标准", "大", "特大"};
        for (int i = 0; i < sizes.length; i++) {
            final int value = sizes[i];
            danmakuChip(sizeRow, sizeLabels[i], danmakuSize == value, () -> danmakuSize = value);
        }
        panel.addView(sizeRow, new LinearLayout.LayoutParams(-1, -2));

        LinearLayout laneRow = danmakuRow("密度");
        int[] lanes = {3, 6, 9};
        String[] laneLabels = {"稀", "标准", "密"};
        for (int i = 0; i < lanes.length; i++) {
            final int value = lanes[i];
            danmakuChip(laneRow, laneLabels[i], danmakuLanes == value, () -> danmakuLanes = value);
        }
        panel.addView(laneRow, new LinearLayout.LayoutParams(-1, -2));

        LinearLayout areaRow = danmakuRow("区域");
        String[][] areas = {{"top", "顶部"}, {"middle", "中部"}, {"bottom", "底部"}, {"full", "全屏"}};
        for (String[] option : areas) {
            danmakuChip(areaRow, option[1], danmakuArea.equals(option[0]), () -> danmakuArea = option[0]);
        }
        panel.addView(areaRow, new LinearLayout.LayoutParams(-1, -2));

        LinearLayout alphaRow = danmakuRow("透明");
        int[] alphas = {40, 70, 85, 100};
        for (int i = 0; i < alphas.length; i++) {
            final int value = alphas[i];
            danmakuChip(alphaRow, value + "%", danmakuAlpha == value, () -> danmakuAlpha = value);
        }
        panel.addView(alphaRow, new LinearLayout.LayoutParams(-1, -2));

        LinearLayout mergeRow = danmakuRow("合并");
        danmakuChip(mergeRow, "相同合并", danmakuMerge, () -> danmakuMerge = true);
        danmakuChip(mergeRow, "不合并", !danmakuMerge, () -> danmakuMerge = false);
        panel.addView(mergeRow, new LinearLayout.LayoutParams(-1, -2));

        if (tvMode) {
            TextView hint = label("方向键选择 · 确认键切换 · 返回键收起", 14, 0xFF8D9099);
            hint.setPadding(0, dp(12), 0, 0);
            panel.addView(hint, new LinearLayout.LayoutParams(-1, -2));
        }

        danmakuPanel = panel;
        FrameLayout.LayoutParams params;
        if (tvMode) {
            params = new FrameLayout.LayoutParams(dp(760), -2, Gravity.CENTER);
        } else {
            params = new FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
            params.bottomMargin = navigationInsetBottom + dp(96);
        }
        root.addView(panel, params);

        if (tvMode) {
            final String restore = keepTag;
            panel.post(() -> {
                View target = restore == null ? null : panel.findViewWithTag(restore);
                if (target == null) target = panel.findViewWithTag("dchip:1");
                if (target != null) target.requestFocus();
            });
        }
    }

    private void buildCommentHost() {
        commentHost = new FrameLayout(this);
        commentHost.setVisibility(View.GONE);
        /* 评论是「压在画面最上层」的浮层：播放/暂停那颗圆钮带 elevation，
           光靠添加顺序会被它盖住，所以浮层自己要把层级抬到控件条之上。 */
        commentHost.setElevation(dp(40));
        View scrim = new View(this);
        /* 电视上的评论是右侧一条，不要把整幅画面压暗：只留一层很轻的暗底 */
        scrim.setBackgroundColor(tvMode || padMode ? 0x40000000 : 0x66000000);
        scrim.setOnClickListener(v -> { closeComments(); if (tvMode) showTvBar(); });
        commentHost.addView(scrim, new FrameLayout.LayoutParams(-1, -1));
        /* Pad 融合页评论是右侧抽屉（桌面 420px）：挂 outer 才能压住右栏，
           挂舞台里就只能盖视频。全屏时 outer 里 stage 在下、抽屉在上，同样成立。 */
        if (padMode && fusionOuter != null) fusionOuter.addView(commentHost, new FrameLayout.LayoutParams(-1, -1));
        else root.addView(commentHost, new FrameLayout.LayoutParams(-1, -1));
    }

    private void toggleComments() {
        if (commentPanel != null) closeComments();
        else openComments();
        revealControls();
    }

    private void openComments() {
        if (commentHost == null || commentPanel != null) return;
        String episodeId = currentEpisodeId();
        if (episodeId.isEmpty()) { toast("这一集没有评论"); return; }
        handler.removeCallbacks(hideControls);
        CommentPanel panel = new CommentPanel(this, repository, currentId, episodeId, currentEpisode, tvMode);
        int screen = getResources().getDisplayMetrics().widthPixels;
        if (padMode && fusionOuter != null && fusionOuter.getWidth() > 0) screen = fusionOuter.getWidth();
        if (padMode) {
            int width = Math.min(dp(420), Math.round(screen * 0.45f));
            FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(width, -1, Gravity.RIGHT);
            commentHost.addView(panel, params);
            commentHost.setVisibility(View.VISIBLE);
            commentHost.setClickable(true);
            commentPanel = panel;
            panel.setTranslationX(width);
            panel.animate().translationX(0).setDuration(200).start();
            return;
        }
        if (tvMode) {
            /* 电视上评论收到右侧：竖着的长条，只占画面右边一条，中间继续看剧。
               原来是居中 960dp 的大板，把画面挡掉一大半。 */
            int width = Math.min(dp(430), Math.round(screen * 0.34f));
            FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(width, -1, Gravity.RIGHT);
            params.topMargin = dp(26);
            params.bottomMargin = dp(26);
            params.rightMargin = dp(28);
            commentHost.addView(panel, params);
            commentHost.setVisibility(View.VISIBLE);
            commentHost.setClickable(true);
            commentPanel = panel;
            panel.setAlpha(0f);
            panel.setTranslationX(dp(24));
            panel.animate().alpha(1f).translationX(0).setDuration(180).start();
            panel.post(panel::focusDefault);
            return;
        }
        int width = Math.min(dp(340), Math.round(screen * 0.86f));
        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(width, -1, Gravity.RIGHT);
        params.topMargin = dp(72);
        params.bottomMargin = dp(84) + navigationInsetBottom;
        commentHost.addView(panel, params);
        commentHost.setVisibility(View.VISIBLE);
        commentHost.setClickable(true);
        commentPanel = panel;
        panel.setTranslationX(width);
        panel.animate().translationX(0).setDuration(200).start();
    }

    private void closeComments() {
        CommentPanel panel = commentPanel;
        commentPanel = null;
        if (panel == null) {
            if (commentHost != null) commentHost.setVisibility(View.GONE);
            return;
        }
        Runnable teardown = () -> {
            panel.destroy();
            if (commentHost != null) commentHost.removeView(panel);
            if (commentPanel == null && commentHost != null) commentHost.setVisibility(View.GONE);
        };
        if (tvMode) {
            /* 居中面板横向滑出会甩到屏幕外，电视上直接淡出 */
            panel.animate().alpha(0f).setDuration(140).withEndAction(teardown).start();
            return;
        }
        int width = Math.max(dp(200), panel.getWidth());
        panel.animate().translationX(width).setDuration(160).withEndAction(teardown).start();
    }

    private void buildSeekPreview() {
        previewBubble = new LinearLayout(this);
        previewBubble.setOrientation(LinearLayout.VERTICAL);
        previewBubble.setPadding(dp(5), dp(5), dp(5), dp(3));
        GradientDrawable bubble = background(0xF2222528, 11);
        bubble.setStroke(dp(1), 0xFF8D7A4E);
        previewBubble.setBackground(bubble);
        previewBubble.setElevation(dp(16));
        FrameLayout frame = new FrameLayout(this);
        frame.setBackgroundColor(0xFF151719);
        previewView = new PlayerView(this);
        previewView.setUseController(false);
        previewView.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FIT);
        frame.addView(previewView, new FrameLayout.LayoutParams(-1, -1));
        previewHint = label("暂无法预览", 11, 0xFFD4D0C6);
        previewHint.setGravity(Gravity.CENTER);
        previewHint.setVisibility(View.GONE);
        frame.addView(previewHint, new FrameLayout.LayoutParams(-1, -1));
        previewLoading = new ProgressBar(this);
        previewLoading.setIndeterminateTintList(android.content.res.ColorStateList.valueOf(YELLOW));
        frame.addView(previewLoading, new FrameLayout.LayoutParams(dp(18), dp(18), Gravity.CENTER));
        previewBubble.addView(frame, new LinearLayout.LayoutParams(-1, 0, 1));
        previewTime = label("0:00", 12, Color.WHITE);
        previewTime.setGravity(Gravity.CENTER);
        previewBubble.addView(previewTime, new LinearLayout.LayoutParams(-1, dp(22)));
        previewBubble.setVisibility(View.GONE);
        root.addView(previewBubble, new FrameLayout.LayoutParams(dp(136), dp(105), Gravity.TOP | Gravity.LEFT));
    }

    private void startSeekPreview(SeekBar bar) {
        seeking = true;
        cancelPrefetch();
        revealControls();
        handler.removeCallbacks(hideControls);
        previewHint.setVisibility(View.GONE);
        previewLoading.setVisibility(View.VISIBLE);
        updateSeekPreview(bar, bar.getProgress());
    }

    private void updateSeekPreview(SeekBar bar, int progress) {
        if (player == null || player.getDuration() <= 0) return;
        previewTarget = player.getDuration() * progress / 1000;
        /* Pad 没有进度条和时间文字，气泡就是唯一的进度提示：目标 / 总长一起给 */
        previewTime.setText(padMode
                ? clock(previewTarget) + " / " + clock(player.getDuration())
                : clock(previewTarget));
        int landscape = getResources().getConfiguration().orientation == Configuration.ORIENTATION_LANDSCAPE ? 1 : 0;
        int width = dp(landscape == 1 ? 160 : 136);
        int height = dp(landscape == 1 ? 112 : 105);
        FrameLayout.LayoutParams params = (FrameLayout.LayoutParams) previewBubble.getLayoutParams();
        params.width = width;
        params.height = height;
        if (padMode) {
            /* Pad 进度条已去掉，气泡不能再锚 SeekBar（GONE 的条坐标是 0）。
               按目标进度在舞台宽度上的比例横向跟随，纵向固定在控件胶囊上方。 */
            int thumbX = root.getWidth() * progress / 1000;
            params.leftMargin = Math.max(dp(8), Math.min(root.getWidth() - width - dp(8), thumbX - width / 2));
            params.topMargin = Math.max(dp(72), root.getHeight() - height - dp(104));
        } else {
            int[] barLocation = new int[2];
            int[] rootLocation = new int[2];
            bar.getLocationOnScreen(barLocation);
            root.getLocationOnScreen(rootLocation);
            int usable = Math.max(1, bar.getWidth() - bar.getPaddingLeft() - bar.getPaddingRight());
            int thumbX = barLocation[0] - rootLocation[0] + bar.getPaddingLeft() + usable * progress / 1000;
            params.leftMargin = Math.max(dp(8), Math.min(root.getWidth() - width - dp(8), thumbX - width / 2));
            params.topMargin = Math.max(dp(72), barLocation[1] - rootLocation[1] - height - dp(12));
        }
        previewBubble.setLayoutParams(params);
        previewBubble.setVisibility(View.VISIBLE);
        if (currentSource == null || previewSeekScheduled) return;
        long elapsed = SystemClock.uptimeMillis() - lastPreviewRequest;
        long delay = lastPreviewRequest == 0 ? 120 : Math.max(0, 350 - elapsed);
        previewSeekScheduled = true;
        handler.postDelayed(previewSeek, delay);
    }

    private void ensurePreviewPlayer() {
        if (previewPlayer != null) return;
        cancelPrefetch();
        previewPlayer = new ExoPlayer.Builder(this)
                .setRenderersFactory(PlaybackDecoders.factory(this))
                .setLoadControl(new EpisodeLoadControl(true))
                .setMediaSourceFactory(VideoPlaybackCache.sources(this)).build();
        previewPlayer.setTrackSelectionParameters(previewPlayer.getTrackSelectionParameters().buildUpon()
                .setTrackTypeDisabled(C.TRACK_TYPE_AUDIO, true).build());
        previewPlayer.setSeekParameters(SeekParameters.CLOSEST_SYNC);
        previewPlayer.setVolume(0f);
        previewView.setPlayer(previewPlayer);
        previewPlayer.addListener(new Player.Listener() {
            @Override public void onRenderedFirstFrame() {
                previewLoading.setVisibility(View.GONE);
                previewHint.setVisibility(View.GONE);
            }
            @Override public void onPlayerError(PlaybackException error) {
                previewLoading.setVisibility(View.GONE);
                previewHint.setText("暂无法预览");
                previewHint.setVisibility(View.VISIBLE);
                Log.w("HuangGuo", "Seek preview unavailable", error);
            }
        });
        previewPlayer.setMediaItem(new MediaItem.Builder().setUri(currentSource)
                .setMimeType(currentMime).build());
        previewPlayer.pause();
        previewPlayer.seekTo(previewBucket);
        previewPlayer.prepare();
    }

    private void finishSeekPreview(SeekBar bar) {
        stopSeekPreview();
        if (player != null && player.getDuration() > 0) player.seekTo(player.getDuration() * bar.getProgress() / 1000);
        saveProgress(false);
        revealControls();
    }

    private void stopSeekPreview() {
        seeking = false;
        handler.removeCallbacks(previewSeek);
        previewSeekScheduled = false;
        previewBubble.setVisibility(View.GONE);
        previewView.setPlayer(null);
        if (previewPlayer != null) { previewPlayer.release(); previewPlayer = null; }
        previewBucket = -1;
        lastPreviewRequest = 0;
    }

    private static String clock(long millis) {
        long seconds = Math.max(0, millis / 1000);
        return seconds / 60 + ":" + String.format(java.util.Locale.ROOT, "%02d", seconds % 60);
    }

    private static boolean hasTimeout(Throwable error) {
        for (Throwable cause = error; cause != null; cause = cause.getCause()) {
            if (cause instanceof java.net.SocketTimeoutException) return true;
        }
        return false;
    }

    private boolean isAiQueue() { return "ai-huanlian".equals(group) || "ai-mogai".equals(group); }
    /* 缓存键带画质（仅红果）：切档后旧档的 episodeCache/standby 预载/寄存播放器
       全部对不上新键，切回已播集按当前画质重新取流；私密源不受画质限制，键不变。 */
    private String cacheKey(String id, int episode) {
        String key = id + ":" + episode;
        if (!ContentMode.PRIVATE.equals(ContentMode.get(this).active()))
            key += ":q" + PlaybackRoute.quality(this);
        return key;
    }

    private Selection adjacent(int direction) {
        if (isAiQueue()) {
            int index = queueIndex + direction;
            JSONObject item = queue.optJSONObject(index);
            return item == null ? null : new Selection(item, index, 1);
        }
        int currentIndex = -1;
        for (int i = 0; i < episodes.length(); i++) {
            if (episodes.optJSONObject(i).optInt("number") == currentEpisode) { currentIndex = i; break; }
        }
        if (currentIndex < 0) return null;
        JSONObject next = episodes.optJSONObject(currentIndex + direction);
        return next == null ? null : new Selection(currentItem, queueIndex, next.optInt("number"));
    }

    private void loadPoster(JSONObject item, ImageView target) {
        String url = item.optString("cover");
        if (url.isEmpty()) return;
        target.setTag(url);
        Bitmap cached;
        synchronized (posterCache) { cached = posterCache.get(url); }
        if (cached != null) {
            if (target == poster) setBackdrop(cached);
            if (target == poster && posterPlaceholder && !activeFirstFrame) {
                /* 切集占位帧还在显示：封面只更新模糊背景，不顶掉首帧图 */
                skeleton.setVisibility(View.GONE);
                loading.setVisibility(View.GONE);
                return;
            }
            target.setImageBitmap(cached);
            if (target == poster && !activeFirstFrame && !phoneFullscreen()) { target.setVisibility(View.VISIBLE); skeleton.setVisibility(View.GONE); loading.setVisibility(View.GONE); }
            return;
        }
        worker.execute(() -> {
            try {
                String data = repository.coverData(url);
                byte[] bytes = Base64.decode(data.substring(data.indexOf(',') + 1), Base64.DEFAULT);
                Bitmap bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
                if (bitmap == null) return;
                synchronized (posterCache) { posterCache.put(url, bitmap); }
                runOnUiThread(() -> {
                    if (!destroyed && !isFinishing() && url.equals(target.getTag())) {
                        if (target == poster) setBackdrop(bitmap);
                        if (target == poster && posterPlaceholder && !activeFirstFrame) {
                            skeleton.setVisibility(View.GONE);
                            loading.setVisibility(View.GONE);
                            return;
                        }
                        target.setImageBitmap(bitmap);
                        if (target == poster && !activeFirstFrame && !phoneFullscreen()) { target.setVisibility(View.VISIBLE); skeleton.setVisibility(View.GONE); loading.setVisibility(View.GONE); }
                    }
                });
            } catch (Exception ignored) { }
        });
    }

    private boolean isHongguoFinalEpisode() {
        return !ContentMode.PRIVATE.equals(store.source) && !isAiQueue() && episodes.length()>0
                && episodes.optJSONObject(episodes.length()-1)!=null
                && currentEpisode==episodes.optJSONObject(episodes.length()-1).optInt("number");
    }
    private void prepareSequels() {
        if (sequelTask!=null) sequelTask.cancel(true);
        sequelCandidates=new JSONArray();
        if (!isHongguoFinalEpisode()) return;
        String id=currentItem.optString("id");
        JSONArray cached=sequelCache.get(id);
        if(cached!=null) { sequelCandidates=cached; return; }
        JSONObject item=currentItem;
        sequelTask=worker.submit(() -> {
            JSONArray rows;
            try { rows=repository.sequelCandidates(item); } catch(Exception ignored) { rows=new JSONArray(); }
            if(Thread.currentThread().isInterrupted()) return;
            JSONArray ready=rows;
            runOnUiThread(() -> {
                if(destroyed || isFinishing() || !id.equals(currentItem.optString("id")) || !isHongguoFinalEpisode()) return;
                sequelCache.put(id,ready);
                sequelCandidates=ready;
                if(seasonEnded) showSequelEnd(false);
            });
        });
    }
    private void hideSequelEnd() {
        if(sequelOverlay!=null) { root.removeView(sequelOverlay); sequelOverlay=null; }
    }
    private int sequelEpisode(JSONObject item, JSONArray list) {
        JSONObject progress=store.latestProgress(item.optString("id"));
        int number=progress==null?1:progress.optInt("episode",1);
        if(progress!=null && progress.optBoolean("completed") && number<list.length()) number++;
        for(int i=0;i<list.length();i++) if(list.optJSONObject(i).optInt("number")==number) return number;
        return list.length()>0?list.optJSONObject(0).optInt("number",1):1;
    }
    /** 续作卡上按确定：直接播续作第一部（有历史进度就接着看）。 */
    private void playFirstSequel() {
        if (sequelCandidates == null || sequelCandidates.length() == 0) return;
        JSONObject item = sequelCandidates.optJSONObject(0);
        if (item == null) return;
        hideSequelEnd();
        openSequel(item);
    }

    private void openSequel(JSONObject item) {
        if(openingSequel) return;
        openingSequel=true;
        String previousId=currentItem.optString("id");
        worker.submit(() -> {
            try {
                JSONObject detail=repository.detail(item.optString("id"));
                JSONArray list=detail.getJSONArray("episodes");
                if(list.length()==0) throw new IllegalStateException("没有分集");
                runOnUiThread(() -> {
                    if(destroyed || isFinishing() || !seasonEnded || !previousId.equals(currentItem.optString("id"))) return;
                    saveProgress(true);
                    currentSource=null;
                    episodes=list;
                    switchTo(new Selection(item,0,sequelEpisode(item,list)));
                });
            } catch(Exception ignored) {
                runOnUiThread(() -> {
                    if(destroyed || !previousId.equals(currentItem.optString("id"))) return;
                    openingSequel=false;
                    if(seasonEnded) showSequelEnd(false);
                    toast("续作加载失败，请再试一次");
                });
            }
        });
    }
    private void addSequelCard(LinearLayout parent, JSONObject item) {
        LinearLayout card=new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(16),dp(16),dp(16),dp(16));
        card.setBackground(background(0xF0252527,16));
        LinearLayout row=new LinearLayout(this);
        ImageView cover=new ImageView(this);
        cover.setScaleType(ImageView.ScaleType.CENTER_CROP);
        cover.setBackground(background(0xFF383638,8));
        cover.setClipToOutline(true);
        row.addView(cover,new LinearLayout.LayoutParams(dp(78),dp(106)));
        loadPoster(item,cover);
        LinearLayout info=new LinearLayout(this);
        info.setOrientation(LinearLayout.VERTICAL);
        info.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams infoParams=new LinearLayout.LayoutParams(0,-1,1);
        infoParams.leftMargin=dp(14);
        row.addView(info,infoParams);
        info.addView(label("可能的续作",12,0xFFFFAD70));
        TextView name=label(item.optString("title"),17,Color.WHITE);
        name.setTypeface(null,Typeface.BOLD);
        name.setMaxLines(2);
        name.setEllipsize(android.text.TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams nameParams=new LinearLayout.LayoutParams(-1,-2);
        nameParams.topMargin=dp(6);
        info.addView(name,nameParams);
        String count=item.optString("episodeLabel");
        if(!count.isEmpty()) info.addView(label(count,13,0xFFD5D0CD));
        JSONObject progress=store.latestProgress(item.optString("id"));
        if(progress!=null) {
            TextView hint=label("上次看到第 "+progress.optInt("episode",1)+" 集 · "+clock(progress.optLong("position")),12,0xFFD5D0CD);
            LinearLayout.LayoutParams hintParams=new LinearLayout.LayoutParams(-1,-2);
            hintParams.topMargin=dp(8);
            info.addView(hint,hintParams);
        }
        card.addView(row,new LinearLayout.LayoutParams(-1,dp(128)));
        TextView action=label(progress==null?"查看续作":"继续观看续作",16,Color.BLACK);
        action.setTypeface(null,Typeface.BOLD);
        action.setGravity(Gravity.CENTER);
        action.setBackground(background(0xFFFF882C,12));
        action.setOnClickListener(v -> {
            if(openingSequel) return;
            action.setText("正在加载续作…");
            action.setEnabled(false);
            openSequel(item);
        });
        LinearLayout.LayoutParams buttonParams=new LinearLayout.LayoutParams(-1,dp(48));
        buttonParams.topMargin=dp(14);
        card.addView(action,buttonParams);
        LinearLayout.LayoutParams cardParams=new LinearLayout.LayoutParams(-1,-2);
        cardParams.topMargin=dp(12);
        parent.addView(card,cardParams);
    }
    private void showSequelEnd(boolean list) {
        hideSequelEnd();
        revealControls();
        handler.removeCallbacks(hideControls);
        centerToggle.setVisibility(View.GONE);
        sequelOverlay=new LinearLayout(this);
        sequelOverlay.setOrientation(LinearLayout.VERTICAL);
        sequelOverlay.setPadding(dp(20),dp(18),dp(20),dp(18));
        sequelOverlay.setBackground(background(0xA8000000,18));
        sequelOverlay.setClickable(true);
        TextView heading=label("本季已看完",22,Color.WHITE);
        heading.setTypeface(null,Typeface.BOLD);
        heading.setGravity(Gravity.CENTER);
        sequelOverlay.addView(heading,new LinearLayout.LayoutParams(-1,-2));
        if(sequelCandidates.length()==1) {
            ScrollView scroll=new ScrollView(this);
            LinearLayout cards=new LinearLayout(this);
            cards.setOrientation(LinearLayout.VERTICAL);
            addSequelCard(cards,sequelCandidates.optJSONObject(0));
            scroll.addView(cards);
            int room=Math.max(dp(96),root.getHeight()-dp(280));
            sequelOverlay.addView(scroll,new LinearLayout.LayoutParams(-1,Math.min(dp(238),room)));
        }
        else if(sequelCandidates.length()>1 && !list) {
            TextView action=label("查看可能的续作（"+sequelCandidates.length()+"）",16,Color.BLACK);
            action.setGravity(Gravity.CENTER);
            action.setBackground(background(0xFFFF882C,12));
            action.setOnClickListener(v -> showSequelEnd(true));
            LinearLayout.LayoutParams params=new LinearLayout.LayoutParams(-1,dp(48));
            params.topMargin=dp(18);
            sequelOverlay.addView(action,params);
        } else if(list) {
            ScrollView scroll=new ScrollView(this);
            LinearLayout cards=new LinearLayout(this);
            cards.setOrientation(LinearLayout.VERTICAL);
            for(int i=0;i<sequelCandidates.length();i++) addSequelCard(cards,sequelCandidates.optJSONObject(i));
            scroll.addView(cards);
            sequelOverlay.addView(scroll,new LinearLayout.LayoutParams(-1,Math.min(dp(300),Math.max(dp(96),root.getHeight()-dp(280)))));
        }
        int availableWidth=(int)(getResources().getDisplayMetrics().widthPixels/getResources().getDisplayMetrics().density);
        if (padMode && !fullscreenMode && root.getWidth() > 0)
            availableWidth = (int) (root.getWidth() / getResources().getDisplayMetrics().density);
        FrameLayout.LayoutParams params=new FrameLayout.LayoutParams(dp(Math.min(400,availableWidth-32)),-2,Gravity.CENTER);
        root.addView(sequelOverlay,params);
    }

    private long resumePosition(String id, int episode) {
        // 详情页按了「从头播放」：这一集忽略历史进度，播完这集之后照旧续播
        if (restartPending) { restartPending = false; return 0; }
        if (startPositionPending) { startPositionPending = false; return startPosition; }
        JSONObject progress = store.getProgress(id, episode);
        if (progress == null || progress.optBoolean("completed")) return 0;
        long position = progress.optLong("position");
        return position > 0 && position < progress.optLong("duration") ? position : 0;
    }

    private void loadSelection() {
        disarmReuseGuard();
        hideSequelEnd();
        seasonEnded = false;
        openingSequel = false;
        prepareSequels();
        final int token = ++loadToken;
        cropToken++;
        cropRect = null;
        cropCandidate = null;
        cropStableSamples = 0;
        applyCropLayout();
        final String id = currentItem.optString("id");
        final int episode = currentEpisode;
        final String key = cacheKey(id, episode);
        switchStartedAt = SystemClock.elapsedRealtime();
        if (sourceTask != null) sourceTask.cancel(true);
        stopSeekPreview();
        /* READY 或还在 BUFFERING 的 standby 都复用：老电视解码/缓冲慢，播完时它可能
           还没 READY，丢掉重建等于把已缓冲的数据和已建好的解码器全扔了、从零等，
           正是电视端「预载开了却等好长时间」。提升后继续缓冲，2.5s 首帧守卫兜底。
           地址时效不再在切集这一刻丢弃（旧逻辑 standby 建得早、一集超过 2 分半
           就在播完瞬间被判 stale 连缓存一起删，整集从头取流）；改由
           maybePrepareNext 在临近播完时提前刷新 standby，见下方。 */
        boolean reuse = key.equals(standbyKey) && standbyPlayer != null
                && standbyPlayer.getPlayerError() == null
                && (standbyPlayer.getPlaybackState() == Player.STATE_READY
                    || standbyPlayer.getPlaybackState() == Player.STATE_BUFFERING);
        Log.d("HuangGuoPlayback", "open " + key + " standby=" + key.equals(standbyKey) + " reuse=" + reuse
                + " standbyState=" + (standbyPlayer == null ? -1 : standbyPlayer.getPlaybackState())
                + " standbyFrame=" + standbyFirstFrame + " prefetch=" + key.equals(prefetchKey)
                + " seamless=" + seamlessNext + " tv=" + tvMode);
        float volume = player.getVolume();
        /* 自动连播：上一集播完直接切下一集，且预取的那份已经 READY ——
           这种时候一个加载圈、一行海报都不该出现，画面直接接上。
           做不到无缝（standby 没就绪）就退回原来的加载表现。 */
        boolean seamless = seamlessNext && reuse;
        seamlessNext = false;
        /* 切集动画转交的预览帧还占着 poster：保留它静默加载，不闪骨架/加载圈。
           注意 activeFirstFrame 在下面才清零，这里判占位只看图本身。 */
        boolean keepPlaceholder = posterPlaceholder && poster.getDrawable() != null
                && poster.getVisibility() == View.VISIBLE;
        if (!seamless) {
            player.pause();
            seekBar.setProgress(0);
            updateMiniProgress(0, 1);
            timeText.setText("0:00 / 0:00");
            if (keepPlaceholder && !phoneFullscreen()) {
                skeleton.setVisibility(View.GONE);
                loading.setVisibility(View.GONE);
            } else {
                posterPlaceholder = false;
                poster.setScaleType(ImageView.ScaleType.CENTER_CROP);
                skeleton.setVisibility(phoneFullscreen() ? View.GONE : View.VISIBLE);
                poster.setVisibility(View.INVISIBLE);
                poster.setImageDrawable(null);
                loading.setVisibility(View.VISIBLE);
            }
            centerToggle.setVisibility(View.GONE);
            message.setVisibility(View.GONE);
        }
        currentSource = null;
        activeFirstFrame = false;
        failedStandbyKey = null;
        currentId = id;
        updateBookmarkButton();
        title.setText(currentItem.optString("title") + " · 第 " + episode + " 集");
        episodeText.setText(isAiQueue() ? "AI 作品" : "第 " + episode + " 集");
        if (padMode) onFusionSelectionChanged(id);
        resetDanmaku();
        sourceRetryCount = 0;
        if (reuse) {
            ExoPlayer old = player;
            activeView.setPlayer(null);
            activeView.setAlpha(0f);
            PlayerView oldView = activeView;
            activeView = standbyView;
            standbyView = oldView;
            player = standbyPlayer;
            currentSource = standbySource;
            currentMime = standbyMime;
            activeFirstFrame = standbyFirstFrame;
            // 换了播放器，监听器也要跟着换，否则退出时摘不掉旧 Activity 的引用
            engineListener = standbyListener;
            standbyListener = null;
            standbyLoadControl.promote();
            if (tvMode) {
                /* standby 预载时禁了视频轨（不占第二路硬解），提升后启用：
                   分片已预下载进缓存，解码器初始化完直接出帧。 */
                player.setTrackSelectionParameters(
                        player.getTrackSelectionParameters().buildUpon()
                                .setTrackTypeDisabled(C.TRACK_TYPE_VIDEO, false).build());
                player.seekTo(0);
            }
            standbyPlayer = null;
            standbyKey = null;
            standbySource = null;
            standbyFirstFrame = false;
            cancelPrefetch();
            old.release();
            activeView.setAlpha(1f);
            player.setVolume(volume);
            applyPlaybackSpeed(speedLocked ? 2f : manualSpeed);
            updateVideoGeometry(player.getVideoSize());
            if (seamless) {
                /* 连播时连海报和骨架都不要：先按「已有画面」处理，
                   真没出首帧也就是黑一两帧，比闪一张海报自然 */
                showActiveFrame();
                suppressLoadingUntil = SystemClock.elapsedRealtime() + 2000;
            } else if (activeFirstFrame) showActiveFrame();
            else loadPoster(currentItem, poster);
            player.setPlayWhenReady(foreground);
            armReuseGuard(player);
            Log.d("HuangGuoPlayback", "reuse " + key + " firstFrame=" + activeFirstFrame
                    + " state=" + player.getPlaybackState());
            maybePrepareNext();
            return;
        }
        boolean joinPrefetch = prefetchTask != null && key.equals(prefetchKey);
        if (!joinPrefetch) cancelPrefetch();
        loadPoster(currentItem, poster);
        player.stop();
        player.clearMediaItems();
        sourceTask = worker.submit(() -> {
            try {
                JSONObject data;
                synchronized (episodeCache) { data = episodeCache.get(key); }
                /* 预取正在为同一集取流时等它把地址放进缓存，别取消了再从头取一遍 */
                for (int waited = 0; data == null && joinPrefetch && waited < 100; waited++) {
                    Thread.sleep(100);
                    synchronized (episodeCache) { data = episodeCache.get(key); }
                    if (prefetchTask == null) break;
                }
                if (data == null) data = repository.episode(id, episode);
                if (Thread.currentThread().isInterrupted()) return;
                JSONObject ready = data;
                synchronized (episodeCache) { episodeCache.put(key, ready); }
                runOnUiThread(() -> {
                    if (token != loadToken || destroyed || isFinishing()) return;
                    currentSource = ready.optString("source");
                    currentMime = ready.optString("mimeType", MimeTypes.APPLICATION_M3U8);
                    // 直连模式：把后端随播放地址下发的 Referer / 签名 Cookie 交给数据源
                    MediaRequestContext.set(ready, currentSource);
                    lastMedia = ready;
                    // 每次开播按当前通道模式重建数据源（直连/代理/后端转发切换立即生效）
                    MediaItem mediaItem = new MediaItem.Builder().setUri(currentSource).setMediaId(key)
                            .setMimeType(currentMime).build();
                    player.setMediaSource(VideoPlaybackCache.sources(this).createMediaSource(mediaItem),
                            resumePosition(id, episode));
                    applyPlaybackSpeed(speedLocked ? 2f : manualSpeed);
                    player.prepare();
                    player.setPlayWhenReady(foreground);
                });
            } catch (Exception error) {
                final String why = error.getMessage() == null ? "" : error.getMessage();
                /* 空正文/超时是站方短时限流，不是这一集坏了：同一部剧切一集再切回来就能播。
                   续作自动起播正好撞在这个窗口上（上一季刚播完、前面刚连续取过流），
                   所以第一次失败不弹错，隔一秒自己再取一次。 */
                final boolean flaky = why.contains("空正文") || why.contains("超时") || why.contains("timeout");
                runOnUiThread(() -> {
                    if (token != loadToken || destroyed || isFinishing()) return;
                    if (flaky && sourceAutoRetry < 2) {
                        int attempt = ++sourceAutoRetry;
                        showLoading();
                        message.setVisibility(View.GONE);
                        handler.postDelayed(() -> {
                            if (token != loadToken || destroyed || isFinishing()) return;
                            loadSelection();
                        }, 1200L * attempt);
                        return;
                    }
                    loading.setVisibility(View.GONE);
                    message.setText("加载失败: " + error.getMessage() + "\n点击重试");
                    message.setVisibility(View.VISIBLE);
                    message.setOnClickListener(view -> loadSelection());
                });
                if (!Thread.currentThread().isInterrupted()) Log.e("HuangGuo", "Episode failed", error);
            }
        });
    }

    /**
     * 取流预热：把当前集前后几集的播放地址先解析好放进 episodeCache。
     *
     * 切集慢的一大半不是解码，是切过去才开始调 episode 接口解析地址（一次几百 ms 到几秒，
     * 还要签名/风控）。预取播放器只提前准备「下一集」，往回切、跳两集都赶不上，
     * 所以单独预热一圈 —— 只解析地址，不建播放器、不占解码器，几乎不吃带宽。
     */
    private int warmToken;
    private void scheduleWarmNeighbors() {
        final String id = currentId;
        final int episode = currentEpisode;
        if (id == null || id.isEmpty()) return;
        final int token = ++warmToken;
        handler.postDelayed(() -> {
            if (token != warmToken || destroyed || isFinishing()) return;
            /* TV 下一集归预取链独占：warm 再并发取同一集会和预取抢本地链/签名，
               老电视上互相拖慢，预取反而备不好。 */
            if (!tvMode) warmEpisode(id, episode + 1);
            warmEpisode(id, episode + 2);
            warmEpisode(id, episode - 1);
        }, 1_500);
    }

    private boolean hasEpisode(int number) {
        for (int i = 0; i < episodes.length(); i++) {
            if (episodes.optJSONObject(i).optInt("number") == number) return true;
        }
        return false;
    }

    private void warmEpisode(String id, int number) {
        if (number < 1 || !hasEpisode(number)) return;
        final String key = cacheKey(id, number);
        synchronized (episodeCache) {
            if (episodeCache.containsKey(key)) return;
        }
        if (!warming.add(key)) return;
        warmWorker.execute(() -> {
            try {
                JSONObject data = repository.episode(id, number);
                if (data != null) {
                    synchronized (episodeCache) { episodeCache.put(key, data); }
                    Log.d("HuangGuoPlayback", "warm " + key + " ok");
                }
            } catch (Exception error) {
                Log.d("HuangGuoPlayback", "warm " + key + " failed: " + error.getMessage());
            } finally {
                warming.remove(key);
            }
        });
    }

    private void armReuseGuard(ExoPlayer engine) {
        reuseGuardPlayer = engine;
        handler.removeCallbacks(reuseGuard);
        handler.postDelayed(reuseGuard, tvMode ? 4_000 : 2_500);
    }

    private void disarmReuseGuard() {
        reuseGuardPlayer = null;
        handler.removeCallbacks(reuseGuard);
    }

    /**
     * 预取播放器提升后不出帧时的兜底：丢掉它，用 episodeCache 里已经解析好的
     * 播放地址重新建一个播放器。这条路径和手动切集完全一样，不会再卡。
     */
    private void rebuildCurrentEpisode() {
        if (destroyed || isFinishing() || player == null) return;
        float volume = player.getVolume();
        ExoPlayer stalled = player;
        player = createEpisodePlayer(false);
        activeView.setPlayer(player);
        player.setVolume(volume);
        stalled.release();
        releaseStandby();
        loadSelection();
    }

    /**
     * 切解码方式：硬解优先 ⇄ 兼容（软解）。
     *
     * <p>绿屏/花屏是硬解「初始化成功、输出却是坏的」，Media3 不会自己回退，只能人工切一次。
     * 电视遥控器按「菜单」键触发；切换后立刻重建播放器（沿用当前进度），不用退出重进。
     * 选择会记住，下次打开还是这一档。
     */
    private void toggleDecoder() {
        int next = PlaybackDecoders.mode(this) == PlaybackDecoders.MODE_SOFT
                ? PlaybackDecoders.MODE_AUTO : PlaybackDecoders.MODE_SOFT;
        PlaybackDecoders.setMode(this, next);
        Toast.makeText(this, "解码方式：" + PlaybackDecoders.label(next), Toast.LENGTH_SHORT).show();
        if (destroyed || player == null) return;
        try { saveProgress(false); } catch (Throwable ignored) { }
        rebuildCurrentEpisode();
    }

    /** 这几类错误说明问题出在解码器上，换软解还有救；取流/网络错误不在此列。 */
    private static boolean isCodecFailure(PlaybackException error) {
        int code = error == null ? 0 : error.errorCode;
        return code == PlaybackException.ERROR_CODE_DECODER_INIT_FAILED
                || code == PlaybackException.ERROR_CODE_DECODING_FAILED
                || code == PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED
                || code == PlaybackException.ERROR_CODE_DECODING_FORMAT_EXCEEDS_CAPABILITIES;
    }

    private void maybePrepareNext() {
        /* TV 主播放缓冲水位低、常在 BUFFERING/READY 间抖：只认 READY 会让预取
           整集都等不到启动窗口。TV 缓冲中也允许启动预取（standby 有上限不抢垮）。 */
        if (!foreground || destroyed || seeking || previewPlayer != null || switching || player == null
                || currentSource == null || !activeFirstFrame
                || (player.getPlaybackState() != Player.STATE_READY
                    && !(tvMode && player.getPlaybackState() == Player.STATE_BUFFERING))) return;
        long ahead = player.getBufferedPosition() - player.getCurrentPosition();
        long duration = player.getDuration();
        boolean fullyBuffered = duration > 0 && player.getBufferedPosition() >= duration;
        // 缓冲真的见底才把预取撤掉（原来是 2 秒，稍微抖一下就撤，撤了又建，来回拉锯）
        /* 150ms 见底才撤。800ms 太敏感：短剧在网络稍抖时会被来回撤/建，
           预取永远建不完，切集只能从头拉。 */
        /* 电视端缓冲水位普遍低：ahead 见底就撤预取会让 standby 反复建/撤、永远备不好。
           standby 自带 5s/4MB 上限不会抢垮主播放，TV 不撤。 */
        if (!tvMode && !fullyBuffered && ahead < 150 && standbyPlayer != null) cancelPrefetch();
        // 快播完了就别再等 10 秒缓冲：短剧一集才一两分钟，等 10 秒等于等掉半集
        boolean nearEnd = duration > 0 && duration - player.getCurrentPosition() < 25_000;
        // 短剧（4 分钟以内）1.2 秒就开始预取下一集：等 5 秒的话一集才 60 秒，
        // 预取还没起来就已经播完了，切下一集只能从头拉，就是「切集要转圈好几秒」。
        long warmAhead = duration > 0 && duration < 240_000 ? 1_200 : 5_000;
        /* TV 同理不设缓冲水位门槛：首帧出来就开始预取下一集，给慢取流/慢解码留足整集时间；
           等 nearEnd（最后 25s）才开始，老电视取流+prepare 根本来不及。 */
        if (!tvMode && ahead < warmAhead && !fullyBuffered && !nearEnd) return;
        Selection next = adjacent(1);
        if (next == null) return;
        String id = next.item.optString("id");
        String key = cacheKey(id, next.episode);
        /* standby 建得太早（地址时效）：临近播完且已备了 100s 以上就提前刷新一遍，
           用新地址重备，避免切集瞬间才发现过期。刷新只在还剩 75s 内触发，
           给重新取流+prepare 留时间；刷失败也有 episodeCache 地址兜底。 */
        if (standbyPlayer != null && key.equals(standbyKey) && standbyPreparedAt > 0
                && SystemClock.elapsedRealtime() - standbyPreparedAt > 100_000
                && duration > 0 && duration - player.getCurrentPosition() < 75_000
                && duration - player.getCurrentPosition() > (tvMode ? 60_000 : 20_000)) {
            /* TV 刷新窗口收窄到剩 60s 以上：老电视重新取流+prepare 慢，
               剩 20s 才刷新等于把已备好的 standby 扔掉、播完时新的一份还没好。 */
            synchronized (episodeCache) { episodeCache.remove(key); }
            cancelPrefetch();
            Log.d("HuangGuoPlayback", "standby refresh " + key);
        }
        if (standbyPlayer != null || prefetchTask != null) return;
        /* 失败只退避 5 秒。以前是永久屏蔽：某一集取流失败一次，之后再也不预取，
           每次切到它都要现拉地址，看起来就是「这一集永远卡」。 */
        if (key.equals(failedStandbyKey)
                && SystemClock.elapsedRealtime() - failedStandbyAt < (tvMode ? 30_000 : 5_000)) return;
        prefetchKey = key;
        final long prefetchStartedAt = SystemClock.elapsedRealtime();
        Log.d("HuangGuoPlayback", "prefetch-start " + key + " tv=" + tvMode
                + " remain=" + (duration > 0 ? duration - player.getCurrentPosition() : -1));
        int token = ++prefetchToken;
        int selectionToken = loadToken;
        prefetchTask = prefetchWorker.submit(() -> {
            try {
                JSONObject data;
                synchronized (episodeCache) { data = episodeCache.get(key); }
                if (data == null) data = repository.episode(id, next.episode);
                if (Thread.currentThread().isInterrupted()) return;
                JSONObject ready = data;
                synchronized (episodeCache) { episodeCache.put(key, ready); }
                runOnUiThread(() -> {
                    /* 切集 join 了这次预取时 selectionToken 已变，但任务本身完成了，
                       必须清掉 prefetchTask，否则之后再也不预取下一集 */
                    if (token == prefetchToken) { prefetchTask = null; prefetchKey = null; }
                    if (token != prefetchToken || selectionToken != loadToken || destroyed) return;
                    /* 预备播放器无缝切集：提前建 standby 并 prepare 到 READY，
                       切集直接提升（reuse 路径+2.5s 首帧守卫兜底重建）。
                       TV 默认也开（设置「无缝切集预载」可关）：老盒子提升后不出首帧时
                       守卫丢弃重建、不会卡死，关掉则只预热地址。 */
                    Log.d("HuangGuoPlayback", "prefetch-ok " + key + " in "
                            + (SystemClock.elapsedRealtime() - prefetchStartedAt) + "ms");
                    if ((!tvMode || PlaybackDecoders.tvStandbyEnabled(this)) && standbyPlayer == null) {
                      try {
                        standbyKey = key;
                        standbySource = ready.optString("source");
                        standbyMime = ready.optString("mimeType", MimeTypes.APPLICATION_M3U8);
                        standbyFirstFrame = false;
                        standbyPreparedAt = SystemClock.elapsedRealtime();
                        standbyPlayer = createEpisodePlayer(true);
                        if (tvMode) {
                            /* 安卓 9 投影仪（快乐星球 O3 这类 SoC）双路 HEVC 硬解
                               实例大概率建不起来：standby 再占一路视频解码器，
                               prepare 不是报错就是卡住，预载等于没开。TV standby
                               禁用视频轨、只留音频轨把分片预下载进 SimpleCache，
                               不占第二路硬解；提升时再启用视频轨，分片已在本地
                               缓存，首帧只剩解码器初始化。 */
                            standbyPlayer.setTrackSelectionParameters(
                                    standbyPlayer.getTrackSelectionParameters().buildUpon()
                                            .setTrackTypeDisabled(C.TRACK_TYPE_VIDEO, true).build());
                        }
                        standbyView.setPlayer(standbyPlayer);
                        MediaItem item = new MediaItem.Builder().setUri(standbySource)
                                .setMediaId(key).setMimeType(standbyMime).build();
                        standbyPlayer.setMediaSource(
                                VideoPlaybackCache.sources(this).createMediaSource(item));
                        standbyPlayer.setPlayWhenReady(false);
                        standbyPlayer.prepare();
                      } catch (Throwable error) {
                        /* 老电视第二路解码器建不出来不能崩、也不能静默：记失败退避，
                           地址已在 episodeCache，切集走地址兜底。 */
                        Log.w("HuangGuoPlayback", "standby-create-failed " + key, error);
                        failedStandbyKey = key;
                        failedStandbyAt = SystemClock.elapsedRealtime();
                        releaseStandby();
                      }
                    }
                    Log.d("HuangGuoPlayback", "prefetch-standby " + key + " tv=" + tvMode);
                });
            } catch (Exception error) {
                runOnUiThread(() -> {
                    if (token != prefetchToken || destroyed) return;
                    prefetchTask = null;
                    prefetchKey = null;
                    failedStandbyKey = key;
                    /* 原来没写时间戳：5 秒退避永远不成立，取流失败时每 500ms
                       tick 都重发一次取流，老电视上越失败越堵。 */
                    failedStandbyAt = SystemClock.elapsedRealtime();
                    Log.w("HuangGuoPlayback", "prefetch-failed " + key + " in "
                            + (SystemClock.elapsedRealtime() - prefetchStartedAt) + "ms: " + error);
                });
            }
        });
    }

    private void releaseStandby() {
        if (standbyView != null) {
            standbyView.setPlayer(null);
            standbyView.setAlpha(0f);
        }
        if (standbyPlayer != null) standbyPlayer.release();
        standbyPlayer = null;
        standbyLoadControl = null;
        standbyKey = null;
        standbySource = null;
        standbyFirstFrame = false;
        standbyPreparedAt = 0;
    }

    private void cancelPrefetch() {
        ++prefetchToken;
        if (prefetchTask != null) prefetchTask.cancel(true);
        prefetchTask = null;
        prefetchKey = null;
        releaseStandby();
    }

    private void showIncoming(Selection selection, int direction) {
        incoming.setImageDrawable(null);
        incoming.setTag(null);
        incoming.setVisibility(View.VISIBLE);
        incomingDirection = direction;
        if (standbyFirstFrame && cacheKey(selection.item.optString("id"), selection.episode).equals(standbyKey)
                && standbyView.getVideoSurfaceView() instanceof TextureView) {
            Bitmap frame = ((TextureView) standbyView.getVideoSurfaceView()).getBitmap();
            if (frame != null) {
                incoming.setScaleType(ImageView.ScaleType.FIT_CENTER);
                incoming.setImageBitmap(frame);
                return;
            }
        }
        /* 没预取到下一集时，先用当前这一集的画面顶上，切过去再等首帧 ——
           比直接闪一张海报自然，也不会让人觉得「点了没反应」。 */
        if (activeView.getVideoSurfaceView() instanceof TextureView) {
            Bitmap frame = ((TextureView) activeView.getVideoSurfaceView()).getBitmap();
            if (frame != null) {
                incoming.setScaleType(ImageView.ScaleType.FIT_CENTER);
                incoming.setImageBitmap(frame);
                return;
            }
        }
        incoming.setScaleType(ImageView.ScaleType.CENTER_CROP);
        loadPoster(selection.item, incoming);
    }

    private void switchTo(Selection selection) {
        switching = false;
        sourceAutoRetry = 0;
        mediaLayer.animate().cancel();
        incoming.animate().cancel();
        closeSpeedPanel();
        if (episodesOpen) closeEpisodes();
        saveProgress(false);
        boolean wasAi = isAiQueue();
        int oldIndex = queueIndex;
        currentItem = selection.item;
        queueIndex = selection.index;
        currentEpisode = selection.episode;
        mediaLayer.setTranslationY(0);
        incoming.setTranslationY(0);
        if (incoming.getVisibility() == View.VISIBLE && incoming.getDrawable() != null) {
            /* 预览帧原样转交 poster 占位（同缩放方式、同居中位置，画面不跳）：
               下一集后台静默加载，首帧出来直接换上，全程不显加载圈/骨架。 */
            poster.setScaleType(incoming.getScaleType());
            poster.setImageDrawable(incoming.getDrawable());
            poster.setVisibility(View.VISIBLE);
            posterPlaceholder = true;
            skeleton.setVisibility(View.GONE);
            loading.setVisibility(View.GONE);
        } else {
            posterPlaceholder = false;
        }
        incoming.setVisibility(View.GONE);
        incoming.setImageDrawable(null);
        loadSelection();
        if (wasAi && oldIndex != queueIndex) toast(oldIndex < queueIndex ? "跳转至下一部作品" : "返回上一部作品");
    }

    private void animateSwitch(Selection selection, int direction) {
        if (dragging || switching) return;
        switching = true;
        int height = Math.max(1, root.getHeight());
        showIncoming(selection, direction);
        incoming.setTranslationY(incomingDragTranslation(direction, 0));
        player.pause();
        mediaLayer.animate().translationY(direction > 0 ? -height : height).setDuration(290).start();
        incoming.animate().translationY(0).setDuration(290).withEndAction(() -> switchTo(selection)).start();
    }

    private boolean handleGesture(MotionEvent event) {
        switch (event.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                if (switching) return true;
                mediaLayer.animate().cancel();
                incoming.animate().cancel();
                if (edgeGestureStart(event.getY())) {
                    dragging = false;
                    return false;
                }
                touchStartX = event.getX();
                touchStartY = event.getY();
                dragY = 0;
                dragging = true;
                gestureMode = GESTURE_PENDING;
                doubleTapCandidate = SystemClock.uptimeMillis() - lastTapAt < ViewConfiguration.getDoubleTapTimeout()
                        && Math.abs(touchStartX - lastTapX) < dp(72) && Math.abs(touchStartY - lastTapY) < dp(72);
                if (doubleTapCandidate) handler.removeCallbacks(singleTap);
                handler.postDelayed(longPress, ViewConfiguration.getLongPressTimeout());
                return true;
            case MotionEvent.ACTION_MOVE:
                if (!dragging) return true;
                float dx = event.getX() - touchStartX;
                float dy = event.getY() - touchStartY;
                if (gestureMode == GESTURE_PENDING) {
                    int slop = Math.max(dp(10), ViewConfiguration.get(this).getScaledTouchSlop());
                    if (Math.hypot(dx, dy) < slop) return true;
                    handler.removeCallbacks(longPress);
                    lastTapAt = 0;
                    gestureMode = Math.abs(dx) > Math.abs(dy) * 1.15f ? GESTURE_HORIZONTAL : GESTURE_VERTICAL;
                    if (gestureMode == GESTURE_HORIZONTAL && player != null && player.getDuration() > 0) {
                        gestureSeekStart = player.getCurrentPosition();
                        seeking = true;
                        cancelPrefetch();
                        revealControls();
                        handler.removeCallbacks(hideControls);
                    }
                }
                if (gestureMode == GESTURE_HOLD) {
                    if (!holdToggled && dy > dp(64) && player != null && player.isPlaying()) {
                        holdToggled = true;
                        speedLocked = !speedLocked;
                        speedHoldActive = false;
                        applyPlaybackSpeed(speedLocked ? 2f : manualSpeed);
                        root.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS);
                        toast(speedLocked ? "已锁定 2×" : "已恢复 " + speedLabel(manualSpeed));
                    }
                    return true;
                }
                if (gestureMode == GESTURE_HORIZONTAL) {
                    if (player == null || player.getDuration() <= 0) return true;
                    long duration = player.getDuration();
                    long range = duration / 5;
                    gestureSeekTarget = Math.max(0, Math.min(duration,
                            gestureSeekStart + Math.round(dx * range / Math.max(1, root.getWidth()))));
                    int progress = (int) Math.min(1000, gestureSeekTarget * 1000 / duration);
                    SeekBar bar = seekBar;
                    seekBar.setProgress(progress);
                    updateSeekPreview(bar, progress);
                    return true;
                }
                dragY = Math.max(-root.getHeight(), Math.min(root.getHeight(), event.getY() - touchStartY));
                int direction = dragY < 0 ? 1 : -1;
                Selection candidate = adjacent(direction);
                if (padMode && padEpisodeHint != null) {
                    /* Pad 切集提示：过阈值前说「继续滑动」，过阈值说「松手切到」，
                       到头了直接说已经是第一/最后一集——阈值防误触，提示防误判。 */
                    boolean armed = Math.abs(dragY) > Math.max(dp(76), root.getHeight() * 0.12f);
                    String hint;
                    if (candidate == null) hint = direction > 0 ? "已经是最后一集" : "已经是第一集";
                    else if (isAiQueue()) hint = (armed ? "松手切到" : "继续滑动切到")
                            + (direction > 0 ? "下一部作品" : "上一部作品");
                    else hint = (armed ? "松手切到第 " : "继续滑动切到第 ") + candidate.episode + " 集";
                    padEpisodeHint.setText(hint);
                    padEpisodeHint.setVisibility(View.VISIBLE);
                }
                mediaLayer.setTranslationY(dragY);
                if (candidate != null) {
                    if (incoming.getVisibility() != View.VISIBLE || incomingDirection != direction)
                        showIncoming(candidate, direction);
                    incoming.setTranslationY(incomingDragTranslation(direction, dragY));
                } else incoming.setVisibility(View.GONE);
                return true;
            case MotionEvent.ACTION_UP:
            case MotionEvent.ACTION_CANCEL:
                if (!dragging) return true;
                dragging = false;
                if (padEpisodeHint != null) padEpisodeHint.setVisibility(View.GONE);
                handler.removeCallbacks(longPress);
                boolean cancelled = event.getActionMasked() == MotionEvent.ACTION_CANCEL;
                if (gestureMode == GESTURE_HOLD) {
                    gestureMode = GESTURE_PENDING;
                    if (speedHoldActive && !speedLocked) applyPlaybackSpeed(manualSpeed);
                    speedHoldActive = false;
                    revealControls();
                    return true;
                }
                if (gestureMode == GESTURE_HORIZONTAL) {
                    gestureMode = GESTURE_PENDING;
                    stopSeekPreview();
                    if (!cancelled && player != null && player.getDuration() > 0) {
                        player.seekTo(gestureSeekTarget);
                        saveProgress(false);
                    }
                    revealControls();
                    return true;
                }
                if (gestureMode == GESTURE_PENDING) {
                    if (cancelled) return true;
                    if (doubleTapCandidate) {
                        lastTapAt = 0;
                        if (episodesOpen) closeEpisodes();
                        if (player != null) player.setPlayWhenReady(!player.getPlayWhenReady());
                        if (tvMode) showTvBar(); else revealControls();
                    } else {
                        lastTapAt = SystemClock.uptimeMillis();
                        lastTapX = event.getX();
                        lastTapY = event.getY();
                        handler.postDelayed(singleTap, ViewConfiguration.getDoubleTapTimeout());
                    }
                    return true;
                }
                gestureMode = GESTURE_PENDING;
                int moveDirection = dragY < 0 ? 1 : -1;
                Selection next = adjacent(moveDirection);
                if (!cancelled && Math.abs(dragY) > Math.max(dp(76), root.getHeight() * 0.12f) && next != null) {
                    switching = true;
                    int height = root.getHeight();
                    player.pause();
                    mediaLayer.animate().translationY(moveDirection > 0 ? -height : height).setDuration(260).start();
                    incoming.animate().translationY(0).setDuration(260).withEndAction(() -> switchTo(next)).start();
                } else {
                    mediaLayer.animate().translationY(0).setDuration(220).start();
                    incoming.animate().translationY(incomingDragTranslation(moveDirection, 0))
                            .setDuration(220).withEndAction(() -> incoming.setVisibility(View.GONE)).start();
                    if (!cancelled && Math.abs(dragY) > dp(76) && next == null)
                        toast(moveDirection > 0 ? "已经是最后一集" : "已经是第一集");
                }
                return true;
        }
        return true;
    }

    private void showEpisodes() {
        if (episodesOpen) { closeEpisodes(); return; }
        if (episodes.length() == 0 || isAiQueue()) { toast("当前作品没有选集"); return; }
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(dp(18), dp(18), dp(18), dp(18));
        GradientDrawable background = background(0xF7242320, 12);
        background.setStroke(dp(1), 0xFF796D53);
        panel.setBackground(background);
        panel.setElevation(dp(18));
        panel.setClickable(true);
        TextView heading = label("选集", 20, Color.WHITE);
        heading.setTypeface(null, Typeface.BOLD);
        panel.addView(heading, new LinearLayout.LayoutParams(-1, dp(36)));
        TextView current = label("当前第 " + currentEpisode + " 集", 12, 0xFFC9C4B8);
        panel.addView(current, new LinearLayout.LayoutParams(-1, dp(30)));
        ScrollView scroll = new ScrollView(this);
        android.widget.GridLayout grid = new android.widget.GridLayout(this);
        grid.setColumnCount(4);
        for (int i = 0; i < episodes.length(); i++) {
            JSONObject item = episodes.optJSONObject(i);
            if (item == null) continue;
            int number = item.optInt("number");
            TextView button = label(String.valueOf(number), 14, number == currentEpisode ? Color.BLACK : Color.WHITE);
            button.setGravity(Gravity.CENTER);
            button.setBackground(background(number == currentEpisode ? YELLOW : 0xFF373D40, 10));
            android.widget.GridLayout.LayoutParams params = new android.widget.GridLayout.LayoutParams();
            params.width = dp(52); params.height = dp(46); params.setMargins(dp(3), dp(3), dp(3), dp(3));
            grid.addView(button, params);
            button.setOnClickListener(v -> { closeEpisodes(); switchTo(new Selection(currentItem, queueIndex, number)); });
        }
        scroll.addView(grid);
        panel.addView(scroll, new LinearLayout.LayoutParams(-1, dp(260)));
        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(dp(286), -2, Gravity.BOTTOM | Gravity.RIGHT);
        params.bottomMargin = navigationInsetBottom + dp(88);
        params.rightMargin = dp(13);
        episodeScrim = new View(this);
        episodeScrim.setOnClickListener(v -> closeEpisodes());
        root.addView(episodeScrim, new FrameLayout.LayoutParams(-1, -1));
        root.addView(panel, params);
        episodePanel = panel;
        episodesOpen = true;
        panel.setPivotX(dp(286));
        panel.setPivotY(dp(380));
        panel.setAlpha(0);
        panel.setScaleX(.72f);
        panel.setScaleY(.12f);
        panel.setTranslationY(dp(10));
        panel.animate().alpha(1).scaleX(1).scaleY(1).translationY(0).setDuration(300)
                .setInterpolator(new android.view.animation.PathInterpolator(.2f, .8f, .2f, 1f)).start();
        revealControls();
    }

    private void closeEpisodes() {
        if (!episodesOpen || episodePanel == null) return;
        LinearLayout closing = episodePanel;
        episodePanel = null;
        episodesOpen = false;
        if (episodeScrim != null) {
            root.removeView(episodeScrim);
            episodeScrim = null;
        }
        closing.animate().alpha(0).scaleX(.72f).scaleY(.12f).translationY(dp(10)).setDuration(220)
                .withEndAction(() -> root.removeView(closing)).start();
        revealControls();
    }

    /** 图标按钮的弹性位：竖屏窄的时候一起收窄，横屏富余的时候一起摊开。 */
    private LinearLayout.LayoutParams flexLp() {
        return new LinearLayout.LayoutParams(0, dp(padMode ? 52 : 42), 1f);
    }

    /** 竖屏、横屏都只有一排控件，这里只切横屏专属的进度/音量，不再搬动按钮。 */
    private void updateControlLayout() {
        if (padMode) {
            /* Pad 控件重做（Gy 定版）：
               半屏（融合舞台）只留 播放/暂停、投屏、画中画；
               全屏再加 选集、评论、弹幕。
               进度条（通栏+横屏两条）全去掉——进度靠左右滑手势 + 预览气泡；
               上一集/下一集按钮去掉——靠上下滑切集；音量按钮+滑杆去掉——
               用系统音量键（Pad 本来就没有音量手势）；倍速钮去掉——长按 2×
               与锁定仍在；收藏钮去掉——融合右栏有收藏；时间文字去掉——
               seek 气泡显示目标/总长。
               全屏钮是结构开关不在 Gy 清单里，但没有它进不了全屏、也退不回来，
               半屏/全屏都保留在最右端。
               fusionFallback（WebView 挂掉退回纯播放器）按全屏同等对待：
               没有右栏了，选集/评论/弹幕必须在舞台上能找到。 */
            boolean expanded = fullscreenMode || fusionFallback;
            if (seekBar != null) ((View) seekBar.getParent()).setVisibility(View.GONE);
            if (speedTrigger != null) speedTrigger.setVisibility(View.GONE);
            if (timeText != null) timeText.setVisibility(View.GONE);
            if (episodeTrigger != null) episodeTrigger.setVisibility(expanded ? View.VISIBLE : View.GONE);
            if (danmakuButton != null) danmakuButton.setVisibility(expanded ? View.VISIBLE : View.GONE);
            if (commentButton != null) commentButton.setVisibility(expanded ? View.VISIBLE : View.GONE);
            updateTitleVisibility();
            return;
        }
        if (seekBar != null) ((View) seekBar.getParent()).setVisibility(View.VISIBLE);
        if (timeText != null) timeText.setVisibility(View.VISIBLE);
        /* 仅手机端：竖屏「视频」去掉全屏钮（不是竖屏状态！横屏视频在竖屏
           状态下必须留全屏钮进横屏全屏）；已在全屏中留退出钮。Pad/TV 不动。 */
        if (fullscreenButton != null && !padMode && !tvMode) {
            fullscreenButton.setVisibility(fullscreenMode || videoLandscape
                    ? View.VISIBLE : View.GONE);
        }
        updateTitleVisibility();
    }

    private void updateBookmarkButton() {
        /* 播放控件收藏钮已删（收藏在详情页点）；只保留融合页状态推送。 */
        if (padMode) pushFusionPlayback();
    }


    /** 手机端背景：竖屏视频、横屏视频全屏时纯黑，不用模糊背景；
     *  只有横屏视频竖屏状态（未全屏）保留详情页模糊背景垫上下空白。
     *  Pad 全屏横屏视频全黑、竖屏视频全屏保留模糊；TV 维持模糊常显。按视频本身横竖判，不按屏幕方向。 */
    private void updateBackdropVisibility() {
        if (backdrop == null) return;
        boolean phone = !padMode && !tvMode;
        boolean blur = tvMode || (phone ? (videoLandscape && !fullscreenMode) : !(fullscreenMode && videoLandscape));
        backdrop.setVisibility(blur ? View.VISIBLE : View.GONE);
        if (backdropScrim != null) backdropScrim.setVisibility(blur ? View.VISIBLE : View.GONE);
        if (phone && root != null) root.setBackgroundColor(blur ? 0xFF171210 : Color.BLACK);
        /* 手机全屏切集间隙纯黑：封面占位/骨架都不许闪（Gy 2026-12-25） */
        if (phone && fullscreenMode) {
            if (poster != null) poster.setVisibility(View.INVISIBLE);
            if (skeleton != null) skeleton.setVisibility(View.GONE);
        }
    }

    private boolean phoneFullscreen() { return !padMode && !tvMode && fullscreenMode; }

    /** 详情页同参模糊背景：降采样后多轮盒式模糊近似 blur(16px)，
     *  色彩矩阵 saturate(1.4)+brightness(1.05)，与详情页 CSS 一致。 */
    private void setBackdrop(Bitmap source) {
        if (backdrop == null || source == null) return;
        try {
            /* 别降采样过头：246 缩到 96 宽再半径6 三轮，等于把封面糊成
               一片纯色（橙封面=满屏橙）。详情页是原图 blur(16px)，
               这里缩到约 300 宽、半径4 两轮，等效模糊量接近 16px，
               还留得住封面的明暗层次。 */
            int w = Math.max(120, Math.min(320, source.getWidth() / 2));
            int h = Math.max(120, Math.round(w * source.getHeight() / (float) source.getWidth()));
            Bitmap small = Bitmap.createScaledBitmap(source, w, h, true);
            Bitmap blurred = boxBlur(small, 4, 2);
            if (blurred != small) small.recycle();
            ColorMatrix sat = new ColorMatrix();
            sat.setSaturation(1.4f);
            ColorMatrix bright = new ColorMatrix(new float[]{
                    1.05f, 0, 0, 0, 0,
                    0, 1.05f, 0, 0, 0,
                    0, 0, 1.05f, 0, 0,
                    0, 0, 0, 1, 0});
            bright.preConcat(sat);
            backdrop.setColorFilter(new ColorMatrixColorFilter(bright));
            backdrop.setImageBitmap(blurred);
        } catch (Exception ignored) { }
    }

    private static Bitmap boxBlur(Bitmap src, int radius, int passes) {
        int w = src.getWidth(), h = src.getHeight();
        int[] pixels = new int[w * h];
        src.getPixels(pixels, 0, w, 0, 0, w, h);
        int[] tmp = new int[w * h];
        for (int pass = 0; pass < passes; pass++) {
            for (int y = 0; y < h; y++) {
                int row = y * w;
                long r = 0, g = 0, b = 0;
                for (int x = -radius; x <= radius; x++) {
                    int c = pixels[row + Math.max(0, Math.min(w - 1, x))];
                    r += Color.red(c); g += Color.green(c); b += Color.blue(c);
                }
                int count = radius * 2 + 1;
                for (int x = 0; x < w; x++) {
                    tmp[row + x] = Color.rgb((int) (r / count), (int) (g / count), (int) (b / count));
                    int outC = pixels[row + Math.max(0, x - radius)];
                    int inC = pixels[row + Math.min(w - 1, x + radius + 1)];
                    r += Color.red(inC) - Color.red(outC);
                    g += Color.green(inC) - Color.green(outC);
                    b += Color.blue(inC) - Color.blue(outC);
                }
            }
            for (int x = 0; x < w; x++) {
                long r = 0, g = 0, b = 0;
                for (int y = -radius; y <= radius; y++) {
                    int c = tmp[Math.max(0, Math.min(h - 1, y)) * w + x];
                    r += Color.red(c); g += Color.green(c); b += Color.blue(c);
                }
                int count = radius * 2 + 1;
                for (int y = 0; y < h; y++) {
                    pixels[y * w + x] = Color.rgb((int) (r / count), (int) (g / count), (int) (b / count));
                    int outC = tmp[Math.max(0, y - radius) * w + x];
                    int inC = tmp[Math.min(h - 1, y + radius + 1) * w + x];
                    r += Color.red(inC) - Color.red(outC);
                    g += Color.green(inC) - Color.green(outC);
                    b += Color.blue(inC) - Color.blue(outC);
                }
            }
        }
        return Bitmap.createBitmap(pixels, w, h, Bitmap.Config.ARGB_8888);
    }


    /** 首帧后多帧采样识别自带黑边：两帧矩形一致才裁，防暗场误判。 */
    private void scheduleBlackBarDetect() {
        if (tvMode || cropRect != null || cropScheduledToken == cropToken) return;
        cropScheduledToken = cropToken;
        final int token = cropToken;
        for (long delay : new long[]{250, 800, 1500, 2500, 4000, 6000, 9000, 13000}) {
            handler.postDelayed(() -> {
                if (token != cropToken || destroyed || isFinishing() || cropRect != null) return;
                if (!(activeView.getVideoSurfaceView() instanceof TextureView)) return;
                int w = 192;
                int h = Math.max(32, Math.round(w / Math.max(0.2f, rawAspect)));
                if (h > 320) { h = 320; w = Math.max(32, Math.round(h * rawAspect)); }
                Bitmap frame = null;
                try {
                    frame = ((TextureView) activeView.getVideoSurfaceView())
                            .getBitmap(Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888));
                } catch (Exception ignored) { }
                float[] rect = BlackBarCrop.detect(frame);
                if (frame != null) frame.recycle();
                /* 暗场/黑帧/片头淡入采到 null 不作数，也别清掉已采到的候选，
                   否则四次采样里混一帧暗的就永远凑不齐两帧一致。 */
                if (rect == null) return;
                if (BlackBarCrop.close(rect, cropCandidate)) cropStableSamples++;
                else { cropCandidate = rect; cropStableSamples = 1; }
                Log.d("HuangGuoPlayback", "blackbar sample rect=" + java.util.Arrays.toString(rect)
                        + " stable=" + cropStableSamples);
                if (cropStableSamples >= 2) {
                    cropRect = cropCandidate;
                    fusionAspect = BlackBarCrop.effectiveAspect(rawAspect, cropRect);
                    videoLandscape = fusionAspect >= 1f;
                    updateBackdropVisibility();
                    if (fullscreenMode) applyFullscreenOrientation();
                    if (padMode) applyFusionLayout();
                    updateControlLayout();
                    layoutTitleBar();
                    layoutControls();
                    applyCropLayout();
                }
            }, delay);
        }
    }

    private void applyCropLayout() {
        if (root == null || activeView == null) return;
        int w = root.getWidth(), h = root.getHeight();
        BlackBarCrop.layout(activeView, w, h, rawAspect, tvMode ? null : cropRect);
        if (standbyView != null) BlackBarCrop.layout(standbyView, w, h, rawAspect, tvMode ? null : cropRect);
    }

    /**
     * 控件条不跨画面/背景边界：按裁黑边后的真实画面矩形定位——
     * 画面下方有足够空间（横屏视频竖屏状态）就整条靠屏幕底部摆，
     * 不贴画面下沿悬在中间；空间不够就整条进画面贴画面底边。
     * TV 用 tvBar，不走这里。
     */
    private void layoutControls() {
        if (controls == null || root == null || tvMode) return;
        int rootW = root.getWidth(), rootH = root.getHeight();
        if (rootW <= 0 || rootH <= 0) return;
        float aspect = Math.max(0.2f, Math.min(5f, fusionAspect));
        float dispH = Math.min(rootH, rootW / aspect);
        float videoBottom = (rootH + dispH) / 2f;
        int visualHeight = dp(padMode ? 56 : 52);
        if (seekBar != null && ((View) seekBar.getParent()).getVisibility() == View.VISIBLE) {
            visualHeight += dp(37);
        }
        boolean inBlack = rootH - videoBottom >= visualHeight + dp(16) + navigationInsetBottom + dp(8);
        int topPad = dp(8), bottomPad = dp(inBlack ? 16 : 8);
        if (controls.getPaddingTop() != topPad || controls.getPaddingBottom() != bottomPad) {
            controls.setPadding(dp(15), topPad, dp(15), bottomPad);
        }
        float visualBottom = inBlack
                ? rootH - navigationInsetBottom - dp(16)  // 整条靠屏幕底部
                : videoBottom - dp(8);                    // 整条在画面内
        int margin = Math.max(navigationInsetBottom,
                Math.round(rootH - bottomPad - visualBottom));
        FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) controls.getLayoutParams();
        if (lp.bottomMargin != margin) {
            lp.bottomMargin = margin;
            controls.setLayoutParams(lp);
        }
    }

    /**
     * 标题栏位置。Pad/TV 沿用原顶部叠加；仅手机端：
     * 竖屏视频有上下黑边时，标题收成一行放到画面外黑边里、贴着画面顶上，
     * 不再压画面；横屏视频（或黑边不够）沿用顶部叠加。
     * 弹幕顶部同时下移到标题下方，不跟标题重叠（仅手机端传偏移）。
     */
    private void layoutTitleBar() {
        if (titleBar == null || root == null) return;
        FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) titleBar.getLayoutParams();
        if (padMode || tvMode) {
            int margin = Math.max(dp(24), titleTopInset + dp(8));
            if (isLandscapeFullscreen()) margin = Math.round(margin * 0.50f);
            if (lp.topMargin != margin) { lp.topMargin = margin; titleBar.setLayoutParams(lp); }
            return;
        }
        int rootW = root.getWidth(), rootH = root.getHeight();
        boolean outside = false;
        int videoTop = 0;
        if (!videoLandscape && rootW > 0 && rootH > 0) {
            float aspect = Math.max(0.3f, Math.min(0.99f, fusionAspect));
            float dispH = rootW / aspect;
            if (dispH < rootH) {
                videoTop = Math.round((rootH - dispH) / 2f);
                outside = videoTop >= dp(40);
            }
        }
        int margin, height, danmakuTop;
        if (outside) {
            /* 紧凑一行：底边贴画面顶上一点，尽量塞进黑边、不压画面；
               黑边太窄塞不下时贴状态栏下方，压得最少。 */
            height = dp(30);
            margin = Math.max(videoTop - dp(34), Math.max(dp(28), titleTopInset + dp(2)));
            danmakuTop = margin + dp(36);
            titleBar.setPadding(dp(18), dp(2), dp(16), dp(2));
            LinearLayout.LayoutParams tp = (LinearLayout.LayoutParams) title.getLayoutParams();
            if (tp.height != dp(26)) { tp.height = dp(26); title.setLayoutParams(tp); }
        } else {
            height = dp(70);
            margin = Math.max(dp(24), titleTopInset + dp(8));
            if (isLandscapeFullscreen()) margin = Math.round(margin * 0.50f);
            danmakuTop = margin + dp(58);
            titleBar.setPadding(dp(18), dp(12), dp(16), dp(10));
            LinearLayout.LayoutParams tp = (LinearLayout.LayoutParams) title.getLayoutParams();
            if (tp.height != dp(42)) { tp.height = dp(42); title.setLayoutParams(tp); }
        }
        if (lp.topMargin != margin || lp.height != height) {
            lp.topMargin = margin;
            lp.height = height;
            titleBar.setLayoutParams(lp);
        }
        if (danmakuView != null) danmakuView.setTopInsetPx(danmakuTop);
    }

    private void updateTitleVisibility() {
        if (titleBar == null) return;
        if (tvMode) {
            // 电视端标题只在按下确定键后短暂出现，平时不占画面
            titleBar.setVisibility(tvInfoShown ? View.VISIBLE : View.INVISIBLE);
            return;
        }
        /* Pad 融合态标题在右栏卡片里，舞台上再压一条只会重复；全屏恢复 */
        if (padMode && !fullscreenMode && !fusionFallback) {
            titleBar.setVisibility(View.INVISIBLE);
            return;
        }
        /* 竖屏也一样：标题跟着控件走，控件收起时画面要干净 */
        titleBar.setVisibility(controlsShown ? View.VISIBLE : View.INVISIBLE);
    }

    @Override public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        closeSpeedPanel();
        closeCastPanel();
        if (seeking) stopSeekPreview();
        updateControlLayout();
        layoutControls();
        root.requestApplyInsets();
        updateSystemBars();
        if (padMode && fusionOuter != null) fusionOuter.post(this::applyFusionLayout);
        if (seasonEnded) showSequelEnd(false);
    }

    /**
     * 手机「投到电视」：不是 Chromecast/DLNA，而是把「哪部剧、第几集、第几秒」
     * 推给同一账号下在线的电视端。电视端拿到后仍走它自己的 open-player（同一个
     * PlayerActivity），详情、选集、自动连播、预取全部复用，没有第二套播放器。
     */
    private void showCastDevices() {
        if (ContentMode.PRIVATE.equals(ContentMode.get(this).active())) {
            toast("私密内容暂不支持投屏，切回公开内容再试");
            return;
        }
        if (currentItem == null) return;
        final AccountService cloud = new AccountService(getApplicationContext(), store);
        if (!cloud.isLoggedIn()) { toast("登录后才能投屏"); return; }
        toast("正在找同一账号的电视…");
        worker.execute(() -> {
            JSONArray devices = new JSONArray();
            String error = null;
            try {
                JSONObject data = cloud.getJson("api/devices");
                JSONArray all = data.optJSONArray("devices");
                for (int i = 0; all != null && i < all.length(); i++) {
                    JSONObject device = all.optJSONObject(i);
                    if (device == null) continue;
                    // 电视和电脑都是「同一账号下可接投屏的设备」；手机自己不在列表里
                    String platform = device.optString("platform");
                    if (!"tv".equals(platform) && !"desktop".equals(platform)) continue;
                    if (!device.optBoolean("online")) continue;
                    devices.put(device);
                }
            } catch (Exception failure) {
                error = failure.getMessage() == null ? "网络异常" : failure.getMessage();
            }
            final JSONArray found = devices;
            final String failure = error;
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) return;
                if (failure != null) { toast("读取设备失败：" + failure); return; }
                if (found.length() == 0) {
                    toast("没有在线的电视/电脑：确认设备已打开并登录同一账号");
                    return;
                }
                showCastPanel(found, cloud);
            });
        });
    }

    /**
     * 投屏设备面板。
     *
     * <p>原来这里是 {@code AlertDialog.Builder#setItems}：白底、黑字、右下角一颗
     * 「取消」——在纯黑的播放画面里顶出一块直角白卡片，跟播放器其它面板完全两个世界。
     * 现在跟「选集」用同一套皮：深棕黑圆角面板 + 金色描边，贴在右下角同一个位置，
     * 每台设备一行 48dp 的圆角块，点空白处收起。</p>
     */
    private void showCastPanel(JSONArray devices, AccountService cloud) {
        closeCastPanel();
        closeEpisodes();
        closeSpeedPanel();
        revealControls();
        handler.removeCallbacks(hideControls);

        final int count = devices.length();

        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(dp(18), dp(18), dp(18), dp(16));
        GradientDrawable shell = background(0xF7242320, 12);
        shell.setStroke(dp(1), 0xFF796D53);
        panel.setBackground(shell);
        panel.setElevation(dp(18));
        panel.setClickable(true);

        TextView heading = label("投屏到设备", 20, Color.WHITE);
        heading.setTypeface(null, Typeface.BOLD);
        panel.addView(heading, new LinearLayout.LayoutParams(-1, dp(36)));

        TextView sub = label("同一账号下 " + count + " 台在线，选一台开始播", 12, 0xFFC9C4B8);
        panel.addView(sub, new LinearLayout.LayoutParams(-1, dp(30)));

        ScrollView scroll = new ScrollView(this);
        scroll.setVerticalScrollBarEnabled(false);
        LinearLayout list = new LinearLayout(this);
        list.setOrientation(LinearLayout.VERTICAL);
        for (int i = 0; i < count; i++) {
            final JSONObject device = devices.optJSONObject(i);
            if (device == null) continue;
            boolean pc = "desktop".equals(device.optString("platform"));
            String name = device.optString("name", pc ? "电脑" : "电视");

            LinearLayout row = new LinearLayout(this);
            row.setOrientation(LinearLayout.HORIZONTAL);
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setPadding(dp(12), 0, dp(12), 0);
            row.setBackground(background(0xFF373D40, 10));

            TextView title = label(name, 14, Color.WHITE);
            title.setSingleLine(true);
            title.setEllipsize(android.text.TextUtils.TruncateAt.END);
            row.addView(title, new LinearLayout.LayoutParams(0, -1, 1f));

            TextView tag = label(pc ? "电脑 · 在线" : "电视 · 在线", 11, 0xFF9AA3AC);
            LinearLayout.LayoutParams tagParams = new LinearLayout.LayoutParams(-2, -2);
            tagParams.leftMargin = dp(8);
            row.addView(tag, tagParams);

            row.setOnClickListener(v -> {
                closeCastPanel();
                castTo(device, cloud);
            });
            LinearLayout.LayoutParams rowParams = new LinearLayout.LayoutParams(-1, dp(48));
            rowParams.bottomMargin = dp(8);
            list.addView(row, rowParams);
        }
        scroll.addView(list);
        /* 设备多的时候面板不能长到屏幕上沿：最多露 4 行，剩下的在里面滚 */
        panel.addView(scroll, new LinearLayout.LayoutParams(-1, Math.min(count, 4) * dp(56) + dp(2)));

        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(dp(286), -2, Gravity.BOTTOM | Gravity.RIGHT);
        params.bottomMargin = navigationInsetBottom + dp(88);
        params.rightMargin = dp(13);

        castScrim = new View(this);
        castScrim.setOnClickListener(v -> closeCastPanel());
        root.addView(castScrim, new FrameLayout.LayoutParams(-1, -1));
        root.addView(panel, params);
        castPanel = panel;

        panel.setPivotX(dp(286));
        panel.setPivotY(dp(320));
        panel.setAlpha(0);
        panel.setScaleX(.72f);
        panel.setScaleY(.12f);
        panel.setTranslationY(dp(10));
        panel.animate().alpha(1).scaleX(1).scaleY(1).translationY(0).setDuration(300)
                .setInterpolator(new android.view.animation.PathInterpolator(.2f, .8f, .2f, 1f)).start();
    }

    private void closeCastPanel() {
        LinearLayout closing = castPanel;
        if (closing == null) return;
        castPanel = null;
        if (castScrim != null) {
            root.removeView(castScrim);
            castScrim = null;
        }
        closing.animate().alpha(0).scaleX(.72f).scaleY(.12f).translationY(dp(10)).setDuration(220)
                .withEndAction(() -> root.removeView(closing)).start();
    }

    private void castTo(JSONObject device, AccountService cloud) {
        if (device == null) return;
        final String name = device.optString("name",
                "desktop".equals(device.optString("platform")) ? "电脑" : "电视");
        final int episode = currentEpisode;
        long position = player == null ? 0 : player.getCurrentPosition();
        long duration = player == null ? 45000 : player.getDuration();
        JSONObject body = new JSONObject();
        try {
            body.put("deviceId", device.optString("id"));
            body.put("source", ContentMode.get(this).active());
            body.put("seriesId", currentId);
            body.put("title", currentItem == null ? "" : currentItem.optString("title"));
            body.put("cover", currentItem == null ? "" : currentItem.optString("cover"));
            body.put("episode", episode);
            body.put("position", position);
            body.put("duration", duration);
        } catch (Exception ignored) { }
        toast("正在投到 " + name + "…");
        worker.execute(() -> {
            try {
                cloud.postJson("api/devices/cast", body);
                runOnUiThread(() -> {
                    if (isFinishing() || isDestroyed()) return;
                    toast("已投到 " + name + " · 第 " + episode + " 集");
                    // 声音只从电视出：手机上先停住，用户还能接着点播放
                    if (player != null) player.pause();
                    revealControls();
                });
            } catch (Exception failure) {
                String message = failure.getMessage() == null ? "投屏失败" : failure.getMessage();
                runOnUiThread(() -> toast(message));
            }
        });
    }

    private void updateMiniProgress(long position, long duration) {
        miniProgressFraction = Math.max(0f, Math.min(1f, (float) position / duration));
        updateMiniProgressFill();
    }

    private void updateMiniProgressFill() {
        if (miniProgress == null || miniProgress.getWidth() == 0) return;
        FrameLayout.LayoutParams params = (FrameLayout.LayoutParams) miniProgressFill.getLayoutParams();
        int width = Math.round(miniProgress.getWidth() * miniProgressFraction);
        if (params.width != width) { params.width = width; miniProgressFill.setLayoutParams(params); }
    }

    private SeekBar visibleSeekBar() {
        return seekBar;
    }

    /**
     * 系统有没有关掉动画。ValueAnimator.areAnimatorsEnabled() 是 API 26 才有的，
     * Android 5.1 的老电视包上直接调用会 NoSuchMethodError —— 播放页第一次出控制条就崩。
     */
    private static boolean animatorsEnabled() {
        return Build.VERSION.SDK_INT < 26 || ValueAnimator.areAnimatorsEnabled();
    }

    private float[] miniToSeekGeometry(SeekBar target) {
        int[] miniPoint = new int[2];
        int[] seekPoint = new int[2];
        miniProgress.getLocationOnScreen(miniPoint);
        target.getLocationOnScreen(seekPoint);
        float miniCenterX = miniPoint[0] + miniProgress.getWidth() / 2f;
        float miniCenterY = miniPoint[1] + miniProgress.getHeight() / 2f;
        float seekCenterX = seekPoint[0] + target.getWidth() / 2f;
        float seekCenterY = seekPoint[1] + target.getHeight() / 2f;
        float trackWidth = target.getWidth() - target.getPaddingLeft() - target.getPaddingRight();
        return new float[]{seekCenterX - miniCenterX, seekCenterY - miniCenterY,
                Math.max(.08f, trackWidth / Math.max(1f, miniProgress.getWidth()))};
    }

    private void resetMiniTransform() {
        miniProgress.setTranslationX(0);
        miniProgress.setTranslationY(0);
        miniProgress.setScaleX(1);
        miniProgress.setScaleY(1);
    }

    private void showControlsTransition() {
        controlsShown = true;
        updateTitleVisibility();
        if (padMode) {
            /* Pad 没有进度条，迷你黄条无处可变：控件直接淡入，画面不留常驻进度条 */
            ++controlTransitionToken;
            controls.animate().cancel();
            miniProgress.animate().cancel();
            miniProgress.setVisibility(View.GONE);
            controls.setVisibility(View.VISIBLE);
            controls.setAlpha(0);
            controls.animate().alpha(1).setDuration(180).start();
            return;
        }
        int token = ++controlTransitionToken;
        controls.animate().cancel();
        miniProgress.animate().cancel();
        controls.setVisibility(View.VISIBLE);
        controls.setAlpha(0);
        SeekBar target = visibleSeekBar();
        target.setAlpha(0);
        miniProgress.setVisibility(View.VISIBLE);
        resetMiniTransform();
        miniProgress.post(() -> {
            if (token != controlTransitionToken || !controlsShown) return;
            updateMiniProgressFill();
            if (!animatorsEnabled()) {
                controls.setAlpha(1);
                target.setAlpha(1);
                miniProgress.setVisibility(View.GONE);
                return;
            }
            float[] geometry = miniToSeekGeometry(target);
            controls.animate().alpha(1).setDuration(230).start();
            miniProgress.animate().translationX(geometry[0]).translationY(geometry[1])
                    .scaleX(geometry[2]).scaleY(1.5f).setDuration(230)
                    .setInterpolator(new PathInterpolator(.2f, .75f, .2f, 1f))
                    .withEndAction(() -> {
                        if (token != controlTransitionToken || !controlsShown) return;
                        miniProgress.setVisibility(View.GONE);
                        resetMiniTransform();
                        target.setAlpha(1);
                    }).start();
        });
    }

    private void concealControls() {
        if (tvMode) return;
        if (seasonEnded) return;
        if (!controlsShown) return;
        controlsShown = false;
        updateTitleVisibility();
        if (padMode) {
            ++controlTransitionToken;
            handler.removeCallbacks(hideControls);
            handler.removeCallbacks(hideCenterToggle);
            centerToggle.setVisibility(View.GONE);
            controls.animate().cancel();
            miniProgress.animate().cancel();
            miniProgress.setVisibility(View.GONE);
            controls.animate().alpha(0).setDuration(180)
                    .withEndAction(() -> {
                        if (!controlsShown) {
                            controls.setVisibility(View.INVISIBLE);
                            controls.setAlpha(1);
                        }
                    }).start();
            return;
        }
        int token = ++controlTransitionToken;
        handler.removeCallbacks(hideControls);
        handler.removeCallbacks(hideCenterToggle);
        centerToggle.setVisibility(View.GONE);
        controls.animate().cancel();
        miniProgress.animate().cancel();
        controls.setVisibility(View.VISIBLE);
        controls.setAlpha(1);
        SeekBar target = visibleSeekBar();
        target.setAlpha(0);
        miniProgress.setVisibility(View.VISIBLE);
        miniProgress.post(() -> {
            if (token != controlTransitionToken || controlsShown) return;
            updateMiniProgressFill();
            float[] geometry = miniToSeekGeometry(target);
            miniProgress.setTranslationX(geometry[0]);
            miniProgress.setTranslationY(geometry[1]);
            miniProgress.setScaleX(geometry[2]);
            miniProgress.setScaleY(1.5f);
            if (!animatorsEnabled()) {
                resetMiniTransform();
                controls.setVisibility(View.INVISIBLE);
                target.setAlpha(1);
                miniProgress.setVisibility(View.GONE);
                return;
            }
            controls.animate().alpha(0).setDuration(180).start();
            miniProgress.animate().translationX(0).translationY(0).scaleX(1).scaleY(1)
                    .setDuration(220).setInterpolator(new PathInterpolator(.2f, .75f, .2f, 1f))
                    .withEndAction(() -> {
                        if (token != controlTransitionToken || controlsShown) return;
                        controls.setVisibility(View.INVISIBLE);
                        controls.setAlpha(1);
                        target.setAlpha(1);
                        /* 收起后连那条细黄线也收掉：控件不在时画面上什么都不留 */
                        miniProgress.setVisibility(View.GONE);
                    }).start();
        });
    }

    private void revealControls() {
        if (controls == null) return;
        if (tvMode) { showTvInfo(); return; }
        if (!controlsShown) showControlsTransition();
        else controls.setVisibility(View.VISIBLE);
        updateTitleVisibility();
        if (!padMode && centerToggle != null && loading.getVisibility() != View.VISIBLE && player != null && !player.isPlaying()) {
            centerToggle.setVisibility(View.VISIBLE);
            handler.removeCallbacks(hideCenterToggle);
            handler.postDelayed(hideCenterToggle, 3000);
        } else if (centerToggle != null) centerToggle.setVisibility(View.GONE);
        handler.removeCallbacks(hideControls);
        if (seasonEnded) { centerToggle.setVisibility(View.GONE); return; }
        if (!episodesOpen && !seeking && gestureMode != GESTURE_HOLD && speedPanel == null)
            handler.postDelayed(hideControls, 3000);
    }

    private final Runnable hideControls = () -> {
        if (tvMode) return;
        if (controls != null && !seasonEnded && !seeking && gestureMode != GESTURE_HOLD && speedPanel == null)
            concealControls();
    };
    private final Runnable hideCenterToggle = () -> { if (centerToggle != null) centerToggle.setVisibility(View.GONE); };

    private void toast(String text) {
        LinearLayout bubble = new LinearLayout(this);
        bubble.setGravity(Gravity.CENTER_VERTICAL);
        bubble.setPadding(dp(13), dp(9), dp(13), dp(9));
        GradientDrawable box = background(0xF42A2D30, 8);
        box.setStroke(dp(1), 0xFF52585A);
        bubble.setBackground(box);
        View dot = new View(this);
        dot.setBackground(background(YELLOW, 4));
        bubble.addView(dot, new LinearLayout.LayoutParams(dp(8), dp(8)));
        TextView label = label(text, 13, Color.WHITE);
        LinearLayout.LayoutParams labelParams = new LinearLayout.LayoutParams(-2, -2);
        labelParams.leftMargin = dp(8);
        bubble.addView(label, labelParams);
        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(-2, -2, Gravity.TOP | Gravity.CENTER_HORIZONTAL);
        params.topMargin = dp(32);
        root.addView(bubble, params);
        bubble.setAlpha(0);
        bubble.setTranslationY(-dp(12));
        bubble.animate().alpha(1).translationY(0).setDuration(220).start();
        handler.postDelayed(() -> bubble.animate().alpha(0).translationY(-dp(12)).setDuration(220)
                .withEndAction(() -> root.removeView(bubble)).start(), 2800);
    }

    private void saveProgress(boolean completed) {
        if (player == null || currentId == null || currentSource == null || player.getDuration() <= 0) return;
        try {
            JSONObject value = new JSONObject();
            value.put("id", currentId);
            value.put("episode", currentEpisode);
            value.put("episodeCount", episodes == null ? 0 : episodes.length());
            value.put("title", currentItem.optString("title"));
            value.put("cover", currentItem.optString("cover"));
            value.put("position", player.getCurrentPosition());
            value.put("duration", player.getDuration());
            value.put("completed", completed || player.getPlaybackState() == Player.STATE_ENDED);
            store.recordProgress(value);
            lastSaved = System.currentTimeMillis();
        } catch (Exception ignored) { }
    }

    /* issue #42 进度云同步：整包 pull→合并→push 不能实时走（每秒全量读写
       后端 JSON、多设备易冲突），播放中节流 30 秒，暂停/切集/退后台强制补。
       未登录/关后端静默失败，下个周期重试，不打扰播放。 */
    private void syncProgressToCloud(boolean force) {
        long now = System.currentTimeMillis();
        if (!force && now - lastCloudSyncAt < 30_000) return;
        if (force && now - lastCloudSyncAt < 3_000) return;
        if (cloudSyncing) return;
        lastCloudSyncAt = now;
        cloudSyncing = true;
        try {
            worker.execute(() -> {
                try {
                    if (cloudAccount == null)
                        cloudAccount = new AccountService(getApplicationContext(), store);
                    if (cloudAccount.isLoggedIn()) cloudAccount.sync();
                } catch (Exception ignored) {
                } finally {
                    cloudSyncing = false;
                }
            });
        } catch (Exception e) {
            cloudSyncing = false;
        }
    }

    @Override protected void onPause() {
        /* 画中画（Pad/手机）：进 PiP 也会走 onPause，但小窗里要继续播——
           只存进度，不暂停播放器/弹幕/融合页。pipActive 在点按钮时已置位，
           isInPictureInPictureMode 兜系统侧触发的情形。 */
        boolean inPip = !tvMode && (pipActive
                || (Build.VERSION.SDK_INT >= 26 && isInPictureInPictureMode()));
        foreground = inPip;
        if (padMode && fusionWeb != null && !inPip) fusionWeb.onPause();
        if (padEpisodeHint != null) padEpisodeHint.setVisibility(View.GONE);
        cancelPrefetch();
        switching = false;
        mediaLayer.animate().cancel();
        incoming.animate().cancel();
        mediaLayer.setTranslationY(0);
        incoming.setVisibility(View.GONE);
        handler.removeCallbacks(longPress);
        handler.removeCallbacks(singleTap);
        dragging = false;
        gestureMode = GESTURE_PENDING;
        if (speedHoldActive && !speedLocked) applyPlaybackSpeed(manualSpeed);
        speedHoldActive = false;
        closeSpeedPanel();
        closeCastPanel();
        closeDanmakuPanel();
        stopSeekPreview();
        if (danmakuView != null && !inPip) danmakuView.setAnimating(false);
        if (player != null) { saveProgress(false); syncProgressToCloud(true); if (!inPip) player.pause(); }
        super.onPause();
    }

    @Override protected void onStart() {
        super.onStart();
        /* 重新可见（点小窗回应用/熄屏亮屏）：叉掉判定作废 */
        stoppedInPip = false;
    }

    @Override protected void onStop() {
        super.onStop();
        foreground = false;
        if (danmakuView != null) danmakuView.setAnimating(false);
        if (player != null) { saveProgress(false); syncProgressToCloud(true); player.pause(); }
        if (tvMode) return;
        if (pipActive) {
            /* 还在 PiP 就被 stop：多半是叉了小窗（modeChanged(false) 随后到），
               先暂停止声，确认后 finish。熄屏等情形 onStart 会清掉标记。 */
            stoppedInPip = true;
        } else if (pipExitPending) {
            /* 已退 PiP 又没等到 onResume 却等到 onStop：是叉掉不是回应用，
               直接停播放并 finish，别留后台声音。 */
            pipExitPending = false;
            killPlaybackAndFinish();
        }
    }

    /* PiP 叉掉：存进度、停主播放器（stop 后 onDestroy 不寄存、直接 release），
       standby/preview 一并停，finish 掉播放页。 */
    private void killPlaybackAndFinish() {
        if (player != null) {
            saveProgress(false);
            try { player.pause(); player.stop(); } catch (Throwable ignored) { }
        }
        if (standbyPlayer != null) {
            try { standbyPlayer.pause(); standbyPlayer.stop(); } catch (Throwable ignored) { }
        }
        stopSeekPreview();
        finish();
    }

    @Override protected void onResume() {
        super.onResume();
        /* 点小窗回应用：退 PiP 是回前台继续播，不是叉掉 */
        pipExitPending = false;
        stoppedInPip = false;
        foreground = true;
        if (padMode && fusionWeb != null) fusionWeb.onResume();
        updateSystemBars();
        if (danmakuView != null && player != null) danmakuView.setAnimating(player.isPlaying());
        maybePrepareNext();
    }

    /* ================= 画中画（Pad/手机） =================
       manifest supportsPictureInPicture 写在 pad/mobile 源集，TV 不进 PiP。
       Pad 进 PiP 时舞台撑满小窗、融合 WebView 藏起（applyFusionLayout 按
       pipActive 走全屏同款几何）；手机小窗只留画面。点小窗回前台后按原
       融合/全屏状态复原。
       不做 onUserLeaveHint 自动进 PiP：Gy 只要求按钮触发，按 Home 就该回桌面。 */
    private void enterPip() {
        if (tvMode || pipActive) return;
        if (Build.VERSION.SDK_INT < 26
                || !getPackageManager().hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) {
            toast("这台设备不支持画中画");
            return;
        }
        /* 先关浮层再进 PiP：小窗里留着选集/投屏面板只会挡画面 */
        if (commentPanel != null) closeComments();
        if (danmakuPanel != null) closeDanmakuPanel();
        closeCastPanel();
        closeSpeedPanel();
        if (episodesOpen) closeEpisodes();
        if (padEpisodeHint != null) padEpisodeHint.setVisibility(View.GONE);
        pipActive = true;
        try {
            enterPictureInPictureMode(pipParams());
        } catch (Exception error) {
            pipActive = false;
            Log.w("HuangGuoPlayback", "enter PiP failed", error);
            toast("画中画打开失败");
        }
    }

    private PictureInPictureParams pipParams() {
        /* PiP 宽高比系统限制约 1:2.39 ~ 2.39:1，竖屏短剧 9:16 在限内；
           极端比例钳到边界，画面 FIT 居中不裁切。 */
        float aspect = Math.max(0.42f, Math.min(2.38f, fusionAspect));
        PictureInPictureParams.Builder builder = new PictureInPictureParams.Builder()
                .setAspectRatio(new Rational(Math.round(aspect * 100), 100));
        Rect rect = new Rect();
        if (root != null && root.getGlobalVisibleRect(rect) && !rect.isEmpty())
            builder.setSourceRectHint(rect);
        if (Build.VERSION.SDK_INT >= 31) builder.setSeamlessResizeEnabled(true);
        return builder.build();
    }

    @Override public void onPictureInPictureModeChanged(boolean inPip, Configuration configuration) {
        super.onPictureInPictureModeChanged(inPip, configuration);
        if (tvMode) return;
        boolean wasPip = pipActive;
        pipActive = inPip;
        if (inPip) {
            pipExitPending = false;
            stoppedInPip = false;
            /* 小窗只留画面：控件/标题/中心钮全收，舞台撑满（applyFusionLayout） */
            handler.removeCallbacks(hideControls);
            controlsShown = false;
            if (controls != null) controls.setVisibility(View.INVISIBLE);
            if (titleBar != null) titleBar.setVisibility(View.INVISIBLE);
            if (centerToggle != null) centerToggle.setVisibility(View.GONE);
            if (padEpisodeHint != null) padEpisodeHint.setVisibility(View.GONE);
            if (miniProgress != null) miniProgress.setVisibility(View.GONE);
        }
        if (fusionOuter != null) fusionOuter.post(this::applyFusionLayout);
        if (!inPip && wasPip) {
            if (stoppedInPip) {
                /* onStop 先到、modeChanged 后到：确认是叉掉小窗，杀播放退出 */
                stoppedInPip = false;
                killPlaybackAndFinish();
                return;
            }
            /* 还分不清回应用还是叉掉：等 onResume（回应用）或 onStop（叉掉）定性。
               先按回前台复原控件；若是叉掉，onStop 随即 finish，不留声音。 */
            pipExitPending = true;
            updateControlLayout();
            revealControls();
        }
    }

    private void handlePlayerBack() {
        if (padMode && studioHost != null) { closeStudioWorks(); return; }
        if (commentPanel != null) { closeComments(); return; }
        if (padMode && fusionDownloadSelecting && !fullscreenMode) {
            fusionDownloadSelecting = false;
            evalFusion("window.fusionExitDownload && window.fusionExitDownload()");
            return;
        }
        if (danmakuPanel != null) { closeDanmakuPanel(); return; }
        if (padMode) {
            /* Pad 返回链严格逐级：浮层（评论/下载选集/弹幕/投屏/倍速/选集）
               先关浮层 → 全屏先退回融合半屏 → 半屏才退出回详情。
               手机端全屏时一记返回同时关面板+退全屏，Pad 不沿用。 */
            if (castPanel != null) { closeCastPanel(); return; }
            if (speedPanel != null) { closeSpeedPanel(); return; }
            if (episodesOpen) { closeEpisodes(); return; }
            if (fullscreenMode) { setFullscreenMode(false); return; }
            finish();
            return;
        }
        if (tvMode) {
            /* 面板 / 控件条先收，再退播放器 */
            if (tvEpPanel != null) { closeTvEpisodes(); showTvBar(); return; }
            if (tvBarShown) { hideTvBar(); return; }
            confirmExitPlayback();
            return;
        }
        if (fullscreenMode) {
            if (castPanel != null) closeCastPanel();
            if (speedPanel != null) closeSpeedPanel();
            if (episodesOpen) closeEpisodes();
            setFullscreenMode(false);
        } else if (castPanel != null) closeCastPanel();
        else if (speedPanel != null) closeSpeedPanel();
        else if (episodesOpen) closeEpisodes();
        else finish();
    }

    /* ================= 电视端：只有遥控器 =================
       上 / 下 = 上一集 / 下一集
       左 / 右 = 后退 / 前进 10 秒（按住连发）
       确定    = 播放/暂停，顺便把标题浮现 3 秒
       返回    = 弹确认，确认后才退出
       画面上不常驻任何东西：控件栏、底部进度条都不要，只在按键后浮 3 秒标题。 */


    /* ================= 电视端：暂停后的控件条 =================
       播放中方向键仍是「左右拖进度 / 上下切集」，不弹控件；
       一旦暂停，方向键改为在控件条里走，确定键执行。 */

    /* 电视控件 redesign3（Gy 拍板）：5 项纯图标胶囊——播放/暂停、选集、
       倍速（仪表盘+数值）、弹幕、评论。上一集/下一集去掉，上下键/频道键切集保留；
       无字体标签；焦点不要框框（Gy 2026-12-16）：选中整体放大+加粗+提亮，
       未选中带一点透明。 */
    private final class TvBarItem extends View {
        final int kind;
        boolean focused;
        boolean playing;
        boolean danmaku;
        float speed = 1f;
        boolean locked;
        private final java.util.Map<Integer, android.graphics.Bitmap> cache = new java.util.HashMap<>();
        TvBarItem(int kind) { super(PlayerActivity.this); this.kind = kind; }
        /** 与手机同源图标资源画到电视条：统一规格/纯白，焦点态也保持白色。 */
        private android.graphics.Bitmap iconBitmap(int res, int widthPx, int heightPx) {
            int key = res;
            android.graphics.Bitmap bmp = cache.get(key);
            if (bmp != null) return bmp;
            android.graphics.drawable.Drawable d = getResources().getDrawable(res, null).mutate();
            d.setTint(Color.WHITE);
            bmp = android.graphics.Bitmap.createBitmap(widthPx, heightPx, android.graphics.Bitmap.Config.ARGB_8888);
            Canvas c = new Canvas(bmp);
            d.setBounds(0, 0, widthPx, heightPx);
            d.draw(c);
            cache.put(key, bmp);
            return bmp;
        }
        @Override protected void onDraw(Canvas canvas) {
            super.onDraw(canvas);
            float u = getResources().getDisplayMetrics().density;
            float cx = getWidth() / 2f;
            float cy = getHeight() / 2f;
            int main = Color.WHITE;
            int size = Math.round(44 * u);
            int res;
            switch (kind) {
                case 0: res = playing ? R.drawable.player_pause : R.drawable.player_play; break;
                case 1: res = R.drawable.player_episodes; break;
                case 2: res = speedIconResource(locked ? 2f : speed); break;
                case 3: res = danmaku ? R.drawable.player_danmaku_on : R.drawable.player_danmaku_off; break;
                default: res = R.drawable.player_comment; break;
            }
            if (res != 0) {
                /* 倍速横排文字图按 384x144 画布比例加宽，字高与整行一样大 */
                int width = kind == 2 ? Math.round(117 * u) : size;
                android.graphics.Bitmap bmp = iconBitmap(res, width, size);
                float x = cx - width / 2f, y = cy - size / 2f;
                canvas.drawBitmap(bmp, x, y, null);
                if (focused) {
                    /* 选中加粗：同图四向微偏移叠画一遍，笔画变粗又不糊形 */
                    float o = 0.8f * u;
                    canvas.drawBitmap(bmp, x - o, y, null);
                    canvas.drawBitmap(bmp, x + o, y, null);
                    canvas.drawBitmap(bmp, x, y - o, null);
                    canvas.drawBitmap(bmp, x, y + o, null);
                }
            }
            if (kind == 2 && (res == 0 || locked)) {
                Paint text = new Paint(Paint.ANTI_ALIAS_FLAG);
                text.setColor(main);
                text.setTypeface(Typeface.DEFAULT_BOLD);
                text.setTextAlign(Paint.Align.CENTER);
                if (locked) {
                    text.setTextSize(11 * u);
                    canvas.drawText("锁", cx, cy + 20 * u, text);
                } else {
                    text.setTextSize(20 * u);
                    Paint.FontMetrics fm = text.getFontMetrics();
                    canvas.drawText(speedLabel(speed), cx, cy - (fm.ascent + fm.descent) / 2f, text);
                }
            }
        }
    }

    private void buildTvBar() {
        if (!tvMode || tvBar != null) return;
        tvBar = new LinearLayout(this);
        tvBar.setOrientation(LinearLayout.HORIZONTAL);
        tvBar.setGravity(Gravity.CENTER);
        tvBar.setPadding(dp(16), dp(8), dp(16), dp(8));
        GradientDrawable capsule = background(0x66292720, 38);
        capsule.setStroke(dp(1), 0xFF796D53);
        tvBar.setBackground(capsule);
        tvBar.setElevation(dp(12));
        String[] descriptions = {"播放或暂停", "选集", "播放倍速", "弹幕设置", "本集评论"};
        for (int i = 0; i < descriptions.length; i++) {
            final int index = i;
            TvBarItem item = new TvBarItem(i);
            item.setContentDescription(descriptions[i]);
            item.setClickable(true);
            item.setOnClickListener(v -> tvBarAction(index));
            LinearLayout.LayoutParams itemParams = new LinearLayout.LayoutParams(dp(i == 2 ? 124 : 84), dp(60));
            itemParams.setMargins(dp(4), 0, dp(4), 0);
            tvBar.addView(item, itemParams);
            tvBarItems.add(item);
        }
        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
        params.bottomMargin = navigationInsetBottom + dp(46);
        root.addView(tvBar, params);
        tvBar.setVisibility(View.GONE);
        /* 时间文本放进度条右边，只在控件条唤出期间可见 */
        tvTime = label("", 15, Color.WHITE);
        tvTime.setGravity(Gravity.CENTER_VERTICAL | Gravity.RIGHT);
        tvTime.setIncludeFontPadding(false);
        tvTime.setVisibility(View.GONE);
        FrameLayout.LayoutParams timeParams = new FrameLayout.LayoutParams(dp(122), dp(24),
                Gravity.BOTTOM | Gravity.RIGHT);
        timeParams.rightMargin = dp(28);
        timeParams.bottomMargin = dp(8);
        root.addView(tvTime, timeParams);
        paintTvBar();
    }

    private void paintTvBar() {
        for (int i = 0; i < tvBarItems.size(); i++) {
            TvBarItem item = tvBarItems.get(i);
            boolean on = i == tvBarIndex;
            item.focused = on;
            item.playing = player != null && player.isPlaying();
            item.danmaku = danmakuOn;
            item.speed = manualSpeed;
            item.locked = speedLocked;
            /* 选中不要框：整体变大+加粗（onDraw 叠画）+全亮，未选中带一点透明 */
            item.setBackground(null);
            item.setAlpha(on ? 1f : 0.55f);
            item.setScaleX(on ? 1.18f : 1f);
            item.setScaleY(on ? 1.18f : 1f);
            item.invalidate();
        }
    }

    private void showTvBar() {
        if (tvBar == null) return;
        if (!tvBarShown) {
            tvBarIndex = 0;
            tvBarShown = true;
            paintTvBar();
            tvBar.setVisibility(View.VISIBLE);
            tvBar.setAlpha(0f);
            tvBar.animate().alpha(1f).setDuration(150).start();
        }
        /* 暂停时把进度线一起放出来：这时候用户需要知道播到哪儿 */
        if (miniProgress != null && miniProgress.getVisibility() != View.VISIBLE) {
            resetMiniTransform();
            miniProgress.setVisibility(View.VISIBLE);
            miniProgress.post(this::updateMiniProgressFill);
        }
        if (centerToggle != null && player != null && !player.isPlaying()) {
            centerToggle.setVisibility(View.VISIBLE);
        }
        if (tvTime != null) {
            tvTime.setText(player != null && player.getDuration() > 0
                    ? clock(player.getCurrentPosition()) + " / " + clock(player.getDuration()) : "");
            tvTime.setVisibility(View.VISIBLE);
        }
        tvInfoShown = true;
        handler.removeCallbacks(hideTvInfo);
        updateTitleVisibility();
        armTvBarTimeout();
    }

    /* 控件条没人动就自己收：遥控器上按完一下常常就放在那儿，
       一直挂着既挡画面、又让人以为是在选集面板里。 */
    private final Runnable hideTvBarIdle = () -> {
        if (tvMode && tvBarShown && tvEpPanel == null && danmakuPanel == null && commentPanel == null) hideTvBar();
    };

    private void armTvBarTimeout() {
        handler.removeCallbacks(hideTvBarIdle);
        if (tvBarShown) handler.postDelayed(hideTvBarIdle, 8000);
    }

    private void hideTvBar() {
        tvBarShown = false;
        handler.removeCallbacks(hideTvBarIdle);
        if (tvBar != null) tvBar.setVisibility(View.GONE);
        if (miniProgress != null) miniProgress.setVisibility(View.GONE);
        if (centerToggle != null) centerToggle.setVisibility(View.GONE);
        if (tvTime != null) tvTime.setVisibility(View.GONE);
        tvInfoShown = false;
        handler.removeCallbacks(hideTvInfo);
        updateTitleVisibility();
    }

    private void tvBarAction(int index) {
        armTvBarTimeout();
        switch (index) {
            case 0:
                tvTogglePlay();
                paintTvBar();
                break;
            case 1:
                showTvEpisodes();
                break;
            case 2: {
                float[] speeds = {1f, 1.25f, 1.5f, 2f, 3f, .5f, .75f};
                int at = 0;
                for (int i = 0; i < speeds.length; i++) if (Math.abs(speeds[i] - manualSpeed) < .01f) at = i;
                manualSpeed = speeds[(at + 1) % speeds.length];
                if (danmakuPrefs != null) danmakuPrefs.edit().putFloat("speed", manualSpeed).apply();
                applyPlaybackSpeed(manualSpeed);
                paintTvBar();
                showTvInfo();
                break;
            }
            case 3:
                /* 面板开在控件条上面会打架：先收条，再弹板 */
                hideTvBar();
                showDanmakuPanel();
                break;
            case 4:
                hideTvBar();
                toggleComments();
                break;
            default:
                break;
        }
    }

    private boolean tvBarKey(int code) {
        armTvBarTimeout();
        if (code == android.view.KeyEvent.KEYCODE_DPAD_LEFT) {
            if (tvBarIndex > 0) { tvBarIndex--; paintTvBar(); }
        } else if (code == android.view.KeyEvent.KEYCODE_DPAD_RIGHT) {
            if (tvBarIndex < tvBarItems.size() - 1) { tvBarIndex++; paintTvBar(); }
        } else if (code == android.view.KeyEvent.KEYCODE_DPAD_CENTER
                || code == android.view.KeyEvent.KEYCODE_ENTER
                || code == android.view.KeyEvent.KEYCODE_NUMPAD_ENTER) {
            tvBarAction(tvBarIndex);
        }
        return true;
    }

    /* ---------------- 选集：和详情页一样 20 集一组 ---------------- */

    private void showTvEpisodes() {
        if (episodes == null || episodes.length() == 0 || isAiQueue()) { toast("当前作品没有选集"); return; }
        hideTvBar();
        closeTvEpisodes();
        tvEpGroup = Math.max(0, (currentEpisode - 1) / TV_EP_PAGE);
        tvEpFocusArea = 1;   /* 打开先落在当前集那一格，不用再按一次下 */
        openTvEpPanel();
    }

    /* 面板只建一次：切分组只换网格内容，不整块拆了重挂。
       原来是每次切组 removeView + addView + 重新播入场动画，看起来就跟「重新打开」一样闪。 */
    private void openTvEpPanel() {
        tvEpGroups.clear();
        tvEpCells.clear();
        tvEpDropOpen = false;

        FrameLayout shell = new FrameLayout(this);
        shell.setElevation(dp(24));

        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(dp(22), dp(18), dp(22), dp(18));
        GradientDrawable bg = background(0xF216181B, 20);
        bg.setStroke(dp(1), 0x33FFFFFF);
        panel.setBackground(bg);
        panel.setClickable(true);
        shell.addView(panel, new FrameLayout.LayoutParams(-2, -2));

        int total = episodes.length();
        int groups = (total + TV_EP_PAGE - 1) / TV_EP_PAGE;

        TextView head = label("选集", 24, Color.WHITE);
        head.setTypeface(null, Typeface.BOLD);
        LinearLayout headRow = new LinearLayout(this);
        headRow.setGravity(Gravity.CENTER_VERTICAL);
        headRow.addView(head, new LinearLayout.LayoutParams(-2, -2));
        tvEpSub = label("", 14, 0xFFC9C4B8);
        LinearLayout.LayoutParams subParams = new LinearLayout.LayoutParams(-2, -2);
        subParams.leftMargin = dp(10);
        headRow.addView(tvEpSub, subParams);
        panel.addView(headRow, new LinearLayout.LayoutParams(-1, dp(38)));

        tvEpTrigger = null;
        tvEpDrop = null;
        tvEpDropRows = 0;
        /* 网格和下拉放同一个 FrameLayout：下拉盖在网格上半透明浮出，
           两者都在面板边界内，不靠 setClipChildren(false) 越界绘制。 */
        FrameLayout epBody = new FrameLayout(this);
        LinearLayout dropView = null;

        if (groups > 1) {
            /* 分组不再排成一长排：几十组横着摆，遥控器按到后面几组焦点就跑出屏了。
               改成「当前区间 ▾」一颗按钮，按一下才把分组弹出来，上下选中即收回。 */
            LinearLayout triggerRow = new LinearLayout(this);
            triggerRow.setGravity(Gravity.CENTER_VERTICAL);
            tvEpTrigger = label("", 15, Color.WHITE);
            tvEpTrigger.setGravity(Gravity.CENTER);
            tvEpTrigger.setClickable(true);
            tvEpTrigger.setOnClickListener(v -> {
                if (tvEpDropOpen) closeTvDrop(); else openTvDrop();
            });
            triggerRow.addView(tvEpTrigger, new LinearLayout.LayoutParams(dp(150), dp(42)));
            panel.addView(triggerRow, new LinearLayout.LayoutParams(-1, dp(50)));

            /*
             * 下拉固定 5 行 slot，就地换文字 —— 不再用 ScrollView 滚动。
             * 老做法把几十组全塞进 ScrollView 再 scrollTo，配合面板的
             * setClipChildren(false) + elevation，滚出顶部的项（1-20、21-40）
             * 不被裁剪，画到下拉框外面一直往上顶。改成窗口平移：屏幕上永远只有
             * 5 行、不越界，滚动条没有机会把内容甩出边界。
             */
            int rows = Math.min(groups, 5);
            tvEpDropRows = rows;
            dropView = new LinearLayout(this);
            dropView.setOrientation(LinearLayout.VERTICAL);
            dropView.setPadding(dp(5), dp(5), dp(5), dp(5));
            GradientDrawable dropBg = background(0xFF1B2028, 14);
            dropBg.setStroke(dp(1), 0x55FFFFFF);
            dropView.setBackground(dropBg);
            for (int r = 0; r < rows; r++) {
                TextView item = label("", 15, Color.WHITE);
                item.setGravity(Gravity.CENTER);
                item.setClickable(true);
                item.setOnClickListener(v -> {
                    Object tag = v.getTag();
                    if (tag instanceof Integer) { tvEpDropIndex = (Integer) tag; applyTvDrop(); }
                });
                LinearLayout.LayoutParams itemParams = new LinearLayout.LayoutParams(-1, dp(40));
                itemParams.setMargins(dp(2), dp(2), dp(2), dp(2));
                dropView.addView(item, itemParams);
                tvEpGroups.add(item);
            }
            dropView.setVisibility(View.GONE);
        }

        tvEpGrid = new android.widget.GridLayout(this);
        tvEpGrid.setColumnCount(8);
        for (int i = 0; i < TV_EP_PAGE; i++) {
            TextView cell = label("", 16, Color.WHITE);
            cell.setGravity(Gravity.CENTER);
            cell.setClickable(true);
            cell.setOnClickListener(v -> {
                Object tag = v.getTag();
                if (tag instanceof Integer) playTvEpisode((Integer) tag);
            });
            android.widget.GridLayout.LayoutParams cellParams = new android.widget.GridLayout.LayoutParams();
            cellParams.width = dp(88); cellParams.height = dp(58);
            cellParams.setMargins(dp(4), dp(4), dp(4), dp(4));
            tvEpGrid.addView(cell, cellParams);
            tvEpCells.add(cell);
        }
        epBody.addView(tvEpGrid, new FrameLayout.LayoutParams(-2, -2, Gravity.TOP | Gravity.LEFT));
        if (dropView != null) {
            FrameLayout.LayoutParams dropParams =
                    new FrameLayout.LayoutParams(dp(190), tvEpDropRows * dp(44) + dp(14));
            dropParams.gravity = Gravity.TOP | Gravity.LEFT;
            dropParams.leftMargin = dp(22);
            epBody.addView(dropView, dropParams);   /* 后加的盖在网格上面 */
            tvEpDrop = dropView;
        }
        panel.addView(epBody, new LinearLayout.LayoutParams(-2, -2));

        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(-2, -2, Gravity.CENTER);
        root.addView(shell, params);
        tvEpPanel = shell;

        fillTvEpPage();
        shell.setAlpha(0f);
        shell.setScaleX(.94f);
        shell.setScaleY(.94f);
        shell.animate().alpha(1f).scaleX(1f).scaleY(1f).setDuration(180).start();
    }

    /** 只换内容：副标题、触发按钮文字、20 个格子的集号，面板本身和它的位置都不动。 */
    private void fillTvEpPage() {
        if (episodes == null) return;
        int total = episodes.length();
        int start = tvEpGroup * TV_EP_PAGE;
        int end = Math.min(total, start + TV_EP_PAGE);
        tvEpPageCount = Math.max(0, end - start);
        if (tvEpSub != null) tvEpSub.setText("　共 " + total + " 集");
        if (tvEpTrigger != null) tvEpTrigger.setText(epRangeLabel(tvEpGroup, total) + "  ▾");
        for (int i = 0; i < tvEpCells.size(); i++) {
            TextView cell = tvEpCells.get(i);
            int index = start + i;
            if (index < end) {
                JSONObject item = episodes.optJSONObject(index);
                int number = item == null ? index + 1 : item.optInt("number", index + 1);
                cell.setText(String.valueOf(number));
                cell.setTag(number);
                cell.setVisibility(View.VISIBLE);
            } else {
                cell.setText("");
                cell.setTag(null);
                cell.setVisibility(View.INVISIBLE);
            }
        }
        tvEpIndex = (currentEpisode > start && currentEpisode <= end)
                ? currentEpisode - start - 1 : 0;
        paintTvEp();
    }

    private String epRangeLabel(int group, int total) {
        int from = group * TV_EP_PAGE + 1;
        int to = Math.min(total, (group + 1) * TV_EP_PAGE);
        return from + "-" + to;
    }

    private void paintTvEp() {
        if (tvEpTrigger != null) {
            boolean focused = tvEpFocusArea == 0 && !tvEpDropOpen;
            tvEpTrigger.setBackground(background(focused ? 0xFFFFFFFF : 0xFFC89B3C, 10));
            tvEpTrigger.setTextColor(focused ? 0xFF14181D : 0xFF231A06);
        }
        for (int r = 0; r < tvEpGroups.size(); r++) {
            TextView item = tvEpGroups.get(r);
            Object tag = item.getTag();
            int group = tag instanceof Integer ? (Integer) tag : -1;
            boolean on = group == tvEpGroup;
            boolean focused = tvEpDropOpen && group == tvEpDropIndex;
            item.setBackground(background(focused ? 0xFFFFFFFF : (on ? 0x33C89B3C : 0x00000000), 8));
            item.setTextColor(focused ? 0xFF14181D : (on ? 0xFFF3C669 : 0xFFE6E1D6));
        }
        for (int i = 0; i < tvEpCells.size(); i++) {
            TextView cell = tvEpCells.get(i);
            if (i >= tvEpPageCount) {
                cell.setBackgroundColor(Color.TRANSPARENT);
                continue;
            }
            Object tag = cell.getTag();
            boolean playing = tag instanceof Integer && (Integer) tag == currentEpisode;
            boolean focused = i == tvEpIndex && tvEpFocusArea == 1;
            cell.setBackground(background(focused ? 0xFFFFFFFF : (playing ? 0xFFC89B3C : 0x22FFFFFF), 10));
            cell.setTextColor(focused ? 0xFF14181D : (playing ? 0xFF231A06 : 0xFFFFFFFF));
            cell.setScaleX(focused ? 1.08f : 1f);
            cell.setScaleY(focused ? 1.08f : 1f);
        }
    }

    /* ---- 分组下拉：展开时只认上下 + 确定，左右键吃掉，别漏到快进/切集 ---- */

    private void openTvDrop() {
        if (tvEpDrop == null || tvEpGroups.isEmpty()) return;
        tvEpDropOpen = true;
        tvEpDropIndex = tvEpGroup;
        /* 让当前组落在窗口中间；不够一屏就顶到第 0 组 */
        int groups = groupCount();
        int half = tvEpDropRows / 2;
        tvEpDropWindow = Math.max(0, Math.min(tvEpGroup - half, groups - tvEpDropRows));
        fillTvDropWindow();
        tvEpDrop.setAlpha(0f);
        tvEpDrop.setVisibility(View.VISIBLE);
        tvEpDrop.animate().alpha(1f).setDuration(120).start();
        paintTvEp();
    }

    private int groupCount() {
        int total = episodes == null ? 0 : episodes.length();
        return total == 0 ? 0 : (total + TV_EP_PAGE - 1) / TV_EP_PAGE;
    }

    /** 把窗口里的 5 行就地换成对应分组的文字和组号，不新增 / 不滚动任何节点 */
    private void fillTvDropWindow() {
        int total = episodes == null ? 0 : episodes.length();
        for (int r = 0; r < tvEpGroups.size(); r++) {
            int group = tvEpDropWindow + r;
            TextView item = tvEpGroups.get(r);
            item.setText(group < groupCount() ? epRangeLabel(group, total) : "");
            item.setTag(group < groupCount() ? Integer.valueOf(group) : null);
        }
    }

    private void closeTvDrop() {
        if (tvEpDrop != null) {
            tvEpDrop.setVisibility(View.GONE);
            tvEpDrop.animate().cancel();
            tvEpDrop.setAlpha(1f);
        }
        tvEpDropOpen = false;
        paintTvEp();
    }

    private void moveTvDrop(int step) {
        int groups = groupCount();
        int next = tvEpDropIndex + step;
        if (next < 0 || next >= groups) return;
        tvEpDropIndex = next;
        /* 光标走出当前窗口就平移窗口，始终只保留 5 行在屏幕上 */
        if (next < tvEpDropWindow) tvEpDropWindow = next;
        else if (next >= tvEpDropWindow + tvEpDropRows) tvEpDropWindow = next - tvEpDropRows + 1;
        fillTvDropWindow();
        paintTvEp();
    }

    /** 选中分组：收回下拉、就地换网格，焦点落回触发按钮 */
    private void applyTvDrop() {
        if (tvEpGroups.isEmpty()) return;
        int groups = groupCount();
        tvEpGroup = Math.max(0, Math.min(tvEpDropIndex, groups - 1));
        closeTvDrop();
        tvEpFocusArea = 0;
        fillTvEpPage();
    }

    private void playTvEpisode(int number) {
        int total = episodes == null ? 0 : episodes.length();
        closeTvEpisodes();
        if (total > 0) {
            if (number == currentEpisode) { hideTvBar(); return; }
            Selection target = new Selection(currentItem, queueIndex, number);
            switchTo(target);
        }
    }

    private void closeTvEpisodes() {
        if (tvEpPanel != null) { root.removeView(tvEpPanel); tvEpPanel = null; }
        tvEpGroups.clear();
        tvEpCells.clear();
        tvEpSub = null;
        tvEpGrid = null;
        tvEpTrigger = null;
        tvEpDrop = null;
        tvEpDropOpen = false;
        tvEpPageCount = 0;
        tvEpFocusArea = 0;
    }

    private boolean tvEpKey(int code) {
        int columns = 8;
        boolean center = code == android.view.KeyEvent.KEYCODE_DPAD_CENTER
                || code == android.view.KeyEvent.KEYCODE_ENTER
                || code == android.view.KeyEvent.KEYCODE_NUMPAD_ENTER;

        /* 下拉展开：上下选分组，确定应用并收回。左右键也吃掉 —— 漏下去就变成快进/切集 */
        if (tvEpDropOpen) {
            if (code == android.view.KeyEvent.KEYCODE_DPAD_UP) { moveTvDrop(-1); return true; }
            if (code == android.view.KeyEvent.KEYCODE_DPAD_DOWN) { moveTvDrop(1); return true; }
            if (center) { applyTvDrop(); return true; }
            return true;
        }

        /* 焦点在触发按钮上：确定 = 弹下拉，下 = 进集数网格 */
        if (tvEpFocusArea == 0) {
            if (center) { openTvDrop(); return true; }
            if (code == android.view.KeyEvent.KEYCODE_DPAD_DOWN) {
                tvEpFocusArea = 1;
                paintTvEp();
            }
            return true;
        }

        if (code == android.view.KeyEvent.KEYCODE_DPAD_LEFT) {
            if (tvEpIndex > 0) tvEpIndex--;
        } else if (code == android.view.KeyEvent.KEYCODE_DPAD_RIGHT) {
            if (tvEpIndex < tvEpPageCount - 1) tvEpIndex++;
        } else if (code == android.view.KeyEvent.KEYCODE_DPAD_UP) {
            if (tvEpIndex >= columns) tvEpIndex -= columns;
            else if (tvEpTrigger != null) tvEpFocusArea = 0;
        } else if (code == android.view.KeyEvent.KEYCODE_DPAD_DOWN) {
            if (tvEpIndex + columns < tvEpPageCount) tvEpIndex += columns;
        } else if (center) {
            if (tvEpIndex >= 0 && tvEpIndex < tvEpPageCount) {
                Object tag = tvEpCells.get(tvEpIndex).getTag();
                if (tag instanceof Integer) playTvEpisode((Integer) tag);
            }
            return true;
        }
        paintTvEp();
        return true;
    }

    private void showTvInfo() {
        if (!tvMode) return;
        tvInfoShown = true;
        updateTitleVisibility();
        handler.removeCallbacks(hideTvInfo);
        handler.postDelayed(hideTvInfo, 3200);
    }

    private void tvTogglePlay() {
        if (player == null) return;
        boolean next = !player.getPlayWhenReady();
        player.setPlayWhenReady(next);
        if (next) hideTvBar(); else showTvBar();
        showTvInfo();
    }

    private void tvSwitchEpisode(int direction) {
        if (switching) return;
        Selection item = adjacent(direction);
        if (item == null) {
            toast(direction > 0 ? "已经是最后一集" : "已经是第一集");
            return;
        }
        animateSwitch(item, direction);
        showTvInfo();
    }

    private void tvSeekBy(long delta) {
        if (player == null || player.getDuration() <= 0) return;
        long target = Math.max(0, Math.min(player.getDuration() - 1000, player.getCurrentPosition() + delta));
        player.seekTo(target);
        showTvInfo();
    }

    private void confirmExitPlayback() {
        if (exitDialog != null && exitDialog.isShowing()) return;
        exitDialog = VeyraDialog.confirm(this, "退出播放", "确定要退出当前剧集吗？",
                "退出", "继续观看", this::finish);
        exitDialog.setOnDismissListener(dialog -> exitDialog = null);
        exitDialog.show();
    }

    @Override public boolean dispatchKeyEvent(android.view.KeyEvent event) {
        if (tvMode) return dispatchTvKey(event);
        return super.dispatchKeyEvent(event);
    }

    private boolean dispatchTvKey(android.view.KeyEvent event) {
        int code = event.getKeyCode();
        int action = event.getAction();

        if (action == android.view.KeyEvent.ACTION_DOWN) {
            /* 本季看完的续作卡：卡片里没有可聚焦的按钮，遥控器确定键原本落到下面的
               「唤出控件条」，于是点了看着像没反应。这里直接接管：确定=播续作，返回=收卡。 */
            if (sequelOverlay != null) {
                if (code == android.view.KeyEvent.KEYCODE_BACK || code == android.view.KeyEvent.KEYCODE_ESCAPE) {
                    hideSequelEnd();
                    seasonEnded = false;
                    return true;
                }
                if (code == android.view.KeyEvent.KEYCODE_DPAD_CENTER
                        || code == android.view.KeyEvent.KEYCODE_ENTER
                        || code == android.view.KeyEvent.KEYCODE_NUMPAD_ENTER) {
                    if (event.getRepeatCount() == 0) playFirstSequel();
                    return true;
                }
                if (code == android.view.KeyEvent.KEYCODE_DPAD_UP || code == android.view.KeyEvent.KEYCODE_DPAD_DOWN
                        || code == android.view.KeyEvent.KEYCODE_DPAD_LEFT || code == android.view.KeyEvent.KEYCODE_DPAD_RIGHT) {
                    return true;   /* 别让方向键漏到背后的快进/切集 */
                }
            }
            /* 返回键必须排在面板前面：面板原来把 BACK 一起吃了，
               于是弹窗关不掉、人也退不出去。先收面板，再收控件条，都没有才走退出确认。 */
            if (code == android.view.KeyEvent.KEYCODE_BACK
                    || code == android.view.KeyEvent.KEYCODE_ESCAPE) {
                if (danmakuPanel != null) { closeDanmakuPanel(); showTvBar(); return true; }
                if (commentPanel != null) { closeComments(); showTvBar(); return true; }
                if (tvEpDropOpen) { closeTvDrop(); return true; }
                if (tvEpPanel != null) { closeTvEpisodes(); showTvBar(); return true; }
                if (tvBarShown) { hideTvBar(); return true; }
                return super.dispatchKeyEvent(event);
            }
            /* 弹幕设置 / 评论面板开着时，方向键和确认键交给系统做焦点导航。
               不交出去的话会被下面的「暂停时方向键弹控件条」和快进快退吃掉，
               面板里那些选项遥控器永远点不到。 */
            if (danmakuPanel != null || commentPanel != null) return super.dispatchKeyEvent(event);
            /* 选集面板 / 暂停控件条优先吃按键，别让方向键漏到下面的快进、切集 */
            if (tvEpPanel != null) return tvEpKey(code);
            if (tvBarShown) return tvBarKey(code);
            boolean paused = player != null && player.getPlaybackState() == Player.STATE_READY
                    && !player.getPlayWhenReady();
            boolean direction = code == android.view.KeyEvent.KEYCODE_DPAD_UP
                    || code == android.view.KeyEvent.KEYCODE_DPAD_DOWN
                    || code == android.view.KeyEvent.KEYCODE_DPAD_LEFT
                    || code == android.view.KeyEvent.KEYCODE_DPAD_RIGHT;
            /* 暂停时方向键用来选控件，不拖进度也不切集 */
            if (paused && direction) { showTvBar(); return true; }
            /* 遥控器「菜单」键：硬解 ⇄ 软解。绿屏/花屏片源用得上，不占任何常规按键。 */
            if (code == android.view.KeyEvent.KEYCODE_MENU || code == android.view.KeyEvent.KEYCODE_SETTINGS) {
                if (event.getRepeatCount() == 0) toggleDecoder();
                return true;
            }
            switch (code) {
                case android.view.KeyEvent.KEYCODE_DPAD_CENTER:
                case android.view.KeyEvent.KEYCODE_ENTER:
                case android.view.KeyEvent.KEYCODE_NUMPAD_ENTER:
                    /* 确定键只唤出控件条，不直接暂停：想暂停就在条上按「播放/暂停」。
                       以前一按就停，用户以为选错了东西。 */
                    if (event.getRepeatCount() == 0) showTvBar();
                    return true;
                case android.view.KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE:
                    /* 遥控器上那颗专门的播放/暂停键仍然直接控制播放 */
                    if (event.getRepeatCount() == 0) tvTogglePlay();
                    return true;
                case android.view.KeyEvent.KEYCODE_DPAD_UP:
                case android.view.KeyEvent.KEYCODE_CHANNEL_UP:
                case android.view.KeyEvent.KEYCODE_MEDIA_PREVIOUS:
                    if (event.getRepeatCount() == 0) tvSwitchEpisode(-1);
                    return true;
                case android.view.KeyEvent.KEYCODE_DPAD_DOWN:
                case android.view.KeyEvent.KEYCODE_CHANNEL_DOWN:
                case android.view.KeyEvent.KEYCODE_MEDIA_NEXT:
                    if (event.getRepeatCount() == 0) tvSwitchEpisode(1);
                    return true;
                case android.view.KeyEvent.KEYCODE_DPAD_LEFT:
                    tvSeekBy(-10_000L);
                    return true;
                case android.view.KeyEvent.KEYCODE_DPAD_RIGHT:
                    tvSeekBy(10_000L);
                    return true;
                default:
                    break;
            }
        }
        return super.dispatchKeyEvent(event);
    }

    @Override public void onBackPressed() {
        handlePlayerBack();
    }

    @Override protected void onDestroy() {
        destroyed = true;
        // 退出播放器即上传观看历史，别等回主界面 onResume（电视断电/杀进程会丢，issue #37）
        try {
            saveProgress(false);
            final AccountService cloud = new AccountService(getApplicationContext(), store);
            if (cloud.isLoggedIn()) {
                new Thread(() -> {
                    try { cloud.sync(); } catch (Exception ignored) { }
                }, "veyra-history-sync").start();
            }
        } catch (Throwable ignored) { }
        if (padMode && fusionWeb != null) {
            fusionWeb.stopLoading();
            fusionWeb.removeJavascriptInterface("FusionHost");
            if (fusionOuter != null) fusionOuter.removeView(fusionWeb);
            fusionWeb.destroy();
            fusionWeb = null;
        }
        fusionWorker.shutdownNow();
        if (sequelTask != null) sequelTask.cancel(true);
        ++loadToken;
        cancelPrefetch();
        stopSeekPreview();
        prefetchWorker.shutdownNow();
        danmakuWorker.shutdownNow();
        if (commentPanel != null) { commentPanel.destroy(); commentPanel = null; }
        if (Build.VERSION.SDK_INT >= 33 && backCallback != null)
            getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backCallback);
        handler.removeCallbacksAndMessages(null);
        worker.shutdownNow();
        if (player != null) {
            /* 正常退出就把它寄存下来：同一集三分钟内再进来直接接管，不用重建解码器。
               出过错、AI 队列、或是配置变更（转屏）则照旧释放。 */
            boolean keep = isFinishing() && !isChangingConfigurations()
                    && currentSource != null && !isAiQueue()
                    && player.getPlayerError() == null
                    && player.getPlaybackState() != Player.STATE_IDLE
                    /* 只有真出过画面才值得留：没出帧的多半是取流/解码有问题，
                       留着复用反而要等它 2.5 秒兜底，不如重新来一遍 */
                    && activeFirstFrame;
            if (keep) {
                try {
                    player.pause();
                    if (engineListener != null) player.removeListener(engineListener);
                    activeView.setPlayer(null);
                    PlayerKeeper.keep(player,
                            ContentMode.get(this).active() + "#" + cacheKey(currentId, currentEpisode),
                            currentSource, currentMime, player.getCurrentPosition(), activeFirstFrame, lastMedia);
                    player = null;
                } catch (Throwable error) {
                    Log.w("HuangGuoPlayback", "keep player failed", error);
                }
            }
            if (player != null) player.release();
        }
        super.onDestroy();
    }

    /* ================= Pad 融合页（档 C，仅 Form.isPad()） =================
     * 形态对齐桌面 06-player：左视频舞台 + 右等高详情卡 + 下方选集面板（24 集/组）
     * + 相关作品；竖屏剧舞台占满左栏高度、选集收进右栏滚动（桌面同理）；
     * 竖屏窗口/窄分屏上下堆叠。评论仍是原生右侧抽屉（420dp），弹幕仍飘在舞台上。
     * 右栏/选集/相关由 fusion.html 画（Pad assets 新增文件），与原生只经
     * FusionHost 桥通信：点集走原 switchTo（standby 预取/续播/进度上报全复用），
     * 下载直调 DownloadManager / NAS 转发链，不新增 MainActivity action。 */

    private float guessFusionAspect() {
        /* 首帧前先按内容猜舞台比例，视频尺寸一到 updateVideoGeometry 会纠正：
           漫剧多为横屏，其余短剧默认竖屏 9:16。 */
        String hint = String.valueOf(fusionDetail) + currentItem;
        return hint.contains("漫剧") ? 16f / 9f : 9f / 16f;
    }

    private WebView buildFusionWebView() {
        WebView web = new WebView(this);
        web.setBackgroundColor(0xFF0E1116);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true);
        web.getSettings().setAllowFileAccess(true);
        web.getSettings().setAllowFileAccessFromFileURLs(false);
        web.getSettings().setAllowUniversalAccessFromFileURLs(false);
        web.getSettings().setMediaPlaybackRequiresUserGesture(true);
        web.getSettings().setTextZoom(100);
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        web.setLongClickable(false);
        web.setHapticFeedbackEnabled(false);
        web.addJavascriptInterface(new FusionBridge(), "FusionHost");
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String url = request.getUrl() == null ? "" : request.getUrl().toString();
                return !url.startsWith("file:///android_asset/");
            }
            @Override public boolean onRenderProcessGone(WebView view,
                    android.webkit.RenderProcessGoneDetail detail) {
                /* 右栏渲染进程没了也不能拖垮播放：舞台撑满退回纯播放器 */
                Log.w("HuangGuo", "fusion webview render gone, fallback to plain player");
                fusionFallback = true;
                fusionReady = false;
                applyFusionLayout();
                updateControlLayout();
                updateTitleVisibility();
                return true;
            }
        });
        web.loadUrl(BuildConfig.UNIVERSAL ? "file:///android_asset/ui-pad/fusion.html"
                : "file:///android_asset/fusion.html");
        handler.postDelayed(() -> {
            if (!fusionReady && !fusionFallback && !destroyed) {
                Log.w("HuangGuo", "fusion page not ready in 5s, fallback to plain player");
                fusionFallback = true;
                applyFusionLayout();
                updateControlLayout();
                updateTitleVisibility();
            }
        }, 5000);
        return web;
    }

    /** 按窗口尺寸 + 视频比例算舞台矩形，并把同一组几何发给 fusion.html 对齐占位。 */
    private void applyFusionLayout() {
        if (!padMode || fusionOuter == null || root == null || fusionWeb == null) return;
        int outerW = fusionOuter.getWidth();
        int outerH = fusionOuter.getHeight();
        if (outerW <= 0 || outerH <= 0) {
            fusionOuter.post(this::applyFusionLayout);
            return;
        }
        float density = getResources().getDisplayMetrics().density;
        float winW = outerW / density;
        float winH = outerH / density;
        FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) root.getLayoutParams();
        if (fullscreenMode || fusionFallback || pipActive) {
            lp.width = -1;
            lp.height = -1;
            lp.leftMargin = 0;
            lp.topMargin = 0;
            root.setLayoutParams(lp);
            root.setClipToOutline(false);
            fusionWeb.setVisibility(View.GONE);
            fusionOuter.setBackgroundColor(Color.BLACK);
            return;
        }
        fusionWeb.setVisibility(View.VISIBLE);
        fusionOuter.setBackgroundColor(0xFF0E1116);
        root.setClipToOutline(true);
        float basePad = winW >= winH ? 16f : 12f;
        float padLeft = Math.max(basePad, fusionLeftInset / density + 8f);
        float padRight = Math.max(basePad, fusionRightInset / density + 8f);
        float padTop = Math.max(basePad, fusionTopInset / density + 8f);
        float padBottom = Math.max(basePad, fusionBottomInset / density + 8f);
        float availW = Math.max(200f, winW - padLeft - padRight);
        float availH = Math.max(200f, winH - padTop - padBottom);
        float gap = 14f;
        float aspect = Math.max(0.3f, Math.min(3f, fusionAspect));
        String mode;
        float stageW;
        float stageH;
        float stageX = padLeft;
        if (winW < winH || availW < 560f) {
            mode = "stack";
        } else if (aspect >= 1.05f) {
            mode = "below";
        } else {
            mode = "side";
            if (availW - availH * aspect - gap < 330f) mode = "stack";
        }
        if ("below".equals(mode)) {
            /* 横屏剧（桌面截图形态）：左视频 + 右等高详情卡，下方通栏选集 */
            stageW = Math.min(availW * 0.54f, 680f);
            stageH = stageW / aspect;
            float maxH = availH * 0.62f;
            if (stageH > maxH) { stageH = maxH; stageW = stageH * aspect; }
        } else if ("side".equals(mode)) {
            /* 竖屏剧：舞台占满左栏高度，右栏详情+选集+相关整列滚动 */
            stageH = availH;
            stageW = stageH * aspect;
        } else {
            /* 竖屏窗口 / 窄分屏：视频在上居中，详情选集在下滚动 */
            stageW = Math.min(availW, 600f);
            stageH = stageW / aspect;
            float maxH = availH * 0.54f;
            if (stageH > maxH) { stageH = maxH; stageW = stageH * aspect; }
            stageX = padLeft + (availW - stageW) / 2f;
        }
        lp.width = dp(stageW);
        lp.height = dp(stageH);
        lp.leftMargin = dp(stageX);
        lp.topMargin = dp(padTop);
        root.setLayoutParams(lp);
        if (fusionReady) {
            try {
                JSONObject geometry = new JSONObject()
                        .put("mode", mode)
                        .put("stageW", lp.width / density)
                        .put("stageH", lp.height / density)
                        /* padLeft 发页面边距不是舞台 X：stack 模式舞台居中靠 CSS
                           justify-self:center 对齐，右栏仍应满宽 */
                        .put("padLeft", padLeft)
                        .put("padTop", lp.topMargin / density)
                        .put("padRight", padRight)
                        .put("padBottom", padBottom)
                        .put("gap", gap);
                String script = "window.fusionGeometry && window.fusionGeometry(" + geometry + ")";
                if (!script.equals(fusionGeometrySent)) {
                    fusionGeometrySent = script;
                    evalFusion(script);
                }
            } catch (Exception ignored) { }
        }
    }

    private void evalFusion(String script) {
        if (!padMode || fusionWeb == null || destroyed) return;
        runOnUiThread(() -> {
            if (!destroyed && fusionWeb != null) fusionWeb.evaluateJavascript(script, null);
        });
    }

    private JSONObject fusionStateJson() {
        JSONObject state = new JSONObject();
        try {
            state.put("item", currentItem == null ? new JSONObject() : currentItem);
            state.put("detail", fusionDetail == null
                    ? (currentItem == null ? new JSONObject() : currentItem) : fusionDetail);
            state.put("episodes", episodes == null ? new JSONArray() : episodes);
            state.put("episode", currentEpisode);
            state.put("bookmarked", currentId != null && store.hasBookmark(currentId));
            state.put("danmakuOn", danmakuOn);
            state.put("privateMode", ContentMode.PRIVATE.equals(ContentMode.get(this).active()));
            state.put("aiQueue", isAiQueue());
            state.put("source", ContentMode.get(this).active());
            state.put("downloadForward", ContentMode.PRIVATE.equals(ContentMode.get(this).active())
                    && ProxySettings.mode(this) == ProxySettings.MODE_BACKEND);
        } catch (Exception ignored) { }
        return state;
    }

    private void pushFusionState() {
        if (!fusionReady) return;
        evalFusion("window.fusionState && window.fusionState(" + fusionStateJson() + ")");
    }

    private void pushFusionPlayback() {
        if (!padMode || !fusionReady) return;
        try {
            JSONObject playback = new JSONObject()
                    .put("episode", currentEpisode)
                    .put("bookmarked", currentId != null && store.hasBookmark(currentId))
                    .put("danmakuOn", danmakuOn)
                    .put("aiQueue", isAiQueue());
            evalFusion("window.fusionPlayback && window.fusionPlayback(" + playback + ")");
        } catch (Exception ignored) { }
    }

    /** 切集/连播/续作/AI 换作品后同步右栏；详情对不上当前剧时后台补拉。 */
    private void onFusionSelectionChanged(String id) {
        pushFusionPlayback();
        if (id == null || id.isEmpty()) return;
        if (fusionDetail == null || !id.equals(fusionDetail.optString("id"))) fetchFusionDetail(id);
    }

    private void fetchFusionDetail(String id) {
        fusionWorker.execute(() -> {
            try {
                JSONObject detail = repository.detail(id);
                detail.put("source", ContentMode.get(this).active());
                runOnUiThread(() -> {
                    if (destroyed || !id.equals(currentId)) return;
                    fusionDetail = detail;
                    JSONArray list = detail.optJSONArray("episodes");
                    if ((episodes == null || episodes.length() == 0) && list != null) episodes = list;
                    pushFusionState();
                    fetchFusionExtras();
                });
            } catch (Exception error) {
                Log.w("HuangGuo", "fusion detail failed: " + error.getMessage());
            }
        });
    }

    private void fetchFusionExtras() {
        if (!fusionReady || currentId == null) return;
        if (ContentMode.PRIVATE.equals(ContentMode.get(this).active())) return;
        final String id = currentId;
        final String title = currentItem == null ? "" : currentItem.optString("title");
        fusionWorker.execute(() -> {
            JSONObject extras = new JSONObject();
            try {
                extras.put("id", id);
                try { extras.put("related", repository.related(id, title).optJSONArray("items")); }
                catch (Exception ignored) { extras.put("related", new JSONArray()); }
                /* 出品方走 cast 里 duty=出品方（与手机/详情页现行实现一致），
                   旧 producer 接口已废弃不再调用。下发 studio{name,uid,encId,
                   avatar,intro}，融合页胶囊据 uid/encId 决定可不可点。 */
                try {
                    JSONArray actors = repository.cast(id).optJSONArray("actors");
                    JSONObject studio = null;
                    if (actors != null) {
                        for (int i = 0; i < actors.length(); i++) {
                            JSONObject actor = actors.optJSONObject(i);
                            if (actor != null && "出品方".equals(actor.optString("duty"))) {
                                studio = actor;
                                break;
                            }
                        }
                    }
                    extras.put("studio", studio == null ? JSONObject.NULL : studio);
                } catch (Exception ignored) { extras.put("studio", JSONObject.NULL); }
            } catch (Exception ignored) { }
            runOnUiThread(() -> {
                if (!destroyed && id.equals(currentId))
                    evalFusion("window.fusionExtras && window.fusionExtras(" + extras + ")");
            });
        });
    }

    /* ---- Pad 出品方作品抽屉：融合页胶囊可点后走这里（cast-works），
       形态对齐评论抽屉（右侧 420dp），点作品复用相关作品的换剧链。 ---- */
    private void closeStudioWorks() {
        if (studioHost == null) return;
        if (fusionOuter != null) fusionOuter.removeView(studioHost);
        studioHost = null;
    }

    private void showStudioWorks(JSONObject studio) {
        if (!padMode || fusionOuter == null || studio == null) return;
        closeStudioWorks();
        String name = studio.optString("name");
        String uid = studio.optString("uid");
        String encId = studio.optString("encId");
        studioHost = new FrameLayout(this);
        studioHost.setElevation(dp(40));
        View scrim = new View(this);
        scrim.setBackgroundColor(0x40000000);
        scrim.setOnClickListener(v -> closeStudioWorks());
        studioHost.addView(scrim, new FrameLayout.LayoutParams(-1, -1));
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setBackgroundColor(0xFF161A21);
        panel.setPadding(dp(18), dp(16), dp(18), dp(16));
        panel.setClickable(true);
        LinearLayout header = new LinearLayout(this);
        header.setGravity(Gravity.CENTER_VERTICAL);
        TextView heading = label(name.isEmpty() ? "出品方" : name, 17, Color.WHITE);
        heading.setTypeface(null, Typeface.BOLD);
        heading.setSingleLine(true);
        heading.setEllipsize(android.text.TextUtils.TruncateAt.END);
        header.addView(heading, new LinearLayout.LayoutParams(0, dp(36), 1));
        TextView close = label("✕", 16, 0xFFC9C4B8);
        close.setGravity(Gravity.CENTER);
        close.setOnClickListener(v -> closeStudioWorks());
        header.addView(close, new LinearLayout.LayoutParams(dp(40), dp(36)));
        panel.addView(header);
        TextView sub = label("出品作品", 12, 0xFF9AA3AD);
        panel.addView(sub, new LinearLayout.LayoutParams(-1, dp(24)));
        ScrollView scroll = new ScrollView(this);
        LinearLayout list = new LinearLayout(this);
        list.setOrientation(LinearLayout.VERTICAL);
        TextView status = label("正在加载…", 13, 0xFF9AA3AD);
        status.setGravity(Gravity.CENTER);
        list.addView(status, new LinearLayout.LayoutParams(-1, dp(64)));
        scroll.addView(list);
        panel.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));
        int panelWidth = Math.min(dp(420), (int) (fusionOuter.getWidth() * 0.92f));
        FrameLayout.LayoutParams panelParams = new FrameLayout.LayoutParams(
                Math.max(dp(300), panelWidth), -1, Gravity.RIGHT);
        studioHost.addView(panel, panelParams);
        fusionOuter.addView(studioHost, new FrameLayout.LayoutParams(-1, -1));
        fusionWorker.execute(() -> {
            JSONArray works;
            try { works = repository.castWorks(uid, encId).optJSONArray("works"); }
            catch (Exception error) { works = null; }
            final JSONArray result = works;
            runOnUiThread(() -> {
                if (destroyed || studioHost == null) return;
                list.removeAllViews();
                if (result == null || result.length() == 0) {
                    TextView empty = label("暂无出品作品", 13, 0xFF9AA3AD);
                    empty.setGravity(Gravity.CENTER);
                    list.addView(empty, new LinearLayout.LayoutParams(-1, dp(64)));
                    return;
                }
                for (int i = 0; i < result.length(); i++) {
                    JSONObject work = result.optJSONObject(i);
                    if (work == null || work.optString("seriesId").isEmpty()) continue;
                    LinearLayout row = new LinearLayout(this);
                    row.setGravity(Gravity.CENTER_VERTICAL);
                    row.setPadding(0, dp(7), 0, dp(7));
                    ImageView cover = new ImageView(this);
                    cover.setScaleType(ImageView.ScaleType.CENTER_CROP);
                    cover.setBackgroundColor(0xFF242A33);
                    row.addView(cover, new LinearLayout.LayoutParams(dp(54), dp(72)));
                    loadPoster(work, cover);
                    LinearLayout texts = new LinearLayout(this);
                    texts.setOrientation(LinearLayout.VERTICAL);
                    TextView workTitle = label(work.optString("title"), 14, Color.WHITE);
                    workTitle.setMaxLines(2);
                    workTitle.setEllipsize(android.text.TextUtils.TruncateAt.END);
                    texts.addView(workTitle);
                    String workSub = work.optString("subTitle");
                    if (!workSub.isEmpty()) {
                        TextView workSubView = label(workSub, 11, 0xFF9AA3AD);
                        workSubView.setSingleLine(true);
                        workSubView.setEllipsize(android.text.TextUtils.TruncateAt.END);
                        texts.addView(workSubView);
                    }
                    LinearLayout.LayoutParams textsParams = new LinearLayout.LayoutParams(0, -2, 1);
                    textsParams.leftMargin = dp(12);
                    row.addView(texts, textsParams);
                    row.setOnClickListener(v -> {
                        closeStudioWorks();
                        try {
                            openFusionWork(new JSONObject()
                                    .put("id", work.optString("seriesId"))
                                    .put("title", work.optString("title"))
                                    .put("cover", work.optString("cover")));
                        } catch (Exception ignored) { }
                    });
                    list.addView(row, new LinearLayout.LayoutParams(-1, -2));
                }
            });
        });
    }

    /** 相关作品/出品方作品共用：拉详情 → 换 episodes/queue → 按历史进度续播。 */
    private void openFusionWork(final JSONObject picked) {
        final String id = picked.optString("id");
        if (id.isEmpty() || fusionOpeningRelated) return;
        fusionOpeningRelated = true;
        fusionWorker.execute(() -> {
            try {
                JSONObject detail = repository.detail(id);
                JSONArray list = detail.optJSONArray("episodes");
                if (list == null || list.length() == 0)
                    throw new IllegalStateException("这部剧还没有分集");
                detail.put("source", ContentMode.get(PlayerActivity.this).active());
                runOnUiThread(() -> {
                    fusionOpeningRelated = false;
                    if (destroyed || isFinishing()) return;
                    if (commentPanel != null) closeComments();
                    JSONObject item = detail;
                    if (item.optString("cover").isEmpty()) {
                        try { item.put("cover", picked.optString("cover")); } catch (Exception ignored) { }
                    }
                    if (item.optString("title").isEmpty()) {
                        try { item.put("title", picked.optString("title")); } catch (Exception ignored) { }
                    }
                    fusionDetail = detail;
                    episodes = list;
                    queue = new JSONArray().put(item);
                    group = "";
                    switchTo(new Selection(item, 0, sequelEpisode(item, list)));
                    pushFusionState();
                    fetchFusionExtras();
                });
            } catch (Exception error) {
                runOnUiThread(() -> {
                    fusionOpeningRelated = false;
                    toast("打开失败：" + error.getMessage());
                });
            }
        });
    }

    /** fusion.html 的桥。只在 Pad 包被挂上；方法名经 proguard keepclassmembers 保住。 */
    public final class FusionBridge {
        @JavascriptInterface public String initialState() {
            return fusionStateJson().toString();
        }

        @JavascriptInterface public void ready() {
            runOnUiThread(() -> {
                fusionReady = true;
                fusionGeometrySent = "";
                applyFusionLayout();
                pushFusionState();
                fetchFusionExtras();
            });
        }

        @JavascriptInterface public void playEpisode(int number) {
            runOnUiThread(() -> {
                if (destroyed || currentItem == null || !hasEpisode(number)) return;
                if (number == currentEpisode) { toast("正在播放第 " + number + " 集"); return; }
                if (commentPanel != null) closeComments();
                /* 与原生选集同一条路：saveProgress + standby 预取提升 + 续播位置全复用 */
                switchTo(new Selection(currentItem, queueIndex, number));
            });
        }

        @JavascriptInterface public void toggleBookmark() {
            runOnUiThread(() -> {
                if (currentItem == null) return;
                try {
                    boolean saved = store.toggleBookmark(currentItem);
                    updateBookmarkButton();
                    toast(saved ? "已加入收藏" : "已取消收藏");
                    AccountService cloud = new AccountService(getApplicationContext(), store);
                    if (cloud.isLoggedIn()) fusionWorker.execute(() -> {
                        try { cloud.sync(); }
                        catch (Exception error) { Log.w("HongGuo", "收藏稍后同步", error); }
                    });
                } catch (Exception error) { toast("收藏未保存，请重试"); }
            });
        }

        @JavascriptInterface public void openComments() {
            runOnUiThread(() -> toggleComments());
        }

        @JavascriptInterface public void toggleDanmaku() {
            runOnUiThread(() -> {
                danmakuOn = !danmakuOn;
                saveDanmakuSettings();
                applyDanmakuSettings();
                if (danmakuOn) maybeFetchDanmaku(player == null ? 0 : player.getCurrentPosition());
                pushFusionPlayback();
                toast(danmakuOn ? "弹幕已开" : "弹幕已关");
            });
        }

        @JavascriptInterface public void setDownloadSelecting(boolean selecting) {
            fusionDownloadSelecting = selecting;
        }

        @JavascriptInterface public void back() {
            runOnUiThread(() -> handlePlayerBack());
        }

        @JavascriptInterface public void requestCover(String url, int width) {
            if (url == null || url.isEmpty()) return;
            fusionWorker.execute(() -> {
                String data = "";
                try {
                    data = CoverShrink.fit(repository.coverData(url), width > 0 ? width : 300);
                } catch (Exception ignored) { }
                evalFusion("window.fusionCover && window.fusionCover("
                        + JSONObject.quote(url) + "," + JSONObject.quote(data) + ")");
            });
        }

        @JavascriptInterface public void openStudioWorks(String studioJson) {
            final JSONObject studio;
            try { studio = new JSONObject(studioJson == null ? "{}" : studioJson); }
            catch (Exception error) { return; }
            runOnUiThread(() -> showStudioWorks(studio));
        }

        @JavascriptInterface public void openRelated(String itemJson) {
            final JSONObject picked;
            try { picked = new JSONObject(itemJson == null ? "{}" : itemJson); }
            catch (Exception error) { return; }
            openFusionWork(picked);
        }
        @JavascriptInterface public void download(String numbersJson) {
            final JSONArray numbers;
            try { numbers = new JSONArray(numbersJson == null ? "[]" : numbersJson); }
            catch (Exception error) { return; }
            if (numbers.length() == 0) return;
            final JSONObject item = currentItem;
            final JSONObject detail = fusionDetail;
            final JSONArray episodeList = episodes;
            fusionWorker.execute(() -> {
                try {
                    String source = ContentMode.get(PlayerActivity.this).active();
                    String title = item == null ? "" : item.optString("title");
                    String cover = item == null ? "" : item.optString("cover");
                    String id = item == null ? "" : item.optString("id");
                    String message;
                    if (ContentMode.PRIVATE.equals(source)
                            && ProxySettings.mode(PlayerActivity.this) == ProxySettings.MODE_BACKEND) {
                        /* 私密 + 后端转发：与详情页同一条 NAS 转发链（NAS 下+转码，
                           本机逐集拉回由主页 forwardTicker 驱动，返回后继续拉）。 */
                        AccountService account = new AccountService(getApplicationContext(), store);
                        if (!account.isLoggedIn()) throw new IllegalStateException("转发模式需要登录账号");
                        String seriesId = detail == null ? id
                                : detail.optString("seriesId", detail.optString("id", id));
                        JSONObject body = new JSONObject()
                                .put("source", "huangguo").put("title", title)
                                .put("seriesId", seriesId).put("episodes", numbers)
                                .put("cover", cover);
                        JSONObject created = account.postJson("api/download/tasks", body);
                        String nasTaskId = created.optJSONObject("task") == null
                                ? created.optString("id")
                                : created.optJSONObject("task").optString("id");
                        if (nasTaskId.isEmpty())
                            throw new IllegalStateException("NAS 未返回任务 id，请确认后端已更新");
                        DownloadManager.get(PlayerActivity.this)
                                .forwardPrepare(title, numbers, nasTaskId);
                        message = "已提交下载 " + numbers.length() + " 集，NAS 转码后自动拉取到本机";
                    } else {
                        JSONArray resolved = new JSONArray();
                        for (int i = 0; i < numbers.length(); i++) {
                            int number = numbers.optInt(i, 0);
                            if (number < 1) continue;
                            String url = "";
                            String key = "";
                            if (!ContentMode.PRIVATE.equals(source) && episodeList != null) {
                                for (int j = 0; j < episodeList.length(); j++) {
                                    JSONObject meta = episodeList.optJSONObject(j);
                                    if (meta != null && meta.optInt("number") == number
                                            && !meta.optString("url").isEmpty()) {
                                        url = meta.optString("url");
                                        break;
                                    }
                                }
                            }
                            if (url.isEmpty()) {
                                JSONObject data = repository.episode(id, number);
                                url = data == null ? "" : data.optString("source");
                                key = data == null ? "" : data.optString("key");
                            }
                            if (!url.startsWith("http://") && !url.startsWith("https://"))
                                throw new IllegalStateException(
                                        "第 " + number + " 集没有拿到有效的播放地址，请稍后重试");
                            resolved.put(new JSONObject()
                                    .put("index", number).put("url", url).put("key", key));
                        }
                        if (resolved.length() == 0)
                            throw new IllegalStateException("没有可下载的分集");
                        DownloadManager.get(PlayerActivity.this)
                                .start(source, title, resolved, false, cover, "");
                        message = "已开始下载 " + resolved.length() + " 集到本机";
                    }
                    fusionDownloadSelecting = false;
                    evalFusion("window.fusionDownloadResult && window.fusionDownloadResult(true,"
                            + JSONObject.quote(message) + ")");
                } catch (Exception error) {
                    String why = error.getMessage() == null ? "下载失败" : error.getMessage();
                    evalFusion("window.fusionDownloadResult && window.fusionDownloadResult(false,"
                            + JSONObject.quote(why) + ")");
                }
            });
        }
    }
}
