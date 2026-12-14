/* Veyra Pad 播放融合页（档 C）：右栏详情 + 选集（24 集/组）+ 相关作品。
 * 与原生 PlayerActivity 只经 FusionHost 桥通信（见 FUSION.md）：
 * 点集 -> playEpisode（原生 switchTo，预取/续播/进度全复用）；
 * 下载 -> download(numbers)（原生直调 DownloadManager / NAS 转发链）；
 * 封面 -> requestCover（原生取图回 data URL，本页零 fetch）。
 * 本文件独立于 pad-*.js，A/B 换皮线重写 pad.css/pad-*.js 不受影响。 */
'use strict';

var EP_PAGE = 24; /* 桌面融合页 24 集/组（详情页是 40，两处不同） */
var S = {
  item: {}, detail: {}, episodes: [], episode: 1,
  bookmarked: false, danmakuOn: true, privateMode: false, aiQueue: false, downloadForward: false,
  studio: null, related: [], relatedFor: '',
  group: 0, downloadMode: false, downloading: false,
  selected: new Set(), descExpanded: false
};
var coverCache = new Map();
var coverPending = new Set();
var toastTimer = 0;

function $(id) { return document.getElementById(id); }
function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>\"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
function asArray(v) { return Array.isArray(v) ? v : []; }
function host() { return window.FusionHost || null; }
function toast(message) {
  var el = $('fusion-toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { el.hidden = true; }, 3200);
}

/* ---------- 封面（经桥取图，缓存 data URL） ----------
 * 主海报候选链：item.cover（列表可靠封面）优先，detail.cover 兜底。
 * 旧版优先 detail.cover —— 多详情接口给的常是带时效签名的 HEIC，
 * 首页/详情走可靠封面正常、融合页独独加载不出来（bug8）。
 * 取图失败/回空不再永久留灰块：换候选 URL，再不行延迟重试（上限 2 次）。 */
var coverAttempts = new Map();
function coverCandidates() {
  var list = [(S.item && S.item.cover) || '', (S.detail && S.detail.cover) || ''];
  var seen = new Set();
  return list.filter(function (url) {
    if (!url || seen.has(url)) return false;
    seen.add(url);
    return true;
  }).sort(function (a, b) {
    return (/\.heic(\?|$)/i.test(a) ? 1 : 0) - (/\.heic(\?|$)/i.test(b) ? 1 : 0);
  });
}
function requestCoverUrl(url, width) {
  if (!url || coverPending.has(url) || !host()) return;
  coverPending.add(url);
  try { host().requestCover(url, width || 300); }
  catch (e) { coverPending.delete(url); }
}
function hydrateCovers(root) {
  (root || document).querySelectorAll('img[data-cover]').forEach(function (img) {
    var url = img.getAttribute('data-cover');
    if (!url) return;
    var cached = coverCache.get(url);
    if (cached) { img.src = cached; return; }
    requestCoverUrl(url, Number(img.getAttribute('data-cover-w')) || 300);
  });
}
window.fusionCover = function (url, data) {
  coverPending.delete(url);
  if (!data) {
    /* 回空：先换候选封面（主海报），再延迟重试原 URL，上限 2 次 */
    var swapped = false;
    document.querySelectorAll('img[data-cover]').forEach(function (img) {
      if (img.getAttribute('data-cover') !== url) return;
      var alt = img.getAttribute('data-cover-alt');
      if (alt && alt !== url && !coverCache.has(alt)) {
        img.setAttribute('data-cover', alt);
        img.removeAttribute('data-cover-alt');
        requestCoverUrl(alt, Number(img.getAttribute('data-cover-w')) || 300);
        swapped = true;
      }
    });
    if (swapped) return;
    var tries = (coverAttempts.get(url) || 0) + 1;
    coverAttempts.set(url, tries);
    if (tries <= 2) {
      setTimeout(function () {
        document.querySelectorAll('img[data-cover]').forEach(function (img) {
          if (img.getAttribute('data-cover') === url && !img.getAttribute('src')) {
            requestCoverUrl(url, Number(img.getAttribute('data-cover-w')) || 300);
          }
        });
      }, 900 * tries);
    }
    return;
  }
  coverAttempts.delete(url);
  coverCache.set(url, data);
  document.querySelectorAll('img[data-cover]').forEach(function (img) {
    if (img.getAttribute('data-cover') === url) img.src = data;
  });
  if (coverCandidates().indexOf(url) >= 0) {
    var bd = $('backdrop');
    bd.style.backgroundImage = 'url("' + data + '")';
    bd.classList.add('on');
  }
};

/* ---------- 几何（原生舞台矩形 -> CSS 变量 + 布局模式） ---------- */
window.fusionGeometry = function (g) {
  if (!g) return;
  var root = document.documentElement.style;
  root.setProperty('--stage-w', g.stageW + 'px');
  root.setProperty('--stage-h', g.stageH + 'px');
  root.setProperty('--pad-left', g.padLeft + 'px');
  root.setProperty('--pad-top', g.padTop + 'px');
  root.setProperty('--pad-right', g.padRight + 'px');
  root.setProperty('--pad-bottom', g.padBottom + 'px');
  root.setProperty('--gap', (g.gap || 14) + 'px');
  var mode = g.mode || 'side';
  if (document.body.getAttribute('data-mode') !== mode) {
    document.body.setAttribute('data-mode', mode);
    placeBelow(mode);
  }
};
function placeBelow(mode) {
  /* below 模式选集通栏在舞台下方；side/stack 收进右栏/下栏整列滚动 */
  var below = $('below');
  if (mode === 'below') $('layout').appendChild(below);
  else $('side').appendChild(below);
}

/* ---------- 状态（原生下发） ---------- */
window.fusionState = function (state) {
  if (!state) return;
  var prevId = String((S.detail && S.detail.id) || '');
  S.item = state.item || {};
  S.detail = state.detail || state.item || {};
  S.episodes = asArray(state.episodes).filter(function (ep) { return Number(ep.number) > 0; });
  if (!S.episodes.length) {
    S.episodes = asArray(S.detail.episodes).filter(function (ep) { return Number(ep.number) > 0; });
  }
  S.episode = Number(state.episode) || 1;
  S.bookmarked = Boolean(state.bookmarked);
  S.danmakuOn = state.danmakuOn !== false;
  S.privateMode = Boolean(state.privateMode);
  S.aiQueue = Boolean(state.aiQueue);
  S.downloadForward = Boolean(state.downloadForward);
  if (String(S.detail.id || '') !== prevId) {
    S.studio = null;
    S.related = [];
    S.relatedFor = '';
    S.downloadMode = false;
    S.selected.clear();
    S.descExpanded = false;
    syncDownloadSelecting();
  }
  S.group = groupOfEpisode(S.episode);
  renderAll();
};
window.fusionPlayback = function (playback) {
  if (!playback) return;
  var changed = Number(playback.episode) && Number(playback.episode) !== S.episode;
  if (playback.episode) S.episode = Number(playback.episode);
  if (typeof playback.bookmarked === 'boolean') S.bookmarked = playback.bookmarked;
  if (typeof playback.danmakuOn === 'boolean') S.danmakuOn = playback.danmakuOn;
  if (typeof playback.aiQueue === 'boolean') S.aiQueue = playback.aiQueue;
  if (changed && !S.downloadMode) S.group = groupOfEpisode(S.episode);
  paintPlayback();
};
window.fusionExtras = function (extras) {
  if (!extras || String(extras.id || '') !== String(S.detail.id || '')) return;
  /* 出品方：原生新字段 studio（cast duty=出品方）；旧 producer 字段只兼容读，
   * 文案一律出品方。原生线需把 fetchFusionExtras 的 producer 接口换成 cast。 */
  S.studio = extras.studio || extras.producer || null;
  S.related = asArray(extras.related);
  S.relatedFor = String(extras.id || '');
  renderDetail();
  renderBelow();
};
window.fusionExitDownload = function () {
  if (!S.downloadMode) return;
  S.downloadMode = false;
  S.selected.clear();
  syncDownloadSelecting();
  renderDetail();
  renderBelow();
};
window.fusionDownloadResult = function (ok, message) {
  S.downloading = false;
  if (ok) {
    S.downloadMode = false;
    S.selected.clear();
    syncDownloadSelecting();
    renderDetail();
  }
  renderBelow();
  toast(message || (ok ? '已开始下载' : '下载失败'));
};
function syncDownloadSelecting() {
  try { if (host()) host().setDownloadSelecting(S.downloadMode); } catch (e) { }
}
function groupOfEpisode(episode) {
  var idx = S.episodes.findIndex(function (ep) { return Number(ep.number) === Number(episode); });
  return idx < 0 ? 0 : Math.floor(idx / EP_PAGE);
}

/* ---------- 渲染 ---------- */
function renderAll() {
  renderDetail();
  renderBelow();
  placeBelow(document.body.getAttribute('data-mode') || 'side');
}
function detailMeta() {
  var d = S.detail || {};
  var parts = [];
  if (d.score) parts.push('评分 ' + d.score);
  var label = String(d.episodeLabel || '').trim();
  if (label) parts.push(label);
  else if (S.episodes.length) parts.push('共 ' + S.episodes.length + ' 集');
  if (d.year) parts.push(String(d.year));
  return parts.join(' · ');
}
function renderDetail() {
  var d = S.detail || {};
  var title = d.title || S.item.title || '影片';
  var candidates = coverCandidates();
  var cover = candidates[0] || '';
  var coverAlt = candidates[1] || '';
  var desc = String(d.description || '').trim();
  var longDesc = desc.length > 140;
  var tags = asArray(d.tags).slice(0, 6);
  var studioClickable = S.studio && S.studio.name && (S.studio.uid || S.studio.encId)
    && host() && typeof host().openStudioWorks === 'function';
  var studio = S.studio && S.studio.name
    ? (studioClickable
        ? '<button type="button" class="studio-chip" data-act="studio">出品方 · '
          + esc(S.studio.name) + ' ›</button>'
        : '<span class="studio-chip">出品方 · ' + esc(S.studio.name) + '</span>')
    : '';
  var publicActions = S.privateMode ? ''
    : '<button type="button" class="action-btn" data-act="comments">评论</button>'
      + '<button type="button" class="action-btn' + (S.danmakuOn ? ' is-teal-on' : '')
      + '" data-act="danmaku">弹幕' + (S.danmakuOn ? '开' : '关') + '</button>';
  $('side').querySelectorAll(':scope > .card').forEach(function (el) { el.remove(); });
  var card = document.createElement('div');
  card.className = 'card';
  card.innerHTML =
    '<div class="detail-topbar">'
    + '<span class="now-chip" data-now-chip>' + (S.aiQueue ? 'AI 作品' : '第 ' + S.episode + ' 集') + '</span>'
    + '</div>'
    + '<div class="detail-head">'
    + '<div class="detail-poster">' + esc(String(title).slice(0, 1))
    + (cover ? '<img data-cover="' + esc(cover) + '"'
        + (coverAlt ? ' data-cover-alt="' + esc(coverAlt) + '"' : '')
        + ' data-cover-w="480" alt="">' : '')
    + '</div>'
    + '<div class="detail-info">'
    + '<h1 class="detail-title">' + esc(title) + '</h1>'
    + '<p class="detail-meta">' + esc(detailMeta()) + '</p>'
    + studio
    + (tags.length ? '<div class="tag-row">' + tags.map(function (t) {
        return '<span class="tag">' + esc(t) + '</span>';
      }).join('') + '</div>' : '')
    + (desc ? '<p class="detail-desc' + (longDesc && !S.descExpanded ? ' clamped' : '') + '">'
        + esc(desc) + '</p>'
        + (longDesc ? '<button type="button" class="desc-toggle" data-act="desc">'
            + (S.descExpanded ? '收起简介' : '展开简介') + '</button>' : '')
      : '')
    + '</div></div>'
    + '<div class="detail-actions">'
    + '<button type="button" class="action-btn' + (S.downloadMode ? ' is-teal-on' : '')
    + '" data-act="download"' + (S.episodes.length && !S.aiQueue ? '' : ' disabled') + '>'
    + (S.downloadMode ? '取消下载' : '下载') + '</button>'
    + '<button type="button" class="action-btn' + (S.bookmarked ? ' is-on' : '')
    + '" data-act="bookmark">' + (S.bookmarked ? '★ 已收藏' : '☆ 收藏') + '</button>'
    + publicActions
    + '</div>';
  var below = $('below');
  if (below.parentNode === $('side')) $('side').insertBefore(card, below);
  else $('side').appendChild(card);
  hydrateCovers(card);
}
function renderBelow() {
  var below = $('below');
  var html = '';
  if (!S.aiQueue && S.episodes.length) {
    var groups = Math.ceil(S.episodes.length / EP_PAGE);
    S.group = Math.min(Math.max(0, S.group), groups - 1);
    var from = S.group * EP_PAGE;
    var slice = S.episodes.slice(from, from + EP_PAGE);
    var picker = '';
    if (groups > 1) {
      var options = '';
      for (var i = 0; i < groups; i++) {
        var start = Number(S.episodes[i * EP_PAGE].number);
        var end = Number(S.episodes[Math.min(S.episodes.length, (i + 1) * EP_PAGE) - 1].number);
        options += '<option value="' + i + '"' + (i === S.group ? ' selected' : '')
          + '>第 ' + start + '–' + end + ' 集</option>';
      }
      picker = '<label class="ep-group-select"><select data-ep-group aria-label="选集分组">'
        + options + '</select></label>';
    }
    html += '<div class="card"><div class="sec-head"><h2>选集</h2>' + picker
      + '<span class="sec-count">' + (S.downloadMode
          ? '已选 ' + S.selected.size + ' / ' + S.episodes.length + ' 集'
          : '共 ' + S.episodes.length + ' 集') + '</span></div>'
      + '<div class="episode-grid">'
      + slice.map(function (ep) {
          var n = Number(ep.number);
          var cls = 'ep-btn';
          if (S.downloadMode && S.selected.has(n)) cls += ' is-checked';
          else if (!S.downloadMode && n === S.episode) cls += ' is-current';
          return '<button type="button" class="' + cls + '" data-episode="' + n + '">'
            + (S.downloadMode && S.selected.has(n) ? '✓ ' : '') + n + '</button>';
        }).join('')
      + '</div>'
      + (S.downloadMode
          ? '<div class="download-bar">'
            + '<button type="button" class="dl-btn" data-act="dl-all">'
            + (S.selected.size === S.episodes.length ? '取消全选' : '全选全部集') + '</button>'
            + '<span class="count">已选 ' + S.selected.size + ' 集</span>'
            + '<button type="button" class="dl-btn spacer" data-act="download">取消</button>'
            + '<button type="button" class="dl-btn primary" data-act="dl-start"'
            + (S.selected.size && !S.downloading ? '' : ' disabled') + '>'
            + (S.downloading ? '正在提交…'
                : (S.downloadForward ? '提交下载（NAS 转码后拉回本机 · ' : '下载到本机（')
                  + S.selected.size + ' 集）')
            + '</button></div>'
          : '')
      + '</div>';
  }
  if (S.related.length) {
    html += '<h2 class="related-title">相关作品</h2><div class="related-grid">'
      + S.related.map(function (item, i) {
          var title = item.title || '影片';
          return '<button type="button" class="related-card" data-related="' + i + '">'
            + '<span class="related-poster">' + esc(String(title).slice(0, 1))
            + (item.cover ? '<img data-cover="' + esc(item.cover) + '" data-cover-w="300" alt="">' : '')
            + '</span><span class="related-name">' + esc(title) + '</span></button>';
        }).join('')
      + '</div>';
  }
  below.innerHTML = html;
  hydrateCovers(below);
}
function paintPlayback() {
  /* 轻量刷新：只动当前集标记与按钮状态，不重画整页（保住右栏/选集滚动位置） */
  var chip = document.querySelector('[data-now-chip]');
  if (chip) chip.textContent = S.aiQueue ? 'AI 作品' : '第 ' + S.episode + ' 集';
  var bookmarkBtn = document.querySelector('[data-act="bookmark"]');
  if (bookmarkBtn) {
    bookmarkBtn.textContent = S.bookmarked ? '★ 已收藏' : '☆ 收藏';
    bookmarkBtn.classList.toggle('is-on', S.bookmarked);
  }
  var danmakuBtn = document.querySelector('[data-act="danmaku"]');
  if (danmakuBtn) {
    danmakuBtn.textContent = '弹幕' + (S.danmakuOn ? '开' : '关');
    danmakuBtn.classList.toggle('is-teal-on', S.danmakuOn);
  }
  if (!S.downloadMode) {
    var group = groupOfEpisode(S.episode);
    if (group !== S.group) { S.group = group; renderBelow(); return; }
    document.querySelectorAll('[data-episode]').forEach(function (btn) {
      btn.classList.toggle('is-current', Number(btn.getAttribute('data-episode')) === S.episode);
    });
  }
}

/* ---------- 交互 ---------- */
document.addEventListener('click', function (event) {
  var epBtn = event.target.closest('[data-episode]');
  if (epBtn) {
    var n = Number(epBtn.getAttribute('data-episode'));
    if (S.downloadMode) {
      if (S.selected.has(n)) S.selected.delete(n); else S.selected.add(n);
      renderBelow();
    } else if (host()) {
      host().playEpisode(n);
    }
    return;
  }
  var rel = event.target.closest('[data-related]');
  if (rel) {
    var item = S.related[Number(rel.getAttribute('data-related'))];
    if (item && host()) {
      toast('正在打开《' + (item.title || '影片') + '》…');
      host().openRelated(JSON.stringify(item));
    }
    return;
  }
  var btn = event.target.closest('[data-act]');
  if (!btn || btn.disabled) return;
  var act = btn.getAttribute('data-act');
  if (act === 'studio' && host() && typeof host().openStudioWorks === 'function') {
    host().openStudioWorks(JSON.stringify(S.studio || {}));
  }
  else if (act === 'bookmark' && host()) host().toggleBookmark();
  else if (act === 'comments' && host()) host().openComments();
  else if (act === 'danmaku' && host()) host().toggleDanmaku();
  else if (act === 'desc') { S.descExpanded = !S.descExpanded; renderDetail(); }
  else if (act === 'download') {
    S.downloadMode = !S.downloadMode;
    if (!S.downloadMode) S.selected.clear();
    syncDownloadSelecting();
    renderDetail();
    renderBelow();
    if (S.downloadMode) $('below').scrollIntoView({ block: 'nearest' });
  } else if (act === 'dl-all') {
    if (S.selected.size === S.episodes.length) S.selected.clear();
    else S.episodes.forEach(function (ep) { S.selected.add(Number(ep.number)); });
    renderBelow();
  } else if (act === 'dl-start') {
    if (!S.selected.size || S.downloading || !host()) return;
    S.downloading = true;
    renderBelow();
    var numbers = Array.from(S.selected).sort(function (a, b) { return a - b; });
    host().download(JSON.stringify(numbers));
  }
});
document.addEventListener('change', function (event) {
  var select = event.target.closest('[data-ep-group]');
  if (select) {
    S.group = Number(select.value) || 0;
    renderBelow();
  }
});

/* ---------- 启动：先画初始状态，再通知原生发几何/相关 ---------- */
(function boot() {
  try {
    if (host()) {
      var initial = JSON.parse(host().initialState() || '{}');
      window.fusionState(initial);
      host().ready();
      return;
    }
  } catch (e) { }
  /* 无桥时（浏览器预览）给个空态，不白屏 */
  window.fusionState({ item: { title: 'Veyra Pad' }, detail: { title: 'Veyra Pad' }, episodes: [] });
})();
