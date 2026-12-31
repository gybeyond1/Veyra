'use strict';
// 给 device-mode 的看门狗一个「脚本真的跑起来了」的信号：解析阶段就挂掉时它不会存在
window.__veyraBooted = true;

const callbacks = new Map();
let requestNumber = 0;
let contentSource = 'hongguo';
let contentReady;
const bridgeInstance = Date.now() + '-' + Math.random().toString(36).slice(2);
/*
 * View Transitions：底栏页、剧场/漫剧榜单、我的子页互相切换时的整页左右滑动。
 * dir > 0 前进（新页从右滑入）、dir < 0 后退（新页从左滑入），通过 html.vt-back 切向。
 * 老 WebView（Chrome≤87）没有 startViewTransition，直接执行更新降级；
 * 同一时刻只允许一个 VT，快速连点时后续切换走直接更新，避免打断动画。
 */
const supportsViewTransition = () => typeof document.startViewTransition === 'function';
let vtRunning = false;
function withViewTransition(update, dir = 1) {
  /* 横滑手势落位时，页面已经用跟手轨道平移到位；此时再起一个整页 VT 会和轨道冲突，
     导致落错页/重复落同一榜（跨底栏子项尤其明显）。横滑上下文里直接更新。
     界面动效=关闭时也直接更新：VT 是 CSS 伪元素动画，data-motion 的 * 规则管不到它。 */
  const motion = window.VeyraAppearance && window.VeyraAppearance.motion();
  if (motion === 'off' || swipeSaveGuard || swiping || !supportsViewTransition() || vtRunning) { update(); return; }
  vtRunning = true;
  document.documentElement.classList.toggle('vt-back', dir < 0);
  let vt;
  try { vt = document.startViewTransition(() => { update(); }); }
  catch (e) { document.documentElement.classList.remove('vt-back'); vtRunning = false; update(); return; }
  const unlock = () => { document.documentElement.classList.remove('vt-back'); vtRunning = false; };
  vt.finished?.then(unlock, unlock);
  vt.ready?.catch(unlock);
}
const privateMode = () => contentSource === 'huangguo';
/* 当前私密源 id：切源后整个页面会 reload，所以启动时读一次就固定了 */
const currentSiteId = () => (state.privateSite && state.privateSite.id) || '';
/*
 * 片单只看当前源：观看历史/收藏/下载都带了 site（写入时记的私密源 id）。
 *
 * 没带 site 的是「记源」之前留下的老记录，谁都认不出来源 —— 以前为了不丢历史
 * 让它们在每个源里都显示，结果就是黄果的「继续观看」写着帝果的剧。
 * 现在一律只认精确匹配：宁可老记录不显示，也不能串源。
 */
/* 封面域名 → 源：和 Java 侧 LedgerSplit 用同一张表。
   数据层已经按源分表，这里再兜一次：万一还有漏网的记录，
   界面上也不会把别人家源的封面画出来。 */
const COVER_SITES = [
  ['dsd901.lol', 'dsd'], ['dsd.com.se', 'dsd'], ['huangju.net', 'huangju'],
  ['huangguoai.io', 'huangguoai'], ['huangguodrama.io', 'huangguoai'],
  ['jinguoduanju.app', 'jinguoduanju'], ['jgdj.app', 'jinguoduanju'],
  ['zdmhyg.cn', 'cloudfront'], ['lkkwip.cn', 'cloudfront'],
  ['dr6skssi3nxbk.cloudfront.net', 'cloudfront'], ['d2pypzndaqisk.cloudfront.net', 'cloudfront']
];
function coverSiteOf(cover) {
  const value = String(cover || '').toLowerCase();
  if (!value) return '';
  for (const row of COVER_SITES) if (value.includes(row[0])) return row[1];
  return '';
}
function inCurrentSite(entry) {
  /* 公开模式只认没记私密 site 的记录：后端 library 是账号级全量返回，
     以前公开一律 true，私密源的观看记录/收藏就串到公开我的页（反之靠 site 精确匹配已挡）。 */
  if (!privateMode()) return !(entry && entry.site);
  const site = entry && entry.site;
  if (!site || site !== currentSiteId()) return false;
  const owner = coverSiteOf(entry.cover);
  return !owner || owner === site;
}
/* 远端任务（NAS / 电脑 / 电视）：后端建任务时根本没记 site，一律不显示等于把整页清空。
   记了 site 的仍按当前源过滤；没记的只能照常显示（这些任务本来就不分源）。 */
function inCurrentSiteRemote(entry) {
  if (!privateMode()) return !(entry && entry.site);
  const site = entry && entry.site;
  return !site || site === currentSiteId();
}
window.NativeCallbacks = {
  resolve(id, value) { callbacks.get(id)?.resolve(value); callbacks.delete(id); },
  reject(id, message) { callbacks.get(id)?.reject(new Error(message)); callbacks.delete(id); }
};
function api(action, args = {}) {
  const request = () => new Promise((resolve, reject) => {
    const id = bridgeInstance + ':' + (++requestNumber);
    callbacks.set(id, { resolve, reject });
    try { AndroidHost.request(id, action, JSON.stringify({ ...args, source: contentSource })); }
    catch (error) { callbacks.delete(id); reject(error); }
  });
  return contentReady ? contentReady.then(request) : request();
}

const scroll = document.getElementById('scroll');
const content = document.getElementById('content');
const avatarButton = document.getElementById('account-avatar');
const avatarImage = document.getElementById('account-avatar-image');
const authOverlay = document.getElementById('auth-overlay');
const compact = document.getElementById('compact-category');
const toastHost = document.getElementById('toast-host');
const updateOverlay = document.getElementById('update-overlay');
const updateDownloadButton = document.getElementById('update-download');
const updateLaterButton = document.getElementById('update-later');
const searchInput = document.getElementById('search-input');
const headerSettings = document.getElementById('header-settings');
const confirmOverlay = document.getElementById('confirm-overlay');
const mergeOverlay = document.getElementById('merge-overlay');
const unlockOverlay = document.getElementById('unlock-overlay');
const downloadOverlay = document.getElementById('download-overlay');
/* 演员详情弹窗：点头像看简介+作品，点遮罩或按返回键收起（右上角小叉已去掉） */
const castOverlay = document.getElementById('cast-overlay');
if (castOverlay) {
  const castClose = () => { castOverlay.hidden = true; };
  castOverlay.addEventListener('click', (e) => { if (e.target === castOverlay) castClose(); });
}
/* 演员弹窗和设置/账号等弹窗走同一套返回钩子：Open 让预测返回在 Start 阶段就
   放弃详情卡拖拽态，Back 让 hgBack 关弹窗。别在 commit/hgBack 里硬编码弹窗判断——
   那样会漏掉 Start，详情卡进入拖拽中间帧，关弹窗后页面就错位。 */
window.__veyraCastOpen = () => !!(castOverlay && !castOverlay.hidden);
window.__veyraCastBack = () => { if (castOverlay && !castOverlay.hidden) { castOverlay.hidden = true; return true; } return false; };
const categoryIds = { adult: ['ai-duanju', 'ai-manju'], ai: ['ai-huanlian', 'ai-mogai'] };
/* 分类 id → 显示名。榜单（hot-*）是红果站点自己的热播榜，卡片带名次角标。 */
const CATEGORY_NAMES = {
  short: '短剧', comic: '漫剧',
  'hot-drama': '热播榜', 'hot-real-drama': '真人榜', 'hot-comic-drama': '漫剧榜', 'hot-ai-drama': 'AI榜',
  'ai-duanju': '成人短剧', 'ai-manju': '成人漫剧', 'ai-huanlian': 'AI换脸', 'ai-mogai': 'AI魔改'
};
function isRankId(id) { return /^hot-(drama|real-drama|comic-drama|ai-drama)$/.test(String(id || '')); }
function tabNames(tab) { return (categoryIds[tab] || []).map(id => CATEGORY_NAMES[id] || id); }
const popularTags = [
  ['dushi', '都市'], ['xiaoyuan', '校园'], ['gufeng', '古风'], ['haomen', '豪门'],
  ['chuanyue', '穿越'], ['chongsheng', '重生'], ['qihuan', '奇幻'], ['zhichang', '职场']
];
const publicPopularTags = [
  ['short:romance', '爱情'], ['short:period', '年代'], ['short:comeback', '逆袭'], ['short:suspense', '悬疑'],
  ['comic:creative', '脑洞'], ['comic:fantasy', '玄幻'], ['comic:apocalypse', '末世'], ['comic:adventure', '冒险']
];
const tagGroups = [
  ['popular', '热门类型'], ['story', '故事题材'], ['setting', '场景与身份'],
  ['relationship', '人物与关系'], ['style', '外形风格'], ['plot', '情节元素'], ['other', '更多标签']
];
const state = {
  route: 'home', tab: 'home', sub: { adult: 0, ai: 0 }, home: null, binge: false,
  category: null, categoryItems: [], detail: null, detailLoading: false, sourceItem: null,
  search: null, searchPending: false, searchError: '', query: '', filter: 'all', banner: 0, categoryBanner: 0,
  listing: null, tags: null, tagsReturn: null, listingReturn: null, settingsReturn: null,
  libraryTab: 'history', libraryQuery: '', accountReturn: null, account: { loggedIn: false },
  sourceGroup: '', sourceQueue: [], previous: null, compactHeld: false,
  detailProgress: null,
  /* 账号级预约：source|id -> true，详情页「立即预约」按钮状态 */
  reserved: {},
  /* 我的预约列表缓存（null=还没拉过）；进分段时先画缓存再刷新 */
  reservationItems: null,
  /* 详情→详情（制作方作品、相关作品）的返回栈：返回先退栈回到上一部剧 */
  detailStack: [], detailProducer: null, epGroup: 0, epPickerOpen: false,
  /* 当前私密源自己的分类（源站给的，与 WebUI 的二级 tab 同一份） */
  privateCats: []
};
/* 当前私密源：清单只有剧果 / 禁果短剧 / 黄果旧版 / 黄果 AI / 帝果 五个，与后端一致。
   必须在 contentReady 赋值「之前」发请求 —— contentReady 还没就绪时 api 才直接下发，
   否则回调里再调 api 会等 contentReady 自己，直接死锁。 */
const FIRST_SITE = { id: 'huangju', name: '剧果' };
const privateSiteReady = api('private-site').catch(() => FIRST_SITE);
contentReady = Promise.all([api('content-status'), privateSiteReady]).then(([status, site]) => {
  contentSource = status.source || 'hongguo';
  state.privateUnlocked = Boolean(status.unlocked);
  state.privateSite = site && site.id ? site : FIRST_SITE;
  // 启动即拉取黄果网络通道（避免重启后 state.proxyMode 未初始化导致下载误判手机直连）
  try { api('get-proxy-mode').then(v => { state.proxyMode = Number(v) || 3; }).catch(() => {}); } catch (ignore) {}
  document.title = 'Veyra';
  document.documentElement.dataset.mode = privateMode() ? 'private' : 'public';
  if (privateMode()) {
    /* 私密源都是接口型，分类由源站给（剧果「成人/都市」、禁果「最新/最热」…）：
       先用「全部 / 最新」占位，启动后 loadPrivateCats() 拉到真实分类再重绘 ——
       和 WebUI 私密模式那两组二级 tab 用的是同一个 /categories 接口。 */
    categoryIds.adult = ['', 'new'];
    categoryIds.ai = ['', 'new'];
    CATEGORY_NAMES[''] = '全部';
    CATEGORY_NAMES['new'] = '最新';
    const adultLabel = document.querySelector('[data-nav="adult"] > span:last-child');
    const aiLabel = document.querySelector('[data-nav="ai"] > span:last-child');
    if (adultLabel) adultLabel.textContent = '全部';
    if (aiLabel) aiLabel.textContent = '最新';
  }
  if (!privateMode()) {
    /* 公开源：只留站点的四个热播榜。
       「短剧」和「真人榜」、「漫剧」和「漫剧榜」在同一时刻是同一批内容（榜单就是
       按形态切的首页推荐），两个入口并排只会让人以为重复加载，所以直接去掉
       短剧 / 漫剧这两个 tab，只留榜单。 */
    categoryIds.adult = ['hot-drama', 'hot-real-drama'];
    categoryIds.ai = ['hot-comic-drama', 'hot-ai-drama'];
    document.querySelector('[data-nav="adult"] > span:last-child').textContent = '剧场';
    document.querySelector('[data-nav="ai"] > span:last-child').textContent = '漫剧';
    searchInput.placeholder = '搜索剧名';
    searchInput.setAttribute('aria-label', '搜索剧名');
  }
  return status;
});

/* 私密源分类：源站自己那套（与 WebUI 同源）。拿到后重绘当前页面一次。 */
contentReady.then(async () => {
  if (!privateMode()) return;
  const before = state.privateCats.length;
  await loadPrivateCats().catch(() => {});
  if (state.privateCats.length === before) return;
  if (state.route === 'home' && state.home) renderHome();
  else if (state.route === 'category') {
    const list = categoryIds[state.tab] || [];
    goCategory(state.tab, Math.min(state.sub[state.tab], Math.max(0, list.length - 1)));
  }
});

async function loadPrivateCats(force) {
  if (!privateMode()) return [];
  if (state.privateCats.length && !force) return state.privateCats;
  const siteAtStart = currentSiteId();
  try {
    const data = await api('tags');
    if (siteAtStart !== currentSiteId()) return state.privateCats; // 切源后旧源分类作废
    const cats = asArray(data && data.items)
      // 和 WebUI 一致：'全部' / '最新' / '热门榜' 是通用入口，不算源站分类
      .filter(item => item && item.slug && ['', 'new', 'hot'].indexOf(String(item.slug)) < 0)
      .slice(0, 4)
      .map(item => ({ slug: String(item.slug), name: String(item.name || item.slug) }));
    if (!cats.length) return state.privateCats;
    state.privateCats = cats;
    applyPrivateCats();
  } catch (ignore) { /* 源站分类拿不到就沿用「全部 / 最新」 */ }
  return state.privateCats;
}

/* 分类落到两套二级 tab 上：与 WebUI 的「剧场 / AI 专区」同一分发（前两个 / 后两个） */
function applyPrivateCats() {
  const cats = asArray(state.privateCats);
  if (!cats.length) return;
  const first = cats.slice(0, 2).map(c => c.slug);
  const second = cats.slice(2, 4).map(c => c.slug);
  categoryIds.adult = first;
  categoryIds.ai = second.length ? second : first;
  cats.forEach(c => { CATEGORY_NAMES[c.slug] = c.name; });
  const adultLabel = document.querySelector('[data-nav="adult"] > span:last-child');
  const aiLabel = document.querySelector('[data-nav="ai"] > span:last-child');
  if (adultLabel) adultLabel.textContent = cats[0].name;
  if (aiLabel) aiLabel.textContent = (cats[1] || cats[0]).name;
}

/* ---------------- 私密首页快照 ----------------
 * 私密源的首页要先问后端、后端再问源站，慢的时候七八秒；每次切源都白屏等一次
 * 完全不能接受。这里按源各存一份「两个分类 + 各自第一页」的快照：
 *   进页面 → 立刻用快照画出来 → 后台拉新的 → 有变化才替换，没变化就保持原样。
 * 只有本地 localStorage，不跨设备、不影响公开模式。
 */
const PRIVATE_HOME_PREFIX = 'veyra-private-home:';
function privateHomeKey() { return PRIVATE_HOME_PREFIX + (currentSiteId() || 'default'); }
function trimHomeItems(list) {
  return asArray(list).slice(0, 24).map(item => ({
    id: String(item.id || ''), title: item.title || '', cover: item.cover || '',
    episodeLabel: item.episodeLabel || '', score: item.score || '',
    description: item.description || '', category: item.category || ''
  })).filter(item => item.id);
}
function readPrivateHomeCache() {
  try {
    const data = JSON.parse(localStorage.getItem(privateHomeKey()) || 'null');
    if (!data || !asArray(data.groups).length) return null;
    const groups = data.groups
      .filter(group => group && group.slug && asArray(group.items).length)
      .map(group => ({ slug: String(group.slug), name: String(group.name || group.slug), items: asArray(group.items) }));
    return groups.length ? { groups } : null;
  } catch (ignore) { return null; }
}
function writePrivateHomeCache() {
  const groups = asArray(state.home && state.home.cats);
  if (!groups.length) return;
  try {
    localStorage.setItem(privateHomeKey(), JSON.stringify({
      at: Date.now(),
      groups: groups.map(group => ({ slug: group.slug, name: group.name, items: trimHomeItems(group.items) }))
    }));
  } catch (ignore) { /* 配额满就不缓存，不影响这次浏览 */ }
}
function privateHomeFrom(groups) {
  const cats = asArray(groups).filter(group => group && asArray(group.items).length);
  const first = cats[0] || { items: [] };
  const second = cats[1] || { items: [] };
  return {
    cats,
    featured: asArray(first.items).slice(0, 5).map(item => ({ ...item, description: item.description || item.title })),
    items: cats.reduce((all, group) => all.concat(asArray(group.items)), []),
    homepageRecommend: asArray(first.items),
    homepageNewest: asArray(second.items),
    recommend: { items: asArray(first.items), nextPage: null },
    newest: { items: asArray(second.items), nextPage: null }
  };
}
/* 老缓存/预取里可能只有 homepageRecommend / homepageNewest，没带 cats：按当前分类名补成两组 */
function privateHomeGroups(data) {
  const cats = asArray(data && data.cats);
  if (cats.length) return cats;
  const names = asArray(state.privateCats);
  const groups = [];
  const recommend = asArray(data && (data.homepageRecommend || (data.recommend && data.recommend.items)));
  const newest = asArray(data && (data.homepageNewest || (data.newest && data.newest.items)));
  if (recommend.length) groups.push({ slug: (names[0] || {}).slug || '', name: (names[0] || {}).name || '推荐', items: recommend });
  if (newest.length) groups.push({ slug: (names[1] || names[0] || {}).slug || '', name: (names[1] || names[0] || {}).name || '最新', items: newest });
  return groups;
}

let routeToken = 0;
let toastTimer;
let observer;
let listingObserver;
let categoryObserver;
const screenSnapshots = {};
/* 返回首页时，滚动位置要等预测性返回的预览层撤掉才能落地（见 restoreHomeFromBack） */
let pendingHomeScroll = null;
let predictivePreview;
let predictiveTimer;
let predictiveSourceNode;
let predictiveFrame;
let pendingPredictiveProgress = 0;
let detailCard;
/* 制作方作品弹窗：托管在这里，返回键与点遮罩都要能关掉它 */
let producerOverlay = null;
const coverRequests = new Map();
let bannerChanging = false;
let bannerTimer;
let lastDockTap = { tab: '', at: 0, navigated: false };
let updateChecking = false;
let updateDownloading = false;
let updateAvailable = null;
// 当前弹窗对应的版本号：用户点「取消」后记下来，同一个版本不再每次冷启动都弹
let updatePendingVersion = '';
let appVersion = '';

const esc = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
// 详情简介首行缩进：中文段落开头要有两个全角空格。已有两个全角/半角空格则不重复添加。
// 必须在 esc 之后调用——全角空格 U+3000 不受 esc 影响，且 HTML 不会折叠它（半角空格会被折叠）。
const indentDescription = text => {
  const s = String(text ?? '');
  if (!s) return s;
  // 开头已是两个全角空格（　　）或两个半角空格（  ），原样返回
  if (/^[\u3000 ]{2}/.test(s)) return s;
  return '\u3000\u3000' + s.replace(/^[\u3000 ]+/, '');
};
const asArray = value => Array.isArray(value) ? value : [];
const icon = name => {
  const paths = {
    play: '<path d="m8 5 11 7-11 7z"/>',
    arrow: '<path d="m9 5 7 7-7 7"/>',
    back: '<path d="m15 5-7 7 7 7"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    restart: '<path d="M3.5 12a8.5 8.5 0 1 0 2.7-6.2"/><path d="M3.5 4.5V10h5.5"/>'
  };
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name]}</svg>`;
};

function toast(message, info = false) {
  clearTimeout(toastTimer);
  toastHost.innerHTML = `<div class="toast ${info ? 'info' : ''}"><i></i><span>${esc(message)}</span></div>`;
  toastHost.classList.add('visible');
  toastTimer = setTimeout(() => toastHost.classList.remove('visible'), 3000);
}

/**
 * 系统 Toast：APK 内嵌页面走原生（屏幕底部的小黑条），浏览器 / 网页版回退到页面浮层。
 * 页面自带的 #toast-host 固定在顶部 75px，位置离手远、又容易被顶栏压住；
 * 「已开始下载 N 集」这种交给后台的确认提示，用系统 toast 更符合手机习惯。
 */
function nativeToast(message, info = false) {
  try {
    if (window.AndroidHost && typeof window.AndroidHost.toast === 'function') {
      window.AndroidHost.toast(String(message == null ? '' : message));
      return;
    }
  } catch (ignore) { /* 桥不可用就走页面提示 */ }
  toast(message, info);
}

let finishConfirmation;
function closeConfirmation(accepted) {
  if (confirmOverlay.hidden) return;
  confirmOverlay.hidden = true;
  updateBackEnabled();
  finishConfirmation?.(accepted);
  finishConfirmation = null;
}
function askConfirmation(title, message, action = '清空') {
  document.getElementById('confirm-title').textContent = title;
  document.getElementById('confirm-message').textContent = message;
  document.getElementById('confirm-accept').textContent = action;
  confirmOverlay.hidden = false;
  updateBackEnabled();
  document.getElementById('confirm-cancel').focus();
  return new Promise(resolve => { finishConfirmation = resolve; });
}
/**
 * 合并前的选择：这次合并后分集留不留。
 * 返回 { keepEpisodes: boolean }，取消返回 null。
 */
function askMergeChoice(title, message) {
  const keepBox = document.getElementById('merge-keep');
  document.getElementById('merge-title').textContent = title;
  document.getElementById('merge-message').textContent = message;
  keepBox.checked = false;   // 默认删分集：省空间，符合「合并完只留成品」的直觉
  mergeOverlay.hidden = false;
  updateBackEnabled();
  return new Promise(resolve => {
    let settled = false;
    const cancelBtn = document.getElementById('merge-cancel');
    const acceptBtn = document.getElementById('merge-accept');
    const finish = value => {
      if (settled) return;
      settled = true;
      mergeOverlay.hidden = true;
      cancelBtn.removeEventListener('click', onCancel);
      acceptBtn.removeEventListener('click', onAccept);
      mergeOverlay.removeEventListener('click', onMask);
      updateBackEnabled();
      resolve(value);
    };
    const onCancel = () => finish(null);
    const onAccept = () => finish({ keepEpisodes: keepBox.checked });
    const onMask = event => { if (event.target === mergeOverlay) finish(null); };
    cancelBtn.addEventListener('click', onCancel);
    acceptBtn.addEventListener('click', onAccept);
    mergeOverlay.addEventListener('click', onMask);
  });
}
/* 年龄确认门：绑定必须靠前且自带容错。原绑定在文件尾部（7300+ 行），且
   `await api(...); reload` 无 catch 无超时——原生抛错（如进程重建后
   unlockedMemory 丢失）或桥回调丢失时弹窗静默卡死、点确认关不掉。 */
(function bindAgeGate() {
  const gate = document.getElementById('age-gate');
  const confirmBtn = document.getElementById('age-confirm');
  const exitBtn = document.getElementById('age-exit');
  if (!gate || !confirmBtn || !exitBtn) return;
  exitBtn.textContent = '返回红果';
  let busy = false;
  confirmBtn.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    confirmBtn.disabled = true;
    try {
      const confirmed = await Promise.race([
        api('confirm-private-age'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('确认超时，请重试')), 8000)),
      ]);
      if (confirmed && confirmed.source && confirmed.source !== 'huangguo') throw new Error('私密模式切换失败，请重试');
      gate.hidden = true;
      location.reload();
    } catch (error) {
      busy = false;
      confirmBtn.disabled = false;
      toast((error && error.message) || '确认失败，请重试', true);
    }
  });
  exitBtn.addEventListener('click', () => {
    gate.hidden = true;
    api('leave-private').catch(() => {});
  });
})();
document.getElementById('confirm-cancel').addEventListener('click', () => closeConfirmation(false));
document.getElementById('confirm-accept').addEventListener('click', () => closeConfirmation(true));
confirmOverlay.addEventListener('click', event => { if (event.target === confirmOverlay) closeConfirmation(false); });

function setAccount(profile) {
  const next = profile || { loggedIn: false };
  if (JSON.stringify(state.account) === JSON.stringify(next)) return;
  const savedScroll = scroll.scrollTop;
  const userChanged = state.account.userId !== next.userId;
  state.account = next;
  if (userChanged) { state.library = null; if (state.route === 'home') { updateContinueWatching(); refreshHomeHistory(); } }
  avatarImage.hidden = !profile?.avatar;
  avatarButton.querySelector('.account-avatar-default').hidden = Boolean(profile?.avatar);
  if (profile?.avatar) avatarImage.src = profile.avatar;
  else avatarImage.removeAttribute('src');
  avatarButton.classList.toggle('is-signed-in', Boolean(profile?.loggedIn));
  avatarButton.setAttribute('aria-label', profile?.loggedIn ? `打开${profile.username}的账号与设置` : '登录账号');
  const roleBadge = document.getElementById('account-role-badge');
  if (roleBadge) {
    const role = profile?.role === 'admin' ? 'admin' : profile?.role === 'vip' ? 'vip' : 'user';
    roleBadge.textContent = role === 'admin' ? '管理员' : role === 'vip' ? '特权组' : '普通用户';
    roleBadge.classList.toggle('is-admin', role === 'admin');
    roleBadge.classList.toggle('is-vip', role === 'vip');
    roleBadge.hidden = !profile?.loggedIn;
  }
  if (state.route === 'library') renderLibrary();
  if (state.route === 'settings') renderSettings();
  if (state.route === 'account-management' && !content.querySelector('#password-form')?.contains(document.activeElement)) renderAccountManagement();
  scroll.scrollTop = savedScroll;
}
/* 启动强校验：满七天打开先真打后端验证登录态，连不上/失效原生已清登录态，
   这里踢回登录页并提示；校验通过前不 startHome，不闪首页再踢。
   老包热更新到新前端时没有 verify-session action（未知请求），回退旧 account 行为不崩。 */
let homeStarted = false;
function startHomeOnce() { if (!homeStarted) { homeStarted = true; startHome(); } }
const sessionReady = api('verify-session').catch(error => {
  if (String(error?.message || '').includes('未知请求')) return api('account');
  return { loggedIn: false, kicked: true, reason: '无法连接后端，已退出登录' };
});
sessionReady.then(profile => {
  setAccount(profile);
  if (!profile?.loggedIn) {
    showAuth(); // 强制登录：未登录/被强校验踢出必须先登录/注册才能使用
    if (profile?.kicked) toast(profile.reason || '无法连接后端，已退出登录', true);
  } else { loadReservations(); checkReservations(); }
}).catch(() => showAuth());
api('server-base').then(serverBase => {
  const input = document.getElementById('auth-server');
  if (input && !input.value) input.value = String(serverBase || '').replace(/\/+$/, '');
}).catch(() => {});
window.hgWindowInsets = height => {
  document.getElementById('app').style.setProperty('--status-bar-height', `${Math.max(0, Number(height) || 0)}px`);
};
// 手势导航条/三键导航栏占的高度：WebView 已经铺到屏幕最底，底栏自己让开这么多。
// 旧版 APK 没有这个回调，--safe-bottom 保持 0（旧版仍由 Window 留白）。
window.hgSafeInsets = bottom => {
  const app = document.getElementById('app');
  if (!app) return;
  app.style.setProperty('--safe-bottom', `${Math.max(0, Number(bottom) || 0)}px`);
};
api('window-insets').then(window.hgWindowInsets).catch(() => {});
api('window-safe-insets').then(value => {
  const values = Array.isArray(value) ? value : [value];
  window.hgSafeInsets(values[0], values[1]);
}).catch(() => {});
api('screen-corners').then(corners => {
  const app = document.getElementById('app');
  for (const name of ['topLeft', 'topRight', 'bottomRight', 'bottomLeft']) {
    const radius = Number(corners?.[name]);
    if (radius > 0) app.style.setProperty(`--screen-corner-${name}`, `${radius}px`);
  }
}).catch(() => {});

let authMode = 'login';
let authPending = false;
function setAuthPending(pending, mode = authMode) {
  const submit = document.getElementById('auth-submit');
  submit.disabled = pending;
  submit.classList.toggle('is-loading', pending);
  submit.setAttribute('aria-busy', String(pending));
  submit.textContent = pending ? (mode === 'login' ? '正在登录…' : '正在注册…') : (mode === 'login' ? '登录' : '注册并登录');
  ['act-login','act-register-top','auth-back','auth-to-register'].forEach(id => {
    const b = document.getElementById(id); if (b) b.disabled = pending;
  });
}
function tvDevice() {
  return window.VEYRA_DEVICE === 'tv' || document.documentElement.dataset.device === 'tv';
}

/** 电视登录页：只有二维码。遥控器敲账号密码不现实，注册也只在手机上做。 */
function showTvLoginPanel() {
  const panel = authOverlay.querySelector('.auth-panel');
  const footnote = panel?.querySelector('.auth-footnote');
  const landing = document.getElementById('auth-landing');
  const formWrap = document.getElementById('auth-form-wrap');
  const acts = document.querySelector('.auth-landing-acts');
  if (landing) landing.hidden = false;
  if (formWrap) formWrap.hidden = true;
  if (acts) acts.hidden = true;        // 电视端只有二维码，不显示登录/注册按钮
  if (footnote) footnote.hidden = true;
  document.getElementById('auth-title').textContent = '登录电视';
  const subtitle = document.getElementById('auth-subtitle');
  if (subtitle) { subtitle.textContent = '用手机上的 Veyra 扫一下，账号直接同步过来'; subtitle.hidden = false; }
  document.getElementById('tv-login').hidden = false;
  requestTvLoginQr();
}

/** 拉一次电视端登录码并画成二维码；relay 没起来时给重试入口。 */
function requestTvLoginQr() {
  const code = document.getElementById('tv-login-code');
  const note = document.getElementById('tv-login-note');
  const start = document.getElementById('tv-login-start');
  let info = null;
  try { info = JSON.parse(window.AndroidHost?.tvLoginInfo?.() || 'null'); } catch (error) { }
  if (!info || !info.ready) {
    showQrUnavailable();
    return;
  }
  if (!window.qrcode) {
    if (note) { note.textContent = '二维码组件没加载，请更新应用'; note.hidden = false; }
    return;
  }
  try {
    const qr = window.qrcode(0, 'M');
    qr.addData(info.url);
    qr.make();
    code.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
    code.hidden = false;
    if (start) start.hidden = true;
    if (note) {
      // 这台设备可以是被电视扫、被另一台手机/平板扫，也可以被电脑扫 —— 文案别再写死「电视」
      note.textContent = '用另一台已登录的 Veyra 扫这个码：电视 / 电脑 / 平板 / 手机都行（' + info.host + ':' + info.port + '）';
      note.hidden = false;
    }
  } catch (error) {
    if (note) { note.textContent = '二维码生成失败，请重试'; note.hidden = false; }
  }
}

/** 二维码还没准备好（局域网服务刚起来 / 没连 Wi-Fi）时的提示。 */
function showQrUnavailable() {
  const code = document.getElementById('tv-login-code');
  const note = document.getElementById('tv-login-note');
  const start = document.getElementById('tv-login-start');
  if (code) { code.hidden = true; code.innerHTML = ''; }
  if (start) { start.hidden = false; start.textContent = '重试'; }
  if (note) { note.textContent = '局域网没起来，确认这台设备和扫码的设备连在同一个 Wi-Fi 后再试'; note.hidden = false; }
}

/**
 * 手机 / 平板登录页的扫码登录：
 * 让原生起一个局域网服务（和电视端同一套协议），把二维码画出来。
 * 服务是异步 bind 的，端口可能还没好，所以这里轮询几次再显示。
 */
function startLoginHostAndRender() {
  let info = null;
  try { info = JSON.parse(window.AndroidHost?.startLoginHost?.() || 'null'); } catch (error) { }
  if (info && info.ready) { requestTvLoginQr(); return; }
  let tries = 0;
  const tick = () => {
    let next = null;
    try { next = JSON.parse(window.AndroidHost?.tvLoginInfo?.() || 'null'); } catch (error) { }
    if (next && next.ready) { requestTvLoginQr(); return; }
    if (++tries < 12) { setTimeout(tick, 400); return; }
    showQrUnavailable();
  };
  setTimeout(tick, 300);
}

// 手机扫码授权完成后，电视这边收尾
window.hgTvLogin = (ok) => {
  if (!ok) { toast('登录没成功，重新扫一次', true); requestTvLoginQr(); return; }
  api('account').then(profile => {
    setAccount(profile);
    if (profile?.loggedIn) { hideAuth(); toast('已登录'); loadReservations(); checkReservations(); startHomeOnce(); }
  }).catch(() => { });
};

// 登录页海报墙：用 7 张真实短剧封面循环拼满 6×5 网格，只填一次。
// 图片和扇形海报同源（都在 mobile/assets），零网络请求、离线可见。
function paintAuthPosterWall() {
  const wall = document.getElementById('auth-bg-wall');
  if (!wall || wall.childElementCount) return;
  let html = '';
  for (let i = 0; i < 30; i++) html += '<img src="login-poster-' + (i % 7) + '.jpg" alt="">';
  wall.innerHTML = html;
}

// 默认进二维码落地页：二维码 + 登录/注册两个实心按钮。
// mode: 'scan'(二维码页) | 'login'(账号密码表单) | 'register'(注册表单)
function showAuth(mode = 'scan') {
  if (authPending) mode = authMode;
  authMode = mode;
  authOverlay.dataset.mode = mode;
  authOverlay.hidden = false;
  paintAuthPosterWall();
  updateBackEnabled();
  if (tvDevice()) { showTvLoginPanel(); return; }
  const scan = mode === 'scan';
  const landing = document.getElementById('auth-landing');
  const formWrap = document.getElementById('auth-form-wrap');
  const panel = authOverlay.querySelector('.auth-panel');
  const footnote = panel?.querySelector('.auth-footnote');
  if (landing) landing.hidden = !scan;
  if (formWrap) formWrap.hidden = scan;
  if (footnote) footnote.hidden = scan;
  // 标题/副标题跟着页面走；二维码页不要那串「扫码后可续播」说明。
  const meta = {
    scan:     ['登录 Veyra', ''],
    login:    ['登录 Veyra', '输入服务器地址、账号与密码登录'],
    register: ['注册 Veyra', '创建账号后即可在手机、电视与电脑登录']
  }[mode] || ['登录 Veyra', ''];
  document.getElementById('auth-title').textContent = meta[0];
  const subtitle = document.getElementById('auth-subtitle');
  if (subtitle) { subtitle.textContent = meta[1]; subtitle.hidden = !meta[1]; }
  setAuthPending(authPending, mode);
  document.getElementById('auth-password').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  const codeField = document.getElementById('auth-code');
  const codeLabel = document.getElementById('auth-code-label');
  if (codeField) { codeField.hidden = mode !== 'register'; codeField.required = mode === 'register'; codeField.value = ''; }
  if (codeLabel) codeLabel.hidden = mode !== 'register';
  const toReg = document.getElementById('auth-to-register');
  if (toReg) toReg.hidden = mode !== 'login';
  document.getElementById('auth-error').hidden = true;
  if (scan) startLoginHostAndRender();
}
function hideAuth() {
  authOverlay.hidden = true;
  updateBackEnabled();
  const form = document.getElementById('auth-form');
  if (form) { form.reset(); form.hidden = false; }
  const panel = authOverlay.querySelector('.auth-panel');
  const footnote = panel?.querySelector('.auth-footnote');
  if (footnote) footnote.hidden = false;
  const landing = document.getElementById('auth-landing');
  if (landing) landing.hidden = false;
  const formWrap = document.getElementById('auth-form-wrap');
  if (formWrap) formWrap.hidden = true;
}
avatarButton.addEventListener('click', () => {
  /* 底栏三页（首页 / 剧场 / 我的，含私密模式）头像是同一个设置入口：
     头像显示在搜索框左侧，点它进设置。账号管理、登录都在设置页里。 */
  goSettings();
});
headerSettings.addEventListener('click', goSettings);
document.getElementById('act-login')?.addEventListener('click', () => showAuth('login'));
document.getElementById('act-register-top')?.addEventListener('click', () => showAuth('register'));
document.getElementById('auth-to-register')?.addEventListener('click', () => showAuth('register'));
document.getElementById('auth-back')?.addEventListener('click', () => showAuth('scan'));
document.getElementById('tv-login-start')?.addEventListener('click', () => {
  if (tvDevice()) requestTvLoginQr();
  else startLoginHostAndRender();
});

/** 手机端：打开扫码页去扫另一台设备的登录码，结果异步回到这里。 */
function startQrScan() {
  if (!window.AndroidHost?.startQrScan) { toast('当前版本不支持扫码，请更新应用', true); return; }
  try { window.AndroidHost.startQrScan(); }
  catch (error) { toast(error.message || '打不开扫码页', true); }
}
window.hgQrScan = (ok, message) => {
  toast(message || (ok ? '已登录' : '扫码失败'), !ok);
};
document.getElementById('auth-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (authPending) return;
  const mode = authMode;
  const username = document.getElementById('auth-username').value.trim();
  const password = document.getElementById('auth-password').value;
  const server = document.getElementById('auth-server').value.trim();
  const error = document.getElementById('auth-error');
  authPending = true;
  setAuthPending(true, mode);
  error.hidden = true;
  try {
    if (mode === 'register') {
      const code = document.getElementById('auth-code')?.value.trim() || '';
      if (!/^\d{6}$/.test(code)) throw new Error('注册需要管理员提供的 6 位动态码');
      await api('verify-otp-public', { code, server }); // 先验证动态码，通过才允许注册
    }
    const profile = await api(mode, { username, password, server, code: mode === 'register' ? (document.getElementById('auth-code')?.value.trim() || '') : undefined });
    hideAuth();
    setAccount(profile);
    startHomeOnce();
    if (state.route === 'library') goLibrary(state.libraryTab);
    toast(mode === 'login' ? '登录成功，片单正在同步' : '注册成功，片单正在同步');
  } catch (failure) {
    if (authOverlay.hidden) toast(failure.message || '请稍后重试', true);
    else { error.textContent = failure.message || '请稍后重试'; error.hidden = false; }
  } finally { authPending = false; setAuthPending(false, mode); }
});
window.hgAccountRefreshed = profile => {
  if (profile?.userId && state.account.userId === profile.userId) setAccount(profile);
};
window.hgAvatarUpdated = profile => { setAccount(profile); toast('头像已更新'); };
window.hgAvatarError = message => toast(message || '头像保存失败', true);
window.hgCloudSynced = () => {
  if (state.route === 'home') refreshHomeHistory();
  else if (state.route === 'library') {
    const token = routeToken;
    api('library').then(data => { if (token !== routeToken) return; state.library = data; renderLibrary(); }).catch(() => {});
  }
};

const UPDATE_DISMISS_KEY = 'veyra.update.dismissed';
function dismissedUpdateVersion() {
  try { return localStorage.getItem(UPDATE_DISMISS_KEY) || ''; } catch (error) { return ''; }
}
function rememberDismissedUpdate(version) {
  try {
    if (version) localStorage.setItem(UPDATE_DISMISS_KEY, String(version));
    else localStorage.removeItem(UPDATE_DISMISS_KEY);
  } catch (error) { /* 隐私模式写不了就每次都弹，不致命 */ }
}

function setAvailableUpdate(result) {
  updateAvailable = result?.status === 'available' ? result : null;
  updatePendingVersion = updateAvailable ? String(updateAvailable.version || '') : '';
  headerSettings.classList.toggle('has-update', Boolean(updateAvailable));
  const versionButton = content.querySelector('.app-version');
  if (versionButton) {
    versionButton.classList.toggle('has-update', Boolean(updateAvailable));
    versionButton.setAttribute('aria-label', updateAvailable ? `当前版本 ${appVersion}，发现新版 ${updateAvailable.version}，查看更新` : `当前版本 ${appVersion}，检查更新`);
  }
}

function showUpdate(result) {
  document.getElementById('update-version').textContent = `当前 ${result.currentVersion} · 新版 ${result.version}`;
  const notes = document.getElementById('update-notes');
  notes.textContent = String(result.notes || '').trim().slice(0, 1200);
  notes.hidden = !notes.textContent;
  document.getElementById('update-progress').hidden = true;
  updateDownloadButton.textContent = '立即下载';
  updateDownloadButton.disabled = false;
  // 弹窗重新显示时把左按钮复位成静态文案，别残留上一轮的“后台下载”。
  updateLaterButton.textContent = '取消';
  updateLaterButton.disabled = false;
  // 【修复 Bug1】z-index 已提到所有弹层之上；再把节点挪到 #app 末尾，
  // 保证同一层叠上下文里 DOM 顺序也最高，不会被页面内容或其它 overlay 挡住。
  const appRoot = document.getElementById('app');
  if (appRoot) appRoot.appendChild(updateOverlay);
  updateOverlay.hidden = false;
  updateBackEnabled();
}

async function checkUpdate(manual) {
  if (updateDownloading) { if (manual) toast('更新包正在下载', true); return; }
  if (updateChecking) { if (manual) toast('正在检查更新', true); return; }
  updateChecking = true;
  try {
    const result = await api('check-update', { manual });
    if (result.status === 'available') {
      setAvailableUpdate(result);
      if (manual) { showUpdate(result); return; }
      // 这个版本用户已经点过「取消」：只留角标，别再每次冷启动都静默下 10MB 再弹窗
      if (dismissedUpdateVersion() === String(result.version || '')) return;
      // 启动自动模式：静默下载更新包，完成后弹窗提示安装（无需手动点检测）
      try {
        await api('download-update');
        showUpdate(result);
      } catch (ignore) {
        showUpdate(result); // 下载失败也弹窗，按钮可重试
      }
    } else if (result.status === 'current' || result.status === 'unpublished' || result.status === 'none') {
      setAvailableUpdate(null);
      if (manual && result.status === 'current') toast(`已是最新版本 ${result.version}`);
      if (manual && result.status === 'unpublished') toast('暂未发布更新包', true);
    }
    else if (result.status === 'channel-missing') {
      // 新版发了但这个渠道还没打包：不能说「已是最新」，也不能把别的渠道的包装上去
      setAvailableUpdate(null);
      if (manual) toast('这个版本还没发布手机版安装包，等打包后再试', true);
    }
    else if (manual && result.status === 'unconfigured') toast('暂未发布更新包', true);
    else if (manual && result.status === 'throttled') toast('一小时内最多手动检查 5 次，请稍后再试', true);
  } catch (error) {
    if (manual) toast(error.message || '检查更新失败，请稍后重试', true);
  } finally { updateChecking = false; }
}

window.hgUpdateProgress = percent => {
  document.getElementById('update-progress').hidden = false;
  document.getElementById('update-percent').textContent = `${percent}%`;
  document.getElementById('update-fill').style.transform = `scaleX(${percent / 100})`;
};
window.hgUpdateInstallPermissionDenied = () => toast('请允许此应用安装更新包后重试', true);
window.hgUpdateInstallError = () => toast('无法打开系统安装程序，请重试', true);

updateDownloadButton.addEventListener('click', async () => {
  if (updateDownloading) return;
  updateDownloading = true;
  updateDownloadButton.disabled = true;
  // 【修复 Bug2】下载期间不再禁用取消入口。左键是“转到后台”的动作入口，
  // 所以保持动作文案“后台下载”；只有点了它之后才进入后台下载状态。
  updateLaterButton.textContent = '后台下载';
  updateDownloadButton.textContent = '正在下载…';
  window.hgUpdateProgress(0);
  try {
    await api('download-update');
    // 原生侧 download-update 返回前已自动拉起系统安装页（缺权限时先跳授权页），
    // 这里收起弹窗，避免 WebView 盖在系统安装界面下面。
    updateOverlay.hidden = true;
    rememberDismissedUpdate('');   // 用户是真想更新：清掉「已取消」记录，装失败下轮还能提示
    updateDownloadButton.textContent = '立即下载';
    updateLaterButton.textContent = '取消';
    toast('下载完成，正在打开安装程序');
  } catch (error) {
    updateDownloadButton.textContent = '重试下载';
    updateLaterButton.textContent = '取消';
    toast(error.message || '下载失败，请重试', true);
  } finally {
    updateDownloading = false;
    updateDownloadButton.disabled = false;
    updateLaterButton.disabled = false;
    updateBackEnabled();
  }
});
updateLaterButton.addEventListener('click', () => {
  // 【修复 Bug2】正在下载也允许关闭：下载在原生线程继续，完成后照常弹出安装。
  updateOverlay.hidden = true;
  updateBackEnabled();
  if (updateDownloading) toast('已转入后台下载，完成后会自动弹出安装', true);
  // 没在下载就说明用户这次不想更新：记下版本，下次冷启动不再自动弹同一个版本
  else rememberDismissedUpdate(updatePendingVersion);
});

window.hgTheme = info => {
  // 外观由 appearance.js 管理并存 localStorage。明暗的唯一来源是 appearance 的 bg 字段：
  // 本机从没存过外观 → 用系统明暗定初始背景（dark/dark，其余/light）；
  // 存过 → 用户说了算，系统变化不再覆盖。旧代码写 state.theme 但 paint 根本不读它，是断的。
  //
  // 原生回的是 { dark: false } 这种对象，不是布尔值。以前对象被直接当条件用恒为真 → 永远判深色；
  // 电视版不加载 appearance.js，必须自己把字段取出来。
  const isDark = !!(info && typeof info === 'object' ? info.dark : info);
  const A = window.VeyraAppearance;
  if (A) {
    if (!A.hasSaved()) A.set({ bg: isDark ? 'dark' : 'light' });
    return;
  }
  document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
};
api('theme').then(window.hgTheme).catch(() => {});

function itemCard(item) {
  const id = esc(item.id);
  const title = esc(item.title || '影片');
  /* 榜单条目带的是热度（9009万热度），比「打开详情」有用；普通列表还是集数/标签 */
  const info = esc(item.upcoming ? (item.episodeLabel || item.subInfo || '待上线') : (item.heat || item.episodeLabel || asArray(item.tags).slice(0, 2).join(' · ') || '打开详情'));
  /* 角标只要评分不要排名（Gy 定版）：有评分显评分，没评分也不拿名次冒充 */
  const scoreText = item.score || '';
  const scoreClass = 'poster-score';
  return `<button class="film-card" type="button" data-open-id="${id}" aria-label="查看${title}">
    <span class="poster loading"><span class="poster-letter">${title.slice(0, 1)}</span><img data-cover="${esc(normalizeCoverUrl(item.cover || ''))}" alt=""><span class="${scoreClass}" ${scoreText ? '' : 'hidden'}>${esc(scoreText)}</span></span>
    <span class="film-title">${title}</span><span class="film-info">${info}</span></button>`;
}

/* 「更多推荐」那张卡也要有封面：从本板块里随机挑一张，挑中之后记在本地，
   以后都用这一张（不每次进首页换一张脸）。 */
var moreCoverCache = {};
function moreCoverFor(kind, items) {
  if (moreCoverCache[kind]) return moreCoverCache[kind];
  var key = 'veyra-morecover-' + kind;
  try { var saved = localStorage.getItem(key); if (saved) { moreCoverCache[kind] = saved; return saved; } } catch (ignore) { }
  var pool = asArray(items).filter(function (item) { return item && item.cover; });
  var pick = pool.length ? pool[Math.floor(Math.random() * pool.length)].cover : '';
  if (pick) {
    moreCoverCache[kind] = pick;
    try { localStorage.setItem(key, pick); } catch (ignore) { }
  }
  return pick;
}

function moreCard(kind, items) {
  var cover = moreCoverFor(kind, items);
  return `<button class="film-card more-tile" type="button" data-more="${esc(kind)}" aria-label="查看更多推荐">
    <span class="poster more-poster">${cover ? `<img data-cover="${esc(cover)}" alt="">` : ''}<span class="more-veil"></span><span class="more-tile-label">更多推荐 ${icon('arrow')}</span></span>
    <span class="film-title">查看全部</span><span class="film-info">打开完整列表</span></button>`;
}
/* 板块不足 5 个时，从同页其它列表里补满：私密首页的「精选推荐」源站只给 4 个，
   空一格很难看（公开模式是 6 格满的）。补进来的都是同源内容，点开一样能看。 */
function fillSection(items, pools, count) {
  var out = asArray(items).slice();
  var seen = {};
  out.forEach(function (item) { seen[String(item.id)] = 1; });
  for (var p = 0; p < pools.length && out.length < count; p++) {
    var pool = asArray(pools[p]);
    for (var i = 0; i < pool.length && out.length < count; i++) {
      var item = pool[i];
      if (!item || !item.id || seen[String(item.id)]) continue;
      seen[String(item.id)] = 1;
      out.push(item);
    }
  }
  return out;
}
function section(title, items, kind = '') {
  if (!items.length) return '';
  // 3×2 固定六格：前 5 个放推荐位，第 6 格就是原来右上角「更多」的入口，板块标题行不再带按钮。
  const cells = items.slice(0, 5).map(itemCard);
  if (kind) cells.push(moreCard(kind, items));
  return `<section class="film-section"><div class="section-heading"><h2>${esc(title)}</h2></div><div class="film-row">${cells.join('')}</div></section>`;
}
function homeSignature(data) {
  return JSON.stringify([asArray(data.featured), asArray(data.homepageRecommend), asArray(data.homepageNewest), asArray(data.recommend?.items), asArray(data.newest?.items)]
    .map(list => list.map(item => [item.id, item.title, item.episodeLabel, item.score])));
}
function listSignature(data) {
  return JSON.stringify(asArray(data.items).map(item => [item.id, item.title, item.episodeLabel, item.score]));
}

function paletteFromImage(image) {
  const canvas = document.createElement('canvas'); canvas.width = canvas.height = 48;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(image, 0, 0, 48, 48);
  const pixels = context.getImageData(0, 0, 48, 48).data;
  let red = 0, green = 0, blue = 0, weightSum = 0;
  for (let index = 0; index < pixels.length; index += 16) {
    const r = pixels[index], g = pixels[index + 1], b = pixels[index + 2];
    const brightness = (r + g + b) / 3;
    if (brightness < 28 || brightness > 225) continue;
    const weight = 0.6 + (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
    red += r * weight; green += g * weight; blue += b * weight; weightSum += weight;
  }
  if (!weightSum) throw new Error('未找到可用颜色');
  const r = red / weightSum / 255, g = green / weightSum / 255, b = blue / weightSum / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), difference = max - min;
  let hue = 28;
  if (difference) {
    hue = max === r ? ((g - b) / difference) % 6 : max === g ? (b - r) / difference + 2 : (r - g) / difference + 4;
    hue = (hue * 60 + 360) % 360;
  }
  const saturation = Math.round(Math.max(17, Math.min(32, difference / Math.max(max, .01) * 75)));
  return { light: `hsl(${Math.round(hue)} ${saturation}% 62%)`, dark: `hsl(${Math.round(hue)} ${Math.min(34, saturation + 2)}% 25%)` };
}
function applyBannerPalette(image) {
  const slide = image.closest('.hero-slide') || image.closest('.hero');
  if (!slide) return;
  const key = (image.dataset.cover || '').split('?')[0];
  let cache = {};
  try { cache = JSON.parse(localStorage.getItem('banner-palettes') || '{}'); } catch { }
  let colors = cache[key];
  if (!colors) {
    try { colors = paletteFromImage(image); cache[key] = colors; localStorage.setItem('banner-palettes', JSON.stringify(cache)); }
    catch { colors = { light: '#B5A08B', dark: '#49332F' }; }
  }
  slide.style.setProperty('--hero-tint-light', colors.light);
  slide.style.setProperty('--hero-tint-dark', colors.dark);
}

function coverKey(url) {
  try { return new URL(url).pathname; } catch { return String(url).split('?')[0]; }
}
function getCover(url, w = 0) {
  /* 缓存 key 必须带宽度：同一张海报在网格(300)、详情(640)、轮播(960) 各要一份不同尺寸，
     不带 w 会串尺寸。原生 CoverShrink 会按 w 降采样，跨桥接的 base64 体积骤降 ——
     手机端以前从不传 w，一屏几十张原图 base64 同时堆在内存里，是卡顿/闪退的主因。 */
  const key = coverKey(url) + '@' + w;
  if (coverRequests.has(key)) return coverRequests.get(key);
  const request = api('cover', w > 0 ? { url, w } : { url }).catch(error => { coverRequests.delete(key); throw error; });
  coverRequests.set(key, request);
  if (coverRequests.size > 80) coverRequests.delete(coverRequests.keys().next().value);
  return request;
}
/* 按图片用途给目标宽度：轮播大图 960、详情海报 640、其余网格小图 300。 */
function coverWidthFor(image) {
  if (image.classList.contains('hero-image') || image.closest('.hero-slide,.category-spotlight')) return 960;
  // 详情封面缩略图只有 150×208，用 300 与列表封面同宽 → 命中外面已加载过的 url@300 缓存，
  // 点进来即刻出图；用 640 会缓存 miss 重新取图，出现「外面有封面、进来却要等」的空窗。
  if (image.closest('.detail-art')) return 300;
  return 300;
}
async function loadCoverInto(image) {
  const url = image.dataset.cover;
  if (image.dataset.loading === '1') return;
  // 已有真实 src：这是从预取缓存克隆带上来的图，src 已在（离屏预热设过）。
  // 重复 getCover + 设 src 会让海报被强制重载一次 —— 就是「抬手落位后推荐内容闪一下」。
  // 直接放行，让浏览器用缓存自然解码；加载失败由 retryFailedImages 兜底重试。
  if (image.getAttribute('src')) return;
  if (!url) {
    image.closest('.poster')?.classList.remove('loading');
    image.closest('.poster')?.classList.add('fallback');
    return;
  }
  image.dataset.loading = '1';
  const poster = image.closest('.poster');
  const coverW = coverWidthFor(image);
  try {
    let data;
    try { data = await getCover(url, coverW); }
    catch { await new Promise(resolve => setTimeout(resolve, 450)); data = await getCover(url, coverW); }
    if (!image.isConnected || image.dataset.cover !== url) return;
    await new Promise((resolve, reject) => {
      image.onload = () => { image.onload = image.onerror = null; resolve(); };
      image.onerror = () => { image.onload = image.onerror = null; reject(new Error('图片无法解码')); };
      image.src = data;
      if (image.complete && image.naturalWidth > 0) { image.onload = image.onerror = null; resolve(); }
    });
    if (!image.isConnected || image.dataset.cover !== url) return;
    poster?.classList.remove('loading', 'fallback');
    poster?.classList.add('has-image');
    delete image.dataset.retryAfter;
    if (image.classList.contains('hero-image')) applyBannerPalette(image);
    // 详情封面加载完就把它交给同一页的模糊背景，背景不必再发一次取图/解码：
    // 两者同源同宽，直接复用 src，封面一出来背景就跟着出，消除「背景慢半拍」。
    if (image.closest('.detail-art')) {
      const bg = image.closest('.detail-page')?.querySelector('.detail-blur-bg img[data-cover]');
      if (bg && !bg.getAttribute('src') && bg.dataset.cover === url) {
        bg.dataset.loading = '1';
        bg.onload = bg.onerror = null;
        bg.src = data;
        delete bg.dataset.loading;
      }
    }
  } catch (error) {
    coverRequests.delete(coverKey(url) + '@' + coverW);
    if (image.isConnected) {
      image.removeAttribute('src');
      poster?.classList.remove('loading');
      poster?.classList.add('fallback');
      image.dataset.retryAfter = String(Date.now() + (error.message === '图片无法解码' ? 300000 : 30000));
    }
    const id = image.closest('[data-open-id]')?.dataset.openId || image.closest('.hero-slide,.category-spotlight')?.querySelector('[data-open-id]')?.dataset.openId || 'unknown';
    console.warn('封面加载失败', id, (() => { try { return new URL(url).host; } catch { return 'invalid'; } })(), error.message);
  } finally { delete image.dataset.loading; }
}

/* 挂在 body 上的浮层（制作方作品面板）不在 #scroll 里：
   hydrateImages 的 observer 以 #scroll 为 root，里面的图永远等不到 intersection，
   封面就一直停在灰块。这类容器直接补 src，不做懒加载。 */
function paintCoversIn(root) {
  if (!root) return;
  root.querySelectorAll('img[data-cover]').forEach(image => {
    if (image.getAttribute('src') || image.dataset.loading === '1') return;
    loadCoverInto(image);
  });
}

function retryFailedImages(force = false) {
  const viewport = scroll.getBoundingClientRect();
  content.querySelectorAll('img[data-cover]').forEach(image => {
    if (image.naturalWidth > 0 || image.dataset.loading === '1') return;
    if (!force && Date.now() < Number(image.dataset.retryAfter || 0)) return;
    const card = image.closest('.poster');
    if (card && !card.classList.contains('fallback')) return;
    const box = image.getBoundingClientRect();
    if (box.bottom < viewport.top - 320 || box.top > viewport.bottom + 320) return;
    const row = image.closest('.film-row');
    if (row) {
      const visible = row.getBoundingClientRect();
      if (box.right < visible.left - 250 || box.left > visible.right + 250) return;
    }
    card?.classList.remove('fallback');
    card?.classList.add('loading');
    loadCoverInto(image);
  });
}
let coverScrollTimer;
scroll.addEventListener('scroll', () => {
  clearTimeout(coverScrollTimer);
  coverScrollTimer = setTimeout(() => retryFailedImages(), 160);
}, { passive: true });
window.addEventListener('online', () => retryFailedImages(true));
// eagerLimit：前多少张不等进视口就直接补图。离屏预热可以放宽一些。
function hydrateImages(root = content, eagerLimit = 14) {
  const offstage = root !== content;   // 离屏预热不能动主 observer，否则会把当前页正在加载的图打断
  const io = new IntersectionObserver(entries => {
    entries.forEach(entry => {
      if (!entry.isIntersecting) return;
      const image = entry.target;
      io.unobserve(image);
      loadCoverInto(image);
    });
  }, { root: scroll, rootMargin: '320px' });
  if (!offstage) { if (observer) observer.disconnect(); observer = io; }
  root.querySelectorAll('img[data-cover]').forEach((image, index) => {
    if (image.naturalWidth > 0) return;
    if (index < eagerLimit || image.classList.contains('hero-image')) loadCoverInto(image);
    else io.observe(image);
  });
}

// 克隆前先抹掉“正在加载”的痕迹：原 DOM 上的补图请求在它被撤下时就作废了，
// data-loading 却跟着克隆进来，之后 loadCoverInto 见 data-loading=1 一律跳过 ——
// 于是这些海报永远加载不出来（只有手动点 tab 重新渲染才出来）。
function swipeCleanCloneImages(clone) {
  clone.querySelectorAll('img').forEach(image => {
    delete image.dataset.loading;
    delete image.dataset.retryAfter;
  });
}
// 离屏预热：clone 已挂到离屏容器上（isConnected 为真），补图才会真正落地到 clone 自己身上。
// 改 await：把前 N 张图的 src 真正设好并解码完，缓存里才是「已加载」的图；
// 否则缓存里只有 data-cover 空壳，落位后才首次设 src 再解码，海报就会闪一下。
async function swipePrimeImages(clone) {
  swipeCleanCloneImages(clone);
  const imgs = [...clone.querySelectorAll('img[data-cover]')].slice(0, 24);
  await Promise.race([
    Promise.all(imgs.map(img => loadCoverInto(img).catch(() => {}))),
    new Promise(resolve => setTimeout(resolve, 3000)),   // 最多等 3 秒，别拖垮整轮预取
  ]);
}

function activeCampaigns() {
  const now = Date.now();
  return asArray(window.HotRuntime?.theme?.campaigns).filter(item => item?.id
    && (!item.startsAt || now >= Date.parse(item.startsAt))
    && (!item.endsAt || now < Date.parse(item.endsAt))
    && /^theme\/[a-zA-Z0-9_./-]+$/.test(item.artwork || '') && !item.artwork.split('/').includes('..'));
}
function campaignArtwork(item) {
  return new URL(item.artwork, 'https://appassets.androidplatform.net/assets/').href;
}
function homeSlides() {
  const featured = asArray(state.home?.featured);
  const videos = featured.length ? featured : asArray(state.home?.recommend?.items).slice(0, 5);
  /*
   * 私密模式只轮播当前源的内容。庆祝页那类运营位是公开首页的东西，
   * 以前不管什么模式都排在第一位 —— 切到禁果也会先放一张「国庆庆祝页」，
   * 看着就像轮播串源了。
   */
  const campaigns = privateMode() ? [] : activeCampaigns().map(item => ({ ...item, kind: 'campaign', cover: '' }));
  return [...campaigns, ...videos];
}
function campaignSlide(item, index, count) {
  return '<div class="hero-slide hero-campaign" data-index="' + index + '">'
    + '<img class="hero-image campaign-image" src="' + esc(campaignArtwork(item)) + '" alt="">'
    + '<button class="hero-cover-button" type="button" data-open-campaign="' + esc(item.id) + '" aria-label="查看国庆庆祝页"></button>'
    + '<div class="hero-copy"><h2>' + esc(item.title) + '</h2><p>' + esc(item.description || '').replaceAll('\n', '<br>') + '</p>'
    + '<button class="hero-action" type="button" data-open-campaign="' + esc(item.id) + '">' + esc(item.button || '查看庆祝页') + '</button></div>'
    + '<span class="campaign-date">' + esc(item.dateLabel || '') + '</span>'
    + '<div class="hero-index"><b>' + String(index + 1).padStart(2, '0') + '</b> / ' + String(count).padStart(2, '0') + '</div></div>';
}
function goCampaign(item) {
  state.campaignReturn = captureScreen();
  ++routeToken;
  setRoute('campaign');
  state.campaign = item;
  content.innerHTML = '<article class="campaign-page"><button class="campaign-back" type="button" data-back>' + icon('back') + ' 返回首页</button>'
    + '<section class="campaign-poster"><img src="' + esc(campaignArtwork(item)) + '" alt="">'
    + '<div><h1>' + esc(item.title) + '</h1><p>' + esc(item.description || '').replaceAll('\n', '<br>') + '</p><span>' + esc(item.dateLabel || '') + '</span></div></section>'
    + '<section class="campaign-message"><h2>共庆好时光</h2><p>' + esc(item.message || '') + '</p><button type="button" data-back>返回首页</button></section></article>';
  scroll.scrollTop = 0;
}
/* 分类页改成纯瀑布流后就没有轮播了，横幅只属于首页。 */
function isBannerRoute() { return state.route === 'home'; }
function bannerSlides() { return state.route === 'category' ? asArray(state.category?.items).slice(0, 5) : homeSlides(); }
function bannerIndex() { return state.route === 'category' ? state.categoryBanner : state.banner; }
function restoreBannerIndex() {
  const index = Number(content.querySelector('.hero-slide:last-child')?.dataset.index || 0);
  if (state.route === 'category') state.categoryBanner = index;
  else if (state.route === 'home') state.banner = index;
}
function categorySlide(item, index, count) {
  return `<div class="hero-slide" data-index="${index}"><img class="hero-image" data-cover="${esc(item.cover || '')}" alt=""><button class="hero-cover-button" type="button" data-open-id="${esc(item.id)}" aria-label="查看${esc(item.title)}详情"></button><div class="hero-shade"></div><div class="category-spotlight-copy"><h2>${esc(item.title)}</h2><button type="button" data-open-id="${esc(item.id)}">查看作品 ${icon('arrow')}</button></div><div class="hero-index"><b>${String(index + 1).padStart(2, '0')}</b> / ${String(count).padStart(2, '0')}</div></div>`;
}
function stopBannerAuto() {
  clearTimeout(bannerTimer);
  bannerTimer = null;
}
/* 平板 / 桌面宽度下首页不展示轮播（device-layout.css 里已隐藏），定时器也就没必要空转，
   每 3 秒切一张看不见的图纯属浪费。电视保留自己的轮播。 */
function bannerHiddenByLayout() {
  try {
    return window.matchMedia('(min-width: 600px)').matches && window.VEYRA_DEVICE !== 'tv';
  } catch (error) { return false; }
}
function scheduleBannerAuto() {
  stopBannerAuto();
  if (!isBannerRoute() || document.hidden || bannerSlides().length < 2 || !content.querySelector('.hero')) return;
  if (bannerHiddenByLayout()) return;
  bannerTimer = setTimeout(() => {
    bannerTimer = null;
    if (!isBannerRoute() || document.hidden) return;
    const count = bannerSlides().length;
    if (count > 1) changeBanner((bannerIndex() + 1) % count, 1, true);
  }, 3000);
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopBannerAuto();
  else scheduleBannerAuto();
});
function heatText(item) {
  for (const raw of [item.heat, item.badge, item.episodeLabel, item.score]) {
    if (typeof raw === 'string' && raw.includes('热度')) return raw.replace('热度', '').trim();
  }
  return typeof item.heat === 'string' ? item.heat.trim() : '';
}
function heroSlide(item, index, count) {
  if (item.kind === 'campaign') return campaignSlide(item, index, count);
  return `<div class="hero-slide" data-index="${index}"><img class="hero-image" data-cover="${esc(item.cover || '')}" alt=""><button class="hero-cover-button" type="button" data-open-id="${esc(item.id || '')}" aria-label="查看${esc(item.title || '作品')}详情"></button><div class="hero-shade"></div>
    <div class="hero-copy"><span class="hero-label">本周焦点 <i></i> 独家精选</span><h2>${esc(item.title || '为你推荐')}</h2>${heatText(item) ? `<div class="hero-heat">🔥${esc(heatText(item))}</div>` : ''}<p>${esc(item.description || ((item.episodeLabel || '').includes('热度') ? '' : item.episodeLabel) || '')}</p><button class="hero-action" data-play-id="${esc(item.id || '')}" type="button">${icon('play')} 立即观看</button></div>
    <div class="hero-index"><b>${String(index + 1).padStart(2, '0')}</b> / ${String(count).padStart(2, '0')}</div></div>`;
}
async function changeBanner(targetIndex, direction, automatic = false) {
  const slides = bannerSlides();
  const route = state.route, token = routeToken;
  const currentRoute = () => state.route === route && routeToken === token && !document.hidden;
  const hero = content.querySelector('.hero');
  if (!isBannerRoute() || !hero || !slides.length || bannerChanging || targetIndex === bannerIndex()) return;
  stopBannerAuto();
  bannerChanging = true;
  let incoming = null;
  try {
    const item = slides[targetIndex];
    const data = item.kind === 'campaign' ? campaignArtwork(item) : await getCover(item.cover, 960);
    const template = document.createElement('template');
    template.innerHTML = route === 'category' ? categorySlide(item, targetIndex, slides.length) : heroSlide(item, targetIndex, slides.length);
    incoming = template.content.firstElementChild;
    const image = incoming.querySelector('img');
    image.src = data;
    if (!hero.isConnected || !currentRoute()) return;
    incoming.style.transform = `translateX(${direction > 0 ? 100 : -100}%)`;
    hero.appendChild(incoming);
    await image.decode();
    if (!hero.isConnected || !currentRoute()) { incoming.remove(); return; }
    if (route === 'home' && item.kind !== 'campaign') applyBannerPalette(image);
    const current = hero.querySelector('.hero-slide:not(:last-child)');
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    incoming.classList.add('animating');
    current.classList.add('animating');
    incoming.style.transform = 'translateX(0)';
    current.style.transform = `translateX(${direction > 0 ? -100 : 100}%)`;
    await new Promise(resolve => setTimeout(resolve, 330));
    current.remove();
    incoming.classList.remove('animating');
    incoming.style.transform = '';
    if (currentRoute()) {
      if (route === 'category') state.categoryBanner = targetIndex;
      else state.banner = targetIndex;
    }
    content.querySelectorAll('.hero-dots [data-slide]').forEach(dot => dot.classList.toggle('active', Number(dot.dataset.slide) === targetIndex));
  } catch (error) {
    incoming?.remove();
    hero.querySelectorAll('.hero-slide').forEach(slide => { slide.classList.remove('animating'); slide.style.transform = ''; });
    if (!automatic) toast('封面加载失败，请重试', true);
  }
  finally { bannerChanging = false; scheduleBannerAuto(); }
}
function continueWatchingItem() {
  return asArray(state.library?.progress).find(inCurrentSite) || null;
}
function continueWatchingMarkup() {
  const item = continueWatchingItem();
  if (!item) return '';
  const episode = Math.max(1, Number(item.episode) || 1);
  const total = Number(item.episodeCount) || 0;
  const finished = Boolean(item.completed) && total > 0 && episode >= total;
  const seconds = Math.floor(Math.max(0, Number(item.position) || 0) / 1000);
  const time = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  return `<section class="continue-section"><div class="section-heading"><h2>继续观看</h2></div>
    <button type="button" class="continue-card" data-continue-id="${esc(item.id)}" aria-label="${esc(item.title)}，${finished ? '打开详情' : '继续观看'}">
      <span class="continue-poster poster loading"><span class="poster-letter">${esc(String(item.title || '影片').slice(0, 1))}</span><img data-cover="${esc(coverFor(item))}" alt=""></span>
      <span class="continue-copy"><strong>${esc(item.title || '影片')}</strong><span>已看到第 ${episode} 集${total ? ` · 共 ${total} 集` : ''}</span><span class="continue-time">${finished ? '全剧已看完' : item.completed ? '本集已看完，接着看下一集' : `上次看到 ${time}`}</span></span>
      <span class="continue-action">${icon('play')}${finished ? '详情' : item.completed ? '继续看' : '续播'}</span>
    </button></section>`;
}
function updateContinueWatching() {
  const host = content.querySelector('.home-continue');
  if (!host) return;
  const markup = continueWatchingMarkup();
  if (host.continueMarkup === markup) return;
  const savedScroll = scroll.scrollTop;
  host.innerHTML = markup;
  host.continueMarkup = markup;
  host.querySelectorAll('img[data-cover]').forEach(loadCoverInto);
  scroll.scrollTop = savedScroll;
}
async function refreshHomeHistory() {
  const token = routeToken, source = contentSource, userId = state.account.userId;
  try {
    const library = await api('library');
    if (token !== routeToken || source !== contentSource || userId !== state.account.userId) return;
    state.library = library;
    if (state.route === 'home') updateContinueWatching();
  } catch (_) { }
}
async function resumeFromHome(id) {
  const item = continueWatchingItem();
  if (!item || String(item.id) !== id) return;
  const source = contentSource;
  const episode = Math.max(1, Number(item.episode) || 1) + (item.completed ? 1 : 0);
  // 点下去就预热，和 goDetail 的请求并行，别串着等
  api('prewarm', { id, episode }).catch(() => {});
  const token = routeToken + 1;
  await goDetail(id);
  if (routeToken !== token || contentSource !== source || state.route !== 'detail' || state.detailLoading || String(state.detail?.id) !== id) return;
  if (episode <= asArray(state.detail.episodes).length) await openPlayer(episode, Boolean(item.completed));
}

function renderHome() {
  const data = state.home;
  if (!data) { renderSkeleton(); return; }
  const slides = homeSlides();
  const index = Math.min(state.banner, Math.max(0, slides.length - 1));
  const selected = slides[index] || {};
  /*
   * 私密首页的两块内容 = 当前源站的两个分类（剧果「成人 / 都市」、禁果「最新 / 最热」、
   * 黄果旧版「晃过原创大作 / 果果女神日记」、黄果 AI「AI 短剧 / AI 漫剧」、帝果「独家精选 / 中文字幕」）。
   * 以前这里是写死的「精选推荐 / 最近上新」，还拿的是源站首页混排，跟 WebUI 的 tab 对不上。
   */
  const groups = privateMode() ? privateHomeGroups(data) : [];
  const sections = privateMode()
    // 私密：两块就是两个源站分类，不互相补位（补进来的会是另一个分类的剧，标题就对不上了）
    ? groups.map(group => section(group.name, asArray(group.items), 'cat:' + group.slug)).join('')
    : section('真人短剧', fillSection(asArray(data.homepageRecommend).length ? asArray(data.homepageRecommend) : asArray(data.recommend?.items).slice(0, 12), [asArray(data.items), asArray(data.homepageNewest), asArray(data.newest?.items), asArray(data.recommend?.items)], 5), 'recommend')
      + section('热门漫剧', asArray(data.homepageNewest).length ? asArray(data.homepageNewest) : asArray(data.newest?.items).slice(0, 12), 'newest');
  content.innerHTML = `<div class="home-page"><div class="hero" data-hero="1">${heroSlide(selected, index, slides.length)}</div>
      <div class="hero-dots">${slides.map((_, i) => `<i class="${i === index ? 'active' : ''}" data-slide="${i}"></i>`).join('')}</div>
      <div class="home-continue">${continueWatchingMarkup()}</div>
      ${sections}</div>`;
  hydrateImages();
  slides.forEach(item => { if (item.cover) getCover(item.cover, 960).catch(() => {}); });
  scheduleBannerAuto();
  window.__bingeUpdateChrome && window.__bingeUpdateChrome();
}

function renderTags() {
  const tags = asArray(state.tags?.items);
  const sections = privateMode() ? tagGroups : [['short', '短剧类型'], ['comic', '漫剧类型']];
  const groups = sections.map(([id, title]) => {
    const members = tags.filter(tag => tag.group === id);
    if (!members.length) return '';
    return `<section class="tags-group"><h2>${title}</h2><div class="tags-grid">${members.map(tag => {
      const name = String(tag.name || tag.slug);
      const size = name.length > 8 ? 'wide' : name.length > 4 ? 'medium' : '';
      return `<button type="button" class="tag-choice ${size}" data-tag-slug="${esc(tag.slug)}" data-tag-name="${esc(name)}">${esc(name)}</button>`;
    }).join('')}</div></section>`;
  }).join('');
  content.innerHTML = `<div class="tags-page"><div class="tags-heading"><button type="button" data-back="1" aria-label="返回上一页">${icon('back')}</button><h1>全部类型</h1><span>${tags.length} 个${privateMode() ? '标签' : '大类'}</span></div>
    <p class="tags-intro">${privateMode() ? '点选标签，发现相关作品' : '按短剧、漫剧大类，发现相关作品'}</p>${groups}</div>`;
}

function refreshMissingImages(items) {
  const byId = new Map(items.filter(item => item?.id && item?.cover).map(item => [String(item.id), item.cover]));
  content.querySelectorAll('[data-open-id]').forEach(button => {
    const image = button.querySelector('img[data-cover]') || button.closest('.hero-slide,.category-spotlight')?.querySelector('img[data-cover]');
    const cover = byId.get(button.dataset.openId);
    if (!image || !cover || image.naturalWidth > 0) return;
    image.dataset.cover = cover;
    delete image.dataset.loading;
    loadCoverInto(image);
  });
}

function categoryId() {
  const list = categoryIds[state.tab] || [];
  /* 恢复上次页面时 sub 可能是旧长度（比如从私密模式切回来），钳一下免得取到 undefined */
  const index = Math.min(Math.max(0, Number(state.sub[state.tab]) || 0), Math.max(0, list.length - 1));
  state.sub[state.tab] = index;
  return list[index];
}
function compactMarkup() {
  /* 分类页改成纯瀑布流后，页内已经没有分类切换了，吸顶条再挂一条分类名 + tab 只会
     重复信息、还压住第一排海报。整条停用（公开模式本来就不用它）。 */
  return '';
}
function updateCompact() {
  state.compactHeld = false;
  /* 吸顶条已经整条停用，滚动回调每帧都会进来 —— 先短路，别每次都去动 DOM。 */
  if (!compact.classList.contains('visible')) return;
  compact.classList.remove('visible');
  compact.setAttribute('aria-hidden', 'true');
  compact.inert = true;
  content.querySelector('.category-page')?.classList.remove('is-collapsed');
}
scroll.addEventListener('scroll', updateCompact, { passive: true });

function renderCategory(keepCompact = false, keepScroll = false) {
  categoryObserver?.disconnect();
  const tabs = tabNames(state.tab);
  const items = asArray(state.category?.items);
  /* 分类页 = 纯瀑布流：搜索框底下直接就是三列海报。
     原来压在网格上面的五层外壳（大标题、副标题「按源站分类浏览…」、分类 tab 切换、
     首图 banner、「XX作品 已显示 N 部」）全部去掉 —— 用户原话：点进来后就不要再分类了，
     直接对应所选分类的内容，形态对齐红果首页点「推荐更多」。
     公开模式例外：顶上那一行胶囊是「热播榜」唯一入口，砍掉就再也进不去了。 */
  const switcher = !privateMode() && tabs.length > 1
    ? `<div class="segmented cols-${tabs.length}" role="tablist">${tabs.map((name, index) => `<button type="button" role="tab" data-sub="${index}" aria-selected="${index === state.sub[state.tab]}" class="${index === state.sub[state.tab] ? 'selected' : ''}">${name}</button>`).join('')}</div>`
    : '';
  content.innerHTML = `<div class="category-page flow">${switcher}
    <div class="search-grid category-grid">${items.map(itemCard).join('')}</div>
    <div class="category-footer">${categoryFooter()}</div></div>`;
  /*
   * keepScroll：滑动落位后的数据刷新不能把页面拉回顶部。
   * 以前这里无条件归零，横向切完子项、fresh 数据一到就重画 + 回顶，
   * 用户看到的就是「滑过来又跳回去」——滑动本身没问题，是这一次重渲染干的。
   */
  if (!keepScroll) scroll.scrollTop = keepCompact ? 150 : 0;
  state.compactHeld = false;
  updateCompact();
  hydrateImages();
  observeCategoryEnd();
  window.__bingeUpdateChrome && window.__bingeUpdateChrome();
}

function categoryFooter() {
  const category = state.category;
  if (category?.error) return '<button type="button" data-retry-category="1">加载失败，点击重试</button>';
  if (category?.loading) return '<span role="status">正在加载更多…</span>';
  if (category?.refreshing) return '<span role="status">正在更新列表…</span>';
  if (category?.nextPage) return '<span class="category-sentinel" aria-hidden="true"></span>';
  return '<span>已经到底了</span>';
}

function observeCategoryEnd() {
  categoryObserver?.disconnect();
  const category = state.category;
  if (state.route !== 'category' || !category?.nextPage || category.loading || category.refreshing || category.error) return;
  const sentinel = content.querySelector('.category-sentinel');
  if (!sentinel) return;
  if (!categoryObserver) {
    categoryObserver = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) loadMoreCategory();
    }, { root: scroll, rootMargin: '0px 0px 320px 0px' });
  }
  categoryObserver.observe(sentinel);
}

function updateCategoryFooter() {
  const footer = content.querySelector('.category-footer');
  if (!footer) return;
  footer.innerHTML = categoryFooter();
  observeCategoryEnd();
}

/* 374 预约收藏：收藏卡合并预约状态——未上线显预计上线、已上线显已上线；
   点进详情由分集可播判定预约详情/真详情（详情页 emptyEp 口径）。 */
function bookmarkCard(item) {
  const r = asArray(state.reservationItems).find(it => String(it.id) === String(item.id));
  if (!r && !item.upcoming) return itemCard(item);
  const online = r && (Number(r.availableAt) > 0 || Number(r.notifiedAt) > 0);
  if (online) return itemCard({ ...item, upcoming: false, episodeLabel: '已上线' });
  const merged = { ...item, ...(r || {}), upcoming: true };
  return itemCard({ ...merged, episodeLabel: scheduleTextOf(merged) || merged.episodeLabel || '预计上线时间待公布' });
}
function libraryBodyHtml(tab) {
  tab = tab || state.libraryTab;
  const data = state.library || { progress: [], bookmarks: [] };
  const query = state.libraryQuery.trim().toLocaleLowerCase();
  const matches = item => String(item.title || '').toLocaleLowerCase().includes(query);
  // 只看当前源：私密模式下五个源的片单互不串门
  const progress = asArray(data.progress).filter(inCurrentSite).filter(matches);
  const bookmarks = asArray(data.bookmarks).filter(inCurrentSite).filter(matches);
  if (query) {
    return `<div class="library-results"><p class="library-count">在观看历史中找到 ${progress.length} 部，在我的收藏中找到 ${bookmarks.length} 部</p>
      <h2>观看历史</h2>${progress.length ? `<div class="history-list">${progress.map(historyCard).join('')}</div>` : '<p class="library-no-match">没有匹配的观看记录</p>'}
      <h2>我的收藏</h2>${bookmarks.length ? `<div class="search-grid library-bookmark-grid">${bookmarks.map(bookmarkCard).join('')}</div>` : '<p class="library-no-match">没有匹配的收藏</p>'}</div>`;
  }
  if (tab === 'downloads') {
    return '<div id="library-downloads"><p class="page-loading">正在加载…</p></div>';
  }
  if (tab === 'reservations') {
    return `<div id="library-reservations">${reservationsBodyHtml()}</div>`;
  }
  const history = tab === 'history';
  return `<p class="library-count">${history ? `最近观看的 ${progress.length} 部作品` : `已收藏 ${bookmarks.length} 部作品`}</p>
    ${history
      ? (progress.length ? `<div class="history-list">${progress.map(historyCard).join('')}</div>` : '<div class="empty-state">还没有观看记录，播放作品后会出现在这里</div>')
      : (bookmarks.length ? `<div class="search-grid library-bookmark-grid">${bookmarks.map(bookmarkCard).join('')}</div>` : '<div class="empty-state">还没有收藏作品</div>')}`;
}

function historyCard(item) {
  const completed = Boolean(item.completed);
  const episode = Number(item.episode) || 1;
  const percentage = completed ? 100 : Math.max(0, Math.min(100, item.duration ? item.position / item.duration * 100 : 0));
  return `<button type="button" class="history-card" data-history-id="${esc(item.id)}" data-history-episode="${episode}" data-history-completed="${completed}" aria-label="${esc(item.title)}，第 ${episode} 集，${completed ? '已看完，打开详情' : '继续观看'}">
      <span class="history-poster poster loading"><span class="poster-letter">${esc(String(item.title || '影片').slice(0, 1))}</span><img data-cover="${esc(coverFor(item))}" alt=""></span><span class="history-copy"><span class="history-status">${completed ? '已看完' : '继续观看'} · 第 ${episode} 集</span>
      <strong>${esc(item.title || '影片')}</strong><span class="progress"><i style="width:${percentage}%"></i></span><span class="history-hint">${completed ? '打开详情选择剧集' : `已看 ${Math.floor(item.position / 60000)} 分钟`}</span></span></button>`;
}

/* 我的预约：账号级预约列表，只看当前源（与历史/收藏一样不串源）。
   状态看后端 availableAt/notifiedAt：检测命中写 availableAt、提醒确认后写
   notifiedAt，任一有值 → 已上线；都还没有 → 待上线。 */
/* 372 单一数据源合并：新列表空排期字段不覆盖本地已知预计时间，
   防 list/check 两路交替渲染时「待上线↔预计时间」来回跳。 */
function mergeReservationItems(nextItems) {
  var prev = {};
  asArray(state.reservationItems).forEach(function (it) {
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
function currentReservations() {
  return asArray(state.reservationItems).filter(item => (item.source || 'hongguo') === contentSource);
}
function reservationCard(item) {
  const online = Number(item.availableAt) > 0 || Number(item.notifiedAt) > 0;
  const dlNote = item.downloadStatus === 'pending' ? ' · 已预约下载全集'
    : item.downloadStatus === 'dispatched' ? ' · 预约下载已开始'
    : item.downloadStatus === 'failed' ? ' · 预约下载失败' : '';
  const card = itemCard({ ...item, upcoming: !online, episodeLabel: (online ? '已上线' : (scheduleTextOf(item) || '预计上线时间待公布')) + dlNote });
  return `<div class="lib-reserve-wrap">${card}<button type="button" class="lib-reserve-cancel" data-reserve-cancel="${esc(item.id)}" data-reserve-source="${esc(item.source || 'hongguo')}" aria-label="取消预约《${esc(item.title || '剧集')}》">取消预约</button></div>`;
}
function reservationsBodyHtml() {
  if (state.reservationItems == null) return '<p class="page-loading">正在加载…</p>';
  const items = currentReservations();
  if (!items.length) return '<div class="empty-state">还没有预约的剧，未上线的剧在详情页点「立即预约」，上线后会提醒你</div>';
  return `<p class="library-count">已预约 ${items.length} 部作品</p><div class="search-grid library-bookmark-grid">${items.map(reservationCard).join('')}</div>`;
}
let libraryReservationsToken = 0;
async function renderLibraryReservations() {
  const token = ++libraryReservationsToken;
  try {
    const data = await api('reservation-list');
    if (token !== libraryReservationsToken) return;
    state.reservationItems = mergeReservationItems(asArray(data?.items));
    const next = {};
    for (const item of state.reservationItems) next[reservationKey(item.source, item.id)] = true;
    state.reserved = next;
  } catch (error) {
    if (token !== libraryReservationsToken) return;
    if (state.reservationItems == null) {
      const host = document.getElementById('library-reservations');
      if (host && state.route === 'library' && state.libraryTab === 'reservations') {
        host.innerHTML = `<div class="empty-state">预约列表加载失败：${esc(error.message || '网络异常')}</div>`;
      }
      return;
    }
  }
  if (state.route !== 'library' || state.libraryTab !== 'reservations') return;
  const host = document.getElementById('library-reservations');
  if (!host) return;
  host.innerHTML = reservationsBodyHtml();
  hydrateImages();
  checkReservations();
}
function cancelReservation(id, source) {
  api('reservation-remove', { id: String(id), source: source || contentSource })
    .then(() => {
      setReserved(id, source, false);
      state.reservationItems = asArray(state.reservationItems)
        .filter(item => !(String(item.id) === String(id) && (item.source || 'hongguo') === (source || contentSource)));
      toast('已取消预约');
      if (state.route === 'library' && state.libraryTab === 'reservations') paintLibraryBody();
    })
    .catch(error => toast(error.message || '操作失败', true));
}

function libraryTabsHtml() {
  const active = state.libraryTab;
  const tab = (id, label) => `<button type="button" role="tab" data-library-tab="${id}" aria-selected="${active === id}" class="${active === id ? 'selected' : ''}">${label}</button>`;
  /* 私密模式没有预约：分段只剩历史/收藏/下载（公开模式保留四格）。 */
  const reserve = privateMode() ? '' : tab('reservations', '我的预约');
  return `<div class="segmented library-tabs${privateMode() ? ' cols-3' : ''}" data-seg-no-gesture="1" role="tablist" aria-label="我的片单分类">${tab('history', '观看历史')}${tab('bookmarks', '我的收藏')}${reserve}${tab('downloads', '我的下载')}</div>`;
}

function renderLibrary() {
  content.innerHTML = `<div class="library-page"><div class="my-heading"><h1>我的</h1></div>
    ${libraryTabsHtml()}
    <div id="library-body" class="lib-viewport"><div class="lib-track"><div class="lib-pane" data-lib-pane="${state.libraryTab}">${libraryBodyHtml()}</div></div></div></div>`;
  hydrateImages();
  if (state.libraryTab === 'downloads' && !swipePrefetchBusy) renderLibraryDownloads();
  if (state.libraryTab === 'reservations' && !swipePrefetchBusy) renderLibraryReservations();
}

/* 切子项只换下半身：tab 栏和它那枚玻璃透镜原地不动。
   整页重画会把 segmented 拆了重建，透镜跟着消失再出现 —— 就是那一下「闪屏」。 */
function paintLibraryBody() {
  const pane = document.querySelector('.lib-pane[data-lib-pane="' + state.libraryTab + '"]');
  if (!pane) { renderLibrary(); return; }
  pane.innerHTML = libraryBodyHtml();
  hydrateImages();
  if (state.libraryTab === 'downloads') renderLibraryDownloads();
  if (state.libraryTab === 'reservations') renderLibraryReservations();
}

/* 我的页分段切换（真页面滑动）：裁剪容器内双页轨道整页横向平移。
   当前页与目标页各占一整屏宽并排，轨道按进度 q 平移，容器 overflow:hidden 裁剪，
   任一时刻只露相邻两页的对应部分，不渐隐、不拼接。气泡由同一 q 驱动
   （seg.progress 线性插值、无弹簧过渡），与页面同速、单调移动不回弹。
   分段栏本身禁用 seg 拖动手势（data-seg-no-gesture），点击与内容横滑是唯二入口，
   杜绝按下吸附弹簧 + 落位再同步的二次回弹。连点只记最后一个目标。 */
let libSwitchBusy = false;
let libSwitchPending = null;
let libAnim = null;
function librarySeg() {
  const bar = document.querySelector('.library-tabs');
  return (bar && window.SegGlass) ? window.SegGlass.handle(bar) : null;
}
function libSetup(next) {
  const viewport = document.getElementById('library-body');
  const track = viewport && viewport.querySelector('.lib-track');
  const curPane = track && track.querySelector('.lib-pane');
  if (!viewport || !track || !curPane) return null;
  const tabs = libraryTabs();
  const from = tabs.indexOf(state.libraryTab), to = tabs.indexOf(next);
  if (from < 0 || to < 0 || from === to) return null;
  const dir = to > from ? 1 : -1;
  const toPane = document.createElement('div');
  toPane.className = 'lib-pane'; toPane.dataset.libPane = next;
  toPane.innerHTML = libraryBodyHtml(next);
  if (dir > 0) track.appendChild(toPane); else track.insertBefore(toPane, curPane);
  const width = viewport.clientWidth || scroll.clientWidth || 360;
  const seg = librarySeg();
  if (seg) seg.setDragging(true);   // 关弹簧过渡，气泡只认 progress 的 q
  const a = { viewport, track, curPane, toPane, from, to, next, dir, width, seg, q: 0,
              hFrom: curPane.offsetHeight, hTo: toPane.offsetHeight, raf: 0 };
  viewport.style.height = a.hFrom + 'px';
  libApply(a, 0);
  hydrateImages();
  return a;
}
function libApply(a, q) {
  a.q = Math.max(0, Math.min(1, q));
  const x = a.dir > 0 ? -a.q * a.width : -(1 - a.q) * a.width;
  a.track.style.transform = `translateX(${x}px)`;
  a.viewport.style.height = (a.hFrom + (a.hTo - a.hFrom) * a.q) + 'px';
  if (a.seg) a.seg.progress(a.from, a.to, a.q);
}
function libTeardown(a, commit) {
  if (a.raf) cancelAnimationFrame(a.raf);
  if (commit) {
    a.curPane.remove();
    state.libraryTab = a.next;
    syncLibraryTabs();
  } else {
    a.toPane.remove();
  }
  a.track.style.transform = '';
  a.viewport.style.height = '';
  if (a.seg) { a.seg.clearHover(); a.seg.sync(false); a.seg.setDragging(false); }
  libAnim = null; libSwitchBusy = false;
  if (commit) {
    if (state.libraryTab === 'downloads') renderLibraryDownloads();
    if (state.libraryTab === 'reservations') renderLibraryReservations();
  }
  const pending = libSwitchPending; libSwitchPending = null;
  if (pending && pending !== state.libraryTab) librarySwitchTo(pending);
}
function libAnimate(a, targetQ, done) {
  const startQ = a.q, t0 = performance.now();
  const dur = Math.max(90, 300 * Math.abs(targetQ - startQ));
  const step = now => {
    if (libAnim !== a) return;
    const t = Math.min(1, (now - t0) / dur);
    const e = 1 - Math.pow(1 - t, 3);   // easeOutCubic，无过冲不回弹
    libApply(a, startQ + (targetQ - startQ) * e);
    if (t < 1) a.raf = requestAnimationFrame(step);
    else done();
  };
  a.raf = requestAnimationFrame(step);
}
function librarySwitchTo(next) {
  if (!next || next === state.libraryTab) return true;
  if (libSwitchBusy) { libSwitchPending = next; return true; }
  if (state.route !== 'library') {
    state.libraryTab = next; syncLibraryTabs(); paintLibraryBody(); return true;
  }
  const a = libSetup(next);
  if (!a) { state.libraryTab = next; syncLibraryTabs(); paintLibraryBody(); return true; }
  libAnim = a; libSwitchBusy = true;
  libAnimate(a, 1, () => libTeardown(a, true));
  return true;
}
/* 我的页内容区横滑跟手：建双页轨道，手指位移即 q，气泡同 q；
   松手提交从当前 q 继续滑完（不重置、不回弹），取消滑回 q=0。
   滑到头（历史右滑/下载左滑）不拦截，交回通用轨道跨底栏。 */
let libSwipe = null;
function librarySwipeStart(dx) {
  if (state.route !== 'library' || libSwitchBusy) return false;
  const tabs = libraryTabs();
  const pos = tabs.indexOf(state.libraryTab);
  const dest = pos + (dx < 0 ? 1 : -1);
  if (pos < 0 || tabs[dest] === undefined) return false;
  const a = libSetup(tabs[dest]);
  if (!a) return false;
  libAnim = a; libSwitchBusy = true; libSwipe = a;
  scroll.style.overflowY = 'hidden'; scroll.style.touchAction = 'none';
  return true;
}
function librarySwipeLay(dx) {
  if (libSwipe) libApply(libSwipe, Math.abs(dx) / libSwipe.width);
}
function librarySwipeEnd(commit) {
  const a = libSwipe; libSwipe = null;
  if (!a) return;
  scroll.style.overflowY = ''; scroll.style.touchAction = '';
  libAnimate(a, commit ? 1 : 0, () => libTeardown(a, commit));
}

function syncLibraryTabs() {
  document.querySelectorAll('[data-library-tab]').forEach(button => {
    const on = button.dataset.libraryTab === state.libraryTab;
    button.classList.toggle('selected', on);
    button.setAttribute('aria-selected', String(on));
  });
}

let libraryDownloadsToken = 0;
const withTimeout = (promise, ms) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('请求超时')), ms))]);
async function renderLibraryDownloads(prefetched) {
  const token = ++libraryDownloadsToken;
  let phone = [], nas = [];
  if (prefetched) { phone = prefetched.phone || []; nas = prefetched.nas || []; }
  else {
    try { phone = asArray(await withTimeout(api('download-list'), 4000)); } catch (error) { phone = []; }
    if (state.account.loggedIn) {
      try { const result = await withTimeout(api('nas-download-list'), 4000); nas = asArray(result.tasks); } catch (error) { nas = []; }
      // 同一账号下在线电脑的下载记录，跟 NAS 任务并排显示
      try { const pc = await withTimeout(api('desktop-download-list'), 4000); nas = nas.concat(asArray(pc.tasks)); } catch (error) { /* 电脑不在线就不显示 */ }
    }
  }
  await loadRemoteJobs();
  if (state.route !== 'library' || state.libraryTab !== 'downloads' || token !== libraryDownloadsToken) return;
  const list = document.getElementById('library-downloads');
  if (!list) return;
  commitDownloadList(list, phone, nas, prefetched ? { noTimer: true } : {});
}

// 把下载列表填进容器并补封面；命中签名守卫时只补图、不重建 DOM（避免滑动落位后「再闪一下」）。
function commitDownloadList(list, phone, nas, opts = {}) {
  const sig = downloadListSignature(phone, nas);
  if (!opts.force && list.dataset.sig === sig) { if (!opts.noTimer) syncDownloadsTimer([...phone, ...nas]); return; }
  list.dataset.sig = sig;
  if (!opts.noTimer) syncDownloadsTimer([...phone, ...nas]);
  if (!opts.noTimer) processForwardTasks(phone, nas);   // 转发模式：NAS 完成自动拉取合并（不阻塞渲染）
  // 只显示当前私密源的任务：五个源共用「私密」这一档，不按 site 分会混在一起
  const visiblePhone = phone.filter(inCurrentSite);
  const phoneTasks = visiblePhone.map(t => Object.assign({}, t, { kind: 'phone' }));
  // 手机转发任务关联的 NAS 任务不在下载页单独显示（由"下载到手机"触发，属内部步骤；主动下载到 NAS 的任务正常显示）
  const forwardNas = new Set(phone.filter(t => t.nasTaskId).map(t => String(t.nasTaskId)));
  const nasTasks = nas.filter(t => !forwardNas.has(String(t.id)) && (!t.source || t.source === contentSource) && inCurrentSiteRemote(t)).map(t => Object.assign({}, t, { kind: (t.kind === 'desktop' || t.kind === 'tv' || t.kind === 'android') ? t.kind : 'nas' }));
  state.deviceTasks = nasTasks.filter(t => t.kind === 'desktop' || t.kind === 'tv' || t.kind === 'android');
  list.innerHTML = renderDownloadList([...phoneTasks, ...nasTasks]);
  hydrateImages();   // 下载封面是 data-cover，必须补 src 才出图（之前缺这步 → 灰块）
  backfillNasCovers(nasTasks);   // 老 NAS 任务后端没存封面：用 seriesId 现拉详情页封面兜底（尽力而为）
}

// NAS 老任务 cover 为空时，用 seriesId 向详情页接口要一次封面，持久化并补到对应行。
// 失败静默（剧集可能下架/风控），不影响列表渲染；已持久化到 localStorage，下次启动直接命中。
const nasCoverBackfill = new Set();
function backfillNasCovers(nasTasks) {
  for (const t of nasTasks) {
    if (t.cover || !t.seriesId) continue;
    const key = String(t.seriesId);
    if (nasCoverBackfill.has(key)) continue;
    nasCoverBackfill.add(key);
    api('detail', { id: key }).then(detail => {
      nasCoverBackfill.delete(key);
      if (!detail || !detail.cover) return;
      rememberTitleCover(t.title, detail.cover);
      const img = content.querySelector(`[data-dl-play-nas="${t.id}"] img[data-cover]`);
      if (img && !img.naturalWidth) {
        img.dataset.cover = detail.cover;
        delete img.dataset.loading;
        loadCoverInto(img);
      }
    }).catch(() => { nasCoverBackfill.delete(key); });
  }
}

// 仅当任务状态真正变化时才重建列表，避免滑动落位后无谓重绘（那一闪）。
function downloadListSignature(phone, nas) {
  // detail 也要进签名：合并阶段百分比会长时间停在同一位数，只有"第 63 集/第 64 集"这类文字在变，
  // 不带上它就轮询不重绘，进度文字定在打开那一刻。
  const red = t => [t.id, t.status, t.percent, t.doneCount, t.totalCount, t.nasTaskId, t.cover, t.detail].map(v => v == null ? '' : v).join('|');
  // 远程传输进度也算进签名：否则 2s 轮询时列表不重绘，传输百分比永远停在打开那一瞬
  const remote = [...remoteJobs.values()]
    .map(j => [j.taskId, j.status, j.percent, j.serverName, j.error].map(v => v == null ? '' : v).join('|'))
    .join(';');
  return [...phone.map(red), ...nas.map(red), remote].join(',');
}

// 下载任务是否仍在进行（手机端 running/pulling；NAS 端 queued/downloading/merging）
function downloadTaskActive(task) {
  return ['queued', 'downloading', 'merging', 'running', 'pulling'].includes(task && task.status);
}

// 转发模式（黄果 + 后端转发）：NAS 下载并逐集转 H.265，手机按集流式拉回 → 本地合并导出 → 删 NAS 原件。
// 防重入：处理中置 forwardProcessing，避免轮询重复触发。
let forwardProcessing = false;
let forwardMissingNas = 0;   // 连续查不到 NAS 任务的次数（刚提交/网络抖动给几次机会）

async function forwardFail(fwd, error) {
  forwardProcessing = true;
  try { await api('download-forward-fail', { id: fwd.id, error }); } catch (ignore) {}
  finally { forwardProcessing = false; }
  refreshCurrentDownloads();
}

/** 收尾：可选的「标注拉不到的集」→ 删 NAS 原件 → 合并导出 */
async function forwardMerge(fwd, skipSeqs) {
  if (forwardProcessing) return false;
  forwardProcessing = true;
  try {
    if (skipSeqs && skipSeqs.length) {
      try { await api('download-forward-partial', { id: fwd.id, missing: skipSeqs }); } catch (ignore) {}
    }
    try { await api('nas-download-cancel', { id: fwd.nasTaskId }); } catch (ignore) {}   // 手机已有成品，NAS 原件删掉
    await api('download-merge', { id: fwd.id });
    return true;
  } catch (error) {
    toast(`合并失败：${error.message}`, true);
    return false;
  } finally {
    forwardProcessing = false;
    refreshCurrentDownloads();
  }
}

async function processForwardTasks(phoneTasks, nasTasks) {
  if (forwardProcessing) return 0;
  const fwd = (phoneTasks || []).find(t => t.status === 'pulling' && t.nasTaskId);
  if (!fwd) return 0;
  const nas = (nasTasks || []).find(t => String(t.id) === String(fwd.nasTaskId));
  if (!nas) {
    // 以前一次查不到就干等，任务从此永远停在「NAS 下载中」。连续几次都没有才判任务被删。
    if (++forwardMissingNas >= 6) { forwardMissingNas = 0; await forwardFail(fwd, 'NAS 任务不存在或已被删除'); }
    return 0;
  }
  forwardMissingNas = 0;
  if (nas.status === 'failed' || nas.status === 'canceled') {
    await forwardFail(fwd, nas.error || 'NAS 下载失败');
    return 0;
  }
  const eps = asArray(fwd.episodes);
  if (!eps.length) return 0;
  const seqAt = i => Number(eps[i] && eps[i].index) || (i + 1);
  const pulled = new Set(asArray(fwd.pulled).map(Number));
  /* 374 没勾「下载完合并」：拉满停在 ready 等手动合并，不自动合 */
  const wantMerge = fwd.mergeAfterDownload !== false;
  // 全部已在手机上（上次合并请求没发出去/失败了）：补触发一次合并即可
  if (pulled.size >= eps.length) { if (wantMerge) await forwardMerge(fwd, null); return 0; }

  forwardProcessing = true;
  let fetched = 0;
  let ready = new Set();
  try {
    // 后端只回复「已下载且已转码完成」的集（done）：转码中的集即使文件在也还是旧 H.264，不能拉
    const info = await api('nas-download-episodes', { id: fwd.nasTaskId });
    ready = new Set(asArray(info && info.episodes).filter(e => e && e.done).map(e => Number(e.index)));
    for (let i = 0; i < eps.length; i++) {
      const seq = seqAt(i);
      if (!ready.has(seq) || pulled.has(seq)) continue;
      // index = 任务内批次序号（落盘 epNNN.mp4），episode = NAS 上的真实集号（拼文件地址）
      await api('download-forward-pull', { id: fwd.id, index: i + 1, episode: seq, nasTaskId: fwd.nasTaskId });
      pulled.add(seq);
      fetched++;
    }
  } catch (error) {
    console.log('[forward] 拉取中断（下一轮按 Range 续传）:', error && error.message);
  } finally {
    forwardProcessing = false;
  }

  const remaining = eps.map((e, i) => seqAt(i)).filter(seq => !pulled.has(seq));
  // NAS 已收工（ready/done）且剩下的集再也拉不到 → 收敛，别把任务永远钉在「NAS 下载中」
  const nasSettled = nas.status === 'ready' || nas.status === 'done';
  if (nasSettled && remaining.length && !remaining.some(seq => ready.has(seq))) {
    if (pulled.size > 0) {
      if (wantMerge) {
        toast(`NAS 有 ${remaining.length} 集未完成，先合并已拉取的 ${pulled.size} 集`);
        await forwardMerge(fwd, remaining);
      } else {
        try { await api('download-forward-partial', { id: fwd.id, missing: remaining }); } catch (ignore) {}
        refreshCurrentDownloads();
      }
    } else {
      await forwardFail(fwd, `NAS 端 ${eps.length} 集全部未完成，无一集可拉取`);
    }
    return fetched;
  }
  if (!fetched) return 0;
  if (pulled.size >= eps.length) {
    if (wantMerge) {
      toast(`已从 NAS 拉取全部 ${eps.length} 集，开始合并`);
      await forwardMerge(fwd, null);
    } else refreshCurrentDownloads();
  } else {
    refreshCurrentDownloads();
  }
  return fetched;
}

// 转发推进不能挂在「下载页渲染」上：页面切走、App 切后台时渲染路径不会跑，
// 任务就永远停在「NAS 下载中」（去玩会儿手机回来，NAS 早下完了手机却不动）。
// 独立 ticker 常驻推进，回前台再补一次；没有转发任务时不打扰 NAS。
let forwardTicker = null;
let forwardTickBusy = false;
async function forwardTick() {
  if (forwardTickBusy || forwardProcessing) return;
  if (!state.account || !state.account.loggedIn) return;
  forwardTickBusy = true;
  try {
    const phone = asArray(await api('download-list'));
    if (!phone.some(t => t.status === 'pulling' && t.nasTaskId)) return;
    let nasTasks;
    try { const result = await api('nas-download-list'); nasTasks = asArray(result.tasks); }
    catch (ignore) { return; }   // 拿不到 NAS 列表不算「任务没了」，下一轮再说（否则断网 24 秒就被判失败）
    await processForwardTasks(phone, nasTasks);
  } catch (error) {
    console.log('[forward] tick 失败:', error && error.message);
  } finally {
    forwardTickBusy = false;
  }
}
function ensureForwardTicker() {
  if (forwardTicker) return;
  forwardTicker = setInterval(() => { forwardTick(); }, 4000);
}
setTimeout(ensureForwardTicker, 5000);

// 有进行中任务则维持 2s 轮询，全部终态则停止；避免反复 stop/start 重置定时器
function syncDownloadsTimer(tasks) {
  const active = tasks.some(downloadTaskActive) || [...remoteJobs.values()].some(job => job && (job.status === 'running' || job.status === 'queued'));
  if (active) {
    if (!downloadsTimer) downloadsTimer = setInterval(() => {
      if (state.route === 'downloads') refreshDownloads(routeToken, true);
      else if (state.route === 'library' && state.libraryTab === 'downloads') renderLibraryDownloads();
      else stopDownloadsTimer();
    }, 2000);
  } else stopDownloadsTimer();
}

// ---- 下载（手机本地 + NAS 后端 + 远程服务器）----
let downloadsTimer = null;
/** 远程传输任务：taskId → 最新一条任务（列表里按下载任务展示状态） */
let remoteJobs = new Map();
async function loadRemoteJobs() {
  try {
    const list = asArray(await withTimeout(api('remote-transfer-list'), 3000));
    const map = new Map();
    for (const job of list) {
      if (job && job.taskId) map.set(String(job.taskId), job);
    }
    remoteJobs = map;
  } catch (error) {
    // 拉不到就沿用上一轮，别让下载列表因为远程状态失败而空掉
  }
  return remoteJobs;
}

function stopDownloadsTimer() { if (downloadsTimer) { clearInterval(downloadsTimer); downloadsTimer = null; } }

function goDownloads() {
  const token = ++routeToken;
  state.previous = { route: state.route };
  state.settingsReturn = { route: state.route };
  setRoute('downloads');
  content.innerHTML = `<div class="settings-page downloads-page"><button type="button" class="listing-back" data-back="1">${icon('back')} 返回设置</button><h1>下载管理</h1><div id="downloads-list"><p class="page-loading">正在加载…</p></div></div>`;
  refreshDownloads(token, true);
}

async function refreshDownloads(token, keepTimer) {
  if (state.route !== 'downloads' || routeToken !== token) { stopDownloadsTimer(); return; }
  let phone = [], nas = [];
  try { phone = await api('download-list'); } catch (error) { phone = []; }
  if (state.account.loggedIn) {
    try { const result = await api('nas-download-list'); nas = asArray(result.tasks); } catch (error) { nas = []; }
    try { const pc = await api('desktop-download-list'); nas = nas.concat(asArray(pc.tasks)); } catch (error) { /* 电脑不在线 */ }
  }
  await loadRemoteJobs();
  if (state.route !== 'downloads' || routeToken !== token) return;
  const list = document.getElementById('downloads-list');
  if (!list) return;
  if (keepTimer) syncDownloadsTimer([...phone, ...nas]);
  processForwardTasks(phone, nas);   // 转发模式：NAS 完成自动拉取合并（不阻塞渲染）
  const phoneTasks = phone.map(t => Object.assign({}, t, { kind: 'phone' }));
  // 手机转发任务关联的 NAS 任务不在下载页单独显示（由"下载到手机"触发，属内部步骤；主动下载到 NAS 的任务正常显示）
  const forwardNas = new Set(phone.filter(t => t.nasTaskId).map(t => String(t.nasTaskId)));
  const nasTasks = nas.filter(t => !forwardNas.has(String(t.id)) && (!t.source || t.source === contentSource)).map(t => Object.assign({}, t, { kind: t.reservationPending ? 'reservation' : (t.kind === 'desktop' || t.kind === 'tv' || t.kind === 'android') ? t.kind : 'nas' }));
  state.deviceTasks = nasTasks.filter(t => t.kind === 'desktop' || t.kind === 'tv' || t.kind === 'android');
  list.innerHTML = renderDownloadList([...phoneTasks, ...nasTasks]);
}

function renderDownloadSection(label, tasks, kind) {
  if (!tasks.length) return '';
  const rows = tasks.map(task => downloadTaskRow(task, kind)).join('');
  return `<h2 class="downloads-section-title">${label}</h2>${rows}`;
}

// 手机/NAS 不单独分类：一个列表，来源以标记显示
function renderDownloadList(tasks) {
  if (!tasks.length) return '<div class="empty-state">还没有下载内容，去详情页点击「下载」吧</div>';
  // 手机任务按剧名归并：同一部剧分多次下载（分批集数）显示为一条，集数合计；
  // 合并按钮取第一个未完成任务（后端合并已是「整剧合并」：一次合并该剧全部分集+已有产物）
  const grouped = [];
  const byTitle = new Map();
  for (const t of tasks) {
    if (t.kind === 'phone') {
      const key = t.title || '';
      if (!byTitle.has(key)) byTitle.set(key, []);
      byTitle.get(key).push(t);
    } else grouped.push(t);
  }
  for (const [title, list] of byTitle) {
    if (list.length === 1) { grouped.push(list[0]); continue; }
    const first = Object.assign({}, list.find(t => t.status !== 'done') || list[0]);
    first.totalCount = list.reduce((s, t) => s + (Number(t.totalCount) || 0), 0);
    first.doneCount = list.reduce((s, t) => s + (Number(t.doneCount) || 0), 0);
    const anyActive = list.some(downloadTaskActive);
    const anyReady = list.some(t => t.status === 'ready' || (t.status === 'failed' && (t.error || '').includes('合并失败')));
    const anyFailed = list.some(t => t.status === 'failed' && !(t.error || '').includes('合并失败'));
    first.status = anyActive ? 'running' : (anyReady ? 'ready' : (anyFailed ? 'failed' : 'done'));
    first.percent = list.reduce((s, t) => s + (Number(t.percent) || 0), 0) / list.length;
    if (!anyActive && anyReady) first.detail = `已下载 ${first.doneCount} 集，待合并`;
    first.children = list;
    grouped.push(first);
  }
  const rows = grouped.map(task => downloadTaskRow(task, task.kind || (task.nas ? 'nas' : 'phone'))).join('');
  return `<div class="downloads-list">${rows}</div>`;
}

// title→cover 兜底缓存：NAS 老任务后端没存封面，用用户浏览过的详情页封面兜底。
// 之前是会话内 Map，App 一重启就清空，老 NAS 任务重启后必灰块；现持久化到 localStorage，
// 下载/浏览过详情页的剧，重启后 NAS 行仍能按剧名找回封面。
const TITLE_COVERS_KEY = 'veyra-title-covers';
let titleCovers = null;
function loadTitleCovers() {
  if (titleCovers) return titleCovers;
  try { titleCovers = new Map(Object.entries(JSON.parse(localStorage.getItem(TITLE_COVERS_KEY) || '{}'))); }
  catch { titleCovers = new Map(); }
  return titleCovers;
}
/* 详情接口封面常是带时效签名的 HEIC（reading-sign…~tplv-noop.heic），WebView 解不了、
   签名过期还 403；换成站内列表的 JPEG 模板（与原生 HongguoApi.normalizeCover 同规则）。
   收藏/历史存量里已躺着的坏 URL 靠渲染时归一化自愈（与 Pad 同款）。 */
function normalizeCoverUrl(url) {
  const text = String(url || '');
  const m = text.match(/^https:\/\/(p\d+)-reading-sign\.fqnovelpic\.com(\/.*)$/);
  if (!m) return text;
  const path = m[2].split('?')[0].replace(/~tplv-[^/]*$/, '~tplv-shrink:640:0.image');
  return 'https://' + m[1] + '-novel.byteimg.com' + path;
}
function rememberTitleCover(title, cover) {
  if (!title || !cover) return;
  cover = normalizeCoverUrl(cover);
  const map = loadTitleCovers();
  const key = String(title);
  const old = map.get(key);
  if (old && !(old.indexOf('.heic') >= 0 && cover.indexOf('.heic') < 0)) return;
  map.set(key, String(cover));
  if (map.size > 400) map.delete(map.keys().next().value);   // 限容量，防 localStorage 超限
  try { localStorage.setItem(TITLE_COVERS_KEY, JSON.stringify(Object.fromEntries(map))); } catch (ignore) { }
}
/* 统一的封面兜底（v0.31.118）：继续观看/观看历史/下载卡片共用。
   顺序：按剧名记下的好封面 > 自己的 cover > 当前已加载列表按 id/剧名找。
   v0.31.117 曾把 item.cover 放第一，本地 v5 链路后它是「非空但加载不出来」的坏 URL，
   盖掉了剧名映射里的好封面 —— 历史/续播全是灰块。v0.31.118 把可靠来源提到前面。
   老记录若映射里没有，等用户重新点进一次详情（rememberTitleCover 写入）后自动补上。 */
/* 详情封面的可靠值（v0.31.118）：点进来那张卡片封面 > 按剧名记下的封面 > 传入的 cover。
   本地 v5 链路下 detail/历史接口带回的 cover 常是「非空但加载不出来」的坏 URL，
   不能让它盖掉用户点进来时看到的好封面。详情页渲染、记住封面、写历史都走这里，
   三处口径一致，titleCovers 里才不会存进坏 URL。函数声明提升，放哪都能调。 */
function reliableDetailCover(data) {
  if (!data) return '';
  const title = String(data.title || '');
  const card = state.sourceItem && String(state.sourceItem.id) === String(data.id) ? state.sourceItem.cover : '';
  const byTitle = title ? loadTitleCovers().get(title) : '';
  return normalizeCoverUrl(card || byTitle || data.cover || '');
}
function coverFor(item) {
  if (!item) return '';
  const title = String(item.title || '');
  /* v0.31.118 修复：继续观看/观看历史里的 cover，是播放器写历史时从详情页 detail.cover
     存下来的。本地 v5 链路后这个 URL 常是「非空但加载不出来」的坏值（签名过期/占位路径），
     和详情页此前那个病根完全一样 —— 只要 item.cover 非空就直接返回，坏 URL 盖掉了
     用户当初点进来那张卡片上的好封面。详情页已经在 renderDetail 里修过，这里把同样的
     「按剧名记下的好封面优先」补到列表卡片：进详情时 rememberTitleCover 存的是列表卡片
     封面（验证过能显示的那张），必须排在可能坏掉的 item.cover 前面。 */
  const remembered = title ? loadTitleCovers().get(title) : '';
  if (remembered && remembered.indexOf('.heic') < 0) return normalizeCoverUrl(remembered);
  if (item.cover && String(item.cover).indexOf('.heic') < 0) return normalizeCoverUrl(item.cover);
  /* 续播是从「继续观看」直接进播放器的，没路过详情页，映射里可能还没有。
     再从当前已加载的各列表按 id / 剧名找一次——首页、分类、搜索、片单里
     只要这部剧露过脸就有封面。找到了顺手记下，下次启动直接命中。 */
  const home = state.home || {};
  const pools = [home.featured, home.homepageRecommend, home.homepageNewest,
    home.recommend && home.recommend.items, home.newest && home.newest.items,
    state.category && state.category.items, state.search && state.search.items,
    state.listing && state.listing.items, state.library && state.library.bookmarks].flatMap(asArray);
  const match = pools.find(x => x && String(x.id) === String(item.id))
    || (title ? pools.find(x => x && String(x.title) === title) : null);
  const found = match && match.cover ? normalizeCoverUrl(match.cover) : '';
  if (found && title) rememberTitleCover(title, found);
  /* 池子也没有时退回归一化后的原值（HEIC 换 JPEG 模板后多半能出图） */
  return found || normalizeCoverUrl(remembered || item.cover || '');
}
function coverForTask(task) {
  return coverFor(task);
}

function downloadTaskRow(task, kind) {
  // NAS 任务的状态是 queued/downloading/merging，不是 'running'；
  // 以前只认 'running'，NAS 合并中会被当成"已结束"，按钮和状态文案全错。
  const running = downloadTaskActive(task);
  const merging = task.status === 'merging';
  const statusText = downloadStatusText(task, kind);
  // 下载行来源：本机 / NAS / 同一账号下在线设备（电脑、电视、另一台手机）
  const remoteKind = kind === 'desktop' || kind === 'tv' || kind === 'android';
  const deviceLabel = kind === 'desktop' ? '电脑' : kind === 'tv' ? '电视' : '手机';
  const sourceBadge = kind === 'reservation'
    ? `<span class="dl-source-badge nas">${esc(task.downloadTargetName || '预约下载')}</span>`
    : kind === 'nas'
    ? '<span class="dl-source-badge nas">NAS</span>'
    : remoteKind
      ? `<span class="dl-source-badge ${kind}">${deviceLabel} · ${esc(task.deviceName || '在线')}</span>`
      : '<span class="dl-source-badge phone">手机</span>';
  // 远程传输（手机下载 → SMB/WebDAV/FTP）：一部剧只有一条最新记录，直接挂在下载行上显示
  const remoteJob = kind === 'phone' ? remoteJobs.get(String(task.id)) : null;
  const remoteText = remoteJobText(remoteJob);
  const remoteBusy = !!(remoteJob && (remoteJob.status === 'running' || remoteJob.status === 'queued'));
  const canTransfer = kind === 'phone' && !running && !remoteBusy
    && (task.status === 'done' || task.status === 'ready' || task.status === 'failed');
  const transferBtn = canTransfer
    ? `<button type="button" class="dl-cancel dl-transfer" data-dl-transfer="${esc(task.id)}">${remoteJob && remoteJob.status === 'failed' ? '重传' : '传到服务器'}</button>` : '';
  const transferCancel = remoteJob && (remoteJob.status === 'running' || remoteJob.status === 'queued')
    ? `<button type="button" class="dl-cancel" data-dl-transfer-cancel="${esc(remoteJob.id)}">取消传输</button>` : '';
  // 直写导出后 output 是 file:// 路径（不再走 MediaStore 的 content://），两者都按「已保存」展示
  const output = task.output && (task.output.startsWith('content://') || task.output.startsWith('file://')) ? '已保存到系统下载目录' : task.output || '';
  // 合并中不给取消：后端删任务会把分集目录整个 rm，正在被 ffmpeg 读的文件会中途消失
  const cancelBtn = kind === 'reservation' && task.status === 'reservation_pending' ? `<button type="button" class="dl-cancel" data-dl-reserve-cancel="${esc(task.seriesId || '')}" data-dl-reserve-source="${esc(task.source || 'hongguo')}">取消预约下载</button>` : running && !merging ? `<button type="button" class="dl-cancel" data-dl-cancel="${kind}" data-dl-id="${esc(task.id)}" data-dl-nas="${esc(task.nasTaskId || '')}">取消</button>` : '';
  const retryBtn = !running && kind === 'phone' && (task.status === 'failed' || task.status === 'canceled') && !(task.error || '').includes('合并失败')
    ? `<button type="button" class="dl-cancel dl-retry" data-dl-retry="phone" data-dl-id="${esc(task.id)}">重试</button>` : '';
  const failedList = task.failedEpisodes || [];
  // 来源标识（红果 App 源 / 网页源保底）来自后端 ready detail，前端直接展示
  const srcNote = task.detail && task.detail.includes('（') ? ((task.detail.match(/（([^）]*)）/) || [])[1] || '') : '';
  // NAS 任务部分失败：ready（下载完成）或 failed（重启中断/失败）都可只重下失败集，已下载分集保留不动
  // 下载途中也能只补失败集：后端会先把当前这一轮停下来，再只重下失败的那些集
  const canRetryFailed = task.status === 'ready' || task.status === 'downloading'
    || (task.status === 'failed' && !(task.error || '').includes('合并失败'));
  const retryFailedBtn = !running && kind === 'nas' && canRetryFailed && failedList.length > 0
    ? `<button type="button" class="dl-cancel dl-retry" data-dl-retry-failed="nas" data-dl-id="${esc(task.id)}">重试失败${failedList.length}集</button>` : '';
  // 手动合并：下载完成（ready，含部分失败）或合并失败（分集保留）时显示合并按钮，等用户点合并才合并
  const mergeBtn = !running && !remoteKind && (task.status === 'ready' || ((task.status === 'failed' || task.status === 'done') && (task.error || '').includes('合并失败')))
    ? `<button type="button" class="dl-cancel dl-retry" data-dl-merge="${kind}" data-dl-id="${esc(task.id)}">合并</button>` : '';
  const deleteBtn = kind !== 'reservation' && !running && !remoteKind ? `<button type="button" class="dl-cancel" data-dl-delete="${kind}" data-dl-id="${esc(task.id)}"${task.children && task.children.length > 1 ? ` data-dl-siblings="${esc(task.children.map(c => c.id).join(','))}"` : ''}>删除</button>` : '';
  const failedInfo = failedList.length > 0
    ? `<span class="dl-error" data-dl-copy="${esc(task.id)}" data-dl-log="${esc('失败集: ' + failedList.map(f => '第' + f.index + '集(' + (f.error || '') + ')').join('；'))}" title="点击复制失败明细">失败 ${failedList.length} 集：${esc(failedList.slice(0, 3).map(f => '第' + f.index + '集').join('、'))}${failedList.length > 3 ? ' 等' : ''}</span>` : '';
  const errLog = task.error || task.debug || '';
  const errBlock = errLog
    ? `<span class="dl-error" data-dl-copy="${esc(task.id)}" data-dl-log="${esc(errLog.replace(/\n/g, '\\n'))}" title="点击复制全部日志">${task.error ? task.error.split('\n').slice(0, 4).map(esc).join('<br>') : '<span class="dl-log-link">复制合并日志</span>'}</span>` : '';
  const detailText = (task.detail || '').trim();
  // 进行中的任务把后端给的阶段文字原样透出来（"按多数派转码音轨 第 63 集"、"音频整轨重编码 42%"），
  // 跟 WebUI 里看到的一致；合并阶段这段直接占 meta 行，不重复挂 hint。
  const detailHint = detailText && !merging && (running || /片/.test(detailText))
    ? ` · <span class="dl-detail-hint">${esc(detailText)}</span>` : '';
  // meta 中段：合并中显示后端阶段；下载中留空（阶段文字由 detailHint 出），避免出现「·  ·」
  const metaMid = merging
    ? (detailText || '合并中')
    : (task.doneCount === task.totalCount && !running ? '已下载全部集' : (failedList.length ? `失败 ${failedList.length} 集` : ''));
  const playAttr = kind === 'nas' ? 'data-dl-play-nas' : remoteKind ? 'data-dl-play-device' : 'data-dl-play';
  const playHint = kind === 'nas' ? '播放 NAS 成品' : remoteKind ? `播放${deviceLabel}上的成品` : '本地播放';
  const playTile = kind === 'reservation'
    ? `<span class="download-cover"><span class="poster loading"><span class="poster-letter">${esc(String(task.title || '影').slice(0, 1))}</span><img data-cover="${esc(coverForTask(task))}" alt=""></span><span class="download-cover-hint">等待上线</span></span>`
    : `<button type="button" class="download-cover" ${playAttr}="${esc(task.id)}" aria-label="${playHint}《${esc(task.title || '未知剧集')}》">
    <span class="poster loading"><span class="poster-letter">${esc(String(task.title || '影').slice(0, 1))}</span><img data-cover="${esc(coverForTask(task))}" alt=""></span>
    <span class="download-cover-hint">${playHint}</span></button>`;
  return `<div class="download-card">${playTile}<div class="download-task">
    <div class="download-task-head"><strong>${esc(task.title || '未知剧集')}</strong></div>
    <div class="download-task-meta">${sourceBadge}<span class="dl-status ${running ? 'is-running' : ''}">${statusText}</span><span class="dl-meta-rest">${kind === 'reservation' ? esc(task.detail || '') : `${task.doneCount}/${task.totalCount} 集`}${metaMid ? ` · ${esc(metaMid)}` : ''}${srcNote ? ` · <b class="dl-src-note">${esc(srcNote)}</b>` : ''}${detailHint}${remoteText ? ` · <span class="dl-remote-note ${remoteJob.status}">${esc(remoteText)}</span>` : ''}</span></div>
    <div class="download-track"><i style="width:${Math.max(0, Math.min(100, Number(task.percent) || 0))}%"></i></div>
    <div class="download-task-foot">${output ? `<span class="dl-output">${esc(output)}</span>` : ''}${failedInfo}${errBlock}${transferBtn}${transferCancel}${mergeBtn}${retryFailedBtn}${retryBtn}${cancelBtn}${deleteBtn}</div>
  </div></div>`;
}

/** 远程传输状态文案（没有任务就返回空串，行里不显示） */
function remoteJobText(job) {
  if (!job) return '';
  const name = job.serverName || '远程服务器';
  if (job.status === 'running' || job.status === 'queued') return `传输到 ${name} ${Number(job.percent) || 0}%`;
  if (job.status === 'done') return `已传到 ${name}`;
  if (job.status === 'failed') return `传输失败：${job.error || '未知错误'}`;
  if (job.status === 'canceled') return '传输已取消';
  return '';
}

function downloadStatusText(task, kind) {
  if (task.status === 'reservation_pending') return '预约下载 · 等待上线';
  if (task.status === 'reservation_failed') return '预约下载失败';
  const failedCount = (task.failedEpisodes || []).length;
  if (task.status === 'pulling') {
    const d = task.detail || '';
    if (d.includes('拉取')) return d.replace(/已从 NAS /, '从 NAS ');
    return 'NAS 下载中 · 转 H.265';
  }
  // NAS 端合并：状态码直接就是 merging，具体在做什么看 detail（逐集转码 / 音频整轨重编码 / 校验）
  if (task.status === 'merging') return '合并中';
  if (task.status === 'queued') return '排队中';
  if (task.status === 'ready') return failedCount > 0 ? `已下载 · 失败${failedCount}集` : '已下载 · 待合并';
  if (task.status === 'done') {
    if (kind === 'nas') return '已下载 · 已合并';
    if ((task.detail || '').includes('已合并')) return '已下载 · 已合并';
    return '已下载';
  }
  if (task.status === 'failed') return failedCount > 0 ? `失败 · 可重试${failedCount}集` : '失败';
  if (task.status === 'canceled') return '已取消';
  const detail = task.detail || '';
  if (detail.includes('保存')) return '保存到手机';
  // 下载进度优先：单集"第 X 集处理中/取流合并"或"第 X/Y 集"都是下载阶段，不算整任务合并
  const m = detail.match(/第\s*(\d+)\s*\/\s*(\d+)/);
  if (m) return `下载中 ${m[1]}/${m[2]}`;
  if (/第\s*\d+\s*集/.test(detail) && detail.includes('合并')) return '下载中 · 取流合并';
  if (detail.includes('待合并')) return '待合并';
  if (detail.includes('合并')) return '合并中';
  return '下载中';
}

// ---- 下载弹层：详情页"下载" → 选集（全选/取消全选）→ 点"下载" → 选手机/NAS → 提交 ----
let downloadMode = null;          // 'episodes' | 'target' | 'parsing'
const downloadSelection = new Set();
let downloadParsing = false;
/* 374 预约下载：未上线详情点下载=预约下载全集不选集，后端每小时监控
   上线后自动下载。两勾选：下载完合并 / 合并完删除分集（后者依赖前者）。 */
let downloadReservation = false;
let dlMergeAfter = false;
let dlDeleteAfterMerge = false;
function dlMergeChoiceHtml(note) {
  return `<div class="dl-merge-choice">
    ${note ? `<p class="dl-merge-note">${esc(note)}</p>` : ''}
    <label class="dl-merge-row"><input type="checkbox" data-dl-merge-after="1" ${dlMergeAfter ? 'checked' : ''}><span>下载完合并</span></label>
    <label class="dl-merge-row${dlMergeAfter ? '' : ' disabled'}"><input type="checkbox" data-dl-delete-after="1" ${dlDeleteAfterMerge ? 'checked' : ''} ${dlMergeAfter ? '' : 'disabled'}><span>合并完删除分集</span></label>
  </div>`;
}
function dlMergeFlags() {
  return { mergeAfterDownload: !!dlMergeAfter,
    deleteEpisodesAfterMerge: !!(dlMergeAfter && dlDeleteAfterMerge) };
}

function showDownloadSheet() {
  if (!state.detail) return;
  const episodes = asArray(state.detail.episodes);
  /* 374 未上线（无可播分集）下载按钮可点：预约下载全集，不选集，
     直接选目标；私密源没有预约链路，保持原提示。 */
  downloadReservation = !episodes.length && !privateMode();
  if (!episodes.length && !downloadReservation) { toast('该内容暂无可选集', true); return; }
  downloadMode = downloadReservation ? 'target' : 'episodes';
  downloadSelection.clear();
  downloadParsing = false;
  downloadOverlay.hidden = false;
  /* 弹层是 #app 上的绝对定位层，底下的详情页仍在 #scroll 里。
     不锁住 #scroll 的话，手指在弹层里往下拖，滚动链会传给详情页：
     详情被滚走、弹层原地浮着 —— 看着就是「弹窗没关、剧却翻页了」。 */
  scroll.style.overflow = 'hidden';
  updateBackEnabled();
  // 先强制拉服务端最新角色（管理员/NAS 下载鉴权），再渲染弹层
  if (state.account.loggedIn) {
    api('refresh-account').then(fresh => { if (fresh && fresh.role) setAccount(fresh); }).catch(() => {});
  }
  renderDownloadSheet();
}

function hideDownloadSheet() {
  downloadOverlay.hidden = true;
  downloadParsing = false;
  scroll.style.removeProperty('overflow');
  updateBackEnabled();
}

var targetDevices = null;
var targetDeviceKind = 'device';
var manageDeviceId = '';

let downloadGridScroll = 0;   // 选集网格的滚动位置，跨重绘保留

function renderDownloadSheet() {
  const sheet = document.getElementById('download-sheet');
  if (!sheet) return;
  const prevGrid = sheet.querySelector('.download-sheet-grid');
  if (prevGrid) downloadGridScroll = prevGrid.scrollTop;
  const episodes = asArray(state.detail.episodes);
  if (downloadMode === 'parsing') {
    sheet.innerHTML = `<p class="download-parsing">正在解析播放地址…<br><small>需要逐集解析，请稍候</small></p>`;
    return;
  }
  if (downloadMode === 'target') {
    const isAdmin = state.account.role === 'admin';
    // 「调试」只在私密（黄果）模式给：那条链路才是 m3u8 → ts 分片 → 本地合并，
    // 也只有它能保留 TS/KEY 给开发者复现黑屏。公开模式没有分片可留。
    const canDebug = privateMode();
    // 没进过设置页时 remoteServers 还是 null：这里补拉一次再重画，
    // 否则配好的服务器会被误判成「还没配置」，点进去还是空列表。
    if (remoteServers === null) {
      loadRemoteServers(true).then(() => { if (downloadMode === 'target') renderDownloadSheet(); }).catch(() => {});
    }
    sheet.innerHTML = `${downloadReservation ? '<p class="dl-reserve-note">预约下载全集 · 上线后自动下载（后端每小时监控，需保持后端在线）</p>' : ''}<div class="download-pick">
      <button type="button" class="download-pick-option" data-dl-pick="phone"><strong>下载到手机</strong></button>
      <button type="button" class="download-pick-option" data-dl-pick="nas" ${isAdmin ? '' : 'disabled'}><strong>下载到 NAS</strong>${isAdmin ? '' : '<small>仅管理员可用</small>'}</button>
      <button type="button" class="download-pick-option" data-dl-pick="desktop"><strong>下载到电脑</strong></button>
      <button type="button" class="download-pick-option" data-dl-pick="device"><strong>下载到其他设备</strong></button>
      <button type="button" class="download-pick-option" data-dl-pick="remote"><strong>下载到远程服务器</strong></button>
      ${canDebug && !downloadReservation ? '<button type="button" class="download-pick-option" data-dl-pick="phone-debug"><strong>下载到手机（调试）</strong><small>保留 TS 与 Key，不自动合并，导出调试包</small></button>' : ''}
    </div>${dlMergeChoiceHtml('远程服务器不支持合并勾选（内部合并后上传）')}`;
    return;
  }
  if (downloadMode === 'device') {
    /* 374 电视剔除：TV/老 TV 不出现下载目标 */
    const list = asArray(targetDevices).filter(d => (targetDeviceKind === 'desktop'
      ? String(d.platform) === 'desktop'
      : (String(d.platform) !== 'desktop' && String(d.platform) !== 'tv')));
    sheet.innerHTML = (list.length
      ? `<div class="download-pick">${list.map(d => `<div class="dl-device-row">
          <button type="button" class="download-pick-option" data-dl-device="${esc(d.id)}"><strong>${esc(d.name || '未命名设备')}${d.platform === 'desktop' ? (d.os === 'linux' ? ' · Linux' : d.os === 'win32' ? ' · Windows' : ' · 电脑') : ''}</strong><small>${d.online ? '在线' : '离线 · 上线后自动开始'}</small></button>
          <button type="button" class="dl-device-menu" data-dl-device-menu="${esc(d.id)}" aria-label="管理这台设备">⋯</button>
        </div>`).join('')}</div>`
      : `<p class="download-parsing">没有在线的${targetDeviceKind === 'desktop' ? '电脑' : '其他设备'}<br><small>在另一端登录同一账号并保持在线</small></p>`)
      + `<div class="download-sheet-buttons"><button type="button" class="dl-secondary" data-dl-back-target="1">返回</button></div>`;
    return;
  }
  if (downloadMode === 'device-manage') {
    const d = asArray(targetDevices).find(item => String(item.id) === String(manageDeviceId)) || {};
    sheet.innerHTML = `<div class="dl-manage">
      <h3>${esc(d.name || '未命名设备')}</h3>
      <p class="dl-manage-sub">${esc(d.model || '')}${d.online ? ' · 在线' : ' · 离线'}</p>
      <label class="dl-field"><span>设备名</span><input id="dl-device-name" class="settings-input" type="text" maxlength="24" value="${esc(d.name || '')}" autocomplete="off"></label>
      <div class="download-sheet-buttons"><button type="button" class="dl-secondary" data-dl-manage-back="1">返回</button><button type="button" class="dl-primary" data-dl-rename="1">保存名字</button></div>
      <div class="dl-danger-block">
        <strong>移除这台设备</strong>
        <p>移除后它会退出登录，重新登录前收不到任何下载指令。需要输入验证器里的 6 位动态码。</p>
        <label class="dl-field"><span>动态码</span><input id="dl-device-code" class="settings-input" type="text" inputmode="numeric" maxlength="6" placeholder="000000" autocomplete="off"></label>
        <button type="button" class="dl-danger" data-dl-revoke="1">移除设备</button>
      </div>
    </div>`;
    return;
  }
  if (downloadMode === 'remote') {
    const servers = asArray(remoteServers);
    sheet.innerHTML = `<p class="dl-merge-note">远程服务器不支持合并勾选（内部合并后上传）</p><div class="download-pick">${servers.map(s => `<button type="button" class="download-pick-option" data-dl-remote="${esc(s.id)}"><strong>${esc(s.name)}</strong><small>${esc(s.typeName)} · ${esc(s.address)}</small></button>`).join('')}</div>
      <div class="download-sheet-buttons"><button type="button" class="dl-secondary" data-dl-back-target="1">返回</button></div>`;
    return;
  }
  const all = episodes.map(ep => Number(ep.number) || 0);
  const checked = all.filter(n => downloadSelection.has(n)).length;
  const allSelected = all.length && checked === all.length;
  sheet.innerHTML = `<div class="download-sheet-toolbar"><button type="button" class="dl-secondary" data-dl-all="1">${allSelected ? '取消全选' : '全选'}</button><span data-dl-count>已选 ${checked}/${all.length} 集</span></div>
    <div class="download-sheet-grid">${episodes.map(ep => {
      const n = Number(ep.number) || 0;
      return `<label class="dl-ep ${downloadSelection.has(n) ? 'checked' : ''}" data-dl-ep="${n}"><span>${n}</span></label>`;
    }).join('')}</div>
    <div class="download-sheet-buttons"><button type="button" class="dl-secondary" data-dl-back="1">取消</button><button type="button" class="dl-primary" data-dl-confirm="1" ${checked ? '' : 'disabled'}>下载 ${checked ? checked + ' 集' : ''}</button></div>`;
  // 列表刚重建时还没有布局高度，直接设 scrollTop 会被夹成 0，等一帧再恢复
  const gridNow = sheet.querySelector('.download-sheet-grid');
  if (gridNow && downloadGridScroll > 0) {
    requestAnimationFrame(() => { gridNow.scrollTop = downloadGridScroll; });
  }
}

/** 只刷「已选 X/Y」和下载按钮状态，不重建列表 DOM。
 *  整块重绘会把 .download-sheet-grid 的滚动位置清零：一季几十集时，
 *  用户滑到第 80 集点一下选中，界面立刻弹回最前面，等于白滑。 */
function syncDownloadSheetSelection() {
  const episodes = asArray(state.detail && state.detail.episodes);
  const total = episodes.length;
  let checked = 0;
  for (const ep of episodes) if (downloadSelection.has(Number(ep.number) || 0)) checked++;
  const count = document.querySelector('#download-sheet [data-dl-count]');
  if (count) count.textContent = `已选 ${checked}/${total} 集`;
  const confirm = document.querySelector('#download-sheet [data-dl-confirm]');
  if (confirm) {
    confirm.disabled = checked === 0;
    confirm.textContent = checked ? `下载 ${checked} 集` : '下载';
  }
  const allBtn = document.querySelector('#download-sheet [data-dl-all]');
  if (allBtn) allBtn.textContent = total && checked === total ? '取消全选' : '全选';
}

async function resolveEpisodesForDownload(episodes) {
  const resolved = [];
  const detailEpisodes = asArray(state.detail.episodes);
  const hgJobs = [];
  for (const n of episodes) {
    if (privateMode()) {
      // 黄果源：选集列表的 url 只是剧集页面地址，不能直接用；分集是 m3u8 流，
      // 由 APK 本地拉 m3u8/分片（走后端代理同播放链路）并用本地 ffmpeg 封装 mp4，不依赖后端转码
      hgJobs.push({ n, p: api('episode', { id: state.detail.id, episode: n }) });
      continue;
    }
    const meta = detailEpisodes.find(ep => Number(ep.number) === n);
    if (meta && meta.url) { resolved.push({ index: n, url: meta.url, key: '' }); continue; }
    let data;
    try {
      data = await api('episode', { id: state.detail.id, episode: n });
    } catch (error) {
      throw new Error(`第 ${n} 集播放地址解析失败：${error.message || '未知错误'}`);
    }
    const source = String(data && data.source || '');
    if (!/^https?:\/\//i.test(source)) {
      throw new Error(`第 ${n} 集没有拿到有效的播放地址（${source.slice(0, 40) || '为空'}），请稍后重试`);
    }
    resolved.push({ index: n, url: source, key: data.key || '' });
  }
  for (const j of hgJobs) {
    let data;
    try { data = await j.p; } catch (error) { throw new Error(`第 ${j.n} 集播放地址解析失败：${error.message || '未知错误'}`); }
    const source = String(data && data.source || '');
    if (!/^https?:\/\//i.test(source)) throw new Error(`第 ${j.n} 集没有拿到有效的播放地址（${source.slice(0, 40) || '为空'}），请稍后重试`);
    resolved.push({ index: j.n, url: source, key: '' });
  }
  if (!resolved.length) throw new Error('没有可下载的分集');
  const bad = resolved.find(r => !/^https?:\/\//i.test(String(r.url || '')));
  if (bad) throw new Error(`第 ${bad.index} 集播放地址无效，已取消提交`);
  return resolved;
}

// 转发模式（黄果 + 后端转发）：「下载到手机」不再由手机下分片，而是让 NAS 全权下载并转 H.265，
// 手机只按集把成品流式拉回来。这里只负责提交任务，拉取由 processForwardTasks 轮询完成。
async function startNasForwardDownload(episodes) {
  const detail = state.detail || {};
  const seriesId = String(detail.seriesId || detail.id || '');
  if (!seriesId) throw new Error('缺少剧集 id，无法提交 NAS 下载');
  const created = await api('nas-download-start', {
    source: 'huangguo', site: currentSiteId(), title: detail.title,
    seriesId, episodes, cover: detail.cover || '',
  });
  const nasTaskId = String((created && created.task && created.task.id) || (created && created.id) || '');
  if (!nasTaskId) throw new Error('NAS 未返回任务 id，请确认后端已更新');
  await api('download-forward-prepare', {
    title: detail.title,
    episodes: asArray(episodes).map(Number).filter(n => n > 0),
    nasTaskId,
    ...dlMergeFlags(),
  });
  return nasTaskId;
}

/* 374 预约下载提交：全集不选集，目标交给后端每小时监控上线后下发 */
async function submitReservationDownload(target, remoteId) {
  if (!state.account.loggedIn) { toast('预约下载需要登录并连接后端（后端每小时监控上线）', true); return; }
  const detail = state.detail || {};
  let dlTarget = null;
  if (target === 'phone') dlTarget = { kind: 'self' };
  else if (target === 'nas') {
    try { const fresh = await api('refresh-account'); if (fresh && fresh.role) setAccount(fresh); } catch (ignore) {}
    if (state.account.role !== 'admin') { toast('仅管理员可下载到 NAS', true); return; }
    dlTarget = { kind: 'nas' };
  } else if (target === 'device') dlTarget = { kind: 'device', deviceId: String(remoteId || '') };
  else if (target === 'remote') dlTarget = { kind: 'storage', storageLocalId: String(remoteId || '') };
  if (!dlTarget) return;
  const flags = target === 'remote'
    ? { mergeAfterDownload: false, deleteEpisodesAfterMerge: false } : dlMergeFlags();
  try {
    const result = await api('reservation-download', {
      id: String(detail.seriesId || detail.id || ''), source: contentSource,
      title: detail.title || '', cover: detail.cover || '',
      ...reservationMeta(detail), target: dlTarget, ...flags,
    });
    if (result && result.items) state.reservationItems = mergeReservationItems(result.items);
    setReserved(String(detail.id), contentSource, true);
    hideDownloadSheet();
    nativeToast((result && result.message) || '已预约下载全集，上线后自动下载');
  } catch (error) {
    toast(`预约下载失败：${error.message}`, true);
  }
}

async function submitDownloadTo(target, remoteId) {
  if (downloadParsing) return;
  if (downloadReservation) { await submitReservationDownload(target, remoteId); return; }
  if (target === 'nas') {
    if (!state.account.loggedIn) { toast('请先登录账号', true); return; }
    // 提交前再强制拉一次最新角色，避免本地缓存陈旧误判非管理员
    try { const fresh = await api('refresh-account'); if (fresh && fresh.role) setAccount(fresh); } catch (ignore) {}
    if (state.account.role !== 'admin') { toast('仅管理员可下载到 NAS', true); return; }
  }
  if (target === 'remote' && !remoteId) { toast('请选择要传到哪台服务器', true); return; }
  const episodes = asArray(state.detail.episodes).map(ep => Number(ep.number) || 0).filter(n => downloadSelection.has(n));
  if (!episodes.length) { toast('请先选择集数', true); return; }
  downloadParsing = true;
  downloadMode = 'parsing';
  renderDownloadSheet();
  try {
    if (target === 'device') {
      const sourceNow = String(state.detail.source || contentSource) === 'huangguo' ? 'huangguo' : 'hongguo';
      await api('download-dispatch', {
        source: sourceNow,
        title: state.detail.title,
        seriesId: String(state.detail.seriesId || state.detail.id),
        cover: state.detail.cover || '',
        episodes,
        kind: 'device',
        deviceId: String(remoteId || ''),
        ...dlMergeFlags(),
      });
      hideDownloadSheet();
      nativeToast('已推送到设备，马上开始下载');
      return;
    }
    if (target === 'nas') {
      // NAS 自主解析：只推 seriesId/title/集数，由后端调红果 App 接口取流（最高画质档）
      await api('nas-download-start', { source: contentSource, site: privateMode() ? currentSiteId() : '', title: state.detail.title, seriesId: String(state.detail.seriesId || state.detail.id), episodes, cover: state.detail.cover || '', ...dlMergeFlags() });
      nativeToast(`已提交 NAS 下载任务（${episodes.length} 集）`);
    } else {
      // 下载到手机 / 下载到远程服务器。
      // 判定依据优先级：① 当前详情页实际内容源（detail.source，与详情/播放完全一致，杜绝全局模式脱节）；
      // ② 实时问原生端 content-status；③ 全局 contentSource。
      let sourceNow = String(state.detail?.source || '');
      if (sourceNow !== 'huangguo' && sourceNow !== 'hongguo') {
        try { const fresh = await api('content-status'); if (fresh && fresh.source) sourceNow = fresh.source; } catch (ignore) {}
        if (sourceNow !== 'huangguo' && sourceNow !== 'hongguo') sourceNow = contentSource;
      }
      // 下载到手机的两种链路：
      //  ① 黄果 + 后端转发（proxyMode=3）：NAS 全权下载 + 转 H.265 → 手机流式拉取成品分集 → 本地合并导出。
      //     手机不解析 m3u8、不下分片、不解密、不转码，只收文件（这正是"转发"该有的样子）。
      //  ② 直连 / 仅代理，或红果：手机本地拉 m3u8/分片并合并（保持原样，一条链路都不动）。
      let proxyModeNow = Number(state.proxyMode) || 3;
      try { const pmv = await api('get-proxy-mode'); if (pmv !== null && pmv !== undefined && pmv !== '') proxyModeNow = Number(pmv) || 3; } catch (ignore) {}
      console.log(`[dl-judge] source=${sourceNow} proxyMode=${proxyModeNow} role=${state.account?.role} remote=${remoteId || '-'}`);
      {
        // 调试模式要拿原始 TS/KEY，必须走手机本地链路；远程服务器传输暂时也走本地链路
        const debug = target === 'phone-debug';
        const targetRemote = target === 'remote' ? String(remoteId || '') : '';
        if (sourceNow === 'huangguo' && proxyModeNow === 3 && !debug && !targetRemote) {
          if (!state.account.loggedIn) throw new Error('转发模式需要登录账号（NAS 按账号隔离任务）');
          const nasTaskId = await startNasForwardDownload(episodes);
          console.log(`[dl-start] 源=huangguo 通道=转发 nasTask=${nasTaskId} 集数=${episodes.length}`);
          nativeToast(`已提交 NAS 下载 ${episodes.length} 集（下完自动转 H.265），完成后自动拉到手机`);
          refreshCurrentDownloads();
          hideDownloadSheet();   // 这条分支自己 return，不会走到函数末尾的统一关闭
          return;
        }
        const resolved = await resolveEpisodesForDownload(episodes);
        if (!resolved.length) throw new Error('没有可下载的分集');
        await api('download-start', { source: sourceNow, title: state.detail.title, episodes: resolved, debug, cover: state.detail.cover || '', remoteId: targetRemote, ...(debug || targetRemote ? { mergeAfterDownload: false, deleteEpisodesAfterMerge: false } : dlMergeFlags()) });
        /* 成功提示走系统 Toast（屏幕底部小条）。原来这条塞了「判定[源=… 通道=…]」，
         * 在顶部浮层里又长又难读；技术细节留 console，用户只需要知道已经开始下了。 */
        console.log(`[dl-start] 源=${sourceNow} 通道=${proxyModeNow} 集数=${resolved.length} 远程=${targetRemote || '-'}`);
        if (debug) {
          toast(`调试模式已开始（${resolved.length} 集）：分片下完后会导出「第NN集_调试包.zip」到 Download/Veyra/${state.detail.title}`);
        } else if (targetRemote) {
          nativeToast(`已开始下载 ${resolved.length} 集，完成后自动传到服务器`);
        } else {
          nativeToast(`已开始下载 ${resolved.length} 集`);
        }
      }
    }
    hideDownloadSheet();
  } catch (error) {
    downloadParsing = false;
    downloadMode = 'target';
    renderDownloadSheet();
    toast(`${target === 'nas' ? '提交失败' : '下载失败'}：${error.message}`, true);
  }
}

/* 设置主界面。私密内容源的切换只保留在「黄果网络通道」弹窗里（第一项「内容源」），
   这里不再单独放一个入口 —— 两处打开的是同一个弹窗，重复一项只会让人以为设了两个东西。 */
/* 设置项列表（纯条目 HTML）。设置页现在以弹窗呈现，路由页仅在旧链路 restore 时兜底，
   两处共用这一份列表，避免改一处漏一处。按「账号 → 取址 → 内容与网络 → 远程服务器 → 外观 → 关于」排列。 */
function settingsListHtml() {
  return `<section><button type="button" class="settings-link" data-account-management="1"><span><strong>账号管理</strong><small>${state.account.loggedIn ? esc(state.account.username) : '登录或注册账号'}</small></span>${icon('arrow')}</button></section>
    <section><button type="button" class="settings-link" data-diagnose-open><span><strong>取址方式</strong><small data-route-summary>本地优先 · 关掉后端也能播</small></span>${icon('arrow')}</button></section>
    <section><button type="button" class="settings-link" data-proxy-open><span><strong>内容与网络</strong><small data-proxy-summary>${privateMode() ? '私密模式 · ' : '公开模式 · '}${esc(proxySummaryText())}</small></span>${icon('arrow')}</button></section>
    <section><button type="button" class="settings-link" data-remote-open><span><strong>远程服务器</strong><small data-remote-summary>${esc(remoteSummaryText())}</small></span>${icon('arrow')}</button></section>
    ${window.renderAppearance ? window.renderAppearance() : ''}
    <section><button type="button" class="settings-link" data-about-open><span><strong>关于 Veyra</strong><small>项目地址 · GPL-3.0 开源</small></span>${icon('arrow')}</button></section>`;
}
/* 摘要异步刷新：弹窗和路由页都要刷新，root 限定查询范围避免抓到别的弹窗里的同名字段。 */
function refreshSettingsSummaries(root = document) {
  api('hot-update-status').then(window.hgHotUpdateStatus).catch(() => {});
  loadRemoteServers(true).catch(() => {});   // 摘要要显示「已配置几台」
  api('get-link-route', {}).then(route => {
    const el = root.querySelector('[data-route-summary]');
    if (el) el.textContent = (route.priority === 2 ? '后端优先 · 拿不到再走本地' : '本地优先 · 关掉后端也能播')
      + ' · 画质' + qualityLabel(route.quality);
  }).catch(() => {});
}
function renderSettings() {
  content.innerHTML = `<div class="settings-page"><h1>设置</h1>${settingsListHtml()}</div>`;
  if (window.bindAppearance) window.bindAppearance();
  refreshSettingsSummaries();
}

const PROXY_MODE_NAMES = { 1: '仅直连', 2: '仅代理', 3: '走后端转发' };
// 走后端转发仅管理员/特权组可用；普通用户选项灰色，点击提示联系管理员
const roleCanUseBackend = () => state.account?.role === 'admin' || state.account?.role === 'vip';
function setProxyModeLabel(mode) {
  state.proxyMode = Number(mode) || 3;
  if (state.proxyMode < 1 || state.proxyMode > 3) state.proxyMode = 3;
  /* 普通用户存量可能是后端转发（原生仍按 3 走、只是不许再选）：标签如实显示实际值
     并标不可用，对齐 TV/Pad；以前这里偷偷改成「仅直连」，界面与实际通道对不上。 */
  const label = document.getElementById('proxy-mode-label');
  if (label) label.textContent = (PROXY_MODE_NAMES[state.proxyMode] || '走后端转发')
    + (state.proxyMode === 3 && !roleCanUseBackend() ? ' · 当前账号不可用' : '');
  const menu = document.getElementById('proxy-mode-menu');
  if (menu) {
    for (const item of menu.querySelectorAll('[data-mode]')) {
      item.classList.toggle('active', Number(item.dataset.mode) === state.proxyMode);
      item.classList.toggle('disabled', Number(item.dataset.mode) === 3 && !roleCanUseBackend());
      item.toggleAttribute('disabled', Number(item.dataset.mode) === 3 && !roleCanUseBackend());
    }
  }
  updateProxySummary();
}
// 让弹窗只增长到“展开的下拉底部 + 12px”，不够时仍允许滚动兜底。
function fitPopToMenu(menu) {
  const pop = menu.closest('.appearance-pop');
  if (!pop || menu.hidden) return;
  pop.style.minHeight = '';
  const overflow = menu.getBoundingClientRect().bottom - pop.getBoundingClientRect().bottom;
  if (overflow > 0) pop.style.minHeight = `${Math.ceil(pop.offsetHeight + overflow + 12)}px`;
  menu.scrollIntoView({ block: 'nearest' });
}

function initProxyModeDropdown() {
  const root = document.getElementById('proxy-mode-dd');
  if (!root) return;
  const toggle = root.querySelector('[data-mode-toggle]');
  const menu = document.getElementById('proxy-mode-menu');
  if (!toggle || !menu) return;
  const close = () => { menu.hidden = true; toggle.setAttribute('aria-expanded', 'false'); root.dataset.open = 'false'; };
  toggle.addEventListener('click', event => {
    event.stopPropagation();
    menu.hidden = !menu.hidden;
    toggle.setAttribute('aria-expanded', String(!menu.hidden));
    root.dataset.open = String(!menu.hidden);
    // 展开时按菜单实际溢出量把弹窗“刚好”加高（多留 12px），收起后恢复原高度。
    if (!menu.hidden) requestAnimationFrame(() => fitPopToMenu(menu));
    else { const pop = menu.closest('.appearance-pop'); if (pop) pop.style.minHeight = ''; }
  });
  for (const item of menu.querySelectorAll('[data-mode]')) {
    item.addEventListener('click', event => {
      event.stopPropagation();
      const value = Number(item.dataset.mode) || 3;
      if (value === 3 && !roleCanUseBackend()) {
        toast('走后端转发仅管理员与特权组可用，请联系管理员开通', true);
        return;
      }
      const previousMode = state.proxyMode;
      setProxyModeLabel(value);
      close();
      api('set-proxy-mode', { value }).then(() => {
        toast(`已切换：${PROXY_MODE_NAMES[value] || value}`, false);
      }).catch(error => {
        setProxyModeLabel(previousMode);
        toast(error.message, true);
      });
    });
  }
  document.addEventListener('click', event => {
    if (!root.contains(event.target)) close();
  });
}

function accountRoleInfo() {
  const role = state.account?.role;
  return role === 'admin' ? { key: 'admin', label: '管理员' }
    : role === 'vip' ? { key: 'vip', label: '特权用户' }
    : { key: 'user', label: '普通用户' };
}
// 头像即换头像入口：不再单列“从相册更换头像”按钮，点头像本身走同一条 data-choose-avatar 链路。
function accountIdentityHtml() {
  const account = state.account;
  const role = accountRoleInfo();
  return `<section class="account-identity"><button type="button" class="account-avatar-pick" data-choose-avatar="1" aria-label="点击头像从相册更换"><img src="${esc(account.avatar || 'user.svg')}" alt=""></button><div><strong>${esc(account.username)}</strong><span class="account-role is-${role.key}">${role.label}</span></div></section>`;
}

function renderAccountManagement() {
  const account = state.account;
  content.innerHTML = `<div class="settings-page account-page"><button type="button" class="listing-back" data-back="1">${icon('back')} 返回设置</button><h1>账号管理</h1>
    ${account.loggedIn ? `${accountIdentityHtml()}
      <section class="settings-account"><h2>修改密码</h2><p>先验证旧密码，再设置新密码。</p>
        <form id="password-form" class="password-form">
          <label for="old-password">旧密码</label><input id="old-password" type="password" autocomplete="current-password" required>
          <label for="new-password">新密码</label><input id="new-password" type="password" autocomplete="new-password" required>
          <p id="password-error" class="auth-error" role="alert" hidden></p><button type="submit">确认修改</button>
        </form></section>
      <section class="settings-account"><h2>同步与登录</h2><button type="button" data-sync-now="1">立即同步片单</button><button type="button" data-logout="1" aria-live="polite">退出登录</button></section>` : `<section class="settings-account"><p>登录后可同步收藏和观看历史，并管理头像与密码。</p><button type="button" data-account-action="1">登录或注册</button></section>`}</div>`;
}

// v0.18.108：账号管理弹窗（复用外观弹窗 scrim/pop 结构，body 锁滚动共用 .appearance-open）
var accountPop = null;
function buildAccountPopHtml() {
  const account = state.account;
  const body = account.loggedIn
    ? `${accountIdentityHtml()}
      <section class="settings-account"><h2>修改密码</h2><p>先验证旧密码，再设置新密码。</p>
        <form id="password-form" class="password-form">
          <label for="old-password">旧密码</label><input id="old-password" type="password" autocomplete="current-password" required>
          <label for="new-password">新密码</label><input id="new-password" type="password" autocomplete="new-password" required>
          <p id="password-error" class="auth-error" role="alert" hidden></p><button type="submit">确认修改</button>
        </form></section>
      <section class="settings-account"><h2>同步与登录</h2><button type="button" data-sync-now="1">立即同步片单</button><button type="button" data-logout="1" aria-live="polite">退出登录</button></section>`
    : `<section class="settings-account"><p>登录后可同步收藏和观看历史，并管理头像与密码。</p><button type="button" data-account-action="1">登录或注册</button></section>`;
  return `<div class="appearance-pop account-pop" role="dialog" aria-modal="true" aria-labelledby="account-title">
    <div class="appearance-head"><h2 id="account-title">账号管理</h2></div>
    ${body}</div>`;
}
function ensureAccountPop() {
  if (accountPop && document.body.contains(accountPop)) return accountPop;
  accountPop = document.createElement('div');
  accountPop.className = 'appearance-scrim';
  accountPop.hidden = true;
  accountPop.addEventListener('click', event => {
    if (event.target === accountPop || event.target.closest('[data-account-close]')) { closeAccountPop(); return; }
  });
  document.body.appendChild(accountPop);
  return accountPop;
}
function openAccountPop() {
  ensureAccountPop();
  accountPop.innerHTML = buildAccountPopHtml();
  accountPop.hidden = false;
  document.body.classList.add('appearance-open');
}
function closeAccountPop() {
  if (!accountPop || accountPop.hidden) return;
  accountPop.hidden = true;
  document.body.classList.remove('appearance-open');
}
window.__veyraAccountBack = () => { if (accountPop && !accountPop.hidden) { closeAccountPop(); return true; } return false; };
window.__veyraAccountOpen = () => !!(accountPop && !accountPop.hidden);
// v0.18.109：黄果网络通道/关于 Veyra 弹窗化（同账号管理弹窗，复用外观 scrim/pop 结构）
function proxySummaryText() {
  const m = (PROXY_MODE_NAMES[state.proxyMode] || '走后端转发')
    + (state.proxyMode === 3 && !roleCanUseBackend() ? ' · 当前账号不可用' : '');
  return state.proxy ? `${m} · ${state.proxy}` : m;
}
function updateProxySummary() {
  const el = document.querySelector('[data-proxy-summary]');
  if (el) el.textContent = (privateMode() ? '私密模式 · ' : '公开模式 · ') + proxySummaryText();
}
var proxyPop = null;
function buildProxyPopHtml() {
  return `<div class="appearance-pop account-pop proxy-pop" role="dialog" aria-modal="true" aria-labelledby="proxy-title">
    <div class="appearance-head"><h2 id="proxy-title">内容与网络</h2></div>
    <div class="ap-row diag-mode-row">
      <span class="ap-row-title">私密模式<span class="diag-mode-sub">${privateMode() ? '正在看私密源' : '正在看红果公开内容'}</span></span>
      <button type="button" class="ap-switch" data-private-toggle role="switch" aria-pressed="${privateMode()}" aria-label="私密模式"><i></i></button>
    </div>
    ${privateMode() ? `<button type="button" class="site-option proxy-source-row" data-source-open><strong>内容源 · ${esc((state.privateSite && state.privateSite.name) || FIRST_SITE.name)}</strong><small>剧果 / 禁果短剧 / 黄果旧版 / 黄果 AI / 帝果</small></button>` : ''}
    <p class="appearance-note">私密源走下面的网络通道；公开内容永远直连。</p>
    <div class="proxy-test-row">
      <input id="proxy-address" class="settings-input" type="text" placeholder="代理地址 host:port，如 192.168.31.108:7893" value="${esc(state.proxy || '')}" autocomplete="off" aria-label="代理地址">
      <button type="button" id="proxy-test" class="proxy-test-btn">检测</button>
    </div>
    <span id="proxy-test-result" class="proxy-test-result" hidden></span>
    <div class="proxy-mode-dd" id="proxy-mode-dd">
      <button type="button" class="proxy-mode-dd-btn" data-mode-toggle aria-haspopup="listbox" aria-expanded="false"><span id="proxy-mode-label">${esc(PROXY_MODE_NAMES[state.proxyMode] || '走后端转发')}</span>${icon('arrow')}</button>
      <div class="proxy-mode-dd-menu" id="proxy-mode-menu" hidden>
        <button type="button" data-mode="1">仅直连</button>
        <button type="button" data-mode="2">仅代理</button>
        <button type="button" data-mode="3">走后端转发</button>
      </div>
    </div>
  </div>`;
}
/* ---------------- 私密内容源 ---------------- */
var sourcePop = null;
function ensureSourcePop() {
  if (sourcePop && document.body.contains(sourcePop)) return sourcePop;
  sourcePop = document.createElement('div');
  sourcePop.className = 'appearance-scrim';
  sourcePop.hidden = true;
  sourcePop.addEventListener('click', event => {
    if (event.target === sourcePop || event.target.closest('[data-source-close]')) { closeSourcePop(); return; }
    const pick = event.target.closest('[data-site-id]');
    if (pick) pickPrivateSite(pick.dataset.siteId, pick.dataset.siteName);
  });
  document.body.appendChild(sourcePop);
  return sourcePop;
}
function buildSourcePopHtml() {
  const current = (state.privateSite && state.privateSite.id) || FIRST_SITE.id;
  /* 清单只有一份：后端 /api/sources 下发的，原生层再按同一份顺序兜底。
     不在前端「顺手补一个黄果」—— 多一个点进去必失败的选项，比少一个更糟。 */
  const rows = asArray(state.privateSites);
  if (!rows.length) {
    return `<div class="appearance-pop account-pop proxy-pop" role="dialog" aria-modal="true" aria-labelledby="source-title">
      <div class="appearance-head"><h2 id="source-title">私密内容源</h2></div>
      <p class="appearance-note">没拉到源清单，检查后端连接后重新打开本页。</p>
    </div>`;
  }
  return `<div class="appearance-pop account-pop proxy-pop" role="dialog" aria-modal="true" aria-labelledby="source-title">
    <div class="appearance-head"><h2 id="source-title">私密内容源</h2></div>
    <p class="appearance-note">剧果 / 禁果短剧 / 黄果旧版 / 黄果 AI / 帝果 —— 与网页端同一份清单。列表与播放按「内容与网络」里的直连 / 代理 / 后端转发走，切完自动刷新首页。</p>
    <div class="site-list">${rows.map(row => `<button type="button" class="site-option${row.id === current ? ' is-active' : ''}" data-site-id="${esc(row.id)}" data-site-name="${esc(row.name)}"><strong>${esc(row.name)}</strong><small>${esc(row.description || '')}</small></button>`).join('')}</div>
  </div>`;
}
async function openSourcePop() {
  ensureSourcePop();
  sourcePop.innerHTML = buildSourcePopHtml();
  sourcePop.hidden = false;
  document.body.classList.add('appearance-open');
  try {
    const data = await api('private-sites');
    state.privateSites = asArray(data && data.sources);
    sourcePop.innerHTML = buildSourcePopHtml();
  } catch (ignore) { /* 拉不到后端清单就只显示黄果 */ }
}
function closeSourcePop() {
  if (!sourcePop || sourcePop.hidden) return;
  sourcePop.hidden = true;
  document.body.classList.remove('appearance-open');
}
async function pickPrivateSite(id, name) {
  if (!id) return;
  if (id === ((state.privateSite && state.privateSite.id) || FIRST_SITE.id)) { closeSourcePop(); return; }
  try {
    const result = await api('private-site', { id, name });
    state.privateSite = { id: (result && result.id) || id, name: (result && result.name) || name };
    /* 切源全清，对齐 Pad 270：只清 home/category/tags 时，旧源的列表/详情/搜索/
       返回快照还在，新源内容往后追加就是残留叠加。routeToken++ 作废在飞的
       旧源列表/搜索/详情请求（loadMore 追加、cached 先画都靠它守），
       联想序号一并作废，免得旧源联想卡盖到新源首页上。 */
    ++routeToken;
    hideSearchSuggest();
    listingObserver?.disconnect();
    categoryObserver?.disconnect();
    stopBannerAuto();
    state.home = null; state.category = null; state.categoryItems = [];
    state.listing = null; state.tags = null;
    state.detail = null; state.detailStack = []; state.detailProducer = null;
    state.sourceItem = null; state.sourceQueue = []; state.sourceGroup = '';
    state.search = null; state.searchPending = false; state.searchError = '';
    state.previous = null;
    state.listingReturn = null; state.tagsReturn = null;
    state.settingsReturn = null; state.accountReturn = null;
    state.banner = 0; state.categoryBanner = 0;
    state.sub.adult = 0; state.sub.ai = 0;
    // 页面快照全属于上一个源（含 library/search 等路由）：不清掉返回键会原样放回来
    for (const key of Object.keys(screenSnapshots)) delete screenSnapshots[key];
    /* 横滑页内存缓存虽按源命名空间隔离、不会命中新源，但切回旧源会采用切走前
       的旧 DOM 再往后追加新页（残留+重复）。内存份全清，落盘快照按源保留。 */
    swipePageCache.clear();
    // 详情附加/演员缓存只按剧 id 键控，五源 id 会撞：不清会把旧源演员表套到新源同 id 剧上
    detailExtrasCache.clear(); castCache.clear(); castWorksCache.clear();
    // 片单是按源分开存的：不清掉就会拿上一个源的收藏/历史先画一帧，看着像串源
    state.library = null;
    state.reservationItems = null; state.reserved = {};
    // 分类是源站自己的：不清掉的话会拿上一个源的分类去请求新源（列表必空）
    state.privateCats = [];
    categoryIds.adult = ['', 'new'];
    categoryIds.ai = ['', 'new'];
    closeSourcePop();
    toast(`已切换到 ${state.privateSite.name}`);
    await goHome();
    loadPrivateCats().then(cats => { if (cats.length && state.route === 'home' && state.home) renderHome(); }).catch(() => {});
  } catch (error) { toast(error.message || '切换失败', true); }
}
window.__veyraSourceBack = () => { if (sourcePop && !sourcePop.hidden) { closeSourcePop(); return true; } return false; };

function ensureProxyPop() {
  if (proxyPop && document.body.contains(proxyPop)) return proxyPop;
  proxyPop = document.createElement('div');
  proxyPop.className = 'appearance-scrim';
  proxyPop.hidden = true;
  proxyPop.addEventListener('click', event => {
    if (event.target === proxyPop || event.target.closest('[data-proxy-close]')) { closeProxyPop(); return; }
  });
  document.body.appendChild(proxyPop);
  return proxyPop;
}
function openProxyPop() {
  ensureProxyPop();
  proxyPop.innerHTML = buildProxyPopHtml();
  proxyPop.hidden = false;
  document.body.classList.add('appearance-open');
  api('get-proxy').then(value => {
    state.proxy = value || '';
    const input = document.getElementById('proxy-address');
    if (input) input.value = state.proxy;
    updateProxySummary();
  }).catch(() => {});
  api('get-proxy-mode').then(value => { setProxyModeLabel(Number(value) || 3); }).catch(() => {});
  const input = document.getElementById('proxy-address');
  if (input) input.addEventListener('change', () => {
    const value = input.value.trim();
    state.proxy = value;
    api('set-proxy', { value }).then(() => { toast('代理地址已保存'); updateProxySummary(); }).catch(error => toast(error.message, true));
  });
  const testBtn = document.getElementById('proxy-test');
  const testResult = document.getElementById('proxy-test-result');
  if (testBtn && testResult) {
    testBtn.addEventListener('click', () => {
      testBtn.disabled = true; testBtn.textContent = '检测中…'; testResult.hidden = true;
      api('test-proxy').then(value => {
        const v = value || {};
        testResult.textContent = `通 · ${Number(v.ms) || '?'}ms`;
        testResult.classList.remove('fail'); testResult.classList.add('ok'); testResult.hidden = false;
      }).catch(error => {
        testResult.textContent = `不通：${error.message}`;
        testResult.classList.remove('ok'); testResult.classList.add('fail'); testResult.hidden = false;
      }).finally(() => { testBtn.disabled = false; testBtn.textContent = '检测'; });
    });
  }
  initProxyModeDropdown();
}
function closeProxyPop() {
  if (!proxyPop || proxyPop.hidden) return;
  proxyPop.hidden = true;
  document.body.classList.remove('appearance-open');
}
window.__veyraProxyBack = () => { if (proxyPop && !proxyPop.hidden) { closeProxyPop(); return true; } return false; };
window.__veyraProxyOpen = () => !!(proxyPop && !proxyPop.hidden);

var aboutPop = null;
function buildAboutPopHtml() {
  return `<div class="appearance-pop account-pop" role="dialog" aria-modal="true" aria-labelledby="about-title">
    <div class="appearance-head"><h2 id="about-title">关于 Veyra</h2></div>
    ${appVersion ? '<div class="about-ver">当前版本 v' + esc(appVersion) + '</div>' : ''}
    <p class="appearance-note">项目地址：<button type="button" class="settings-url" data-open-url="https://github.com/gybeyond1/Veyra">github.com/gybeyond1/Veyra</button> <button type="button" class="about-update-btn" data-check-update>检查更新</button></p>
    <p class="appearance-note">Veyra 基于开源项目二次开发，遵循 GPL-3.0 开源协议发布，完整源码、自建后端与 Docker 部署说明见仓库。</p>
  </div>`;
}
function ensureAboutPop() {
  if (aboutPop && document.body.contains(aboutPop)) return aboutPop;
  aboutPop = document.createElement('div');
  aboutPop.className = 'appearance-scrim';
  aboutPop.hidden = true;
  aboutPop.addEventListener('click', event => {
    if (event.target === aboutPop || event.target.closest('[data-about-close]')) { closeAboutPop(); return; }
  });
  document.body.appendChild(aboutPop);
  return aboutPop;
}
function openAboutPop() {
  ensureAboutPop();
  aboutPop.innerHTML = buildAboutPopHtml();
  aboutPop.hidden = false;
  document.body.classList.add('appearance-open');
}
function closeAboutPop() {
  if (!aboutPop || aboutPop.hidden) return;
  aboutPop.hidden = true;
  document.body.classList.remove('appearance-open');
}
window.__veyraAboutBack = () => { if (aboutPop && !aboutPop.hidden) { closeAboutPop(); return true; } return false; };
window.__veyraAboutOpen = () => !!(aboutPop && !aboutPop.hidden);

// ================= 远程服务器（SMB / WebDAV / FTP）=================
// 配置在原生侧（SharedPreferences），这里只管展示与编辑；密码不回传，编辑时留空 = 不改。
var REMOTE_TYPES = [['smb', 'SMB'], ['webdav', 'WebDAV'], ['ftp', 'FTP']];
let remoteServers = null;
let remoteEditing = null;    // null = 列表；'' = 新建；其它 = 正在编辑的 id
let remoteDraft = null;      // 表单草稿（切类型重绘时保留已填内容）
let remoteTestText = '';
let remoteTestOk = false;

function remoteTypeName(type) {
  const hit = REMOTE_TYPES.find(t => t[0] === type);
  return hit ? hit[1] : String(type || '').toUpperCase();
}

function remoteSummaryText() {
  const list = asArray(remoteServers);
  if (!list.length) return '未配置 · 支持 SMB / WebDAV / FTP';
  if (list.length === 1) return `${list[0].name} · ${list[0].typeName || remoteTypeName(list[0].type)}`;
  return `${list.length} 个服务器 · ${list.slice(0, 2).map(s => s.name).join('、')}`;
}

async function loadRemoteServers(force) {
  if (remoteServers && !force) return remoteServers;
  try { remoteServers = asArray(await api('remote-list')); }
  catch (error) { if (!remoteServers) remoteServers = []; }
  const summary = document.querySelector('[data-remote-summary]');
  if (summary) summary.textContent = remoteSummaryText();
  return remoteServers;
}

/* 账号里的远程服务器配置回填完成（登录后 / 冷启动）：
   原生侧已经写进本地，这里只要把缓存丢掉重拉一遍，界面就跟着更新。
   正在编辑表单时不重画，免得把用户填了一半的内容冲掉。 */
window.hgRemotesRestored = () => {
  remoteServers = null;
  loadRemoteServers(true).then(() => {
    if (remotePop && !remotePop.hidden && remoteEditing === null) renderRemotePop();
  }).catch(() => { });
};

async function openDevicePicker() {
  try {
    const data = await api('download-targets');
    targetDevices = asArray(data && data.devices);
  } catch (error) {
    toast((error && error.message) || '读取设备列表失败', true);
    return;
  }
  downloadMode = 'device';
  renderDownloadSheet();
}

var remotePop = null;

function remoteDraftOf(server) {
  const s = server || {};
  return {
    id: s.id || '',
    type: s.type || 'smb',
    name: s.name || '',
    host: s.host || '',
    port: Number(s.port) || 0,
    share: s.share || '',
    path: s.path || '',
    user: s.user || '',
    pass: '',
    hasPass: !!s.hasPass,
    secure: !!s.secure,
    insecure: s.insecure !== false,
    cleanup: s.cleanup !== false
  };
}

function buildRemoteFormHtml() {
  const d = remoteDraft;
  const isSmb = d.type === 'smb';
  const isWebdav = d.type === 'webdav';
  const portHint = isSmb ? '445' : isWebdav ? (d.secure ? '443' : '80') : (d.secure ? '990' : '21');
  // 表单压成「地址+端口」「用户名+密码」两排，一个弹窗就能看完，不用滚
  return `<div class="remote-types">${REMOTE_TYPES.map(t => `<button type="button" data-remote-type="${t[0]}"${d.type === t[0] ? ' class="active"' : ''}>${t[1]}</button>`).join('')}</div>
    <div class="remote-row"><label class="remote-field"><span>地址</span><input id="remote-host" class="settings-input" type="text" placeholder="192.168.1.10" value="${esc(d.host)}" autocomplete="off" inputmode="url"></label>
      <label class="remote-field remote-field-port"><span>端口</span><input id="remote-port" class="settings-input" type="text" placeholder="${portHint}" value="${d.port ? esc(String(d.port)) : ''}" inputmode="numeric"></label></div>
    ${isSmb ? `<div class="remote-row"><label class="remote-field"><span>共享名</span><input id="remote-share" class="settings-input" type="text" placeholder="video" value="${esc(d.share)}" autocomplete="off"></label>
      <label class="remote-field"><span>目录（可选）</span><input id="remote-path" class="settings-input" type="text" placeholder="/短剧" value="${esc(d.path)}" autocomplete="off"></label></div>`
      : `<label class="remote-field"><span>目录（可选）</span><input id="remote-path" class="settings-input" type="text" placeholder="/短剧" value="${esc(d.path)}" autocomplete="off"></label>`}
    <div class="remote-row"><label class="remote-field"><span>用户名（可选）</span><input id="remote-user" class="settings-input" type="text" value="${esc(d.user)}" autocomplete="off"></label>
      <label class="remote-field"><span>密码${d.hasPass ? '（已存，留空不改）' : '（可选）'}</span><input id="remote-pass" class="settings-input" type="password" placeholder="${d.hasPass ? '••••••' : ''}" autocomplete="new-password"></label></div>
    <label class="remote-field"><span>显示名称（可选）</span><input id="remote-name" class="settings-input" type="text" placeholder="客厅 NAS" value="${esc(d.name)}" autocomplete="off"></label>
    ${isSmb ? '' : `<label class="remote-check"><input id="remote-secure" type="checkbox"${d.secure ? ' checked' : ''}><span>${isWebdav ? '使用 HTTPS' : '使用 FTPS（显式 TLS）'}</span></label>`}
    ${isSmb ? '' : `<label class="remote-check"><input id="remote-insecure" type="checkbox"${d.insecure ? ' checked' : ''}><span>忽略证书校验（家用 NAS 常是自签证书）</span></label>`}
    <label class="remote-check"><input id="remote-cleanup" type="checkbox"${d.cleanup ? ' checked' : ''}><span>传完删本地（大小对不上会保留）</span></label>
    <div class="remote-test-row"><button type="button" class="remote-secondary" data-remote-test>测试连接</button><span class="remote-test-result ${remoteTestOk ? 'ok' : 'fail'}" data-remote-result${remoteTestText ? '' : ' hidden'}>${esc(remoteTestText)}</span></div>
    <div class="remote-actions">
      <button type="button" class="remote-secondary" data-remote-cancel>返回</button>
      ${d.id ? '<button type="button" class="remote-danger" data-remote-delete="1">删除</button>' : ''}
      <button type="button" class="remote-primary" data-remote-save>保存</button>
    </div>`;
}

function buildRemoteListHtml() {
  const list = asArray(remoteServers);
  if (!list.length) {
    return `<p class="appearance-note">还没有服务器。添加后，下载完成的剧会按剧名在服务器上建同名文件夹，把成品放进去。</p>
      <div class="remote-actions"><button type="button" class="remote-primary" data-remote-add>添加服务器</button></div>`;
  }
  return `<p class="appearance-note">支持 SMB（Windows 共享 / NAS）、WebDAV、FTP。点条目可修改。</p>
    <div class="remote-list">${list.map(s => `<button type="button" class="remote-item" data-remote-edit="${esc(s.id)}">
        <span class="remote-item-main"><strong>${esc(s.name)}</strong><small>${esc(s.typeName || remoteTypeName(s.type))} · ${esc(s.address || '')}${s.cleanup === false ? ' · 本地保留' : ' · 传完删本地'}</small></span>
        ${icon('arrow')}
      </button>`).join('')}</div>
    <div class="remote-actions"><button type="button" class="remote-primary" data-remote-add>添加服务器</button></div>`;
}

function renderRemotePop() {
  if (!remotePop) return;
  const editing = remoteEditing;
  const title = editing === null ? '远程服务器' : (editing ? '编辑服务器' : '添加服务器');
  remotePop.innerHTML = `<div class="appearance-pop account-pop remote-pop" role="dialog" aria-modal="true" aria-labelledby="remote-title">
    <div class="appearance-head"><h2 id="remote-title">${title}</h2></div>
    ${editing === null ? buildRemoteListHtml() : buildRemoteFormHtml()}
  </div>`;
}

function ensureRemotePop() {
  if (remotePop && document.body.contains(remotePop)) return remotePop;
  remotePop = document.createElement('div');
  remotePop.className = 'appearance-scrim';
  remotePop.hidden = true;
  remotePop.addEventListener('click', event => {
    if (event.target === remotePop || event.target.closest('[data-remote-close]')) { closeRemotePop(); return; }
  });
  document.body.appendChild(remotePop);
  return remotePop;
}

async function openRemotePop() {
  ensureRemotePop();
  remoteEditing = null;
  remoteDraft = null;
  remoteTestText = '';
  remoteTestOk = false;
  remotePop.hidden = false;
  document.body.classList.add('appearance-open');
  await loadRemoteServers(true);
  renderRemotePop();
  updateBackEnabled();
}

function closeRemotePop() {
  if (!remotePop || remotePop.hidden) return;
  remotePop.hidden = true;
  document.body.classList.remove('appearance-open');
  remoteEditing = null;
  remoteDraft = null;
  updateBackEnabled();
}

window.__veyraRemoteBack = () => {
  if (!remotePop || remotePop.hidden) return false;
  // 表单里按返回先回到列表，再按一次才关弹窗
  if (remoteEditing !== null) { remoteEditing = null; renderRemotePop(); return true; }
  closeRemotePop();
  return true;
};
window.__veyraRemoteOpen = () => !!(remotePop && !remotePop.hidden);

/* ---------------- 链路检测 ----------------
   取流失败在用户眼里长得一模一样：转圈、然后报错。但成因可能是本地签名被拒、
   后端地址不对、后端挂了、出口 IP 被限流、CDN 打不开——处理方式完全不同。
   这里把「取一个播放地址」拆成几条独立链路各打一次，逐行给出通/不通 + 耗时 + 原因。 */
var diagPop = null, diagRunning = false, diagData = null, diagRoute = null;
const DIAG_GROUPS = [
  ['detail', '分集列表（能不能把剧集列出来）'],
  ['local', '本地取址（APK 自己签名）'],
  ['backend', 'NAS 后端'],
  ['stream', '视频流（CDN 直连）']
];

function diagRowHtml(item) {
  const ok = !!item.ok;
  return `<div class="diag-row ${ok ? 'is-ok' : 'is-fail'}">
    <span class="diag-dot"></span>
    <span class="diag-name">${esc(item.name || '检测项')}</span>
    <span class="diag-ms">${item.ms > 0 ? `${item.ms}ms` : '—'}</span>
    <small class="diag-detail">${esc(item.detail || '')}</small></div>`;
}

const QUALITY_OPTIONS = [[0, '自动'], [1080, '1080p'], [720, '720p'], [480, '480p'], [360, '360p']];
function qualityLabel(value) {
  const found = QUALITY_OPTIONS.find(([v]) => v === Number(value || 0));
  return found ? found[1] : '自动';
}
function qualityRowHtml(route) {
  const current = Number(route.quality || 0);
  return `<div class="diag-quality">
    <span class="ap-row-title">画质<span class="diag-mode-sub">只针对红果，选了全局该画质；没有该档时就近取低一档</span></span>
    <div class="quality-chips" role="radiogroup" aria-label="画质">
      ${QUALITY_OPTIONS.map(([value, label]) => `<button type="button" class="quality-chip${value === current ? ' active' : ''}" data-quality="${value}" role="radio" aria-checked="${value === current}">${label}</button>`).join('')}
    </div>
  </div>`;
}
function currentDiagRoute() {
  if (diagRoute) return diagRoute;
  if (diagData && typeof diagData.priority === 'number') {
    return { priority: diagData.priority, layout: diagData.layout || 2, shape: diagData.shape || 1, detailSign: diagData.detailSign || 1, quality: diagData.quality || 0 };
  }
  return { priority: 1, layout: 2, shape: 1, detailSign: 1, quality: 0 };
}

function diagRouteHtml() {
  const route = currentDiagRoute();
  const localFirst = route.priority !== 2;
  return `<div class="diag-route">
    <div class="ap-row diag-mode-row">
      <span class="ap-row-title">本地优先<span class="diag-mode-sub">${localFirst ? '关掉后端也能播' : '先问后端，拿不到再走本地'}</span></span>
      <button type="button" class="ap-switch" data-route-toggle role="switch" aria-pressed="${localFirst}" aria-label="本地优先"><i></i></button>
    </div>
    ${qualityRowHtml(route)}
  </div>`;
}

function diagBodyHtml() {
  if (diagRunning) return '<p class="appearance-note">正在逐条检测，最多十几秒…</p>';
  if (!diagData) return '<p class="appearance-note">会向上游真实请求几次（本地最多 3 次、后端 2 次、CDN 1 次），测完之前别连点。</p>';
  const items = asArray(diagData.items);
  if (!items.length) return '<p class="appearance-note">没有拿到检测结果。</p>';
  let html = '';
  for (const [key, title] of DIAG_GROUPS) {
    const rows = items.filter(item => item.group === key);
    if (!rows.length) continue;
    html += `<div class="diag-group"><h3>${title}</h3>${rows.map(diagRowHtml).join('')}</div>`;
  }
  // 结论先行：哪条链路能用、最快多少毫秒。视频流不算「取址」，所以只在都没有时兜底提到
  const usable = items.filter(item => item.ok && item.group !== 'stream' && item.group !== 'detail').sort((a, b) => a.ms - b.ms);
  const stream = items.find(item => item.group === 'stream');
  let verdict;
  if (usable.length) {
    verdict = `取址可用：${usable.map(item => `${esc(item.name)} ${item.ms}ms`).join('，')}。`;
    if (stream && !stream.ok) verdict += ' 但视频流拉不动，播不了。';
  } else {
    verdict = '没有一条取址链路成功，先看下面第一条失败的原因。';
  }
  html += `<p class="appearance-note diag-verdict">${verdict}</p>`;
  return html;
}

function renderDiagPop() {
  if (!diagPop) return;
  const route = currentDiagRoute();
  const localFirst = route.priority !== 2;
  diagPop.innerHTML = `<div class="appearance-pop account-pop diag-pop" role="dialog" aria-modal="true" aria-labelledby="diag-title">
    <div class="appearance-head"><h2 id="diag-title">取址方式</h2></div>
    <p class="appearance-note">本地能出片就用本地，出不了再交给后端；两个都不行才会提示故障。</p>
    <div class="ap-row diag-mode-row">
      <span class="ap-row-title">本地优先<span class="diag-mode-sub">${localFirst ? '关掉后端也能播' : '先问后端，拿不到再走本地'}</span></span>
      <button type="button" class="ap-switch" data-route-toggle role="switch" aria-pressed="${localFirst}" aria-label="本地优先"><i></i></button>
    </div>
    ${qualityRowHtml(route)}
  </div>`;
}

function ensureDiagPop() {
  if (diagPop && document.body.contains(diagPop)) return diagPop;
  diagPop = document.createElement('div');
  diagPop.className = 'appearance-scrim';
  diagPop.hidden = true;
  diagPop.addEventListener('click', event => {
    if (event.target === diagPop || event.target.closest('[data-diag-close]')) { closeDiagPop(); return; }
    if (event.target.closest('[data-diag-run]')) runDiagnose();
    const qualityBtn = event.target.closest('[data-quality]');
    if (qualityBtn) {
      setDiagRoute({ quality: Number(qualityBtn.dataset.quality) || 0 });
      return;
    }
    const toggle = event.target.closest('[data-route-toggle]');
    if (toggle) {
      const localFirst = toggle.getAttribute('aria-pressed') !== 'true';
      setDiagRoute({ priority: localFirst ? 1 : 2 });
      return;
    }
  });
  document.body.appendChild(diagPop);
  return diagPop;
}

function openDiagPop() {
  ensureDiagPop();
  diagRoute = null;
  diagPop.hidden = false;
  document.body.classList.add('appearance-open');
  renderDiagPop();
  updateBackEnabled();
  api('get-link-route', {}).then(route => { diagRoute = route; renderDiagPop(); }).catch(() => {});
}

/** 切换取址策略 / x-medusa 布局：落盘 + 立即生效 + 自动重测，便于实机 A/B。 */
async function setDiagRoute(patch) {
  if (diagRunning) { toast('检测中，等这一轮跑完再切', true); return; }
  const next = Object.assign({}, currentDiagRoute(), patch);
  diagRoute = next;
  renderDiagPop();
  try {
    await api('set-link-route', patch);
    toast('quality' in patch ? '画质已切换：' + qualityLabel(patch.quality)
      : patch.priority === 2 ? '已切换：后端优先' : '已切换：本地优先');
  } catch (error) {
    diagRoute = null;
    toast(error.message || '切换失败', true);
    renderDiagPop();
    return;
  }
}

function closeDiagPop() {
  if (!diagPop || diagPop.hidden) return;
  diagPop.hidden = true;
  document.body.classList.remove('appearance-open');
  updateBackEnabled();
}

async function runDiagnose() {
  if (diagRunning) return;
  diagRunning = true;
  renderDiagPop();
  try {
    diagData = await api('link-diagnose', {});
    if (diagData && typeof diagData.priority === 'number') {
      diagRoute = { priority: diagData.priority, layout: diagData.layout || 2, shape: diagData.shape || 1, quality: diagData.quality || 0 };
    }
  } catch (error) {
    diagData = { items: [{ group: 'local', name: '检测请求失败', ok: false, ms: 0, detail: error.message }] };
  } finally {
    diagRunning = false;
    renderDiagPop();
  }
}

window.__veyraDiagBack = () => {
  if (!diagPop || diagPop.hidden) return false;
  closeDiagPop();
  return true;
};
window.__veyraDiagOpen = () => !!(diagPop && !diagPop.hidden);

/** 读表单当前值（草稿 + DOM），保存/测试都用它，避免两组字段口径不一致。 */
function readRemoteForm() {
  const value = id => { const el = document.getElementById(id); return el ? String(el.value || '').trim() : ''; };
  const checked = id => { const el = document.getElementById(id); return !!(el && el.checked); };
  const isSmb = remoteDraft.type === 'smb';
  return {
    id: remoteDraft.id || '',
    type: remoteDraft.type,
    name: value('remote-name'),
    host: value('remote-host'),
    port: Number(value('remote-port')) || 0,
    share: isSmb ? value('remote-share') : '',
    path: value('remote-path'),
    user: value('remote-user'),
    pass: value('remote-pass'),
    secure: isSmb ? false : checked('remote-secure'),
    insecure: isSmb ? true : checked('remote-insecure'),
    cleanup: checked('remote-cleanup')
  };
}

function stashRemoteForm() {
  if (remoteEditing === null || !remoteDraft) return;
  const form = readRemoteForm();
  remoteDraft = Object.assign({}, remoteDraft, form, { hasPass: remoteDraft.hasPass || !!remoteDraft.pass });
}

async function saveRemoteForm() {
  const server = readRemoteForm();
  if (!server.host) { toast('请填写服务器地址', true); return; }
  if (server.type === 'smb' && !server.share) { toast('请填写共享文件夹名', true); return; }
  try {
    await api('remote-save', { server });
    remoteServers = null;
    await loadRemoteServers(true);
    remoteEditing = null;
    remoteDraft = null;
    remoteTestText = '';
    renderRemotePop();
    toast('服务器已保存');
  } catch (error) { toast(error.message, true); }
}

async function testRemoteForm(button) {
  const server = readRemoteForm();
  const result = remotePop && remotePop.querySelector('[data-remote-result]');
  if (!server.host) { toast('请填写服务器地址', true); return; }
  if (button) { button.disabled = true; button.textContent = '测试中…'; }
  remoteTestText = '';
  if (result) result.hidden = true;
  try {
    const info = await api('remote-test', { server });
    remoteTestOk = true;
    remoteTestText = `连接正常 · ${Number(info && info.ms) || 0}ms`;
    toast(`连接成功：${(info && info.address) || server.host}`);
  } catch (error) {
    remoteTestOk = false;
    remoteTestText = `连接失败：${error.message}`;
    toast(`连接失败：${error.message}`, true);
  } finally {
    if (button) { button.disabled = false; button.textContent = '测试连接'; }
    if (result) {
      result.textContent = remoteTestText;
      result.classList.toggle('ok', remoteTestOk);
      result.classList.toggle('fail', !remoteTestOk);
      result.hidden = !remoteTestText;
    }
  }
}

// ---- 传输到远程服务器：从「我的下载」手动补传 ----
var remotePicker = null;
let remotePickerTaskId = '';

function ensureRemotePicker() {
  if (remotePicker && document.body.contains(remotePicker)) return remotePicker;
  remotePicker = document.createElement('div');
  remotePicker.className = 'appearance-scrim';
  remotePicker.hidden = true;
  remotePicker.addEventListener('click', event => {
    if (event.target === remotePicker || event.target.closest('[data-remote-pick-close]')) closeRemotePicker();
  });
  document.body.appendChild(remotePicker);
  return remotePicker;
}

async function openRemotePicker(taskId, title) {
  await loadRemoteServers(true);
  const list = asArray(remoteServers);
  if (!list.length) { toast('还没有远程服务器，请先到「设置 → 远程服务器」添加', true); return; }
  ensureRemotePicker();
  remotePickerTaskId = String(taskId);
  remotePicker.innerHTML = `<div class="appearance-pop account-pop remote-pop" role="dialog" aria-modal="true" aria-labelledby="remote-pick-title">
    <div class="appearance-head"><h2 id="remote-pick-title">传到远程服务器</h2></div>
    <p class="appearance-note">《${esc(title || '这部')}》会在服务器上建同名文件夹，成品直接放进去。</p>
    <div class="remote-list">${list.map(s => `<button type="button" class="remote-item" data-remote-pick="${esc(s.id)}">
        <span class="remote-item-main"><strong>${esc(s.name)}</strong><small>${esc(s.typeName || remoteTypeName(s.type))} · ${esc(s.address || '')}${s.cleanup === false ? ' · 本地保留' : ' · 传完删本地'}</small></span>
        ${icon('arrow')}
      </button>`).join('')}</div>
  </div>`;
  remotePicker.hidden = false;
  document.body.classList.add('appearance-open');
  updateBackEnabled();
}

function closeRemotePicker() {
  if (!remotePicker || remotePicker.hidden) return;
  remotePicker.hidden = true;
  document.body.classList.remove('appearance-open');
  remotePickerTaskId = '';
  updateBackEnabled();
}

window.__veyraRemotePickBack = () => { if (remotePicker && !remotePicker.hidden) { closeRemotePicker(); return true; } return false; };
window.__veyraRemotePickOpen = () => !!(remotePicker && !remotePicker.hidden);

async function startRemoteTransfer(taskId, remoteId) {
  try {
    const job = await api('remote-transfer-start', { taskId, remoteId });
    const name = (job && job.serverName) || '远程服务器';
    toast(`已开始传输到 ${name}`);
    closeRemotePicker();
    await loadRemoteJobs();
    // 注意：refreshCurrentDownloads 是点击监听函数内部的局部函数，这里（顶层）调不到，
    // 直接按当前路由重绘列表。
    if (state.route === 'library' && state.libraryTab === 'downloads') renderLibraryDownloads();
    else if (state.route === 'downloads') refreshDownloads(routeToken, true);
  } catch (error) {
    toast(error.message || '传输失败', true);
  }
}



function renderSearch() {
  const filters = privateMode() ? [['all', '全部'], ['ai-duanju', '成人短剧'], ['ai-manju', '成人漫剧'], ['ai-huanlian', 'AI换脸'], ['ai-mogai', 'AI魔改']] : [['all', '全部'], ['short', '短剧'], ['comic', '漫剧']];
  const all = asArray(state.search?.items);
  const items = (state.filter === 'all' ? all : all.filter(item => {
    if (item.category) return item.category === state.filter;
    const title = String(item.title || '');
    if (state.filter === 'ai-huanlian') return /AI\s*换脸/.test(title);
    if (state.filter === 'ai-mogai') return /AI\s*魔改/.test(title);
    if (state.filter === 'ai-manju') return /漫剧/.test(title);
    return !/AI\s*(换脸|魔改)|漫剧/.test(title);
  }));
  /* 单条平铺（Gy 2026-12-15 拍板，与 Pad 一致）：不再归并系列合集卡，
     同系列靠排序相邻、季号递增；待上线条目保留并带标，点开详情走预约。 */
  const cards = sortSearchItems(items).map(itemCard).join('');
  content.innerHTML = `<div class="search-page"><h1>搜索结果</h1><p>${esc(state.query)} · ${items.length} 部作品</p>${searchFeedback()}<div class="filter-row">${filters.map(([id, label]) => `<button type="button" data-filter="${id}" class="${state.filter === id ? 'active' : ''}">${label}</button>`).join('')}</div>
    ${items.length ? `<div class="search-grid">${cards}</div>` : '<div class="empty-state">没有找到匹配的影片</div>'}</div>`;
  hydrateImages();
}

/** 季号：官方字段优先，没有再抠标题里的「第N季」。 */
function seasonNumber(item) {
  const direct = Number(item && item.seasonIndex) || 0;
  if (direct > 0) return direct;
  return relatedSeason(item) || 0;
}

/* 搜索结果单条平铺排序（与 Pad sortSearchItems 同逻辑）：以结果原序（相关度）为锚，
   同标题基名的条目聚到其首次出现的位置相邻排列，组内按标题季号递增
   （无后缀视为第 1 季，番外/外传/前传/特别篇排在正季之后）。只决定排列，不合并成合集卡。 */
function searchCnNumber(text) {
  if (/^[0-9]+$/.test(text)) return Number(text);
  const digits = { '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '兩': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
  let total = 0, current = 0;
  for (const c of text) {
    if (digits[c] != null) { current = digits[c]; continue; }
    if (c === '十') { total += (current || 1) * 10; current = 0; continue; }
    if (c === '百') { total += (current || 1) * 100; current = 0; continue; }
    return 0;
  }
  return total + current;
}
function searchTitleSeason(title) {
  const match = String(title || '').match(/第\s*([0-9]+|[零〇一二两兩三四五六七八九十百]+)\s*[季部期篇]/);
  return match ? searchCnNumber(match[1]) : 0;
}
function sortSearchItems(items) {
  const anchor = new Map();
  const hasSeason = new Map();
  items.forEach((item, index) => {
    const base = relatedBase(item.title) || ('#' + index);
    if (!anchor.has(base)) anchor.set(base, index);
    if (searchTitleSeason(item.title)) hasSeason.set(base, true);
  });
  return items.map((item, index) => {
    const base = relatedBase(item.title) || ('#' + index);
    const season = searchTitleSeason(item.title);
    const rank = season || (hasSeason.get(base)
      ? (/番外|外传|前传|特别篇/.test(String(item.title || '')) ? 10000 : 1)
      : 0);
    return { item, index, anchor: anchor.get(base), rank };
  }).sort((a, b) => a.anchor - b.anchor || a.rank - b.rank || a.index - b.index)
    .map(entry => entry.item);
}

/** 标题剥季号：取到的那一季标题常带「第1季」，合集组头顶着会像只有一季。
 *  季号也可能夹在中间（「某某第二季：灵根亿点点废」），一并去掉，
 *  组头才不会写成「第二季」、组内又是第2季第3季。 */
function stripSeasonTitle(title) {
  const text = String(title || '')
    .replace(/\s*第\s*[0-9零〇一二两兩三四五六七八九十百]{1,3}\s*[季部](?=\s*[：:，,、]|\s*$)/g, '')
    .replace(/\s*[：:]\s*$/, '')
    .trim();
  return text || String(title || '系列');
}

function listingFooter() {
  const listing = state.listing;
  if (listing.error) return '<button type="button" data-retry-listing="1">加载失败，点击重试</button>';
  if (listing.loading) return '<span role="status">正在加载更多…</span>';
  if (listing.refreshing) return '<span role="status">正在更新列表…</span>';
  if (listing.nextPage) return listing.kind === 'tag-list' ? '<span class="listing-sentinel" aria-hidden="true"></span>' : '<span class="listing-sentinel">继续下滑加载更多</span>';
  return '<span>已经到底了</span>';
}

function observeListingEnd() {
  listingObserver?.disconnect();
  if (state.route !== 'listing' || !state.listing?.nextPage || state.listing.loading ||
      state.listing.refreshing || state.listing.error) return;
  const sentinel = content.querySelector('.listing-sentinel');
  if (!sentinel) return;
  if (!listingObserver) {
    listingObserver = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) loadMoreListing();
    }, { root: scroll, rootMargin: '0px 0px 320px 0px' });
  }
  listingObserver.observe(sentinel);
}

function updateListingFooter() {
  const footer = content.querySelector('.listing-footer');
  if (!footer) return;
  footer.innerHTML = listingFooter();
  observeListingEnd();
}

function renderListing() {
  const listing = state.listing;
  if (!listing?.items.length && listing?.refreshing) { renderGridSkeleton(); return; }
  /* 列表页也只剩搜索框 + 三列海报：大标题（「精选推荐」/「最近上新」/「#标签」）、
     「已显示 N 部作品」、左上角「返回首页」全去掉 —— 返回交给系统返回键，
     顶上再压一行入口只会把第一排海报往下挤（用户原话：冗余功能，我自己会返回）。 */
  content.innerHTML = `<div class="listing-page flow">
    ${listing.items.length ? `<div class="search-grid listing-grid">${listing.items.map(itemCard).join('')}</div>` : '<div class="empty-state">这个标签下暂无作品</div>'}
    <div class="listing-footer">${listingFooter()}</div></div>`;
  hydrateImages();
  observeListingEnd();
}

/* 详情页选集：每 20 集一组，用选择器切组，下面只画当前组。
 * 电视端走同一套分组（tv.js 的 EP_PAGE），两边集数分档保持一致。 */
const DETAIL_EP_PAGE = 20;

function detailMetaText(data, hideEmpty = false) {
  const total = asArray(data.episodes).filter(item => Number(item.number) > 0).length;
  // 未上线剧（零集）标题下不要再显示「全0集」——本来就没上线，0 集是必然的，写了只会像坏了。
  if (hideEmpty && !total) return '';
  const label = String(data.episodeLabel || '').trim();
  if (label) return label;
  return total ? `共 ${total} 集` : '';
}

function detailEpisodeSection(data) {
  const episodes = asArray(data.episodes).filter(item => Number(item.number) > 0);
  /* 一集都没有：剧还没上线，集数本来就取不到、也加载不出来。
     这里不再显示「暂时没有可播放的剧集」那个虚线框（连同诊断行、重新获取按钮），
     让「立即预约」和「相关作品」直接相邻——未上线的剧留个空框只会显得页面坏了。 */
  if (!episodes.length) return '';
  const groups = Math.ceil(episodes.length / DETAIL_EP_PAGE);
  const group = Math.min(Math.max(0, Number(state.epGroup) || 0), groups - 1);
  state.epGroup = group;
  const from = group * DETAIL_EP_PAGE;
  const to = Math.min(episodes.length, from + DETAIL_EP_PAGE);
  let picker = '';
  if (groups > 1) {
    const options = [];
    for (let i = 0; i < groups; i++) {
      const start = i * DETAIL_EP_PAGE + 1;
      const end = Math.min(episodes.length, (i + 1) * DETAIL_EP_PAGE);
      options.push(`<button type="button" role="option" aria-selected="${i === group}" data-ep-group="${i}" class="${i === group ? 'selected' : ''}">第 ${start}-${end} 集</button>`);
    }
    picker = `<div class="ep-picker"><button type="button" class="ep-picker-trigger" data-ep-picker="1" aria-haspopup="listbox" aria-expanded="${state.epPickerOpen ? 'true' : 'false'}">第 ${from + 1}-${to} 集<i class="ep-picker-caret" aria-hidden="true"></i></button>
      ${state.epPickerOpen ? `<div class="ep-picker-menu" role="listbox" aria-label="选择集数分组">${options.join('')}</div>` : ''}</div>`;
  }
  return `<div class="detail-ep-head"><h2>选集</h2><span class="detail-ep-count">共 ${episodes.length} 集</span>${picker}</div>
    <div class="episode-grid">${episodes.slice(from, to).map(item => `<button type="button" data-episode="${item.number}">${item.number}</button>`).join('')}</div>`;
}

function paintEpisodeSection() {
  const host = document.getElementById('detail-episodes');
  if (!host || !state.detail) return;
  const html = detailEpisodeSection(state.detail);
  host.innerHTML = html;
  // 未上线剧零集时内容为空：整个容器隐藏，连 2px margin 都不留，
  // 让「立即预约」和「相关作品」直接相邻。
  host.hidden = !html;
}

/* ---------------- 剧集预约（账号级，与电视/电脑/web 同一份后端数据） ----------------
   未上线的剧详情页按钮变「立即预约」，点击写进后端账号。上线检测由后端统一跑，
   命中后推送到 window.hgReservationReady，弹右上角气泡，7 秒不操作自动消失。 */
function reservationKey(source, id) {
  return `${source || contentSource || 'hongguo'}|${id}`;
}
function isReserved(id, source) { return !!state.reserved[reservationKey(source, id)]; }
function setReserved(id, source, on) { state.reserved[reservationKey(source, id)] = !!on; }
function loadReservations() {
  return api('reservation-list').then(data => {
    const next = {};
    for (const item of (data?.items || [])) next[reservationKey(item.source, item.id)] = true;
    state.reserved = next;
    if (state.route === 'detail') updateDetailInPlace();
    return data?.items || [];
  }).catch(() => []);
}
function checkReservations() {
  api('reservation-check').then(data => {
    if (Array.isArray(data?.items)) {
      state.reservationItems = mergeReservationItems(data.items);
      if (state.route === 'library' && state.libraryTab === 'reservations') paintLibraryBody();
      if (state.route === 'detail') updateDetailInPlace();
    }
    if (data?.available?.length && typeof window.hgReservationReady === 'function') {
      window.hgReservationReady(data.available);
    }
  }).catch(() => { });
}
/* 确认制：check 回的是「已上线未提醒」，气泡真正展示后才 ack 写 notifiedAt；
   没展示到（排队中/展示失败）不确认，下次 check 还会再回。ack 失败静默，
   最多下次再提醒一次，不丢。 */
function ackReservation(item) {
  api('reservation-ack', {
    items: [{ id: String(item.id), source: item.source || contentSource || 'hongguo' }]
  }).catch(() => { });
}
/* 预约多传季号/album/集数标签供后端对季检测：详情数据常丢 albumId/seasonIndex，
   回看点进来那张卡片（sourceItem，同 id 才认）；都取不到传 0/空不报错。 */
/* 预计上线文案（371）：subInfo 原文优先，否则排期时间戳格式化到时分；
   详情数据没有就回看来源卡/预约列表同 id 条目。 */
function scheduleTextOf(data) {
  const src = state.sourceItem && String(state.sourceItem.id) === String(data?.id) ? state.sourceItem : {};
  const listed = asArray(state.reservationItems).find(it => String(it.id) === String(data?.id)) || {};
  const sub = data?.subInfo || src.subInfo || listed.subInfo || '';
  if (sub) return sub;
  let when = Number(data?.schedulePublishTime || src.schedulePublishTime || listed.schedulePublishTime) || 0;
  if (!when) return '';
  if (when < 1e11) when *= 1000;
  const d = new Date(when);
  const hh = String(d.getHours()).padStart(2, '0'), mm = String(d.getMinutes()).padStart(2, '0');
  return `预计${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}上线`;
}
function reserveButtonInner(data) {
  const main = isReserved(data.id, data.source) ? '已预约 · 点此取消' : '立即预约';
  const sub = scheduleTextOf(data) || '预计上线时间待公布';
  return `<span class="reserve-main">${main}</span><span class="reserve-sub">${esc(sub)}</span>`;
}
function reservationMeta(data) {
  const src = state.sourceItem && String(state.sourceItem.id) === String(data.id) ? state.sourceItem : {};
  return {
    seasonIndex: seasonNumber(data) || seasonNumber(src) || 0,
    albumId: String(data.albumId || src.albumId || ''),
    episodeLabel: src.episodeLabel || src.badge || data.episodeLabel || data.badge || '',
    schedulePublishTime: Number(data.schedulePublishTime || src.schedulePublishTime) || 0,
    subInfo: data.subInfo || src.subInfo || '',
    subscribeNum: Number(data.subscribeNum || src.subscribeNum) || 0
  };
}
function toggleReservation() {
  const data = state.detail;
  if (!data?.id) return;
  const source = contentSource || data.source || 'hongguo';
  const next = !isReserved(data.id, source);
  const action = next ? 'reservation-add' : 'reservation-remove';
  api(action, { id: String(data.id), source, title: data.title || '', cover: data.cover || '', ...reservationMeta(data) })
    .then(() => {
      setReserved(data.id, source, next);
      updateDetailInPlace();
      toast(next ? '已预约，上线后自动提醒你' : '已取消预约');
    })
    .catch(error => toast(error.message || '操作失败', true));
}

let reserveTimer = 0;
let reserveCurrent = null;
function closeReserveNotice(showNext) {
  clearTimeout(reserveTimer);
  document.getElementById('reserve-notice')?.remove();
  reserveCurrent = null;
  /* 关掉一条接着弹队列里的下一条，每条展示时各自 ack；点「立即播放」不接着弹，
     剩下的没展示不确认，下次 check 再提醒。 */
  if (showNext && window.__reserveQueue?.length) {
    showReserveNotice(window.__reserveQueue.shift());
  }
}
function showReserveNotice(item) {
  if (!item?.id) return;
  closeReserveNotice();
  const layer = document.createElement('div');
  layer.id = 'reserve-notice';
  layer.className = 'reserve-notice';
  layer.setAttribute('role', 'dialog');
  layer.innerHTML = `<div class="reserve-card">
    <div class="reserve-kicker">预约提醒</div>
    <h2>您预约的剧已上线</h2>
    <p class="reserve-title">${esc(item.title || '剧集')}</p>
    <p class="reserve-sub">立即播放</p>
    <div class="reserve-actions">
      <button type="button" class="reserve-play" data-reserve-play="1">立即播放</button>
      <button type="button" class="reserve-close" data-reserve-close="1">知道了</button>
    </div></div>`;
  layer.querySelector('[data-reserve-play]').onclick = () => playReserved(item);
  layer.querySelector('[data-reserve-close]').onclick = () => closeReserveNotice(true);
  document.body.appendChild(layer);
  reserveTimer = setTimeout(() => closeReserveNotice(true), 7000);
  /* 真正挂上 DOM 才算展示：这时才确认并清本地预约标记，展示失败不 ack。 */
  if (document.getElementById('reserve-notice') === layer) {
    reserveCurrent = item;
    setReserved(item.id, item.source, false);
    ackReservation(item);
  }
}
window.hgReservationReady = items => {
  if (!Array.isArray(items) || !items.length) return;
  // 手机端一次弹一条，其余留在队列里依次弹；未确认的下次 check 会再回，
  // 与正在展示/已排队的同 id+源去重，别重复弹同一条。
  const queue = window.__reserveQueue || (window.__reserveQueue = []);
  const seen = new Set(queue.concat(reserveCurrent || []).map(it => reservationKey(it.source, it.id)));
  for (const item of items) {
    if (!item?.id || seen.has(reservationKey(item.source, item.id))) continue;
    seen.add(reservationKey(item.source, item.id));
    queue.push(item);
  }
  if (!document.getElementById('reserve-notice') && window.__reserveQueue.length) {
    showReserveNotice(window.__reserveQueue.shift());
  }
};
function playReserved(item) {
  closeReserveNotice();
  if (!item?.id) return;
  // 先关掉可能还开着的旧气泡，再进详情；详情一到就起播第 1 集
  goDetail(String(item.id), null, { id: item.id, title: item.title || '', cover: item.cover || '' });
  const wait = setInterval(() => {
    if (state.route !== 'detail') { clearInterval(wait); return; }
    if (state.detail && !state.detailLoading && String(state.detail.id) === String(item.id)) {
      clearInterval(wait);
      if (asArray(state.detail.episodes).length) openPlayer(1, false);
    }
  }, 120);
  setTimeout(() => clearInterval(wait), 8000);
}

function renderDetail() {
  let data = state.detail;
  if (!data) { renderSkeleton(); return; }
  /* 详情封面兜底：v0.31.115 修正 —— 集数加载出来后封面消失。
     根因：fresh 详情接口带回的 cover 常常是「非空但加载不出来」的 URL（签名过期/占位路径），
     上一版只在 !data.cover（空值）时才兜底，这种坏 URL 盖掉了点进来那张卡片上的好封面。
     现在改成卡片封面优先：只要点进来那张卡片有封面，就始终用它渲染顶部，
     不让 fresh 的 cover 冲掉它——用户点进来时看到的就是这张，加载集数后不该变没。
     卡片没有时再退到按剧名记过的封面，最后才用详情接口自己的 cover。
     仍不改动 state.detail，只影响这一次渲染。 */
  {
    const card = state.sourceItem && String(state.sourceItem.id) === String(data.id) ? state.sourceItem.cover : '';
    const byTitle = data.title ? loadTitleCovers().get(String(data.title)) : '';
    const reliable = card || byTitle;
    if (reliable && reliable !== data.cover) data = { ...data, cover: reliable };
  }
  const loading = state.detailLoading;
  const emptyEp = !loading && !asArray(data.episodes).filter(item => Number(item.number) > 0).length;
  window.AndroidHost?.setDetailMode?.(true);
  /* 首帧即使还在等剧集，也用 seed 里已有的集数/评分为 meta，别显示「正在获取内容…」；
     剧集区是唯一必须等异步的部分。 */
  const meta = [data.score, detailMetaText(data, emptyEp)].filter(Boolean).join(' · ') || (loading ? '正在获取内容…' : '');
  /* 外面卡片那张已解码的封面：直接给详情封面/背景带上 src，命中 loadCoverInto「已有 src 放行」，
     跳过 getCover 往返 + 解码，点进来就是那张图本身，不再闪灰白。 */
  const seedSrc = state.coverSeedSrc && data.cover ? ` src="${esc(state.coverSeedSrc)}"` : '';
  /* 模糊背景 src 锁定：进详情主干会 renderDetail() 2~3 次（缓存/bookmark/fresh），
     每次整页重建 content.innerHTML。背景原先带 data-cover，重建后会被 hydrateImages 重新取图，
     异步回填和重建错位就中途换成另一张图的取景——blur 后色块重分布，慢放就是「背景取图变大/变一下」，
     转场克隆层与真实页交接还会再错一拍。背景只是 blur(16px) 装饰层，全程锁定同一张即可：
     优先复用上一帧已解码的 src，否则用封面种子；且不再带 data-cover，彻底不参与二次取图。 */
  const prevBg = content.querySelector('.detail-blur-bg img');
  const bgSrc = (prevBg && prevBg.naturalWidth > 0 && prevBg.getAttribute('src')) || state.coverSeedSrc || '';
  const bgSrcAttr = bgSrc ? ` src="${esc(bgSrc)}"` : '';
  /* 没有封面种子时（搜索联想、继续观看、刷剧进详情等入口拿不到来源卡已解码图），
     背景必须自己走封面加载链：带 data-cover 让 hydrateImages 取图，详情封面加载完
     loadCoverInto 也会把同一张 src 交给背景。加载成功后下一帧 prevBg 锁定 src、
     不再带 data-cover，取景不二次变化。以前无种子时背景是无 src 无 data-cover 的
     空 img，永远不出图——搜索联想进详情没模糊背景就是这个。 */
  const bgCoverAttr = !bgSrc && data.cover ? ` data-cover="${esc(data.cover)}"` : '';
  content.innerHTML = `<div class="detail-page detail-v2" data-detail-id="${esc(data.id)}">
    <div class="detail-blur-bg" aria-hidden="true"><img${bgSrcAttr}${bgCoverAttr} alt=""></div>
    <div class="detail-art"><img${seedSrc} data-cover="${esc(data.cover)}" alt=""></div><div class="detail-copy"><div class="detail-v2-head"><div class="detail-v2-head-inner"><h1>${esc(data.title)}</h1>
    <p class="detail-meta"><span class="detail-meta-text">${esc(meta)}</span></p>
    <div class="detail-producer-card" data-producer-card-slot></div></div></div>
    <div class="detail-ep-head detail-desc-head"><h2>简介</h2></div>
    <div class="detail-desc-wrap"><p class="detail-description">${esc(indentDescription(data.description || ''))}</p></div>
    ${privateMode() ? '' : '<section class="detail-cast-section" id="detail-cast" hidden><h2>演员</h2><div class="detail-cast-strip"></div></section>'}
    <div class="detail-buttons"><button class="detail-play${emptyEp ? ' reserve-btn' : ''}" type="button" data-play="1" data-reserve="${emptyEp ? '1' : ''}" ${loading ? 'disabled' : ''}>${emptyEp ? reserveButtonInner(data) : `<svg class="play-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.5v15l13-7.5z"/></svg><span>${resumeLabel()}</span>`}</button><button class="detail-restart" type="button" data-restart="1" aria-label="从头播放" title="从头播放" ${resumeReady() && !emptyEp ? '' : 'hidden'}>${icon('restart')}</button><button class="bookmark-button" type="button" data-bookmark="1" aria-label="${state.bookmarked ? '取消收藏' : '收藏'}" ${loading ? 'disabled' : ''}>${state.bookmarked ? '★' : '☆'}</button><button class="detail-download" type="button" data-download="1" ${loading ? 'disabled' : ''}>下载</button></div>
    ${loading ? '<div class="detail-loading" role="status">正在获取选集…</div>' : `<div class="detail-episodes" id="detail-episodes" ${emptyEp ? 'hidden' : ''}>${detailEpisodeSection(data)}</div>`}<div class="detail-extras" id="detail-extras"></div></div></div>`;
  hydrateImages();
  ensureDetailFilled();
  paintProducerCard(data.id);
  scheduleDetailExtras(data);
  loadDetailCast(data);
}

/* 分集/收藏/预约晚到时局部更新（316）：同剧详情页已在屏上就只换
   meta、按钮行和选集区，绝不整页 renderDetail 重建 DOM——整页
   重建会打断正在横滑的演员行（Gy 录屏：刚进详情滑演员，分集
   一到卡一下）。演员行、简介、背景节点原样不动，滑动不中断；
   选集在原地从「正在获取选集…」换成网格。页不在屏/换了剧才
   回落整页渲染。 */
function updateDetailInPlace() {
  const data = state.detail;
  const page = content.querySelector('.detail-page');
  if (!data || !page || String(page.dataset.detailId) !== String(data.id)) { renderDetail(); return; }
  const loading = state.detailLoading;
  const emptyEp = !loading && !asArray(data.episodes).filter(item => Number(item.number) > 0).length;
  const meta = [data.score, detailMetaText(data, emptyEp)].filter(Boolean).join(' · ') || (loading ? '正在获取内容…' : '');
  const metaEl = page.querySelector('.detail-meta-text');
  if (metaEl) metaEl.textContent = meta;
  const titleEl = page.querySelector('.detail-v2-head h1');
  if (titleEl && data.title) titleEl.textContent = data.title;
  const descEl = page.querySelector('.detail-description');
  if (descEl && data.description) descEl.textContent = indentDescription(data.description);
  const buttons = page.querySelector('.detail-buttons');
  if (buttons) {
    buttons.innerHTML = `<button class="detail-play${emptyEp ? ' reserve-btn' : ''}" type="button" data-play="1" data-reserve="${emptyEp ? '1' : ''}" ${loading ? 'disabled' : ''}>${emptyEp ? reserveButtonInner(data) : `<svg class="play-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.5v15l13-7.5z"/></svg><span>${resumeLabel()}</span>`}</button><button class="detail-restart" type="button" data-restart="1" aria-label="从头播放" title="从头播放" ${resumeReady() && !emptyEp ? '' : 'hidden'}>${icon('restart')}</button><button class="bookmark-button" type="button" data-bookmark="1" aria-label="${state.bookmarked ? '取消收藏' : '收藏'}" ${loading ? 'disabled' : ''}>${state.bookmarked ? '★' : '☆'}</button><button class="detail-download" type="button" data-download="1" ${loading ? 'disabled' : ''}>下载</button>`;
  }
  const loadingEl = page.querySelector('.detail-loading');
  let epHost = page.querySelector('#detail-episodes');
  if (!loading && loadingEl) {
    const host = document.createElement('div');
    host.className = 'detail-episodes';
    host.id = 'detail-episodes';
    if (emptyEp) host.hidden = true;
    host.innerHTML = detailEpisodeSection(data);
    loadingEl.replaceWith(host);
    epHost = host;
  } else if (!loading && epHost) {
    epHost.innerHTML = detailEpisodeSection(data);
    epHost.hidden = emptyEp;
  }
  ensureDetailFilled();
  paintProducerCard(data.id);
  scheduleDetailExtras(data);
}

/*
 * 详情页附加内容：制作方（塞进标题下那行「共 N 集」右侧）+ 相关作品。
 *
 * 都不阻塞主详情：主详情先出，这两块各自异步填，失败就不显示，不影响播放按钮和选集。
 * 热评已经去掉：三米外看剧的人不会先读三条评论，倒是把选集挤到了第二屏。
 * 私密（黄果）模式没有这些接口，直接不渲染。
 */
const detailExtrasCache = new Map();
let detailExtrasToken = 0;

/* 演员表：简介与选集之间，单行横向可滑动；点头像弹简介+参演作品。
   进详情主干会多次 renderDetail()（缓存命中/bookmark/fresh 各一次），每次都重建
   content.innerHTML。若不缓存，演员区就会「显示→清空重建→异步再显示」反复闪，头像也
   跟着重新解码。这里按剧缓存演员数据、按 URL 缓存已解码头像 dataURL，命中即同步直出，
   只在首次真正异步取一次；配合 CSS 常驻占位高度，下方「选集」也不再上下跳。 */
const castCache = new Map();          // seriesId -> { actors, contentType }
const avatarDataCache = new Map();    // avatar url -> 已解码的 dataURL
const castWorksCache = new Map();     // 演员 uid|encId -> works[]，返回恢复卡片时同步直出
let castToken = 0;
function loadDetailCast(data) {
  const sec = document.getElementById('detail-cast');
  if (!sec || !data || !data.id) return;
  const strip = sec.querySelector('.detail-cast-strip');
  if (privateMode()) { strip.innerHTML = ''; return; }
  const cached = castCache.get(String(data.id));
  if (cached) { renderDetailCast(sec, cached.actors, cached.contentType); paintProducerCard(data.id); return; }
  strip.innerHTML = '';
  const token = ++castToken;
  api('cast', { id: data.id }).then(res => {
    if (token !== castToken) return;
    /* 无演员（含只有出品方）：整段删掉不占位，下方按钮直接顶上来；空结果也缓存，
       重渲染不再闪出空演员区。出品方卡在标题区照常画。 */
    const val = { actors: asArray(res && res.actors), contentType: Number(res && res.contentType) || 0 };
    if (!val.actors.some(a => a.duty !== '出品方')) {
      castCache.set(String(data.id), val);
      if (sec.isConnected) sec.hidden = true;
      paintProducerCard(data.id);
      return;
    }
    castCache.set(String(data.id), val);
    renderDetailCast(sec, val.actors, val.contentType);
    paintProducerCard(data.id);
    /* 相关作品若先到、出品方署名后到：补上署名重新分组（不再调旧制作方接口） */
    const extras = detailExtrasCache.get(data.id);
    if (extras && asArray(extras.related).length && state.detail
      && String(state.detail.id) === String(data.id)) {
      extras.producer = studioCreditOf(data.id);
      renderDetailExtras(document.getElementById('detail-extras'), extras, data);
    }
  }).catch(() => {});
}
function renderDetailCast(sec, actors, contentType) {
  const strip = sec.querySelector('.detail-cast-strip');
  /* 出品方已上移到标题区做成独立卡片（点它复用演员弹窗看作品），演员条只留真正的演员：
     漫剧的「出品方」组、真人剧从 celebrity/list 补的那条，都从这行剔除，避免同一部剧里
     出品方出现两次。剔除后用新下标数组渲染，data-i 直接对应 castList，点击映射不会错位。 */
  const castList = actors.filter(a => a.duty !== '出品方');
  if (!castList.length) { sec.hidden = true; strip.innerHTML = ''; return; }
  sec.hidden = false;
  strip.innerHTML = castList.map((a, i) => {
    /* 副标题按数据本身判断，不信 contentType：
       漫剧演员带 duty（主演/配角），真人剧带 role（饰演角色）。
       以前按 contentType 分支 + role||name 兜底，手机本地 V5 抓的 contentType
       不一定是 1004，漫剧演员就掉进真人分支、role 为空退回 name，变成
       「姚慧下面又写姚慧」。有 duty/role 就显示，绝不回落成名字。 */
    const duty = a.duty || '';
    const sub = duty || (a.role || '');
    const av = String(a.avatar || '').replace(/"/g, '&quot;');
    // 已解码过就同步带 src 直出，零闪烁；否则留 data-avatar 走异步解码
    const decoded = a.avatar ? avatarDataCache.get(a.avatar) : null;
    const srcAttr = decoded ? ` src="${esc(decoded)}"` : '';
    return `<button class="detail-cast-card" type="button" data-i="${i}">`
      + `<img${srcAttr} data-avatar="${av}" alt="" loading="lazy">`
      + `<span class="dc-name">${esc(a.name || '')}</span>`
      + `<span class="dc-role${duty ? ' duty' : ''}">${esc(sub)}</span>`
      + `</button>`;
  }).join('');
  strip.querySelectorAll('.detail-cast-card').forEach(btn => {
    loadCastAvatar(btn.querySelector('img'));
    btn.onclick = () => showActorDetail(castList[+btn.dataset.i]);
  });
  /* 两端羽化：左右屏幕边框渐隐成「缓慢消失」，不再被容器硬切出一条直线。
     无例外：头像初始没紧贴左边框，未滑动时左缘同样渐隐，滑到最右右缘
     同样渐隐（315 Gy 纠正）。onscroll 覆盖式绑定，重渲染不叠加监听。 */
  updateCastStripFade(strip);
  strip.onscroll = () => updateCastStripFade(strip);
  requestAnimationFrame(() => updateCastStripFade(strip));
}
/* 演员条羽化遮罩：两端 alpha 渐隐。FADE 约半个头像宽，消失更柔和。 */
function updateCastStripFade(strip) {
  if (!strip) return;
  const FADE = 28;
  const max = strip.scrollWidth - strip.clientWidth;
  if (max <= 1) { strip.style.webkitMaskImage = ''; strip.style.maskImage = ''; return; }
  /* 无例外：两侧边框恒羽化，不看 scrollLeft 贴边状态。 */
  const l = FADE;
  const r = FADE;
  const g = `linear-gradient(to right, transparent 0, #000 ${l}px, #000 calc(100% - ${r}px), transparent 100%)`;
  strip.style.webkitMaskImage = g;
  strip.style.maskImage = g;
}
/* 头像统一走 avatar 桥接：真人剧 HEIC 由原生解码成 JPEG，漫剧普通图原样返回。
   解码结果按 URL 缓存，重渲染/弹窗复用，不再重复往返。 */
function loadCastAvatar(img) {
  if (!img) return;
  const url = img.dataset.avatar || '';
  if (!url) { img.style.visibility = 'hidden'; return; }
  const decoded = avatarDataCache.get(url);
  if (decoded) { img.src = decoded; return; }
  api('avatar', { url }).then(src => {
    avatarDataCache.set(url, src);
    if (img.isConnected && img.dataset.avatar === url) img.src = src;
  }).catch(() => { img.style.visibility = 'hidden'; });
}
/**
 * 参演作品归族：剧名主体（剥掉「第N季」/集数/标点）4 字以上且相同的合成一个合集，
 * 组内季号升序（第一季在前、旧到新），只有一季的降级为单卡。
 * 归族键用 relatedBase（与搜索页同源），保证「聚宝仙盆之…真BOSS」各季归到一起。
 */
function groupCastWorks(works) {
  const groups = new Map();
  const entries = [];
  works.forEach((w, idx) => {
    const base = relatedBase(w.title);
    if (!base || base.length < 3) { entries.push({ kind: 'single', w, idx }); return; }
    /* 归族键取剧名主体前 3 字：开头 3 字相同即视为同系列，合为一个合集。
       放宽到 3 字后，「逆苍生」/「逆苍生第二季」这种短剧名也能归到一起。 */
    const key = base.slice(0, 3);
    if (!groups.has(key)) groups.set(key, { base, items: [], order: idx });
    groups.get(key).items.push({ w, season: relatedSeason(w) || 0, idx });
  });
  groups.forEach(g => {
    if (g.items.length <= 1) { entries.push({ kind: 'single', w: g.items[0].w, idx: g.items[0].idx }); return; }
    /* 旧到新：季号升序；无季号（第1季省略写法）排最前，同季号按原顺序 */
    g.items.sort((a, b) => (a.season || 0) - (b.season || 0) || a.idx - b.idx);
    entries.push({ kind: 'series', base: g.base, items: g.items, idx: g.order });
  });
  entries.sort((a, b) => a.idx - b.idx);
  return entries;
}

function showActorDetail(a, restoreSeriesIdx) {
  const ov = document.getElementById('cast-overlay');
  /* 记住当前弹的是谁：从卡片里的作品跳详情 B 时压栈，返回 A 时据此恢复卡片 */
  if (ov) { ov._actor = a; ov._seriesIdx = (restoreSeriesIdx == null ? null : restoreSeriesIdx); }
  document.getElementById('cast-title').textContent = a.name || '';
  document.getElementById('cast-detail-duty').textContent = a.duty ? a.duty : (a.role ? '饰 ' + a.role : '');
  document.getElementById('cast-detail-intro').textContent = a.intro || '暂无简介';
  const av = document.getElementById('cast-detail-avatar');
  av.onerror = () => { av.style.visibility = 'hidden'; };
  av.removeAttribute('src');
  av.style.visibility = 'visible';
  if (a.avatar) {
    const decoded = avatarDataCache.get(a.avatar);
    if (decoded) av.src = decoded;
    else api('avatar', { url: a.avatar })
      .then(src => { avatarDataCache.set(a.avatar, src); av.src = src; })
      .catch(() => { av.style.visibility = 'hidden'; });
  } else av.style.visibility = 'hidden';
  const host = document.getElementById('cast-detail-works');
  const worksKey = (a.uid || '') + '|' + (a.encId || '');
  /* 点作品卡进详情：读已解码封面的 currentSrc 做种子，首帧出标题+封面不闪灰底 */
  const bindWorkCard = (el, w) => {
    el.onclick = () => {
      const sid = String(w.seriesId || '');
      if (!/^\d+$/.test(sid)) return;
      const workImg = el.querySelector('img[data-cover]');
      const coverSrc = workImg && workImg.naturalWidth ? (workImg.currentSrc || workImg.src || '') : '';
      goDetail(sid, null, {
        id: Number(sid), title: String(w.title || ''),
        cover: workImg?.dataset.cover || String(w.cover || ''), coverSrc
      });
    };
  };
  const singleCardHtml = w => {
    const cover = String(w.cover || '').replace(/"/g, '&quot;');
    const sid = String(w.seriesId || '');
    return `<button class="cast-work" type="button"${/^\d+$/.test(sid) ? ` data-sid="${sid}"` : ''}>`
      + `<img data-cover="${cover}" alt="">`
      + `<span class="cw-title">${esc(w.title || '')}</span>`
      + (w.copyright || w.subTitle ? `<span class="cw-sub">${esc(w.copyright || w.subTitle)}</span>` : '')
      + `</button>`;
  };
  /* 合集卡：封面用第一季（组已按旧到新排），标题是剧名主体，角标共 N 季 */
  const seriesCardHtml = entry => {
    const head = entry.items[0].w;
    const cover = String(head.cover || '').replace(/"/g, '&quot;');
    return `<button class="cast-work cast-series" type="button" data-series="${entry.idx}">`
      + `<img data-cover="${cover}" alt="">`
      + `<span class="cw-series-badge">合集 · ${entry.items.length} 季</span>`
      + `<span class="cw-title">${esc(stripSeasonTitle(head.title))}</span>`
      + `</button>`;
  };
  const paintWorks = works => {
    if (!works.length) { host.innerHTML = '<p class="cast-none">暂无参演作品</p>'; return; }
    const entries = groupCastWorks(works);
    host.innerHTML = entries.map(e => e.kind === 'series' ? seriesCardHtml(e) : singleCardHtml(e.w)).join('');
    paintCoversIn(host);
    host.querySelectorAll('.cast-work[data-sid]').forEach((el, i) => {
      const w = works.find(x => String(x.seriesId || '') === el.dataset.sid);
      if (w) bindWorkCard(el, w);
    });
    host.querySelectorAll('.cast-series').forEach(el => {
      el.onclick = () => {
        const entry = entries.find(e => e.kind === 'series' && String(e.idx) === el.dataset.series);
        if (entry) paintSeries(entry);
      };
    });
    /* 从合集里点季进新剧再返回：恢复展开态（首次进入 _seriesIdx 为 null，正常显示网格） */
    if (ov._seriesIdx != null) {
      const restore = entries.find(e => e.kind === 'series' && e.idx === ov._seriesIdx);
      if (restore) paintSeries(restore);
    }
  };
  /* 展开合集：列出该系列各季（第一季在前），顶部返回条回作品网格 */
  const paintSeries = entry => {
    ov._seriesIdx = entry.idx;
    const head = entry.items[0].w;
    host.innerHTML = `<div class="cast-series-head"><button type="button" class="cast-series-back">‹ 返回</button>`
      + `<span>${esc(stripSeasonTitle(head.title))} · 共 ${entry.items.length} 季</span></div>`
      + `<div class="cast-series-seasons">${entry.items.map((it, n) => {
          const cover = String(it.w.cover || '').replace(/"/g, '&quot;');
          const sid = String(it.w.seriesId || '');
          return `<button class="cast-work" type="button"${/^\d+$/.test(sid) ? ` data-sid="${sid}"` : ''}>`
            + `<img data-cover="${cover}" alt="">`
            + `<span class="cw-title">第 ${it.season || n + 1} 季</span>`
            + (it.w.subTitle ? `<span class="cw-sub">${esc(it.w.subTitle)}</span>` : '')
            + `</button>`;
        }).join('')}</div>`;
    paintCoversIn(host);
    host.querySelector('.cast-series-back').onclick = () => { ov._seriesIdx = null; paintWorks(castWorksCache.get(worksKey) || []); };
    host.querySelectorAll('.cast-series-seasons .cast-work[data-sid]').forEach(el => {
      const w = entry.items.find(it => String(it.w.seriesId || '') === el.dataset.sid);
      if (w) bindWorkCard(el, w.w);
    });
  };
  const cachedWorks = castWorksCache.get(worksKey);
  if (cachedWorks) { paintWorks(cachedWorks); ov.hidden = false; return; }
  host.innerHTML = '<div class="cast-loading">加载中…</div>';
  ov.hidden = false;
  api('cast-works', { uid: a.uid || '', encId: a.encId || '' }).then(res => {
    const works = asArray(res && res.works);
    castWorksCache.set(worksKey, works);
    paintWorks(works);
  }).catch(() => { host.innerHTML = '<p class="cast-none">作品加载失败</p>'; });
}

function scheduleDetailExtras(data) {
  if (!data || !data.id || privateMode()) return;
  const token = ++detailExtrasToken;
  const cached = detailExtrasCache.get(data.id);
  if (cached) { renderDetailExtras(document.getElementById('detail-extras'), cached, data); return; }
  /* 相关作品分组的署名走 cast 里 duty==='出品方'（studioCreditOf），
     旧 producer 接口已废弃不再调用；cast 后到时 loadDetailCast 会补分组。 */
  const result = { related: [], producer: studioCreditOf(data.id), id: data.id };
  api('related', { id: data.id, title: data.title || '' }).then(res => {
    result.related = asArray(res.items);
    if (token !== detailExtrasToken) return;
    detailExtrasCache.set(data.id, result);
    if (state.detail && String(state.detail.id) === String(data.id)) renderDetailExtras(document.getElementById('detail-extras'), result, data);
  }).catch(() => { });
}

/**
 * 标题区出品方卡片：左半圆头像咬住矩形、矩形贴屏幕右边框、左浓右透明的渐变填充。
 * 数据走本剧 cast 里 duty==='出品方' 的那条（真人剧由后端从 celebrity/list 补、漫剧本来就有），
 * 权威同源，不再用旧的 producer 胶囊接口；点卡片复用 showActorDetail 看简介+出品作品。
 * cast 异步返回，命中缓存同步直出、否则等 loadDetailCast 回填；多次 renderDetail 重建 DOM 时
 * 用 id 守卫避免旧剧数据串进新页。
 */
function studioOf(id) {
  const cached = castCache.get(String(id));
  const p = cached && cached.actors.find(a => a.duty === '出品方');
  return p && p.name ? p : null;
}
function studioCreditOf(id) {
  const p = studioOf(id);
  return p ? { name: p.name, author: p.name, mediaId: '' } : null;
}
function paintProducerCard(id) {
  const slot = document.querySelector('[data-producer-card-slot]');
  if (!slot) return;
  const cached = castCache.get(String(id));
  const p = cached && (cached.actors.find(a => a.duty === '出品方'));
  if (!p || !p.name) { slot.innerHTML = ''; return; }
  if (slot._pid === String(id) && slot.firstChild) return;
  slot._pid = String(id);
  const av = String(p.avatar || '').replace(/"/g, '&quot;');
  const decoded = p.avatar ? avatarDataCache.get(p.avatar) : null;
  const srcAttr = decoded ? ` src="${esc(decoded)}"` : '';
  slot.innerHTML = `<button class="dpcard" type="button">`
    + `<img class="dpcard-av"${srcAttr} data-avatar="${av}" alt="">`
    + `<span class="dpcard-body"><span class="dpcard-text">`
    + `<span class="dpcard-name">${esc(p.name)}</span>`
    + `<span class="dpcard-sub">出品方 · 查看作品</span>`
    + `</span><span class="dpcard-arrow">›</span></span></button>`;
  loadCastAvatar(slot.querySelector('.dpcard-av'));
  slot.querySelector('.dpcard').onclick = () => showActorDetail(p);
  /* 标题/共N集左缘对齐头像左缘由 CSS 的 --pc-head-left:calc(100vw - 218.5px) 首帧算好，
     卡片宽度固定(.dpcard-text 恒宽 91px)，无需等 cast 回来量测，任何屏宽都不跳。
     名字超长走 ellipsis，不改变卡片宽度，所以标题位置也不受异步名字影响。 */
}

function renderDetailExtras(host, result, data) {
  if (!host) return;
  /* 后端没标季号的，这里按标题把「第 N 季」补出来：排序生效也看得见 */
  const related = sortRelated(asArray(result.related), data && data.title).map(item => {
    const season = relatedSeason(item);
    return season > 0 && !item.season ? { ...item, season: `第${season}季` } : item;
  });
  if (!related.length) { detailRelatedGroups = []; host.innerHTML = ''; return; }
  /* 制作方 × 标题两把尺子一起量：同制作方且标题同源的聚成卡片组放在最前，
     同制作方的单卡其次，其余平台推荐维持原顺序。 */
  detailRelatedGroups = buildRelatedGroups(related, result.producer);
  host.innerHTML = `<section class="detail-section"><h2>相关作品</h2><div class="detail-related-grid">${
    detailRelatedGroups.map((block, index) => block.group ? relatedGroupCard(block, index) : relatedCard(block.item)).join('')
  }</div></section>`;
  hydrateImages();
  /* 相关作品等海报加载好再整体淡入：主内容（封面/背景/标题/简介/剧集）先出，
     这里不抢跑。海报没到位时 .detail-extras 保持透明，避免深色模糊底上出现大块白片。
     第一张海报到位即显示，网络差时 3.5s 兜底，绝不让它永远不出现。 */
  if (!host.classList.contains('detail-extras')) return;
  const imgs = [...host.querySelectorAll('img[data-cover]')];
  if (!imgs.length) return;
  host.classList.add('is-waiting');
  let shown = false;
  const show = () => { if (!shown) { shown = true; host.classList.remove('is-waiting'); } };
  let loaded = 0;
  imgs.forEach(img => {
    const tick = () => { if (++loaded >= 1) show(); };
    if (img.naturalWidth > 0) tick();
    else { img.addEventListener('load', tick, { once: true }); img.addEventListener('error', tick, { once: true }); }
  });
  setTimeout(show, 3500);
}

/*
 * 相关作品排序：同一部剧的其他季 → 同 IP 的其他剧 → 平台推荐。
 *
 * 不能只信后端的 season / seasonIndex：真人短剧的相关作品常常既没有 season_index，
 * 也没有「第 N 季」标签，全被当成普通推荐，排到哪算哪 —— 用户看到的就是「明明识别
 * 得到第二季第三季，却没排在前面」。所以这里按标题本体判断同一部剧：去掉标点、
 * 季号、「全 N 集」这类尾巴之后同名的，就是同一部。
 */
const CN_DIGITS = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

function relatedBase(title) {
  return String(title || '')
    .replace(/[（(【[]?[全共]?\s*[0-9]{1,4}\s*集[)）】\]]?/g, '')
    .replace(/第\s*[0-9一二三四五六七八九十百]{1,3}\s*[季部期篇]/g, '')
    .replace(/season\s*[0-9]{1,2}/ig, '')
    .replace(/[\s·・:：;；,，.。、!！?？\-—_|/\\"'“”‘’（）()《》【】\[\]…～]/g, '')
    .toLowerCase();
}

/** 季号：优先用后端字段，没有再抠标题里的「第 N 季 / 第二部」。 */
function relatedSeason(item) {
  const fromField = Number(item && item.seasonIndex) || 0;
  if (fromField > 0) return fromField;
  const title = String((item && item.title) || '');
  const digits = title.match(/第\s*([0-9]{1,2})\s*[季部期篇]/);
  if (digits) return Number(digits[1]);
  const chinese = title.match(/第\s*([一二三四五六七八九十]{1,3})\s*[季部期篇]/);
  if (!chinese) return 0;
  const text = chinese[1];
  if (text === '十') return 10;
  if (text.length === 1) return CN_DIGITS[text] || 0;
  if (text[0] === '十') return 10 + (CN_DIGITS[text[1]] || 0);
  if (text[1] === '十') return (CN_DIGITS[text[0]] || 0) * 10 + (CN_DIGITS[text[2]] || 0);
  return 0;
}

/** 同 IP：一方包含另一方，或者开头一大段名字相同（衍生剧常这样）。 */
function sameIpBase(a, b) {
  if (!a || !b) return false;
  if (a.includes(b) || b.includes(a)) return true;
  const shorter = Math.min(a.length, b.length);
  let i = 0;
  while (i < shorter && a[i] === b[i]) i++;
  return i >= 4 && i >= shorter * .6;
}

function sortRelated(items, currentTitle) {
  const base = relatedBase(currentTitle);
  const rank = item => {
    const other = relatedBase(item.title);
    if (!other) return 2;
    const sameWork = (base && other === base) ||
      (relatedSeason(item) > 0 && base && sameIpBase(base, other));
    if (sameWork) return 0;
    return sameIpBase(base, other) ? 1 : 2;
  };
  return items
    /* 同一部剧、又没有季号的条目 = 这部剧自己（不同 id 的同一部），别摆在第一位 */
    .filter(item => !(base && relatedBase(item.title) === base && relatedSeason(item) === 0))
    .map((item, index) => ({ item, index, rank: rank(item) }))
    .sort((a, b) => a.rank - b.rank ||
      (a.rank === 0 ? relatedSeason(a.item) - relatedSeason(b.item) : 0) ||
      a.index - b.index)
    .map(entry => entry.item);
}

function relatedCard(item) {
  const label = item.season || (item.upcoming ? '待上线' : item.episodeLabel || '');
  const letter = String(item.title || '剧').slice(0, 1);
  return `<button class="film-card detail-related-card" type="button" data-open-id="${esc(item.id)}" aria-label="查看${esc(item.title || '')}">
    <span class="poster loading"><span class="poster-letter">${esc(letter)}</span><img data-cover="${esc(item.cover || '')}" alt=""></span>
    <span class="film-title">${esc(item.title || '')}</span>
    <span class="film-info">${esc(label)}${item.upcoming ? ' · 待上线' : ''}</span></button>`;
}

/* ---------------- 相关作品：制作方 × 标题 双向筛选后分组 ---------------- */

/* 署名归一：同一家制作方常写成「某某文化」「某某文化传媒有限公司」，
   不削掉尾巴，同一家永远对不上，卡片组也就永远聚不起来。 */
function creditFlatten(name) {
  const text = String(name || '').replace(/[\s·・:：;；,，.。、!！?？\-—_|/\\"'“”‘’（）()《》【】\[\]…～]/g, '');
  return text.replace(/(有限责任公司|股份有限公司|有限公司|文化传媒|影视传媒|传媒|影视|文化|工作室)$/g, '').toLowerCase();
}

function creditOf(item) {
  return {
    author: String((item && (item.author || item.producer || item.name)) || ''),
    mediaId: String((item && item.mediaId) || '')
  };
}

/* 同一个制作方：两边都有 media_id 就严格比 ID，缺一边退回比署名。 */
function sameCredit(a, b) {
  const x = creditOf(a), y = creditOf(b);
  if (x.mediaId && y.mediaId) return x.mediaId === y.mediaId;
  const ka = creditFlatten(x.author), kb = creditFlatten(y.author);
  if (!ka || !kb) return false;
  return ka === kb || ka.includes(kb) || kb.includes(ka);
}

/* 标题是不是同一部：去季号后主体相同，或前 4 个字完全一样。 */
function sameSeriesTitle(a, b) {
  const ka = relatedBase(a), kb = relatedBase(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  const shorter = Math.min(ka.length, kb.length);
  let i = 0;
  while (i < shorter && ka[i] === kb[i]) i++;
  return i >= 4;
}

/* 组名取季号最小那条（无季号=第1季），把季号/集数尾巴削掉。 */
function groupTitleOf(members) {
  let best = null, bestSeason = 999;
  for (const item of members) {
    const season = relatedSeason(item);
    if (season < bestSeason) { bestSeason = season; best = item; }
  }
  const raw = String((best && best.title) || '');
  const stripped = raw
    .replace(/[（(【\[]?\s*第\s*[0-9一二三四五六七八九十]{1,3}\s*[季部期篇]\s*[)）】\]]?/g, '')
    .replace(/[（(【\[]?\s*[全共]?\s*[0-9]{1,4}\s*集\s*[)）】\]]?/g, '')
    .trim();
  /* 基名不一致的杂牌组取公共前缀当组名（≥4 字才认） */
  const bases = new Set();
  let prefix = String((members[0] && members[0].title) || '');
  for (const item of members) {
    const key = relatedBase(item.title);
    if (key) bases.add(key);
    const text = String(item.title || '');
    let n = 0;
    while (n < prefix.length && n < text.length && prefix.charAt(n) === text.charAt(n)) n++;
    prefix = prefix.slice(0, n);
  }
  prefix = prefix.replace(/[\s·・:：;；,，.。、!！?？\-—_|\\/"'“”‘’（）()《》【】\[\]…～]+$/, '').trim();
  if (bases.size > 1 && prefix.length >= 4 && prefix.length < stripped.length) return prefix;
  return stripped || raw;
}

/* 组在前 → 同制作方单卡 → 其余推荐 */
/* 两条能不能进同一组：彼此同一制作方；署名两边都没给时只容「去季号后标题相等」兜底。 */
function mergeableRelated(a, b) {
  if (sameCredit(a, b)) return true;
  const x = creditOf(a), y = creditOf(b);
  if (x.author || x.mediaId || y.author || y.mediaId) return false;
  return relatedBase(a.title) === relatedBase(b.title);
}

function buildRelatedGroups(items, producer) {
  const used = new Set(), out = [];
  items.forEach((seed, i) => {
    if (used.has(i)) return;
    used.add(i);
    const members = [seed];
    /* 判据是组内彼此同一制作方，不是都跟当前这部剧同一制作方 */
    let near = sameCredit(seed, producer);
    for (let j = i + 1; j < items.length; j++) {
      if (used.has(j)) continue;
      if (!mergeableRelated(items[j], seed)) continue;
      if (!sameSeriesTitle(seed.title, items[j].title)) continue;
      used.add(j);
      members.push(items[j]);
      if (!near && sameCredit(items[j], producer)) near = true;
    }
    if (members.length > 1) {
      members.sort((a, b) => relatedSeason(a) - relatedSeason(b));
      /* 同名同季重复的去掉，否则「全 N 季」虚高；AI 真人版基名不同不受影响 */
      const seen = new Set(), uniq = [];
      for (const it of members) {
        const key = relatedBase(it.title) + '|' + relatedSeason(it);
        if (seen.has(key)) continue;
        seen.add(key);
        uniq.push(it);
      }
      members.length = 0;
      members.push(...uniq);
    }
    if (members.length > 1) {
      out.push({ group: true, title: groupTitleOf(members), count: members.length,
        cover: (members[0] && members[0].cover) || '', items: members, order: i,
        rank: near ? 0 : 1 });
    } else {
      out.push({ group: false, item: members[0] || seed, order: i, rank: near ? 2 : 3 });
    }
  });
  out.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.order - b.order;
  });
  return out;
}

let detailRelatedGroups = [];

function relatedGroupCard(block, index) {
  const letter = String(block.title || '剧').slice(0, 1);
  return `<button class="film-card detail-related-card" type="button" data-related-group="${index}" aria-label="查看${esc(block.title || '')}系列">
    <span class="poster loading"><span class="poster-letter">${esc(letter)}</span><img data-cover="${esc(block.cover || '')}" alt=""><i class="group-badge">全 ${block.count} 季</i></span>
    <span class="film-title">${esc(block.title || '')}</span>
    <span class="film-info">${block.count} 部 · 点开看全部</span></button>`;
}

/** 一层列表：卡片组和制作方分组都用它，block 由调用方给。 */
function openGroupList(blocks, index) {
  const block = blocks && blocks[index];
  if (!block || !block.group) return;
  closeProducerPanel();
  const overlay = document.createElement('div');
  overlay.className = 'producer-overlay';
  overlay.innerHTML = `<section class="producer-panel" role="dialog" aria-modal="true" aria-label="${esc(block.title)}">
    <header><h2>${esc(block.title)}<span class="group-count">全 ${block.count} 季</span></h2></header>
    <div class="producer-list">${block.items.map(producerItemHtml).join('')}</div></section>`;
  document.body.appendChild(overlay);
  producerOverlay = overlay;
  updateBackEnabled();
  paintCoversIn(overlay);
  overlay.addEventListener('click', event => {
    if (event.target === overlay) { closeProducerPanel(); return; }
    const card = event.target.closest('[data-producer-id]');
    if (!card || !card.dataset.producerId) return;
    const id = card.dataset.producerId;
    closeProducerPanel();
    goDetail(id, null, { id, title: card.dataset.producerTitle || '', cover: card.dataset.producerCover || '' });
  });
}

function closeProducerPanel() {
  const overlay = producerOverlay;
  producerOverlay = null;
  if (overlay && overlay.isConnected) overlay.remove();
  updateBackEnabled();
  return Boolean(overlay);
}

function producerItemHtml(item) {
  return `<button class="producer-item" type="button" data-producer-id="${esc(item.id)}" data-producer-title="${esc(item.title || '')}" data-producer-cover="${esc(item.cover || '')}">
    <span class="producer-poster loading"><img data-cover="${esc(item.cover || '')}" alt=""></span>
    <span class="producer-copy"><strong>${esc(item.title || '')}</strong><em>${esc(item.episodeLabel || '查看详情')}</em></span></button>`;
}

/**
 * 详情页铺满兜底。
 * 不写进 CSS：`#app.route-detail .detail-page{min-height:100vh}` 这种全局规则会连带
 * 影响所有进详情的路径（实测把本来正常的入口也顶出屏幕）。这里改成渲染后实测一次，
 * 只有真的不够高才用视口高兜住，够高就把内联样式摘掉，别的路由完全不受影响。
 * 刷剧形态进来时 #scroll 刚从 display:none 恢复，首帧高度可能是 0，所以量两次。
 */
function ensureDetailFilled() {
  const scrollEl = document.getElementById('scroll');
  const page = content.querySelector('.detail-page');
  if (!page) return;
  if (scrollEl && getComputedStyle(scrollEl).display === 'none') scrollEl.style.removeProperty('display');
  const fit = () => {
    if (!page.isConnected) return;
    const need = window.innerHeight || document.documentElement.clientHeight || 0;
    if (need <= 0) return;
    if (page.getBoundingClientRect().height < need - 2) {
      page.style.minHeight = need + 'px';
      if (getComputedStyle(page).backgroundColor === 'rgba(0, 0, 0, 0)') page.style.backgroundColor = 'var(--bg)';
    } else if (page.style.minHeight) {
      page.style.removeProperty('min-height');
      page.style.removeProperty('background-color');
    }
  };
  fit();
  requestAnimationFrame(fit);
}

function searchFeedback() {
  if (state.searchPending) return '<div class="search-feedback" role="status" aria-live="polite"><span class="search-spinner" aria-hidden="true"></span><span>正在更新搜索结果…</span></div>';
  if (state.searchError) return `<div class="search-feedback search-feedback--error" role="status"><span>更新失败，当前显示缓存结果</span><button type="button" data-retry="search">重试</button></div>`;
  return '';
}
function renderSearchLoading() {
  content.innerHTML = `<section class="search-loading" role="status" aria-live="polite" aria-busy="true"><span class="search-spinner search-spinner--large" aria-hidden="true"></span><h1>正在搜索…</h1><p>${esc(state.query)}</p></section>`;
}
function renderSkeleton() {
  content.innerHTML = '<div class="skeleton-home" role="status" aria-label="正在加载内容"><div class="skeleton skeleton-hero"></div><div class="skeleton skeleton-title"></div><div class="skeleton-row"><div class="skeleton skeleton-poster"></div><div class="skeleton skeleton-poster"></div><div class="skeleton skeleton-poster"></div></div><div class="skeleton skeleton-line"></div></div>';
}
/* 分类 / 列表页的骨架：只铺三列海报。用首页那套带大 hero 的骨架会闪一下
   一大块轮播位，而这两页根本没有轮播。 */
function renderGridSkeleton() {
  let cells = '';
  for (let i = 0; i < 9; i += 1) cells += '<div class="skeleton skeleton-grid-poster"></div>';
  content.innerHTML = `<div class="skeleton-home" role="status" aria-label="正在加载内容"><div class="skeleton-grid">${cells}</div></div>`;
}
function renderError(error, retry) {
  if (state.route === 'detail') window.AndroidHost?.setDetailMode?.(false);
  if (/站点连接失败|站点请求失败|failed to connect|unable to resolve host|unknownhost|connectexception|sockettimeoutexception|timed? out|network is unreachable|connection reset|connection refused|网络|连接失败|无法连接/i.test(error?.message || '')) {
    content.innerHTML = `<div class="error-state error-state--network" role="alert">
      <div class="error-main">
        <svg class="error-icon" viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="24" cy="24" r="21"/><path d="m12 24 6-5 6 5 6-5 6 5"/></svg>
        <h1>网络走丢了</h1>
      </div>
      <div class="error-footer"><p>请尝试使用代理网络，或联系开发者。</p><button type="button" data-retry="${esc(retry)}">重新尝试</button></div>
    </div>`;
    return;
  }
  content.innerHTML = `<div class="error-state">${esc(error.message || '加载失败，请稍后重试')}<button type="button" data-retry="${esc(retry)}">重试</button></div>`;
}

function rememberScreen() {
  if (state.route === 'detail') return;
  const previewContent = content.cloneNode(true);
  previewContent.removeAttribute('id');
  // 带上「正在加载」标记的图克隆过来以后永远不会再请求，恢复出来就是一排白框
  swipeCleanCloneImages(previewContent);
  screenSnapshots[state.route] = {
    content: previewContent, scrollTop: scroll.scrollTop,
    source: contentSource, site: (state.privateSite && state.privateSite.id) || '',
    horizontalScroll: [...content.querySelectorAll('.film-row,.filter-row,.home-tag-scroll')].map(row => row.scrollLeft)
  };
}

/**
 * 从分类 / 列表 / 搜索回首页：把离开时那一屏原样放回去。
 *
 * 系统预测性返回的预览画面，用的就是 screenSnapshots.home 这份克隆，按离开时的
 * 滚动位置摆着（见 hgPredictiveBackBegin 的 translateY(-scrollTop)）。可落位时
 * 走的是 goHome()：setNav 先把 scrollTop 归零，goHomePrivate 再 renderHome() 整页
 * 重画 —— 动画首尾对不上，用户看到的就是「返回过程中首页还在原位，返回完跳回顶部」。
 *
 * 这里改用同一份快照落位：DOM、滚动位置、横向滑动位置全部照旧，只补图和刷继续观看。
 * 页面容器、底栏、吸顶条这些壳照常走 setRoute / setNav 那套，不重画内容。
 */
function restoreHomeFromBack(toTop) {
  const snapshot = screenSnapshots.home;
  if (!snapshot || !snapshot.content || !snapshot.content.children.length) return false;
  // 骨架屏 / 错误态不算「那一屏」，别把它当首页恢复出来
  const firstCls = String(snapshot.content.firstElementChild.className || '');
  if (firstCls.includes('skeleton') || firstCls.includes('error-state')) return false;
  // 换过源：快照是上一个源的首页，不能用
  if (snapshot.source !== contentSource) return false;
  if (String(snapshot.site || '') !== String((state.privateSite && state.privateSite.id) || '')) return false;
  ++routeToken;                 // 让还在飞的分类/列表请求作废
  stopBannerAuto();
  setRoute('home');
  state.tab = 'home';
  document.querySelectorAll('#dock [data-nav]').forEach(button =>
    button.classList.toggle('active', button.dataset.nav === 'home'));
  compact.classList.remove('visible');
  compact.inert = true;
  state.compactHeld = false;
  // 快照是 #content 这个容器的克隆（预测性返回里整块平移），落位时只取里面的页面节点
  const node = snapshot.content.cloneNode(true);
  swipeCleanCloneImages(node);
  content.replaceChildren(...node.children);
  content.querySelectorAll('.film-row,.filter-row,.home-tag-scroll').forEach((row, index) => {
    row.scrollLeft = snapshot.horizontalScroll?.[index] || 0;
  });
  /*
   * 滚动位置要「等能滚了再设」。预测性返回的预览层还挂着时 #app 上带
   * .predictive-active，那条规则把 #scroll 改成 overflow:hidden 且高度被内容撑开
   * （scrollHeight === clientHeight），这一瞬间写 scrollTop 会被直接吃掉 ——
   * 用户看到的就是「返回动画里首页还在原位，落位完一下跳回顶部 banner」。
   * 先记下来，等预览层撤掉、布局恢复可滚时（clearPredictivePreview / 下一帧）再写。
   */
  const targetTop = toTop ? 0 : (snapshot.scrollTop || 0);
  scroll.scrollTop = targetTop;
  const settle = () => {
    if (state.route !== 'home' || touching) return;
    if (scroll.scrollHeight - scroll.clientHeight < 1) return;   // 还锁着，等下一拍
    if (Math.abs(scroll.scrollTop - targetTop) > 2) scroll.scrollTop = targetTop;
  };
  // 只有「预览层还挂着」这一种情况才需要延后补一次；否则 pending 会留到下次
  // 关预览时把用户自己滚到的位置拽回去。
  if (document.getElementById('app').classList.contains('predictive-active')) pendingHomeScroll = targetTop;
  requestAnimationFrame(settle);
  setTimeout(settle, 260);
  updateCompact();
  hydrateImages();
  if (isBannerRoute()) { restoreBannerIndex(); scheduleBannerAuto(); }
  refreshHomeHistory();
  return true;
}
function captureScreen() {
  rememberScreen();
  return {
    route: state.route, tab: state.tab, pageNode: content.firstElementChild,
    scrollTop: scroll.scrollTop, searchValue: searchInput.value,
    listing: state.route === 'listing' ? state.listing : null,
    listingReturn: state.listingReturn, tagsReturn: state.tagsReturn,
    compactHeld: state.compactHeld,
    horizontalScroll: [...content.querySelectorAll('.film-row,.filter-row,.home-tag-scroll')].map(row => row.scrollLeft)
  };
}
function restoreScreen(snapshot) {
  if (!snapshot?.pageNode) { goHome(); return; }
  ++routeToken;
  listingObserver?.disconnect();
  categoryObserver?.disconnect();
  setRoute(snapshot.route);
  state.tab = snapshot.tab;
  state.compactHeld = snapshot.compactHeld;
  if (snapshot.listing) state.listing = snapshot.listing;
  state.listingReturn = snapshot.listingReturn;
  state.tagsReturn = snapshot.tagsReturn;
  content.replaceChildren(snapshot.pageNode);
  if (snapshot.route === 'home') refreshHomeHistory();
  if (snapshot.route === 'library') renderLibrary();
  if (snapshot.route === 'settings') renderSettings();
  searchInput.value = snapshot.searchValue || '';
  document.querySelectorAll('#dock [data-nav]').forEach(button => button.classList.toggle('active', button.dataset.nav === state.tab));
  scroll.scrollTop = snapshot.scrollTop || 0;
  content.querySelectorAll('.film-row,.filter-row,.home-tag-scroll').forEach((row, index) => {
    row.scrollLeft = snapshot.horizontalScroll?.[index] || 0;
  });
  hydrateImages();
  if (isBannerRoute()) { restoreBannerIndex(); scheduleBannerAuto(); }
  if (snapshot.route === 'category') { compact.innerHTML = compactMarkup(); updateCompact(); observeCategoryEnd(); }
  if (snapshot.route === 'listing') observeListingEnd();
}

function updateBackEnabled() {
  const overlayOpen = [unlockOverlay, authOverlay, confirmOverlay, mergeOverlay, updateOverlay, downloadOverlay].some(overlay => !overlay.hidden);
  /* 设置弹窗及其二级弹窗（账号/取址/外观/关于等）也必须把系统返回键交给 JS，
     否则在首页时 setBackEnabled(false)，按返回/侧滑直接退出 App，而不是逐层关弹窗。
     hgBack() 里已经按「二级弹窗→设置弹窗→页面」逐层关，这里只负责让系统把返回键送进来。 */
  const popOpen = typeof document !== 'undefined' && (
    document.body.classList.contains('settings-open')
    || document.body.classList.contains('appearance-open')
  );
  window.AndroidHost?.setBackEnabled(overlayOpen || popOpen || Boolean(producerOverlay) || !isRootColumn());
}

function setRoute(route, deferDetailChrome = false) {
  stopBannerAuto();
  if (route !== 'downloads') stopDownloadsTimer();
  if (state.route === 'detail' && route !== 'detail') { detailCard?.dispose(); detailCard = null; state.detailStack.length = 0; producerOverlay && closeProducerPanel(); }
  const libraryArea = ['library', 'settings', 'account-management'].includes(route);
  if (state.route === 'library' && route !== 'library') searchInput.value = '';
  state.route = route;
  window.hgScheduleResourceApply?.();
  /*
   * deferDetailChrome：列表→详情有转场层时，route-detail 的视觉切换（隐藏页头、#scroll
   * 顶到 0）必须等转场层建立后再做。否则从 setRoute 到转场层 open() 之间的缓存往返窗口里，
   * 真实列表还露着，页头突然消失、内容整体上跳一截（慢放可见的「往上跳一下」）。
   * 逻辑状态 state.route 仍立即更新，返回等行为不受影响；视觉类由 goDetail 在 open() 后补。
   */
  if (!deferDetailChrome) document.getElementById('app').dataset.route = route;
  window.hgThemeRefresh?.();
  if (!deferDetailChrome) document.getElementById('app').classList.toggle('route-detail', route === 'detail');
  window.AndroidHost?.setDetailMode?.(route === 'detail');
  headerSettings.hidden = true;
  // 刷剧形态的可见性跟着 route 走：回首页 → resume，离开首页 → pause（不销毁播放器）
  window.__bingeSync && window.__bingeSync();
  searchInput.placeholder = '搜索剧名';
  searchInput.setAttribute('aria-label', '搜索剧名');
  if (route === 'library') searchInput.value = state.libraryQuery;
  updateBackEnabled();
  // 落到根页面就补预取：否则用户点 tab 进来立刻横滑时，相邻页还没缓存、落的是骨架，
  // 提交时必然整套重渲染 → 「滑完闪一下」。放在 idle 里跑，不抢首帧。
  if (['home', 'category', 'library'].includes(route)) scheduleSwipePrefetch();
}

// 合并短时间内的多次触发；只补缺失的相邻页缓存，已有的直接跳过。
let swipePrefetchTimer = 0;
function scheduleSwipePrefetch(delay = 260) {
  clearTimeout(swipePrefetchTimer);
  swipePrefetchTimer = setTimeout(() => {
    if (document.hidden || swiping || swipeTrack) return;
    swipePrefetchAll().catch(() => { });
  }, delay);
}

function isRootColumn() {
  /* 私密模式的分类页是二级页：底栏只有「首页 / 我的」，只能从首页板块点进来，
     所以系统返回必须回首页 —— 以前它算根列，返回一路走到 moveTaskToBack，直接退桌面。
     公开模式的分类页就是底栏的「剧场 / 漫剧」，仍算根列，返回照旧退出。 */
  if (state.route === 'category') return !privateMode();
  return ['home', 'library'].includes(state.route);
}

function backDestination() {
  if (isRootColumn()) return null;
  if (state.route === 'campaign') return state.campaignReturn?.route || 'home';
  if (state.route === 'detail') return state.previous?.route || 'home';
  if (state.route === 'account-management') return state.accountReturn?.route || 'settings';
  if (state.route === 'downloads') return state.settingsReturn?.route || 'settings';
  if (state.route === 'settings') return state.settingsReturn?.route || 'library';
  if (state.route === 'tags') return state.tagsReturn?.route || 'home';
  if (state.route === 'listing' && state.listing?.kind === 'tag-list') return state.listingReturn?.route || 'home';
  return state.route === 'home' ? null : 'home';
}

let bingePreviewClass = false;

function clearPredictivePreview() {
  clearTimeout(predictiveTimer);
  if (predictiveFrame) cancelAnimationFrame(predictiveFrame);
  predictiveFrame = null;
  document.querySelector('#app > .app-top')?.classList.remove('show-account-avatar');
  if (predictiveSourceNode && predictivePreview?.contains(predictiveSourceNode)) predictiveSourceNode.remove();
  predictiveSourceNode = null;
  predictivePreview?.remove();
  predictivePreview = null;
  document.getElementById('app').classList.remove('predictive-active', 'binge-preview');
  document.body.classList.remove('binge-preview');
  if (bingePreviewClass) {
    // 这次预览是我们临时给 #app 挂的 binge 类：先撤掉，再让 syncBinge 按真实状态决定要不要加回来
    // （提交返回时 home 已经进入刷剧态，syncBinge 会立刻把它加回去；取消时则不该有任何残留）
    bingePreviewClass = false;
    document.getElementById('app').classList.remove('binge');
    window.__bingeSync && window.__bingeSync();
  }
  /*
   * 预览层撤掉，#scroll 从 overflow:hidden 恢复成可滚，这一帧才量得到真实高度。
   * 顺序很重要：先把返回位置放回去，再撤掉平移。反过来会闪一帧「内容停在顶部」，
   * 就是用户说的「彻底返回后又跳回最上面的 banner」。
   */
  if (pendingHomeScroll != null) {
    const top = pendingHomeScroll;
    pendingHomeScroll = null;
    requestAnimationFrame(() => {
      // 这里不看 touching：系统返回手势的 touchend 未必派发到 WebView，
      // 卡在 true 就永远补不上，宁可多校正这一次。
      if (state.route === 'home' && Math.abs(scroll.scrollTop - top) > 2) scroll.scrollTop = top;
      scroll.style.removeProperty('transition');
      scroll.style.removeProperty('transform');
    });
    return;
  }
  scroll.style.removeProperty('transition');
  scroll.style.removeProperty('transform');
}

window.hgPredictiveBackStart = fromRight => {
  clearPredictivePreview();
  /* 制作方/季列表这类页面内浮层：这一下返回只关浮层，根本不会离开详情，
     所以不能让详情卡进入「预测性返回」的拖拽态 —— 以前没拦，commit 分支
     只关了浮层就 return，卡片永远停在缩小+左移的中间帧上，整个详情页错位。 */
  if (producerOverlay) return false;
  if (window.__veyraCastOpen && window.__veyraCastOpen()) return false;
  if (!downloadOverlay.hidden || (window.__veyraAppearanceOpen && window.__veyraAppearanceOpen()) || (window.__veyraAccountOpen && window.__veyraAccountOpen()) || (window.__veyraProxyOpen && window.__veyraProxyOpen()) || (window.__veyraAboutOpen && window.__veyraAboutOpen()) || (window.__veyraDiagOpen && window.__veyraDiagOpen()) || (window.__veyraRemoteOpen && window.__veyraRemoteOpen()) || (window.__veyraRemotePickOpen && window.__veyraRemotePickOpen()) || (window.__veyraSettingsOpen && window.__veyraSettingsOpen())) return false;
  /* 详情→详情互跳（演员作品/制作方/相关作品）的返回：落点是栈顶那部剧，
     commit 走 restoreDetailFromStack。这里绝不能画 back-preview：
     state.previous 是最初进详情时的首页快照，拿它预览就会先露一帧首页、
     松手却落在详情 A，正是用户说的「瞬间回到首页再回上一部剧」。详情互跳本就没有转场层，直接不预览。 */
  if (state.route === 'detail' && state.detailStack.length) return false;
  if (state.route === 'detail' && detailCard && authOverlay.hidden && confirmOverlay.hidden && updateOverlay.hidden && unlockOverlay.hidden) {
    detailCard.fromRight = fromRight;
    return detailCard.begin();
  }
  const destination = backDestination();
  // 刷剧态从详情返回：快照里存的是「传统首页」，直接拿来当预览就会看到
  // 「先跳回原首页、再跳回刷剧页」。这里改成透明预览层 + 克隆刷剧 UI，
  // 透出后面暂停住的原生视频帧 —— 视觉上就是原地返回，不经过首页。
  if (state.route === 'detail' && destination === 'home' && state.binge) {
    const preview = document.createElement('div');
    preview.className = 'back-preview back-preview-binge';
    preview.setAttribute('aria-hidden', 'true');
    // 克隆保留 id：样式表全是 #dock / #binge 这种 id 选择器，去掉 id 就散架了。
    // 真元素在详情路由下本来就被藏起来（#app.route-detail>#dock{visibility:hidden}、#binge hidden），
    // 克隆在 .back-preview 里不是 #app 的直接子元素，所以不会被那条规则命中。
    const layer = document.getElementById('binge')?.cloneNode(true);
    const dock = document.getElementById('dock')?.cloneNode(true);
    const fab = document.getElementById('binge-fab')?.cloneNode(true);
    if (layer) { layer.hidden = false; preview.appendChild(layer); }
    if (dock) preview.appendChild(dock);
    if (fab) { fab.hidden = false; preview.appendChild(fab); }
    const app = document.getElementById('app');
    app.appendChild(preview);
    app.classList.add('predictive-active', 'binge-preview');
    // 让克隆出来的底栏/卡片吃刷剧态那套玻璃（选择器是 #app.binge #dock）
    if (!app.classList.contains('binge')) { app.classList.add('binge'); bingePreviewClass = true; }
    document.body.classList.add('binge-preview');
    scroll.style.transition = 'none';
    predictivePreview = preview;
    predictivePreview.fromRight = fromRight;
    return true;
  }
  const fromDetail = state.route === 'detail' && state.previous?.route === destination && state.previous.pageNode;
  const snapshot = fromDetail ? state.previous : screenSnapshots[destination];
  if (!snapshot) return false;
  const preview = document.createElement('div');
  preview.className = 'back-preview';
  preview.setAttribute('aria-hidden', 'true');
  if (state.route === 'detail' || state.route === 'settings') {
    const header = document.querySelector('#app > .app-top').cloneNode(true);
    /* 预览层不是 #app 的直接子元素，data-route 的页头规则命中不了，
       头像要按「返回到哪一页」显式打开，否则返回过程中头像消失、落位又冒出来。 */
    header.classList.toggle('show-account-avatar', ['home', 'category', 'library'].includes(destination));
    const settings = header.querySelector('.header-settings');
    settings.hidden = true;
    if (destination === 'library') {
      const input = header.querySelector('.search-input');
      input.value = state.libraryQuery;
    }
    header.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
    preview.appendChild(header);
  }
  /*
   * 内容装进「和 #scroll 同尺寸同裁剪线」的盒子里（见 .back-preview-body）。
   * 直接挂在 .back-preview 上的话，translateY(-滚动量) 会把海报顶到状态栏里，
   * 首页那条「滑到就消失」的线就没了。
   */
  const previewBody = document.createElement('div');
  previewBody.className = 'back-preview-body';
  preview.appendChild(previewBody);
  if (fromDetail) {
    const holder = document.createElement('div');
    holder.style.transform = `translateY(${-snapshot.scrollTop}px)`;
    predictiveSourceNode = snapshot.pageNode;
    holder.appendChild(predictiveSourceNode);
    previewBody.appendChild(holder);
  } else {
    predictiveSourceNode = snapshot.content;
    predictiveSourceNode.style.transform = `translateY(${-snapshot.scrollTop}px)`;
    previewBody.appendChild(predictiveSourceNode);
  }
  document.getElementById('app').appendChild(preview);
  /* 预览期间 #app 的 data-route 还停在旧页（listing/search…）：返回底栏页时先把头像打开，
     否则从「更多推荐」/搜索回到首页，头像会在动画结束后凭空冒出来。 */
  document.querySelector('#app > .app-top')?.classList.toggle(
    'show-account-avatar', ['home', 'category', 'library'].includes(destination));
  preview.querySelectorAll('.film-row,.filter-row,.home-tag-scroll').forEach((row, index) => {
    row.scrollLeft = snapshot.horizontalScroll?.[index] || 0;
  });
  document.getElementById('app').classList.add('predictive-active');
  scroll.style.transition = 'none';
  predictivePreview = preview;
  predictivePreview.fromRight = fromRight;
  return true;
};

window.hgPredictiveBackProgress = progress => {
  if (state.route === 'detail' && detailCard?.phase === 'dragging') {
    detailCard.predictive(Math.max(0, Math.min(1, progress)), detailCard.fromRight);
    return;
  }
  if (!predictivePreview) return;
  pendingPredictiveProgress = Math.max(0, Math.min(1, progress));
  if (predictiveFrame) return;
  predictiveFrame = requestAnimationFrame(() => {
    predictiveFrame = null;
    if (!predictivePreview) return;
    const direction = predictivePreview.fromRight ? -1 : 1;
    scroll.style.transform = `translate3d(${direction * pendingPredictiveProgress * 100}%,0,0)`;
  });
};

window.hgPredictiveBackCancel = () => {
  if (state.route === 'detail' && detailCard?.phase === 'dragging') { detailCard.cancel(); return; }
  if (!predictivePreview) return;
  if (predictiveFrame) cancelAnimationFrame(predictiveFrame);
  predictiveFrame = null;
  scroll.style.transition = 'transform 180ms ease-out';
  scroll.style.transform = 'translate3d(0,0,0)';
  predictiveTimer = setTimeout(clearPredictivePreview, 180);
};

window.hgPredictiveBackCommit = () => {
  /* 制作方弹窗排在最前：targetSdk 36 走的是这条 commit，它原先没有弹窗分支，
     按返回会把底层详情页退掉、弹窗留在屏幕上。
     关浮层这一分支不离开详情，所以必须先把详情卡从拖拽态收回原位，
     否则卡片停在上一次 predict 的中间帧上（页面缩小、左移、右边露底）。 */
  if (producerOverlay) {
    if (detailCard?.phase === 'dragging') detailCard.cancel();
    closeProducerPanel();
    return true;
  }
  if (!downloadOverlay.hidden || (window.__veyraCastOpen && window.__veyraCastOpen()) || (window.__veyraAppearanceOpen && window.__veyraAppearanceOpen()) || (window.__veyraAccountOpen && window.__veyraAccountOpen()) || (window.__veyraProxyOpen && window.__veyraProxyOpen()) || (window.__veyraAboutOpen && window.__veyraAboutOpen()) || (window.__veyraRemoteOpen && window.__veyraRemoteOpen()) || (window.__veyraRemotePickOpen && window.__veyraRemotePickOpen()) || (window.__veyraSettingsOpen && window.__veyraSettingsOpen())) {
    if (detailCard?.phase === 'dragging') detailCard.cancel();
    return window.hgBack();
  }
  if (state.route === 'detail' && state.detailStack.length) { clearPredictivePreview(); restoreDetailFromStack(); return true; }
  if (state.route === 'detail' && detailCard && downloadOverlay.hidden && authOverlay.hidden && confirmOverlay.hidden && updateOverlay.hidden && unlockOverlay.hidden) {
    detailCard.close(); return true;
  }
  if (!predictivePreview) return window.hgBack();
  if (predictiveFrame) cancelAnimationFrame(predictiveFrame);
  predictiveFrame = null;
  const direction = predictivePreview.fromRight ? -1 : 1;
  scroll.style.transition = 'transform 150ms ease-out';
  scroll.style.transform = `translate3d(${direction * 100}%,0,0)`;
  predictiveTimer = setTimeout(() => {
    const oldPage = content.firstElementChild;
    if (!window.hgBack()) { clearPredictivePreview(); return; }
    if (content.firstElementChild !== oldPage) { clearPredictivePreview(); return; }
    clearPredictivePreview();
  }, 150);
  return true;
};

function setNav(tab, keepScroll) {
  // 刷剧形态是首页自己的记忆，切 tab 不再退出：离开首页由 syncBinge 暂停，回到首页自动 resume
  listingObserver?.disconnect();
  categoryObserver?.disconnect();
  // 私密模式底栏只有「首页 / 我的」：分类页属于首页流程，高亮继续留在首页，
  // 否则底栏会两个都不亮（adult/ai 那两个按钮已经被 CSS 藏掉了）
  const activeNav = privateMode() && (tab === 'adult' || tab === 'ai') ? 'home' : tab;
  document.querySelectorAll('#dock [data-nav]').forEach(button => button.classList.toggle('active', button.dataset.nav === activeNav));
  compact.classList.remove('visible');
  compact.inert = true;
  state.compactHeld = false;
  /* keepScroll：页内子项横滑时用。那一页从头到尾没换，预览也是按当前滚动位置对齐的，
     这里再归零一次，松手就会整体弹回顶部 —— 就是「卡一下」的来源。 */
  if (!keepScroll) scroll.scrollTop = 0;
}

async function goHome(keepScroll = false, toTop = false) {
  pendingHomeScroll = null;
  // 横滑落位（keepScroll）时优先复用离开时的快照：重画一次整页，封面会重新解码，
  // 那一下白闪就是「滑回来卡一下」。swipeAdopting 为真说明真实 DOM 已就位，不用管。
  if (keepScroll && !swipeAdopting && restoreHomeFromBack(toTop)) return;
  const token = ++routeToken;
  const adopted = swipeAdopting; swipeAdopting = false;   // 滑动已把首页真实 DOM 放好了就别再画一遍
  stopBannerAuto();
  setRoute('home'); state.tab = 'home'; setNav('home', keepScroll && !toTop);
  if (privateMode()) { await goHomePrivate(token, adopted); return; }
  const refreshing = api('home');
  const [cached, library] = await Promise.all([api('cached', { key: 'home' }).catch(() => null), api('library').catch(() => null)]);
  if (token !== routeToken) return;
  state.library = library;
  state.home = cached?.data || null;
  if (adopted && state.home) { try { hydrateImages(); scheduleBannerAuto(); } catch (ignore) { } }
  else if (state.home) renderHome(); else renderSkeleton();
  try {
    const fresh = await refreshing;
    if (token !== routeToken) return;
    const changed = state.home && homeSignature(state.home) !== homeSignature(fresh);
    const firstLoad = !state.home;
    state.home = fresh;
    if (firstLoad || changed) renderHome();
    else refreshMissingImages([...asArray(fresh.featured), ...asArray(fresh.recommend?.items), ...asArray(fresh.newest?.items)]);
    if (changed) toast('更新成功');
  } catch (error) { if (!state.home && token === routeToken) renderError(error, 'home'); }
}

/*
 * 私密首页：快照优先。
 *   1. 先读本源的本地快照，立刻画出来（切源、冷启动都不再白屏）；
 *   2. 再拉分类 + 两个分类的第一页；
 *   3. 有新内容才替换，拉失败/空结果就保持快照不动。
 */
async function goHomePrivate(token, adopted) {
  const snapshot = readPrivateHomeCache();
  if (snapshot) {
    if (!state.privateCats.length) {
      state.privateCats = snapshot.groups.map(group => ({ slug: group.slug, name: group.name }));
      applyPrivateCats();
    }
    state.home = privateHomeFrom(snapshot.groups);
  }
  const library = await api('library').catch(() => null);
  if (token !== routeToken) return;
  state.library = library;
  if (state.home) {
    if (adopted) { try { hydrateImages(); scheduleBannerAuto(); } catch (ignore) { } }
    else renderHome();
  } else renderSkeleton();

  try {
    const cats = await loadPrivateCats();
    if (token !== routeToken) return;
    const picks = asArray(cats).slice(0, 2);
    if (!picks.length) {
      // 分类接口挂了：退回源站首页混排（至少不是空白页），标题用通用名
      const fallback = await api('home').catch(() => null);
      if (token !== routeToken || !fallback) return;
      const fresh = privateHomeFrom(privateHomeGroups(fallback));
      if (!asArray(fresh.cats).length) return;
      const changed = !state.home || homeSignature(state.home) !== homeSignature(fresh);
      state.home = fresh;
      if (changed) renderHome();
      return;
    }
    const pages = await Promise.all(picks.map(cat =>
      api('category', { id: cat.slug, page: 1 }).catch(() => null)));
    if (token !== routeToken) return;
    const groups = picks
      .map((cat, index) => ({ slug: cat.slug, name: cat.name, items: asArray(pages[index] && pages[index].items) }))
      .filter(group => group.items.length);
    // 两个分类都空：源站这次没给内容，保留快照，不要把首页清空
    if (!groups.length) return;
    const fresh = privateHomeFrom(groups);
    const changed = !state.home || homeSignature(state.home) !== homeSignature(fresh);
    state.home = fresh;
    if (changed) renderHome();
    else if (state.library) updateContinueWatching();
    writePrivateHomeCache();
  } catch (error) {
    if (token === routeToken && !state.home) renderError(error, 'home');
  }
}

async function goTags() {
  const token = ++routeToken;
  if (state.route !== 'tags') state.tagsReturn = captureScreen();
  setRoute('tags'); state.tab = 'home'; setNav('home');
  const refreshing = api('tags');
  const cached = await api('cached', { key: 'tags' }).catch(() => null);
  if (token !== routeToken) return;
  state.tags = cached?.data || state.tags;
  if (state.tags) renderTags(); else renderSkeleton();
  try {
    const fresh = await refreshing;
    if (token !== routeToken) return;
    const changed = JSON.stringify(state.tags?.items) !== JSON.stringify(fresh.items);
    const previousScroll = scroll.scrollTop;
    state.tags = fresh;
    if (changed) { renderTags(); scroll.scrollTop = previousScroll; }
  } catch (error) { if (token === routeToken && !state.tags) renderError(error, 'tags'); }
}

async function goTag(slug, label) {
  const token = ++routeToken;
  if (state.route !== 'listing' || state.listing?.kind !== 'tag-list' || state.listing?.slug !== slug) state.listingReturn = captureScreen();
  setRoute('listing'); state.tab = 'home'; setNav('home');
  searchInput.value = `#${privateMode() ? '' : (slug.startsWith('comic:') ? '漫剧·' : '短剧·')}${String(label).replace(/^#+/, '')}`;
  const refreshing = api('tag-list', { slug, page: 1 });
  const cached = await api('cached', { key: `tag:${slug}:1` }).catch(() => null);
  if (token !== routeToken) return;
  const firstLoad = !cached?.data;
  state.listing = cached?.data ? { ...cached.data, kind: 'tag-list', slug, label, refreshing: true, loading: false, error: false } :
    { items: [], nextPage: null, kind: 'tag-list', slug, label, refreshing: true, loading: false, error: false };
  renderListing();
  try {
    const fresh = await refreshing;
    if (token !== routeToken) return;
    const changed = listSignature(state.listing) !== listSignature(fresh) || state.listing.nextPage !== fresh.nextPage;
    const previousScroll = scroll.scrollTop;
    state.listing = { ...fresh, kind: 'tag-list', slug, label, refreshing: false, loading: false, error: false };
    if (firstLoad || changed) { renderListing(); scroll.scrollTop = previousScroll; }
    else updateListingFooter();
  } catch (error) {
    if (token !== routeToken) return;
    if (!state.listing.items.length) renderError(error, 'tag-list');
    else { state.listing.refreshing = false; updateListingFooter(); toast('列表更新失败，已显示缓存内容', true); }
  }
}

async function goTagQuery(query) {
  const name = query.replace(/^[#＃]\s*/, '').trim();
  if (!name) { goTags(); return; }
  let tags = asArray(state.tags?.items);
  if (!tags.length) {
    const cached = await api('cached', { key: 'tags' }).catch(() => null);
    tags = asArray(cached?.data?.items);
  }
  if (!tags.length) {
    try { const fresh = await api('tags'); state.tags = fresh; tags = asArray(fresh.items); }
    catch { toast('标签暂时无法加载，请重试', true); return; }
  }
  const normalize = value => String(value || '').replace(/^#+/, '').trim().toLocaleLowerCase();
  const matches = item => normalize(item.name) === normalize(name) || (!privateMode() &&
    normalize(`${item.group === 'comic' ? '漫剧' : '短剧'}·${item.name}`) === normalize(name));
  let tag = tags.find(matches);
  if (!tag) {
    try { const fresh = await api('tags'); state.tags = fresh; tag = asArray(fresh.items).find(matches); }
    catch { /* 已有清单仍可用于搜索 */ }
  }
  if (tag) goTag(tag.slug, tag.name);
  else toast('没有找到这个标签', true);
}

async function openListing(kind) {
  if (String(kind || '').indexOf('cat:') === 0) {
    const slug = String(kind).slice(4);
    const index = Math.max(0, asArray(state.privateCats).findIndex(cat => cat.slug === slug));
    // 分类分到「剧场（前两个）/ AI 专区（后两个）」，与 WebUI 的 tab 一一对应
    const tab = index < 2 ? 'adult' : 'ai';
    await goCategory(tab, index < 2 ? index : index - 2);
    return;
  }
  if (kind !== 'recommend' && kind !== 'newest') return;
  const token = ++routeToken;
  rememberScreen();
  listingObserver?.disconnect();
  setRoute('listing'); state.tab = 'home';
  setNav('home');
  const initial = state.home?.[kind];
  state.listing = {
    kind, items: [...asArray(initial?.items)], nextPage: initial?.nextPage || null,
    refreshing: true, loading: false, error: false
  };
  renderListing();
  try {
    const fresh = await api(kind, { page: 1 });
    if (token !== routeToken) return;
    state.listing.items = asArray(fresh.items);
    state.listing.nextPage = fresh.nextPage;
    state.listing.refreshing = false;
    const previousScroll = scroll.scrollTop;
    renderListing();
    scroll.scrollTop = previousScroll;
  } catch (error) {
    if (token !== routeToken) return;
    state.listing.refreshing = false;
    if (!state.listing.items.length) renderError(error, 'listing');
    else { updateListingFooter(); toast('列表更新失败，已显示缓存内容', true); }
  }
}

async function loadMoreListing() {
  const listing = state.listing;
  if (state.route !== 'listing' || !listing?.nextPage || listing.refreshing || listing.loading || listing.error) return;
  const token = routeToken;
  const pageNumber = listing.nextPage;
  listing.loading = true;
  updateListingFooter();
  try {
    const page = await api(listing.kind, { page: pageNumber, slug: listing.slug });
    if (token !== routeToken || state.listing !== listing || state.route !== 'listing') return;
    const known = new Set(listing.items.map(item => String(item.id)));
    const added = asArray(page.items).filter(item => {
      const id = String(item.id);
      if (known.has(id)) return false;
      known.add(id);
      return true;
    });
    listing.items.push(...added);
    listing.nextPage = page.items?.length && page.nextPage > pageNumber ? page.nextPage : null;
    const grid = content.querySelector('.listing-grid');
    if (grid && added.length) {
      grid.insertAdjacentHTML('beforeend', added.map(itemCard).join(''));
      const images = [...grid.querySelectorAll('img[data-cover]')].slice(-added.length);
      images.forEach((image, index) => index < 8 ? loadCoverInto(image) : observer.observe(image));
    }
    const count = content.querySelector('.listing-page > p');
    if (count) count.textContent = `共 ${listing.items.length} 部`;
  } catch (error) {
    if (token === routeToken && state.listing === listing && state.route === 'listing') listing.error = true;
  } finally {
    listing.loading = false;
    if (state.listing === listing && state.route === 'listing') updateListingFooter();
  }
}

async function goCategory(tab, sub = state.sub[tab], keepCompact = false, keepScroll = false, toTop = false) {
  const token = ++routeToken;
  const adopted = swipeAdopting; swipeAdopting = false;
  categoryObserver?.disconnect();
  stopBannerAuto();
  if (state.route === 'home') rememberScreen();
  setRoute('category'); state.tab = tab; state.sub[tab] = sub; state.category = null; state.categoryBanner = 0;
  if (!keepCompact) setNav(tab, keepScroll && !toTop);
  const id = categoryId();
  const refreshing = api('category', { id, page: 1 });
  const cached = await api('cached', { key: `category:${id}:1` }).catch(() => null);
  if (token !== routeToken) return;
  state.category = cached?.data ? { ...cached.data, refreshing: true, loading: false, error: false } : null;
  // adopted：滑动已把这一页真实 DOM 放下 —— 绝不换骨架、绝不重渲染（那一闪就是它）。
  // 只补图片 + 续上「滚动到底加载更多」；底层数据等 fresh 到了再更新（见下方 try）。
  if (adopted) { try { hydrateImages(); } catch (ignore) { } if (state.category) observeCategoryEnd(); }
  else if (state.category) renderCategory(keepCompact, keepScroll); else renderGridSkeleton();
  try {
    const fresh = await refreshing;
    if (token !== routeToken) return;
    // 覆盖前先记住旧值：否则下方 firstLoad/changed 判断会拿到“已被 fresh 覆盖”的 state.category，
    // 恒为 false，导致无缓存时骨架一直残留、内容永远不渲染（就是那一闪/卡住）。
    const previousCategory = state.category;
    state.category = { ...fresh, refreshing: false, loading: false, error: false };
    state.categoryItems = asArray(fresh.items);
    if (adopted) {
      // 维持已落位的 DOM，只补齐图片与页脚，不整体重渲染（避免那一闪）
      try { refreshMissingImages(asArray(fresh.items)); } catch (ignore) { }
      updateCategoryFooter();
    } else {
      const changed = previousCategory && listSignature(previousCategory) !== listSignature(fresh);
      const firstLoad = !previousCategory;
      const previousScroll = scroll.scrollTop;
      if (firstLoad || changed) {
        renderCategory(keepCompact || state.compactHeld, keepScroll);
        if (!firstLoad) scroll.scrollTop = previousScroll;
      } else {
        refreshMissingImages(asArray(fresh.items));
        updateCategoryFooter();
      }
      if (changed) toast('更新成功');
    }
  } catch (error) {
    if (token !== routeToken) return;
    if (!state.category) renderError(error, 'category');
    else { state.category.refreshing = false; updateCategoryFooter(); toast('列表更新失败，已显示缓存内容', true); }
  }
}

async function goLibrary(tab = 'history', keepScroll = false, toTop = false) {
  const token = ++routeToken;
  const adopted = swipeAdopting; swipeAdopting = false;
  if (state.route === 'home') rememberScreen();
  state.libraryTab = (privateMode() && tab === 'reservations') ? 'history' : tab;
  setRoute('library'); state.tab = 'library'; setNav('library', keepScroll && !toTop);
  if (!adopted) renderSkeleton();
  try {
    const library = await api('library'); if (token !== routeToken) return; state.library = library;
    if (adopted && (document.querySelectorAll('[data-library-tab]').length !== libraryTabs().length || !document.querySelector('.lib-track'))) {
      renderLibrary();   // 缓存页分段数与当前源对不上（私密三格/公开四格）：整页重画，绝不将就
    } else if (adopted) {
      // DOM 已落位，只补图片；但下载页的任务进度要实时，交给它自己刷列表
      try { hydrateImages(); } catch (ignore) { }
      if (state.libraryTab === 'downloads') renderLibraryDownloads();
      if (state.libraryTab === 'reservations') renderLibraryReservations();
    } else renderLibrary();
  }
  catch (error) { if (token === routeToken) renderError(error, 'library'); }
}

/* ---- 设置弹窗（第一层）----
   点头像/设置图标弹出，浮在当前底栏页之上；底层路由保持不动，关掉即回到原页面。
   设置项弹窗（账号/取址/代理/远程/关于/外观）是第二层，scrim z-index 更高，点外面只关第二层。 */
let settingsPop = null;
function ensureSettingsPop() {
  if (settingsPop && document.body.contains(settingsPop)) return settingsPop;
  settingsPop = document.createElement('div');
  settingsPop.className = 'appearance-scrim settings-scrim';
  settingsPop.hidden = true;
  settingsPop.innerHTML = '<div class="appearance-pop settings-pop" role="dialog" aria-modal="true" aria-labelledby="settings-pop-title">'
    + '<div class="appearance-head"><h2 id="settings-pop-title">设置</h2></div>'
    + '<div class="settings-pop-list"></div></div>';
  document.body.appendChild(settingsPop);
  /* 点 scrim 外部关闭设置弹窗；弹窗内的设置项按钮交给 document 级分发（各 openXxxPop）。
     第二层弹窗打开时它盖在本层之上，点外面只会命中第二层 scrim，天然实现逐层关闭。 */
  settingsPop.addEventListener('click', event => {
    if (event.target === settingsPop) closeSettingsPop();
  });
  return settingsPop;
}
function openSettingsPop() {
  ensureSettingsPop();
  settingsPop.querySelector('.settings-pop-list').innerHTML = settingsListHtml();
  settingsPop.hidden = false;
  document.body.classList.add('settings-open');
  if (window.bindAppearance) window.bindAppearance();
  refreshSettingsSummaries(settingsPop);
  refreshPrivateStatus();
  updateBackEnabled();
}
function closeSettingsPop() {
  if (!settingsPop || settingsPop.hidden) return;
  settingsPop.hidden = true;
  document.body.classList.remove('settings-open');
  updateBackEnabled();
}
window.__veyraSettingsOpen = () => !!(settingsPop && !settingsPop.hidden);
window.__veyraSettingsBack = () => { if (settingsPop && !settingsPop.hidden) { closeSettingsPop(); return true; } return false; };

function goSettings() {
  /* 设置以弹窗浮在当前页之上，不再 setRoute('settings') 整页跳转、也不再需要返回按钮。
     保留 settingsReturn 供「从设置里进账号管理/下载管理」这类仍走路由的二级页面返回。 */
  state.settingsReturn = captureScreen();
  openSettingsPop();
}

// 进设置页时刷新一次私密解锁状态（只更新状态，不触发重渲染循环）
let privateStatusRefreshing = false;
async function refreshPrivateStatus() {
  if (privateStatusRefreshing) return;
  privateStatusRefreshing = true;
  try {
    const status = await api('content-status');
    state.privateUnlocked = Boolean(status.unlocked);
  } catch { /* 网络异常时保持上次状态 */ }
  finally { privateStatusRefreshing = false; }
}

function goAccountManagement() {
  if (state.route === 'account-management') return;
  if (state.route !== 'settings') goSettings();
  state.accountReturn = captureScreen();
  setRoute('account-management');
  renderAccountManagement();
}

async function goSearch(query) {
  const token = ++routeToken;
  if (state.route === 'home') rememberScreen();
  state.previous = { route: state.route, tab: state.tab };
  setRoute('search'); state.query = query.trim(); state.filter = 'all'; state.search = null;
  state.searchPending = true; state.searchError = '';
  scroll.scrollTop = 0;
  renderSearchLoading();
  let settled = false;
  let timeout;
  const refreshing = api('search', { query: state.query });
  api('cached', { key: `search:${state.query}` }).then(cached => {
    if (settled || token !== routeToken || !cached?.data) return;
    state.search = cached.data;
    renderSearch();
  }).catch(() => {});
  try {
    const fresh = await Promise.race([refreshing, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('搜索连接超时，请重试')), 25000);
    })]);
    if (token !== routeToken) return;
    state.searchPending = false; state.search = fresh;
    renderSearch();
  } catch (error) {
    if (token !== routeToken) return;
    state.searchPending = false;
    if (state.search) { state.searchError = error.message || '搜索刷新失败'; renderSearch(); }
    else renderError(error, 'search');
  } finally {
    settled = true;
    clearTimeout(timeout);
  }
}

function sourceItem(id) {
  const candidates = [state.listing?.items, state.home?.featured, state.home?.homepageRecommend, state.home?.homepageNewest, state.home?.recommend?.items, state.home?.newest?.items, state.category?.items, state.search?.items, state.library?.bookmarks, state.library?.progress].flatMap(asArray);
  return candidates.find(item => item.id === id) || { id, title: `剧集 ${id}` };
}
/* 详情接口只回空分集时（待播 / 已下线的剧），标题、封面、简介这些还得靠点进来那张卡片：
   接口回来的字段为空就保住卡片上的值，别把详情页刷成一张白板。 */
function keepCardFields(fresh, prev) {
  if (!fresh || !prev) return fresh;
  ['title', 'cover', 'description', 'episodeLabel', 'category', 'tags'].forEach(key => {
    const value = fresh[key];
    const empty = value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length);
    if (empty && prev[key]) fresh[key] = prev[key];
  });
  return fresh;
}
async function goDetail(id, trigger, seed) {
  if (state.route === 'detail' && state.sourceItem?.id === id) {
    // Retry in place; preserve the original source card and return destination.
    state.detailLoading = true; updateDetailInPlace();
    const token = ++routeToken;
    try { const fresh = await api('detail', { id }); if (token === routeToken) { state.detail = keepCardFields(fresh, state.detail); state.detailLoading = false; if (state.detail && state.detail.title) rememberTitleCover(state.detail.title, reliableDetailCover(state.detail)); updateDetailInPlace(); } }
    catch (error) { if (token === routeToken) { state.detailLoading = false; renderError(error, 'detail'); } }
    return;
  }
  const token = ++routeToken;
  /* 从详情 A 点进详情 B（制作方作品、相关作品）：把 A 整个压栈，返回键原样退回 A。
     这里绝不能碰 state.previous —— 它记的是「最初从哪个列表页点进来的」，一旦被覆盖成
     route:'detail'，返回就会走 detailCard.close()：先缩回列表卡片、再跳回详情，
     而且转场对象停在 closed 状态后，它的捕获器会把整页的点击全部吞掉（按钮按下没反应）。 */
  const fromDetail = state.route === 'detail';
  if (fromDetail) {
    /* 记录演员卡片是否开着、开着的是谁：从卡片里的作品跳进详情 B，
       返回 A 时要把卡片原样恢复（用户是「从卡片点进另一部剧」，不是关掉卡片）。 */
    const castWasOpen = Boolean(castOverlay && !castOverlay.hidden);
    const castActor = castWasOpen ? (castOverlay._actor || null) : null;
    const castSeriesIdx = castWasOpen ? (castOverlay._seriesIdx ?? null) : null;
    state.detailStack.push({
      detail: state.detail, sourceItem: state.sourceItem, sourceGroup: state.sourceGroup,
      sourceQueue: [...state.sourceQueue], scrollTop: scroll.scrollTop, bookmarked: state.bookmarked,
      castWasOpen, castActor, castSeriesIdx
    });
    /* 转场层只服务「列表 → 详情」那一次，详情之间互跳时它已无意义 */
    detailCard?.dispose();
    detailCard = null;
    /* 进详情 B 前收起卡片，等返回 A 时再恢复；避免卡片浮层盖在 B 上面 */
    if (castWasOpen) castOverlay.hidden = true;
  }
  const entrySource = fromDetail || (bannerChanging && trigger?.closest('.hero')) ? null : HGCardTransition.capture(trigger);
  /* 复用外面那张已解码封面的 data URL：capture 已拿到卡片 img 的 currentSrc。
     详情封面/背景直接带这个 src，loadCoverInto 见「已有 src」就放行，零解码等待、
     不再从灰白 shimmer 过渡进来。详情互跳没有转场 capture，用 seed.coverSrc（来源卡片
     里那张已解码的 img）兜底——演员作品/制作方作品都传了它，首帧同样不闪灰底。 */
  let seedCoverSrc = seed?.coverSrc || entrySource?.image || '';
  if (!seedCoverSrc && trigger) {
    const seedImg = trigger.closest?.('.film-card,.history-card,.hero,.category-spotlight,.search-suggest-card')?.querySelector?.('.hero-slide:last-child img,img[data-cover],.search-suggest-thumb img');
    if (seedImg?.naturalWidth) seedCoverSrc = seedImg.currentSrc || seedImg.src || '';
  }
  state.coverSeedSrc = seedCoverSrc;
  rememberScreen();
  if (!fromDetail) {
    state.previous = {
      route: state.route, tab: state.tab, sub: state.sub[state.tab], query: state.query,
      filter: state.filter, scrollTop: scroll.scrollTop, compactHeld: state.compactHeld,
      horizontalScroll: [...content.querySelectorAll('.film-row,.filter-row,.home-tag-scroll')].map(row => row.scrollLeft),
      pageNode: content.firstElementChild
    };
  }
  if (state.route === 'listing' && state.listing) state.listing.refreshing = false;
  listingObserver?.disconnect();
  categoryObserver?.disconnect();
  state.sourceItem = seed || sourceItem(id);
  state.sourceGroup = state.route === 'category' ? categoryId() : state.sourceItem.category || '';
  const aiGroup = state.sourceGroup === 'ai-huanlian' || state.sourceGroup === 'ai-mogai';
  const candidates = state.route === 'category' ? asArray(state.category?.items) : state.route === 'search' ? asArray(state.search?.items) : state.route === 'listing' ? asArray(state.listing?.items) :
    [...asArray(state.home?.recommend?.items), ...asArray(state.home?.newest?.items)];
  state.sourceQueue = aiGroup ? candidates.filter(item => item.category === state.sourceGroup) : [];
  state.epGroup = 0; state.epPickerOpen = false; state.detailProducer = null;
  /* 有转场层时把 route-detail 的视觉切换推迟到 open() 后，避免列表在转场层建立前先跳一截 */
  setRoute('detail', Boolean(entrySource)); state.detail = { ...state.sourceItem }; state.detailLoading = true; state.bookmarked = false;
  // title→cover 记录：NAS 老任务后端没存封面，下载列表渲染时按剧名兜底
  if (state.detail && state.detail.title) rememberTitleCover(state.detail.title, reliableDetailCover(state.detail));
  /* 【修复·进详情跳一下】不要把真实列表归零放在 await 之前：缓存往返这几十毫秒里
     转场层还没建立、真实 #scroll 仍可见，归零会让列表肉眼可见地跳到顶部；等转场层
     起来后又用 translateY(-scrollTop) 快照还原回中段——慢放就是「跳一下又回来」。
     归零推迟到下面转场层建立之后，那时真实 #scroll 已被 card-transition-active 遮住。 */
  updateCompact();
  /* 首帧直出：先等本地缓存（本地桥接，通常几十毫秒），命中就用完整详情数据渲染，
     不再先画一屏「正在获取内容…/正在加载…/正在获取选集…」骨架再重绘。
     fresh 请求与缓存并行发出，不额外增加整体等待时间。 */
  const refreshing = api('detail', { id });
  const cached = await api('cached', { key: `detail:${id}` }).catch(() => null);
  if (token !== routeToken) return;
  const hasDetailData = Boolean(cached?.data);
  if (hasDetailData) { state.detail = keepCardFields(cached.data, state.detail); state.detailLoading = false; }
  renderDetail();
  if (entrySource) {
    detailCard = new HGCardTransition({
      app: document.getElementById('app'), scroll, content, source: entrySource, snapshot: state.previous,
      isDetail: () => state.route === 'detail',
      onClose: () => { returnFromDetail(); trigger?.focus({ preventScroll: true }); }
    });
    detailCard.open();
    /* open()→prepare() 已同步把真实列表 DOM 搬进转场快照、并给 #app 加 card-transition-active
       把真实 #scroll 隐藏。此刻才应用 route-detail 的视觉切换（页头隐藏/#scroll 顶到 0）
       并归零滚动位置——真实列表已被转场层盖住，用户看不到页头消失和内容上跳。转场快照的
       位置用的是 state.previous.scrollTop（归零前就记好了），不受影响。 */
    const app = document.getElementById('app');
    app.dataset.route = 'detail';
    app.classList.add('route-detail');
    scroll.scrollTop = 0;
  } else {
    /* 无转场层（详情互跳/banner 切换）：没有快照遮挡，走 setRoute 的正常视觉切换 + 归零 */
    const app = document.getElementById('app');
    app.dataset.route = 'detail';
    app.classList.add('route-detail');
    scroll.scrollTop = 0;
  }
  api('bookmark-state', { id }).then(saved => { if (token === routeToken) { state.bookmarked = saved; if (state.detail) updateDetailInPlace(); } }).catch(() => {});
  try { const fresh = await refreshing; if (token === routeToken) { state.detail = keepCardFields(fresh, state.detail); state.detailLoading = false; updateDetailInPlace(); } }
  catch (error) { if (!hasDetailData && token === routeToken) { state.detailLoading = false; renderError(error, 'detail'); } }
}

/* 详情栈回退：把上一部剧的内容原样放回来，不退出详情、不重新走转场 */
function restoreDetailFromStack() {
  const snapshot = state.detailStack.pop();
  if (!snapshot) return false;
  ++routeToken;   // 让还在飞的 detail 请求作废，避免 B 的数据盖回 A
  state.detail = snapshot.detail;
  state.detailLoading = false;
  state.sourceItem = snapshot.sourceItem;
  state.sourceGroup = snapshot.sourceGroup;
  state.sourceQueue = snapshot.sourceQueue || [];
  state.bookmarked = Boolean(snapshot.bookmarked);
  state.epGroup = 0; state.epPickerOpen = false; state.detailProducer = null;
  renderDetail();
  scroll.scrollTop = snapshot.scrollTop || 0;
  updateCompact();
  /* 从演员卡片里的作品跳进来又返回：卡片要原样留在 A 页，不能跟着一起关掉。
     showActorDetail 会重取作品列表（走 cast 缓存，基本无感），头像走 avatarDataCache 直出。 */
  if (snapshot.castWasOpen && snapshot.castActor && castOverlay) {
    showActorDetail(snapshot.castActor, snapshot.castSeriesIdx ?? null);
  }
  /* 压栈时那部剧还没加载完（用户点得快）：先按已有的画出来，再补一次完整数据 */
  if (!asArray(state.detail?.episodes).length) {
    const token = routeToken;
    api('detail', { id: state.detail?.id }).then(fresh => {
      if (token !== routeToken || state.sourceItem?.id !== fresh?.id) return;
      state.detail = fresh; state.detailLoading = false; renderDetail();
      scroll.scrollTop = snapshot.scrollTop || 0;
    }).catch(() => {});
  }
  return true;
}

function returnFromDetail() {
  const previous = state.previous || { route: 'home', tab: 'home' };
  if (!previous.pageNode) { goHome(); return; }
  ++routeToken;
  setRoute(previous.route);
  state.tab = previous.tab;
  if (previous.route === 'category') state.sub[previous.tab] = previous.sub;
  state.query = previous.query || '';
  state.filter = previous.filter || 'all';
  state.compactHeld = previous.compactHeld;
  content.replaceChildren(previous.pageNode);
  state.previous = null;
  content.querySelectorAll('.film-row,.filter-row,.home-tag-scroll').forEach((row, index) => {
    row.scrollLeft = previous.horizontalScroll?.[index] || 0;
  });
  document.querySelectorAll('#dock [data-nav]').forEach(button =>
    button.classList.toggle('active', button.dataset.nav === state.tab));
  scroll.scrollTop = previous.scrollTop || 0;
  /*
   * 转场层（stage/surface）要到 close 动画结束才撤，在那之前 #scroll 的布局还夹着
   * 转场层，这次写入会被 clamp 回 0 —— 表现就是「返回首页后停在最上面」。
   * 等布局彻底恢复后再补一次；转场层里画的就是同一位置，补这一下看不出跳。
   */
  const restoreTop = previous.scrollTop || 0;
  if (restoreTop) requestAnimationFrame(() => {
    if (state.route === previous.route && Math.abs(scroll.scrollTop - restoreTop) > 2) scroll.scrollTop = restoreTop;
  });
  if (previous.route === 'category') compact.innerHTML = compactMarkup();
  updateCompact();
  hydrateImages();
  if (previous.route === 'home') refreshHomeHistory();
  if (previous.route === 'category') observeCategoryEnd();
  if (previous.route === 'listing') observeListingEnd();
  if (isBannerRoute()) { restoreBannerIndex(); scheduleBannerAuto(); }
}

window.hgBack = () => {
  if (window.__veyraCastBack && window.__veyraCastBack()) return true;
  if (window.__veyraAppearanceBack && window.__veyraAppearanceBack()) return true;
  if (window.__veyraAccountBack && window.__veyraAccountBack()) return true;
  if (window.__veyraSourceBack && window.__veyraSourceBack()) return true;
  if (window.__veyraProxyBack && window.__veyraProxyBack()) return true;
  if (window.__veyraAboutBack && window.__veyraAboutBack()) return true;
  if (window.__veyraDiagBack && window.__veyraDiagBack()) return true;
  if (window.__veyraRemoteBack && window.__veyraRemoteBack()) return true;
  if (window.__veyraRemotePickBack && window.__veyraRemotePickBack()) return true;
  /* 二级设置项弹窗都关掉后，才轮到设置弹窗本身（逐层返回）。 */
  if (window.__veyraSettingsBack && window.__veyraSettingsBack()) return true;
  if (producerOverlay) {
    /* 同上：只关浮层，别把详情卡留在拖拽中间帧 */
    if (detailCard?.phase === 'dragging') detailCard.cancel();
    return closeProducerPanel();
  }
  if (!downloadOverlay.hidden) { hideDownloadSheet(); return true; }
  if (!unlockOverlay.hidden) { closeUnlock(); return true; }
  if (!authOverlay.hidden) { if (state.account.loggedIn) hideAuth(); return true; }
  if (!confirmOverlay.hidden) { closeConfirmation(false); return true; }
  if (!updateOverlay.hidden) { updateOverlay.hidden = true; updateBackEnabled(); if (updateDownloading) toast('已转入后台下载，完成后会自动弹出安装', true); return true; }
  if (state.binge && state.route === 'home') { exitBingeMode(); return true; }
  if (isRootColumn()) return false;
  if (state.route === 'campaign') { restoreScreen(state.campaignReturn); return true; }
  if (state.route === 'account-management') { restoreScreen(state.accountReturn); return true; }
  if (state.route === 'settings') { restoreScreen(state.settingsReturn); return true; }
  if (state.route === 'detail') { if (state.detailStack.length) { restoreDetailFromStack(); return true; } if (detailCard) detailCard.close(); else returnFromDetail(); return true; }
  if (state.route === 'listing' && state.listing?.kind === 'tag-list') { restoreScreen(state.listingReturn); return true; }
  if (state.route === 'tags') { restoreScreen(state.tagsReturn); return true; }
  /*
   * 回首页统一走「快照落位」：从「更多推荐」进来的列表/分类，离开时已经把那一屏
   * 克隆存进 screenSnapshots.home，预测性返回的预览用的就是它。落位再调 goHome()
   * 重画一遍，就等于把滚动位置和 DOM 一起重置 —— 用户看到返回过程中首页不动，
   * 返回完立刻跳回顶部。快照不在（冷启动 / 换过源）才退回原来那条路。
   */
  if (state.route === 'listing') { if (restoreHomeFromBack()) return true; goHome(); return true; }
  if (state.route === 'search') { searchInput.value = ''; if (restoreHomeFromBack()) return true; goHome(); return true; }
  if (state.route !== 'home') { if (restoreHomeFromBack()) return true; goHome(); return true; }
  return false;
};
window.hgResume = () => {
  window.hgRefreshPendingResources?.();
  window.hgThemeRefresh?.();
  retryFailedImages(true);
  // 回到前台立刻补一次转发推进（后台时定时器被系统节流/冻结，不补的话得等下一个 tick）
  ensureForwardTicker();
  forwardTick();
  if (state.route === 'library') goLibrary(state.libraryTab);
  if (state.route === 'home') refreshHomeHistory();
  if (state.route === 'detail' && state.detail) {
    const id = String(state.detail.id);
    const token = routeToken;
    // 详情页停在下面看了一集又一集，回来时「继续播放」必须跟着变：
    // 只刷收藏状态是不够的，进度也要重取（否则一直停在进来前那一集，
    // 进来时没进度的话更是永远「立即播放」）。
    api('latest-progress', { id }).then(progress => {
      if (token !== routeToken || state.route !== 'detail' || !state.detail || String(state.detail.id) !== id) return;
      const before = JSON.stringify(state.detailProgress || null);
      state.detailProgress = progress || null;
      if (JSON.stringify(state.detailProgress) !== before) renderDetail();
    }).catch(() => {});
    api('bookmark-state', { id }).then(value => {
      if (token !== routeToken || state.route !== 'detail' || !state.detail) return;
      if (state.bookmarked === value) return;
      state.bookmarked = value;
      renderDetail();
    }).catch(() => {});
  }
  window.__bingeSync && window.__bingeSync();
};

/**
 * 续播只认一件事：这部剧最后一次看的是哪一集、哪一秒。
 * 不再用「不足 5 秒不算」「离结尾不足 5 秒不算」这类门槛 —— 看 2 秒也是看，
 * 这些门槛只会造成「历史里明明有进度，详情页却写立即播放」。
 * 唯一的例外：这一集已经看完，就顺延到下一集从头开始。
 */
function resumePlan() {
  const progress = state.detailProgress;
  if (!progress) return null;
  const episode = Number(progress.episode) || 0;
  /* 只有真正播过至少一集才算「继续播放」：停在第 1 集（含只看几秒）时剩余集数=总集数，
     这种跟没播过一样应显示「立即播放」。看完第 1 集 completed 顺延到第 2 集仍算续播。 */
  if (episode < 2 && !progress.completed) return null;
  if (progress.completed) {
    const total = Number(progress.episodeCount) || 0;
    if (total > 0 && episode >= total) return null; // 全剧看完，回详情自己选集
    return { episode: episode + 1, restart: true };
  }
  return { episode, restart: false };
}
function resumeReady() { return Boolean(resumePlan()); }
function resumeEpisode() { const plan = resumePlan(); return plan ? plan.episode : 1; }
function resumeRestart() { const plan = resumePlan(); return plan ? plan.restart : false; }
function resumeLabel() {
  const plan = resumePlan();
  if (!plan) return '立即播放';
  // 短剧按集算：显示「还剩多少集」，不写剩余分钟。
  // 总集数优先取 episodeCount，其次取已加载的 episodes 长度。
  const episodes = asArray(state.detail && state.detail.episodes).length;
  const total = Math.max(Number(state.detail && state.detail.episodeCount) || 0, episodes);
  if (total > 0 && plan.episode <= total) {
    return `继续播放 · 还剩${total - plan.episode + 1}集`;
  }
  return `继续播放 第${plan.episode}集`;
}

async function openPlayer(episode = 1, restart = false) {
  const detail = state.detail;
  if (!detail) return;
  const item = { ...state.sourceItem, ...detail };
  /* v0.31.118 修复：播放器 saveProgress 会把 item.cover 原样写进观看历史。
     {...sourceItem, ...detail} 里 detail.cover 排最后，而本地 v5 链路下它常是
     「非空但加载不出来」的坏 URL —— 于是刚看过的剧，历史/继续观看就存了坏封面，
     后来只能是灰块。这里把封面换成可靠来源：点进来那张卡片封面 > 按剧名记下的封面，
     两者都没有才退回 detail.cover。源头干净了，历史才不会继续被写坏。 */
  const reliableCover = (state.sourceItem && state.sourceItem.cover)
    || (item.title ? loadTitleCovers().get(String(item.title)) : '')
    || detail.cover;
  item.cover = reliableCover;
  const queue = state.sourceQueue.length ? [...state.sourceQueue] : [item];
  if (!queue.some(candidate => candidate.id === item.id)) queue.unshift(item);
  const index = queue.findIndex(candidate => candidate.id === item.id);
  await api('open-player', { item, detail, episodes: asArray(detail.episodes), queue, index, group: state.sourceGroup, episode, restart });
}

async function loadMoreCategory() {
  const category = state.category;
  if (state.route !== 'category' || !category?.nextPage || category.loading || category.refreshing || category.error) return;
  const token = routeToken;
  const next = category.nextPage;
  const id = categoryId();
  category.loading = true;
  updateCategoryFooter();
  let added = [];
  try {
    const page = await api('category', { id, page: next });
    if (token !== routeToken || state.category !== category || state.route !== 'category' || categoryId() !== id) return;
    const existing = new Set(asArray(category.items).map(item => String(item.id)));
    added = asArray(page.items).filter(item => {
      const itemId = String(item.id);
      if (existing.has(itemId)) return false;
      existing.add(itemId);
      return true;
    });
    category.items.push(...added);
    category.nextPage = page.items?.length && page.nextPage > next ? page.nextPage : null;
    const grid = content.querySelector('.category-grid');
    if (grid && added.length) {
      grid.insertAdjacentHTML('beforeend', added.map(itemCard).join(''));
      [...grid.querySelectorAll('img[data-cover]')].slice(-added.length)
        .forEach((image, index) => index < 8 ? loadCoverInto(image) : observer.observe(image));
    }
    const count = content.querySelector('.category-count');
    if (count) count.textContent = `共 ${category.items.length} 部`;
  } catch (error) {
    if (token === routeToken && state.category === category && state.route === 'category') category.error = true;
  } finally {
    category.loading = false;
    if (state.category === category && state.route === 'category') updateCategoryFooter();
    /* 榜单只有 100 部，之后接的是同形态分类流，前几页和榜单重合度很高，可能整页都是
       已有的剧。这一页没插进新卡，哨兵就不会再进视口，得自己接着要下一页，不然会停在
       100 部那里假装到底了。连续几页都空就收手，避免无意义地一路打到最后一页。 */
    category.emptyRuns = added.length ? 0 : (category.emptyRuns || 0) + 1;
    if (!added.length && category.nextPage && category.emptyRuns <= 6) {
      setTimeout(() => { if (state.category === category && state.route === 'category') loadMoreCategory(); }, 40);
    }
  }
}

/* 搜索框内右侧扫码：账号管理里的扫码入口已挪到这里，点一下直接起原生扫码页。 */
document.getElementById('search-scan')?.addEventListener('click', event => {
  event.preventDefault();
  event.stopPropagation();
  startQrScan();
});
document.getElementById('search-form').addEventListener('submit', event => {
  event.preventDefault();
  const query = searchInput.value.trim();
  searchInput.blur();
  hideSearchSuggest();
  if (['library', 'settings', 'account-management'].includes(state.route)) {
    state.libraryQuery = query;
    if (state.route === 'library') renderLibrary();
    else goLibrary(state.libraryTab);
    scroll.scrollTop = 0;
    return;
  }
  if (/^[#＃]/.test(query)) goTagQuery(query);
  else if (query) { pushSearchHistory(query); goSearch(query); }
});
searchInput.addEventListener('input', () => {
  if (state.route === 'library') {
    state.libraryQuery = searchInput.value;
    renderLibrary();
    scroll.scrollTop = 0;
    return;
  }
  const v = searchInput.value.trim();
  if (!v) { hideSearchSuggest(); return; }
  clearTimeout(searchSuggestTimer);
  searchSuggestTimer = setTimeout(() => suggestSearch(v), 300);
});
searchInput.addEventListener('focus', () => {
  if (['library', 'settings', 'account-management'].includes(state.route)) return;
  const v = searchInput.value.trim();
  if (v) suggestSearch(v);
  else renderSearchHistory();
});
searchInput.addEventListener('blur', () => setTimeout(hideSearchSuggest, 200));

// ---- 搜索历史 + 实时联想（localStorage 持久化，词条可单独删除）----
const searchHistoryKey = 'search-history';
let searchSuggestTimer = null;
let searchSuggestSeq = 0;
function getSearchHistory() {
  try { return JSON.parse(localStorage.getItem(searchHistoryKey) || '[]'); } catch { return []; }
}
function pushSearchHistory(q) {
  q = String(q || '').trim();
  if (!q) return;
  let h = getSearchHistory().filter(x => x !== q);
  h.unshift(q);
  if (h.length > 20) h = h.slice(0, 20);
  try { localStorage.setItem(searchHistoryKey, JSON.stringify(h)); } catch {}
}
function removeSearchHistory(q) {
  try { localStorage.setItem(searchHistoryKey, JSON.stringify(getSearchHistory().filter(x => x !== q))); } catch {}
}
function searchSuggestEl() { return document.getElementById('search-suggest'); }
function hideSearchSuggest() {
  const el = searchSuggestEl();
  if (el) el.hidden = true;
  searchSuggestSeq++;
}
function renderSearchHistory() {
  const el = searchSuggestEl();
  if (!el) return;
  const h = getSearchHistory();
  if (!h.length) { el.hidden = true; return; }
  el.innerHTML = `<div class="search-suggest-title">搜索历史<button type="button" class="ss-clear" data-ss-clear>清空</button></div>
    <div class="search-suggest-list">${h.map(q => `<div class="search-suggest-item"><button type="button" class="ss-word" data-ss-word="${esc(q)}">${icon('clock')}<span>${esc(q)}</span></button><button type="button" class="ss-del" data-ss-del="${esc(q)}" aria-label="删除 ${esc(q)}">×</button></div>`).join('')}</div>`;
  el.hidden = false;
}
async function suggestSearch(v) {
  const seq = ++searchSuggestSeq;
  const el = searchSuggestEl();
  if (!el) return;
  let items = null;
  try {
    const fresh = await Promise.race([api('search', { query: v, suggest: true }), new Promise((_, rej) => setTimeout(() => rej(new Error('联想超时')), 6000))]);
    if (seq !== searchSuggestSeq || searchInput.value.trim() !== v) return;
    items = asArray(fresh && (fresh.items || fresh.data && fresh.data.items));
  } catch { return; }
  if (seq !== searchSuggestSeq) return;
  if (!items || !items.length) { el.hidden = true; return; }
  el.innerHTML = `<div class="search-suggest-title">联想结果</div><div class="search-suggest-list">${items.slice(0, 8).map(it => `<button type="button" class="search-suggest-card" data-open-id="${esc(it.id)}" data-ss-close>${it.cover ? `<span class="search-suggest-thumb"><img src="${esc(it.cover)}" alt="" loading="lazy" onerror="this.closest('.search-suggest-thumb').style.display='none'"></span>` : ''}<strong>${esc(it.title || '')}</strong>${it.episodeLabel ? `<em>${esc(it.episodeLabel)}</em>` : ''}</button>`).join('')}</div>`;
  el.hidden = false;
}
// 输入框聚焦时临时放行原生长按（复制/粘贴菜单），失焦后恢复全局禁选，其余区域仍禁长按
document.addEventListener('focusin', event => {
  const t = event.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) {
    api('input-edit', { active: true }).catch(() => {});
  }
});
document.addEventListener('focusout', event => {
  const t = event.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) {
    api('input-edit', { active: false }).catch(() => {});
  }
});
// 点击非输入区域时强制失焦输入框：软键盘收起后输入框往往仍聚焦，若不失焦则长按放行状态泄漏到全局（任意位置长按都弹系统菜单并震动）。
// 但如果点的是「另一个输入框 / 提交按钮」，不能在这里 blur：pointerdown 早于 focus，
// 先 blur 会让键盘收起、页面回弹，再 focus 新框就变成「点密码/登录先收键盘」的卡顿。
// 这类目标交给浏览器原生转移焦点即可（键盘保持、不回弹）。
function isTextEntry(node) {
  return !!node && (node.tagName === 'INPUT' || node.tagName === 'TEXTAREA' || node.isContentEditable);
}
document.addEventListener('pointerdown', event => {
  const active = document.activeElement;
  if (!isTextEntry(active)) return;
  const t = event.target;
  if (!(t instanceof Element)) return;
  if (t === active || active.contains(t)) return;
  // 搜索历史/联想面板与搜索框是一体的浮层：在面板内上下滑动或点空白时不能 blur 输入框，
  // 否则 blur→200ms 后 hideSearchSuggest 会把面板关掉（用户只是想滚动看更多词条）。
  // 只有点面板以外才允许失焦关闭。面板内词条/删除/清空/联想卡由 document click 显式处理，不受影响。
  if (t.closest('#search-suggest')) return;
  // 点到别的可输入控件、或表单内提交按钮：让原生处理焦点，不主动 blur
  const hit = t.closest('input, textarea, [contenteditable="true"], button[type="submit"], form button');
  if (hit && (isTextEntry(hit) || hit.closest('form') === active.closest('form'))) return;
  active.blur();
}, true);

document.addEventListener('submit', async event => {
  if (event.target.id !== 'password-form') return;
  event.preventDefault();
  const form = event.target;
  const oldPassword = form.querySelector('#old-password').value;
  const newPassword = form.querySelector('#new-password').value;
  const error = form.querySelector('#password-error');
  const button = form.querySelector('[type="submit"]');
  error.hidden = true;
  if (newPassword === oldPassword) { error.textContent = '新密码不能与旧密码相同'; error.hidden = false; return; }
  button.disabled = true;
  try { setAccount(await api('change-password', { oldPassword, newPassword })); toast('密码已修改'); }
  catch (failure) { error.textContent = failure.message || '修改失败，请稍后重试'; error.hidden = false; button.disabled = false; }
});

// ---- 全局左右滑动 v3：微信式双页跟随 ----
// cur = 真实 #scroll 直接平移（不搬 DOM、不动 scrollTop、页面事件全部保真），
// next = 底层面板，装目标页 DOM（优先页面缓存，秒出；无缓存给骨架）。
// 提交才真正路由，取消零副作用 —— 没有异步渲染竞态，也不会卡在半路。
const DOCK_ORDER = ['home', 'adult', 'ai', 'library'];
/*
 * 私密模式底栏只有「首页 / 我的」两个按钮（.dock 在 private 下收成两列，adult/ai 被隐藏）。
 * 整页横滑必须用同一份顺序，否则从首页往右滑还能滑进被藏掉的分类页 —— 那个页面
 * 连入口都没有，看着就是「乱七八糟的另一个页面」。
 */
const PRIVATE_DOCK_ORDER = ['home', 'library'];
function dockOrder() { return privateMode() ? PRIVATE_DOCK_ORDER : DOCK_ORDER; }
const LIBRARY_TABS = ['history', 'bookmarks', 'reservations', 'downloads'];
/* 私密模式「我的」没有预约分段：滑动/点击/预取共用这一份当前顺序。 */
function libraryTabs() { return privateMode() ? LIBRARY_TABS.filter(t => t !== 'reservations') : LIBRARY_TABS; }
const SWIPE_MIN_PX = 40;        // 快速甩动的最短位移
const SWIPE_MIN_RATIO = 0.22;   // 或拖过屏宽 22%
const SWIPE_MAX_MS = 900;
let swiping = false;
let swipeStart = null;
let swipeAxis = null;
let swipeTrack = null;
let touching = false;   // 手指是否仍按在屏幕上：切页轨道的兜底定时器只在非触摸时才收尾

// 目标页 DOM 缓存：key -> 节点克隆。滑动提交后写入，命中即免骨架。
const swipePageCache = new Map();

/* 【页面快照持久化】内存缓存 App 一重启就清空，冷启动第一次切到没访问过的子项仍是骨架，
   加载过一遍才流畅。这里把真内容页的 DOM 快照落到 localStorage：冷启动先还原快照秒出
   真内容（标题/布局/列表都在），fresh 数据回来由各 go*() 覆盖——用户要的「最新数据持久化、
   新数据再覆盖」。图片 src 是 base64，绝不能落盘：存时去掉 src 只留 data-cover，落位后
   hydrateImages 走原生 cover 磁盘缓存补图。带 LRU + 单条体积上限，防 localStorage 超限。 */
const SNAP_KEY = 'veyra.swipe.snap.v2';   // v2：key 带源命名空间，旧版无源快照整体作废（串台来源）
/* 页面缓存/预取/快照一律按源隔离：切源虽 reload，localStorage 快照跨源存活，
   key 不带源就会把私密源的「我的」页（四分段+私密数据）还原到公开源，反之亦然。 */
const swipeNs = () => contentSource + ':' + (privateMode() ? currentSiteId() : '') + '|';
const SNAP_MAX = 10;
const SNAP_ITEM_MAX = 400000;
let swipeSnapStore = null;
function swipeSnapStoreGet() {
  if (swipeSnapStore) return swipeSnapStore;
  try {
    swipeSnapStore = JSON.parse(localStorage.getItem(SNAP_KEY) || '{}');
    if (!swipeSnapStore || typeof swipeSnapStore !== 'object' || Array.isArray(swipeSnapStore)) swipeSnapStore = {};
  } catch (e) { swipeSnapStore = {}; }
  return swipeSnapStore;
}
function swipeSnapStoreFlush() {
  try { localStorage.setItem(SNAP_KEY, JSON.stringify(swipeSnapStore)); } catch (e) { }
}
function swipeSnapSave(key, node) {
  if (!key || !node || node.classList.contains('skeleton-home') || node.classList.contains('swipe-skel')) return;
  try {
    const clone = node.cloneNode(true);
    clone.querySelectorAll('img').forEach(img => {
      img.removeAttribute('src');            // base64 不落盘，落位后按 data-cover 重新补图
      // data-cover 正常是远端 URL（落位后据此补图）；个别源/老数据直接塞了 base64，
      // 那种无法靠 URL 补图，落盘只会把 localStorage 撑爆，直接去掉让其走 fallback。
      const dc = img.getAttribute('data-cover');
      if (dc && dc.slice(0, 5) === 'data:') img.removeAttribute('data-cover');
      delete img.dataset.loading;
      delete img.dataset.retryAfter;
      const poster = img.closest('.poster');
      if (poster) poster.classList.remove('has-image', 'loading', 'fallback');
    });
    clone.querySelectorAll('video').forEach(v => { v.removeAttribute('src'); v.removeAttribute('poster'); });
    const html = clone.outerHTML;
    if (!html || html.length > SNAP_ITEM_MAX) return;
    const store = swipeSnapStoreGet();
    store[key] = { html, ts: Date.now() };
    const keys = Object.keys(store);
    if (keys.length > SNAP_MAX) {
      keys.sort((a, b) => (store[a].ts || 0) - (store[b].ts || 0));
      for (let i = 0; i < keys.length - SNAP_MAX; i++) delete store[keys[i]];
    }
    swipeSnapStoreFlush();
  } catch (e) { }
}
function swipeSnapNode(key) {
  const item = swipeSnapStoreGet()[key];
  if (!item || !item.html) return null;
  try {
    const box = document.createElement('div');
    box.innerHTML = item.html;
    const node = box.firstElementChild;
    if (!node || node.classList.contains('skeleton-home') || node.classList.contains('swipe-skel')) return null;
    return node;
  } catch (e) { return null; }
}
// 冷启动：把持久化的真内容页预热进内存缓存，第一次滑动就能命中，不再先闪骨架。
function swipeSnapRestore() {
  const store = swipeSnapStoreGet();
  for (const key of Object.keys(store)) {
    if (!key.startsWith(swipeNs())) continue;   // 只还原当前源的快照，别源的连缓存都不进
    if (swipePageCache.has(key)) continue;
    const node = swipeSnapNode(key);
    if (!node) continue;
    swipePageCache.set(key, node);
    /* 快照存盘时删掉了 img 的 src（base64 不落盘），只剩 data-cover。
       若就这么进缓存，冷启动第一次横滑到本页时封面全是空壳，要等落位后
       goCategory 的 hydrateImages 才补 src —— 于是「标题先出、封面到位后一下跳出」。
       这里和正常预取（swipePrefetch → swipePrimeImages）走同一条预热：
       先挂到离屏容器（isConnected 为真补图才落到节点自身），提前设 src 并解码，
       缓存里从此是「带图」节点，滑动过程中封面就跟着页面到位。 */
    try {
      swipeOffstage.appendChild(node);
      swipePrimeImages(node).catch(() => { });
    } catch (ignore) { }
  }
}

let swipePrefetchBusy = false;
let prefetchRetryTimer = 0;
let prefetchDeferCount = 0;   // 封面在途门控的让行次数，超过上限强制预取一次（防冷启动永远取不到）
// swipeSaveGuard： adopting 窗口内禁止 swipeSaveCurrent（见下方说明）
// swipeAdopting： 告诉下一次 go*()“目标页 DOM 已经就位，别再渲染一遍”
let swipeSaveGuard = false;
let swipeAdopting = false;
// 离屏容器：预取克隆挂在这里静默补图，不可见也不影响布局
const swipeOffstage = document.createElement('div');
swipeOffstage.style.cssText = 'position:fixed;left:-99999px;top:0;width:100%;visibility:hidden;pointer-events:none;';
document.addEventListener('DOMContentLoaded', () => document.body.appendChild(swipeOffstage));
if (document.body) document.body.appendChild(swipeOffstage);

// 空闲预取：把其余底栏页用真实数据渲染一遍、克隆进缓存，滑动时直接秒出真内容（骨架只是兜底）。
// 手法：取数据（不渲染）→ routeToken++ 作废在途渲染 → 同步渲染进 content → 克隆 → 同步恢复原页。
// 渲染与恢复之间没有 await，浏览器不会在中间绘制，用户全程看不到闪动。
async function swipePrefetch(keyOrFn, prepare, render) {
  if (swipePageCache.size >= 12 || swipePrefetchBusy || document.hidden || swiping || swipeTrack || state.route === 'detail') return;
  swipePrefetchBusy = true;
  try {
    // 阶段一（异步）：只取数据，绝不碰 state、绝不渲染 —— 期间用户随便操作。
    const data = await prepare();
    if (!data || swiping || swipeTrack || swipePageCache.size >= 12) return;
    const key = typeof keyOrFn === 'function' ? keyOrFn() : keyOrFn;
    if (!key || swipePageCache.has(key)) return;
    // 阶段二（同步窗口）：改 state → 渲染 → 克隆 → 恢复，中间没有任何 await，
    // 用户事件只能排在整个窗口之后，不存在竞态，也看不到闪动。
    routeToken++;
    const savedNode = content.firstElementChild;
    const resumeTop = scroll.scrollTop;   // 同步窗口开始时的真实滚动位置（取数阶段用户可能滚过）
    const saved = {
      route: state.route, tab: state.tab, sub: { ...state.sub }, libraryTab: state.libraryTab,
      library: state.library, libraryQuery: state.libraryQuery, home: state.home, category: state.category, categoryBanner: state.categoryBanner,
      categoryItems: state.categoryItems, query: state.query, filter: state.filter, compactHeld: state.compactHeld,
      compactHTML: compact.innerHTML,
    };
    let clone = null;
    try {
      render(data);
      const node = content.firstElementChild;
      // node === savedNode 说明 render 没真的产出新页面，绝不能把当前页当成目标页缓存
      if (node && node !== savedNode && swipeAdoptable(node)) {
        clone = node.cloneNode(true);
        // 预解码：真机首显大图要同步解码，滑动落位瞬间才解码就会掉帧（「卡一下」）。
        // 这里对克隆里的图提前触发 decode()，浏览器缓存解码结果，落位时直接上屏。
        setTimeout(() => {
          if (!clone || swiping || swipeTrack) return;
          for (const img of clone.querySelectorAll('img[src]')) {
            if (img.complete) continue;
            const probe = new Image();
            probe.src = img.src;
            if (probe.decode) probe.decode().catch(() => { });
          }
        }, 0);
      }
    } finally {
      routeToken++;
      stopBannerAuto();
      try { categoryObserver?.disconnect(); } catch (ignore) { }
      state.route = saved.route; state.tab = saved.tab; state.sub = saved.sub;
      state.libraryTab = saved.libraryTab; state.library = saved.library; state.libraryQuery = saved.libraryQuery; state.home = saved.home;
      state.category = saved.category; state.categoryBanner = saved.categoryBanner;
      state.categoryItems = saved.categoryItems;
      state.query = saved.query; state.filter = saved.filter; state.compactHeld = saved.compactHeld;
      content.replaceChildren(savedNode);
      compact.innerHTML = saved.compactHTML;
      scroll.scrollTop = resumeTop;
    }
    if (clone) {
      swipeOffstage.appendChild(clone);
      await swipePrimeImages(clone);  // 等离屏补图真正完成再入缓存：缓存里才有「已加载」的海报
      swipePageCache.set(key, clone);
      swipeSnapSave(key, clone);      // 同步落一份持久化快照，冷启动可直接还原（new 数据后再覆盖）
      while (swipePageCache.size > 12) swipePageCache.delete(swipePageCache.keys().next().value);
    }
  } catch (error) { }
  swipePrefetchBusy = false;
}

async function swipePrefetchAll(force = false) {
  if (swipePrefetchBusy || document.hidden || state.route === 'detail') return;
  /* 网络繁忙降级：前台还有一堆封面/数据在途时先让一让，别和前台抢线程池/内存
     （每页克隆完整 DOM + 预解码 24 张海报），后端卡时抢资源曾把界面拖到闪退。
     但冷启动封面常驻在途，无限推迟会让「剧场/漫剧」永远预取不到、滑动一直出骨架。
     故加 retry 计数：让几轮（前台优先），仍清不掉就强制跑一次，快照兜住首滑。 */
  if (!force && coverRequests.size > 8 && prefetchDeferCount < 3) {
    prefetchDeferCount++;
    if (!prefetchRetryTimer) prefetchRetryTimer = setTimeout(() => {
      prefetchRetryTimer = 0;
      swipePrefetchAll().catch(() => { });
    }, 1800);
    return;
  }
  prefetchDeferCount = 0;
  const homeJob = [swipeNs() + 'home', async () => {
    // 私密首页的数据是我们自己按「两个源站分类」拼的，本地快照就是它的缓存：
    // 不用再去问后端那个已经不再用于渲染的 /home（慢，而且形态对不上）
    if (privateMode()) {
      const snapshot = readPrivateHomeCache();
      const library = await api('library').catch(() => null) || state.library;
      return { home: snapshot ? privateHomeFrom(snapshot.groups) : state.home, library };
    }
    const cached = await api('cached', { key: 'home' }).catch(() => null);
    const home = cached?.data || await withTimeout(api('home'), 8000).catch(() => null);
    if (!home) return null;
    const library = await api('library').catch(() => null) || state.library;
    return { home, library };
  }, (data) => { if (data.home) state.home = data.home; state.library = data.library; renderHome(); }];
  const categoryJobs = [];
  /* 私密分类页不让横滑（见 swipeSubTabs），预取这些页只会白占带宽 —— 一屏二十多张
     封面正等着取的时候，后台再抢四条分类请求对速度只有坏处。 */
  for (const tab of privateMode() ? [] : ['adult', 'ai']) {
    (categoryIds[tab] || []).forEach((id, index) => {
      categoryJobs.push([
        swipeNs() + 'category:' + tab + ':' + index,
        async () => {
          const cached = await api('cached', { key: `category:${id}:1` }).catch(() => null);
          const fresh = cached?.data || await withTimeout(api('category', { id, page: 1 }), 8000).catch(() => null);
          return fresh ? { fresh, tab, sub: index } : null;
        },
        (data) => {
          state.tab = data.tab; state.sub[data.tab] = data.sub; state.categoryBanner = 0;
          state.category = { ...data.fresh, refreshing: false, loading: false, error: false };
          state.categoryItems = asArray(data.fresh.items);
          renderCategory();
        },
      ]);
    });
  }
  // “我的”三个子页都备一份：数据本来就在 state.library 里，纯本地渲染、不额外耗流量，
  // 这样左右切历史/收藏时落下就有真内容，不会再先闪一帧骨架。
  const libraryJobs = libraryTabs().map((tab, index) => [
    swipeNs() + 'library:' + tab,
    async () => {
      if (index === 0) return { library: await withTimeout(api('library'), 8000).catch(() => null) || state.library };
      if (index === 1) return { library: state.library };
      if (tab === 'reservations') {
        // 预约列表预取时就拉回来，滑过去直接是真列表（拉失败保留旧缓存）
        const data = await withTimeout(api('reservation-list'), 4000).catch(() => null);
        return { library: state.library, reservations: data ? asArray(data.items) : state.reservationItems };
      }
      // downloads：预取时就把真实列表拉回来，克隆里才有真内容（否则滑到下载是骨架 → 提交时整套重渲染闪一下）
      let phone = [];
      try { phone = asArray(await withTimeout(api('download-list'), 4000)); } catch (ignore) { phone = []; }
      let nas = [];
      if (state.account.loggedIn) {
        try { nas = asArray((await withTimeout(api('nas-download-list'), 4000)).tasks); } catch (ignore) { nas = []; }
        try { nas = nas.concat(asArray((await withTimeout(api('desktop-download-list'), 4000)).tasks)); } catch (ignore) { }
      }
      return { library: state.library, downloads: { phone, nas } };
    },
    (data) => {
      state.library = data.library; state.libraryTab = tab; state.libraryQuery = ''; state.query = '';
      if (tab === 'reservations') state.reservationItems = mergeReservationItems(data.reservations);
      if (tab !== 'downloads') { renderLibrary(); return; }
      // 下载页：先按正常布局搭出壳，再同步填进真实列表（克隆前就填好，免得克隆里是「正在加载…」）
      renderLibrary();
      const list = document.getElementById('library-downloads');
      if (list) { list.dataset.sig = ''; commitDownloadList(list, data.downloads.phone, data.downloads.nas, { noTimer: true }); }
    },
  ]);
  for (const [key, prepare, render] of [homeJob, ...categoryJobs, ...libraryJobs]) {
    if (document.hidden || swiping || swipeTrack) return;
    if (typeof key === 'string' && swipePageCache.has(key)) continue;
    // 单个 job 失败（接口超时/数据格式异常）不能拖垮整轮预取，否则排在它后面的页永远补不上
    try { await swipePrefetch(key, prepare, render); } catch (ignore) { }
  }
}

// 这些元素自身要横向滚动 / 有自己的横滑语义，手势让位（首页 .film-row 是网格不能横滚，所以不在列）。
const SWIPE_TAB_BAR_SELECTOR = '[role="tablist"].segmented,[role="tablist"].compact-tabs';
// 让位的手势区域：
//   .hero / .hero-dots 是顶部轮播，自己要左右翻页，不能被全局切页抢走；
//   子标签栏的手势归 seg-glass.js（按住拖动玻璃透镜，逻辑同底栏），
//   手指落在栏上时不起整页滑动 —— 但内容区横滑仍然可以切子项、透镜跟着走。
const SWIPE_IGNORE = '.filter-row,.home-tag-scroll,.search-form,input,textarea,select,.proxy-mode-dd-menu,.episode-grid'
  + ',.hero,.hero-dots,' + SWIPE_TAB_BAR_SELECTOR;

function swipeScrollOwner(node, dx) {
  let el = node;
  while (el && el !== scroll && el.nodeType === 1) {
    /* 只有 overflow-x 真的是 auto/scroll 才算「这一栏能横着滚」。
       以前只看 scrollWidth > clientWidth：<img> 的 scrollWidth 是图片内在宽度，
       首页「更多推荐」卡整块都是封面图，手指落上去永远被判定成在滚列表，
       横滑切页就不生效（普通卡落在文字上时又正常，所以特别像「只有这张卡坏了」）。 */
    const overflowX = getComputedStyle(el).overflowX;
    if ((overflowX === 'auto' || overflowX === 'scroll') && el.scrollWidth - el.clientWidth > 4) {
      const max = el.scrollWidth - el.clientWidth;
      if (dx < 0 && el.scrollLeft < max - 1) return el;
      if (dx > 0 && el.scrollLeft > 1) return el;
    }
    el = el.parentElement;
  }
  return null;
}

function swipeSubTabs() {
  if (state.route === 'library') return { list: libraryTabs(), current: state.libraryTab };
  /*
   * 私密分类页不横滑切分类：这一页是从「更多推荐」点进来的单分类瀑布流，
   * 左右划却会滑进另一个分类（用户原话：我要进另一个分类会自己点）。
   * 返回空列表 → swipeResolve 直接走边界回弹，整页纹丝不动。
   */
  if (state.route === 'category' && !privateMode()) {
    const ids = categoryIds[state.tab] || [];
    return { list: ids.map((id, index) => index), current: state.sub[state.tab] };
  }
  return { list: [], current: null };
}

// 当前页缓存 key（提交时写入，滑动回来时命中）
function swipeCacheKey() {
  if (state.route === 'library') return swipeNs() + 'library:' + state.libraryTab;
  if (state.route === 'category') return swipeNs() + 'category:' + state.tab + ':' + state.sub[state.tab];
  return swipeNs() + state.route;
}

function swipeSaveCurrent() {
  // 滑动提交 adopting 期间禁止保存：那时 content 已被换成目标页，
  // 再按旧的 state.route 存会把“目标页快照”写进“当前页”的 key，
  // 导致滑回来时预览显示成上一页的内容。
  if (swipeSaveGuard) return;
  const node = content.firstElementChild;
  if (!node || node.classList.contains('skeleton-home') || node.classList.contains('swipe-skel')) return;
  // 本体式：不再 cloneNode。克隆出的新 <img> 必须整批重新加载，而这一步既不等待也不预热，
  // 快速来回切时取出的就是“还没解码完”的克隆 → 又灰一帧。
  // 直接存本体：img 已加载状态随节点保留；这个节点随后会被 replaceChildren 替换掉，
  // 但缓存仍持有引用，不会丢失、也无需重新加载图片。
  swipeCleanCloneImages(node);
  node.querySelectorAll('*').forEach(el => { if (el.style && el.style.visibility === 'hidden') el.style.visibility = ''; });
  const ck = swipeCacheKey();
  swipePageCache.set(ck, node);
  swipeSnapSave(ck, node);   // 落位保存当前页时同步更新持久化快照（含最新数据）
  if (swipePageCache.size > 12) swipePageCache.delete(swipePageCache.keys().next().value);
}

// 目标页节点是不是“真内容”（不是骨架/错误态）—— 是的话提交时直接采用，不许再重渲染一遍
function swipeAdoptable(node) {
  return !!node && !node.classList.contains('swipe-skel') && !node.classList.contains('error-state');
}

function swipeBuildCached(key) {
  const cached = swipePageCache.get(key);
  if (!cached) return null;
  // 取出本体、绝不再克隆：cloneNode 出来的新 <img> 必须整批重新走加载管线，
  // 落位那一帧全灰、再逐张回填（真机录屏已证实：连 spotlight 大图一起灰掉一帧）。
  // 移动节点（appendChild 已有节点）则 img 的加载/解码状态随节点保留，落位零闪。
  // 消耗掉的缓存由落位 1.5s 后的 swipePrefetchAll 自动补回。
  swipePageCache.delete(key);
  swipeCleanCloneImages(cached);
  return cached;
}

// 骨架按目标页真实布局生成（里面 + 列表 / 我的 + 子标签 + 卡片），不再是通用一张皮。
// key 形如 home / library:bookmarks / category:short:2
function swipeBuildSkeleton(key) {
  const wrap = document.createElement('div');
  if (String(key).indexOf('library:') >= 0) {
    const cards = Array.from({ length: 4 }, () => '<div class="skeleton sk-card"></div>').join('');
    wrap.innerHTML = '<div class="library-page swipe-skel" role="status" aria-label="正在加载内容"><div class="my-heading"><h1>我的</h1></div>'
      + '<div class="segmented library-tabs skeleton-tabs" role="tablist"><span class="skeleton skeleton-pill"></span><span class="skeleton skeleton-pill"></span><span class="skeleton skeleton-pill"></span><span class="skeleton skeleton-pill"></span></div>'
      + '<p class="library-count"><span class="skeleton sk-sm"></span></p>'
      + `<div class="sk-list">${cards}</div></div>`;
  } else {
    const posters = Array.from({ length: 3 }, () => '<div class="skeleton skeleton-poster"></div>').join('');
    wrap.innerHTML = '<div class="swipe-skel" role="status" aria-label="正在加载内容"><div class="skeleton skeleton-hero"></div>'
      + '<div class="skeleton skeleton-title"></div><div class="skeleton-row">' + posters
      + '</div><div class="skeleton-row">' + posters + '</div></div>';
  }
  return wrap.firstElementChild;
}

// 页内切换时这些 tab 栏不跟着走：整页平移后对它们做反向位移，视觉上钉在原处，只有下方内容左右换。
// 同时手指落在上面时不起全局整页滑动 —— 该栏的手势交给 seg-glass.js（与底栏同一套逻辑）。

// 钉住集合 = tab 栏本身 + 它上方同属“页头”的区块（标题、登录条等），
// 这样页内切换时只有下方内容左右换，上面一切纹丝不动。
function swipeTabNodes(node) {
  if (!node) return [];
  const out = new Set();
  for (const tab of node.querySelectorAll(SWIPE_TAB_BAR_SELECTOR)) {
    out.add(tab);
    let el = tab;
    for (let depth = 0; el && el !== content && depth < 3; depth++) {
      let sib = el.previousElementSibling;
      while (sib) { out.add(sib); sib = sib.previousElementSibling; }
      el = el.parentElement;
    }
  }
  return [...out];
}

// 解析本次滑动去哪：先页内子标签，切到头溢出到底栏页；边界返回 null（阻尼回弹）。
function swipeResolve(delta, targetPos = null) {
  // 页内子项预览是按「当前滚动位置」对齐的（见 swipeOpenTrack 的 marginTop 补偿），
  // 落位时要把滚动位置一起还原，否则画面会先对齐、松手再弹回顶部。
  const keepTop = scroll.scrollTop;
  const sub = swipeSubTabs();
  const pos = sub.list.indexOf(sub.current);
  const destPos = targetPos != null ? targetPos : pos + delta;
  if (sub.list.length > 1 && pos >= 0 && sub.list[destPos] !== undefined) {
    const next = sub.list[destPos];
    const key = swipeNs() + (state.route === 'library' ? 'library:' + next : 'category:' + state.tab + ':' + next);
    return {
      mode: 'inline',   // 页内子项：tab 栏与标题钉住，仅内容区平移
      key,              // 取消滑动时把预览节点（缓存本体）放回缓存用
      step: [pos, destPos],   // 高亮要跟着手从 pos 滑到目标格（点击可跨多格）
      // adopted：目标页 DOM 已由滑动的手放下（真内容），别再整体重渲染，否则会闪一下
      go: () => {
        const adopted = swipeAdopting; swipeSaveGuard = true;
        try {
          if (state.route === 'library') {
            swipeAdopting = false;
            state.libraryTab = next;
            if (!adopted) {
              // 没落下真内容（如首次滑动前尚未预取）——正常渲染
              renderLibrary();
            } else {
              // 沿用滑动放下的真内容，绝不整套重渲染（那一闪就是它）。
              // 下载页仍需拉最新进度并启动轮询 —— 交给 renderLibraryDownloads，
              // 命中签名守卫时只补图、不重建 DOM。
              for (const b of content.querySelectorAll('[data-library-tab]')) {
                const on = b.dataset.libraryTab === next;
                b.classList.toggle('selected', on);
                if (on) b.setAttribute('aria-selected', 'true'); else b.removeAttribute('aria-selected');
              }
              if (next === 'downloads') { try { renderLibraryDownloads(); } catch (ignore) { } }
              if (next === 'reservations') { try { renderLibraryReservations(); } catch (ignore) { } }
              try { hydrateImages(); } catch (ignore) { }
            }
            scroll.scrollTop = keepTop;
          } else goCategory(state.tab, next, false, true);
        } finally { swipeSaveGuard = false; }
      },
      build: () => swipeBuildCached(key) || swipeBuildSkeleton(key),
    };
  }
  const order = dockOrder();
  const routeKey = state.route === 'category' ? state.tab : state.route;
  const index = order.indexOf(routeKey);
  // 私密模式里分类页是首页自己的一层，不在底栏顺序里：从它横滑不切页，只做上面的子项切换
  if (index < 0) return null;
  const next = order[index + delta];
  if (!next) return null;
  /* 跨底栏按滑动方向落相邻子页，不回目标页第一个子项：
     漫剧榜右滑 → 剧场真人榜（最后一格），真人榜左滑 → 漫剧榜（第一格）。
     以前落 state.sub[next] 的记忆值（多半是 0），看起来就是「每次都回第一个」。 */
  let targetSub = null, targetLib = null;
  if (next === 'adult' || next === 'ai') {
    const count = Math.max(1, (categoryIds[next] || []).length || 2);
    targetSub = delta < 0 ? count - 1 : 0;
  } else if (next === 'library') {
    const tabs = libraryTabs();
    targetLib = delta < 0 ? tabs[tabs.length - 1] : tabs[0];
  }
  const key = swipeNs() + (next === 'library' ? 'library:' + targetLib
    : next === 'home' ? 'home' : 'category:' + next + ':' + targetSub);
  return {
    mode: 'page',       // 底栏页之间：整页平移
    key,
    /* 透镜下标必须按 #dock 的真实 DOM 顺序（公开四格 home/adult/ai/library）。
       私密模式 dockOrder 只有 home/library 两格，但 #dock 里藏起来的两格还在，
       用 0/1 会指到隐藏的「剧场」—— 透镜跑到左边缘、拖动时也不跟手。
       私密 home→library 要传 [0,3]，两边都是可见按钮，位置和宽度才对。 */
    step: [DOCK_ORDER.indexOf(routeKey), DOCK_ORDER.indexOf(next)],
    // 跨页：新页必须落到自己的顶部（预览也是顶部），不能继承当前页的滚动量
    go: () => navigateDock(next, true, true, targetSub, targetLib),
    build: () => swipeBuildCached(key) || swipeBuildSkeleton(key),
  };
}

function swipeBlocked() {
  return swiping || state.route === 'detail'
    || [unlockOverlay, authOverlay, confirmOverlay, updateOverlay, downloadOverlay].some(overlay => !overlay.hidden)
    || document.body.classList.contains('predictive-active');
}

// 内容区横滑切子项时，页头 tab 的高亮必须跟手 —— 直接驱动 seg-glass 那枚玻璃透镜，
// 在两格之间连续插值（位置、宽度、某格文字同步变深），而不是松手才硬跳过去。
// 透镜与静止选中态是同一个元素，所以不存在"拖动中一个样、落地又一个样"。
function swipeBuildTabAnim(bar, step) {
  // 手指按住子项焦点拖动切换时，seg-glass 已把胶囊跟手带到目标格并瞬时落位；
  // 这里若再建一套 tabAnim 从旧格滑到新格，就是「划过来了还再滑一下」的根因。跳过它，
  // 内容区横滑照常执行，落位时 swipeClearTabs 会把目标页 tab 直接同步到新格。
  if (window.__segGestureSwitch) return null;
  if (!bar || !step || !window.SegGlass) return null;
  const [from, to] = step;
  const items = [...bar.querySelectorAll('button')];
  if (items.length < 2 || !items[from] || !items[to] || from === to) return null;
  const seg = window.SegGlass.handle(bar);
  if (!seg) return null;
  seg.setDragging(true);       // 跟手期间关掉弹簧过渡
  return { seg, items, from, to };
}

function swipeTabProgress(t, ratio) {
  const anim = t && t.tabAnim;
  if (!anim) return;
  const q = Math.max(0, Math.min(1, ratio || 0));
  anim.seg.progress(anim.from, anim.to, q);
}

function swipeBuildDockAnim(step) {
  if (!step || !window.DockGlass) return null;
  const [from, to] = step;
  if (from === to || from < 0 || to < 0) return null;
  window.DockGlass.begin(from, to);
  return { api: window.DockGlass, from, to };
}

function swipeDockProgress(t, ratio) {
  const anim = t && t.dockAnim;
  if (!anim) return;
  const q = Math.max(0, Math.min(1, ratio || 0));
  anim.api.progress(anim.from, anim.to, q);
}

// 建轨：底层面板装目标页，真实 scroll 保持可见等待平移。
function swipeOpenTrack(delta, dx, targetPos = null) {
  if (swiping || swipeTrack) return false;
  const resolve = swipeResolve(delta, targetPos);
  if (!resolve) return false;
  const node = resolve.build();
  if (!node) return false;
  const box = scroll.getBoundingClientRect();
  const current = content.firstElementChild;
  const currentStyle = current ? current.getAttribute('style') : null;
  const currentRect = current ? current.getBoundingClientRect() : null;
  // 旧页临时脱离文档流；目标页从手势开始就处于最终普通文档流。
  // 目标页全程只改横向 transform，不切 position/height/padding/overflow，落位不再跳变或整页重绘。
  const panel = node;
  const panelMotion = {
    transform: panel.style.transform, transition: panel.style.transition,
    willChange: panel.style.willChange, marginTop: panel.style.marginTop,
    position: panel.style.position, left: panel.style.left, top: panel.style.top,
    width: panel.style.width, zIndex: panel.style.zIndex,
  };
  const scrollOverflowX = scroll.style.overflowX;
  const scrollOverflowY = scroll.style.overflowY;
  const previousScrollTop = scroll.scrollTop;
  /*
   * 旧页原地不动，改由「目标页浮起来」来预览。
   *
   * 以前是反过来：旧页改 absolute、滚动归零，目标页留在文档流。可旧页一脱离文档流
   * 就建立自己的 BFC，子元素的外边距不再和父级折叠，整页内容当场下沉十几像素；
   * 宽度也得跟着重算一次。滑动过程中一直看得见，松手又弹回去 —— 就是这个手感。
   *
   * 现在旧页一个字节都不碰（不换定位、不动滚动），目标页 position:fixed 盖在同一
   * 视觉位置上横向平移；落位时它恢复普通流、旧页删掉，滚动位置全程不变，垂直零跳变。
   */
  scroll.style.overflowX = 'hidden';
  /*
   * 纵向也一起锁住。touchmove 里确实 preventDefault 了，可安卓 WebView 的滚动会先在
   * 合成线程跑一段，主线程这一下拦不住 —— 手指从斜上方拖过来时页面还是往下滑，
   * 目标页是按「开轨那一刻的滚动位置」定位的，一滚就整页错位（用户看到的就是
   * 左右滑到一半、内容上下漂）。
   */
  scroll.style.touchAction = 'none';
  scroll.style.overflowY = 'hidden';
  /*
   * fixed 的包含块不是视口：#scroll 上有 will-change:transform，fixed 会相对它定位，
   * 而且是相对「未滚动的内容坐标」。所以这里要把滚动量加回去，少加就是整页下移一屏。
   */
  const contentTop = Math.round((content.getBoundingClientRect() || box).top);
  /*
   * 跨底栏页（page）：新页从它自己的顶部开始。以前一律加 scroll.scrollTop，
   * 首页滚到 2/3 处再滑到剧场，剧场也停在 2/3 —— 滑过去看到的是半截列表。
   * 页内子项（inline）本来就是同一页，仍按当前滚动位置对齐。
   */
  /*
   * fixed 的包含块是 #scroll 的「未滚动坐标」，实际视口位置 = box.top + top - scrollTop。
   *  - inline：跟着当前滚动位置走（同一页），所以 top 要含 contentTop 的滚动偏移。
   *  - page  ：新页要显示自己的顶部，视口位置必须恒为内容顶 —— top 取 padding-top + 滚动量。
   */
  const scrollPadTop = parseFloat(getComputedStyle(scroll).paddingTop) || 0;
  const panelTop = resolve.mode === 'inline'
    ? Math.round(contentTop - box.top + scroll.scrollTop)
    : Math.round(scrollPadTop + scroll.scrollTop);
  content.appendChild(panel);
  /* 兜底补图：快照节点可能还没预热完（冷启动立刻就滑）就进了 panel，
     此时它的 img 只有 data-cover、没有 src。开轨节点已 isConnected，
     立即补图让封面在横滑过程中就位，而不是等落位后 hydrateImages 才跳出来。
     已带 src / 正在加载的图由 paintCoversIn 内部跳过，零重复开销。 */
  try { paintCoversIn(panel); } catch (ignore) { }
  panel.style.position = 'fixed';
  panel.style.left = '0';
  panel.style.top = `${panelTop}px`;
  panel.style.width = `${Math.round(scroll.clientWidth || box.width)}px`;
  panel.style.marginTop = '0';
  panel.style.zIndex = '1';
  /*
   * 页内子项（inline）：页头已被钉住、目标页的页头也摘掉了，只剩内容区在动，
   * 那就比「tab 栏下方第一块」—— 旧页页头可能已收起，按页面顶部对齐会差一截。
   *
   * 跨底栏页（page）：两页各自从自己的页头开始画，顶部对齐才是对的。以前这里
   * 一律按内容首块去补，两页页头结构不一样（首页是 hero / 搜索栏，我的页是标题+tab）
   * 时整页被推下去几十像素 —— 屏幕上就并排站着两组「我的」，用户说「凭空多出一组」。
   */
  const afterTab = el => {
    const bar = el && el.querySelector(SWIPE_TAB_BAR_SELECTOR);
    return bar && bar.parentElement ? bar.nextElementSibling : null;
  };
  if (resolve.mode === 'inline') {
    const from = afterTab(current), to = afterTab(panel);
    if (from && to) {
      const drift = Math.round(from.getBoundingClientRect().top - to.getBoundingClientRect().top);
      if (drift) panel.style.top = `${panelTop + drift}px`;
    }
  }
  // inline（页内子项）：页头克隆到独立固定层绝对钉住（不可能被任何容器裁剪），
  // 内容区单独平移；面板从内容区顶部开始，目标页页头临时摘除使内容对齐。
  const track = { panel, current, currentStyle, panelMotion, scrollOverflowX, scrollOverflowY, previousScrollTop, mode: 'page', width: Math.round(box.width || scroll.clientWidth || 360), dirSign: delta > 0 ? 1 : -1, guard: 0, resolve, pinned: [], panelHeader: [], clones: [], moving: [], savedDisplays: [] };
  const pageNode = current;
  if (resolve.mode === 'inline' && pageNode) {
    const tab = pageNode.querySelector(SWIPE_TAB_BAR_SELECTOR);
    if (tab && tab.parentElement) {
      const kids = [...tab.parentElement.children];
      const ti = kids.indexOf(tab);
      track.mode = 'inline';
      track.pinned = kids.slice(0, ti + 1);      // 页头 = tab 栏及其上方全部区块
      track.moving = kids.slice(ti + 1);          // 内容 = tab 栏下方全部
      /*
       * 页头不克隆、整个横滑只保留同一枚 tab 栏 —— 底槽椭圆不再三状态硬切。
       *
       * 以前这里 cloneNode 出一份 fixed 壳钉在 body 上：滑之前看真页头、滑过程中看壳、
       * 滑完换成目标页头，三个状态是三个不同的 DOM，底槽（.segmented 那条浅色圆角长条
       * + .seg-blob 的椭圆光晕）在开轨和落位各被硬替换一次 —— 就是用户说的硬切。
       * 现在原页头原地不动、只把层级抬到目标页之上（panel 是 fixed z-index:1），
       * 透镜直接在这枚真实 tab 栏上跟手插值；落位后旧页删掉、目标页头接手，胶囊
       * 的位置/样式已经连续，不再有替换感。也顺带免掉壳 fixed 带来的 BFC 下沉、14px
       * margin 折叠、margin:0 偏移那一串历史补偿。
       */
      for (const el of track.pinned) {
        el.style.position = 'relative';
        el.style.zIndex = '14';
      }
      track.tabAnim = swipeBuildTabAnim(tab, resolve.step);
      /*
       * 目标页的页头也得摘掉。
       * 壳里已经钉着一份页头，目标页若带着自己的「我的 / 观看历史·我的收藏」一起
       * 横移进来，屏幕上就并排出现两组子项（用户截图：两个「我的」、四五个 tab）。
       * 用 visibility 而不是 display：高度留着，内容区的位置才跟旧页对得上。
       */
      const panelTab = panel.querySelector(SWIPE_TAB_BAR_SELECTOR);
      if (panelTab && panelTab.parentElement) {
        const pk = [...panelTab.parentElement.children];
        track.panelHeader = pk.slice(0, pk.indexOf(panelTab) + 1);
        for (const el of track.panelHeader) el.style.visibility = 'hidden';
      }
    }
  }
  if (track.mode === 'inline') {
    /*
     * 目标页 fixed 时用 contentTop 定位，本身就已经和旧页停在同一滚动位置，
     * 不需要再算 marginTop。以前那套「摘页头 + 首块矩形差」要同时抵消页头高度和
     * 滚动量，差一截就在松手时回弹一下。
     */
  }
  if (track.mode === 'page') track.dockAnim = swipeBuildDockAnim(resolve.step);
  swipeTrack = track;
  routeToken++;   // 作废未落地的异步渲染，防止拖动中 content 被覆盖
  swipeLayTrack(dx);
  swipeTrack.guard = setTimeout(() => { if (swipeTrack && !touching) swipeCloseTrack(false); }, 1500);
  return true;
}

function swipeLayTrack(dx) {
  const t = swipeTrack;
  if (!t) return;
  if (t.mode === 'inline') {
    for (const el of t.moving) el.style.transform = `translateX(${dx}px)`;   // 只有内容区跟手
    swipeTabProgress(t, Math.abs(dx) / t.width);                              // 高亮同步跟到哪一格
  } else if (t.current) {
    t.current.style.transform = `translateX(${dx}px)`;
    swipeDockProgress(t, Math.abs(dx) / t.width);                            // 底栏透镜同步跟手
  }
  t.panel.style.transform = `translateX(${t.dirSign * t.width + dx}px)`;
}

// 收拾：把为跟手临时加的行内样式/克隆全部撤掉
function swipeClearTabs(t) {
  for (const el of t.pinned || []) {
    el.style.visibility = '';
    // 页头抬层级只为跟手期间盖住目标页；收拾时一并撤掉，别把 relative/z-index 留在真页上。
    el.style.position = '';
    el.style.zIndex = '';
  }
  // 目标页页头必须在 SegGlass 重新测量之前恢复：量到隐藏态会得到 0 宽度，
  // 高亮落位后就直接消失。
  for (const el of t.panelHeader || []) el.style.visibility = '';
  for (const [el, d] of t.savedDisplays || []) el.style.display = d;
  for (const el of t.moving || []) { el.style.transform = ''; el.style.transition = ''; }
  // 预览时真实目标页头 display:none，SegGlass 首次测量会得到 0 宽度。
  // 恢复页头后必须在同一帧重新测量并归位，否则临时壳一移除，真实高亮就消失。
  if (t.mode === 'inline' && window.SegGlass) {
    const selectedIndex = t.resolve.step ? t.resolve.step[1] : -1;
    for (const bar of t.panel.querySelectorAll(SWIPE_TAB_BAR_SELECTOR)) {
      const buttons = [...bar.querySelectorAll('button')];
      buttons.forEach((button, index) => {
        if (selectedIndex < 0) return;
        button.classList.toggle('selected', index === selectedIndex);
        button.classList.remove('drag-over', 'dim', 'holding', 'seg-leaving');
        if (index === selectedIndex) button.setAttribute('aria-selected', 'true');
        else button.removeAttribute('aria-selected');
      });
      const seg = window.SegGlass.handle(bar);
      seg.setDragging(false); seg.setFollow(false); seg.clearHover(); seg.sync(false);
    }
  }
  // 透镜现在建在真实页头栏上（不再有克隆壳）：撤掉跟手态并把透镜归位到当前选中格，
  // 否则取消滑动后 bar 会一直卡在 .dragging（transition:none），下次切换就是硬跳。
  if (t.tabAnim && t.tabAnim.items) {
    for (const el of t.tabAnim.items) el.classList.remove('drag-over', 'dim', 'holding', 'seg-leaving');
  }
  if (t.tabAnim && t.tabAnim.seg) {
    try {
      const seg = t.tabAnim.seg;
      seg.blob.style.transition = '';
      seg.setDragging(false);
      seg.setFollow(false);
      seg.clearHover();
      seg.animate();
    } catch (ignore) { }
  }
  for (const c of t.clones || []) c.remove();
}

// 松手：提交则当前页滑出、目标页落位并真正路由；取消则全部归位（零副作用）。
// 目标页始终是 content 的直接子节点；提交只删除旧页，不搬动目标页或其图片。
function swipeCloseTrack(commit) {
  const t = swipeTrack;
  if (!t) return;
  swipeTrack = null;
  swiping = true;
  clearTimeout(t.guard);
  const ease = 'transform .2s cubic-bezier(.22,.61,.36,1)';
  const restoreStyle = (el, value) => {
    if (!el) return;
    if (value == null) el.removeAttribute('style'); else el.setAttribute('style', value);
  };
  const restorePanelMotion = () => {
    const m = t.panelMotion;
    t.panel.style.transform = m.transform;
    t.panel.style.transition = m.transition;
    t.panel.style.willChange = m.willChange;
    t.panel.style.marginTop = m.marginTop;
    t.panel.style.position = m.position;
    t.panel.style.left = m.left;
    t.panel.style.top = m.top;
    t.panel.style.width = m.width;
    t.panel.style.zIndex = m.zIndex;
    scroll.style.overflowX = t.scrollOverflowX;
    scroll.style.overflowY = t.scrollOverflowY;
    scroll.style.touchAction = '';
  };
  const moveCurrent = x => {
    if (t.mode === 'inline') {
      for (const el of t.moving) { el.style.transition = ease; el.style.transform = `translateX(${x}px)`; }
    } else if (t.current) {
      t.current.style.transition = ease;
      t.current.style.transform = `translateX(${x}px)`;
    }
  };
  t.panel.style.transition = ease;
  const tabEase = 'transform .2s cubic-bezier(.22,.61,.36,1),width .2s cubic-bezier(.22,.61,.36,1),height .2s cubic-bezier(.22,.61,.36,1)';
  if (t.dockAnim) t.dockAnim.api.settle(commit);
  if (commit) {
    if (t.tabAnim) {
      const anim = t.tabAnim;
      anim.seg.blob.style.transition = tabEase;
      for (const el of anim.items) el.style.transition = 'color .2s ease';
      swipeTabProgress(t, 1);
    }
    moveCurrent(-t.dirSign * t.width);
    t.panel.style.transform = 'translateX(0)';
    setTimeout(() => {
      swipeClearTabs(t);
      // 旧页在跟手/收尾时被加了 translateX 和 transition。必须先恢复原始样式再入缓存，
      // 否则下次滑回会把“仍在屏外”的 transform 一起恢复，造成全局页面空白/残条。
      restoreStyle(t.current, t.currentStyle);
      swipeSaveCurrent();
      // 先让目标页回到普通流（它此刻盖在屏幕外/边缘），再摘掉旧页：同一帧内完成，不会闪。
      restorePanelMotion();
      if (t.current) t.current.remove();
      /*
       * 页内子项：保持原来的滚动位置。
       * 开轨时把纵向滚动锁了（overflowY/touch-action），锁与放之间浏览器可能把
       * scrollTop 调一下，落位这里显式写回，画面才不会在松手时跳一格。
       */
      // 跨页落位：新页从顶部接手（滑动中它也是按顶部预览的），页内子项保持原滚动位置。
      scroll.scrollTop = t.mode === 'page' ? 0 : t.previousScrollTop;
      swiping = false;
      swipeAdopting = swipeAdoptable(t.panel);
      swipeSaveGuard = true;
      try { const result = t.resolve.go(); if (result && result.catch) result.catch(() => { }); } catch (ignore) { }
      swipeSaveGuard = false;
      swipeAdopting = false;
      setTimeout(() => { swipePrefetchAll().catch(() => { }); }, 1500);
    }, 210);
  } else {
    if (t.tabAnim) {
      const anim = t.tabAnim;
      for (const el of anim.items) el.style.transition = 'color .2s ease';
      anim.seg.blob.style.transition = tabEase;
      swipeTabProgress(t, 0);
    }
    moveCurrent(0);
    t.panel.style.transform = `translateX(${t.dirSign * t.width}px)`;
    setTimeout(() => {
      swipeClearTabs(t);
      restoreStyle(t.current, t.currentStyle);
      restorePanelMotion();
      // 取消时目标页已在屏外，归还缓存不会形成可见闪帧。
      if (t.resolve.key && swipeAdoptable(t.panel)) {
        swipeCleanCloneImages(t.panel);
        swipePageCache.set(t.resolve.key, t.panel);
      }
      t.panel.remove();
      scroll.scrollTop = t.previousScrollTop;
      swiping = false;
      if (state.route === 'downloads') refreshDownloads(routeToken, true);
    }, 210);
  }
}

function swipeSettleBack() {
  scroll.style.transition = 'transform .17s cubic-bezier(.22,.61,.36,1)';
  scroll.style.transform = 'translateX(0)';
  setTimeout(() => { scroll.style.transition = ''; scroll.style.transform = ''; }, 180);
}

/*
 * 点击子项（剧场/漫剧榜单、我的子页）的切换：复用横滑的 inline 轨道视觉——
 * 页头与气泡钉住、气泡玻璃透镜从旧格滑到新格、只有下方海报区左右平移。
 * 程序化把手指横滑走一遍（开轨→推进→提交），保证点击与横滑观感完全一致。
 * 返回 true 表示已接管； false 表示条件不满足，调用方回退到普通渲染。
 */
function clickSubSwitch(delta) {
  if (!delta) return true;                        // 点的就是当前格：吞掉，别走整页 VT
  /* 动画/轨道进行中连点：吞掉这次点击。以前返回 false 落入整页 VT，
     与正在跑的轨道叠加串层（两组标题/tab 叠影就是它）。 */
  if (swiping || swipeTrack || document.querySelector('.card-transition-stage')) return true;
  const sub = swipeSubTabs();
  const pos = sub.list.indexOf(sub.current);
  const destPos = pos + delta;
  if (pos < 0 || sub.list[destPos] === undefined) return false;
  /* 跨多格也走同一条 inline 轨道（页头钉住、只滑内容），不再回退整页 VT。 */
  if (!swipeOpenTrack(delta > 0 ? 1 : -1, 0, destPos)) return false;
  const t = swipeTrack;
  if (!t || t.mode !== 'inline') { swipeCloseTrack(false); return false; }
  /* 目标位移：左滑(前进,delta>0)到 -width，右滑(后退)到 +width。 */
  const target = -t.dirSign * t.width;
  const DURATION = 300 + Math.min(160, (Math.abs(delta) - 1) * 80), t0 = performance.now();
  const step = now => {
    if (swipeTrack !== t) return;                 // 被人手/其它逻辑接管，放弃
    const q = Math.min(1, (now - t0) / DURATION);
    const e = 1 - Math.pow(1 - q, 3);             // easeOutCubic：快起缓收
    swipeLayTrack(target * e);                     // 内容平移 + 气泡透镜跟手插值
    if (q < 1) requestAnimationFrame(step);
    else swipeCloseTrack(true);                    // 走正常提交（含 go() 落位）
  };
  requestAnimationFrame(step);
  return true;
}

scroll.addEventListener('touchstart', event => {
  touching = true;
  const touch = event.touches[0];
  const routeKey = state.route === 'category' ? state.tab : state.route;
  // 私密模式的分类页不参与整页横滑，但页内两个分类 tab 仍要能横滑切换
  const swipeable = dockOrder().includes(routeKey) || (privateMode() && state.route === 'category');
  if (!touch || swiping || swipeBlocked() || document.querySelector('.card-transition-stage') || !swipeable) {
    swipeStart = null;
    return;
  }
  if (event.target.closest && event.target.closest(SWIPE_IGNORE)) { swipeStart = null; return; }
  swipeStart = { x: touch.clientX, y: touch.clientY, at: Date.now(), target: event.target };
  swipeAxis = null;
}, { passive: true });

scroll.addEventListener('touchmove', event => {
  const start = swipeStart;
  if (!start) return;
  const touch = event.touches[0];
  if (!touch) return;
  const dx = touch.clientX - start.x, dy = touch.clientY - start.y;
  if (!swipeAxis) {
    if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
    if (Math.abs(dx) < Math.abs(dy) * 1.3) { swipeAxis = 'y'; swipeStart = null; return; }
    if (swipeScrollOwner(start.target, dx)) { swipeStart = null; return; }
    swipeAxis = 'x';
    if (!librarySwipeStart(dx)) swipeOpenTrack(dx < 0 ? 1 : -1, dx);   // 手指左滑=前进，右滑=后退
  }
  if (swipeAxis !== 'x') return;
  if (event.cancelable) event.preventDefault();
  if (libSwipe) librarySwipeLay(dx);
  else if (swipeTrack) swipeLayTrack(dx);
  else scroll.style.transform = `translateX(${dx * 0.3}px)`;   // 边界：阻尼跟手
}, { passive: false });

scroll.addEventListener('touchend', event => {
  touching = false;
  const start = swipeStart;
  const axis = swipeAxis, track = swipeTrack;
  swipeStart = null; swipeAxis = null;
  if (!start || axis !== 'x') return;
  const touch = event.changedTouches[0];
  const dx = touch ? touch.clientX - start.x : 0;
  const dy = touch ? touch.clientY - start.y : 0;
  const elapsed = Math.max(1, Date.now() - start.at);
  const width = track ? track.width : (scroll.clientWidth || 360);
  const fling = Math.abs(dx) / elapsed > 0.45 && Math.abs(dx) > 24;
  const passed = elapsed <= SWIPE_MAX_MS
    && Math.abs(dx) >= Math.abs(dy) * 1.3
    && (Math.abs(dx) >= width * SWIPE_MIN_RATIO || (fling && Math.abs(dx) >= SWIPE_MIN_PX));
  if (libSwipe) { librarySwipeEnd(passed); return; }
  if (track) { swipeCloseTrack(passed); return; }
  swipeSettleBack();
}, { passive: true });

scroll.addEventListener('touchcancel', () => {
  touching = false;
  const track = swipeTrack, axis = swipeAxis;
  swipeStart = null; swipeAxis = null;
  if (libSwipe) librarySwipeEnd(false);
  else if (track) swipeCloseTrack(false);
  else if (axis === 'x') swipeSettleBack();
});

function navigateDock(tab, keepScroll = false, toTop = false, subOverride = null, libOverride = null) {
  try { swipeSaveCurrent(); } catch (ignore) { }   // 点底栏离开时也存一份，滑动回来能直接秒出
  if (state.route === 'detail') state.previous = null;
  const order = dockOrder();
  const dir = order.indexOf(tab) < order.indexOf(state.tab) ? -1 : 1;
  withViewTransition(() => {
    if (tab === 'home') goHome(keepScroll, toTop);
    else if (tab === 'library') goLibrary(libOverride || 'history', keepScroll, toTop);
    else goCategory(tab, subOverride != null ? subOverride : state.sub[tab], false, keepScroll, toTop);
  }, dir);
}

function tapDock(button) {
  if (swiping || swipeTrack || libSwitchBusy || libSwipe) return;   // 横滑/转场中点底栏不叠加第二套转场
  const tab = button.dataset.nav;
  const now = performance.now();
  if (lastDockTap.tab === tab && now - lastDockTap.at < 320) {
    const alreadyNavigated = lastDockTap.navigated;
    lastDockTap = { tab: '', at: 0, navigated: false };
    const icon = button.querySelector('.nav-icon');
    icon?.classList.remove('dock-bounce');
    void icon?.offsetWidth;
    icon?.classList.add('dock-bounce');
    icon?.addEventListener('animationend', () => icon.classList.remove('dock-bounce'), { once: true });
    scroll.scrollTop = 0;
    if (!alreadyNavigated) navigateDock(tab);
    return;
  }
  const route = tab === 'home' ? 'home' : tab === 'library' ? 'library' : 'category';
  const navigated = state.route !== route || state.tab !== tab;
  lastDockTap = { tab, at: now, navigated };
  if (navigated) navigateDock(tab);
}

document.addEventListener('click', async event => {
  /* 选集的分档菜单（第 1-20 集 / 第 21-40 集）是常驻在页面里的下拉，不是浮层，
     所以点页面别处不会自己收 —— 以前点「相关作品」「立即播放」时它还压在上面。
     这里统一在别处点击时收起；延到本轮事件之后再重绘，当前这颗按钮节点还在，
     下面的分支照常命中（点集数照样能播）。 */
  if (state.epPickerOpen && !event.target.closest('.ep-picker')) {
    state.epPickerOpen = false;
    requestAnimationFrame(() => { if (!state.epPickerOpen) paintEpisodeSection(); });
  }
  // 搜索浮层：历史词条 / 单条删除 / 清空
  const ssWord = event.target.closest('[data-ss-word]');
  if (ssWord) {
    const w = ssWord.dataset.ssWord;
    hideSearchSuggest();
    searchInput.value = w;
    pushSearchHistory(w);
    goSearch(w);
    return;
  }
  const ssDel = event.target.closest('[data-ss-del]');
  if (ssDel) {
    removeSearchHistory(ssDel.dataset.ssDel);
    renderSearchHistory();
    return;
  }
  const ssClear = event.target.closest('[data-ss-clear]');
  if (ssClear) {
    try { localStorage.removeItem(searchHistoryKey); } catch {}
    renderSearchHistory();
    return;
  }
  if (event.target.closest('[data-ss-close]')) hideSearchSuggest();
  const campaignButton = event.target.closest('[data-open-campaign]');
  if (campaignButton) {
    if (heroTapGuard(campaignButton)) return;
    const item = activeCampaigns().find(item => item.id === campaignButton.dataset.openCampaign);
    if (item) goCampaign(item);
    return;
  }
  if (event.target.closest('[data-private-toggle]')) {
    const sw = event.target.closest('[data-private-toggle]');
    const turningOn = sw.getAttribute('aria-pressed') !== 'true';
    if (turningOn) handleEnterPrivate();
    else { try { await api('leave-private'); } catch (ignore) { } location.reload(); }
    return;
  }
  if (event.target.closest('[data-enter-private]')) { handleEnterPrivate(); return; }
  const publicCategory = event.target.closest('[data-public-category]');
  if (publicCategory) { goCategory(publicCategory.dataset.publicCategory); return; }
  if (event.target.closest('[data-return-public]')) { await api('leave-private'); location.reload(); return; }
  if (event.target.closest('[data-check-update]')) { checkUpdate(true); return; }
  if (event.target.closest('[data-check-resources]')) {
    const button = event.target.closest('[data-check-resources]');
    button.disabled = true;
    try {
      const result = await api('check-hot-update');
      window.hgHotUpdateStatus(result);
      toast(result.pending ? '资源已下载，返回首页空闲时会自动启用' : (result.unavailable ? '暂无可用资源更新，当前使用内置资源' : '已是最新资源'));
    } catch (error) { toast(error.message, true); }
    finally { if (button.isConnected) button.disabled = false; }
    return;
  }
  if (event.target.closest('[data-apply-resources]')) { api('apply-hot-update').catch(error => toast(error.message, true)); return; }
  if (event.target.closest('[data-account-management]')) { openAccountPop(); return; }
  if (event.target.closest('[data-source-open]')) {
    /* 从「网络通道」弹窗里点内容源：先把那层收掉，否则两层叠着，返回要按两次 */
    if (proxyPop && !proxyPop.hidden) closeProxyPop();
    openSourcePop(); return;
  }
  if (event.target.closest('[data-proxy-open]')) { openProxyPop(); return; }
  if (event.target.closest('[data-about-open]')) { openAboutPop(); return; }
  // ---- 链路检测 ----
  if (event.target.closest('[data-diagnose-open]')) { openDiagPop(); return; }
  // ---- 远程服务器配置 ----
  if (event.target.closest('[data-remote-open]')) { openRemotePop(); return; }
  if (event.target.closest('[data-remote-add]')) {
    remoteEditing = '';
    remoteDraft = remoteDraftOf(null);
    remoteTestText = '';
    remoteTestOk = false;
    renderRemotePop();
    return;
  }
  if (event.target.closest('[data-remote-edit]')) {
    const id = event.target.closest('[data-remote-edit]').dataset.remoteEdit;
    const server = asArray(remoteServers).find(s => String(s.id) === String(id));
    if (!server) { toast('这条配置不存在了，请重新打开', true); return; }
    remoteEditing = String(id);
    remoteDraft = remoteDraftOf(server);
    remoteTestText = '';
    remoteTestOk = false;
    renderRemotePop();
    return;
  }
  if (event.target.closest('[data-remote-type]')) {
    // 切协议：先把已填内容收进草稿，再按新协议重画表单（SMB 需要共享名，WebDAV/FTP 不需要）
    stashRemoteForm();
    remoteDraft.type = event.target.closest('[data-remote-type]').dataset.remoteType;
    remoteTestText = '';
    renderRemotePop();
    return;
  }
  if (event.target.closest('[data-remote-cancel]')) { remoteEditing = null; remoteDraft = null; renderRemotePop(); return; }
  if (event.target.closest('[data-remote-save]')) { saveRemoteForm(); return; }
  if (event.target.closest('[data-remote-test]')) { testRemoteForm(event.target.closest('[data-remote-test]')); return; }
  if (event.target.closest('[data-remote-delete]')) {
    const current = remoteDraft ? remoteDraft.id : '';
    const name = remoteDraft && remoteDraft.name ? remoteDraft.name : '这台服务器';
    askConfirmation('删除服务器', `确定删除「${name}」的配置？已传过去的文件不受影响。`, '删除').then(ok => {
      if (!ok || !current) return;
      api('remote-delete', { id: current }).then(async () => {
        remoteServers = null;
        await loadRemoteServers(true);
        remoteEditing = null;
        remoteDraft = null;
        renderRemotePop();
        toast('已删除');
      }).catch(error => toast(error.message, true));
    });
    return;
  }
  if (event.target.closest('[data-remote-pick]')) {
    startRemoteTransfer(remotePickerTaskId, event.target.closest('[data-remote-pick]').dataset.remotePick);
    return;
  }
  if (event.target.closest('[data-remote-pick-close]')) { closeRemotePicker(); return; }
  if (event.target.closest('[data-dl-transfer]')) {
    const button = event.target.closest('[data-dl-transfer]');
    const head = button.closest('.download-task');
    const title = head ? (head.querySelector('.download-task-head strong') || {}).textContent : '';
    openRemotePicker(button.dataset.dlTransfer, title);
    return;
  }
  if (event.target.closest('[data-dl-transfer-cancel]')) {
    const id = event.target.closest('[data-dl-transfer-cancel]').dataset.dlTransferCancel;
    api('remote-transfer-cancel', { id }).then(() => { toast('已取消传输'); refreshCurrentDownloads(); }).catch(error => toast(error.message, true));
    return;
  }
  const openUrl = event.target.closest('[data-open-url]');
  if (openUrl) {
    api('open-url', { url: openUrl.dataset.openUrl }).catch(error => toast(error.message, true));
    return;
  }
  if (event.target.closest('[data-downloads]')) { goDownloads(); return; }
  if (event.target.closest('[data-download]')) { showDownloadSheet(); return; }
  if (event.target === downloadOverlay) { hideDownloadSheet(); return; }
  if (event.target.closest('[data-dl-merge-after]')) {
    dlMergeAfter = event.target.checked;
    if (!dlMergeAfter) dlDeleteAfterMerge = false;
    renderDownloadSheet();
    return;
  }
  if (event.target.closest('[data-dl-delete-after]')) {
    dlDeleteAfterMerge = dlMergeAfter && event.target.checked;
    renderDownloadSheet();
    return;
  }
  if (event.target.closest('[data-dl-pick]')) {
    const pick = event.target.closest('[data-dl-pick]').dataset.dlPick;
    if (pick === 'desktop' || pick === 'device') {
      targetDeviceKind = pick;
      openDevicePicker();
      return;
    }
    if (pick === 'remote') {
      // 先进服务器选择步骤；没配服务器就直接引导去设置，别让用户白点
      loadRemoteServers(true).then(list => {
        if (!asArray(list).length) { toast('还没有远程服务器，请先到「设置 → 远程服务器」添加', true); return; }
        downloadMode = 'remote';
        renderDownloadSheet();
      });
      return;
    }
    submitDownloadTo(pick);
    return;
  }
  if (event.target.closest('[data-dl-remote]')) {
    submitDownloadTo('remote', event.target.closest('[data-dl-remote]').dataset.dlRemote);
    return;
  }
  if (event.target.closest('[data-dl-device]')) {
    submitDownloadTo('device', event.target.closest('[data-dl-device]').dataset.dlDevice);
    return;
  }
  if (event.target.closest('[data-dl-device-menu]')) {
    manageDeviceId = event.target.closest('[data-dl-device-menu]').dataset.dlDeviceMenu;
    downloadMode = 'device-manage';
    renderDownloadSheet();
    return;
  }
  if (event.target.closest('[data-dl-manage-back]')) { downloadMode = 'device'; renderDownloadSheet(); return; }
  if (event.target.closest('[data-dl-rename]')) {
    const input = document.getElementById('dl-device-name');
    const name = String(input && input.value || '').trim();
    if (!name) { toast('设备名不能为空', true); return; }
    api('device-rename', { id: manageDeviceId, name }).then(() => {
      const device = asArray(targetDevices).find(item => String(item.id) === String(manageDeviceId));
      if (device) device.name = name;
      toast('已改名');
      downloadMode = 'device';
      renderDownloadSheet();
    }).catch(error => toast(error.message || '改名失败', true));
    return;
  }
  if (event.target.closest('[data-dl-revoke]')) {
    const input = document.getElementById('dl-device-code');
    const code = String(input && input.value || '').replace(/\D/g, '');
    if (code.length !== 6) { toast('请输入 6 位动态码', true); return; }
    api('device-revoke', { id: manageDeviceId, code }).then(async () => {
      toast('设备已移除');
      manageDeviceId = '';
      downloadMode = 'device';
      try { const data = await api('download-targets'); targetDevices = asArray(data && data.devices); } catch (ignore) { }
      renderDownloadSheet();
    }).catch(error => toast(error.message || '移除失败', true));
    return;
  }
  if (event.target.closest('[data-dl-back-target]')) { downloadMode = 'target'; renderDownloadSheet(); return; }
  if (event.target.closest('[data-dl-back]')) { hideDownloadSheet(); return; }
  if (event.target.closest('[data-dl-confirm]')) { downloadMode = 'target'; renderDownloadSheet(); return; }
  if (event.target.closest('[data-dl-all]')) {
    const episodes = asArray(state.detail.episodes).map(ep => Number(ep.number) || 0);
    const allSelected = episodes.length && episodes.every(n => downloadSelection.has(n));
    downloadSelection.clear();
    if (!allSelected) episodes.forEach(n => downloadSelection.add(n));
    // 同样不重绘：逐格切 class，滚动位置原地不动
    document.querySelectorAll('#download-sheet .dl-ep').forEach(cell => {
      cell.classList.toggle('checked', downloadSelection.has(Number(cell.dataset.dlEp)));
    });
    syncDownloadSheetSelection();
    return;
  }
  if (event.target.closest('[data-dl-ep]')) {
    const cell = event.target.closest('[data-dl-ep]');
    const n = Number(cell.dataset.dlEp);
    if (downloadSelection.has(n)) downloadSelection.delete(n); else downloadSelection.add(n);
    // 只动这一格 + 顶部计数，绝不重绘列表（重绘 = 滚动条弹回顶部）
    cell.classList.toggle('checked', downloadSelection.has(n));
    syncDownloadSheetSelection();
    return;
  }
  if (event.target.closest('[data-dl-play]')) {
    const id = event.target.closest('[data-dl-play]').dataset.dlPlay;
    api('open-local-player', { id }).then(() => toast('正在播放本地成品')).catch(error => toast(error.message || '本地文件不可播放', true));
    return;
  }
  if (event.target.closest('[data-dl-play-device]')) {
    // 同一账号下在线设备（电脑/电视/另一台手机）：直连它的局域网媒体服务播成品
    const id = event.target.closest('[data-dl-play-device]').dataset.dlPlayDevice;
    const task = (state.deviceTasks || []).find(t => String(t.id) === String(id));
    if (!task) return;
    if (!task.url) { toast('这台设备没有可用的局域网地址，确认在同一 Wi-Fi'); return; }
    // 未合并也逐集播：episodes 带每集局域网地址，播放器上下滑切集
    api('open-desktop-player', { url: task.url, title: task.title, merged: !!task.merged, episodes: task.episodes || [] }).catch(error => toast(error.message || '打开失败'));
    return;
  }
  if (event.target.closest('[data-dl-play-nas]')) {
    // NAS 任务点封面：流式播 NAS 上的成品（合并产物优先，未合并逐集）。
    // 之前误走 open-local-player，手机本地根本没有这个任务 → 永远报「任务不存在」。
    const id = event.target.closest('[data-dl-play-nas]').dataset.dlPlayNas;
    api('open-nas-player', { id }).then(() => toast('正在播放 NAS 成品')).catch(error => toast(error.message || 'NAS 成品不可播放', true));
    return;
  }
  if (event.target.closest('[data-dl-reserve-cancel]')) {
    const button = event.target.closest('[data-dl-reserve-cancel]');
    api('reservation-download-cancel', { id: button.dataset.dlReserveCancel, source: button.dataset.dlReserveSource || 'hongguo' })
      .then(() => { toast('已取消预约下载'); refreshCurrentDownloads(); })
      .catch(error => toast(error.message, true));
    return;
  }
  if (event.target.closest('[data-dl-cancel]')) {
    const button = event.target.closest('[data-dl-cancel]');
    const kind = button.dataset.dlCancel, id = button.dataset.dlId;
    const nasId = button.dataset.dlNas || '';
    const action = kind === 'nas' ? 'nas-download-cancel' : 'download-cancel';
    api(action, { id }).then(async () => {
      // 转发任务：NAS 侧也要一起停，否则后台继续下+转码，白占带宽和磁盘
      if (nasId && kind !== 'nas') { try { await api('nas-download-cancel', { id: nasId }); } catch (ignore) {} }
      toast('已取消任务');
      removeDownloadRow(kind, id);
      if (kind !== 'nas') {
        // 取消 = 放弃这次下载：任务记录和已拉到的临时分集一起清掉。
        // 只置 canceled 的话列表里会永远留一条「已取消」，还带个点了没反应的取消按钮。
        // 用 discard 而不是 delete：delete 会按剧名清空 Download/Veyra/<剧名>/，
        // 顺手把用户以前下好的同剧成片一起删掉。
        // 稍等一下再清，给正在跑的下载线程退出、释放文件句柄的时间。
        setTimeout(() => {
          api('download-discard', { id }).catch(() => {}).then(() => refreshCurrentDownloads());
        }, 800);
      } else {
        refreshCurrentDownloads();
      }
    }).catch(error => toast(error.message, true));
    return;
  }
  if (event.target.closest('[data-dl-copy]')) {
    const node = event.target.closest('[data-dl-copy]');
    const log = (node.dataset.dlLog || '').replace(/\\n/g, '\n');
    if (log) {
      api('copy-text', { text: log }).then(() => toast('日志已复制到剪贴板')).catch(() => toast('复制失败', true));
    }
    return;
  }
  if (event.target.closest('[data-dl-retry]')) {
    const button = event.target.closest('[data-dl-retry]');
    const id = button.dataset.dlId;
    api('download-retry', { id }).then(() => { toast('已重新开始下载'); refreshCurrentDownloads(); }).catch(error => toast(error.message, true));
    return;
  }
  if (event.target.closest('[data-dl-merge]')) {
    const button = event.target.closest('[data-dl-merge]');
    const kind = button.dataset.dlMerge, id = button.dataset.dlId;
    const action = kind === 'nas' ? 'nas-download-merge' : 'download-merge';
    if (kind !== 'nas') {
      // 本机下载的「合并」是把分集导出到剧集目录后拼成整季，分集本身就是可播文件，不在这里删
      api(action, { id }).then(() => { toast('已开始合并'); refreshCurrentDownloads(); }).catch(error => toast(error.message, true));
      return;
    }
    askMergeChoice('合并', '把这部剧的分集拼成一个整季文件。合并后分集要保留吗？')
      .then(choice => {
        if (!choice) return;
        // 立即把卡片切成「合并中 0%」并启动轮询：后端合并/转 H265 可能要几分钟，
        // 不能等接口返回才显示进度（秒合时用户只看到「已完成」，以为没反应）。
        showMergeInProgress(id);
        return api(action, { id, keepEpisodes: choice.keepEpisodes })
          .then(() => { toast(choice.keepEpisodes ? '已开始合并（保留分集）' : '已开始合并（不保留分集）'); refreshCurrentDownloads(); })
          .catch(error => { refreshCurrentDownloads(); toast(error.message, true); });
      });
    return;
  }
  if (event.target.closest('[data-dl-retry-failed]')) {
    const button = event.target.closest('[data-dl-retry-failed]');
    const id = button.dataset.dlId;
    api('nas-download-retry-failed', { id }).then(() => { toast('已开始重试失败集（已下载分集保留）'); refreshCurrentDownloads(); }).catch(error => toast(error.message, true));
    return;
  }
  if (event.target.closest('[data-dl-delete]')) {
    const button = event.target.closest('[data-dl-delete]');
    const kind = button.dataset.dlDelete, id = button.dataset.dlId;
    const action = kind === 'nas' ? 'nas-download-cancel' : 'download-delete';
    // 归并条目（同剧分次下载合成一条）删除 = 该剧全部任务一起删；
    // 后端每个删除都会清掉 Download/Veyra/<剧名>/ 整剧文件夹，重复调用幂等无害
    const ids = (button.dataset.dlSiblings || '').split(',').filter(Boolean);
    ids.unshift(id);
    const chain = ids.reduce((p, cid) => p.then(() => api(action, { id: cid }).catch(e => toast(e.message, true))), Promise.resolve());
    chain.then(() => { toast('已删除下载内容'); refreshCurrentDownloads(); }).catch(() => {});
    return;
  }

// 删除/取消后先从当前 DOM 即时移除该行（立即消失，不再受路由/竞态影响），再后台拉最新列表
function removeDownloadRow(kind, id) {
  const button = document.querySelector(`[data-dl-delete="${kind}"][data-dl-id="${id}"], [data-dl-cancel="${kind}"][data-dl-id="${id}"]`);
  if (!button) return;
  const card = button.closest('.download-task');
  if (!card || !card.parentElement) return;
  const list = card.parentElement;
  card.remove();
  if (list && !list.querySelector('.download-task')) {
    list.innerHTML = '<div class="empty-state">还没有下载内容，去详情页点击「下载」吧</div>';
  }
}

// 删除/取消后立即刷新当前下载列表（我的下载 tab 或下载管理页）
function refreshCurrentDownloads() {
  if (state.route === 'library' && state.libraryTab === 'downloads') renderLibraryDownloads();
  else if (state.route === 'downloads') refreshDownloads(routeToken, true);
}
/** 点合并后立刻把对应卡片显示成「合并中 0%」，并强制启动 2s 轮询。
 *  这样即使后端秒合、或正在转 H265 要几分钟，用户也马上看到进度反馈。 */
function showMergeInProgress(id) {
  const card = document.querySelector(`[data-dl-merge][data-dl-id="${CSS.escape(String(id))}"]`);
  const task = card && card.closest('.download-task');
  if (task) {
    const status = task.querySelector('.dl-status');
    if (status) { status.textContent = '合并中'; status.classList.add('is-running'); }
    const track = task.querySelector('.download-track i');
    if (track) track.style.width = '0%';
    const meta = task.querySelector('.download-task-meta');
    if (meta) meta.insertAdjacentHTML('beforeend', ' · 合并中 0%');
  }
  if (!downloadsTimer && state.route === 'downloads') {
    downloadsTimer = setInterval(() => {
      if (state.route === 'downloads') refreshDownloads(routeToken, true);
      else stopDownloadsTimer();
    }, 1500);
  }
}
  if (event.target.closest('[data-choose-avatar]')) { api('choose-avatar').catch(error => toast(error.message, true)); return; }
  if (event.target.closest('[data-account-action]')) {
    if (state.account.loggedIn) openAccountPop();
    else { if (accountPop && !accountPop.hidden) closeAccountPop(); showAuth(); }
    return;
  }
  if (event.target.closest('[data-sync-now]')) {
    try { await api('sync'); state.library = await api('library'); toast('片单已同步'); }
    catch (error) { toast(`同步失败：${error.message}`, true); }
    return;
  }
  if (event.target.closest('[data-logout]')) {
    const button = event.target.closest('[data-logout]');
    if (button.disabled) return;
    button.disabled = true;
    button.classList.add('is-loading');
    button.setAttribute('aria-busy', 'true');
    button.textContent = '正在退出…';
    try {
      setAccount(await api('logout'));
      state.library = await api('library');
      // 退出后回到全屏登录页：把所有设置相关弹窗逐层关掉，否则设置弹窗会浮在登录页上（截图里二维码/海报透出来、字看不清）。
      if (accountPop && !accountPop.hidden) closeAccountPop();
      if (typeof window.__veyraAppearanceBack === 'function') window.__veyraAppearanceBack();
      closeSettingsPop();
      setRoute('settings'); renderSettings();
      showAuth(); // 退出登录后锁住：未登录状态强制回到全屏登录页
      toast('已退出登录');
    }
    catch (error) { toast(error.message, true); }
    finally {
      if (button.isConnected) {
        button.disabled = false;
        button.classList.remove('is-loading');
        button.removeAttribute('aria-busy');
        button.textContent = '退出登录';
      }
    }
    return;
  }
  const nav = event.target.closest('[data-nav]');
  if (nav) { tapDock(nav); return; }
  const reserveCancel = event.target.closest('[data-reserve-cancel]');
  if (reserveCancel) { cancelReservation(reserveCancel.dataset.reserveCancel, reserveCancel.dataset.reserveSource); return; }
  const libraryTab = event.target.closest('[data-library-tab]');
  if (libraryTab) {
    const nextTab = libraryTab.dataset.libraryTab;
    const order = libraryTabs();
    const delta = order.indexOf(nextTab) - order.indexOf(state.libraryTab);
    /* 单层内容区切换（见 librarySwitchTo），跨格/相邻/连点同一条路。 */
    librarySwitchTo(nextTab, delta < 0 ? -1 : 1);
    return;
  }
  if (event.target.closest('[data-all-history]')) { state.libraryQuery = ''; goLibrary('history'); return; }
  const continueCard = event.target.closest('[data-continue-id]');
  if (continueCard) { resumeFromHome(continueCard.dataset.continueId).catch(error => toast(error.message || '续播失败，请重试', true)); return; }
  const historyCard = event.target.closest('[data-history-id]');
  if (historyCard) {
    const id = historyCard.dataset.historyId;
    const episode = Number(historyCard.dataset.historyEpisode || 1);
    if (historyCard.dataset.historyCompleted === 'true') goDetail(id, historyCard);
    else {
      // 列表点「继续看」时先让原生端把取流跑起来，别等详情页这一圈网络走完才开始
      api('prewarm', { id, episode }).catch(() => {});
      goDetail(id).then(() => openPlayer(episode));
    }
    return;
  }
  if (event.target.closest('[data-all-tags]')) { goTags(); return; }
  const privateCat = event.target.closest('[data-private-cat]');
  if (privateCat) {
    const catIndex = Number(privateCat.dataset.privateCat) || 0;
    // 源站分类分到「剧场（前两个）/ AI 专区（后两个）」，跟 WebUI 的二级 tab 一致
    goCategory(catIndex < 2 ? 'adult' : 'ai', catIndex < 2 ? catIndex : catIndex - 2);
    return;
  }
  const tagChoice = event.target.closest('[data-tag-slug]');
  if (tagChoice) { goTag(tagChoice.dataset.tagSlug, tagChoice.dataset.tagName); return; }
  const sub = event.target.closest('[data-sub]');
  if (sub) {
    const nextSub = Number(sub.dataset.sub);
    const delta = nextSub - (state.sub[state.tab] || 0);
    if (swiping || swipeTrack) return;   // 转场中连点吞掉，不叠第二套
    /* 榜单统一走局部横滑轨道（气泡滑、只滑海报区），跨格同理；compact 保持原样。 */
    if (!sub.closest('#compact-category') && clickSubSwitch(delta)) return;
    if (sub.closest('#compact-category')) {
      withViewTransition(() => goCategory(state.tab, nextSub, true), delta < 0 ? -1 : 1);
    } else {
      goCategory(state.tab, nextSub, false);
    }
    return;
  }
  const relatedGroupCardEl = event.target.closest('[data-related-group]');
  if (relatedGroupCardEl) {
    openGroupList(detailRelatedGroups, Number(relatedGroupCardEl.dataset.relatedGroup));
    return;
  }
  const playCard = event.target.closest('[data-play-id]');
  if (playCard?.dataset.playId) {
    // Banner「立即观看」直接播放（Gy 定版），不只进详情：预热后
    // 进详情取分集，随即按续播集/第1集开播；点 banner 其余处仍进详情。
    const id = playCard.dataset.playId;
    api('prewarm', { id, episode: 1 }).catch(() => {});
    goDetail(id, playCard).then(() => {
      if (state.route === 'detail' && String(state.detail?.id) === id
          && asArray(state.detail.episodes).length)
        openPlayer(resumeEpisode(), resumeRestart());
    });
    return;
  }
  const card = event.target.closest('[data-open-id]');
  if (card?.dataset.openId) {
    if (heroTapGuard(card)) return;
    /* 371：我的预约里已上线的点进可播详情，点过一次即从预约去除。 */
    if (state.route === 'library' && state.libraryTab === 'reservations') {
      const item = asArray(state.reservationItems).find(it => String(it.id) === String(card.dataset.openId));
      if (item && (Number(item.availableAt) > 0 || Number(item.notifiedAt) > 0)) {
        api('reservation-remove', { id: String(item.id), source: item.source || contentSource }).catch(() => {});
        setReserved(item.id, item.source, false);
        state.reservationItems = asArray(state.reservationItems).filter(it => String(it.id) !== String(item.id));
      }
    }
    goDetail(card.dataset.openId, card); return;
  }
  const filter = event.target.closest('[data-filter]');
  if (filter) { state.filter = filter.dataset.filter; renderSearch(); return; }
  const slide = event.target.closest('[data-slide]');
  if (slide) { const target = Number(slide.dataset.slide); changeBanner(target, target > bannerIndex() ? 1 : -1); return; }
  if (event.target.closest('[data-back]')) { window.hgBack(); return; }
  if (event.target.closest('[data-ep-picker]')) {
    state.epPickerOpen = !state.epPickerOpen;
    paintEpisodeSection();
    return;
  }
  const epGroup = event.target.closest('[data-ep-group]');
  if (epGroup) {
    state.epGroup = Number(epGroup.dataset.epGroup) || 0;
    state.epPickerOpen = false;
    paintEpisodeSection();
    return;
  }
  const episode = event.target.closest('[data-episode]');
  if (episode) { openPlayer(Number(episode.dataset.episode)); return; }
  if (event.target.closest('[data-play]')) {
    const playBtn = event.target.closest('[data-play]');
    // 待播剧这里是「立即预约」按钮
    if (playBtn.getAttribute('data-reserve') === '1') { toggleReservation(); return; }
    openPlayer(resumeEpisode(), resumeRestart()); return;
  }
  if (event.target.closest('[data-restart]')) { openPlayer(1, true); return; }
  if (event.target.closest('[data-bookmark]')) {
    if (!state.detail) return;
    try { state.bookmarked = await api('bookmark', { ...state.detail, cover: reliableDetailCover(state.detail), upcoming: !asArray(state.detail.episodes).length, ...reservationMeta(state.detail) }); updateDetailInPlace(); toast(state.bookmarked ? '已加入我的收藏' : '已取消收藏'); }
    catch (error) { toast(error.message, true); }
    return;
  }
  if (event.target.closest('[data-retry-category]')) { state.category.error = false; loadMoreCategory(); return; }
  const more = event.target.closest('[data-more]');
  if (more) { openListing(more.dataset.more); return; }
  if (event.target.closest('[data-retry-listing]')) { state.listing.error = false; loadMoreListing(); return; }
  const retry = event.target.closest('[data-retry]');
  if (retry) {
    if (retry.dataset.retry === 'home') goHome();
    else if (retry.dataset.retry === 'category') goCategory(state.tab);
    else if (retry.dataset.retry === 'library') goLibrary();
    else if (retry.dataset.retry === 'search') goSearch(state.query);
    else if (retry.dataset.retry === 'listing') openListing(state.listing.kind);
    else if (retry.dataset.retry === 'tags') goTags();
    else if (retry.dataset.retry === 'tag-list') goTag(state.listing.slug, state.listing.label);
    else if (retry.dataset.retry === 'detail') goDetail(state.sourceItem.id);
    return;
  }
  const clear = event.target.closest('[data-clear]');
  if (clear) {
    if (clear.dataset.clear === 'cache') {
      if (!await askConfirmation('清理内容缓存', '将删除已缓存的目录和封面。收藏与观看进度会保留。', '清理')) return;
      await api('clear-content-cache'); toast('内容缓存已清空');
    } else if (clear.dataset.clear === 'history' || clear.dataset.clear === 'bookmarks') {
      const history = clear.dataset.clear === 'history';
      if (!await askConfirmation(history ? '清空观看历史' : '清空我的收藏', history ? '所有观看记录会被删除，我的收藏会保留。' : '所有收藏作品会被移除，观看历史会保留。')) return;
      await api(history ? 'clear-history' : 'clear-bookmarks');
      state.library = await api('library');
      renderSettings();
      toast(history ? '观看历史已清空' : '收藏已清空');
    }
  }
});

let heroTouch;
let heroSuppressClickUntil = 0;
// 滑动过 hero 之后，浏览器仍会补发一次 tap→click（部分 WebView 延迟可达 600ms 以上），
// 光靠时间窗口盖不住，于是再配一个「一次性作废」标志：下一次落在 hero 上的 click 直接丢弃。
// 每次新的 touchstart 都会把它重置，所以不会吃掉真正的点击。
let heroTapSuppressed = false;
function heroTapGuard(el) {
  if (!el || !el.closest || !el.closest('.hero')) return false;
  if (performance.now() < heroSuppressClickUntil) return true;
  if (heroTapSuppressed) { heroTapSuppressed = false; return true; }
  return false;
}
// 顶部轮播的左右翻页：全局「切底栏页」的手势已在 touchstart 阶段对 .hero 让位，
// 这里只需要把横滑意图判干净 —— 横向主导且够长就翻一张，竖向让页面正常滚动。
// thr 从 55 降到 42：以前太钝，短促一划经常翻不动，看起来像"轮播滑不动"。
function heroOwnsGesture(event) {
  return !!event.target.closest?.('.hero') && event.touches.length === 1;
}
// 顶部轮播：横滑「跟手」翻页 —— 手指拖动时当前页与相邻页一起跟着手指平移，
// 松手过阈值才真正落定到下一/上一页；不够则弹回。竖向手势照常交给页面滚动。
function heroBuildPartner(ht, dir) {
  const slides = bannerSlides();
  const count = slides.length;
  if (count < 2) return null;
  if (ht.partner && ht.partnerDir === dir) return ht.partner;
  if (ht.partner) { ht.partner.remove(); ht.partner = null; }
  const idx = (bannerIndex() + dir + count) % count;
  const item = slides[idx];
  const template = document.createElement('template');
  template.innerHTML = state.route === 'category' ? categorySlide(item, idx, count) : heroSlide(item, idx, count);
  const node = template.content.firstElementChild;
  node.style.transition = 'none';
  node.style.transform = `translateX(${dir > 0 ? 100 : -100}%)`;
  ht.hero.appendChild(node);
  const img = node.querySelector('img');
  if (img) {
    getCover(item.cover, 960).then(src => { if (ht.partner === node && src) img.src = src; }).catch(() => { });
    if (item.kind !== 'campaign' && state.route === 'home') {
      getCover(item.cover, 960).then(() => { if (ht.partner === node) applyBannerPalette(img); }).catch(() => { });
    }
  }
  ht.partner = node; ht.partnerDir = dir;
  return node;
}
function heroCommit(ht, dir, targetIndex) {
  const cur = ht.current, partner = ht.partner, hero = ht.hero;
  if (!partner) { changeBanner(targetIndex, dir); return; }   // 相邻页还没建好（极端），退回原动画
  bannerChanging = true;
  cur.classList.add('animating'); partner.classList.add('animating');
  cur.style.transition = ''; partner.style.transition = '';
  cur.style.transform = `translateX(${dir > 0 ? -100 : 100}%)`;
  partner.style.transform = 'translateX(0)';
  if (state.route === 'category') state.categoryBanner = targetIndex; else state.banner = targetIndex;
  content.querySelectorAll('.hero-dots [data-slide]').forEach(dot => dot.classList.toggle('active', Number(dot.dataset.slide) === targetIndex));
  setTimeout(() => {
    if (hero.isConnected && cur.isConnected) cur.remove();
    partner.classList.remove('animating');
    partner.style.transform = ''; partner.style.transition = '';
    bannerChanging = false; scheduleBannerAuto();
  }, 340);
}
function heroSnap(ht, dir) {
  const cur = ht.current, partner = ht.partner;
  if (cur) { cur.classList.add('animating'); cur.style.transition = ''; cur.style.transform = 'translateX(0)'; setTimeout(() => { if (cur.isConnected) { cur.classList.remove('animating'); cur.style.transform = ''; cur.style.transition = ''; } }, 340); }
  if (partner) { partner.classList.add('animating'); partner.style.transition = ''; partner.style.transform = `translateX(${dir > 0 ? 100 : -100}%)`; setTimeout(() => { if (partner.isConnected) partner.remove(); }, 340); }
}
content.addEventListener('touchstart', event => {
  if (!heroOwnsGesture(event)) return;
  if (bannerChanging) return;
  stopBannerAuto();
  heroTapSuppressed = false;
  const touch = event.touches[0];
  const hero = content.querySelector('.hero');
  const current = hero && hero.querySelector('.hero-slide');
  if (!hero || !current) { heroTouch = null; return; }
  const rect = hero.getBoundingClientRect();
  heroTouch = { x: touch.clientX, y: touch.clientY, moved: false, axis: null, hero, current, width: rect.width, dx: 0, dir: 0, partner: null, partnerDir: 0 };
}, { passive: true });
content.addEventListener('touchmove', event => {
  if (!heroTouch || !event.touches.length) return;
  const t = event.touches[0];
  const dx = t.clientX - heroTouch.x, dy = t.clientY - heroTouch.y;
  if (!heroTouch.axis) {
    if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
    heroTouch.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
    if (heroTouch.axis === 'x') { heroTouch.moved = true; heroTouch.current.style.transition = 'none'; }
  }
  // 竖向：交给页面滚动，只抑制补发的点击（避免滑过 hero 弹详情）
  if (heroTouch.axis !== 'x') { heroSuppressClickUntil = performance.now() + 600; heroTapSuppressed = true; return; }
  heroSuppressClickUntil = performance.now() + 600; heroTapSuppressed = true;
  const dxv = Math.max(-heroTouch.width, Math.min(heroTouch.width, dx));
  heroTouch.dx = dxv;
  const dir = dxv < 0 ? 1 : -1;
  heroTouch.dir = dir;
  heroBuildPartner(heroTouch, dir);
  heroTouch.current.style.transform = `translateX(${dxv}px)`;
  if (heroTouch.partner) { heroTouch.partner.style.transition = 'none'; heroTouch.partner.style.transform = `translateX(calc(${dir > 0 ? 100 : -100}% + ${dxv}px))`; }
}, { passive: true });
content.addEventListener('touchend', event => {
  if (!heroTouch) return;
  const ht = heroTouch; heroTouch = null;
  scheduleBannerAuto();
  if (ht.axis !== 'x' || !ht.moved) return;
  const dx = ht.dx, dir = ht.dir, count = bannerSlides().length;
  if (count < 2) { heroSnap(ht, dir); return; }
  const threshold = Math.max(42, ht.width * 0.18);
  if (Math.abs(dx) >= threshold) heroCommit(ht, dir, (bannerIndex() + dir + count) % count);
  else heroSnap(ht, dir);
}, { passive: true });
content.addEventListener('touchcancel', () => {
  if (!heroTouch) return;
  const ht = heroTouch; heroTouch = null;
  heroSuppressClickUntil = performance.now() + 600; heroTapSuppressed = true;
  heroSnap(ht, ht.dir); scheduleBannerAuto();
}, { passive: true });
// 第三重兜底：hero 手势仍在手、页面却已经开始滚动 → 这次抬手注定不是「点开详情」。
// 只有在 hero 上按下时才会生效，普通浏览滚动不受影响。
scroll.addEventListener('scroll', () => {
  if (!heroTouch) return;
  heroSuppressClickUntil = performance.now() + 600;
  heroTapSuppressed = true;
}, { passive: true });
/* 滚动时也把选集分档菜单收起来：它是跟着「选集」那一行走的绝对定位元素，
   页面一滚就会跟内容错位，看起来像飘在半空。 */
scroll.addEventListener('scroll', () => {
  if (!state.epPickerOpen) return;
  state.epPickerOpen = false;
  paintEpisodeSection();
}, { passive: true });

api('app-version').then(version => {
  appVersion = String(version || '');
  const label = content.querySelector('.app-version-text');
  if (label) label.textContent = `版本 v${appVersion}`;
  const authVer = document.getElementById('auth-ver');
  if (authVer) authVer.textContent = `veyra v${appVersion}`;
  setAvailableUpdate(updateAvailable);
}).catch(() => {});
api('cached-update').then(result => { if (result.status === 'available') setAvailableUpdate(result); }).catch(() => {});
// 冷启动：**先**恢复刷剧形态，再去拉首页数据。
// 顺序反过来的话，goHome() 已经把传统首页画出来了（哪怕只有一帧），
// 之后才切刷剧 —— 表现就是「打开先闪一下传统首页」。
// 首页数据只是给「退出刷剧」时用的，刷剧本身吃的是记忆里的剧单，不依赖它。
function startHome() {
  window.__bingeRestore && window.__bingeRestore();
  // 记忆没恢复成（内容源换了 / 私密模式 / 剧单失效）：立刻把首页还给传统形态
  if (state.binge) armBingeBootFallback(); else clearBingeBoot();
  // 【快照还原】冷启动先把上次会话持久化的真内容页灌回内存缓存，第一次滑动直接命中，
  // 不再先闪一帧骨架；fresh 数据到了各 go*() 会覆盖成最新内容。
  try { swipeSnapRestore(); } catch (ignore) { }
  goHome().then(() => {
    window.__bingeRestore && window.__bingeRestore();   // 兜底：万一第一次没恢复成
    // 首页就绪后立刻补预取（不再死等 5 秒），只补快照里还没有的页
    scheduleSwipePrefetch(400);
  }).catch(() => { });
  setTimeout(() => checkUpdate(false), 3000);
}
// 崩溃日志提示：上次运行发生未捕获异常（含闪退）时，启动后提示并支持复制，便于把日志发给开发者排查
api('crash-log').then(result => {
  const log = (result && result.log || '').trim();
  if (log) {
    api('copy-text', { text: log }).then(() => {}).catch(() => {});
    toast('检测到上次运行发生崩溃，崩溃日志已复制到剪贴板，请粘贴发给开发者', true);
  }
}).catch(() => {});
Promise.all([contentReady, sessionReady]).then(([, profile]) => {
  if (profile?.loggedIn) startHomeOnce(); // 强校验没过/未登录：停在登录页，不加载首页
}).catch(error => renderError(error, 'home'));
setTimeout(() => { swipePrefetchAll().catch(() => { }); }, 5000);

let pendingResourceRevision = 0;
let resourceApplyTimer = null;
let resourceApplyRequested = false;
let lastResourceInteraction = performance.now();
const resourceIdleMs = 3000;
window.hgCanApplyHotUpdate = () => ['home', 'settings'].includes(state.route)
  && !document.hidden && document.hasFocus()
  && (state.route !== 'home' || scroll.scrollTop <= 4)
  && authOverlay.hidden && confirmOverlay.hidden && updateOverlay.hidden && unlockOverlay.hidden
  && document.getElementById('age-gate').hidden
  && !['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)
  && !bannerChanging && !heroTouch && !predictivePreview && !predictiveFrame
  && !document.getElementById('app').classList.contains('card-transition-active')
  && !document.getElementById('app').classList.contains('predictive-active');
function scheduleResourceApply(delay) {
  if (resourceApplyRequested) return;
  clearTimeout(resourceApplyTimer);
  resourceApplyTimer = null;
  if (!pendingResourceRevision || resourceApplyRequested || document.hidden || !document.hasFocus()) return;
  resourceApplyTimer = setTimeout(tryApplyResources, delay ?? Math.max(150,
    resourceIdleMs - (performance.now() - lastResourceInteraction)));
}
function tryApplyResources() {
  resourceApplyTimer = null;
  if (!pendingResourceRevision || resourceApplyRequested) return;
  if (state.route !== 'home' || !window.hgCanApplyHotUpdate()
      || !content.querySelector('.home-page,.error-state')
      || performance.now() - lastResourceInteraction < resourceIdleMs) {
    scheduleResourceApply(750);
    return;
  }
  resourceApplyRequested = true;
  api('apply-hot-update').catch(() => {});
  // A gesture can start between the JS idle check and the native check. Retry
  // only if this document remains alive; a successful activation replaces it.
  resourceApplyTimer = setTimeout(() => {
    resourceApplyRequested = false;
    window.hgRefreshPendingResources();
  }, 2000);
}
window.hgScheduleResourceApply = () => { lastResourceInteraction = performance.now(); scheduleResourceApply(); };
window.hgRefreshPendingResources = () => {
  if (!document.hidden && document.hasFocus()) api('hot-update-status').then(window.hgHotUpdateStatus).catch(() => {});
};
window.hgHotUpdateStatus = result => {
  const resourceSection = content.querySelector('[data-resource-status]')?.closest('section');
  if (resourceSection && result.enabled === false) resourceSection.hidden = true;
  const label = content.querySelector('[data-resource-status]');
  if (label) label.textContent = result.pending ? '资源已下载，首页空闲时自动启用。' : '当前资源：' + (result.version || '内置') + '，后台自动更新。';
  const apply = content.querySelector('[data-apply-resources]');
  if (apply) apply.hidden = !result.pending;
  pendingResourceRevision = Number(result.pending) > Number(window.HotRuntime?.revision || 0) ? Number(result.pending) : 0;
  if (!pendingResourceRevision) resourceApplyRequested = false;
  scheduleResourceApply();
};
function resourceInteraction() {
  lastResourceInteraction = performance.now();
  if (!resourceApplyRequested) scheduleResourceApply();
}
for (const type of ['pointerdown', 'pointermove', 'pointerup', 'keydown', 'input', 'focusin', 'focusout', 'wheel'])
  document.addEventListener(type, resourceInteraction, { capture: true, passive: true });
document.addEventListener('scroll', resourceInteraction, { capture: true, passive: true });
window.addEventListener('blur', () => { clearTimeout(resourceApplyTimer); resourceApplyTimer = null; resourceApplyRequested = false; });
window.addEventListener('focus', () => { resourceInteraction(); window.hgRefreshPendingResources(); });
document.addEventListener('visibilitychange', () => {
  clearTimeout(resourceApplyTimer); resourceApplyTimer = null; resourceApplyRequested = false;
  if (!document.hidden) { resourceInteraction(); window.hgRefreshPendingResources(); }
});
api('hot-update-status').then(window.hgHotUpdateStatus).catch(() => {});
window.hgBootReady?.();


function closeUnlock() {
  unlockOverlay.hidden = true;
  updateBackEnabled();
  document.getElementById('unlock-password').value = '';
}
async function enterPrivate(password = '') {
  let result = await api('enter-private', { password });
  closeUnlock();
  if (result.needsAgeConfirmation) { document.getElementById('age-gate').hidden = false; return; }
  /* 原生没切到私密却回了成功（状态被 recreate 打回公开等）：重试一次，
     还不行就明说，别放完启动动画又回到红果让用户以为开关点不动。 */
  if (result.source !== 'huangguo') {
    result = await api('enter-private', { password });
    if (result.needsAgeConfirmation) { document.getElementById('age-gate').hidden = false; return; }
    if (result.source !== 'huangguo') throw new Error('私密模式切换失败，请重试');
  }
  // 先进私密模式页面前放启动动画（无声变有声都靠它自己兜底），播完再重载
  try { await window.veyraIntro?.play(); } catch (error) { /* 动画失败不影响进入 */ }
  location.reload();
}
async function handleEnterPrivate() {
  if (privateMode()) return;
  try {
    const status = await api('content-status'); // 原生端实时刷新角色/解锁状态；管理员视为已解锁
    if (status.unlocked) { await enterPrivate(); return; } // 已解锁（含管理员）切换无需动态码
    document.getElementById('unlock-error').hidden = true;
    unlockOverlay.hidden = false;
    updateBackEnabled();
    document.getElementById('unlock-password').focus();
  } catch (error) { toast(error.message, true); }
}
document.getElementById('unlock-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = event.target.querySelector('button[type="submit"]');
  button.disabled = true;
  try { await enterPrivate(document.getElementById('unlock-password').value); }
  catch (error) { const label = document.getElementById('unlock-error'); label.textContent = error.message; label.hidden = false; }
  finally { button.disabled = false; }
});

/* ================= 刷剧模式（首页的第二形态，与首页平级、可记忆） =================
   刷剧不是独立页面，而是首页 WebView 的一种形态：原生视频层垫在透明 WebView 之后，
   真底栏 #dock 与真玻璃卡片都在首页里。上下滑换剧由 WebView 触发原生引擎。

   状态模型（两层，别再混在一起）：
     state.binge      —— 用户「想要的形态」。持久化到 localStorage：切 tab、进详情、退出软件
                         重进都保留；只有点悬浮按钮才真正退出。
     bingeOnScreen    —— 这一刻浮层是否真的在屏幕上（只有 route==='home' 才算）。
   原生侧只认三件事：binge-start（建播放器）/ binge-pause（暂停保位）/ binge-exit（释放）。
   切 tab、进详情、看全集都只 pause，不再 exit —— 回来时直接 resume，不会先闪一下传统首页。 */
const bingeFab = document.getElementById('binge-fab');
const BINGE_STORE_KEY = 'veyra.binge.v2';
let bingePayload = null;      // 当前剧单 { items: [...] }
let bingeCurrentId = null;    // 当前剧 id（卡片按钮用）
let bingeCurrentIndex = 0;    // 当前剧在剧单里的下标
let bingeEngineLive = false;  // 原生引擎是否已经建好播放器（决定用 start 还是 resume）
let bingeStarting = false;    // binge-start 正在途中（防止 setRoute 抖动时重复建播放器）

function bingePoolItems() {
  const data = state.home || {};
  const pool = [
    ...asArray(data.homepageRecommend), ...asArray(data.recommend?.items),
    ...asArray(data.homepageNewest), ...asArray(data.newest?.items),
  ];
  const seen = new Set();
  return pool.filter(item => item && item.id && item.cover && item.kind !== 'campaign'
    && !seen.has(String(item.id)) && seen.add(String(item.id)));
}

// ---- 记忆：刷剧形态 + 剧单 + 停在第几部，一并落盘 ----
function saveBingePref() {
  try {
    if (!state.binge || !bingePayload || !bingePayload.items || !bingePayload.items.length) {
      localStorage.removeItem(BINGE_STORE_KEY);
      return;
    }
    /* 只存进度，不存剧单：池子 300 部，每滑一部就 stringify 一遍 30KB 会掉帧。
       剧单在 BINGE_POOL_KEY 里，进入/续池时写一次就够。 */
    localStorage.setItem(BINGE_STORE_KEY, JSON.stringify({
      on: true, source: contentSource, index: bingeCurrentIndex,
    }));
  } catch (error) { }
}
function readBingePref() {
  try {
    const raw = JSON.parse(localStorage.getItem(BINGE_STORE_KEY) || 'null');
    if (!raw || !raw.on) return null;
    if (raw.source && raw.source !== contentSource) return null;   // 内容源换了就别恢复
    return raw;
  } catch (error) { return null; }
}

function updateBingeChrome() {
  if (!bingeFab) return;
  // 刷剧态无条件显示（否则退出按钮会跟着剧单一起消失）。
  // 红果源的剧单来自全库随机取样，不再依赖首页有没有推荐位 —— 首页空着也能刷，
  // 所以这颗按钮在红果源恒定显示。
  const show = !privateMode() && state.route === 'home'
    && (state.binge || contentSource === 'hongguo' || bingePoolItems().length > 0);
  bingeFab.hidden = !show;
  // 始终是首页那一个按钮、那一个图标：进刷剧只切「按下态」，不换图标、不换底色。
  const play = bingeFab.querySelector('.binge-fab-play');
  const home = bingeFab.querySelector('.binge-fab-home');
  if (play) play.hidden = false;
  if (home) home.hidden = true;
  bingeFab.classList.toggle('active', !!state.binge);
  bingeFab.setAttribute('aria-pressed', state.binge ? 'true' : 'false');
}
window.__bingeUpdateChrome = updateBingeChrome;

/* 冷启动垫底的那张海报（app.html 的 boot 脚本插的 #binge-boot-cover）。
   它一直盖在 WebView 里，直到原生把真海报画出来 —— 提前撤就会露出下面那层
   还没上图的视频层（黑屏一闪）。撤除条件三选一：原生海报就位 / 退回传统首页 / 超时。 */
let bingeBootTimer = 0;
function clearBingeBoot() {
  clearTimeout(bingeBootTimer);
  bingeBootTimer = 0;
  document.documentElement.removeAttribute('data-binge-boot');
  const cover = document.getElementById('binge-boot-cover');
  if (cover && cover.parentNode) cover.parentNode.removeChild(cover);
}
// 海报迟迟出不来（封面挂了、引擎没起来）也不能把首页永久盖住
function armBingeBootFallback() {
  clearTimeout(bingeBootTimer);
  bingeBootTimer = setTimeout(clearBingeBoot, 4000);
}
window.__bingeBootClear = clearBingeBoot;
window.hgBingePosterReady = () => clearBingeBoot();

// 唯一的状态同步出口：形态 → 浮层可见性 → 原生引擎的 start/pause/resume
function syncBinge() {
  const app = document.getElementById('app');
  const binge = document.getElementById('binge');
  const hasItems = !!(bingePayload && bingePayload.items && bingePayload.items.length);
  // 没有剧单就别进刷剧形态：否则会把首页藏起来、只留一块黑屏
  const want = !!state.binge && hasItems && !privateMode();
  const visible = want && state.route === 'home';
  app?.classList.toggle('binge', visible);
  document.body.classList.toggle('binge', visible);
  if (binge) binge.hidden = !visible;
  updateBingeChrome();
  if (visible) {
    if (!bingeEngineLive) startBingeEngine();
    else if (window.api) api('binge-resume').catch(() => { });
  } else if (bingeEngineLive && window.api) {
    // 只是暂停：保留播放器与位置，回来 resume 就能接着播，不用重新 loadShow
    api('binge-pause').catch(() => { });
  }
  if (!visible) clearBingeBoot();   // 退回传统首页：垫底海报必须撤，否则首页被永久盖住
}
window.__bingeSync = syncBinge;

function startBingeEngine() {
  const items = (bingePayload && bingePayload.items) || [];
  if (!items.length) return;
  const index = Math.max(0, Math.min(bingeCurrentIndex, items.length - 1));
  if (!window.api || bingeStarting) return;
  bingeStarting = true;
  api('binge-start', { items: items, index: index, source: contentSource }).then(() => {
    bingeStarting = false;
    bingeEngineLive = true;
  }).catch(error => {
    bingeStarting = false;
    // 原生引擎没起来（起播失败/异常）：退回传统首页，别把人卡在一个没有画面的刷剧页里
    bingeEngineLive = false;
    state.binge = false;
    saveBingePref();
    syncBinge();
    toast(error.message || '进入刷剧模式失败', true);
  });
}

/* ================= 刷剧随机池 =================
   以前的剧单只取首页那两栏（推荐位 + 最新），加起来几十部，洗牌只是换顺序 ——
   刷两天全是熟脸，因为那两栏本身就是榜单排序的结果。红果全库上万部，
   榜单只暴露最热的几百部，随机不可能在榜单里做出来。

   现在从「分类页」取样：题材几十个、每个能翻到第 100 页、一页 20 部，
   随机挑题材 + 随机页，跟榜单完全无关。原生侧 binge-random 就是干这个的。
   站点源（黄果）没有这套分类页，退回原来的首页池子。 */
const BINGE_POOL_KEY = 'veyra.binge.pool.v2';
const BINGE_SEEN_KEY = 'veyra.binge.seen.v1';
const BINGE_POOL_TTL = 8 * 60 * 1000;   // 池子 8 分钟内复用，别每次进都重新取

function readBingeSeen() {
  try {
    const raw = JSON.parse(localStorage.getItem(BINGE_SEEN_KEY) || '[]');
    return Array.isArray(raw) ? raw.map(String) : [];
  } catch (error) { return []; }
}
function rememberBingeSeen(ids) {
  try {
    const next = [...new Set([...ids.map(String), ...readBingeSeen()])].slice(0, 800);
    localStorage.setItem(BINGE_SEEN_KEY, JSON.stringify(next));
  } catch (error) { }
}

function storedBingePool() {
  try {
    const raw = JSON.parse(localStorage.getItem(BINGE_POOL_KEY) || 'null');
    if (!raw || !Array.isArray(raw.items) || !raw.items.length) return null;
    if ((raw.source || 'hongguo') !== contentSource) return null;
    return raw;
  } catch (error) { return null; }
}
function cachedBingePool() {
  const raw = storedBingePool();
  if (!raw) return null;
  if (Date.now() - (raw.at || 0) > BINGE_POOL_TTL) return null;
  return raw.items;
}
function saveBingePool(items) {
  try {
    localStorage.setItem(BINGE_POOL_KEY, JSON.stringify({ at: Date.now(), source: contentSource, items }));
  } catch (error) { }
}

/**
 * 一批全库随机的剧；拿不到（离线、站点源、接口变了）就返回空，由调用方退回首页池子。
 *
 * 缓存里的那批也会过一遍「刷过的」记录：续池时如果原样返回同一批，
 * 接上去的还是一模一样的剧，等于没续。
 */
async function fetchBingeRandom(count, fresh) {
  if (contentSource !== 'hongguo' || !window.api) return [];
  const seen = new Set(readBingeSeen());
  const shape = list => asArray(list)
    .filter(item => item && item.id && item.cover && !seen.has(String(item.id)))
    .map(item => ({
      id: String(item.id), title: item.title || '',
      cover: item.cover || '', description: item.description || item.episodeLabel || '',
    }));
  if (!fresh) {
    const cached = cachedBingePool();
    if (cached) {
      const kept = shape(cached);
      if (kept.length) return kept;
    }
  }
  const res = await api('binge-random', { count: count || 300 });
  return shape(res && res.items);
}

/* 剩余不足这个数就补一批。阈值别太小：取一批要 1~2 秒，刷得快的人够滑过去。 */
const BINGE_REFILL_AT = 30;
let bingeRefilling = false;
let bingeRefillAt = 0;

/**
 * 续池：快刷到头时取一批新的接到队尾。
 *
 * 一次给 300 部也会有刷完的时候（每部只看几秒的人不少），以前这里直接 exit，
 * 用户就得退出去重进。现在静默补上，原生 append 去重，接得上看不出来。
 */
async function refillBingePool() {
  if (bingeRefilling || contentSource !== 'hongguo' || !window.api) return;
  if (!bingePayload || !Array.isArray(bingePayload.items)) return;
  if (Date.now() - bingeRefillAt < 60000) return;   // 刚失败过，别每滑一部就再试
  bingeRefilling = true;
  try {
    const more = await fetchBingeRandom(200, true);
    if (!more.length) { bingeRefillAt = Date.now(); return; }
    rememberBingeSeen(more.map(item => item.id));
    bingePayload.items = bingePayload.items.concat(more);
    saveBingePool(bingePayload.items);
    await api('binge-append', { items: more }).catch(() => { });
  } catch (error) {
    bingeRefillAt = Date.now();
  } finally {
    bingeRefilling = false;
  }
}

let bingeEntering = false;
async function enterBingeFresh() {
  if (privateMode() || state.route !== 'home' || bingeEntering) return;
  const fallback = bingePoolItems();
  if (!fallback.length && contentSource !== 'hongguo') {
    toast('首页还没有推荐内容，稍后再试', true);
    return;
  }
  bingeEntering = true;
  // 取全库随机池要 1~2 秒（18 个分类页请求）。超过 350ms 还没回来就先说一声，
  // 不然点了按钮没反应，像卡住。
  const hint = setTimeout(() => toast('正在挑选剧集…', true), 350);
  let items = [];
  try { items = await fetchBingeRandom(300); } catch (error) { items = []; }
  clearTimeout(hint);
  bingeEntering = false;
  if (!items.length) items = fallback;
  if (!items.length) { toast('暂时拿不到剧集，稍后再试', true); return; }
  // 洗牌：每次主动进入都是不同的顺序（从记忆恢复时不动剧单）
  const shuffled = items.slice();
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const pool = shuffled.map(item => ({
    id: String(item.id), title: item.title || '',
    cover: item.cover || '', description: item.description || item.episodeLabel || '',
  }));
  rememberBingeSeen(pool.map(item => item.id));
  saveBingePool(pool);
  // 整池交给原生：一部剧一集就 80 集，300 部够刷很久；刷完由 refillBingePool 续
  bingePayload = { items: pool };
  bingeCurrentIndex = 0;
  bingeCurrentId = null;
  state.binge = true;
  saveBingePref();
  syncBinge();
}

function exitBingeMode() {
  state.binge = false;
  bingeEngineLive = false;
  saveBingePref();
  syncBinge();
  if (window.api) api('binge-exit').catch(() => { });
}

// 冷启动恢复：上次停在刷剧页，这次进来还是刷剧页（同一批剧、同一部）
function restoreBingeFromStore() {
  if (state.binge || privateMode() || state.route !== 'home') return;
  const saved = readBingePref();
  const stored = storedBingePool();
  if (!saved || !stored) return;
  const items = stored.items;
  bingePayload = { items };
  bingeCurrentIndex = Math.max(0, Math.min(saved.index || 0, items.length - 1));
  bingeCurrentId = items[bingeCurrentIndex] ? items[bingeCurrentIndex].id : null;
  state.binge = true;
  syncBinge();
}
window.__bingeRestore = restoreBingeFromStore;

bingeFab?.addEventListener('click', () => {
  if (privateMode()) return;
  if (state.binge) exitBingeMode();
  else if (state.route === 'home') enterBingeFresh();
});

// 卡片海报走首页同一个封面桥；序号 + 当前剧 id 双重校验，快速换剧不会串图。
let bingePosterSeq = 0;
function updateBingePoster(info) {
  const img = document.getElementById('binge-poster');
  const box = document.getElementById('binge-poster-box');
  if (!img || !box) return;
  const seq = ++bingePosterSeq;
  const id = String(info.id || '');
  const cover = info.cover || '';
  const isCurrent = () => seq === bingePosterSeq && String(bingeCurrentId || '') === id;
  box.hidden = true;
  img.onload = img.onerror = null;
  img.removeAttribute('src');
  if (!cover) return;
  img.alt = (info.title || '当前剧集') + ' 海报';
  getCover(cover, 640).then(src => {
    if (!isCurrent()) return;
    img.onload = () => { if (isCurrent()) box.hidden = false; };
    img.onerror = () => { if (isCurrent()) { box.hidden = true; img.removeAttribute('src'); } };
    img.src = src;
    if (img.complete && img.naturalWidth > 0) box.hidden = false;
  }).catch(() => { if (isCurrent()) box.hidden = true; });
}

// 原生引擎回写卡片（标题/简介/封面 + 当前剧 id/下标）
window.hgBingeUpdate = (info) => {
  if (!info) return;
  const titleEl = document.getElementById('binge-title');
  const descEl = document.getElementById('binge-desc');
  const msgEl = document.getElementById('binge-msg');
  if (titleEl) titleEl.textContent = info.title || '';
  if (descEl) descEl.textContent = info.description || '';
  if (msgEl) msgEl.hidden = true;
  bingeCurrentId = info.id || null;
  if (typeof info.index === 'number') bingeCurrentIndex = info.index;
  if (bingePayload && bingePayload.items
    && bingePayload.items.length - bingeCurrentIndex <= BINGE_REFILL_AT) refillBingePool();
  updateBingePoster(info);
  const card = document.getElementById('binge-card');
  if (card) card.hidden = false;
  if (document.documentElement.hasAttribute('data-binge-boot')) armBingeBootFallback();
  saveBingePref();   // 换一部就记一部，冷启动能停在同一部
};
window.hgBingeFailed = (message) => {
  const msgEl = document.getElementById('binge-msg');
  if (msgEl) { msgEl.textContent = message || ''; msgEl.hidden = false; }
  const card = document.getElementById('binge-card');
  if (card) card.hidden = true;
};

// 卡片按钮：查看详情 —— 不退出刷剧形态，只让 syncBinge 把浮层收起并 pause；
// 从详情返回时 route 回到 home，syncBinge 自动 resume，全程不经过传统首页。
function openBingeDetail(id) {
  if (id == null) return;
  // 先把刷剧形态的 UI 同步收起，再跳详情。
  // 刷剧态 #scroll 是 display:none，等 syncBinge 在 setRoute 里收尾的话，
  // 详情页第一帧要和「视频层隐藏 + #scroll 恢复布局」抢同一帧 —— 真机上
  // 就是顶部/底部露一条视频，看着像详情没铺满。这里提前一帧解决。
  // state.binge 不动：返回时 syncBinge 看到 route 回到 home 会自动 resume。
  const app = document.getElementById('app');
  const layer = document.getElementById('binge');
  if (app) app.classList.remove('binge');
  document.body.classList.remove('binge');
  if (layer) layer.hidden = true;
  const scrollEl = document.getElementById('scroll');
  if (scrollEl) scrollEl.style.removeProperty('display');
  goDetail(String(id)).catch(() => { });
}
document.getElementById('binge-detail-btn')?.addEventListener('click', () => openBingeDetail(bingeCurrentId));
document.getElementById('binge-full-btn')?.addEventListener('click', () => {
  if (window.api) api('binge-full', { episode: 1 }).catch(() => { });
});
window.hgBingeAction = (type, id) => {
  if (type === 'detail') openBingeDetail(id);
};

/* 上下滑换剧（跟手）—— 和红果一致：手指按住画面就跟着走，松手才决定切不切。
   位移逐帧同步给原生视频层（AndroidHost.bingeDrag），判定在原生侧（BingeEngine.dragEnd）：
     · 慢滑：位移超过屏高 22% → 切
     · 快滑：抬手瞬间速度 > 780px/s → 直接切
     · 边界方向：位移打三折，松手回弹
   WebView 这边只负责把位移交出去，顺便给卡片一点视差，别让整屏像块贴纸。 */
(function setupBingeSwipe() {
  // 卡片文字区也要能滑（红果整屏都能划），只让按钮和底栏吃掉事件
  const IGNORE = '#dock, #binge-fab, .binge-actions, .binge-msg, #toast-host';
  let tracking = false, dragging = false;
  let startX = 0, startY = 0, dy = 0, lastY = 0, lastAt = 0, velocity = 0, beginAt = 0;
  // 最近 ~100ms 的位移样本，用来算「松手瞬间」的真实速度
  let samples = [];
  let dragAttrTimer = 0;

  // 拖拽期间摘掉底栏 / 卡片的 backdrop-filter：它每帧要重新采样背后的视频层，
  // 是全屏两处 blur，帧率直接被吃光。松手后延迟一点再戴回来（等回弹动画跑完）。
  function setDragging(on) {
    clearTimeout(dragAttrTimer);
    if (on) {
      document.documentElement.setAttribute('data-binge-drag', '1');
    } else {
      dragAttrTimer = setTimeout(() => {
        document.documentElement.removeAttribute('data-binge-drag');
      }, 260);
    }
  }

  const cardEl = () => document.getElementById('binge-card');

  function onScreen() {
    const layer = document.getElementById('binge');
    return !!state.binge && layer && !layer.hidden;
  }

  function bridge(phase, offset, speed) {
    const host = window.AndroidHost;
    if (!host || typeof host.bingeDrag !== 'function') return;
    try { host.bingeDrag(phase, offset || 0, speed || 0); } catch (error) { }
  }

  function paintCard(value) {
    const card = cardEl();
    if (!card) return;
    // 视差要克制：之前卡片会淡到 0.2，滑一下整块信息都没了，看着像坏了
    card.style.transform = value ? 'translate3d(0,' + (value * 0.18).toFixed(1) + 'px,0)' : '';
    card.style.opacity = value ? String(Math.max(0.74, 1 - Math.abs(value) / 900)) : '';
  }

  function begin(x, y) {
    if (!onScreen()) return;
    tracking = true;
    dragging = false;
    startX = x; startY = y;
    dy = 0; lastY = y; lastAt = Date.now(); beginAt = lastAt; velocity = 0; samples = [{ t: lastAt, y: y }];
  }

  function move(x, y) {
    if (!tracking) return;
    const deltaY = y - startY;
    const deltaX = x - startX;
    if (!dragging) {
      // 判定照抄 PlayerActivity.handleGesture：先过 slop（斜向距离），
      // 再用 |dx| > |dy| * 1.15 分横竖。刷剧页只吃纵向，横向让回首页的整页横滑。
      if (Math.hypot(deltaX, deltaY) < 10) return;
      if (Math.abs(deltaX) > Math.abs(deltaY) * 1.15) { tracking = false; return; }
      dragging = true;
      setDragging(true);
      bridge('start', 0, 0);
      // 卡片不再跟着位移（红果的右侧信息栏也是浮层不动）。
      // 每帧改 transform 会强制 WebView 重绘那块 backdrop-filter，是卡顿的另一半。
      const card = cardEl();
      if (card) { card.style.transition = 'none'; card.style.transform = ''; card.style.opacity = ''; }
    }
    const now = Date.now();
    samples.push({ t: now, y: y });
    // 只保留最近 100ms
    while (samples.length > 2 && now - samples[0].t > 100) samples.shift();
    const first = samples[0], last = samples[samples.length - 1];
    // 用最近这一段窗口算速度，而不是全程平均：手指「先慢后快」是常态，
    // 全程平均会被前面那段慢的拉平，快划判不出来 —— 感觉就是「滑不动」。
    velocity = (last.y - first.y) / Math.max(1, last.t - first.t) * 1000;
    lastY = y; lastAt = now;
    dy = deltaY;
    bridge('move', dy);
  }

  function finish(cancelled) {
    if (!tracking) return;
    tracking = false;
    if (!dragging) return;
    dragging = false;
    bridge('end', dy, cancelled ? 0 : velocity);
    setDragging(false);
    dy = 0; velocity = 0; samples = [];
  }

  function fromIgnored(target) {
    return !!(target && target.closest && target.closest(IGNORE));
  }

  window.addEventListener('touchstart', e => {
    if (e.touches.length !== 1 || fromIgnored(e.target)) { tracking = false; return; }
    begin(e.touches[0].clientX, e.touches[0].clientY);
  }, { passive: true, capture: true });
  // passive:false + preventDefault：不拦的话 WebView 会先把手势判成页面滚动，
  // 手指抬起后自己弹一下 —— 表现就是「滑完又自己跳一下」，跟首页横滑同病。
  window.addEventListener('touchmove', e => {
    if (!tracking || e.touches.length !== 1) return;
    move(e.touches[0].clientX, e.touches[0].clientY);
    if (dragging && e.cancelable) e.preventDefault();
  }, { passive: false, capture: true });
  window.addEventListener('touchend', () => finish(false), { passive: true, capture: true });
  window.addEventListener('touchcancel', () => finish(true), { passive: true, capture: true });
  // 桌面/调试环境兜底
  window.addEventListener('pointerdown', e => {
    if (e.pointerType !== 'mouse' || fromIgnored(e.target)) return;
    begin(e.clientX, e.clientY);
  }, { passive: true, capture: true });
  window.addEventListener('pointermove', e => {
    if (e.pointerType === 'mouse') move(e.clientX, e.clientY);
  }, { passive: true, capture: true });
  window.addEventListener('pointerup', e => { if (e.pointerType === 'mouse') finish(false); }, { passive: true, capture: true });
})();


