'use strict';
/* ===================================================================
   Veyra 电视端
   -------------------------------------------------------------------
   独立实现，不复用 app.js：那套里 60% 是手势、玻璃、转场、下载、主题，
   电视上一个都用不上，还会拖帧。这里只有四件事：
     1) 遥控器焦点（几何找最近邻，不依赖 DOM 顺序）
     2) 四个页面：首页 / 剧场 / 搜索 / 我的 + 左下角账号面板
     3) 详情（海报固定、剧集分组）+ 起播
     4) 未登录时手机扫码登录，搜索页常显扫码输入

   兼容目标：电视盒子上的老 WebView（Chrome 61 上下）。
   不用可选链、不用 ??、不用 replaceChildren / replaceAll / flat / Object.fromEntries。
   代码本身用 var/function 写，避免任何需要转译的语法。
   =================================================================== */

window.__veyraBooted = true;

/* ---------------- 桥 ---------------- */
var callbacks = new Map();
var requestNumber = 0;
var bridgeInstance = Date.now() + '-' + Math.random().toString(36).slice(2);
window.NativeCallbacks = {
  resolve: function (id, value) { var slot = callbacks.get(id); if (slot) { slot.resolve(value); callbacks.delete(id); } },
  reject: function (id, message) { var slot = callbacks.get(id); if (slot) { slot.reject(new Error(message)); callbacks.delete(id); } }
};
function api(action, args) {
  var payload = args || {};
  return new Promise(function (resolve, reject) {
    var id = bridgeInstance + ':' + (++requestNumber);
    callbacks.set(id, { resolve: resolve, reject: reject });
    try { window.AndroidHost.request(id, action, JSON.stringify(payload)); }
    catch (error) { callbacks.delete(id); reject(error); }
  });
}

/* ---------------- 海报墙设置：列数 + 标题字号 ----------------
   主题设置面板里可调。列数 4~8（默认 8），字号倍率 0.6~2.5 细步长无极调节。
   三类海报墙一起跟随：主墙 .grid、详情页 .detail-related .grid、
   制作方浮层 .producer-grid（浮层只有主界面 82% 宽，列数按宽度折算，见 wallColsFor）。
   功能按钮网格（季选择/选集/主题色块/设置/密码盘）不吃这套设置。 */
var WALL_STORE = 'veyra.tv.wall';
var WALL_COLS_MIN = 4, WALL_COLS_MAX = 8, WALL_COLS_DEF = 8;
var WALL_SCALE_MIN = 0.6, WALL_SCALE_MAX = 2.5, WALL_SCALE_DEF = 1, WALL_SCALE_STEP = 0.1;
var wallCache = null;

function wallSettings() {
  if (wallCache) return wallCache;
  var out = { cols: WALL_COLS_DEF, scale: WALL_SCALE_DEF };
  var saved = null;
  try { saved = JSON.parse(localStorage.getItem(WALL_STORE) || 'null'); } catch (error) { saved = null; }
  if (saved) {
    var c = Math.round(Number(saved.cols));
    if (isFinite(c)) out.cols = Math.max(WALL_COLS_MIN, Math.min(WALL_COLS_MAX, c));
    var s = Number(saved.scale);
    if (isFinite(s)) out.scale = Math.max(WALL_SCALE_MIN, Math.min(WALL_SCALE_MAX, s));
  }
  wallCache = out;
  return out;
}
function saveWallSettings() {
  try { localStorage.setItem(WALL_STORE, JSON.stringify(wallSettings())); } catch (error) { }
}

/* 海报墙一行几张。翻行、行高、上下换行都按这个数算，必须跟 CSS 的实际列数一致。
   CSS 通过 body 上的 --wall-cols 变量驱动 .grid 列数，两处同源。
   所有用到列数的地方都走这个函数，改设置后读到的永远是最新值。 */
function gridCols() { return wallSettings().cols; }

/* 某类网格实际列数：主墙/相关作品用设置值；制作方浮层按 82% 宽度折算并至少 3 列。
   折算让浮层里的海报视觉大小跟主墙接近（主墙 8→浮层 6，正是现状）。 */
function wallColsFor(kind) {
  var cols = gridCols();
  if (kind === 'producer') return Math.max(3, Math.round(cols * 0.75));
  return cols;
}

/* 把当前列数/字号设置刷到 body 上，CSS 据此重排三类海报墙。
   标题字号 = 基准(1.95rem) × 列宽放大系数(8/cols) × 用户倍率；
   列数越少列越宽，标题等比变大；再叠加用户的无极倍率。
   行高由 CSS Grid 按内容自动撑开，标题变高下一行自然下移、变低自然上移。 */
function applyWallSettings() {
  var w = wallSettings();
  var producerCols = wallColsFor('producer');
  /* 标题基准 1.95rem 对应 8 列；列数越少列越宽，标题按 8/cols 等比放大，
     再乘用户的无极倍率。算出绝对 rem 写进 CSS 变量，CSS 直接读，不依赖 CSS 算除法。 */
  var nameSize = (1.95 * (WALL_COLS_DEF / w.cols) * w.scale).toFixed(3);
  /* margin-top 也按字号比例算好（1.3/1.95≈0.67），不用 CSS calc 乘法
     —— 老内核的 calc 不支持 *，写死绝对值最稳。 */
  var nameMargin = (parseFloat(nameSize) * 0.67).toFixed(3);
  if (document.body) {
    document.body.style.setProperty('--wall-cols', String(w.cols));
    document.body.style.setProperty('--producer-cols', String(producerCols));
    document.body.style.setProperty('--wall-name-size', nameSize + 'rem');
    document.body.style.setProperty('--wall-name-margin', nameMargin + 'rem');
    document.body.style.setProperty('--wall-name-scale', String(w.scale));
  }
  /* 老内核（Chromium<57，tv-legacy.css）不认 CSS 变量、用 flex + 子元素百分比宽度兜底，
     body 上的变量到不了它。用一张动态 <style> 写全局规则 —— 卡片是异步渲染的，
     内联 style 遍历不到后来新增的卡片，而全局规则对任何时刻新增的卡片都自动生效。 */
  applyWallStyle(w.cols, producerCols, nameSize, nameMargin);
  /* 字号/列数变了行高就变了，所有网格的行高缓存作废 */
  invalidateWallRowCache();
}

/* 动态样式表：给不支持 CSS 变量的老电视 WebView 兜底列数与标题字号。
   全局选择器写在最后，优先级高于 tv-legacy.css 的固定 12.5%/16.666% 兜底。 */
var wallStyleEl = null;
function applyWallStyle(cols, producerCols, nameSize, nameMargin) {
  /* 跟 tv.html 选样式表同一个判据：老内核没有 CSS 变量、没有 grid。 */
  var modern = false;
  try {
    modern = !!(window.CSS && CSS.supports
      && CSS.supports('color', 'var(--x)') && CSS.supports('display', 'grid'));
  } catch (error) { modern = false; }
  if (modern) return;   /* 新内核走 body 上的 CSS 变量，无需动态样式 */

  if (!wallStyleEl) {
    wallStyleEl = document.createElement('style');
    wallStyleEl.id = 'veyra-wall-dyn';
    (document.head || document.documentElement).appendChild(wallStyleEl);
  }
  var mainW = (100 / cols).toFixed(6);
  var prodW = (100 / producerCols).toFixed(6);
  /* 老内核 flex 兜底：子元素百分比宽度覆盖 tv-legacy.css 的固定 12.5%/16.666%，
     margin 沿用原值（主墙 1.6rem、浮层 1.2rem）。标题字号全局写死。 */
  wallStyleEl.textContent = ''
    + '.grid > *{width:calc(' + mainW + '% - 1.6rem)}'
    + '.producer-grid > *{width:calc(' + prodW + '% - 1.2rem)}'
    + '.card .name{font-size:' + nameSize + 'rem;margin-top:' + nameMargin + 'rem}';
}

/* 清掉所有海报墙缓存的行高，让 wallRowHeight 重新量（下一行随之上下移动）。 */
function invalidateWallRowCache() {
  var grids = document.querySelectorAll('.grid, .producer-grid');
  for (var i = 0; i < grids.length; i++) {
    grids[i].__rowH = undefined;
    grids[i].__rowN = undefined;
  }
}

/* ---------------- 状态 ---------------- */
var state = {
  route: 'home',
  source: 'hongguo',
  unlocked: false,
  home: null,
  homeError: '',
  /* 首页瀑布流：原「剧场」的内容整体搬到这里，滚动到底自动续页 */
  feed: null,           /* { id, items, nextPage, loading, error } */
  feedId: '',
  search: { query: '', items: null, filter: 'all', pending: false, lastQuery: '', enriching: false },
  /* 九宫格 T9 输入：拼音首字母串 + 候选。扫码推来的汉字直接走完整搜索，不经这里。 */
  t9: { str: '', focusKey: '5', fanIdx: -1, fanOpen: false, cands: [], loading: false, requestId: 0, suggestTimer: null },
  library: null,
  libraryTab: 'history',
  nas: null,            /* NAS 下载任务列表 */
  nasError: '',
  reservations: null,   /* 我的预约列表（null=还没拉过） */
  reservationsError: '',
  detail: null,
  detailFrom: 'home',
  detailLoading: false,
  detailProgress: null, /* 上次看到的集与位置，用来把「立即播放」改成「继续播放」 */
  reserved: {},         /* 当前账号的预约：source|id -> true，详情页「立即预约」按钮状态 */
  epGroup: 0,           /* 剧集分组：每 20 集一组 */
  detailExtrasId: '',   /* 制作方 / 相关作品按剧只拉一次 */
  detailProducer: null,
  detailRelated: [],
  detailGroups: [],     /* 相关作品按「制作方 × 标题」分组后的结果，组卡点开靠它取成员 */
  account: { loggedIn: false },
  version: '',
  update: null,         /* 检查更新查到的可更新版本 */
  focusKey: '',
  lastRailKey: 'nav:home',
  lastContentKey: '',      /* 从侧栏按右回来时，回到刚才那张卡 */
  memory: {},              /* 每个页面离开时的滚动位置与焦点：进详情再返回要回到原地 */
  pendingRestore: null     /* 数据还没回来时先存着，渲染完再定位 */
};

var EP_PAGE = 20;
/* 集数分组选择器（下拉）：引用一下放在这儿，方便和详情页其它状态一起看 */
var epMenu = null;
/* 374 预约下载浮层（TV 只发起、不下载：目标 NAS/电脑/其他设备/远程服务器，
   无本机、无合并勾选，电视下载合并都不行） */
var reserveDlPanel = null;
var reserveDlDevices = null;
var reserveDlStorages = null;

var view = document.getElementById('view');
var stage = document.getElementById('stage');
var loginLayer = document.getElementById('login');
var accountPanel = document.getElementById('account');
var updateLayer = document.getElementById('tv-update');
var toastEl = document.getElementById('toast');
/* 左侧抽屉（#rail / #rail-veil）和左上角入口（#rail-toggle）的 DOM 已经整块删掉，
   入口搬到右上角 #tools。下面 enterRail / leaveRail / openRail / closeRail /
   inRail / railKeyForRoute 这套函数原样留着：里面的 querySelector 拿不到元素时
   都直接 return，调用点又只有老代码那几处，删了反而容易漏改。
   换句话说：抽屉的「逻辑」还在，只是没有入口、没有样式，点不出来。 */
var producerPanel = null;
var castPanel = null;   // 演员详情浮层（动态创建，与制作方面板同构）
var themePanel = document.getElementById('theme');
var themeGrid = document.getElementById('theme-grid');
var themeSub = document.getElementById('theme-sub');
var heroTune = document.getElementById('hero-tune');
var heroRowsEl = document.getElementById('hero-rows');
var wallRowsEl = document.getElementById('wall-rows');
var heroPreviewImg = document.getElementById('hero-preview-img');
var heroPreviewVeil = document.getElementById('hero-preview-veil');
var otpPanel = document.getElementById('otp');
var otpCells = document.getElementById('otp-cells');
var otpKeys = document.getElementById('otp-keys');
var otpError = document.getElementById('otp-error');
var otpCode = '';
var otpBusy = false;

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function list(value) { return Object.prototype.toString.call(value) === '[object Array]' ? value : []; }

/* 右上角三个入口：搜索 / 最近 / 设置。
   原来左侧抽屉（首页/搜索/我的 + 左下角头像）整个撤掉，功能搬到这三个按钮上：
   搜索、最近带 data-nav，直接复用 go('search') / go('library')；
   设置就是原来点头像弹出的账号面板。
   这一段 HTML 由各页 render 塞进 #topbar（不在 #stage 里），所以顶栏常驻，
   内容往上滚时它不动；内容滚到它下沿就渐隐（#stage 的 mask 负责）。 */
var TOOLS_HTML = '<div id="tools" role="toolbar" aria-label="快捷入口">'
  + '<button id="tool-search" class="tool" type="button" data-nav="search" data-focusable data-key="tool:search" aria-label="搜索" title="搜索">'
  + '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7.4"/><path d="M16.3 16.3 20.8 20.8"/></svg></button>'
  + '<button id="tool-recent" class="tool" type="button" data-nav="library" data-focusable data-key="tool:recent" aria-label="最近" title="最近">'
  + '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 9-9 9.7 9.7 0 0 0-6.7 2.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7.2v5.2l3.8 1.9"/></svg></button>'
  + '<button id="tool-settings" class="tool" type="button" data-focusable data-key="tool:settings" aria-label="设置" title="设置">'
  + '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M12.2 2h-.4a2 2 0 0 0-2 2v.2a2 2 0 0 1-1 1.7l-.4.3a2 2 0 0 1-2 0l-.2-.1a2 2 0 0 0-2.7.7l-.2.4a2 2 0 0 0 .7 2.7l.2.1a2 2 0 0 1 1 1.7v.5a2 2 0 0 1-1 1.8l-.2.1a2 2 0 0 0-.7 2.7l.2.4a2 2 0 0 0 2.7.7l.2-.1a2 2 0 0 1 2 0l.4.3a2 2 0 0 1 1 1.7v.2a2 2 0 0 0 2 2h.4a2 2 0 0 0 2-2v-.2a2 2 0 0 1 1-1.7l.4-.3a2 2 0 0 1 2 0l.2.1a2 2 0 0 0 2.7-.7l.2-.4a2 2 0 0 0-.7-2.7l-.2-.1a2 2 0 0 1-1-1.8v-.5a2 2 0 0 1 1-1.7l.2-.1a2 2 0 0 0 .7-2.7l-.2-.4a2 2 0 0 0-2.7-.7l-.2.1a2 2 0 0 1-2 0l-.4-.3a2 2 0 0 1-1-1.7V4a2 2 0 0 0-2-2z"/></svg></button>'
  + '</div>';

var topbar = document.getElementById('topbar');

/* 首页/我的：分类胶囊（或页签）在左，三个入口在右，同一行。
   每次切页 / 刷新都整块重写 —— 里面都是 data-key 驱动的按钮，焦点靠
   restoreFocus() 按 key 找回来，重建不会掉焦点。 */
function toplineMarkup(left) {
  if (topbar) topbar.innerHTML = (left || '') + TOOLS_HTML;
  return '';
}
/* 详情页 / 投屏中转页：顶栏整块收掉（CSS 里 route-detail 也兜了一层） */
function clearTopline() {
  if (topbar) topbar.innerHTML = '';
}

var toastTimer = 0;
function toast(message, isError) {
  if (!toastEl) return;
  toastEl.textContent = message || '';
  toastEl.className = 'show';
  toastEl.style.color = isError ? '#ffb4a8' : '';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { toastEl.className = ''; }, 2400);
}

/* ---------------- 主题 ----------------
   八套固定配色。首页背景不再用海报模糊，换主题只是换 body 上的一个属性，
   CSS 变量跟着变，零图片、零滤镜 —— 遥控器连着按也不会掉帧。 */
var THEMES = [
  { key: 'clean',  name: '简洁白', color: '#FFFFFF' },
  { key: 'pink',   name: '少女粉', color: '#FF6699' },
  { key: 'dark',   name: '主题黑', color: '#17181A' },
  { key: 'red',    name: '高能红', color: '#F44336' },
  { key: 'yellow', name: '高能黄', color: '#FFC107' },
  { key: 'green',  name: '早苗绿', color: '#8BC34A' },
  { key: 'blue',   name: '宝石蓝', color: '#2196F3' },
  { key: 'purple', name: '罗兰紫', color: '#9C27B0' },
  { key: 'custom', name: '自定义', color: 'linear-gradient(135deg,#d9a441,#b98a32)' }
];
var THEME_STORE = 'veyra.tv.theme';

/* 老内核判定：与 tv.html 选样式表、applyWallStyle 同一个判据
   （CSS 变量 + grid 都过关才算新内核）。不过关时页面加载的是
   tv-legacy.css —— 变量已内联成主题黑那一套，body[data-tv-theme]
   再怎么切，颜色都不会变，主题切换就是假切换：面板里点了粉色，
   界面还是黑的，只有原生播放器的强调色跟着变了。所以老内核下
   隐藏主题入口、有效主题强制回主题黑（见 currentTheme/applyTheme）。
   注意判据必须跟选样式表一致、不能只测变量：Chromium 49~56 有
   变量没 grid，加载的仍是内联版 legacy 样式，主题照样切不动；
   反过来 tvlegacy 包装到新电视上加载 tv.css，主题是真能切的，
   不能误藏。结果缓存，currentTheme 调得很频繁。 */
var legacyKernelCache = null;
function legacyKernel() {
  if (legacyKernelCache !== null) return legacyKernelCache;
  var modern = false;
  try {
    modern = !!(window.CSS && CSS.supports
      && CSS.supports('color', 'var(--x)') && CSS.supports('display', 'grid'));
  } catch (error) { modern = false; }
  legacyKernelCache = !modern;
  return legacyKernelCache;
}

/* ---------------- 性能档位：固定完整效果 ----------------
   以前这里有个「高性能模式」开关，关掉会削封面尺寸、减少一帧填充数、收敛动效。
   那是当时在猜卡顿来源；实测卡顿只来自主题背景的实时 filter: blur()，
   现在背景改成「调好一次、烘焙成静态图」，实时滤镜只剩设置面板里那块小预览，
   开关就没有存在意义了 —— 直接固定在原来「高性能」那一档。 */
var perfOn = false; /* 普通模式：封面按显示尺寸取小图+IO 驱逐。原恒 true 等于全员高性能原图整页填，私密源封面更慢更卡，遥控焦点被位图解码拖住 */

/* ---------------- 解码方式 ----------------
   硬解优先 / 兼容（软解）。有些片源（HEVC Main 6.2、10bit、4:2:2）盒子硬解
   「初始化成功、画面全绿」，这种错系统不抛异常，程序无从判断，只能手动切一档。
   入口放在设置里，不依赖遥控器菜单键 —— 很多遥控器根本没有那颗键。
   值存在原生 SharedPreferences 里，播放页开场就按这个档位建播放器。 */
var DECODE_LABEL = { 0: '硬解优先', 1: '兼容（软解）' };

function decodeLabel(mode) {
  return '解码方式 · ' + (Number(mode) === 1 ? DECODE_LABEL[1] : DECODE_LABEL[0]);
}

function paintDecodeButton() {
  var btn = document.getElementById('account-decode');
  if (!btn) return;
  api('get-decode-mode').then(function (value) {
    btn.textContent = decodeLabel(value);
  }).catch(function () { });
}

/* ---------------- 画质（只针对红果） ----------------
   电视端没有「取址方式」弹窗，画质跟解码方式一样放账号面板里，点一下轮换一档：
   自动（最高）→ 1080p → 720p → 480p → 360p → 自动。没有该档时就近取低一档，
   私密模式不受限制。值存原生 PlaybackRoute，本地/后端取流都按它选档。 */
var QUALITY_CYCLE = [0, 1080, 720, 480, 360];
function qualityLabel(value) {
  var q = Number(value) || 0;
  return '画质 · ' + (q === 0 ? '自动' : q + 'p');
}
function paintQualityButton() {
  var btn = document.getElementById('account-quality');
  if (!btn) return;
  api('get-link-route').then(function (route) {
    btn.textContent = qualityLabel(route && route.quality);
  }).catch(function () { });
}
function cycleQuality() {
  api('get-link-route').then(function (route) {
    var current = Number(route && route.quality) || 0;
    var idx = QUALITY_CYCLE.indexOf(current);
    var next = QUALITY_CYCLE[(idx + 1) % QUALITY_CYCLE.length];
    return api('set-link-route', { quality: next }).then(function () {
      var btn = document.getElementById('account-quality');
      if (btn) btn.textContent = qualityLabel(next);
      toast(next === 0 ? '画质已切换：自动（最高档）' : '画质已切换：' + next + 'p（没有该档时就近取低一档）');
      state.focusKey = 'acct:quality';
      restoreFocus();
    });
  }).catch(function (error) {
    toast('切换失败：' + (error && error.message ? error.message : error), true);
  });
}

function toggleDecode() {
  api('get-decode-mode').then(function (value) {
    var next = Number(value) === 1 ? 0 : 1;
    return api('set-decode-mode', { value: next }).then(function () {
      var btn = document.getElementById('account-decode');
      if (btn) btn.textContent = decodeLabel(next);
      toast(next === 1
        ? '已切到兼容（软解）：下次播放生效，绿屏、花屏的片源用这一档'
        : '已切回硬解优先：下次播放生效，更省电');
    });
  }).catch(function (error) {
    toast('切换失败：' + (error && error.message ? error.message : error), true);
  });
}

/* 无缝切集预载：后台预备播放器提前备好下一集，播完直接接上。默认开，
   首帧守卫兜底；老盒子切集黑屏/不出画面就关掉，只预热地址。 */
function standbyLabel(on) { return '无缝切集预载 · ' + (on ? '开' : '关'); }
function paintStandbyButton() {
  var btn = document.getElementById('account-standby');
  if (!btn) return;
  api('get-tv-standby').then(function (value) {
    btn.textContent = standbyLabel(Number(value) !== 0);
  }).catch(function () { });
}
function toggleStandby() {
  api('get-tv-standby').then(function (value) {
    var next = Number(value) !== 0 ? 0 : 1;
    return api('set-tv-standby', { value: next }).then(function () {
      var btn = document.getElementById('account-standby');
      if (btn) btn.textContent = standbyLabel(next === 1);
      toast(next === 1 ? '已开无缝切集预载：下一集提前备好直接接播'
        : '已关无缝切集预载：切集现拉现播，老盒子更稳');
    });
  }).catch(function (error) {
    toast('切换失败：' + (error && error.message ? error.message : error), true);
  });
}

function themeExists(key) {
  for (var i = 0; i < THEMES.length; i++) if (THEMES[i].key === key) return true;
  return false;
}
function currentTheme() {
  /* 老内核有效主题恒为主题黑：存量用户以前假切换存下的粉色/自定义
     在这里不再生效，自定义底图、高性能海报底也不会被带起来，
     界面与 legacy 样式内联的那套颜色对齐。localStorage 里的原值
     不清 —— 哪天 WebView 升级或换回新包，偏好还在。 */
  if (legacyKernel()) return 'dark';
  var saved = '';
  try { saved = localStorage.getItem(THEME_STORE) || ''; } catch (error) { saved = ''; }
  return themeExists(saved) ? saved : 'dark';
}
function applyTheme(key) {
  var legacy = legacyKernel();
  var next = legacy ? 'dark' : (themeExists(key) ? key : 'dark');
  document.body.setAttribute('data-tv-theme', next);
  /* 老内核不写 localStorage（保住存量偏好，理由见 currentTheme），
     但原生那份照写 dark：播放器退出框的强调色要跟实际的黑界面一致，
     不能留着假切换时存下的粉色。boot 里每次启动都会走到这里对齐。 */
  if (!legacy) {
    try { localStorage.setItem(THEME_STORE, next); } catch (error) { }
  }
  /* 原生层也存一份：播放器里的退出确认框要按当前主题取强调色 */
  try { if (window.AndroidHost && window.AndroidHost.setTvTheme) window.AndroidHost.setTvTheme(next); } catch (error) { }
  /* 高性能模式要看海报、自定义模式要看自己的图，切主题时立刻决定背景走哪套 */
  applyBackdropMode();
  if (next === CUSTOM_THEME) loadCustomBg();
  if (heroBackdropOn()) syncBackdropFromFocus();
  return next;
}
/* ---------------- 自定义背景 ----------------
   一张自己的图当首页底图：手机扫码 → 局域网直传上来 → 原生缩到长边 1920 压成 JPEG
   → data URL 交回页面。图不经过后端，也不落云端，换一张就覆盖上一张。
   只在首页/搜索/我的出现，详情页仍然用当前剧的海报。 */
var CUSTOM_THEME = 'custom';
var CUSTOM_STORE = 'veyra.tv.custombg';
var CUSTOM_FIELDS = [
  { key: 'blur', label: '模糊度', unit: 'px', min: 0, max: 30, step: 1, def: 0 },
  { key: 'bri', label: '亮度', unit: '%', min: 60, max: 140, step: 2, def: 100 },
  { key: 'sat', label: '饱和度', unit: '%', min: 0, max: 200, step: 4, def: 100 },
  { key: 'veil', label: '遮罩浓度', unit: '%', min: 0, max: 100, step: 5, def: 40 }
];
var customCache = null;
var customSrc = '';       /* data URL，只在内存里留一份 */
var customLoading = false;

function customThemeOn() { return currentTheme() === CUSTOM_THEME; }
/* 详情页不套自定义图：那儿要看的是这部剧的海报。
   还没传图时也不切 —— 先让主题底色顶着，别给一块黑屏。 */
function customBgOn() { return customThemeOn() && state.route !== 'detail' && !!customSrc; }

function customParams() {
  if (customCache) return customCache;
  var out = { zoom: 104 };
  for (var i = 0; i < CUSTOM_FIELDS.length; i++) out[CUSTOM_FIELDS[i].key] = CUSTOM_FIELDS[i].def;
  var saved = null;
  try { saved = JSON.parse(localStorage.getItem(CUSTOM_STORE) || 'null'); } catch (error) { saved = null; }
  if (saved) {
    for (var j = 0; j < CUSTOM_FIELDS.length; j++) {
      var f = CUSTOM_FIELDS[j];
      var v = Number(saved[f.key]);
      if (isFinite(v)) out[f.key] = Math.max(f.min, Math.min(f.max, Math.round(v)));
    }
  }
  customCache = out;
  return out;
}
function saveCustom() {
  try { localStorage.setItem(CUSTOM_STORE, JSON.stringify(customParams())); } catch (error) { }
}

/* ---------------- 背景烘焙：原图 + 参数，图不进 localStorage ----------------
   实时 filter: blur() 是逐帧合成的，1920 的图叠一层模糊，老 GPU 直接掉帧。
   所以主界面只显示一张「已经算好的静态图」，实时滤镜只出现在面板里那个小预览窗。

   落盘的东西：
     - 原图：原生侧存着（tv-bg.jpg），页面启动时以 data URL 取回，只在内存；
     - 已保存的参数 + 原图签名：APPLIED_STORE，几十个字节；
     - 烘焙结果：只在内存里（一张 1280 宽的 JPEG data URL）。
   以前把整张 JPEG 塞进 localStorage 存着，盒子上要么写不进去（配额）、要么写完
   重启读回来签名对不上，主背景就退回原图 —— 这是「点了保存、返回还是原图」的根。
   现在只存四个数字，启动时按这四个数字重烘一次（几十毫秒，异步），结果稳、也不占配额。 */
var APPLIED_STORE = 'veyra.tv.custombg.applied';
var LEGACY_BAKED_STORE = 'veyra.tv.custombg.baked';
var bakedCache = null;   /* { srcSig, url, params } —— url 不落盘 */
var BAKED_STYLE = { blur: 0, sat: 100, bri: 100, zoom: 100 };

/* 只认原图：同一张图反复调参数，不该让已保存的结果失效 */
function customSig() {
  var src = customSrc || '';
  return [src.length, src.slice(0, 48), src.slice(-48)].join('|');
}

/* 已保存生效的那一套参数；原图换了就不算数 */
function appliedTune() {
  if (!customSrc) return null;
  var saved = null;
  try { saved = JSON.parse(localStorage.getItem(APPLIED_STORE) || 'null'); } catch (error) { saved = null; }
  if (!saved || !saved.params || typeof saved.params !== 'object') return null;
  return saved.srcSig === customSig() ? saved.params : null;
}

function saveApplied(p) {
  var payload = {
    srcSig: customSig(),
    params: { blur: p.blur, bri: p.bri, sat: p.sat, veil: p.veil }
  };
  try { localStorage.setItem(APPLIED_STORE, JSON.stringify(payload)); return true; } catch (error) { return false; }
}

/* 内存里那张成品图，必须和当前原图同源 */
function bakedUrl() {
  if (!customSrc || !bakedCache || !bakedCache.url) return '';
  return bakedCache.srcSig === customSig() ? bakedCache.url : '';
}

/* 老版本把整张 JPEG 存在 localStorage 里：参数还能用就迁过来，图直接丢掉腾配额 */
function adoptLegacyBaked() {
  var old = null;
  try { old = JSON.parse(localStorage.getItem(LEGACY_BAKED_STORE) || 'null'); } catch (error) { old = null; }
  if (old && old.params && customSrc) {
    var have = null;
    try { have = JSON.parse(localStorage.getItem(APPLIED_STORE) || 'null'); } catch (error) { have = null; }
    if (!have) {
      /* 换过图也照样继承：参数是用户调出来的，图换了不该等于把调节抹掉 */
      try {
        localStorage.setItem(APPLIED_STORE, JSON.stringify({ srcSig: customSig(), params: {
          blur: Number(old.params.blur), bri: Number(old.params.bri),
          sat: Number(old.params.sat), veil: Number(old.params.veil)
        } }));
      } catch (error) { }
    }
  }
  try { localStorage.removeItem(LEGACY_BAKED_STORE); } catch (error) { }
}

function sameTune(a, b) {
  if (!a || !b) return false;
  return Number(a.blur) === Number(b.blur) && Number(a.bri) === Number(b.bri)
    && Number(a.sat) === Number(b.sat) && Number(a.veil) === Number(b.veil);
}

/* ---------------- 模糊：真把像素糊开 ----------------
   面板预览用的是 CSS filter: blur(Npx)，而以前烘焙走的是「逐级减半再放大」：
   步数按 N/3.5 取整，N=3 只缩一次 —— 双线性减半一次只混到 2px，放到 1920 的屏上
   根本看不出来；N=10 也才缩 3 次。所以预览里明明糊了、设成背景后「模糊根本就没有」，
   亮度却是对的（亮度是逐像素算的，不走这条路）。
   现在：画布支持 ctx.filter（WebView 52+）就直接用高斯模糊，和预览一个算法；
   老内核没有 ctx.filter，就用减半法，但步数按目标半径算（每缩一次半径翻一倍：
   要 R 就缩 ceil(log2(2R)) 次），再给足过扫，边缘不会淡出一圈。 */
var canvasFilterState = null;
function canvasFilterOK() {
  if (canvasFilterState !== null) return canvasFilterState;
  try {
    var probe = document.createElement('canvas').getContext('2d');
    probe.filter = 'blur(2px)';
    canvasFilterState = probe.filter === 'blur(2px)';
  } catch (error) {
    canvasFilterState = false;
  }
  return canvasFilterState;
}

/* 1280 的画布铺到 1920 的屏上会放大 1.5 倍：同样的 px 在主界面看着比预览轻，
   半径按 1.5 倍取，预览里糊到什么程度、主界面就是什么程度。 */
function blurRadius(blur) {
  var value = Number(blur) || 0;
  return value > 0 ? value * 1.5 : 0;
}

function drawBlurred(ctx, img, W, H, blur) {
  var radius = blurRadius(blur);
  /* 模糊会把画布边缘淡成半透明（外面没有像素可取），背景就露出一圈暗边；
     多画一圈「过扫」，画布边缘取到的仍是图内部的像素。 */
  var margin = radius > 0 ? Math.ceil(radius * 3) : 0;
  var scale = Math.max((W + margin * 2) / W, (H + margin * 2) / H);
  var dw = W * scale, dh = H * scale;
  if (radius > 0 && canvasFilterOK()) {
    ctx.save();
    ctx.filter = 'blur(' + radius.toFixed(1) + 'px)';
    ctx.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh);
    ctx.restore();
    return;
  }
  var steps = radius > 0 ? Math.min(7, Math.max(1, Math.ceil(Math.log(radius * 2) / Math.LN2))) : 0;
  var src = img, sw = img.width || W, sh = img.height || H;
  for (var i = 0; i < steps; i++) {
    var next = document.createElement('canvas');
    next.width = Math.max(2, Math.round(sw / 2));
    next.height = Math.max(2, Math.round(sh / 2));
    var nctx = next.getContext('2d');
    try { nctx.imageSmoothingEnabled = true; nctx.imageSmoothingQuality = 'high'; } catch (error) { /* 老内核没有 quality */ }
    nctx.drawImage(src, 0, 0, sw, sh, 0, 0, next.width, next.height);
    src = next; sw = next.width; sh = next.height;
  }
  ctx.drawImage(src, 0, 0, sw, sh, (W - dw) / 2, (H - dh) / 2, dw, dh);
}

function applyPixelTune(ctx, w, h, p) {
  var bri = p.bri / 100, sat = p.sat / 100;
  if (Math.abs(bri - 1) < 0.01 && Math.abs(sat - 1) < 0.01) return;
  var data;
  try { data = ctx.getImageData(0, 0, w, h); } catch (error) { return; }
  var d = data.data;
  for (var i = 0; i < d.length; i += 4) {
    var r = d[i], g = d[i + 1], b = d[i + 2];
    if (bri !== 1) { r = r * bri; g = g * bri; b = b * bri; }
    if (sat !== 1) {
      var gray = 0.299 * r + 0.587 * g + 0.114 * b;
      r = gray + (r - gray) * sat;
      g = gray + (g - gray) * sat;
      b = gray + (b - gray) * sat;
    }
    d[i] = r > 255 ? 255 : (r < 0 ? 0 : r);
    d[i + 1] = g > 255 ? 255 : (g < 0 ? 0 : g);
    d[i + 2] = b > 255 ? 255 : (b < 0 ? 0 : b);
  }
  ctx.putImageData(data, 0, 0);
}

/* 按钮只表达一件事：当前这组参数是不是已经生效了 */
function paintBakeButton() {
  var btn = document.getElementById('tune-bake');
  if (!btn) return;
  var custom = customThemeOn();
  btn.hidden = !custom;
  if (!custom) return;
  btn.disabled = false;
  var saved = sameTune(appliedTune(), customParams());
  btn.textContent = saved ? '已保存为背景' : '保存为背景';
  btn.classList.toggle('is-saved', !!saved);
}

var baking = false;
var bakeQueued = false;

/* 按给定参数把原图烘成一张静态 JPEG。
   silent：启动/重进面板时补烘，不弹提示、不占按钮；params 省略就用面板里的草稿值。
   烘焙期间又被要求烘一次（连点保存、刚上传完就点）不会丢：排队，做完立刻按最新参数再来一遍。 */
function bakeCustomBg(silent, params) {
  if (!customSrc) { if (!silent) toast('先扫码传一张背景图', true); return; }
  if (baking) { bakeQueued = true; return; }
  baking = true;
  var btn = silent ? null : document.getElementById('tune-bake');
  if (btn) { btn.disabled = true; btn.textContent = '正在生成背景…'; }
  var p = params || customParams();
  var sig = customSig();
  var img = new Image();
  img.onload = function () {
    var finish = function () {
      baking = false;
      if (btn) btn.disabled = false;
      paintBakeButton();
      if (bakeQueued) { bakeQueued = false; bakeCustomBg(true, appliedTune() || customParams()); }
    };
    try {
      var W = Math.min(1280, img.width || 1280);
      var H = Math.max(2, Math.round(W * (img.height || 720) / (img.width || 1280)));
      if (H > 760) { W = Math.round(760 * W / H); H = 760; }
      var out = document.createElement('canvas');
      out.width = W; out.height = H;
      var ctx = out.getContext('2d');
      drawBlurred(ctx, img, W, H, p.blur);
      applyPixelTune(ctx, W, H, p);
      var url = out.toDataURL('image/jpeg', 0.86);
      /* 空画布 / 内存不够时会吐出 "data:,"，这种当失败处理，别把背景换成空白 */
      if (!url || url.length < 256) throw new Error('画布没能出图，可能内存不足');
      bakedCache = {
        srcSig: sig,
        url: url,
        params: { blur: p.blur, bri: p.bri, sat: p.sat, veil: p.veil }
      };
      applyHero();
      syncTunePreview();
      finish();
      if (!silent) toast('已设为背景：主界面直接用这张图，不再实时算模糊');
    } catch (error) {
      /* 没烘出来就别留着「已保存」的标记，屏幕上还是上一张，按钮也该说真话 */
      if (!silent) clearApplied();
      finish();
      if (!silent) toast('保存失败：' + (error.message || error), true);
    }
  };
  img.onerror = function () {
    baking = false;
    if (btn) { btn.disabled = false; }
    paintBakeButton();
    if (!silent) toast('背景图读取失败，换一张试试', true);
    if (bakeQueued) { bakeQueued = false; bakeCustomBg(true, appliedTune() || customParams()); }
  };
  img.src = customSrc;
}

/* 取一次图：native 存着压缩后的 JPEG，页面每次启动只需要这一份 data URL */
/* 有「已保存的那套参数」，但内存里还没有成品图时补烘一张。
   只补已保存的 —— 面板里刚拖出来的草稿不算数，不然「保存」这个动作就没意义了。 */
function ensureBaked() {
  if (!customThemeOn() || !customSrc) { paintBakeButton(); return; }
  if (bakedUrl()) { paintBakeButton(); return; }
  var applied = appliedTune();
  if (!applied) { paintBakeButton(); return; }
  bakeCustomBg(true, applied);
}

function loadCustomBg() {
  if (customSrc || customLoading) return;
  customLoading = true;
  api('tv-bg-load').then(function (value) {
    customLoading = false;
    customSrc = typeof value === 'string' ? value : '';
    adoptLegacyBaked();
    if (customBgOn()) applyBackdropMode();
    syncTunePreview();
    ensureBaked();
  }).catch(function () { customLoading = false; });
}

/* 手机扫码换图的二维码：直接用局域网那条通道，不依赖后端 */
var bgQrCache = { url: '', html: '' };
function renderBgQr() {
  var box = document.getElementById('bg-qr');
  if (!box) return;
  var url = '';
  try { url = JSON.parse(window.AndroidHost.relayInfo()).bgUrl || ''; } catch (error) { url = ''; }
  if (!url) {
    box.className = 'bg-qr-empty';
    box.innerHTML = '电视没连上局域网<br>先用网线或 Wi-Fi 连上，再回来扫码';
    return;
  }
  if (bgQrCache.url !== url) {
    try {
      var qr = window.qrcode(0, 'M');
      qr.addData(url);
      qr.make();
      bgQrCache = { url: url, html: qr.createSvgTag({ cellSize: 3, margin: 1, scalable: true }) };
    } catch (error) {
      bgQrCache = { url: url, html: '' };
    }
  }
  if (!bgQrCache.html) {
    box.className = 'bg-qr-empty';
    box.innerHTML = '二维码生成失败，重新打开这个面板再试';
    return;
  }
  box.className = 'bg-qr';
  box.innerHTML = '<div class="code">' + bgQrCache.html + '</div>'
    + '<p class="cap"><b>手机扫码换背景</b>选一张图上传<br>换好这张图立刻生效</p>';
}

/* 面板里那个小预览窗：自定义背景时永远从【原图】起调，实时滤镜只在这一小块上跑。
   正是「原图当底、参数现算」这一条，让用户重新进面板时看到的是干净起点，而不是上次那张成品图。 */
function paintTunePreview() {
  if (!heroPreviewImg) return;
  var p = tuneParams();
  if (customThemeOn()) {
    if (!customSrc) { heroPreviewImg.removeAttribute('src'); return; }
    if (heroPreviewImg.getAttribute('src') !== customSrc) heroPreviewImg.src = customSrc;
    heroStyle(heroPreviewImg, customParams());
  } else {
    if (!heroPreviewImg.getAttribute('src') && backdropSrc) heroPreviewImg.src = backdropSrc;
    heroStyle(heroPreviewImg, p);
  }
  if (heroPreviewVeil) heroPreviewVeil.style.opacity = String(p.veil / 100);
}

function syncTunePreview() {
  paintTunePreview();
}

function renderThemeGrid() {
  if (!themeGrid) return;
  var active = currentTheme();
  var html = '';
  for (var i = 0; i < THEMES.length; i++) {
    var t = THEMES[i];
    html += '<button type="button" class="theme-swatch' + (t.key === active ? ' is-active' : '') + '"'
      + ' data-theme-key="' + t.key + '" data-focusable data-key="theme:' + t.key + '">'
      + '<span class="dot" style="background:' + t.color + '"></span>'
      + '<span class="name">' + esc(t.name) + '</span>'
      + '<span class="tick">' + (t.key === active ? '✓ 使用中' : '') + '</span>'
      + '</button>';
  }
  themeGrid.innerHTML = html;
  syncHeroTune();
}

/* ---------------- 高性能模式：背景海报参数 ----------------
   之前这几个值都写死在 CSS 里（blur 3px / saturate 1.04 / 遮罩三段透明度 /
   图片放大 108%），每换一个口味就得改一次代码发一版包。现在放到面板里，
   遥控器左右键直接调，结果存 localStorage，下次开电视还在。
   参数范围都留了余地：模糊 0–20、饱和 60–180%、亮度 60–140%、
   遮罩 0–100%、放大 100–130%（放大是为了让模糊后的边缘不露黑边）。 */
var HERO_STORE = 'veyra.tv.hero';
var HERO_FIELDS = [
  { key: 'blur', label: '模糊度', unit: 'px', min: 0, max: 20, step: 1, def: 3 },
  { key: 'sat', label: '饱和度', unit: '%', min: 60, max: 180, step: 4, def: 104 },
  { key: 'bri', label: '亮度', unit: '%', min: 60, max: 140, step: 4, def: 100 },
  { key: 'veil', label: '遮罩浓度', unit: '%', min: 0, max: 100, step: 5, def: 100 },
  { key: 'zoom', label: '画面放大', unit: '%', min: 100, max: 130, step: 2, def: 108 }
];
var heroCache = null;

function heroField(key) {
  var fields = customThemeOn() ? CUSTOM_FIELDS : HERO_FIELDS;
  for (var i = 0; i < fields.length; i++) if (fields[i].key === key) return fields[i];
  return null;
}
function heroParams() {
  if (heroCache) return heroCache;
  var out = {};
  for (var i = 0; i < HERO_FIELDS.length; i++) out[HERO_FIELDS[i].key] = HERO_FIELDS[i].def;
  var saved = null;
  try { saved = JSON.parse(localStorage.getItem(HERO_STORE) || 'null'); } catch (error) { saved = null; }
  if (saved) {
    for (var j = 0; j < HERO_FIELDS.length; j++) {
      var f = HERO_FIELDS[j];
      var v = Number(saved[f.key]);
      if (isFinite(v)) out[f.key] = Math.max(f.min, Math.min(f.max, Math.round(v)));
    }
  }
  heroCache = out;
  return out;
}
function saveHero() {
  try { localStorage.setItem(HERO_STORE, JSON.stringify(heroParams())); } catch (error) { }
}
function heroFilter(p) {
  return 'blur(' + p.blur + 'px) saturate(' + (p.sat / 100).toFixed(2)
    + ') brightness(' + (p.bri / 100).toFixed(2) + ')';
}
/* 把参数落到元素上：过滤器 + 放大（放大是为了让模糊后的边缘不露黑边） */
function heroStyle(el, p) {
  if (!el) return;
  /* blur(0px) 也会让元素进合成层：烘焙过的图直接 filter:none，一点 GPU 都不占 */
  var plain = !p.blur && p.sat === 100 && p.bri === 100;
  var filter = plain ? 'none' : heroFilter(p);
  var zoom = p.zoom;
  var off = -(zoom - 100) / 2;
  el.style.webkitFilter = filter;
  el.style.filter = filter;
  el.style.left = off + '%';
  el.style.top = off + '%';
  el.style.width = zoom + '%';
  el.style.height = zoom + '%';
}
/* 详情页的底图固定用上一版那套参数，不吃面板里的自定义值 ——
   面板只负责首页/我的/搜索这些「主页面」。 */
var DETAIL_HERO = { blur: 3, sat: 104, bri: 100, veil: 100, zoom: 108 };

function applyHero() {
  var custom = customBgOn();          /* 真的有图、且不在详情页 */
  var tuning = customThemeOn();       /* 面板现在调的是自定义那套参数 */
  var onDetail = state && state.route === 'detail';
  var p = tuning ? customParams() : heroParams();
  var bgImg = document.getElementById('tv-bg-img');
  var baked = custom ? bakedUrl() : '';
  if (custom) {
    /* 自定义图整张铺开：换图只在 data URL 变了的时候动一次 img.src */
    var src = baked || customSrc;
    if (bgImg && bgImg.getAttribute('src') !== src) bgImg.src = src;
    if (bgImg) { bgImg.classList.remove('is-dim'); bgImg.setAttribute('data-custom', '1'); }
    /* 主界面永远用已保存的那张静态图：filter 恒为 none，拖滑块时背景也不重绘。
       还没保存过就先铺原图，等烘焙完再换 —— 中间这段时间不会有实时模糊。 */
    heroStyle(bgImg, BAKED_STYLE);
  } else {
    /* 离开自定义场景（最典型的就是进详情页）时必须把那张图撤掉：
       data-backdrop 已经切回 poster 了，但 img 的 src 还是用户的图，
       CSS 会让它照样显示 —— 详情页要的是这部剧自己的封面。
       撤掉后先留深色底，等海报解密到位由 setBackdrop 换上来。 */
    /* 用标记认自己铺的图：自定义背景可能是原图，也可能是烘焙后那张 JPEG，
       比对 src 容易漏（烘焙图保存后 src 就变了），盯住标记最简单。 */
    if (bgImg && bgImg.getAttribute('data-custom')) {
      bgImg.removeAttribute('src');
      bgImg.removeAttribute('data-custom');
      bgImg.classList.add('is-dim');
    }
    heroStyle(bgImg, onDetail ? DETAIL_HERO : heroParams());
  }
  var mainVeil = document.querySelector('#tv-bg .veil');
  if (mainVeil) {
    /* 只有海报 / 自定义底图才显示遮罩，纯色主题下这块是透明的 */
    var strength = 0;
    if (custom) {
      /* 遮罩跟着「屏幕上那张图」当时的参数走：拖滑块时先别动主界面 */
      var saved = appliedTune();
      strength = (saved ? Number(saved.veil) : p.veil) / 100;
      if (!isFinite(strength)) strength = p.veil / 100;
    } else if (heroBackdropOn()) strength = (onDetail ? DETAIL_HERO.veil : heroParams().veil) / 100;
    mainVeil.style.opacity = String(strength);
  }

  /* 预览窗永远显示「你正在调的那套」，否则在详情页调参看不到变化 */
  paintTunePreview();
}
function tuneFields() { return customThemeOn() ? CUSTOM_FIELDS : HERO_FIELDS; }
function tuneParams() { return customThemeOn() ? customParams() : heroParams(); }
function tuneRowMarkup(f) {
  var p = tuneParams();
  var pct = (p[f.key] - f.min) / (f.max - f.min) * 100;
  return '<div class="tune-row" data-tune="' + f.key + '" data-focusable data-key="tune:' + f.key + '">'
    + '<span class="tune-label">' + esc(f.label) + '</span>'
    + '<span class="tune-track"><i style="width:' + pct.toFixed(1) + '%"></i></span>'
    + '<span class="tune-value">' + p[f.key] + ' ' + f.unit + '</span>'
    + '</div>';
}
function renderTuneRows() {
  if (!heroRowsEl) return;
  var html = '';
  var fields = tuneFields();
  for (var i = 0; i < fields.length; i++) html += tuneRowMarkup(fields[i]);
  heroRowsEl.innerHTML = html;
}
function paintTuneRow(key) {
  var row = heroRowsEl && heroRowsEl.querySelector('[data-tune="' + key + '"]');
  if (!row) return;
  var f = heroField(key);
  if (!f) return;
  var p = tuneParams();
  var pct = (p[key] - f.min) / (f.max - f.min) * 100;
  var fill = row.querySelector('.tune-track i');
  if (fill) fill.style.width = pct.toFixed(1) + '%';
  var val = row.querySelector('.tune-value');
  if (val) val.textContent = p[key] + ' ' + f.unit;
}
/* 主题面板里：只有选中高性能模式才展开参数区，并把弹层黑底调淡让海报透出来 */
function syncHeroTune() {
  var custom = customThemeOn();
  var hero = currentTheme() === HERO_THEME;
  var on = hero || custom;
  if (heroTune) heroTune.hidden = !on;
  if (themePanel) {
    if (on) themePanel.classList.add('is-hero-preview');
    else themePanel.classList.remove('is-hero-preview');
  }
  var title = document.getElementById('tune-title');
  if (title) title.textContent = custom ? '自定义背景' : '海报背景参数';
  var hint = document.getElementById('tune-hint');
  if (hint) hint.textContent = custom
    ? '扫码换原图，← → 调参数；预览满意后按「保存为背景」，主界面就用这张静态图'
    : '选中一行后按 ← → 调节，自动保存';
  var qr = document.getElementById('bg-qr');
  if (qr) qr.hidden = !custom;
  paintBakeButton();
  var pvTitle = document.getElementById('preview-title');
  if (pvTitle) pvTitle.textContent = custom ? '背景效果预览' : '剧名效果预览';
  if (themeSub) {
    themeSub.textContent = custom
      ? '手机扫码上传一张自己的图，只用在首页 / 搜索 / 我的，详情页仍是剧集海报'
      : (hero
        ? '现在这套会跟着封面换底图，下面的参数改了立刻生效，改完自动保存'
        : '固定底色，不跟着首页海报换图，遥控器怎么按都不卡');
  }
  if (on) {
    renderTuneRows();
    applyHero();
  }
  if (custom) { loadCustomBg(); renderBgQr(); ensureBaked(); }
  syncTunePreview();
}
/* ---------- 海报排版行：列数 + 标题字号 ----------
   复用 tune-row 的左右键手感，但值存在 WALL_STORE，改动立刻刷到 body 重排海报墙。 */
var WALL_FIELDS = [
  { key: 'cols', label: '海报列数', unit: '列', min: WALL_COLS_MIN, max: WALL_COLS_MAX, step: 1, def: WALL_COLS_DEF },
  { key: 'scale', label: '标题字号', unit: '', min: WALL_SCALE_MIN, max: WALL_SCALE_MAX, step: WALL_SCALE_STEP, def: WALL_SCALE_DEF }
];
function wallField(key) {
  for (var i = 0; i < WALL_FIELDS.length; i++) if (WALL_FIELDS[i].key === key) return WALL_FIELDS[i];
  return null;
}
function wallRowMarkup(f) {
  var w = wallSettings();
  var pct = (w[f.key] - f.min) / (f.max - f.min) * 100;
  var val = f.key === 'scale' ? Math.round(w.scale * 100) + '%' : w[f.key] + ' ' + f.unit;
  return '<div class="tune-row" data-tune="' + f.key + '" data-focusable data-key="tune:' + f.key + '">'
    + '<span class="tune-label">' + esc(f.label) + '</span>'
    + '<span class="tune-track"><i style="width:' + pct.toFixed(1) + '%"></i></span>'
    + '<span class="tune-value">' + val + '</span>'
    + '</div>';
}
function renderWallRows() {
  if (!wallRowsEl) return;
  var html = '';
  for (var i = 0; i < WALL_FIELDS.length; i++) html += wallRowMarkup(WALL_FIELDS[i]);
  wallRowsEl.innerHTML = html;
}
function paintWallRow(key) {
  var row = wallRowsEl && wallRowsEl.querySelector('[data-tune="' + key + '"]');
  var f = wallField(key);
  if (!row || !f) return;
  var w = wallSettings();
  var pct = (w[key] - f.min) / (f.max - f.min) * 100;
  var fill = row.querySelector('.tune-track i');
  if (fill) fill.style.width = pct.toFixed(1) + '%';
  var val = row.querySelector('.tune-value');
  if (val) val.textContent = key === 'scale' ? Math.round(w.scale * 100) + '%' : w[key] + ' ' + f.unit;
}
function adjustWall(key, dir) {
  var f = wallField(key);
  if (!f) return false;
  var w = wallSettings();
  var next = w[key] + dir * f.step;
  /* 字号步长 0.1，浮点累加会漂，四舍五入到 2 位（0.6~2.5 细步长） */
  next = Math.round(next * 100) / 100;
  next = Math.max(f.min, Math.min(f.max, next));
  if (next === w[key]) return true;
  w[key] = next;
  saveWallSettings();
  applyWallSettings();
  paintWallRow(key);
  /* 列数变了要重排焦点所在列表：焦点位置按新列数重新落位 */
  if (key === 'cols' && state && (state.route === 'home' || state.route === 'search' || state.route === 'fav')) {
    try { restoreFocus(); } catch (error) { }
  }
  return true;
}

function adjustTune(key, dir) {
  /* 海报排版行：值存 WALL_STORE，不碰背景参数那套 */
  if (wallField(key)) { adjustWall(key, dir); return; }
  var f = heroField(key);
  if (!f) return;
  var p = tuneParams();
  var next = p[key] + dir * f.step;
  next = Math.max(f.min, Math.min(f.max, next));
  if (next === p[key]) return;
  p[key] = next;
  if (customThemeOn()) {
    /* 自定义背景：只改预览窗和按钮。主背景是「已保存的那张静态图」，
       拖动时不重绘、不重算，老盒子才不会跟着掉帧。 */
    saveCustom();
    paintTuneRow(key);
    paintTunePreview();
    paintBakeButton();
    return;
  }
  saveHero();
  paintTuneRow(key);
  applyHero();
}
function resetHero() {
  var p = tuneParams();
  var fields = tuneFields();
  for (var i = 0; i < fields.length; i++) p[fields[i].key] = fields[i].def;
  if (customThemeOn()) {
    saveCustom();
    renderTuneRows();
    paintTunePreview();
    paintBakeButton();
    toast('参数已恢复默认，按「保存为背景」才会换上去');
    return;
  }
  saveHero();
  renderTuneRows();
  applyHero();
  toast('海报参数已恢复默认');
}
/* 点「保存为背景」：先把这套参数记成生效值，再烘图。
   烘焙失败就把生效值撤掉 —— 按钮回到「保存为背景」，屏幕上仍是原图，不会出现
   「显示已保存、背景却没变」这种自相矛盾的状态。 */
function saveCustomBg() {
  if (!customSrc) { toast('先扫码传一张背景图', true); return; }
  var p = customParams();
  var stored = saveApplied(p);
  bakeCustomBg(false, p);
  if (!stored) toast('这台电视存不下设置，重启后要再点一次保存', true);
}

function clearApplied() {
  try { localStorage.removeItem(APPLIED_STORE); } catch (error) { }
}

function focusTuneRow() {
  var focused = document.querySelector('.is-focused');
  return focused && focused.getAttribute ? focused.getAttribute('data-tune') : null;
}

function openTheme() {
  /* 老内核入口已在 boot 里隐藏，这里再挡一道：面板里除了主题还有
     海报排版，主题切不动时整块不开，免得用户对着假切换的色卡按。 */
  if (legacyKernel()) return;
  if (!themePanel) return;
  renderThemeGrid();
  renderWallRows();
  themePanel.hidden = false;
  state.focusKey = 'theme:' + currentTheme();
  restoreFocus();
}
function closeTheme() {
  if (!themePanel) return;
  themePanel.hidden = true;
  themePanel.classList.remove('is-hero-preview');
  /* 老内核主题按钮已隐藏，焦点改落解码方式，别让 restoreFocus 兜底到面板背后的海报卡 */
  state.focusKey = legacyKernel() ? 'acct:decode' : 'acct:theme';
  restoreFocus();
  /* 没点保存就退出：把参数还原成「屏幕上那张图」那一套，
     免得下次进面板看到一组根本没生效的数字。 */
  if (customThemeOn()) revertUnsavedTune();
}

function revertUnsavedTune() {
  var saved = appliedTune();
  /* 从来没保存过：没有「该还原成什么」这回事，动它只会把用户刚调好的值抹掉 */
  if (!saved) return;
  var p = customParams();
  var fields = CUSTOM_FIELDS;
  var target = {};
  for (var i = 0; i < fields.length; i++) {
    var key = fields[i].key;
    target[key] = isFinite(Number(saved[key])) ? Number(saved[key]) : fields[i].def;
  }
  var dirty = false;
  for (var j = 0; j < fields.length; j++) {
    if (Number(p[fields[j].key]) !== Number(target[fields[j].key])) { dirty = true; break; }
  }
  if (!dirty) return;
  for (var m = 0; m < fields.length; m++) p[fields[m].key] = target[fields[m].key];
  saveCustom();
  renderTuneRows();
  paintTunePreview();
  paintBakeButton();
  toast('未保存的调节已还原，按「保存为背景」才会换上去');
}

/* ---------------- 封面：走原生桥，避免直接命中防盗链 ----------------
   普通模式（默认）下封面按显示尺寸向原生要小图：网格 300、详情海报 640、
   背景 960。电视盒子堆上限只有 48MB，一屏一百张原图光位图就 90MB，
   系统只能不停丢图重解 —— 这就是「封面一多、按得快就卡」的根。
   高性能模式（设置里手动开）要原图，行为跟以前完全一样。 */
var coverCache = new Map();
var coverQueue = [], coverRunning = 0;
function coverMax() { return perfOn ? 6 : 4; }
function pumpCovers() {
  while (coverRunning < coverMax() && coverQueue.length) {
    (function (job) {
      coverRunning++;
      var args = job.w ? { url: job.url, w: job.w } : { url: job.url };
      api('cover', args).then(function (src) {
        /* 空结果不留缓存：网络抖一下就把这张海报永久钉死成空白 */
        if (!src) coverCache.delete(job.key);
        job.resolve(src || '');
      }).catch(function () {
        coverCache.delete(job.key);
        job.resolve('');
      }).then(function () {
        coverRunning--;
        pumpCovers();
      });
    })(coverQueue.shift());
  }
}
function cover(url, width) {
  if (!url) return Promise.resolve('');
  var w = perfOn ? 0 : (Number(width) || 0);
  var key = w ? (w + '|' + url) : url;
  if (coverCache.has(key)) return coverCache.get(key);
  var job = new Promise(function (resolve) {
    coverQueue.push({ url: url, w: w, key: key, resolve: resolve });
    pumpCovers();
  });
  coverCache.set(key, job);
  if (coverCache.size > (perfOn ? 160 : 260)) coverCache.delete(coverCache.keys().next().value);
  return job;
}
/* 屏幕上真正需要的海报，是和「当前可视区」有交集的那二十来张。
   离开一段距离的就把 img.src 撤掉，把位图还给系统 —— 一百张海报的位图
   是这台盒子最大的开销，留着它们，系统只会不停丢弃再重解，越滚越卡。
   IntersectionObserver 是 Chrome 51 就有的，这台机器的 62 跑得动。 */
var coverObserver = null;
var COVER_AHEAD = '700px 0px';

function coverObserverInit() {
  if (coverObserver || !window.IntersectionObserver) return;
  coverObserver = new IntersectionObserver(function (entries) {
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      var img = entry.target;
      if (entry.isIntersecting) {
        if (!img.getAttribute('src')) fillCover(img);
      } else if (!perfOn) {
        img.removeAttribute('src');
      }
    }
  }, { rootMargin: COVER_AHEAD });
}

/* 离可视区多远的先不填：700px 大约一屏半，滚过去之前早就填好了 */
function nearScreen(node) {
  if (!node.getBoundingClientRect) return true;
  var box = node.getBoundingClientRect();
  return box.bottom > -700 && box.top < window.innerHeight + 700;
}

function fillCover(node) {
  var url = node.getAttribute('data-cover');
  if (!url) return Promise.resolve('');
  var wantW = Number(node.getAttribute('data-cover-w')) || 300;
  return cover(url, wantW).then(function (src) {
    if (!src || !node.parentNode) return '';
    node.src = src;
    /* 焦点已经停在这张卡上时，背景也跟着换成它（相关作品 / 制作方作品除外） */
    var card = node.closest ? node.closest('.card.is-focused') : null;
    if (card && !card.closest('.detail-related, .producer-grid')) setBackdrop(src, url);
    else if (!card && state.route === 'detail' && node.closest('.detail-art')) setBackdrop(src, url);
    return src;
  }).catch(function () { return ''; });
}

/* 一页上百张封面时，一次性全填 src 会让主线程连着解码上百张图，遥控器立刻卡住。
   每帧只放几张，首屏那几张先就位，剩下的排到后面几帧，看着还是一样的。 */
function fillBatches(nodes, size) {
  var index = 0, total = nodes.length, inflight = 0;
  function step() {
    var end = Math.min(total, index + size);
    for (; index < end; index++) {
      inflight++;
      fillCover(nodes[index]).then(function () {
        inflight--;
        /* 等这一批真的填完再接背景：图还没落位就去取，背景永远是上一张 */
        if (index >= total && inflight === 0) syncBackdropFromFocus();
      });
    }
    if (index < total) {
      if (window.requestAnimationFrame) window.requestAnimationFrame(step);
      else setTimeout(step, 16);
    }
  }
  step();
}

function paintCovers(root) {
  var nodes = root.querySelectorAll('img[data-cover]');
  if (!nodes.length) return;
  var batchSize = perfOn ? 12 : 4;
  /* 高性能模式（以及老到没有 IntersectionObserver 的内核）走老路：整页都填满 */
  if (perfOn || !window.IntersectionObserver) {
    if (coverObserver) coverObserver.disconnect();
    fillBatches(nodes, batchSize);
    return;
  }
  coverObserverInit();
  /* 每次重画都重置观测：上一页的卡片已经不在文档里了，留着只是白占内存。
     重挂的时候要挂「整个文档」，不只是这次传进来的 root ——
     从下一部剧返回时，恢复是连着的两次调用（先整页、再叠在上面的制作方/系列组），
     第二次只 observe 自己那批，第一次那批就再也没人补图，屏幕上一片空白。 */
  if (coverObserver) coverObserver.disconnect();
  var every = document.querySelectorAll('img[data-cover]');
  for (var j = 0; j < every.length; j++) if (coverObserver) coverObserver.observe(every[j]);
  var hot = [];
  for (var i = 0; i < nodes.length; i++) {
    var node = nodes[i];
    /* 这一批同步填；观测已经在上面对整个文档统一做过了 */
    if (nearScreen(node)) hot.push(node);
  }
  /* 首屏必须这一帧就填，不能等 observer 的下一帧回调，否则进页面先是一片空黑 */
  fillBatches(hot, batchSize);
}

/* ---------------- 背景 ----------------
   两种模式，由 body[data-backdrop] 切换：
     theme  —— 纯色主题底，没有图片、没有模糊；
     poster —— 当前这部剧的封面放大 + 低模糊。
   详情页一直用 poster；"高性能模式"主题下首页/搜索/我的也跟着焦点换图。
   换图做了防抖：方向键连按时只加载最后一张，不会每按一下都触发一次
   全屏重绘 —— 老盒子上那个延迟感就是这么来的。 */
var HERO_THEME = 'cinema';
var backdropSrc = '', backdropKey = '';
var backdropTimer = 0;

function heroBackdropOn() {
  return (state && state.route === 'detail') || currentTheme() === HERO_THEME;
}
function setBackdrop(src, raw) {
  /* 自定义底图下，焦点换卡不再改背景 —— 用户选的那张图才是背景 */
  if (customBgOn()) return;
  var key = raw || src;
  if (!src || key === backdropKey) return;
  clearTimeout(backdropTimer);
  backdropTimer = setTimeout(function () {
    var apply = function (finalSrc) {
      backdropKey = key;
      backdropSrc = finalSrc;
      var img = document.getElementById('tv-bg-img');
      if (img) { img.classList.remove('is-dim'); img.removeAttribute('data-custom'); img.src = finalSrc; }
      /* 参数面板里的预览窗跟着同一张图走，调参时看到的就是屏幕上那张 */
      if (heroPreviewImg) heroPreviewImg.src = finalSrc;
    };
    /* 背景不再单独下一张图：用的就是海报那张（普通模式 300/640，高性能模式原图）。
       整屏铺 1920 之后再糊 3px、再压两层遮罩，300 宽和 1920 宽在屏幕上看不出差别，
       但省掉一次下载和一次全屏位图解码 —— 换焦点最贵的就是这两步。 */
    apply(src);
  }, perfOn ? 150 : 220);
}
function applyBackdropMode() {
  if (!document.body) return;
  if (customBgOn()) document.body.setAttribute('data-backdrop', 'custom');
  else if (heroBackdropOn()) document.body.setAttribute('data-backdrop', 'poster');
  else document.body.removeAttribute('data-backdrop');
  applyHero();
}
function syncBackdrop(el) {
  if (!heroBackdropOn() || !el) return;
  /* 详情页里的相关作品 / 制作方作品不换背景：背景是「当前这部剧」的身份，
     在下面几排横着走一圈，整页底色跟着变，看着像进了另一部剧。
     详情自己的海报由 syncBackdropFromFocus 固定。 */
  if (el.closest && el.closest('.detail-related, .producer-grid')) return;
  var img = el.classList && el.classList.contains('card') ? el.querySelector('.art img') : null;
  if (img && img.src) setBackdrop(img.src, img.getAttribute('data-cover'));
}
function syncBackdropFromFocus() {
  if (!heroBackdropOn() || !view) return;
  var art = view.querySelector('.detail-art img');
  if (art && art.src) { setBackdrop(art.src, art.getAttribute('data-cover')); return; }
  var focused = document.querySelector('.card.is-focused');
  if (focused) syncBackdrop(focused);
}

/* ---------------- 焦点 ---------------- */
function inRail(el) { return !!(el && el.closest && el.closest('#rail')); }

/* 侧栏平时在屏幕外，只有 rail-open 时才参与焦点导航 */
function railOpen() { return document.body.classList.contains('rail-open'); }
function openRail() {
  if (railOpen()) return;
  document.body.classList.add('rail-open');
}
function closeRail() {
  if (!railOpen()) return;
  document.body.classList.remove('rail-open');
}

/* 有浮层盖着时，焦点只在浮层里转，别跑到背后的卡片上 */
function activeOverlay() {
  /* 变量还指着节点、节点却已经不在文档里（浮层被别人顺手摘掉），
     这时候把整个文档的焦点范围收窄到这个空壳上，focusables() 会一个都取不到，
     遥控器就彻底没反应了。所以先确认它还挂在文档上。 */
  var alive = function (el) {
    if (!el) return null;
    if (document.body && document.body.contains(el)) return el;
    return null;
  };
  /* 顺手把指着空壳的变量清掉：不清的话别的分支（点遮罩关闭、返回键）还会拿它做判断 */
  if (epMenu && !alive(epMenu)) epMenu = null;
  if (reserveDlPanel && !alive(reserveDlPanel)) reserveDlPanel = null;
  if (producerPanel && !alive(producerPanel)) producerPanel = null;
  if (relatedGroup && !alive(relatedGroup)) relatedGroup = null;
  /* 动态码浮窗优先级最高：它开着的时候背后就是整页海报，
     不锁住的话上下左右会直接选到浮窗后面的剧集封面上。 */
  /* 预约上线气泡：焦点必须锁在气泡的「立即播放 / 知道了」上，不能穿透到背后页面 */
  var notice = activeReserveNotice();
  if (notice) return notice;
  if (alive(reserveDlPanel)) return reserveDlPanel;
  if (alive(epMenu)) return epMenu;
  /* 系列组层叠在制作方面板上面，得先认它：漏了这一层，方向键会穿透到
     背后的详情页（上下滚的是整页，而不是这一层里的卡片）。 */
  if (alive(relatedGroup)) return relatedGroup;
  if (alive(producerPanel)) return producerPanel;
  if (alive(castPanel)) return castPanel;
  if (otpPanel && !otpPanel.hidden && alive(otpPanel)) return otpPanel;
  if (sourcePanel && !sourcePanel.hidden && alive(sourcePanel)) return sourcePanel;
  if (proxyPanel && !proxyPanel.hidden && alive(proxyPanel)) return proxyPanel;
  if (themePanel && !themePanel.hidden && alive(themePanel)) return themePanel;
  if (updateLayer && !updateLayer.hidden && alive(updateLayer)) return updateLayer;
  if (loginLayer && !loginLayer.hidden && alive(loginLayer)) return loginLayer;
  if (accountPanel && !accountPanel.hidden && alive(accountPanel)) return accountPanel;
  return null;
}

function focusables() {
  var overlay = activeOverlay();
  var scope = overlay || document;
  var nodes = scope.querySelectorAll('[data-focusable]');
  var out = [];
  for (var i = 0; i < nodes.length; i++) {
    var el = nodes[i];
    if (el.hidden || el.disabled) continue;
    /* 收起的侧栏还占着布局尺寸，但视觉上在屏幕外：不排除的话
       内容区按左会「选中」一个看不见的图标 */
    if (!railOpen() && inRail(el)) continue;
    /* 从详情页点进另一部剧时，上一页的制作方/系列组只是藏起来（visibility），
       位置还在屏幕上：不排除的话方向键会「选中」一张看不见的卡。 */
    if (el.closest && el.closest('[data-parked]')) continue;
    var box = el.getBoundingClientRect();
    if (box.width < 2 || box.height < 2) continue;
    /* 把这一轮量到的位置留在节点上：pickNearest / exitToTopbar 直接拿来比，
       不再对同一个元素反复 getBoundingClientRect（那是强制同步布局，卡片一多就卡） */
    el.__box = box;
    out.push(el);
  }
  return out;
}

/* 内容区的「可见上沿」：顶栏常驻后，屏幕上边这一条（顶栏本身 + 它下面那条渐隐带）
   是被压住 / 会淡掉的区域。返回它一共占多少像素，详情页没有顶栏就返回 0。 */
function contentTopInset() {
  if (!topbar || !topbar.firstChild) return 0;
  if (document.body.classList.contains('route-detail')) return 0;
  var box = topbar.getBoundingClientRect();
  var unit = parseFloat(getComputedStyle(document.documentElement).fontSize) || 10;
  /* 顶栏下沿再让出渐隐带（3.1rem）的宽度：焦点元素滚到它下面就被压住了 */
  return box.bottom + unit * 3;
}

/* 海报墙一行有多高。墙内所有翻行动作都按它算，不按卡片的像素位置算。 */
function wallRowHeight(el) {
  var grid = el && el.closest ? el.closest('.grid') : null;
  if (!grid) return 0;
  var cards = grid.querySelectorAll('.card');
  if (cards.length <= gridCols()) return 0;
  /* 同一次按键里 focusScrollTop / exitToTopbar 会各问一次，卡片多时
     offsetTop 也是强制布局。按「卡片数量」记一份，数量没变就直接给。 */
  if (grid.__rowH !== undefined && grid.__rowN === cards.length) return grid.__rowH;
  var h = cards[gridCols()].offsetTop - cards[0].offsetTop;
  h = h > 40 ? h : 0;
  grid.__rowN = cards.length;
  grid.__rowH = h;
  return h;
}

/* 焦点该滚到哪：算一次，返回目标 scrollTop；不用动就返回 null。
   顶栏是常驻的，压在内容上面：可见上沿不是屏幕顶，而是顶栏下沿再让出渐隐带；
   顶栏里的胶囊 / 三颗按钮本来就固定在那儿，拿它们比上边界会一直判成「被压住」，
   所以只判下边界。

   海报墙里上下换行按「槽位」算，不按像素差值补：
   屏幕上就两个槽位（第一排、第二排），一行 = 一个槽位。
   ↓ 之后焦点落在第二槽，↑ 之后焦点落在第一槽 —— 滚出来的量永远是整数行。
   按差值补的两种错法都试过了：
   * 往下取整 —— 两排差十几像素装不下，一取整整排直接跳到第一排，框看着没动；
   * 往下一律补差值 —— 每翻一行少滚这几像素，滚到第三、四排时累积的偏差
     会让框先跟着上一排升上去、再掉下来。
   按槽位算没有这两种毛病：差的那几像素不会累积，因为每一下都是重新对槽。 */
function focusScrollTop(el, dir, prev) {
  if (!el || !el.getBoundingClientRect) return null;
  /* 浮层里（选集下拉、制作方、季列表）的元素是 fixed 定位：滚 #stage 既不能让它们
     动一下，又会把背后的详情页整页甩走 —— 「点开选集分组，页面自己跑到相关作品」
     就是这么来的。浮层内部要不要滚，由 scrollInOverlay 单独处理。 */
  var overlay = activeOverlay();
  if (overlay && overlay.contains(el)) return null;
  /* 不在文档里 / 还没参与布局：量出来的是 0 或者上一次的位置，
     拿它算「滚到可见」就是一路滚到页底。详情页里正好落在相关作品那一段。 */
  if (!document.body || !document.body.contains(el)) return null;
  if (el.offsetParent === null && el.getClientRects && !el.getClientRects().length) return null;
  var stageBox = stage.getBoundingClientRect();
  var cur = stage.scrollTop;
  var safeBottom = stageBox.bottom - 2;
  var box = el.getBoundingClientRect();
  /* 刚被 innerHTML 重画出来的节点，在老内核上这一帧还量到 0×0。拿 0 去算
     「滚到可见」，算出来的目标会一路贴到页底 —— 详情页里就是「点个选集分组，
     页面直接跳到相关作品」。这一帧先不动，下一帧焦点会自己落位。 */
  if (box.width < 2 && box.height < 2) return null;
  if (inTopbar(el)) return box.bottom > safeBottom ? cur + (box.bottom - safeBottom) : null;
  var safeTop = stageBox.top + (contentTopInset() || 8);

  var grid = el.closest ? el.closest('.grid') : null;
  var rowH = wallRowHeight(el);
  var sameWall = !!(grid && rowH && prev && prev.closest && prev.closest('.grid') === grid);
  if (sameWall && (dir === 'up' || dir === 'down')) {
    /* 用「本区第一排的自然坐标」当零点（第一排现在的位置去掉已滚过的量），
       不看 contentTopInset。那个值量的是顶栏 + 渐隐带，跟 #stage 的 padding-top
       差着二十来像素；拿它当零点，每翻一行都会多滚或少滚这二十来像素，
       攒两行就是「框先跟着上一排升上去、再掉回来」。 */
    var cards0 = grid.querySelectorAll('.card');
    var natural = box.top - cards0[0].getBoundingClientRect().top;
    var rowIdx = natural / rowH;
    if (Math.abs(rowIdx - Math.round(rowIdx)) <= 0.2) {
      var slot = (dir === 'down') ? 1 : 0;
      var target = Math.round(natural) - slot * rowH;
      /* 两排装不下的机器（不是 16:9、或底部压着系统条）：对槽之后第二排会被切掉
         一截，就把切掉的那点补回来。这个补量是设备固定的，不会一轮轮累积。 */
      var bottomThen = box.bottom - (target - cur);
      if (bottomThen > safeBottom) target += (bottomThen - safeBottom);
      var maxTop = stage.scrollHeight - stage.clientHeight;
      if (target < 0) target = 0;
      if (maxTop > 0 && target > maxTop) target = maxTop;
      return (Math.abs(target - cur) > 1) ? target : null;
    }
  }

  var delta = 0;
  if (box.top < safeTop) delta = box.top - safeTop;                    /* 负数：内容下移 */
  else if (box.bottom > safeBottom) delta = box.bottom - safeBottom;   /* 正数：内容上移 */
  /* 一次最多滚一屏。超出这个量说明盒子坐标是坏的（重排中间态），
     宁可这一次不动，也不能把整页甩到最下面去。 */
  var cap = Math.max(240, stageBox.height);
  if (delta > cap || delta < -cap) return null;
  return delta ? cur + delta : null;
}

/* 屏幕上显示的第一排再往上：出海报墙，回顶上那一行（分类胶囊 / 右侧三颗按钮）。
   按「显示出来的位置」判，不按它是墙里的第几排 —— 往下翻了十页，只要这一排正
   显在屏幕上第一排，按上就是回顶栏，不用再一路翻回最开头。
   只作用于主海报墙（第一个 .grid）：后面的分区块还是要能上下互达。 */
function exitToTopbar(current) {
  var card = current && current.closest ? current.closest('.card') : null;
  if (!card) return null;
  var grid = card.closest('.grid');
  if (!grid) return null;
  if (!topbar) return null;
  /* 搜索页上方是九宫格/候选/扫码三卡，不是顶栏：第一排结果往上按要回候选，
     不能窜到右上角的搜索按钮（实拍反馈）。 */
  if (state.route === 'search') return null;
  /* 详情页的顶栏是收起来的：相关作品那一墙按上不该去撞一个看不见的胶囊 */
  if (document.body.classList.contains('route-detail')) return null;
  /* 只对页面上第一面墙生效：后面的分区块还是要能上下互达。
     注意不能拿 view.querySelector('.grid') 硬比 —— 我的页「收藏」「下载」
     只有一个网格，但结构各自包了一层，比错了就永远出不去。 */
  var grids = view ? view.querySelectorAll('.grid') : [];
  var firstGrid = null;
  for (var i = 0; i < grids.length; i++) {
    if (grids[i].querySelector('.card')) { firstGrid = grids[i]; break; }
  }
  /* 首页 / 我的只有一个海报区：再退一步也认。别的路由（详情相关作品、搜索结果
     后面的分区块）不放开，否则按上会从页面中段直接窜到顶栏。 */
  if (firstGrid !== grid && state.route !== 'home' && state.route !== 'library') return null;

  var cards = grid.querySelectorAll('.card');
  if (!cards.length) return null;

  var chips = topbar.querySelectorAll('.chip');
  var tools = topbar.querySelectorAll('.tool');
  var cardBox = card.__box || card.getBoundingClientRect();
  if (cardBox.width < 2) cardBox = card.getBoundingClientRect();
  var idx = Array.prototype.indexOf.call(cards, card);
  if (idx < 0) return null;

  /* 先把这一排的列号数出来（只看邻近的两排，不扫整面墙的 offsetTop） */
  var col = 0;
  var rowCount = 0;
  var lo = Math.max(0, idx - gridCols() + 1);
  var hi = Math.min(cards.length - 1, idx + gridCols() - 1);
  for (var f = lo; f <= hi; f++) {
    if (Math.abs(cards[f].offsetTop - card.offsetTop) > 4) continue;
    rowCount++;
    var jb = cards[f].__box || cards[f].getBoundingClientRect();
    if (jb.left < cardBox.left - 4) col++;
  }

  /* 上面那一排还在屏幕上露着（下沿在顶栏下沿之下）：先回上一排，跟以前一样逐行。
     整排都滚出屏幕了，才轮到判断「这一下是不是该回顶栏」。 */
  var visTop = stage.getBoundingClientRect().top + (contentTopInset() || 0);
  var aboveAny = 0;
  var aboveVisible = 0;
  for (var p = Math.max(0, idx - gridCols()); p < idx; p++) {
    var pb = cards[p].__box || cards[p].getBoundingClientRect();
    if (pb.width < 2) continue;
    if (pb.bottom > cardBox.top + 6) continue;
    aboveAny++;
    if (pb.bottom > visTop + 4) aboveVisible++;
  }
  if (aboveVisible > 0) return null;

  /* 这一排算「屏幕上第一排」，但它上面还有内容（说明是往下翻过页了）：
     左两列回分类，右两列回搜索 / 我的 / 设置，中间四列照常往上翻一页。
     以前不分列、整排都跳顶栏，结果往下翻几页就再也翻不回前面几页。 */
  if (aboveAny > 0 && !(col <= 1 || col >= gridCols() - 2)) return null;

  /* 这一排是满的：按列分派，前半列回最左的胶囊，
     最后两列回右边那组图标 —— 这是电视遥控器上最不会按错的分区。
     中间几列仍然就近落到顶栏，保证第一排随便哪一列按上都有反应。
     前半列数随总列数走（8 列=前四列，4 列=前两列），改列数后分区不错位。 */
  var fullRow = cards.length > gridCols();
  if (fullRow && rowCount >= gridCols()) {
    if (col < Math.ceil(gridCols() / 2) && chips.length) {
      return chips[Math.min(col, chips.length - 1)];
    } else if (col >= gridCols() - 2) {
      if (!tools.length) return null;
      /* 倒数第二列 → 最左边那颗图标（搜索），最后一列 → 最右边那颗（设置）；
         中间那颗（我的）进了顶栏之后按左右就能到 */
      return col >= gridCols() - 1 ? tools[tools.length - 1] : tools[0];
    }
  }
  /* 一排不满（收藏 / 下载常常就几张）或落在中间几列：整行顶栏就近选，绝不空按 */
  var pool = [];
  for (var a = 0; a < chips.length; a++) pool.push(chips[a]);
  for (var b = 0; b < tools.length; b++) pool.push(tools[b]);
  if (!pool.length) return null;
  var cx = (cardBox.left + cardBox.right) / 2;
  var best = null, bestD = Infinity;
  for (var m = 0; m < pool.length; m++) {
    var tb = pool[m].__box || pool[m].getBoundingClientRect();
    if (tb.width < 2) continue;
    var d = Math.abs((tb.left + tb.right) / 2 - cx);
    if (d < bestD) { bestD = d; best = pool[m]; }
  }
  if (best) return best;
  return chips.length ? chips[0] : null;
}

/* 浮层内部滚动：面板比屏幕高的时候（十几组分集、几十部制作方作品），
   焦点走到下面那几行，得把面板自己滚起来。滚 #stage 没用 —— 那只会把
   背后的页面拖走，面板和焦点都不动。 */
function scrollInOverlay(el) {
  var overlay = activeOverlay();
  if (!overlay || !overlay.contains(el)) return;
  var box = overlay.querySelector('.ep-pop, .producer-panel, .cast-panel');
  if (!box) return;
  /* 作品弹窗往下翻后，头像/名字/简介被滚出面板顶。焦点回到第一排作品时，
     这张卡虽已「可见」（落在面板中部），常规的最小滚动不会把它向上推，于是
     头部一直露不出来 —— 从 A 点滚到 B 点就回不到 A 点了。
     这里认出「焦点在作品区第一排」就主动滚回顶部，让头部信息重新出现。 */
  if (box.classList.contains('cast-panel') && el.classList.contains('cast-work')) {
    var worksWrap = box.querySelector('.cast-works');
    var firstWork = worksWrap && worksWrap.querySelector('.cast-work');
    if (firstWork && Math.abs(el.offsetTop - firstWork.offsetTop) <= 2) {
      box.scrollTop = 0;
      return;
    }
  }
  var eb = el.getBoundingClientRect();
  var bb = box.getBoundingClientRect();
  var pad = 12;
  if (eb.top < bb.top + pad) box.scrollTop -= (bb.top + pad - eb.top);
  else if (eb.bottom > bb.bottom - pad) box.scrollTop += (eb.bottom - (bb.bottom - pad));
}

function focusElement(el, remember, dir) {
  if (!el) return;
  /* 已经脱离文档的节点（重画时被换掉的旧按钮）身上加 .is-focused，
     屏幕上什么都不会出现，而 document.querySelector('.is-focused') 又找不到它，
     下一按方向键就判成「没有焦点」。这种焦点一开始就别落。 */
  if (!document.body || !document.body.contains(el)) return;
  var current = document.querySelector('.is-focused');
  if (current && current !== el) current.classList.remove('is-focused');
  el.classList.add('is-focused');
  updateMarquee(current, el);
  alignGridScroll(el);
  scrollInOverlay(el);
  var scrollTo = focusScrollTop(el, dir, current);
  /* 只写这一次 scrollTop，不调 el.focus()。
     el.focus() 会带上内核自己的「把元素滚进视野」，老内核还不认 preventScroll；
     它那一次滚动跟这里写死的值错开一帧落地，屏幕上就是「框先跟着上一排升上去、
     再掉回来」。按键是原生转进来的（window.veyraTvKey），焦点环是纯 CSS 画的，
     整条链路都不需要 DOM 焦点。 */
  if (scrollTo !== null) stage.scrollTop = scrollTo;
  if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
    try { el.focus({ preventScroll: true }); } catch (error) { try { el.focus(); } catch (e2) { } }
  }
  if (remember !== false && el.dataset) {
    state.focusKey = el.dataset.key || '';
    if (inRail(el)) state.lastRailKey = state.focusKey;
    /* 头像只是「菜单入口」，不算内容位置：记成 lastContentKey 的话，
       关掉侧栏会回到头像上，还得再按一下才能回到刚才那张卡。 */
    else if (state.focusKey) state.lastContentKey = state.focusKey;
  }
  if (!inRail(el)) revealSectionHead(el);
  syncBackdrop(el);
}

/* 剧名跑马灯。
   电视端 WebView 内核老（Android TV 普遍 Chrome 60 上下），两个新特性都不认：
   1) flex 的 gap —— 所以两份文本会贴在一起，看起来就是 abcdefgabcdefg；
   2) @keyframes 里用 var() —— to 的位移值直接失效，动画到头就跳回起点，也就是闪。
   所以这里不用 CSS 动画：文本 + 一个真实宽度的空档 span + 文本，位移由 rAF 逐帧
   累加并对总长度取模，老内核一样跑，且永远不会「跳回起点」。 */
var MARQUEE_CHARS = 3.5;     /* 字，尾部与下一轮第一个字之间隔三四个字符 */
var MARQUEE_SPEED = 34;      /* px/秒，街边 LED 广告牌那种不紧不慢的节奏 */

var mqState = null;          /* {name, track, total, pos} */
var mqRaf = 0;
var mqLast = 0;

function mqStop() {
  if (mqRaf) { cancelAnimationFrame(mqRaf); mqRaf = 0; }
  mqState = null;
  mqLast = 0;
}

function mqTick(ts) {
  if (!mqState) { mqRaf = 0; return; }
  /* 卡片被页面重建掉了还继续跑就是白烧 CPU，直接收摊 */
  if (!document.body.contains(mqState.track)) { mqStop(); return; }
  var dt = mqLast ? Math.min(64, ts - mqLast) : 16;
  mqLast = ts;
  mqState.pos += MARQUEE_SPEED * dt / 1000;
  /* 取模而不是归零：超过一轮就从 total 里减掉，位移永远连续，接缝处看不到跳 */
  while (mqState.pos >= mqState.total) mqState.pos -= mqState.total;
  mqState.track.style.transform = 'translateX(' + (-Math.round(mqState.pos * 10) / 10) + 'px)';
  mqRaf = requestAnimationFrame(mqTick);
}

function mqStart(name, track, total) {
  mqStop();
  mqState = { name: name, track: track, total: total, pos: 0 };
  track.style.transform = 'translateX(0)';
  mqRaf = requestAnimationFrame(mqTick);
}

function resetMarquee(card) {
  var name = card && card.querySelector ? card.querySelector('.name') : null;
  if (!name) return;
  if (!name.classList.contains('is-scrolling') && !name.querySelector('.mq-track')) return;
  if (mqState && mqState.name === name) mqStop();
  var text = name.getAttribute('data-mq-text');
  if (text != null) name.textContent = text;
  name.classList.remove('is-scrolling');
  name.removeAttribute('data-mq-text');
}

var mqDelay = 0;
/* 遥按连按时不要每张卡都去量一次文本宽度（getComputedStyle + offsetWidth 都是强制布局）。
   停稳 180ms 再决定这张卡的剧名要不要滚。 */
function updateMarquee(prev, next) {
  if (prev !== next) resetMarquee(prev);
  if (mqDelay) { clearTimeout(mqDelay); mqDelay = 0; }
  mqDelay = setTimeout(function () { mqDelay = 0; startMarquee(next); }, 180);
}

function startMarquee(next) {
  if (!next || !document.body.contains(next)) return;
  var name = next.querySelector ? next.querySelector('.name') : null;
  if (!name) return;
  /* 已经在滚就直接复用，重建会把位移归零，看起来就是闪一下从头开始 */
  if (name.getAttribute('data-mq-text') != null) return;
  resetMarquee(next);
  /* 还没套 track 时才量得到真实溢出：overflow:hidden + ellipsis 下 scrollWidth 仍是全宽 */
  if (name.scrollWidth - name.clientWidth < 4) return;
  var text = name.textContent;
  if (!text) return;
  var fontSize = parseFloat(window.getComputedStyle(name).fontSize) || 30;
  var gap = Math.round(fontSize * MARQUEE_CHARS);
  var track = document.createElement('span');
  track.className = 'mq-track';
  var copy = document.createElement('span');
  copy.className = 'mq-seg';
  copy.textContent = text;
  var blank = document.createElement('span');
  blank.className = 'mq-blank';
  blank.style.width = gap + 'px';     /* 真实占位，不依赖 flex gap */
  var tail = document.createElement('span');
  tail.className = 'mq-seg';
  tail.textContent = text;
  tail.setAttribute('aria-hidden', 'true');
  track.appendChild(copy);
  track.appendChild(blank);
  track.appendChild(tail);
  name.setAttribute('data-mq-text', text);
  name.textContent = '';
  name.appendChild(track);
  /* offsetWidth 同步强制布局；量到 0 说明卡片还没上屏，这一轮放弃，等下次聚焦再量 */
  var width = copy.offsetWidth || 0;
  if (width < 4) { resetMarquee(next); return; }
  name.classList.add('is-scrolling');
  mqStart(name, track, width + gap);
}

function restoreFocus() {
  var all = focusables();
  if (!all.length) return;
  var target = null;
  if (state.focusKey) {
    for (var i = 0; i < all.length; i++) {
      if (all[i].dataset.key === state.focusKey) { target = all[i]; break; }
    }
  }
  /* 记录丢了（例如刚重画的集数块）时的兜底：详情页先回播放按钮，
     不能落到 .card —— 详情页的 .card 全是「相关作品」，一落上去整页就滚到底。 */
  if (!target && state.route === 'detail') {
    target = view.querySelector('.detail-actions [data-focusable]:not([disabled])')
      || view.querySelector('[data-ep-menu]')
      || view.querySelector('.detail-eps [data-focusable]');
  }
  /* 侧栏收起后没有「首页图标」可以停：没有记录就落在第一张海报上，
     别落在分类条 —— 分类条在标题下面，选中它会把页面往下带一截 */
  if (!target) target = view.querySelector('.card') || all[0];
  focusElement(target, false);
}

/* 侧栏和内容区是两套焦点：内容区里按左右只在内容里走，只在最左一列
   继续按左才进侧栏；侧栏里按右回到刚才那张卡。原来的做法是纯按距离算，
   第一排的卡上面没东西时，最近的目标反而是左上角那排图标 —— 于是
   「往上按一下」直接跳到侧栏，标题头永远看不到。 */
function railKeyForRoute() {
  if (state.route === 'search') return 'nav:search';
  if (state.route === 'library') return 'nav:library';
  return 'nav:home';
}

/* 呼出侧栏：内容区走到最左一列还继续按左，侧栏从左边滑出来，
   焦点直接落在当前页对应的图标上（首页/搜索/我的）。 */
function enterRail(from) {
  if (from && from.dataset && from.dataset.key && !inRail(from)) state.lastContentKey = from.dataset.key;
  openRail();
  var target = document.querySelector('#rail [data-key="' + railKeyForRoute() + '"]');
  if (!target) target = document.querySelector('#rail [data-focusable]');
  if (!target) return;
  focusElement(target);
}

/* 收回侧栏：焦点回到刚才那张卡，页面位置不动 */
function leaveRail() {
  var target = null;
  if (state.lastContentKey) target = document.querySelector('[data-key="' + state.lastContentKey + '"]');
  if (!target) {
    var all = focusables();
    for (var i = 0; i < all.length; i++) {
      if (inRail(all[i])) continue;
      target = all[i]; break;
    }
  }
  closeRail();
  if (target) focusElement(target);
}

/* 第一排的卡被选中时，把这一块的标题头（「全部作品」）滚进画面。
   否则往下翻过之后按回来，标题头一直藏在屏幕上边。 */
function revealSectionHead(el) {
  if (!el || !el.closest) return;
  /* 窗口模式下 #stage 是不滚的，这一套「把标题带回来」会把已经对齐的行带歪 */
  if (document.body.classList.contains('page-windowed')) return;
  var grid = el.closest('.grid');
  if (!grid) return;
  var cards = grid.querySelectorAll('.card');
  if (!cards.length) return;
  /* 第一排的 top 就是第一张卡的 top（网格按行排布）：原来逐张量
     getBoundingClientRect，每按一次方向键就对整面墙强制布局一遍，
     卡越多越卡。只量第一张和当前卡。 */
  var top = cards[0].getBoundingClientRect().top;
  var box = el.getBoundingClientRect();
  if (Math.abs(box.top - top) > 6) return;            /* 不是第一排 */
  var section = el.closest('.section');
  var head = section && section.querySelector('.section-head');
  if (!head) return;
  var stageBox = stage.getBoundingClientRect();
  var headBox = head.getBoundingClientRect();
  var pad = contentTopInset() + 10;
  if (headBox.top < stageBox.top + pad) stage.scrollTop -= (stageBox.top + pad - headBox.top);
}

/* 同一「排」的判定：左右移动只认竖直方向有重叠的目标。
   否则最左边那张卡按左，最近的目标反而是它斜上方的分类条（x 稍微靠左一点点），
   于是永远进不了侧栏。 */
function sameBand(a, b) {
  var overlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return overlap > Math.min(a.height, b.height) * 0.5;
}
function sameColumn(a, b) {
  var overlap = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  return overlap > 0;
}

/* 窗口模式下按行跳：一屏 6 列，往下就是 +6 张。
   返回 true 表示这次按键已经处理掉（包括「已经到头，别再动」）。
   lastRowIntent：在最后一行又按了一下「下」—— 说明用户想继续往下看，
   这一下除了翻页没有别的语义，记下来，新内容插完后把焦点接到新那一行。 */
var lastRowIntent = null;

function stepToRow(el, direction) {
  if (!el || !el.closest) return false;
  var grid = el.closest('.grid');
  if (!grid || !grid.classList.contains('is-window')) return false;
  var cards = grid.querySelectorAll('.card');
  if (cards.length <= gridCols()) return false;
  var card = el.closest('.card') || el;
  var idx = Array.prototype.indexOf.call(cards, card);
  if (idx < 0) return false;
  var target = idx + (direction === 'down' ? gridCols() : -gridCols());
  if (target < 0) return false;              /* 第一排再往上：交回常规逻辑（分类条/页签） */
  if (target >= cards.length) {
    if (idx >= cards.length - gridCols()) {
      /* 已经在最后一行：窗口模式把 #stage 锁死了，以前这里直接 return true，
         于是「滚到底自动续页」永远不会触发 —— 一页就 18 张，翻三排到头。
         现在按一下就主动要下一页，焦点等新行插进来再跟过去。 */
      if (direction === 'down' && state.feed && state.feed.nextPage && !state.feed.loading) {
        lastRowIntent = card;
        loadFeed(state.feedId, false);
      }
      return true;
    }
    target = cards.length - 1;
  }
  focusElement(cards[target]);
  return true;
}

function inTopbar(el) { return !!(el && el.closest && el.closest('#topbar')); }


function pickNearest(current, all, direction, banded) {
  var from = current.getBoundingClientRect();
  var cx = (from.left + from.right) / 2;
  var cy = (from.top + from.bottom) / 2;
  var best = null;
  var bestScore = Infinity;
  var onRail = inRail(current);
  var onBar = inTopbar(current);
  for (var i = 0; i < all.length; i++) {
    var el = all[i];
    if (el === current) continue;
    /* 可聚焦的大容器（演员作品弹窗的 .cast-panel 本身带 data-focusable，
       只在「暂无作品」时兜底聚焦）几何上包住里面所有卡：它的中心正好落在
       第一排中间那张卡的右侧，按右键会被当成「最近的下一个」选中，焦点看着
       就跳到面板上消失了；它又与每一行都重叠，banded 判定也拦不住。
       当前焦点若已在某个容器内部，这个容器就不该再作为方向键的目标 —— 
       方向键只在「同一层」的兄弟之间走。 */
    if (el.contains && el.contains(current)) continue;
    /* 侧栏与内容区互不参与距离比较，只有显式的左/右才能跨过去 */
    if (inRail(el) !== onRail) continue;
    /* 顶栏（胶囊 + 三颗按钮）是固定的一行，跟下面滚动的海报墙不是同一层。
       内容往上滚过之后，第一排卡片的屏幕坐标会正好压在顶栏这一行上（顶栏盖住了它），
       按几何距离算，它反而比旁边那个胶囊更近 —— 按右键就会突然从胶囊跳到海报。
       所以左右移动时把「顶栏内」和「顶栏外」彻底隔开：
       在顶栏里左右只走顶栏这一行，到头就停；按下才回内容区。 */
    if ((direction === 'left' || direction === 'right') && inTopbar(el) !== onBar) continue;
    var box = el.__box || el.getBoundingClientRect();
    if (banded) {
      if ((direction === 'left' || direction === 'right') && !sameBand(from, box)) continue;
      if ((direction === 'up' || direction === 'down') && !sameColumn(from, box)) continue;
    }
    var ex = (box.left + box.right) / 2;
    var ey = (box.top + box.bottom) / 2;
    var dx = ex - cx;
    var dy = ey - cy;
    var primary;
    var secondary;
    if (direction === 'left') { if (dx > -4) continue; primary = -dx; secondary = Math.abs(dy); }
    else if (direction === 'right') { if (dx < 4) continue; primary = dx; secondary = Math.abs(dy); }
    else if (direction === 'up') { if (dy > -4) continue; primary = -dy; secondary = Math.abs(dx); }
    else { if (dy < 4) continue; primary = dy; secondary = Math.abs(dx); }
    var score = primary + secondary * 2.4;
    if (score < bestScore) { bestScore = score; best = el; }
  }
  return best;
}

/* ===== 详情页纵向衔接：选集 → 演员 → 相关作品 =====
   演员卡从整行最左排起、选集在右栏、相关作品通栏铺满。pickNearest 的 banded
   判定要求上下移动横向必须重叠（sameColumn），于是从选集 11/12 往下时，
   左侧的演员卡全部被排除，焦点直接落到横向重叠的相关作品 —— 演员被跳过；
   反过来从相关作品按上，也只有最左那两张卡横向压到演员才回得去。
   这里按「焦点在哪个区块 + 是否已经在区块边缘」显式接住跨区块的上下移动，
   区块内部（选集两排之间、演员卡左右、相关作品各排之间）仍走原来的几何逻辑。 */
function epGridOf(el) { return el && el.closest ? el.closest('.eps') : null; }
function inLastRow(el, scope) {
  if (!el || !scope) return true;
  var nodes = scope.querySelectorAll('[data-focusable]');
  var top = el.offsetTop, max = top;
  for (var i = 0; i < nodes.length; i++) max = Math.max(max, nodes[i].offsetTop);
  return Math.abs(top - max) <= 2;
}
function inFirstRow(el, scope) {
  if (!el || !scope) return true;
  var nodes = scope.querySelectorAll('[data-focusable]');
  var top = el.offsetTop, min = top;
  for (var i = 0; i < nodes.length; i++) min = Math.min(min, nodes[i].offsetTop);
  return Math.abs(top - min) <= 2;
}
function nearestByX(cands, ref) {
  var box = ref.getBoundingClientRect();
  var cx = (box.left + box.right) / 2;
  var best = null, bestD = Infinity;
  for (var i = 0; i < cands.length; i++) {
    var b = cands[i].getBoundingClientRect();
    var d = Math.abs((b.left + b.right) / 2 - cx);
    if (d < bestD) { bestD = d; best = cands[i]; }
  }
  return best;
}

/* 返回 true 表示这次跨区块上下移动已被接住。 */
function bridgeDetailVertical(current, direction) {
  if (state.route !== 'detail' || activeOverlay()) return false;
  var castBlock = view.querySelector('[data-cast-block]');
  if (!castBlock || castBlock.hidden) return false;
  var castCards = castBlock.querySelectorAll('[data-cast-i]');
  if (!castCards.length) return false;
  var epsGrid = epGridOf(current);
  var castArea = current.closest ? current.closest('.detail-cast') : null;
  var relGrid = current.closest ? current.closest('.detail-related .grid') : null;
  var target = null;
  if (direction === 'down' && epsGrid && inLastRow(current, epsGrid)) {
    target = nearestByX(castCards, current);
  } else if (direction === 'down' && castArea) {
    var relWrap = view.querySelector('.detail-related .grid');
    target = nearestByX(relWrap ? relWrap.querySelectorAll('[data-focusable]') : [], current);
  } else if (direction === 'up' && relGrid && inFirstRow(current, relGrid)) {
    target = nearestByX(castCards, current);
  } else if (direction === 'up' && castArea) {
    var epsWrap = view.querySelector('[data-eps-block] .eps');
    target = nearestByX(epsWrap ? epsWrap.querySelectorAll('[data-focusable]') : [], current);
  }
  if (target) { focusElement(target, true, direction); return true; }
  return false;
}

function move(direction) {
  var all = focusables();
  if (!all.length) return;
  var current = document.querySelector('.is-focused');
  /* 焦点框留在了一个已经被换掉 / 收起来的节点上：这次按键先负责把焦点找回来，
     原地落位就完事。不能顺势落到 all[0] —— 详情页的第一张卡是相关作品，
     一按方向键整页就跳下去，成了「焦点彻底没了」。 */
  if (current && all.indexOf(current) < 0) current = null;
  if (!current) {
    for (var i = 0; i < all.length; i++) {
      if (state.focusKey && all[i].dataset && all[i].dataset.key === state.focusKey) { current = all[i]; break; }
    }
    /* 浮层开着的时候，兜底绝不能去翻背后详情页的按钮：
       焦点一旦跳出去，浮层里的卡片就再也选不到，按确定还是「继续播放」。 */
    if (!current && !activeOverlay() && state.route === 'detail') {
      current = view.querySelector('.detail-actions [data-focusable]:not([disabled])')
        || view.querySelector('[data-ep-menu]')
        || view.querySelector('.detail-eps [data-focusable]');
    }
    if (current) { focusElement(current, false); return; }
    focusElement(all[0]);
    return;
  }

  /* ===== 登录页：显式焦点顺序，不走几何 pickNearest =====
     登录卡是「左二维码 / 右三输入框+登录」两列，几何最近在老 TV 内核上算不准：
     密码框按下会被判给左列的「刷新二维码」，登录按钮因为两列距离反而选不中。
     这里按固定的 5 个 key 顺序移动，保证 账号→密码→登录→刷新二维码 逐个可达。 */
  if (loginLayer && !loginLayer.hidden && current && loginLayer.contains(current)) {
    var loginSeq = ['login:server', 'login:user', 'login:pass', 'login:submit', 'login:retry'];
    var curKey = current.getAttribute ? current.getAttribute('data-key') : null;
    var pos = loginSeq.indexOf(curKey);
    if (pos < 0) {
      /* 焦点在登录层但 key 不在序列里（如刚进登录页）：落到第一项 */
      for (var li0 = 0; li0 < all.length; li0++) {
        if (all[li0].getAttribute && all[li0].getAttribute('data-key') === loginSeq[0]) {
          focusElement(all[li0], false); return;
        }
      }
      return;
    }
    /* 上下 = 序列前后移动；左右在登录页同样按序列走（两列共用一条焦点链），
       保证从刷新二维码按右键也能回到登录按钮，不会卡死在某一项。 */
    var delta = (direction === 'down' || direction === 'right') ? 1
              : (direction === 'up' || direction === 'left') ? -1 : 0;
    var nextPos = pos + delta;
    if (nextPos >= 0 && nextPos < loginSeq.length) {
      for (var li = 0; li < all.length; li++) {
        if (all[li].getAttribute && all[li].getAttribute('data-key') === loginSeq[nextPos]) {
          focusElement(all[li], false, direction); return;
        }
      }
    }
    return;   /* 到链尾就停，不穿透到背后的内容 */
  }

  var onRail = inRail(current);
  if (onRail) {
    /* 侧栏是临时呼出来的：按右回内容区，再按左也收回 */
    if (direction === 'right' || direction === 'left') { leaveRail(); return; }
  }

  /* 顶栏就是屏幕最上头那一行（胶囊 + 三颗按钮）：在上面再按上，不能退化成
     「滚一屏」或「跳到第一排海报」—— 焦点没地方去、页面却被推走一截，
     手感上就是「按上没反应」。直接停住。 */
  if (direction === 'up' && current.closest && current.closest('#topbar')) return;

  /* 详情页一集都没有：按钮行按下就是相关作品，别先停在旁边的「收藏」上 */
  if (direction === 'down' && current.closest && current.closest('.detail-actions')
      && state.route === 'detail' && state.detail && !list(state.detail.episodes).length) {
    var firstRelated = view.querySelector('.detail-related .grid [data-focusable]');
    if (firstRelated) { focusElement(firstRelated, true, 'down'); return; }
  }

  var from = current.getBoundingClientRect();
  /* 海报窗口模式：上下按「整行」跳，不用几何最近。
     被裁到窗口外的那一排，屏幕坐标还留在标题区旁边，按上键会先选中
     分类条（离得更近）—— 而用户按上就是想回上一排。 */
  if (direction === 'up' || direction === 'down') {
    if (stepToRow(current, direction)) return;
    /* 详情页：选集 ↔ 演员 ↔ 相关作品 的跨区块上下衔接。只处理边缘，
       区块内部（选集两排间、演员卡左右、相关作品各排间）仍由下面的 pickNearest 管。 */
    if (bridgeDetailVertical(current, direction)) return;
  }
  /* 屏幕上第一排再往上：出海报墙，回顶上那一行
     （左边两列去分类胶囊，最右一列去搜索/最近/设置），
     不用先一路翻回整面墙的最开头。 */
  if (direction === 'up') {
    var upTo = exitToTopbar(current);
    if (upTo) { focusElement(upTo, true, 'up'); return; }
  }
  /* 搜索页：结果区第一排再往上 = 回到候选标题（没有候选就回九宫格）。
     既不去顶栏搜索按钮，也不落到几何上离得近的删除键上 —— 那是「输入」不是「返回」。 */
  if (state.route === 'search' && direction === 'up' && current.closest
      && current.closest('.t9-result-grid')) {
    var rg = current.closest('.t9-result-grid');
    var rgItems = rg.querySelectorAll('[data-focusable]');
    if (rgItems.length && Math.abs(current.offsetTop - rgItems[0].offsetTop) <= 4) {
      var backCands = view.querySelectorAll('.t9-cand[data-focusable]');
      var backTo = backCands.length ? backCands[backCands.length - 1]
        : view.querySelector('.t9-key[data-focusable]');
      if (backTo) { focusElement(backTo, true, 'up'); return; }
      return;
    }
  }
  /* 海报墙内上下只在墙里走：往上滚过之后，上面那一排的屏幕坐标可能在顶栏附近，
     几何上离得更近的是分类胶囊 —— 一按上就跳到顶栏，「上一排」反而被跳过。
     所以上下先把范围收在本区域里，本区域确实没有上一排/下一排了才允许去顶栏。 */
  var scope = all;
  /* 搜索页上键只在内容区里找落点：结果卡/九宫格往上都不去顶栏搜索按钮。
     exitToTopbar 已在搜索页关闭，这里再堵住几何兜底那条后门。 */
  if (state.route === 'search' && direction === 'up' && !inTopbar(current)) {
    scope = [];
    for (var sq = 0; sq < all.length; sq++) if (!inTopbar(all[sq])) scope.push(all[sq]);
  }
  if ((direction === 'up' || direction === 'down') && current.closest) {
    var wall = current.closest('.grid');
    if (wall) {
      scope = [];
      for (var k = 0; k < all.length; k++) if (wall.contains(all[k])) scope.push(all[k]);
      if (!scope.length) scope = all;
    }
  }
  var best = pickNearest(current, scope, direction, true);
  /* 上下允许放宽：不同区块宽度不一致时（分类条、按钮、剧集格），
     严格对齐会把人卡死，所以放宽再找一次。左右不放宽 —— 放宽就会斜着跳。 */
  if (!best && (direction === 'up' || direction === 'down')) {
    /* 放宽时同样不许往顶栏跑：上键能不能到顶栏只由 exitToTopbar 按列决定，
       否则中间三列会从这条后门上去，把「上一排」跳过去。 */
    var wide = all;
    if (direction === 'up') {
      wide = [];
      for (var w = 0; w < all.length; w++) if (!inTopbar(all[w])) wide.push(all[w]);
    }
    best = pickNearest(current, wide, direction, false);
  }
  if (best) { focusElement(best, true, direction); return; }
  if (onRail) return;
  /* 浮层开着时到边就停，别让按键穿透到背后的内容 */
  if (activeOverlay()) return;

  if (direction === 'up') {
    /* 上面还有没露出来的内容（标题头、上一排）就先往上滚一屏；到顶就停住。
       侧栏只由左上角头像唤出，这里不再跳到侧栏。 */
    if (stage.scrollTop > 1) {
      var step = Math.max(120, from.height + 60);
      stage.scrollTop = Math.max(0, stage.scrollTop - step);
      revealSectionHead(current);
    }
  }
}

/* 详情/收藏封面常是带时效签名的 HEIC（reading-sign…~tplv-noop.heic），旧 WebView 解不了、
   签名过期还 403；换成站内列表的 JPEG 模板（与原生 HongguoApi.normalizeCover 同规则，
   与 Pad 同款）。存量坏 URL 靠渲染时归一化自愈。 */
function normalizeCoverUrl(url) {
  var text = String(url || '');
  var m = text.match(/^https:\/\/(p\d+)-reading-sign\.fqnovelpic\.com(\/.*)$/);
  if (!m) return text;
  var path = m[2].split('?')[0].replace(/~tplv-[^/]*$/, '~tplv-shrink:640:0.image');
  return 'https://' + m[1] + '-novel.byteimg.com' + path;
}

/* ---------------- 卡片 ---------------- */
function cardMarkup(item, index) {
  var key = 'card:' + (item.id || index);
  var rank = Number(item.rank) || 0;
  /* 榜单卡片用名次当角标（前 3 名描金），观看记录用「第N集」，其余用评分 */
  var badge = item.badgeText || (item.upcoming ? '待上线' : (rank ? ('#' + rank) : (item.episode ? ('第' + item.episode + '集') : (item.score || ''))));
  var badgeClass = rank ? ('badge is-rank' + (rank <= 3 ? ' is-top' : '')) : 'badge';
  return '<button type="button" class="card" data-focusable data-key="' + esc(key) + '" data-id="' + esc(item.id) + '">'
    + '<span class="art"><img data-cover="' + esc(normalizeCoverUrl(item.cover || '')) + '" data-cover-w="300" alt="">'
    + (badge ? '<i class="' + badgeClass + '">' + esc(badge) + '</i>' : '')
    + '</span><span class="name">' + esc(item.title || '') + '</span></button>';
}
function gridMarkup(items, emptyText) {
  if (!items.length) return '<p class="empty">' + esc(emptyText || '这里还没有内容') + '</p>';
  var html = '<div class="grid">';
  for (var i = 0; i < items.length; i++) html += cardMarkup(items[i], i);
  return html + '</div>';
}

/* ---------------- 分类：和安卓端一致，按内容源取真实分类 id ---------------- */
/* 私密源的分类由源站给：先「全部 / 最新」，
   后面接源站自己的题材分类。黄果保持原来四个固定分类。 */
var siteCats = [['', '全部'], ['new', '最新']];

function applySiteCategories() {
  if (privateSite.id === 'huangguo') return;
  var siteAtStart = privateSite.id;
  api('tags').then(function (data) {
    if (privateSite.id !== siteAtStart) return; /* 切源后旧源分类作废，别盖到新源上 */
    var rows = (data && data.items) || [];
    var list = [['', '全部'], ['new', '最新']];
    for (var i = 0; i < rows.length && list.length < 8; i++) {
      var row = rows[i] || {};
      if (!row.slug || row.slug === 'new' || row.slug === 'hot') continue;
      list.push([row.slug, row.name || row.slug]);
    }
    siteCats = list;
    if (state.route === 'home') renderHome();
  }).catch(function () { });
}

function categoryList() {
  if (state.source === 'huangguo') {
    if (privateSite.id !== 'huangguo') return siteCats;
    return [['ai-duanju', '成人短剧'], ['ai-manju', '成人漫剧'], ['ai-huanlian', 'AI换脸'], ['ai-mogai', 'AI魔改']];
  }
  /* 和手机端一致：只留四个榜单。短剧/漫剧和真人榜/漫剧榜是同一批内容，
     并排摆着只会显得重复。 */
  return [['hot-drama', '热播榜'], ['hot-real-drama', '真人榜'],
    ['hot-comic-drama', '漫剧榜'], ['hot-ai-drama', 'AI榜']];
}
/* ---------------- 首页 ----------------
   两块：分类条 + 全部作品瀑布流（原「剧场」的内容）。
   「继续观看」已删 —— 「我的」里本来就有观看记录，首页留白给海报墙。 */
/* ---------------- 首屏排布 ----------------
   卡片宽度由「一屏 6 列」定死，高度跟着 1.4 比例走，所以缩不了。
   想让第一排 6 部完整、第二排只露顶部 1/3，多出来的空白只能放在
   #stage 的顶部内边距上 —— 标题（首页的分类条、我的的三个页签）
   跟着整体下沉，正好落在第一排海报的上沿，上面那片就留给背景海报。
   只对首页 / 我的生效；搜索、详情保持原样。 */
var FIRST_ROW_PORTION = 0.2;   /* 下面一排露出 1/5 行高 */

function resetFirstScreen() {
  if (stage) {
    stage.style.paddingTop = '';
    stage.style.paddingBottom = '';
    /* 只清 inline 的 overflow —— CSS 里那条 overflow:hidden 是给
       page-windowed 用的，跟着 body class 一起消失，这里不用管 */
  }
  document.body.classList.remove('page-windowed');
  var grid = view && view.querySelector('.grid');
  if (grid) {
    grid.classList.remove('is-window');
    grid.style.height = '';
    grid.style.marginLeft = '';
    grid.style.marginRight = '';
    grid.style.paddingTop = '';
    grid.style.paddingBottom = '';
    grid.style.paddingLeft = '';
    grid.style.paddingRight = '';
    grid.style.width = '';
    grid.scrollTop = 0;
  }
}

/* 把海报区做成一个固定高度的窗口：一整行 + 下一行露出 1/5。
   以前是让 #stage 整体加顶部内边距，结果往下翻时整页在滚，屏幕上会同时
   出现「两行完整」或者「上半屏空白」；现在窗口自己滚，每翻一行就把那一行
   顶到窗口顶部，上面那行整行退出，视觉上始终只有一行完整 + 下一行露头。 */
var layoutRetry = 0;

/* 窗口已经设好之后，再按「实际露出的像素」修一次高度。
   真机上字体 / 封面浮层落下来会把行高改掉，而 setHeight 那一下量到的还是旧值，
   于是露出来的变成半排 —— 这就是「只有某些主题看着对」的真正来源：
   有背景海报时整屏尺寸不同，测量基准跟着变。多修一次就没有这个先后问题。 */
function settleWindow(grid) {
  if (!grid || !grid.classList.contains('is-window')) return;
  var cards = grid.querySelectorAll('.card');
  if (cards.length <= gridCols()) return;
  var rowH = cards[gridCols()].offsetTop - cards[0].offsetTop;
  if (rowH < 40) return;
  var h = parseFloat(grid.style.height) || grid.getBoundingClientRect().height;
  var peek = grid.getBoundingClientRect().bottom - cards[gridCols()].getBoundingClientRect().top;
  var fix = Math.round(rowH * FIRST_ROW_PORTION - peek);
  if (Math.abs(fix) >= 1) {
    var next = Math.max(140, h + fix);
    grid.style.height = next + 'px';
    /* 高度变了，贴底的位置也要跟着挪，否则窗口底部会离屏幕边一段 */
    if (heroBackdropOn()) {
      stage.style.paddingTop = '0px';
      var room = stage.clientHeight - next - grid.offsetTop;
      if (room > 0) stage.style.paddingTop = room + 'px';
    }
  }
}

function layoutFirstScreen() {
  /* 整行窗口那套已经撤掉了：所有主题都恢复成一开始的整页 6×2 滚动布局。
     函数名保留，调用点不用动；窗口相关的样式类一并清掉（可能是上个版本留下的）。 */
  resetFirstScreen();
}

/* 焦点换行时把窗口滚到那一行 —— 下面一行顶上来，上面一行退出去。
   只按整行滚，不做像素级跟随：遥控器上按一下跳一行才跟得上眼睛。 */
function alignGridScroll(el) {
  var grid = view && view.querySelector('.grid');
  if (!grid || !grid.classList.contains('is-window') || !el) return;
  var card = el.closest ? el.closest('.card') : null;
  if (!card || !grid.contains(card)) return;
  var cards = grid.querySelectorAll('.card');
  if (cards.length <= gridCols()) return;
  var rowH = cards[gridCols()].offsetTop - cards[0].offsetTop;
  if (rowH < 40) return;
  var row = Math.round((card.offsetTop - cards[0].offsetTop) / rowH);
  var target = row * rowH;
  if (Math.abs(grid.scrollTop - target) > 2) grid.scrollTop = target;
}

function renderHome() {
  var cats = categoryList();
  var active = state.feedId || cats[0][0];
  var chips = '<div class="chips">';
  for (var i = 0; i < cats.length; i++) {
    chips += '<button type="button" class="chip' + (cats[i][0] === active ? ' is-active' : '') + '" data-focusable data-key="chip:' + esc(cats[i][0]) + '" data-chip="' + esc(cats[i][0]) + '">' + esc(cats[i][1]) + '</button>';
  }
  chips += '</div>';

  var feed = state.feed;
  var body;
  if (!feed) body = '<p class="empty">正在加载…</p>';
  else if (feed.error) body = '<p class="empty">加载失败，按 OK 重试</p>';
  else body = gridMarkup(feed.items, '这个分类下暂时没有内容');

  /* 分类名 + 「N 部」那行整行删了：切短剧/漫剧/热播榜时它就是同一位置上的一串字，
     用户不要。现在这一块只剩分类胶囊 + 海报墙，顶部那条空白留给右上角三个入口。 */
  toplineMarkup(chips);
  view.innerHTML = '<section class="section" data-feed="1">' + body + '</section>';
  paintCovers(view);
  layoutFirstScreen();
  restoreFocus();
  applyPendingRestore();
  syncBackdropFromFocus();
}

var feedToken = 0;

/* 首页缓存：私密源一页要经后端转发好几秒，电视开机先看到一屏骨架很难受。
   进来先用上一轮的内容铺满，新数据回来且确实变了再整体替换，没变就只补封面。 */
var FEED_CACHE_TTL = 12 * 3600 * 1000;
function feedCacheKey(id) {
  /* 分类 id 五源同名（'' 全部 / 'new' 最新）：键不带模式+源，切源/进出私密
     就会把上一个源的海报墙先画出来（Pad 270 同类问题）。旧键自然作废。 */
  return 'veyra-tv-feed-' + state.source + '-'
    + (state.source === 'huangguo' ? privateSite.id : '') + '-' + id;
}
function readFeedCache(id) {
  try {
    var raw = localStorage.getItem(feedCacheKey(id));
    if (!raw) return null;
    var data = JSON.parse(raw);
    if (!data || !data.at || Date.now() - data.at > FEED_CACHE_TTL) return null;
    if (!list(data.items).length) return null;
    return data;
  } catch (error) { return null; }
}
function writeFeedCache(id, items, nextPage, pending, pendingNext) {
  try {
    localStorage.setItem(feedCacheKey(id), JSON.stringify({ at: Date.now(), items: list(items).slice(0, 80),
      nextPage: nextPage || null, pending: pending || null, pendingNext: pendingNext || null }));
  } catch (error) { /* 配额满了就放弃缓存，不影响播放 */ }
}
function feedSignature(items) {
  return list(items).map(function (item) { return String(item && item.id); }).join(',');
}

/* focusChip=false：这是开机/切页触发的加载，焦点留在原处（右上角入口/当前卡）——
   以前不管谁调用都把焦点塞给分类条，分类条在首屏下方，浏览器为了露出它
   会把页面往下滚 100 多像素，「首页」标题头一进去就被顶没了。 */
function loadFeed(id, reset, focusChip) {
  var target = id || state.feedId || categoryList()[0][0];
  var switched = target !== state.feedId;
  state.feedId = target;
  if (reset || switched) {
    var cached = readFeedCache(target);
    if (cached) {
      // 有缓存：先把它当当前内容渲染出来，loading 仍然为真（底部会显示还在拉）
      state.feed = { id: target, items: cached.items, nextPage: cached.nextPage || null, loading: true, error: false,
        pending: cached.pending || null, pendingNext: cached.pendingNext || null };
    } else {
      state.feed = null;
    }
    if (focusChip !== false) state.focusKey = 'chip:' + target;
    if (state.route === 'home') renderHome();
  } else if (state.feed && (state.feed.loading || !state.feed.nextPage)) {
    return;
  }
  /* 首屏为了凑满 3 行先借了第 2 页的几张：剩下的尾巴已经在本机，别再发一次请求 */
  if (!reset && !switched && state.feed && state.feed.pending && state.feed.pending.length) {
    var tail = state.feed.pending;
    state.feed.pending = [];
    state.feed.nextPage = state.feed.pendingNext || null;
    state.feed.pendingNext = null;
    state.feed.items = state.feed.items.concat(tail);
    appendFeed(tail);
    return;
  }
  var pageNo = state.feed && state.feed.nextPage ? state.feed.nextPage : 1;
  var token = ++feedToken;
  var sourceAtStart = state.source;
  var siteAtStart = privateSite.id;
  if (state.feed) state.feed.loading = true;
  /* 一页只有 20 条，8 列 × 3 行的首屏会空出 4 个位置，要滚到底才补上 —— 屏幕上就是半行缺口。
     首屏把第 2 页并着拉（两个请求同时走，首屏等待不变长），一次铺满 24 张；
     多出来的存进 pending，翻页时先用本地的，不重复请求也不重复显示。 */
  var mainReq = api('category', { id: target, page: pageNo });
  var spareReq = pageNo === 1
    ? api('category', { id: target, page: 2 }).catch(function () { return null; })
    : null;
  var ready = spareReq
    ? Promise.all([mainReq, spareReq])
    : mainReq.then(function (one) { return [one, null]; });
  ready.then(function (pair) {
    var data = pair[0], spare = pair[1];
    if (token !== feedToken || state.route !== 'home') return;
    if (sourceAtStart !== state.source || siteAtStart !== privateSite.id) return;
    var incoming = list(data && data.items);
    var nextPage = data && data.nextPage ? data.nextPage : null;
    var pending = null, pendingNext = null;
    var want = gridCols() * 3;
    if (pageNo === 1 && spare && incoming.length && incoming.length < want) {
      var more = list(spare.items);
      var take = Math.min(want - incoming.length, more.length);
      if (take > 0) {
        incoming = incoming.concat(more.slice(0, take));
        pending = more.slice(take);
        pendingNext = spare.nextPage || null;
        nextPage = 2;
      }
    }
    if (!state.feed || pageNo === 1) {
      var before = feedSignature(state.feed && state.feed.items);
      var after = feedSignature(incoming);
      state.feed = { id: target, items: incoming, nextPage: nextPage, loading: false, error: false,
        pending: pending, pendingNext: pendingNext };
      writeFeedCache(target, incoming, nextPage, pending, pendingNext);
      // 和缓存一模一样就别重绘：重绘会让遥控器焦点闪一下
      if (before !== after) renderHome();
    } else {
      state.feed.items = state.feed.items.concat(incoming);
      state.feed.nextPage = nextPage;
      state.feed.loading = false;
      appendFeed(incoming);
    }
  }).catch(function (error) {
    if (token !== feedToken || state.route !== 'home') return;
    if (sourceAtStart !== state.source || siteAtStart !== privateSite.id) return;
    if (state.feed) { state.feed.loading = false; if (pageNo === 1) state.feed.error = true; renderHome(); }
    else { state.feed = { id: target, items: [], nextPage: null, loading: false, error: true }; renderHome(); }
    toast(error.message || '加载失败', true);
  });
}

/* 续页只往末尾插卡片，不整页重绘 —— 整页重绘会把遥控器焦点打回第一张 */
function appendFeed(items) {
  if (!items.length || !state.feed) { lastRowIntent = null; return; }
  var grid = view.querySelector('[data-feed] .grid');
  if (!grid) { renderHome(); return; }
  var html = '';
  for (var i = 0; i < items.length; i++) html += cardMarkup(items[i], state.feed.items.length - items.length + i);
  grid.insertAdjacentHTML('beforeend', html);
  paintCovers(grid);
  /* 第一页可能刚好 6 张，追加出第二排之后才需要重排顶部留白 */
  layoutFirstScreen();
  /* 在最后一行按「下」等来的这一页：接到新那一行的第一张，
     否则新内容插进来了、焦点还停在旧最后一行，用户得再按一下才动。 */
  if (lastRowIntent) {
    var anchor = lastRowIntent;
    lastRowIntent = null;
    var all = grid.querySelectorAll('.card');
    var from = Array.prototype.indexOf.call(all, anchor);
    if (from >= 0 && from + 6 < all.length) focusElement(all[from + 6]);
  }
}

/* 滚到底自动续页（电视上不用点“加载更多”）。
   延后 260ms 再看：换行那一下 scrollTop 刚写下去就续页的话，续页会往末尾插卡片、
   重绘封面，滚动位置和焦点正好在那一帧打架 —— 屏幕上就是「框先跟着上一排升上去、
   再掉回来」。等这一下按完、画面稳住了再续。 */
var endTimer = 0;
function observeStageEnd() {
  stage.onscroll = function () {
    if (state.route !== 'home' || !state.feed || state.feed.loading || !state.feed.nextPage) return;
    clearTimeout(endTimer);
    endTimer = setTimeout(function () {
      if (state.route !== 'home' || !state.feed || state.feed.loading || !state.feed.nextPage) return;
      if (stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 500) loadFeed(state.feedId, false);
    }, 260);
  };
}

/* ---------------- 搜索（单条平铺，与 Pad/手机一致；Gy 2026-12-15 拍板） ---------------- */
function seasonNumberOf(item) {
  var direct = Number(item && item.seasonIndex) || 0;
  if (direct > 0) return direct;
  return relatedSeason(item) || 0;
}
function stripSeasonTitleTv(title) {
  var text = String(title || '')
    .replace(/\s*第\s*[0-9零〇一二两兩三四五六七八九十百]{1,3}\s*[季部](?=\s*[：:，,、]|\s*$)/g, '')
    .replace(/\s*[：:]\s*$/, '')
    .trim();
  return text || String(title || '系列');
}
/* 单条平铺排序（与 Pad sortSearchItems 同逻辑）：以结果原序（相关度）为锚，
   同标题基名相邻排列，组内季号递增（无后缀视为第 1 季，
   番外/外传/前传/特别篇在正季之后）。只决定排列，不合并成合集卡。 */
function searchCnNumber(text) {
  if (/^[0-9]+$/.test(text)) return Number(text);
  var digits = { '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '兩': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
  var total = 0, current = 0;
  for (var i = 0; i < text.length; i++) {
    var c = text.charAt(i);
    if (digits[c] != null) { current = digits[c]; continue; }
    if (c === '十') { total += (current || 1) * 10; current = 0; continue; }
    if (c === '百') { total += (current || 1) * 100; current = 0; continue; }
    return 0;
  }
  return total + current;
}
function searchTitleSeason(title) {
  var match = String(title || '').match(/第\s*([0-9]+|[零〇一二两兩三四五六七八九十百]+)\s*[季部期篇]/);
  return match ? searchCnNumber(match[1]) : 0;
}
function sortSearchItems(items) {
  var anchor = {};
  var hasSeason = {};
  var rows = [];
  var i, base, season, rank;
  for (i = 0; i < items.length; i++) {
    base = relatedBase(items[i].title) || ('#' + i);
    if (anchor[base] == null) anchor[base] = i;
    if (searchTitleSeason(items[i].title)) hasSeason[base] = true;
  }
  for (i = 0; i < items.length; i++) {
    base = relatedBase(items[i].title) || ('#' + i);
    season = searchTitleSeason(items[i].title);
    rank = season || (hasSeason[base]
      ? (/番外|外传|前传|特别篇/.test(String(items[i].title || '')) ? 10000 : 1)
      : 0);
    rows.push({ item: items[i], index: i, anchor: anchor[base], rank: rank });
  }
  rows.sort(function (a, b) { return a.anchor - b.anchor || a.rank - b.rank || a.index - b.index; });
  return rows.map(function (row) { return row.item; });
}

function filteredSearchItems() {
  /* 搜索结果不再分「全部 / 短剧 / 漫剧」：搜出多少就摆多少，卡片自己带标题。
     保留函数名，其他调用点不用动；state.search.filter 仅剩内部兼容字段。 */
  return list(state.search.items);
}

/* 扫码输入二维码：电视打字太难受，直接常显在搜索框旁边 */
var qrCache = { url: '', html: '' };
function searchQrMarkup() {
  var info = null;
  try { info = JSON.parse(window.AndroidHost.relayInfo()); } catch (error) { }
  // searchUrl 是多地址 payload（主 IPv6 + 局域网候选）：Veyra App 扫了直接弹搜索框，
  // 微信扫主地址打开网页。没有 searchUrl 的老版本退回 url（仅扫码输入文字）。
  var url = info && info.searchUrl ? info.searchUrl : (info && info.url ? info.url : '');
  if (!url) {
    return '<div class="qr empty-qr">电视没连上局域网<br>手机端「扫码输入」仍可用</div>';
  }
  if (qrCache.url !== url) {
    try {
      var qr = window.qrcode(0, 'M');
      qr.addData(url);
      qr.make();
      qrCache = { url: url, html: qr.createSvgTag({ cellSize: 4, margin: 1, scalable: true }) };
    } catch (error) {
      return '<div class="qr empty-qr">二维码生成失败</div>';
    }
  }
  return '<div class="qr">' + qrCache.html + '</div>'
    + '<p class="cap">Veyra 扫码直接搜 · 微信扫码输剧名<br>文字直接推到电视搜索</p>';
}

/* ================= 九宫格 T9 拼音首字母输入 =================
   电视软键盘唤不出来，搜索页改成九宫格：数字键聚焦弹扇形候选，方向键选字母，
   确认键输入、焦点回落到 5。输入的是拼音首字母（如 jbxp），走轻量 suggest 出候选标题；
   扫码推来的汉字剧名走原来的 runSearch 完整搜索。 */
var T9_KEYS = [
  { n: '1', letters: '，。：？' },   /* 4 个常用符号 */
  { n: '2', letters: 'ABC' }, { n: '3', letters: 'DEF' },
  { n: '4', letters: 'GHI' }, { n: '5', letters: 'JKL' }, { n: '6', letters: 'MNO' },
  { n: '7', letters: 'PQRS' }, { n: '8', letters: 'TUV' }, { n: '9', letters: 'WXYZ' },
  { n: 'del', letters: '', action: 'del' },   /* 第10键：删除一格 */
  { n: '0', letters: '！.@' },                 /* 第11键：3 个符号候选 */
  { n: 'clr', letters: '', action: 'clr' }     /* 第12键：清空全部 */
];
/* 扇形方向（与概念图一致）：3 候选上/左/右，4 候选上/右/下/左 */
function t9FanDirs(len) { return len === 4 ? ['left', 'up', 'right', 'down'] : ['left', 'up', 'right']; }
function t9KeyOf(n) {
  for (var i = 0; i < T9_KEYS.length; i++) if (T9_KEYS[i].n === n) return T9_KEYS[i];
  return T9_KEYS[4];
}
function t9Letters(n) { return t9KeyOf(n).letters.split(''); }

/* 扇形几何：环形扇区（与概念图一致）。角度 0°=右、逆时针为负（上=-90）。 */
function t9Polar(cx, cy, r, deg) {
  var a = deg * Math.PI / 180;
  return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
}
function t9Sector(cx, cy, ri, ro, a0, a1) {
  var large = (a1 - a0) > 180 ? 1 : 0;
  var p1 = t9Polar(cx, cy, ro, a0), p2 = t9Polar(cx, cy, ro, a1);
  var p3 = t9Polar(cx, cy, ri, a1), p4 = t9Polar(cx, cy, ri, a0);
  return 'M ' + p1[0].toFixed(2) + ' ' + p1[1].toFixed(2)
    + ' A ' + ro + ' ' + ro + ' 0 ' + large + ' 1 ' + p2[0].toFixed(2) + ' ' + p2[1].toFixed(2)
    + ' L ' + p3[0].toFixed(2) + ' ' + p3[1].toFixed(2)
    + ' A ' + ri + ' ' + ri + ' 0 ' + large + ' 0 ' + p4[0].toFixed(2) + ' ' + p4[1].toFixed(2) + ' Z';
}
/* 3 扇区顺序：上/左/右；4 扇区顺序：上/右/下/左（与 t9FanDirs 一致） */
/* 扇区按「左上右下」排：3字母=左/上/右（如 2=左A 上B 右C），4字母=左/上/右/下（如 7=左P 上Q 右R 下S） */
var T9_DIR3 = [{ a0: 135, a1: 225, mid: 180 }, { a0: -135, a1: -45, mid: -90 }, { a0: -45, a1: 45, mid: 0 }];
var T9_DIR4 = [{ a0: 135, a1: 225, mid: 180 }, { a0: -135, a1: -45, mid: -90 }, { a0: -45, a1: 45, mid: 0 }, { a0: 45, a1: 135, mid: 90 }];

/* 九宫格面板 HTML。数字键带 data-focusable；扇形用独立 SVG 层，仅 fanOpen 时绘制。 */
function t9PanelMarkup() {
  var html = '<div class="t9-panel">'
    + '<div class="t9-title">九宫格输入 · 拼音首字母</div>'
    + '<div class="t9-str" id="t9-str">' + esc(state.t9.str) + '</div>'
    + '<div class="t9-grid" id="t9-grid">';
  for (var i = 0; i < T9_KEYS.length; i++) {
    var k = T9_KEYS[i];
    var num = k.action === 'del' ? '⌫' : (k.action === 'clr' ? '✕' : k.n);
    var sub = k.action === 'del' ? '删除' : (k.action === 'clr' ? '清空' : esc(k.letters));
    /* 高亮完全交给全局真实焦点 .is-focused（move() 会同步 state.focusKey），
       不再用 state.t9.focusKey 画 is-focus——否则焦点切到候选卡/别的数字后旧键仍亮着。 */
    html += '<div class="t9-key' + (k.action ? ' t9-act' : '') + '" data-focusable data-key="t9:' + k.n + '">'
      + '<b class="t9-num">' + num + '</b><span class="t9-letters">' + sub + '</span>'
      + '</div>';
  }
  html += '<svg class="t9-fan-layer" id="t9-fan-layer" viewBox="0 0 100 100" preserveAspectRatio="none"></svg>'
    + '</div>'
    + '</div>';
  return html;
}

/* 按 OK 展开扇形后，以聚焦数字键为圆心画环形扇区（3 或 4 个字母扇区）。 */
function t9DrawFan() {
  var svg = document.getElementById('t9-fan-layer');
  var grid = document.getElementById('t9-grid');
  if (!svg || !grid) return;
  var k = t9KeyOf(state.t9.focusKey);
  if (!state.t9.fanOpen || k.action) { svg.innerHTML = ''; return; }
  var key = grid.querySelector('[data-key="t9:' + state.t9.focusKey + '"]');
  if (!key) { svg.innerHTML = ''; return; }
  var ls = t9Letters(state.t9.focusKey);
  var dirs = ls.length === 4 ? T9_DIR4 : T9_DIR3;
  var cx = key.offsetLeft + key.offsetWidth / 2;
  var cy = key.offsetTop + key.offsetHeight / 2;
  var ro = Math.min(key.offsetWidth, key.offsetHeight) * 0.72;
  var ri = ro * 0.46;
  svg.setAttribute('viewBox', '0 0 ' + grid.offsetWidth + ' ' + grid.offsetHeight);
  var out = '';
  for (var i = 0; i < ls.length; i++) {
    var d = dirs[i];
    var on = (i === state.t9.fanIdx);
    var p = t9Polar(cx, cy, (ri + ro) / 2, d.mid);
    /* data-fan-i 让平板能直接点扇区/字母上屏（遥控器走方向键，平板走 click） */
    out += '<path class="t9-fan-seg' + (on ? ' on' : '') + '" data-i="' + i + '" data-fan-i="' + i + '" d="' + t9Sector(cx, cy, ri, ro, d.a0, d.a1) + '"/>';
    out += '<text class="t9-fan-txt' + (on ? ' on' : '') + '" data-fan-i="' + i + '" x="' + p[0].toFixed(2) + '" y="' + p[1].toFixed(2) + '">' + esc(ls[i]) + '</text>';
  }
  /* 中心圆：显示当前数字本身，默认选中（fanIdx=-1）。按确认/点击直接键入这个数字。 */
  var centerOn = (state.t9.fanIdx < 0);
  out += '<circle class="t9-fan-center' + (centerOn ? ' on' : '') + '" data-fan-center="' + state.t9.focusKey + '" cx="' + cx + '" cy="' + cy + '" r="' + (ri * 0.92).toFixed(2) + '"/>';
  out += '<text class="t9-fan-center-txt' + (centerOn ? ' on' : '') + '" data-fan-center="' + state.t9.focusKey + '" x="' + cx + '" y="' + cy + '">' + esc(state.t9.focusKey) + '</text>';
  svg.innerHTML = out;
}

/* 候选标题卡片 HTML */
function t9CandMarkup() {
  var html = '<div class="t9-cands">'
    + '<div class="t9-title">候选标题' + (state.t9.loading ? ' · 搜索中' : '') + '</div>'
    + '<div class="t9-cand-list">';
  if (state.t9.loading && !state.t9.cands.length) {
    html += '<div class="t9-cand-empty">正在联想…</div>';
  } else if (!state.t9.cands.length) {
    html += '<div class="t9-cand-empty">' + (state.t9.str ? '没有匹配候选' : '输入字母后显示候选') + '</div>';
  } else {
    for (var i = 0; i < state.t9.cands.length; i++) {
      var c = state.t9.cands[i];
      html += '<div class="t9-cand" data-focusable data-key="t9cand:' + i + '">'
        + '<span class="t9-cand-i">' + (i + 1) + '</span><span class="t9-cand-t">' + esc(c.title) + '</span>'
        + '</div>';
    }
  }
  html += '</div></div>';
  return html;
}

/* 输入一个字母/符号 → 触发联想 */
function t9Input(ch) {
  state.t9.str += ch;
  t9Suggest();
  updateT9Panels();
}
function t9Backspace() {
  state.t9.str = state.t9.str.slice(0, -1);
  if (!state.t9.str) { state.t9.cands = []; }
  else t9Suggest();
  updateT9Panels();
}
function t9Clear() {
  state.t9.str = ''; state.t9.cands = []; state.t9.loading = false;
  if (state.t9.suggestTimer) { clearTimeout(state.t9.suggestTimer); state.t9.suggestTimer = null; }
  state.t9.requestId++;   /* 作废还在飞的请求，清空后不该再冒出旧候选 */
  updateT9Panels();
}

/* 调轻量 suggest：350ms debounce + 前端前缀缓存。
   - 遥控连按几个字母只发最后一次（不编造中间态，中间态本来也不是用户要的候选）；
   - 退格退回的前缀直接内存命中，不重复打接口；
   - 原生侧 HongguoSearch.searchSuggest 另有 5 分钟缓存，双保险。 */
var t9SuggestCache = {};
function t9Suggest() {
  var q = state.t9.str.trim();
  var cacheKey = state.source + '|' + (state.source === 'huangguo' ? privateSite.id : '') + '|' + q;
  if (state.t9.suggestTimer) { clearTimeout(state.t9.suggestTimer); state.t9.suggestTimer = null; }
  if (!q) { state.t9.cands = []; state.t9.loading = false; return; }
  if (t9SuggestCache[cacheKey]) {   /* 前缀缓存命中：0 延迟上屏 */
    state.t9.cands = t9SuggestCache[cacheKey];
    state.t9.loading = false;
    updateT9Panels();
    return;
  }
  state.t9.loading = true;
  state.t9.suggestTimer = setTimeout(function () {
    state.t9.suggestTimer = null;
    var id = ++state.t9.requestId;
    api('search', { query: q, suggest: true }).then(function (data) {
      if (id !== state.t9.requestId) return;   /* 丢弃过期响应 */
      var items = list(data && data.items).slice(0, 8);
      t9SuggestCache[cacheKey] = items;
      state.t9.cands = state.t9.str.trim() === q ? items : state.t9.cands;
      state.t9.loading = false;
      updateT9Panels();
    }).catch(function () {
      if (id !== state.t9.requestId) return;
      state.t9.loading = false;
      state.t9.cands = [];
      updateT9Panels();
    });
  }, 350);
}

/* 只刷新左上/中上两块，不动下半屏结果（避免输入时结果卡片闪动） */
function updateT9Panels() {
  var kp = document.getElementById('t9-kp');
  var cd = document.getElementById('t9-cd');
  if (kp) kp.innerHTML = t9PanelMarkup();
  if (cd) cd.innerHTML = t9CandMarkup();
  t9DrawFan();
  if (state.route === 'search') { restoreFocus(); }
}

/* 选中候选 → 两阶段搜索：
   1) 先用 suggest 已返回的候选（本身就有该剧好几季）秒出下半屏季集合；
   2) 后台用「选中候选标题」跑完整搜索，回来后把全集并进去，季集合从几季补全到全部。
   这样用户点了确定立刻有画面，不再干等完整搜索。 */
function t9PickCand(i) {
  var c = state.t9.cands[i];
  if (!c) return;
  var title = c.title;
  state.t9.str = title;   /* 输入框显示选中的剧名 */
  updateT9Panels();
  /* suggest 候选即种子：过滤掉与选中标题明显不同剧的项，避免预展示串台 */
  var seed = [];
  var base = relatedBase(title);
  for (var s = 0; s < state.t9.cands.length; s++) {
    var cand = state.t9.cands[s];
    var cb = relatedBase(cand.title);
    if (cb === base || cb.indexOf(base) === 0 || base.indexOf(cb) === 0) seed.push(cand);
  }
  if (!seed.length) seed = [c];
  runSearch(title, seed);
}

/* 判断焦点是否在九宫格区域 */
function t9FocusInfo() {
  /* 扇形层自己不带焦点（pointer-events:none），焦点永远在数字键或候选上 */
  var el = document.querySelector('.is-focused');
  if (!el) return null;
  var key = el.getAttribute && el.getAttribute('data-key');
  if (!key) return null;
  if (key.indexOf('t9:') === 0) return { type: 'key', n: key.slice(3) };
  if (key.indexOf('t9cand:') === 0) return { type: 'cand', i: parseInt(key.slice(7), 10) };
  return null;
}

/* 输入一个字母后，焦点回落到数字 5（用户要求：每次确定接方向键后焦点自动回到 5） */
/* 输入完成：焦点停留在当前数字键（不跳回 5），方便同一个键连续输入；扇形收起、中心默认选中 */
function t9AfterInput() {
  state.t9.fanIdx = -1;
  state.t9.fanOpen = false;
  var el = document.querySelector('[data-key="t9:' + state.t9.focusKey + '"]');
  if (el) focusElement(el, true);
  t9DrawFan();
}

/* 返回键在九宫格里的处理：扇形开着→收起；否则有输入→退格；再 otherwise 交还全局 */
function t9HandleBack() {
  if (state.route !== 'search' || !t9FocusInfo()) return false;
  if (state.t9.fanOpen) { state.t9.fanOpen = false; updateT9Panels(); return true; }
  return false;
}

function renderSearch() {
  resetFirstScreen();
  var query = state.search.query;
  var items = filteredSearchItems();
  var loading = state.search.items === null;
  var hasResults = !!(state.search.items && state.search.items.length);

  /* 搜索页：上半屏三卡（九宫格 / 候选 / 扫码）+ 下半屏结果大卡片 */
  toplineMarkup('');
  var html = ''
    + '<div class="t9-top">'
    + '<div class="t9-kp-wrap" id="t9-kp">' + t9PanelMarkup() + '</div>'
    + '<div class="t9-cd-wrap" id="t9-cd">' + t9CandMarkup() + '</div>'
    + '<div class="t9-qr-wrap">'
    + '<div class="t9-title">扫码搜索</div>'
    + searchQrMarkup()
    + '</div>'
    + '</div>';

  /* 下半屏：一个 RESULTS 大卡片，把结果整体裹住，高度随数量自适应 */
  html += '<div class="t9-results">';
  if (query) {
    /* 实拍反馈：搜索结果就几部，不摆「全部 / 短剧 / 漫剧」分类，也不在标题旁重复搜索词
       （卡片封面和候选标题本身都有名字，再写一遍是冗余）。 */
    html += '<div class="t9-results-head"><b>搜索结果</b>'
      + (state.search.enriching ? '<span class="t9-enriching">正在补全更多季…</span>' : '')
      + '</div>';
  }
  if (loading && query) html += '<p class="empty">正在搜索「' + esc(query) + '」…</p>';
  else if (!query) {
    var recent = recentSearches();
    if (recent.length) {
      html += '<p class="search-count">最近搜索</p><div class="chips">';
      for (var r = 0; r < recent.length; r++) {
        html += '<button type="button" class="chip" data-focusable data-key="recent:' + esc(recent[r]) + '" data-recent="' + esc(recent[r]) + '">' + esc(recent[r]) + '</button>';
      }
      html += '</div>';
    } else {
      html += '<p class="empty">用上方九宫格输入拼音首字母，或扫码搜剧</p>';
    }
  }
  else if (!items.length) html += '<p class="empty">没有找到「' + esc(query) + '」</p>';
  else {
    /* 单条平铺：待上线条目也保留（卡片带「待上线」标，点开详情走预约） */
    var sorted = sortSearchItems(items);
    var cards = '';
    for (var e = 0; e < sorted.length; e++) cards += cardMarkup(sorted[e], e);
    html += cards ? ('<div class="grid t9-result-grid">' + cards + '</div>') : '<p class="empty">没有找到匹配的影片</p>';
  }
  html += '</div>'; /* /.t9-results */
  view.innerHTML = html;
  paintCovers(view);
  syncBackdropFromFocus();

  restoreFocus();
  applyPendingRestore();
}

/* 搜索结果落地：电视端搜索一次要按半天遥控器，下次开机还留着上次那批结果 */
var SEARCH_STORE = 'veyra.tv.search';
var RECENT_STORE = 'veyra.tv.recent';
function recentSearches() {
  try {
    var raw = window.localStorage.getItem(RECENT_STORE);
    var arr = raw ? JSON.parse(raw) : [];
    return Object.prototype.toString.call(arr) === '[object Array]' ? arr : [];
  } catch (error) { return []; }
}
function rememberSearch(query) {
  try {
    var old = recentSearches();
    var next = [query];
    for (var i = 0; i < old.length && next.length < 8; i++) if (old[i] !== query) next.push(old[i]);
    window.localStorage.setItem(RECENT_STORE, JSON.stringify(next));
  } catch (error) { }
}
function saveSearch(query, items) {
  rememberSearch(query);
  try {
    var slim = [];
    for (var i = 0; i < items.length && i < 60; i++) {
      var it = items[i];
      slim.push({ id: it.id, title: it.title, cover: it.cover, score: it.score, albumId: it.albumId, seasonIndex: it.seasonIndex, category: it.category, episodeLabel: it.episodeLabel, upcoming: !!it.upcoming });
    }
    window.localStorage.setItem(SEARCH_STORE, JSON.stringify({ query: query, items: slim, at: Date.now(),
      source: state.source, site: state.source === 'huangguo' ? privateSite.id : '' }));
  } catch (error) { }
}
function restoreSearch() {
  try {
    var raw = window.localStorage.getItem(SEARCH_STORE);
    if (!raw) return;
    var saved = JSON.parse(raw);
    if (!saved || !saved.query || !saved.items || !saved.items.length) return;
    /* 上次搜索是别的模式/私密源的：恢复出来就是串源残留（旧存档无标记也一律不恢复） */
    if (saved.source !== state.source) return;
    if (state.source === 'huangguo' && saved.site !== privateSite.id) return;
    state.search.query = String(saved.query);
    state.search.items = saved.items;
  } catch (error) { }
}

/* 合并 suggest 种子与完整搜索结果：按 id 去重，再按「剧名主体 + 季号」去重。
   完整搜索结果在前（带 albumId/官方字段，作权威），种子里它没覆盖到的季补在后面。
   这样点候选秒出的几季不会被丢掉，全集又能整进来。 */
function mergeSeasonItems(seed, full) {
  var out = [];
  var seenId = {};
  var seenSeason = {};
  function keyOf(it) {
    var b = relatedBase(it.title);
    var n = seasonNumberOf(it) || 0;
    return b + '|' + n + (it.upcoming ? '|upcoming' : '');
  }
  function push(it) {
    if (!it) return;
    var id = String(it.id || '');
    if (id) { if (seenId[id]) return; seenId[id] = 1; }
    var k = keyOf(it);
    if (seenSeason[k]) return;
    seenSeason[k] = 1;
    out.push(it);
  }
  var i;
  for (i = 0; i < full.length; i++) push(full[i]);
  for (i = 0; i < seed.length; i++) push(seed[i]);
  return out;
}

function runSearch(query, seed) {
  if (!query) { toast('先输入剧名'); return; }
  /* 完整搜索（点候选 / 扫码推汉字 / 最近搜索）时，把剧名显示在九宫格输入行。
     扫码推来的是汉字，不是拼音——但走的是同一条完整搜索，不做 suggest。 */
  state.t9.str = query;
  /* 新搜索开始：旧结果先留在屏幕上，等新结果回来再整体覆盖 */
  state.search.lastQuery = state.search.query;
  state.search.query = query;
  state.search.filter = 'all';
  if (seed && seed.length) {
    /* 阶段1：先把 suggest 种子当结果秒出，标记补全中 */
    state.search.items = seed.slice();
    state.search.enriching = true;
  } else {
    state.search.items = null;
    state.search.enriching = false;
  }
  renderSearch();
  var seq = (state.search.requestId || 0) + 1;
  state.search.requestId = seq;
  api('search', { query: query }).then(function (data) {
    if (state.search.query !== query || seq !== state.search.requestId) return;
    var full = list(data && data.items);
    /* 阶段2：完整搜索结果与种子并集，季集合补全 */
    /* 补全重渲染会重建 DOM：先记下当前焦点 key，渲染后按 key 放回，别让用户焦点跳走 */
    var curFocus = document.querySelector('.is-focused');
    if (curFocus && curFocus.dataset && curFocus.dataset.key) {
      state.pendingRestore = { scrollTop: stage.scrollTop || 0, focusKey: curFocus.dataset.key };
    }
    state.search.items = seed && seed.length ? mergeSeasonItems(seed, full) : full;
    state.search.enriching = false;
    saveSearch(query, state.search.items);
    if (state.route === 'search') renderSearch();
  }).catch(function (error) {
    if (state.search.query !== query || seq !== state.search.requestId) return;
    state.search.enriching = false;
    /* 有种子就保留种子结果，不清空——至少用户点候选后看到的那几季还在 */
    if (!seed || !seed.length) state.search.items = [];
    if (state.route === 'search') renderSearch();
    toast(error.message || '搜索失败', true);
  });
}

/* ---------------- 我的 ---------------- */
function nextWorkMarkup(item, index) {
  var key = 'nas:' + (item.id || index);
  var ready = item.status === 'done' || item.status === 'ready';
  /* done 是合并完成（分集已清理，只剩一个整片），ready 才是还按集摆着的；
     合并过的再写「全 N 集」会让人以为还能选集，直接标「已合并」 */
  var badge;
  if (item.status === 'done') badge = '已合并';
  else if (item.reservationPending) badge = item.detail || '预约下载 · 等待上线';
  else if (!ready) badge = '下载中';
  else badge = item.episodeCount ? ('全 ' + item.episodeCount + ' 集') : '已下载';
  if (item.kind === 'desktop' || item.kind === 'tv' || item.kind === 'android') {
    var label = item.kind === 'desktop' ? '电脑' : item.kind === 'tv' ? '电视' : '手机';
    badge = item.deviceName ? (label + ' · ' + item.deviceName) : label;
  }
  return '<button type="button" class="card' + (ready ? '' : ' is-dim') + '" data-focusable data-key="' + esc(key) + '" data-nas="' + esc(item.id) + '" data-nas-ready="' + (ready ? '1' : '') + '">'
    + '<span class="art"><img data-cover="' + esc(normalizeCoverUrl(item.cover || '')) + '" data-cover-w="300" alt="">'
    + '<i class="badge">' + esc(badge) + '</i>'
    + '</span><span class="name">' + esc(item.title || '') + '</span></button>';
}

function renderLibrary() {
  var data = state.library || { bookmarks: [], progress: [] };
  var history = list(data.progress);
  var bookmarks = list(data.bookmarks);
  var tab = state.libraryTab;
  toplineMarkup(''
    + '<div class="tabs chips">'
    + '<button type="button" class="chip' + (tab === 'history' ? ' is-active' : '') + '" data-focusable data-key="tab:history" data-tab="history">观看历史</button>'
    + '<button type="button" class="chip' + (tab === 'bookmarks' ? ' is-active' : '') + '" data-focusable data-key="tab:bookmarks" data-tab="bookmarks">收藏</button>'
    + '<button type="button" class="chip' + (tab === 'reservations' ? ' is-active' : '') + '" data-focusable data-key="tab:reservations" data-tab="reservations">预约</button>'
    + '<button type="button" class="chip' + (tab === 'nas' ? ' is-active' : '') + '" data-focusable data-key="tab:nas" data-tab="nas">下载</button>'
    + '</div>');
  var html = '';
  if (tab === 'reservations') {
    /* 我的预约：只看当前源（与历史/收藏一样不串源）；状态看后端
       availableAt/notifiedAt，任一有值 → 已上线，都还没有 → 待上线。 */
    var reservedItems = list(state.reservations).filter(function (item) {
      return (item.source || 'hongguo') === state.source;
    });
    if (state.reservationsError) html += '<p class="empty">' + esc(state.reservationsError) + '</p>';
    else if (!state.reservations) html += '<p class="empty">正在读取预约…</p>';
    else if (!reservedItems.length) html += '<p class="empty">还没有预约的剧<br><span class="tip">未上线的剧在详情页点「立即预约」，上线后会提醒你</span></p>';
    else {
      html += '<div class="grid">';
      for (var r = 0; r < reservedItems.length; r++) html += reservationMarkup(reservedItems[r], r);
      html += '</div>';
    }
  } else if (tab === 'nas') {
    html += '<div class="nas-panel">';
    if (state.nasError) html += '<p class="empty">' + esc(state.nasError) + '</p>';
    else if (!state.nas) html += '<p class="empty">正在读取下载…</p>';
    else if (!state.nas.length) html += '<p class="empty">还没有已下载的作品<br><span class="tip">手机端传到 NAS，或在电脑端下载完成后，这里就能直接播放</span></p>';
    else {
      html += '<div class="grid">';
      for (var i = 0; i < state.nas.length; i++) html += nextWorkMarkup(state.nas[i], i);
      html += '</div>';
    }
    html += '</div>';
  } else {
    /* 374 预约收藏：收藏卡合并预约状态，未上线显预计上线、已上线显已上线；
       点进详情按分集判定预约详情/可播真详情 */
    var bookmarkItems = bookmarks.map(function (item) {
      var r = list(state.reservations).filter(function (it) {
        return String(it.id) === String(item.id);
      })[0];
      if (!r && !item.upcoming) return item;
      var online = r && (Number(r.availableAt) > 0 || Number(r.notifiedAt) > 0);
      var merged = Object.assign({}, item, r || {});
      merged.badgeText = online ? '已上线'
        : (scheduleTextOf(merged) || merged.episodeLabel || '预计上线时间待公布');
      merged.upcoming = !online;
      return merged;
    });
    html += gridMarkup(tab === 'history' ? history : bookmarkItems, tab === 'history' ? '还没有观看历史' : '还没有收藏');
  }
  view.innerHTML = html;
  paintCovers(view);
  layoutFirstScreen();
  syncBackdropFromFocus();
  restoreFocus();
  applyPendingRestore();
}

function loadLibrary() {
  api('library').then(function (data) {
    state.library = data || { bookmarks: [], progress: [] };
    /* 首页已经不放观看历史，library 数据只影响「我的」——
       以前这里连首页一起重渲染，从详情返回会把整面海报墙重建一遍（闪一下） */
    if (state.route === 'library') renderLibrary();
  }).catch(function () {
    state.library = { bookmarks: [], progress: [] };
  });
}

function loadNas() {
  if (!state.account || !state.account.loggedIn) {
    state.nas = [];
    state.nasError = '登录后才能看 NAS 上的作品';
    if (state.route === 'library') renderLibrary();
    return;
  }
  state.nasError = '';
  api('nas-download-list').then(function (data) {
    state.nas = list(data && data.tasks);
    /* 同一账号下在线电脑的下载记录：和 NAS 混在一个列表里，点开直接播电脑上的成品 */
    return api('desktop-download-list').then(function (pc) {
      /* 同一账号下在线的电脑 / 手机 / 另一台电视：和 NAS 混在一个列表里，点开直接播那台机器上的成品 */
      var extra = list(pc && pc.tasks).map(function (t) {
        t.kind = (t.kind === 'desktop' || t.kind === 'tv' || t.kind === 'android') ? t.kind : 'desktop';
        return t;
      });
      state.nas = state.nas.concat(extra);
    }).catch(function () { });
  }).then(function () {
    if (state.route === 'library' && state.libraryTab === 'nas') renderLibrary();
  }).catch(function (error) {
    state.nas = [];
    state.nasError = '读取失败：' + ((error && error.message) || '网络异常');
    if (state.route === 'library' && state.libraryTab === 'nas') renderLibrary();
  });
}

/* 我的预约卡片：封面卡（OK 进详情）+ 下方取消预约胶囊，两者都可聚焦，
   遥控器上下左右按空间最近邻走（focusables 收集 data-focusable）。 */
function reservationMarkup(item, index) {
  var online = Number(item.availableAt) > 0 || Number(item.notifiedAt) > 0;
  var source = item.source || 'hongguo';
  return '<div class="reserve-cell">'
    + cardMarkup({ id: item.id, title: item.title, cover: item.cover, badgeText: (online ? '已上线' : (scheduleTextOf(item) || '预计上线时间待公布')) + (item.downloadStatus === 'pending' ? ' · 已预约下载全集' : item.downloadStatus === 'dispatched' ? ' · 预约下载已开始' : item.downloadStatus === 'failed' ? ' · 预约下载失败' : '') }, index)
    + '<button type="button" class="chip reserve-cancel" data-focusable data-key="reserve-cancel:'
    + esc(source) + '|' + esc(item.id) + '" data-reserve-cancel="' + esc(item.id)
    + '" data-reserve-source="' + esc(source) + '">取消预约</button></div>';
}

/* 372 单一数据源合并：新列表空排期字段不覆盖本地已知预计时间，
   防 list/check 两路交替渲染时「待上线↔预计时间」来回跳。 */
function mergeReservationItems(nextItems) {
  var prev = {};
  asArray(state.reservations).forEach(function (it) {
    prev[(it.source || 'hongguo') + '|' + it.id] = it;
  });
  return asArray(nextItems).map(function (it) {
    var old = prev[(it.source || 'hongguo') + '|' + it.id];
    if (!old) return it;
    var out = Object.assign({}, it);
    ['schedulePublishTime','subscribeNum','scheduleCheckedAt','availableAt','notifiedAt'].forEach(function (k) {
      if ((Number(old[k]) || 0) > (Number(out[k]) || 0)) out[k] = old[k];
    });
    if (!out.subInfo && old.subInfo) out.subInfo = old.subInfo;
    return out;
  });
}
function loadReservationList() {
  state.reservationsError = '';
  api('reservation-list').then(function (data) {
    state.reservations = mergeReservationItems(list(data && data.items));
    var next = {};
    for (var i = 0; i < state.reservations.length; i++) {
      next[reservationKey(state.reservations[i].source, state.reservations[i].id)] = true;
    }
    state.reserved = next;
    if (state.route === 'library' && state.libraryTab === 'reservations') renderLibrary();
  }).catch(function (error) {
    if (!state.reservations) {
      state.reservationsError = '读取失败：' + ((error && error.message) || '网络异常');
    }
    if (state.route === 'library' && state.libraryTab === 'reservations') renderLibrary();
  });
}

function cancelReservation(id, source) {
  api('reservation-remove', { id: String(id), source: source || state.source }).then(function () {
    setReserved(id, source, false);
    state.reservations = list(state.reservations).filter(function (item) {
      return !(String(item.id) === String(id)
        && (item.source || 'hongguo') === (source || state.source));
    });
    toast('已取消预约');
    /* 卡片没了，焦点落回预约页签，别让遥控器焦点丢在空中 */
    state.focusKey = 'tab:reservations';
    if (state.route === 'library' && state.libraryTab === 'reservations') renderLibrary();
  }).catch(function (error) { toast(error.message || '操作失败', true); });
}

function playNas(id) {
  var task = null;
  for (var i = 0; i < list(state.nas).length; i++) if (String(state.nas[i].id) === String(id)) task = state.nas[i];
  if (task && task.status !== 'done' && task.status !== 'ready') { toast('这部还没下载完，等它下载好再播'); return; }
  if (task && (task.kind === 'desktop' || task.kind === 'tv' || task.kind === 'android')) {
    if (!task.url) { toast('这台设备没有可用的局域网地址，确认在同一 Wi-Fi', true); return; }
    api('open-desktop-player', { url: task.url, title: task.title, merged: !!task.merged, episodes: task.episodes || [] })
      .catch(function (error) { toast((error && error.message) || '视频打不开，确认设备在同一局域网且在线', true); });
    return;
  }
  api('open-nas-player', { id: String(id) }).catch(function (error) { toast((error && error.message) || 'NAS 视频打不开', true); });
}

/* ---------------- 详情 ---------------- */
/* 续播只认「最后看到哪一集哪一秒」，不设 5 秒/近结尾门槛；看完这集就顺延下一集 */
function resumePlan() {
  var p = state.detailProgress;
  if (!p) return null;
  var ep = Number(p.episode) || 0;
  if (ep < 1) return null;
  if (p.completed) {
    var total = Number(p.episodeCount) || 0;
    if (total > 0 && ep >= total) return null;
    return { episode: ep + 1, restart: true };
  }
  return { episode: ep, restart: false };
}

function playButtonText() {
  var resume = resumePlan();
  if (state.detailLoading) return '正在加载…';
  /* 一集都没有：待播剧可以预约。已约的显示「已预约」（再点取消），没约的显示「立即预约」。 */
  if (state.detail && !list(state.detail.episodes).length) {
    return isReserved(state.detail.id, state.detail.source) ? '已预约 · 点此取消' : '立即预约';
  }
  return resume ? ('继续播放 · 第' + resume.episode + '集') : '立即播放';
}

function scheduleTextOf(data) {
  var listed = list(state.reservations).filter(function (it) { return String(it.id) === String(data && data.id); })[0] || {};
  var sub = (data && data.subInfo) || listed.subInfo || '';
  if (sub) return sub;
  var when = Number((data && data.schedulePublishTime) || listed.schedulePublishTime) || 0;
  if (!when) return '';
  if (when < 1e11) when *= 1000;
  var d = new Date(when);
  return '预计' + (d.getMonth() + 1) + '月' + d.getDate() + '日 '
    + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + '上线';
}
function playButtonHtml() {
  if (state.detail && !list(state.detail.episodes).length && !state.detailLoading) {
    return '<span class="reserve-main">' + esc(playButtonText()) + '</span><span class="reserve-sub">'
      + esc(scheduleTextOf(state.detail) || '预计上线时间待公布') + '</span>';
  }
  return esc(playButtonText());
}
function resumeLineText() {
  var resume = resumePlan();
  if (!resume) return '';
  if (resume.restart) return '第 ' + state.detailProgress.episode + ' 集已看完，接着看第 ' + resume.episode + ' 集';
  return '上次看到第 ' + resume.episode + ' 集 · ' + clock(state.detailProgress.position);
}

function restartBtnHtml() {
  return '<button type="button" class="btn icon-only" data-focusable data-key="restart" data-restart="1" aria-label="从头播放" title="从头播放">'
    + '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5V1L7 6l5 5V7a6 6 0 1 1-6 6H4a8 8 0 1 0 8-8z"/></svg></button>';
}

/* 「继续播放」和收藏状态是详情打开后才慢慢回来的：只改这两处文字 / 节点，
   不整页重画。整页重画会把已经选好的分组、滚动位置、焦点一起打回原点 ——
   「正在选集数分组，进度回来了，页面自己跳走」就是这一下造成的。 */
function paintDetailStatus() {
  if (state.route !== 'detail' || !state.detail) return;
  var btn = view.querySelector('[data-play]');
  if (btn) {
    var html = playButtonHtml();
    if (btn.innerHTML !== html) btn.innerHTML = html;
    var noEps = !list(state.detail && state.detail.episodes).length;
    /* 待播剧的播放位其实是「立即预约」按钮，不能禁用；只让加载中禁用 */
    if (state.detailLoading) btn.setAttribute('disabled', 'disabled');
    else btn.removeAttribute('disabled');
    btn.setAttribute('data-reserve', noEps ? '1' : '');
    if (btn.classList) btn.classList.toggle('reserve-btn', !!noEps && !state.detailLoading);
  }
  var info = view.querySelector('.detail-info');
  if (!info) return;
  var line = resumeLineText();
  var old = info.querySelector('.resume-line');
  if (old) {
    if (line) old.textContent = line;
    else if (old.parentNode) old.parentNode.removeChild(old);
  } else if (line) {
    var desc = info.querySelector('.desc');
    if (desc) desc.insertAdjacentHTML('afterend', '<p class="resume-line">' + esc(line) + '</p>');
  }
  var actions = info.querySelector('.detail-actions');
  var restart = actions && actions.querySelector('[data-restart]');
  if (line && !restart && actions) {
    var play = actions.querySelector('[data-play]');
    if (play) play.insertAdjacentHTML('afterend', restartBtnHtml());
  } else if (!line && restart && restart.parentNode) {
    restart.parentNode.removeChild(restart);
  }
  var mark = view.querySelector('[data-bookmark]');
  if (mark) {
    var label = state.detail.bookmarked ? '已收藏' : '收藏';
    if (mark.textContent !== label) mark.textContent = label;
  }
}

function renderDetail() {
  resetFirstScreen();
  /* 详情页不放顶栏：那儿的视觉主体是海报，胶囊和按钮会压在封面上。
     body 上打个标记，CSS 把 #topbar 收起来，顺手把 #stage 的顶部留白和渐隐一起撤掉。 */
  document.body.classList.add('route-detail');
  /* 整页重画会把触发按钮一起换掉：浮层留着就成了孤儿，先摘掉，
     焦点也从「某一组」退回选择器本身（否则找不到节点会掉到下面第一张海报上） */
  var hadEpMenu = !!epMenu;
  if (epMenu && epMenu.parentNode) { epMenu.parentNode.removeChild(epMenu); epMenu = null; }
  if (hadEpMenu) state.focusKey = 'ep-select';
  clearTopline();
  if (!state.detail) {
    view.innerHTML = '<p class="empty">正在打开…</p>';
    return;
  }
  var data = state.detail;
  loadDetailExtras(String(data.id || ''), data.title || '');
  /* loadDetailCast 要等下面 view.innerHTML 把 [data-cast-block] 渲染出来再调，
     否则它同步 querySelector 拿到 null 直接 return，cast 接口永远不发、演员表空白。 */

  var producerChip = producerChipHtml();

  var relatedHtml = relatedBlockHtml();

  var resume = resumePlan();
  var playText = playButtonHtml();
  var resumeLine = resumeLineText();

  /* 结构：上半区 = 海报 + 信息（两列，等高），下半区 = 相关作品通栏。
     集数网格放进信息列里用 margin-top:auto 顶到底，底边和海报底边齐平；
     相关作品从海报下沿、最左列开始往下铺，不再挤在右栏里。 */
  view.innerHTML = '<div class="detail">'
    + '<div class="detail-hero">'
    + '<div class="detail-art"><img data-cover="' + esc(normalizeCoverUrl(data.cover || '')) + '" data-cover-w="640" alt=""></div>'
    + '<div class="detail-info">'
    + '<h1>' + esc(data.title || '') + '</h1>'
    + '<p class="meta">' + esc(data.score || '') + '　' + esc(data.episodeLabel || '') + producerChip + '</p>'
    + (resumeLine ? '<p class="resume-line">' + esc(resumeLine) + '</p>' : '')
    + '<p class="desc">' + esc(data.description || '') + '</p>'
    + '<div class="actions detail-actions">'
    + '<button type="button" class="btn primary' + (!list(data.episodes).length && !state.detailLoading ? ' reserve-btn' : '') + '" data-focusable data-key="play" data-play="1" data-reserve="' + (!list(data.episodes).length ? '1' : '') + '"' + (state.detailLoading ? ' disabled' : '') + '>' + playText + '</button>'
    + (resume ? restartBtnHtml() : '')
    + '<button type="button" class="btn" data-focusable data-key="bookmark" data-bookmark="1">' + (data.bookmarked ? '已收藏' : '收藏') + '</button>'
    + (!list(data.episodes).length && !state.detailLoading
      ? '<button type="button" class="btn" data-focusable data-key="reserve-download" data-reserve-download="1">预约下载</button>' : '')
    + epTriggerHtml()
    + '</div>'
    + '<div class="detail-eps" data-eps-block>' + epsBlockHtml() + '</div>'
    + '</div></div>'
    /* 演员表跨整宽排在选集下面：左缘对齐海报左边、右缘对齐选集右边（整行 detail 宽）。 */
    + '<div class="detail-cast" data-cast-block hidden><h2 class="cast-title">演员</h2><div class="cast-strip" data-cast-strip></div></div>'
    + relatedHtml
    + '</div>';
  paintCovers(view);
  /* 演员块刚渲染进 DOM，现在才能拉演员；放上面 innerHTML 之前会拿到 null。 */
  loadDetailCast(String(data.id || ''));
  /* 一集都没有时别把焦点停在按不动的播放按钮上：挪到「收藏」，
     按下键再由 move() 直接送进相关作品。 */
  if (!list(data.episodes).length && state.focusKey === 'play') state.focusKey = 'bookmark';
  restoreFocus();
  syncBackdropFromFocus();
}

/* ---------------- 选集分组（选择器） ---------------- */
/* 集数分组的当前区间。几个渲染函数都要用，统一在这儿算，顺便把 state.epGroup 收进合法范围。 */
function epRange() {
  var episodes = list(state.detail && state.detail.episodes);
  var total = episodes.length;
  var groups = total ? Math.ceil(total / EP_PAGE) : 0;
  var gi = Number(state.epGroup) || 0;
  if (groups && gi > groups - 1) gi = groups - 1;
  if (gi < 0) gi = 0;
  state.epGroup = gi;
  var start = gi * EP_PAGE;
  return { episodes: episodes, total: total, groups: groups, group: gi, start: start, end: Math.min(total, start + EP_PAGE) };
}

function epButtonHtml(number) {
  return '<button type="button" data-focusable data-key="ep:' + number + '" data-episode="' + number + '">' + number + '</button>';
}

function epsBlockHtml() {
  var r = epRange();
  /* 待播 / 已下线的剧一集都没有：留一块说明，别让右栏空着像没加载完。
     电视端没有「点击重试」，所以只给一句人话，不挂按钮。 */
  if (!r.total) return '<div class="detail-empty"><p class="detail-empty-title">暂时没有可播放的剧集</p>'
    + '<p class="detail-empty-note">这部剧可能还没上线，或者片源已经下线了。过一阵子再来看看。</p>'
    + (state.detail && state.detail.detailNote ? '<p class="detail-empty-trace">' + esc(state.detail.detailNote) + '</p>' : '') + '</div>';
  var html = '<h2 class="eps-title">选集<span>' + (r.start + 1) + '-' + r.end + ' / 共 ' + r.total + ' 集</span></h2><div class="eps">';
  for (var i = r.start; i < r.end; i++) {
    var number = r.episodes[i].number || (i + 1);
    html += epButtonHtml(number);
  }
  return html + '</div>';
}

/* 收藏右边那颗：只显示当前区间，点开才是分组列表（几百集也不会排成一整行胶囊）。 */
function epTriggerHtml() {
  var r = epRange();
  if (r.groups <= 1) return '';
  return '<button type="button" class="btn ep-select" data-focusable data-key="ep-select" data-ep-menu="1" aria-haspopup="true" aria-expanded="false">'
    + '<span data-ep-label>' + (r.start + 1) + '-' + r.end + ' 集</span>'
    + '<span class="ep-caret" aria-hidden="true"></span></button>';
}

function openEpMenu() {
  var r = epRange();
  if (r.groups <= 1) return;
  closeEpMenu();
  /* 电视上不要贴边下拉：遥控器往下走几格，列表就顶出屏幕，人也看不见焦点框了。
     统一做成居中卡片（跟季列表同一套外观），一组一个格子，一屏能看全。 */
  var keepScroll = stage.scrollTop;
  var trigger = view.querySelector('[data-ep-menu]');
  var items = '';
  for (var g = 0; g < r.groups; g++) {
    var from = g * EP_PAGE + 1;
    var to = Math.min(r.total, (g + 1) * EP_PAGE);
    items += '<button type="button" class="season-item ep-option' + (g === r.group ? ' is-active' : '')
      + '" data-focusable data-key="epg:' + g + '" data-epgroup="' + g + '">'
      + '<strong>' + from + '-' + to + ' 集</strong></button>';
  }
  var layer = document.createElement('div');
  layer.id = 'ep-menu';
  layer.className = 'season-layer';
  layer.innerHTML = '<section class="season-pop ep-card" role="dialog" aria-modal="true">'
    + '<h2>选集<span>共 ' + r.total + ' 集</span></h2>'
    + '<div class="season-grid ep-card-grid">' + items + '</div></section>';
  document.body.appendChild(layer);
  epMenu = layer;
  if (trigger) trigger.setAttribute('aria-expanded', 'true');
  var active = layer.querySelector('.ep-option.is-active') || layer.querySelector('[data-focusable]');
  if (active) { state.focusKey = active.dataset.key; focusElement(active, false); }
  if (stage.scrollTop !== keepScroll) stage.scrollTop = keepScroll;
}

function closeEpMenu(keepFocus) {
  if (epMenu && epMenu.parentNode) epMenu.parentNode.removeChild(epMenu);
  epMenu = null;
  var trigger = view.querySelector('[data-ep-menu]');
  if (trigger) {
    trigger.setAttribute('aria-expanded', 'false');
    if (!keepFocus) { state.focusKey = 'ep-select'; focusElement(trigger, false); }
  }
  /* 选完分组要马上落到新一组的第一集：先把 key 记上。
     万一后面落焦点的动作被打断，下一次渲染 / 下一次按键也还能按 key 找回来。 */
  if (keepFocus) {
    var r = epRange();
    if (r.total) state.focusKey = 'ep:' + (r.start + 1);
  }
}

/* 换分组：就地改按钮上的集号，不重建节点。
   以前是 block.innerHTML = epsBlockHtml()：这一下等于把 20 个按钮全换掉，
   紧接着在下一帧给新节点落焦点。重画的那一帧在老内核上量到的盒子是 0×0，
   焦点要么没落上，要么落在已经脱离文档的旧节点上 —— 屏幕上就是「按了确定，
   焦点没了，页面自己跑到下面相关作品」。节点一直留着，就没有这个时差。 */
function paintEpisodeBlock(focusFirst) {
  var r = epRange();
  var block = view.querySelector('[data-eps-block]');
  if (!block) return;
  var title = block.querySelector('.eps-title span');
  if (title) title.textContent = (r.start + 1) + '-' + r.end + ' / 共 ' + r.total + ' 集';
  var box = block.querySelector('.eps');
  if (!box) {
    block.innerHTML = epsBlockHtml();
    box = block.querySelector('.eps');
  }
  if (!box) return;
  var need = Math.max(0, r.end - r.start);
  var btns = box.querySelectorAll('[data-focusable]');
  /* 先补齐 / 裁掉尾巴（最后一组可能不满 20 个），再逐个改集号 */
  if (btns.length < need) {
    var extra = '';
    for (var e = btns.length; e < need; e++) extra += epButtonHtml(r.start + e + 1);
    box.insertAdjacentHTML('beforeend', extra);
    btns = box.querySelectorAll('[data-focusable]');
  }
  while (btns.length > need) {
    box.removeChild(btns[btns.length - 1]);
    btns = box.querySelectorAll('[data-focusable]');
  }
  var first = null;
  for (var i = 0; i < need; i++) {
    var ep = r.episodes[r.start + i] || {};
    var n = ep.number || (r.start + i + 1);
    var btn = btns[i];
    btn.setAttribute('data-key', 'ep:' + n);
    btn.setAttribute('data-episode', String(n));
    if (btn.textContent !== String(n)) btn.textContent = n;
    btn.classList.remove('is-focused');
    if (i === 0) first = btn;
  }
  var label = view.querySelector('[data-ep-label]');
  if (label) label.textContent = (r.start + 1) + '-' + r.end + ' 集';
  if (!focusFirst || !first) return;
  /* 节点有布局、坐标是现成的，直接落焦点，不用等下一帧 */
  state.focusKey = first.dataset.key;
  focusElement(first, true);
}

/* 标题区「出品方」按钮：数据走本剧 cast 里 duty==='出品方' 的那条
   （真人剧由后端从 celebrity/list 补、漫剧本来就有），与手机端同一条权威链路。
   点开复用演员详情弹窗 openCastPanel（作品走 cast-works by uid/encId），
   不再用旧的 producer 接口 —— 那个是制作方，虽然文案改了，点开还是制作方作品。
   state.detailProducer 仍保留，供相关作品按「制作方 × 标题」分组用。 */
function detailProducerEntry() {
  var info = state.detailCast;
  if (!info) return null;
  var actors = list(info.actors);
  for (var i = 0; i < actors.length; i++) {
    if (actors[i].duty === '出品方') return { actor: actors[i], index: i };
  }
  return null;
}
function producerChipHtml() {
  var entry = detailProducerEntry();
  if (!entry || !entry.actor.name) return '';
  return '<button type="button" class="btn producer-btn" data-focusable data-key="producer" data-producer="1" data-cast-i="' + entry.index + '">出品方 · ' + esc(entry.actor.name) + '</button>';
}
/* cast 比 producer/related 晚到：拿到演员后补画标题按钮。已有同剧按钮只更文案，
   不重建，免得焦点框丢在旧节点上。 */
function paintProducerChip() {
  if (state.route !== 'detail') return;
  var meta = view.querySelector('.detail-info .meta');
  if (!meta) return;
  var chip = meta.querySelector('[data-producer]');
  var entry = detailProducerEntry();
  var html = producerChipHtml();
  if (html) {
    if (chip) {
      var wantIndex = entry ? String(entry.index) : '';
      if (chip.getAttribute('data-cast-i') !== wantIndex) {
        chip.outerHTML = html;
      } else {
        var label = '出品方 · ' + (entry.actor.name || '');
        if (chip.textContent !== label) chip.textContent = label;
      }
    } else {
      meta.insertAdjacentHTML('beforeend', html);
    }
  } else if (chip && chip.parentNode) {
    chip.parentNode.removeChild(chip);
  }
}

function relatedBlockHtml() {
  var data = state.detail || {};
  var related = sortRelatedTv(list(state.detailRelated), data.title || '');
  if (!related.length) return '';
  /* 制作方 × 标题两把尺子一起量：同制作方且标题同源的聚成卡片组，同制作方的单卡往前挪，
     其余平台推荐维持原顺序。制作方还没回来时先按单卡铺，回来后 paintDetailExtras 会重画一次。 */
  var blocks = buildRelatedTv(related, state.detailProducer);
  state.detailGroups = blocks;
  var cards = blocks.map(function (block, index) {
    return block.group ? groupCardMarkup(block, index, 'related') : cardMarkup(block.item, index);
  }).join('');
  return '<section class="detail-related"><h2 class="eps-title">相关作品</h2><div class="grid">'
    + cards + '</div></section>';
}

/* 制作方 / 相关作品晚到：只补画这两块，绝不整页重画。
   以前这里直接 renderDetail()：view.innerHTML 一换，正在按的选集分组按钮、
   已经落好的焦点全跟着没了，老内核还要重排一次，屏幕上就是「点一下确定，
   页面自己跳到下面相关作品、焦点也不见了」。 */
function paintDetailExtras() {
  if (state.route !== 'detail' || !state.detail) return;
  /* 标题区「出品方」按钮改由 cast 数据驱动（见 paintProducerChip），
     producer 接口只用来给相关作品分组，不再往标题区写制作方名字。 */
  var wrap = view.querySelector('.detail');
  if (!wrap) return;
  var old = wrap.querySelector('.detail-related');
  /* 焦点正好在相关作品里（遥控器已经在下面逛）才恢复，别把集数上的焦点抢走 */
  var grabFocus = !!(old && old.querySelector('.is-focused'));
  var keepKey = state.focusKey;
  var html = relatedBlockHtml();
  if (old) {
    if (html) old.outerHTML = html;
    else if (old.parentNode) old.parentNode.removeChild(old);
  } else if (html) {
    wrap.insertAdjacentHTML('beforeend', html);
  }
  paintCovers(wrap);
  if (grabFocus) { state.focusKey = keepKey; restoreFocus(); }
}

/* 详情页附加信息（制作方 / 相关作品）：接口慢，回来再补画一次，不挡主详情 */
function loadDetailExtras(id, title) {
  if (!id || state.detailExtrasId === id) return;
  state.detailExtrasId = id;
  /* 相关作品分组的署名走 cast 里 duty==='出品方'（paintDetailCast 时写入），
     旧 producer 接口已废弃不再调用。 */
  state.detailProducer = null;
  state.detailRelated = [];
  api('related', { id: id, title: title || '' }).then(function (res) {
    if (String((state.detail && state.detail.id) || '') !== id) return;
    state.detailRelated = list(res && res.items);
    paintDetailExtras();
  }).catch(function () { });
}

/* ---------------- 演员表：简介与选集之间，单行横向；OK 弹详情 ---------------- */
var castToken = 0;
function loadDetailCast(id) {
  var block = view.querySelector('[data-cast-block]');
  if (!block || !id) return;
  block.hidden = true;
  var token = ++castToken;
  api('cast', { id: id }).then(function (res) {
    if (token !== castToken) return;
    if (String((state.detail && state.detail.id) || '') !== id) return;
    var actors = list(res && res.actors);
    if (!actors.length) return;
    state.detailCast = { contentType: Number((res && res.contentType) || 0), actors: actors };
    paintDetailCast();
  }).catch(function () { });
}
function paintDetailCast() {
  if (state.route !== 'detail' || !state.detailCast) return;
  var block = view.querySelector('[data-cast-block]');
  if (!block) return;
  var strip = block.querySelector('[data-cast-strip]');
  var ct = state.detailCast.contentType;
  /* 无演员（只有出品方）整段隐藏不占位，下方内容顶上来；出品方按钮仍在标题区补画 */
  var hasActors = state.detailCast.actors.some(function (a) { return a.duty !== '出品方'; });
  strip.innerHTML = !hasActors ? '' : state.detailCast.actors.map(function (a, i) {
    /* 副标题按数据本身判断：漫剧带 duty（出品方/主演/配角），真人剧带 role（饰演角色），
       不靠 contentType、也不回落成名字（否则「姚慧下面又写姚慧」）。 */
    var duty = a.duty || '';
    var sub = duty || (a.role || '');
    var av = String(a.avatar || '').replace(/"/g, '&quot;');
    return '<button type="button" class="cast-card' + (duty === '出品方' ? ' is-producer' : '') + '" data-focusable data-key="cast:' + i + '" data-cast-i="' + i + '">'
      + '<img data-avatar="' + av + '" alt="" loading="lazy">'
      + '<span class="cc-name">' + esc(a.name || '') + '</span>'
      + '<span class="cc-role' + (duty ? ' duty' : '') + '">' + esc(sub) + '</span>'
      + '</button>';
  }).join('');
  block.hidden = !hasActors;
  var cards = strip.querySelectorAll('[data-cast-i]');
  for (var i = 0; i < cards.length; i++) {
    loadCastAvatar(cards[i].querySelector('img'));
    cards[i].onclick = (function (idx) { return function () { openCastPanel(idx); }; })(i);
  }
  /* cast 到齐后补画标题区出品方按钮（数据同源、点开复用演员弹窗）；
     相关作品分组署名也从这里取，相关作品先到时补画一次重新分组。 */
  var entry = detailProducerEntry();
  state.detailProducer = entry && entry.actor.name
    ? { name: entry.actor.name, author: entry.actor.name, mediaId: '' } : null;
  paintProducerChip();
  if (list(state.detailRelated).length) paintDetailExtras();
}
/* 头像走 avatar 桥接，真人剧 HEIC 由原生解码成 JPEG（与手机端同一套）。 */
function loadCastAvatar(img) {
  if (!img) return;
  var url = img.getAttribute('data-avatar') || '';
  if (!url) { img.style.visibility = 'hidden'; return; }
  api('avatar', { url: url }).then(function (src) {
    if (img.isConnected && img.getAttribute('data-avatar') === url) img.src = src;
  }).catch(function () { img.style.visibility = 'hidden'; });
}
/* 用来「从哪来回哪去」：点标题区出品方按钮时记住 producer，点演员卡时记住 cast:i，
   关掉弹窗/按返回就回到那颗按钮，而不是固定跳到第一个演员。 */
var castReturnKey = '';
function openCastPanel(index) {
  var info = state.detailCast;
  if (!info || !info.actors[index]) return;
  var a = info.actors[index];
  /* 记住打开前的焦点：出品方按钮 / 演员卡 / 其它。标题区出品方按钮的 key 就是 'producer'。 */
  var prevFocus = document.querySelector('.is-focused');
  castReturnKey = (prevFocus && prevFocus.dataset && prevFocus.dataset.key) || ('cast:' + index);
  if (castPanel && castPanel.parentNode) castPanel.parentNode.removeChild(castPanel);
  var layer = document.createElement('div');
  layer.id = 'cast-detail';
  layer.className = 'cast-layer';
  var label = a.duty ? a.duty : (a.role ? '饰 ' + a.role : '');
  var worksTitle = a.duty === '出品方' ? '出品作品' : '参演作品';
  /* 不放「返回」按钮：遥控器按返回键、平板点面板外的遮罩都能关（见 hgBack / click 委托）。
     面板本身可聚焦：作品没回来 / 暂无作品时焦点停它上面，不至于没地方落。 */
  layer.innerHTML = '<section class="cast-panel" role="dialog" aria-modal="true" data-focusable data-key="cast:panel">'
    + '<div class="cast-panel-head"><img class="cast-big-avatar" alt="">'
    + '<div><h2>' + esc(a.name || '') + '</h2><p class="cast-big-duty">' + esc(label) + '</p></div></div>'
    + '<p class="cast-big-intro">' + esc(a.intro || '暂无简介') + '</p>'
    + '<h3 class="cast-works-title">' + worksTitle + '</h3>'
    + '<div class="cast-works" data-cast-works><p class="cast-status">正在加载作品…</p></div>'
    + '</section>';
  document.body.appendChild(layer);
  castPanel = layer;
  var bigAv = layer.querySelector('.cast-big-avatar');
  if (bigAv && a.avatar) api('avatar', { url: a.avatar }).then(function (src) {
    if (castPanel === layer && bigAv.isConnected) bigAv.src = src;
  }).catch(function () { if (bigAv) bigAv.style.visibility = 'hidden'; });
  else if (bigAv) bigAv.style.visibility = 'hidden';
  var panelEl = layer.querySelector('.cast-panel');
  /* 没有作品 / 加载失败时焦点落面板本身（data-key="cast:panel"，有描边）。
     不再放「返回」按钮：遥控器返回键、平板点面板外遮罩都能关。
     注意 scope 必须收进弹窗——activeOverlay() 已认 castPanel，此时背景按钮不在 focusables 里。 */
  api('cast-works', { uid: a.uid || '', encId: a.encId || '' }).then(function (res) {
    if (castPanel !== layer) return;
    var works = list(res && res.works);
    var host = layer.querySelector('[data-cast-works]');
    if (!host) return;
    if (!works.length) {
      host.innerHTML = '<p class="cast-status">暂无参演作品</p>';
      if (panelEl && castPanel === layer) { state.focusKey = 'cast:panel'; focusElement(panelEl, false); }
      return;
    }
    /* 有作品才切到 5 列 grid 均铺整行；无作品时保持 block 让状态文字正常占位 */
    host.classList.add('has-works');
    var entries = groupCastWorksTv(works);

    /* 作品卡点击：封面/标题作为 seed 传给 openDetail，进新剧前压返回栈 */
    var bindWork = function (b) {
      b.onclick = function () {
        if (!/^\d+$/.test(b.dataset.sid)) return;
        openCastWork(b.dataset.sid, {
          cover: b.dataset.cover || '', title: b.dataset.title || '',
          key: b.dataset.key || 'castw:0'
        });
      };
    };
    var singleHtml = function (w, key) {
      var cover = String(w.cover || '').replace(/"/g, '&quot;');
      var sid = String(w.seriesId || '');
      var title = String(w.title || '').replace(/"/g, '&quot;');
      var dis = /^\d+$/.test(sid) ? '' : ' disabled';
      return '<button type="button" class="cast-work" data-focusable data-key="' + key + '" data-sid="' + sid + '"'
        + ' data-cover="' + cover + '" data-title="' + title + '"' + dis + '>'
        + '<img data-cover="' + cover + '" data-cover-w="300" alt="">'
        + '<span class="name">' + esc(w.title || '') + '</span></button>';
    };
    /* 合集卡：封面用第一季，标题是剧名主体，角标共 N 季 */
    var seriesHtml = function (e, key) {
      var head = e.items[0].w;
      var cover = String(head.cover || '').replace(/"/g, '&quot;');
      return '<button type="button" class="cast-work cast-series" data-focusable data-key="' + key + '"'
        + ' data-series="' + e.idx + '" data-cover="' + cover + '">'
        + '<img data-cover="' + cover + '" data-cover-w="300" alt="">'
        + '<span class="cs-badge">合集 · ' + e.items.length + ' 季</span>'
        + '<span class="name">' + esc(stripSeasonTitleTv(head.title)) + '</span></button>';
    };
    var paintGrid = function () {
      var html = '';
      for (var i = 0; i < entries.length; i++) {
        var e = entries[i];
        html += e.kind === 'series' ? seriesHtml(e, 'casts:' + e.idx) : singleHtml(e.w, 'castw:' + e.idx);
      }
      host.innerHTML = html;
      paintCovers(host);
      var btns = host.querySelectorAll('[data-sid]');
      for (var i2 = 0; i2 < btns.length; i2++) bindWork(btns[i2]);
      var sers = host.querySelectorAll('.cast-series');
      for (var j = 0; j < sers.length; j++) {
        sers[j].onclick = (function (b) { return function () {
          var e = null;
          for (var m = 0; m < entries.length; m++) if (entries[m].kind === 'series' && String(entries[m].idx) === b.dataset.series) e = entries[m];
          if (e) paintSeries(e);
        }; })(sers[j]);
      }
      return host.querySelector('[data-focusable]:not([disabled])');
    };
    /* 展开合集：返回按钮 + 各季（第一季在前），遥控器焦点可进每一项 */
    var paintSeries = function (e) {
      var head = e.items[0].w;
      var html = '<div class="cast-series-head">'
        + '<button type="button" class="cast-series-back" data-focusable data-key="cast:series-back">‹ 返回</button>'
        + '<span>' + esc(stripSeasonTitleTv(head.title)) + ' · 共 ' + e.items.length + ' 季</span></div>'
        + '<div class="cast-series-seasons">';
      for (var n = 0; n < e.items.length; n++) {
        var it = e.items[n];
        var cover = String(it.w.cover || '').replace(/"/g, '&quot;');
        var sid = String(it.w.seriesId || '');
        var title = String(it.w.title || '').replace(/"/g, '&quot;');
        var dis = /^\d+$/.test(sid) ? '' : ' disabled';
        html += '<button type="button" class="cast-work" data-focusable data-key="casts:' + e.idx + ':s' + n + '"'
          + ' data-sid="' + sid + '" data-cover="' + cover + '" data-title="' + title + '"' + dis + '>'
          + '<img data-cover="' + cover + '" data-cover-w="300" alt="">'
          + '<span class="name">第 ' + (it.season || n + 1) + ' 季</span></button>';
      }
      html += '</div>';
      host.innerHTML = html;
      paintCovers(host);
      var back = host.querySelector('.cast-series-back');
      back.onclick = function () { var f = paintGrid(); if (f && castPanel === layer) { state.focusKey = f.dataset.key; focusElement(f, false); } };
      var btns = host.querySelectorAll('[data-sid]');
      for (var i3 = 0; i3 < btns.length; i3++) bindWork(btns[i3]);
      var firstSea = host.querySelector('.cast-series-seasons [data-focusable]:not([disabled])');
      if (firstSea && castPanel === layer) { state.focusKey = firstSea.dataset.key; focusElement(firstSea, false); }
      else if (back && castPanel === layer) { state.focusKey = 'cast:series-back'; focusElement(back, false); }
    };

    var first = paintGrid();
    /* 焦点落在弹窗主体里的第一张可用作品，用户一眼能看到高亮。
       全是禁用项（sid 非数字）时退回面板本身。 */
    if (first && castPanel === layer) { state.focusKey = first.dataset.key; focusElement(first, false); }
    else if (panelEl && castPanel === layer) { state.focusKey = 'cast:panel'; focusElement(panelEl, false); }
  }).catch(function () {
    if (castPanel !== layer) return;
    var host = layer.querySelector('[data-cast-works]');
    if (host) host.innerHTML = '<p class="cast-status">作品加载失败</p>';
    if (panelEl) { state.focusKey = 'cast:panel'; focusElement(panelEl, false); }
  });
}
function closeCastPanel() {
  if (castPanel && castPanel.parentNode) castPanel.parentNode.removeChild(castPanel);
  castPanel = null;
}
function openCastWork(sid, hint) {
  /* 作品就是当前这一季：不该再开一遍详情（那会把刚存的返回栈弄乱），
     只把弹窗焦点落回这张卡即可。 */
  if (state.route === 'detail' && state.detail
      && String(state.detail.id) === String(sid)) {
    state.focusKey = (hint && hint.key) || 'castw:0';
    restoreFocus();
    return;
  }
  /* 从演员/出品方弹窗点作品进新剧：和制作方/相关作品一样是「下一层」。
     先把当前页 + 这张弹窗存进返回栈、把弹窗 park 起来（藏而不删），
     返回时原样铺回、弹窗还开着、焦点回到刚才那张作品卡。 */
  if (state.route === 'detail' && state.detail) {
    keepReturningDetail();
    parkDetailOverlays();
    castReturnKey = (hint && hint.key) || 'castw:0';
  }
  if (typeof openDetail !== 'function') return;
  /* 作品卡上的封面/标题作为 seed：详情接口 cover 常是坏 URL，没 seed 新剧大图+模糊底都黑。 */
  openDetail(sid, hint ? { cover: hint.cover || '', title: hint.title || '' } : null);
}

/* 相关作品排序：和手机端同一套判据。
   1) 同一部剧的其他季排最前，按季号升序；标题里没写「第N季」的那条通常就是第 1 季，
      排在所有带季号的前面。
   2) 其次同 IP（标题主体相同 / 一方包含另一方）。
   3) 最后才是平台推荐。
   以前这里只按 seasonIndex 排，没季号的条目全掉到最后，「这个破盆是宝物」这种
   推荐位就顶到了第一张。 */
var TV_CN_DIGITS = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 };

function relatedBase(title) {
  return String(title || '')
    .replace(/[（(【[]?[全共]?\s*[0-9]{1,4}\s*集[)）】\]]?/g, '')
    .replace(/第\s*[0-9一二三四五六七八九十百]{1,3}\s*[季部期篇]/g, '')
    .replace(/season\s*[0-9]{1,2}/ig, '')
    .replace(/[\s·・:：;；,，.。、!！?？\-—_|/\\"'“”‘’（）()《》【】\[\]…～]/g, '')
    .toLowerCase();
}

function relatedSeason(item) {
  var fromField = Number(item && item.seasonIndex) || 0;
  if (fromField > 0) return fromField;
  var title = String((item && item.title) || '');
  var digits = title.match(/第\s*([0-9]{1,2})\s*[季部期篇]/);
  if (digits) return Number(digits[1]);
  var chinese = title.match(/第\s*([一二三四五六七八九十]{1,3})\s*[季部期篇]/);
  if (!chinese) return 0;
  var text = chinese[1];
  if (text === '十') return 10;
  if (text.length === 1) return TV_CN_DIGITS[text] || 0;
  if (text[0] === '十') return 10 + (TV_CN_DIGITS[text[1]] || 0);
  if (text[1] === '十') return (TV_CN_DIGITS[text[0]] || 0) * 10 + (TV_CN_DIGITS[text[2]] || 0);
  return 0;
}

/* 参演作品归族：剧名主体（剥季号/集数/标点）4 字以上且相同的合成一个合集，
   组内季号升序（第一季在前、旧到新），只有一季的降级为单卡。与手机端同源。 */
function groupCastWorksTv(works) {
  var groups = {};
  var keys = [];
  var entries = [];
  for (var i = 0; i < works.length; i++) {
    var w = works[i];
    var base = relatedBase(w.title);
    if (!base || base.length < 3) { entries.push({ kind: 'single', w: w, idx: i }); continue; }
    /* 归族键取剧名主体前 3 字：开头 3 字相同即同系列，合为一个合集；
       放宽到 3 字后「逆苍生」/「逆苍生第二季」这种短剧名也能归到一起。 */
    var key = base.slice(0, 3);
    if (!groups[key]) { groups[key] = { base: base, items: [], order: i }; keys.push(key); }
    groups[key].items.push({ w: w, season: relatedSeason(w) || 0, idx: i });
  }
  for (var k = 0; k < keys.length; k++) {
    var g = groups[keys[k]];
    if (g.items.length <= 1) { entries.push({ kind: 'single', w: g.items[0].w, idx: g.items[0].idx }); continue; }
    g.items.sort(function (a, b) { return (a.season || 0) - (b.season || 0) || a.idx - b.idx; });
    entries.push({ kind: 'series', base: g.base, items: g.items, idx: g.order });
  }
  entries.sort(function (a, b) { return a.idx - b.idx; });
  return entries;
}

function sameIpBase(a, b) {
  if (!a || !b) return false;
  if (a.indexOf(b) >= 0 || b.indexOf(a) >= 0) return true;
  var shorter = Math.min(a.length, b.length);
  var i = 0;
  while (i < shorter && a.charAt(i) === b.charAt(i)) i++;
  return i >= 4 && i >= shorter * .6;
}

function sortRelatedTv(items, currentTitle) {
  var base = relatedBase(currentTitle || '');
  var rankOf = function (item) {
    var other = relatedBase(item.title);
    if (!other) return 2;
    var sameWork = (base && other === base) || (relatedSeason(item) > 0 && base && sameIpBase(base, other));
    if (sameWork) return 0;
    return sameIpBase(base, other) ? 1 : 2;
  };
  var rows = [];
  for (var i = 0; i < items.length; i++) {
    var item = items[i];
    if (!item) continue;
    /* 同一部剧、又没季号的那条就是这部剧自己（不同 id 的同一部），别占第一张 */
    if (base && relatedBase(item.title) === base && relatedSeason(item) === 0) continue;
    rows.push({ item: item, index: i, rank: rankOf(item) });
  }
  rows.sort(function (a, b) {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.rank === 0) {
      var seasonDiff = relatedSeason(a.item) - relatedSeason(b.item);
      if (seasonDiff) return seasonDiff;
    }
    return a.index - b.index;
  });
  return rows.map(function (row) { return row.item; });
}

/* ---------------- 相关作品：制作方 × 标题 双向筛选后分组 ---------------- */

/* 署名归一：红果里同一家制作方常写成「某某文化」「某某文化传媒有限公司」，
   不削掉这些尾巴，同一家永远对不上、卡片组也就永远聚不起来。 */
function creditFlatten(name) {
  var text = String(name || '').replace(/[\s·・:：;；,，.。、!！?？\-—_|/\\"'“”‘’（）()《》【】\[\]…～]/g, '');
  return text.replace(/(有限责任公司|股份有限公司|有限公司|文化传媒|影视传媒|传媒|影视|文化|工作室)$/g, '').toLowerCase();
}

function itemCredit(item) {
  return {
    author: String((item && (item.author || item.producer || item.name)) || ''),
    mediaId: String((item && item.mediaId) || '')
  };
}

/* 同一个制作方：两边都有 media_id 就严格比 ID（平台给的身份，最准），
   缺一边才退回比署名。两边都拿不到就当不确定，不认。 */
function sameProducer(a, b) {
  var x = itemCredit(a), y = itemCredit(b);
  if (x.mediaId && y.mediaId) return x.mediaId === y.mediaId;
  var ka = creditFlatten(x.author), kb = creditFlatten(y.author);
  if (!ka || !kb) return false;
  return ka === kb || ka.indexOf(kb) >= 0 || kb.indexOf(ka) >= 0;
}

/* 标题是不是同一部：去掉「第N季 / 全N集」后主体相同，或前 4 个字完全一样。
   前一条管《测试》《测试第二季》，后一条管《凡人百世书》和《凡人百世书之百世入道》。 */
function sameSeriesTitle(a, b) {
  var ka = relatedBase(a), kb = relatedBase(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  var shorter = Math.min(ka.length, kb.length), i = 0;
  while (i < shorter && ka.charAt(i) === kb.charAt(i)) i++;
  return i >= 4;
}

/* 卡片组标题：取组里季号最小的那条（没写季号的就是第 1 季），把季号/集数后缀削掉。
   《测试第一季》《测试第二季》→「测试」；《测试》《测试第二季》→ 取无季号那条「测试」。 */
function groupTitleOf(members) {
  var best = null, bestSeason = 999;
  for (var i = 0; i < members.length; i++) {
    var season = relatedSeason(members[i]);
    if (season < bestSeason) { bestSeason = season; best = members[i]; }
  }
  var raw = String((best && best.title) || '');
  var stripped = raw
    .replace(/[（(【\[]?\s*第\s*[0-9一二三四五六七八九十]{1,3}\s*[季部期篇]\s*[)）】\]]?/g, '')
    .replace(/[（(【\[]?\s*[全共]?\s*[0-9]{1,4}\s*集\s*[)）】\]]?/g, '')
    .trim();
  /* 靠「前 4 字相同」并进来的杂牌组：成员基名并不一致，拿第一条的完整标题当组名太长，
     改取公共前缀（≥4 字才认），《聚宝仙盆：A》《聚宝仙盆：B》就归成「聚宝仙盆」。 */
  var bases = {}, varied = false, prefix = String((members[0] && members[0].title) || '');
  for (var i = 0; i < members.length; i++) {
    var key = relatedBase(members[i].title);
    if (!key) continue;
    if (!bases[key]) { bases[key] = 1; if (Object.keys(bases).length > 1) varied = true; }
    var text = String(members[i].title || ''), n = 0;
    while (n < prefix.length && n < text.length && prefix.charAt(n) === text.charAt(n)) n++;
    prefix = prefix.slice(0, n);
  }
  prefix = prefix.replace(/[\s·・:：;；,，.。、!！?？\-—_|\\/"'“”‘’（）()《》【】\[\]…～]+$/, '').trim();
  if (varied && prefix.length >= 4 && prefix.length < stripped.length) return prefix;
  return stripped || raw;
}

/* 两条能不能进同一个卡片组。主判据是「彼此同一制作方」；
   署名两边都没给时（接口没回 author / media_id），只允许「去掉季号后标题完全相等」兜底，
   前 4 字相同不算 —— 那种情况没有制作方信息就不敢并，宁可散着。 */
function mergeableTv(a, b) {
  if (sameProducer(a, b)) return true;
  var x = itemCredit(a), y = itemCredit(b);
  if (x.author || x.mediaId || y.author || y.mediaId) return false;
  return relatedBase(a.title) === relatedBase(b.title);
}

/* 把相关作品重排成「卡片组 + 单卡」：
   1) 彼此同一制作方 且 标题同源、凑够 2 部以上 → 一个卡片组；
   2) 组里有当前这部剧的同制作方成员 → 排最前，其余制作的组排它后面；
   3) 同制作方但凑不成组的 → 单卡，排在组后面；其余平台推荐垫底。
   注意判据是「组内彼此同一制作方」，不是「都跟当前这部剧同一制作方」——
   否则只有当前剧那一族能成组，别的制作方自己那几季全散着。 */
function buildRelatedTv(items, producer) {
  var used = {}, out = [];
  for (var i = 0; i < items.length; i++) {
    if (used[i]) continue;
    var seed = items[i];
    used[i] = true;
    var members = [seed];
    var near = sameProducer(seed, producer);
    for (var j = i + 1; j < items.length; j++) {
      if (used[j]) continue;
      if (!mergeableTv(items[j], seed)) continue;
      if (!sameSeriesTitle(seed.title, items[j].title)) continue;
      used[j] = true;
      members.push(items[j]);
      if (!near && sameProducer(items[j], producer)) near = true;
    }
    if (members.length > 1) {
      members.sort(function (a, b) { return relatedSeason(a) - relatedSeason(b); });
      /* 接口偶尔把同一季回两条（同名同季，封面都一样），不去重角标「全 N 季」就虚高。
         键取「标题基名 + 季号」：AI 真人版基名不同，不会被当成重复吞掉。 */
      var seen = {}, uniq = [];
      for (var k = 0; k < members.length; k++) {
        var dedup = relatedBase(members[k].title) + '|' + relatedSeason(members[k]);
        if (seen[dedup]) continue;
        seen[dedup] = true;
        uniq.push(members[k]);
      }
      members = uniq;
    }
    if (members.length > 1) {
      out.push({
        group: true, title: groupTitleOf(members), count: members.length,
        cover: (members[0] && members[0].cover) || '', items: members, order: i,
        rank: near ? 0 : 1
      });
    } else {
      out.push({ group: false, item: members[0] || seed, order: i, rank: near ? 2 : 3 });
    }
  }
  out.sort(function (a, b) {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.order - b.order;
  });
  return out;
}

function groupCardMarkup(block, index, ns) {
  var key = (ns === 'producer' ? 'pgrp:' : 'grp:') + index;
  return '<button type="button" class="card is-group" data-focusable data-key="' + key + '" data-grp="' + ns + ':' + index + '">'
    + '<span class="art"><img data-cover="' + esc(block.cover || '') + '" data-cover-w="300" alt="">'
    + '<i class="badge is-group">全 ' + block.count + ' 季</i></span>'
    + '<span class="name">' + esc(block.title || '') + '</span></button>';
}

/* 卡片组里那几部：点开一层列表，逐部进详情。样式沿用制作方面板。
   相关作品和制作方面板都用这一层，ns 只决定成员从哪份分组结果里取。 */
var relatedGroup = null;
var groupReturnKey = '';

function openRelatedGroup(index, ns) {
  var blocks = state.detailGroups || [];
  var block = blocks[index];
  if (!block || !block.group) return;
  closeRelatedGroup();
  groupReturnKey = state.focusKey;
  var layer = document.createElement('div');
  layer.id = 'related-group';
  layer.className = 'producer-layer';
  layer.innerHTML = '<section class="producer-panel" role="dialog" aria-modal="true">'
    + '<h2>' + esc(block.title) + '<span class="group-count">全 ' + block.count + ' 季</span></h2>'
    + '<div class="grid producer-grid">'
    + block.items.map(function (item, i) { return cardMarkup(item, i); }).join('')
    + '</div></section>';
  document.body.appendChild(layer);
  relatedGroup = layer;
  paintCovers(layer);
  /* 打开就落第一张封面：落在整块面板上等于「选中了一大块」，按方向键没有参照物 */
  var first = layer.querySelector('.grid [data-focusable]');
  if (first) { state.focusKey = first.dataset.key; focusElement(first, false); }
  else state.focusKey = '';
}

function closeRelatedGroup() {
  if (relatedGroup && relatedGroup.parentNode) relatedGroup.parentNode.removeChild(relatedGroup);
  relatedGroup = null;
}

function closeProducerPanel() {
  /* 叠在上面的系列组一起收：只拆下面这层，组层就成了没有归属的孤层，
     返回键也没有「上一页」可回。 */
  closeRelatedGroup();
  if (producerPanel && producerPanel.parentNode) producerPanel.parentNode.removeChild(producerPanel);
  producerPanel = null;
}

function clock(ms) {
  var total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  var h = Math.floor(total / 3600);
  var m = Math.floor((total % 3600) / 60);
  var s = total % 60;
  var mm = (m < 10 && h > 0 ? '0' : '') + m;
  var ss = (s < 10 ? '0' : '') + s;
  return (h > 0 ? h + ':' + mm : m) + ':' + ss;
}

/* 记住当前页看到哪儿、选中谁 —— 从详情返回时原样还原 */
function rememberRoute() {
  if (!state.route) return;
  state.memory[state.route] = { scrollTop: stage.scrollTop, focusKey: state.focusKey };
}
/* 数据没回来时先挂起；渲染完成后由各 render 函数再调一次 */
function applyPendingRestore() {
  var pending = state.pendingRestore;
  if (!pending) return;
  var all = focusables();
  var target = null;
  for (var i = 0; i < all.length; i++) {
    if (all[i].dataset.key === pending.focusKey) { target = all[i]; break; }
  }
  if (!target) return;                 /* 列表还没出来，等下一次渲染 */
  state.pendingRestore = null;
  focusElement(target, false);
  stage.scrollTop = pending.scrollTop;
}

/* ---------------- 详情页里的「下一层」 ----------------
   详情页点制作方 / 系列组 / 相关作品，进的是另一部剧的详情。以前这种跳转
   不记录来路（route 一直是 detail，detailFrom 还是最初那一页的「首页」），
   按返回就直接掉回首页，中间那两层全丢了。
   现在把当前这页整块存起来（DOM 快照 + 状态 + 还开着的浮层），返回时原地铺回：
   不重新走一遍接口，也不会闪一下白，焦点还停在原来那张卡上。 */
var detailTicket = 0;      /* 在途的详情请求凭这个作废，避免上一页的数据写进这一页 */
var detailBack = [];       /* 详情返回栈，最多留 6 层 */

function keepReturningDetail() {
  if (state.route !== 'detail' || !state.detail) return;
  var overlay = null;
  if (producerPanel || relatedGroup || castPanel) {
    overlay = {
      producer: producerPanel || null,
      group: relatedGroup || null,
      cast: castPanel || null,
      returnKey: groupReturnKey || 'producer',
      groupKey: relatedGroup ? state.focusKey : '',
      castKey: state.focusKey || castReturnKey || 'castw:0'
    };
  }
  detailBack.push({
    html: view.innerHTML,
    scrollTop: stage.scrollTop,
    focusKey: state.focusKey,
    detailFrom: state.detailFrom,
    detail: state.detail,
    progress: state.detailProgress,
    producer: state.detailProducer,
    related: state.detailRelated,
    groups: state.detailGroups,
    /* 演员数据必须一起进快照：进新剧后 loadDetailCast 会把 state.detailCast 覆盖成
       新剧的演员，返回时若不还原，标题出品方按钮与演员卡都会读到错的剧。 */
    castDetail: state.detailCast,
    extrasId: state.detailExtrasId,
    epGroup: state.epGroup,
    overlay: overlay
  });
  if (detailBack.length > 6) {
    var dropped = detailBack.shift();
    dropOverlayNodes(dropped && dropped.overlay);
  }
}

function dropOverlayNodes(overlay) {
  if (!overlay) return;
  if (overlay.producer && overlay.producer.parentNode) overlay.producer.parentNode.removeChild(overlay.producer);
  if (overlay.group && overlay.group.parentNode) overlay.group.parentNode.removeChild(overlay.group);
  if (overlay.cast && overlay.cast.parentNode) overlay.cast.parentNode.removeChild(overlay.cast);
}

/* 浮层先藏着，不摘：返回时要原样露出来。
   变量置空是必须的 —— activeOverlay() 认的是变量，藏着却还认它，
   新的一页就会把焦点全锁在看不见的那层里。
   藏法必须是 visibility 而不是 display:none：display:none 的元素没有几何，
   封面的 IntersectionObserver 会判成「离开视口」把 img.src 摘掉释放位图，
   返回时那几张卡就是空白；visibility:hidden 保留几何，位图一直留着。 */
function parkDetailOverlays() {
  var mark = function (layer) {
    layer.style.visibility = 'hidden';
    /* 遥控器扫焦点时会按几何位置找邻居，藏着但还占位置的卡片会被选中；
       打个标记，focusables() 直接跳过这一层。 */
    layer.setAttribute('data-parked', '1');
    var lit = layer.querySelector('.is-focused');
    if (lit) lit.classList.remove('is-focused');
  };
  if (relatedGroup) { mark(relatedGroup); relatedGroup = null; }
  if (producerPanel) { mark(producerPanel); producerPanel = null; }
  if (castPanel) { mark(castPanel); castPanel = null; }
}

/* 真正离开详情（回首页 / 进播放器 / 开新剧）：藏着的那几层没用了，连节点一起扔掉 */
function dropDetailBack() {
  while (detailBack.length) dropOverlayNodes(detailBack.pop().overlay);
}

function popReturningDetail() {
  var snap = detailBack.pop();
  if (!snap) return false;
  detailTicket++;            /* 刚离开那一页的接口回调就此作废 */
  state.route = 'detail';
  state.detailFrom = snap.detailFrom;
  state.detail = snap.detail;
  state.detailProgress = snap.progress;
  state.detailProducer = snap.producer;
  state.detailRelated = snap.related;
  state.detailGroups = snap.groups;
  state.detailCast = snap.castDetail || null;
  state.detailExtrasId = snap.extrasId;
  state.epGroup = snap.epGroup;
  state.detailLoading = false;
  document.body.classList.add('route-detail');
  view.innerHTML = snap.html;
  stage.scrollTop = snap.scrollTop || 0;
  /* view.innerHTML 只恢复 HTML 结构，paintDetailCast 里 cards[i].onclick 这些
     JS 动态绑定的处理器不会跟着回来 —— 返回后点演员头像没反应就是这个原因。
     用快照里的 detailCast 重画一遍演员区，把 onclick / 头像 / 出品方按钮都重新绑好。 */
  if (state.detailCast) paintDetailCast();
  if (snap.overlay) {
    if (snap.overlay.producer) {
      snap.overlay.producer.style.visibility = '';
      snap.overlay.producer.style.display = '';
      snap.overlay.producer.removeAttribute('data-parked');
      producerPanel = snap.overlay.producer;
    }
    if (snap.overlay.group) {
      snap.overlay.group.style.visibility = '';
      snap.overlay.group.style.display = '';
      snap.overlay.group.removeAttribute('data-parked');
      relatedGroup = snap.overlay.group;
      groupReturnKey = snap.overlay.returnKey || 'producer';
    }
    if (snap.overlay.cast) {
      snap.overlay.cast.style.visibility = '';
      snap.overlay.cast.style.display = '';
      snap.overlay.cast.removeAttribute('data-parked');
      castPanel = snap.overlay.cast;
      castReturnKey = snap.overlay.castKey || 'castw:0';
    }
    /* 焦点回到刚才点开的那一张：系列组 → 组里的卡；演员/出品方弹窗 → 那张作品卡；
       制作方 → producer 按钮。绝不能落回背后详情页。 */
    state.focusKey = snap.overlay.cast ? snap.overlay.castKey
      : snap.overlay.group ? snap.overlay.groupKey : 'producer';
  } else {
    state.focusKey = snap.focusKey;
  }
  /* 整页 + 两层浮层一次补完：分成几次调用会互相重置观察器，
     先调那次观察的封面就没人管了（返回后卡片一片空白就是这么来的）。 */
  paintCovers(document.body);
  /* 焦点按 data-key 在「当前生效的那一层」里找：浮层恢复后 focusables() 只扫浮层，
     找不到就落层里第一张，绝不能落到背后详情页的海报上。 */
  var all = focusables();
  var target = null;
  for (var i = 0; i < all.length; i++) {
    if (all[i].dataset.key === state.focusKey) { target = all[i]; break; }
  }
  if (!target && all.length) target = all[0];
  if (target) focusElement(target, false);
  else restoreFocus();
  /* 浮层开着时不动背景：那层的封面不是本剧的，跟着换会把整页底图换错 */
  if (!snap.overlay) syncBackdropFromFocus();
  return true;
}

function openDetail(id, seedHint) {
  if (id == null) return;
  /* 371 已上线预约点进详情即从预约去除 */
  if (state.route === 'library' && state.libraryTab === 'reservations') {
    var rit = list(state.reservations).filter(function (it) { return String(it.id) === String(id); })[0];
    if (rit && (Number(rit.availableAt) > 0 || Number(rit.notifiedAt) > 0)) {
      api('reservation-remove', { id: String(rit.id), source: rit.source || 'hongguo' }).catch(function () {});
      setReserved(rit.id, rit.source, false);
      state.reservations = list(state.reservations).filter(function (it) { return String(it.id) !== String(rit.id); });
    }
  }
  var ticket = ++detailTicket;
  var wanted = String(id);
  if (state.route !== 'detail') { state.detailFrom = state.route; rememberRoute(); dropDetailBack(); }
  state.route = 'detail';
  state.detail = null;
  state.detailProgress = null;
  state.detailLoading = true;
  state.epGroup = 0;
  state.detailExtrasId = '';
  state.detailProducer = null;
  state.detailRelated = [];
  state.detailGroups = [];
  state.focusKey = 'play';
  stage.scrollTop = 0;
  /* 刚点进来的那张卡片，封面早就解密好了 —— 先铺上，别让背景空着等详情接口。
     详情数据回来后 hydrateCovers 会用正确的封面覆盖一次（通常就是同一张）。
     不能只认 .card.is-focused：搜索页点封面 / 触屏点击时那张卡片未必拿到焦点，
     焦点还可能停在搜索框上，结果 seed 落空 —— 详情封面和那张模糊背景
     就一起黑掉，而首页/榜单因为遥控器按 OK 前卡片已聚焦所以正常。
     优先按被点卡片的 data-id 精确找，取不到再退回聚焦卡片。 */
  var seedCard = document.querySelector('.card[data-id="' + wanted + '"]')
    || document.querySelector('.card.is-focused');
  var seed = seedCard && seedCard.querySelector('.art img');
  /* 网页详情 404 改用 App 详情兜底时后端给不出封面，别把已经渲染好的这张图弄没了。 */
  var seedCover = seed ? (seed.getAttribute('data-cover') || seed.src || '') : '';
  /* 待播 / 已下线的剧后端只能回一集都没有的空壳，标题这类只有卡片上有，先记下来。 */
  var seedTitle = seedCard && seedCard.querySelector('.name') ? seedCard.querySelector('.name').textContent : '';
  if (seedHint && seedHint.cover) seedCover = seedHint.cover;
  if (seedHint && seedHint.title && !seedTitle) seedTitle = seedHint.title;
  applyBackdropMode();
  if (seed && seed.src) setBackdrop(seed.src, seed.getAttribute('data-cover'));
  else if (seedCover) {
    /* 没有现成的 img.src 时，走解密管线把封面解出来再铺背景 */
    cover(seedCover, 300).then(function (decoded) {
      if (ticket === detailTicket && state.route === 'detail' && decoded) setBackdrop(decoded, seedCover);
    }).catch(function () { });
  }
  renderDetail();
  api('detail', { id: wanted }).then(function (data) {
    /* 这一页已经被换掉了（在下一页按了返回、快照都铺回来了），
       迟到的详情不许再整页重画一次 —— 否则返回键看着像没生效。 */
    if (ticket !== detailTicket || state.route !== 'detail') return;
    /* v0.31.120 修复：本地 v5 链路后详情接口返回的 cover 常是「非空但加载不出来」的
       坏 URL，只判断 !data.cover 兜不住（手机端 v0.31.118 同病已修）。点进来那张卡片
       的封面是已经解密好的可靠值，只要它存在就无条件盖掉详情接口的 cover。 */
    if (data && seedCover) data.cover = seedCover;
    if (data && !data.cover) data.cover = seedCover;
    if (data && !data.title) data.title = seedTitle || '剧集';
    state.detail = data;
    state.detailLoading = false;
    renderDetail();
    return api('bookmark-state', { id: wanted }).catch(function () { return false; });
  }).then(function (saved) {
    if (ticket !== detailTicket || state.route !== 'detail') return;
    if (state.detail) {
      state.detail.bookmarked = !!saved;
      paintDetailStatus();
    }
  }).catch(function (error) {
    if (ticket !== detailTicket || state.route !== 'detail') return;
    state.detailLoading = false;
    view.innerHTML = '<p class="empty">打开失败：' + esc(error.message || '网络异常') + '</p>';
  });
  /* 上次看到哪集哪一秒：拿到来就把按钮换成「继续播放」。
     注意以前这里要求 state.detail 已经到货，本地进度通常比详情接口先回来，
     结果进度被直接丢掉 —— 电视端详情页因此永远显示「立即播放」。 */
  api('latest-progress', { id: wanted }).then(function (progress) {
    if (ticket !== detailTicket || state.route !== 'detail') return;
    state.detailProgress = progress || null;
    if (state.detail && String(state.detail.id) === wanted) paintDetailStatus();
  }).catch(function () { });
}

/* ---------------- 动作 ---------------- */
function play(detail, episode, restart, position) {
  if (!detail || !detail.id) return;
  var episodes = list(detail.episodes);
  var item = { id: detail.id, title: detail.title, cover: detail.cover };
  api('open-player', {
    item: item,
    detail: detail,
    episodes: episodes,
    queue: [item],
    index: 0,
    group: '',
    episode: episode || 1,
    restart: !!restart,
    /* 投屏时手机已经播到第几秒，电视从同一位置接上；普通起播传 0 */
    position: Math.max(0, Number(position) || 0)
  }).catch(function (error) { toast(error.message || '无法播放', true); });
}

/* 手机投屏：原生轮询拿到 cast 指令后调这里。
   详情/选集/连播全部走上面 play()，不另起一套播放逻辑。 */
window.hgTvCast = function (cmd) {
  if (!cmd) return;
  var id = String(cmd.seriesId || '');
  var episode = Number(cmd.episode) || 1;
  var position = Number(cmd.position) || 0;
  if (!id) return;
  closeRail();
  if (themePanel) themePanel.hidden = true;
  if (accountPanel) accountPanel.hidden = true;
  state.detailFrom = state.route === 'detail' ? state.detailFrom : 'home';
  /* 手机推过来的是「新开一页」：栈里旧的详情层不再有来路 */
  detailTicket++;
  dropDetailBack();
  state.route = 'detail';
  state.detail = null;
  state.detailProgress = null;
  state.epGroup = Math.floor((episode - 1) / EP_PAGE);
  state.focusKey = 'play';
  stage.scrollTop = 0;
  clearTopline();
  applyBackdropMode();
  view.innerHTML = '<p class="empty">正在接收手机投屏…</p>';
  api('detail', { id: id }).then(function (data) {
    if (!data) throw new Error('没有取到剧集信息');
    if (state.route !== 'detail') return;
    /* 投屏进详情和点卡片进详情（openDetail）唯一的区别就是没有那张已解密的卡片可 seed。
     * 但手机投屏指令里带了 cover（PlayerActivity 把 currentItem.cover 一起推过来），
     * 用它盖掉详情接口那张「非空但加载不出来」的坏 URL —— 否则播完返回详情页
     * 海报是空的，而搜索进来有封面（搜索卡片 seed 了），表现就是「投屏回来没图」。
     * 两条分支都兜：接口没给 cover，或给了坏 cover，一律优先用手机推来的可靠值。 */
    var castCover = String(cmd.cover || '');
    if (castCover) data.cover = castCover;
    if (!data.title) data.title = String(cmd.title || '剧集');
    state.detail = data;
    renderDetail();
    play(data, episode, false, position);
  }).catch(function (error) {
    toast('投屏失败：' + ((error && error.message) || '网络异常'), true);
    go('home');
  });
};
function toggleBookmark() {
  var data = state.detail;
  if (!data || !data.id) return;
  var next = !data.bookmarked;
  api('bookmark', { id: String(data.id), saved: next, title: data.title || '', cover: normalizeCoverUrl(data.cover || ''),
    upcoming: !list(data.episodes).length,
    schedulePublishTime: Number(data.schedulePublishTime) || 0,
    episodeLabel: data.episodeLabel || data.badge || '' }).then(function () {
    data.bookmarked = next;
    paintDetailStatus();
    toast(next ? '已收藏' : '已取消收藏');
  }).catch(function (error) { toast(error.message || '操作失败', true); });
}

/* ---------------- 剧集预约（账号级，跟手机/电脑/web 同一份后端数据） ----------------
   还没上线的剧详情页按钮变「立即预约」；点一下写到后端账号里。
   上线检测由后端统一跑，命中后通过 window.hgReservationReady 推一个右上角气泡，
   焦点自动锁到「立即播放」，按 OK 直接播；7 秒不操作自动收起。 */
function reservationKey(source, id) {
  return String(source || state.source || 'hongguo') + '|' + String(id);
}
function isReserved(id, source) { return !!state.reserved[reservationKey(source, id)]; }
function setReserved(id, source, on) {
  state.reserved[reservationKey(source, id)] = !!on;
}
function loadReservations() {
  return api('reservation-list').then(function (data) {
    var items = (data && data.items) || [];
    var next = {};
    for (var i = 0; i < items.length; i++) {
      next[reservationKey(items[i].source, items[i].id)] = true;
    }
    state.reserved = next;
    if (state.route === 'detail') paintDetailStatus();
    return items;
  }).catch(function () { return []; });
}
/* 374 TV 预约下载：只发起，目标不含本机/电视，无合并勾选 */
function closeReserveDownload() {
  if (reserveDlPanel && reserveDlPanel.parentNode) {
    reserveDlPanel.parentNode.removeChild(reserveDlPanel);
  }
  reserveDlPanel = null;
  state.focusKey = 'reserve-download';
  restoreFocus();
}
function reserveDlLayer(title, inner) {
  if (reserveDlPanel && reserveDlPanel.parentNode) {
    reserveDlPanel.parentNode.removeChild(reserveDlPanel);
  }
  var layer = document.createElement('div');
  layer.id = 'reserve-download-layer';
  layer.className = 'season-layer';
  layer.innerHTML = '<section class="season-pop ep-card" role="dialog" aria-modal="true">'
    + '<h2>' + esc(title) + '</h2>' + inner + '</section>';
  document.body.appendChild(layer);
  reserveDlPanel = layer;
  var first = layer.querySelector('[data-focusable]');
  if (first) { state.focusKey = first.dataset.key; focusElement(first, false); }
}
function openReserveDownload() {
  var data = state.detail;
  if (!data || !data.id) return;
  if (!state.account || !state.account.loggedIn) {
    toast('预约下载需要登录并连接后端（后端每小时监控上线）', true);
    return;
  }
  var isAdmin = state.account.role === 'admin';
  var opts = [
    ['nas', '下载到 NAS', isAdmin ? '' : '仅管理员可用'],
    ['desktop', '下载到电脑', ''],
    ['device', '下载到其他设备', ''],
    ['remote', '下载到远程服务器', '']
  ];
  reserveDlLayer('预约下载全集 · 上线后自动下载',
    '<p class="reserve-dl-note">后端每小时监控上线，需保持后端在线；电视本身不下载</p>'
    + '<div class="season-grid ep-card-grid" style="grid-template-columns:repeat(2,minmax(0,1fr))">'
    + opts.map(function (o) {
      return '<button type="button" class="season-item ep-option" data-focusable'
        + ' data-key="rdl:' + o[0] + '" data-rdl-pick="' + o[0] + '"'
        + (o[0] === 'nas' && !isAdmin ? ' disabled' : '') + '><strong>' + o[1] + '</strong>'
        + (o[2] ? '<small>' + o[2] + '</small>' : '') + '</button>';
    }).join('') + '</div>');
}
function openReserveDlDevices(kind) {
  reserveDlLayer('选择设备', '<p class="reserve-dl-note">正在读取设备列表…</p>');
  api('download-targets').then(function (data) {
    reserveDlDevices = list(data && data.devices);
    reserveDlStorages = list(data && data.storages);
    /* 电视剔除：TV/老 TV 不出现下载目标 */
    var devices = reserveDlDevices.filter(function (d) {
      return kind === 'desktop' ? String(d.platform) === 'desktop'
        : (String(d.platform) !== 'desktop' && String(d.platform) !== 'tv');
    });
    if (!devices.length) {
      reserveDlLayer('选择设备', '<p class="reserve-dl-note">没有可用的'
        + (kind === 'desktop' ? '电脑' : '其他设备')
        + '，在另一端登录同一账号后重试</p>');
      return;
    }
    reserveDlLayer('选择设备',
      '<div class="season-grid ep-card-grid" style="grid-template-columns:repeat(2,minmax(0,1fr))">'
      + devices.map(function (d) {
        return '<button type="button" class="season-item ep-option" data-focusable'
          + ' data-key="rdl-dev:' + esc(d.id) + '" data-rdl-device="' + esc(d.id)
          + '"><strong>' + esc(d.name || '未命名设备')
          + (d.platform === 'desktop' ? (d.os === 'linux' ? ' · Linux' : d.os === 'win32' ? ' · Windows' : ' · 电脑') : '')
          + '</strong><small>'
          + (d.online ? '在线' : '离线 · 上线后自动开始') + '</small></button>';
      }).join('') + '</div>');
  }).catch(function (error) {
    toast(error.message || '读取设备列表失败', true);
    closeReserveDownload();
  });
}
function openReserveDlStorages() {
  reserveDlLayer('选择远程服务器', '<p class="reserve-dl-note">正在读取…</p>');
  api('download-targets').then(function (data) {
    reserveDlStorages = list(data && data.storages);
    if (!reserveDlStorages.length) {
      reserveDlLayer('选择远程服务器',
        '<p class="reserve-dl-note">还没有远程服务器，请先在手机/电脑端添加</p>');
      return;
    }
    reserveDlLayer('选择远程服务器',
      '<p class="reserve-dl-note">远程服务器不支持合并勾选（内部合并后上传）</p>'
      + '<div class="season-grid ep-card-grid" style="grid-template-columns:repeat(2,minmax(0,1fr))">'
      + reserveDlStorages.map(function (s) {
        return '<button type="button" class="season-item ep-option" data-focusable'
          + ' data-key="rdl-st:' + esc(s.id) + '" data-rdl-storage="' + esc(s.id)
          + '"><strong>' + esc(s.name || '远程服务器') + '</strong></button>';
      }).join('') + '</div>');
  }).catch(function (error) {
    toast(error.message || '读取远程服务器失败', true);
    closeReserveDownload();
  });
}
function submitReserveDownload(target) {
  var data = state.detail;
  if (!data || !data.id) return;
  api('reservation-download', {
    id: String(data.id), source: state.source || data.source || 'hongguo',
    title: data.title || '', cover: data.cover || '',
    seasonIndex: seasonNumberOf(data) || 0,
    albumId: String(data.albumId || ''),
    episodeLabel: data.episodeLabel || data.badge || '',
    schedulePublishTime: Number(data.schedulePublishTime) || 0,
    subInfo: data.subInfo || '', subscribeNum: Number(data.subscribeNum) || 0,
    target: target,
    mergeAfterDownload: false, deleteEpisodesAfterMerge: false
  }).then(function (result) {
    setReserved(data.id, state.source || data.source, true);
    closeReserveDownload();
    paintDetailStatus();
    toast((result && result.message) || '已预约下载全集，上线后自动下载');
  }).catch(function (error) {
    toast('预约下载失败：' + (error.message || '操作失败'), true);
  });
}
function toggleReservation() {
  var data = state.detail;
  if (!data || !data.id) return;
  var source = state.source || data.source || 'hongguo';
  var next = !isReserved(data.id, source);
  var action = next ? 'reservation-add' : 'reservation-remove';
  /* 多传季号/album/集数标签供后端对季检测，取不到传 0/空不报错。 */
  api(action, {
    id: String(data.id), source: source,
    title: data.title || '', cover: data.cover || '',
    seasonIndex: seasonNumberOf(data) || 0,
    albumId: String(data.albumId || ''),
    episodeLabel: data.episodeLabel || data.badge || '', schedulePublishTime: Number(data.schedulePublishTime)||0, subInfo: data.subInfo||'', subscribeNum: Number(data.subscribeNum)||0
  }).then(function () {
    setReserved(data.id, source, next);
    paintDetailStatus();
    toast(next ? '已预约，上线后自动提醒你' : '已取消预约');
  }).catch(function (error) { toast(error.message || '操作失败', true); });
}

/* 确认制：check 回的是「已上线未提醒」，气泡真正展示后才 ack 写 notifiedAt；
   没展示到（排队中/展示失败）不确认，下次 check 还会再回。ack 失败静默，
   最多下次再提醒一次，不丢。 */
function ackReservation(item) {
  api('reservation-ack', {
    items: [{ id: String(item.id), source: item.source || state.source || 'hongguo' }]
  }).catch(function () { });
}
/* 上线气泡：右上角弹出，焦点锁到「立即播放」。多个剧排队，一次一个。 */
var reserveNotice = null;
var reserveTimer = 0;
var reserveQueue = [];
function activeReserveNotice() {
  if (reserveNotice && document.body && document.body.contains(reserveNotice)) return reserveNotice;
  return null;
}
function closeReserveNotice() {
  clearTimeout(reserveTimer);
  if (reserveNotice && reserveNotice.parentNode) reserveNotice.parentNode.removeChild(reserveNotice);
  reserveNotice = null;
  if (reserveQueue.length) {
    setTimeout(function () { showReserveNotice(reserveQueue.shift()); }, 300);
  }
}
function showReserveNotice(item) {
  if (!item || !item.id) return;
  if (activeReserveNotice()) { reserveQueue.push(item); return; }
  clearTimeout(reserveTimer);
  var layer = document.createElement('div');
  layer.className = 'reserve-notice';
  layer.setAttribute('role', 'dialog');
  layer.innerHTML = '<div class="reserve-card">'
    + '<div class="reserve-kicker">预约提醒</div>'
    + '<h2>您预约的剧已上线</h2>'
    + '<p class="reserve-title">' + esc(item.title || '剧集') + '</p>'
    + '<p class="reserve-sub">立即播放</p>'
    + '<div class="reserve-actions">'
    + '<button type="button" class="btn primary" data-focusable data-key="reserve:play" data-reserve-play="1">立即播放</button>'
    + '<button type="button" class="btn" data-focusable data-key="reserve:close" data-reserve-close="1">知道了</button>'
    + '</div></div>';
  layer.__item = item;
  document.body.appendChild(layer);
  reserveNotice = layer;
  state.focusKey = 'reserve:play';
  var play = layer.querySelector('[data-reserve-play]');
  if (play) focusElement(play, false);
  /* 7 秒没操作自动消失，焦点交还页面 */
  reserveTimer = setTimeout(function () { closeReserveNotice(); }, 7000);
  /* 真正挂上 DOM 才算展示：这时才确认并清本地预约标记，展示失败不 ack。 */
  if (activeReserveNotice() === layer) {
    setReserved(item.id, item.source, false);
    ackReservation(item);
  }
}
/* 后端/桥接推送上线剧（原生轮询调用，或前端启动检测后调用） */
window.hgReservationReady = function (items) {
  if (!items || !items.length) return;
  /* 未确认的下次 check 会再回，与正在展示/已排队的同 id+源去重，别重复弹同一条；
     本地预约标记等真正展示 ack 时再清。 */
  var seen = {};
  var current = activeReserveNotice();
  if (current && current.__item) seen[reservationKey(current.__item.source, current.__item.id)] = true;
  for (var q = 0; q < reserveQueue.length; q++) {
    seen[reservationKey(reserveQueue[q].source, reserveQueue[q].id)] = true;
  }
  for (var i = 0; i < items.length; i++) {
    if (!items[i] || !items[i].id || seen[reservationKey(items[i].source, items[i].id)]) continue;
    seen[reservationKey(items[i].source, items[i].id)] = true;
    reserveQueue.push(items[i]);
  }
  if (!activeReserveNotice() && reserveQueue.length) showReserveNotice(reserveQueue.shift());
};
function playReserved(item) {
  closeReserveNotice();
  if (!item || !item.id) return;
  var seedHint = { cover: item.cover || '', title: item.title || '' };
  openDetail(item.id, seedHint);
  var ticket = detailTicket;
  /* 详情一到就起播第 1 集：预约的意义就是「上线了赶紧看」。 */
  var poll = setInterval(function () {
    if (ticket !== detailTicket || state.route !== 'detail') { clearInterval(poll); return; }
    if (state.detail && !state.detailLoading) {
      clearInterval(poll);
      if (list(state.detail.episodes).length) play(state.detail, 1, false);
    }
  }, 120);
  setTimeout(function () { clearInterval(poll); }, 8000);
}

/* ---------------- 路由 ---------------- */
function setActiveNav(tab) {
  /* 侧栏已下线，这里选不到任何 .rail-item；函数留着是因为 go() 每页都调一次，
     将来抽屉若要回来，只要把标记补上就还能亮 */
  var items = document.querySelectorAll('.rail-item');
  for (var i = 0; i < items.length; i++) {
    items[i].classList.toggle('is-active', items[i].dataset.nav === tab);
  }
}

/* restore=true：从详情返回，用离开时记下的滚动位置与焦点。
   以前每次回首页都 scrollTop=0 + 焦点归位首页图标，翻了几十张海报再回来
   等于白翻。 */
function go(tab, restore) {
  if (tab === 'adult' || tab === 'category') tab = 'home';   /* 剧场已并进首页 */
  closeRail();
  /* 换页了：详情返回栈里那几层再也回不去，藏着的浮层节点一并扔掉，
     在途的详情请求也作废（否则晚到一帧就把新页面重画回详情）。 */
  detailTicket++;
  dropDetailBack();
  document.body.classList.remove('route-detail');   /* 离开详情：顶栏重新出现 */
  resetFirstScreen();   /* 首页/我的才需要顶部留白，切页先复位 */
  var mem = (restore && state.memory[tab]) ? state.memory[tab] : null;
  state.pendingRestore = mem ? { scrollTop: mem.scrollTop || 0, focusKey: mem.focusKey || '' } : null;
  if (!mem) stage.scrollTop = 0;
  if (tab === 'home') {
    state.route = 'home';
    state.focusKey = mem ? mem.focusKey : '';
    setActiveNav('home'); renderHome();
    if (!state.feed) loadFeed(state.feedId || categoryList()[0][0], true, false);
  } else if (tab === 'search') {
    state.route = 'search';
    state.focusKey = mem ? mem.focusKey : 't9:5';
    setActiveNav('search'); renderSearch();
  } else if (tab === 'library') {
    state.route = 'library';
    state.focusKey = mem ? mem.focusKey : ('tab:' + state.libraryTab);
    setActiveNav('library'); renderLibrary();
    loadLibrary();
    if (state.libraryTab === 'nas') loadNas();
    if (state.libraryTab === 'reservations') loadReservationList();
  }
  applyBackdropMode();
  applyPendingRestore();
}

function renderHomeOr() {
  if (state.route === 'library') renderLibrary();
  else if (state.route === 'home') renderHome();
}

/* ---------------- 遥控器 ---------------- */
window.veyraTvKey = function (code) {
  var focused = document.querySelector('.is-focused');
  var typing = document.activeElement && document.activeElement.tagName === 'INPUT';
  if (typing) return;   /* 输入中把按键交还给系统 IME */

  /* 浮层开着、焦点却还停在背后的详情页（面板刚打开的那几百毫秒，层里一张卡都没有）：
     这一下按键必须先把焦点收回层里，不能落到背后的播放按钮上 ——
     否则按确定就是「继续播放」，看着像面板没打开。 */
  var overlay = activeOverlay();
  if (overlay && (!focused || !overlay.contains(focused))) {
    var inLayer = focusables();
    if (!inLayer.length) return;   /* 层里还在加载：这一次按键直接吃掉 */
    focusElement(inLayer[0], false);
    return;
  }

  /* ---- 九宫格 T9 输入拦截（搜索页上半屏三卡）----
     扇形默认关闭：方向键交给全局 move() 正常切数字键/切卡片，只有 OK 展开扇形。
     扇形展开后：方向键选字母（高亮扇区），OK 输入并收起，返回收起不输入。 */
  if (state.route === 'search' && !overlay) {
    var t9i = t9FocusInfo();
    if (t9i) {
      var isOK = (code === 23 || code === 66 || code === 160);
      var dirOf = { 19: 'up', 20: 'down', 21: 'left', 22: 'right' };
      if (t9i.type === 'key') {
        /* 用真实焦点键 t9i.n 判断，不能用 state.t9.focusKey（它可能停在 5） */
        var curN = t9i.n;
        var k = t9KeyOf(curN);
        /* 删除 / 清空键：按 OK 直接执行，不弹扇形；方向键照常导航 */
        if (k.action) {
          if (isOK) {
            if (k.action === 'del') t9Backspace();
            else if (k.action === 'clr') t9Clear();
            return;
          }
          /* 方向键落到下面的 move() 做正常导航 */
        } else {
          var ls = t9Letters(curN);
          var dirs = t9FanDirs(ls.length);
          if (state.t9.fanOpen) {
            /* 扇形开着：方向键=直接把该方向的字母上屏（不用先选中再按确定）；
               OK=输入中心圆里的数字本身；按了没字母的方向就收起扇形。 */
            if (dirOf[code]) {
              var idx = dirs.indexOf(dirOf[code]);
              if (idx >= 0 && idx < ls.length) {
                state.t9.fanOpen = false;
                t9Input(ls[idx]); t9AfterInput();
              } else {
                state.t9.fanOpen = false; updateT9Panels();
              }
              return;
            }
            if (isOK) {
              state.t9.fanOpen = false;
              t9Input(curN); t9AfterInput();
              return;
            }
          } else {
            /* 扇形关着：OK 展开（中心数字默认选中）；方向键不拦截，落到 move() 导航 */
            if (isOK) {
              state.t9.focusKey = curN;   /* 同步真实焦点，供扇形绘制/键盘定位 */
              state.t9.fanOpen = true;
              state.t9.fanIdx = -1;
              updateT9Panels();
              return;
            }
          }
        }
      } else if (t9i.type === 'cand') {
        if (isOK) { t9PickCand(t9i.i); return; }
      }
    }
  }

  /* 参数行上左右 = 调值（不是移焦点）。长按会连发，正好用来快速拖到底。
     上下仍然走 move()，所以「一行行翻、左右微调」是同一套手感。 */
  var tuneKey = focused && focused.getAttribute ? focused.getAttribute('data-tune') : null;
  if (tuneKey && (code === 21 || code === 22)) {
    adjustTune(tuneKey, code === 22 ? 1 : -1);
    return;
  }

  if (code === 19) move('up');
  else if (code === 20) move('down');
  else if (code === 21) move('left');
  else if (code === 22) move('right');
  else if (code === 23 || code === 66 || code === 160) {
    if (focused) {
      /* 搜索框：OK 进输入态，把方向键交还给系统，否则软键盘里没法选字 */
      if (focused.classList.contains('search-box')) {
        var input = document.getElementById('search-input');
        if (input) {
          try { window.AndroidHost.setTvCapture(false); } catch (error) { }
          input.focus();
          /* 老电视 WebView 的 input.focus() 不弹软键盘，原生补一刀显式调起 IME。
             新内核会自动弹，这里 showSoftKeyboard 幂等，重复调无害。 */
          try { window.AndroidHost.showSoftKeyboard && window.AndroidHost.showSoftKeyboard(); } catch (error) { }
          return;
        }
      }
      /* 登录页账号密码输入框：OK 进输入态，把方向键交还系统软键盘。
         data-focusable 在 .gate-field 包装上，input 在里面 —— 这里显式 focus 内部 input，
         和搜索框同一条路；onblur 时再 setTvCapture(true) 把方向键收回来。 */
      if (focused.classList && focused.classList.contains('gate-field')) {
        var fieldInput = focused.querySelector('input');
        if (fieldInput) {
          try { window.AndroidHost.setTvCapture(false); } catch (error) { }
          try { fieldInput.focus({ preventScroll: true }); } catch (error) { try { fieldInput.focus(); } catch (e2) { } }
          try { window.AndroidHost.showSoftKeyboard && window.AndroidHost.showSoftKeyboard(); } catch (error) { }
          return;
        }
      }
      focused.click();
    }
  }
};

window.hgBack = function () {
  if (t9HandleBack()) return true;   /* 九宫格输入中：收起扇形 */
  if (activeReserveNotice()) { closeReserveNotice(); return true; }
  if (reserveDlPanel) { closeReserveDownload(); return true; }
  if (epMenu) { closeEpMenu(); return true; }
  /* 系列组是叠在制作方面板上面的一层：必须先收它。
     原来先判制作方面板，按一次返回就把底下那层拆了、上面这层还挂在屏幕上，
     焦点只能在组里乱跳（看着像「卡一下回到第一张封面」），再按一次就直接掉回详情页。 */
  if (relatedGroup) { closeRelatedGroup(); state.focusKey = groupReturnKey || 'producer'; restoreFocus(); return true; }
  if (producerPanel) { closeProducerPanel(); state.focusKey = 'producer'; restoreFocus(); return true; }
  if (castPanel) { closeCastPanel(); state.focusKey = castReturnKey || 'cast:0'; restoreFocus(); return true; }
  if (otpPanel && !otpPanel.hidden) {
    closeOtp();
    if (accountPanel) { accountPanel.hidden = false; showAccountPage('privacy'); }
    state.focusKey = 'acct:mode'; restoreFocus(); return true;
  }
  if (sourcePanel && !sourcePanel.hidden) { closeSourcePanel(); return true; }
  if (proxyPanel && !proxyPanel.hidden) { closeProxy(); return true; }
  if (themePanel && !themePanel.hidden) { closeTheme(); return true; }
  if (updateLayer && !updateLayer.hidden) { closeUpdatePanel(); return true; }
  /* 焦点还在输入框里（软键盘已唤起）：返回键第一下只做「退出输入态」——
     blur + 把方向键控制权还给 TV 焦点系统。必须放在下面登录页拦截之前，
     否则登录页输完账号按返回，会被当成「弹退出确认」直接 return false，
     输入框一直不 blur，typing=true 把上下键全吃掉：光标卡在最后一个字母
     后面闪，切不到密码框也切不到登录按钮 —— 用户报的就是这个死循环。 */
  var active = document.activeElement;
  if (active && active.tagName === 'INPUT') {
    active.blur();
    try { window.AndroidHost.setTvCapture(true); } catch (error) { }
    return true;   /* 收键盘这一下不算退出，再按一次才弹确认 */
  }
  /* 没登录就停在登录页：返回直接交给原生弹退出确认，不能靠返回键绕过去 */
  if (!loginLayer.hidden) return false;
  if (accountPanel && !accountPanel.hidden) {
    var privacyBox = document.getElementById('privacy-box');
    if (privacyBox && !privacyBox.hidden) { closePrivacy(); return true; }
    closeAccount();
    return true;
  }
  /* 侧栏是临时呼出的：开着的时候先按返回 = 收回去，不是退页面 */
  if (railOpen()) { leaveRail(); return true; }
  if (state.route === 'detail') {
    /* 从详情页浮层点进来的另一部剧：先退回到上一层那一页，
       而不是一路跳回首页（那两层全丢）。 */
    if (popReturningDetail()) return true;
    var back = state.detailFrom || 'home';
    state.route = back;
    state.focusKey = '';
    go(back === 'search' ? 'search' : back === 'library' ? 'library' : back === 'category' ? 'adult' : 'home', true);
    return true;
  }
  if (state.route !== 'home') { go('home'); return true; }
  return false;
};

/* ---------------- 事件 ---------------- */
document.addEventListener('click', function (event) {
  var target = event.target;
  if (!target || !target.closest) return;

  /* ---- 平板触摸：搜索页九宫格点击 ----
     电视端这些交互全靠遥控器按键（veyraTvKey），click 委托原来没有 t9 分支，
     平板上点数字/字母/删除/清空一律 fall through、什么都不会发生。这里把同一套
     逻辑映射到点击：点数字键=展开扇形（等同 OK），点扇形字母/中心圆=上屏，
     点删除/清空=直接执行（等同 OK），点候选=两阶段搜索。 */
  if (state.route === 'search' && !activeOverlay()) {
    /* 扇形字母：点扇区或字母直接上屏（等同遥控器按该方向键） */
    var fanLetter = target.closest('[data-fan-i]');
    if (fanLetter && state.t9.fanOpen) {
      var fi = parseInt(fanLetter.getAttribute('data-fan-i'), 10);
      var fn = state.t9.focusKey;
      var fls = t9Letters(fn);
      if (fls[fi]) { state.t9.fanOpen = false; t9Input(fls[fi]); t9AfterInput(); }
      return;
    }
    /* 扇形中心圆：点它输入数字本身（等同遥控器按 OK） */
    var fanCenter = target.closest('[data-fan-center]');
    if (fanCenter && state.t9.fanOpen) {
      state.t9.fanOpen = false;
      t9Input(state.t9.focusKey); t9AfterInput();
      return;
    }
    /* 数字键 / 删除 / 清空 */
    var t9key = target.closest('.t9-key[data-key^="t9:"]');
    if (t9key) {
      var kn = t9key.getAttribute('data-key').slice(3);   /* '5' / 'del' / '0' / 'clr' */
      var kk = t9KeyOf(kn);
      focusElement(t9key, true);            /* 高亮跟随点击，并记 state.focusKey=t9:kn */
      state.t9.focusKey = kn;               /* 扇形以被点键为圆心绘制 */
      if (kk.action === 'del') { t9Backspace(); return; }
      if (kk.action === 'clr') { t9Clear(); return; }
      state.t9.fanOpen = true;              /* 数字键：展开扇形，中心默认选中 */
      state.t9.fanIdx = -1;
      updateT9Panels();
      return;
    }
    /* 候选标题：点它走两阶段搜索（等同遥控器在候选上按 OK） */
    var t9cand = target.closest('.t9-cand[data-key^="t9cand:"]');
    if (t9cand) {
      t9PickCand(parseInt(t9cand.getAttribute('data-key').slice(7), 10));
      return;
    }
  }

  /* 平板上没有返回键：点弹窗外的空白就收起来，不用再去找「关闭」。
     只认遮罩本身（点面板内的空白不算），避免刚打开就被关掉。 */
  if (epMenu && target.id === 'ep-menu') { closeEpMenu(); return; }
  var epToggle = target.closest('[data-ep-menu]');
  if (epToggle) { epMenu ? closeEpMenu() : openEpMenu(); return; }
  if (producerPanel && target.id === 'producer') { closeProducerPanel(); state.focusKey = 'producer'; restoreFocus(); return; }
  if (relatedGroup && target.id === 'related-group') { closeRelatedGroup(); state.focusKey = groupReturnKey || 'producer'; restoreFocus(); return; }
  /* 平板触摸：演员/出品方作品面板没有返回按钮，点面板外的遮罩关掉。
     只认遮罩本身（点面板内空白不算），跟制作方/合集面板同一套。 */
  if (castPanel && target.id === 'cast-detail') { closeCastPanel(); state.focusKey = castReturnKey || 'cast:0'; restoreFocus(); return; }
  var producerBtn = target.closest('[data-producer]');
  if (producerBtn) {
    /* 复用演员详情弹窗：出品方作为 cast 里的一员，点开看它的简介 + 作品。
       作品走 cast-works（uid/encId），与手机端 showActorDetail 同一套。 */
    var pci = producerBtn.getAttribute('data-cast-i');
    var entry = detailProducerEntry();
    var idx = pci !== null ? Number(pci) : (entry ? entry.index : -1);
    if (idx >= 0 && state.detailCast && list(state.detailCast.actors)[idx]) openCastPanel(idx);
    /* cast 还没到/没出品方时按钮本就不会渲染（producerChipHtml 无 entry 返回空），
       这里不再兜底调旧制作方接口。 */
    return;
  }
  if (accountPanel && !accountPanel.hidden && target.id === 'account') { closeAccount(); return; }
  if (themePanel && !themePanel.hidden && target.id === 'theme') { closeTheme(); return; }
  if (sourcePanel && !sourcePanel.hidden && target.id === 'source') { closeSourcePanel(); return; }
  if (proxyPanel && !proxyPanel.hidden && target.id === 'proxy') { closeProxy(); return; }

  /* 右上角「设置」：原来点左下角头像开的那个账号面板（主题 / 私密 / 更新 / 退出）。
     搜索、最近两颗按钮带 data-nav，走下面的 go() 路由，跟原来侧栏里
     那两颗图标是同一套，页面逻辑一行没改。 */
  if (target.closest('#tool-settings')) { openAccount(); return; }

  var nav = target.closest('[data-nav]');
  if (nav) { go(nav.dataset.nav); return; }

  var chip = target.closest('[data-chip]');
  if (chip) { loadFeed(chip.dataset.chip, true); return; }

  var epGroup = target.closest('[data-epgroup]');
  if (epGroup) {
    state.epGroup = Number(epGroup.dataset.epgroup) || 0;
    closeEpMenu(true);
    paintEpisodeBlock(true);
    return;
  }

  var filter = target.closest('[data-filter]');
  if (filter) {
    state.search.filter = filter.dataset.filter;
    state.focusKey = 'filter:' + state.search.filter;
    renderSearch();
    return;
  }

  var tab = target.closest('[data-tab]');
  if (tab) {
    state.libraryTab = tab.dataset.tab;
    state.focusKey = 'tab:' + state.libraryTab;
    renderLibrary();
    if (state.libraryTab === 'nas') loadNas();
    if (state.libraryTab === 'reservations') loadReservationList();
    return;
  }

  var playButton = target.closest('[data-play]');
  if (playButton) {
    /* 待播剧这个位置是「立即预约」按钮，走预约而不是播放 */
    if (playButton.getAttribute('data-reserve') === '1') { toggleReservation(); return; }
    var plan = resumePlan();
    play(state.detail, plan ? plan.episode : 1, plan ? plan.restart : false);
    return;
  }

  var reservePlay = target.closest('[data-reserve-play]');
  if (reservePlay) {
    var notice = activeReserveNotice();
    var noticeItem = notice && notice.__item;
    if (!noticeItem) { closeReserveNotice(); return; }
    playReserved(noticeItem);
    return;
  }
  var reserveClose = target.closest('[data-reserve-close]');
  if (reserveClose) { closeReserveNotice(); return; }

  var restart = target.closest('[data-restart]');
  if (restart) { play(state.detail, 1, true); return; }

  var recent = target.closest('[data-recent]');
  if (recent) { runSearch(recent.dataset.recent); return; }

  var reserveCancel = target.closest('[data-reserve-cancel]');
  if (reserveCancel) {
    cancelReservation(reserveCancel.dataset.reserveCancel, reserveCancel.dataset.reserveSource);
    return;
  }

  var nasCard = target.closest('[data-nas]');
  if (nasCard) {
    if (nasCard.dataset.nasReady !== '1') { toast('这部还没下载完，等它下载好再播'); return; }
    playNas(nasCard.dataset.nas);
    return;
  }

  var bookmark = target.closest('[data-bookmark]');
  if (bookmark) { toggleBookmark(); return; }

  if (target.closest('[data-reserve-download]')) { openReserveDownload(); return; }
  var rdlPick = target.closest('[data-rdl-pick]');
  if (rdlPick) {
    var pick = rdlPick.dataset.rdlPick;
    if (pick === 'nas') submitReserveDownload({ kind: 'nas' });
    else if (pick === 'remote') openReserveDlStorages();
    else openReserveDlDevices(pick);
    return;
  }
  var rdlDevice = target.closest('[data-rdl-device]');
  if (rdlDevice) {
    submitReserveDownload({ kind: 'device', deviceId: String(rdlDevice.dataset.rdlDevice) });
    return;
  }
  var rdlStorage = target.closest('[data-rdl-storage]');
  if (rdlStorage) {
    submitReserveDownload({ kind: 'storage', storageId: String(rdlStorage.dataset.rdlStorage) });
    return;
  }
  if (reserveDlPanel && target.id === 'reserve-download-layer') {
    closeReserveDownload(); return;
  }

  var episode = target.closest('[data-episode]');
  if (episode) {
    if (epMenu) closeEpMenu();
    play(state.detail, Number(episode.dataset.episode));
    return;
  }

  if (target.closest('[data-account]')) { openAccount(); return; }
  if (target.closest('#account-theme')) { openTheme(); return; }
  if (target.closest('#account-decode')) { toggleDecode(); return; }
  if (target.closest('#account-standby')) { toggleStandby(); return; }
  if (target.closest('#account-quality')) { cycleQuality(); return; }
  if (target.closest('[data-tune-bake]')) { saveCustomBg(); return; }
  if (target.closest('[data-tune-reset]')) { resetHero(); return; }
  var swatch = target.closest('[data-theme-key]');
  if (swatch) {
    var picked = applyTheme(swatch.dataset.themeKey);
    renderThemeGrid();
    state.focusKey = 'theme:' + picked;
    restoreFocus();
    for (var ti = 0; ti < THEMES.length; ti++) {
      if (THEMES[ti].key === picked) { toast('已切换：' + THEMES[ti].name); break; }
    }
    return;
  }
  if (target.closest('#account-privacy')) { openPrivacy(); return; }
  if (target.closest('#account-mode')) { switchMode(); return; }
  if (target.closest('#account-source')) { openSourcePanel(); return; }
  if (target.closest('#account-proxy')) { openProxy(); return; }
  if (target.closest('#source-close')) { closeSourcePanel(); return; }
  var sitePick = target.closest('[data-site-pick]');
  if (sitePick) { pickSite(sitePick.getAttribute('data-site-pick'), sitePick.getAttribute('data-site-name')); return; }
  var proxyModeBtn = target.closest('[data-proxy-mode]');
  if (proxyModeBtn) { selectProxyMode(Number(proxyModeBtn.getAttribute('data-proxy-mode')) || 3); return; }
  if (target.closest('#proxy-save')) { saveProxyAddress(false); return; }
  if (target.closest('#proxy-close')) { closeProxy(); return; }
  /* 地址框：把按键交还系统 IME，跟搜索框同一套（电视遥控器打字难，能扫码就扫码） */
  if (target.closest('.proxy-input')) {
    var proxyField = document.getElementById('proxy-address');
    if (proxyField) {
      try { window.AndroidHost.setTvCapture(false); } catch (error) { }
      try { proxyField.focus(); } catch (error) { }
      try { window.AndroidHost.showSoftKeyboard && window.AndroidHost.showSoftKeyboard(); } catch (error) { }
    }
    return;
  }
  if (target.closest('#account-logout')) { logout(); return; }
  if (target.closest('#account-update')) { checkTvUpdate(); return; }
  if (target.closest('#tv-update-install')) { startTvUpdate(); return; }
  if (target.closest('#tv-update-later')) { closeUpdatePanel(); return; }

  if (target.closest('#login-retry')) { showLoginQr(true); toast('二维码已刷新', false); return; }
  if (target.closest('#gate-btn')) { submitLogin(); return; }

  /* 卡片组：先展开这一组，不直接进详情 */
  var grp = target.closest('[data-grp]');
  if (grp) {
    var grpParts = String(grp.getAttribute('data-grp')).split(':');
    /* 从制作方面板点开的组：面板留着当底，系列组叠在它上面。
       关掉面板的话，返回时焦点要落回的那张组卡已经不存在了，等于焦点丢了。 */
    openRelatedGroup(Number(grpParts[1]), grpParts[0]);
    return;
  }
  var card = target.closest('[data-id]');
  if (card && card.dataset.id) {
    /* 这个判断只服务于详情页里的制作方 / 系列组浮层：那里会画出「当前这一季」，
       点它应该只收层。离开详情后 state.detail 还是上一部（go() 不清它），
       于是从热播榜 / 真人版 / 观看记录返回列表，点刚看过的那部会命中这里、
       什么都不做 —— 看着就是「这部剧点不进去，点别的都正常」。
       加 route 判断：列表页永远不算「点的是当前这一季」。 */
    var sameId = state.route === 'detail'
      && String((state.detail && state.detail.id) || '') === card.dataset.id;
    var backKey = relatedGroup ? (groupReturnKey || 'producer') : 'producer';
    if (sameId) {
      if (relatedGroup) closeRelatedGroup();
      if (producerPanel) closeProducerPanel();
      /* 点的是当前这一季：面板里留着它是为了别在组里缺席，点了就只收层 */
      state.focusKey = backKey; restoreFocus(); return;
    }
    if (state.route === 'detail') {
      /* 详情页里再点开另一部（相关作品 / 系列组 / 制作方作品）：这是往下走一层，
         不是新开一页。当前这页连同浮层一起存进返回栈，返回时原样铺回来。 */
      keepReturningDetail();
      parkDetailOverlays();
    } else {
      if (relatedGroup) closeRelatedGroup();
      if (producerPanel) closeProducerPanel();
    }
    openDetail(card.dataset.id);
    return;
  }
});

/* ---------------- 登录 ---------------- */
function setAccount(profile) {
  state.account = profile || { loggedIn: false };
  /* 侧栏那个头像已经下线，界面上不再有需要画头像的位置：
     账号资料照旧存进 state.account（用户名、登录态、私密开关都靠它），
     只是不再往哪个圆里画首字母了。 */
}

function showLoginQr(forceRefresh) {
  var box = document.getElementById('login-qr');
  var hint = document.getElementById('qr-hint');
  var info = null;
  /* 点「刷新二维码」时强制作废旧码换新码，否则 tvLoginInfo 4 分钟内复用同一个码，
     画面看着没变化，用户以为按钮坏了 —— 这里真的换码并给提示。 */
  try {
    info = JSON.parse(forceRefresh && window.AndroidHost.refreshLoginCode
      ? window.AndroidHost.refreshLoginCode() : window.AndroidHost.tvLoginInfo());
  } catch (error) { }
  if (!info || !info.ready) {
    box.innerHTML = '';
    hint.textContent = '局域网没起来：确认电视和手机连在同一个 Wi-Fi，然后按 OK 重试';
    return;
  }
  try {
    /* 二维码是 http 局域网链接：Veyra apk 扫了直接授权，微信等扫码工具扫了
       打开网页输服务器地址+账号密码。appUrl 是原生给的新链接，url 兜底老字段。 */
    var url = info.appUrl || info.url;
    var qr = window.qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    box.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 1, scalable: true });
    hint.textContent = 'Veyra 扫码直接授权 · 微信扫码打开网页登录';
  } catch (error) {
    box.innerHTML = '';
    hint.textContent = '二维码生成失败，按 OK 刷新';
  }
}

/* ===== 登录页：扫码 / 账号密码 两个入口 ===== */
/* ===== 登录页：扫码 / 账号密码 两个入口 ===== */
/* 登录页写死的短剧海报：直接复用 WebUI 那一份真实短剧封面（公开榜单抓的），
   7 张高质量竖版做左侧扇形堆叠，背景墙已预渲染成 login-bg.jpg，完全离线。
   图片外置在 posters/ 目录、只在进登录页 paintLoginWall 时才加载：
   以前 base64 内嵌占了 tv.js 一半体积，冷启动全量解析，老电视最吃亏。
   （原 lo 低清数组已无引用——背景墙预渲染后没人读它——一并删除。） */
var LOGIN_POSTERS = {
  bg: 'login-bg.jpg',
  hi: ['posters/login-hi-0.jpg', 'posters/login-hi-1.jpg', 'posters/login-hi-2.jpg', 'posters/login-hi-3.jpg', 'posters/login-hi-4.jpg', 'posters/login-hi-5.jpg', 'posters/login-hi-6.jpg'],
  logo: 'posters/login-logo.png'
};
/* 海报墙：30 格整齐网格斜放，每格自己压暗（跟 WebUI 的 .hg-poster 一致），
   外面再罩一层渐变蒙版；左侧 7 张竖版扇形堆叠，只用图片、不叠任何标题。 */
function paintLoginWall() {
  var bg = document.querySelector('.login-bg');
  if (bg && LOGIN_POSTERS.bg) {
    /* 背景墙在构建时预渲染成一整张图（斜排海报+压暗+蒙版全在图里）。
       真机 TV 老内核对 flex-basis:calc(%)/height:% 支持不一致，动态画 30 格会塌陷成全黑，
       所以这里只铺一张图，零布局依赖，必定能显示。 */
    bg.style.backgroundImage = 'url(' + LOGIN_POSTERS.bg + ')';
    bg.style.backgroundSize = 'cover';
    bg.style.backgroundPosition = 'center';
    bg.style.backgroundRepeat = 'no-repeat';
  }
  var posters = document.getElementById('login-posters');
  if (posters && !posters.firstChild) {
    var stack = '';
    for (var p = 0; p < 7; p++) {
      var src2 = LOGIN_POSTERS.hi[p % LOGIN_POSTERS.hi.length];
      stack += '<i class="p' + p + '" style="background-image:url(' + src2 + ')"></i>';
    }
    posters.innerHTML = stack;
  }
  /* 品牌标题左侧的软件图标 + 二维码中心 logo，跟 WebUI 的 logo.png 一致 */
  var brandImg = document.getElementById('brand-logo-img');
  if (brandImg) brandImg.src = LOGIN_POSTERS.logo;
  var qrLogo = document.getElementById('login-qr-logo');
  if (qrLogo) qrLogo.src = LOGIN_POSTERS.logo;
}

function enterLogin() {
  paintLoginWall();
  /* 登录卡现在是二维码 + 三输入框并排常显，不再有扫码/密码两态切换 */
  loginLayer.hidden = false;
  /* 关键：submitLogin() 登录成功前置 gate-btn.disabled=true，而登录成功/退出登录
     都没恢复。disabled 的按钮会被 focusables() 的 `if (el.disabled) continue` 踢出
     焦点列表 -> loginSeq 走到 pass 就断 -> 只能三输入框来回切、登录/刷新选不中。
     进登录页是唯一入口，这里强制复位，保证按钮永远可聚焦。 */
  var gateBtn = document.getElementById('gate-btn');
  if (gateBtn) { gateBtn.disabled = false; gateBtn.textContent = '登录'; }
  setLoginPane('scan');
  state.focusKey = 'login:user';
  restoreFocus();
}

/* 原生在软键盘收起时回调：把输入框的 DOM 焦点还回包装 .gate-field，
   setTvCapture(true) 让方向键重新被 TV 焦点系统接管。
   解决「输完密码按返回，光标卡在最后一个字后面、上下切不到登录按钮」——
   根因是第一次返回被系统输入法吞掉（只收键盘），网页的 hgBack 根本收不到，
   input 一直 focused、tvCapture 一直 false，方向键压根没转给页面。
   现在由原生层检测软键盘收起直接调这里，不依赖按键事件。 */
window.veyraExitInput = function () {
  var active = document.activeElement;
  if (active && active.tagName === 'INPUT') {
    var wrap = active.parentNode && active.parentNode.classList && active.parentNode.classList.contains('gate-field')
      ? active.parentNode : null;
    try { active.blur(); } catch (error) { }
    if (wrap && !loginLayer.hidden) focusElement(wrap, false);
  }
  try { window.AndroidHost.setTvCapture(true); } catch (error) { }
};

/* 登录表单输入框：失焦（按返回 / 点别处）后把方向键控制权还给 TV 焦点系统；
   回车直接提交。只绑一次，onblur 在输入态结束时触发。 */
function bindGateInputs() {
  ['gate-server', 'gate-user', 'gate-pass'].forEach(function (id) {
    var input = document.getElementById(id);
    if (!input || input.__bound) return;
    input.__bound = true;
    input.addEventListener('blur', function () {
      try { window.AndroidHost.setTvCapture(true); } catch (error) { }
    });
    input.addEventListener('keydown', function (event) {
      if (event.keyCode === 13) { event.preventDefault(); submitLogin(); }
    });
  });
}

function setLoginPane(mode) {
  /* 登录卡统一态：二维码 + 服务器/账号/密码三框 + 登录按钮全部常显并排，
     不再按扫码/密码切换显示（切换按钮已按用户要求删除）。 */
  var err = document.getElementById('gate-err');
  if (err) err.textContent = '';
  /* 双保险：任何进入登录面板的路径都把登录按钮恢复为可聚焦（见 enterLogin 注释） */
  var btn = document.getElementById('gate-btn');
  if (btn) { btn.disabled = false; btn.textContent = '登录'; }
  var serverField = document.getElementById('gate-server');
  if (serverField && !serverField.value) {
    try {
      var info = JSON.parse(window.AndroidHost.tvLoginInfo());
      if (info && info.server) serverField.value = info.server;
    } catch (error) { }
  }
  bindGateInputs();
  showLoginQr();
}

function submitLogin() {
  var user = document.getElementById('gate-user');
  var pass = document.getElementById('gate-pass');
  var server = document.getElementById('gate-server');
  var err = document.getElementById('gate-err');
  var btn = document.getElementById('gate-btn');
  var username = user ? user.value.trim() : '';
  var password = pass ? pass.value : '';
  var serverUrl = server ? server.value.trim() : '';
  if (!username || !password) {
    if (err) err.textContent = '请填写账号和密码';
    return;
  }
  if (btn) btn.disabled = true;
  if (err) err.textContent = '正在登录…';
  api('login', { username: username, password: password, server: serverUrl }).then(function (profile) {
    if (profile && profile.loggedIn === false) throw new Error((profile && profile.error) || '登录失败');
    window.hgTvLogin && window.hgTvLogin(true);
  }).catch(function (error) {
    if (btn) btn.disabled = false;
    if (err) err.textContent = error && error.message ? error.message : '登录失败，请检查服务器地址/账号/密码';
  });
}

window.hgTvLogin = function (ok) {
  if (!ok) { toast('登录没成功，重新扫一次', true); showLoginQr(); return; }
  /* 扫码登录是服务端才知道账号，顺手把头像一起拉下来 */
  api('refresh-account').then(function (profile) {
    if (!profile || !profile.loggedIn) return api('account');
    return profile;
  }).then(function (profile) {
    setAccount(profile);
    if (profile && profile.loggedIn) {
      loginLayer.hidden = true;
      toast('已登录');
      go('home'); // 强校验/未登录时没进过首页，登录成功才进（go 内会 loadFeed）
      if (!state.feed) loadFeed(state.feedId || categoryList()[0][0], true, false);
      loadLibrary();
      state.focusKey = '';
      restoreFocus();
    }
  }).catch(function () { });
};

/* 当前私密源要在首屏渲染前拿到：接口型源的两级 tab 跟黄果不一样 */
api('private-site').then(function (data) {
  if (!data || !data.id) return;
  var changed = privateSite.id !== data.id;
  privateSite = { id: data.id, name: data.name || data.id };
  if (data.id !== 'huangguo' && typeof applySiteCategories === 'function') applySiteCategories();
  /* 开机占位源是 huangguo：真源晚到且已在私密首页画过占位分类/列表时，
     不重来就会停在错源的 chips 与海报墙上。 */
  if (changed && state.source === 'huangguo' && state.route === 'home') {
    clearContentStateTv();
    applySiteCategories();
    go('home');
  }
}).catch(function () { });

/* ---------------- 黄果网络通道：直连 / 代理 / 后端转发 ----------------
   跟手机端同一套原生设置（ProxySettings），电视上选完就是同一份配置，
   私密内容下次请求立刻按新模式走，不用重启。 */
var sourcePanel = document.getElementById('source');
var sourceListEl = document.getElementById('source-list');
var privateSite = { id: 'huangguo', name: '黄果' };
var proxyPanel = document.getElementById('proxy');
var proxyModesEl = document.getElementById('proxy-modes');
var proxyAddressInput = document.getElementById('proxy-address');
var proxyQrBox = document.getElementById('proxy-qr');
var proxyMode = 3;
var proxyAddress = '';
var proxyQrCache = { url: '', html: '' };
var PROXY_MODE_NAMES = { 1: '仅直连', 2: '仅代理', 3: '走后端转发' };

/* 走后端转发只有管理员/特权组能用；普通用户点上去给一句人话，而不是静默失败 */
function roleCanUseBackend() {
  var role = String((state.account && state.account.role) || 'user');
  return role === 'admin' || role === 'vip';
}

function renderProxyModes() {
  if (!proxyModesEl) return;
  var nodes = proxyModesEl.querySelectorAll('[data-proxy-mode]');
  for (var i = 0; i < nodes.length; i++) {
    var value = Number(nodes[i].getAttribute('data-proxy-mode'));
    if (value === proxyMode) nodes[i].classList.add('is-active');
    else nodes[i].classList.remove('is-active');
    /* 不能选的模式不禁用（禁用后焦点直接跳过去，用户看不到原因），
       只在文字上标一句，点的时候再提示。 */
    var small = nodes[i].querySelector('small');
    if (small && value === 3) {
      small.textContent = roleCanUseBackend()
        ? '全部经后端中转（仅管理员与特权组）'
        : '全部经后端中转 · 当前账号不可用';
    }
  }
}

function relayUrl() {
  var info = null;
  try { info = JSON.parse(window.AndroidHost.relayInfo()); } catch (error) { }
  return info && info.url ? info.url : '';
}

function renderProxyQr() {
  if (!proxyQrBox) return;
  var url = relayUrl();
  if (!url) {
    proxyQrBox.className = 'proxy-qr proxy-qr-empty';
    proxyQrBox.innerHTML = '电视没连上局域网<br>可以先点地址框用键盘输';
    return;
  }
  if (proxyQrCache.url !== url) {
    try {
      var qr = window.qrcode(0, 'M');
      qr.addData(url);
      qr.make();
      proxyQrCache = { url: url, html: qr.createSvgTag({ cellSize: 4, margin: 1, scalable: true }) };
    } catch (error) {
      proxyQrBox.className = 'proxy-qr proxy-qr-empty';
      proxyQrBox.innerHTML = '二维码生成失败';
      return;
    }
  }
  proxyQrBox.className = 'proxy-qr';
  proxyQrBox.innerHTML = proxyQrCache.html;
}

function paintProxyAddress() {
  if (proxyAddressInput && proxyAddressInput.value !== proxyAddress) proxyAddressInput.value = proxyAddress;
}

function saveProxyAddress(silent) {
  var value = proxyAddressInput ? String(proxyAddressInput.value || '').trim() : proxyAddress;
  proxyAddress = value;
  return api('set-proxy', { value: value }).then(function () {
    if (!silent) toast(value ? '代理地址已保存' : '代理地址已清空');
  }).catch(function (error) {
    toast((error && error.message) || '代理地址保存失败', true);
  });
}

function selectProxyMode(value) {
  if (value === 3 && !roleCanUseBackend()) {
    toast('走后端转发仅管理员与特权组可用，请联系管理员', true);
    return;
  }
  api('set-proxy-mode', { value: value }).then(function () {
    proxyMode = value;
    renderProxyModes();
    toast('已切换：' + (PROXY_MODE_NAMES[value] || ''));
    state.focusKey = 'proxy:' + value;
    restoreFocus();
  }).catch(function (error) {
    toast((error && error.message) || '切换失败', true);
  });
}

/* ---------------- 私密内容源 ----------------
   清单只有五个：剧果 / 禁果短剧 / 黄果旧版 / 黄果 AI / 帝果，与网页端、手机端同一份。
   以前这里也硬塞了一个「黄果」当第一项，结果是列表里多一个点了必失败的选项。
   切完清掉 feed 缓存并回首页，遥控器不用再做别的。 */
function renderSourceList(sources) {
  if (!sourceListEl) return;
  var rows = [];
  for (var i = 0; i < sources.length; i++) {
    var row = sources[i] || {};
    if (!row.id || row.id === 'huangguo') continue;
    rows.push({ id: row.id, name: row.name || row.id, description: row.description || '' });
  }
  if (!rows.length) {
    sourceListEl.innerHTML = '<p style="font-size:1.7rem;color:var(--muted)">没拉到源清单，检查后端连接后重开本页</p>';
    return;
  }
  var html = '';
  for (var j = 0; j < rows.length; j++) {
    var item = rows[j];
    var active = item.id === privateSite.id;
    html += '<button type="button" class="source-item' + (active ? ' is-active' : '') + '" data-focusable'
      + ' data-key="source:' + esc(item.id) + '" data-site-pick="' + esc(item.id) + '" data-site-name="' + esc(item.name) + '">'
      + '<strong>' + esc(item.name) + '</strong><small>' + esc(item.description) + '</small></button>';
  }
  sourceListEl.innerHTML = html;
}

function openSourcePanel() {
  if (accountPanel) accountPanel.hidden = true;
  if (sourcePanel) sourcePanel.hidden = false;
  renderSourceList([]);
  state.focusKey = 'source:' + privateSite.id;
  restoreFocus();
  api('private-sites').then(function (data) {
    renderSourceList((data && data.sources) || []);
    state.focusKey = 'source:' + privateSite.id;
    restoreFocus();
  }).catch(function () { });
}

function closeSourcePanel() {
  if (sourcePanel) sourcePanel.hidden = true;
  if (accountPanel) accountPanel.hidden = false;
  showAccountPage('privacy');
  state.focusKey = 'acct:source';
  restoreFocus();
}

/* 切私密源 / 进出私密模式共用全清，对齐 Pad 270：feed 池、分类、搜索、联想、
   片单、详情、页面记忆全是上一个源的，只清 feed 时新源内容往后追加就是残留叠加。
   feedToken/requestId/detailTicket 一并作废在飞的旧源请求。 */
function clearContentStateTv() {
  feedToken++;
  detailTicket++;
  dropDetailBack();
  siteCats = [['', '全部'], ['new', '最新']];
  state.home = null;
  state.feed = null;
  state.feedId = '';
  state.library = null;
  state.nas = null;
  state.nasError = '';
  state.reservations = null;
  state.reservationsError = '';
  state.detail = null;
  state.detailLoading = false;
  state.detailProgress = null;
  state.detailExtrasId = '';
  state.detailProducer = null;
  state.detailRelated = [];
  state.detailGroups = [];
  state.search = { query: '', items: null, filter: 'all', pending: false, lastQuery: '', enriching: false, requestId: (state.search.requestId || 0) + 1 };
  state.t9.cands = [];
  state.t9.loading = false;
  state.t9.requestId++;
  if (state.t9.suggestTimer) { clearTimeout(state.t9.suggestTimer); state.t9.suggestTimer = null; }
  t9SuggestCache = {};
  state.memory = {};
  state.pendingRestore = null;
  lastRowIntent = null;
  try { window.localStorage.removeItem(SEARCH_STORE); } catch (error) { }
}

function pickSite(id, name) {
  if (!id || id === privateSite.id) { closeSourcePanel(); return; }
  api('private-site', { id: id, name: name || id }).then(function (result) {
    privateSite = { id: (result && result.id) || id, name: (result && result.name) || name || id };
    closeSourcePanel();
    toast('已切换到 ' + privateSite.name);
    /* 上一个源的首页缓存不能留：不清的话会先闪一遍别的源的内容 */
    try {
      for (var i = localStorage.length - 1; i >= 0; i--) {
        var key = localStorage.key(i);
        if (key && key.indexOf('veyra-tv-feed-') === 0) localStorage.removeItem(key);
      }
    } catch (error) { }
    clearContentStateTv();
    applySiteCategories();
    go('home');
  }).catch(function (error) {
    toast((error && error.message) || '切换失败', true);
  });
}

function openProxy() {
  if (accountPanel) accountPanel.hidden = true;
  if (proxyPanel) proxyPanel.hidden = false;
  paintProxyAddress();
  renderProxyModes();
  renderProxyQr();
  state.focusKey = 'proxy:' + proxyMode;
  restoreFocus();
  api('get-proxy-mode').then(function (value) {
    var mode = Number(value) || 3;
    if (mode === proxyMode) return;
    proxyMode = mode;
    renderProxyModes();
  }).catch(function () { });
  api('get-proxy').then(function (value) {
    proxyAddress = String(value || '');
    paintProxyAddress();
  }).catch(function () { });
}

function closeProxy() {
  if (proxyPanel) proxyPanel.hidden = true;
  if (accountPanel) accountPanel.hidden = false;
  showAccountPage('privacy');
  state.focusKey = 'acct:proxy';
  restoreFocus();
}

/* ---------------- 账号面板 ----------------
   主页只留四项：主题设置 / 私密模式 / 检查更新 / 退出登录。
   私密相关三项收进「私密模式」二级页，进入逻辑（动态码、内容源、网络通道）一字未改。
   没有「关闭」按钮：遥控器按返回、平板上点面板外的空白都能收起来。 */
function showAccountPage(page) {
  var main = document.getElementById('account-box');
  var privacy = document.getElementById('privacy-box');
  var wantPrivacy = page === 'privacy';
  if (main) main.hidden = wantPrivacy;
  if (privacy) privacy.hidden = !wantPrivacy;
}

function openAccount() {
  var logged = !!(state.account && state.account.loggedIn);
  var nameEl = document.getElementById('account-name');
  var subEl = document.getElementById('account-sub');
  var logoutBtn = document.getElementById('account-logout');

  if (nameEl) nameEl.textContent = logged ? (state.account.username || '已登录') : '未登录';
  if (subEl) {
    if (!logged) subEl.textContent = '没登录也能看，登录后可同步收藏与观看记录';
    else if (state.source === 'huangguo') subEl.textContent = '当前：私密内容';
    else subEl.textContent = '当前：公开内容';
  }
  if (logoutBtn) logoutBtn.hidden = !logged;
  var versionEl = document.getElementById('account-version');
  if (versionEl) versionEl.textContent = state.version ? ('版本 v' + state.version) : '版本 —';
  paintDecodeButton();
  paintStandbyButton();
  paintQualityButton();
  showAccountPage('main');
  accountPanel.hidden = false;
  /* 老内核主题按钮已隐藏，焦点改落解码方式，别让 restoreFocus 兜底到面板背后的海报卡 */
  state.focusKey = legacyKernel() ? 'acct:decode' : 'acct:theme';
  restoreFocus();
}

function closeAccount() {
  accountPanel.hidden = true;
  showAccountPage('main');
  /* 入口已经搬到右上角齿轮：关掉面板焦点落回那颗齿轮，不是原来侧栏的头像 */
  state.focusKey = 'tool:settings';
  restoreFocus();
}

/* 私密模式二级页：动态码/内容源/网络通道都在这里，遥控器返回键回主面板。
   三项并列一行，没有「返回」按钮（用户按遥控器返回键退出）。 */
function openPrivacy() {
  var logged = !!(state.account && state.account.loggedIn);
  var modeBtn = document.getElementById('account-mode');
  var subEl = document.getElementById('privacy-sub');
  if (modeBtn) {
    modeBtn.hidden = !logged;
    if (state.source === 'huangguo') modeBtn.textContent = '返回公开内容';
    else modeBtn.textContent = '进入私密模式';
  }
  if (subEl) {
    subEl.textContent = logged
      ? '进入需要动态码；内容源与网络通道只影响私密内容，随时可以切回公开。'
      : '没登录也能配置内容源与网络通道；进入私密内容需要先登录。';
  }
  showAccountPage('privacy');
  state.focusKey = logged ? 'acct:mode' : 'acct:source';
  restoreFocus();
}

function closePrivacy() {
  showAccountPage('main');
  state.focusKey = 'acct:privacy';
  restoreFocus();
}

/* ---------------- 检查更新 ----------------
   电视端不自动检查：只有「我的 → 检查更新」会去打接口。
   原生侧按渠道挑附件（电视只认名字带 tv 的包）并在下载后校验 packageName，
   所以这里不会装上手机包。 */
var updateBusy = false;

function setUpdateProgress(percent) {
  var bar = document.getElementById('tv-update-progress');
  var fill = document.getElementById('tv-update-fill');
  var label = document.getElementById('tv-update-percent');
  if (bar) bar.hidden = false;
  if (fill) fill.style.transform = 'scaleX(' + (Math.max(0, Math.min(100, percent)) / 100) + ')';
  if (label) label.textContent = percent + '%';
}

window.hgUpdateProgress = function (percent) {
  setUpdateProgress(Number(percent) || 0);
};
window.hgUpdateInstallPermissionDenied = function () {
  toast('请允许 Veyra 安装应用后再试', true);
};
window.hgUpdateInstallError = function () {
  toast('打不开系统安装程序，请用 U 盘安装', true);
};

function showUpdatePanel(result) {
  state.update = result;
  var title = document.getElementById('tv-update-title');
  var sub = document.getElementById('tv-update-sub');
  var go = document.getElementById('tv-update-install');
  var later = document.getElementById('tv-update-later');
  if (title) title.textContent = '发现新版本 v' + (result.version || '');
  if (sub) {
    var parts = ['当前 v' + (result.currentVersion || state.version || '?')];
    if (Number(result.size) > 0) parts.push('更新包 ' + Math.max(1, Math.round(Number(result.size) / 1048576)) + 'MB');
    sub.textContent = parts.join(' · ');
  }
  var notesEl = document.getElementById('tv-update-notes');
  if (notesEl) {
    var notes = String(result.notes || '').replace(/\s+/g, ' ').trim();
    if (notes.length > 140) notes = notes.slice(0, 140) + '…';
    notesEl.textContent = notes;
    notesEl.hidden = !notes;
  }
  setUpdateProgress(0);
  var bar = document.getElementById('tv-update-progress');
  if (bar) bar.hidden = true;
  if (go) { go.disabled = false; go.textContent = '立即更新'; }
  if (later) later.textContent = '稍后';
  if (accountPanel) accountPanel.hidden = true;
  updateLayer.hidden = false;
  state.focusKey = 'upd:install';
  restoreFocus();
}

function closeUpdatePanel() {
  updateLayer.hidden = true;
  if (updateBusy) {
    toast('已转入后台下载，下完会弹出安装', true);
    return;
  }
  state.focusKey = 'acct:update';
  if (accountPanel) accountPanel.hidden = false;
  restoreFocus();
}

function checkTvUpdate() {
  if (updateBusy) return;
  updateBusy = true;
  var button = document.getElementById('account-update');
  if (button) { button.disabled = true; button.textContent = '正在检查…'; }
  api('check-update', { manual: true }).then(function (result) {
    var status = result && result.status;
    if (status === 'available') showUpdatePanel(result);
    else if (status === 'current') toast('已是最新版本 v' + (result.version || state.version));
    else if (status === 'channel-missing') toast('这个版本还没发布电视版安装包，等打包后再试', true);
    else if (status === 'unpublished') toast('暂未发布更新包', true);
    else toast('没查到更新信息，稍后再试', true);
  }).catch(function (error) {
    toast((error && error.message) || '检查更新失败，请稍后重试', true);
  }).then(function () {
    updateBusy = false;
    if (button) { button.disabled = false; button.textContent = '检查更新'; }
  });
}

function startTvUpdate() {
  if (updateBusy) return;
  updateBusy = true;
  var go = document.getElementById('tv-update-install');
  var later = document.getElementById('tv-update-later');
  if (go) { go.disabled = true; go.textContent = '正在下载…'; }
  if (later) later.textContent = '后台下载';
  setUpdateProgress(0);
  api('download-update').then(function () {
    /* 原生侧下载完就直接拉起系统安装页，这里把浮层收掉别挡着 */
    updateLayer.hidden = true;
    toast('下载完成，正在打开安装程序');
    state.focusKey = 'acct:update';
    restoreFocus();
  }).catch(function (error) {
    if (go) { go.disabled = false; go.textContent = '重试下载'; }
    if (later) later.textContent = '稍后';
    toast((error && error.message) || '下载失败，请重试', true);
  }).then(function () {
    updateBusy = false;
  });
}

function applyMode(status, fallback) {
  state.source = (status && status.source) || fallback;
  if (typeof (status && status.unlocked) === 'boolean') state.unlocked = status.unlocked;
  /* 分类 id 是按内容源分的，沿用旧 id 过去后端只会回「无效分类」；
     搜索/联想/片单同理全是上一个模式的，一并全清（clearContentStateTv）。 */
  clearContentStateTv();
  if (state.source === 'huangguo') applySiteCategories();
  if (accountPanel) accountPanel.hidden = true;
  toast(state.source === 'huangguo' ? '已进入私密内容' : '已返回公开内容');
  state.route = 'home';
  state.focusKey = '';
  setActiveNav('home');
  renderHome();
  loadFeed(state.feedId || categoryList()[0][0], true, false);
}

/* ---------------- 私密模式：电视端每次都要动态码 ----------------
   手机端验证一次会永久解锁（跟账号走），电视是家里共用的屏幕，
   所以这里不看「已解锁」标记，每次进入都重新验一次 6 位码。 */
function renderOtp() {
  if (otpCells) {
    var cells = '';
    for (var i = 0; i < 6; i++) {
      var digit = otpCode.charAt(i);
      cells += '<i class="' + (digit ? 'fill' : '') + '">' + (digit || '') + '</i>';
    }
    otpCells.innerHTML = cells;
  }
  if (otpKeys && !otpKeys.childNodes.length) {
    var keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'del', '0', 'clear'];
    var html = '';
    for (var k = 0; k < keys.length; k++) {
      var label = keys[k] === 'del' ? '删除' : (keys[k] === 'clear' ? '清空' : keys[k]);
      html += '<button type="button" data-focusable data-key="otp:' + keys[k] + '">' + label + '</button>';
    }
    otpKeys.innerHTML = html;
    otpKeys.addEventListener('click', function (event) {
      var btn = event.target && event.target.closest ? event.target.closest('button') : null;
      if (!btn) return;
      pressOtp((btn.dataset.key || '').replace('otp:', ''));
    });
  }
}

function openOtp() {
  otpCode = '';
  otpBusy = false;
  if (otpError) otpError.textContent = '';
  renderOtp();
  if (accountPanel) accountPanel.hidden = true;
  if (otpPanel) otpPanel.hidden = false;
  var first = otpKeys ? otpKeys.querySelector('button') : null;
  if (first) focusElement(first);
}

function closeOtp() {
  if (otpPanel) otpPanel.hidden = true;
  otpCode = '';
  if (otpError) otpError.textContent = '';
}

function pressOtp(key) {
  if (otpBusy) return;
  // 6 位输满会自动提交，所以这里不需要「确定」；空出来的位置给「清空」
  if (key === 'clear') { otpCode = ''; renderOtp(); if (otpError) otpError.textContent = ''; return; }
  if (key === 'del') otpCode = otpCode.slice(0, -1);
  else if (/^\d$/.test(key) && otpCode.length < 6) otpCode += key;
  if (otpError) otpError.textContent = '';
  renderOtp();
  if (otpCode.length === 6) submitOtp();
}

function submitOtp() {
  if (otpBusy || otpCode.length !== 6) return;
  otpBusy = true;
  api('enter-private', { password: otpCode, forceOtp: true }).then(function (result) {
    if (result && result.needsAgeConfirmation) return api('confirm-private-age');
    return result;
  }).then(function (status) {
    otpBusy = false;
    closeOtp();
    // 动态码通过后先放启动动画，播完再切私密内容
    var intro = window.veyraIntro ? window.veyraIntro.play() : null;
    return intro ? intro.then(function () { return status; }) : status;
  }).then(function (status) {
    applyMode(status, 'huangguo');
  }).catch(function (error) {
    otpBusy = false;
    otpCode = '';
    renderOtp();
    if (otpError) otpError.textContent = (error && error.message) || '动态码不正确，请重试';
  });
}

function switchMode() {
  var leaving = state.source === 'huangguo';
  if (!leaving) {
    /* 先空码问后端：管理员面板「桌面/电视管理员免动态码」开了且账号免码就直接进，
       后端拒绝（开关关/普通账号）再弹动态码窗。判定在后端，不只靠前端。 */
    api('enter-private', { password: '', forceOtp: true }).then(function (result) {
      if (result && result.needsAgeConfirmation) return api('confirm-private-age');
      return result;
    }).then(function (status) {
      var intro = window.veyraIntro ? window.veyraIntro.play() : null;
      return intro ? intro.then(function () { return status; }) : status;
    }).then(function (status) {
      applyMode(status, 'huangguo');
    }).catch(function () { openOtp(); });
    return;
  }
  var job = api('leave-private');
  job.then(function (status) {
    applyMode(status, leaving ? 'hongguo' : 'huangguo');
  }).catch(function (error) {
    var message = error && error.message ? error.message : '切换失败';
    if (/动态码|验证|otp/i.test(message)) message = '动态码校验失败，请重试';
    toast(message, true);
  });
}

function logout() {
  api('logout').then(function (profile) {
    setAccount(profile);
    if (accountPanel) accountPanel.hidden = true;
    state.home = null;
    state.library = null;
    state.feed = null;
    state.nas = null;
    state.detail = null;
    toast('已退出登录');
    state.route = 'home';
    state.focusKey = '';
    setActiveNav('home');
    renderHome();
    loadFeed(state.feedId || categoryList()[0][0], true, false);
    enterLogin();
  }).catch(function (error) { toast(error.message || '退出失败', true); });
}

/* 手机「扫码输入」传过来的文字：直接填进搜索框并搜 */
window.veyraRelayFill = function (text) {
  /* 黄果通道面板开着：手机推过来的就是代理地址，填进地址框并直接保存
     （电视遥控器输 host:port 太痛苦，扫码是主要输入方式）。 */
  if (proxyPanel && !proxyPanel.hidden) {
    proxyAddress = String(text == null ? '' : text).trim();
    paintProxyAddress();
    saveProxyAddress(true).then(function () {
      toast(proxyAddress ? '代理地址已填入并保存' : '代理地址已清空');
    });
    state.focusKey = 'proxy:addr';
    restoreFocus();
    return;
  }
  if (state.route !== 'search') go('search');
  var input = document.getElementById('search-input');
  if (input) input.value = text || '';
  if (text) runSearch(String(text).trim());
};

/* ---------------- 回到前台 ----------------
   原生的 onResume 会调这个（MainActivity 里一直有，但电视端页面没实现，
   等于什么都没做）。从播放器退回来、或切后台再回来时，必须重新取一遍：
   · 详情页的「继续播放」—— 否则看完三集回来，按钮还停在进来之前那一集
   · 「我的」—— 否则收藏/观看记录是上次进页面时的旧数据 */
/* 云端片单同步完成（登录/回前台/进「我的」触发）：重读本地重画。
   以前 TV 没实现这个回调，同步完成界面也不刷新（issue #37）。 */
window.hgCloudSynced = function () {
  if (state.route === 'home' || state.route === 'library') loadLibrary();
  if (state.route === 'detail' && state.detail) window.hgResume();
};

window.hgResume = function () {
  if (state.route === 'detail' && state.detail) {
    var id = String(state.detail.id);
    api('latest-progress', { id: id }).then(function (progress) {
      if (state.route !== 'detail' || !state.detail || String(state.detail.id) !== id) return;
      var before = JSON.stringify(state.detailProgress || null);
      state.detailProgress = progress || null;
      if (JSON.stringify(state.detailProgress) !== before) paintDetailStatus();
    }).catch(function () { });
    api('bookmark-state', { id: id }).then(function (saved) {
      if (state.route !== 'detail' || !state.detail || String(state.detail.id) !== id) return;
      if (!!state.detail.bookmarked === !!saved) return;
      state.detail.bookmarked = !!saved;
      paintDetailStatus();
    }).catch(function () { });
  }
  if (state.route === 'home' || state.route === 'library') loadLibrary();
};

/* 手机扫码上传完成：原生把压缩后的 data URL 推过来，直接换背景 */
window.veyraTvBgUpdated = function (dataUrl) {
  if (!dataUrl) { toast('这张图没读出来，换一张试试', true); return; }
  /* 换了原图：成品图按签名自动作废。参数留着，重烘一张就是新图的效果 */
  customSrc = dataUrl;
  if (customBgOn()) applyBackdropMode();
  syncTunePreview();
  ensureBaked();
  toast('背景已更新');
};

/* ---------------- 启动 ---------------- */
function boot() {
  view.innerHTML = '<p class="empty">正在启动…</p>';
  /* 老内核藏掉主题设置入口（假切换，见 legacyKernel 处注释）。
     [hidden] 有 display:none !important 兜底，focusables 也会跳过
     hidden 元素，遥控器焦点不会落到看不见的按钮上。
     代价：同面板里的海报排版（列数/标题字号）在老内核也进不去了，
     已存的排版值仍由 applyWallSettings 照常生效。 */
  if (legacyKernel()) {
    var themeBtn = document.getElementById('account-theme');
    if (themeBtn) themeBtn.hidden = true;
  }
  /* 主题必须在首屏渲染前定下来，否则会先闪一下默认配色 */
  applyTheme(currentTheme());
  /* 海报墙列数/标题字号同理，首屏前落到 body 上，CSS 按它排版 */
  applyWallSettings();
  /* 性能档位同理：晚一步设，第一屏就会先按原图把几十张海报全解一遍 */
  if (document.body) document.body.setAttribute('data-perf', 'high');
  applyBackdropMode();
  try { window.AndroidHost.setTvCapture(true); } catch (error) { }
  if (window.__tvApplyScale) window.__tvApplyScale();
  /* 字体随视口缩放，卡片尺寸也跟着变：窗口尺寸变了要重算首屏顶部留白 */
  window.addEventListener('resize', function () { setTimeout(layoutFirstScreen, 120); });
  restoreSearch();
  observeStageEnd();
  /* 版本号：账号面板里显示，检查更新时也拿它兜底显示「当前版本」 */
  api('app-version').then(function (version) {
    state.version = String(version || '');
  }).catch(function () { });

  /* 启动强校验：满七天打开先真打后端验证登录态，连不上/失效原生已清登录态，
     直接进登录页并提示，不先闪首页。老包无 verify-session 时回退 account。 */
  Promise.all([
    api('content-status').catch(function () { return null; }),
    api('verify-session').catch(function (error) {
      if (String((error && error.message) || '').indexOf('未知请求') >= 0)
        return api('account').catch(function () { return null; });
      return { loggedIn: false, kicked: true, reason: '无法连接后端，已退出登录' };
    })
  ]).then(function (results) {
    var status = results[0];
    if (status && status.source) state.source = status.source;
    if (status && typeof status.unlocked === 'boolean') state.unlocked = status.unlocked;
    setAccount(results[1]);
    /* 头像只存在手机上：本地资料里没有就向服务端要一次（refresh-account 会顺带把
       头像图下下来，返回 base64），下到了再换掉左下角那个字母。 */
    if (results[1] && results[1].loggedIn) {
      api('refresh-account').then(function (profile) {
        if (profile && profile.loggedIn) setAccount(profile);
      }).catch(function () { });
      /* 预约：先拉账号里的预约列表（详情页按钮状态），再后台跑一次上线检测。
         检测走后端，失败一律静默，不打扰用户。 */
      loadReservations();
      api('reservation-check').then(function (data) {
        if (data && data.available && data.available.length) window.hgReservationReady(data.available);
      }).catch(function () { });
    }
    if (!results[1] || !results[1].loggedIn) {
      enterLogin();
      if (results[1] && results[1].kicked) toast(results[1].reason || '无法连接后端，已退出登录', true);
    } else {
      restoreSearch();
      go('home');
      loadLibrary();
    }
  });
}
boot();
