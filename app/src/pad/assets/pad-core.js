/* Veyra Pad 前端核心：桥接契约（INVENTORY §2）/ 状态 / 封面 / 壁纸 / 外观 / 账号 / 更新。
 * 前端零 fetch，一切经 AndroidHost.request；不新增 action。
 * api 必须是全局函数：main/assets/hot-runtime.js 的 hgBootReady 靠 typeof api
 * 发 hot-ready 健康确认（Pad 首版热更新关闭时该确认无害，见 NOTES）。
 */
'use strict';
window.__veyraBooted = true;

var callbacks = new Map();
var requestNumber = 0;
var contentSource = 'hongguo';
var contentReady = null;
var bridgeInstance = Date.now() + '-' + Math.random().toString(36).slice(2);
var privateMode = function () { return contentSource === 'huangguo'; };
var currentSiteId = function () { return (state.privateSite && state.privateSite.id) || ''; };

/* 封面域名 → 私密源（与手机/LedgerSplit 同表）：片单/下载按源分账的界面兜底 */
var COVER_SITES = [
  ['dsd901.lol', 'dsd'], ['dsd.com.se', 'dsd'], ['huangju.net', 'huangju'],
  ['huangguoai.io', 'huangguoai'], ['huangguodrama.io', 'huangguoai'],
  ['jinguoduanju.app', 'jinguoduanju'], ['jgdj.app', 'jinguoduanju'],
  ['zdmhyg.cn', 'cloudfront'], ['lkkwip.cn', 'cloudfront'],
  ['dr6skssi3nxbk.cloudfront.net', 'cloudfront'], ['d2pypzndaqisk.cloudfront.net', 'cloudfront']
];
function coverSiteOf(cover) {
  var value = String(cover || '').toLowerCase();
  if (!value) return '';
  for (var i = 0; i < COVER_SITES.length; i++) if (value.indexOf(COVER_SITES[i][0]) >= 0) return COVER_SITES[i][1];
  return '';
}
function inCurrentSite(entry) {
  if (!privateMode()) return true;
  var site = entry && entry.site;
  if (!site || site !== currentSiteId()) return false;
  var owner = coverSiteOf(entry.cover);
  return !owner || owner === site;
}
function inCurrentSiteRemote(entry) {
  if (!privateMode()) return true;
  var site = entry && entry.site;
  return !site || site === currentSiteId();
}

window.NativeCallbacks = {
  resolve: function (id, value) { var c = callbacks.get(id); callbacks.delete(id); if (c) c.resolve(value); },
  reject: function (id, message) { var c = callbacks.get(id); callbacks.delete(id); if (c) c.reject(new Error(message)); }
};
/* api(action,args)：先等 contentReady 闸门（定源）再下发，自动注入 source 防串源。
 * contentReady 赋值前发出的 content-status/private-site 直接下发，避免自等死锁。 */
function api(action, args) {
  args = args || {};
  var request = function () {
    return new Promise(function (resolve, reject) {
      var id = bridgeInstance + ':' + (++requestNumber);
      callbacks.set(id, { resolve: resolve, reject: reject });
      try {
        var payload = {};
        for (var k in args) payload[k] = args[k];
        payload.source = contentSource;
        window.AndroidHost.request(id, action, JSON.stringify(payload));
      } catch (error) { callbacks.delete(id); reject(error); }
    });
  };
  return contentReady ? contentReady.then(request) : request();
}
window.api = api;

var scrollEl = document.getElementById('scroll');
var contentEl = document.getElementById('content');
var appEl = document.getElementById('app');
var searchInput = document.getElementById('search-input');
var toastHost = document.getElementById('toast-host');

var categoryIds = { adult: ['hot-drama', 'hot-real-drama'], ai: ['hot-comic-drama', 'hot-ai-drama'] };
var CATEGORY_NAMES = {
  short: '短剧', comic: '漫剧',
  'hot-drama': '热播榜', 'hot-real-drama': '真人榜', 'hot-comic-drama': '漫剧榜', 'hot-ai-drama': 'AI榜',
  'ai-duanju': '成人短剧', 'ai-manju': '成人漫剧', 'ai-huanlian': 'AI换脸', 'ai-mogai': 'AI魔改',
  '': '全部', 'new': '最新'
};
function isRankId(id) { return /^hot-(drama|real-drama|comic-drama|ai-drama)$/.test(String(id || '')); }
function tabNames(tab) { return (categoryIds[tab] || []).map(function (id) { return CATEGORY_NAMES[id] || id; }); }
var publicPopularTags = [
  ['short:romance', '爱情'], ['short:period', '年代'], ['short:comeback', '逆袭'], ['short:suspense', '悬疑'],
  ['comic:creative', '脑洞'], ['comic:fantasy', '玄幻'], ['comic:apocalypse', '末世'], ['comic:adventure', '冒险']
];
var tagGroups = [
  ['popular', '热门类型'], ['story', '故事题材'], ['setting', '场景与身份'],
  ['relationship', '人物与关系'], ['style', '外形风格'], ['plot', '情节元素'], ['other', '更多标签']
];

var state = {
  route: 'home', tab: 'home', sub: { adult: 0, ai: 0 }, home: null, binge: false,
  category: null, categoryItems: [], detail: null, detailLoading: false, sourceItem: null,
  search: null, searchPending: false, searchError: '', query: '', filter: 'all',
  listing: null, tags: null, tagsReturn: null, listingReturn: null,
  libraryTab: 'history', library: null,
  account: { loggedIn: false }, sourceGroup: '', sourceQueue: [], previous: null,
  detailProgress: null, reserved: {}, reservationItems: null, detailStack: [], epGroup: 0,
  privateCats: [], privateSite: null, privateUnlocked: false, privateSites: [],
  proxy: '', proxyMode: 3, bookmarked: false, coverSeedSrc: '', deviceTasks: [],
  homeShape: 'all', downloadActive: 0, downloadTotal: 0,
  wallCatId: '', wallCatLabel: '', genreSlug: '', genreLabel: ''
};
var routeToken = 0;
var screenSnapshots = {};
var FIRST_SITE = { id: 'huangju', name: '剧果' };

function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
function asArray(v) { return Array.isArray(v) ? v : []; }
function indentDescription(text) {
  var s = String(text == null ? '' : text);
  if (!s) return s;
  if (/^[　 ]{2}/.test(s)) return s;
  return '　　' + s.replace(/^[　 ]+/, '');
}
var ICONS = {
  play: '<path d="m8 5 11 7-11 7z"/>',
  arrow: '<path d="m9 5 7 7-7 7"/>',
  back: '<path d="m15 5-7 7 7 7"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  restart: '<path d="M3.5 12a8.5 8.5 0 1 0 2.7-6.2"/><path d="M3.5 4.5V10h5.5"/>'
};
function icon(name) {
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ICONS[name] + '</svg>';
}
function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise(function (_, reject) {
    setTimeout(function () { reject(new Error('请求超时')); }, ms);
  })]);
}

var toastTimer = 0;
function toast(message, info) {
  clearTimeout(toastTimer);
  toastHost.innerHTML = '<div class="toast' + (info ? ' info' : '') + '"><i></i><span>' + esc(message) + '</span></div>';
  toastHost.classList.add('visible');
  toastTimer = setTimeout(function () { toastHost.classList.remove('visible'); }, 3200);
}
function nativeToast(message, info) {
  try {
    if (window.AndroidHost && typeof window.AndroidHost.toast === 'function') {
      window.AndroidHost.toast(String(message == null ? '' : message));
      return;
    }
  } catch (ignore) { }
  toast(message, info);
}

/* ---------- 通用确认 / 合并选择 ---------- */
var finishConfirmation = null;
function closeConfirmation(accepted) {
  var ov = document.getElementById('confirm-overlay');
  if (ov.hidden) return;
  ov.hidden = true;
  updateBackEnabled();
  if (finishConfirmation) finishConfirmation(accepted);
  finishConfirmation = null;
}
function askConfirmation(title, message, action) {
  document.getElementById('confirm-title').textContent = title;
  document.getElementById('confirm-message').textContent = message;
  document.getElementById('confirm-accept').textContent = action || '清空';
  document.getElementById('confirm-overlay').hidden = false;
  updateBackEnabled();
  document.getElementById('confirm-cancel').focus();
  return new Promise(function (resolve) { finishConfirmation = resolve; });
}
function askMergeChoice(title, message) {
  var ov = document.getElementById('merge-overlay');
  var keepBox = document.getElementById('merge-keep');
  document.getElementById('merge-title').textContent = title;
  document.getElementById('merge-message').textContent = message;
  keepBox.checked = false;
  ov.hidden = false;
  updateBackEnabled();
  return new Promise(function (resolve) {
    var settled = false;
    var cancelBtn = document.getElementById('merge-cancel');
    var acceptBtn = document.getElementById('merge-accept');
    function finish(value) {
      if (settled) return;
      settled = true;
      ov.hidden = true;
      cancelBtn.removeEventListener('click', onCancel);
      acceptBtn.removeEventListener('click', onAccept);
      ov.removeEventListener('click', onMask);
      updateBackEnabled();
      resolve(value);
    }
    function onCancel() { finish(null); }
    function onAccept() { finish({ keepEpisodes: keepBox.checked }); }
    function onMask(e) { if (e.target === ov) finish(null); }
    cancelBtn.addEventListener('click', onCancel);
    acceptBtn.addEventListener('click', onAccept);
    ov.addEventListener('click', onMask);
  });
}
document.getElementById('confirm-cancel').addEventListener('click', function () { closeConfirmation(false); });
document.getElementById('confirm-accept').addEventListener('click', function () { closeConfirmation(true); });
document.getElementById('confirm-overlay').addEventListener('click', function (e) {
  if (e.target === e.currentTarget) closeConfirmation(false);
});

/* ---------- 返回键注册 ---------- */
function anyPopOpen() {
  var ids = ['unlock-overlay', 'auth-overlay', 'confirm-overlay', 'merge-overlay',
    'update-overlay', 'download-overlay', 'cast-overlay', 'group-overlay', 'age-gate'];
  for (var i = 0; i < ids.length; i++) {
    var el = document.getElementById(ids[i]);
    if (el && !el.hidden) return true;
  }
  if (document.getElementById('reserve-notice')) return true;
  return !!document.querySelector('.pop-scrim.dynamic:not([hidden])');
}
function isRootRoute() {
  /* 只有首页「全部」墙是根层：首页切了短剧/漫剧形态也算一层，
   * 侧滑先回全部，再侧滑才退出。其余路由/浮层都逐层退（见 hgBack）。 */
  return state.route === 'home' && (state.homeShape || 'all') === 'all';
}
function updateBackEnabled() {
  try {
    if (window.AndroidHost && window.AndroidHost.setBackEnabled) {
      var dropOpen = !!document.querySelector('#source-pop:not([hidden]),.cat-menu:not([hidden])');
      var suggest = document.getElementById('search-suggest');
      var suggestOpen = !!(suggest && !suggest.hidden);
      var searchOpen = appEl.classList.contains('search-open');
      window.AndroidHost.setBackEnabled(anyPopOpen() || dropOpen || suggestOpen
        || searchOpen || state.binge || !isRootRoute());
    }
  } catch (ignore) { }
}

/* ---------- 封面体系（cover 懒加载，宽度分档） ---------- */
var coverRequests = new Map();
var coverObserver = null;
function coverKey(url) {
  try { return new URL(url).pathname; } catch (e) { return String(url).split('?')[0]; }
}
function getCover(url, w) {
  w = w || 0;
  var key = coverKey(url) + '@' + w;
  if (coverRequests.has(key)) return coverRequests.get(key);
  var request = api('cover', w > 0 ? { url: url, w: w } : { url: url })
    .catch(function (error) { coverRequests.delete(key); throw error; });
  coverRequests.set(key, request);
  if (coverRequests.size > 80) coverRequests.delete(coverRequests.keys().next().value);
  return request;
}
function coverWidthFor(image) {
  if (image.closest('.suggest-poster')) return 120;
  if (image.closest('.detail-poster')) return 640;
  return 360; /* 墙卡宽约 170–200，取图上调一档保清晰 */
}
function loadCoverInto(image) {
  var url = image.dataset.cover;
  if (image.dataset.loading === '1' || image.getAttribute('src')) return Promise.resolve();
  var poster = image.closest('.poster');
  if (!url) {
    if (poster) { poster.classList.remove('loading'); poster.classList.add('fallback'); }
    return Promise.resolve();
  }
  image.dataset.loading = '1';
  var coverW = coverWidthFor(image);
  function attempt() { return getCover(url, coverW); }
  return attempt().catch(function () {
    return new Promise(function (r) { setTimeout(r, 450); }).then(attempt);
  }).then(function (data) {
    if (!image.isConnected || image.dataset.cover !== url) return;
    return new Promise(function (resolve, reject) {
      image.onload = function () { image.onload = image.onerror = null; resolve(); };
      image.onerror = function () { image.onload = image.onerror = null; reject(new Error('图片无法解码')); };
      image.src = data;
      if (image.complete && image.naturalWidth > 0) { image.onload = image.onerror = null; resolve(); }
    });
  }).then(function () {
    if (!image.isConnected || image.dataset.cover !== url) return;
    if (poster) { poster.classList.remove('loading', 'fallback'); poster.classList.add('has-image'); }
    delete image.dataset.retryAfter;
    /* 详情封面到位即喂给模糊背景（同源同图，背景不二次取图） */
    if (image.closest('.detail-poster')) {
      var bg = document.querySelector('.detail-blur-bg img');
      if (bg && !bg.getAttribute('src')) bg.src = image.src;
    }
  }).catch(function (error) {
    coverRequests.delete(coverKey(url) + '@' + coverW);
    if (image.isConnected) {
      image.removeAttribute('src');
      if (poster) { poster.classList.remove('loading'); poster.classList.add('fallback'); }
      image.dataset.retryAfter = String(Date.now() + (error.message === '图片无法解码' ? 300000 : 30000));
    }
  }).then(function () { delete image.dataset.loading; });
}
function hydrateImages(root, eagerLimit) {
  root = root || contentEl;
  eagerLimit = eagerLimit == null ? 18 : eagerLimit;
  var io = new IntersectionObserver(function (entries) {
    entries.forEach(function (entry) {
      if (!entry.isIntersecting) return;
      io.unobserve(entry.target);
      loadCoverInto(entry.target);
    });
  }, { root: scrollEl, rootMargin: '320px' });
  if (root === contentEl) {
    if (coverObserver) coverObserver.disconnect();
    coverObserver = io;
  }
  root.querySelectorAll('img[data-cover]').forEach(function (image, index) {
    if (image.naturalWidth > 0) return;
    if (index < eagerLimit) loadCoverInto(image);
    else io.observe(image);
  });
}
function paintCoversIn(root) {
  if (!root) return;
  root.querySelectorAll('img[data-cover]').forEach(function (image) {
    if (!image.getAttribute('src') && image.dataset.loading !== '1') loadCoverInto(image);
  });
}
function retryFailedImages(force) {
  var viewport = scrollEl.getBoundingClientRect();
  contentEl.querySelectorAll('img[data-cover]').forEach(function (image) {
    if (image.naturalWidth > 0 || image.dataset.loading === '1') return;
    if (!force && Date.now() < Number(image.dataset.retryAfter || 0)) return;
    var card = image.closest('.poster');
    if (card && !card.classList.contains('fallback')) return;
    var box = image.getBoundingClientRect();
    if (box.bottom < viewport.top - 320 || box.top > viewport.bottom + 320) return;
    if (card) { card.classList.remove('fallback'); card.classList.add('loading'); }
    loadCoverInto(image);
  });
}
var coverScrollTimer = 0;
scrollEl.addEventListener('scroll', function () {
  clearTimeout(coverScrollTimer);
  coverScrollTimer = setTimeout(function () { retryFailedImages(); }, 160);
}, { passive: true });
window.addEventListener('online', function () { retryFailedImages(true); });

/* title→cover 记忆（NAS 老任务/历史坏封面兜底，key 与手机同名） */
var TITLE_COVERS_KEY = 'veyra-title-covers';
var titleCovers = null;
function loadTitleCovers() {
  if (titleCovers) return titleCovers;
  try { titleCovers = new Map(Object.entries(JSON.parse(localStorage.getItem(TITLE_COVERS_KEY) || '{}'))); }
  catch (e) { titleCovers = new Map(); }
  return titleCovers;
}
/* 详情接口封面常是带时效签名的 HEIC（reading-sign…~tplv-noop.heic），WebView 解不了、
   签名过期还 403；换成站内列表的 JPEG 模板（与原生 HongguoApi.normalizeCover 同规则）。
   收藏/历史存量里已躺着的坏 URL 靠这里渲染时自愈。 */
function normalizeCoverUrl(url) {
  var s = String(url || '');
  var m = s.match(/^https:\/\/(p\d+)-reading-sign\.fqnovelpic\.com(\/.*)$/);
  if (!m) return s;
  var path = m[2].split('?')[0].replace(/~tplv-[^/]*$/, '~tplv-shrink:640:0.image');
  return 'https://' + m[1] + '-novel.byteimg.com' + path;
}
function rememberTitleCover(title, cover) {
  if (!title || !cover) return;
  cover = normalizeCoverUrl(cover);
  var map = loadTitleCovers();
  var key = String(title);
  var old = map.get(key);
  if (old && !(old.indexOf('.heic') >= 0 && cover.indexOf('.heic') < 0)) return;
  map.set(key, String(cover));
  if (map.size > 400) map.delete(map.keys().next().value);
  try { localStorage.setItem(TITLE_COVERS_KEY, JSON.stringify(Object.fromEntries(map))); } catch (ignore) { }
}
function reliableDetailCover(data) {
  if (!data) return '';
  var title = String(data.title || '');
  var card = state.sourceItem && String(state.sourceItem.id) === String(data.id) ? state.sourceItem.cover : '';
  var byTitle = title ? loadTitleCovers().get(title) : '';
  return normalizeCoverUrl(card || byTitle || data.cover || '');
}
function coverFor(item) {
  if (!item) return '';
  var title = String(item.title || '');
  var remembered = title ? loadTitleCovers().get(title) : '';
  if (remembered && remembered.indexOf('.heic') < 0) return normalizeCoverUrl(remembered);
  if (item.cover && String(item.cover).indexOf('.heic') < 0) return normalizeCoverUrl(item.cover);
  var home = state.home || {};
  var pools = [home.featured, home.homepageRecommend, home.homepageNewest,
    home.recommend && home.recommend.items, home.newest && home.newest.items,
    state.category && state.category.items, state.search && state.search.items,
    state.listing && state.listing.items, state.library && state.library.bookmarks];
  var flat = [];
  pools.forEach(function (p) { flat = flat.concat(asArray(p)); });
  var match = flat.find(function (x) { return x && String(x.id) === String(item.id); })
    || (title ? flat.find(function (x) { return x && String(x.title) === title; }) : null);
  var found = match && match.cover ? normalizeCoverUrl(match.cover) : '';
  if (found && title) rememberTitleCover(title, found);
  /* 池子也没有时退回归一化后的原值（HEIC 换 JPEG 模板后多半能出图） */
  return found || normalizeCoverUrl(remembered || item.cover || '');
}

/* ---------- 外观（存档 key/字段与手机同名；恒深色后只管玻璃材质/动效） ---------- */
var VeyraAppearance = (function () {
  var KEY = 'veyra.appearance.v2';
  var LEGACY_KEY = 'veyra.appearance.v1';
  var DEFAULT = {
    glass: 'on', btnMat: 'liquid', bg: 'dark', specular: 138, blur: 2.2,
    refract: 158, navText: 'off', motion: 'standard',
    material: 'soft', color: 'veyra', corner: 'default'
  };
  var root = document.documentElement;
  function clamp(v, min, max) {
    v = Number(v);
    if (isNaN(v)) return min;
    return Math.max(min, Math.min(max, v));
  }
  function rawSaved() {
    try { return localStorage.getItem(KEY) || localStorage.getItem(LEGACY_KEY); }
    catch (e) { return null; }
  }
  function read() {
    var out = {};
    for (var k in DEFAULT) out[k] = DEFAULT[k];
    var raw = rawSaved();
    if (raw) {
      try {
        var saved = JSON.parse(raw);
        for (var name in DEFAULT) if (saved[name] !== undefined && saved[name] !== null) out[name] = saved[name];
        /* 恒深色（桌面形态）：旧存档的浅色选择不再生效，bg 一律 dark。 */
        out.bg = 'dark';
        if (out.color === 'blue') out.color = 'veyra';
      } catch (e) { }
    }
    out.specular = clamp(out.specular, 40, 220);
    out.blur = clamp(out.blur, 0, 24);
    out.refract = clamp(out.refract, 0, 200);
    if (out.glass !== 'on') out.glass = 'on';
    if (out.btnMat !== 'fuzzy' && out.btnMat !== 'liquid') out.btnMat = DEFAULT.btnMat;
    out.bg = 'dark';
    if (out.navText !== 'on' && out.navText !== 'off') out.navText = DEFAULT.navText;
    if (out.motion === 'reduce') out.motion = 'standard';
    if (out.motion !== 'standard' && out.motion !== 'off') out.motion = DEFAULT.motion;
    return out;
  }
  var st = read();
  function paint() {
    /* 恒深色桌面色板：data-theme 永远 dark，系统明暗不参与。 */
    st.bg = 'dark';
    root.dataset.theme = 'dark';
    root.dataset.bg = 'dark';
    root.dataset.glass = st.glass;
    root.dataset.btnMat = st.btnMat;
    root.dataset.navText = st.navText;
    root.dataset.motion = st.motion;
    root.dataset.material = st.material;
    root.dataset.color = st.color;
    root.dataset.corner = st.corner;
    var spec = st.specular / 100;
    root.style.setProperty('--glass-blur', st.blur.toFixed(1) + 'px');
    root.style.setProperty('--glass-hi', Math.min(0.96, 0.30 * spec).toFixed(3));
    root.style.setProperty('--glass-hi-strong', Math.min(0.98, 0.62 * spec).toFixed(3));
    root.style.setProperty('--glass-refract', String(Math.round(st.refract)));
    var meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) meta.setAttribute('content', 'dark');
  }
  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(st)); } catch (e) { }
  }
  paint();
  return {
    get: function () { var o = {}; for (var k in st) o[k] = st[k]; return o; },
    hasSaved: function () { return !!rawSaved(); },
    motion: function () { return st.motion; },
    motionDuration: function (ms) { return st.motion === 'off' ? 0 : ms; },
    summary: function () {
      return (st.btnMat === 'liquid' ? '液态玻璃' : '模糊') + ' · 恒深色'
        + ' · 高光 ' + Math.round(st.specular) + '%'
        + ' · 模糊 ' + st.blur.toFixed(1) + 'dp';
    },
    set: function (patch) {
      var changed = false;
      for (var k in patch) {
        if (!Object.prototype.hasOwnProperty.call(patch, k)) continue;
        if (!Object.prototype.hasOwnProperty.call(st, k)) continue;
        if (st[k] === patch[k]) continue;
        st[k] = patch[k];
        changed = true;
      }
      if (!changed) return;
      paint();
      save();
      if (typeof window.__padAppearanceSync === 'function') window.__padAppearanceSync();
    },
    reset: function () {
      for (var k in DEFAULT) st[k] = DEFAULT[k];
      paint();
      save();
      if (typeof window.__padAppearanceSync === 'function') window.__padAppearanceSync();
    }
  };
})();
window.VeyraAppearance = VeyraAppearance;

window.hgTheme = function () {
  /* 恒深色：系统明暗变化不影响 Pad（桌面无浅色模式）。回调保留防原生短路外报错。 */
};
window.hgWindowInsets = function (height) {
  appEl.style.setProperty('--status-bar-height', Math.max(0, Number(height) || 0) + 'px');
};
window.hgSafeInsets = function (bottom, left) {
  appEl.style.setProperty('--safe-bottom', Math.max(0, Number(bottom) || 0) + 'px');
  appEl.style.setProperty('--safe-left', Math.max(0, Number(left) || 0) + 'px');
};

/* ---------- 内容源定源（contentReady 闸门） ---------- */
function applyNavLabels() {
  /* 桌面移植：报头四项导航已取消，私密动态改名落到源标签与分类下拉按钮。 */
  var capsule = document.getElementById('source-capsule-text');
  if (capsule) {
    capsule.textContent = privateMode()
      ? '私密 · ' + ((state.privateSite && state.privateSite.name) || FIRST_SITE.name)
      : '公开 · 红果';
  }
  appEl.dataset.mode = privateMode() ? 'private' : 'public';
  /* pad-binge.js 排在 pad-core.js 之后加载，而 contentReady 的回调是微任务，
     原生桥回得快时会在刷剧脚本执行前就跑到这里 —— 直接调用会抛
     ReferenceError 并让 contentReady 永久 reject，api() 闸门随之毒化，
     登录/扫码等一切请求全灭（真机实测）。这里只做存在性守卫，
     刷剧按钮状态由 pad-main.js 的 boot/setRoute 在脚本齐了之后刷新。 */
  if (typeof updateBingeChrome === 'function') updateBingeChrome();
}
function updateDownloadBadge(active, total) {
  if (active != null) state.downloadActive = Math.max(0, Number(active) || 0);
  if (total != null) state.downloadTotal = Math.max(0, Number(total) || 0);
  var badge = document.getElementById('my-download-badge');
  if (badge) {
    badge.textContent = state.downloadActive > 99 ? '99+' : String(state.downloadActive);
    badge.hidden = !state.downloadActive;
  }
  var seg = document.querySelector('[data-library-tab="downloads"]');
  if (seg && state.downloadTotal) seg.textContent = '下载 (' + state.downloadTotal + ')';
}
var privateSiteReady = api('private-site').catch(function () { return FIRST_SITE; });
contentReady = Promise.all([api('content-status'), privateSiteReady]).then(function (pair) {
  var status = pair[0], site = pair[1];
  contentSource = status.source || 'hongguo';
  state.privateUnlocked = Boolean(status.unlocked);
  state.privateSite = site && site.id ? site : FIRST_SITE;
  try {
    api('get-proxy-mode').then(function (v) { state.proxyMode = Number(v) || 3; }).catch(function () { });
  } catch (ignore) { }
  document.title = 'Veyra Pad';
  if (privateMode()) {
    categoryIds.adult = ['', 'new'];
    categoryIds.ai = ['', 'new'];
  } else {
    categoryIds.adult = ['hot-drama', 'hot-real-drama'];
    categoryIds.ai = ['hot-comic-drama', 'hot-ai-drama'];
  }
  /* 导航文案刷新失败不能毒化闸门：contentReady 一旦 reject，
     后续所有 api() 都跟着 reject，整个应用假死。 */
  try { applyNavLabels(); } catch (ignore) { }
  return status;
});
contentReady.then(function () {
  if (!privateMode()) return;
  var before = state.privateCats.length;
  return loadPrivateCats().catch(function () { }).then(function () {
    if (state.privateCats.length === before) return;
    applyNavLabels();
    if (state.route === 'home' && state.home && typeof renderHome === 'function') renderHome();
    else if (state.route === 'category' && typeof goCategory === 'function') {
      var list = categoryIds[state.tab] || [];
      goCategory(state.tab, Math.min(state.sub[state.tab], Math.max(0, list.length - 1)));
    }
  });
});
function loadPrivateCats(force) {
  if (!privateMode()) return Promise.resolve([]);
  if (state.privateCats.length && !force) return Promise.resolve(state.privateCats);
  return api('tags').then(function (data) {
    var cats = asArray(data && data.items)
      .filter(function (item) { return item && item.slug && ['', 'new', 'hot'].indexOf(String(item.slug)) < 0; })
      .slice(0, 24)
      .map(function (item) { return { slug: String(item.slug), name: String(item.name || item.slug) }; });
    if (!cats.length) return state.privateCats;
    state.privateCats = cats;
    applyPrivateCats();
    return state.privateCats;
  }).catch(function () { return state.privateCats; });
}
function applyPrivateCats() {
  var cats = asArray(state.privateCats);
  if (!cats.length) return;
  var first = cats.slice(0, 2).map(function (c) { return c.slug; });
  var second = cats.slice(2, 4).map(function (c) { return c.slug; });
  categoryIds.adult = first;
  categoryIds.ai = second.length ? second : first;
  cats.forEach(function (c) { CATEGORY_NAMES[c.slug] = c.name; });
  applyNavLabels();
}

/* 私密首页快照（key 与手机同名） */
var PRIVATE_HOME_PREFIX = 'veyra-private-home:';
function privateHomeKey() { return PRIVATE_HOME_PREFIX + (currentSiteId() || 'default'); }
function trimHomeItems(list) {
  return asArray(list).slice(0, 24).map(function (item) {
    return {
      id: String(item.id || ''), title: item.title || '', cover: item.cover || '',
      episodeLabel: item.episodeLabel || '', score: item.score || '',
      description: item.description || '', category: item.category || ''
    };
  }).filter(function (item) { return item.id; });
}
function readPrivateHomeCache() {
  try {
    var data = JSON.parse(localStorage.getItem(privateHomeKey()) || 'null');
    if (!data || !asArray(data.groups).length) return null;
    var groups = data.groups
      .filter(function (g) { return g && g.slug && asArray(g.items).length; })
      .map(function (g) { return { slug: String(g.slug), name: String(g.name || g.slug), items: asArray(g.items) }; });
    return groups.length ? { groups: groups } : null;
  } catch (e) { return null; }
}
function writePrivateHomeCache() {
  var groups = asArray(state.home && state.home.cats);
  if (!groups.length) return;
  try {
    localStorage.setItem(privateHomeKey(), JSON.stringify({
      at: Date.now(),
      groups: groups.map(function (g) { return { slug: g.slug, name: g.name, items: trimHomeItems(g.items) }; })
    }));
  } catch (ignore) { }
}
function privateHomeFrom(groups) {
  var cats = asArray(groups).filter(function (g) { return g && asArray(g.items).length; });
  var first = cats[0] || { items: [] };
  var second = cats[1] || { items: [] };
  return {
    cats: cats,
    featured: asArray(first.items).slice(0, 5),
    items: cats.reduce(function (all, g) { return all.concat(asArray(g.items)); }, []),
    homepageRecommend: asArray(first.items),
    homepageNewest: asArray(second.items),
    recommend: { items: asArray(first.items), nextPage: null },
    newest: { items: asArray(second.items), nextPage: null }
  };
}
function privateHomeGroups(data) {
  var cats = asArray(data && data.cats);
  if (cats.length) return cats;
  var names = asArray(state.privateCats);
  var groups = [];
  var recommend = asArray(data && (data.homepageRecommend || (data.recommend && data.recommend.items)));
  var newest = asArray(data && (data.homepageNewest || (data.newest && data.newest.items)));
  if (recommend.length) groups.push({ slug: (names[0] || {}).slug || '', name: (names[0] || {}).name || '推荐', items: recommend });
  if (newest.length) groups.push({ slug: (names[1] || names[0] || {}).slug || '', name: (names[1] || names[0] || {}).name || '最新', items: newest });
  return groups;
}

/* ---------- 账号 / 登录 ---------- */
var authMode = 'login';
var authPending = false;
function setAccount(profile) {
  var next = profile || { loggedIn: false };
  if (JSON.stringify(state.account) === JSON.stringify(next)) return;
  var userChanged = state.account.userId !== next.userId;
  state.account = next;
  if (userChanged) {
    state.library = null;
    if (state.route === 'home') refreshHomeHistory();
  }
  var avatarImage = document.getElementById('account-avatar-image');
  var def = document.querySelector('#account-avatar .account-avatar-default');
  avatarImage.hidden = !(profile && profile.avatar);
  if (def) def.hidden = Boolean(profile && profile.avatar);
  if (profile && profile.avatar) avatarImage.src = profile.avatar;
  else avatarImage.removeAttribute('src');
  var btn = document.getElementById('account-avatar');
  btn.setAttribute('aria-label', profile && profile.loggedIn ? '打开设置（' + profile.username + '）' : '登录账号');
  var badge = document.getElementById('account-role-badge');
  if (badge) {
    var role = profile && profile.role === 'admin' ? 'admin' : profile && profile.role === 'vip' ? 'vip' : 'user';
    badge.textContent = role === 'admin' ? '管理员' : role === 'vip' ? '特权组' : '普通用户';
    badge.className = role === 'admin' ? 'is-admin' : role === 'vip' ? 'is-vip' : '';
    btn.classList.toggle('role-admin', role === 'admin' && Boolean(profile && profile.loggedIn));
    badge.hidden = !(profile && profile.loggedIn);
  }
  if (state.route === 'library') renderLibrary();
}
function setAuthPending(pending, mode) {
  mode = mode || authMode;
  var submit = document.getElementById('auth-submit');
  submit.disabled = pending;
  submit.setAttribute('aria-busy', String(pending));
  submit.textContent = pending ? (mode === 'login' ? '正在登录…' : '正在注册…') : (mode === 'login' ? '登录' : '注册并登录');
  ['act-login', 'act-register-top', 'auth-to-register'].forEach(function (id) {
    var b = document.getElementById(id);
    if (b) b.disabled = pending;
  });
}
function paintAuthPosterWall() {
  var wall = document.getElementById('auth-bg-wall');
  if (!wall || wall.childElementCount) return;
  var html = '';
  for (var i = 0; i < 30; i++) html += '<img src="login-poster-' + (i % 7) + '.jpg" alt="">';
  wall.innerHTML = html;
}
function showAuth(mode) {
  mode = mode || 'scan';
  if (authPending) mode = authMode;
  authMode = mode;
  var overlay = document.getElementById('auth-overlay');
  overlay.dataset.mode = mode;
  overlay.hidden = false;
  paintAuthPosterWall();
  updateBackEnabled();
  var scan = mode === 'scan';
  document.getElementById('auth-landing').hidden = !scan;
  document.getElementById('auth-form-wrap').hidden = scan;
  var meta = {
    scan: ['登录 Veyra', ''],
    login: ['登录 Veyra', '输入服务器地址、账号与密码登录'],
    register: ['注册 Veyra', '创建账号后即可在手机、电视与电脑登录']
  }[mode] || ['登录 Veyra', ''];
  document.getElementById('auth-title').textContent = meta[0];
  var subtitle = document.getElementById('auth-subtitle');
  subtitle.textContent = meta[1];
  subtitle.hidden = !meta[1];
  setAuthPending(authPending, mode);
  document.getElementById('auth-password').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  var codeField = document.getElementById('auth-code');
  var codeLabel = document.getElementById('auth-code-label');
  codeField.hidden = mode !== 'register';
  codeField.required = mode === 'register';
  codeField.value = '';
  codeLabel.hidden = mode !== 'register';
  document.getElementById('auth-to-register').hidden = mode !== 'login';
  document.getElementById('auth-error').hidden = true;
  if (scan) startLoginHostAndRender();
}
function hideAuth() {
  document.getElementById('auth-overlay').hidden = true;
  updateBackEnabled();
  var form = document.getElementById('auth-form');
  if (form) form.reset();
  document.getElementById('auth-landing').hidden = false;
  document.getElementById('auth-form-wrap').hidden = true;
}
/* 被扫登录：本机显示二维码（startLoginHost 同步返回局域网 URL，qrcode.js 画码） */
function renderLoginQr(info) {
  var code = document.getElementById('tv-login-code');
  var note = document.getElementById('tv-login-note');
  var start = document.getElementById('tv-login-start');
  var refresh = document.getElementById('tv-login-refresh');
  if (!info || !info.ready) { showQrUnavailable(); return; }
  if (!window.qrcode) {
    note.textContent = '二维码组件没加载，请更新应用';
    note.hidden = false;
    return;
  }
  try {
    var qr = window.qrcode(0, 'M');
    qr.addData(info.url);
    qr.make();
    code.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
    code.hidden = false;
    start.hidden = true;
    refresh.hidden = false;
    note.textContent = '用另一台已登录的 Veyra 扫这个码：电视 / 电脑 / 平板 / 手机都行（' + info.host + ':' + info.port + '）';
    note.hidden = false;
  } catch (e) {
    note.textContent = '二维码生成失败，请重试';
    note.hidden = false;
  }
}
function showQrUnavailable() {
  var code = document.getElementById('tv-login-code');
  var note = document.getElementById('tv-login-note');
  var start = document.getElementById('tv-login-start');
  code.hidden = true;
  code.innerHTML = '';
  document.getElementById('tv-login-refresh').hidden = true;
  start.hidden = false;
  start.textContent = '重试';
  note.textContent = '局域网没起来，确认这台设备和扫码的设备连在同一个 Wi-Fi 后再试';
  note.hidden = false;
}
function loginHostInfo(method) {
  try { return JSON.parse(window.AndroidHost[method]() || 'null'); }
  catch (e) { return null; }
}
function startLoginHostAndRender() {
  var info = loginHostInfo('startLoginHost');
  if (info && info.ready) { renderLoginQr(info); return; }
  var tries = 0;
  var tick = function () {
    var next = loginHostInfo('tvLoginInfo');
    if (next && next.ready) { renderLoginQr(next); return; }
    if (++tries < 12) { setTimeout(tick, 400); return; }
    showQrUnavailable();
  };
  setTimeout(tick, 300);
}
window.hgTvLogin = function (ok) {
  if (!ok) { toast('登录没成功，重新扫一次', true); startLoginHostAndRender(); return; }
  api('account').then(function (profile) {
    setAccount(profile);
    if (profile && profile.loggedIn) { hideAuth(); toast('已登录'); loadReservations(); checkReservations(); if (typeof startHomeOnce === 'function') startHomeOnce(); }
  }).catch(function () { });
};
function startQrScan() {
  if (!window.AndroidHost || !window.AndroidHost.startQrScan) {
    toast('当前版本不支持扫码，请更新应用', true);
    return;
  }
  try { window.AndroidHost.startQrScan(); }
  catch (error) { toast(error.message || '打不开扫码页', true); }
}
window.hgQrScan = function (ok, message) {
  toast(message || (ok ? '已登录' : '扫码失败'), !ok);
};
window.hgAccountRefreshed = function (profile) {
  if (profile && profile.userId && state.account.userId === profile.userId) setAccount(profile);
};
window.hgAvatarUpdated = function (profile) { setAccount(profile); toast('头像已更新'); };
window.hgAvatarError = function (message) { toast(message || '头像保存失败', true); };
window.hgCloudSynced = function () {
  if (state.route === 'home') refreshHomeHistory();
  else if (state.route === 'library') {
    var token = routeToken;
    api('library').then(function (data) {
      if (token !== routeToken) return;
      state.library = data;
      renderLibrary();
    }).catch(function () { });
  }
};

/* ---------- 版本更新 ---------- */
var UPDATE_DISMISS_KEY = 'veyra.update.dismissed';
var updateChecking = false, updateDownloading = false;
var updateAvailable = null, updatePendingVersion = '', appVersion = '';
function dismissedUpdateVersion() {
  try { return localStorage.getItem(UPDATE_DISMISS_KEY) || ''; } catch (e) { return ''; }
}
function rememberDismissedUpdate(version) {
  try {
    if (version) localStorage.setItem(UPDATE_DISMISS_KEY, String(version));
    else localStorage.removeItem(UPDATE_DISMISS_KEY);
  } catch (e) { }
}
function setAvailableUpdate(result) {
  updateAvailable = result && result.status === 'available' ? result : null;
  updatePendingVersion = updateAvailable ? String(updateAvailable.version || '') : '';
  var dot = document.getElementById('settings-update-dot');
  if (dot) dot.hidden = !updateAvailable;
}
function showUpdate(result) {
  document.getElementById('update-version').textContent = '当前 ' + result.currentVersion + ' · 新版 ' + result.version;
  var notes = document.getElementById('update-notes');
  notes.textContent = String(result.notes || '').trim().slice(0, 1200);
  notes.hidden = !notes.textContent;
  document.getElementById('update-progress').hidden = true;
  var dl = document.getElementById('update-download');
  var later = document.getElementById('update-later');
  dl.textContent = '立即下载';
  dl.disabled = false;
  later.textContent = '取消';
  later.disabled = false;
  var ov = document.getElementById('update-overlay');
  appEl.appendChild(ov);
  ov.hidden = false;
  updateBackEnabled();
}
function checkUpdate(manual) {
  if (updateDownloading) { if (manual) toast('更新包正在下载', true); return Promise.resolve(); }
  if (updateChecking) { if (manual) toast('正在检查更新', true); return Promise.resolve(); }
  updateChecking = true;
  return api('check-update', { manual: manual }).then(function (result) {
    if (result.status === 'available') {
      setAvailableUpdate(result);
      if (manual) { showUpdate(result); return; }
      if (dismissedUpdateVersion() === String(result.version || '')) return;
      return api('download-update').then(function () { showUpdate(result); },
        function () { showUpdate(result); });
    }
    if (result.status === 'current' || result.status === 'unpublished' || result.status === 'none') {
      setAvailableUpdate(null);
      if (manual && result.status === 'current') toast('已是最新版本 ' + result.version);
      if (manual && result.status === 'unpublished') toast('暂未发布更新包', true);
    } else if (result.status === 'channel-missing') {
      setAvailableUpdate(null);
      if (manual) toast('这个版本还没发布 Pad 版安装包，等打包后再试', true);
    } else if (manual && result.status === 'unconfigured') toast('暂未发布更新包', true);
    else if (manual && result.status === 'throttled') toast('一小时内最多手动检查 5 次，请稍后再试', true);
  }).catch(function (error) {
    if (manual) toast(error.message || '检查更新失败，请稍后重试', true);
  }).then(function () { updateChecking = false; });
}
window.hgUpdateProgress = function (percent) {
  document.getElementById('update-progress').hidden = false;
  document.getElementById('update-percent').textContent = percent + '%';
  document.getElementById('update-fill').style.transform = 'scaleX(' + (percent / 100) + ')';
};
window.hgUpdateInstallPermissionDenied = function () { toast('请允许此应用安装更新包后重试', true); };
window.hgUpdateInstallError = function () { toast('无法打开系统安装程序，请重试', true); };

/* ---------- 热更新状态（Pad 首版关闭，如实文案；不留死按钮） ---------- */
var hotStatus = null;
var pendingResourceRevision = 0;
window.hgHotUpdateStatus = function (result) {
  hotStatus = result || null;
  pendingResourceRevision = result && Number(result.pending) > Number((window.HotRuntime || {}).revision || 0)
    ? Number(result.pending) : 0;
  document.querySelectorAll('[data-hot-status]').forEach(function (el) {
    el.textContent = hotStatusText();
  });
  document.querySelectorAll('[data-check-resources]').forEach(function (el) {
    el.hidden = !result || result.enabled === false;
  });
  document.querySelectorAll('[data-apply-resources]').forEach(function (el) {
    el.hidden = !result || !result.pending;
  });
};
function hotStatusText() {
  if (!hotStatus) return '正在读取资源状态…';
  if (hotStatus.enabled === false) {
    return 'Pad 版暂不启用热更新：界面资源随整包更新，避免手机版资源包覆盖 Pad 界面。源站规则使用内置版本。';
  }
  if (hotStatus.pending) return '资源已下载，返回首页空闲时会自动启用。';
  return '当前资源：' + (hotStatus.version || '内置') + '，后台自动更新。';
}
window.hgCanApplyHotUpdate = function () {
  return (state.route === 'home' || state.route === 'settings')
    && !document.hidden && document.hasFocus()
    && (state.route !== 'home' || scrollEl.scrollTop <= 4)
    && (typeof anyPopOpen !== 'function' || !anyPopOpen()) && !state.binge
    && ['INPUT', 'TEXTAREA'].indexOf(document.activeElement && document.activeElement.tagName) < 0;
};
window.hgScheduleResourceApply = function () { };
window.hgRefreshPendingResources = function () {
  if (!document.hidden && document.hasFocus()) {
    api('hot-update-status').then(window.hgHotUpdateStatus).catch(function () { });
  }
};

/* ---------- 每日壁纸底（桌面逻辑移植） ----------
 * 桌面主进程从 dailybing 拉当日壁纸落盘缓存，换日先用旧图顶住、新图交叉淡入
 * （desktop/src/main/wallpaper.ts + HomePage wallpaperBackdrop）。
 * Pad 前端零 fetch、桥上没有壁纸 action；但公开模式 cover action 本就是
 * 「任意 https 图片 → 原生下载+磁盘缓存（缓存键含完整 URL）→ data URL」，
 * 所以按本地日期拼 dated URL 取图：同一天命中原生缓存秒开，换日自动换新图，
 * 取不到（断网/源站挂）退回昨天那张，再不行就纯深底 #0e1116，不挡首屏。
 * 私密模式 cover 走源站封面解密通道、不是通用取图，不借道：壁纸不更新，
 * 已加载的图保留，没加载过就深色兜底。 */
var wallpaperDate = '';
var wallpaperLoading = false;
function wallpaperDay(offset) {
  var d = new Date();
  d.setDate(d.getDate() + (offset || 0));
  var m = String(d.getMonth() + 1).padStart(2, '0');
  var day = String(d.getDate()).padStart(2, '0');
  return d.getFullYear() + '-' + m + '-' + day;
}
function paintWallpaper(dataUrl) {
  var cur = document.querySelector('#wallpaper .wallpaper-cur');
  var prev = document.querySelector('#wallpaper .wallpaper-prev');
  if (!cur || !dataUrl) return;
  if (prev && cur.style.backgroundImage) {
    prev.style.backgroundImage = cur.style.backgroundImage;
  }
  cur.classList.remove('wallpaper-in');
  void cur.offsetWidth; /* 重启动画：新图 700ms 淡入盖住旧图（桌面同参） */
  cur.style.backgroundImage = 'url("' + dataUrl + '")';
  cur.classList.add('wallpaper-in');
  if (prev) setTimeout(function () { prev.style.backgroundImage = ''; }, 850);
}
function loadWallpaper() {
  var today = wallpaperDay(0);
  if (wallpaperLoading || wallpaperDate === today || privateMode()) return;
  wallpaperLoading = true;
  var url = 'https://dailybing.com/api/v1/today/zh-cn/FHD?d=' + today;
  api('cover', { url: url, w: 1280 }).then(function (data) {
    wallpaperLoading = false;
    if (!data) return;
    wallpaperDate = today;
    paintWallpaper(data);
  }).catch(function () {
    /* 今天拉不到：试昨天那张（大概率在原生缓存里），还没有就深色兜底 */
    var yesterday = wallpaperDay(-1);
    api('cover', {
      url: 'https://dailybing.com/api/v1/today/zh-cn/FHD?d=' + yesterday, w: 1280
    }).then(function (data) {
      wallpaperLoading = false;
      if (data) paintWallpaper(data);
    }).catch(function () { wallpaperLoading = false; });
  });
}
