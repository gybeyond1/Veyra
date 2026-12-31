/* Veyra Pad 主文件：路由状态机、透明顶栏、搜索原地换墙、全局点击分发、
 * 返回栈、启动。墙路由（home/category/search/listing）共用顶栏+壁纸+头像坞，
 * 顶栏只属于首页（Gy 2026-12-14），其余路由一律收顶栏；
 * 深页（详情/我的/全部类型）整页接管；设置是 760 深色模态，不占路由。
 */
'use strict';

var searchInput = document.getElementById('search-input');
var searchForm = document.getElementById('search-form');
var searchSuggest = document.getElementById('search-suggest');
var SEARCH_HISTORY_KEY = 'search-history';

/* ---------- 路由 ---------- */
function setRoute(route) {
  state.route = route;
  appEl.dataset.route = route;
  closeSourcePop();
  closeCatMenu();
  syncCatBar();
  if (route !== 'detail') {
    try { window.AndroidHost.setDetailMode(false); } catch (e) { }
  }
  if (!(route === 'library' && state.libraryTab === 'downloads')) stopDownloadsTimer();
  if (route !== 'search' && route !== 'listing'
    && document.activeElement !== searchInput) {
    searchInput.value = '';
  }
  syncSearchClear();
  hideSearchSuggest();
  updateBingeChrome();
  syncBinge();
  updateBackEnabled();
}
function captureScreen() {
  return {
    route: state.route, tab: state.tab,
    sub: state.sub[state.tab], query: state.query, filter: state.filter,
    libraryTab: state.libraryTab, homeShape: state.homeShape, scrollTop: scrollEl.scrollTop,
    wallCatId: state.wallCatId, wallCatLabel: state.wallCatLabel,
    genreSlug: state.genreSlug, genreLabel: state.genreLabel,
    node: contentEl.firstElementChild
  };
}
function rememberScreen() {
  if (state.route === 'home') screenSnapshots.home = captureScreen();
}
function restoreScreen(snapshot) {
  if (!snapshot) { goHome(); return; }
  ++routeToken;
  state.tab = snapshot.tab || 'home';
  if (snapshot.route === 'category') state.sub[state.tab] = snapshot.sub || 0;
  state.query = snapshot.query || '';
  state.filter = snapshot.filter || 'all';
  if (snapshot.libraryTab) state.libraryTab = snapshot.libraryTab;
  state.homeShape = snapshot.homeShape || 'all';
  state.wallCatId = snapshot.wallCatId || '';
  state.wallCatLabel = snapshot.wallCatLabel || '';
  state.genreSlug = snapshot.genreSlug || '';
  state.genreLabel = snapshot.genreLabel || '';
  setRoute(snapshot.route);
  if (snapshot.node) {
    contentEl.replaceChildren(snapshot.node);
    hydrateImages();
    if (snapshot.route === 'category') observeCategoryEnd();
    if (snapshot.route === 'listing') observeListingEnd();
    if (snapshot.route === 'home') { observeWallEnd(); refreshHomeHistory(); }
    if (snapshot.route === 'library' && state.libraryTab === 'downloads') renderLibraryDownloads();
  } else {
    rerenderRoute();
  }
  scrollEl.scrollTop = snapshot.scrollTop || 0;
  var top = snapshot.scrollTop || 0;
  if (top) requestAnimationFrame(function () {
    if (Math.abs(scrollEl.scrollTop - top) > 2) scrollEl.scrollTop = top;
  });
  updateBackEnabled();
}
function rerenderRoute() {
  if (state.route === 'home') renderHome();
  else if (state.route === 'category') renderCategory(true);
  else if (state.route === 'library') renderLibrary();
  else if (state.route === 'search') renderSearch();
  else if (state.route === 'listing') renderListing();
  else if (state.route === 'tags') renderTags();
  else if (state.route === 'detail') renderDetail();
  else renderHome();
}
function restoreHomeFromBack() {
  var snapshot = screenSnapshots.home;
  if (!snapshot || !snapshot.node) return false;
  restoreScreen(snapshot);
  return true;
}

/* ---------- 首页 ---------- */
function goHome(force, shape) {
  var token = ++routeToken;
  state.tab = 'home';
  state.wallCatId = '';
  state.wallCatLabel = '';
  state.genreSlug = '';
  state.genreLabel = '';
  if (shape) state.homeShape = shape;
  if (wallFeed) wallFeed.epoch += 1;
  setRoute('home');
  if (privateMode()) return goHomePrivate(token);
  var refreshing = api('home');
  return Promise.all([
    api('cached', { key: 'home' }).catch(function () { return null; }),
    api('library').catch(function () { return null; })
  ]).then(function (pair) {
    if (token !== routeToken) return;
    state.library = pair[1];
    if (!state.home || force) state.home = (pair[0] && pair[0].data) || state.home;
    if (state.home) renderHome(); else renderSkeleton();
    return refreshing.then(function (fresh) {
      if (token !== routeToken) return;
      var changed = state.home && homeSignature(state.home) !== homeSignature(fresh);
      var firstLoad = !state.home;
      state.home = fresh;
      if (firstLoad || changed) renderHome();
      else refreshMissingImages(asArray(fresh.featured)
        .concat(asArray(fresh.recommend && fresh.recommend.items))
        .concat(asArray(fresh.newest && fresh.newest.items)));
    }).catch(function (error) {
      if (!state.home && token === routeToken) renderError(error, 'home');
    });
  });
}
function goHomePrivate(token) {
  var snapshot = readPrivateHomeCache();
  if (snapshot) {
    if (!state.privateCats.length) {
      state.privateCats = snapshot.groups.map(function (g) { return { slug: g.slug, name: g.name }; });
      applyPrivateCats();
    }
    state.home = privateHomeFrom(snapshot.groups);
  }
  return api('library').catch(function () { return null; }).then(function (library) {
    if (token !== routeToken) return;
    state.library = library;
    if (state.home) renderHome(); else renderSkeleton();
    return loadPrivateCats().then(function (cats) {
      if (token !== routeToken) return;
      var picks = asArray(cats).slice(0, 2);
      if (!picks.length) {
        return api('home').catch(function () { return null; }).then(function (fallback) {
          if (token !== routeToken || !fallback) return;
          var fresh = privateHomeFrom(privateHomeGroups(fallback));
          if (!asArray(fresh.cats).length) return;
          var changed = !state.home || homeSignature(state.home) !== homeSignature(fresh);
          state.home = fresh;
          if (changed) renderHome();
        });
      }
      return Promise.all(picks.map(function (cat) {
        return api('category', { id: cat.slug, page: 1 }).catch(function () { return null; });
      })).then(function (pages) {
        if (token !== routeToken) return;
        var groups = picks.map(function (cat, i) {
          return { slug: cat.slug, name: cat.name, items: asArray(pages[i] && pages[i].items) };
        }).filter(function (g) { return g.items.length; });
        if (!groups.length) return;
        var fresh = privateHomeFrom(groups);
        var changed = !state.home || homeSignature(state.home) !== homeSignature(fresh);
        state.home = fresh;
        if (changed) renderHome();
        writePrivateHomeCache();
      });
    }).catch(function (error) {
      if (token === routeToken && !state.home) renderError(error, 'home');
    });
  });
}

/* ---------- 分类 / 标签 / 列表 ---------- */
function goCategory(tab, sub, catId, catLabel) {
  var token = ++routeToken;
  if (state.route !== 'category') state.categoryReturn = captureScreen();
  if (state.route === 'home') rememberScreen();
  state.tab = tab || 'home';
  if (catId != null) {
    state.wallCatId = String(catId);
    state.wallCatLabel = catLabel || CATEGORY_NAMES[catId] || String(catId);
  } else {
    state.wallCatId = '';
    state.wallCatLabel = '';
  }
  state.genreSlug = '';
  state.genreLabel = '';
  if (tab && state.sub[tab] != null) {
    state.sub[tab] = sub == null ? (state.sub[tab] || 0) : sub;
  }
  state.category = null;
  setRoute('category');
  var id = categoryId();
  var refreshing = api('category', { id: id, page: 1 });
  return api('cached', { key: 'category:' + id + ':1' }).catch(function () { return null; })
    .then(function (cached) {
      if (token !== routeToken) return;
      state.category = cached && cached.data
        ? Object.assign({}, cached.data, { refreshing: true, loading: false, error: false }) : null;
      if (state.category) renderCategory(); else renderGridSkeleton();
      return refreshing.then(function (fresh) {
        if (token !== routeToken) return;
        var previous = state.category;
        state.category = Object.assign({}, fresh, { refreshing: false, loading: false, error: false });
        state.categoryItems = asArray(fresh.items);
        var changed = previous && listSignature(previous) !== listSignature(fresh);
        var firstLoad = !previous;
        var top = scrollEl.scrollTop;
        if (firstLoad || changed) {
          renderCategory();
          if (!firstLoad) scrollEl.scrollTop = top;
        } else {
          refreshMissingImages(asArray(fresh.items));
          updateCategoryFooter();
        }
      }).catch(function (error) {
        if (token !== routeToken) return;
        if (!state.category) renderError(error, 'category');
        else {
          state.category.refreshing = false;
          updateCategoryFooter();
          toast('列表更新失败，已显示缓存内容', true);
        }
      });
    });
}
function goTags() {
  var token = ++routeToken;
  if (state.route !== 'tags') state.tagsReturn = captureScreen();
  state.tab = 'home';
  setRoute('tags');
  var refreshing = api('tags');
  return api('cached', { key: 'tags' }).catch(function () { return null; }).then(function (cached) {
    if (token !== routeToken) return;
    state.tags = (cached && cached.data) || state.tags;
    if (state.tags) renderTags(); else renderSkeleton();
    return refreshing.then(function (fresh) {
      if (token !== routeToken) return;
      var changed = JSON.stringify(state.tags && state.tags.items) !== JSON.stringify(fresh.items);
      var top = scrollEl.scrollTop;
      state.tags = fresh;
      if (changed) { renderTags(); scrollEl.scrollTop = top; }
    }).catch(function (error) {
      if (token === routeToken && !state.tags) renderError(error, 'tags');
    });
  });
}
function goTag(slug, label) {
  var token = ++routeToken;
  if (state.route !== 'listing') state.listingReturn = captureScreen();
  if (state.route === 'home') rememberScreen();
  state.tab = 'home';
  state.genreSlug = String(slug);
  state.genreLabel = label || '';
  state.wallCatId = '';
  state.wallCatLabel = '';
  setRoute('listing');
  searchInput.value = '#' + (privateMode() ? '' : (String(slug).indexOf('comic:') === 0 ? '漫剧·' : '短剧·'))
    + String(label || '').replace(/^#+/, '');
  var refreshing = api('tag-list', { slug: slug, page: 1 });
  return api('cached', { key: 'tag:' + slug + ':1' }).catch(function () { return null; })
    .then(function (cached) {
      if (token !== routeToken) return;
      var firstLoad = !(cached && cached.data);
      state.listing = cached && cached.data
        ? Object.assign({}, cached.data, { kind: 'tag-list', slug: slug, label: label, refreshing: true, loading: false, error: false })
        : { items: [], nextPage: null, kind: 'tag-list', slug: slug, label: label, refreshing: true, loading: false, error: false };
      renderListing();
      return refreshing.then(function (fresh) {
        if (token !== routeToken) return;
        var changed = listSignature(state.listing) !== listSignature(fresh)
          || state.listing.nextPage !== fresh.nextPage;
        var top = scrollEl.scrollTop;
        state.listing = Object.assign({}, fresh, { kind: 'tag-list', slug: slug, label: label, refreshing: false, loading: false, error: false });
        if (firstLoad || changed) { renderListing(); scrollEl.scrollTop = top; }
        else updateListingFooter();
      }).catch(function (error) {
        if (token !== routeToken) return;
        if (!state.listing.items.length) renderError(error, 'tag-list');
        else {
          state.listing.refreshing = false;
          updateListingFooter();
          toast('列表更新失败，已显示缓存内容', true);
        }
      });
    });
}
function goTagQuery(query) {
  var name = String(query || '').replace(/^[#＃]\s*/, '').trim();
  if (!name) { goTags(); return Promise.resolve(); }
  function normalize(v) { return String(v || '').replace(/^#+/, '').trim().toLowerCase(); }
  function findTag(tags) {
    return tags.find(function (item) {
      return normalize(item.name) === normalize(name)
        || (!privateMode() && normalize((item.group === 'comic' ? '漫剧' : '短剧') + '·' + item.name) === normalize(name));
    });
  }
  var tags = asArray(state.tags && state.tags.items);
  var work = tags.length ? Promise.resolve(tags)
    : api('cached', { key: 'tags' }).catch(function () { return null; })
      .then(function (cached) { return asArray(cached && cached.data && cached.data.items); });
  return work.then(function (list) {
    tags = list;
    if (tags.length && findTag(tags)) return tags;
    return api('tags').then(function (fresh) {
      state.tags = fresh;
      return asArray(fresh.items);
    }).catch(function () { return tags; });
  }).then(function (list) {
    var tag = findTag(list);
    if (tag) goTag(tag.slug, tag.name);
    else toast('没有找到这个标签', true);
  });
}
function goCampaign(item) {
  if (!item) return;
  state.campaignReturn = captureScreen();
  ++routeToken;
  state.tab = 'home';
  setRoute('campaign');
  contentEl.innerHTML = '<article class="campaign-page">'
    + '<section class="campaign-hero"><img src="' + esc(campaignArtwork(item)) + '" alt="">'
    + '<div><h1>' + esc(item.title || '活动') + '</h1>'
    + '<p>' + esc(item.description || '').replace(/\n/g, '<br>') + '</p>'
    + '<span>' + esc(item.dateLabel || '') + '</span></div></section>'
    + '<section class="campaign-message"><h2>共庆好时光</h2><p>' + esc(item.message || '') + '</p>'
    + '</section></article>';
  scrollEl.scrollTop = 0;
}

/* ---------- 我的 ---------- */
function goLibrary(tab) {
  var token = ++routeToken;
  if (state.route !== 'library') {
    state.libraryReturn = captureScreen();
    if (state.route === 'home') rememberScreen();
  }
  state.libraryTab = tab || state.libraryTab || 'history';
  state.tab = 'library';
  setRoute('library');
  if (!state.library) renderSkeleton();
  else renderLibrary();
  return api('library').then(function (library) {
    if (token !== routeToken) return;
    state.library = library;
    renderLibrary();
  }).catch(function (error) {
    if (token === routeToken && !state.library) renderError(error, 'library');
  });
}

/* ---------- 搜索 ---------- */
function readSearchHistory() {
  try {
    var raw = JSON.parse(localStorage.getItem(SEARCH_HISTORY_KEY) || '[]');
    return asArray(raw).filter(function (w) { return typeof w === 'string' && w; }).slice(0, 20);
  } catch (error) { return []; }
}
function pushSearchHistory(word) {
  var list = readSearchHistory().filter(function (w) { return w !== word; });
  list.unshift(word);
  try { localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(list.slice(0, 20))); } catch (e) { }
}
function removeSearchHistory(word) {
  try {
    localStorage.setItem(SEARCH_HISTORY_KEY,
      JSON.stringify(readSearchHistory().filter(function (w) { return w !== word; })));
  } catch (e) { }
}
function goSearch(query) {
  query = String(query || '').trim();
  if (!query) return Promise.resolve();
  if (/^[#＃]/.test(query)) return goTagQuery(query);
  var token = ++routeToken;
  if (state.route === 'home') rememberScreen();
  if (state.route !== 'search') state.searchReturn = captureScreen();
  state.query = query;
  state.filter = 'all';
  /* 联想种子秒出（TV 同款）：同词联想结果先上屏，全量回来按 id 并集补全，
     不再干等 7~10 秒全量搜索。 */
  var seed = (typeof suggestQuery !== 'undefined' && suggestQuery === query && suggestItems.length)
    ? suggestItems.slice() : null;
  state.search = seed ? { items: seed } : null;
  state.searchPending = true;
  state.searchError = '';
  setRoute('search');
  scrollEl.scrollTop = 0;
  if (seed) renderSearch(); else renderSearchLoading();
  var settled = false;
  var refreshing = api('search', { query: query });
  api('cached', { key: 'search:' + query }).then(function (cached) {
    if (seed || settled || token !== routeToken || !cached || !cached.data) return;
    state.search = cached.data;
    renderSearch();
  }).catch(function () { });
  return withTimeout(refreshing, 25000).then(function (fresh) {
    if (token !== routeToken) return;
    state.searchPending = false;
    if (seed && fresh) {
      var seen = {};
      var merged = asArray(fresh.items).slice();
      merged.forEach(function (x) { if (x) seen[String(x.id)] = 1; });
      seed.forEach(function (x) { if (x && !seen[String(x.id)]) merged.push(x); });
      fresh = Object.assign({}, fresh, { items: merged });
    }
    state.search = fresh;
    renderSearch();
  }).catch(function (error) {
    if (token !== routeToken) return;
    state.searchPending = false;
    if (state.search) {
      state.searchError = error.message || '搜索刷新失败';
      renderSearch();
    } else renderError(error, 'search');
  }).then(function () { settled = true; });
}
function hideSearchSuggest() {
  suggestToken++;
  if (searchSuggest && !searchSuggest.hidden) {
    searchSuggest.hidden = true;
    searchSuggest.innerHTML = '';
    updateBackEnabled();
  }
}
var suggestItems = [];
function suggestRow(item, index) {
  return '<button type="button" class="suggest-row" data-suggest-index="' + index + '">'
    + '<span class="suggest-poster poster loading"><img data-cover="' + esc(item.cover || '') + '" alt=""></span>'
    + '<span class="suggest-copy"><strong>' + esc(item.title || '') + '</strong>'
    + '<small>' + esc([item.episodeLabel, item.score].filter(Boolean).join(' · ')) + '</small></span></button>';
}
function syncSearchClear() {
  var btn = document.getElementById('search-clear');
  if (btn) btn.hidden = !searchInput.value;
}
function renderSearchHistory() {
  var history = readSearchHistory();
  if (!history.length) { hideSearchSuggest(); return; }
  searchSuggest.innerHTML = '<div class="suggest-head"><span>搜索历史</span>'
    + '<button type="button" data-ss-clear="1">清空</button></div>'
    + '<div class="suggest-chips">' + history.map(function (word) {
      return '<span class="suggest-chip"><button type="button" data-ss-word="' + esc(word) + '">'
        + esc(word) + '</button><button type="button" data-ss-del="' + esc(word)
        + '" aria-label="删除这条历史">✕</button></span>';
    }).join('') + '</div>';
  searchSuggest.hidden = false;
  updateBackEnabled();
}
var suggestTimer = 0;
var suggestToken = 0;
var suggestQuery = '';
var suggestCache = new Map();
var suggestInFlight = false;
var suggestPendingQuery = '';
function renderSuggestItems(query, items) {
  suggestQuery = query;
  suggestItems = items;
  if (!items.length) { hideSearchSuggest(); return; }
  searchSuggest.innerHTML = '<div class="suggest-head"><span>相关作品 · 点选直达详情</span>'
    + '<button type="button" data-ss-close="1">关闭</button></div>'
    + items.map(suggestRow).join('');
  searchSuggest.hidden = false;
  updateBackEnabled();
  paintCoversIn(searchSuggest);
}
function scheduleSuggest() {
  clearTimeout(suggestTimer);
  var query = searchInput.value.trim();
  if (state.route === 'library') return;
  if (!query) { renderSearchHistory(); return; }
  if (/^[#＃]/.test(query)) { hideSearchSuggest(); return; }
  /* 前缀缓存（TV/桌面同款）：退格回已查前缀 0 延迟出联想 */
  var cacheKey = (typeof contentSource !== 'undefined' ? contentSource : '') + '|' + query;
  if (suggestCache.has(cacheKey)) { renderSuggestItems(query, suggestCache.get(cacheKey)); return; }
  /* 私密源联想与手机同链（源站全量搜索第一页），没有轻量 suggestion 上游。
     上一轮为治慢直接关掉，Gy 反馈建议没了——恢复，但串行+加长防抖治慢：
     防抖 300→700ms、同时只跑一个联想请求，打字期间的新词只记最新一个、
     上一个回来再发，绝不排队堵桥；原生另有 Pad 联想专用单线程隔离。 */
  var delay = privateMode() ? 700 : 300;
  suggestTimer = setTimeout(function () { runSuggest(query, cacheKey); }, delay);
}
function runSuggest(query, cacheKey) {
  if (privateMode() && suggestInFlight) { suggestPendingQuery = query; return; }
  suggestInFlight = true;
  var token = ++suggestToken;
  var request = api('search', { query: query, suggest: true });
  /* 手机同款 6 秒联想超时：超时先放行串行闸，后台请求回来只进缓存不渲染 */
  var raced = privateMode() ? withTimeout(request, 6000) : request;
  raced.then(function (fresh) {
    var items = asArray(fresh && (fresh.items || (fresh.data && fresh.data.items))).slice(0, 8);
    if (suggestCache.size > 100) suggestCache.delete(suggestCache.keys().next().value);
    suggestCache.set(cacheKey, items);
    if (token !== suggestToken || searchInput.value.trim() !== query) return;
    renderSuggestItems(query, items);
  }).catch(function () { }).then(function () {
    suggestInFlight = false;
    var pending = suggestPendingQuery;
    suggestPendingQuery = '';
    if (pending && pending !== query && searchInput.value.trim() === pending) {
      var key = (typeof contentSource !== 'undefined' ? contentSource : '') + '|' + pending;
      if (suggestCache.has(key)) renderSuggestItems(pending, suggestCache.get(key));
      else runSuggest(pending, key);
    }
  });
}


/* ---------- 源标签下拉（桌面式直达切源） ---------- */
function closeSourcePop() {
  var pop = document.getElementById('source-pop');
  if (!pop || pop.hidden) return false;
  pop.hidden = true;
  var capsule = document.getElementById('source-capsule');
  if (capsule) capsule.setAttribute('aria-expanded', 'false');
  updateBackEnabled();
  return true;
}
function sourcePopHtml(sources) {
  var pub = !privateMode();
  var html = '<div class="source-group"><h3>公开</h3>'
    + '<button type="button" class="source-item' + (pub ? ' selected' : '') + '" data-source-public="1">'
    + '<span class="source-item-main"><strong>公开 · 红果</strong><small>公开内容，不用动态码</small></span>'
    + (pub ? '<span class="cat-check">✓</span>' : '') + '</button></div>'
    + '<div class="source-group"><h3>私密源</h3>';
  if (!sources) html += '<p class="source-note">加载中…</p>';
  else if (!sources.length) html += '<p class="source-note">没有可用的私密源</p>';
  else html += sources.map(function (src) {
    var current = privateMode()
      && String(src.id) === String(state.privateSite && state.privateSite.id);
    return '<button type="button" class="source-item' + (current ? ' selected' : '')
      + '" data-source-private="' + esc(src.id) + '" data-source-name="' + esc(src.name || '') + '">'
      + '<span class="source-item-main"><strong>' + esc(src.name || src.id) + '</strong>'
      + '<small>' + esc(src.description || src.content || (src.local ? '本地解析' : '后端网关')) + '</small></span>'
      + (current ? '<span class="cat-check">✓</span>' : '') + '</button>';
  }).join('');
  html += '</div><p class="source-note">解锁与年龄确认沿用账号规则；代理在设置「内容与网络」里改。</p>';
  return html;
}
/* 下拉面板左缘对齐按钮左缘（Gy 2026-12-19），右界不超屏 */
function anchorPopLeft(pop, btn) {
  if (!pop || !btn) return;
  var left = btn.getBoundingClientRect().left;
  var width = Math.min(pop.offsetWidth || 400, window.innerWidth * 0.92);
  left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
  pop.style.left = left + 'px';
  pop.style.right = 'auto';
}
function toggleSourcePop() {
  var pop = document.getElementById('source-pop');
  if (!pop.hidden) { closeSourcePop(); return; }
  closeCatMenu();
  hideSearchSuggest();
  pop.innerHTML = sourcePopHtml(state.privateSites && state.privateSites.length
    ? state.privateSites : null);
  pop.hidden = false;
  anchorPopLeft(pop, document.getElementById('source-capsule'));
  document.getElementById('source-capsule').setAttribute('aria-expanded', 'true');
  updateBackEnabled();
  api('private-sites').then(function (result) {
    state.privateSites = asArray(result && result.sources);
    if (!pop.hidden) pop.innerHTML = sourcePopHtml(state.privateSites);
  }).catch(function () {
    if (!pop.hidden) pop.innerHTML = sourcePopHtml([]);
  });
}
function pickPublicSource() {
  closeSourcePop();
  if (!privateMode()) return;
  askConfirmation('切回公开内容', '将返回红果公开内容。', '切回')
    .then(function (ok) { if (ok) leavePrivate(); });
}
function pickPrivateSource(id, name) {
  closeSourcePop();
  if (privateMode()) {
    if (String(id) !== String(state.privateSite && state.privateSite.id)) {
      switchPrivateSite(id, name);
    }
    return;
  }
  try {
    localStorage.setItem('veyra.pending-private-site',
      JSON.stringify({ id: id, name: name || '' }));
  } catch (e) { }
  handleEnterPrivate();
}

/* ---------- 详情 ---------- */
function sourceItemFor(id) {
  var lists = [
    state.route === 'home' && typeof feedItems === 'function' ? feedItems() : [],
    state.listing && state.listing.items,
    state.home && state.home.featured,
    state.home && state.home.homepageRecommend,
    state.home && state.home.homepageNewest,
    state.home && state.home.recommend && state.home.recommend.items,
    state.home && state.home.newest && state.home.newest.items,
    state.category && state.category.items,
    state.search && state.search.items,
    state.library && state.library.bookmarks,
    state.library && state.library.progress
  ];
  for (var i = 0; i < lists.length; i++) {
    var found = asArray(lists[i]).find(function (item) { return String(item.id) === String(id); });
    if (found) return found;
  }
  return { id: id, title: '剧集 ' + id };
}
function keepCardFields(fresh, prev) {
  if (!fresh || !prev) return fresh;
  ['title', 'cover', 'description', 'episodeLabel', 'category', 'tags'].forEach(function (key) {
    var value = fresh[key];
    var empty = value == null || value === '' || (Array.isArray(value) && !value.length);
    if (empty && prev[key]) fresh[key] = prev[key];
  });
  return fresh;
}
function refreshDetailProgress(id, token) {
  return api('latest-progress', { id: id }).then(function (progress) {
    if (token !== routeToken || state.route !== 'detail') return;
    var before = JSON.stringify(state.detailProgress || null);
    state.detailProgress = progress || null;
    if (JSON.stringify(state.detailProgress || null) !== before && state.detail) renderDetail();
  }).catch(function () { });
}
function goDetail(id, trigger, seed) {
  id = String(id);
  if (state.route === 'detail' && state.sourceItem && String(state.sourceItem.id) === id
    && !state.detailStack.length) {
    state.detailLoading = true;
    renderDetail();
    var retryToken = ++routeToken;
    return api('detail', { id: id }).then(function (fresh) {
      if (retryToken !== routeToken) return;
      state.detail = keepCardFields(fresh, state.detail);
      state.detailLoading = false;
      if (state.detail && state.detail.title) {
        rememberTitleCover(state.detail.title, reliableDetailCover(state.detail));
      }
      renderDetail();
    }).catch(function (error) {
      if (retryToken === routeToken) { state.detailLoading = false; renderError(error, 'detail'); }
    });
  }
  var token = ++routeToken;
  var fromDetail = state.route === 'detail';
  var castOverlay = document.getElementById('cast-overlay');
  if (fromDetail) {
    var castWasOpen = Boolean(castOverlay && !castOverlay.hidden);
    var groupOverlay = document.getElementById('group-overlay');
    var groupWasOpen = Boolean(groupOverlay && !groupOverlay.hidden);
    var groupHtml = groupWasOpen
      ? document.getElementById('group-panel').innerHTML : '';
    var groupStack = groupWasOpen ? groupPanelStack.slice() : [];
    state.detailStack.push({
      detail: state.detail, sourceItem: state.sourceItem,
      sourceGroup: state.sourceGroup, sourceQueue: state.sourceQueue.slice(),
      scrollTop: scrollEl.scrollTop, bookmarked: state.bookmarked,
      detailProgress: state.detailProgress,
      castWasOpen: castWasOpen,
      castActor: castWasOpen ? castOverlayState.actor : null,
      castSeriesIdx: castWasOpen ? castOverlayState.seriesIdx : null,
      groupWasOpen: groupWasOpen, groupHtml: groupHtml, groupStack: groupStack
    });
    if (castWasOpen) castOverlay.hidden = true;
    if (groupWasOpen) groupOverlay.hidden = true;
  }
  var seedCoverSrc = (seed && seed.coverSrc) || '';
  if (!seedCoverSrc && trigger && trigger.closest) {
    var card = trigger.closest('.film-card');
    var img = card && card.querySelector('img[data-cover]');
    if (img && img.naturalWidth) seedCoverSrc = img.currentSrc || img.src || '';
  }
  state.coverSeedSrc = seedCoverSrc;
  rememberScreen();
  if (!fromDetail) {
    state.previous = captureScreen();
  }
  if (state.route === 'listing' && state.listing) state.listing.refreshing = false;
  state.sourceItem = seed || sourceItemFor(id);
  state.sourceGroup = state.route === 'category' ? categoryId()
    : state.wallCatId || (state.sourceItem.category || '');
  var aiGroup = state.sourceGroup === 'ai-huanlian' || state.sourceGroup === 'ai-mogai';
  var candidates = state.route === 'category' ? asArray(state.category && state.category.items)
    : state.route === 'search' ? asArray(state.search && state.search.items)
    : state.route === 'listing' ? asArray(state.listing && state.listing.items)
    : state.route === 'home' && typeof feedItems === 'function' ? feedItems()
    : asArray(state.home && state.home.recommend && state.home.recommend.items)
      .concat(asArray(state.home && state.home.newest && state.home.newest.items));
  state.sourceQueue = aiGroup
    ? candidates.filter(function (item) { return item.category === state.sourceGroup; }) : [];
  state.epGroup = 0;
  state.detailProgress = null;
  detailDownloadMode = false;
  downloadSelection.clear();
  setRoute('detail');
  state.detail = Object.assign({}, state.sourceItem);
  state.detailLoading = true;
  state.bookmarked = false;
  if (state.detail.title) rememberTitleCover(state.detail.title, reliableDetailCover(state.detail));
  scrollEl.scrollTop = 0;
  var refreshing = api('detail', { id: id });
  api('bookmark-state', { id: id }).then(function (saved) {
    if (token === routeToken) {
      state.bookmarked = Boolean(saved);
      if (state.detail && !state.detailLoading) renderDetail();
    }
  }).catch(function () { });
  refreshDetailProgress(id, token);
  return api('cached', { key: 'detail:' + id }).catch(function () { return null; })
    .then(function (cached) {
      if (token !== routeToken) return;
      var hasData = Boolean(cached && cached.data);
      if (hasData) {
        state.detail = keepCardFields(cached.data, state.detail);
        state.detailLoading = false;
      }
      renderDetail();
      return refreshing.then(function (fresh) {
        if (token !== routeToken) return;
        state.detail = keepCardFields(fresh, state.detail);
        state.detailLoading = false;
        if (state.detail.title) rememberTitleCover(state.detail.title, reliableDetailCover(state.detail));
        renderDetail();
      }).catch(function (error) {
        if (!hasData && token === routeToken) {
          state.detailLoading = false;
          renderError(error, 'detail');
        }
      });
    });
}
function restoreDetailFromStack() {
  var snapshot = state.detailStack.pop();
  if (!snapshot) return false;
  var token = ++routeToken;
  state.detail = snapshot.detail;
  state.detailLoading = false;
  state.sourceItem = snapshot.sourceItem;
  state.sourceGroup = snapshot.sourceGroup;
  state.sourceQueue = snapshot.sourceQueue || [];
  state.bookmarked = Boolean(snapshot.bookmarked);
  state.detailProgress = snapshot.detailProgress || null;
  state.epGroup = 0;
  setRoute('detail');
  renderDetail();
  scrollEl.scrollTop = snapshot.scrollTop || 0;
  if (snapshot.castWasOpen && snapshot.castActor) {
    showActorDetail(snapshot.castActor, snapshot.castSeriesIdx);
  }
  if (snapshot.groupWasOpen && snapshot.groupHtml) {
    groupPanelStack = snapshot.groupStack || [];
    var panel = document.getElementById('group-panel');
    panel.innerHTML = snapshot.groupHtml;
    document.getElementById('group-overlay').hidden = false;
    paintCoversIn(panel);
    updateBackEnabled();
  }
  if (!asArray(state.detail && state.detail.episodes).length && state.detail) {
    api('detail', { id: state.detail.id }).then(function (fresh) {
      if (token !== routeToken || !state.sourceItem
        || String(state.sourceItem.id) !== String(fresh && fresh.id)) return;
      state.detail = fresh;
      state.detailLoading = false;
      renderDetail();
      scrollEl.scrollTop = snapshot.scrollTop || 0;
    }).catch(function () { });
  }
  updateBackEnabled();
  return true;
}
function returnFromDetail() {
  var previous = state.previous;
  state.previous = null;
  state.detailStack = [];
  if (!previous) { goHome(); return; }
  restoreScreen(previous);
  if (previous.route === 'home') refreshHomeHistory();
}

/* ---------- 全局点击分发 ---------- */
function closestData(event, selector) {
  return event.target && event.target.closest ? event.target.closest(selector) : null;
}
document.addEventListener('click', function (event) {
  var el;
  /* 浮层通用 */
  if (closestData(event, '[data-close-cast]')) { closeCastOverlay(); return; }
  if (closestData(event, '[data-close-group]')) { closeGroupPanel(); return; }
  /* 模态遮罩关闭统一（桌面规则）：点遮罩关、点卡内不关；忙时锁在各关闭函数内 */
  if (event.target && event.target.id === 'cast-overlay') { closeCastOverlay(); return; }
  if (event.target && event.target.id === 'group-overlay') {
    if (!groupPanelBack()) closeGroupPanel();
    return;
  }
  if (event.target && event.target.id === 'download-overlay') { hideDownloadSheet(); return; }
  if (event.target && event.target.id === 'unlock-overlay' && !unlockBusy) { closeUnlock(); return; }
  if (event.target && event.target.id === 'update-overlay') {
    document.getElementById('update-later').click();
    return;
  }
  if ((el = closestData(event, '[data-pop-close]'))) {
    var scrim = el.closest('.pop-scrim.dynamic');
    if (scrim) closePop(scrim.id.replace(/^pop-/, ''));
    return;
  }
  if ((el = closestData(event, '[data-open-url]'))) {
    api('open-url', { url: el.dataset.openUrl }).catch(function (e) { toast(e.message, true); });
    return;
  }
  /* 搜索联想 / 历史 */
  if ((el = closestData(event, '[data-ss-word]'))) {
    hideSearchSuggest();
    searchInput.value = el.dataset.ssWord;
    pushSearchHistory(el.dataset.ssWord);
    goSearch(el.dataset.ssWord);
    return;
  }
  if ((el = closestData(event, '[data-ss-del]'))) {
    removeSearchHistory(el.dataset.ssDel);
    renderSearchHistory();
    return;
  }
  if (closestData(event, '[data-ss-clear]')) {
    try { localStorage.removeItem(SEARCH_HISTORY_KEY); } catch (e) { }
    renderSearchHistory();
    return;
  }
  if (closestData(event, '[data-ss-close]')) { hideSearchSuggest(); return; }
  if ((el = closestData(event, '[data-suggest-index]'))) {
    var suggestItem = suggestItems[Number(el.dataset.suggestIndex)];
    hideSearchSuggest();
    searchInput.value = '';
    syncSearchClear();
    if (suggestItem && suggestItem.id) {
      goDetail(String(suggestItem.id), el, suggestItem);
    }
    return;
  }
  if (closestData(event, '#search-clear')) {
    searchInput.value = '';
    syncSearchClear();
    if (state.route === 'search') {
      if (state.searchReturn) restoreScreen(state.searchReturn);
      else if (!restoreHomeFromBack()) goHome();
    }
    else { renderSearchHistory(); searchInput.focus(); }
    return;
  }
  if ((el = closestData(event, '[data-source-public]'))) { pickPublicSource(); return; }
  if ((el = closestData(event, '[data-source-private]'))) {
    pickPrivateSource(el.dataset.sourcePrivate, el.dataset.sourceName);
    return;
  }
  if (closestData(event, '[data-cat-toggle]')) {
    var menu = document.getElementById('cat-menu');
    if (menu) {
      var willOpen = menu.hidden;
      closeSourcePop();
      hideSearchSuggest();
      if (willOpen) {
        ensureGenres();
        syncCatBar();
        menu.innerHTML = catMenuHtml();
      }
      menu.hidden = !willOpen;
      var trigger = document.getElementById('cat-trigger');
      if (willOpen) anchorPopLeft(menu, trigger);
      if (trigger) trigger.setAttribute('aria-expanded', String(willOpen));
      updateBackEnabled();
    }
    return;
  }
  if (closestData(event, '[data-cat-home]')) {
    closeCatMenu();
    state.homeShape = 'all';
    state.genreSlug = '';
    state.genreLabel = '';
    state.wallCatId = '';
    state.wallCatLabel = '';
    if (wallFeed) wallFeed.epoch += 1;
    if (state.route === 'home') renderHome();
    else goHome();
    scrollEl.scrollTop = 0;
    return;
  }
  if ((el = closestData(event, '[data-cat-shape]'))) {
    closeCatMenu();
    state.genreSlug = '';
    state.genreLabel = '';
    state.wallCatId = '';
    state.wallCatLabel = '';
    if (wallFeed) wallFeed.epoch += 1;
    if (state.route === 'home') {
      state.homeShape = el.dataset.catShape;
      renderHome();
      scrollEl.scrollTop = 0;
    } else goHome(false, el.dataset.catShape);
    return;
  }
  if ((el = closestData(event, '[data-genre-slug]'))) {
    closeCatMenu();
    goTag(el.dataset.genreSlug, el.dataset.genreName);
    return;
  }
  if ((el = closestData(event, '[data-cat-id]'))) {
    closeCatMenu();
    goCategory(null, null, el.dataset.catId, el.dataset.catLabel);
    return;
  }
  /* 桌面式顶栏 + 头像坞 */
  if (closestData(event, '.mast-brand')) {
    if (state.route === 'home') scrollEl.scrollTo({ top: 0, behavior: 'smooth' });
    else goHome();
    return;
  }
  if (closestData(event, '#source-capsule')) { toggleSourcePop(); return; }
  if (closestData(event, '#my-btn')) { goLibrary(state.libraryTab); return; }
  if (closestData(event, '#account-avatar')) {
    if (state.account.loggedIn) openSettings();
    else showAuth('scan');
    return;
  }
  if (closestData(event, '#binge-btn')) {
    closeCatMenu();
    if (state.binge) exitBingeMode();
    else if (state.route !== 'home') { goHome().then(function () { enterBingeFresh(); }); }
    else enterBingeFresh();
    return;
  }
  if (closestData(event, '#search-scan')) { startQrScan(); return; }
  if (closestData(event, '#search-toggle')) {
    closeCatMenu();
    appEl.classList.add('search-open');
    updateBackEnabled();
    searchInput.focus();
    return;
  }
  if (closestData(event, '#search-cancel')) {
    appEl.classList.remove('search-open');
    hideSearchSuggest();
    searchInput.blur();
    updateBackEnabled();
    return;
  }
  if (!closestData(event, '#source-pop')) closeSourcePop();
  if (!closestData(event, '.cat-bar')) closeCatMenu();
  /* 刷剧 */
  if (closestData(event, '#binge-exit')) { exitBingeMode(); return; }
  if (closestData(event, '#binge-detail-btn')) {
    if (bingeCurrentId) {
      var items = (bingePayload && bingePayload.items) || [];
      var item = items.find(function (it) { return String(it.id) === String(bingeCurrentId); });
      goDetail(String(bingeCurrentId), null, item || { id: bingeCurrentId });
    }
    return;
  }
  if (closestData(event, '#binge-full-btn')) {
    api('binge-full', { episode: 1 }).catch(function (e) { toast(e.message, true); });
    return;
  }
  /* 设置长页行内展开（改密码/内容源/远程表单/设备管理都在设置模态内） */
  if (closestData(event, '[data-account-login]')) { closeAllPops(); showAuth('login'); return; }
  if (closestData(event, '[data-account-avatar]')) {
    api('choose-avatar').catch(function (e) { toast(e.message || '打不开相册', true); });
    return;
  }
  if (closestData(event, '[data-account-password]')) { openPasswordPop(); return; }
  if (closestData(event, '[data-account-sync]')) {
    api('sync').then(function () {
      toast('同步完成');
      if (state.route === 'library') goLibrary(state.libraryTab);
      if (state.route === 'home') refreshHomeHistory();
    }).catch(function (e) { toast(e.message || '同步失败', true); });
    return;
  }
  if (closestData(event, '[data-account-logout]')) {
    askConfirmation('退出登录', '退出后需要重新登录，片单与历史保存在云端。', '退出')
      .then(function (ok) {
        if (!ok) return;
        api('logout').then(function () {
          closeAllPops();
          setAccount({ loggedIn: false });
          showAuth('scan');
        }).catch(function (e) { toast(e.message, true); });
      });
    return;
  }
  if ((el = closestData(event, '[data-link-local]'))) {
    var on = el.getAttribute('aria-checked') !== 'true';
    el.setAttribute('aria-checked', String(on));
    api('set-link-route', { priority: on ? 1 : 2 }).then(function () {
      toast(on ? '已切换为本地优先' : '已切换为后端优先');
      refreshSettingsSummaries();
    }).catch(function (e) { toast(e.message, true); });
    return;
  }
  if ((el = closestData(event, '[data-link-quality]'))) {
    var quality = Number(el.getAttribute('data-link-quality')) || 0;
    paintQualityChips(quality);
    api('set-link-route', { quality: quality }).then(function () {
      var found = QUALITY_OPTIONS.filter(function (o) { return o[0] === quality; })[0];
      toast('画质已切换：' + (found ? found[1] : '自动'));
    }).catch(function (e) { toast(e.message, true); });
    return;
  }
  if (closestData(event, '[data-link-diag]')) { runLinkDiagnose(); return; }
  if ((el = closestData(event, '[data-proxy-mode]'))) {
    var mode = Number(el.getAttribute('data-proxy-mode')) || 3;
    api('set-proxy-mode', { value: mode }).then(function () {
      state.proxyMode = mode;
      paintProxyModeChips(mode);
      var names = { 1: '直连', 2: '代理', 3: '后端转发' };
      toast('私密流量已切换：' + (names[mode] || ''));
    }).catch(function (e) { toast(e.message, true); paintProxyModeChips(state.proxyMode || 3); });
    return;
  }
  if (closestData(event, '[data-proxy-save]')) {
    var value = document.getElementById('proxy-value').value.trim();
    api('set-proxy', { value: value }).then(function () {
      state.proxy = value;
      toast('代理已保存');
      refreshSettingsSummaries();
    }).catch(function (e) { toast(e.message, true); });
    return;
  }
  if (closestData(event, '[data-remote-add]')) { openRemoteForm(null); return; }
  if ((el = closestData(event, '[data-remote-edit]'))) {
    var server = asArray(remoteServers).find(function (s) { return String(s.id) === el.dataset.remoteEdit; });
    if (server) openRemoteForm(server);
    return;
  }
  if ((el = closestData(event, '[data-remote-type]'))) {
    var keep = readRemoteForm();
    remoteFormType = el.dataset.remoteType;
    var existing = remoteEditingId
      ? asArray(remoteServers).find(function (s) { return String(s.id) === remoteEditingId; }) : null;
    var slot = document.getElementById('set-remote-form-slot');
    if (slot && !slot.hidden) slot.innerHTML = remoteFormHtml(Object.assign({}, existing || {}, keep));
    else openPop('remote-form', remoteFormHtml(Object.assign({}, existing || {}, keep)));
    bindRemoteForm(existing);
    return;
  }
  if ((el = closestData(event, '[data-remote-secure],[data-remote-insecure],[data-remote-cleanup]'))) {
    el.setAttribute('aria-checked', String(el.getAttribute('aria-checked') !== 'true'));
    return;
  }
  if (closestData(event, '[data-remote-test]')) {
    var testEl = document.getElementById('remote-test-result');
    if (testEl) testEl.textContent = '测试中…';
    api('remote-test', { server: readRemoteForm() }).then(function (result) {
      if (testEl) {
        testEl.textContent = result && result.ok
          ? '连接成功 · ' + (result.ms != null ? result.ms + ' ms · ' : '') + (result.address || '')
          : '连接失败';
      }
    }).catch(function (e) {
      if (testEl) testEl.textContent = '连接失败：' + (e.message || '');
    });
    return;
  }
  if (closestData(event, '[data-remote-delete]')) {
    askConfirmation('删除服务器', '删除后将无法再传到这台服务器。', '删除')
      .then(function (ok) {
        if (!ok) return;
        api('remote-delete', { id: remoteEditingId }).then(function () {
          remoteServers = null;
          closeRemoteForm();
          if (document.getElementById('pop-settings')) initRemotesBody();
          else renderRemotesPop();
          refreshSettingsSummaries();
        }).catch(function (e) { toast(e.message, true); });
      });
    return;
  }
  if ((el = closestData(event, '[data-appearance-toggle]'))) {
    var key = el.dataset.appearanceToggle;
    var cur = window.VeyraAppearance.get();
    var patch = {};
    if (key === 'motion') patch.motion = cur.motion === 'standard' ? 'off' : 'standard';
    window.VeyraAppearance.set(patch);
    return;
  }
  if (closestData(event, '[data-appearance-reset]')) {
    window.VeyraAppearance.reset();
    return;
  }
  if (closestData(event, '[data-check-update]')) { checkUpdate(true); return; }
  if (closestData(event, '[data-about-github]')) {
    api('open-url', { url: 'https://github.com/gybeyond1/Veyra' })
      .catch(function (e) { toast(e.message, true); });
    return;
  }
  if (closestData(event, '[data-clear-cache]')) {
    askConfirmation('清理内容缓存', '封面与列表缓存会被清掉，下次打开重新拉取。', '清理')
      .then(function (ok) {
        if (!ok) return;
        api('clear-content-cache').then(function () { toast('缓存已清理'); })
          .catch(function (e) { toast(e.message, true); });
      });
    return;
  }
  if (closestData(event, '[data-crash-log]')) { openCrashLogPop(); return; }
  if (closestData(event, '[data-crash-copy]')) {
    var logEl = document.getElementById('crash-log-text');
    api('copy-text', { text: logEl ? logEl.textContent : '' })
      .then(function () { toast('已复制'); })
      .catch(function (e) { toast(e.message, true); });
    return;
  }
  if ((el = closestData(event, '[data-set-device-manage]'))) {
    openSettingsDeviceManage(el.dataset.setDeviceManage);
    return;
  }
  if (closestData(event, '[data-set-device-rename]')) {
    var devName = document.getElementById('set-device-name').value.trim();
    if (!devName) { toast('设备名不能为空', true); return; }
    api('device-rename', { id: manageDeviceId, name: devName }).then(function () {
      toast('已改名');
      initDevicesBody();
    }).catch(function (e) { toast(e.message, true); });
    return;
  }
  if (closestData(event, '[data-set-device-revoke]')) {
    var devCode = document.getElementById('set-device-code').value.trim();
    if (!/^\d{6}$/.test(devCode)) { toast('请输入 6 位动态码', true); return; }
    askConfirmation('移除这台设备', '移除后它会退出登录，重新登录前收不到下载指令。', '移除')
      .then(function (ok) {
        if (!ok) return;
        api('device-revoke', { id: manageDeviceId, code: devCode }).then(function () {
          toast('设备已移除');
          initDevicesBody();
        }).catch(function (e) { toast(e.message, true); });
      });
    return;
  }
  handlePageClick(event);
});
document.addEventListener('input', function (event) {
  var el = event.target;
  if (el && el.dataset && el.dataset.appearanceSlider) {
    var key = el.dataset.appearanceSlider;
    var patch = {};
    patch[key] = Number(el.value);
    window.VeyraAppearance.set(patch);
    var label = document.querySelector('[data-appearance-value="' + key + '"]');
    if (label) label.textContent = el.value + (key === 'blur' ? 'dp' : '%');
  }
});

/* ---------- 页面点击（墙/详情/我的/下载） ---------- */
function handlePageClick(event) {
  var el;
  if ((el = closestData(event, '[data-open-campaign]'))) {
    var campaign = activeCampaigns().find(function (item) { return item.id === el.dataset.openCampaign; });
    if (campaign) goCampaign(campaign);
    return;
  }
  if (closestData(event, '[data-all-tags]')) { closeCatMenu(); goTags(); return; }
  if (closestData(event, '[data-clear-search]')) {
    searchInput.value = '';
    syncSearchClear();
    if (state.searchReturn) restoreScreen(state.searchReturn);
    else if (!restoreHomeFromBack()) goHome();
    return;
  }
  if (closestData(event, '[data-load-more-wall]')) { loadMoreWall(); return; }
  if (closestData(event, '[data-retry-wall]')) {
    if (wallFeed) { wallFeed.error = false; updateWallFooter(); loadMoreWall(); }
    return;
  }
  if (closestData(event, '[data-load-more-category]')) { loadMoreCategory(); return; }
  if (closestData(event, '[data-load-more-listing]')) { loadMoreListing(); return; }
  if ((el = closestData(event, '[data-tag-query]'))) {
    goTagQuery('#' + el.dataset.tagQuery);
    return;
  }
  if ((el = closestData(event, '[data-tag-slug]'))) {
    closeCatMenu();
    goTag(el.dataset.tagSlug, el.dataset.tagName);
    return;
  }
  if ((el = closestData(event, '[data-filter]'))) {
    state.filter = el.dataset.filter;
    renderSearch();
    return;
  }
  if ((el = closestData(event, '[data-related-group]'))) {
    openRelatedGroup(Number(el.dataset.relatedGroup));
    return;
  }
  if ((el = closestData(event, '[data-history-id]'))) {
    var hid = el.dataset.historyId;
    var episode = Number(el.dataset.historyEpisode) || 1;
    var completed = el.dataset.historyCompleted === 'true';
    if (completed) { goDetail(hid, el); return; }
    api('prewarm', { id: hid, episode: episode }).catch(function () { });
    goDetail(hid, el).then(function () {
      if (state.route === 'detail' && state.detail
        && String(state.detail.id) === String(hid) && !state.detailLoading) {
        openPlayer(episode, false);
      }
    });
    return;
  }
  if ((el = closestData(event, '[data-reserve-cancel]'))) {
    cancelReservation(el.dataset.reserveCancel, el.dataset.reserveSource);
    return;
  }
  if ((el = closestData(event, '[data-library-tab]'))) {
    state.libraryTab = el.dataset.libraryTab;
    renderLibrary();
    return;
  }
  if ((el = closestData(event, '[data-clear]'))) {
    var kind = el.dataset.clear;
    askConfirmation(kind === 'history' ? '清空观看历史' : '清空我的收藏',
      '清空后无法恢复。', '清空').then(function (ok) {
        if (!ok) return;
        api(kind === 'history' ? 'clear-history' : 'clear-bookmarks').then(function () {
          goLibrary(state.libraryTab);
          toast('已清空');
        }).catch(function (e) { toast(e.message, true); });
      });
    return;
  }
  if ((el = closestData(event, '[data-nav-go]'))) {
    if (el.dataset.navGo === 'home') goHome();
    return;
  }
  /* 详情舞台 */
  if ((el = closestData(event, '[data-play]'))) {
    if (el.dataset.reserve) toggleReservation();
    else openPlayer(resumeEpisode(), resumeRestart());
    return;
  }
  if (closestData(event, '[data-restart]')) { openPlayer(1, true); return; }
  if (closestData(event, '[data-bookmark]')) {
    if (!state.detail) return;
    api('bookmark', Object.assign({}, state.detail, { cover: reliableDetailCover(state.detail),
      upcoming: !asArray(state.detail.episodes).length }, reservationMeta(state.detail))).then(function (saved) {
      state.bookmarked = Boolean(saved);
      renderDetail();
      toast(state.bookmarked ? '已收藏' : '已取消收藏');
    }).catch(function (e) { toast(e.message, true); });
    return;
  }
  if (closestData(event, '[data-download]')) { toggleDetailDownload(); return; }
  if ((el = closestData(event, '[data-episode]'))) {
    openPlayer(Number(el.dataset.episode) || 1, false);
    return;
  }
  if ((el = closestData(event, '[data-ep-group]'))) {
    state.epGroup = Number(el.dataset.epGroup) || 0;
    paintEpisodeSection();
    return;
  }
  if ((el = closestData(event, '[data-desc-toggle]'))) {
    var desc = document.getElementById('detail-desc');
    if (desc) {
      var clamped = desc.classList.toggle('clamped');
      el.textContent = clamped ? '展开简介' : '收起简介';
    }
    return;
  }
  if (closestData(event, '[data-retry-category]')) {
    if (state.category) { state.category.error = false; updateCategoryFooter(); loadMoreCategory(); }
    return;
  }
  if (closestData(event, '[data-retry-listing]')) {
    if (state.listing) { state.listing.error = false; updateListingFooter(); loadMoreListing(); }
    return;
  }
  if ((el = closestData(event, '[data-retry]'))) {
    var retry = el.dataset.retry;
    if (retry === 'home') goHome(true);
    else if (retry === 'category') goCategory(state.tab, state.sub[state.tab]);
    else if (retry === 'tags') goTags();
    else if (retry === 'tag-list') goTag(state.listing && state.listing.slug, state.listing && state.listing.label);
    else if (retry === 'listing' && state.listing) goTag(state.listing.slug, state.listing.label);
    else if (retry === 'library') goLibrary(state.libraryTab);
    else if (retry === 'search') goSearch(state.query);
    else if (retry === 'detail' && state.sourceItem) goDetail(state.sourceItem.id);
    return;
  }
  if (handleDownloadClick(event)) return;
  if ((el = closestData(event, '[data-open-id]'))) {
    /* 371 已上线预约点进详情即从预约去除 */
    if (state.route === 'library' && state.libraryTab === 'reservations') {
      var rit = asArray(state.reservationItems).filter(function (it) { return String(it.id) === String(el.dataset.openId); })[0];
      if (rit && (Number(rit.availableAt) > 0 || Number(rit.notifiedAt) > 0)) {
        api('reservation-remove', { id: String(rit.id), source: rit.source || contentSource }).catch(function () {});
        setReserved(rit.id, rit.source, false);
        state.reservationItems = asArray(state.reservationItems).filter(function (it) { return String(it.id) !== String(rit.id); });
      }
    }
    closeGroupPanel();
    var cast = document.getElementById('cast-overlay');
    if (cast && !cast.hidden && state.route !== 'detail') cast.hidden = true;
    goDetail(el.dataset.openId, el);
    return;
  }
}

/* ---------- 下载点击 ---------- */
function handleDownloadClick(event) {
  var el;
  var inOps = closestData(event, '#pop-dl-ops');
  if (inOps && !closestData(event, '[data-dl-copy]')) closePop('dl-ops');
  if ((el = closestData(event, '[data-dl-ep]'))) {
    var n = Number(el.dataset.dlEp);
    if (downloadSelection.has(n)) downloadSelection.delete(n);
    else downloadSelection.add(n);
    el.classList.toggle('checked', downloadSelection.has(n));
    syncDownloadSheetSelection();
    return true;
  }
  if (closestData(event, '[data-dl-all]')) {
    var episodes = asArray(state.detail && state.detail.episodes)
      .map(function (ep) { return Number(ep.number) || 0; });
    var all = episodes.every(function (n) { return downloadSelection.has(n); });
    downloadSelection.clear();
    if (!all) episodes.forEach(function (n) { downloadSelection.add(n); });
    syncDownloadSheetSelection();
    return true;
  }
  if ((el = closestData(event, '[data-dl-reserve-pick]'))) {
    var pick = el.dataset.dlReservePick;
    if (pick === 'desktop' || pick === 'device') {
      targetDeviceKind = pick;
      downloadMode = 'parsing';
      renderDownloadSheet();
      openDevicePicker();
    } else if (pick === 'remote') {
      loadRemoteServers(false).then(function (list) {
        if (!list.length) { toast('还没有远程服务器，先去设置里添加', true); return; }
        downloadMode = 'remote';
        renderDownloadSheet();
      });
    } else submitDownloadTo(pick);
    return true;
  }
  if (closestData(event, '[data-dl-back]')) { hideDownloadSheet(); return true; }
  if (closestData(event, '[data-dl-target]')) { startDownloadFromBar(); return true; }
  if ((el = closestData(event, '[data-dl-ops]'))) {
    openDownloadOps(el.dataset.dlOps);
    return true;
  }
  if ((el = closestData(event, '[data-dl-device-menu]'))) {
    manageDeviceId = el.dataset.dlDeviceMenu;
    downloadMode = 'device-manage';
    renderDownloadSheet();
    return true;
  }
  if (closestData(event, '[data-dl-manage-back]')) {
    downloadMode = 'device';
    renderDownloadSheet();
    return true;
  }
  if (closestData(event, '[data-dl-rename]')) {
    var name = document.getElementById('dl-device-name').value.trim();
    if (!name) { toast('设备名不能为空', true); return true; }
    api('device-rename', { id: manageDeviceId, name: name }).then(function () {
      toast('已改名');
      openDevicePicker();
    }).catch(function (e) { toast(e.message, true); });
    return true;
  }
  if (closestData(event, '[data-dl-revoke]')) {
    var code = document.getElementById('dl-device-code').value.trim();
    if (!/^\d{6}$/.test(code)) { toast('请输入 6 位动态码', true); return true; }
    askConfirmation('移除这台设备', '移除后它会退出登录，重新登录前收不到下载指令。', '移除')
      .then(function (ok) {
        if (!ok) return;
        api('device-revoke', { id: manageDeviceId, code: code }).then(function () {
          toast('设备已移除');
          openDevicePicker();
        }).catch(function (e) { toast(e.message, true); });
      });
    return true;
  }
  if ((el = closestData(event, '[data-dl-device]'))) {
    submitDownloadTo('device', el.dataset.dlDevice);
    return true;
  }
  if ((el = closestData(event, '[data-dl-remote]'))) {
    submitDownloadTo('remote', el.dataset.dlRemote);
    return true;
  }
  /* 任务行 */
  if ((el = closestData(event, '[data-dl-play]'))) {
    api('open-local-player', { id: el.dataset.dlPlay })
      .catch(function (e) { toast(e.message || '成品还没准备好', true); });
    return true;
  }
  if ((el = closestData(event, '[data-dl-play-nas]'))) {
    api('open-nas-player', { id: el.dataset.dlPlayNas })
      .catch(function (e) { toast(e.message || '成品还没准备好', true); });
    return true;
  }
  if ((el = closestData(event, '[data-dl-play-device]'))) {
    var task = asArray(state.deviceTasks).find(function (t) {
      return String(t.id) === String(el.dataset.dlPlayDevice);
    });
    if (task && task.url) {
      api('open-desktop-player', { url: task.url, title: task.title || '', merged: !!task.merged, episodes: task.episodes || [] })
        .catch(function (e) { toast(e.message, true); });
    } else {
      toast('这台设备没有可用的局域网地址，确认在同一 Wi-Fi', true);
    }
    return true;
  }
  if ((el = closestData(event, '[data-dl-copy]'))) {
    api('copy-text', { text: (el.dataset.dlLog || '').replace(/\\n/g, '\n') })
      .then(function () { toast('日志已复制'); })
      .catch(function (e) { toast(e.message, true); });
    return true;
  }
  if ((el = closestData(event, '[data-dl-reserve-cancel]'))) {
    api('reservation-download-cancel', { id: el.dataset.dlReserveCancel, source: el.dataset.dlReserveSource || 'hongguo' })
      .then(function () { toast('已取消预约下载'); refreshCurrentDownloads(); })
      .catch(function (e) { toast(e.message, true); });
    return true;
  }
  if ((el = closestData(event, '[data-dl-cancel]'))) {
    var kind = el.dataset.dlCancel;
    var id = el.dataset.dlId;
    var nasId = el.dataset.dlNas;
    if (kind === 'nas') {
      api('nas-download-cancel', { id: id }).then(function () {
        removeDownloadRow(kind, id);
        refreshCurrentDownloads();
      }).catch(function (e) { toast(e.message, true); });
    } else {
      api('download-cancel', { id: id }).then(function () {
        if (nasId) api('nas-download-cancel', { id: nasId }).catch(function () { });
        removeDownloadRow(kind, id);
        setTimeout(function () {
          api('download-discard', { id: id }).catch(function () { })
            .then(refreshCurrentDownloads);
        }, 800);
      }).catch(function (e) { toast(e.message, true); });
    }
    return true;
  }
  if ((el = closestData(event, '[data-dl-retry]'))) {
    api('download-retry', { id: el.dataset.dlId }).then(refreshCurrentDownloads)
      .catch(function (e) { toast(e.message, true); });
    return true;
  }
  if ((el = closestData(event, '[data-dl-retry-failed]'))) {
    api('nas-download-retry-failed', { id: el.dataset.dlId }).then(refreshCurrentDownloads)
      .catch(function (e) { toast(e.message, true); });
    return true;
  }
  if ((el = closestData(event, '[data-dl-merge]'))) {
    var mergeKind = el.dataset.dlMerge;
    var mergeId = el.dataset.dlId;
    if (mergeKind === 'nas') {
      askMergeChoice('合并到 NAS', '合并后分集文件如何处理？').then(function (choice) {
        if (!choice) return;
        showMergeInProgress(mergeId);
        api('nas-download-merge', { id: mergeId, keepEpisodes: Boolean(choice.keepEpisodes) })
          .then(refreshCurrentDownloads)
          .catch(function (e) { toast(e.message, true); refreshCurrentDownloads(); });
      });
    } else {
      showMergeInProgress(mergeId);
      api('download-merge', { id: mergeId }).then(refreshCurrentDownloads)
        .catch(function (e) { toast(e.message, true); refreshCurrentDownloads(); });
    }
    return true;
  }
  if ((el = closestData(event, '[data-dl-delete]'))) {
    var delKind = el.dataset.dlDelete;
    var delId = el.dataset.dlId;
    var siblings = (el.dataset.dlSiblings || '').split(',').filter(Boolean);
    askConfirmation('删除下载', '成品与分集文件都会被删掉。', '删除').then(function (ok) {
      if (!ok) return;
      var ids = siblings.length ? siblings : [delId];
      var chain = Promise.resolve();
      ids.forEach(function (one) {
        chain = chain.then(function () {
          return delKind === 'nas'
            ? api('nas-download-cancel', { id: one })
            : api('download-delete', { id: one });
        });
      });
      chain.then(function () {
        removeDownloadRow(delKind, delId);
        refreshCurrentDownloads();
      }).catch(function (e) { toast(e.message, true); });
    });
    return true;
  }
  if ((el = closestData(event, '[data-dl-transfer]'))) {
    openRemotePicker(el.dataset.dlTransfer);
    return true;
  }
  if ((el = closestData(event, '[data-dl-transfer-cancel]'))) {
    api('remote-transfer-cancel', { id: el.dataset.dlTransferCancel })
      .then(refreshCurrentDownloads)
      .catch(function (e) { toast(e.message, true); });
    return true;
  }
  if ((el = closestData(event, '[data-remote-pick]'))) {
    var taskId = el.dataset.remotePickTask;
    closePop('remote-pick');
    api('remote-transfer-start', { taskId: taskId, remoteId: el.dataset.remotePick })
      .then(function () {
        toast('开始传输');
        refreshCurrentDownloads();
      }).catch(function (e) { toast(e.message, true); });
    return true;
  }
  return false;
}
function openRemotePicker(taskId) {
  loadRemoteServers(false).then(function (list) {
    if (!list.length) {
      toast('还没有远程服务器，先去设置里添加', true);
      renderRemotesPop();
      return;
    }
    openPop('remote-pick', popHead('传到服务器', '成品上传到所选服务器')
      + '<div class="dl-targets">' + list.map(function (s) {
        return '<button type="button" class="dl-target" data-remote-pick="' + esc(s.id)
          + '" data-remote-pick-task="' + esc(taskId) + '"><strong>' + esc(s.name)
          + '</strong><small>' + esc(s.typeName || remoteTypeName(s.type)) + ' · '
          + esc(s.address || '') + '</small></button>';
      }).join('') + '</div>');
  });
}

/* ---------- 搜索事件 ---------- */
searchForm.addEventListener('submit', function (event) {
  event.preventDefault();
  var query = searchInput.value.trim();
  hideSearchSuggest();
  searchInput.blur();
  appEl.classList.remove('search-open');
  if (!query) return;
  pushSearchHistory(query);
  goSearch(query);
});
searchInput.addEventListener('input', function () {
  syncSearchClear();
  scheduleSuggest();
});
document.addEventListener('change', function (event) {
  var el = event.target;
  if (el && el.dataset && el.dataset.epGroupSelect != null) {
    state.epGroup = Number(el.value) || 0;
    paintEpisodeSection();
  }
  if (el && el.dataset && el.dataset.dlTargetSelect != null) {
    downloadTargetChoice = el.value || 'phone';
    if (detailDownloadMode && state.route === 'detail') paintEpisodeSection();
  }
  if (el && el.dataset && el.dataset.dlMergeAfter != null) {
    dlMergeAfter = el.checked;
    if (!dlMergeAfter) dlDeleteAfterMerge = false;
    if (downloadMode === 'reserve') renderDownloadSheet();
    else if (detailDownloadMode && state.route === 'detail') paintEpisodeSection();
  }
  if (el && el.dataset && el.dataset.dlDeleteAfter != null) {
    dlDeleteAfterMerge = dlMergeAfter && el.checked;
    if (downloadMode === 'reserve') renderDownloadSheet();
    else if (detailDownloadMode && state.route === 'detail') paintEpisodeSection();
  }
});
searchInput.addEventListener('focus', function () {
  if (searchInput.value.trim()) scheduleSuggest();
  else renderSearchHistory();
});
searchInput.addEventListener('blur', function () {
  setTimeout(hideSearchSuggest, 180);
});
document.addEventListener('keydown', function (event) {
  var tag = document.activeElement && document.activeElement.tagName;
  var typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  if (event.key === 'Escape') {
    if (!searchSuggest.hidden) { hideSearchSuggest(); searchInput.blur(); }
    else if (closeSourcePop() || closeCatMenu()) { }
    else if (appEl.classList.contains('search-open')) {
      appEl.classList.remove('search-open');
      searchInput.blur();
    } else window.hgBack();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && String(event.key).toLowerCase() === 'f') {
    if (['home', 'category', 'search', 'listing'].indexOf(state.route) >= 0) {
      event.preventDefault();
      appEl.classList.add('search-open');
      searchInput.focus();
      searchInput.select();
    }
    return;
  }
  if (event.key === '/' && !typing
    && ['home', 'category', 'search', 'listing'].indexOf(state.route) >= 0) {
    event.preventDefault();
    appEl.classList.add('search-open');
    searchInput.focus();
    searchInput.select();
    return;
  }
  if ((event.key === 'ArrowDown' || event.key === 'ArrowUp')
    && (!searchSuggest.hidden
      || !document.getElementById('source-pop').hidden
      || !document.getElementById('cat-menu').hidden)) {
    var scope = !searchSuggest.hidden ? searchSuggest
      : !document.getElementById('source-pop').hidden
        ? document.getElementById('source-pop')
        : document.getElementById('cat-menu');
    var items = Array.from(scope.querySelectorAll('button:not([disabled])'));
    if (!items.length) return;
    event.preventDefault();
    var idx = items.indexOf(document.activeElement);
    idx = event.key === 'ArrowDown'
      ? Math.min(items.length - 1, idx + 1)
      : Math.max(0, idx < 0 ? 0 : idx - 1);
    items[idx].focus();
  }
});
/* 下载卡长按出操作浮层（···常显点按同样可达） */
var dlLongTimer = 0;
var dlLongFired = false;
document.addEventListener('pointerdown', function (event) {
  var card = event.target.closest ? event.target.closest('.dl-card') : null;
  if (!card || event.target.closest('.dl-ops-btn')) return;
  dlLongFired = false;
  clearTimeout(dlLongTimer);
  dlLongTimer = setTimeout(function () {
    dlLongFired = true;
    openDownloadOps(card.dataset.dlCard);
  }, 550);
});
document.addEventListener('pointerup', function () { clearTimeout(dlLongTimer); });
document.addEventListener('pointercancel', function () { clearTimeout(dlLongTimer); });
document.addEventListener('click', function (event) {
  if (dlLongFired && event.target.closest && event.target.closest('.dl-card')) {
    event.preventDefault();
    event.stopPropagation();
    dlLongFired = false;
  }
}, true);

/* ---------- 登录 / 注册 ---------- */
function authError(message) {
  var el = document.getElementById('auth-error');
  el.textContent = message || '';
  el.hidden = !message;
}
document.getElementById('act-login').addEventListener('click', function () { showAuth('login'); });
document.getElementById('act-register-top').addEventListener('click', function () { showAuth('register'); });
document.getElementById('auth-to-register').addEventListener('click', function () { showAuth('register'); });
document.getElementById('tv-login-start').addEventListener('click', startLoginHostAndRender);
document.getElementById('tv-login-refresh').addEventListener('click', function () {
  try {
    if (window.AndroidHost && AndroidHost.refreshLoginCode) AndroidHost.refreshLoginCode();
  } catch (e) { }
  setTimeout(startLoginHostAndRender, 350);
});
document.getElementById('auth-form').addEventListener('submit', function (event) {
  event.preventDefault();
  if (authPending) return;
  var server = document.getElementById('auth-server').value.trim().replace(/\/+$/, '');
  var username = document.getElementById('auth-username').value.trim();
  var password = document.getElementById('auth-password').value;
  var code = document.getElementById('auth-code').value.trim();
  if (!server || !username || !password) { authError('请填写完整'); return; }
  authPending = true;
  setAuthPending(true, authMode);
  authError('');
  var work;
  if (authMode === 'register') {
    if (!/^\d{6}$/.test(code)) {
      authPending = false;
      setAuthPending(false, authMode);
      authError('注册需要 6 位动态码');
      return;
    }
    work = api('verify-otp-public', { code: code, server: server }).then(function () {
      return api('register', { username: username, password: password, server: server, code: code });
    });
  } else {
    work = api('login', { username: username, password: password, server: server });
  }
  work.then(function () {
    return api('account');
  }).then(function (profile) {
    authPending = false;
    setAuthPending(false, authMode);
    setAccount(profile);
    if (profile && profile.loggedIn) {
      hideAuth();
      toast('已登录');
      loadReservations();
      checkReservations();
      startHomeOnce();
      if (state.route === 'home') refreshHomeHistory();
      if (state.route === 'library') goLibrary(state.libraryTab);
    } else authError('登录状态异常，请重试');
  }).catch(function (error) {
    authPending = false;
    setAuthPending(false, authMode);
    authError(error.message || '登录失败');
  });
});

/* ---------- 私密动态码 / 年龄确认 ---------- */
document.getElementById('unlock-form').addEventListener('submit', function (event) {
  event.preventDefault();
  submitUnlock();
});
document.getElementById('age-confirm').addEventListener('click', confirmAge);
document.getElementById('age-exit').addEventListener('click', function () {
  hideAgeGate();
  leavePrivate();
});

/* ---------- 版本更新浮层 ---------- */
document.getElementById('update-download').addEventListener('click', function () {
  updateDownloading = true;
  document.getElementById('update-download').disabled = true;
  document.getElementById('update-download').textContent = '下载中…';
  document.getElementById('update-later').textContent = '后台下载';
  api('download-update').then(function () {
    updateDownloading = false;
    document.getElementById('update-overlay').hidden = true;
    rememberDismissedUpdate('');
    updateBackEnabled();
  }).catch(function (error) {
    updateDownloading = false;
    document.getElementById('update-download').disabled = false;
    document.getElementById('update-download').textContent = '立即下载';
    toast(error.message || '下载失败', true);
  });
});
document.getElementById('update-later').addEventListener('click', function () {
  document.getElementById('update-overlay').hidden = true;
  if (updateDownloading) toast('已转入后台下载，完成后会自动弹出安装', true);
  else if (updatePendingVersion) rememberDismissedUpdate(updatePendingVersion);
  updateBackEnabled();
});

/* ---------- 输入框与原生菜单 ---------- */
document.addEventListener('focusin', function (event) {
  var tag = event.target && event.target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') {
    api('input-edit', { active: true }).catch(function () { });
  }
});
document.addEventListener('focusout', function (event) {
  var tag = event.target && event.target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') {
    api('input-edit', { active: false }).catch(function () { });
  }
});
document.addEventListener('pointerdown', function (event) {
  var active = document.activeElement;
  if (!active || (active.tagName !== 'INPUT' && active.tagName !== 'TEXTAREA')) return;
  if (event.target === active) return;
  if (event.target.closest && event.target.closest(
    'input,textarea,button,label,#search-suggest,.pop-panel,#auth-overlay')) return;
  active.blur();
}, true);

/* ---------- 返回栈 ----------
 * 全面屏侧滑（预测返回 commit）与返回键都走这里，逐层退、永不直达桌面：
 * 联想/下拉 → 演员合集→演员浮层 → 合集浮层栈 → 下载浮层（设备管理→设备列表）
 * → 确认/合并/动态码/年龄/更新 → 动态浮层（设置先收行内展开）→ 登录表单→扫码页
 * → 刷剧 → 详情（下载选集→详情栈→来源页）→ 活动/题材/全部类型/搜索/分类/我的
 * 回各自来源层 → 首页形态筛选回「全部」→ 首页根层才 return false 交原生退出。
 * 接口约定（原生线）：hgBack/hgPredictiveBackCommit 必须 return true 表示已处理，
 * 原生 handleBack 只认结果 === true，否则 moveTaskToBack 回桌面（bug5 根因：
 * 旧 hgPredictiveBackCommit 没 return，侧滑每次都被当未处理）。
 * setBackEnabled 由 updateBackEnabled 与本栈同步：非根层/有浮层时恒 true。 */
window.hgBack = function () {
  if (document.getElementById('reserve-notice')) { closeReserveNotice(); return true; }
  if (!searchSuggest.hidden) { hideSearchSuggest(); return true; }
  if (closeSourcePop()) return true;
  if (closeCatMenu()) return true;
  if (appEl.classList.contains('search-open')) {
    appEl.classList.remove('search-open');
    searchInput.blur();
    updateBackEnabled();
    return true;
  }
  var cast = document.getElementById('cast-overlay');
  if (cast && !cast.hidden) {
    if (castOverlayState.backToWorks) { castOverlayState.backToWorks(); return true; }
    closeCastOverlay();
    return true;
  }
  var group = document.getElementById('group-overlay');
  if (group && !group.hidden) {
    if (!groupPanelBack()) closeGroupPanel();
    return true;
  }
  if (!document.getElementById('download-overlay').hidden) {
    if (downloadMode === 'device-manage') {
      downloadMode = 'device';
      renderDownloadSheet();
      return true;
    }
    hideDownloadSheet();
    return true;
  }
  if (!document.getElementById('confirm-overlay').hidden) { closeConfirmation(false); return true; }
  if (!document.getElementById('merge-overlay').hidden) {
    document.getElementById('merge-cancel').click();
    return true;
  }
  if (!document.getElementById('unlock-overlay').hidden) { closeUnlock(); return true; }
  if (!document.getElementById('age-gate').hidden) {
    hideAgeGate();
    leavePrivate();
    return true;
  }
  if (!document.getElementById('update-overlay').hidden) {
    document.getElementById('update-later').click();
    return true;
  }
  if (popStack.length) {
    if (popStack[popStack.length - 1] === 'settings' && collapseSettingsInline()) return true;
    closeTopPop();
    return true;
  }
  if (!document.getElementById('auth-overlay').hidden) {
    if (authMode !== 'scan') { showAuth('scan'); return true; }
    if (state.account.loggedIn) hideAuth();
    return true; /* 未登录扫码页是根层：吞返回，不退桌面 */
  }
  if (state.binge && state.route === 'home') { exitBingeMode(); return true; }
  if (state.route === 'detail') {
    if (detailDownloadMode) { exitDetailDownloadMode(); return true; }
    if (state.detailStack.length) { restoreDetailFromStack(); return true; }
    returnFromDetail();
    return true;
  }
  if (state.route === 'campaign') {
    var campaignReturn = state.campaignReturn;
    state.campaignReturn = null;
    restoreScreen(campaignReturn);
    return true;
  }
  if (state.route === 'listing') {
    var listingReturn = state.listingReturn;
    state.listingReturn = null;
    if (listingReturn) { restoreScreen(listingReturn); return true; }
    if (restoreHomeFromBack()) return true;
    goHome();
    return true;
  }
  if (state.route === 'tags') {
    var tagsReturn = state.tagsReturn;
    state.tagsReturn = null;
    restoreScreen(tagsReturn);
    return true;
  }
  if (state.route === 'search') {
    if (state.filter !== 'all') {
      state.filter = 'all';
      renderSearch();
      return true;
    }
    searchInput.value = '';
    syncSearchClear();
    var searchReturn = state.searchReturn;
    state.searchReturn = null;
    if (searchReturn) { restoreScreen(searchReturn); return true; }
    if (restoreHomeFromBack()) return true;
    goHome();
    return true;
  }
  if (state.route === 'category') {
    var categoryReturn = state.categoryReturn;
    state.categoryReturn = null;
    if (categoryReturn) { restoreScreen(categoryReturn); return true; }
    state.wallCatId = '';
    state.wallCatLabel = '';
    if (restoreHomeFromBack()) return true;
    goHome();
    return true;
  }
  if (state.route === 'library') {
    var libraryReturn = state.libraryReturn;
    state.libraryReturn = null;
    if (libraryReturn) { restoreScreen(libraryReturn); return true; }
    if (restoreHomeFromBack()) return true;
    goHome();
    return true;
  }
  if (state.route === 'home' && (state.homeShape || 'all') !== 'all') {
    state.homeShape = 'all';
    if (wallFeed) wallFeed.epoch += 1;
    renderHome();
    scrollEl.scrollTop = 0;
    return true;
  }
  return false;
};
/* 预测返回：Pad 不做跟手预览，commit 走同一返回栈且必须回传结果 */
window.hgPredictiveBackStart = function () {
  return !(anyPopOpen() || state.detailStack.length);
};
window.hgPredictiveBackProgress = function () { };
window.hgPredictiveBackCancel = function () { };
window.hgPredictiveBackCommit = function () { return window.hgBack(); };

window.hgResume = function () {
  window.hgRefreshPendingResources();
  loadWallpaper();
  retryFailedImages(true);
  ensureForwardTicker();
  forwardTick();
  if (state.route === 'library') goLibrary(state.libraryTab);
  else if (state.route === 'home') refreshHomeHistory();
  else if (state.route === 'detail' && state.detail) {
    var token = routeToken;
    refreshDetailProgress(state.detail.id, token);
    api('bookmark-state', { id: state.detail.id }).then(function (saved) {
      if (token === routeToken && Boolean(saved) !== state.bookmarked) {
        state.bookmarked = Boolean(saved);
        renderDetail();
      }
    }).catch(function () { });
  }
  if (state.account.loggedIn) checkReservations();
  syncBinge();
};

/* ---------- 启动 ---------- */
function startHome() {
  loadWallpaper();
  var restore = state.binge ? Promise.resolve(false) : restoreBingeFromStore();
  return restore.then(function () {
    if (privateMode()) {
      try {
        var pending = JSON.parse(localStorage.getItem('veyra.pending-private-site') || 'null');
        localStorage.removeItem('veyra.pending-private-site');
        if (pending && pending.id
          && String(pending.id) !== String(state.privateSite && state.privateSite.id)) {
          switchPrivateSite(pending.id, pending.name || '');
          return;
        }
      } catch (e) { }
    }
    return goHome();
  }).then(function () {
    setTimeout(function () { checkUpdate(false); }, 3000);
  });
}
var sessionReady = Promise.resolve({ loggedIn: false });
var homeStarted = false;
function startHomeOnce() { if (!homeStarted) { homeStarted = true; startHome(); } }
function boot() {
  bindBingeGestures();
  /* 脚本已全部加载，补刷一次刷剧按钮状态（contentReady 回调时
     pad-binge.js 可能还没执行，见 pad-core.js applyNavLabels 注释） */
  updateBingeChrome();
  /* 启动强校验：满七天打开先真打后端验证登录态，连不上/失效原生已清登录态，
     踢回登录页并提示；通过前不 startHome，不闪首页再踢。
     老包无 verify-session action（未知请求）时回退旧 account，不崩。 */
  sessionReady = api('verify-session').catch(function (error) {
    if (String((error && error.message) || '').indexOf('未知请求') >= 0) return api('account');
    return { loggedIn: false, kicked: true, reason: '无法连接后端，已退出登录' };
  });
  sessionReady.then(function (profile) {
    setAccount(profile);
    if (!profile || !profile.loggedIn) {
      showAuth('scan');
      if (profile && profile.kicked) toast(profile.reason || '无法连接后端，已退出登录', true);
    } else { loadReservations(); checkReservations(); }
  }).catch(function () { showAuth('scan'); });
  api('server-base').then(function (base) {
    var input = document.getElementById('auth-server');
    if (input && base && !input.value) input.value = String(base).replace(/\/+$/, '');
  }).catch(function () { });
  api('window-insets').then(function (info) {
    if (info && info.statusBar != null) window.hgWindowInsets(info.statusBar);
  }).catch(function () { });
  api('screen-corners').then(function (info) {
    if (!info) return;
    ['topLeft', 'topRight', 'bottomRight', 'bottomLeft'].forEach(function (key) {
      if (info[key] != null) {
        appEl.style.setProperty('--corner-' + key.replace(/[A-Z]/g, function (c) {
          return '-' + c.toLowerCase();
        }), Number(info[key]) + 'px');
      }
    });
  }).catch(function () { });
  api('app-version').then(function (info) {
    if (info && info.version) {
      appVersion = info.version;
      var el = document.getElementById('auth-ver');
      if (el) el.textContent = 'veyra v' + info.version;
    }
  }).catch(function () { });
  api('cached-update').then(function (result) {
    if (result) setAvailableUpdate(result);
  }).catch(function () { });
  api('crash-log').then(function (result) {
    var log = String((result && result.log) || '').trim();
    if (log) {
      api('copy-text', { text: log }).catch(function () { });
      toast('检测到上次运行发生崩溃，日志已复制到剪贴板', true);
    }
  }).catch(function () { });
  api('hot-update-status').then(window.hgHotUpdateStatus).catch(function () { });
  api('download-list').then(function (list) {
    var tasks = asArray(list);
    updateDownloadBadge(tasks.filter(downloadTaskActive).length, tasks.length);
  }).catch(function () { });
  Promise.all([contentReady, sessionReady]).then(function (pair) {
    if (pair[1] && pair[1].loggedIn) startHomeOnce(); // 强校验没过/未登录：停登录页
  }).catch(function (error) { renderError(error, 'home'); });
  if (window.hgBootReady) window.hgBootReady();
}
boot();
