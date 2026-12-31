package com.veyra.gybeyond;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.ActivityNotFoundException;
import android.content.pm.ActivityInfo;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Build;
import android.os.Bundle;
import android.net.Uri;
import android.net.http.SslError;
import android.provider.Settings;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.KeyEvent;
import android.view.inputmethod.InputMethodManager;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.view.RoundedCorner;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.SslErrorHandler;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.JsResult;
import android.window.BackEvent;
import android.window.OnBackAnimationCallback;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.ProgressBar;
import androidx.core.content.FileProvider;
import androidx.webkit.WebViewAssetLoader;
import android.os.Handler;
import android.os.Looper;
import android.webkit.WebResourceResponse;
import android.webkit.WebResourceError;
import android.webkit.RenderProcessGoneDetail;
import org.json.JSONTokener;

import org.json.JSONArray;
import org.json.JSONObject;
import java.io.File;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URLEncoder;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.URL;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    private static final String TAG = "HuangGuo";
    private static final int AVATAR_PICKER = 7101;
    /* 刷剧 Activity 的请求码；电视端没有刷剧，常量留着不影响 */
    private static final int BINGE_REQUEST = 7102;
    /* 4 条太紧：打开详情时 detail + 收藏状态 + 观看进度 + 片单同时进来就占满了，
       任何一条慢一点，后面的全排队。6 条既能并行又不至于把手机网络挤死。 */
    private final ExecutorService requests = Executors.newFixedThreadPool(6);
    /* Pad 搜索联想专用单线程：私密源联想是全量搜索，串行跑且不占桥 6 线程池，
       打字再快也只排一个，正式搜索/其它请求不受联想拖累。仅 PAD 路由进来。 */
    private final ExecutorService suggestRequests = Executors.newSingleThreadExecutor();
    /* 后台自动网络任务（账号同步、设备心跳轮询、热更新检查、远程配置恢复）专用池。
       这些请求会打用户的后端，后端合并/忙碌时每个要占住线程 8~12 秒（读超时）。
       以前它们和前端 api('home')/api('library') 共用 requests 池，后端一卡就把
       6 个线程占满，纯本地的界面请求只能排队 —— 表现就是「后端卡连切底栏都卡」。
       分流到独立池后，后端再慢也只堵这里，前台交互专用 requests 池不受影响。 */
    private final ExecutorService backendRequests = Executors.newFixedThreadPool(3);
    private volatile long lastLibrarySyncAt = 0;
    private final ExecutorService localRequests = Executors.newSingleThreadExecutor();
    /* 封面单独一条池：一屏 20 多张，2 个线程就是两路串行，每张境外 CDN 300ms~3s，
       24 张排下来要十几秒 —— 用户看到的就是「封面一张一张往外蹦」。8 路和 OkHttp
       的连接池（默认 5 个空闲连接）匹配，再多也不会更宽，只是多排几个等着。 */
    private final ExecutorService coverRequests = Executors.newFixedThreadPool(8);
    private WebView webView;
    private FrameLayout root;
    private View splash;
    /** 渲染自检失败时盖在页面上的原生说明层（只电视端用） */
    private View renderNotice;
    private FrameLayout bingeVideoLayer;
    // 玻璃底板层：夹在原生视频层与 WebView 之间，负责把视频糊掉后透出给 WebView 里的玻璃板
    private BingeEngine bingeEngine;
    private final BingeEngine.Callback bingeCallback = new BingeEngine.Callback() {
        @Override public Activity getActivity() { return MainActivity.this; }
        @Override public void onShowLoaded(String title, String description, String cover, String id, int index) {
            runOnUiThread(() -> {
                if (isDestroyed() || webView == null) return;
                try {
                    String json = new JSONObject().put("title", title)
                            .put("description", description).put("cover", cover)
                            .put("id", id).put("index", index).toString();
                    webView.evaluateJavascript("window.hgBingeUpdate && window.hgBingeUpdate(" + json + ")", null);
                } catch (Exception ignored) { }
            });
        }
        @Override public void onShowFailed(String message) {
            runOnUiThread(() -> {
                if (isDestroyed() || webView == null) return;
                webView.evaluateJavascript("window.hgBingeFailed && window.hgBingeFailed("
                        + JSONObject.quote(message) + ")", null);
            });
        }
        // 冷启动记忆恢复：真海报上屏 → 让 WebView 撤掉它自己垫的那张占位海报
        @Override public void onPosterReady() {
            runOnUiThread(() -> {
                if (isDestroyed() || webView == null) return;
                webView.evaluateJavascript("window.hgBingePosterReady && window.hgBingePosterReady()", null);
            });
        }
    };
    private DualContentRepository repository;
    private AppStore store;
    private AccountService account;
    private UpdateManager updates;
    private HotUpdateManager hotUpdates;
    private HotUpdateManager.Session hotSession;
    private boolean migratingOrigin;
    private boolean resourceReady;
    private final Handler hotHandler = new Handler(Looper.getMainLooper());
    private final Runnable resourceTimeout = () -> recoverResources();
    private File pendingUpdateApk;
    private OnBackInvokedCallback backCallback;
    private boolean backRegistered;
    private int backProgressGeneration;
    private float pendingBackProgress = -1f;
    private boolean backProgressInFlight;
    private int backViewLeft;
    private int backViewWidth;
    private float backLeadPx;
    private volatile float statusBarInsetDp;
    private volatile float bottomInsetDp;
    private volatile float leftInsetDp;
    private boolean detailSystemBars;
    // Web 管理台「下载到手机」：设备心跳 + 指令领取（前台每 40 秒一次）
    private DeviceLink deviceLink;
    private final Handler deviceHandler = new Handler(Looper.getMainLooper());
    private boolean deviceLoopRunning;
    private volatile boolean deviceRegistered;
    /** 连续没领到指令的轮数（电视轮询退避用）；领到指令/回前台/按键时清零。 */
    private volatile int deviceIdlePolls;
    /** 上一轮 poll 还没回来时不叠发：慢网络下 5 秒一轮会堆出并发领取。 */
    private volatile boolean devicePollInFlight;
    /** 远程服务器配置是否已从账号里恢复过（每次登录/冷启动各一次） */
    private volatile boolean remotesRestored;
    // 大屏适配：phone/tablet/tv 由 DeviceProfile 判定，页面据此加载对应布局与遥控焦点。
    // tvCapture 为 true 时方向键/确认键由页面接管（遥控导航），输入框聚焦时页面会临时关掉。
    private String deviceType = DeviceProfile.PHONE;
    private volatile boolean tvCapture = true;
    /* 软键盘可见性：输入框聚焦时页面会 setTvCapture(false) 把方向键交还系统 IME；
       但收键盘的第一次返回往往被 IME 自己吞掉，网页 hgBack 收不到、input 不 blur，
       tvCapture 一直 false → 方向键再也回不到 TV 焦点系统（输完账号/密码按返回
       光标卡住、上下切不动）。这里从原生检测布局高度变化判断软键盘收起，主动回调
       网页 veyraExitInput() 把焦点还给包装层并恢复 tvCapture。 */
    private volatile boolean imeVisible = false;
    private long lastImeExitNotify = 0L;
    private int lastUsableHeight = 0;
    private android.view.ViewTreeObserver.OnGlobalLayoutListener imeExitListener = null;
    private LanTextRelay textRelay;
    /** 电视端首页退出确认层（活动内 overlay，只在返回键落到首页时出现）。 */
    private View exitOverlay;
    /** 扫码登录：电视这边二维码里的一次性码（4 分钟内复用，避免重渲染就换码）。 */
    private volatile String activeLoginCode = "";
    private volatile long activeLoginCodeAt;
    private static final int REQUEST_QR_LOGIN = 0x51;

    /** 全局崩溃日志：任何未捕获 Throwable（含 native 崩前能到 Java 层的 Error）都写入 filesDir/crash.log，
     *  app.js 启动时经 "crash-log" bridge 读取展示，便于排查闪退。每次启动先清空并写版本头：日志永远只属于当前版本。 */
    private void installCrashLogger() {
        try {
            // 每次启动清空旧 crash.log 并写入版本头：区分新旧版本日志，避免历史残留误导排查
            try {
                String ver = "unknown";
                try { ver = getPackageManager().getPackageInfo(getPackageName(), 0).versionName; } catch (Exception ignored) { }
                java.io.File f0 = new java.io.File(getFilesDir(), "crash.log");
                java.io.FileOutputStream fos0 = new java.io.FileOutputStream(f0, false);
                fos0.write(("=== Veyra " + ver + " 启动于 "
                        + new java.text.SimpleDateFormat("yyyy-MM-dd HH:mm:ss", java.util.Locale.US).format(new java.util.Date()) + " ===\n").getBytes("UTF-8"));
                fos0.close();
            } catch (Exception ignored) { }
            Thread.UncaughtExceptionHandler prev = Thread.getDefaultUncaughtExceptionHandler();
            Thread.setDefaultUncaughtExceptionHandler((thread, throwable) -> {
                try {
                    StringBuilder sb = new StringBuilder();
                    sb.append("time=").append(System.currentTimeMillis()).append(" thread=").append(thread.getName()).append('\n');
                    java.io.StringWriter sw = new java.io.StringWriter();
                    throwable.printStackTrace(new java.io.PrintWriter(sw));
                    sb.append(sw);
                    sb.append('\n');
                    java.io.File f = new java.io.File(getFilesDir(), "crash.log");
                    java.io.FileOutputStream fos = new java.io.FileOutputStream(f, true);
                    fos.write(sb.toString().getBytes("UTF-8"));
                    fos.close();
                    // 单独写一份"上次崩溃"快照：覆盖写、启动不清空，供下次启动原生弹窗展示 + 一键复制
                    java.io.File flast = new java.io.File(getFilesDir(), "crash_last.log");
                    java.io.FileOutputStream fosl = new java.io.FileOutputStream(flast, false);
                    fosl.write(sb.toString().getBytes("UTF-8"));
                    fosl.close();
                    android.util.Log.e(TAG, "uncaught crash", throwable);
                } catch (Exception ignored) { }
                if (prev != null) prev.uncaughtException(thread, throwable);
            });
        } catch (Exception ignored) { }
    }

    private String crashLog() {
        try {
            StringBuilder sb = new StringBuilder();
            java.io.File f = new java.io.File(getFilesDir(), "crash.log");
            if (f.exists()) {
                byte[] b = java.nio.file.Files.readAllBytes(f.toPath());
                String s = new String(b, "UTF-8");
                // 启动版本头（=== Veyra x 启动于 ===）不是崩溃；真正的未捕获异常以 "time=" 开头。
                // 只有存在真实堆栈时才返回，避免每次启动误报"上次崩溃"并写剪贴板。
                int idx = s.indexOf("time=");
                if (idx >= 0) sb.append(s.substring(idx));
            }
            // 注意：filesDir/native.log 是合并引擎的普通阶段日志，不是崩溃日志，不再作为崩溃提示来源。
            return sb.toString();
        } catch (Exception e) { return ""; }
    }

    /** 读取上次崩溃快照（crash_last.log，覆盖写、启动不清空），无则返回 null。 */
    private String readCrashLast() {
        try {
            java.io.File f = new java.io.File(getFilesDir(), "crash_last.log");
            if (!f.exists() || f.length() == 0) return null;
            byte[] b = new byte[(int) f.length()];
            java.io.FileInputStream fis = new java.io.FileInputStream(f);
            try { fis.read(b); } finally { fis.close(); }
            String s = new String(b, "UTF-8").trim();
            return s.isEmpty() ? null : s;
        } catch (Exception e) { return null; }
    }

    /** 启动时检查上次崩溃：有快照则弹窗展示，支持一键复制。 */
    private void checkLastCrash() {
        hotHandler.postDelayed(() -> {
            if (isDestroyed() || isFinishing()) return;
            String log = readCrashLast();
            if (log == null) return;
            /*
             * 先删快照再弹窗，不能等 dismiss 回调。
             * 这弹窗之前是 setCancelable(false)、按钮又拿不到遥控器焦点，
             * 电视上根本关不掉 → dismiss 不触发 → 快照永远留在盘里 → 每次启动都弹，App 没法用。
             * 删在这里，哪怕用户这次仍然关不掉、直接强杀进程，下次启动也是干净的。
             */
            try { new java.io.File(getFilesDir(), "crash_last.log").delete(); } catch (Exception ignored) { }
            showCrashDialog(log);
        }, 700);
    }

    private void showCrashDialog(String log) {
        try {
            android.widget.TextView tv = new android.widget.TextView(this);
            tv.setText(log);
            tv.setTextIsSelectable(true);
            tv.setTypeface(android.graphics.Typeface.MONOSPACE);
            tv.setTextSize(12f);
            tv.setTextColor(0xFFDFE3EA);
            tv.setPadding(28, 22, 28, 22);
            // 文本本身不抢焦点，否则遥控器上下键会在正文里打转，永远到不了按钮
            tv.setFocusable(false);
            tv.setFocusableInTouchMode(false);
            android.widget.ScrollView scroll = new android.widget.ScrollView(this);
            scroll.setFocusable(false);
            scroll.addView(tv, new FrameLayout.LayoutParams(-1, -2));
            // 日志动辄几十行，限高，别把下面两个按钮顶到屏幕外面
            int maxHeight = (int) (getResources().getDisplayMetrics().heightPixels * 0.45f);
            FrameLayout holder = new FrameLayout(this);
            holder.addView(scroll, new FrameLayout.LayoutParams(-1, maxHeight));

            android.app.AlertDialog dialog = new android.app.AlertDialog.Builder(this)
                    .setTitle("检测到上次崩溃")
                    .setView(holder)
                    .setPositiveButton("复制日志", (d, w) -> {
                        try {
                            ClipboardManager cm = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
                            cm.setPrimaryClip(ClipData.newPlainText("Veyra崩溃日志", log));
                            android.widget.Toast.makeText(this, "已复制，请粘贴发给开发者", android.widget.Toast.LENGTH_LONG).show();
                        } catch (Exception ignored) { }
                    })
                    .setNegativeButton("关闭", null)
                    // 电视上必须能按返回键退出：原来是 false，遥控器又没焦点，等于锁死
                    .setCancelable(true)
                    .create();
            // 遥控器：返回 / 确定 / 菜单 任意一个都当"关闭"
            dialog.setOnKeyListener((d, keyCode, event) -> {
                if (event.getAction() != android.view.KeyEvent.ACTION_DOWN) return false;
                switch (keyCode) {
                    case android.view.KeyEvent.KEYCODE_BACK:
                    case android.view.KeyEvent.KEYCODE_DPAD_CENTER:
                    case android.view.KeyEvent.KEYCODE_ENTER:
                    case android.view.KeyEvent.KEYCODE_NUMPAD_ENTER:
                    case android.view.KeyEvent.KEYCODE_MENU:
                    case android.view.KeyEvent.KEYCODE_ESCAPE:
                        d.dismiss();
                        return true;
                    default:
                        return false;
                }
            });
            // 无论复制还是关闭，dismiss 后清掉快照，避免每次启动重复弹
            dialog.setOnDismissListener(d -> {
                try { new java.io.File(getFilesDir(), "crash_last.log").delete(); } catch (Exception ignored) { }
            });
            dialog.show();
            // 焦点直接压在「关闭」上，按遥控器确定键就能关
            android.widget.Button close = dialog.getButton(android.content.DialogInterface.BUTTON_NEGATIVE);
            if (close != null) {
                close.setFocusable(true);
                close.setFocusableInTouchMode(true);
                close.requestFocus();
            }
        } catch (Exception e) {
            android.util.Log.e(TAG, "崩溃弹窗失败", e);
        }
    }

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        com.hongguotv.core.AppContext.init(this);
        HongguoRepository.setContext(this);   // 公开源封面磁盘缓存要用应用上下文
        installCrashLogger();
        // 形态是编译期常量：电视包恒为 tv，手机包按最小宽度分 phone / tablet。
        // 这里不再有任何探测或多重兜底 —— 包是分开打的，形态没有"猜错"的余地。
        deviceType = DeviceProfile.type(this);
        // 手机 / 平板一律不再请求方向（manifest 里也不写 screenOrientation）。
        //
        // 这不是为了能转，恰恰相反 —— 是让横着用的平板别再被塞进一条竖框里。
        // Android 12L 起，声明了固定方向的应用在大屏上会被降级成「兼容窗口」：
        // 界面被压成一列竖条居中、两侧留黑边，看起来就像没适配。BingeEngine 进刷剧时
        // 还会再调一次 PORTRAIT、退出时调 UNSPECIFIED，于是同一台机器会在「铺满」和
        // 「一列」之间来回跳 —— 用户看到的就是切一次刷剧换一次版式。
        // 现在把加锁的地方全部拆掉，窗口尺寸只由屏幕决定。
        // 电视仍然锁横屏：盒子的输出就是横的，锁住能避免个别固件把画面转过来。
        if (DeviceProfile.TV.equals(deviceType)) {
            try { setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE); } catch (Exception ignored) { }
        }
        /* 不在这里 startPublic：冷启动时 ContentMode 单例新建、默认就是 PUBLIC；
           onCreate 还会在 recreate（热更新应用/渲染进程恢复/形态锁定）时重跑，
           无条件重置会把刚进入的私密模式打回公开（点开关放完启动动画还是红果）。
           私密解锁只存内存的语义靠进程死亡自然失效，不靠这里清。 */
        hotUpdates = HotUpdateManager.get(this);
        hotSession = hotUpdates.beginSession();
        repository = new DualContentRepository(this, ContentMode.get(this).active(), hotSession.site);
        store = new AppStore(this);
        android.content.SharedPreferences hotPrefs = getSharedPreferences("hot-updates", MODE_PRIVATE);
        String previousRules = hotPrefs.getString("siteFingerprint", "");
        if (!previousRules.isEmpty() && !previousRules.equals(hotSession.site.fingerprint)) store.clearCache();
        hotPrefs.edit().putString("siteFingerprint", hotSession.site.fingerprint).apply();
        // 电视包不参与「老 file:// 存储迁移」：那是给 app.html 换源用的，
        // 而电视首启如果先加载 app.html，就会拿手机布局糊在电视上（甚至白屏卡住）。
        migratingOrigin = !BuildConfig.UNIVERSAL && !Form.isTv()
                && !hotPrefs.getBoolean("originMigrated", false);
        account = new AccountService(this, store);
        try { store.activateUser(account.userId()); }
        catch (Exception error) { Log.w(TAG, "无法恢复账号数据", error); }
        updates = new UpdateManager(this);
        if ((getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true);
        }
        root = new FrameLayout(this);
        // 刷剧原生视频层：垫在 webView 之下（先 add，叠在底层）。平时 GONE，进刷剧时由 BingeEngine 显示。
        bingeVideoLayer = new FrameLayout(this);
        bingeVideoLayer.setVisibility(View.GONE);
        root.addView(bingeVideoLayer, new FrameLayout.LayoutParams(-1, -1));
        webView = new WebView(this);
        webView.setBackgroundColor(Color.TRANSPARENT);
        root.addView(webView, new FrameLayout.LayoutParams(-1, -1));
        buildSplash();
        setContentView(root);
        installImeExitWatcher();
        /* 电视端必须自己接管返回。manifest 里开了 enableOnBackInvokedCallback，
           targetSdk 36 下系统不再调用 onBackPressed；而 tv.js 从头到尾没调过
           setBackEnabled，回调也就一直没注册。结果 BACK 落到系统默认行为，
           直接把 Activity finish 掉——表现就是"除了播放页，哪里按返回都退桌面"。
           页面加载前就注册上，别等 JS。
           Pad 同理且更进一步：回调常驻注册、永不注销（见 updateBackRegistration）。
           手机端靠前端 setBackEnabled 在根层注销回调、换系统预测返回退出动画；
           Pad 的要求是"只有首页根层才退出"，前端注册状态一旦与路由脱节
           （漏调 updateBackEnabled、浮层没登记），侧滑就直接掉桌面。
           常驻注册后每次返回都问前端 hgBack，根层返回 false 才退到桌面，
           脱节最多是多问一次，永远不会误退。代价：根层侧滑没有系统退出动画，
           直接 moveTaskToBack（状态保留，和手机根层返回同一落点）。 */
        // 通用包 TV/legacy 形态与单独 TV 包同路：返回回调常驻注册，首页根层
        // 返回走 handleBack 弹退出确认（手机/Pad 形态不加退出框，Pad 只常驻防误退）。
        if (Form.isTv() || Form.isPad()) updateBackRegistration(true);
        hotHandler.postDelayed(this::hideSplash, 9000);
        startTextRelay();
        UiRefreshRate.apply(this, webView);
        if (Build.VERSION.SDK_INT >= 30) getWindow().setDecorFitsSystemWindows(false);
        if (Build.VERSION.SDK_INT >= 28) {
            WindowManager.LayoutParams attributes = getWindow().getAttributes();
            attributes.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            getWindow().setAttributes(attributes);
        }
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets safe = insets.getInsets(WindowInsets.Type.systemBars());
                float density = getResources().getDisplayMetrics().density;
                statusBarInsetDp = safe.top / density;
                // 底部不再由 Window 留白：WebView 铺到屏幕最底，手势条/导航栏区域由
                // 前端底栏自己让开（#dock 的 bottom 加 --safe-bottom）。
                // 这样做页面背景能一直延伸到手势条下面，手势条是浮在底栏同色背景上，
                // 而不是浮在一条跟页面不一致的空白带上——微信、酷安都是这个做法。
                bottomInsetDp = safe.bottom / density;
                leftInsetDp = safe.left / density;
                root.setPadding(safe.left, 0, safe.right, 0);
            } else {
                statusBarInsetDp = insets.getSystemWindowInsetTop() / getResources().getDisplayMetrics().density;
                root.setPadding(insets.getSystemWindowInsetLeft(), 0,
                        insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            }
            publishWindowInsets();
            return insets;
        });
        applyTheme();
        webView.getSettings().setJavaScriptEnabled(true);
        webView.getSettings().setDomStorageEnabled(true);
        webView.getSettings().setAllowFileAccess(migratingOrigin);
        webView.getSettings().setAllowFileAccessFromFileURLs(false);
        webView.getSettings().setAllowUniversalAccessFromFileURLs(false);
        webView.getSettings().setMediaPlaybackRequiresUserGesture(true);
        // 全局禁用长按文本选择（复制/分享/全选/搜索/朗读等系统菜单）与触摸触感。
        // 注意：输入框聚焦时通过 JS 的 input-edit 回调临时放行（仅选中文字时系统震动），
        // 非输入区域保持禁选禁震，避免误触系统菜单。
        webView.setLongClickable(false);
        webView.setHapticFeedbackEnabled(false);
        webView.setOnLongClickListener(v -> true);
        webView.setClickable(true);
        WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", path -> hotUpdates.resource(hotSession, path)).build();
        webView.setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return loader.shouldInterceptRequest(request.getUrl());
            }
            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                if (HotUpdateManager.trusted(Uri.parse(url))) {
                    resourceReady = false;
                    hotHandler.removeCallbacks(resourceTimeout);
                    if (hotSession.trial) hotHandler.postDelayed(resourceTimeout, 15_000);
                }
            }
            @Override public void onPageCommitVisible(WebView view, String url) {
                /* 页面首帧已经画出来了：撤掉启动页，别让用户对着 logo 等数据 */
                hideSplash();
            }
            @Override public void onPageFinished(WebView view, String url) {
                if (migratingOrigin && "file:///android_asset/app.html".equals(url)) {
                    view.evaluateJavascript("localStorage.getItem('adult-confirmed')", value -> {
                        if (isDestroyed()) return;
                        try {
                            Object confirmed = new JSONTokener(value).nextValue();
                            getSharedPreferences("hot-updates", MODE_PRIVATE).edit().putBoolean("originMigrated", true)
                                    .putBoolean("adultConfirmed", "1".equals(confirmed)).apply();
                        } catch (Exception ignored) { }
                        migratingOrigin = false;
                        view.getSettings().setAllowFileAccess(false);
                        view.loadUrl(uiUrl());
                    });
                    return;
                }
                /* onPageCommitVisible 是 API 23 才有的回调：Android 5.1（API 22）的
                   老电视永远等不到它，splash 只能靠 9 秒超时撤，冷启动必看满 9 秒。
                   onPageFinished 从 API 1 就有，老电视包在这里撤 splash；
                   hideSplash 幂等（splash 已撤时直接返回），9 秒超时仍作兜底。
                   LEGACY 是编译期常量，手机/新 TV 的这条分支会被 javac 折掉，行为不变。 */
                if (Form.isLegacy()) hideSplash();
                publishWindowInsets();
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !HotUpdateManager.trusted(request.getUrl());
            }
            /* WebResourceRequest 版 shouldOverrideUrlLoading 是 API 24 才有的：
               API 22 的老电视只会回调这个旧签名，不补的话默认实现放行一切跳转，
               与新系统的拦截行为不一致。这里与新签名同判据。API 24+ 框架只调
               新签名，这个方法在手机/新 TV 上不会被调用，行为不变。 */
            @SuppressWarnings("deprecation")
            @Override public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return url == null || !HotUpdateManager.trusted(Uri.parse(url));
            }
            /* 老电视（API 22）系统 CA 库停在 2015 年前后，不信任 Let's Encrypt 等
               新根证书：WebView 里直连 https 的海报/头像等子资源会因证书校验失败
               变灰块。后端是 Gy 自建可控的，老电视包放行证书错误；主页面是
               file:// 本地页、跳转又被上面两个 shouldOverrideUrlLoading 拦在
               可信源内，放行的只是子资源加载。LEGACY 编译期折叠，手机/新 TV
               仍走系统默认（super 即取消加载），行为不变。 */
            @Override public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                if (Form.isLegacy()) handler.proceed();
                else super.onReceivedSslError(view, handler, error);
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame() && hotSession.trial) recoverResources();
            }
            @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
                if (request.isForMainFrame() && hotSession.trial && response.getStatusCode() >= 400) recoverResources();
            }
            @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                try { hotUpdates.rollback(hotSession); } catch (Exception error) { Log.w(TAG, "资源回退失败", error); }
                root.removeView(view); view.destroy(); webView = null;
                recreate();
                return true;
            }
        });
        webView.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onConsoleMessage(ConsoleMessage message) {
                Log.d(TAG, message.message() + " @" + message.lineNumber());
                return true;
            }
            @Override public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
                new android.app.AlertDialog.Builder(MainActivity.this)
                        .setMessage(message)
                        .setPositiveButton("清空", (dialog, which) -> result.confirm())
                        .setNegativeButton("取消", (dialog, which) -> result.cancel())
                        .setOnCancelListener(dialog -> result.cancel())
                        .show();
                return true;
            }
        });
        webView.addJavascriptInterface(new Bridge(), "AndroidHost");
        webView.loadUrl(migratingOrigin ? "file:///android_asset/app.html" : uiUrl());
        checkHotUpdates();
        checkLastCrash();
    }

    /** 电视构建走独立页面 tv.html（不再给 app.html 加 ?lite=1）；手机 / 平板仍是 app.html。 */
    private String uiUrl() {
        // 通用包：四套 UI 在 ui-* 子目录（构建期 Sync 生成），按 Form 形态选入口，
        // 不走热更新通道（通用包热更新全关，见 HotUpdateManager.check）。
        if (BuildConfig.UNIVERSAL) {
            return "file:///android_asset/" + Form.uiDir() + "/" + Form.entry();
        }
        // 不走热更新资源通道：热更新包里没有 tv.html 时会 404 白屏，电视端不值得赌这一下。
        if (liteBuild()) return "file:///android_asset/tv.html";
        return HotUpdateManager.UI_URL;
    }

    /**
     * 是否走电视页面。就是编译期常量 Form.isTv()，没有别的判据。
     *
     * 两个包的页面、样式、脚本、原生支持全部按 flavor 分开，
     * 所以这里不需要"再兜一次底"—— 电视包装在电视上一定是电视形态，
     * 手机包装在手机上一定是手机形态，不存在误判。
     */
    private boolean liteBuild() {
        return Form.isTv();
    }

    private void checkHotUpdates() {
        backendRequests.execute(() -> {
            try {
                JSONObject status = hotUpdates.check(false);
                runOnUiThread(() -> {
                    if (!isDestroyed() && webView != null) webView.evaluateJavascript(
                            "window.hgHotUpdateStatus && window.hgHotUpdateStatus(" + status + ")", null);
                });
            } catch (Exception error) { Log.d(TAG, "资源更新暂不可用，继续使用本地版本", error); }
        });
    }

    private void recoverResources() {
        if (resourceReady || hotSession == null || !hotSession.trial || isDestroyed()) return;
        hotHandler.removeCallbacks(resourceTimeout);
        try {
            hotUpdates.rollback(hotSession);
            hotSession = hotUpdates.beginSession();
            repository = new DualContentRepository(this, ContentMode.get(this).active(), hotSession.site);
            store.clearCache();
            getSharedPreferences("hot-updates", MODE_PRIVATE).edit()
                    .putString("siteFingerprint", hotSession.site.fingerprint).apply();
            webView.loadUrl(uiUrl());
            Log.w(TAG, "资源包启动异常，已回退至可用版本");
        } catch (Exception error) { Log.e(TAG, "资源回退失败", error); }
    }

    private void applyPendingResources() {
        if (!hotUpdates.hasPending() || webView == null || isDestroyed()) return;
        webView.evaluateJavascript("window.hgCanApplyHotUpdate ? window.hgCanApplyHotUpdate() : false", safe -> {
            if ("true".equals(safe) && !isDestroyed()) recreate();
        });
    }

    private boolean dark() {
        return (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
    }

    /** 输入框聚焦时临时放行长按（恢复复制/粘贴菜单与选中震动），失焦后恢复全局禁选禁震。 */
    private void setInputEditing(boolean active) {
        runOnUiThread(() -> {
            if (webView == null || isDestroyed()) return;
            if (active) {
                webView.setLongClickable(true);
                webView.setHapticFeedbackEnabled(true);
                webView.setOnLongClickListener(null);
            } else {
                webView.setLongClickable(false);
                webView.setHapticFeedbackEnabled(false);
                webView.setOnLongClickListener(v -> true);
            }
        });
    }

    private float screenCornerRadius(int position) {
        if (Build.VERSION.SDK_INT >= 31) {
            RoundedCorner corner = getDisplay() == null ? null : getDisplay().getRoundedCorner(position);
            if (corner != null && corner.getRadius() > 0)
                return corner.getRadius() / getResources().getDisplayMetrics().density;
        }
        return 22f;
    }

    private JSONObject screenCorners() throws Exception {
        return new JSONObject()
                .put("topLeft", screenCornerRadius(RoundedCorner.POSITION_TOP_LEFT))
                .put("topRight", screenCornerRadius(RoundedCorner.POSITION_TOP_RIGHT))
                .put("bottomRight", screenCornerRadius(RoundedCorner.POSITION_BOTTOM_RIGHT))
                .put("bottomLeft", screenCornerRadius(RoundedCorner.POSITION_BOTTOM_LEFT));
    }

    private void applyTheme() {
        boolean dark = dark();
        int background = Color.parseColor(dark ? "#171B1D" : "#F5F2E9");
        root.setBackgroundColor(background);
        applySystemBars();
        if (webView != null) webView.evaluateJavascript("window.hgTheme && window.hgTheme(" + dark + ")", null);
    }

    private void publishWindowInsets() {
        if (webView == null) return;
        // 顶部沿用单参数的老接口，底部/左侧另开一个函数：万一热更新回滚到旧资源，
        // 旧脚本不认识 hgSafeInsets，&& 短路即可，不会把状态栏高度读成 NaN。
        webView.evaluateJavascript("window.hgWindowInsets && window.hgWindowInsets(" + statusBarInsetDp + ");"
                + "window.hgSafeInsets && window.hgSafeInsets(" + bottomInsetDp + "," + leftInsetDp + ")", null);
    }

    private void applySystemBars() {
        boolean dark = dark();
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        if (Build.VERSION.SDK_INT >= 30) {
            // 铺到屏幕最底后导航栏必须透明，否则手势条下面会压一条系统色带；
            // 同时关掉对比度遮罩，避免浅色页面上出现一层发灰的横向渐变。
            getWindow().setNavigationBarColor(Color.TRANSPARENT);
        } else {
            // 30 以下没有铺底，导航栏维持不透明，避免三键导航出现白底白键
            getWindow().setNavigationBarColor(Color.parseColor(dark ? "#171B1D" : "#F5F2E9"));
        }
        if (Build.VERSION.SDK_INT >= 29) {
            getWindow().setStatusBarContrastEnforced(false);
            getWindow().setNavigationBarContrastEnforced(false);
        }
        if (Build.VERSION.SDK_INT >= 30) {
            // 30+ 用 Appearance 控制图标/手势条明暗，比 setSystemUiVisibility 可靠
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller != null) {
                int mask = WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
                        | WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS;
                int appearance = 0;
                if (!dark) appearance |= WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                if (!dark) appearance |= WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS;
                controller.setSystemBarsAppearance(appearance, mask);
            }
            return;
        }
        int flags = View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN;
        if (!dark) flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        if (!dark) flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
        getWindow().getDecorView().setSystemUiVisibility(flags);
    }

    @Override public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        applyTheme();
    }

    @Override protected void onResume() {
        super.onResume();
        applySystemBars();
        if (webView != null) UiRefreshRate.apply(this, webView);
        if (webView != null) webView.evaluateJavascript("window.hgResume && window.hgResume()", null);
        if (hotUpdates != null && !migratingOrigin) {
            applyPendingResources();
            checkHotUpdates();
        }
        if (account != null && account.isLoggedIn()) backendRequests.execute(() -> {
            try {
                account.sync();
                runOnUiThread(() -> webView.evaluateJavascript("window.hgCloudSynced && window.hgCloudSynced()", null));
            } catch (Exception error) { Log.w(TAG, "云端同步稍后重试", error); }
        });
        if (!remotesRestored) restoreAccountRemotes();
        startDeviceLoop();
        if (pendingUpdateApk != null) {
            File apk = pendingUpdateApk;
            pendingUpdateApk = null;
            // canRequestPackageInstalls 是 API 26 才有的；5.1 上装 APK 直接走系统安装器
            if (Build.VERSION.SDK_INT < 26 || getPackageManager().canRequestPackageInstalls()) openUpdateInstaller(apk);
            else webView.evaluateJavascript("window.hgUpdateInstallPermissionDenied && window.hgUpdateInstallPermissionDenied()", null);
        }
        if (bingeEngine != null) bingeEngine.onResume();
    }

    @Override protected void onPause() {
        super.onPause();
        stopDeviceLoop();
        if (bingeEngine != null) bingeEngine.onPause();
    }

    // ---- Web 管理台「下载到手机」：设备上报 + 指令轮询 ----
    /** 前台才轮询：后台不拉起网络，避免耗电；回到前台立即补一次。 */
    private void startDeviceLoop() {
        if (deviceLoopRunning || account == null || !account.isLoggedIn()) return;
        deviceLoopRunning = true;
        // 回到前台立刻恢复 5 秒节奏：投屏多半发生在刚打开电视/切回应用时。
        deviceIdlePolls = 0;
        deviceHandler.post(deviceTick);
    }

    private void stopDeviceLoop() {
        deviceLoopRunning = false;
        deviceHandler.removeCallbacks(deviceTick);
    }

    private final Runnable deviceTick = new Runnable() {
        @Override public void run() {
            if (!deviceLoopRunning) return;
            pollDeviceCommands();
            // 投屏要求「按下去几秒内电视就有反应」，40 秒一轮回显然不行；
            // 但常年 5 秒一次纯属空转：连续无指令逐步退避 5→10→15 秒封顶，
            // 领到指令/回前台/按遥控器立刻回 5 秒。最坏投屏延迟约 15 秒，
            // 换来空闲请求量降到三分之一。手机维持 40 秒（只领下载指令）。
            long delay = 40_000;
            if (DeviceProfile.isTvRole(MainActivity.this)) {
                int idle = deviceIdlePolls;
                delay = idle >= 6 ? 15_000 : idle >= 3 ? 10_000 : 5_000;
            }
            if (deviceLoopRunning) deviceHandler.postDelayed(this, delay);
        }
    };

    private void pollDeviceCommands() {
        if (account == null || !account.isLoggedIn() || devicePollInFlight) return;
        if (deviceLink == null) deviceLink = new DeviceLink(this, account);
        final DeviceLink link = deviceLink;
        devicePollInFlight = true;
        backendRequests.execute(() -> {
            try {
                if (!deviceRegistered) {
                    link.register();
                    deviceRegistered = true;
                }
                JSONArray commands = link.poll();
                // 有指令说明有人在投屏/推送，下一轮立刻回 5 秒；没有就累积退避。
                if (commands.length() > 0) deviceIdlePolls = 0;
                else if (deviceIdlePolls < 12) deviceIdlePolls++;
                // 指令已领到手就放行下一轮：下面处理下载推送可能要几秒，
                // 不能挡住随后到的投屏指令。防重入只管 register+poll 这一段。
                devicePollInFlight = false;
                for (int i = 0; i < commands.length(); i++) {
                    JSONObject command = commands.optJSONObject(i);
                    if (command == null) continue;
                    String id = command.optString("id");
                    String type = command.optString("type", "download");
                    if ("cast".equals(type)) {
                        handleCastCommand(id, command.optJSONObject("payload"), link);
                        continue;
                    }
                    try {
                        JSONObject task = startPushedDownload(command.optJSONObject("payload"));
                        link.ack(id, true, "");
                        toast("网页推送的下载已加入：" + task.optString("title", "")
                                + (ContentMode.PRIVATE.equals(ContentMode.get(this).active())
                                ? "（切回公开模式可在「我的-下载」看到）" : ""));
                    } catch (Exception error) {
                        String message = error.getMessage() == null ? "下载失败" : error.getMessage();
                        link.ack(id, false, message);
                        toast("网页推送的下载失败：" + message);
                    }
                }
            } catch (Exception error) {
                // 设备未注册（后端数据被清）时下轮重新上报；出错不退避，尽快恢复
                deviceRegistered = false;
                deviceIdlePolls = 0;
                Log.d(TAG, "设备心跳稍后重试", error);
            } finally {
                devicePollInFlight = false;
            }
        });
    }

    /**
     * 手机「投到电视」：只把剧 id / 集数 / 进度交给页面，
     * 详情、播放地址、预取、连播全部复用电视端已有的播放链路（open-player 同一套 payload）。
     */
    private void handleCastCommand(String commandId, JSONObject payload, DeviceLink link) {
        if (payload == null) { link.ack(commandId, false, "投屏内容为空"); return; }
        // 这里同样用 isTvRole：TV 包装在平板上也要能接投屏
        if (!DeviceProfile.isTvRole(this)) { link.ack(commandId, false, "这台设备不是电视"); return; }
        String seriesId = payload.optString("seriesId").trim();
        int episode = payload.optInt("episode", 0);
        if (seriesId.isEmpty() || episode < 1) { link.ack(commandId, false, "投屏内容不完整"); return; }
        String script = "window.hgTvCast && window.hgTvCast(" + payload.toString() + ")";
        runOnUiThread(() -> {
            if (isDestroyed() || webView == null) return;
            webView.evaluateJavascript(script, null);
        });
        link.ack(commandId, true, "");
        toast("手机投屏：" + payload.optString("title", "当前剧集") + " 第 " + episode + " 集");
    }

    /** 按指令里的剧集号在本机取流，再交给本地 DownloadManager（合并逻辑与手动下载一致）。 */
    private JSONObject startPushedDownload(JSONObject payload) throws Exception {
        if (payload == null) throw new IllegalArgumentException("指令内容为空");
        // 374 电视下载不行：TV/老 TV 收到 download 指令直接拒绝回执
        if (DeviceProfile.isTvRole(this)) throw new IllegalArgumentException("电视端不承担下载");
        if ("huangguo".equals(payload.optString("source"))) throw new IllegalArgumentException("私密内容暂不支持网页推送");
        String seriesId = payload.optString("seriesId").trim();
        String title = payload.optString("title").trim();
        JSONArray numbers = payload.optJSONArray("episodes");
        if (seriesId.isEmpty() || numbers == null || numbers.length() == 0)
            throw new IllegalArgumentException("指令缺少剧集信息");
        HongguoRepository repository = new HongguoRepository();
        JSONArray episodes = new JSONArray();
        for (int i = 0; i < numbers.length(); i++) {
            int number = numbers.optInt(i, 0);
            if (number < 1 || number > 999) continue;
            JSONObject episode = repository.episode(seriesId, number);
            String url = episode.optString("source");
            if (url == null || !url.startsWith("http")) throw new IllegalStateException("第 " + number + " 集取流失败");
            episodes.put(new JSONObject().put("index", number).put("url", url).put("key", episode.optString("key")));
        }
        if (episodes.length() == 0) throw new IllegalArgumentException("没有可下载的分集");
        // 电脑 / WebUI 选了「下载到某个远程存储」时会把整条配置一起带过来：
        // 落到本机 RemoteStore（同 id 覆盖）再交给下载器，下载合并后自动上传。
        String remoteId = "";
        JSONObject remote = payload.optJSONObject("remote");
        if (remote != null && !remote.optString("host", "").isEmpty()) {
            try {
                remoteId = RemoteStore.save(this, remote).optString("id", "");
            } catch (Exception error) {
                throw new IllegalStateException("远程存储配置无效：" + error.getMessage());
            }
        }
        return DownloadManager.get(this).start("hongguo", title.isEmpty() ? seriesId : title,
                episodes, false, payload.optString("cover"), remoteId,
                payload.optBoolean("mergeAfterDownload", false),
                payload.optBoolean("deleteEpisodesAfterMerge", false));
    }

    private void toast(String message) {
        runOnUiThread(() -> {
            if (isDestroyed()) return;
            android.widget.Toast.makeText(this, message, android.widget.Toast.LENGTH_LONG).show();
        });
    }

    @Override public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && webView != null) UiRefreshRate.apply(this, webView);
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQUEST_QR_LOGIN) {
            if (webView == null) return;
            String message = data == null ? null : data.getStringExtra("message");
            webView.evaluateJavascript("window.hgQrScan && window.hgQrScan(" + (resultCode == RESULT_OK) + ","
                    + JSONObject.quote(message == null ? "" : message) + ")", null);
            return;
        }
        if (requestCode == BINGE_REQUEST) {
            if (data != null && "detail".equals(data.getStringExtra("bingeAction"))) {
                String id = data.getStringExtra("id");
                int index = data.getIntExtra("index", 0);
                if (id != null && !id.isEmpty()) {
                    String script = "window.hgBingeAction && window.hgBingeAction('detail',"
                            + JSONObject.quote(id) + "," + index + ")";
                    runOnUiThread(() -> { if (webView != null) webView.evaluateJavascript(script, null); });
                }
            }
            return;
        }
        if (requestCode != AVATAR_PICKER || resultCode != RESULT_OK || data == null || data.getData() == null) return;
        Uri selected = data.getData();
        requests.execute(() -> {
            try {
                JSONObject profile = account.setAvatar(selected);
                runOnUiThread(() -> webView.evaluateJavascript("window.hgAvatarUpdated && window.hgAvatarUpdated(" + profile + ")", null));
            } catch (Exception error) {
                String script = "window.hgAvatarError && window.hgAvatarError(" + JSONObject.quote(error.getMessage() == null ? "头像保存失败" : error.getMessage()) + ")";
                runOnUiThread(() -> webView.evaluateJavascript(script, null));
            }
        });
    }

    // 必须在主线程建：BingeEngine 构造里会 inflate PlayerView / ImageView 并 addView 到已 attach 的
    // bingeVideoLayer，而 "binge-start" 是在 requests 线程池里 dispatch 的，子线程动视图会抛
    // CalledFromWrongThreadException（Only the original thread that created a view hierarchy can touch its views），
    // 结果引擎没建起来 → 进刷剧页黑屏、什么都不播。
    private void ensureBingeEngine() {
        if (bingeEngine != null) return;
        if (Looper.myLooper() != Looper.getMainLooper()) { runOnUiThread(this::ensureBingeEngine); return; }
        bingeEngine = new BingeEngine(bingeCallback, bingeVideoLayer);
    }

    private void installUpdate(File apk) {
        if (Build.VERSION.SDK_INT >= 26 && !getPackageManager().canRequestPackageInstalls()) {
            pendingUpdateApk = apk;
            Intent settings = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + getPackageName()));
            startActivity(settings);
            return;
        }
        openUpdateInstaller(apk);
    }

    private void openUpdateInstaller(File apk) {
        try {
            Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".updates", apk);
            Intent intent = new Intent(Intent.ACTION_INSTALL_PACKAGE);
            intent.setData(uri);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(intent);
        } catch (ActivityNotFoundException | IllegalArgumentException error) {
            Log.e(TAG, "无法打开系统安装程序", error);
            webView.evaluateJavascript("window.hgUpdateInstallError && window.hgUpdateInstallError()", null);
        }
    }

    private void updateBackRegistration(boolean enabled) {
        /* Pad 与 TV/legacy：回调常驻，前端 setBackEnabled(false) 不注销（理由见 onCreate）。
           TV 形态尤其不能注销：一注销首页返回就落系统默认直接退桌面，退出确认框
           永远弹不出来（通用包 TV 形态真机报过）。前端照常调用无害；
           是否消费返回只看 hgBack 的返回值。手机形态照旧可注销走预测返回动画。 */
        if ((Form.isPad() || Form.isTv()) && !enabled) return;
        if (Build.VERSION.SDK_INT < 33 || enabled == backRegistered) return;
        if (enabled) {
            if (Build.VERSION.SDK_INT >= 34) {
                backCallback = new OnBackAnimationCallback() {
                    @Override public void onBackStarted(BackEvent event) {
                        resetBackProgress();
                        captureBackGeometry();
                        webView.evaluateJavascript("window.hgPredictiveBackStart && window.hgPredictiveBackStart(" +
                                (event.getSwipeEdge() == BackEvent.EDGE_RIGHT) + ")", null);
                    }

                    @Override public void onBackProgressed(BackEvent event) {
                        pendingBackProgress = backTouchFraction(event);
                        sendLatestBackProgress();
                    }

                    @Override public void onBackCancelled() {
                        resetBackProgress();
                        webView.evaluateJavascript("window.hgPredictiveBackCancel && window.hgPredictiveBackCancel()", null);
                    }

                    @Override public void onBackInvoked() {
                        resetBackProgress();
                        handleBack(true);
                    }
                };
            } else backCallback = () -> handleBack(false);
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, backCallback);
        } else {
            getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backCallback);
            backCallback = null;
        }
        backRegistered = enabled;
    }

    private void resetBackProgress() {
        backProgressGeneration++;
        pendingBackProgress = -1f;
        backProgressInFlight = false;
    }

    private void captureBackGeometry() {
        int[] location = new int[2];
        webView.getLocationOnScreen(location);
        backViewLeft = location[0];
        backViewWidth = webView.getWidth();
        backLeadPx = getResources().getDisplayMetrics().density * 18f;
    }

    private float backTouchFraction(BackEvent event) {
        float touchX = event.getTouchX();
        int edge = event.getSwipeEdge();
        if (Float.isNaN(touchX) || edge == BackEvent.EDGE_NONE || backViewWidth == 0)
            return event.getProgress();
        float width = backViewWidth;
        float distance = edge == BackEvent.EDGE_RIGHT
                ? backViewLeft + width - touchX : touchX - backViewLeft;
        distance = Math.max(0f, distance);
        float lead = Math.min(backLeadPx, distance * .35f);
        return Math.min(1f, (distance + lead) / width);
    }

    private void sendLatestBackProgress() {
        if (backProgressInFlight || pendingBackProgress < 0 || webView == null) return;
        float progress = pendingBackProgress;
        pendingBackProgress = -1f;
        backProgressInFlight = true;
        int generation = backProgressGeneration;
        webView.evaluateJavascript("window.hgPredictiveBackProgress && window.hgPredictiveBackProgress(" +
                progress + ")", ignored -> {
            if (generation != backProgressGeneration) return;
            backProgressInFlight = false;
            sendLatestBackProgress();
        });
    }

    private void handleBack(boolean predictive) {
        /* 退出确认层开着的时候，返回键应该是"取消"，不是再弹一次 */
        if (exitOverlay != null) { dismissExitConfirm(); return; }
        if (webView == null) { finish(); return; }
        /* 返回契约（手机/Pad 共用）：hgBack() 与 hgPredictiveBackCommit() 必须
           同步返回 boolean——true=已消费（关浮层/退一层），false=已在根层、
           原生才退到桌面。Pad 前端曾写成 function(){ window.hgBack(); } 不回传
           结果，evaluateJavascript 拿到 undefined ≠ "true"，于是每一次侧滑
           （预测返回）都被当成根层直接退桌面，这就是 Pad「侧滑总回桌面」的主因。
           Pad 侧再加一层 fail-safe：commit 返回 undefined 时按已消费处理，
           宁可根层侧滑暂时退不出去，也不能在详情/浮层里误退应用；
           前端按契约 return window.hgBack() 后根层退出自动恢复。
           手机端不加这层：手机 commit 在根层有意返回 undefined 走退出动画。 */
        String script;
        if (Form.isPad() && predictive) {
            script = "(function(){var f=window.hgPredictiveBackCommit||window.hgBack;"
                    + "if(!f)return false;var r=f();return r===undefined?true:r;})()";
        } else if (predictive) {
            script = "window.hgPredictiveBackCommit ? window.hgPredictiveBackCommit() : (window.hgBack ? window.hgBack() : false)";
        } else {
            script = "window.hgBack ? window.hgBack() : false";
        }
        webView.evaluateJavascript(script, result -> {
            if ("true".equals(result)) return;
            // 电视端（单独 TV 包与通用包 TV/legacy 形态同路）返回不该直接掉到
            // 桌面：先弹退出确认（活动内 overlay，遥控器焦点默认落在「取消」），
            // 确认后连进程一起收掉，否则盒子会留后台进程占内存。
            // 按 Form 形态判，不看 deviceType 字符串；手机/Pad 形态不弹框。
            if (Form.isTv()) { showExitConfirm(); return; }
            if (!moveTaskToBack(true)) finish();
        });
    }

    /**
     * 电视端首页退出确认：遥控器方向键 + 确定键就能选，不需要触摸。
     * 走活动内顶层 overlay（与 splash 同一渲染路径），不用 Dialog 独立窗——
     * 通用包 TV 形态首页上 Dialog 窗在真机完全不合成（看不到但按键有效），
     * 播放页 Dialog 正常故不动。面板样式/默认焦点（取消）与播放页一致。
     */
    private void showExitConfirm() {
        if (exitOverlay != null || root == null) return;
        exitOverlay = VeyraDialog.confirmOverlay(this, "退出 Veyra", "确定要退出应用吗？",
                "退出", "取消", this::exitApplication, this::dismissExitConfirm);
        root.addView(exitOverlay, new FrameLayout.LayoutParams(-1, -1));
        exitOverlay.bringToFront();
        exitOverlay.setElevation(24f);
    }

    private void dismissExitConfirm() {
        View layer = exitOverlay;
        exitOverlay = null;
        if (layer != null && root != null) {
            try { root.removeView(layer); } catch (Exception ignored) { }
        }
        if (webView != null) webView.requestFocus();
    }

    private void exitApplication() {
        try { finishAndRemoveTask(); } catch (Exception ignored) { finish(); }
        new Handler(Looper.getMainLooper()).postDelayed(() -> {
            android.os.Process.killProcess(android.os.Process.myPid());
            System.exit(0);
        }, 150);
    }

    /**
     * 局域网中继服务：
     *  - 电视开机就起（遥控器打字不现实，搜索/换背景都靠手机扫码）；
     *  - 手机/平板只在「扫码登录」时按需起（用完就留着，端口只监听局域网，且所有
     *    请求都要校验一次性码 + token）。
     */
    private void startTextRelay() {
        if (!DeviceProfile.TV.equals(deviceType)) return;
        ensureTextRelay();
    }

    private synchronized void ensureTextRelay() {
        if (textRelay != null) return;
        try {
            textRelay = new LanTextRelay(
                    text -> runOnUiThread(() -> {
                        if (isDestroyed() || webView == null) return;
                        webView.evaluateJavascript("window.veyraRelayFill && window.veyraRelayFill("
                                + JSONObject.quote(text) + ")", null);
                    }),
                    // 扫码登录：另一台设备把会话推过来，这边落盘后通知页面。
                    (server, tokenValue, user) -> runOnUiThread(() -> adoptScannedSession(server, tokenValue, user)));
            // 扫码换背景：手机把原图整张传上来，这里解码压缩成 data URL 再交给页面
            /* 扫码搜索：手机扫搜索码推关键词过来，直接切到搜索页并搜索 */
            textRelay.setSearchListener(keyword -> runOnUiThread(() -> {
                if (isDestroyed() || webView == null) return;
                webView.evaluateJavascript("window.veyraRelayFill && window.veyraRelayFill("
                        + JSONObject.quote(keyword) + ")", null);
            }));
            textRelay.setBackgroundSink(new java.io.File(getCacheDir(), "tv-bg-upload"), this::adoptBackgroundImage);
            /* 网页扫码登录：微信等普通扫码工具打开 /web-login，输服务器地址+账号密码。
               凭据只走这条局域网通道，由电视端调 account.login 落地；成功后照常刷新登录态。 */
            textRelay.setWebLoginListener((server, username, password) -> {
                JSONObject profile = account.login(username, password, server);
                runOnUiThread(() -> {
                    if (isDestroyed() || webView == null) return;
                    webView.evaluateJavascript("window.hgTvLogin && window.hgTvLogin(true)", null);
                });
                // 网页扫码登录与密码登录同口径：立刻同步片单（issue #37 TV 登录后看不到记录）
                refreshAccountAfterAuth(account.userId());
                return profile;
            });
            textRelay.start();
        } catch (Exception error) {
            Log.w(TAG, "扫码输入服务启动失败", error);
            textRelay = null;
        }
    }

    /**
     * 手机扫码上传的自定义背景：原图可能几十兆，解码压缩一律放后台线程，
     * 处理完只把压缩后的 data URL 交给页面；原图立刻删掉，不在缓存里留。
     */
    private void adoptBackgroundImage(java.io.File source) {
        if (source == null) return;
        requests.execute(() -> {
            String dataUrl = "";
            try {
                dataUrl = TvBackground.save(this, source);
            } catch (Exception error) {
                Log.w(TAG, "自定义背景处理失败", error);
            } finally {
                try { if (!source.delete()) source.deleteOnExit(); } catch (Exception ignored) { }
            }
            final String result = dataUrl;
            runOnUiThread(() -> {
                if (isDestroyed() || webView == null) return;
                webView.evaluateJavascript("window.veyraTvBgUpdated && window.veyraTvBgUpdated("
                        + org.json.JSONObject.quote(result) + ")", null);
            });
        });
    }

    /** 把手机扫码授权过来的账号写进本机，并通知页面刷新登录态。 */
    private void adoptScannedSession(String server, String tokenValue, org.json.JSONObject user) {
        if (account == null) return;
        requests.execute(() -> {
            boolean ok;
            try {
                account.adoptSession(tokenValue, server, user);
                ok = true;
            } catch (Exception error) {
                Log.w(TAG, "扫码登录失败", error);
                ok = false;
            }
            boolean result = ok;
            runOnUiThread(() -> {
                if (isDestroyed() || webView == null) return;
                webView.evaluateJavascript("window.hgTvLogin && window.hgTvLogin(" + result + ")", null);
            });
            if (result) {
                // 扫码登录与密码登录同口径：立刻同步片单（issue #37）
                refreshAccountAfterAuth(account.userId());
            }
        });
    }

    /**
     * 电视遥控：方向键与确认键转给页面做焦点导航（页面的 veyraTvKey 负责移动高亮、滚动、触发点击）。
     * 只拦这几颗键，音量、菜单、返回等仍按系统默认走；手机/平板完全不进这个分支。
     */
    /**
     * 启动页：只有电视端才铺一层，手机端直接进页面（性能足够，不需要等人看动画）。
     * 电视端深色底 + 大号 "Veyra TV" + 细转圈，页面首帧可见后淡出。
     */
    private void buildSplash() {
        if (!DeviceProfile.isTv(this)) return;
        float density = getResources().getDisplayMetrics().density;
        FrameLayout layer = new FrameLayout(this);
        layer.setBackgroundColor(0xFF17181A);
        layer.setClickable(true);

        LinearLayout stack = new LinearLayout(this);
        stack.setOrientation(LinearLayout.VERTICAL);
        stack.setGravity(Gravity.CENTER_HORIZONTAL);
        layer.addView(stack, new FrameLayout.LayoutParams(-2, -2, Gravity.CENTER));

        /* 名字直接当主视觉：去掉那个跟产品没关系的 V，字号拉到电视上够看的尺寸 */
        TextView name = new TextView(this);
        name.setText("Veyra TV");
        name.setTextSize(52);
        name.setTextColor(0xFFF2F3F5);
        name.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        name.setLetterSpacing(0.14f);
        name.setGravity(Gravity.CENTER);
        name.setIncludeFontPadding(false);
        stack.addView(name, new LinearLayout.LayoutParams(-2, -2));

        ProgressBar wait = new ProgressBar(this, null, android.R.attr.progressBarStyleSmall);
        wait.setIndeterminateTintList(android.content.res.ColorStateList.valueOf(0xFFC89B3C));
        LinearLayout.LayoutParams waitParams = new LinearLayout.LayoutParams(
                Math.round(26 * density), Math.round(26 * density));
        waitParams.topMargin = Math.round(34 * density);
        waitParams.gravity = Gravity.CENTER_HORIZONTAL;
        stack.addView(wait, waitParams);

        /* 入场：名字放大淡入，转圈随后浮现 */
        name.setAlpha(0f);
        name.setScaleX(.92f);
        name.setScaleY(.92f);
        wait.setAlpha(0f);
        name.animate().alpha(1f).scaleX(1f).scaleY(1f)
                .setDuration(420).setInterpolator(new android.view.animation.DecelerateInterpolator()).start();
        wait.animate().alpha(1f).setDuration(300).setStartDelay(260).start();

        splash = layer;
        root.addView(layer, new FrameLayout.LayoutParams(-1, -1));
    }

    private void hideSplash() {
        final View layer = splash;
        if (layer == null) return;
        splash = null;
        layer.animate().alpha(0f).setDuration(220).withEndAction(() -> {
            try { root.removeView(layer); } catch (Exception ignored) { }
        }).start();
    }

    /**
     * 电视端渲染自检：页面加载完 4 秒后 #view 里还是空的，就在原生层把环境信息铺出来。
     *
     * 为什么要这个：Android 5.x 那批电视（创维/海信 2015 年前后）的系统 WebView 只有
     * Chrome 37~43，连 CSS 变量都不支持，tv.css 一进去整页就是白的 —— 而 WebView 不会
     * 报错，用户只看到白屏，我们连内核版本都问不到。这里用原生 View 盖一层，
     * 至少能一眼看出是「装不上」「白屏」「网络不通」里的哪一种。
     */
    private void watchTvRender() {
        if (!Form.isLegacy() || webView == null) return;
        final WebView view = webView;
        hotHandler.postDelayed(() -> {
            if (isDestroyed() || webView != view) return;
            view.evaluateJavascript(
                    "(function(){try{return String(document.querySelectorAll('#view *').length)}catch(e){return '-1'}}())",
                    value -> {
                        if (isDestroyed() || webView != view) return;
                        int count = -1;
                        try { count = Integer.parseInt(String.valueOf(value).replace("\"", "").trim()); }
                        catch (Exception ignored) { }
                        if (count <= 0) showRenderFailure();
                    });
        }, 4000);
    }

    private void showRenderFailure() {
        if (root == null || renderNotice != null || isDestroyed()) return;
        float density = getResources().getDisplayMetrics().density;
        String ua = "";
        try { ua = webView.getSettings().getUserAgentString(); } catch (Exception ignored) { }
        String chrome = "";
        java.util.regex.Matcher matcher = java.util.regex.Pattern.compile("Chrome/(\\d+)").matcher(ua);
        if (matcher.find()) chrome = matcher.group(1);

        int pad = Math.round(28 * density);
        android.widget.LinearLayout box = new android.widget.LinearLayout(this);
        box.setOrientation(android.widget.LinearLayout.VERTICAL);
        box.setBackgroundColor(0xFF17181A);
        box.setPadding(pad, pad, pad, pad);

        android.widget.TextView title = new android.widget.TextView(this);
        title.setText("界面没有加载出来");
        title.setTextColor(0xFFE7E9EB);
        title.setTextSize(22);
        box.addView(title);

        StringBuilder detail = new StringBuilder();
        detail.append("Android ").append(android.os.Build.VERSION.RELEASE)
                .append("（API ").append(android.os.Build.VERSION.SDK_INT).append("）\n");
        detail.append("机型：").append(android.os.Build.MANUFACTURER).append(' ').append(android.os.Build.MODEL).append('\n');
        detail.append("内核：Chromium ").append(chrome.isEmpty() ? "未知" : chrome).append('\n');
        detail.append("UA：").append(ua).append('\n');
        android.util.DisplayMetrics metrics = getResources().getDisplayMetrics();
        detail.append("屏幕：").append(metrics.widthPixels).append('×').append(metrics.heightPixels)
                .append(" @").append(metrics.densityDpi).append("dpi");

        android.widget.TextView body = new android.widget.TextView(this);
        body.setText(detail.toString());
        body.setTextColor(0xFFB9C2CF);
        body.setTextSize(13);
        body.setPadding(0, Math.round(14 * density), 0, Math.round(18 * density));
        body.setTextIsSelectable(true);
        box.addView(body);

        android.widget.TextView hint = new android.widget.TextView(this);
        hint.setText(chrome.isEmpty() || parseIntSafe(chrome) < 57
                ? "这台电视的网页内核太老（需要 Chromium 57 以上）。两条路：\n"
                + "1）在电视上装一个新版「Android System WebView」（Android 5 最高可升到 95），装完重启再打开；\n"
                + "2）接一个电视盒子 / 用手机投屏。"
                : "内核版本看起来够用，更可能是网络或后端没连上。点下面的「重试」，或检查设置里的服务器地址。");
        hint.setTextColor(0xFFE7E9EB);
        hint.setTextSize(14);
        box.addView(hint);

        android.widget.Button retry = new android.widget.Button(this);
        retry.setText("重试");
        retry.setOnClickListener(v -> {
            View layer = renderNotice;
            renderNotice = null;
            if (layer != null) { try { root.removeView(layer); } catch (Exception ignored) { } }
            if (webView != null) webView.loadUrl(uiUrl());
            watchTvRender();
        });
        android.widget.LinearLayout.LayoutParams retryParams =
                new android.widget.LinearLayout.LayoutParams(
                        android.widget.LinearLayout.LayoutParams.WRAP_CONTENT,
                        android.widget.LinearLayout.LayoutParams.WRAP_CONTENT);
        retryParams.topMargin = Math.round(16 * density);
        box.addView(retry, retryParams);

        android.widget.ScrollView scroll = new android.widget.ScrollView(this);
        scroll.setBackgroundColor(0xFF17181A);
        scroll.addView(box);
        renderNotice = scroll;
        root.addView(scroll, new FrameLayout.LayoutParams(-1, -1));
    }

    private static int parseIntSafe(String value) {
        try { return Integer.parseInt(value); } catch (Exception ignored) { return 0; }
    }

    /** Shift 单按当返回：按下时先记一笔，期间按了别的键就作废，抬起时才触发。 */
    private boolean shiftArmed = false;

    /**
     * 软键盘收起侦听（只电视端装）。
     * 原理：键盘弹出时可见高度会明显小于 root 高度；收起时恢复。从"可见→收起"
     * 的那一刻，主动让网页退出输入态（input blur + 恢复 tvCapture），
     * 不依赖返回键事件——那一下通常被输入法吞掉，网页收不到。
     */
    private void installImeExitWatcher() {
        if (!liteBuild() || root == null || webView == null) return;
        imeExitListener = new android.view.ViewTreeObserver.OnGlobalLayoutListener() {
            @Override public void onGlobalLayout() {
                if (isDestroyed() || webView == null || root == null) return;
                try {
                    android.graphics.Rect visible = new android.graphics.Rect();
                    root.getWindowVisibleDisplayFrame(visible);
                    int usable = visible.height();
                    int screen = root.getHeight() > 0 ? root.getHeight() : root.getRootView().getHeight();
                    if (screen <= 0) return;
                    /* 键盘占掉超过 18% 高度算弹出；这个阈值对全面屏/带导航栏的盒子都留了余量 */
                    boolean showing = (screen - usable) > screen * 0.18;
                    /* 软键盘弹出/收起的瞬间 WebView 高度会连续抖动好几帧，
                       每次都 evaluateJavascript 会让登录页那张全屏背景图跟着反复重绘，
                       输入切换就「很卡」。这里只在状态真的翻转、且与上次通知间隔
                       足够长时才回调一次；同一轮抖动里的重复变化直接吞掉。 */
                    if (showing != imeVisible) {
                        imeVisible = showing;
                        if (!showing) {
                            long now = android.os.SystemClock.uptimeMillis();
                            if (now - lastImeExitNotify > 350) {
                                lastImeExitNotify = now;
                                webView.evaluateJavascript(
                                    "(function(){window.veyraExitInput && window.veyraExitInput();})()", null);
                            }
                        }
                    }
                    lastUsableHeight = usable;
                } catch (Throwable ignored) {
                    /* 布局监听里任何异常都不能影响主流程 */
                }
            }
        };
        root.getViewTreeObserver().addOnGlobalLayoutListener(imeExitListener);
    }

    @Override public boolean dispatchKeyEvent(KeyEvent event) {
        // 有人在按遥控器 = 电视正被使用，轮询退避清零（下一轮起回 5 秒）。
        if (event.getAction() == KeyEvent.ACTION_DOWN) deviceIdlePolls = 0;
        /* 首页退出确认层开着：方向/确定键交给焦点系统在两颗按钮间走（不能被下面
           tvCapture 截去网页），返回/ESC 摘层。 */
        if (exitOverlay != null) {
            int code = event.getKeyCode();
            if (code == KeyEvent.KEYCODE_BACK || code == KeyEvent.KEYCODE_ESCAPE) {
                if (event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) {
                    dismissExitConfirm();
                }
                return true;
            }
            return super.dispatchKeyEvent(event);
        }
        /* 返回类按键必须在 tvCapture 之前处理：页面里输入框一聚焦就会
           setTvCapture(false) 暂停按键接管，ESC 于是漏到系统手里，表现就是直接退桌面。 */
        if (liteBuild() && webView != null) {
            int rawCode = event.getKeyCode();
            int rawAction = event.getAction();
            if (rawCode == KeyEvent.KEYCODE_SHIFT_LEFT || rawCode == KeyEvent.KEYCODE_SHIFT_RIGHT) {
                if (rawAction == KeyEvent.ACTION_DOWN) {
                    shiftArmed = true;
                } else if (rawAction == KeyEvent.ACTION_UP) {
                    boolean fire = shiftArmed;
                    shiftArmed = false;
                    if (fire) handleBack(false);
                }
                return false;   /* 放行，Shift + 字母 的组合输入不受影响 */
            }
            if (rawAction == KeyEvent.ACTION_DOWN) shiftArmed = false;
            /* 遥控器返回键也在这里兜一层。部分盒子的 BACK 不走 OnBackInvokedDispatcher，
               直接以 KeyEvent 下来，漏给 super 就是 finish。消费掉，交给页面判断。 */
            if (rawCode == KeyEvent.KEYCODE_BACK) {
                if (rawAction == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) handleBack(false);
                return true;
            }
            if (rawCode == KeyEvent.KEYCODE_ESCAPE) {
                if (rawAction == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) handleBack(false);
                return true;
            }
        }
        if (!DeviceProfile.TV.equals(deviceType) || !tvCapture || webView == null) {
            return super.dispatchKeyEvent(event);
        }
        int code = event.getKeyCode();
        boolean navigational = code == KeyEvent.KEYCODE_DPAD_UP || code == KeyEvent.KEYCODE_DPAD_DOWN
                || code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT
                || code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER
                || code == KeyEvent.KEYCODE_NUMPAD_ENTER;
        if (!navigational) return super.dispatchKeyEvent(event);
        if (event.getAction() != KeyEvent.ACTION_DOWN) return true;
        boolean center = code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER
                || code == KeyEvent.KEYCODE_NUMPAD_ENTER;
        /* 方向键长按要连续走：系统每 ~50ms 发一次 repeat，全部转给页面。
           确定键不连发，否则按住会连着点开好几层。 */
        if (center && event.getRepeatCount() > 0) return true;
        webView.evaluateJavascript("window.veyraTvKey && window.veyraTvKey(" + code + ")", null);
        return true;
    }

    @Override public void onBackPressed() {
        handleBack(false);
    }

    @Override protected void onDestroy() {
        if (Build.VERSION.SDK_INT >= 33 && backRegistered) {
            getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backCallback);
        }
        hotHandler.removeCallbacksAndMessages(null);
        if (imeExitListener != null && root != null) {
            try { root.getViewTreeObserver().removeOnGlobalLayoutListener(imeExitListener); } catch (Throwable ignored) { }
            imeExitListener = null;
        }
        if (textRelay != null) { textRelay.stop(); textRelay = null; }
        requests.shutdownNow();
        backendRequests.shutdownNow();
        localRequests.shutdownNow();
        coverRequests.shutdownNow();
        if (webView != null) {
            webView.removeJavascriptInterface("AndroidHost");
            webView.destroy();
        }
        if (bingeEngine != null) bingeEngine.onDestroy();
        super.onDestroy();
    }

    private synchronized void rebindContent() throws Exception {
        String source = ContentMode.get(this).active();
        repository = new DualContentRepository(this, source, hotSession.site);
        store = new AppStore(this, source);
        account = new AccountService(this, store);
        store.activateUser(account.userId());
        // 切公开/私密/私密源后同步当前这份片单，别等回前台（issue #37）
        lastLibrarySyncAt = 0;
        syncLibraryThrottled();
    }

    private Object dispatch(String action, JSONObject args) throws Exception {
        ContentMode mode = ContentMode.get(this);
        if ("server-base".equals(action)) return ServerConfig.get(this);   // 当前后端地址（登录页预填用）
        // 自定义背景：页面启动时取一次 data URL；清空只删本地文件
        if ("tv-bg-load".equals(action)) return TvBackground.dataUrl(this);
        if ("tv-bg-clear".equals(action)) { TvBackground.clear(this); return true; }
        if ("content-status".equals(action)) {
            /* 这里以前同步调 account.refreshProfileNow()（GET api/me，读超时 20s）。
               而 JS 端 contentReady 依赖本 action，它是所有 api 的必经闸门：后端合并/宕机时
               api/me 卡住，contentReady 就不 resolve，首页/剧场/AI/封面/本地缓存全部排队白屏。
               角色和解锁标记本来就存在本地 SharedPreferences，直接读即可秒返回；
               账号资料由 api('account') 触发的 refreshAccountSilently 后台刷新，刷新完经
               hgAccountRefreshed 回填，不阻塞内容加载。进私密模式时 enter-private 仍强制拉最新。 */
            JSONObject status = mode.status();
            String role = account.role();
            boolean priv = "admin".equals(role) || "vip".equals(role);
            status.put("unlocked", account.isPrivateUnlocked() || priv); // 管理员/特权组免动态码，视为已解锁
            status.put("needsAgeConfirmation", (account.isPrivateUnlocked() || priv) && !mode.adultConfirmed());
            return status;
        }
        if ("enter-private".equals(action)) {
            // 电视端每次进入都必须输动态码（forceOtp），家里共用的屏幕不能靠手机的解锁标记；
            // 手机端保持原样：管理员/特权组免码，普通用户验证一次永久有效（跟账号走）
            account.refreshProfileNow();
            String role = account.role();
            if (args.optBoolean("forceOtp", false)) {
                String password = args.optString("password");
                if (password == null || password.isEmpty()) {
                    // 空码探针：后端开关开了且管理员/特权组/已解锁才免码，否则抛错让 TV 弹窗
                    if (!account.verifyOtpExemptShared())
                        throw new IllegalArgumentException("请输入动态码");
                } else {
                    account.verifyOtp(password);
                }
            } else if (!account.isPrivateUnlocked() && !"admin".equals(role) && !"vip".equals(role)) {
                account.verifyOtp(args.optString("password"));
            }
            mode.markPrivateUnlocked();
            JSONObject result = mode.enterPrivateVerified();
            if (ContentMode.PRIVATE.equals(mode.active())) rebindContent();
            return result;
        }
        if ("verify-otp-public".equals(action)) {
            // 注册前置动态码校验（无需登录，复用 /api/otp/verify）
            account.verifyOtpPublic(args.optString("code"), args.optString("server"));
            return new JSONObject().put("ok", true);
        }
        if ("confirm-private-age".equals(action)) {
            // 年龄门点确认关不掉的兜底：unlockedMemory 只存内存，进程/Activity
            // 重建后它会丢，finishPrivateEntry 直接抛「请先验证动态码」，JS 旧
            // 写法无 catch 就静默卡死。账号本身已解锁/管理员时重新标记再确认，
            // 不让用户对着弹窗干点；真没解锁才抛错让 JS toast 出来。
            String role = account.role();
            if (!mode.unlocked() && (account.isPrivateUnlocked() || "admin".equals(role) || "vip".equals(role))) {
                mode.markPrivateUnlocked();
            }
            JSONObject result = mode.finishPrivateEntry(); rebindContent(); return result;
        }
        if ("leave-private".equals(action)) { mode.startPublic(); rebindContent(); return mode.status(); }
        if ("get-proxy".equals(action)) return ProxySettings.address(this);
        if ("set-proxy".equals(action)) { ProxySettings.set(this, args.optString("value")); return true; }
        if ("get-proxy-mode".equals(action)) return ProxySettings.mode(this);
        if ("set-proxy-mode".equals(action)) {
          // 走后端转发仅管理员/特权组；普通用户强制仅直连并提示
          if (args.optInt("value", ProxySettings.MODE_BACKEND) == ProxySettings.MODE_BACKEND
              && !"admin".equals(account.role()) && !"vip".equals(account.role())) {
            throw new IllegalArgumentException("走后端转发仅管理员与特权组可用，请联系管理员");
          }
          ProxySettings.setMode(this, args.optInt("value", ProxySettings.MODE_BACKEND)); return true;
        }
        // 解码方式：0 硬解优先（默认）/ 1 兼容（软解）。部分片源硬解会绿屏，切这一档就正常。
        if ("get-decode-mode".equals(action)) return PlaybackDecoders.mode(this);
        if ("set-decode-mode".equals(action)) {
          PlaybackDecoders.setMode(this, args.optInt("value", PlaybackDecoders.MODE_AUTO));
          return true;
        }
        // TV 无缝切集预载（standby 预备播放器）：默认开，老盒子不出首帧可关。
        if ("get-tv-standby".equals(action)) return PlaybackDecoders.tvStandbyEnabled(this) ? 1 : 0;
        if ("set-tv-standby".equals(action)) {
          PlaybackDecoders.setTvStandbyEnabled(this, args.optInt("value", 1) != 0);
          return true;
        }
        // 私密源清单：以 LocalSources.SITES 为唯一准绳 —— 顺序、条目数都跟后端 providers 对齐，
        // 后端下发了同名源就沿用它的名字/描述（改文案不用发版），后端不可达就用本地兜底。
        // 不在这里「顺手把后端多出来的源补上」：弹窗里多一个点进去必失败的选项，比少一个更糟。
        if ("private-sites".equals(action)) {
            JSONObject remote = null;
            try {
                remote = account.getJson("api/sources");
            } catch (Exception ignore) {
                // 后端不可达：下面用本地清单兜底，端侧能解析的源照常能用
            }
            JSONArray remoteRows = remote == null ? null : remote.optJSONArray("sources");
            JSONArray sources = new JSONArray();
            for (String[] row : com.veyra.gybeyond.localsrc.LocalSources.SITES) {
                String id = row[0];
                JSONObject entry = new JSONObject()
                        .put("id", id).put("name", row[1])
                        .put("description", row[2]).put("content", row[3])
                        .put("local", com.veyra.gybeyond.localsrc.LocalSources.supports(id));
                for (int i = 0; remoteRows != null && i < remoteRows.length(); i++) {
                    JSONObject item = remoteRows.optJSONObject(i);
                    if (item == null || !id.equals(item.optString("id", ""))) continue;
                    String name = item.optString("name", "");
                    String description = item.optString("description", "");
                    String content = item.optString("content", "");
                    if (!name.isEmpty()) entry.put("name", name);
                    if (!description.isEmpty()) entry.put("description", description);
                    if (!content.isEmpty()) entry.put("content", content);
                    break;
                }
                sources.put(entry);
            }
            return new JSONObject().put("sources", sources);
        }
        // 私密源切换：黄果保持原三通道；剧果/野果/帝果等接口型源统一走后端网关
        if ("private-site".equals(action)) {
            if (args.has("id")) {
                PrivateSite.set(this, args.optString("id"), args.optString("name"));
                rebindContent();   // 立即换源，不用重启
                // 缓存是给上一个源存的（首页/分类/详情），不清会先闪一遍别的源的内容
                store.clearCache();
            }
            return new JSONObject().put("id", PrivateSite.get(this)).put("name", PrivateSite.name(this));
        }
        if ("test-proxy".equals(action)) return testProxy();
        // ---- 远程服务器（SMB / WebDAV / FTP）：配置 + 传输 ----
        // 这三个协议的客户端都在手机侧直连局域网，不经后端：后端可能跑在公网 VPS 上，
        // 看不到用户家里的 NAS；而且文件本来就在手机上。
        if ("remote-list".equals(action)) return RemoteStore.list(this);
        if ("remote-save".equals(action)) {
            JSONObject saved = RemoteStore.save(this, args.optJSONObject("server"));
            // 下一次心跳重新上报：同账号的电脑 / WebUI 立刻能看到这条存储
            deviceRegistered = false;
            return saved;
        }
        if ("remote-delete".equals(action)) {
            RemoteStore.remove(this, args.optString("id"));
            deviceRegistered = false;
            return new JSONObject().put("ok", true);
        }
        if ("remote-test".equals(action)) {
            JSONObject server;
            try {
                server = RemoteStore.withSecret(this, args.optJSONObject("server"));
            } catch (Exception error) {
                throw new IllegalArgumentException(error.getMessage() == null ? "配置不完整" : error.getMessage());
            }
            long started = System.currentTimeMillis();
            RemoteClient client = null;
            try {
                client = RemoteClient.create(server);
                client.open();
                client.verify();
            } catch (Exception error) {
                throw new IllegalStateException(RemoteClient.describeError(error));
            } finally {
                if (client != null) { try { client.close(); } catch (Exception ignored) { } }
            }
            return new JSONObject().put("ok", true)
                    .put("ms", System.currentTimeMillis() - started)
                    .put("address", RemoteStore.describe(server));
        }
        if ("link-diagnose".equals(action)) {
            // 设置页「链路检测」：本地 / 后端 / 视频流各打一次，返回每条的耗时与成败
            return LinkDiagnostics.run(this, args.optString("vid"));
        }
        if ("get-link-route".equals(action)) {
            // 设置页「链路检测」里显示的当前取址策略与 x-medusa 布局
            return new JSONObject()
                    .put("priority", PlaybackRoute.priority(this))
                    .put("layout", PlaybackRoute.layout(this))
                    .put("shape", PlaybackRoute.shape(this))
                    .put("detailSign", PlaybackRoute.detailSign(this))
                    .put("quality", PlaybackRoute.quality(this));
        }
        if ("set-link-route".equals(action)) {
            // 切换后立即生效：布局同步进签名器，下一次取址就按新策略走
            if (args.has("priority")) {
                PlaybackRoute.setPriority(this, args.optInt("priority", PlaybackRoute.LOCAL_FIRST));
            }
            if (args.has("layout")) {
                PlaybackRoute.setLayout(this, args.optInt("layout", HongguoV5.LAYOUT_OPEN_EMULATOR));
            }
            if (args.has("shape")) {
                PlaybackRoute.setShape(this, args.optInt("shape", PlaybackRoute.SHAPE_LEGACY));
            }
            if (args.has("detailSign")) {
                PlaybackRoute.setDetailSign(this,
                        args.optInt("detailSign", HongguoAppApi.DETAIL_SIGN_ON));
            }
            if (args.has("quality")) {
                PlaybackRoute.setQuality(this, args.optInt("quality", 0));
            }
            return true;
        }
        if ("remote-transfer-start".equals(action)) {
            return RemoteTransfer.get(this).enqueue(args.optString("taskId"), args.optString("remoteId"));
        }
        if ("remote-transfer-list".equals(action)) return RemoteTransfer.get(this).list();
        if ("remote-transfer-cancel".equals(action)) {
            RemoteTransfer.get(this).cancel(args.optString("id"));
            return new JSONObject().put("ok", true);
        }
        // A request keeps its repository and storage together while another request switches modes.
        final DualContentRepository repository;
        final AppStore store;
        final AccountService account;
        synchronized (this) {
            if (args.has("source")) mode.require(args.getString("source"));
            repository = this.repository; store = this.store; account = this.account;
        }
        switch (action) {
            // 电视端/Pad 首版不下热更新包（见 HotUpdateManager.check 的渠道隔离说明），
            // enabled 如实报 false，Pad 设置页据此呈现「暂无热更新」而不是留死按钮；手机不变
            case "form-lock": Form.lock(this, args.optString("form", "auto")); runOnUiThread(this::recreate); return true;
            case "hot-update-status": return hotUpdates.status().put("enabled", !BuildConfig.UNIVERSAL && !Form.isTv() && !Form.isPad() && !HotUpdateManager.INDEX.isEmpty());
            case "check-hot-update": return hotUpdates.check(true);
            case "apply-hot-update": runOnUiThread(this::applyPendingResources); return true;
            case "age-status": return ContentMode.PUBLIC.equals(mode.active()) || mode.adultConfirmed();
            case "confirm-age": mode.confirmAdult(); return true;
            case "hot-ready": {
                if (!migratingOrigin && args.optLong("revision", -1) == hotSession.revision
                        && hotSession.bootId.equals(args.optString("bootId"))) {
                    hotUpdates.markHealthy(hotSession);
                    runOnUiThread(() -> { resourceReady = true; hotHandler.removeCallbacks(resourceTimeout); });
                }
                return true;
            }
            case "theme": return dark();
            case "screen-corners": return screenCorners();
            case "window-insets": return statusBarInsetDp;
            case "window-safe-insets": return new float[]{bottomInsetDp, leftInsetDp};
            case "account": return account.profile();
            // 启动强校验：满七天才真打后端 api/me，连不上/失效清登录态（见 AccountService）
            case "verify-session": return account.verifySessionOnLaunch();
            // 下载目标：在线设备（电脑/其他手机/电视）与远程存储，全部从后端账号维度拉
            case "download-targets": {
                JSONObject out = new JSONObject();
                JSONObject devices = account.api("GET", "api/devices", null);
                out.put("devices", devices.optJSONArray("devices") == null ? new JSONArray() : devices.optJSONArray("devices"));
                JSONObject storages = account.api("GET", "api/storages", null);
                out.put("storages", storages.optJSONArray("storages") == null ? new JSONArray() : storages.optJSONArray("storages"));
                // 374 预约下载选「本机」时前端要知道自己的 deviceId 交给后端下发指令
                out.put("selfId", DeviceLink.deviceId(this));
                return out;
            }
            // 设备管理：改名不需要动态码；移除设备等于让它退出登录，要 6 位动态码
            case "device-rename": {
                JSONObject body = new JSONObject();
                body.put("id", args.optString("id"));
                body.put("name", args.optString("name"));
                return account.api("POST", "api/devices/rename", body);
            }
            case "device-revoke": {
                JSONObject body = new JSONObject();
                body.put("code", args.optString("code"));
                account.api("DELETE", "api/devices/" + args.optString("id"), body);
                return new JSONObject().put("ok", true);
            }
            // 把这一集推给指定在线设备去下（后端下发 download 指令）
            case "download-dispatch": {
                JSONObject body = new JSONObject();
                body.put("source", args.optString("source"));
                body.put("title", args.optString("title"));
                body.put("seriesId", args.optString("seriesId"));
                body.put("cover", args.optString("cover"));
                body.put("episodes", args.optJSONArray("episodes") == null ? new JSONArray() : args.optJSONArray("episodes"));
                body.put("site", args.optString("site"));
                body.put("mergeAfterDownload", args.optBoolean("mergeAfterDownload", false));
                body.put("deleteEpisodesAfterMerge", args.optBoolean("deleteEpisodesAfterMerge", false));
                JSONObject target = new JSONObject();
                target.put("kind", args.optString("kind", "device"));
                if (args.has("deviceId")) target.put("deviceId", args.optString("deviceId"));
                if (args.has("storageId")) target.put("storageId", args.optString("storageId"));
                if (args.has("storageLocalId")) target.put("storageLocalId", args.optString("storageLocalId"));
                body.put("target", target);
                return account.api("POST", "api/download/dispatch", body);
            }
            case "refresh-account": return account.refreshProfileNow(); // 强制拉服务端最新角色/解锁状态（NAS 下载鉴权用）
            case "register": return account.register(args.optString("username"), args.optString("password"), args.optString("server"), args.optString("code"));
            case "login": return account.login(args.optString("username"), args.optString("password"), args.optString("server"));
            case "change-password": return account.changePassword(args.optString("oldPassword"), args.optString("newPassword"));
            case "logout": account.logout(); return account.profile();
            case "sync": return account.sync();
            case "download-start": return DownloadManager.get(this).start(args.optString("source"), args.optString("title"), args.optJSONArray("episodes"), args.optBoolean("debug", false), args.optString("cover"), args.optString("remoteId"), args.optBoolean("mergeAfterDownload", false), args.optBoolean("deleteEpisodesAfterMerge", false));
            case "download-list": return DownloadManager.get(this).list();
            case "download-files": return DownloadManager.get(this).localFiles(args.optString("id"));
            case "open-local-player": {
                JSONObject files = DownloadManager.get(this).localFiles(args.optString("id"));
                JSONArray list = files.optJSONArray("episodes");
                String mergedFile = files.optString("merged", "");
                String pick = !mergedFile.isEmpty() ? mergedFile
                        : (list != null && list.length() > 0 ? list.optJSONObject(0).optString("path") : "");
                if (pick.isEmpty()) throw new IllegalStateException("本剧还没有可播放的成品文件，可先合并");
                Intent intent = new Intent(this, LocalPlayerActivity.class);
                intent.putExtra("title", files.optString("title", ""));
                intent.putExtra("merged", !mergedFile.isEmpty());
                intent.putExtra("episodes", (list == null ? "[]" : list.toString()));
                intent.putExtra("path", pick);
                runOnUiThread(() -> startActivity(intent));
                return true;
            }
            case "download-cancel": DownloadManager.get(this).cancel(args.optString("id")); return new JSONObject().put("ok", true);
            case "download-delete": DownloadManager.get(this).delete(args.optString("id")); RemoteTransfer.get(this).forgetTask(args.optString("id")); return new JSONObject().put("ok", true);
            /* 取消进行中的任务：只清记录与临时目录，不碰已导出的成片（delete 会按剧名清整个目录） */
            case "download-discard": DownloadManager.get(this).discard(args.optString("id")); return new JSONObject().put("ok", true);
            case "download-retry": DownloadManager.get(this).retry(args.optString("id")); return new JSONObject().put("ok", true);
            case "download-merge": return DownloadManager.get(this).merge(args.optString("id"),
                    args.has("keepEpisodes") ? args.optBoolean("keepEpisodes") : null);
            case "download-forward-prepare": return DownloadManager.get(this).forwardPrepare(args.optString("title"), args.optJSONArray("episodes"), args.optString("nasTaskId"), args.optBoolean("mergeAfterDownload", true), args.optBoolean("deleteEpisodesAfterMerge", true));
            /* 转发模式：逐集流式拉取（边读边写盘）。老实现把整集几百 MB 读进 byte[]，中端机必 OOM。 */
            case "download-forward-pull": {
                String nasId = args.optString("nasTaskId");
                int batch = Math.max(1, args.optInt("index", 1));   // 任务内批次序号
                int seq = args.optInt("episode", batch);            // NAS 上的真实集号
                DownloadManager dm = DownloadManager.get(this);
                java.io.File out = dm.forwardEpisodeFile(args.optString("id"), batch);
                long written = account.getToFile("api/download/files/" + nasId + "/" + seq, out);
                return dm.forwardPulled(args.optString("id"), batch, seq, out, written);
            }
            case "download-forward-pull-merged": {
                String nasId = args.optString("nasTaskId");
                byte[] bytes = account.getBytes("api/download/files/" + nasId + "/0");
                return DownloadManager.get(this).forwardPullMerged(args.optString("id"), bytes);
            }
            /* NAS 任务每集是否已下载+转码完成：复用已有 nas-download-episodes（参数名 id）。 */
            case "download-forward-fail": return DownloadManager.get(this).forwardFailed(args.optString("id"), args.optString("error"));
            /* NAS 已收工但有集永远拉不到：标记跳过，只合并已拉到的部分（否则任务永远停在拉取中） */
            case "download-forward-partial": return DownloadManager.get(this).forwardPartial(args.optString("id"), args.optJSONArray("missing"));
            case "input-edit": setInputEditing(args.optBoolean("active")); return new JSONObject().put("ok", true);
            case "open-url": {
                String url = args.optString("url");
                if (url != null && (url.startsWith("http://") || url.startsWith("https://"))) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                    } catch (Exception error) {
                        return new JSONObject().put("ok", false).put("error", error.getMessage());
                    }
                }
                return new JSONObject().put("ok", true);
            }
            case "crash-log": return new JSONObject().put("log", crashLog());
            case "nas-download-start": {
                JSONObject body = new JSONObject()
                        .put("source", args.optString("source"))
                        // 私密五源 id 必须带给后端：只给 seriesId 后端分不清剧属哪源，
                        // 旧链一律按黄果 AI 解析，非黄果 AI 的剧下载到 NAS 全失败
                        .put("site", args.optString("site")).put("title", args.optString("title"))
                        .put("seriesId", args.optString("seriesId")).put("episodes", args.optJSONArray("episodes"))
                        // 封面带给后端落库：下载列表 NAS 行直接出图（此前 NAS 行永远灰块）
                        .put("cover", args.optString("cover"))
                        .put("mergeAfterDownload", args.optBoolean("mergeAfterDownload", false))
                        .put("deleteEpisodesAfterMerge", args.optBoolean("deleteEpisodesAfterMerge", false));
                // 红果源：手机端直接解析官方 vid 推给 NAS（NAS 端 video_detail/searchSeries 常被风控导致
                // "未注入 App vid" 而走网页源 403）；NAS 拿到 vids 后直接用 vid 签名取流
                if ("hongguo".equals(args.optString("source"))) {
                    try {
                        JSONObject det = new HongguoAppApi().fetch(args.optString("seriesId"));
                        JSONArray vs = det == null ? null : det.optJSONArray("vids");
                        if (vs != null && vs.length() > 0) {
                            body.put("vids", vs);
                            Log.i(TAG, "NAS 下载注入 vids " + vs.length() + " 个");
                        }
                    } catch (Exception e) {
                        Log.w(TAG, "NAS 下载 vids 预解析失败，由后端自行解析", e);
                    }
                }
                return account.postJson("api/download/tasks", body);
            }
            case "nas-download-list": return account.getJson("api/download/tasks");
            case "device-download-list":
            case "desktop-download-list": {
                // 同一账号下在线设备的下载记录：电脑、电视、其它手机都列出来。
                // 每台设备上报了自己的局域网媒体服务地址，有地址且已合并就能直接连过去播。
                if (!account.isLoggedIn()) throw new IllegalStateException("请先登录");
                JSONArray devices = account.getJson("api/devices").optJSONArray("devices");
                String selfId = DeviceLink.deviceId(this);
                JSONArray out = new JSONArray();
                for (int i = 0; devices != null && i < devices.length(); i++) {
                    JSONObject device = devices.optJSONObject(i);
                    if (device == null) continue;
                    String deviceId = device.optString("id", "");
                    if (deviceId.isEmpty() || deviceId.equals(selfId)) continue;  // 本机的任务手机自己有一份
                    if (!device.optBoolean("online")) continue;
                    String platform = device.optString("platform", "android");
                    String kind = "desktop".equals(platform) ? "desktop" : "tv".equals(platform) ? "tv" : "android";
                    String deviceLabelOverride = "ios".equals(platform) ? "iPhone" : "";
                    JSONObject lan = device.optJSONObject("lan");
                    String base = lan == null ? "" : lan.optString("url", "");
                    String lanToken = lan == null ? "" : lan.optString("token", "");
                    JSONArray tasks = device.optJSONArray("tasks");
                    for (int j = 0; tasks != null && j < tasks.length(); j++) {
                        JSONObject task = tasks.optJSONObject(j);
                        if (task == null) continue;
                        String taskId = task.optString("id", "");
                        if (taskId.isEmpty()) continue;
                        boolean merged = task.optBoolean("merged", false);
                        // 未合并分集也播：上报的真实集号拼局域网单集地址
                        JSONArray episodeUrls = new JSONArray();
                        JSONArray epNums = task.optJSONArray("episodes");
                        for (int k = 0; epNums != null && k < epNums.length(); k++) {
                            int no = epNums.optInt(k, 0);
                            if (no <= 0 || base.isEmpty()) continue;
                            episodeUrls.put(new JSONObject().put("index", no)
                                    .put("url", endpoint(base, "/file/" + Uri.encode(taskId) + "/" + no + "?t=" + lanToken)));
                        }
                        boolean playable = !base.isEmpty()
                                && (merged || episodeUrls.length() > 0);
                        String label = "desktop".equals(kind) ? "电脑" : "tv".equals(kind) ? "电视" : "手机";
                        out.put(new JSONObject()
                                .put("id", (("desktop".equals(kind)) ? "pc:" : "dev:") + deviceId + ":" + taskId)
                                .put("taskId", taskId)
                                .put("deviceId", deviceId)
                                .put("deviceName", deviceLabelOverride.isEmpty() ? device.optString("name", label) : deviceLabelOverride)
                                .put("platform", platform)
                                .put("title", task.optString("title", "未命名"))
                                .put("cover", task.optString("cover", ""))
                                .put("status", task.optString("status", ""))
                                .put("percent", task.optDouble("percent", 0))
                                .put("doneCount", task.optInt("doneCount", 0))
                                .put("totalCount", task.optInt("totalCount", 0))
                                .put("episodeCount", task.optInt("episodeCount", 0))
                                .put("merged", merged)
                                .put("episodes", episodeUrls)
                                .put("url", !playable ? ""
                                        : merged ? endpoint(base, "/file/" + Uri.encode(taskId) + "/0?t=" + lanToken)
                                        : episodeUrls.optJSONObject(0).optString("url", ""))
                                .put("kind", kind));
                    }
                }
                return new JSONObject().put("tasks", out);
            }
            case "open-desktop-player": {
                // 电脑在线时直接播它本机的成品：局域网直连，不走后端中转。
                String url = args.optString("url", "");
                if (url.isEmpty()) throw new IllegalStateException("电脑文件地址无效");
                Intent intent = new Intent(this, LocalPlayerActivity.class);
                intent.putExtra("title", args.optString("title", "电脑下载"));
                JSONArray deviceEps = args.optJSONArray("episodes");
                intent.putExtra("merged", args.optBoolean("merged", deviceEps == null || deviceEps.length() == 0));
                intent.putExtra("nasMode", true);
                intent.putExtra("auth", "");
                // 跨设备分集：每集局域网地址进选集/上下滑；只有合并成品时为空
                intent.putExtra("episodes", deviceEps == null ? "[]" : deviceEps.toString());
                intent.putExtra("path", url);
                runOnUiThread(() -> startActivity(intent));
                return true;
            }
            case "open-nas-player": {
                // NAS 任务点封面直接播 NAS 上的成品：合并产物（files/{id}/0）优先，
                // 未合并则逐集播（files/{id}/1..N）。服务器 sendFile 支持 Range，拖动进度没问题。
                if (!account.isLoggedIn()) throw new IllegalStateException("请先登录");
                String nasId = args.optString("id");
                JSONObject task = account.getJson("api/download/tasks/" + nasId).optJSONObject("task");
                if (task == null) throw new IllegalStateException("NAS 任务不存在或已被清理");
                if (!"done".equals(task.optString("status")) && !"ready".equals(task.optString("status")))
                    throw new IllegalStateException("NAS 任务尚未完成（" + task.optString("status") + "）");
                int count = task.optInt("episodeCount", 0);
                String title = task.optString("title", "NAS 下载");
                /* 分集地址必须按「真实集号」拼：任务只下 16/19/21 时，NAS 上文件叫
                 * 「第16集.mp4」，以前按 1..count 拼 files/{id}/1、/2、/3，全部 404，
                 * 用户看到的就是「服务器上找不到这个文件」。 */
                // 地址必须走 endpoint()：baseUrl 末尾自带 "/"，手写 "/api" 会拼出 "//api"，后端 404。
                boolean hasMerged = "done".equals(task.optString("status"));
                JSONArray eps = new JSONArray();
                /* 关键：以「服务器上文件到底在不在」为准。
                 * 合并完成后后端会清理分集，任务里却仍留着集号列表；以前直接照列表造 eps，
                 * 面板就列出 1~25，点一集 404（用户实测：合并版选集点开说文件不存在）。
                 * 所以先问 /episodes 拿每集的 exists，只保留真实存在的。 */
                boolean fromServer = false;
                try {
                    JSONArray list = account.getJson("api/download/tasks/" + nasId + "/episodes")
                            .optJSONArray("episodes");
                    if (list != null && list.length() > 0) {
                        int present = 0;
                        JSONArray tmp = new JSONArray();
                        for (int i = 0; i < list.length(); i++) {
                            JSONObject e = list.optJSONObject(i);
                            if (e == null) continue;
                            int no = e.optInt("index", 0);
                            if (no <= 0) continue;
                            if (!e.optBoolean("exists", false)) continue;
                            present++;
                            tmp.put(new JSONObject().put("index", no)
                                    .put("url", endpoint(account.baseUrl(), "/api/download/files/" + nasId + "/" + no)));
                        }
                        /* 一集都不在：已合并说明分集确实被清了（认这个结论）；
                         * 未合并还这样，多半是旧后端把集号写成了 1..N，退回任务里的真实集号。 */
                        if (present > 0 || hasMerged) {
                            eps = tmp;
                            fromServer = true;
                        }
                    }
                } catch (Exception ignore) { /* 老后端没有这个接口：走下面的兜底 */ }
                if (!fromServer) {
                    JSONArray known = task.optJSONArray("episodes");
                    if (known != null && known.length() > 0) {
                        for (int i = 0; i < known.length(); i++) {
                            int no = known.optInt(i, 0);
                            if (no <= 0) continue;
                            eps.put(new JSONObject().put("index", no)
                                    .put("url", endpoint(account.baseUrl(), "/api/download/files/" + nasId + "/" + no)));
                        }
                    }
                }
                if (eps.length() == 0 && !hasMerged) {
                    for (int i = 1; i <= count; i++) {
                        eps.put(new JSONObject().put("index", i)
                                .put("url", endpoint(account.baseUrl(), "/api/download/files/" + nasId + "/" + i)));
                    }
                }
                String mergedUrl = endpoint(account.baseUrl(), "/api/download/files/" + nasId + "/0");
                String firstEpUrl = eps.length() > 0 ? eps.optJSONObject(0).optString("url", mergedUrl) : mergedUrl;
                // status=done 才是「已合并」，这时才有 files/{id}/0；ready 只是下载完，直接播第 1 集，
                // 省掉一次注定 404 的请求（以前固定先探合并产物，未合并时白闪一下再回退）。
                String token = account.authToken();
                Intent intent = new Intent(this, LocalPlayerActivity.class);
                intent.putExtra("title", title);
                intent.putExtra("merged", hasMerged);     // 合并产物缺失时播放器还会回退逐集，这里只是少走弯路
                intent.putExtra("nasMode", true);
                intent.putExtra("auth", token);
                intent.putExtra("episodes", eps.toString());
                intent.putExtra("path", hasMerged ? mergedUrl : firstEpUrl);
                runOnUiThread(() -> startActivity(intent));
                return true;
            }
            case "nas-download-episodes": return account.getJson("api/download/tasks/" + args.optString("id") + "/episodes");
            case "nas-download-cancel": account.deleteJson("api/download/tasks/" + args.optString("id")); return new JSONObject().put("ok", true);
            case "nas-download-merge": {
                JSONObject body = new JSONObject().put("id", args.optString("id"));
                // 合并前弹窗里选了才传：true=保留分集，false=合并完删掉；没传就按后端默认
                if (args.has("keepEpisodes")) body.put("keepEpisodes", args.optBoolean("keepEpisodes", true));
                return account.postJson("api/download/merge", body);
            }
            case "nas-download-retry-failed": return account.postJson("api/download/retry-failed", new JSONObject().put("id", args.optString("id")));
            case "choose-avatar": {
                if (!account.isLoggedIn()) throw new IllegalStateException("请先登录");
                runOnUiThread(() -> {
                    Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                    picker.addCategory(Intent.CATEGORY_OPENABLE);
                    picker.setType("image/*");
                    startActivityForResult(picker, AVATAR_PICKER);
                });
                return true;
            }
            case "app-version": return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
            case "cached-update": return updates.cached();
            case "check-update": return updates.check(args.optBoolean("manual"));
            case "download-update": {
                File apk = updates.download(percent -> runOnUiThread(() ->
                        webView.evaluateJavascript("window.hgUpdateProgress && window.hgUpdateProgress(" + percent + ")", null)));
                runOnUiThread(() -> installUpdate(apk));
                return true;
            }
            case "cached": return store.cached(args.optString("key"));
            case "home": {
                JSONObject result = repository.home();
                store.saveCache("home", result);
                return result;
            }
            case "category": {
                String id = args.optString("id");
                int page = args.optInt("page", 1);
                JSONObject result = repository.category(id, page);
                store.saveCache("category:" + id + ":" + page, result);
                return result;
            }
            case "tags": {
                JSONObject result = repository.tags();
                store.saveCache("tags", result);
                return result;
            }
            case "tag-list": {
                String slug = args.optString("slug");
                int page = args.optInt("page", 1);
                JSONObject result = repository.tagListing(slug, page);
                store.saveCache("tag:" + slug + ":" + page, result);
                return result;
            }
            case "recommend":
            case "newest": {
                int page = args.optInt("page", 1);
                JSONObject result = repository.recommend(page, "newest".equals(action));
                store.saveCache(action + ":" + page, result);
                return result;
            }
            case "search": {
                String term = args.optString("query").trim();
                JSONObject result = repository.search(term, args.optBoolean("suggest"));
                /* Pad：联想 8 条不许覆盖正式搜索缓存，否则下次同词先闪 8 条再等全量 */
                if (!(Form.isPad() && args.optBoolean("suggest"))) {
                    store.saveCache("search:" + term, result);
                }
                return result;
            }
            case "detail": {
                String id = args.optString("id");
                JSONObject result = repository.detail(id);
                // 记录详情实际内容源：下载/播放判定必须与详情一致，避免全局模式与详情脱节导致
                // 黄果剧被误判红果源而走了手机直连（防盗链失败）。
                result.put("source", ContentMode.get(this).active());
                store.saveCache("detail:" + id, result);
                /* 用户从详情页出现到点下播放通常有好几秒，这段时间足够把播放地址解析好、
                   把首片拉进内存。以前是「点下去才开始取流」，所以每次都要等一个来回。 */
                int resume = 1;
                JSONObject progress = store.latestProgress(id);
                if (progress != null) resume = Math.max(1, progress.optInt("episode", 1));
                repository.prewarmEpisode(id, resume);
                if (resume != 1) repository.prewarmEpisode(id, 1);
                return result;
            }
            // 详情页/播放页的四块附加内容（只读，失败由前端降级成「暂无」）
            case "related": return repository.related(args.optString("id"), args.optString("title"));
            // producer/producer-works 已废弃：新前端（手机/TV/Pad）一律走 cast 出品方，
            // 桥 action 仅保留给旧热更新前端兼容，勿再新增调用。
            case "producer": return repository.producer(args.optString("id"));
            case "producer-works": return repository.producerWorks(args.optString("name"),
                    args.optString("mediaId"), Math.max(1, args.optInt("page", 1)));
            // 演员表 / 参演作品：V5 本地直连，失败由前端降级隐藏
            case "cast": return repository.cast(args.optString("id"));
            case "cast-works": return repository.castWorks(args.optString("uid"), args.optString("encId"));
            case "avatar": return repository.avatarData(args.optString("url"));
            case "comments": return repository.comments(args.optString("id"),
                    args.optString("episodeId"), args.optString("cursor"));
            case "danmaku": return repository.danmaku(args.optString("id"),
                    args.optString("episodeId"), args.optLong("start", 0), args.optLong("duration", 0));
            case "episode": return repository.episode(args.optString("id"), args.optInt("episode", 1));
            // 点下去先预热：列表/历史里点「继续看」时，详情页都还没打开就得先等一次网络，
            // 这里把取流提前跑起来，后面真正进播放器时首片已经在内存里。
            case "prewarm": repository.prewarmEpisode(args.optString("id"), args.optInt("episode", 1)); return true;
            /* w 是前端要的目标宽度：网格封面 300、详情海报 640、背景 960。
               不传就是原图（手机端一直不传，行为完全不变）。 */
            case "cover": {
                String data = repository.coverData(args.optString("url"));
                int fitW = args.optInt("w", 0);
                return fitW > 0 ? CoverShrink.fit(data, fitW) : data;
            }
            case "library": {
                // 进「我的」先给本地数据、后台拉取合并，完成后页面重画（issue #37）
                syncLibraryThrottled();
                return store.library();
            }
            /* 剧集预约：跟账号走，读写与上线检测都在后端。未登录/无后端时给空结果，
               不让详情页因为这条支路报错。 */
            case "reservation-list": {
                /* 本地缓存兜底：关后端也能看预约与预计上线日期。 */
                if (account != null && account.isLoggedIn()) {
                    try {
                        JSONObject data = account.api("GET", "api/reservations", null);
                        /* 372 单一数据源：后端（尤其旧镜像）可能不存排期字段，
                           本地缓存的排期合并进后端列表再回前端并回写缓存，
                           不许后端空字段把已知的预计时间盖回「待上线」。 */
                        JSONArray merged = mergeReservationSchedule(data.optJSONArray("items"));
                        data.put("items", merged);
                        cacheReservations(merged);
                        return data;
                    } catch (Exception error) { Log.w(TAG, "预约列表读取失败，用本地缓存", error); }
                }
                return new JSONObject().put("items", cachedReservations());
            }
            case "reservation-add": {
                if (account == null || !account.isLoggedIn()) return new JSONObject().put("ok", false);
                JSONObject body = new JSONObject();
                body.put("id", args.optString("id"));
                body.put("source", args.optString("source", "hongguo"));
                body.put("title", args.optString("title"));
                body.put("cover", args.optString("cover"));
                /* 季号/album/集数标签：后端靠这三项把预约对到具体季检测上线，
                   前端取不到就传 0/空，后端按旧口径只对 id 检测，不报错。 */
                body.put("seasonIndex", args.optInt("seasonIndex", 0));
                body.put("albumId", args.optString("albumId"));
                body.put("episodeLabel", args.optString("episodeLabel"));
                body.put("schedulePublishTime", args.optLong("schedulePublishTime", 0));
                body.put("subInfo", args.optString("subInfo"));
                body.put("subscribeNum", args.optLong("subscribeNum", 0));
                body.put("scheduleCheckedAt", args.optLong("scheduleCheckedAt", 0));
                /* 372 预约当下就把排期写进本地缓存：后端旧镜像丢字段也不影响本地显示 */
                upsertCachedReservation(body);
                try { return account.api("POST", "api/reservations", body); }
                catch (Exception error) { Log.w(TAG, "预约添加失败", error); return new JSONObject().put("ok", false); }
            }
            case "reservation-remove": {
                if (account == null || !account.isLoggedIn()) return new JSONObject().put("ok", false);
                try {
                    String q = "api/reservations?id=" + URLEncoder.encode(args.optString("id"), "UTF-8")
                            + "&source=" + URLEncoder.encode(args.optString("source", "hongguo"), "UTF-8");
                    return account.api("DELETE", q, null);
                } catch (Exception error) { Log.w(TAG, "预约取消失败", error); return new JSONObject().put("ok", false); }
            }
            /* 374 预约下载全集：后端每小时监控上线后自动下载。
               target.kind: nas|device|storage；选本机前端传 deviceId=selfId，
               远程服务器传 storageLocalId（本地 id，后端按同步记录反查）。 */
            case "reservation-download": {
                if (account == null || !account.isLoggedIn())
                    throw new IllegalStateException("预约下载需要登录并连接后端（后端每小时监控上线）");
                JSONObject body = new JSONObject();
                body.put("id", args.optString("id"));
                body.put("source", args.optString("source", "hongguo"));
                body.put("title", args.optString("title"));
                body.put("cover", args.optString("cover"));
                body.put("seasonIndex", args.optInt("seasonIndex", 0));
                body.put("albumId", args.optString("albumId"));
                body.put("episodeLabel", args.optString("episodeLabel"));
                body.put("schedulePublishTime", args.optLong("schedulePublishTime", 0));
                body.put("subInfo", args.optString("subInfo"));
                body.put("subscribeNum", args.optLong("subscribeNum", 0));
                body.put("mergeAfterDownload", args.optBoolean("mergeAfterDownload", false));
                body.put("deleteEpisodesAfterMerge", args.optBoolean("deleteEpisodesAfterMerge", false));
                JSONObject target = args.optJSONObject("target");
                if (target == null) target = new JSONObject().put("kind", "nas");
                if ("self".equals(target.optString("kind"))) {
                    target = new JSONObject().put("kind", "device")
                            .put("deviceId", DeviceLink.deviceId(this));
                }
                body.put("target", target);
                JSONObject result = account.api("POST", "api/reservations/download", body);
                JSONArray items = result.optJSONArray("items");
                if (items != null) cacheReservations(mergeReservationSchedule(items));
                return result;
            }
            case "reservation-download-cancel": {
                if (account == null || !account.isLoggedIn()) return new JSONObject().put("ok", false);
                String q = "api/reservations/download?id=" + URLEncoder.encode(args.optString("id"), "UTF-8")
                        + "&source=" + URLEncoder.encode(args.optString("source", "hongguo"), "UTF-8");
                JSONObject result = account.api("DELETE", q, null);
                JSONArray items = result.optJSONArray("items");
                if (items != null) cacheReservations(items);
                return result;
            }
            case "reservation-check": return reservationCheckLocal();
            /* 确认制：check 只回「已上线未提醒」的项，不写 notifiedAt；
               前端气泡真正展示后才调这里确认，没展示的下次 check 还会再回，不丢提醒。 */
            case "reservation-ack": {
                JSONArray raw = args.optJSONArray("items");
                JSONArray items = new JSONArray();
                for (int i = 0; raw != null && i < raw.length(); i++) {
                    JSONObject item = raw.optJSONObject(i);
                    String id = item == null ? "" : item.optString("id");
                    if (id.isEmpty()) continue;
                    items.put(new JSONObject().put("id", id)
                            .put("source", item.optString("source", "hongguo")));
                }
                if (items.length() == 0) return new JSONObject().put("ok", false);
                markReservationsNotified(items);
                if (account == null || !account.isLoggedIn()) return new JSONObject().put("ok", true);
                try { return account.api("POST", "api/reservations/ack", new JSONObject().put("items", items)); }
                catch (Exception error) { Log.w(TAG, "预约提醒确认失败", error); return new JSONObject().put("ok", false); }
            }
            case "open-binge": {
                // 刷剧是手机端独有的全屏 feed。BingeActivity 只在手机包里编译，
                // 所以这里按类名起（和 QrScanActivity 一样），电视端靠编译期常量挡掉 ——
                // Form.isTv() 是常量，javac 会把整段折掉，电视包里不会留这个引用。
                if (Form.isTv()) return false;
                args.put("source", mode.active());
                Intent intent = new Intent();
                intent.setClassName(this, "com.veyra.gybeyond.BingeActivity");
                intent.putExtra("payload", args.toString());
                runOnUiThread(() -> startActivityForResult(intent, BINGE_REQUEST));
                return true;
            }
            case "bookmark": {
                boolean saved = store.toggleBookmark(args);
                if (account.isLoggedIn()) backendRequests.execute(() -> {
                    try { account.sync(); } catch (Exception error) { Log.w(TAG, "收藏稍后同步", error); }
                });
                return saved;
            }
            case "bookmark-state": return store.hasBookmark(args.optString("id"));
            case "get-progress": return store.getProgress(args.optString("id"), args.optInt("episode", 1));
            // 详情页「继续播放」：取这部剧最近一次看到哪集、哪一秒
            case "latest-progress": return store.latestProgress(args.optString("id"));
            case "clear-history": store.clearHistory(); if (account.isLoggedIn()) backendRequests.execute(() -> { try { account.sync(); } catch (Exception ignored) { } }); return true;
            case "clear-bookmarks": store.clearBookmarks(); if (account.isLoggedIn()) backendRequests.execute(() -> { try { account.sync(); } catch (Exception ignored) { } }); return true;
            case "clear-content-cache": store.clearCache(); repository.clearCovers(); return true;
            case "copy-text": {
                String text = args.optString("text", "");
                if (!text.isEmpty()) {
                    runOnUiThread(() -> {
                        ClipboardManager cm = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
                        if (cm != null) cm.setPrimaryClip(ClipData.newPlainText("Veyra", text));
                    });
                }
                return !text.isEmpty();
            }
            case "quit": runOnUiThread(this::finish); return true;
            case "open-player": {
                args.put("source", mode.active());
                /* 点下去的这一瞬间就把这一集的取流跑起来，跟 Activity 冷启动并行。
                   详情页没预热到（比如从历史记录直接点播）时，这一步仍然能省掉一大截等待。 */
                JSONObject playing = args.optJSONObject("item");
                String playingId = playing == null ? "" : playing.optString("id");
                if (!playingId.isEmpty()) repository.prewarmEpisode(playingId, Math.max(1, args.optInt("episode", 1)));
                Intent intent = new Intent(this, PlayerActivity.class);
                intent.putExtra("payload", args.toString());
                runOnUiThread(() -> startActivity(intent));
                return true;
            }
            case "binge-random": {
                // 刷剧剧单：全库按题材随机取样。首页那两栏只有几十部，洗牌也刷不出新剧。
                int want = Math.max(40, Math.min(600, args.optInt("count", 300)));
                return repository.bingeRandom(want);
            }
            case "binge-append": {
                // 取到新的一批后接到队尾，刷到头不用退出来再进
                final JSONArray more = args.optJSONArray("items");
                runOnUiThread(() -> { if (bingeEngine != null) bingeEngine.append(more); });
                return true;
            }
            case "binge-start": {
                // 刷剧模式：做成首页 WebView 的一种形态；原生视频层（BingeEngine）垫在透明 WebView 后。
                args.put("source", mode.active());
                final JSONArray items = args.optJSONArray("items");
                final int startIndex = args.optInt("index", 0);
                final String source = args.optString("source");
                // 建引擎 + 启动必须都在主线程（这里是 requests 线程池，不能碰视图）
                runOnUiThread(() -> {
                    ensureBingeEngine();
                    if (bingeEngine != null) bingeEngine.start(items, startIndex, source);
                });
                return true;
            }
            case "binge-exit": {
                runOnUiThread(() -> { if (bingeEngine != null) bingeEngine.exit(); });
                return true;
            }
            case "binge-pause": {
                // 刷剧形态挂起：切 tab / 进详情 / 看全集时只暂停，播放器和当前剧原样保留
                runOnUiThread(() -> { if (bingeEngine != null) bingeEngine.pause(); });
                return true;
            }
            case "binge-resume": {
                // 回到首页直接接着播，不重新 loadShow（不会先走一遍传统首页）
                runOnUiThread(() -> { if (bingeEngine != null) bingeEngine.resume(); });
                return true;
            }
            case "binge-next": {
                runOnUiThread(() -> { if (bingeEngine != null) bingeEngine.next(); });
                return true;
            }
            case "binge-prev": {
                runOnUiThread(() -> { if (bingeEngine != null) bingeEngine.prev(); });
                return true;
            }
            case "binge-detail": {
                // 退出刷剧（释放播放器、隐藏视频层）并回 WebView 进详情页；index 保留以便返回恢复
                final int index = args.optInt("index", 0);
                final String id = args.optString("id");
                runOnUiThread(() -> {
                    if (bingeEngine != null) bingeEngine.pause();
                    if (webView != null && !id.isEmpty()) {
                        webView.evaluateJavascript("window.hgBingeAction && window.hgBingeAction('detail',"
                                + JSONObject.quote(id) + "," + index + ")", null);
                    }
                });
                return true;
            }
            case "binge-full": {
                // 观看全集：进 PlayerActivity 按已存进度续播；不退出刷剧（返回后继续）
                final int episode = args.optInt("episode", 1);
                runOnUiThread(() -> { if (bingeEngine != null) bingeEngine.openInPlayer(Math.max(1, episode)); });
                return true;
            }
            default: throw new IllegalArgumentException("未知请求");
        }
    }

    /**
     * 拼后端绝对地址。
     *
     * 坑：ServerConfig 存下来的 baseUrl 一定带结尾斜杠（normalize 里 withSlash 补的），
     * 再手写 "/api/..." 就变成 "https://host//api/..."。Express 的 strict routing 下
     * "//api/..." 不匹配 "/api/..."，直接 404 —— 表现就是播放器一句 "Source error"，
     * 没有任何有用信息。这里统一去掉尾部斜杠再拼，顺便兼容部署在子路径的地址。
     */
    private static String endpoint(String base, String path) {
        String b = base == null ? "" : base.trim();
        while (b.endsWith("/")) b = b.substring(0, b.length() - 1);
        String p = path == null ? "" : path.trim();
        if (!p.startsWith("/")) p = "/" + p;
        return b + p;
    }

    /**
     * 电视的设备名，写进登录二维码给手机看。
     * 手机端弹确认框时要让人一眼认出「是不是客厅那台」，光有 IP 认不出来。
     */
    private static String tvLabel() {
        String brand = Build.MANUFACTURER == null ? "" : Build.MANUFACTURER.trim();
        String model = Build.MODEL == null ? "" : Build.MODEL.trim();
        if (model.isEmpty()) return brand.isEmpty() ? "Veyra TV" : brand;
        if (brand.isEmpty() || model.toLowerCase().startsWith(brand.toLowerCase())) return model;
        return brand + " " + model;
    }

    private final class Bridge {
        // 跟手拖拽的合帧状态：触摸事件只更新这些值，真正碰视图的只有 applyDrag 一次
        private volatile boolean pendingDragStart;
        private volatile boolean pendingDragEnd;
        private volatile float pendingDragOffset;
        private volatile float pendingDragVelocity;
        private volatile boolean dragFlushQueued;

        /** 系统级 Toast（屏幕底部的小条）。
         *  页面自带的 #toast-host 是顶部浮层，位置离拇指远、又容易被顶栏遮住；
         *  下载提交成功这类「交给后台了」的确认，用原生 Toast 更符合手机习惯。 */
        @JavascriptInterface public void toast(String message) {
            if (message == null) return;
            final String text = message.trim();
            if (text.isEmpty()) return;
            runOnUiThread(() -> android.widget.Toast.makeText(MainActivity.this, text, android.widget.Toast.LENGTH_SHORT).show());
        }

        @JavascriptInterface public void setDetailMode(boolean enabled) {
            runOnUiThread(() -> {
                if (detailSystemBars == enabled) return;
                detailSystemBars = enabled;
                applySystemBars();
            });
        }
        @JavascriptInterface public void setBackEnabled(boolean enabled) {
            runOnUiThread(() -> updateBackRegistration(enabled));
        }

        /** 设备形态：phone / tablet / tv。同步返回，页面首帧就能拿到，不用等异步桥。 */
        @JavascriptInterface public String deviceProfile() {
            JSONObject profile = new JSONObject();
            try {
                profile.put("type", deviceType);
                profile.put("tv", DeviceProfile.TV.equals(deviceType));
                profile.put("tablet", DeviceProfile.TABLET.equals(deviceType));
                profile.put("model", Build.MODEL == null ? "" : Build.MODEL);
            } catch (Exception ignored) { }
            return profile.toString();
        }

        /** 扫码输入/搜索的地址；服务还没绑上端口时 url 为空，前端会重试。 */
        @JavascriptInterface public String relayInfo() {
            LanTextRelay relay = textRelay;
            JSONObject info = new JSONObject();
            try {
                info.put("url", relay == null ? "" : relay.url());
                info.put("address", relay == null ? "" : relay.address());
                info.put("port", relay == null ? 0 : relay.port());
                // 自定义背景的扫码地址：同一个局域网服务，换一条路径
                info.put("bgUrl", relay == null ? "" : relay.backgroundUrl());
                // 搜索码（多地址 payload）：微信扫开网页、Veyra App 扫直接弹搜索框
                info.put("searchUrl", relay == null ? "" : relay.searchUrl(tvLabel()));
                // 是否拿到公网 IPv6（前端提示用：拿到后同网/公网都能扫，没拿到只能同 Wi-Fi）
                info.put("ipv6", relay != null && !relay.globalIPv6().isEmpty());
            } catch (Exception ignored) { }
            return info.toString();
        }

        /** 当前配置的后端地址，塞进网页登录页做预填（电视连的就是这个，手机不用再猜）。 */
        private String accountBaseUrl() {
            try { return account == null ? "" : account.baseUrl(); }
            catch (Exception ignored) { return ""; }
        }

        /**
         * 电视端登录二维码：返回局域网地址 + 一次性码（5 分钟）。
         * 二维码内容是 http 链接，Veyra apk 扫了直接授权、微信等扫码工具扫了打开网页登录。
         * 4 分钟内重复调用复用同一个码，避免页面重渲染就让二维码跳变。
         */
        @JavascriptInterface public String tvLoginInfo() {
            JSONObject info = new JSONObject();
            try {
                info.put("ready", false);
                LanTextRelay relay = textRelay;
                if (relay == null || relay.port() == 0 || relay.address().isEmpty()) {
                    info.put("reason", "relay-offline");
                    return info.toString();
                }
                long now = System.currentTimeMillis();
                if (activeLoginCode.isEmpty() || now - activeLoginCodeAt > 4 * 60_000L || !relay.loginCodeUsable()) {
                    activeLoginCode = String.format("%06d", (int) (Math.random() * 1000000));
                    activeLoginCodeAt = now;
                    relay.issueLoginCode(activeLoginCode, 5 * 60_000L);
                }
                String name = tvLabel();
                /*
                 * 二维码内容用 http 局域网链接：Veyra apk 扫到能识别并直接授权，
                 * 微信等普通扫码工具扫到也能打开 /web-login 网页输服务器地址+账号密码。
                 * 一个码同时服务两类扫码工具。前端拿 appUrl 画二维码，deepLink 仅供兼容老逻辑。
                 */
                // 多地址 payload：主地址 IPv6 优先 + 局域网候选。Veyra App 扫了逐个试，谁通用谁；
                // 微信扫主地址打开网页登录。没有公网 IPv6 时主地址就是局域网，行为与旧版一致。
                String appUrl = relay.loginUrl(name, accountBaseUrl());
                info.put("ready", true)
                        .put("url", appUrl)
                        .put("appUrl", appUrl)
                        .put("deepLink", "veyra://tv-login?h=" + relay.address() + "&p=" + relay.port()
                                + "&t=" + relay.token() + "&c=" + activeLoginCode
                                + "&n=" + Uri.encode(name))
                        .put("code", activeLoginCode)
                        .put("host", relay.address())
                        .put("port", relay.port())
                        .put("name", name)
                        .put("server", accountBaseUrl())
                        .put("ipv6", !relay.globalIPv6().isEmpty())
                        .put("expiresIn", Math.max(0, 300 - (now - activeLoginCodeAt) / 1000));
            } catch (Exception ignored) { }
            return info.toString();
        }

        /**
         * 手机 / 平板登录页的「扫码登录」：按需起局域网服务并返回二维码信息。
         * 协议与电视端完全一致（veyra://tv-login?...），所以任何一台已登录的设备
         * （手机、平板、电脑）都能扫这个码，把账号授权给这台设备。
         */
        @JavascriptInterface public String startLoginHost() {
            ensureTextRelay();
            return tvLoginInfo();
        }

        /** 登录页「刷新二维码」：强制作废旧码、生成新的一次性码。返回结构和 tvLoginInfo 一致。 */
        @JavascriptInterface public String refreshLoginCode() {
            LanTextRelay relay = textRelay;
            if (relay != null && relay.port() != 0) {
                activeLoginCode = "";
                activeLoginCodeAt = 0L;
                relay.clearLoginCode();
            }
            return tvLoginInfo();
        }

        /**
         * 手机端：打开扫码页。既扫登录码（把本机账号授权过去），也扫搜索码（推关键词到电视）。
         * 搜索不需要登录，所以不再前置拦截；只有真正扫到登录码、且本机没登录时，
         * 授权 push 才会因为没有本机会话而失败并提示，不影响扫码搜索。
         */
        @JavascriptInterface public void startQrScan() {
            runOnUiThread(() -> {
                if (isDestroyed() || webView == null) return;
                try {
                    Intent intent = new Intent();
                    intent.setClassName(MainActivity.this, "com.veyra.gybeyond.QrScanActivity");
                    String sessionJson = (account != null && account.isLoggedIn())
                            ? account.session().toString() : "";
                    intent.putExtra("session", sessionJson);
                    startActivityForResult(intent, REQUEST_QR_LOGIN);
                } catch (Exception error) {
                    String message = error.getMessage() == null ? "打不开扫码页" : error.getMessage();
                    webView.evaluateJavascript("window.hgQrScan && window.hgQrScan(false,"
                            + JSONObject.quote(message) + ")", null);
                }
            });
        }

        /** 页面接管/交还方向键：输入框聚焦时交还给系统，避免吃掉软键盘里的方向键。 */
        @JavascriptInterface public void setTvTheme(String key) {
            TvTheme.save(MainActivity.this, key);
        }

        @JavascriptInterface public void setTvCapture(boolean enabled) {
            tvCapture = enabled;
        }

        /**
         * 老电视（Android 5.x 自带 WebView，Chromium 37~43）上，网页里 input.focus()
         * 只会把光标放进去，不会自动弹软键盘 —— 表现就是遥控器按 OK 选中搜索框，
         * 光标进去了输入法却死活不出来。新内核会自动弹，所以之前一直没暴露这个桥。
         *
         * 网页在 input.focus() 之后调这里：显式给 WebView 焦点并调起 IME。
         * 用 post 延后一帧，等网页那句 input.focus() 真正落到 WebView 的输入节点上，
         * 否则 showSoftInput 找不到正在编辑的 target，调了也白调。
         */
        @JavascriptInterface public void showSoftKeyboard() {
            runOnUiThread(() -> {
                if (isDestroyed() || webView == null) return;
                try {
                    webView.requestFocus(View.FOCUS_DOWN);
                    InputMethodManager imm = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
                    if (imm == null) return;
                    /* SHOW_IMPLICIT：跟随当前焦点弹；老内核 input connection 偶尔还没建好，
                       返回 false 就重建一次输入连接再用 SHOW_FORCED 强制弹。 */
                    boolean shown = imm.showSoftInput(webView, InputMethodManager.SHOW_IMPLICIT);
                    if (!shown) {
                        try { imm.restartInput(webView); } catch (Throwable ignored) { }
                        imm.showSoftInput(webView, InputMethodManager.SHOW_FORCED);
                    }
                } catch (Throwable ignored) {
                    /* 输入法桥任何异常都不能让页面输入态崩掉 */
                }
            });
        }

        /** 跟手拖拽：phase = start/move/end，dy 为手指纵向位移（CSS px，向上为负）。 */
        @JavascriptInterface public void bingeDrag(String phase, double dy, double velocity) {
            if (bingeEngine == null) return;
            // 触摸事件比 UI 帧密，原来每来一个 move 就 runOnUiThread 一次，主线程上一帧还没画完
            // 消息已经堆了十几条 —— 手感就是「拖不动 / 落后半拍」。这里只记最新值，一帧只处理一次。
            if ("start".equals(phase)) { pendingDragStart = true; pendingDragEnd = false; }
            else if ("end".equals(phase)) pendingDragEnd = true;
            pendingDragOffset = (float) dy;
            pendingDragVelocity = (float) velocity;
            if (!dragFlushQueued) {
                dragFlushQueued = true;
                webView.post(applyDrag);
            }
        }

        private final Runnable applyDrag = new Runnable() {
            @Override public void run() {
                dragFlushQueued = false;
                BingeEngine engine = bingeEngine;
                if (engine == null) return;
                boolean start = pendingDragStart;
                boolean end = pendingDragEnd;
                pendingDragStart = false;
                pendingDragEnd = false;
                float offset = pendingDragOffset;
                float velocity = pendingDragVelocity;
                if (start) {
                    engine.dragStart();
                    if (end) engine.dragEnd(offset, velocity);
                    else if (offset != 0f) engine.dragMove(offset);
                    return;
                }
                if (end) engine.dragEnd(offset, velocity);
                else engine.dragMove(offset);
            }
        };

        @JavascriptInterface public void request(String requestId, String action, String argsText) {
            boolean padSuggest = Form.isPad() && "search".equals(action)
                    && argsText != null && argsText.contains("\"suggest\":true");
            ExecutorService executor = padSuggest ? suggestRequests
                    : "cached".equals(action) ? localRequests
                    : ("cover".equals(action) || "avatar".equals(action)) ? coverRequests : requests;
            executor.execute(() -> {
                try {
                    JSONObject args = new JSONObject(argsText);
                    Object result = dispatch(action, args);
                    String data;
                    if (result == null) data = "null";
                    else if (result instanceof JSONObject) data = result.toString();
                    else if (result instanceof JSONArray) data = result.toString();
                    else if (result instanceof Boolean || result instanceof Number) data = result.toString();
                    else data = JSONObject.quote(String.valueOf(result));
                    String script = "window.NativeCallbacks.resolve(" + JSONObject.quote(requestId) + "," + data + ")";
                    String authUserId = ("login".equals(action) || "register".equals(action)) && result instanceof JSONObject
                            ? ((JSONObject) result).optString("userId") : "";
                    final AccountService profileService = "account".equals(action) ? account : null;
                    String profileUserId = profileService != null && result instanceof JSONObject ? ((JSONObject) result).optString("userId") : "";
                    runOnUiThread(() -> {
                        if (isDestroyed() || webView == null) return;
                        webView.evaluateJavascript(script, null);
                        if (!authUserId.isEmpty()) refreshAccountAfterAuth(authUserId);
                        if (!profileUserId.isEmpty()) refreshAccountSilently(profileService, profileUserId);
                    });
                } catch (Exception error) {
                    Log.e(TAG, action + " failed", error);
                    String script = "window.NativeCallbacks.reject(" + JSONObject.quote(requestId) + "," + JSONObject.quote(error.getMessage() == null ? "请求失败" : error.getMessage()) + ")";
                    runOnUiThread(() -> { if (!isDestroyed() && webView != null) webView.evaluateJavascript(script, null); });
                }
            });
        }
    }

    /**
     * 远程服务器配置跟账号走：登录后/每次冷启动把账号下那份（含口令）合并回本机，
     * 重装、换机、清数据之后不用重新填。本地已经有的条目按 id 更新，不会重复堆积。
     */
    private void restoreAccountRemotes() {
        if (account == null || !account.isLoggedIn()) return;
        backendRequests.execute(() -> {
            try {
                boolean changed = RemoteStore.restoreFromAccount(this, account.restoreRemotes());
                remotesRestored = true;
                if (changed) runOnUiThread(() -> {
                    if (isDestroyed() || webView == null) return;
                    webView.evaluateJavascript("window.hgRemotesRestored && window.hgRemotesRestored()", null);
                });
            } catch (Exception error) {
                Log.w(TAG, "远程服务器配置稍后恢复", error);
            }
        });
    }

    /** 片单同步（节流版）：进「我的」/切源时后台拉取合并，30 秒内不重复。
     *  同步完成回调页面重画（TV 以前没接 hgCloudSynced，同步了也不刷新）。 */

    /* ---- 370 预约本地化：排期核对/到点判定全在客户端，不依赖后端巡检 ---- */
    private JSONArray cachedReservations() {
        try {
            String raw = getSharedPreferences("reservations", MODE_PRIVATE).getString("items", "[]");
            return new JSONArray(raw == null ? "[]" : raw);
        } catch (Exception e) { return new JSONArray(); }
    }
    private void cacheReservations(JSONArray items) {
        if (items == null) return;
        getSharedPreferences("reservations", MODE_PRIVATE).edit()
                .putString("items", items.toString()).apply();
    }
    /** 372 后端列表与本地缓存合并：排期/上线字段取两边较新/非空的一份，
        后端空字段不覆盖本地已知值（旧后端不存这些字段是常态）。 */
    private JSONArray mergeReservationSchedule(JSONArray backendItems) {
        if (backendItems == null) return cachedReservations();
        JSONArray cached = cachedReservations();
        java.util.Map<String, JSONObject> byKey = new java.util.HashMap<>();
        for (int i = 0; i < cached.length(); i++) {
            JSONObject it = cached.optJSONObject(i);
            if (it != null) byKey.put(it.optString("source", "hongguo") + "|" + it.optString("id"), it);
        }
        for (int i = 0; i < backendItems.length(); i++) {
            JSONObject it = backendItems.optJSONObject(i);
            if (it == null) continue;
            JSONObject local = byKey.get(it.optString("source", "hongguo") + "|" + it.optString("id"));
            if (local == null) continue;
            try {
                for (String k : new String[]{"schedulePublishTime", "subscribeNum",
                        "scheduleCheckedAt", "availableAt", "notifiedAt"}) {
                    if (local.optLong(k, 0) > it.optLong(k, 0)) it.put(k, local.optLong(k, 0));
                }
                if (it.optString("subInfo", "").isEmpty() && !local.optString("subInfo", "").isEmpty()) {
                    it.put("subInfo", local.optString("subInfo"));
                }
            } catch (Exception ignored) { }
        }
        return backendItems;
    }
    private void upsertCachedReservation(JSONObject body) {
        JSONArray items = cachedReservations();
        String key = body.optString("source", "hongguo") + "|" + body.optString("id");
        JSONArray out = new JSONArray();
        boolean done = false;
        for (int i = 0; i < items.length(); i++) {
            JSONObject it = items.optJSONObject(i);
            if (it == null) continue;
            if ((it.optString("source", "hongguo") + "|" + it.optString("id")).equals(key)) {
                // 374 本地回写不许冲掉预约下载状态
                for (String k : new String[]{"downloadStatus", "downloadTarget",
                        "downloadMergeAfter", "downloadDeleteAfterMerge",
                        "downloadRequestedAt", "downloadError"}) {
                    if (it.has(k) && !body.has(k)) {
                        try { body.put(k, it.opt(k)); } catch (Exception ignored) { }
                    }
                }
                out.put(body); done = true;
            } else out.put(it);
        }
        if (!done) out.put(body);
        cacheReservations(out);
    }
    private void markReservationsNotified(JSONArray ackItems) {
        JSONArray items = cachedReservations();
        long now = System.currentTimeMillis();
        for (int i = 0; i < items.length(); i++) {
            JSONObject it = items.optJSONObject(i);
            if (it == null) continue;
            for (int j = 0; j < ackItems.length(); j++) {
                JSONObject a = ackItems.optJSONObject(j);
                if (a != null && it.optString("id").equals(a.optString("id"))) {
                    try { it.put("notifiedAt", now); } catch (Exception ignored) { }
                }
            }
        }
        cacheReservations(items);
    }
    /** 打开/进预约页触发：距上次核对超6小时本地 multi-detail 刷新排期（提前/延迟都更新）；
        到点本地查分集确认可播才写 availableAt。关后端照常（用本地缓存列表）。 */
    private JSONObject reservationCheckLocal() throws Exception {
        JSONArray items = null;
        if (account != null && account.isLoggedIn()) {
            try { items = account.api("GET", "api/reservations", null).optJSONArray("items"); }
            catch (Exception ignored) { }
        }
        if (items == null) items = cachedReservations();
        else items = mergeReservationSchedule(items);
        long now = System.currentTimeMillis();
        java.util.List<String> need = new java.util.ArrayList<>();
        for (int i = 0; i < items.length(); i++) {
            JSONObject it = items.optJSONObject(i);
            if (it == null || it.optLong("availableAt", 0) > 0 || it.optLong("notifiedAt", 0) > 0) continue;
            if (now - it.optLong("scheduleCheckedAt", 0) > 3L * 24 * 3600 * 1000) need.add(it.optString("id"));
        }
        java.util.Map<String, Long> sched = need.isEmpty()
                ? java.util.Collections.emptyMap() : HongguoApi.scheduleInfo(need);
        JSONArray available = new JSONArray();
        HongguoAppApi appApi = new HongguoAppApi();
        for (int i = 0; i < items.length(); i++) {
            JSONObject it = items.optJSONObject(i);
            if (it == null) continue;
            boolean changed = false;
            Long fresh = sched.get(it.optString("id"));
            if (fresh != null && fresh > 0) {
                it.put("schedulePublishTime", fresh);
                it.put("scheduleCheckedAt", now);
                changed = true;
            }
            /* 372 排期没查到（接口失败/无此 id）不推进 scheduleCheckedAt：
               以前失败也标记已核对，6 小时内不再重试，预计时间一直出不来。 */
            long when = it.optLong("schedulePublishTime", 0);
            if (when > 0 && when < 100000000000L) when *= 1000; // 旧秒值归一
            long checkedAt = it.optLong("scheduleCheckedAt", 0);
            boolean dueCheck = when == 0
                    ? now - checkedAt > 3L * 24 * 3600 * 1000
                    : now >= when && (checkedAt < when
                        || (checkedAt < when + 5L * 60 * 1000 && now >= checkedAt + 5L * 60 * 1000)
                        || now - checkedAt > 3L * 24 * 3600 * 1000);
            if (it.optLong("availableAt", 0) <= 0 && it.optLong("notifiedAt", 0) <= 0 && dueCheck) {
                JSONObject info = null;
                try { info = appApi.fetch(it.optString("id")); }
                catch (Exception ignored) { /* 单条失败不拖垮整批排期回填 */ }
                JSONArray vids = info == null ? null : info.optJSONArray("vids");
                boolean playable = false;
                for (int j = 0; vids != null && j < vids.length(); j++) {
                    if (vids.optString(j, "").matches("[0-9]{1,30}")) { playable = true; break; }
                }
                it.put("scheduleCheckedAt", now); changed = true;
                if (playable) { it.put("availableAt", now); }
            }
            if (changed && account != null && account.isLoggedIn()) {
                try {
                    JSONObject body = new JSONObject(it.toString());
                    account.api("POST", "api/reservations", body);
                } catch (Exception ignored) { }
            }
            /* 375 本地检测联动：已上线且挂着预约下载，通知后端立即下发
               并取消该剧每小时检测（后端幂等，多设备重复通知不重复下发） */
            if (account != null && account.isLoggedIn()
                    && it.optLong("availableAt", 0) > 0
                    && "pending".equals(it.optString("downloadStatus"))) {
                try {
                    account.api("POST", "api/reservations/available",
                            new JSONObject().put("id", it.optString("id"))
                                    .put("source", it.optString("source", "hongguo")));
                } catch (Exception ignored) { }
            }
            if (it.optLong("availableAt", 0) > 0 && it.optLong("notifiedAt", 0) <= 0) available.put(it);
        }
        cacheReservations(items);
        return new JSONObject().put("available", available).put("items", items);
    }

    private void syncLibraryThrottled() {
        if (account == null || !account.isLoggedIn()) return;
        long now = System.currentTimeMillis();
        if (now - lastLibrarySyncAt < 30_000) return;
        lastLibrarySyncAt = now;
        final AccountService svc = account;
        backendRequests.execute(() -> {
            try {
                svc.sync();
                runOnUiThread(() -> {
                    if (!isDestroyed() && webView != null)
                        webView.evaluateJavascript("window.hgCloudSynced && window.hgCloudSynced()", null);
                });
            } catch (Exception error) { Log.w(TAG, "片单稍后同步", error); }
        });
    }

    private void refreshAccountAfterAuth(String userId) {
        // 登录/注册成功后立刻上报设备，Web 管理台才能看到这台手机
        deviceRegistered = false;
        remotesRestored = false;
        runOnUiThread(this::startDeviceLoop);
        restoreAccountRemotes();
        backendRequests.execute(() -> {
            try {
                account.sync();
                runOnUiThread(() -> webView.evaluateJavascript("window.hgCloudSynced && window.hgCloudSynced()", null));
            } catch (Exception error) { Log.w(TAG, "登录后片单稍后同步", error); }
            try {
                JSONObject refreshed = account.refreshProfile();
                if (!userId.equals(refreshed.optString("userId"))) return;
                String script = "window.hgAccountRefreshed && window.hgAccountRefreshed(" + refreshed + ")";
                runOnUiThread(() -> webView.evaluateJavascript(script, null));
            } catch (Exception error) { Log.w(TAG, "登录后账号资料稍后刷新", error); }
        });
    }

    private void refreshAccountSilently(AccountService service, String userId) {
        backendRequests.execute(() -> {
            try {
                JSONObject refreshed = service.refreshProfile();
                if (!service.isLoggedIn() || !userId.equals(service.userId()) || !userId.equals(refreshed.optString("userId"))) return;
                runOnUiThread(() -> {
                    if (!isDestroyed() && webView != null) webView.evaluateJavascript(
                            "window.hgAccountRefreshed && window.hgAccountRefreshed(" + refreshed + ")", null);
                });
            } catch (Exception error) { Log.w(TAG, "账号后台刷新稍后重试", error); }
        });
    }

    /** 检测配置的代理是否可用：经代理请求当前黄果主源首页，返回连通延时毫秒。 */
    private JSONObject testProxy() throws Exception {
        String address = ProxySettings.address(this);
        if (address.isEmpty()) throw new IOException("未配置代理地址");
        String[] parts = address.split(":");
        String host = parts.length > 0 && !parts[0].isEmpty() ? parts[0] : "127.0.0.1";
        int port = 80;
        if (parts.length > 1) try { port = Integer.parseInt(parts[1]); } catch (NumberFormatException ignored) { }
        String origin = HotUpdateManager.get(this).currentSite().origin();
        long start = System.currentTimeMillis();
        HttpURLConnection connection = (HttpURLConnection) new URL(origin)
                .openConnection(new Proxy(Proxy.Type.HTTP, new InetSocketAddress(host, port)));
        connection.setConnectTimeout(5000);
        connection.setReadTimeout(5000);
        connection.setUseCaches(false);
        connection.setInstanceFollowRedirects(true);
        try {
            int status = connection.getResponseCode();
            long ms = System.currentTimeMillis() - start;
            if (status < 200 || status >= 300) throw new IOException("代理已连通，但目标站点返回 " + status);
            return new JSONObject().put("ok", true).put("ms", ms);
        } catch (IOException error) {
            throw new IOException("代理连接失败", error);
        } finally {
            connection.disconnect();
        }
    }
}
