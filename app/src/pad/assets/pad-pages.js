/* Veyra Pad 页面：桌面式单墙（首页无限滚动 / 分类 / 题材 / 搜索原地换墙 /
 * 我的）+ 详情（左海报右信息、暗模糊底）。墙卡纯封面+两行标题、无信息行，
 * 集数/热度进左下角标（桌面 SeriesTile 形态）；我的/相关/演员卡保留副标题。
 */
'use strict';

function itemCard(item, opts) {
  opts = opts || {};
  var id = esc(item.id);
  var title = esc(item.title || '影片');
  var rank = Number(item.rank) || 0;
  var badge = rank ? '#' + rank
    : String(item.badge || item.episodeLabel || item.score || '');
  if (badge.length > 10) badge = String(item.score || '');
  var badgeClass = 'poster-badge' + (rank && rank <= 3 ? ' is-top' : '');
  var sub = opts.subText != null ? opts.subText
    : opts.sub ? (item.heat || item.episodeLabel
      || asArray(item.tags).slice(0, 2).join(' · ') || '') : '';
  return '<button class="film-card" type="button" data-open-id="' + id + '" aria-label="查看' + title + '">'
    + '<span class="poster loading"><span class="poster-letter">' + title.slice(0, 1) + '</span>'
    + '<img data-cover="' + esc(coverFor(item)) + '" alt="">'
    + (badge ? '<span class="' + badgeClass + '">' + esc(badge) + '</span>' : '')
    + '</span><span class="film-title">' + title + '</span>'
    + (sub ? '<span class="film-info">' + esc(sub) + '</span>' : '') + '</button>';
}

/* 活动（热更新主题 campaigns）：墙上不再放活动瓷砖（桌面单墙形态），
 * 入口收进分类下拉「活动」组，活动页本身保留，功能不丢。 */
function activeCampaigns() {
  var now = Date.now();
  return asArray(window.HotRuntime && window.HotRuntime.theme && window.HotRuntime.theme.campaigns)
    .filter(function (item) {
      return item && item.id
        && (!item.startsAt || now >= Date.parse(item.startsAt))
        && (!item.endsAt || now < Date.parse(item.endsAt))
        && /^theme\/[a-zA-Z0-9_./-]+$/.test(item.artwork || '')
        && item.artwork.split('/').indexOf('..') < 0;
    });
}
function campaignArtwork(item) {
  return new URL(item.artwork, 'https://appassets.androidplatform.net/assets/').href;
}
function homeSignature(data) {
  return JSON.stringify([asArray(data.featured), asArray(data.homepageRecommend), asArray(data.homepageNewest),
    asArray(data.recommend && data.recommend.items), asArray(data.newest && data.newest.items)]
    .map(function (list) {
      return list.map(function (item) { return [item.id, item.title, item.episodeLabel, item.score]; });
    }));
}
function listSignature(data) {
  return JSON.stringify(asArray(data.items).map(function (item) {
    return [item.id, item.title, item.episodeLabel, item.score];
  }));
}
function refreshHomeHistory() {
  /* 继续观看已按桌面形态落到顶栏历史图标 → 我的/观看历史，首页不再横滑。
   * 这里只刷新片单缓存，供我的页与续播判断用。 */
  var token = routeToken, source = contentSource;
  var userId = state.account.userId;
  return api('library').then(function (library) {
    if (token !== routeToken || source !== contentSource || userId !== state.account.userId) return;
    state.library = library;
  }).catch(function () { });
}

/* ---------- 分类下拉（顶栏刷剧旁固定胶囊，桌面两维） ----------
 * 公开：分类（全部/短剧/漫剧）+ 题材（tags 接口下发）+ 榜单 + 剧场 + 漫剧
 *       + 活动（有才出）+ 全部类型›。选形态清题材、选题材覆盖形态（桌面语义）。
 * 私密：全部 + 当前源分类表（tags 下发，静态先画、接口补齐）+ 全部类型›。 */
var genreList = null;
function ensureGenres() {
  if (privateMode() || genreList) return;
  api('tags').then(function (data) {
    var tags = asArray(data && data.items);
    if (!tags.length) return;
    state.tags = data;
    /* 公开题材只收红果 short:/comic: 两组；私密源分类（ai-* 等）绝不混入公开菜单 */
    genreList = tags.filter(function (t) {
      return t && t.slug && (t.group === 'short' || t.group === 'comic'
        || /^(short|comic):/.test(String(t.slug)));
    })
      .map(function (t) {
        return {
          slug: String(t.slug),
          name: String(t.name || t.slug),
          group: String(t.group || '')
        };
      });
    var menu = document.getElementById('cat-menu');
    if (menu && !menu.hidden) menu.innerHTML = catMenuHtml();
  }).catch(function () { });
}
function wallCurrentKey() {
  if (state.route === 'category') return 'cat:' + (state.wallCatId || categoryId());
  if (state.route === 'listing' && state.listing && state.listing.kind === 'tag-list') {
    return 'genre:' + state.listing.slug;
  }
  if (state.genreSlug) return 'genre:' + state.genreSlug;
  return 'shape:' + (state.homeShape || 'all');
}
function catCurrentLabel() {
  if (state.route === 'category') {
    return state.wallCatLabel || CATEGORY_NAMES[categoryId()] || categoryId() || '全部';
  }
  if (state.route === 'listing' && state.listing && state.listing.label) {
    return state.listing.label;
  }
  if (state.genreSlug) return state.genreLabel || state.genreSlug;
  if (state.homeShape === 'short') return '短剧';
  if (state.homeShape === 'comic') return '漫剧';
  return '全部';
}
function catMenuHtml() {
  var current = wallCurrentKey();
  function item(key, attrs, name) {
    var on = key === current;
    return '<button type="button" class="cat-item' + (on ? ' selected' : '') + '" ' + attrs + '>'
      + '<span>' + esc(name) + '</span>' + (on ? '<span class="cat-check">✓</span>' : '') + '</button>';
  }
  function group(title, items) {
    return items ? '<div class="cat-group"><h3>' + esc(title) + '</h3>' + items + '</div>' : '';
  }
  function catItem(id, name) {
    return item('cat:' + id,
      'data-cat-id="' + esc(id) + '" data-cat-label="' + esc(name) + '"', name);
  }
  var html = '';
  if (privateMode()) {
    var cats = asArray(state.privateCats);
    html += group('分类',
      item('shape:all', 'data-cat-home="1"', '全部')
      + cats.map(function (c) { return catItem(c.slug, c.name); }).join(''));
  } else {
    html += group('分类',
      item('shape:all', 'data-cat-home="1"', '全部')
      + item('shape:short', 'data-cat-shape="short"', '短剧')
      + item('shape:comic', 'data-cat-shape="comic"', '漫剧'));
    var genres = genreList && genreList.length ? genreList
      : publicPopularTags.map(function (pair) {
        return { slug: pair[0], name: pair[1], group: pair[0].split(':')[0] };
      });
    var shortGenres = genres.filter(function (g) { return g.group !== 'comic'; });
    var comicGenres = genres.filter(function (g) { return g.group === 'comic'; });
    function genreItems(list, prefix) {
      return list.map(function (g) {
        return item('genre:' + g.slug,
          'data-genre-slug="' + esc(g.slug) + '" data-genre-name="' + esc(g.name) + '"',
          prefix && genreList ? prefix + ' · ' + g.name : g.name);
      }).join('');
    }
    html += group('题材', genreItems(shortGenres, '短剧') + genreItems(comicGenres, '漫剧'));
    html += group('榜单',
      catItem('hot-drama', '热播榜') + catItem('hot-real-drama', '真人榜')
      + catItem('hot-comic-drama', '漫剧榜') + catItem('hot-ai-drama', 'AI榜'));
    /* 成人短剧/成人漫剧/AI换脸/AI魔改是私密源分类，公开菜单不出现（bug2） */
    var campaigns = activeCampaigns();
    if (campaigns.length) {
      html += group('活动', campaigns.map(function (c) {
        return item('campaign:' + c.id,
          'data-open-campaign="' + esc(c.id) + '"', c.title || '活动');
      }).join(''));
    }
  }
  html += '<button type="button" class="cat-item cat-all" data-all-tags="1"><span>全部类型</span><span>›</span></button>';
  return html;
}
/* 分类胶囊是 app.html 顶栏里的静态 DOM（刷剧左侧固定常驻，不进滚动内容）；
 * 顶栏只属于首页（Gy 2026-12-14：分类移顶栏常驻 ok，但顶栏不能全局固定，
 * 我的/详情等深页一律不显示），故分类胶囊也只在 home 同步显示。
 * 菜单内容打开时现生成。 */
function syncCatBar() {
  var bar = document.getElementById('cat-bar');
  if (!bar) return;
  var show = state.route === 'home';
  bar.hidden = !show;
  if (!show) { closeCatMenu(); return; }
  var label = document.getElementById('cat-trigger-label');
  if (label) label.textContent = catCurrentLabel();
}
function closeCatMenu() {
  var menu = document.getElementById('cat-menu');
  if (!menu || menu.hidden) return false;
  menu.hidden = true;
  var trigger = document.getElementById('cat-trigger');
  if (trigger) trigger.setAttribute('aria-expanded', 'false');
  updateBackEnabled();
  return true;
}

/* ---------- 首页单墙：真无限滚动 ----------
 * 公开全部 = 推荐（短剧）与漫剧两池交错合并，触底哨兵提前 600px 续页，
 * 单飞 + 代次防竞态、按 id 去重、整页无新内容即停（桌面 HomePage 同逻辑）。
 * 短剧只续推荐池、漫剧只续漫剧池；私密全部 = 当前源前两个分类交错续页。 */
var wallFeed = null;
var wallObserver = null;
function interleave(a, b) {
  var out = [];
  var n = Math.max(a.length, b.length);
  for (var i = 0; i < n; i++) {
    if (i < a.length) out.push(a[i]);
    if (i < b.length) out.push(b[i]);
  }
  return out;
}
function dedupeItems(list) {
  var seen = new Set();
  return asArray(list).filter(function (item) {
    if (!item || !item.id || seen.has(String(item.id))) return false;
    seen.add(String(item.id));
    return true;
  });
}
function seedWallFeed() {
  var data = state.home || {};
  var feed = {
    homeRef: state.home, private: privateMode(), siteId: privateMode() ? currentSiteId() : '',
    featured: [], pools: { a: [], b: [] },
    slugs: { a: '', b: '' },
    next: { a: 2, b: 2 }, done: { a: false, b: false },
    loading: false, error: false, epoch: 0, rendered: 0, emptyRuns: 0
  };
  if (privateMode()) {
    var groups = privateHomeGroups(data);
    feed.pools.a = asArray(groups[0] && groups[0].items).slice();
    feed.pools.b = asArray(groups[1] && groups[1].items).slice();
    feed.slugs.a = (groups[0] && groups[0].slug) || '';
    feed.slugs.b = (groups[1] && groups[1].slug) || '';
    feed.done.a = !feed.slugs.a;
    feed.done.b = !feed.slugs.b;
  } else {
    feed.featured = asArray(data.featured).slice();
    feed.pools.a = (asArray(data.homepageRecommend).length
      ? asArray(data.homepageRecommend) : asArray(data.recommend && data.recommend.items)).slice();
    feed.pools.b = (asArray(data.homepageNewest).length
      ? asArray(data.homepageNewest) : asArray(data.newest && data.newest.items)).slice();
    feed.next.a = Number(data.recommend && data.recommend.nextPage) || 2;
    feed.next.b = Number(data.newest && data.newest.nextPage) || 2;
  }
  wallFeed = feed;
  return feed;
}
function ensureWallFeed() {
  if (!wallFeed || wallFeed.private !== privateMode()
    || (privateMode() && wallFeed.siteId !== currentSiteId())) return seedWallFeed();
  if (wallFeed.homeRef !== state.home && wallFeed.rendered <= wallFeed.featured.length
    + wallFeed.pools.a.length + wallFeed.pools.b.length
    && wallFeed.next.a <= 2 && wallFeed.next.b <= 2) {
    return seedWallFeed();
  }
  wallFeed.homeRef = state.home;
  return wallFeed;
}
function feedItems() {
  var feed = ensureWallFeed();
  var shape = privateMode() ? 'all' : (state.homeShape || 'all');
  var list = shape === 'short' ? feed.featured.concat(feed.pools.a)
    : shape === 'comic' ? feed.pools.b.slice()
    : feed.featured.concat(interleave(feed.pools.a, feed.pools.b));
  return dedupeItems(list);
}
function feedHasMore() {
  var feed = ensureWallFeed();
  var shape = privateMode() ? 'all' : (state.homeShape || 'all');
  if (shape === 'short') return !feed.done.a;
  if (shape === 'comic') return !feed.done.b;
  return !feed.done.a || !feed.done.b;
}
function wallFooterHtml() {
  var feed = ensureWallFeed();
  if (feed.error) return '<button type="button" data-retry-wall="1">加载失败，点击重试</button>';
  if (feed.loading) {
    var cells = '';
    for (var i = 0; i < 6; i++) cells += '<div class="skeleton-cell"><div class="sk-poster"></div><div class="sk-line"></div></div>';
    return '<div class="wall wall-skeleton" role="status" aria-label="正在加载更多">' + cells + '</div>';
  }
  if (feedHasMore()) {
    return '<span class="wall-sentinel" aria-hidden="true"></span>'
      + '<button type="button" data-load-more-wall="1">加载更多</button>';
  }
  return '<span>没有更多了</span>';
}
function updateWallFooter() {
  var footer = contentEl.querySelector('.wall-footer');
  if (!footer) return;
  footer.innerHTML = wallFooterHtml();
  observeWallEnd();
}
function observeWallEnd() {
  if (wallObserver) wallObserver.disconnect();
  if (state.route !== 'home' || !wallFeed || wallFeed.loading || wallFeed.error
    || !feedHasMore()) return;
  var sentinel = contentEl.querySelector('.wall-sentinel');
  if (!sentinel) return;
  wallObserver = new IntersectionObserver(function (entries) {
    if (entries.some(function (e) { return e.isIntersecting; })) loadMoreWall();
  }, { root: scrollEl, rootMargin: '0px 0px 600px 0px' });
  wallObserver.observe(sentinel);
}
function loadMoreWall() {
  var feed = ensureWallFeed();
  if (state.route !== 'home' || feed.loading || feed.error || !feedHasMore()) return;
  var shape = privateMode() ? 'all' : (state.homeShape || 'all');
  var wantA = shape !== 'comic' && !feed.done.a;
  var wantB = shape !== 'short' && !feed.done.b;
  var epoch = feed.epoch;
  var token = routeToken;
  feed.loading = true;
  updateWallFooter();
  function fetchPool(key) {
    var page = feed.next[key];
    var request = feed.private
      ? api('category', { id: feed.slugs[key], page: page })
      : api(key === 'a' ? 'recommend' : 'newest', { page: page });
    return request.then(function (data) {
      return { key: key, page: page, items: asArray(data && data.items), nextPage: data && data.nextPage };
    }).catch(function () { return { key: key, page: page, items: null }; });
  }
  var jobs = [];
  if (wantA) jobs.push(fetchPool('a'));
  if (wantB) jobs.push(fetchPool('b'));
  Promise.all(jobs).then(function (results) {
    if (epoch !== feed.epoch || token !== routeToken || state.route !== 'home') return;
    var failed = results.some(function (r) { return r.items === null; });
    var added = 0;
    results.forEach(function (r) {
      if (!r.items) return;
      var known = new Set(feed.pools[r.key].map(function (it) { return String(it.id); }));
      var fresh = r.items.filter(function (it) {
        return it && it.id && !known.has(String(it.id));
      });
      feed.pools[r.key].push.apply(feed.pools[r.key], fresh);
      added += fresh.length;
      if (!r.items.length || !fresh.length) feed.done[r.key] = true;
      else feed.next[r.key] = Number(r.nextPage) > r.page ? Number(r.nextPage) : r.page + 1;
    });
    if (failed && !added) feed.error = true;
    var items = feedItems();
    var tail = items.slice(feed.rendered);
    feed.rendered = items.length;
    var grid = contentEl.querySelector('.home-wall');
    if (grid && tail.length) {
      grid.insertAdjacentHTML('beforeend', tail.map(function (it) { return itemCard(it); }).join(''));
      hydrateImages(grid, 8);
    }
    feed.emptyRuns = tail.length ? 0 : feed.emptyRuns + 1;
  }).then(function () {
    feed.loading = false;
    if (state.route === 'home' && wallFeed === feed) updateWallFooter();
    if (!feed.error && feedHasMore() && feed.emptyRuns <= 3
      && state.route === 'home') {
      var sentinel = contentEl.querySelector('.wall-sentinel');
      if (sentinel) {
        var box = sentinel.getBoundingClientRect();
        if (box.top < window.innerHeight + 600) {
          setTimeout(function () { if (state.route === 'home') loadMoreWall(); }, 40);
        }
      }
    }
  });
}
function renderHome() {
  var data = state.home;
  if (!data) { renderSkeleton(); return; }
  ensureGenres();
  var feed = ensureWallFeed();
  var items = feedItems();
  feed.rendered = items.length;
  contentEl.innerHTML = '<div class="home-page">'
    + (items.length ? '<div class="wall home-wall">' + items.map(function (it) {
        return itemCard(it);
      }).join('') + '</div>'
      : '<div class="empty-state dashed"><h2>没有内容</h2><p>换个分类试试</p></div>')
    + '<div class="list-footer wall-footer">' + wallFooterHtml() + '</div></div>';
  hydrateImages();
  observeWallEnd();
  syncCatBar();
  updateBingeChrome();
  updateBackEnabled();
}
function renderTags() {
  var tags = asArray(state.tags && state.tags.items);
  var sections = privateMode() ? tagGroups : [['short', '短剧类型'], ['comic', '漫剧类型']];
  var groups = sections.map(function (pair) {
    var members = tags.filter(function (tag) { return tag.group === pair[0]; });
    if (!members.length) return '';
    return '<section class="tags-group"><h2>' + pair[1] + '</h2><div class="tags-grid">'
      + members.map(function (tag) {
        var name = String(tag.name || tag.slug);
        return '<button type="button" class="tag-tile' + (name.length > 8 ? ' wide' : '') + '" data-tag-slug="'
          + esc(tag.slug) + '" data-tag-name="' + esc(name) + '">' + esc(name) + '</button>';
      }).join('') + '</div></section>';
  }).join('');
  contentEl.innerHTML = '<div class="tags-page"><div class="page-head">'
    + '<h1>全部类型</h1><span class="page-count">' + tags.length + ' 个' + (privateMode() ? '标签' : '大类') + '</span></div>'
    + (groups || '<div class="empty-state">暂无类型</div>') + '</div>';
}

/* ---------- 剧场 / 漫剧（纯墙 + 子分类分段） ---------- */
var categoryObserver = null;
function categoryId() {
  if (state.wallCatId) return state.wallCatId;
  var list = categoryIds[state.tab] || [];
  var index = Math.min(Math.max(0, Number(state.sub[state.tab]) || 0), Math.max(0, list.length - 1));
  state.sub[state.tab] = index;
  return list[index];
}
function renderCategory(keepScroll) {
  if (categoryObserver) categoryObserver.disconnect();
  var items = asArray(state.category && state.category.items);
  contentEl.innerHTML = '<div class="category-page">'
    + (items.length ? '<div class="wall category-grid">' + items.map(itemCard).join('') + '</div>'
      : '<div class="empty-state"><h2>没有内容</h2><p>这个分类下暂无作品，换个分类试试</p></div>')
    + '<div class="list-footer category-footer">' + categoryFooter() + '</div></div>';
  if (!keepScroll) scrollEl.scrollTop = 0;
  hydrateImages();
  observeCategoryEnd();
  syncCatBar();
  updateBingeChrome();
}
function categoryFooter() {
  var c = state.category;
  if (c && c.error) return '<button type="button" data-retry-category="1">加载失败，点击重试</button>';
  if (c && c.loading) {
    var cells = '';
    for (var i = 0; i < 6; i++) cells += '<div class="skeleton-cell"><div class="sk-poster"></div><div class="sk-line"></div></div>';
    return '<div class="wall wall-skeleton" role="status" aria-label="正在加载更多">' + cells + '</div>';
  }
  if (c && c.refreshing) return '<span role="status">正在更新列表…</span>';
  if (c && c.nextPage) return '<span class="category-sentinel" aria-hidden="true"></span>'
    + '<button type="button" data-load-more-category="1">加载更多</button>';
  return '<span>没有更多了</span>';
}
function observeCategoryEnd() {
  if (categoryObserver) categoryObserver.disconnect();
  var c = state.category;
  if (state.route !== 'category' || !c || !c.nextPage || c.loading || c.refreshing || c.error) return;
  var sentinel = contentEl.querySelector('.category-sentinel');
  if (!sentinel) return;
  categoryObserver = new IntersectionObserver(function (entries) {
    if (entries.some(function (e) { return e.isIntersecting; })) loadMoreCategory();
  }, { root: scrollEl, rootMargin: '0px 0px 600px 0px' });
  categoryObserver.observe(sentinel);
}
function updateCategoryFooter() {
  var footer = contentEl.querySelector('.category-footer');
  if (!footer) return;
  footer.innerHTML = categoryFooter();
  observeCategoryEnd();
}
function loadMoreCategory() {
  var category = state.category;
  if (state.route !== 'category' || !category || !category.nextPage
    || category.loading || category.refreshing || category.error) return;
  var token = routeToken;
  var next = category.nextPage;
  var id = categoryId();
  category.loading = true;
  updateCategoryFooter();
  var added = [];
  api('category', { id: id, page: next }).then(function (page) {
    if (token !== routeToken || state.category !== category || state.route !== 'category' || categoryId() !== id) return;
    var existing = new Set(asArray(category.items).map(function (item) { return String(item.id); }));
    added = asArray(page.items).filter(function (item) {
      var itemId = String(item.id);
      if (existing.has(itemId)) return false;
      existing.add(itemId);
      return true;
    });
    category.items.push.apply(category.items, added);
    category.nextPage = page.items && page.items.length && page.nextPage > next ? page.nextPage : null;
    var grid = contentEl.querySelector('.category-grid');
    if (grid && added.length) {
      grid.insertAdjacentHTML('beforeend', added.map(itemCard).join(''));
      hydrateImages(grid, 8);
    }
  }).catch(function () {
    if (token === routeToken && state.category === category && state.route === 'category') category.error = true;
  }).then(function () {
    category.loading = false;
    if (state.category === category && state.route === 'category') updateCategoryFooter();
    category.emptyRuns = added.length ? 0 : (category.emptyRuns || 0) + 1;
    if (!added.length && category.nextPage && category.emptyRuns <= 6) {
      setTimeout(function () {
        if (state.category === category && state.route === 'category') loadMoreCategory();
      }, 40);
    }
  });
}

/* ---------- 列表页（更多推荐 / 标签结果） ---------- */
var listingObserver = null;
function listingFooter() {
  var listing = state.listing;
  if (listing.error) return '<button type="button" data-retry-listing="1">加载失败，点击重试</button>';
  if (listing.loading) {
    var cells = '';
    for (var i = 0; i < 6; i++) cells += '<div class="skeleton-cell"><div class="sk-poster"></div><div class="sk-line"></div></div>';
    return '<div class="wall wall-skeleton" role="status" aria-label="正在加载更多">' + cells + '</div>';
  }
  if (listing.refreshing) return '<span role="status">正在更新列表…</span>';
  if (listing.nextPage) return '<span class="listing-sentinel" aria-hidden="true"></span>'
    + '<button type="button" data-load-more-listing="1">加载更多</button>';
  return '<span>没有更多了</span>';
}
function observeListingEnd() {
  if (listingObserver) listingObserver.disconnect();
  if (state.route !== 'listing' || !state.listing || !state.listing.nextPage
    || state.listing.loading || state.listing.refreshing || state.listing.error) return;
  var sentinel = contentEl.querySelector('.listing-sentinel');
  if (!sentinel) return;
  listingObserver = new IntersectionObserver(function (entries) {
    if (entries.some(function (e) { return e.isIntersecting; })) loadMoreListing();
  }, { root: scrollEl, rootMargin: '0px 0px 600px 0px' });
  listingObserver.observe(sentinel);
}
function updateListingFooter() {
  var footer = contentEl.querySelector('.listing-footer');
  if (!footer) return;
  footer.innerHTML = listingFooter();
  observeListingEnd();
}
function listingTitle() {
  var listing = state.listing || {};
  if (listing.kind === 'tag-list') return listing.label || '标签';
  if (listing.kind === 'recommend') return '真人短剧';
  if (listing.kind === 'newest') return '热门漫剧';
  return '列表';
}
function renderListing() {
  var listing = state.listing;
  if (!listing.items.length && listing.refreshing) { renderGridSkeleton(); return; }
  contentEl.innerHTML = '<div class="listing-page">'
    + '<div class="wall-head"><h1>' + esc(listingTitle()) + '</h1>'
    + '<span class="page-count">共 ' + listing.items.length + ' 部</span></div>'
    + (listing.items.length
      ? '<div class="wall listing-grid">' + listing.items.map(function (it) {
          return itemCard(it);
        }).join('') + '</div>'
      : '<div class="empty-state dashed"><h2>没有内容</h2><p>这个类型下暂无作品，换个分类试试</p></div>')
    + '<div class="list-footer listing-footer">' + listingFooter() + '</div></div>';
  hydrateImages();
  observeListingEnd();
  syncCatBar();
  updateBingeChrome();
}
function loadMoreListing() {
  var listing = state.listing;
  if (state.route !== 'listing' || !listing || !listing.nextPage
    || listing.refreshing || listing.loading || listing.error) return;
  var token = routeToken;
  var pageNumber = listing.nextPage;
  listing.loading = true;
  updateListingFooter();
  api(listing.kind, { page: pageNumber, slug: listing.slug }).then(function (page) {
    if (token !== routeToken || state.listing !== listing || state.route !== 'listing') return;
    var known = new Set(listing.items.map(function (item) { return String(item.id); }));
    var added = asArray(page.items).filter(function (item) {
      var id = String(item.id);
      if (known.has(id)) return false;
      known.add(id);
      return true;
    });
    listing.items.push.apply(listing.items, added);
    listing.nextPage = page.items && page.items.length && page.nextPage > pageNumber ? page.nextPage : null;
    var grid = contentEl.querySelector('.listing-grid');
    if (grid && added.length) {
      grid.insertAdjacentHTML('beforeend', added.map(itemCard).join(''));
      hydrateImages(grid, 8);
    }
    var count = contentEl.querySelector('.listing-page .wall-head .page-count');
    if (count) count.textContent = '共 ' + listing.items.length + ' 部';
  }).catch(function () {
    if (token === routeToken && state.listing === listing && state.route === 'listing') listing.error = true;
  }).then(function () {
    listing.loading = false;
    if (state.listing === listing && state.route === 'listing') updateListingFooter();
  });
}

/* ---------- 骨架 / 错误 ---------- */
function renderSkeleton() {
  var cells = '';
  for (var i = 0; i < 18; i++) {
    cells += '<div class="skeleton-cell"><div class="sk-poster"></div><div class="sk-line"></div></div>';
  }
  contentEl.innerHTML = '<div class="wall skeleton-wall" role="status" aria-label="正在加载内容">'
    + cells + '</div>';
}
function renderGridSkeleton() { renderSkeleton(); }
function renderError(error, retry) {
  if (state.route === 'detail') {
    try { window.AndroidHost.setDetailMode(false); } catch (e) { }
  }
  var message = (error && error.message) || '加载失败，请稍后重试';
  if (/站点连接失败|站点请求失败|failed to connect|unable to resolve host|unknownhost|connectexception|sockettimeoutexception|timed? out|network is unreachable|connection reset|connection refused|网络|连接失败|无法连接/i.test(message)) {
    contentEl.innerHTML = '<div class="error-state" role="alert"><h1>网络走丢了</h1>'
      + '<p>请尝试使用代理网络，或联系开发者。</p>'
      + '<button type="button" class="btn-primary" data-retry="' + esc(retry) + '">重新尝试</button></div>';
    return;
  }
  contentEl.innerHTML = '<div class="error-state" role="alert"><p>' + esc(message) + '</p>'
    + '<button type="button" class="btn-primary" data-retry="' + esc(retry) + '">重试</button></div>';
}
function refreshMissingImages(items) {
  var byId = new Map();
  items.forEach(function (item) {
    if (item && item.id && item.cover) byId.set(String(item.id), item.cover);
  });
  contentEl.querySelectorAll('[data-open-id]').forEach(function (button) {
    var image = button.querySelector('img[data-cover]');
    var cover = byId.get(button.dataset.openId);
    if (!image || !cover || image.naturalWidth > 0) return;
    image.dataset.cover = cover;
    delete image.dataset.loading;
    loadCoverInto(image);
  });
}

/* ---------- 搜索（单条平铺，不做合集归并；Gy 2026-12-15 定） ---------- */
var CN_DIGITS = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 };
function relatedBase(title) {
  return String(title || '')
    .replace(/[（(【[]?[全共]?\s*[0-9]{1,4}\s*集[)）】\]]?/g, '')
    .replace(/第\s*[0-9一二三四五六七八九十百]{1,3}\s*[季部期篇]/g, '')
    .replace(/season\s*[0-9]{1,2}/ig, '')
    .replace(/[\s·・:：;；,，.。、!！?？\-—_|/\\"“”‘’（）()《》【】\[\]…～]/g, '')
    .toLowerCase();
}
/* 通用中文数字解析：一~九、两、十、百组合（如一百零一），不设季数上限。 */
function cnSeasonNumber(text) {
  if (/^[0-9]+$/.test(text)) return Number(text);
  var digits = { '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '兩': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
  var total = 0, current = 0;
  for (var i = 0; i < text.length; i++) {
    var c = text[i];
    if (digits[c] != null) { current = digits[c]; continue; }
    if (c === '十') { total += (current || 1) * 10; current = 0; continue; }
    if (c === '百') { total += (current || 1) * 100; current = 0; continue; }
    return 0;
  }
  return total + current;
}
function titleSeasonOf(title) {
  var match = String(title || '').match(/第\s*([0-9]+|[零〇一二两兩三四五六七八九十百]+)\s*[季部期篇]/);
  return match ? cnSeasonNumber(match[1]) : 0;
}
function relatedSeason(item) {
  var fromField = Number(item && item.seasonIndex) || 0;
  if (fromField > 0) return fromField;
  return titleSeasonOf(item && item.title);
}
function sameIpBase(a, b) {
  if (!a || !b) return false;
  if (a.indexOf(b) >= 0 || b.indexOf(a) >= 0) return true;
  var shorter = Math.min(a.length, b.length);
  var i = 0;
  while (i < shorter && a[i] === b[i]) i++;
  return i >= 4 && i >= shorter * 0.6;
}
/* 搜索结果单条平铺排序：以结果原序（相关度）为锚，同标题基名的条目
 * 聚到其首次出现的位置相邻排列，组内按标题季号递增（无后缀视为第 1 季，
 * 番外/外传/前传/特别篇排在正季之后）。只决定排列顺序，不合并成合集卡。 */
function sortSearchItems(items) {
  var anchor = new Map();
  var hasSeason = new Map();
  items.forEach(function (item, index) {
    var base = relatedBase(item.title) || ('#' + index);
    if (!anchor.has(base)) anchor.set(base, index);
    if (titleSeasonOf(item.title)) hasSeason.set(base, true);
  });
  return items.map(function (item, index) {
    var base = relatedBase(item.title) || ('#' + index);
    var season = titleSeasonOf(item.title);
    var rank = season || (hasSeason.get(base)
      ? (/番外|外传|前传|特别篇/.test(String(item.title || '')) ? 10000 : 1)
      : 0);
    return { item: item, index: index, anchor: anchor.get(base), rank: rank };
  }).sort(function (a, b) {
    return a.anchor - b.anchor || a.rank - b.rank || a.index - b.index;
  }).map(function (entry) { return entry.item; });
}
function stripSeasonTitle(title) {
  var text = String(title || '')
    .replace(/\s*第\s*[0-9零〇一二两兩三四五六七八九十百]{1,3}\s*[季部](?=\s*[：:，,、]|\s*$)/g, '')
    .replace(/\s*[：:]\s*$/, '')
    .trim();
  return text || String(title || '系列');
}
var groupPanelStack = [];
function openGroupPanel(html, opts) {
  opts = opts || {};
  var panel = document.getElementById('group-panel');
  var overlay = document.getElementById('group-overlay');
  if (opts.push && !overlay.hidden && panel.innerHTML) {
    groupPanelStack.push(panel.innerHTML);
  } else if (!opts.keepStack) {
    groupPanelStack = [];
  }
  panel.innerHTML = '<button type="button" class="pop-close group-close" data-close-group="1" aria-label="关闭">✕</button>'
    + html;
  overlay.hidden = false;
  updateBackEnabled();
  paintCoversIn(panel);
}
function groupPanelBack() {
  if (!groupPanelStack.length) return false;
  var html = groupPanelStack.pop();
  var panel = document.getElementById('group-panel');
  panel.innerHTML = html;
  paintCoversIn(panel);
  updateBackEnabled();
  return true;
}
function closeGroupPanel() {
  var ov = document.getElementById('group-overlay');
  if (ov.hidden) return false;
  ov.hidden = true;
  groupPanelStack = [];
  updateBackEnabled();
  return true;
}
/* 缺季补齐原走已废弃的制作方接口，现已下线：搜索只用搜索结果本身，
 * 出品方作品走 cast-works（见详情出品方胶囊）。 */
function searchFeedback() {
  if (state.searchPending) {
    return '<div class="search-feedback" role="status"><span class="spinner"></span><span>正在更新搜索结果…</span></div>';
  }
  if (state.searchError) {
    return '<div class="search-feedback" role="status"><span>更新失败，当前显示缓存结果</span>'
      + '<button type="button" data-retry="search">重试</button></div>';
  }
  return '';
}
function renderSearch() {
  var filters = privateMode()
    ? [['all', '全部'], ['ai-duanju', '成人短剧'], ['ai-manju', '成人漫剧'], ['ai-huanlian', 'AI换脸'], ['ai-mogai', 'AI魔改']]
    : [['all', '全部'], ['short', '短剧'], ['comic', '漫剧']];
  var all = asArray(state.search && state.search.items);
  var items = (state.filter === 'all' ? all : all.filter(function (item) {
    if (item.category) return item.category === state.filter;
    var title = String(item.title || '');
    if (state.filter === 'ai-huanlian') return /AI\s*换脸/.test(title);
    if (state.filter === 'ai-mogai') return /AI\s*魔改/.test(title);
    if (state.filter === 'ai-manju') return /漫剧/.test(title);
    return !/AI\s*(换脸|魔改)|漫剧/.test(title);
  }));
  var cards = sortSearchItems(items).map(function (item) { return itemCard(item); }).join('');
  contentEl.innerHTML = '<div class="search-page"><div class="wall-head"><h1>“' + esc(state.query) + '” ' + items.length + ' 部</h1>'
    + '<button type="button" class="clear-search-chip" data-clear-search="1">清除搜索</button></div>'
    + searchFeedback()
    + '<div class="filter-row">' + filters.map(function (pair) {
      return '<button type="button" data-filter="' + pair[0] + '" class="'
        + (state.filter === pair[0] ? 'active' : '') + '">' + pair[1] + '</button>';
    }).join('') + '</div>'
    + (items.length ? '<div class="wall">' + cards + '</div>'
      : '<div class="empty-state"><h2>没有找到匹配的影片</h2><p>换个关键词，或清掉搜索回全部剧集</p>'
      + '<button type="button" class="btn-primary" data-clear-search="1">清除搜索</button></div>')
    + '</div>';
  hydrateImages();
}
function renderSearchLoading() {
  var cells = '';
  for (var i = 0; i < 14; i++) {
    cells += '<div class="skeleton-cell"><div class="sk-poster"></div><div class="sk-line"></div></div>';
  }
  contentEl.innerHTML = '<div class="search-page"><div class="wall-head"><h1>“'
    + esc(state.query) + '”</h1><span class="page-count">正在搜索…</span></div>'
    + '<div class="wall skeleton-wall" role="status" aria-label="正在搜索">' + cells + '</div></div>';
}

/* ---------- 我的（历史双列 / 收藏墙 / 下载行） ---------- */
function historyCard(item) {
  var completed = Boolean(item.completed);
  var episode = Number(item.episode) || 1;
  var total = Number(item.episodeCount) || 0;
  var finished = completed && total > 0 && episode >= total;
  var seconds = Math.floor(Math.max(0, Number(item.position) || 0) / 1000);
  var time = String(Math.floor(seconds / 60)).padStart(2, '0') + ':'
    + String(seconds % 60).padStart(2, '0');
  var pct = completed ? 100 : Math.max(0, Math.min(100, item.duration ? item.position / item.duration * 100 : 0));
  var badge = finished ? '已看完' : '第 ' + episode + ' 集';
  var info = finished ? '已看完' : completed ? '本集已看完 · 接着看下一集' : '看到 ' + time;
  return '<div class="lib-card"><button type="button" class="film-card" data-open-id="' + esc(item.id)
    + '" aria-label="查看' + esc(item.title || '影片') + '详情">'
    + '<span class="poster loading"><span class="poster-letter">' + esc(String(item.title || '影片').slice(0, 1)) + '</span>'
    + '<img data-cover="' + esc(coverFor(item)) + '" alt="">'
    + '<span class="poster-badge">' + badge + '</span>'
    + '<span class="poster-progress"><i style="width:' + pct + '%"></i></span></span>'
    + '<span class="film-title">' + esc(item.title || '影片') + '</span>'
    + '<span class="film-info">' + info + '</span></button>'
    + (finished ? '' : '<button type="button" class="lib-resume-link" data-history-id="' + esc(item.id)
      + '" data-history-episode="' + episode + '" data-history-completed="' + completed
      + '">' + icon('play') + '续播</button>') + '</div>';
}
function libraryBodyHtml() {
  var data = state.library || { progress: [], bookmarks: [] };
  var progress = asArray(data.progress).filter(inCurrentSite);
  var bookmarks = asArray(data.bookmarks).filter(inCurrentSite);
  if (state.libraryTab === 'downloads') {
    return '<div id="library-downloads" class="downloads-wrap"><p class="muted-note">正在加载…</p></div>';
  }
  if (state.libraryTab === 'reservations') {
    return '<div id="library-reservations">' + reservationsBodyHtml() + '</div>';
  }
  var history = state.libraryTab === 'history';
  var clearBtn = history
    ? (progress.length ? '<button type="button" class="dl-btn" data-clear="history">清空历史</button>' : '')
    : (bookmarks.length ? '<button type="button" class="dl-btn" data-clear="bookmarks">清空收藏</button>' : '');
  return '<div class="page-head"><span class="page-count">'
    + (history ? '最近观看的 ' + progress.length + ' 部作品' : '已收藏 ' + bookmarks.length + ' 部作品')
    + '</span><span class="head-actions">' + clearBtn + '</span></div>'
    + (history
      ? (progress.length ? '<div class="wall">' + progress.map(historyCard).join('') + '</div>'
        : '<div class="empty-state"><h2>还没有观看记录</h2><p>播放作品后会出现在这里</p>'
          + '<button type="button" class="btn-primary" data-nav-go="home">去首页看看</button></div>')
      : (bookmarks.length ? '<div class="wall">' + bookmarks.map(function (it) { return bookmarkCard(it); }).join('') + '</div>'
        : '<div class="empty-state"><h2>还没有收藏作品</h2><p>在详情页点星标收藏</p>'
          + '<button type="button" class="btn-primary" data-nav-go="home">去首页看看</button></div>'));
}
/* 我的预约：账号级预约列表，只看当前源（与历史/收藏一样不串源）。
   状态看后端 availableAt/notifiedAt：检测命中写 availableAt、提醒确认后写
   notifiedAt，任一有值 → 已上线；都还没有 → 待上线。 */
function currentReservations() {
  return asArray(state.reservationItems).filter(function (item) {
    return (item.source || 'hongguo') === contentSource;
  });
}
/* 374 预约收藏：收藏卡合并预约状态，点进详情按分集判定预约/可播 */
function bookmarkCard(item) {
  var r = asArray(state.reservationItems).filter(function (it) {
    return String(it.id) === String(item.id);
  })[0];
  if (!r && !item.upcoming) return itemCard(item, { subText: '已收藏' });
  var online = r && (Number(r.availableAt) > 0 || Number(r.notifiedAt) > 0);
  if (online) return itemCard(item, { subText: '已上线' });
  var merged = Object.assign({}, item, r || {});
  return itemCard(merged, { subText: scheduleTextOf(merged) || merged.episodeLabel || '预计上线时间待公布' });
}
function reservationCard(item) {
  var online = Number(item.availableAt) > 0 || Number(item.notifiedAt) > 0;
  var dlNote = item.downloadStatus === 'pending' ? ' · 已预约下载全集'
    : item.downloadStatus === 'dispatched' ? ' · 预约下载已开始'
    : item.downloadStatus === 'failed' ? ' · 预约下载失败' : '';
  return '<div class="lib-card">' + itemCard(item, { subText: (online ? '已上线' : (scheduleTextOf(item) || '预计上线时间待公布')) + dlNote })
    + '<button type="button" class="lib-reserve-cancel" data-reserve-cancel="' + esc(item.id)
    + '" data-reserve-source="' + esc(item.source || 'hongguo')
    + '" aria-label="取消预约《' + esc(item.title || '剧集') + '》">取消预约</button></div>';
}
function reservationsBodyHtml() {
  if (state.reservationItems == null) return '<p class="muted-note">正在加载…</p>';
  var items = currentReservations();
  if (!items.length) {
    return '<div class="empty-state"><h2>还没有预约的剧</h2><p>未上线的剧在详情页点「立即预约」，上线后会提醒你</p>'
      + '<button type="button" class="btn-primary" data-nav-go="home">去首页看看</button></div>';
  }
  return '<div class="page-head"><span class="page-count">已预约 ' + items.length + ' 部作品</span></div>'
    + '<div class="wall">' + items.map(reservationCard).join('') + '</div>';
}
var libraryReservationsToken = 0;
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
function renderLibraryReservations() {
  var token = ++libraryReservationsToken;
  api('reservation-list').then(function (data) {
    if (token !== libraryReservationsToken) return;
    state.reservationItems = mergeReservationItems(asArray(data && data.items));
    var next = {};
    state.reservationItems.forEach(function (item) { next[reservationKey(item.source, item.id)] = true; });
    state.reserved = next;
    if (state.route !== 'library' || state.libraryTab !== 'reservations') return;
    var host = document.getElementById('library-reservations');
    if (!host) return;
    host.innerHTML = reservationsBodyHtml();
    hydrateImages();
  }).catch(function (error) {
    if (token !== libraryReservationsToken || state.reservationItems != null) return;
    var host = document.getElementById('library-reservations');
    if (host && state.route === 'library' && state.libraryTab === 'reservations') {
      host.innerHTML = '<div class="empty-state"><h2>预约列表加载失败</h2><p>'
        + esc(error.message || '网络异常') + '</p></div>';
    }
  });
}
function cancelReservation(id, source) {
  api('reservation-remove', { id: String(id), source: source || contentSource }).then(function () {
    setReserved(id, source, false);
    state.reservationItems = asArray(state.reservationItems).filter(function (item) {
      return !(String(item.id) === String(id)
        && (item.source || 'hongguo') === (source || contentSource));
    });
    toast('已取消预约');
    if (state.route === 'library' && state.libraryTab === 'reservations') renderLibrary();
  }).catch(function (error) { toast(error.message || '操作失败', true); });
}
function renderLibrary() {
  var active = state.libraryTab;
  var data = state.library || { progress: [], bookmarks: [] };
  var histCount = asArray(data.progress).filter(inCurrentSite).length;
  var bmCount = asArray(data.bookmarks).filter(inCurrentSite).length;
  var reserveCount = state.reservationItems != null ? currentReservations().length
    : Object.keys(state.reserved).filter(function (k) {
        return state.reserved[k] && k.indexOf(contentSource + '|') === 0;
      }).length;
  var tab = function (id, label) {
    return '<button type="button" role="tab" data-library-tab="' + id + '" aria-selected="'
      + (active === id) + '" class="' + (active === id ? 'selected' : '') + '">' + label + '</button>';
  };
  /* Gy 2026-12-14：我的页只留分段与卡片墙——无「我的」标题（与品牌重叠）、
   * 无账号条（账号入口在左下头像坞→设置账号管理）、无片单搜索框、无顶栏。 */
  contentEl.innerHTML = '<div class="library-page">'
    + '<div class="library-tools"><div class="segmented" role="tablist" aria-label="我的片单分类">'
    + tab('history', '观看历史 (' + histCount + ')')
    + tab('bookmarks', '收藏 (' + bmCount + ')')
    + tab('reservations', '预约 (' + reserveCount + ')')
    + tab('downloads', '下载' + (state.downloadTotal ? ' (' + state.downloadTotal + ')' : ''))
    + '</div></div>'
    + '<div id="library-body">' + libraryBodyHtml() + '</div></div>';
  hydrateImages();
  if (state.libraryTab === 'downloads') renderLibraryDownloads();
  if (state.libraryTab === 'reservations') renderLibraryReservations();
}
function paintLibraryBody() {
  var body = document.getElementById('library-body');
  if (!body) { renderLibrary(); return; }
  body.innerHTML = libraryBodyHtml();
  hydrateImages();
  if (state.libraryTab === 'downloads') renderLibraryDownloads();
  if (state.libraryTab === 'reservations') renderLibraryReservations();
}

/* ---------- 详情舞台 ---------- */
var DETAIL_EP_PAGE = 40; /* Pad 组容量 40（DESIGN §4），手机为 20 */
function detailMetaText(data, hideEmpty) {
  var total = asArray(data.episodes).filter(function (item) { return Number(item.number) > 0; }).length;
  if (hideEmpty && !total) return '';
  var label = String(data.episodeLabel || '').trim();
  if (label) return label;
  return total ? '共 ' + total + ' 集' : '';
}
function detailEpisodeSection(data) {
  var episodes = asArray(data.episodes).filter(function (item) { return Number(item.number) > 0; });
  if (!episodes.length) return '';
  var groups = Math.ceil(episodes.length / DETAIL_EP_PAGE);
  var group = Math.min(Math.max(0, Number(state.epGroup) || 0), groups - 1);
  state.epGroup = group;
  var from = group * DETAIL_EP_PAGE;
  var to = Math.min(episodes.length, from + DETAIL_EP_PAGE);
  var plan = resumePlan();
  var currentEp = plan ? plan.episode : 0;
  var progress = state.detailProgress || {};
  var watchedThrough = progress.completed
    ? (Number(progress.episode) || 0)
    : Math.max(0, (Number(progress.episode) || 0) - 1);
  var selecting = typeof detailDownloadMode !== 'undefined' && detailDownloadMode;
  var picker = '';
  if (groups > 1) {
    var options = [];
    for (var i = 0; i < groups; i++) {
      var start = i * DETAIL_EP_PAGE + 1;
      var end = Math.min(episodes.length, (i + 1) * DETAIL_EP_PAGE);
      options.push('<option value="' + i + '"' + (i === group ? ' selected' : '')
        + '>第 ' + start + '–' + end + ' 集</option>');
    }
    picker = '<label class="ep-group-select"><span>分组</span>'
      + '<select data-ep-group-select="1" aria-label="选集分组">' + options.join('') + '</select></label>';
  }
  var selectedCount = selecting
    ? episodes.filter(function (ep) { return downloadSelection.has(Number(ep.number)); }).length : 0;
  var allSelected = selecting && selectedCount === episodes.length;
  var summary = selecting
    ? '已选 ' + selectedCount + ' / ' + episodes.length + ' 集'
    : '全 ' + episodes.length + ' 集 · 点集数直接播放';
  var bar = selecting
    ? '<div class="download-bar"><label class="dl-target-select"><span>下载到</span>'
      + '<select data-dl-target-select="1" aria-label="下载目标">'
      + downloadTargetOptions() + '</select></label>'
      + '<button type="button" class="dl-btn" data-dl-all="1"'
      + ' aria-pressed="' + allSelected + '">' + (allSelected ? '☑' : '☐') + ' 全选全部集</button>'
      + '<span class="download-bar-count" data-dl-count>已选 ' + selectedCount + ' 集</span>'
      + (typeof dlMergeChoiceHtml === 'function'
        ? dlMergeChoiceHtml(downloadTargetChoice === 'remote'
          ? '远程服务器不支持合并勾选（内部合并后上传）' : '') : '')
      + '<button type="button" class="btn-secondary" data-download="1">取消下载</button>'
      + '<button type="button" class="btn-primary" data-dl-target="1"'
      + (selectedCount ? '' : ' disabled') + '>开始下载（' + selectedCount + ' 集）</button></div>'
    : '';
  return '<div class="sec-head"><h2>选集</h2><span class="sec-count">' + summary + '</span>'
    + picker + '</div>' + bar + '<div class="episode-grid">'
    + episodes.slice(from, to).map(function (item) {
      var n = Number(item.number);
      if (selecting) {
        var checked = downloadSelection.has(n);
        return '<button type="button" data-dl-ep="' + n + '" class="ep-check'
          + (checked ? ' checked' : n === currentEp ? ' is-current'
            : n <= watchedThrough ? ' is-watched' : '')
          + '" aria-pressed="' + checked
          + '" aria-label="选择第 ' + n + ' 集下载">' + (checked ? '✓ ' : '') + n + '</button>';
      }
      var cls = n === currentEp ? ' class="is-current"'
        : n <= watchedThrough ? ' class="is-watched"' : '';
      return '<button type="button" data-episode="' + n + '"' + cls
        + ' aria-label="播放第 ' + n + ' 集">' + n + '</button>';
    }).join('') + '</div>';
}
function paintEpisodeSection() {
  var host = document.getElementById('detail-episodes');
  if (!host || !state.detail) return;
  var html = detailEpisodeSection(state.detail);
  host.innerHTML = html;
  host.hidden = !html;
}

/* 预约（账号级） */
function reservationKey(source, id) { return (source || contentSource || 'hongguo') + '|' + id; }
function isReserved(id, source) { return !!state.reserved[reservationKey(source, id)]; }
function setReserved(id, source, on) { state.reserved[reservationKey(source, id)] = !!on; }
function loadReservations() {
  return api('reservation-list').then(function (data) {
    var next = {};
    asArray(data && data.items).forEach(function (item) {
      next[reservationKey(item.source, item.id)] = true;
    });
    state.reserved = next;
    if (state.route === 'detail') renderDetail();
    return asArray(data && data.items);
  }).catch(function () { return []; });
}
function checkReservations() {
  api('reservation-check').then(function (data) {
    if (data && Array.isArray(data.items)) {
      state.reservationItems = mergeReservationItems(data.items);
      if (state.route === 'library' && state.libraryTab === 'reservations') renderLibraryReservations();
      else if (state.route === 'detail') renderDetail();
    }
    if (data && asArray(data.available).length) window.hgReservationReady(data.available);
  }).catch(function () { });
}
/* 确认制：check 回的是「已上线未提醒」，气泡真正展示后才 ack 写 notifiedAt；
   没展示到（排队中/展示失败）不确认，下次 check 还会再回。ack 失败静默，
   最多下次再提醒一次，不丢。 */
function ackReservation(item) {
  api('reservation-ack', {
    items: [{ id: String(item.id), source: item.source || contentSource || 'hongguo' }]
  }).catch(function () { });
}
/* 预约多传季号/album/集数标签供后端对季检测：详情数据常丢 albumId/seasonIndex，
   回看点进来那张卡片（sourceItem，同 id 才认）；都取不到传 0/空不报错。 */
function scheduleTextOf(data) {
  var src = state.sourceItem && String(state.sourceItem.id) === String(data && data.id) ? state.sourceItem : {};
  var listed = asArray(state.reservationItems).filter(function (it) { return String(it.id) === String(data && data.id); })[0] || {};
  var sub = (data && data.subInfo) || src.subInfo || listed.subInfo || '';
  if (sub) return sub;
  var when = Number((data && data.schedulePublishTime) || src.schedulePublishTime || listed.schedulePublishTime) || 0;
  if (!when) return '';
  if (when < 1e11) when *= 1000;
  var d = new Date(when);
  return '预计' + (d.getMonth() + 1) + '月' + d.getDate() + '日 '
    + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + '上线';
}
function reserveButtonInner(data) {
  var main = isReserved(data.id, data.source) ? '★ 已预约 · 点此取消' : '⏰ 立即预约';
  return '<span class="reserve-main">' + esc(main) + '</span><span class="reserve-sub">'
    + esc(scheduleTextOf(data) || '预计上线时间待公布') + '</span>';
}
function reservationMeta(data) {
  var src = state.sourceItem && String(state.sourceItem.id) === String(data.id) ? state.sourceItem : {};
  return {
    seasonIndex: relatedSeason(data) || relatedSeason(src) || 0,
    albumId: String(data.albumId || src.albumId || ''),
    episodeLabel: src.episodeLabel || src.badge || data.episodeLabel || data.badge || '',
    schedulePublishTime: Number(data.schedulePublishTime || src.schedulePublishTime) || 0,
    subInfo: data.subInfo || src.subInfo || '',
    subscribeNum: Number(data.subscribeNum || src.subscribeNum) || 0
  };
}
function toggleReservation() {
  var data = state.detail;
  if (!data || !data.id) return;
  var source = contentSource || data.source || 'hongguo';
  var next = !isReserved(data.id, source);
  var meta = reservationMeta(data);
  api(next ? 'reservation-add' : 'reservation-remove', {
    id: String(data.id), source: source, title: data.title || '', cover: reliableDetailCover(data),
    seasonIndex: meta.seasonIndex, albumId: meta.albumId, episodeLabel: meta.episodeLabel, schedulePublishTime: meta.schedulePublishTime, subInfo: meta.subInfo, subscribeNum: meta.subscribeNum
  }).then(function () {
    setReserved(data.id, source, next);
    renderDetail();
    toast(next ? '已预约，上线后自动提醒你' : '已取消预约');
  }).catch(function (error) { toast(error.message || '操作失败', true); });
}
var reserveTimer = 0;
var reserveCurrent = null;
function closeReserveNotice(showNext) {
  clearTimeout(reserveTimer);
  var el = document.getElementById('reserve-notice');
  if (el) el.remove();
  reserveCurrent = null;
  /* 关掉一条接着弹队列里的下一条，每条展示时各自 ack；点「立即播放」不接着弹，
     剩下的没展示不确认，下次 check 再提醒。 */
  if (showNext && window.__reserveQueue && window.__reserveQueue.length) {
    showReserveNotice(window.__reserveQueue.shift());
    return;
  }
  updateBackEnabled();
}
function showReserveNotice(item) {
  if (!item || !item.id) return;
  closeReserveNotice();
  var layer = document.createElement('div');
  layer.id = 'reserve-notice';
  layer.setAttribute('role', 'dialog');
  layer.innerHTML = '<div class="reserve-card"><div class="reserve-kicker">预约提醒</div>'
    + '<h2>您预约的剧已上线</h2><p class="reserve-title">' + esc(item.title || '剧集') + '</p>'
    + '<p class="reserve-sub">立即播放</p><div class="reserve-actions">'
    + '<button type="button" class="btn-primary" data-reserve-play="1">立即播放</button>'
    + '<button type="button" class="btn-secondary" data-reserve-close="1">知道了</button></div></div>';
  layer.querySelector('[data-reserve-play]').onclick = function () { playReserved(item); };
  layer.querySelector('[data-reserve-close]').onclick = function () { closeReserveNotice(true); };
  document.body.appendChild(layer);
  updateBackEnabled();
  reserveTimer = setTimeout(function () { closeReserveNotice(true); }, 7000);
  /* 真正挂上 DOM 才算展示：这时才确认并清本地预约标记，展示失败不 ack。 */
  if (document.getElementById('reserve-notice') === layer) {
    reserveCurrent = item;
    setReserved(item.id, item.source, false);
    ackReservation(item);
  }
}
window.hgReservationReady = function (items) {
  if (!Array.isArray(items) || !items.length) return;
  /* 未确认的下次 check 会再回，与正在展示/已排队的同 id+源去重，别重复弹同一条。 */
  var queue = window.__reserveQueue || (window.__reserveQueue = []);
  var seen = {};
  queue.concat(reserveCurrent || []).forEach(function (it) {
    seen[reservationKey(it.source, it.id)] = true;
  });
  items.forEach(function (item) {
    if (!item || !item.id || seen[reservationKey(item.source, item.id)]) return;
    seen[reservationKey(item.source, item.id)] = true;
    queue.push(item);
  });
  if (!document.getElementById('reserve-notice') && queue.length) {
    showReserveNotice(queue.shift());
  }
};
function playReserved(item) {
  closeReserveNotice();
  if (!item || !item.id) return;
  goDetail(String(item.id), null, { id: item.id, title: item.title || '', cover: item.cover || '' });
  var wait = setInterval(function () {
    if (state.route !== 'detail') { clearInterval(wait); return; }
    if (state.detail && !state.detailLoading && String(state.detail.id) === String(item.id)) {
      clearInterval(wait);
      if (asArray(state.detail.episodes).length) openPlayer(1, false);
    }
  }, 120);
  setTimeout(function () { clearInterval(wait); }, 8000);
}

/* 续播计划（与手机一致） */
function resumePlan() {
  var progress = state.detailProgress;
  if (!progress) return null;
  var episode = Number(progress.episode) || 0;
  if (episode < 2 && !progress.completed) return null;
  if (progress.completed) {
    var total = Number(progress.episodeCount) || 0;
    if (total > 0 && episode >= total) return null;
    return { episode: episode + 1, restart: true };
  }
  return { episode: episode, restart: false };
}
function resumeReady() { return Boolean(resumePlan()); }
function resumeEpisode() { var plan = resumePlan(); return plan ? plan.episode : 1; }
function resumeRestart() { var plan = resumePlan(); return plan ? plan.restart : false; }
function resumeLabel() {
  var plan = resumePlan();
  if (!plan) return '立即播放';
  var progress = state.detailProgress || {};
  if (!plan.restart && Number(progress.position) > 0) {
    var seconds = Math.floor(Number(progress.position) / 1000);
    var time = String(Math.floor(seconds / 60)).padStart(2, '0') + ':'
      + String(seconds % 60).padStart(2, '0');
    return '继续播放 第 ' + plan.episode + ' 集 ' + time;
  }
  var episodes = asArray(state.detail && state.detail.episodes).length;
  var total = Math.max(Number(state.detail && state.detail.episodeCount) || 0, episodes);
  if (total > 0 && plan.episode <= total) return '继续播放 第 ' + plan.episode + ' 集 · 还剩' + (total - plan.episode + 1) + '集';
  return '继续播放 第' + plan.episode + '集';
}
function openPlayer(episode, restart) {
  episode = episode || 1;
  restart = Boolean(restart);
  var detail = state.detail;
  if (!detail) return Promise.resolve();
  var item = Object.assign({}, state.sourceItem, detail);
  item.cover = (state.sourceItem && state.sourceItem.cover)
    || (item.title ? loadTitleCovers().get(String(item.title)) : '')
    || detail.cover;
  var queue = state.sourceQueue.length ? state.sourceQueue.slice() : [item];
  if (!queue.some(function (c) { return c.id === item.id; })) queue.unshift(item);
  var index = queue.findIndex(function (c) { return c.id === item.id; });
  /* Pad 点集进原生融合页（档 C）：PlayerActivity 左舞台 + fusion.html 右栏/选集，
     评论抽屉/弹幕/投屏仍在原生内；前端只需照常发 open-player 并带 detail+episodes，
     融合页右栏直接用这份详情，不再二次拉取（缺失时原生会补拉）。见 FUSION.md。 */
  return api('open-player', {
    item: item, detail: detail, episodes: asArray(detail.episodes),
    queue: queue, index: index, group: state.sourceGroup,
    episode: episode, restart: restart
  }).catch(function (error) { toast(error.message || '打开播放器失败', true); });
}

function renderDetail() {
  var data = state.detail;
  if (!data) { renderSkeleton(); return; }
  var reliable = reliableDetailCover(data);
  if (reliable && reliable !== data.cover) data = Object.assign({}, data, { cover: reliable });
  var loading = state.detailLoading;
  var emptyEp = !loading && !asArray(data.episodes).filter(function (i) { return Number(i.number) > 0; }).length;
  try { window.AndroidHost.setDetailMode(true); } catch (e) { }
  var metaParts = [data.score ? '评分 ' + data.score : '', detailMetaText(data, emptyEp)].filter(Boolean);
  var meta = metaParts.join(' · ') || (loading ? '正在获取内容…' : '');
  var prevBg = contentEl.querySelector('.detail-blur-bg img');
  var bgSrc = (prevBg && prevBg.naturalWidth > 0 && prevBg.getAttribute('src')) || state.coverSeedSrc || '';
  var seedSrc = state.coverSeedSrc && data.cover ? ' src="' + esc(state.coverSeedSrc) + '"' : '';
  var desc = indentDescription(data.description || '');
  var longDesc = desc.length > 180;
  var selecting = typeof detailDownloadMode !== 'undefined' && detailDownloadMode;
  var tags = asArray(data.tags).slice(0, 6);
  var tagChips = tags.length
    ? '<div class="detail-tags">' + tags.map(function (tag) {
        return '<button type="button" class="detail-tag" data-tag-query="' + esc(tag) + '">'
          + esc(tag) + '</button>';
      }).join('') + '</div>' : '';
  var savedScroll = scrollEl.scrollTop;
  contentEl.innerHTML = '<div class="detail-page">'
    + '<div class="detail-blur-bg" aria-hidden="true"><img' + (bgSrc ? ' src="' + esc(bgSrc) + '"' : '') + ' alt=""></div>'
    + '<div class="detail-wrap">'
    + '<div class="detail-head">'
    + '<div class="detail-poster poster"><span class="poster-letter">'
    + esc(String(data.title || '影').slice(0, 1)) + '</span>'
    + '<img' + seedSrc + ' data-cover="' + esc(data.cover || '') + '" alt=""></div>'
    + '<div class="detail-info">'
    + '<h1 class="detail-title">' + esc(data.title || '影片') + '</h1>'
    + '<div class="detail-meta-row"><p class="detail-meta">' + esc(meta) + '</p>'
    + '<span data-producer-card-slot></span></div>'
    + tagChips
    + (desc ? '<p class="detail-desc' + (longDesc ? ' clamped' : '') + '" id="detail-desc">'
      + esc(desc) + '</p>'
      + (longDesc ? '<button type="button" class="desc-toggle" data-desc-toggle="1">展开简介</button>' : '')
      : '')
    + '<div class="detail-actions">'
    + '<button class="detail-play" type="button" data-play="1" data-reserve="' + (emptyEp ? '1' : '') + '"'
    + (loading ? ' disabled' : '') + '>'
    + (emptyEp
      ? reserveButtonInner(data)
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.5v15l13-7.5z" fill="currentColor"/></svg><span>'
        + esc(loading ? '加载中…' : resumeLabel()) + '</span>')
    + '</button>'
    + '<button class="detail-action-btn" type="button" data-restart="1"'
    + (resumeReady() && !emptyEp ? '' : ' hidden') + '>' + icon('restart') + '<span>从头播放</span></button>'
    + '<button class="detail-action-btn' + (selecting ? ' is-on' : '') + '" type="button" data-download="1"'
    + (loading ? ' disabled' : '') + '><span>' + (selecting ? '取消下载' : '下载') + '</span></button>'
    + '<button class="detail-action-btn' + (state.bookmarked ? ' is-on' : '') + '" type="button" data-bookmark="1"'
    + (loading ? ' disabled' : '') + '><span>' + (state.bookmarked ? '★ 已收藏' : '☆ 收藏') + '</span></button>'
    + '</div>'
    + '</div></div>'
    + (privateMode() ? '' : '<section class="detail-section" id="detail-cast" hidden><h2>演员</h2><div class="cast-strip"></div></section>')
    + (loading
      ? '<div class="search-feedback centered" role="status"><span class="spinner"></span><span>正在获取选集…</span></div>'
      : '<section class="detail-section" id="detail-episodes"' + (emptyEp ? ' hidden' : '') + '>'
        + detailEpisodeSection(data) + '</section>')
    + '<div id="detail-extras"></div>'
    + '</div></div>';
  if (savedScroll && state.route === 'detail') scrollEl.scrollTop = savedScroll;
  hydrateImages();
  scheduleDetailExtras(data);
  loadDetailCast(data);
}

/* 演员 / 出品方（公开模式） */
var castCache = new Map();
var avatarDataCache = new Map();
var castWorksCache = new Map();
var castToken = 0;
function loadCastAvatar(img) {
  if (!img) return;
  var url = img.dataset.avatar || '';
  if (!url) { img.style.visibility = 'hidden'; return; }
  var decoded = avatarDataCache.get(url);
  if (decoded) { img.src = decoded; return; }
  api('avatar', { url: url }).then(function (src) {
    avatarDataCache.set(url, src);
    if (img.isConnected && img.dataset.avatar === url) img.src = src;
  }).catch(function () { img.style.visibility = 'hidden'; });
}
function loadDetailCast(data) {
  var sec = document.getElementById('detail-cast');
  if (!sec || !data || !data.id) return;
  if (privateMode()) return;
  var cached = castCache.get(String(data.id));
  if (cached) {
    renderDetailCast(sec, cached.actors);
    paintProducerCard(data.id);
    return;
  }
  var token = ++castToken;
  api('cast', { id: data.id }).then(function (res) {
    if (token !== castToken || !res || !asArray(res.actors).length) {
      if (sec.isConnected && !asArray(res && res.actors).length) sec.hidden = true;
      return;
    }
    castCache.set(String(data.id), { actors: res.actors, contentType: Number(res.contentType) || 0 });
    if (sec.isConnected) renderDetailCast(sec, res.actors);
    paintProducerCard(data.id);
    /* 相关作品若先到、出品方署名后到：补上署名重新分组（不再调旧制作方接口） */
    var extras = detailExtrasCache.get(data.id);
    if (extras && asArray(extras.related).length && state.detail
      && String(state.detail.id) === String(data.id)) {
      extras.credit = studioCreditOf(data.id);
      renderDetailExtras(document.getElementById('detail-extras'), extras, data);
    }
  }).catch(function () { if (sec.isConnected) sec.hidden = true; });
}
function renderDetailCast(sec, actors) {
  var strip = sec.querySelector('.cast-strip');
  var castList = actors.filter(function (a) { return a.duty !== '出品方'; });
  if (!castList.length) { sec.hidden = true; return; }
  sec.hidden = false;
  strip.innerHTML = castList.map(function (a, i) {
    var sub = a.duty || a.role || '';
    var decoded = a.avatar ? avatarDataCache.get(a.avatar) : null;
    return '<button class="cast-card" type="button" data-cast-i="' + i + '">'
      + '<img' + (decoded ? ' src="' + esc(decoded) + '"' : '') + ' data-avatar="' + esc(a.avatar || '') + '" alt="">'
      + '<span class="dc-name">' + esc(a.name || '') + '</span>'
      + '<span class="dc-role">' + esc(sub) + '</span></button>';
  }).join('');
  strip.querySelectorAll('.cast-card').forEach(function (btn) {
    loadCastAvatar(btn.querySelector('img'));
    btn.onclick = function () { showActorDetail(castList[Number(btn.dataset.castI)]); };
  });
}
function studioOf(id) {
  var cached = castCache.get(String(id));
  var p = cached && cached.actors.find(function (a) { return a.duty === '出品方'; });
  return p && p.name ? p : null;
}
function studioCreditOf(id) {
  var p = studioOf(id);
  return p ? { name: p.name, author: p.name, mediaId: '' } : null;
}
/* 出品方胶囊：数据只走 cast 里 duty==='出品方'（与手机现行实现一致），
 * 点开复用演员浮层看简介 + 出品作品（cast-works）。旧制作方接口已废弃，不再调用。 */
function paintProducerCard(id) {
  var slot = contentEl.querySelector('[data-producer-card-slot]');
  if (!slot || privateMode()) return;
  var p = studioOf(id);
  if (!p) { slot.innerHTML = ''; return; }
  if (slot._pid === String(id) && slot.firstChild) return;
  slot._pid = String(id);
  var decoded = p.avatar ? avatarDataCache.get(p.avatar) : null;
  slot.innerHTML = '<button class="producer-chip" type="button">'
    + '<img' + (decoded ? ' src="' + esc(decoded) + '"' : '') + ' data-avatar="' + esc(p.avatar || '') + '" alt="">'
    + '<span>出品方 · ' + esc(p.name) + ' ›</span></button>';
  loadCastAvatar(slot.querySelector('img'));
  slot.querySelector('.producer-chip').onclick = function () { showActorDetail(p); };
}
function groupCastWorks(works) {
  var groups = new Map();
  var entries = [];
  works.forEach(function (w, idx) {
    var base = relatedBase(w.title);
    if (!base || base.length < 3) { entries.push({ kind: 'single', w: w, idx: idx }); return; }
    var key = base.slice(0, 3);
    if (!groups.has(key)) groups.set(key, { base: base, items: [], order: idx });
    groups.get(key).items.push({ w: w, season: relatedSeason(w) || 0, idx: idx });
  });
  groups.forEach(function (g) {
    if (g.items.length <= 1) {
      entries.push({ kind: 'single', w: g.items[0].w, idx: g.items[0].idx });
      return;
    }
    g.items.sort(function (a, b) { return (a.season || 0) - (b.season || 0) || a.idx - b.idx; });
    entries.push({ kind: 'series', base: g.base, items: g.items, idx: g.order });
  });
  entries.sort(function (a, b) { return a.idx - b.idx; });
  return entries;
}
var castOverlayState = { actor: null, seriesIdx: null, backToWorks: null };
function showActorDetail(a, restoreSeriesIdx) {
  var ov = document.getElementById('cast-overlay');
  castOverlayState.actor = a;
  castOverlayState.seriesIdx = restoreSeriesIdx == null ? null : restoreSeriesIdx;
  document.getElementById('cast-title').textContent = a.name || '';
  document.getElementById('cast-detail-duty').textContent = a.duty ? a.duty : (a.role ? '饰 ' + a.role : '');
  document.getElementById('cast-detail-intro').textContent = a.intro || '暂无简介';
  document.querySelector('#cast-overlay .cast-works-title').textContent =
    a.duty === '出品方' ? '出品作品' : '参演作品';
  var av = document.getElementById('cast-detail-avatar');
  av.onerror = function () { av.style.visibility = 'hidden'; };
  av.removeAttribute('src');
  av.style.visibility = 'visible';
  if (a.avatar) {
    var decoded = avatarDataCache.get(a.avatar);
    if (decoded) av.src = decoded;
    else api('avatar', { url: a.avatar }).then(function (src) {
      avatarDataCache.set(a.avatar, src);
      av.src = src;
    }).catch(function () { av.style.visibility = 'hidden'; });
  } else av.style.visibility = 'hidden';
  var host = document.getElementById('cast-detail-works');
  var worksKey = (a.uid || '') + '|' + (a.encId || '');
  function bindWork(el, w) {
    el.onclick = function () {
      var sid = String(w.seriesId || '');
      if (!/^\d+$/.test(sid)) return;
      var img = el.querySelector('img[data-cover]');
      var coverSrc = img && img.naturalWidth ? (img.currentSrc || img.src || '') : '';
      goDetail(sid, null, {
        id: Number(sid), title: String(w.title || ''),
        cover: (img && img.dataset.cover) || String(w.cover || ''), coverSrc: coverSrc
      });
    };
  }
  function workCard(w, titleOverride) {
    var sid = String(w.seriesId || '');
    return '<button class="film-card" type="button"' + (/^\d+$/.test(sid) ? ' data-sid="' + sid + '"' : '') + '>'
      + '<span class="poster loading"><span class="poster-letter">' + esc(String(w.title || '剧').slice(0, 1)) + '</span>'
      + '<img data-cover="' + esc(w.cover || '') + '" alt=""></span>'
      + '<span class="film-title">' + esc(titleOverride || w.title || '') + '</span>'
      + '<span class="film-info">' + esc(w.copyright || w.subTitle || '') + '</span></button>';
  }
  function paintWorks(works) {
    castOverlayState.backToWorks = null;
    if (!works.length) { host.innerHTML = '<p class="cast-none">暂无参演作品</p>'; return; }
    var entries = groupCastWorks(works);
    host.innerHTML = '<div class="cast-works-grid">' + entries.map(function (e) {
      if (e.kind === 'series') {
        var head = e.items[0].w;
        return '<button class="film-card is-series" type="button" data-cast-series="' + e.idx + '">'
          + '<span class="poster loading"><span class="poster-letter">' + esc(String(head.title || '剧').slice(0, 1)) + '</span>'
          + '<img data-cover="' + esc(head.cover || '') + '" alt="">'
          + '<span class="series-badge">合集 · ' + e.items.length + ' 季</span></span>'
          + '<span class="film-title">' + esc(stripSeasonTitle(head.title)) + '</span>'
          + '<span class="film-info">共 ' + e.items.length + ' 季</span></button>';
      }
      return workCard(e.w);
    }).join('') + '</div>';
    paintCoversIn(host);
    host.querySelectorAll('[data-sid]').forEach(function (el) {
      var w = works.find(function (x) { return String(x.seriesId || '') === el.dataset.sid; });
      if (w) bindWork(el, w);
    });
    host.querySelectorAll('[data-cast-series]').forEach(function (el) {
      el.onclick = function () {
        var entry = entries.find(function (e) { return e.kind === 'series' && String(e.idx) === el.dataset.castSeries; });
        if (entry) paintSeries(entry);
      };
    });
    if (castOverlayState.seriesIdx != null) {
      var restore = entries.find(function (e) {
        return e.kind === 'series' && e.idx === castOverlayState.seriesIdx;
      });
      if (restore) paintSeries(restore);
    }
  }
  function paintSeries(entry) {
    castOverlayState.seriesIdx = entry.idx;
    /* 无返回钮：侧滑返回先收合集回作品网格（hgBack 调 backToWorks） */
    castOverlayState.backToWorks = function () {
      castOverlayState.seriesIdx = null;
      paintWorks(castWorksCache.get(worksKey) || []);
    };
    var head = entry.items[0].w;
    host.innerHTML = '<div class="series-back-row">'
      + '<h2>' + esc(stripSeasonTitle(head.title)) + ' · 共 ' + entry.items.length + ' 季</h2></div>'
      + '<div class="cast-works-grid">' + entry.items.map(function (it, n) {
        return workCard(it.w, '第 ' + (it.season || n + 1) + ' 季');
      }).join('') + '</div>';
    paintCoversIn(host);
    host.querySelectorAll('[data-sid]').forEach(function (el) {
      var found = entry.items.find(function (it) { return String(it.w.seriesId || '') === el.dataset.sid; });
      if (found) bindWork(el, found.w);
    });
  }
  var cachedWorks = castWorksCache.get(worksKey);
  ov.hidden = false;
  updateBackEnabled();
  if (cachedWorks) { paintWorks(cachedWorks); return; }
  host.innerHTML = '<div class="cast-loading">加载中…</div>';
  api('cast-works', { uid: a.uid || '', encId: a.encId || '' }).then(function (res) {
    var works = asArray(res && res.works);
    castWorksCache.set(worksKey, works);
    paintWorks(works);
  }).catch(function () { host.innerHTML = '<p class="cast-none">作品加载失败</p>'; });
}
function closeCastOverlay() {
  var ov = document.getElementById('cast-overlay');
  if (ov.hidden) return false;
  castOverlayState.backToWorks = null;
  castOverlayState.seriesIdx = null;
  ov.hidden = true;
  updateBackEnabled();
  return true;
}

/* 相关作品（出品方署名 × 标题分组） */
var detailExtrasCache = new Map();
var detailExtrasToken = 0;
var detailRelatedGroups = [];
function scheduleDetailExtras(data) {
  if (!data || !data.id || privateMode()) return;
  var token = ++detailExtrasToken;
  paintProducerCard(data.id);
  var cached = detailExtrasCache.get(data.id);
  if (cached) {
    cached.credit = studioCreditOf(data.id) || cached.credit;
    renderDetailExtras(document.getElementById('detail-extras'), cached, data);
    return;
  }
  /* 相关分组署名只取出品方（cast），旧制作方接口已废弃、不再调用；
   * cast 后到时 loadDetailCast 会补署名重排。 */
  var result = { related: [], credit: studioCreditOf(data.id), id: data.id };
  api('related', { id: data.id, title: data.title || '' }).then(function (res) {
    result.related = asArray(res.items);
    if (token !== detailExtrasToken) return;
    result.credit = studioCreditOf(data.id) || result.credit;
    detailExtrasCache.set(data.id, result);
    if (state.detail && String(state.detail.id) === String(data.id)) {
      renderDetailExtras(document.getElementById('detail-extras'), result, data);
    }
  }).catch(function () { });
}
function sortRelated(items, currentTitle) {
  var base = relatedBase(currentTitle);
  function rank(item) {
    var other = relatedBase(item.title);
    if (!other) return 2;
    var sameWork = (base && other === base)
      || (relatedSeason(item) > 0 && base && sameIpBase(base, other));
    if (sameWork) return 0;
    return sameIpBase(base, other) ? 1 : 2;
  }
  return items
    .filter(function (item) {
      return !(base && relatedBase(item.title) === base && relatedSeason(item) === 0);
    })
    .map(function (item, index) { return { item: item, index: index, rank: rank(item) }; })
    .sort(function (a, b) {
      return a.rank - b.rank
        || (a.rank === 0 ? relatedSeason(a.item) - relatedSeason(b.item) : 0)
        || a.index - b.index;
    })
    .map(function (entry) { return entry.item; });
}
function creditFlatten(name) {
  var text = String(name || '').replace(/[\s·・:：;；,，.。、!！?？\-—_|/\\"“”‘’（）()《》【】\[\]…～]/g, '');
  return text.replace(/(有限责任公司|股份有限公司|有限公司|文化传媒|影视传媒|传媒|影视|文化|工作室)$/g, '').toLowerCase();
}
function creditOf(item) {
  return {
    author: String((item && (item.author || item.producer || item.name)) || ''),
    mediaId: String((item && item.mediaId) || '')
  };
}
function sameCredit(a, b) {
  var x = creditOf(a), y = creditOf(b);
  if (x.mediaId && y.mediaId) return x.mediaId === y.mediaId;
  var ka = creditFlatten(x.author), kb = creditFlatten(y.author);
  if (!ka || !kb) return false;
  return ka === kb || ka.indexOf(kb) >= 0 || kb.indexOf(ka) >= 0;
}
function sameSeriesTitle(a, b) {
  var ka = relatedBase(a), kb = relatedBase(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  var shorter = Math.min(ka.length, kb.length);
  var i = 0;
  while (i < shorter && ka[i] === kb[i]) i++;
  return i >= 4;
}
function groupTitleOf(members) {
  var best = null, bestSeason = 999;
  members.forEach(function (item) {
    var season = relatedSeason(item);
    if (season < bestSeason) { bestSeason = season; best = item; }
  });
  var raw = String((best && best.title) || '');
  var stripped = raw
    .replace(/[（(【\[]?\s*第\s*[0-9一二三四五六七八九十]{1,3}\s*[季部期篇]\s*[)）】\]]?/g, '')
    .replace(/[（(【\[]?\s*[全共]?\s*[0-9]{1,4}\s*集\s*[)）】\]]?/g, '')
    .trim();
  var bases = new Set();
  var prefix = String((members[0] && members[0].title) || '');
  members.forEach(function (item) {
    var key = relatedBase(item.title);
    if (key) bases.add(key);
    var text = String(item.title || '');
    var n = 0;
    while (n < prefix.length && n < text.length && prefix.charAt(n) === text.charAt(n)) n++;
    prefix = prefix.slice(0, n);
  });
  prefix = prefix.replace(/[\s·・:：;；,，.。、!！?？\-—_|/\\"“”‘’（）()《》【】\[\]…～]+$/, '').trim();
  if (bases.size > 1 && prefix.length >= 4 && prefix.length < stripped.length) return prefix;
  return stripped || raw;
}
function mergeableRelated(a, b) {
  if (sameCredit(a, b)) return true;
  var x = creditOf(a), y = creditOf(b);
  if (x.author || x.mediaId || y.author || y.mediaId) return false;
  return relatedBase(a.title) === relatedBase(b.title);
}
function buildRelatedGroups(items, credit) {
  var used = new Set(), out = [];
  items.forEach(function (seed, i) {
    if (used.has(i)) return;
    used.add(i);
    var members = [seed];
    var near = sameCredit(seed, credit);
    for (var j = i + 1; j < items.length; j++) {
      if (used.has(j)) continue;
      if (!mergeableRelated(items[j], seed)) continue;
      if (!sameSeriesTitle(seed.title, items[j].title)) continue;
      used.add(j);
      members.push(items[j]);
      if (!near && sameCredit(items[j], credit)) near = true;
    }
    if (members.length > 1) {
      members.sort(function (a, b) { return relatedSeason(a) - relatedSeason(b); });
      var seen = new Set(), uniq = [];
      members.forEach(function (it) {
        var key = relatedBase(it.title) + '|' + relatedSeason(it);
        if (seen.has(key)) return;
        seen.add(key);
        uniq.push(it);
      });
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
  });
  out.sort(function (a, b) { return a.rank - b.rank || a.order - b.order; });
  return out;
}
function renderDetailExtras(host, result, data) {
  if (!host) return;
  var related = sortRelated(asArray(result.related), data && data.title).map(function (item) {
    var season = relatedSeason(item);
    return season > 0 && !item.season
      ? Object.assign({}, item, { season: '第' + season + '季' }) : item;
  });
  if (!related.length) { detailRelatedGroups = []; host.innerHTML = ''; return; }
  detailRelatedGroups = buildRelatedGroups(related, result.credit);
  host.innerHTML = '<section class="detail-section"><h2>相关作品</h2><div class="related-wall">'
    + detailRelatedGroups.map(function (block, index) {
      if (block.group) {
        return '<button class="film-card is-series" type="button" data-related-group="' + index + '">'
          + '<span class="poster loading"><span class="poster-letter">' + esc(String(block.title || '剧').slice(0, 1)) + '</span>'
          + '<img data-cover="' + esc(block.cover || '') + '" alt="">'
          + '<span class="series-badge">全 ' + block.count + ' 季</span></span>'
          + '<span class="film-title">' + esc(block.title || '') + '</span>'
          + '<span class="film-info">' + block.count + ' 部 · 点开看全部</span></button>';
      }
      var item = block.item;
      var label = item.season || (item.upcoming ? '待上线' : item.episodeLabel || '');
      return '<button class="film-card" type="button" data-open-id="' + esc(item.id) + '">'
        + '<span class="poster loading"><span class="poster-letter">' + esc(String(item.title || '剧').slice(0, 1)) + '</span>'
        + '<img data-cover="' + esc(item.cover || '') + '" alt=""></span>'
        + '<span class="film-title">' + esc(item.title || '') + '</span>'
        + '<span class="film-info">' + esc(label) + (item.upcoming ? ' · 待上线' : '') + '</span></button>';
    }).join('') + '</div></section>';
  hydrateImages(host, 10);
}
function openRelatedGroup(index) {
  var block = detailRelatedGroups[index];
  if (!block || !block.group) return;
  openGroupPanel('<div class="series-back-row"><h2>' + esc(block.title) + '</h2>'
    + '<span class="page-count">全 ' + block.count + ' 季</span></div>'
    + '<div class="cast-works-grid">' + block.items.map(function (item) {
      return itemCard(item, { sub: true });
    }).join('') + '</div>');
}
