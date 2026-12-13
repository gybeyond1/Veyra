package com.veyra.gybeyond;

import android.app.Activity;
import android.animation.ValueAnimator;
import android.os.Build;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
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
    private ImageView incoming;
    private ProgressBar loading;
    private TextView title;
    private TextView episodeText;
    private TextView timeText;
    private TextView message;
    private ImageButton playButton;
    private ImageButton centerToggle;
    private SeekBar seekBar;
    private SeekBar landscapeSeek;
    private SeekBar volumeSeek;
    private LinearLayout previewBubble;
    private PlayerView previewView;
    private ProgressBar previewLoading;
    private TextView previewTime;
    private TextView previewHint;
    private ImageButton volumeButton;
    private ImageButton fullscreenButton;
    private ImageButton bookmarkButton;
    private ImageButton castButton;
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
    private TextView episodeTrigger;
    private TextView speedTrigger;
    /* ---- 电视端：暂停后的控件条 / 分组选集面板（遥控器专用，手机端不创建） ---- */
    private LinearLayout tvBar;
    private final java.util.List<TextView> tvBarItems = new java.util.ArrayList<>();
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
    /* ---- 平板平行侧栏：选集 / 评论双 tab 的常驻容器（手机/TV 不创建） ---- */
    private LinearLayout sidePanel;
    private FrameLayout sideContent;
    private View sideScrim;
    private TextView sideTabEpisodes;
    private TextView sideTabComments;
    private TextView sideSub;
    private int sideTab;
    private int sidePanelWidthDp;
    private boolean sideRail;
    private boolean sideClosing;
    private JSONArray queue;
    private JSONArray episodes;
    private JSONObject currentItem;
    private String group;
    private String currentId;
    private int currentEpisode;
    private int queueIndex;
    private int loadToken;
    private long lastSaved;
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
    private static final float[] SPEEDS = {0.5f, 0.75f, 1f, 1.25f, 2f, 3f};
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
    private int navigationInsetBottom;
    private OnBackInvokedCallback backCallback;

    /* ---- 电视端：没有触摸、没有焦点导航，只有遥控器按键和一个常显的进度条 ----
       编译期常量而不是运行时探测：tvMode 一旦是常量，javac 会把 if (tvMode) 折叠掉，
       手机包里不会留下电视那半边代码，电视包里也不会留下手机那半边。 */
    private static final boolean tvMode = BuildConfig.TV;
    /* 平板：手机包内运行时判定（smallestScreenWidthDp>=600）。必须与 !tvMode 组合——
       DeviceProfile.isTablet 单独用在电视上也会是 true（电视最小宽度同样 >=600dp），
       靠 tvMode 编译期常量折叠，电视包里 tabletMode 恒 false、平板分支不进包。
       onCreate 里定一次、整个 Activity 生命周期不变：尺寸在 buildUi 时就按它排好了，
       分屏拖拽中途翻档只会让已建好的控件和新打开的面板尺寸不一致。 */
    private boolean tabletMode;
    private int videoWidth;
    private int videoHeight;
    private boolean tvInfoShown;
    /* 控件条唤出时右上角常驻的「当前 / 总长」，控件条收起就一起消失。
       以前是用 toast 在顶部弹一下，左右快进每按一次弹一次，很吵。 */
    private TextView tvClock;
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
                if (!seeking && landscapeSeek != null) landscapeSeek.setProgress((int) Math.min(1000, position * 1000 / duration));
                updateMiniProgress(position, duration);
                timeText.setText(clock(position) + " / " + clock(duration));
                if (danmakuView != null) {
                    danmakuView.setPosition(position);
                    maybeFetchDanmaku(position);
                }
                if (tvClock != null && tvClock.getVisibility() == View.VISIBLE) {
                    tvClock.setText(clock(position) + " / " + clock(duration));
                }
                if (System.currentTimeMillis() - lastSaved > 5000) saveProgress(false);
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
        tabletMode = !tvMode && DeviceProfile.isTablet(this);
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
            lastMedia = kept.media;
            resetDanmaku();
            /* 接管的播放器未必再报一次画幅，平板侧栏/弹幕几何主动重算 */
            if (tabletMode) updateVideoGeometry(player.getVideoSize());
            engineListener = buildEngineListener(player);
            player.addListener(engineListener);
            activeView.setPlayer(player);
            applyPlaybackSpeed(speedLocked ? 2f : manualSpeed);
            if (activeFirstFrame) {
                showActiveFrame();
            } else {
                skeleton.setVisibility(View.VISIBLE);
                loading.setVisibility(View.VISIBLE);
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
                    if (activeFirstFrame) loading.setVisibility(View.GONE);
                    message.setVisibility(View.GONE);
                    maybePrepareNext();
                } else if (state == Player.STATE_BUFFERING) {
                    /* 连播那一下会短暂 BUFFERING，此时弹加载圈等于每集闪一次 */
                    if (SystemClock.elapsedRealtime() > suppressLoadingUntil) {
                        loading.setVisibility(View.VISIBLE);
                    }
                    // 这里原来会 cancelPrefetch()：主播放器稍一卡顿，刚预取好的下一集就被丢掉，
                    // 切集时只能从头重新拉，表现就是「切下一集要等很久」。standby 自己有
                    // 5s / 4MB 的上限，不会无限抢带宽，留着它更划算。
                } else if (state == Player.STATE_ENDED) {
                    saveProgress(true);
                    if (!isAiQueue()) {
                        Selection next = adjacent(1);
                        /* 下一集已经预取好了，直接接上：不弹加载、不显示海报 */
                        if (next != null) { seamlessNext = true; switchTo(next); }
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
                } else {
                    revealControls();
                }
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
                    Log.w("HuangGuoPlayback", "Next episode preparation failed", error);
                    return;
                }
                if (engine != player || currentSource == null || destroyed) return;
                /* 解码器初始化失败 / 解码出错的片源：硬解多半是「声称支持、实际解不动」。
                   自动换软解重建一次（只切一次，软解还不行就走下面原有的失败提示），
                   不用用户自己去按菜单键。 */
                if (isCodecFailure(error) && PlaybackDecoders.mode(PlayerActivity.this) == PlaybackDecoders.MODE_AUTO) {
                    PlaybackDecoders.setMode(PlayerActivity.this, PlaybackDecoders.MODE_SOFT);
                    loading.setVisibility(View.VISIBLE);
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
                    loading.setVisibility(View.VISIBLE);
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
            videoWidth = Math.round(size.width * size.pixelWidthHeightRatio);
            videoHeight = size.height;
            videoLandscape = (double) size.width * size.pixelWidthHeightRatio >= size.height;
            if (fullscreenMode) applyFullscreenOrientation();
            /* 平板：真实画幅决定黑边宽度，侧栏形态（常驻栏/抽屉）与弹幕范围随之重算 */
            if (tabletMode) { updateDanmakuBounds(); refreshSidePanelForm(); }
        }
    }

    private void showActiveFrame() {
        poster.setVisibility(View.GONE);
        skeleton.setVisibility(View.GONE);
        loading.setVisibility(View.GONE);
        sourceRetryCount = 0;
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
        int top = dp(64);
        int bottom = dp(88);
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsets insets = root.getRootWindowInsets();
            if (insets != null) {
                android.graphics.Insets gestures = insets.getInsets(WindowInsets.Type.systemGestures());
                android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars());
                top = Math.max(top, Math.max(gestures.top, bars.top) + dp(24));
                bottom = Math.max(bottom, Math.max(gestures.bottom, bars.bottom) + dp(24));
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
        button.setColorFilter(Color.WHITE);
        button.setContentDescription(description);
        button.setBackground(background(0x7A000000, 18));
        button.setPadding(dp(8), dp(8), dp(8), dp(8));
        return button;
    }

    private void buildUi() {
        root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        setContentView(root);
        mediaLayer = new FrameLayout(this);
        activeView = (PlayerView) getLayoutInflater().inflate(R.layout.episode_player, mediaLayer, false);
        standbyView = (PlayerView) getLayoutInflater().inflate(R.layout.episode_player, mediaLayer, false);
        standbyView.setAlpha(0f);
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
        incoming.setBackgroundColor(0xFF242321);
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
        root.addView(gesture, new FrameLayout.LayoutParams(-1, -1));
        gesture.setOnTouchListener((target, event) -> handleGesture(event));

        LinearLayout top = new LinearLayout(this);
        titleBar = top;
        top.setGravity(Gravity.CENTER_VERTICAL);
        /* 返回交给系统手势 / 返回键：标题栏里那颗按钮既不常用，又把标题挤得偏右 */
        top.setPadding(dp(tabletMode ? 24 : 18), dp(tabletMode ? 16 : 12),
                dp(tabletMode ? 22 : 16), dp(tabletMode ? 12 : 10));
        title = label("", tvMode ? 21 : tabletMode ? 19 : 16, Color.WHITE);
        title.setTypeface(null, Typeface.BOLD);
        title.setSingleLine(true);
        title.setEllipsize(android.text.TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams titleParams = new LinearLayout.LayoutParams(0, dp(tvMode ? 52 : tabletMode ? 50 : 42), 1);
        titleParams.leftMargin = dp(12);
        top.addView(title, titleParams);
        /* 弹幕 / 评论不再挂标题栏右上角：它们跟播放/选集一样是「播放操作」，
           统一收进底部控件条，控件收起时一起消失，画面只有一个标题。 */
        if (tvMode) {
            /* 标题靠左占满，时间贴右边。只在控件条唤出期间可见 */
            tvClock = label("", 14, 0xFFD5D0CD);
            tvClock.setGravity(Gravity.CENTER_VERTICAL);
            tvClock.setIncludeFontPadding(false);
            tvClock.setVisibility(View.GONE);
            LinearLayout.LayoutParams clockParams = new LinearLayout.LayoutParams(-2, -2);
            clockParams.leftMargin = dp(16);
            top.addView(tvClock, clockParams);
        }
        FrameLayout.LayoutParams topParams = new FrameLayout.LayoutParams(-1, dp(tvMode ? 86 : tabletMode ? 82 : 70), Gravity.TOP);
        topParams.topMargin = dp(24);
        root.addView(top, topParams);

        loading = new ProgressBar(this);
        loading.setIndeterminateTintList(android.content.res.ColorStateList.valueOf(YELLOW));
        int loadingSize = tabletMode ? 52 : 44;
        root.addView(loading, new FrameLayout.LayoutParams(dp(loadingSize), dp(loadingSize), Gravity.CENTER));
        centerToggle = icon(R.drawable.player_play, "播放或暂停");
        /* 电视端暂停时的中心提示：半透明圆底 + 白色三角，不抢画面，
           但一眼能看出「现在是停着的」。手机端仍是原来的小圆钮。 */
        GradientDrawable centerBackground = background(tvMode ? 0x59101114 : 0xA8101114, 34);
        centerBackground.setStroke(dp(1), tvMode ? 0x40FFFFFF : 0x99FFFFFF);
        centerToggle.setBackground(centerBackground);
        int centerPadding = tvMode ? 26 : tabletMode ? 12 : 8;
        centerToggle.setPadding(dp(centerPadding), dp(centerPadding),
                dp(centerPadding), dp(centerPadding));
        centerToggle.setElevation(dp(10));
        centerToggle.setVisibility(View.GONE);
        centerToggle.setOnClickListener(buttonView -> {
            if (player != null) player.setPlayWhenReady(!player.getPlayWhenReady());
            revealControls();
        });
        int centerSize = tvMode ? 116 : tabletMode ? 76 : 62;
        root.addView(centerToggle, new FrameLayout.LayoutParams(dp(centerSize), dp(centerSize), Gravity.CENTER));
        message = label("", tvMode ? 18 : tabletMode ? 16 : 14, Color.WHITE);
        message.setGravity(Gravity.CENTER);
        message.setBackground(background(0xCC16191B, 10));
        message.setPadding(dp(tabletMode ? 20 : 16), dp(tabletMode ? 12 : 10),
                dp(tabletMode ? 20 : 16), dp(tabletMode ? 12 : 10));
        message.setVisibility(View.GONE);
        root.addView(message, new FrameLayout.LayoutParams(-2, -2, Gravity.CENTER));

        controls = new LinearLayout(this);
        controls.setOrientation(LinearLayout.VERTICAL);
        controls.setGravity(Gravity.CENTER_HORIZONTAL);
        controls.setPadding(dp(tabletMode ? 20 : 15), dp(tabletMode ? 44 : 38),
                dp(tabletMode ? 20 : 15), dp(tabletMode ? 20 : 16));
        controls.setBackground(new GradientDrawable(GradientDrawable.Orientation.BOTTOM_TOP,
                new int[]{0xDD000000, 0x00000000}));
        episodeText = label("", tabletMode ? 14 : 13, 0xFFFFD45B);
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
        timeline.addView(seekBar, new LinearLayout.LayoutParams(-1, dp(tabletMode ? 44 : 34)));
        timeText = label("0:00 / 0:00", tabletMode ? 12 : 11, Color.WHITE);
        controls.addView(timeline, new LinearLayout.LayoutParams(-1, dp(tabletMode ? 47 : 37)));
        LinearLayout buttons = new LinearLayout(this);
        buttons.setGravity(Gravity.CENTER_VERTICAL);
        buttons.setPadding(dp(tabletMode ? 8 : 5), 0, dp(tabletMode ? 8 : 5), 0);
        GradientDrawable remote = background(0xF2292720, 12);
        remote.setStroke(dp(1), 0xFF796D53);
        buttons.setBackground(remote);
        buttons.setElevation(dp(12));
        playButton = icon(R.drawable.player_play, "播放或暂停");
        playButton.setBackgroundColor(Color.TRANSPARENT);
        playButton.setOnClickListener(v -> { if (player != null) player.setPlayWhenReady(!player.getPlayWhenReady()); revealControls(); });
        buttons.addView(playButton, flexLp());
        ImageButton next = icon(R.drawable.player_next, "下一集");
        next.setBackgroundColor(Color.TRANSPARENT);
        next.setOnClickListener(v -> { Selection item = adjacent(1); if (item != null) animateSwitch(item, 1); else toast("已经是最后一集"); });
        LinearLayout.LayoutParams nextParams = flexLp();
        nextParams.leftMargin = dp(1);
        buttons.addView(next, nextParams);
        LinearLayout.LayoutParams timeParams = new LinearLayout.LayoutParams(
                dp(tabletMode ? 68 : 54), dp(tabletMode ? 46 : 38));
        timeParams.leftMargin = dp(2);
        timeText.setTextSize(tabletMode ? 12 : 10);
        timeText.setGravity(Gravity.CENTER);
        buttons.addView(timeText, timeParams);
        landscapeSeek = new SeekBar(this);
        landscapeSeek.setMax(1000);
        landscapeSeek.setProgressTintList(android.content.res.ColorStateList.valueOf(YELLOW));
        landscapeSeek.setThumbTintList(android.content.res.ColorStateList.valueOf(YELLOW));
        landscapeSeek.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onStartTrackingTouch(SeekBar bar) { startSeekPreview(bar); }
            @Override public void onStopTrackingTouch(SeekBar bar) { finishSeekPreview(bar); }
            @Override public void onProgressChanged(SeekBar bar, int progress, boolean fromUser) {
                if (fromUser && seeking) updateSeekPreview(bar, progress);
            }
        });
        buttons.addView(landscapeSeek, new LinearLayout.LayoutParams(
                dp(tabletMode ? 150 : 90), dp(tabletMode ? 46 : 38)));
        volumeButton = icon(R.drawable.player_volume, "静音");
        volumeButton.setBackgroundColor(Color.TRANSPARENT);
        volumeButton.setOnClickListener(v -> {
            if (player == null) return;
            boolean mute = player.getVolume() > 0;
            player.setVolume(mute ? 0 : Math.max(.2f, volumeSeek.getProgress() / 100f));
            volumeButton.setImageResource(mute ? R.drawable.player_mute : R.drawable.player_volume);
        });
        buttons.addView(volumeButton, new LinearLayout.LayoutParams(
                dp(tabletMode ? 46 : 34), dp(tabletMode ? 46 : 38)));
        volumeSeek = new SeekBar(this);
        volumeSeek.setMax(100);
        volumeSeek.setProgress(100);
        volumeSeek.setProgressTintList(android.content.res.ColorStateList.valueOf(YELLOW));
        volumeSeek.setThumbTintList(android.content.res.ColorStateList.valueOf(YELLOW));
        volumeSeek.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(SeekBar bar, int progress, boolean fromUser) {
                if (fromUser && player != null) {
                    player.setVolume(progress / 100f);
                    volumeButton.setImageResource(progress == 0 ? R.drawable.player_mute : R.drawable.player_volume);
                }
            }
            @Override public void onStartTrackingTouch(SeekBar bar) { revealControls(); }
            @Override public void onStopTrackingTouch(SeekBar bar) { revealControls(); }
        });
        buttons.addView(volumeSeek, new LinearLayout.LayoutParams(
                dp(tabletMode ? 100 : 68), dp(tabletMode ? 46 : 38)));
        /* 竖屏也只排一排：选集 / 倍速 / 收藏 / 弹幕 / 评论 紧跟时间，投屏和全屏收在右端。
           以前拆两排是因为 360dp 宽按死尺寸加起来 430dp 放不下；现在图标按钮改成
           弹性宽度（weight=1），窄屏自动均分收窄，不会再被挤出屏幕，也不用第二排。 */
        episodeTrigger = label("选集", tabletMode ? 15 : 13, 0xFFF5D782);
        episodeTrigger.setGravity(Gravity.CENTER);
        episodeTrigger.setBackgroundColor(Color.TRANSPARENT);
        episodeTrigger.setOnClickListener(v -> showEpisodes());
        buttons.addView(episodeTrigger, new LinearLayout.LayoutParams(
                dp(tabletMode ? 56 : 40), dp(tabletMode ? 46 : 38)));
        speedTrigger = label("1×", tabletMode ? 14 : 12, 0xFFF5D782);
        speedTrigger.setGravity(Gravity.CENTER);
        speedTrigger.setBackgroundColor(Color.TRANSPARENT);
        speedTrigger.setContentDescription("播放倍速");
        speedTrigger.setOnClickListener(v -> showSpeedPanel());
        buttons.addView(speedTrigger, new LinearLayout.LayoutParams(
                dp(tabletMode ? 44 : 34), dp(tabletMode ? 46 : 38)));
        bookmarkButton = icon(R.drawable.player_bookmark, "收藏作品");
        bookmarkButton.setBackgroundColor(Color.TRANSPARENT);
        bookmarkButton.setOnClickListener(v -> {
            if (currentItem == null) return;
            try {
                boolean saved = store.toggleBookmark(currentItem);
                updateBookmarkButton();
                toast(saved ? "已加入收藏" : "已取消收藏");
                AccountService cloud = new AccountService(getApplicationContext(), store);
                if (cloud.isLoggedIn()) worker.execute(() -> {
                    try { cloud.sync(); }
                    catch (Exception error) { Log.w("HongGuo", "收藏稍后同步", error); }
                });
            } catch (Exception error) { toast("收藏未保存，请重试"); }
            revealControls();
        });
        buttons.addView(bookmarkButton, flexLp());
        if (!tvMode) {
            danmakuButton = icon(R.drawable.player_danmaku, "弹幕设置");
            danmakuButton.setBackgroundColor(Color.TRANSPARENT);
            danmakuButton.setOnClickListener(v -> { showDanmakuPanel(); revealControls(); });
            buttons.addView(danmakuButton, flexLp());
            commentButton = icon(R.drawable.player_comment, "本集评论");
            commentButton.setBackgroundColor(Color.TRANSPARENT);
            commentButton.setOnClickListener(v -> toggleComments());
            buttons.addView(commentButton, flexLp());
        }
        castButton = icon(R.drawable.player_cast, "投到电视");
        castButton.setBackgroundColor(Color.TRANSPARENT);
        castButton.setOnClickListener(v -> { showCastDevices(); revealControls(); });
        buttons.addView(castButton, flexLp());
        fullscreenButton = icon(R.drawable.player_fullscreen, "全屏");
        fullscreenButton.setBackgroundColor(Color.TRANSPARENT);
        fullscreenButton.setOnClickListener(v -> setFullscreenMode(!fullscreenMode));
        buttons.addView(fullscreenButton, flexLp());
        /* 一排要塞十个控件：图标位统一收到弹性槽里，内边距压到 2dp，
           让 24dp 的图标尽量占满槽位，窄屏也不会把右边两颗挤出屏幕。 */
        for (int i = 0; i < buttons.getChildCount(); i++) {
            View child = buttons.getChildAt(i);
            if (child instanceof ImageButton) {
                int iconPadding = tabletMode ? 6 : 2;
                child.setPadding(dp(iconPadding), dp(iconPadding), dp(iconPadding), dp(iconPadding));
            }
        }
        controls.addView(buttons, new LinearLayout.LayoutParams(-1, dp(tabletMode ? 64 : 52)));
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
        FrameLayout.LayoutParams miniParams = new FrameLayout.LayoutParams(-1, dp(tvMode ? 5 : tabletMode ? 4 : 3), Gravity.BOTTOM);
        miniParams.leftMargin = dp(tvMode ? 0 : 5);
        miniParams.rightMargin = dp(tvMode ? 0 : 5);
        miniParams.bottomMargin = collapsedProgressBottomMargin(0);
        root.addView(miniProgress, miniParams);
        buildCommentHost();
        root.setOnApplyWindowInsetsListener((viewRoot, insets) -> {
            int topInset = Build.VERSION.SDK_INT >= 30
                    ? insets.getInsets(WindowInsets.Type.statusBars()).top : insets.getSystemWindowInsetTop();
            int bottomInset = Build.VERSION.SDK_INT >= 30
                    ? insets.getInsets(WindowInsets.Type.navigationBars()).bottom : insets.getSystemWindowInsetBottom();
            navigationInsetBottom = bottomInset;
            FrameLayout.LayoutParams titleLayout = (FrameLayout.LayoutParams) top.getLayoutParams();
            int titleMargin = Math.max(dp(24), topInset + dp(8));
            if (isLandscapeFullscreen()) titleMargin = Math.round(titleMargin * 0.50f);
            if (titleLayout.topMargin != titleMargin) {
                titleLayout.topMargin = titleMargin;
                top.setLayoutParams(titleLayout);
            }
            FrameLayout.LayoutParams controlsLayout = (FrameLayout.LayoutParams) controls.getLayoutParams();
            if (controlsLayout.bottomMargin != bottomInset) {
                controlsLayout.bottomMargin = bottomInset;
                controls.setLayoutParams(controlsLayout);
            }
            FrameLayout.LayoutParams progressLayout = (FrameLayout.LayoutParams) miniProgress.getLayoutParams();
            int progressMargin = collapsedProgressBottomMargin(bottomInset);
            if (progressLayout.bottomMargin != progressMargin) {
                progressLayout.bottomMargin = progressMargin;
                miniProgress.setLayoutParams(progressLayout);
            }
            return insets;
        });
        root.requestApplyInsets();
        updateSystemBars();
        updateControlLayout();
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

    private void applyPlaybackSpeed(float speed) {
        if (player != null) player.setPlaybackSpeed(speed);
        if (speedTrigger != null) speedTrigger.setText(speedLocked ? "2×锁" : speedLabel(speed));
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
        speedPanel.setPadding(dp(tabletMode ? 14 : 10), dp(tabletMode ? 12 : 9),
                dp(tabletMode ? 14 : 10), dp(tabletMode ? 14 : 10));
        GradientDrawable background = background(0xF326292A, 13);
        background.setStroke(dp(1), 0xFF796D53);
        speedPanel.setBackground(tabletGlass(background));
        speedPanel.setElevation(dp(tabletMode ? 28 : 18));
        TextView heading = label("播放速度", tabletMode ? 15 : 13, Color.WHITE);
        heading.setGravity(Gravity.CENTER);
        speedPanel.addView(heading, new LinearLayout.LayoutParams(-1, dp(tabletMode ? 34 : 28)));
        GridLayout grid = new GridLayout(this);
        grid.setColumnCount(3);
        for (float speed : SPEEDS) {
            TextView option = label(speedLabel(speed), tabletMode ? 15 : 13,
                    speed == manualSpeed ? Color.BLACK : Color.WHITE);
            option.setGravity(Gravity.CENTER);
            option.setBackground(background(speed == manualSpeed ? YELLOW : 0xFF3B4042, 8));
            GridLayout.LayoutParams params = new GridLayout.LayoutParams();
            params.width = dp(tabletMode ? 84 : 67);
            params.height = dp(tabletMode ? 48 : 39);
            int optionMargin = tabletMode ? 3 : 2;
            params.setMargins(dp(optionMargin), dp(optionMargin), dp(optionMargin), dp(optionMargin));
            grid.addView(option, params);
            option.setOnClickListener(v -> {
                manualSpeed = speed;
                speedLocked = false;
                speedHoldActive = false;
                applyPlaybackSpeed(speed);
                closeSpeedPanel();
            });
        }
        speedPanel.addView(grid);
        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
        params.bottomMargin = navigationInsetBottom + dp(tabletMode ? 106 : 90);
        root.addView(speedPanel, params);
        if (tabletMode && animatorsEnabled()) {
            speedPanel.setAlpha(0f);
            speedPanel.setTranslationY(dp(10));
            speedPanel.animate().alpha(1f).translationY(0).setDuration(200)
                    .setInterpolator(new PathInterpolator(.2f, .8f, .25f, 1f)).start();
        }
    }

    /* ================= 弹幕与分集评论 =================
     *
     * 两块都走匿名只读接口：弹幕按 30 秒一段向后取（comment_type=20，每条带 offset_time 毫秒），
     * 评论按服务端 cursor 翻页（comment_source=4/18）。只有红果源有，私密模式返回空结构。
     */

    private void loadDanmakuSettings() {
        if (danmakuPrefs == null) danmakuPrefs = getSharedPreferences("player-danmaku", MODE_PRIVATE);
        danmakuOn = danmakuPrefs.getBoolean("on", true);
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
        danmakuView.setFontSize(tvMode ? Math.round(danmakuSize * 1.45f)
                : tabletMode ? Math.round(danmakuSize * 1.15f) : danmakuSize);
        danmakuView.setLanes(danmakuLanes);
        danmakuView.setArea(danmakuArea);
        danmakuView.setAlphaPercent(danmakuAlpha);
        danmakuView.setMerge(danmakuMerge);
        danmakuView.setDanmakuEnabled(danmakuOn);
        updateDanmakuButton();
        if (tvBar != null) paintTvBar();
    }

    private void updateDanmakuButton() {
        if (danmakuButton == null) return;
        danmakuButton.setColorFilter(danmakuOn ? Color.WHITE : 0xFF7C8087);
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
        if (tabletMode && sidePanel != null && !sideClosing) {
            /* 平板平行侧栏不随切集关闭：选集刷新高亮、评论换成新一集的，
               边播边选/边看才成立。抽屉形态选集点选时已先关（见 buildSideEpisodes），
               走到这里还开着的只剩常驻栏与评论抽屉；新集没有对应内容就收栏。 */
            if (sideTab == SIDE_COMMENTS) {
                if (currentEpisodeId().isEmpty()) closeSidePanel(); else buildSideComments();
            } else if (sideTab == SIDE_EPISODES) {
                if (episodes == null || episodes.length() == 0 || isAiQueue()) closeSidePanel();
                else buildSideEpisodes();
            }
        } else if (commentPanel != null) closeComments();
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
        row.setPadding(0, dp(tvMode ? 9 : tabletMode ? 6 : 3), 0, dp(tvMode ? 9 : tabletMode ? 6 : 3));
        TextView heading = label(name, tvMode ? 18 : tabletMode ? 13 : 11, 0xFFB9BCC4);
        row.addView(heading, new LinearLayout.LayoutParams(dp(tvMode ? 104 : tabletMode ? 56 : 44),
                dp(tvMode ? 58 : tabletMode ? 40 : 32)));
        return row;
    }

    private void danmakuChip(LinearLayout row, String text, boolean active, Runnable action) {
        TextView chip = label(text, tvMode ? 18 : tabletMode ? 14 : 12, active ? Color.BLACK : Color.WHITE);
        chip.setGravity(Gravity.CENTER);
        chip.setPadding(dp(tvMode ? 24 : tabletMode ? 14 : 10), 0, dp(tvMode ? 24 : tabletMode ? 14 : 10), 0);
        chip.setBackground(background(active ? YELLOW : 0xFF3B4042, tvMode ? 12 : tabletMode ? 10 : 8));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-2, dp(tvMode ? 58 : tabletMode ? 40 : 30));
        params.rightMargin = dp(tvMode ? 10 : tabletMode ? 8 : 6);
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
        boolean freshPanel = danmakuPanel == null;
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
        panel.setPadding(dp(tvMode ? 30 : tabletMode ? 20 : 12), dp(tvMode ? 26 : tabletMode ? 16 : 10),
                dp(tvMode ? 30 : tabletMode ? 20 : 12), dp(tvMode ? 22 : tabletMode ? 16 : 10));
        GradientDrawable shell = background(0xF326292A, tvMode ? 20 : tabletMode ? 16 : 13);
        shell.setStroke(dp(tvMode ? 2 : 1), 0xFF796D53);
        panel.setBackground(tabletGlass(shell));
        panel.setElevation(dp(tabletMode ? 28 : 18));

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
                tvMode ? 18 : tabletMode ? 14 : 12, danmakuOn ? Color.BLACK : Color.WHITE);
        badge.setGravity(Gravity.CENTER);
        badge.setPadding(dp(tvMode ? 26 : tabletMode ? 18 : 14), 0, dp(tvMode ? 26 : tabletMode ? 18 : 14), 0);
        badge.setBackground(background(danmakuOn ? YELLOW : 0xFF3B4042, tvMode ? 12 : tabletMode ? 10 : 8));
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
        head.addView(badge, new LinearLayout.LayoutParams(-2, dp(tvMode ? 58 : tabletMode ? 40 : 30)));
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
            params.bottomMargin = navigationInsetBottom + dp(tabletMode ? 112 : 96);
        }
        root.addView(panel, params);
        if (tabletMode && freshPanel && animatorsEnabled()) {
            panel.setAlpha(0f);
            panel.setTranslationY(dp(10));
            panel.animate().alpha(1f).translationY(0).setDuration(200)
                    .setInterpolator(new PathInterpolator(.2f, .8f, .25f, 1f)).start();
        }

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
        scrim.setBackgroundColor(tvMode ? 0x33000000 : 0x66000000);
        scrim.setOnClickListener(v -> { closeComments(); if (tvMode) showTvBar(); });
        commentHost.addView(scrim, new FrameLayout.LayoutParams(-1, -1));
        root.addView(commentHost, new FrameLayout.LayoutParams(-1, -1));
    }

    private void toggleComments() {
        if (tabletMode) { openSidePanel(SIDE_COMMENTS); return; }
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
        /* 平板评论仍是右侧抽屉（与手机同手势、同位置），只改宽度上限：
           横屏竖剧画面居中、两侧黑边各约 (1280-450)/2=415dp，抽屉 440dp 上限
           基本吃黑边、最多压 25dp 画面，不必为它挪动/缩窄视频；
           竖屏画面占满宽度，抽屉 460dp 上限留出左侧大半画面继续看。
           横屏视频（画面满宽）时抽屉半透明压在画面右缘，与手机一致。 */
        boolean landscape = getResources().getConfiguration().orientation
                == Configuration.ORIENTATION_LANDSCAPE;
        int width = tabletMode
                ? Math.min(dp(landscape ? 440 : 460),
                        Math.round(screen * (landscape ? 0.42f : 0.58f)))
                : Math.min(dp(340), Math.round(screen * 0.86f));
        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(width, -1, Gravity.RIGHT);
        params.topMargin = dp(tabletMode ? 84 : 72);
        params.bottomMargin = dp(tabletMode ? 96 : 84) + navigationInsetBottom;
        if (tabletMode) params.rightMargin = dp(16);
        commentHost.addView(panel, params);
        commentHost.setVisibility(View.VISIBLE);
        commentHost.setClickable(true);
        commentPanel = panel;
        panel.setTranslationX(width);
        panel.animate().translationX(0).setDuration(200).start();
    }

    private void closeComments() {
        if (tabletMode && sideTab == SIDE_COMMENTS) { closeSidePanel(); return; }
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

    /* ================= 平板平行侧栏：选集 / 评论 =================
     *
     * 短剧是竖屏视频，平板横屏 FIT 播放时两侧黑边各有三四百 dp——黑边本身就是
     * 一块闲置的侧栏。上一版评论抽屉已经「吃黑边、不挪视频」，这一版把选集也
     * 并进来，做成一个双 tab 的平行空间：黑边够宽时是无遮罩的常驻栏，视频、
     * 手势、控件全部照常工作，边播边选集/看评论，切集不关栏、内容跟着集走；
     * 黑边不够（竖屏、横屏视频、分屏拖窄）时降级为带遮罩的右侧抽屉，tab 与
     * 内容不丢，旋转回来自动升级回常驻栏。视频永不移动/缩窄，弹幕层不与画面
     * 脱钩——平行靠的是占用闲置空间，不是切分画面。
     *
     * 倍速/弹幕设置/投屏是一次性操作，不进侧栏，仍是浮层，只统一玻璃皮与动效
     * （tabletGlass + 200ms 同曲线）；播放器没有清晰度面板（单地址取流）。
     * 手机与 TV 不走这里：showEpisodes/toggleComments/close* 只在 tabletMode
     * 时分发进来，其余路径逐字不变。 */
    private static final int SIDE_NONE = 0;
    private static final int SIDE_EPISODES = 1;
    private static final int SIDE_COMMENTS = 2;

    /** FIT 后画面实际占宽（dp）；画幅未知（未出首帧）时按占满算，不开常驻栏。 */
    private float videoDisplayWidthDp() {
        Configuration config = getResources().getConfiguration();
        if (videoWidth <= 0 || videoHeight <= 0) return config.screenWidthDp;
        return Math.min(config.screenWidthDp,
                config.screenHeightDp * (float) videoWidth / videoHeight);
    }

    private float videoDisplayHeightDp() {
        Configuration config = getResources().getConfiguration();
        if (videoWidth <= 0 || videoHeight <= 0) return config.screenHeightDp;
        return Math.min(config.screenHeightDp,
                config.screenWidthDp * (float) videoHeight / videoWidth);
    }

    /** 右黑边能完整容纳侧栏（栏宽 + 右距 16 + 与画面间隙 ≥12）时的栏宽，0 = 只能抽屉。
     *  1280×800 竖剧：黑边约 415 → 栏 387；1180×820：黑边约 359 → 栏 331；
     *  1024×600：黑边约 343 → 抽屉。栏宽上限 400，再宽阅读/选集都用不上。 */
    private int sideRailWidthDp() {
        if (!tabletMode) return 0;
        Configuration config = getResources().getConfiguration();
        float bar = (config.screenWidthDp - videoDisplayWidthDp()) / 2f;
        if (bar < 348 || config.screenHeightDp < 480) return 0;
        return Math.min(400, Math.round(bar) - 28);
    }

    /** 抽屉宽沿用上一版评论的上限（横屏 440/42%、竖屏 460/58%），选集共用同一宽度。 */
    private int sideDrawerWidthDp() {
        Configuration config = getResources().getConfiguration();
        boolean landscape = config.orientation == Configuration.ORIENTATION_LANDSCAPE;
        return Math.min(landscape ? 440 : 460,
                Math.round(config.screenWidthDp * (landscape ? 0.42f : 0.58f)));
    }

    /** 平板面板统一玻璃皮：深色半透明 + 20dp 圆角 + 一线暖金描边，与前端详情
     *  平行面板（20px 圆角、深色模糊底）呼应；原生无背景模糊，靠不透明度与描边立形。
     *  手机调用时原样返回，皮色/圆角/描边逐字不变。 */
    private GradientDrawable tabletGlass(GradientDrawable drawable) {
        if (tabletMode) {
            drawable.setColor(0xF216171B);
            drawable.setCornerRadius(dp(20));
            drawable.setStroke(dp(1), 0x59796D53);
        }
        return drawable;
    }

    /** 平板弹幕只飞在画面内：黑边 ≥80dp 时把弹幕层收进画面矩形居中，
     *  不再穿过黑边、也不会钻到常驻栏底下消失。手机/TV 不动（全屏层）。 */
    private void updateDanmakuBounds() {
        if (!tabletMode || danmakuView == null) return;
        Configuration config = getResources().getConfiguration();
        float barX = (config.screenWidthDp - videoDisplayWidthDp()) / 2f;
        float barY = (config.screenHeightDp - videoDisplayHeightDp()) / 2f;
        int width = barX >= 80 ? dp(videoDisplayWidthDp()) : -1;
        int height = barY >= 80 ? dp(videoDisplayHeightDp()) : -1;
        FrameLayout.LayoutParams params = (FrameLayout.LayoutParams) danmakuView.getLayoutParams();
        if (params == null || (params.width == width && params.height == height)) return;
        params.width = width;
        params.height = height;
        params.gravity = Gravity.CENTER;
        danmakuView.setLayoutParams(params);
    }

    private void openSidePanel(int tab) {
        if (!tabletMode) return;
        if (sideClosing) teardownSidePanel();
        if (sideTab == tab) { closeSidePanel(); return; }
        if (tab == SIDE_EPISODES && (episodes == null || episodes.length() == 0 || isAiQueue())) {
            toast("当前作品没有选集");
            return;
        }
        if (tab == SIDE_COMMENTS && currentEpisodeId().isEmpty()) {
            toast("这一集没有评论");
            return;
        }
        boolean fresh = sidePanel == null;
        if (fresh) buildSidePanel();
        sideTab = tab;
        episodesOpen = tab == SIDE_EPISODES;
        paintSideTabs();
        layoutSidePanel();
        if (tab == SIDE_EPISODES) buildSideEpisodes(); else buildSideComments();
        if (fresh && animatorsEnabled()) {
            /* 与前端平行面板同曲线同长（220ms cubic-bezier(.2,.8,.25,1)） */
            sidePanel.setTranslationX(dp(sidePanelWidthDp + 16));
            sidePanel.animate().translationX(0).setDuration(220)
                    .setInterpolator(new PathInterpolator(.2f, .8f, .25f, 1f)).start();
        } else if (!fresh && animatorsEnabled()) {
            sideContent.setAlpha(0f);
            sideContent.animate().alpha(1f).setDuration(140).start();
        }
        revealControls();
    }

    private void buildSidePanel() {
        sideScrim = new View(this);
        /* 抽屉形态才压暗画面（比手机评论的 0x66 轻一档）；常驻栏形态隐藏，
           画面与手势完全放行，这正是「平行」与「浮层」的区别。 */
        sideScrim.setBackgroundColor(0x4D000000);
        sideScrim.setElevation(dp(20));
        sideScrim.setOnClickListener(v -> closeSidePanel());
        root.addView(sideScrim, new FrameLayout.LayoutParams(-1, -1));

        sidePanel = new LinearLayout(this);
        sidePanel.setOrientation(LinearLayout.VERTICAL);
        sidePanel.setBackground(tabletGlass(background(0xF216171B, 20)));
        sidePanel.setElevation(dp(24));
        sidePanel.setClickable(true);

        LinearLayout header = new LinearLayout(this);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(dp(16), dp(14), dp(10), dp(4));
        LinearLayout tabs = new LinearLayout(this);
        tabs.setPadding(dp(4), dp(4), dp(4), dp(4));
        tabs.setBackground(background(0xFF262A31, 12));
        sideTabEpisodes = sideTabLabel("选集", SIDE_EPISODES);
        sideTabComments = sideTabLabel("评论", SIDE_COMMENTS);
        tabs.addView(sideTabEpisodes, new LinearLayout.LayoutParams(0, dp(40), 1f));
        tabs.addView(sideTabComments, new LinearLayout.LayoutParams(0, dp(40), 1f));
        header.addView(tabs, new LinearLayout.LayoutParams(0, -2, 1f));
        /* 常驻栏没有遮罩可点、控件还会自动收起，必须有一颗常显的关闭键；
           手机评论不给关闭键的理由（点外侧即收）在平行形态下不成立。 */
        TextView close = label("✕", 15, 0xFFB9BCC4);
        close.setGravity(Gravity.CENTER);
        close.setContentDescription("关闭侧栏");
        close.setOnClickListener(v -> closeSidePanel());
        LinearLayout.LayoutParams closeParams = new LinearLayout.LayoutParams(dp(40), dp(40));
        closeParams.leftMargin = dp(6);
        header.addView(close, closeParams);
        sidePanel.addView(header, new LinearLayout.LayoutParams(-1, -2));

        sideSub = label("", 13, 0xFF9AA0AA);
        sideSub.setPadding(dp(20), dp(2), dp(20), dp(8));
        sidePanel.addView(sideSub, new LinearLayout.LayoutParams(-1, -2));

        sideContent = new FrameLayout(this);
        sidePanel.addView(sideContent, new LinearLayout.LayoutParams(-1, 0, 1f));
        root.addView(sidePanel, new FrameLayout.LayoutParams(dp(400), -1, Gravity.RIGHT));
    }

    private TextView sideTabLabel(String text, int tab) {
        TextView view = label(text, 14, Color.WHITE);
        view.setGravity(Gravity.CENTER);
        view.setOnClickListener(v -> openSidePanel(tab));
        return view;
    }

    private void paintSideTabs() {
        paintSideTab(sideTabEpisodes, sideTab == SIDE_EPISODES);
        paintSideTab(sideTabComments, sideTab == SIDE_COMMENTS);
        if (episodeTrigger != null) episodeTrigger.setText(sideTab == SIDE_EPISODES ? "收起" : "选集");
        if (commentButton != null)
            commentButton.setColorFilter(sideTab == SIDE_COMMENTS ? YELLOW : Color.WHITE);
    }

    private void paintSideTab(TextView view, boolean active) {
        if (view == null) return;
        view.setBackground(active ? background(YELLOW, 9) : null);
        view.setTextColor(active ? Color.BLACK : 0xFFC9C4B8);
        view.setTypeface(null, active ? Typeface.BOLD : Typeface.NORMAL);
    }

    /** 按当前几何定形态：黑边够宽 = 常驻栏（无遮罩），否则抽屉（遮罩点外收起）。
     *  纵向两形态一致：上避标题栏、下避控件按钮排（底栏渐变区可被栏底压住），
     *  所以栏底不与播放/投屏/全屏键打架，也不用为它重排底栏。 */
    private void layoutSidePanel() {
        if (sidePanel == null) return;
        int railWidth = sideRailWidthDp();
        sideRail = railWidth > 0;
        sidePanelWidthDp = sideRail ? railWidth : sideDrawerWidthDp();
        if (sideScrim != null) sideScrim.setVisibility(sideRail ? View.GONE : View.VISIBLE);
        FrameLayout.LayoutParams params = (FrameLayout.LayoutParams) sidePanel.getLayoutParams();
        params.width = dp(sidePanelWidthDp);
        params.height = -1;
        params.gravity = Gravity.RIGHT;
        params.topMargin = dp(84);
        params.bottomMargin = dp(96) + navigationInsetBottom;
        params.rightMargin = dp(16);
        sidePanel.setLayoutParams(params);
        /* 标题给侧栏让位，长标题在栏左边缘前省略号收尾，不钻到栏底下 */
        if (titleBar != null)
            titleBar.setPadding(dp(24), dp(16), dp(sidePanelWidthDp + 32), dp(12));
    }

    /** 旋转/分屏/画幅变化后重定形态；选集列数随栏宽重排，评论内容原样保留。 */
    private void refreshSidePanelForm() {
        if (!tabletMode || sidePanel == null || sideClosing) return;
        int beforeWidth = sidePanelWidthDp;
        boolean wasRail = sideRail;
        layoutSidePanel();
        if (sideTab == SIDE_EPISODES && sidePanelWidthDp != beforeWidth) buildSideEpisodes();
        if (sideRail && !wasRail && controlsShown) {
            handler.removeCallbacks(hideControls);
            handler.postDelayed(hideControls, 3000);
        }
    }

    private void buildSideEpisodes() {
        if (commentPanel != null) { commentPanel.destroy(); commentPanel = null; }
        sideContent.removeAllViews();
        sideSub.setText("当前第 " + currentEpisode + " 集 · 共 " + episodes.length() + " 集");
        ScrollView scroll = new ScrollView(this);
        scroll.setVerticalScrollBarEnabled(false);
        scroll.setClipToPadding(false);
        scroll.setPadding(dp(14), dp(2), dp(14), dp(16));
        GridLayout grid = new GridLayout(this);
        /* 列数随栏宽长（常驻栏约 5 列、抽屉约 6 列），格高 52 与上一版一致；
           栏高吃满标题与底栏之间，一屏能看的行数远多于旧浮层固定的 312dp。 */
        int contentWidth = Math.max(240, sidePanelWidthDp - 28);
        int cols = Math.max(4, contentWidth / 68);
        int cellWidth = contentWidth / cols - 6;
        grid.setColumnCount(cols);
        int currentIndex = -1;
        for (int i = 0; i < episodes.length(); i++) {
            JSONObject item = episodes.optJSONObject(i);
            if (item == null) continue;
            int number = item.optInt("number");
            if (number == currentEpisode) currentIndex = grid.getChildCount();
            TextView button = label(String.valueOf(number), 15,
                    number == currentEpisode ? Color.BLACK : Color.WHITE);
            button.setGravity(Gravity.CENTER);
            if (number == currentEpisode) button.setTypeface(null, Typeface.BOLD);
            button.setBackground(background(number == currentEpisode ? YELLOW : 0xFF2B2F36, 10));
            GridLayout.LayoutParams params = new GridLayout.LayoutParams();
            params.width = dp(cellWidth);
            params.height = dp(52);
            params.setMargins(dp(3), dp(3), dp(3), dp(3));
            grid.addView(button, params);
            button.setOnClickListener(v -> {
                /* 常驻栏点选不关栏（边播边挑下一集）；抽屉压着画面，点选即收 */
                if (!sideRail) closeSidePanel();
                switchTo(new Selection(currentItem, queueIndex, number));
            });
        }
        scroll.addView(grid, new FrameLayout.LayoutParams(-1, -2));
        sideContent.addView(scroll, new FrameLayout.LayoutParams(-1, -1));
        if (currentIndex >= 0) {
            int row = currentIndex / cols;
            scroll.post(() -> scroll.scrollTo(0, Math.max(0, dp(row * 58 - 58))));
        }
    }

    private void buildSideComments() {
        if (commentPanel != null) { commentPanel.destroy(); commentPanel = null; }
        sideContent.removeAllViews();
        sideSub.setText("第 " + currentEpisode + " 集 · 边播边看");
        CommentPanel panel = new CommentPanel(this, repository, currentId,
                currentEpisodeId(), currentEpisode, tvMode);
        panel.setEmbedded();
        commentPanel = panel;
        sideContent.addView(panel, new FrameLayout.LayoutParams(-1, -1));
    }

    private void closeSidePanel() {
        if (sidePanel == null || sideClosing) return;
        if (!animatorsEnabled()) { teardownSidePanel(); revealControls(); return; }
        sideClosing = true;
        LinearLayout closing = sidePanel;
        if (sideScrim != null) sideScrim.setVisibility(View.GONE);
        closing.animate().translationX(dp(sidePanelWidthDp + 16)).setDuration(180)
                .setInterpolator(new PathInterpolator(.2f, .8f, .25f, 1f))
                .withEndAction(() -> {
                    if (sidePanel == closing) { teardownSidePanel(); revealControls(); }
                })
                .start();
        revealControls();
    }

    /** 立即拆栏（季终浮层、重开时打断关闭动画用），不带动画与控件唤出。 */
    private void teardownSidePanel() {
        if (commentPanel != null) { commentPanel.destroy(); commentPanel = null; }
        if (sidePanel != null) { sidePanel.animate().cancel(); root.removeView(sidePanel); }
        if (sideScrim != null) root.removeView(sideScrim);
        sidePanel = null;
        sideScrim = null;
        sideContent = null;
        sideTabEpisodes = null;
        sideTabComments = null;
        sideSub = null;
        sideTab = SIDE_NONE;
        sideRail = false;
        sideClosing = false;
        episodesOpen = false;
        if (episodeTrigger != null) episodeTrigger.setText("选集");
        if (commentButton != null) commentButton.setColorFilter(Color.WHITE);
        if (titleBar != null && tabletMode) titleBar.setPadding(dp(24), dp(16), dp(22), dp(12));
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
        previewTime.setText(clock(previewTarget));
        int landscape = getResources().getConfiguration().orientation == Configuration.ORIENTATION_LANDSCAPE ? 1 : 0;
        int width = dp(landscape == 1 ? 160 : 136);
        int height = dp(landscape == 1 ? 112 : 105);
        int[] barLocation = new int[2];
        int[] rootLocation = new int[2];
        bar.getLocationOnScreen(barLocation);
        root.getLocationOnScreen(rootLocation);
        int usable = Math.max(1, bar.getWidth() - bar.getPaddingLeft() - bar.getPaddingRight());
        int thumbX = barLocation[0] - rootLocation[0] + bar.getPaddingLeft() + usable * progress / 1000;
        FrameLayout.LayoutParams params = (FrameLayout.LayoutParams) previewBubble.getLayoutParams();
        params.width = width;
        params.height = height;
        /* 平板侧栏开着时气泡右界收到栏左边缘，不钻到栏底下 */
        int rightLimit = root.getWidth() - width - dp(8)
                - (tabletMode && sidePanel != null && !sideClosing ? dp(sidePanelWidthDp + 16) : 0);
        params.leftMargin = Math.max(dp(8), Math.min(rightLimit, thumbX - width / 2));
        params.topMargin = Math.max(dp(72), barLocation[1] - rootLocation[1] - height - dp(12));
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
    private String cacheKey(String id, int episode) { return id + ":" + episode; }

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
            target.setImageBitmap(cached);
            if (target == poster && !activeFirstFrame) { target.setVisibility(View.VISIBLE); skeleton.setVisibility(View.GONE); }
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
                        target.setImageBitmap(bitmap);
                        if (target == poster && !activeFirstFrame) { target.setVisibility(View.VISIBLE); skeleton.setVisibility(View.GONE); }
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
        if (tabletMode) teardownSidePanel();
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
        final String id = currentItem.optString("id");
        final int episode = currentEpisode;
        final String key = cacheKey(id, episode);
        switchStartedAt = SystemClock.elapsedRealtime();
        if (sourceTask != null) sourceTask.cancel(true);
        stopSeekPreview();
        boolean reuse = key.equals(standbyKey) && standbyPlayer != null
                && standbyPlayer.getPlayerError() == null
                /* 还没 READY 的预取播放器不要复用：它的缓冲只到一半，提升过来
                   还得接着等，等于把「预取完成」和「从零开始」的坏处各吃一遍 */
                && standbyPlayer.getPlaybackState() == Player.STATE_READY;
        /* 预取到的播放地址是有时效的。停了很久再切过去，standby 里的地址可能已经过期，
           prepare 直接失败 —— 表现就是「这一集一直转圈」。超过 2 分半就丢掉重取。 */
        if (reuse && standbyPreparedAt > 0 && SystemClock.elapsedRealtime() - standbyPreparedAt > 150_000) {
            synchronized (episodeCache) { episodeCache.remove(key); }
            releaseStandby();
            reuse = false;
            Log.d("HuangGuoPlayback", "standby stale, refetch " + key);
        }
        Log.d("HuangGuoPlayback", "open " + key + " standby=" + key.equals(standbyKey) + " reuse=" + reuse);
        float volume = player.getVolume();
        /* 自动连播：上一集播完直接切下一集，且预取的那份已经 READY ——
           这种时候一个加载圈、一行海报都不该出现，画面直接接上。
           做不到无缝（standby 没就绪）就退回原来的加载表现。 */
        boolean seamless = seamlessNext && reuse;
        seamlessNext = false;
        if (!seamless) {
            player.pause();
            seekBar.setProgress(0);
            landscapeSeek.setProgress(0);
            updateMiniProgress(0, 1);
            timeText.setText("0:00 / 0:00");
            skeleton.setVisibility(View.VISIBLE);
            poster.setVisibility(View.INVISIBLE);
            poster.setImageDrawable(null);
            loading.setVisibility(View.VISIBLE);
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
        cancelPrefetch();
        loadPoster(currentItem, poster);
        player.stop();
        player.clearMediaItems();
        sourceTask = worker.submit(() -> {
            try {
                JSONObject data;
                synchronized (episodeCache) { data = episodeCache.get(key); }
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
                        loading.setVisibility(View.VISIBLE);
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
            warmEpisode(id, episode + 1);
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
        handler.postDelayed(reuseGuard, 2_500);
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
        if (!foreground || destroyed || seeking || previewPlayer != null || switching || player == null
                || currentSource == null || !activeFirstFrame || player.getPlaybackState() != Player.STATE_READY) return;
        long ahead = player.getBufferedPosition() - player.getCurrentPosition();
        long duration = player.getDuration();
        boolean fullyBuffered = duration > 0 && player.getBufferedPosition() >= duration;
        // 缓冲真的见底才把预取撤掉（原来是 2 秒，稍微抖一下就撤，撤了又建，来回拉锯）
        /* 150ms 见底才撤。800ms 太敏感：短剧在网络稍抖时会被来回撤/建，
           预取永远建不完，切集只能从头拉。 */
        if (!fullyBuffered && ahead < 150 && standbyPlayer != null) cancelPrefetch();
        // 快播完了就别再等 10 秒缓冲：短剧一集才一两分钟，等 10 秒等于等掉半集
        boolean nearEnd = duration > 0 && duration - player.getCurrentPosition() < 25_000;
        // 短剧（4 分钟以内）1.2 秒就开始预取下一集：等 5 秒的话一集才 60 秒，
        // 预取还没起来就已经播完了，切下一集只能从头拉，就是「切集要转圈好几秒」。
        long warmAhead = duration > 0 && duration < 240_000 ? 1_200 : 5_000;
        if (ahead < warmAhead && !fullyBuffered && !nearEnd) return;
        Selection next = adjacent(1);
        if (next == null) return;
        String id = next.item.optString("id");
        String key = cacheKey(id, next.episode);
        if (standbyPlayer != null || prefetchTask != null) return;
        /* 失败只退避 5 秒。以前是永久屏蔽：某一集取流失败一次，之后再也不预取，
           每次切到它都要现拉地址，看起来就是「这一集永远卡」。 */
        if (key.equals(failedStandbyKey) && SystemClock.elapsedRealtime() - failedStandbyAt < 5_000) return;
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
                    if (token != prefetchToken || selectionToken != loadToken || destroyed) return;
                    prefetchTask = null;
                    /* 只预热「播放地址」，不再提前建一个 standby 播放器。
                       提前建播放器确实能省掉 prepare 的两三百毫秒，但电视盒子上
                       把它提升为主播放器后经常不出首帧，界面一直停在加载中 ——
                       切回上一集再切回来（走重建）又好了。宁可按确定的路径重建，
                       地址已经在 episodeCache 里，切集不会再走网络解析。 */
                    Log.d("HuangGuoPlayback", "prefetch-address " + key + " ok");
                });
            } catch (Exception error) {
                runOnUiThread(() -> {
                    if (token != prefetchToken || destroyed) return;
                    prefetchTask = null;
                    failedStandbyKey = key;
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
        /* 平板常驻栏切集不关（高亮在 resetDanmaku 里刷新）；抽屉/手机照旧关 */
        if (episodesOpen && !sideRail) closeEpisodes();
        saveProgress(false);
        boolean wasAi = isAiQueue();
        int oldIndex = queueIndex;
        currentItem = selection.item;
        queueIndex = selection.index;
        currentEpisode = selection.episode;
        mediaLayer.setTranslationY(0);
        incoming.setTranslationY(0);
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
        incoming.setTranslationY(direction > 0 ? height : -height);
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
                    SeekBar bar = getResources().getConfiguration().orientation == Configuration.ORIENTATION_LANDSCAPE
                            ? landscapeSeek : seekBar;
                    seekBar.setProgress(progress);
                    landscapeSeek.setProgress(progress);
                    updateSeekPreview(bar, progress);
                    return true;
                }
                dragY = Math.max(-root.getHeight(), Math.min(root.getHeight(), event.getY() - touchStartY));
                int direction = dragY < 0 ? 1 : -1;
                Selection candidate = adjacent(direction);
                mediaLayer.setTranslationY(dragY);
                if (candidate != null) {
                    if (incoming.getVisibility() != View.VISIBLE || incomingDirection != direction)
                        showIncoming(candidate, direction);
                    incoming.setTranslationY((direction > 0 ? root.getHeight() : -root.getHeight()) + dragY);
                } else incoming.setVisibility(View.GONE);
                return true;
            case MotionEvent.ACTION_UP:
            case MotionEvent.ACTION_CANCEL:
                if (!dragging) return true;
                dragging = false;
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
                        if (episodesOpen && !sideRail) closeEpisodes();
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
                    incoming.animate().translationY(moveDirection > 0 ? root.getHeight() : -root.getHeight())
                            .setDuration(220).withEndAction(() -> incoming.setVisibility(View.GONE)).start();
                    if (!cancelled && Math.abs(dragY) > dp(76) && next == null)
                        toast(moveDirection > 0 ? "已经是最后一集" : "已经是第一集");
                }
                return true;
        }
        return true;
    }

    private void showEpisodes() {
        if (tabletMode) { openSidePanel(SIDE_EPISODES); return; }
        if (episodesOpen) { closeEpisodes(); return; }
        if (episodes.length() == 0 || isAiQueue()) { toast("当前作品没有选集"); return; }
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        int panelPadding = tabletMode ? 22 : 18;
        panel.setPadding(dp(panelPadding), dp(panelPadding), dp(panelPadding), dp(panelPadding));
        GradientDrawable background = background(0xF7242320, 12);
        background.setStroke(dp(1), 0xFF796D53);
        panel.setBackground(background);
        panel.setElevation(dp(18));
        panel.setClickable(true);
        TextView heading = label("选集", tabletMode ? 22 : 20, Color.WHITE);
        heading.setTypeface(null, Typeface.BOLD);
        panel.addView(heading, new LinearLayout.LayoutParams(-1, dp(36)));
        TextView current = label("当前第 " + currentEpisode + " 集", tabletMode ? 13 : 12, 0xFFC9C4B8);
        panel.addView(current, new LinearLayout.LayoutParams(-1, dp(30)));
        ScrollView scroll = new ScrollView(this);
        android.widget.GridLayout grid = new android.widget.GridLayout(this);
        grid.setColumnCount(tabletMode ? 5 : 4);
        for (int i = 0; i < episodes.length(); i++) {
            JSONObject item = episodes.optJSONObject(i);
            if (item == null) continue;
            int number = item.optInt("number");
            TextView button = label(String.valueOf(number), tabletMode ? 15 : 14,
                    number == currentEpisode ? Color.BLACK : Color.WHITE);
            button.setGravity(Gravity.CENTER);
            button.setBackground(background(number == currentEpisode ? YELLOW : 0xFF373D40, 10));
            android.widget.GridLayout.LayoutParams params = new android.widget.GridLayout.LayoutParams();
            params.width = dp(tabletMode ? 64 : 52); params.height = dp(tabletMode ? 52 : 46);
            params.setMargins(dp(3), dp(3), dp(3), dp(3));
            grid.addView(button, params);
            button.setOnClickListener(v -> { closeEpisodes(); switchTo(new Selection(currentItem, queueIndex, number)); });
        }
        scroll.addView(grid);
        panel.addView(scroll, new LinearLayout.LayoutParams(-1, dp(tabletMode ? 312 : 260)));
        int panelWidth = tabletMode ? 400 : 286;
        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(dp(panelWidth), -2, Gravity.BOTTOM | Gravity.RIGHT);
        params.bottomMargin = navigationInsetBottom + dp(tabletMode ? 104 : 88);
        params.rightMargin = dp(tabletMode ? 16 : 13);
        episodeScrim = new View(this);
        episodeScrim.setOnClickListener(v -> closeEpisodes());
        root.addView(episodeScrim, new FrameLayout.LayoutParams(-1, -1));
        root.addView(panel, params);
        episodePanel = panel;
        episodesOpen = true;
        episodeTrigger.setText("收起");
        panel.setPivotX(dp(panelWidth));
        panel.setPivotY(dp(tabletMode ? 440 : 380));
        panel.setAlpha(0);
        panel.setScaleX(.72f);
        panel.setScaleY(.12f);
        panel.setTranslationY(dp(10));
        panel.animate().alpha(1).scaleX(1).scaleY(1).translationY(0).setDuration(300)
                .setInterpolator(new android.view.animation.PathInterpolator(.2f, .8f, .2f, 1f)).start();
        revealControls();
    }

    private void closeEpisodes() {
        if (tabletMode && sideTab == SIDE_EPISODES) { closeSidePanel(); return; }
        if (!episodesOpen || episodePanel == null) return;
        LinearLayout closing = episodePanel;
        episodePanel = null;
        episodesOpen = false;
        if (episodeScrim != null) {
            root.removeView(episodeScrim);
            episodeScrim = null;
        }
        episodeTrigger.setText("选集");
        closing.animate().alpha(0).scaleX(.72f).scaleY(.12f).translationY(dp(10)).setDuration(220)
                .withEndAction(() -> root.removeView(closing)).start();
        revealControls();
    }

    /** 图标按钮的弹性位：竖屏窄的时候一起收窄，横屏富余的时候一起摊开。 */
    private LinearLayout.LayoutParams flexLp() {
        return new LinearLayout.LayoutParams(0, dp(tabletMode ? 46 : 34), 1f);
    }

    /** 竖屏、横屏都只有一排控件，这里只切横屏专属的进度/音量，不再搬动按钮。 */
    private void updateControlLayout() {
        boolean landscape = getResources().getConfiguration().orientation == Configuration.ORIENTATION_LANDSCAPE;
        if (landscapeSeek != null) landscapeSeek.setVisibility(landscape ? View.VISIBLE : View.GONE);
        if (volumeButton != null) volumeButton.setVisibility(landscape ? View.VISIBLE : View.GONE);
        if (volumeSeek != null) volumeSeek.setVisibility(landscape ? View.VISIBLE : View.GONE);
        if (seekBar != null) ((View) seekBar.getParent()).setVisibility(landscape ? View.GONE : View.VISIBLE);
        if (timeText != null) {
            LinearLayout.LayoutParams params = (LinearLayout.LayoutParams) timeText.getLayoutParams();
            params.width = dp(tabletMode ? (landscape ? 92 : 68) : (landscape ? 77 : 56));
            timeText.setLayoutParams(params);
        }
        if (tabletMode && controls != null) {
            /* 平板横屏底栏不通栏：控件簇上限 920dp 居中，拇指/视线不用横扫整幅 1280dp；
               竖屏（约 800dp）上限不生效、仍通栏。旋转/分屏时本方法会被 onConfigurationChanged
               再次调用，宽度按当前窗口重算，不会溢出。手机路径不进此分支。 */
            FrameLayout.LayoutParams controlsParams =
                    (FrameLayout.LayoutParams) controls.getLayoutParams();
            if (controlsParams != null) {
                controlsParams.width = Math.min(dp(920),
                        getResources().getDisplayMetrics().widthPixels);
                controlsParams.gravity = Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL;
                controls.setLayoutParams(controlsParams);
            }
        }
        updateTitleVisibility();
    }

    private void updateBookmarkButton() {
        if (bookmarkButton == null) return;
        boolean saved = currentId != null && store.hasBookmark(currentId);
        bookmarkButton.setImageResource(saved ? R.drawable.player_bookmark_selected : R.drawable.player_bookmark);
        bookmarkButton.setColorFilter(saved ? YELLOW : Color.WHITE);
        bookmarkButton.setSelected(saved);
        bookmarkButton.setContentDescription(saved ? "取消收藏" : "收藏作品");
    }

    private void updateTitleVisibility() {
        if (titleBar == null) return;
        if (tvMode) {
            // 电视端标题只在按下确定键后短暂出现，平时不占画面
            titleBar.setVisibility(tvInfoShown ? View.VISIBLE : View.INVISIBLE);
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
        /* 旋转/分屏：侧栏在常驻栏与抽屉之间降级/升级，内容与 tab 不丢 */
        if (tabletMode) { updateDanmakuBounds(); refreshSidePanelForm(); }
        root.requestApplyInsets();
        updateSystemBars();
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
        /* 平板投屏是盖在侧栏之上的临时浮层（elevation 更高），不拆平行侧栏 */
        if (!tabletMode) closeEpisodes();
        closeSpeedPanel();
        revealControls();
        handler.removeCallbacks(hideControls);

        final int count = devices.length();

        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(dp(tabletMode ? 22 : 18), dp(tabletMode ? 22 : 18),
                dp(tabletMode ? 22 : 18), dp(tabletMode ? 20 : 16));
        GradientDrawable shell = background(0xF7242320, 12);
        shell.setStroke(dp(1), 0xFF796D53);
        panel.setBackground(tabletGlass(shell));
        panel.setElevation(dp(tabletMode ? 28 : 18));
        panel.setClickable(true);

        TextView heading = label("投屏到设备", tabletMode ? 22 : 20, Color.WHITE);
        heading.setTypeface(null, Typeface.BOLD);
        panel.addView(heading, new LinearLayout.LayoutParams(-1, dp(36)));

        TextView sub = label("同一账号下 " + count + " 台在线，选一台开始播", tabletMode ? 13 : 12, 0xFFC9C4B8);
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
            row.setPadding(dp(tabletMode ? 16 : 12), 0, dp(tabletMode ? 16 : 12), 0);
            row.setBackground(background(0xFF373D40, 10));

            TextView title = label(name, tabletMode ? 15 : 14, Color.WHITE);
            title.setSingleLine(true);
            title.setEllipsize(android.text.TextUtils.TruncateAt.END);
            row.addView(title, new LinearLayout.LayoutParams(0, -1, 1f));

            TextView tag = label(pc ? "电脑 · 在线" : "电视 · 在线", tabletMode ? 12 : 11, 0xFF9AA3AC);
            LinearLayout.LayoutParams tagParams = new LinearLayout.LayoutParams(-2, -2);
            tagParams.leftMargin = dp(8);
            row.addView(tag, tagParams);

            row.setOnClickListener(v -> {
                closeCastPanel();
                castTo(device, cloud);
            });
            LinearLayout.LayoutParams rowParams = new LinearLayout.LayoutParams(-1, dp(tabletMode ? 56 : 48));
            rowParams.bottomMargin = dp(8);
            list.addView(row, rowParams);
        }
        scroll.addView(list);
        /* 设备多的时候面板不能长到屏幕上沿：最多露 4 行，剩下的在里面滚 */
        panel.addView(scroll, new LinearLayout.LayoutParams(-1,
                Math.min(count, 4) * dp(tabletMode ? 64 : 56) + dp(2)));

        int panelWidth = tabletMode ? 360 : 286;
        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(dp(panelWidth), -2, Gravity.BOTTOM | Gravity.RIGHT);
        params.bottomMargin = navigationInsetBottom + dp(tabletMode ? 104 : 88);
        params.rightMargin = dp(tabletMode ? 16 : 13);

        castScrim = new View(this);
        castScrim.setOnClickListener(v -> closeCastPanel());
        root.addView(castScrim, new FrameLayout.LayoutParams(-1, -1));
        root.addView(panel, params);
        castPanel = panel;

        panel.setPivotX(dp(panelWidth));
        panel.setPivotY(dp(tabletMode ? 380 : 320));
        panel.setAlpha(0);
        panel.setScaleX(.72f);
        panel.setScaleY(.12f);
        panel.setTranslationY(dp(10));
        panel.animate().alpha(1).scaleX(1).scaleY(1).translationY(0)
                .setDuration(tabletMode ? 240 : 300)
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
        return getResources().getConfiguration().orientation == Configuration.ORIENTATION_LANDSCAPE
                ? landscapeSeek : seekBar;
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
        /* PiP 小窗里不露控件：自动连播触发的 onIsPlayingChanged 也会走到这里。
           手机/TV 从不进 PiP（supportsPictureInPicture 只声明在 mobile manifest、
           进入口又只认 tabletMode），此守卫对它们恒为假。 */
        if (inPictureInPicture()) return;
        if (tvMode) { showTvInfo(); return; }
        if (!controlsShown) showControlsTransition();
        else controls.setVisibility(View.VISIBLE);
        updateTitleVisibility();
        if (centerToggle != null && loading.getVisibility() != View.VISIBLE && player != null && !player.isPlaying()) {
            centerToggle.setVisibility(View.VISIBLE);
            handler.removeCallbacks(hideCenterToggle);
            handler.postDelayed(hideCenterToggle, 3000);
        } else if (centerToggle != null) centerToggle.setVisibility(View.GONE);
        handler.removeCallbacks(hideControls);
        if (seasonEnded) { centerToggle.setVisibility(View.GONE); return; }
        /* 平板常驻栏与画面平行存在，控件照常自动收起；抽屉/手机选集开着时不收 */
        if ((!episodesOpen || sideRail) && !seeking && gestureMode != GESTURE_HOLD && speedPanel == null)
            handler.postDelayed(hideControls, 3000);
    }

    private final Runnable hideControls = () -> {
        if (tvMode) return;
        if (controls != null && !seasonEnded && !seeking && gestureMode != GESTURE_HOLD && speedPanel == null
                && (!episodesOpen || sideRail))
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

    /* ================= 平板画中画 =================
       只在平板、且用户主动切后台（Home/最近任务）时进：onUserLeaveHint 是唯一入口，
       返回键仍是退出（handlePlayerBack 不动），暂停/季终/未出首帧不进。
       本类没有 startActivity，进 PiP 不会误伤站内跳转。手机不进（tabletMode 守卫），
       TV 不进（tvMode 折叠 + supportsPictureInPicture 只写在 mobile manifest）。
       进 PiP 后 onPause 照常回调但画面可见：下面 onPause 只存进度不暂停，
       foreground 保持 true，预取与自动连播在小窗里继续——短剧一集一两分钟，
       PiP 的价值正是切去回消息时不用断播、不用回来手动续。
       API 26 的 PiP 类型引用全部在 PipHelper 里，本类只留编译期折叠的调用：
       tv/tvlegacy 里 BuildConfig.TV 恒 true，下面两个调用点被 javac 整段折掉，
       API 22 老电视加载 PlayerActivity 不再触碰任何 API 26 类型。 */
    private boolean inPictureInPicture() {
        return !BuildConfig.TV && PipHelper.isInPictureInPicture(this);
    }

    @Override protected void onUserLeaveHint() {
        super.onUserLeaveHint();
        /* 整个 PiP 入口包在 !BuildConfig.TV 里：电视包 javac 折叠后
           只剩 super 调用，PipHelper 引用不进电视包字节码 */
        if (!BuildConfig.TV) {
            if (!tabletMode || Build.VERSION.SDK_INT < 26 || destroyed || isFinishing() || seasonEnded) return;
            if (player == null || !player.isPlaying() || !activeFirstFrame) return;
            closeSpeedPanel();
            closeCastPanel();
            closeDanmakuPanel();
            if (commentPanel != null) closeComments();
            closeEpisodes();
            PipHelper.enter(this, videoWidth, videoHeight);
        }
    }

    @android.annotation.TargetApi(26)
    @Override public void onPictureInPictureModeChanged(boolean inPip, Configuration newConfig) {
        super.onPictureInPictureModeChanged(inPip, newConfig);
        if (inPip) {
            handler.removeCallbacks(hideControls);
            handler.removeCallbacks(hideCenterToggle);
            if (controls != null) controls.setVisibility(View.INVISIBLE);
            if (titleBar != null) titleBar.setVisibility(View.INVISIBLE);
            if (miniProgress != null) miniProgress.setVisibility(View.GONE);
            if (centerToggle != null) centerToggle.setVisibility(View.GONE);
            if (commentHost != null) commentHost.setVisibility(View.GONE);
            if (danmakuView != null) {
                danmakuView.setVisibility(View.INVISIBLE);
                danmakuView.setAnimating(false);
            }
        } else {
            if (danmakuView != null) {
                danmakuView.setVisibility(View.VISIBLE);
                if (player != null) danmakuView.setAnimating(player.isPlaying());
            }
            revealControls();
        }
    }

    @Override protected void onPause() {
        if (inPictureInPicture()) {
            if (player != null) saveProgress(false);
            super.onPause();
            return;
        }
        foreground = false;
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
        if (danmakuView != null) danmakuView.setAnimating(false);
        if (player != null) { saveProgress(false); player.pause(); }
        super.onPause();
    }

    @Override protected void onStop() {
        /* 平板 PiP 被关掉时只走 onStop/onDestroy（onPause 在进 PiP 时已走过、且没暂停）：
           在这里停住，避免小窗关了声音还在。非 PiP 路径 onPause 已暂停，
           isPlaying 为 false，此分支不触发；手机/TV 的 tabletMode 恒假。 */
        if (tabletMode && player != null && player.isPlaying()) {
            saveProgress(false);
            player.pause();
        }
        super.onStop();
    }

    @Override protected void onResume() {
        super.onResume();
        foreground = true;
        updateSystemBars();
        if (danmakuView != null && player != null) danmakuView.setAnimating(player.isPlaying());
        maybePrepareNext();
    }

    private void handlePlayerBack() {
        if (commentPanel != null) { closeComments(); return; }
        if (danmakuPanel != null) { closeDanmakuPanel(); return; }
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

    private static final String[] TV_BAR_LABELS = {
            "播放/暂停", "上一集", "下一集", "选集", "倍速", "收藏", "弹幕", "评论"
    };

    private void buildTvBar() {
        if (!tvMode || tvBar != null) return;
        tvBar = new LinearLayout(this);
        tvBar.setOrientation(LinearLayout.HORIZONTAL);
        tvBar.setGravity(Gravity.CENTER);
        tvBar.setPadding(dp(44), dp(16), dp(44), dp(12));
        /* 贴底一条渐隐黑带，六个控件一字排开、均分宽度。
           以前是一块浮在画面下部的圆角卡片，两行八颗按钮，既挡画面又像设置面板。 */
        tvBar.setBackground(new GradientDrawable(GradientDrawable.Orientation.BOTTOM_TOP,
                new int[]{0xF2000000, 0x00000000}));
        for (int i = 0; i < TV_BAR_LABELS.length; i++) {
            final int index = i;
            TextView item = label(TV_BAR_LABELS[i], 16, Color.WHITE);
            item.setGravity(Gravity.CENTER);
            item.setTypeface(null, Typeface.BOLD);
            item.setClickable(true);
            item.setOnClickListener(v -> tvBarAction(index));
            LinearLayout.LayoutParams itemParams = new LinearLayout.LayoutParams(0, dp(50), 1f);
            itemParams.setMargins(dp(6), 0, dp(6), 0);
            tvBar.addView(item, itemParams);
            tvBarItems.add(item);
        }
        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM);
        params.bottomMargin = navigationInsetBottom + dp(22);
        root.addView(tvBar, params);
        tvBar.setVisibility(View.GONE);
        paintTvBar();
    }

    private void paintTvBar() {
        for (int i = 0; i < tvBarItems.size(); i++) {
            TextView item = tvBarItems.get(i);
            boolean on = i == tvBarIndex;
            item.setBackground(background(on ? 0xFFFFFFFF : 0x00FFFFFF, 10));
            item.setTextColor(on ? 0xFF14181D : 0xFFF2F3F5);
            item.setScaleX(on ? 1.05f : 1f);
            item.setScaleY(on ? 1.05f : 1f);
        }
        if (tvBarItems.size() > 4) tvBarItems.get(4).setText("倍速 " + speedLabel(manualSpeed));
        if (tvBarItems.size() > 5) {
            boolean saved = currentId != null && store.hasBookmark(currentId);
            tvBarItems.get(5).setText(saved ? "已收藏" : "收藏");
        }
        if (tvBarItems.size() > 6) tvBarItems.get(6).setText(danmakuOn ? "弹幕" : "弹幕 关");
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
        /* 顶部时间常驻：控件条在的时候就一直显示，别用 toast 一下一下地弹 */
        if (tvClock != null) {
            tvClock.setText(player != null && player.getDuration() > 0
                    ? clock(player.getCurrentPosition()) + " / " + clock(player.getDuration()) : "");
            tvClock.setVisibility(View.VISIBLE);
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
        if (tvClock != null) tvClock.setVisibility(View.GONE);
        tvInfoShown = false;
        handler.removeCallbacks(hideTvInfo);
        updateTitleVisibility();
    }

    private void tvBarAction(int index) {
        armTvBarTimeout();
        switch (index) {
            case 0:
                tvTogglePlay();
                break;
            case 1:
                tvSwitchEpisode(-1);
                break;
            case 2:
                tvSwitchEpisode(1);
                break;
            case 3:
                showTvEpisodes();
                break;
            case 4: {
                float[] speeds = {1f, 1.25f, 1.5f, 2f, .75f};
                int at = 0;
                for (int i = 0; i < speeds.length; i++) if (Math.abs(speeds[i] - manualSpeed) < .01f) at = i;
                manualSpeed = speeds[(at + 1) % speeds.length];
                applyPlaybackSpeed(manualSpeed);
                paintTvBar();
                showTvInfo();
                break;
            }
            case 5:
                if (bookmarkButton != null) bookmarkButton.performClick();
                paintTvBar();
                break;
            case 6:
                /* 面板开在控件条上面会打架：先收条，再弹板 */
                hideTvBar();
                showDanmakuPanel();
                break;
            case 7:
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
}
