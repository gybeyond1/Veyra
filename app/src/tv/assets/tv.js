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

/* 海报墙一行几张。必须和 tv.css 里 .grid 的 repeat() 一致：
   翻行、窗口高度、上下换行都按这个数列算，改了一边不改另一边，
   按上下键就会「跳到隔一排」或者滚出半行。 */
var GRID_COLS = 8;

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
  search: { query: '', items: null, filter: 'all', pending: false, lastQuery: '' },
  library: null,
  libraryTab: 'history',
  nas: null,            /* NAS 下载任务列表 */
  nasError: '',
  detail: null,
  detailFrom: 'home',
  detailLoading: false,
  detailProgress: null, /* 上次看到的集与位置，用来把「立即播放」改成「继续播放」 */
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
var themePanel = document.getElementById('theme');
var themeGrid = document.getElementById('theme-grid');
var themeSub = document.getElementById('theme-sub');
var heroTune = document.getElementById('hero-tune');
var heroRowsEl = document.getElementById('hero-rows');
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
  { key: 'custom', name: '自定义', color: 'linear-gradient(135deg,#6C8CFF,#F5D782)' }
];
var THEME_STORE = 'veyra.tv.theme';

/* ---------------- 性能档位：固定完整效果 ----------------
   以前这里有个「高性能模式」开关，关掉会削封面尺寸、减少一帧填充数、收敛动效。
   那是当时在猜卡顿来源；实测卡顿只来自主题背景的实时 filter: blur()，
   现在背景改成「调好一次、烘焙成静态图」，实时滤镜只剩设置面板里那块小预览，
   开关就没有存在意义了 —— 直接固定在原来「高性能」那一档。 */
var perfOn = true;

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

function themeExists(key) {
  for (var i = 0; i < THEMES.length; i++) if (THEMES[i].key === key) return true;
  return false;
}
function currentTheme() {
  var saved = '';
  try { saved = localStorage.getItem(THEME_STORE) || ''; } catch (error) { saved = ''; }
  return themeExists(saved) ? saved : 'dark';
}
function applyTheme(key) {
  var next = themeExists(key) ? key : 'dark';
  document.body.setAttribute('data-tv-theme', next);
  try { localStorage.setItem(THEME_STORE, next); } catch (error) { }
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
function adjustTune(key, dir) {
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
  if (!themePanel) return;
  renderThemeGrid();
  themePanel.hidden = false;
  state.focusKey = 'theme:' + currentTheme();
  restoreFocus();
}
function closeTheme() {
  if (!themePanel) return;
  themePanel.hidden = true;
  themePanel.classList.remove('is-hero-preview');
  state.focusKey = 'acct:theme';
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
  if (seasonPanel && !alive(seasonPanel)) seasonPanel = null;
  if (producerPanel && !alive(producerPanel)) producerPanel = null;
  if (relatedGroup && !alive(relatedGroup)) relatedGroup = null;
  /* 动态码浮窗优先级最高：它开着的时候背后就是整页海报，
     不锁住的话上下左右会直接选到浮窗后面的剧集封面上。 */
  if (alive(epMenu)) return epMenu;
  if (alive(seasonPanel)) return seasonPanel;
  /* 系列组层叠在制作方面板上面，得先认它：漏了这一层，方向键会穿透到
     背后的详情页（上下滚的是整页，而不是这一层里的卡片）。 */
  if (alive(relatedGroup)) return relatedGroup;
  if (alive(producerPanel)) return producerPanel;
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
  if (cards.length <= GRID_COLS) return 0;
  /* 同一次按键里 focusScrollTop / exitToTopbar 会各问一次，卡片多时
     offsetTop 也是强制布局。按「卡片数量」记一份，数量没变就直接给。 */
  if (grid.__rowH !== undefined && grid.__rowN === cards.length) return grid.__rowH;
  var h = cards[GRID_COLS].offsetTop - cards[0].offsetTop;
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
  var lo = Math.max(0, idx - GRID_COLS + 1);
  var hi = Math.min(cards.length - 1, idx + GRID_COLS - 1);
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
  for (var p = Math.max(0, idx - GRID_COLS); p < idx; p++) {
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
  if (aboveAny > 0 && !(col <= 1 || col >= GRID_COLS - 2)) return null;

  /* 这一排是满的（一屏 8 列）：按列硬分派，前四列回最左的胶囊，
     最后两列回右边那组图标 —— 这是电视遥控器上最不会按错的分区。
     中间几列仍然就近落到顶栏，保证第一排随便哪一列按上都有反应。 */
  var fullRow = cards.length > GRID_COLS;
  if (fullRow && rowCount >= GRID_COLS) {
    if (col <= 3 && chips.length) {
      return chips[Math.min(col, chips.length - 1)];
    } else if (col >= GRID_COLS - 2) {
      if (!tools.length) return null;
      /* 倒数第二列 → 最左边那颗图标（搜索），最后一列 → 最右边那颗（设置）；
         中间那颗（我的）进了顶栏之后按左右就能到 */
      return col >= GRID_COLS - 1 ? tools[tools.length - 1] : tools[0];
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
  var box = overlay.querySelector('.ep-pop, .producer-panel, .season-pop');
  if (!box) return;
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
  var top = Infinity;
  for (var i = 0; i < cards.length; i++) {
    var t = cards[i].getBoundingClientRect().top;
    if (t < top) top = t;
  }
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
  if (cards.length <= GRID_COLS) return false;
  var card = el.closest('.card') || el;
  var idx = Array.prototype.indexOf.call(cards, card);
  if (idx < 0) return false;
  var target = idx + (direction === 'down' ? GRID_COLS : -GRID_COLS);
  if (target < 0) return false;              /* 第一排再往上：交回常规逻辑（分类条/页签） */
  if (target >= cards.length) {
    if (idx >= cards.length - GRID_COLS) {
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
  }
  /* 屏幕上第一排再往上：出海报墙，回顶上那一行
     （左边两列去分类胶囊，最右一列去搜索/最近/设置），
     不用先一路翻回整面墙的最开头。 */
  if (direction === 'up') {
    var upTo = exitToTopbar(current);
    if (upTo) { focusElement(upTo, true, 'up'); return; }
  }
  /* 海报墙内上下只在墙里走：往上滚过之后，上面那一排的屏幕坐标可能在顶栏附近，
     几何上离得更近的是分类胶囊 —— 一按上就跳到顶栏，「上一排」反而被跳过。
     所以上下先把范围收在本区域里，本区域确实没有上一排/下一排了才允许去顶栏。 */
  var scope = all;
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

/* ---------------- 卡片 ---------------- */
function cardMarkup(item, index) {
  var key = 'card:' + (item.id || index);
  var rank = Number(item.rank) || 0;
  /* 榜单卡片用名次当角标（前 3 名描金），观看记录用「第N集」，其余用评分 */
  var badge = rank ? ('#' + rank) : (item.episode ? ('第' + item.episode + '集') : (item.score || ''));
  var badgeClass = rank ? ('badge is-rank' + (rank <= 3 ? ' is-top' : '')) : 'badge';
  return '<button type="button" class="card" data-focusable data-key="' + esc(key) + '" data-id="' + esc(item.id) + '">'
    + '<span class="art"><img data-cover="' + esc(item.cover || '') + '" data-cover-w="300" alt="">'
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
  api('tags').then(function (data) {
    var rows = (data && data.items) || [];
    var list = [['', '全部'], ['new', '最新']];
    for (var i = 0; i < rows.length && list.length < 8; i++) {
      var row = rows[i] || {};
      if (!row.slug || row.slug === 'new') continue;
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
function filterList() {
  if (state.source === 'huangguo') {
    return [['all', '全部'], ['ai-duanju', '成人短剧'], ['ai-manju', '成人漫剧'], ['ai-huanlian', 'AI换脸'], ['ai-mogai', 'AI魔改']];
  }
  return [['all', '全部'], ['short', '短剧'], ['comic', '漫剧']];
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
  if (cards.length <= GRID_COLS) return;
  var rowH = cards[GRID_COLS].offsetTop - cards[0].offsetTop;
  if (rowH < 40) return;
  var h = parseFloat(grid.style.height) || grid.getBoundingClientRect().height;
  var peek = grid.getBoundingClientRect().bottom - cards[GRID_COLS].getBoundingClientRect().top;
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
  if (cards.length <= GRID_COLS) return;
  var rowH = cards[GRID_COLS].offsetTop - cards[0].offsetTop;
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
function feedCacheKey(id) { return 'veyra-tv-feed-' + id; }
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
    var incoming = list(data && data.items);
    var nextPage = data && data.nextPage ? data.nextPage : null;
    var pending = null, pendingNext = null;
    var want = GRID_COLS * 3;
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

/* ---------------- 搜索（对齐安卓端：同样的过滤与系列合并） ---------------- */
/* 手机端那套三层判据，搬过来：
   1) 形态隔离 —— 真人短剧(short) 和漫剧(comic) 是两个池子，同名也不许并组；
   2) 系列键 —— 官方 albumId 优先，其次剥掉季号后的剧名；
   3) 合并许可 —— 不同标题要并族，必须同形态且制作方(mediaId)相同。 */
function formOfTv(item) {
  var kind = String((item && item.category) || '');
  return kind || 'any';
}
function seasonNumberOf(item) {
  var direct = Number(item && item.seasonIndex) || 0;
  if (direct > 0) return direct;
  return relatedSeason(item) || 0;
}
function sameProducerTv(item, members) {
  var media = String((item && item.mediaId) || '');
  if (!media) return true;
  for (var i = 0; i < members.length; i++) if (String(members[i].mediaId || '') === media) return true;
  return false;
}
function titleRankTv(title, base) {
  var body = relatedBase(title);
  if (!base) return 1;
  if (body === base) return -1;
  if (body.indexOf(base) === 0) return 0;
  if (sameIpBase(base, body)) return 1;
  return 2;
}
function stripSeasonTitleTv(title) {
  var text = String(title || '')
    .replace(/\s*第\s*[0-9零〇一二两兩三四五六七八九十百]{1,3}\s*[季部](?=\s*[：:，,、]|\s*$)/g, '')
    .replace(/\s*[：:]\s*$/, '')
    .trim();
  return text || String(title || '系列');
}

/* 返回 entries：block = 一部剧的多季（只画一张卡，点开看季列表），single = 单卡。 */
function seriesGroups(items, query) {
  var base = relatedBase(query || '');
  var groups = {};
  var keys = [];
  var entries = [];
  var i, j;
  for (i = 0; i < items.length; i++) {
    var item = items[i];
    if (!item || item.upcoming) continue;
    var aid = String(item.albumId || '');
    var body = relatedBase(item.title);
    var handle = (aid && aid !== '0') ? ('a:' + aid) : (body ? ('t:' + body) : '');
    if (!handle) { entries.push({ kind: 'single', item: item, index: i }); continue; }
    var form = formOfTv(item);
    var key = form + '|' + handle;
    if (groups[key]) groups[key].members.push(item);
    else {
      groups[key] = { key: key, handle: handle, form: form, members: [item], index: i };
      keys.push(key);
    }
  }

  /* 标题正好等于搜索词、又没季号的孤儿组：它可能是某一族省略了「第一季」的第 1 季，
     也可能是同名的另一部剧。只有同形态 + 同制作方 + 前缀一族才并进去。 */
  if (base) {
    var families = [];
    for (i = 0; i < keys.length; i++) {
      var g = groups[keys[i]];
      if (g.handle.indexOf('t:') === 0) families.push(g);
    }
    for (i = 0; i < families.length; i++) {
      var solo = families[i];
      if (solo.members.length !== 1 || seasonNumberOf(solo.members[0])) continue;
      if (solo.handle.slice(2) !== base) continue;
      var target = null;
      for (j = 0; j < families.length; j++) {
        var other = families[j];
        if (other === solo || other.form !== solo.form) continue;
        if (other.handle.slice(2).indexOf(base) !== 0) continue;
        if (other.members.length < 2) continue;
        if (!sameProducerTv(solo.members[0], other.members)) continue;
        if (!target || other.members.length > target.members.length) target = other;
      }
      if (!target) continue;
      target.members.unshift(solo.members[0]);
      target.alias = solo.members[0].title;
      groups[solo.key] = null;
    }
  }

  for (i = 0; i < keys.length; i++) {
    var group = groups[keys[i]];
    if (!group) continue;
    if (group.members.length < 2 && !seasonNumberOf(group.members[0])) {
      entries.push({ kind: 'single', item: group.members[0], index: group.index });
      continue;
    }
    /* 组里没标季号的那条通常就是第 1 季，补上；其余没季号的夹在 1 和 2 之间 */
    var seasons = group.members.slice();
    var ranked = [];
    var hasFirst = false;
    for (j = 0; j < seasons.length; j++) {
      ranked[j] = seasonNumberOf(seasons[j]);
      if (ranked[j] === 1) hasFirst = true;
    }
    if (!hasFirst) {
      for (j = 0; j < seasons.length; j++) if (!ranked[j]) { ranked[j] = 1; break; }
    }
    for (j = 0; j < seasons.length; j++) if (!ranked[j]) ranked[j] = 1.5;
    var order = [];
    for (j = 0; j < seasons.length; j++) order.push({ item: seasons[j], n: ranked[j] || 99, i: j });
    order.sort(function (a, b) { return a.n - b.n || a.i - b.i; });
    seasons = order.map(function (row) { return row.item; });
    var lead = seasons[0];
    for (j = 0; j < seasons.length; j++) if (seasonNumberOf(seasons[j]) === 1) { lead = seasons[j]; break; }
    entries.push({
      kind: 'block', key: group.key, index: group.index, form: group.form,
      title: group.alias || stripSeasonTitleTv((lead && lead.title) || '系列'),
      cover: (lead && lead.cover) || '', seasons: seasons
    });
  }

  /* 同档内系列块连着排、且排在单卡前面；块与块之间季数多的在上 */
  entries.sort(function (a, b) {
    var diff = titleRankTv(a.title || (a.item && a.item.title), base) - titleRankTv(b.title || (b.item && b.item.title), base);
    if (diff) return diff;
    var blockA = a.kind === 'block' ? 1 : 0;
    var blockB = b.kind === 'block' ? 1 : 0;
    if (blockA !== blockB) return blockB - blockA;
    if (blockA && blockB) return b.seasons.length - a.seasons.length || a.index - b.index;
    return a.index - b.index;
  });
  return entries;
}

/* 系列卡：封面用第 1 季，角标写「共 N 季」，点开弹季列表 —— 电视上不摆左右滑的卡组。 */
var seasonBlocks = {};
function seriesCardMarkup(block) {
  var cover = block.cover || (block.seasons[0] && block.seasons[0].cover) || '';
  return '<button type="button" class="card" data-focusable data-key="series:' + esc(block.key) + '" data-series="' + esc(block.key) + '">'
    + '<span class="art"><img data-cover="' + esc(cover) + '" data-cover-w="300" alt="">'
    + '<i class="badge is-season">共 ' + block.seasons.length + ' 季</i>'
    + '</span><span class="name">' + esc(block.title) + '</span></button>';
}

var seasonPanel = null;
var seasonReturnKey = '';
function openSeasonMenu(key) {
  var block = seasonBlocks[key];
  if (!block) return;
  closeSeasonMenu();
  seasonReturnKey = 'series:' + key;
  var layer = document.createElement('div');
  layer.id = 'season-menu';
  layer.className = 'season-layer';
  var html = '<section class="season-pop" role="dialog" aria-modal="true">'
    + '<h2>' + esc(block.title) + '<span>共 ' + block.seasons.length + ' 季</span></h2>'
    + '<div class="season-grid">';
  for (var i = 0; i < block.seasons.length; i++) {
    var item = block.seasons[i];
    var n = seasonNumberOf(item);
    var label = n ? ('第' + n + '季') : (item.season || '');
    if (!label) {
      /* 没季号的通常是省了「第一季」的主剧：用它的本名，别写成「正片」 */
      var plain = stripSeasonTitleTv(item.title);
      label = plain && plain !== block.title ? plain : '第1季';
    }
    html += '<button type="button" class="season-item" data-focusable data-key="season:' + esc(item.id) + '" data-season-id="' + esc(item.id) + '">'
      + '<strong>' + esc(label) + '</strong><small>' + esc(item.episodeLabel || '') + '</small></button>';
  }
  html += '</div></section>';
  layer.innerHTML = html;
  document.body.appendChild(layer);
  seasonPanel = layer;
  var first = layer.querySelector('[data-focusable]');
  if (first) { state.focusKey = first.dataset.key; focusElement(first, false); }
}
function closeSeasonMenu() {
  if (seasonPanel && seasonPanel.parentNode) seasonPanel.parentNode.removeChild(seasonPanel);
  seasonPanel = null;
  if (seasonReturnKey) { state.focusKey = seasonReturnKey; seasonReturnKey = ''; }
}

function filteredSearchItems() {
  var all = list(state.search.items);
  if (state.search.filter === 'all') return all;
  var out = [];
  for (var i = 0; i < all.length; i++) {
    var item = all[i];
    if (item.category) { if (item.category === state.search.filter) out.push(item); continue; }
    var title = String(item.title || '');
    var hit;
    if (state.search.filter === 'ai-huanlian') hit = /AI\s*换脸/.test(title);
    else if (state.search.filter === 'ai-mogai') hit = /AI\s*魔改/.test(title);
    else if (state.search.filter === 'ai-manju') hit = /漫剧/.test(title);
    else hit = !/AI\s*(换脸|魔改)|漫剧/.test(title);
    if (hit) out.push(item);
  }
  return out;
}

/* 扫码输入二维码：电视打字太难受，直接常显在搜索框旁边 */
var qrCache = { url: '', html: '' };
function searchQrMarkup() {
  var info = null;
  try { info = JSON.parse(window.AndroidHost.relayInfo()); } catch (error) { }
  var url = info && info.url ? info.url : '';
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
    + '<p class="cap">手机扫码 → 输入剧名<br>文字直接推到电视搜索</p>';
}

function renderSearch() {
  resetFirstScreen();
  var filters = filterList();
  var query = state.search.query;
  var items = filteredSearchItems();
  var loading = state.search.items === null;
  var hasResults = !!(state.search.items && state.search.items.length);

  /* 搜索页顶栏只放三颗按钮（靠右），搜索框和二维码在下面 */
  toplineMarkup('');
  var html = ''
    + '<div class="search-head">'
    + '<div class="search-main">'
    + '<div class="search-box" data-focusable data-key="search-box" tabindex="0">'
    + '<input id="search-input" type="text" value="' + esc(query) + '" placeholder="输入剧名，或手机扫码输入" autocomplete="off">'
    + '</div>'
    + '<p class="search-hint">按 OK 调出键盘；也可以扫右边的二维码，用手机把字推过来</p>'
    + '</div>'
    + '<div class="search-qr">' + searchQrMarkup() + '</div>'
    + '</div>';

  if (query) {
    var chips = '<div class="chips">';
    for (var i = 0; i < filters.length; i++) {
      var active = filters[i][0] === state.search.filter;
      chips += '<button type="button" class="chip' + (active ? ' is-active' : '') + '" data-focusable data-key="filter:' + esc(filters[i][0]) + '" data-filter="' + esc(filters[i][0]) + '">' + esc(filters[i][1]) + '</button>';
    }
    chips += '</div>';
    html += chips;
  }
  if (loading && query) html += '<p class="empty">正在搜索「' + esc(query) + '」…</p>';
  else if (!query) {
    /* 没搜过时别留一整页黑：把搜过的关键词摆出来，按一下就能重搜 */
    var recent = recentSearches();
    if (recent.length) {
      html += '<p class="search-count">最近搜索</p><div class="chips">';
      for (var r = 0; r < recent.length; r++) {
        html += '<button type="button" class="chip" data-focusable data-key="recent:' + esc(recent[r]) + '" data-recent="' + esc(recent[r]) + '">' + esc(recent[r]) + '</button>';
      }
      html += '</div>';
    } else {
      html += '<p class="empty">输入关键词开始搜索</p>';
    }
  }
  else if (!items.length) html += '<p class="empty">没有找到「' + esc(query) + '」</p>';
  else {
    /* 上次的结果一直留在页面上，直到下次搜索覆盖它 */
    html += '<p class="search-count">' + esc(query) + ' · ' + items.length + ' 部作品'
      + (loading ? ' · 正在更新…' : '') + '</p>';
    var entries = seriesGroups(items, query);
    seasonBlocks = {};
    var cards = '';
    for (var e = 0; e < entries.length; e++) {
      if (entries[e].kind === 'block') {
        seasonBlocks[entries[e].key] = entries[e];
        cards += seriesCardMarkup(entries[e]);
      } else cards += cardMarkup(entries[e].item, e);
    }
    html += cards ? ('<div class="grid">' + cards + '</div>') : '<p class="empty">没有找到匹配的影片</p>';
    fillSeriesGapsTv(entries, query);
  }
  view.innerHTML = html;
  paintCovers(view);
  syncBackdropFromFocus();

  var input = document.getElementById('search-input');
  if (input) {
    input.onkeydown = function (event) {
      if (event.keyCode === 13) { event.preventDefault(); runSearch(input.value.trim()); }
    };
    input.onblur = function () {
      try { window.AndroidHost.setTvCapture(true); } catch (error) { }
    };
  }
  restoreFocus();
  applyPendingRestore();
}

/* 缺季补齐：组好的系列里季号中间断层（12 → 14）时，拿制作方把缺的那一季找回来。
   站内搜索按标题匹配，某一季偶尔就是不回；手机端已经是这套，电视照抄。
   只在真断层时发一次请求，失败不影响已显示的结果。 */
var searchFillKeyTv = '';
function tvSeriesHasGap(block) {
  var numbers = [];
  for (var i = 0; i < block.seasons.length; i++) {
    var n = seasonNumberOf(block.seasons[i]);
    if (n > 0) numbers.push(n);
  }
  if (numbers.length < 2) return false;
  numbers.sort(function (a, b) { return a - b; });
  return numbers[numbers.length - 1] - numbers[0] + 1 > numbers.length;
}

function fillSeriesGapsTv(entries, query) {
  if (!entries || !entries.length) return;
  var key = query + '|' + state.search.filter;
  if (searchFillKeyTv === key) return;
  var targets = [];
  for (var i = 0; i < entries.length && targets.length < 2; i++) {
    if (entries[i].kind === 'block' && tvSeriesHasGap(entries[i])) targets.push(entries[i]);
  }
  if (!targets.length) { searchFillKeyTv = key; return; }
  searchFillKeyTv = key;
  var pending = targets.length;
  var added = 0;
  var done = function () {
    pending--;
    if (pending > 0) return;
    if (added && state.route === 'search' && state.search.query === query) renderSearch();
  };
  targets.forEach(function (block) {
    var holder = null;
    for (var k = 0; k < block.seasons.length; k++) {
      if (block.seasons[k].author) { holder = block.seasons[k]; break; }
    }
    if (!holder) { done(); return; }
    var base = relatedBase(block.title);
    api('producer-works', { name: holder.author, mediaId: holder.mediaId || '', page: 1 }).then(function (data) {
      var rows = list(data && data.items);
      var known = {};
      var hasSeason = {};
      for (var j = 0; j < state.search.items.length; j++) known[String(state.search.items[j].id)] = true;
      for (var s = 0; s < block.seasons.length; s++) {
        var sn = seasonNumberOf(block.seasons[s]);
        if (sn > 0) hasSeason[sn] = true;
      }
      for (var r = 0; r < rows.length; r++) {
        var row = rows[r];
        if (!row || !row.id || known[String(row.id)]) continue;
        if (relatedBase(row.title) !== base) continue;
        var rowSeason = seasonNumberOf(row);
        if (rowSeason && hasSeason[rowSeason]) continue;
        known[String(row.id)] = true;
        if (rowSeason) hasSeason[rowSeason] = true;
        /* 补的条目只有剧名/封面：系列键和季号从这一组继承，否则会掉进另一个分组 */
        var anchor = block.seasons[0] || {};
        state.search.items.push({ id: row.id, title: row.title, cover: row.cover, episodeLabel: row.episodeLabel,
          category: block.form, albumId: anchor.albumId || row.albumId || '', seasonIndex: rowSeason || 0,
          mediaId: row.mediaId || holder.mediaId || '', author: holder.author });
        added++;
      }
      done();
    }).catch(function () { done(); });
  });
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
      slim.push({ id: it.id, title: it.title, cover: it.cover, score: it.score, albumId: it.albumId, seasonIndex: it.seasonIndex, category: it.category, episodeLabel: it.episodeLabel });
    }
    window.localStorage.setItem(SEARCH_STORE, JSON.stringify({ query: query, items: slim, at: Date.now() }));
  } catch (error) { }
}
function restoreSearch() {
  try {
    var raw = window.localStorage.getItem(SEARCH_STORE);
    if (!raw) return;
    var saved = JSON.parse(raw);
    if (!saved || !saved.query || !saved.items || !saved.items.length) return;
    state.search.query = String(saved.query);
    state.search.items = saved.items;
  } catch (error) { }
}

function runSearch(query) {
  if (!query) { toast('先输入剧名'); return; }
  /* 新搜索开始：旧结果先留在屏幕上，等新结果回来再整体覆盖 */
  state.search.lastQuery = state.search.query;
  state.search.query = query;
  state.search.filter = 'all';
  renderSearch();
  api('search', { query: query }).then(function (data) {
    if (state.search.query !== query) return;
    state.search.items = list(data && data.items);
    saveSearch(query, state.search.items);
    if (state.route === 'search') renderSearch();
  }).catch(function (error) {
    if (state.search.query !== query) return;
    state.search.items = [];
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
  else if (!ready) badge = '下载中';
  else badge = item.episodeCount ? ('全 ' + item.episodeCount + ' 集') : '已下载';
  if (item.kind === 'desktop' || item.kind === 'tv' || item.kind === 'android') {
    var label = item.kind === 'desktop' ? '电脑' : item.kind === 'tv' ? '电视' : '手机';
    badge = item.deviceName ? (label + ' · ' + item.deviceName) : label;
  }
  return '<button type="button" class="card' + (ready ? '' : ' is-dim') + '" data-focusable data-key="' + esc(key) + '" data-nas="' + esc(item.id) + '" data-nas-ready="' + (ready ? '1' : '') + '">'
    + '<span class="art"><img data-cover="' + esc(item.cover || '') + '" data-cover-w="300" alt="">'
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
    + '<button type="button" class="chip' + (tab === 'history' ? ' is-active' : '') + '" data-focusable data-key="tab:history" data-tab="history">观看记录</button>'
    + '<button type="button" class="chip' + (tab === 'bookmarks' ? ' is-active' : '') + '" data-focusable data-key="tab:bookmarks" data-tab="bookmarks">收藏</button>'
    + '<button type="button" class="chip' + (tab === 'nas' ? ' is-active' : '') + '" data-focusable data-key="tab:nas" data-tab="nas">下载</button>'
    + '</div>');
  var html = '';
  if (tab === 'nas') {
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
    html += gridMarkup(tab === 'history' ? history : bookmarks, tab === 'history' ? '还没有观看记录' : '还没有收藏');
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
    /* 首页已经不放观看记录，library 数据只影响「我的」——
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

function playNas(id) {
  var task = null;
  for (var i = 0; i < list(state.nas).length; i++) if (String(state.nas[i].id) === String(id)) task = state.nas[i];
  if (task && task.status !== 'done' && task.status !== 'ready') { toast('这部还没下载完，等它下载好再播'); return; }
  if (task && (task.kind === 'desktop' || task.kind === 'tv' || task.kind === 'android')) {
    if (!task.url) { toast(task.merged ? '这台设备没有可用的局域网地址，确认在同一 Wi-Fi' : '对面还没合并成品，等它合并好再播', true); return; }
    api('open-desktop-player', { url: task.url, title: task.title })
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
  /* 一集都没有就别再写「立即播放」，点了只会弹「无效集数」 */
  if (state.detail && !list(state.detail.episodes).length) return '暂无可播放剧集';
  return resume ? ('继续播放 · 第' + resume.episode + '集') : '立即播放';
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
    var text = playButtonText();
    if (btn.textContent !== text) btn.textContent = text;
    if (state.detailLoading || !list(state.detail && state.detail.episodes).length) btn.setAttribute('disabled', 'disabled');
    else btn.removeAttribute('disabled');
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

  var producerChip = producerChipHtml();

  var relatedHtml = relatedBlockHtml();

  var resume = resumePlan();
  var playText = playButtonText();
  var resumeLine = resumeLineText();

  /* 结构：上半区 = 海报 + 信息（两列，等高），下半区 = 相关作品通栏。
     集数网格放进信息列里用 margin-top:auto 顶到底，底边和海报底边齐平；
     相关作品从海报下沿、最左列开始往下铺，不再挤在右栏里。 */
  view.innerHTML = '<div class="detail">'
    + '<div class="detail-hero">'
    + '<div class="detail-art"><img data-cover="' + esc(data.cover || '') + '" data-cover-w="640" alt=""></div>'
    + '<div class="detail-info">'
    + '<h1>' + esc(data.title || '') + '</h1>'
    + '<p class="meta">' + esc(data.score || '') + '　' + esc(data.episodeLabel || '') + producerChip + '</p>'
    + (resumeLine ? '<p class="resume-line">' + esc(resumeLine) + '</p>' : '')
    + '<p class="desc">' + esc(data.description || '') + '</p>'
    + '<div class="actions detail-actions">'
    + '<button type="button" class="btn primary" data-focusable data-key="play" data-play="1"' + (state.detailLoading || !list(data.episodes).length ? ' disabled' : '') + '>' + playText + '</button>'
    + (resume ? restartBtnHtml() : '')
    + '<button type="button" class="btn" data-focusable data-key="bookmark" data-bookmark="1">' + (data.bookmarked ? '已收藏' : '收藏') + '</button>'
    + epTriggerHtml()
    + '</div>'
    + '<div class="detail-eps" data-eps-block>' + epsBlockHtml() + '</div>'
    + '</div></div>'
    + relatedHtml
    + '</div>';
  paintCovers(view);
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

/* 制作方按钮 / 相关作品块：详情页第一次画和后来补画共用同一份 HTML，
   两边各写一遍迟早会走样。 */
function producerChipHtml() {
  var producer = state.detailProducer;
  if (!producer || !producer.name) return '';
  return '<button type="button" class="btn producer-btn" data-focusable data-key="producer" data-producer="1">制作方 · ' + esc(producer.name) + '</button>';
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
  var meta = view.querySelector('.detail-info .meta');
  if (meta) {
    var chip = meta.querySelector('[data-producer]');
    var producer = state.detailProducer;
    if (producer && producer.name) {
      if (chip) chip.textContent = '制作方 · ' + producer.name;
      else meta.insertAdjacentHTML('beforeend', producerChipHtml());
    } else if (chip && chip.parentNode) {
      chip.parentNode.removeChild(chip);
    }
  }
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
  state.detailProducer = null;
  state.detailRelated = [];
  api('producer', { id: id }).then(function (res) {
    if (String((state.detail && state.detail.id) || '') !== id) return;
    state.detailProducer = res && res.name ? res : null;
    paintDetailExtras();
  }).catch(function () { });
  api('related', { id: id, title: title || '' }).then(function (res) {
    if (String((state.detail && state.detail.id) || '') !== id) return;
    state.detailRelated = list(res && res.items);
    paintDetailExtras();
  }).catch(function () { });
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
var producerGroups = [];
var groupReturnKey = '';

function openRelatedGroup(index, ns) {
  var blocks = ns === 'producer' ? producerGroups : (state.detailGroups || []);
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

/* ---------------- 制作方作品（遥控器可点） ---------------- */

/* 一张都不硬铺：归属由后端逐条核对 author（必要时再核 media_id）。
   以前这里先把「相关作品里的同系列」铺上，可相关作品本身混着「灵界篇」
   「凡人修仙…聚宝仙鼎」这类同 IP 不同名的剧，于是面板标题写着 A，
   底下却列着几十部别人的剧。季号只用来排序。 */
function producerRowOf(item) {
  var season = seasonNumberOf({ title: item.title });
  var label = [season ? ('第' + season + '季') : '', item.episodeLabel || ''].filter(Boolean).join(' · ');
  return { id: item.id, title: item.title, cover: item.cover,
    episodeLabel: label || item.episodeLabel || '', seasonIndex: season };
}

/* 这组作品里占大头的那条系列：红果第一季的标题通常不带「第一季」，
   只有知道主系列是谁，才能把那条无季号的当第 1 季排到最前。 */
function producerAnchorBase(rows) {
  var tally = { }, best = '', count = 0;
  for (var i = 0; i < rows.length; i++) {
    var base = relatedBase(rows[i].title);
    if (!base) continue;
    tally[base] = (tally[base] || 0) + 1;
  }
  for (var key in tally) if (tally.hasOwnProperty(key) && tally[key] > count) { best = key; count = tally[key]; }
  return count >= 2 ? best : '';
}

function producerRowsSort(a, b, anchor) {
  var rankOf = function (item) {
    var season = Number(item.seasonIndex) || 0;
    if (season) return season;
    return anchor && relatedBase(item.title) === anchor ? 1 : 999;
  };
  var ra = rankOf(a), rb = rankOf(b);
  if (ra !== rb) return ra - rb;
  return String(a.title || '').localeCompare(String(b.title || ''), 'zh');
}

function openProducerPanel() {
  var producer = state.detailProducer;
  if (!producer || !producer.name) return;
  closeProducerPanel();
  var layer = document.createElement('div');
  layer.id = 'producer';
  layer.className = 'producer-layer';
  /* 面板本身不做焦点目标：遥控器选中整块面板既没有可执行的动作，
     还会把「在封面之间左右移动」变成「选中了一大块」，方向键立刻失去参照。 */
  layer.innerHTML = '<section class="producer-panel" role="dialog" aria-modal="true">'
    + '<h2>制作方 · ' + esc(producer.name) + '</h2>'
    + '<p class="producer-status" data-producer-status>正在检索作品…</p>'
    + '<div class="grid producer-grid" data-producer-grid></div>'
    + '</section>';
  document.body.appendChild(layer);
  producerPanel = layer;
  var panel = layer.querySelector('.producer-panel');
  var grid = layer.querySelector('[data-producer-grid]');
  var status = layer.querySelector('[data-producer-status]');
  var current = String((state.detail && state.detail.id) || '');
  var seen = { };
  var rows = [];
  /* 当前这一季必须留在组里。制作方作品是拿搜索捞候选的，经常恰好漏掉正在看的这一季，
     少了它系列组就成了「全 15 季」，点进去第 16 季无处可寻。 */
  if (current && state.detail) {
    var self = producerRowOf({ id: current, title: state.detail.title || '', cover: state.detail.cover || '' });
    var detailSeason = Number(state.detail.seasonIndex) || 0;
    if (detailSeason) self.seasonIndex = detailSeason;
    self.isCurrent = true;
    rows.push(self);
    seen[current] = true;
  }
  var addRows = function (incoming) {
    var added = 0;
    for (var i = 0; i < incoming.length; i++) {
      var item = incoming[i];
      var id = String((item && item.id) || '');
      if (!id || seen[id]) continue;
      seen[id] = true;
      rows.push(producerRowOf(item));
      added++;
    }
    return added;
  };
  /* 打开就把焦点收进面板：留在背后的「制作方」按钮上，按 OK 会再开一次，
     按方向键则会跑到相关作品去 —— 真机上就是「按了没反应、焦点不见了」。 */
  /* 数据没回来之前不落焦点：面板不是焦点目标，第一张封面到了再交给它 */
  var focusPanel = function () {
    if (!panel || !document.body.contains(panel)) return;
    state.focusKey = '';
  };
  focusPanel();
  var paint = function (moveFocus, keepKey) {
    var anchor = producerAnchorBase(rows);
    rows.sort(function (a, b) { return producerRowsSort(a, b, anchor); });
    /* 这一整页本来就是同一位制作方，所以只剩标题这一把尺子：
       标题同源的聚成卡片组，凑不成组的单卡按季数排。 */
    for (var r = 0; r < rows.length; r++) {
      rows[r].author = producer.name;
      rows[r].mediaId = producer.mediaId || '';
    }
    producerGroups = buildRelatedTv(rows, producer);
    grid.innerHTML = producerGroups.map(function (block, index) {
      return block.group ? groupCardMarkup(block, index, 'producer') : cardMarkup(block.item, index);
    }).join('');
    paintCovers(grid);
    if (!moveFocus) return;
    if (!panel || !document.body.contains(panel)) return;
    /* 重画会换掉节点，焦点框留在旧节点上就等于消失了：按 key 找回同一张卡，
       找不回（组卡变单卡之类）就落第一张。
       这里不再判断「焦点是否已经在面板外」—— 面板是模态层，焦点本来就该被拉进来；
       以前那一道拦截让焦点永远留在背后的详情页，遥控器按确定就是继续播放。 */
    var target = null;
    if (keepKey) {
      var nodes = grid.querySelectorAll('[data-focusable]');
      for (var i = 0; i < nodes.length; i++) {
        if (nodes[i].dataset.key === keepKey) { target = nodes[i]; break; }
      }
    }
    if (!target) target = grid.querySelector('[data-focusable]');
    if (target) { state.focusKey = target.dataset.key; focusElement(target, false); }
  };
  /* 先把手上这一条（当前季）画出来并落焦点：等接口回来这几百毫秒里面板是空的，
     焦点还留在背后的播放按钮上，按一下确定就继续播放了。 */
  paint(true);
  api('producer-works', { name: producer.name, mediaId: producer.mediaId || '', page: 1 }).then(function (data) {
    addRows(list(data && data.items));
    if (!rows.length) {
      status.textContent = '这家制作方暂时没有其他作品';
      return;
    }
    status.textContent = '共 ' + rows.length + ' 部';
    paint(true, state.focusKey);
  }).catch(function () {
    status.textContent = rows.length ? '共 ' + rows.length + ' 部 · 更多暂时读不到' : '作品暂时无法读取';
    if (rows.length) paint(true, state.focusKey);
  });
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
  if (producerPanel || relatedGroup) {
    overlay = {
      producer: producerPanel || null,
      group: relatedGroup || null,
      returnKey: groupReturnKey || 'producer',
      groupKey: relatedGroup ? state.focusKey : ''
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
  state.detailExtrasId = snap.extrasId;
  state.epGroup = snap.epGroup;
  state.detailLoading = false;
  document.body.classList.add('route-detail');
  view.innerHTML = snap.html;
  stage.scrollTop = snap.scrollTop || 0;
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
    state.focusKey = snap.overlay.group ? snap.overlay.groupKey : 'producer';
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

function openDetail(id) {
  if (id == null) return;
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
     详情数据回来后 hydrateCovers 会用正确的封面覆盖一次（通常就是同一张）。 */
  var seed = document.querySelector('.card.is-focused .art img');
  /* 网页详情 404 改用 App 详情兜底时后端给不出封面，别把已经渲染好的这张图弄没了。 */
  var seedCover = seed ? (seed.getAttribute('data-cover') || seed.src || '') : '';
  /* 待播 / 已下线的剧后端只能回一集都没有的空壳，标题这类只有卡片上有，先记下来。 */
  var seedCard = document.querySelector('.card.is-focused');
  var seedTitle = seedCard && seedCard.querySelector('.name') ? seedCard.querySelector('.name').textContent : '';
  applyBackdropMode();
  if (seed && seed.src) setBackdrop(seed.src, seed.getAttribute('data-cover'));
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
  api('bookmark', { id: String(data.id), saved: next }).then(function () {
    data.bookmarked = next;
    paintDetailStatus();
    toast(next ? '已收藏' : '已取消收藏');
  }).catch(function (error) { toast(error.message || '操作失败', true); });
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
    state.focusKey = mem ? mem.focusKey : 'search-box';
    setActiveNav('search'); renderSearch();
  } else if (tab === 'library') {
    state.route = 'library';
    state.focusKey = mem ? mem.focusKey : ('tab:' + state.libraryTab);
    setActiveNav('library'); renderLibrary();
    loadLibrary();
    if (state.libraryTab === 'nas') loadNas();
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
          return;
        }
      }
      focused.click();
    }
  }
};

window.hgBack = function () {
  if (epMenu) { closeEpMenu(); return true; }
  if (seasonPanel) { closeSeasonMenu(); restoreFocus(); return true; }
  /* 系列组是叠在制作方面板上面的一层：必须先收它。
     原来先判制作方面板，按一次返回就把底下那层拆了、上面这层还挂在屏幕上，
     焦点只能在组里乱跳（看着像「卡一下回到第一张封面」），再按一次就直接掉回详情页。 */
  if (relatedGroup) { closeRelatedGroup(); state.focusKey = groupReturnKey || 'producer'; restoreFocus(); return true; }
  if (producerPanel) { closeProducerPanel(); state.focusKey = 'producer'; restoreFocus(); return true; }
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

  /* 平板上没有返回键：点弹窗外的空白就收起来，不用再去找「关闭」。
     只认遮罩本身（点面板内的空白不算），避免刚打开就被关掉。 */
  if (epMenu && target.id === 'ep-menu') { closeEpMenu(); return; }
  if (seasonPanel && target.id === 'season-menu') { closeSeasonMenu(); restoreFocus(); return; }
  var seasonPick = target.closest('[data-season-id]');
  if (seasonPick) {
    var seasonId = seasonPick.getAttribute('data-season-id');
    closeSeasonMenu();
    /* 在另一季的详情页里换季，同样是「下一层」：返回要回到刚才那一季 */
    if (seasonId && state.route === 'detail' && String((state.detail && state.detail.id) || '') !== String(seasonId)) {
      keepReturningDetail();
      parkDetailOverlays();
    }
    if (seasonId) openDetail(seasonId);
    return;
  }
  var seriesCard = target.closest('[data-series]');
  if (seriesCard) { openSeasonMenu(seriesCard.getAttribute('data-series')); return; }
  var epToggle = target.closest('[data-ep-menu]');
  if (epToggle) { epMenu ? closeEpMenu() : openEpMenu(); return; }
  if (producerPanel && target.id === 'producer') { closeProducerPanel(); state.focusKey = 'producer'; restoreFocus(); return; }
  if (relatedGroup && target.id === 'related-group') { closeRelatedGroup(); state.focusKey = groupReturnKey || 'producer'; restoreFocus(); return; }
  var producerBtn = target.closest('[data-producer]');
  if (producerBtn) { openProducerPanel(); return; }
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
    return;
  }

  var playButton = target.closest('[data-play]');
  if (playButton) {
    var plan = resumePlan();
    play(state.detail, plan ? plan.episode : 1, plan ? plan.restart : false);
    return;
  }

  var restart = target.closest('[data-restart]');
  if (restart) { play(state.detail, 1, true); return; }

  var recent = target.closest('[data-recent]');
  if (recent) { runSearch(recent.dataset.recent); return; }

  var nasCard = target.closest('[data-nas]');
  if (nasCard) {
    if (nasCard.dataset.nasReady !== '1') { toast('这部还没下载完，等它下载好再播'); return; }
    playNas(nasCard.dataset.nas);
    return;
  }

  var bookmark = target.closest('[data-bookmark]');
  if (bookmark) { toggleBookmark(); return; }

  var episode = target.closest('[data-episode]');
  if (episode) {
    if (epMenu) closeEpMenu();
    play(state.detail, Number(episode.dataset.episode));
    return;
  }

  if (target.closest('[data-account]')) { openAccount(); return; }
  if (target.closest('#account-theme')) { openTheme(); return; }
  if (target.closest('#account-decode')) { toggleDecode(); return; }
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
  if (target.closest('#account-privacy-back')) { closePrivacy(); return; }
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
   7 张高质量竖版做左侧扇形堆叠，30 张低质量铺满压暗背景墙，完全离线。
   之前用的是一批 webp，根本不是短剧封面 —— 现在和 WebUI 用同一批图。 */
var LOGIN_POSTERS = {
  bg: 'data:image/jpeg;base64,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',
  hi: ["data:image/jpeg;base64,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", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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"],
  lo: ["data:image/jpeg;base64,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", "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABIMDRANCxIQDhAUExIVGywdGxgYGzYnKSAsQDlEQz85Pj1HUGZXR0thTT0+WXlaYWltcnNyRVV9hnxvhWZwcm7/2wBDARMUFBsXGzQdHTRuST5Jbm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm7/wAARCAC0AHgDASIAAhEBAxEB/8QAGwAAAgMBAQEAAAAAAAAAAAAAAwUABAYCAQf/xAA5EAACAQMDAwMCBAUCBQUAAAABAgMABBESITEFE0EiUWFxgQYUkcEyQqGx0RXhIzNSYvEWJEOE8P/EABcBAQEBAQAAAAAAAAAAAAAAAAECAAP/xAAcEQEBAAIDAQEAAAAAAAAAAAAAAQIRITFBEiL/2gAMAwEAAhEDEQA/AM6F29VBbIajMBvmpAtrJMqT3RjBOMhP3JptaR3aWF3favysRk0DLAEbUFI5XcokbsynBCqTg/atdbWlh0ayaTFxcidDqCEesAE87bYqTPcSxwWaWwtbCeMSM0AJZc8AjGNyanatMiGVW0sRqHgHNdqQTjIBoXUrQ2vVp7W3MjrG2F9BDEfSn3R+iTTfh26WS3C3LyDtGVcFRtv7+9O20UGVAQOa9USyyaYYnkOcelSd/tR+hTL0z8QBL3tncxuzHKj5FasvN+UcPKwQHBWIAgAA5yE34wean6uz8zTJ3UFzZ2yz3FvIkZOASPNUWuvQCo3PkjYUw631L/V7u3sOnu8ltFhY9W2T7n4HzTOWPp9nHZWUpT8uoMstwxzrIO4X6n+lNypmMpIuOGOG8jGK6UF2KRKWcAnSBvTrrfbtpHu5bAXC9vYyyBFGeNKjcn3oHSOlC1eLqFzdI3pLxxxHLEY359q31wmTktsY5Lq47JeNHbOkOdP2+tFnhktZe1OoVwM4yDTDp8VjJcT3sM8hmKs8cC4LLnkk/c1QmWUBpUhEQ1eppcFz8/8A41vo/LgLk1K6hXJ3NSrc1VnAX1jc+aL022jvLyNX/wCQpzI+Ntt8V7cGNmMYjcng4XNF7sVhbdnuFkALlAcanP7bVztdcZ60KdTS76zcW6RQtZ28YQyt4zuQB5ycfpQOqX8bWd1NeTXiLsIYwdAJ8Yx/c1lYL8RwdiRCYdWt1TYyH5PgVftfxK63jNNaI6EYjjG+n9ea2hxQvw9Z9Qlulu7CeFJEJBaVtzkb7eae9Tks7iOC26p1Qd1CWnaNsaj4G3+KUvJYTxyiC2uWuXI1djKqpJ4Ixjmld/YtYzhJ1dCyhgCQdjR2bNGNpY2c19cSW8E0tpDujJMBv4ySBTW66qZrcL2rQRvCZVNxIXYgeMDA+grN9PiuLiX8tbu6LOdDf9OPnFEl6LPEkDPoHefQoGWI+Tgf05rbjL3Vo5bvpUd3awRC2VRrkjiKMOQRzuM80PqFxDPddMhi7ckcKKMQ58kZ580aXpc1t0m5AvmeJASFBwpIOD788eN6GnQpILVby3nd5hpeMImjB+rEcY8fFH1DJY96z1FGu5rd7REkOlTO+5QbcD6URZ+m9Lgb8r3Lm6kXQm+CvztwCa4k6GXxJcykSSxguGcFhKT7ckAUpjuJ7GeRIGVWBKFlAOd/BNM1eheOzZml6d0sw2p1XlyNc2ncqAeBQ7tp4ulxW8urEjbsdznk1St1v5LxZljmmmB5KncVbSO5uJwJF0dsY0E500+t46hXCjOdqlG7ehGYnbxUq3N7dQsVTta3Yb4Xj7nxVM2jxujyxPLJyTtgfrTizLyIrgEKfGasT9uOMtLiIf8AVU1cjN3TokZ/9oEJ4d3JP2AwK6sHhghD3LAFnEoGAThfHxk1euoluWAgjWc85ZgP96XTwPC4TsRpnk/xGpvSpOeB47u2t7ua4WdZDNiQa1bUras4OPv/AEq5NcT3swl6f27gwRMxVkDkj3IO2wwPes/MuHwBgDya0/4UmP5eRbdFiQMA7FvXMTn9AB4H60WTtruXSnE3WIhHfTJO0GHkCoMKCNiSBxVeTq4kjVJY5IxGwaMxuAQRsKd/iIC76bPFbuD2JwSZGcsxPpCjOxNULKO+sraNf9L6fFKP/nutOo/Yn9qPzeW5nClJ1m4uImSI6HeXKqoySMf34o/ULfqL9OaW8TGsoVjZ8yaVBGrHONzk11aWsll1ZnuEhuDINfbtkWQbnfGdlxT+96jGLSFXMaq6lQizCAADOcFc77gY3Fb8xv1WWh6jdEp/yyFACgg+kDgZ5NAS3BuHZpdLg5GQCd/rVZ2ga5YxxPGmdkVtRH3q9axJNLvFcqAP4gCf7Cq6pklx5qSQydxnmkZ87qSSc/WrnTSq6gBgkZOBXt5bKkCMqtgH1F8/5oNk+iaMAA5OCOKYmrMnqViDsB581KtzRJG8TuAqasEZ9x5qVttoUOvTbBXb1bYUe5NJJ7qa7k1THPsDwPpXPVL0hxGSWCbKpPnyf2oNtLLIpDxbDfK+KRbvoeItGwZGwfrTqwSLqcRWRF7i/wAY/wCr5pIyErqTGn4qxZXPZ1PqKtjBK+DU1WN1TafoEWjUkBZuAqkAD5pLdzP0x+xEscT5BdEyWbz6m/YVsrq4jj6c9yCSoj1AqcePevm00hllaRskscn5qcZvtWWdi1NdvdGQTyPoZzJ2w/pBNBbTK5LK8jY5ZjmuEfA2AoyTLHIokiR1OzE8/Y+KvWnP7te2n5bUpdCFJwWHK/bzTxLBeoLG8yKkEa6YkjOAd9z9D7UkMS9pnjLDfJzwQeCPuMVo/wAHSLJHLCzA6d1Q8j/apymuV4ZeBpZLBKqooBB8bf1pu0Ov2Hk4ol3ZM4MmnGPAri8uUsbJGAJLAnLHGAKj626aJerTI2beIOGRtz4JpYAVGNwQc6ga4v8Aq73Fy0kaIingYriO7bI7oDA+wxiuscbZs2mijjslkZUUuoI1Eux+nipVIZZQU9Ue+KlZtlBcySNI5ySfNaHp9jI6vqbA0jJHzWcAyh8mmvSr9tccTypGU4Z+CK1jYXnkW/tn6W+Q/cjbleKEhjlQtEdiNx7GidcvvzLLGrhwP5wOaVQ92NxJGSMefFadNl21tk0vUPw5Na4GuPZSRnIPx71jj6cjk+a0XSbkHqMaxwuwlbSwB9JB5Bqt+Ieiv0+8DLgwyHYgbL8UTi6azcJ0UswA5O1aPoNlBPZyyTxxlhsGfwKoQ9HldNXpGP1prH0My2kTCQhiMnPFGVVhjSi8CxWZSNlOmUrkfr+1PfwFCGluJSFYABcEbg85qt1DpJWy0B2kkLqFz48fvWs6H01elWCxsE7h3ZgMZot3Gs1V1l5/xWG/EbmKDtDWWkY5J4wK1l7ejtPGsmH1bafasl14DCTM2Nip3yQD5xU49q8ZxELvt+tO7PoX5i0aR5MNj0hcH9a96Z05JQiyLlX3yDg02ms40tpYYJDGyHLMeSBV3JOOHtZ61laNZUIzpPHzUr2GPtpI776n2NSqiaXgYyMH3xQzGWfAo7EhsiopWPfSXY+AaUidstjWDxke2K9iQSENIds4VRt96heQpmRVRW253roOkehtnI5Qg7VmWI0FqfzEcjRshypB5+Kq9T6peX1x3Z5SfAX+VR8CvJLoM+6Ki5/lHHz80OePDr7Hf7Uenzg9sLzuWerOMrhvg0y6bfIyBJHZsDCqsZ/vWfs8wu8fkHP1BpxZzJuEtkB8ua55R2xrzr112oE0AENIpOR7b4/tTmz/ABBB1G00soSYABkLcn496QdUAnngtdskMT9SMD+tJbeQqvq2I962txNvLW3U6RoXkQ7ZNZBnkvb4FiWLtuPYU7W/jurTsyoQzHc9zb5zmuo7O1iPajIUjl1bODTJpsrsKKR7eUEKWjPgVYkmCo0cLSFZB6u42cY9qPaKjSGKRcSgkocbGqyxSF+20LJIATp9/kfFad8m71wpMVJCIB9xtUo7WUsJ1TKoA3wx2qVX1PEfNvZLpLsdufFWkVI1yoyxPJGBVaA6pCGJGx4GftRZGLAanAHAGd6pDpWJbcgjzXrwao2LAZB3z+9RVCoGHqX38iu2nAV1AGCuT9f/AAalelZoVCI7aSowSBziiSoEXOdancFd9qjKrQBQoG2M8Gq9vMYwYpN4yds+KUmdprvo+6EUPEdJC+Vxt96bpbdhwQPS3BpXYzDptyjtq7UijccD6itDcOJEjZD8j2rnk64M3LK0d9JcPnMYzj6GqRlRpmlA0x6iwB353xV68UlpJJsskgY598cUtihUrq5xwvvVRGXazG5K+kFdQxv5FMLZ44HRpYldlXPtil8TaVy0WXXfVk/arE7rI505wefgVqYaXSK4WW3LAnhs8fcftXl1MJVgnAKXEBCsCcHT+/vQrG8IcxyNhdjGD/XFGv1WaEtjDqMqccj2NCtuLiASacL/ABDUCeSD4qUe0kWe0SGQFXGNDY3zjipW3ptbZhJFiOFBZjyRXcRhQf8AGXTnjJzUgUuu2ljySdv61dh6dO8evtxsD/2lf71dc4F2wya0AK/FU7kgMukgrwaszwvaZ7kbJk4yBgH/AHqjcspZPJPNEaumZV/hBB+a7liBGnghRigY0kKRqOfBqxK5znA4wCDSmGNgv5npaI25DFf8VbtrporHQTloiQPp4qr0cYsmAO+vcHxXV46jt7j1HDD6VFdJwD1KY/kFRdtWFPzVJ4WEKOpK4zgj6b0a/djFDrwD/GR9T/io2OwVyOfuaqJvKukpwQzsSV967hbuD6/1+KBJ6HZFI32FHiGiMEjg5XFIi7HObZiWALAagrefj4OOPpTMSLNbKyk/wnGaUypiAZcMOcY8Vf6cIhbtEjerJz8/4qVi25OAnDLvUqR5E2r+XBB281KDCqyC6l7eyLuSf5sUzt7wk4LbDb60ljbsx6Nlzg77k4r1Lpo1wASPg1ViJZD6a+hjhbuRIyY3Gnms/Oba4mZ0hMSjb+MkD9a8ubwSw4V+DnSaAkoaNEI43NMmmyy2MIrZWV1Zm84xgUXTGynMS5Bzlc7/AGoWvRGCudY5GNsV6HCOrpnQRhqQZ2GiaPFmzLJzpCk4/wDNAZXd1aYYDHSNsbA71LVm6X1CGbB7E54NMOpw5uTNCihGwT8E/FRV+FPVMByoxkbn4qsJDhCCP4TzR79BFnXywBx8VTRtUQI5U0xN7DnYNICT9asw6QM69l/rQrZY2ZhLqx/2j9/0rmJGmPoG44HtSldWdpB6nbzqZR4+9Hs5yrxolwGGoAkjBUewPtXsfSbjthmOD4Gn/NDuLKSI5eQg450lQfb4oUcmRFkJVlKMN9Xg/FSkMqjtJqLEDkZ253IFSto70rltwWzk+K8c8DG1QxOW23+RXjRyMRhSPrtVIV/NWAe5DhUUSJk5HLCuUtpHBPpUggeo4zmiJbSp6hpPpMg38DYk1ttqhRzkONsbYIqykkZfCZ0EHK+xoUqLyCuT81ygdn7calmGc45NDS6XpJlnsEhcYZSCCRV2zlluI5Im1SSxprj1ngDkUlWSUppHc0+RnNG6fdtZ3kU6g5U7gk7jyKLOFTJ7dLLIzFzqI5I8VTQ6XZAdjtV67tV/OyCDIhLakHuDuK6ESR7FSjjgUwWObO3kkTtllQt6V1MACOae2fShAnrbU36AfpWfV+0XWRdQ5z7Uyi6127NQ2S4yBk8ijLfisbPTI2axQMEnkjbfGN1H2NVorhZE7VzpyMqQu/1JHsaXN1CWfVrlKDH8IUkVIBbaSwkjLqM5YaRRo2y9BmKWIPHKCQNt/B/3FSmtrdxxxkTIs0RGNIlJyc+FIz9xUrbo1C2O3mcM016qOBspIOo54z4o0drYpADcSa5ixLaDpGkZ2+cnH6UmMUmGLq2Byxq+kasqFjwNl96bwIhhCRCRL0Hc6lI3z8CrUcEL9RigPqQwhpBnzp1HeqEmWk4xnbimfTER7y9lK+lInC5+FxRTFWCKF7G5nZUPbICE7efarK2sENxaK5ZGnXLFcA7kj2oUVuP/AE+68SPImxPjferF4sbXdnMjApHGAzZ/m1ZxRsh2drGOoS2sqa8htGRjSRn9eK4hiiurW5VY0jmiGsOCcYBGdqLCyRdVmu/4oyzFdPJBzyPvQrAixeUsBKJFKkLtyK3LcKkNzJHr/wCXllwCQD87VYtxLNFITEJCMYODsPtQHhdHJg9O+5J2Of7Vdh/1GaVRPKVVt8gnO3jkY+9NGJTfArOQFKjA2OR/egg7jH2+ta78tZupW7vkX/7Go/phq4ng6KkeIJJJZRxpjL5PznG1Eza4cs4PV6UIG2+TjNeTgww9tgDI+CPOB/vV65s5ziZbPtxgHVJGjafqSaoLG0rSTlDojI1EeD4/tVxNi3bhnfuJ3O8gDaD5I5xipXNlctC4Kk+361KzQRbSNomdixKjbODXWglYk1tpA+KlSg+PJIe266XfnPNXY4dcqapJCfSSc7nNSpWaBiBWkYEtsTvQ0UNLpI2G221SpWYCZNLnSzL8CuY4j6/+JJsPepUpHokdsiwswLZJFVnDE4MjkA5AJz/epUrQ0WGHWWJdx6f5cCmNtf3MC+iTgY3RT+1SpUZRWL276lJdQCOWKH17agmCPpSdIFDEZO+ecVKlVj0nJ6luo/mapUqUpf/Z", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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", "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABIMDRANCxIQDhAUExIVGywdGxgYGzYnKSAsQDlEQz85Pj1HUGZXR0thTT0+WXlaYWltcnNyRVV9hnxvhWZwcm7/2wBDARMUFBsXGzQdHTRuST5Jbm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm7/wAARCAC0AHgDASIAAhEBAxEB/8QAGwAAAgMBAQEAAAAAAAAAAAAAAwUABAYCAQf/xAA4EAACAQMCBAQEBQMEAgMAAAABAgMABBESIQUxQVETImFxFDKBoQZCUpGxI8HRFeHw8SQlM2LC/8QAGAEBAQEBAQAAAAAAAAAAAAAAAQIAAwT/xAAfEQEBAAMAAwADAQAAAAAAAAAAAQIRIRIxQQMTYSL/2gAMAwEAAhEDEQA/AKERC6AeTnTn+K44jfmxR4YiyysBqJGNNX5IorXh6SXUQeSY+RM8xzzj3wKQS2jTymVgMsScA1dDq245dQTI5IfQoUAjG2c/2rQ2PFI+KsDcyeHMRhQ7eXA9elZ1bGRFDaMdeVepArSqsjFBndgK3Wau286lmBC6jgdcUygiTKKWPcrjINB4dBC1gEibVJGMFjzNexao2bG2QaR6NIY2UlWClRspo49KX20rRouGXDHcHPOrmpiQowD3FTo72LjrXIxjQTknnUAwNidqWcX43Bw4+HgSTEfL+kdzWZ5xG3iIJQhGJ3Xv60nlQ+G0bkBV82Op9qkvGpXudFzEkJQjAZvMQfSim5guPESOQORsVPzD1FVMhcSlrZXYkyBFHfmaFw+x+Mv1jOfD3LEbeWr99a6G2xgAYxuMdKXSDOoK2gY5Lnc1mhndSWtvl45FfPzlF5emalJpLp3shaogVSclurEdz2qUO37b8NOMPEk0LrIMxqECMDnONzSq3SR5PKj7Hko6dx7U14osbN48hUeVME/x9q4NxDa6HkbYDICjJIrW6RJsNWQSEMXO22o5FAmCsSRyHfYCjRzrey6QmkHfAByvYk8qC8LCQ76mBwQe+a3k1xX+AXkkV2Fz/Tx5s++9aeS3UyAggBuWeVYqOZ4Z9QHkDft3rY8NvY7m1A1YK7bjlSmwdI/DRmJ1gA+UDOfau42LLqIKseh6V4VKNsdOex2r13PXBrM7nuYoYtcjAD+a+eXN63+oXKyxmXxGxnG+nNbTiWg20kgjUsOpHIdxWDubueZ5pxgFjoLLzAxuM+tTWgN5cQvcPKrTMDgDW3mY9SewrkcRdX8QQxatt2BOQKpM7O/mP713oeSRQg1dNK86C0PDuNC7l+HuiIy5AUlsqewyeX8e1Wr20aPIZNONuVZ88KvVUyeAQAM4Nau2ukuuDRhZBJIsY1gncHlg/wBv2plawouoGW0DIW0adsjr1qV7eTD4X4dYwGzl3PM+ntUpHF+10zxmG4GpWBUj2qcPs4kiljkXy69g3tUFvLZ3PhuQdB5jkfWrNxbyspktdPix5PmGcrz+1axWN1dV0LNEgdUUDNLblPDutnKnGcjnypg900Fp4lw4Ykchjf8Aas+3EPGusZ1PIT7AY2FQu0aHHwPLLIcn1/73pnwa8NvICpBBGwPUdKR8InMl08UpHnHsM1aINu4UdDt7V0npybiJxNHqhbbqh6V6gXXluQ+1JOGXuvTpYCUDl+oU5SQSDVj0PofWsKp8dfwuEznYDScD7D7kV89uAosoCC6jByP1HPOtz+JJP/WvGAW1nAAydhuawrSloRFP5kB27r3zU0xSHPatF+Goo0nM9w6jC7aj3pWbMRTR8yhYfUelP7PhU5CsLllT9CnH/dSuQ2neMRlwcrjmKSwrEnEhJat/TuI2V1DA4bGentmnM9qssHgvuuN/Wq5t0juIlUYEcZb3O9Js4U3aYJJ+YgE1K5uASW5nPKpVuRnA2shMbrjrTi1IDux5KuD7kVmOIXEvDpYbpN1YaWBGxwf9zQrv8STyQ4ttcQb5iADlvftRsnH4ku1t7X4O2RfFddUhA+QZ61jInMcgYdCDmrM/Eru7QpNKWBOThQM+pqtpJ7mi0rCak4jlAdmI27U1jvrC8UpPJLBJjZyuVJ+m9K1uWE8cas6hlAkK82HUftQroqj6IxjVyOc4XO29G2P7a9tYEeaZwxA8kanDMx/gVZH4oiEURibwpACH1KXVu3rWQEhRsLuBvv1rlCytt16VtsfXPFuIXLiKS70q3Iw7B/qOfsaDO9mkTxTQzic7eJqBB3zmlrZjBXfSd8dj3osuXtw2xYeXIO+P+f3rbMElWS2RVjlZ4fEBQ4xkYyNq1XDLtJIlB2JAI9ay0RL+DE6jVGxH+Aab2GIg1vIDv5oSevcVtGXR1L473ChI0EfViTnFAhcXU8zo2BrVV1HkunaqnFHuAIEhdhEynV3JyedecNYLdmJh5JkBT1I6e+M0xsrsB3e3kZkYBlO2d8VKFeKVkkGnHP6VKpz3Yq/iCZprhow48GA6Bj8zdTSqEsCdON+YPIir/G5A16w6aix29TQLQYwORJAycAemai+1CpBC7I4njVTswYnK9xtzrsxQ6pFhlDxg+UsuCarTRNEVYupUnG3Q8+VCVue/71mFji8S4Cg4YZwcbUK5bNw3XThR7Daj25LyAdCd96BoLy5xsWxQVqzg+KnjRo93YDI9aYHhRfh4mhj86E6hz2yR9sferXCZLNJI0SXVIcFQYyuSOxpxeqy2jPDCJGA8qZwDnvQuYsJOkiOQ4ORRLRxhhIVIAyFO2+eh701uLeSaLx7mCKMAEeRSO9BurKODhQeMeds5Ppj/ADWHjXSQ+JxSU6NGfNpAwBTVYVlARiygcmUZ0nvVPh5X4ZZRz0AUztjuARz5Guk9IvtdNn49guHR3jOQyggN9DyPpSWVDHGdt438RMc8dR/ztTq1YiRhnSjDcg8j0I9jXU1p/qNuJ4VXxlJWRBtnHP8Az9azEt6xkMpBxqTJxyIqVP8A4keCQboCFJ/T/tUpTWbupPHuHcZ2BNd24bS2kKzEZLZxj60BQSDqIGTgk9K9kbUCEZhEDgA9fU1Cns7K3lVtQGSW7k1wuSB68q9dcZxy5Ue3gLYAIGOZrMNbIQmB8zH7VIdMcQV+bsWHp2ogZAvhxt5fzyY+wqRWtzeyM1vbyOF6IpOBWO9NJwuCBkWVQDkbHp9O1XoZ4g3hNKmobadW9ZK3lvbLU8YZIt9n5ZFMLXjcbW5kaFVlOxI70ely7M+NlBZMTz5AVnJHkuH0s5KlcDboBmrA4m/EJZISoKgZXfJ5iiR26qjOdsqR9KZE5Wg8Gk18Pmhx/UicED/6nY/f+aYK5BVSNJ6DvSSCZrC/E4B0k4de4NOpZMurx+ZCAVIHSlJjasQkni8tOcjoemaDDcmK5V0OFl578mH+eVd2VwuZElUgOPKccj0NVbUCSFkbbc/Q0jZxe2sPFYfFgwt0oyV/UO1Slsdy3kkHlcHB96lLMWSZPDjAwBufU9TXWA0ZHc5FdwxFskdDzNdh1iGF8x78hUFIotYzpB7liQBXUzjZFK6R+kc65cvJp1HO2w6CpBCXOojYb1mHtrSW5KaRiHVgt2708nvRw2zKIxTy4VAcVnTdtrXwGZAvyhfzGm8dq1w6XF+BrxtGOQ9T6+lZUJWaaRJPmZTu22cfWuVKrHkb5zgelauaaKNdBkMbDkMkb+2MfvWYnWU6Z3jCxy50uq6VbHPFSdacQSy21wksTFXG4I6VtrVoru2ia9g1Mygs6HT68uVYnRjQW2UjIrWcIu1uLSJQclUAPvypjSbUuLWItboK3nRjkEfmU0LhrFFKFsrkjP8AzoabcTUSRwv1VMfs1Jocw8QljGyMNY+lV/UfxoOHGPxAkg05+Vu3v6VXMItrmaIclY4z26V1ZhZGVSwVs8m5H69K94yJYpVkPJhoJI325fY/aqHoCBRLeCPOkNINR/TtvUqjbSSNdAagN8liNh61KGI/E20jYAV6qdcjauY0ywJBx/NNuE23jSSCMqrIudenVk9hUW6XjhcrxTFrLo1aGAYYDHYfShyTIsZhjLlO5ONVPIrSXitzHHIhMURxJKebD9IpV+I7extr8R2DdCJEGSEI6AmjzlujcbirWABvYyflBz+1al7cKqMdYcMSgYDS4C6v2Gw96TScICfh0cSimKOowyPjfJxt61V4LPez8TXwNE8xjMYEz48uMbHPSpvZxvXDriKoGsZLyScPctKJVXURJp2VcEZGTtyHtXOlrK2twjLGI/M8kw/pRtp5FdyxOe+KW8V4ozS2dvNZiCWx1B0BGCxOTgdB1+tGm/EjJb23w5Lyai8ySL5MYwEx1HM5rWNKUTymYs50AsxOlRgL7DtRbDiU9mjRw6RqPzGizyS8UnJtOGRp6QoT+5qreo0UyIyFGVcEEYINVBTXhd40r3CXFwz5AK5ORnNGY5uY2wOR1fXpVTgKqL0SzBltz5ZJNQUDrgk/xTmewWS8K8NzNGVDZ1A6T2B60+U3ptfR4GRnAl+UnmOlM7u0+MsPCjkywwU1jGcdM0kVzESjgo67FSNxVy3nkibyM2cb1WxrZKFlhuWXGhhkHI5VK0EtqnE28QgLPgb9H9/WpTpPYxiufGcQgEHyrqGcCrnB5rr49I7SRl3wzAbAdaGtkFOkKT3cSjAFBlu1t0aO1YrkYZgf4rnlN8dZbOtJxC7mlhkg4Q8cEUTYmuS4UKeeAe/c1TnnkvkNjdyxyQoqzC5kiKs6g7gE9+/WhcItJW4dbTQQ5cSSCTWSowVwCO+P80u4pxDVcNGrLMFQRhlyFUgY8o7c/fOa5yfIbftN7qOW/wCBcLsIColuZDJgnAA8xqnwyw+H4hPDGztNCAHMbiMDvlzuB3wK54qkkPDOFSROyuVUIVOCCFB//VXrCCXh9/b2zwRS3MjrJcSkln0k77H12z9ad6g+h3PFY+GGeGWyjvPivM0zBgrDH5SRk79c1Vs+DtLwyyubWFJrmWRwUkPk0qfmOSOX96Mtl/rqXjm+kN7bs7CGdtSsoP5f013YXcL8M4ekDWvxFqshJuZNCxksPNj8x7VSTSKxituOcOD3LLctHl4UU+GxwckcgPbFUl4dHx7jt9dXcgS2tnKlV5tjkPQYHOrduY7r8Q209pPHNFaweGT4mpiTnfON9zzrLyy3MPErp4fEw0rK6qThvMdjjvUxVOeEC3milmsLTxJYgDrmXOWJ+VF3AOOpq0Xls7yV4mSd1j8T/wAmZcp3AVds15aXazEKsS29tFGzS6dlY4wBjngc/wBqScQvbKfwI7O0WNY/KZcYZ/cD/uidppnccQku7kTzIqtgDCjY4oguVIGkNy3BNctaMOFRXDfMTuOuk8jQVVgmrYr3zXWWWcTZZw1gvGjGyKwPLNSq1mdZJzsBgjFSqXjh5TbOeHpGJp1UdUXzGuJmjzmFCMfmY5+1cB84BUY5E4qDRnGsIO561GxJKIeI3hsfg/GIgBJ9cds9vSqyvAAQyMexU4r2QaZNwHXodWx/ai8LFqOIwm+3gDeft9fSgdh78XZcYfhVkEYrEjLIDtjyjBB+lJJWuorwSxPcBnOIpCTqK8hg+1OuGSWtxx65u0YJHCHO/wCcEYz/ALdsUttOMGC0SCSETCOUSxlm+XBB2/apm/jX+uoeGQhLZ7lpotbOsg055H7ZziifiGxjiIazsZ4IYjpd3bIPrjp71eueKNFKlsNQnlQHIOfDd5NRB9cYFA4xxVYJ57S3gzIbovMXAYPg7LjtsNqJ5bPNBfh+0nls7ua1lkjnUqkWg41E8wc9PXpV7gUBtrK7lWZ3klIQpGupo2yeh2z68hR1vfFsNNw8NpePHIY4Vwo3GxwORxkDPfNDubqBeDsroBEHSN2tfKpyD8p6gevPetd1vTPRz3Vjeuyu6TqSra+fPkavrx+6Q58K2J/Vox/FeP8Ah95IfibCdbmJuXRqqNbvE3hzqUYdxVf5om4YJxea5kQ3GnRnOlRgVdli8Ehk80bb47ikUS5ZQGBz9qZh3SFY/EYqu+KvGa9HKyzprCsdtGpd+e+9SlZbqxLd8dKlUZ+XXCOSN0UE+XNBYHOT9+tGfVjBOdO1Dbf5Rv1Papc68DY2H17UQRGQf0sY60MADYcuvrRHkGVIABXbOKKcdfViKxDKpDayTjSBzPan8PAbTSGDSOvhnzINg43OD1Gx6UjjnedEjJDb7ZwD+9aV72ySyjCkJbiZY5SBrUgJy2xnlueW9ce/XtsxknhCC0to572NQSoL5182A7+po1/wq6t5HuJI5dBkIExGksT17irMPE/C4dcFJQis5WG3jOGUc8lueB2oMzwfCW91DM/j6tMsROog/qGaOr5b6WU4DEOHtI41zvjBRi5xzyFGM/ek8klz8D8ET/RWTWFIwQe1aBL1YeEyT4uJU8VVXxJQrOd8/LuMbf5pNeXxuJC6rICT+aUtj6mmWuUwxu9wvVXi1DzIT2OKLFPMcI0jFT0JyK4dzuWRc55nmahkBYYUAc9q6zrzZSY3lWTH4ci+p2q5HICuH77Gu7YwSgLL+ZdiOY9arviPVuSQSAKtFFZSD5fMp5EVKCkxXluOoqVgX4zKU6EnfrQgMuF5AnpUqUH6uX9pHaJEYtWWG+TVE7DFSpRj6X+Say49HptXZmcR6Ax05zjpnvUqVqmWx0q5gkcs2VwBvXBZgB5m/epUraa5XnXolkXGHbevWYlwTgnlUqUa6ZlbPbnGG2r0cqlSqTVmF28JDndTtRZ3LOxPPNSpWa+g1JwKlSpSl//Z", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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", "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABIMDRANCxIQDhAUExIVGywdGxgYGzYnKSAsQDlEQz85Pj1HUGZXR0thTT0+WXlaYWltcnNyRVV9hnxvhWZwcm7/2wBDARMUFBsXGzQdHTRuST5Jbm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm7/wAARCAC0AHgDASIAAhEBAxEB/8QAGgAAAgMBAQAAAAAAAAAAAAAABAUAAwYCAf/EADcQAAIBAwIEBAQEBQUBAQAAAAECAwAEERIhBTFBURMiYXEUMoGRBqGxwRUjQlLwJDNicuFD0f/EABkBAAMBAQEAAAAAAAAAAAAAAAECAwAEBf/EAB0RAAICAwEBAQAAAAAAAAAAAAABAhESITFBAyL/2gAMAwEAAhEDEQA/AMfFEWYADONzir/F8GQ+HjOMD/jn9TXhYRxFFGWfDE9h2rmJDIwULk9cdKVRvbHlKtI4VDI4Vd2JpieEPJBH4OGkKu2AeeP0qgSW9u6uiyFsEEEjfbFXwcVEfhard3EYI8suC2e+1Ft+Ail6LkcwFhJHkMMYPNT3Brsgo+Dt71bPcQygDwsEtkiQn75FFPO8SRXBgt38WPTllLY07dT7UU2BoCUjkw59QauhV2bCuFPY9a41GRskIo/4jAFWiHSxwQcHGQc1REmd+FJHKFkOO3Y1peB8NhaLx5IxITsq9Pek0GqRRHJGrjGx5H71o+DzRC3WBnMbrnGrYEdqfwVPey294baXMbrHEIpQMoRyase6utxiFQT126da3t/ew2lsT4ivJpwoHU1h7+cQRCMBtb5J3wT7+lBPWwtW9AgaOUErGAU31cvyqt1hIyJOQzjkDXHjiSNo1jPPUSG51zpVUDaWYsOgzSSqSHi5QZQ8TRkhhipV2szhV8MAgBQR2zUqDddOhUyxVjlJIfB7dh7da4km8NXjUghyMnG/WuVjCuMHIXmDvn0qpXw5lzg58oxmnT1RJrdkeRQdl1HqTXuVkGR5X6L3rxYpZQ2iNmwcsQOVWxgwIda7kbdxWDRQWOcNnPKiLeZsLCSWiLHCnkGPUUKedeqSDseQzRFCXY6sYK479K6VpF2Bq66Y61c7iVA+B6jf86oD420526UckZxYVbXUyM/lQ4U8wNvUVaOKyiJ0CAFhgMG5UNCyPJEJSqRsd3JOw6nbr6UVf3lnIwW2t2WBF0xsdmY9WNbOuAwtbLrfiQkBWeTBUlk19fqPWhr0y3V8scgASMLHnACLnc5PXfNe2qW9wrBkcvlVUagBknr9KFv717mZ1DfyUZtKg8hn/O9aU70GMK2HX9lYi1gaG4AcxnIB5nV+mP0pcEe3OlyRnJUqelUYGxOAGzjHT3q6zuTbzBWwyFgWUqCCB6HruaC0GWznxSkildJI39D71KvMUPmMsgG+QBjapTOKfRU5LhxC+qbJYRFgQWA23HPFThEQkv0VgDpyQDVa5zkLy6ii2tQ18xj0lZfNH7dR71NlF01fhp8ORhQCN6RcUgt5Aotz4rBBq0DIX68qN4bbSxStbzNridCcHpRD8Fjk+YkxnkP7fpUrpl6tGLeJlyCMFedE2Nh8VHI2rBUZAzz9afX/AAmFZnWIEL4eR6EClwuo7PgxjBQzyZCgc1B55p8r4TwSez2OSOThlpJIrOIyYmCnBAzq/Qmhm80rhIyFLeXbJx71bwcePBcWoXU7YZAOZI6fY/lTj+EwygvdXMNsQMlUbyL6DuaVyUXsyTkgS4sbJbeKVZw2VYMABkEA4H1pQAukbZJwQD1p6/CIXjYWjrOwGokMcKvQ+/vQF7asswBjJYqAukYA250ISQ00+k4ZGzx8QkVwHW3Iy7Y5kA++BQ/B+H/HXOhyREN2xsSK9tpVil3UiNkMcgzuQev3x9qc2PCZvBDQSIhYnOtc7A7YzVGxIxsPl4Hw8WxHgIuOueVY7iVt8NdFQ2peasDnIrcPaSPAIi6qeWoDbOKRca4WYIFeWUysH3Y9FoKxpJUJY0QIJGGpmB0oD19ewqVMJobO56EHYe/epT6JbKQwbZWYelEQzPGylcZUbbYx6+9UDVoxnGDyxVigjOQDn6YoMys0tpxDxPDmSPWXXTjOMHsabwSr4Y1SRlz0Q7VirScQvol/2nbfPQ961FqkFvAWMibjOQoG1SkqOiErRfclVV3O+2KyPG4Bb3CIoGyZJ961NuGu5g2k6AfKvf1NA/iHhoXTcNurDS7DknY+1GHQTqhDwW4FtxSFmPlLYPsdqP4i80l1LDoGoEk4G5pGQY5MMMEbU7lkWeOC6JOt00P7jbP2xRkldk4t1QNC8kEiShmU7HUOlP7sQ3nCWu0YCVSCyJspPQ46ZpcbaWSyjZV1KjHV/wAfftRfCFKcOug4yjLgtnZcdal9KqykE7oS3ZEjakVV/u369a1XB8DhkLaiTknestPbSwIjSKyJIupcnmO9angkBTg8BYbupYA9ck/tVYoSTDCzFshds96W8eUy2EoXoNR9hvTTQ4jI6Zoa7i1RugGcgr9wR+9USFkzClsnCjA71Ksi1phgqknbzDOKlK2FRZ4yaHIIwAdxmuwBg4AJ75rl5nuPNJgtyLdTTHgnCm4hOA4IiU+Yg8+woebAu6BYbSW9JSCMsQMk9F9SelG8Mt28drJBrKkNnt3+laK8aO2tfhbZAsQ2KqN36/571XYWYsonZ955TqlPr/aPQUOjcCIF+HQRoAW6k9f/ACpKyvqiCGUuPNk7Yr3Vg6VGWarY0VQfXr39aKVgbozPFfw05XxLQ5I/+Z6egNL+Gu8bvayAK+rOl9hkfvW6WPK/tSzivCo71VdQEuF+V+/ofT9KZxtCp07F8EN00rRYaNXx4gbYe53pnfSwWdrEixrOrPl1Hyt9v82pG89xGWiK+GUAU5yTmm3ALSSQ/EXbqUU7Idzkd+1c+Db2dGSSLJuG/H3KXXFEywUBbaPYKOmo/sKYhVygVQoC6QByA5YFe6wQxY5LeY12FDRgAHO+K6Yqjmbs5AwvqKodShTHPJNWqdLaDnSwyp7Vy0mo+UamA5Y5UTGe4hwURB54GZoy2pk6gelSmq+R2Rj5WypHr0qVOULeisfq0qZi0Cqpzzzy6+9bXhkIseFJ5fORjHdjz/YVlOHK11crD8wdgzeXoNzvWwuHZBEuPlUsT0z0/egwLRQCz3RYHPhkqG7nqfvmuLviFvZwF3bVg6Qq7nNDXTlLHGhmU9FOD70hsU1G5L2TXahD10lD3z39KA6iqyY0X8RRqoYRMMkgkkeUVYn4khLsWIRBgJkEk9z7VxaWrxrY29vcW3kPjaiCxkc5GwH9IxjnvSe8hi/j/hNHcsrODJHoCuSdyFA/Kmi/BJV2jQj8T2ixg6y2D8oUg1Y/HrMoMTLq655D1pJbWFsZjiKZP9SBF4rAMQPmQgdc46cqC4lBLccdlgtzFNJI+AIB5c9h7dfrTZboGkrY64nxTht3EjrLi4UYDBTyqo/iMW8Hw9rGX0jHiseZPM1LzhDm8sIreGM+DhZCvzMAR52HLGcgdTS7jtmkcnxcUkem4kfTEi4CgHG3pSqSbM1SGUf4oSJDnxZ3O3mwqj2plY/ie1mCrMrw5JGsjK57ZpHw/h2jgdxcTrCPHTyNL/Qo/qHXJOwo9LOKPhwtUXVnEge5OhfEYYA2PzAY9BnejmhcWzRCWO4jJjZWwMjBzXjAjEg3ONxWVs5r3hl6nx9vLnGNzpB9uhrTQ3kUqeU4UjYnYH2p7XUDFnLp4ok23GMVK7jBXWx5EipRoUz3AIVVpJgjAHCLqwD01UfcTyvcuFMRiVAxGrfPPFIrkcRVBErnw0XUyxnZeu57+lK9bpIc4Y531AH9aklsu1oc3f4juD4iIkcOdgx8zAfpXHDr1prG6a7uAYreLCRnALkn8+WPY0pdiRudue6ir4uDXtxjw7eTHLU40gfejKvRUpIf2GY/hZpJEjiW1j1u02gDJY/L/Vn8qqtv9PxKCWDiFhGl24EqQjGgLvzO4zyPLOaVcbtbiBbU3M0MhWPwgI2zp09CPrVB4XILKC5Dg+Kd0CklFzgMfQmlSXbA2+D2xuwkywowZppXki82Hxg9ehYgYoKHgd7bxLczKY5fiEAzJpyDsfMOW+KW8QsLmxkzMMqXZVkHJypwSK6sLR795EkmePRC0oLAkHFGq2mC70x5PdQ2vEpbqRkZbdfDVI2xluWle+kdT1+leQcPh4x8K9vNGIY4WiaJn86E6sZH1FZ25tp7dYjOhUSIHT1U1b/D3+Dt7nxE0TyGMDfII/ativGHJ+oZM8dlwMxtLC0rSMoSMksxBxluwHQDnmjLO6tr1FgijkgWSN3nMQwAP+xyW/8AaSXnCbqzE7sqvHDJ4TuhyAfbnRPCE4jc2k8FrIotif5mpgNOfzGfSs0qsMW7o5W4lMQjaeYx4xpLZGPY1dZXsdlIr+aQgEBDyyaGnjWC4aFZY5dOPPGciiuHwwNNquGOx8oAO5+lIunfccLSH9nxSW5QBLRkjA/3GOB9qlES6BANGcFds86lWto89tN6QJxGxit42CPIWIALFs4z+g9qEFhDKgUoCQd2JwTt+1GcXYyRIoYBmbPvS+8tp54/K2pSdkC86mn6UiraV0KL+1MMhyAq5wMNnNN+HfELEkl3KXmETNbQuThQo+Zh+maWwZtbjWbZp5V+QNsoPfHWvbTiDxXdxc3mqV5ImRSBnftjtSu2ik+lcthNLAOKsy3MTPqmUeVhvuCP3FOZgWSSeNhEz+CgjUjTpJXCkegxv9hiszHLcRRPGjuqSjDLn5hTR+Nkx3AMLrIWj8Jc5VApzimkmQTSO+PI0kev4eQO7vJ4ksuptI5+XGy77UXw59dpCjH4jTbmMLbRFtIY5OonbPTFLm4tagzunDyJpkZWZpS3Oqbe/ggso4jBNK4JLAzER7nsPSs02qMmk7CuL2y/E2U8LTzTTqH8KQBzjp6fTlRxt47i5s4rgC3HiSSrFCMgMCMrnlsB+tJp+MTvxQXsA8FlUIg+YKMYxRB4qy2MEdsmJViaN5HGSCx3079aDjKkZNWz38QXLGRoRaiFZHMviq5PjA8j2I/SiLHhvD1tzKJmuwSq6fkUseS9yR2oSwvo1tHsOJI0lufkdcFoj6elVyXjw3Nt8OYzDbbxgAgE9SfU0adUgrtl15m64qbVI4EMZaMeCukNjPP7V5wqdo7qMIoJYjJ05OPSiLa/szdrJbcObxiSdn6/Wm/C7A2ULsxUvL5mwNh6D6mtFNlM8FsvumGnRgrt5alS4jx5ixJGx2FSq0c1gl/Ir3WJHCqnlz3P+Gu45U8KR4pNar5VHbv9aR8RkluJ3kjJBTkQcHuaaWiSJwyEOf5h8zE+tTXCj6dnTJJjmGOk4PQDJoa8REtnZMLjABxy9qs1gPJ6bb9M4/8Aapv5g1p4ehSWYYJ6AVkjWKkQKSMr7tmo8CxplJYmz0TOfrkVay6ScMu3QbirYkHwMoEkRJYbFcv9PSlboKVhi2Vu3DkZbePxZIiF1HO4GrUTy9/tS62sFmWOPP8APnVjEnLGPlz/ANtx9jXWZXXQ7uV54O3TH2x0q1bNNbeJL4bKfmGeYrXQcbLOC2MeJzcwPrIZRqX5dt+Y5/5tQBtRFNLCJIk0nZ3yCfQYz3pg1p4Y1w3OtpAULaSTvsef60H4KK+hWA39sDvWUrM4uIMyaeTxv7E//lMuH8L8Z1lmYGNdyuOdCRYjnXKqVDEe9Nba/JkAUDA6+tOtmzaVDS3s7e3wUjQEcyoxuTV64MgA2xgAVSJhnAYcs7V0DpfOdwMAdz1qiRFtssJDg8iTsN+1SqSAsZcbMu/71KIDIWyTXDgBWYO4y3QDrmtBPKEGRjC4GKWtc/DWUceB5hnA2xQ4u/Ei+UgKckluZqdD2GtKqCRnYAM3WgLq8eQkwqpByAeZHtQVxM0rkkk9d69gcB2XlrXAPajQt7DLSULCBKzbkk7ZPpUa5zGI0wjZx7CqpUeNIy2MBehodDuSd6FWNk0NrJC8iwNJrZFO/P1x9Kb8PjzcRrIQwkXUzFdXrsPfnSXhsJuJGZdTOo3RTuQa1HDLECcJJaPpC/MJycj7CoT6dEHoX3UmhZUZlGlNQZU09e3rWfvbaSO9OHKse+xrS8VtQEcvazKCpwRIW3zy5VnOIFUkDanPl8upskfWj8wfR2tlS3RJAZvMNs4xmiI5Sqt5gNJz70qoiFiSMcvXrV6RzW2Ml4nNBMGKao9OMg4IppZ8QhumHht/N6hu1Z+4LKoVwSe9VQTtDMskZw67iimZmsF7Abg22sGQjBX1xyqVlzMzziVCQ2dWexqUUwUdsTM+sk6QOdBSy6ycbAnlV01wfD0K+QeZHL2oU0DHvOpy96i8xXudsfasYvaWSWJEJGE6AVWobVt1r2NwsnmYhSMHSOdWIT4gEZKntQD0LsI7hR4gjkMTcyqHDY6AitdwGdZTtE6+XJGokfXPKslYzSvPEpvBEY90aRiFQ+gANaPh0d+7On8QtpGbm5Vjg89thUPorLw4UcQ4lEWlVZWwSf6T+7VmOIzCafCsSq7DIxW24vLeR2Mzy28WtYyyyKMqPoV51gCab5JdB9JeHOOddKSp8tc+9e755VYgGXIDSa/EZgwBBYVUEJbbtgYFdw3AFt4Uig4+VwNx71ZDE1wQqyY/t2xn2rBZ4qvCWV1Oc7g7VK9keRCf5r6jscjnUrAAQNs16RpAIO5qVKxjzG2a9JI2BqVKxjtDjAAG5G9WIxFwTUqUHwZdLrcanwelOYOO3NsYwkcBPcx7n7VKlRn1F4cZoZL1rjhbyywwsRkY0bHFYTiiILxiiKgYBtKjABPapUpfk/0Ca/IEFBOK9Ix6571KldJznozvg9KusyY5kkUnUp2qVKxjuaVzOVLbMcmpUqVjH//Z", "data:image/jpeg;base64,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", "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABIMDRANCxIQDhAUExIVGywdGxgYGzYnKSAsQDlEQz85Pj1HUGZXR0thTT0+WXlaYWltcnNyRVV9hnxvhWZwcm7/2wBDARMUFBsXGzQdHTRuST5Jbm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm7/wAARCAC0AHgDASIAAhEBAxEB/8QAGgAAAgMBAQAAAAAAAAAAAAAAAwQAAQUCBv/EADgQAAIBAwMCBAMHAgUFAAAAAAECAwAEERIhMQVBEyJRYTJxgQYUI0KRobEVUmLB0eHwJENyorL/xAAYAQADAQEAAAAAAAAAAAAAAAAAAQIDBP/EABwRAQEBAQEBAQEBAAAAAAAAAAABAhEhMRJRE//aAAwDAQACEQMRAD8AwAjjZhmpnScaSKMk0bbBh9aIyqd9jVdHC4JJxiptjijmNTztXK24XOG2o6OBg44aiJKVI1DIqjETyMj1FcFd8AkUAczjPBAroSjHNLOHx5cGrXceYYNA6c1e9TVSbSKgyWIoTXjIfKC1B9aWqpr9azm6ioTYeb0oMl+8iFQME96Xg62BKCNmH61b3PhIWYjHvXnQ7jhj+tdtO7poZsilyH+qZuuoyznCnSo9KlJnipQVvTngjGf3q1DY2NH2HOwqAA/CRVp4Cszo251D3oi3QbgfSuimTuAflUMCZyNjSP12s6MOce1XrTkrmqMQI+EGq8MkYBIo8Hqw6Hjyn3q8r6gVwRkaWK/rSs1q/Ic496AYkkhUecg0MSQy7KcGkXideRmuQSrA+lLoNvZg7q+/oaA1vIvbNMNcSlARGD7iqguCSRJk+wFPwFNLZxjeqCknFMyzgv8ADgZ3oDt6d6kOTkGpXetTyMipQZ/ORnUDVhZAM4GK5EbKCAdqO/ieEVDAKHJrTqOB7DzavpVq+d1b6VQ1DnBFERFc7gD1o7D5UVmKlyMJx7k0pL40zYAY+iitGOI3lzpjxHCgwXP5R/qa1niggg8OBRk483c1jrTbOHkJIpY8a1I+dHS4do2AIUqM7d617mIMCCKx5UEBc+owKJelrPAUuGB9vSnI0inXIHzFZtGtZjFKD2PNVKj6faHC+RsYoTKQpZ8A+uK0IbZ7xgseMdye1aTdPitYs6Qzd2bmlrcis4teQkzuSK5YAAZ5xT9/baZSw3XOaQdWzlqJelZxQ3qVzUpl1rgeh47UZ5VYcY32JoQZc42x61Z05GHz86shp1ZbhxnJz6Y/auYo3klCIpZ22VRyT2oZwxyDmvQfZa0Hjz3Un/bXQpPYnmo35FZ+g3Qfo1gLYhX8Rg0hUHJJ/wAhV+GkcCMTjUMgdxWl1Ke2t4fEdBLIfhDcD3NefaWa4kMrNknjPFYuieObicbjOPmKxbxsyYH1p66ujl4pEzj4WI5rLlbUzH1NXmMt1xRIIzLMqLyTXABJAAyTwBWtadP8GIPcHw3bfB5A+VVbxGc9r0fS7cR9MjkC4IJ1H132Nc31ysi4BoMVxO1vIbYExRrhkPcevzrOE2sk52rH66PJ4HcjVn3rImUKxzWrM4JrMuSCdqvLPZc81KlStGLQLAHBO9dYNDuIs/Cc0uskisASQR61VnB07IxiQMB5mOBXsOiSR2nQkknBw5ZmIGf+cV5i0tG6lOqowjWFMs2M4+Q9TXpQjWXSBak5RFIMmdzk5xisdVtjPSHUriK8n/BGF/n50GOERwgZyQKqCBQTO0pEK+o3b2FK3N87HXCgEXGOaiN7yFeq4wpA3zWU3NOXk/ij0pNua1z8c272tXosyRwShU/HLDEmOFxwD2plPxHIbkc0t09fBQKRjUM5PrWjDCpyQQCfWs9fW2ZycCN3Laq6J8DEE0q2Vl1L8LdvSnZFXcGlmA4HFAsKXblRtWexyabvuBSRrTPxhv6qpV1KpDUEL8yOT7LXEiFjuu3YU1M2kY3JPYU1ZdDvLyWPWqxRNuSx30960tkKS1q/Zuw+7dO8aQeadtQH+Ecfvk131G4VzoByq8+5pu+nWGDTH5QBpUewrzl1KScA1y32urM5AryYuSsfCj12rJmlaNyqmnJ2jQFicv2FZb51nVz3q8xG9cXqLnJPFRSAwJ4BrmrIwKtk3xoeNWGCCK7D4GxrEtppokJB8g7GtHxGCBiucjtWNzx0Z30V3NLu+MmqaYfKgu+qiQWlpWaWTbiufu7k4xTsaxKhLkqa6juIIhnUGc9+TVd/ifx/WfLA8J8429alOTF7hAukqmcktyalXOs9SS+DWMk09zcCEEuyYj24III/ivXQrNZ2a+O5a4k80jE5x6D6Vn/Z+3WwSS7khaScrlV/sH+po1z1BbqMyAEeo9Kz3etMThTqFzsctvWfbyW7ENKsszZ3VfKo+vehXLtcz+Gp+fsKYjjRE0rtU8X1L1LWRdcVuocdiMfuDWS9o0oZ4FyO6ZyRWoX8InxPgPJpe6heGQSwtg+nY1U8TrMrJI0kgjBHY1FBkkVFBJYgbU7dsChaSEaj+YGgWPluFcnGng+9aT1jqcPz2c7RRpFCzAE7AcUzHZzBRqiYbd6atJ9KkjB7ZAojys3OwouVZ1wk1owG6j6kUu1udW5RVHvXd51KKMlY/O3tx+tZU1zJOfMcD0HFL8H/AKG57iNUMUHmJ2L/AOQrhVCYIUZPelFOM5pm2cmMA+venmcPe7v2mGYKN/7iNvapRZlLxKMj4zsOealNk9J1BXsmkjtQgjkHBHw7YwKwGYx6lDaW7qeG+Rp6/vJXYsSp+lJQlTMhfHOd+1ZRvfDSWWixdyPxcaie9LowLBH+JhlTWprLawDkMODWRcITkofNGdqR5RXEhaCT4gMqfUUBWOkwMePgz6elczMXCzJyP2oc7bLMh35pi1JGBQo3IpeIYGBUml1Pt3rnxBEMDdvStcsN1pW13HbQEyEk52Ucmkbu/luSRnQn9q/5+tLli5yxyaqmlRqYq8e9VQFc0UZwMUOiLSVBI5mRgCds5NShEA96lCW5OTI+lQSfSiQ2/hoWlIMmwx2Fc2Tap3crkYIHzq75ygz2JA2rON9fR3kCiuGuIBZyRmAGZiCsurGkfKg215MLlVtVV5ZPIoKBtz86469NDF1GVIdHkAD6BhS+PNj60pBdFHPhltxpbtSTyYBUHIztXcSXF9Lot4nkb0UZx8/SmZuiTwxMzT27SrH4phViW0dyDjSfoauRnddZ4O+Bye9NHpkw8U6kPhatRyfy8/zSqRvJqKKW0DUcdhnGf3FOtFc9MuIJLtGAbL6C+57EH0Oec1aAJrR4UZmZfKQNs75GQR7bUEGnfvcYudbrrRjqK849vnS1zKkrIUQqFQLj5DmlKdknyhE1bKynDAg+hGKct5ZenRxzCG3Z5gWjeRdZQA4yAdhuDyDxSs00lxM0sztJI5yzMckmmTiulNc10pop5+utHfNSpmpSFbayjKxpgDgVXUXX7v4KEFs6qxmuSf8Aetu1T+m26317Gv3h1/6a3Ycf439vQd6iZ4vW+ubeaPoSLJcBzezr8CHDQxke/DN+woyfZ6G+6lBgtDDLAkzQxnW4yMnnge59ds15yeV55ZJpWLu5LMzHcmneru6dQdUdlHhRIcHGRoXmrZ9VbeLLMbKSaWOyjdnlQn4VB3JA5Pb51qX/AFW0ksfHicG7mtvuwgUeW3TUc/qMAfWsBZCsTRrtrI1e4HA/Xf8ASiWdpJeXKQQgam7nhR3J9gN6Yaf2ev8A+lxXVy0UbKQqB2GSW5Cj/wCj8h60G/jt/DEgvfHGgLBEu7jO519huT7k0G5P3u4jtbJWaGPKRLwX9WPuefYYHamrmw/pvUen6VYkpHLJjLqGzk4I5GMHagMgggkHYjnNFuLae2KieF4yy6lDrjI9ac+0Mfh9YmkMius58dSARhW3GQd84rU+0FrDa9KsBLK6mGHMML48R2Y6iW/tA/2oBRrIXXUjC8N08UHh2weBQQpwBvn3ycVk3Uf3e6lhDBxG7JrHDYOM16W96jJFb3UXSkuGlmb7xO5XH3cMMlR6HnJ/4MBOnXEnTjfRpqhViGI/LjG5/WgFMmrFVmpk0ARATsalXF5ge1SpUasLizsYvvDRm4vM/hxuv4cf+I/3H24pWa4nu53lmkaSRzlmY8mg0aFgkTt34FVEhMukEHmnuskG+Djh4Ym/9FpH3NEllMojL/kQIPcDigOB6mm7S+NrZXcKR/iXIVPEzuq5yR9dqU+dXQFHcY9a2L/7QSTXtvLEGaO1QLCJCc5wMscEbnHHFY+fSoBQGs3UrTqKsesW8huO1zb4Vm/8lOx+dLIQ80l47yTRQ40mbcu35VP8/IUlmj3MymGGCL4Ixkkfmc8n+B9KALZdQeG4Qzu7wl2aRQdyWBUt88Gjr0+9itphYqLu3lAVpoBqOkHOCOV3AyCO1ZddRyPE4eN2RxwynB/UUB00EyEhoZFPuhFUkMrsFSJ2J9FJp+P7QdXUBV6hcfVs/wA0x/WuqFSJOoXGfUPj+KVpyBwdIvGgZ/ukqogyzyLoA+pxUoMt1LcEfeJppfZ3LfzUqVM2rqVKpC6vvUqUwuqNSpQF4xVVKlAVmqqVKAlQVKlIG7NAdTHkcUXOrGQKlSprR0oDNv2FSpUpG//Z", "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABIMDRANCxIQDhAUExIVGywdGxgYGzYnKSAsQDlEQz85Pj1HUGZXR0thTT0+WXlaYWltcnNyRVV9hnxvhWZwcm7/2wBDARMUFBsXGzQdHTRuST5Jbm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm7/wAARCAC0AHgDASIAAhEBAxEB/8QAGwAAAQUBAQAAAAAAAAAAAAAABAACAwUGAQf/xAA6EAACAQMCBAMGBAQFBQAAAAABAgMABBESIQUxQVETImEGFDJxgZEjQqGxFSTB0TRDYpLxUlNy4fD/xAAZAQADAQEBAAAAAAAAAAAAAAABAgMABAX/xAAiEQACAgIDAQACAwAAAAAAAAAAAQIRITEDEkFRBBMiMmH/2gAMAwEAAhEDEQA/ANjrAOCwroIIBJIA5Z5mmrhSdhgV3SGbUMd6SxyXnSCgDauYA9BXQQBzrJiiIzVNxniYsiygAsuDRt/eG2iLrucbDH61luL5WNpLh/xnPwg77jOT8ttqyasZJjhxC/uQ7h9GPyBBy+tPtHN7HJI2BpOCE5/Ws1NdPo8MYUdcdfnQ8d1LE2Y5HQ/6WIotfAppbNnbNbR3IFyp8PuTRr3CwELFLmIEZK77VlbLjWohb3Lj/uL8Q/vWjnulurSLwxGyD4XXkfpU3vI6XwIvL2FQpgYvJsdQO4+dANJI+dQ2Y5OetRhZTkAEY7CmiNjz+W+9MsaFavYVayKqyFZvCC4YAcieW9Pt47rDXMLahq3bO7HlyodYCQScmryzhMVoIzpZfiBXpWr0I2IxyWitrO3x5ODtSpjpHIumM6pMbaRnA6ilQyFBIJQAMeZxtUdpPcFmEyqnVVA3x6moI23BzyrtvNNG85mBIZtSszbAdq2gNFmp1rg43qFoWHwHIpIw8IOGBUjOoHanBs9edKxdAl6yR27tPnSg1Fe/YViOMXvvE7tnJZsk1be0fEBLDcKr/DLpHqABWQklLHJpuNejSwh7tmogcnkTSAZz5QTThFMVJWNsDmcVWyaTHFl76T61a+z3FRY30ayDVbynS6nfB6GqURSlsaGJ+VF8NspLu/ht1yrlhsdqWVNBVnowgDpLldg5IIOKhawOoac79xVjCgWNkOwzT3fBAHSpxQzZTCAhsEHGeeKY00sFyfDcr5+R5VfMFdMdDVJxCArcMVG2qnDGgnh0UgLTFl0vnJPXelS4dIUttLLlS5A9KVAVnI4ztt+tQe5mGC4LSPIrKWYY3z6UeJQIyunGxFc95jhDSyZCqo6VMpY21tUjtYixbTpB0n707iFwLWzlmByVXYdz0rrSeMFIyFI1DvVF7UX/AIUUduD5gdbf0/vSW9IyVu2Ut1YO9rLIsmt1bDKORPXf9PpWfYb1oeDTrNDJas4WTV4kZbk3cVWx2pbiU0apq0k4HarRtYZppNJo7w1PxAD03Na7g1uvugJUeYBjkd6zDWLQDdGZm6oeVaLg8k4RV1OYwFXTImCNqzdhimg9rWNAdKKPkKqhaGPjKXoGBGY0Hqxbf9KL4hdThxHGJACOaKP3PKiIrVVS3iGQE/FYnfzHvU3gZlkZAW2Oe1dckqMb+tRKgUHLZJ2AFNhLrGNwCTVLWkRphgfcDG9B8SkMPmWMyEtjAqeJgGJOD2NB8YkCpvI6HUcBT8RxWAthQhKQYXbzahSqaI64wC2SevelTJAbBQuH84OnriuhcN5TkdKmLxsuMN9RTwiMAQNOBzNQcrKXQM9z7tA8kuNKjavP+J3jXl47k5ySTWq4+TcLo8VxEu5EceomsRcsscrCPOOhJzW48uwywhp2CnO+sVd2cYF/Iw5uoIqjj8yqT0f+laIwnwIrmHfC4NVmCBcWVsCwd8Ej7CjH061RRyOTiheGXCzW4ZefanTXkBJ1JIGG+QCN6QvV6C9uRwDnGT0oS74taxTaI5kc43IfCr23rNe0vFjLOltbuyrFnWQebHp9KpEOTljtTKF7ISnmjVv7WNbT58JJgBjOMZ/Whr/2ha4VLizuprd0wDbsNQbfc55Y5c6qrKG3u5T7xcpBFHgtqG7DO+PWhXMZc+CdgSB6jvTqKQrZ6JaX0V4UNpJ4o0gttg/bpUl4ksplEZVcHOW5/Sstw7jQTgDQpojmtmVgT/mLq3A9elX8utVLqGKjG9ButhSvQVG6HiAYyMWVdWnG1KgV1mdjrGNA8p5/OlWUomcWaB9KRgynYdKqby8VgVe48MN8JUb4oO9v7hMoWxjvgmqW7uZZBh2LActuVQ62VjCss5xM+HJrhm1g/mUkGqGU5Yk0dPIx3Yk/WgXGTVoKheR2JSFhUn/rP7CtNwSdc+A/wOMr8+1Zpxi1Q/62/YVYcHYyRtGGIePzqe1M1aETpmmhtGtZWeFvKxyUPKqviftFAniRW0B94GV8QgYU9/Wru1n97tA+MPjSw7N1rBXKn3xwerkH/caSKHlJpYLjhnAhcxCSYnL786j4rwJ7JwYyWjbke1aKxYJbjC4ZVzgn+1OeeK/geHx4fExlVB3B6Vrdm6qjETW8ltIUkUim6AD4g2xzFa++sI+IcHjl04mRcZHcbEVlZInXSjgqrH4sU8ZWTlGiw4aLR7Nmkg8yaSzk5B83TtW2tXMmsE5yDtXnaXbRWLWwIOonVleW4xg1uvZm9jueFxs7ASqNJ9cUnIvQxeCaK3zeSySAMVUZOOY7UqLhT8STrlRvSqdWM5GYmTO5+5oCdOp5VYyHzAb4oWZcg0yOhlVMPShHG9HTrgmg5BVURkhkg/lov/Jv6VLwu690vUkb4OTjnlTzqOX/AA0Xzb+lQcjR2ibwzYWk3ul9jV+DMQM9j+U/Xl9qy93+JLM46ZYferu2xd8JjAPm0lD6Ecqqo4wVudQ3GFpYml8NN7NWirH4oLEOgzk7Zq3hsbeKQtHEoblnG9ZLgfFTbRiKTURGdwvMjp9q19pcrcLrCSKD1cYzSvDKRyrFHCEWRQPKXJ+9UvGoLa2s5pDCJAq7KdgGPI1eSzJEm53PTvVTx/TJwiZM+YgkfOlWwvRiIzkHPOtP7KTxLOLdm1FtxiqheA3xgSaKMyahug+JaO9mLUwcYL3AaNolJ8MruT/aqzrqQhdm/VwNhsB2pUIL6I6sCTHM7cqVSsbqUNwmADjnQEuQc1bMutwpzuafd20McLhQM461kdNmZmw3pQMq4yKLmOCaHdgf61QmweYj3aLbcFv3oc86IudkjHZSf1NCEmmRGRc8BuDmSHofOPTFSXChGmK8pG1foKl9nOGJc2Mt1llmify9mXG4/wDdSX/Dpra0aeWSMDUBpB33PL7Ut5GSdFL4htbpZhvpOSO4rQr7T+KqQWNvI8pGBkcqzkcEt9ciKFdTudq3nAOBpw23GQGlPxPimaTFUmhthwqeTE17MXkboOQFWX8Lt2GJE17Y829GogAp+wFZRSA5NgwgWMYUYprW0UrBnQaxybqKmkYVFrwazVgTBLmBojs6hT3OM0qIuEE6AHGx60q5ZJp0i0ZJrJDLCgbUvxEVQ8WuWlOgDAU4JHWjuJX6FwFfT3IoG84jaixMSYLY6DrVIrI0XjJRTGgZGwcg0XM6su2KESCW5mWGBDJI2wUczVULJjbh86Aeehan4Rwz+ITNrbTFHgsep9BU1twHiXErhlt7ZgI8IzyeVQQMEZPWrzh1lNwu193lj0Tgln/561m6Qkf5MMtFjgk8I5jjKaVROnzqv9qjIllblD+EXIZdPJsbb/ejp5JvCi/h8QcSHzOeafTrTeNzrHZx2zIC8zgYI5Y3J/8Au9ItlZPBz2Y4clrbiWQBpX3z2HatKsgVapLSTTGMbUT7zl1UtgE42qpzssTcgdaY10O9A3MUkMrr5nVObAbCoDMMbnbvmsAsGnya4JAarVvYiwQPuftTbi5kCOIsa1HKgpJ6GfHKO1QZxCUrbFVJBbtSoWwuRfIGYDWowwP70qjJZGUkkCLPazTksmd+tVXGWgFz/LjAxvjlmp3sbiGPxCcEdKq5X8RzrBz0NVivQydEBjdlLAHAq59kOHPd8YjlliYQ248TJXYt+X+/0p/AeI+5LKnu0U6vg+foRyrQi9a+9n5ZHv4bRpCU8TkIt9wN+eP3rNiO6E1neXt9Z3UzSwiO5Zjbs40iMZ0nHfl351NxCxuLriAeRkS1wF1Z3/5JqDhUdhc3Vvc292lxNZwGKSRVPmzyJJ9Aap+JcSMHEYf4ZOt81y+tY1Y4DZ5EUryCOMmkSMzcRDNbqscAKIzPvt1x1+tUnErWG941C1xe5UIQWWPAU9PpRtjMIRxFjcq8yy5kZY9kdvyAnmBimeEJZVuZ1aXxMqqg41MOhNZbD4ESJY21ngBi7D8NifM3rjoKk4eY5oY9UX4kb7OY87fOuzXUtvw+KUwxxyatIRlzgU21eS7heSQiRncIqZ8qDrtWbwAmurkkOkMsa6ydTSPnb0qgurZhKFEySJjmp2FW14QOGupYNiXCZxkD5dKpmiMgXDY9KVrtEvwT6Tu6GNGrkLHgKvNj1NGRYJxjYde9CTwiBVIY6s8qMg1EAvjcZxQ41TarJ0fkPtGMk7QFYO1teMo2Gog0qaD+OZAc5bO9KrShZ5yki3uFWcFR1rP8S4aYIWlBA01fQb/OgeNW0s8WgSYXqKF08FmrRl4rsQnBRm74fTmrG3hsprQ3sljdGBHw58Qlc/MVN7O8FS6uJ2uYfFSJSQNRALdAQOdWHEZ79uHtbXE/DeFQOhUQhtTEdtuX0rOSukSz6RSe09mnDZbPhFp4IKkZOMDO2fU1RQ8QuOEStLaqqtIhjWRkzgDbKnvV3wnhdxDwWdWe1Zbhl0DAkO/Yj4T1+nSucSs7W24FHDeyzSiEymJolIBctgDcctj1FC0nRqB/Za/ubK0upTGJLZpF1NJuA56mraTiF1fMsTKg0t5ViGMnpRPDra3k4bawoqLblVdomAOGHxat9zt1BpW8VrPcarZVEjSFgoyBGo2Gcd+fSh2Vt0NWCGeaaVwLouzJtpO2KmFw8Nm7W1vozs0ucmpWKytpkVSjvgzsNJ27Dn6b05I/5ZjGoSJic6xq26HFZyVGSIVv/wCWZJ0ErAeUsMn5UNPehgfd7dIwew3oweHJfRqI4wvI6dw23OoHttEuIirHJIC76aDSb+DwkorKsEitJJmMjgsBvgU+aTQugc2BOfSrZi5t11usR/NgVWXcRaVNPm5jNHirIebllPYCwwozttzpUVJbOq5xSrsTVHDJOxr3gjnAQ57ipJmllxhefTvTYYYzJqwKPLtGg8M4xyOBkVyNO7R2p0dhhjtlhtZAA87hpccgMbCoJba0srK8mlt7SRiGCq5Gp8d2PX0FcVhkl8knmTVdxGSIxshGe21T6sLRLZ8Xs4eE25QJBbxyk+EfM5CgEE+pbG9Jp4+L8Ne0sbtfecK7rltD4/KhbkM71mru3ZYVKqcfKrPhNtGIUmVSskYKk9z3qv6/UTTNLA6wWPgSzRCZgASDy/2imWSiFmhjkSUuQQM4B9Tnt96ADNIRq59zU4iUp5jt6UOmNhsPd47u4kABBjPlmB2A7mnvKs8bFNLnOFDnltzNVUcrFfDGyDcAdfU1KBtQ/UDtQWPBt31AFpFxjB25VyPS3mVfBOd21UwrtT44xpouH+gUh4mBcqw1REY3/emvEq4YMMDvXdIFRuodSKyhX9XQb+oecMvQ0qazrHFSqism3RV27HHOiEkY9aVKgXQ7OWAPWm3sSPBuopUqR7GIRbxm2AK5pLCkMQVBgc6VKmjsWWhy86JYYjFKlTk/QaMkyOfXFSqTvSpVloD2HRAFcmuTkqNqVKlYYkQYnrTyMDalSooZgs7HFKlSqiIS2f/Z", "data:image/jpeg;base64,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", "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABIMDRANCxIQDhAUExIVGywdGxgYGzYnKSAsQDlEQz85Pj1HUGZXR0thTT0+WXlaYWltcnNyRVV9hnxvhWZwcm7/2wBDARMUFBsXGzQdHTRuST5Jbm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm5ubm7/wAARCAC0AHgDASIAAhEBAxEB/8QAGgAAAgMBAQAAAAAAAAAAAAAAAwQAAgUBBv/EADsQAAIBAwIEBAIIBAUFAAAAAAECAwAEERIhBRMxQSJRYXEUkQYjMkKBobHBM5LR8BUkQ3LhNFJik/H/xAAZAQADAQEBAAAAAAAAAAAAAAACAwQBAAX/xAAjEQADAAIBBAMBAQEAAAAAAAAAAQIDESEEEjFBIjJRQhMU/9oADAMBAAIRAxEAPwBNRqDEthQCSfah86HOeY38tGONBAAxhwCMdlNIJEzqSuTgZOB0FLw4Jud0UZ+rua1A1zoDtzWz/tNdEkBOOa38ppZmjMKKo8QBy3TqaWnmWJdzqPUqPKmPp8aW3sXPV5aeuDT5sCnxSn201OfbBt5GI8gtef1RKxIO+cjGdqeg1si6t2Pl3oYwY6/Tb6nLPs1kvLRQRg7+ak1b42036f8ArpCFWUn6sMRjIYdN6CevTHpTF0uNin1WQ0pLqzfuwxsMLigmW3z/ABW/koIGYFPK2zjXS87GKHWQf/HPes/5sYS6rL6NGOSORW5bSso2JWM1XmwEfxW/kNYr/ExIsrMyo32SDtTkDcyBZQDlsg+/mKVGCKemOvqckzsf50G/1rfyGoJoD/qt/JSJz0q8MXMLb40jPvTX0uNLbErrMrekPlMxCRCSh9MVKkUjLHGrHU2lyRt1DAVKhqeeC+M/Hy8nQqjmFwFOHC43wMNSAZ1VlB0q2xGOtPiLkpOZmUl9Z2XGBg7UslsTaPLJtnGg9sf81XgvXDIM0b5QscZpccOurxo5Y48CX7LEjTjON/lRm2OKaspUS5gDtpWPUQQCcZ9Kpzb7dicC3WtBLzgVpb8IdyZfiVB8RBAYjtjypC2QrHGGc5GPetfifGdQ0IHKOMFsYA7Y9s99qysMjeJdx2IpeBbTbGdR8Wkgy6RIwd3A337n3oRwW3JOe9ESNyvNKfVkkZxtnyoIJPUAGmzSdOfwXeJqFbfkZUryBiU6s40eVAuELwKCTg7jPQe1QsNsDerDJUeAYXvWtLXIEum/iekFtbzxLFN41QalBrzsiw26vaxaiwcufJc7gD8DXoOHW0s9lCJHYpKPCnTYVm/SK2S2v8WrcyRlAlReoP8Afaoo+NF1runXszKJbzNBKHXOAckDvVF3xqBxnemIbYXV1yrdsKckFh0HrV9Na5PPne+A1rFqt05aZlBZh6ZYflUqxieCJYX0531dyp1CpXmXruej0Jb0tnXhIaZydOQ+2SdXhPTfbtSfxknwjW5OpTjGfugdhWqiqbSVpyzpGHKgHqCDtmsIHeqOmmaW2J6huXoLawG5uUizjUdz6V6RYLZVVUhjMq5woXfGPOsC1nKBxGSsnVSN847U8LpuSJ9Ol9WCO4ztj++1DntutDOnx/HuNO4tY57eS1MYCMNHTf8AvevNSq8LfB3DAyQ7I5++h6fKt6e9jWGFkZgc4II7isX6RrrdLjw5PhIHzzS4py+A7jfkLY3phRrWYEwu5BI6qSNmFUex5YcswYDZSves5ZWKAE5BIxv0PaitK/wqElxGudhtv/WtiqlvQ3PjhpPQwluDGCxIwTqGa7PJrLr0CYUADYdxS3PkjQ58RJySTg049o4QTDOjAZgw748/wrLqrfLCxROKdpcjCcXvIrRVSVljjGlT39s4pDWZJNZJ06h36nzzRTi4eKGFwE6nfqfajXxWKK3jwu5ZzgY2xsKBjotb4QpMqqzaSSSemavZXLW02qNRrI0qT0BJ60NFBlXmHAfIJ96qqh5gkTlvFjIHSqsVpx20yDq8XbkVSjTMLxIgmGSdRwTudx3qUWaZZ2j5Wp9CFQ/qD1qVHTDSAqV0MjjYggHuMjFL/CQ6QBI4Yd8daOPOu7eQrpup+rK7wxb3SAQ26xSB+aSf9tGu83Aj1S6QgwNK4zv386oa71UV1XVPbZs4phak7J47RLcyHCPq1Y39BVbyJbuIqzaSQNwu+1TNWKkKGI2PQ0O2a4n2JJwtdGjnM3slbVpw57fg1zCT4pCWzJtjYb0KzvmtQ6iMPq3G+N6bvQz2xWU6mB8Wk4CnTkDHeudNirWvj6M6xjWIzyF9f1JGGXbJI3oTRs8Cwm4bQBggJ1FN3EaQl1jJIMSk59SKVru5jFKZy0t4rYklmc+2KrPbiZgTM2wwMrmiA+e9dIB6V22EpSFxaLpGZmJB6la6bQBdptJJJyF3o2Mda7kad61U0ZUTXkpBGLeHQrFzv4iMbGpXc1KF8+QplStI6px32ruRjI60nd3vJIRFDOavaR38sIfSCGO2cDGPOjUcbFVllPQwRtlutcU+dRzpYqdyKpmh0NT2XPXFHhlEaupAZW7HsaXztnvRIwGG+xHnsPnXGV45OxRo7trlCAKWz5+1NNO11p5DSmTJLKMDAwBjyNK3TK0hI6536Y6dq0Lb62O3kVUJhU6xjGCOlYLp+xRUiW3mPPBYqFCFSG2IoOBRUWCaGSR59ExJYA9D6YpcMe4rUGmdbZqrXD1pS7uzHgRPgkdR1H9/vWqds67ULbGLiYJamSNk1dAGO/vis9bq7C6nbCt0yP7xS+sSHG4yeudse1FtrhWiMLaSd9JYDyp6hJEjyO686GrC+M5KSYDfd9alBtbR+bExC8td8g9alKtTvgfidueQF3Jy71HKBypB0noa05vpA5KcqPRj7Yb9vzpG6T68MR0AoKwSTPmOMv3O+1NSTS2SVtUxmPiJZyZRjUc6lPf2NPqwcDBHTt0NZkltJbqplRAGGVJGVP40e2cPKCAwGMEdga6pTW0HjulWmOk4AFFhycb7KQwHXp12oLbmjwqobVkYG5HfGP0pBW3wWgdIZFeSMSLj7JpixIJBZiWd2JwM9F29uppN8E7dO2+aaWHRBby27sJZco2N/esYD1oRjwcb7Vdtu+1PzW63jAW7QxpENIOd296zmjZZGQkalODvkfOtXIXevZNiN6Bw/gs3ELYymTSgYqme9GLYyK27GE/BpJHLjKjwnpmjl6F5F3abPHXlubS6eGXZ1ONulKsVCqFA1A5J7mvUca4a15FzpAqTqMZB2YVj2/D7macQvGg3wzYBIpqrZLUNMPw9v8qW23cnA+7UoXD8pzkBygbANSkX5Lcb+KK3pIkQ5wADmmeF2Yu45NZfCY8K4pS/HhDdhWn9G7icSq6oHT+G2OuO1NX1J6+5qC2S5sSiRBQfDmQZOP2oFxw6Gw4ZkAGRXHi9CMY9q1ppgkZ5ZOeuAu4+dJTgXVvyplxrBOnvhd6yQlPsxQ3hBFXV9ww2I8xmgqwjVkRRqGVPffPWrxSBwhkx4gckdqXoq7WMWk1tGT8RCZBtpIp+2eeYW5ROXFzSSE2wo7HzrPsPhjdAzsOXg4zsM+tFk4lkRCNSojctpzsR2FC0JpcleIvbm4xbjIGdRzsTntSwOBhTgd60rBbSRXf4cJEvhLStqJJ7Cg29rG3EQEIMIfwBx9rG+N/lWo7aS0J8uQjVy3IPQ6TWhazG3hVLkvEA2VLJsQa2Ulb6gxtpQLl/796JcRQ3IQzA6gcr5jyo9ewf9PTR57iV0slnM5kUKFIAzuxrL4FcCOCRDIylSTgKDnI7HtWh9LoUiWGNWZpCMsWOdu370n9FYFlluA8YcFQBnz3o0viKqk7RWIBC8ajGFLZ8zUrSThPMuG1F1XAypOCPc+1SlNclqywklozb5RA0kJ8ZwQGx3on0UynFChyQVJ2O3SpNrnyGPUfbz29Pbyq1rI1uyyRoyqG3bGNR75ok9LQt4+57PQcQcR2rHcsemOo9aQtCyWt3d3JORHy01Hcs1TjF5NbXEMsLgJLH0IBB3rGu7iV1HMbO/TO2fbttXLgGYbWySAF+ZH2bBFQsOQyruE2P61a3Dclnk6FtWaUWbU7BMgEksfSu8lDpLyOqFEKFu6g/jXdGGwd/yq9tC0uksrFiMRRjGwHc1a9gEYVXePV3XOSKFvk7S8mxaQwR2UZ+IAJOrSn2j5//AGs6aSf4lpANSndSoIANZs0jxSEJIRjbKmrCSZ4xHzWRSclV3OfMmu17AUI9FwuZJY2t5NOGfLAHO3WnpyWvEUE5CM3fqT/SkOHcPihiFxJMXfTkjOCO2PWjXPFUhgMio+VGSNIOPxrfKJ7S7vief44WvOKXDqwCRgRqe2239aY4GRYWskgxqKFy437/APFAa/tb+4k5kegP90Dv5n1NPcce24fwhbS2068BCepx1P5/rTG34FSlsLw67uzZXE0ozJsRqGOg3379alOW1usXCYQzBzgE9xv1/apS97HzUryjzDnmSHfSCcgj9a15eHywQB2n1o/cd6RsbJ7tnKjEabE+VaFpFeuTbM+lYjqXWuc0LKd6Mq5kkuUSJ2GIk0p6b5pW8UxSxo6jOAdjW9xBVju4ZZINSbqwUYzWNxNIoLnUgLIwyoPb0o5ezMv1TRzmu4MSgEuMAeQ86AoMeAuBk7Ab7+Z86E1yzz+QxgAbYpyytxd8SjhOdA8Ix1Pc0XgWmq5Qa1uHgjdYdi325O/sKeTgU80JkknETt4uXoJxnzOf2oHFoEtr1ILUkEkbDsa9MjZiyxLFurY60KfsHJT4SPFyx/WujkByTpZejUa1WN0VpW0svzpa+mkknYaVVUJVVUYxg03/AIrDFlJS5YAZwM9q1p+jHS1yMXFuLg6pJZmY75wRmpdXa23CpYowmHaJT6bEn8dqrBxsTvojkmzjvsP1pHijA20R2AZyTjvjIrJT3pira7do40qXDyXESJEEKggfe9fyqkYF3xCNDgJr+9sMVTh6iS2uSVUkBSMnBG/auW6sRLIP9NdWfLyo2diW9Gy88Vir/D8wQAbox6nOxqVmPI727eIsNgSe5qUMr9KMkps2bC1uYC13b74Ynln7wrRl4t8QBlOSOgJ86U4RxYW+u3uFIQudLEfZ96BxJsTNjBB3XHSlDFPdXKLHiJWYmVfFG3UdD2pLinLniuGjx4GDIfMYGRQABh8nLEdfKgPkqaZKG9vdLQiyBSGLA5G2K2+AyleIRudO+xJ7DzrEY4JU09DrS3ymxdgmc9B3o65RHi9noOIxRteQ3DOu27ljt3osnFI+VIefGNOpUw2c4wP61mcYuHEUNqdmVQ8mO+emfwpJIY45Y3kwYm38PalLxyMWPu5KXhE107kERM5YDuRShUSI7FQWdvlTEkqO8gLfZGx86rGoCKMdBimLgVlSekgfDU03WB1013iEwa1gXOSrSZ8We/l2q9jg3jkdMbUKC2F3dBGbSmvxt5Anc0X9bENfHSD2sL27CNzj4mIEfjuv6Cm+HZTgN+7REh2VNY7elNcYgR7pRFhSVXQPIDYD0O1KfEPbcPvIGQhZJEYqdsHfNL7tlMR2ymMcZsra0sIfhWk8bBvFvsVqUve3a3HDLcBdLh/EN/XGPSpRT4NaIztzG5h8SnDfKj2UD3soLZ5Q2JpV8vNNjfVI361r8IkWOzmtnbQ3XelPgo29Ct9aC1d0VSVAyDjrWftkg16a3t4p9cdrM0i6MHUc6aXh4HHOANTBzq+dbLCjIp8nkp10zj1rbmit9FsLZui8xlPbYd/es3i1u1vclWBBU4wetbouIIlRrZA/1AXAXVgnfp260dvhMm+tVoyxHLdXDs5LPLliT+OfyFKSOxXSp3GATR2kaNGGCHOQ2etFFusfB+cynW8nhOe3SsT0HS4SX4JJAi4JGo+ZonapXD0NES+CcLGZ5Cf+3965YnEV0/kh/eucMPilPoKlvtw65bz0gfOt9sD+R9CeIcKDbmWLwt55HQ/L96TVmezlSTJfZwSewo/0fm5fEUif+HP4G/Y/P9a0+MWa2oESxMul8M5O24xt/wA1lcMZiva0YoH+UUjch/2qVWI/5TGOj7n8KlcUa2EtyShPfNNXcrNJEucZUZI71KlA/IyfBvWUK2PDy0BYNIfESaQF/cJxNSj4AfGB03qVKxeTcaT3sF9LUXnxMFAZ4yWPmcij8BmMN20aopWQaTnOQMdqlSif1JX9WYt0zSSyOxJJJNbf0gjWHgtmsYAAAFSpWfgfpGBXG+yfapUoxBXh38OY96rGxHDnHYutSpRexf8AJqcFUJCZQBrXcGvWcdAliuVcDHKU/nUqUNnYfsjwUX/TyjyYY+dSpUrixeEf/9k=", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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", "data:image/jpeg;base64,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"],
  logo: "data:image/png;base64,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"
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
  privateSite = { id: data.id, name: data.name || data.id };
  if (data.id !== 'huangguo' && typeof applySiteCategories === 'function') applySiteCategories();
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
    state.feed = null;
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
  showAccountPage('main');
  accountPanel.hidden = false;
  state.focusKey = 'acct:theme';
  restoreFocus();
}

function closeAccount() {
  accountPanel.hidden = true;
  showAccountPage('main');
  /* 入口已经搬到右上角齿轮：关掉面板焦点落回那颗齿轮，不是原来侧栏的头像 */
  state.focusKey = 'tool:settings';
  restoreFocus();
}

/* 私密模式二级页：动态码/内容源/网络通道都在这里，返回键或「返回」按钮回主面板 */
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
  state.home = null;
  state.feed = null;
  /* 分类 id 是按内容源分的：公开源是 short/comic，私密源是 ai-duanju/ai-manju/…
     沿用旧 id 过去，后端只会回一句「无效分类」，界面停在空列表上，
     必须点一下顶部小标题才重新按新 id 拉 —— 就是「进来什么都没有」的原因。 */
  state.feedId = '';
  state.library = null;
  state.nas = null;
  state.detail = null;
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
  if (!leaving) { openOtp(); return; }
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
  /* 主题必须在首屏渲染前定下来，否则会先闪一下默认配色 */
  applyTheme(currentTheme());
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

  Promise.all([
    api('content-status').catch(function () { return null; }),
    api('account').catch(function () { return null; })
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
    }
    go('home');
    if (!results[1] || !results[1].loggedIn) {
      enterLogin();
    } else {
      loadLibrary();
    }
  });
}
boot();
