/* Veyra Pad 刷剧：首页第二形态。透明 WebView 透出原生视频层，底部中央信息卡。
 * 状态模型与手机一致：state.binge 是用户想要的形态（持久化），只有 route=home
 * 时浮层可见；离开 pause、回来 resume，只有退出按钮/返回键才真正 exit。
 * 仅公开模式。
 */
'use strict';

var BINGE_STORE_KEY = 'veyra.binge.v2';
var BINGE_POOL_KEY = 'veyra.binge.pool.v2';
var BINGE_SEEN_KEY = 'veyra.binge.seen.v1';
var BINGE_POOL_TTL = 8 * 60 * 1000;
var bingePayload = null;
var bingeCurrentId = null;
var bingeCurrentIndex = 0;
var bingeEngineLive = false;
var bingeStarting = false;
var bingeAppendAt = 0;
var bingeBootTimer = 0;

function bingePoolItems() {
  var data = state.home || {};
  var pool = asArray(data.homepageRecommend)
    .concat(asArray(data.recommend && data.recommend.items))
    .concat(asArray(data.homepageNewest))
    .concat(asArray(data.newest && data.newest.items));
  var seen = new Set();
  return pool.filter(function (item) {
    if (!item || !item.id || !item.cover || item.kind === 'campaign') return false;
    if (seen.has(String(item.id))) return false;
    seen.add(String(item.id));
    return true;
  });
}
function saveBingePref() {
  try {
    if (!state.binge || !bingePayload || !asArray(bingePayload.items).length) {
      localStorage.removeItem(BINGE_STORE_KEY);
      return;
    }
    localStorage.setItem(BINGE_STORE_KEY, JSON.stringify({
      on: true, source: contentSource, index: bingeCurrentIndex
    }));
  } catch (error) { }
}
function readBingePref() {
  try {
    var raw = JSON.parse(localStorage.getItem(BINGE_STORE_KEY) || 'null');
    if (!raw || !raw.on) return null;
    if (raw.source && raw.source !== contentSource) return null;
    return raw;
  } catch (error) { return null; }
}
function updateBingeChrome() {
  var btn = document.getElementById('binge-btn');
  if (!btn) return;
  var show = !privateMode() && ['home','category','search','listing'].indexOf(state.route) >= 0;
  btn.hidden = !show;
  btn.classList.toggle('active', !!state.binge);
  btn.setAttribute('aria-pressed', state.binge ? 'true' : 'false');
}
function clearBingeBoot() {
  clearTimeout(bingeBootTimer);
  bingeBootTimer = 0;
  document.documentElement.removeAttribute('data-binge-boot');
  var cover = document.getElementById('binge-boot-cover');
  if (cover && cover.parentNode) cover.parentNode.removeChild(cover);
}
function armBingeBootFallback() {
  clearTimeout(bingeBootTimer);
  bingeBootTimer = setTimeout(clearBingeBoot, 4000);
}
window.hgBingePosterReady = function () { clearBingeBoot(); };

function syncBinge() {
  var binge = document.getElementById('binge');
  var hasItems = !!(bingePayload && asArray(bingePayload.items).length);
  var want = !!state.binge && hasItems && !privateMode();
  var visible = want && state.route === 'home';
  appEl.classList.toggle('binge', visible);
  document.body.classList.toggle('binge', visible);
  if (binge) binge.hidden = !visible;
  updateBingeChrome();
  updateBackEnabled();
  if (visible) {
    if (!bingeEngineLive) startBingeEngine();
    else api('binge-resume').catch(function () { });
  } else if (bingeEngineLive) {
    api('binge-pause').catch(function () { });
  }
  if (!visible) clearBingeBoot();
}
function startBingeEngine() {
  var items = (bingePayload && bingePayload.items) || [];
  if (!items.length || bingeStarting) return;
  var index = Math.max(0, Math.min(bingeCurrentIndex, items.length - 1));
  bingeStarting = true;
  api('binge-start', { items: items, index: index, source: contentSource }).then(function () {
    bingeStarting = false;
    bingeEngineLive = true;
  }).catch(function (error) {
    bingeStarting = false;
    bingeEngineLive = false;
    state.binge = false;
    saveBingePref();
    syncBinge();
    toast(error.message || '进入刷剧模式失败', true);
  });
}

/* ---------- 随机池 ---------- */
function readBingeSeen() {
  try {
    var raw = JSON.parse(localStorage.getItem(BINGE_SEEN_KEY) || '[]');
    return new Set(asArray(raw).map(String));
  } catch (error) { return new Set(); }
}
function markBingeSeen(items) {
  try {
    var seen = readBingeSeen();
    asArray(items).forEach(function (item) { if (item && item.id) seen.add(String(item.id)); });
    var list = Array.from(seen);
    if (list.length > 800) list = list.slice(list.length - 800);
    localStorage.setItem(BINGE_SEEN_KEY, JSON.stringify(list));
  } catch (error) { }
}
function shuffle(list) {
  var out = list.slice();
  for (var i = out.length - 1; i > 0; i--) {
    var j = Math.floor(Math.random() * (i + 1));
    var tmp = out[i]; out[i] = out[j]; out[j] = tmp;
  }
  return out;
}
function readBingePool() {
  try {
    var raw = JSON.parse(localStorage.getItem(BINGE_POOL_KEY) || 'null');
    if (!raw || !asArray(raw.items).length) return null;
    if (raw.source && raw.source !== contentSource) return null;
    if (Date.now() - (raw.at || 0) > BINGE_POOL_TTL) return null;
    return raw.items;
  } catch (error) { return null; }
}
function writeBingePool(items) {
  try {
    localStorage.setItem(BINGE_POOL_KEY, JSON.stringify({
      at: Date.now(), source: contentSource, items: items
    }));
  } catch (error) { }
}
function fetchBingeItems(count) {
  return api('binge-random', { count: count || 300 }).then(function (result) {
    var items = asArray(result && result.items ? result.items : result)
      .filter(function (item) { return item && item.id && item.cover; });
    if (!items.length) throw new Error('随机剧单为空');
    return items;
  }).catch(function () {
    var pool = bingePoolItems();
    if (!pool.length) throw new Error('暂时没有可刷的剧');
    return pool;
  });
}
function enterBingeFresh() {
  if (privateMode()) { toast('私密内容暂不支持刷剧', true); return Promise.resolve(); }
  var cachedPool = readBingePool();
  var work = cachedPool ? Promise.resolve(cachedPool) : fetchBingeItems(300).then(function (items) {
    var seen = readBingeSeen();
    var fresh = items.filter(function (item) { return !seen.has(String(item.id)); });
    var list = shuffle(fresh.length >= 30 ? fresh : items);
    writeBingePool(list);
    markBingeSeen(list);
    return list;
  });
  return work.then(function (items) {
    bingePayload = { items: items };
    bingeCurrentIndex = 0;
    bingeCurrentId = items[0] ? String(items[0].id) : null;
    state.binge = true;
    saveBingePref();
    paintBingeCard(items[0], 0);
    syncBinge();
  }).catch(function (error) {
    toast(error.message || '进入刷剧失败', true);
  });
}
function exitBingeMode() {
  state.binge = false;
  saveBingePref();
  if (bingeEngineLive) api('binge-exit').catch(function () { });
  bingeEngineLive = false;
  syncBinge();
}
function restoreBingeFromStore() {
  var pref = readBingePref();
  if (!pref || privateMode()) return Promise.resolve(false);
  var pool = readBingePool();
  var work = pool ? Promise.resolve(pool) : fetchBingeItems(300).then(function (items) {
    var list = shuffle(items);
    writeBingePool(list);
    return list;
  });
  armBingeBootFallback();
  return work.then(function (items) {
    bingePayload = { items: items };
    bingeCurrentIndex = Math.max(0, Math.min(Number(pref.index) || 0, items.length - 1));
    bingeCurrentId = items[bingeCurrentIndex] ? String(items[bingeCurrentIndex].id) : null;
    state.binge = true;
    paintBingeCard(items[bingeCurrentIndex], bingeCurrentIndex);
    syncBinge();
    return true;
  }).catch(function () {
    clearBingeBoot();
    return false;
  });
}
function maybeAppendBinge() {
  var items = (bingePayload && bingePayload.items) || [];
  if (items.length - bingeCurrentIndex > 30) return;
  if (Date.now() - bingeAppendAt < 60000) return;
  bingeAppendAt = Date.now();
  fetchBingeItems(200).then(function (more) {
    var known = new Set(items.map(function (item) { return String(item.id); }));
    var added = shuffle(more.filter(function (item) { return !known.has(String(item.id)); }));
    if (!added.length) return;
    bingePayload.items = items.concat(added);
    writeBingePool(bingePayload.items);
    markBingeSeen(added);
    return api('binge-append', { items: added }).catch(function () { });
  }).catch(function () { });
}

/* ---------- 信息卡 ---------- */
var bingePosterToken = 0;
function paintBingeCard(item, index) {
  if (!item) return;
  var title = document.getElementById('binge-title');
  var desc = document.getElementById('binge-desc');
  var pos = document.getElementById('binge-pos');
  var img = document.getElementById('binge-poster');
  if (title) title.textContent = item.title || '';
  if (desc) desc.textContent = item.description || '';
  var total = (bingePayload && asArray(bingePayload.items).length) || 0;
  if (pos) { pos.textContent = (index + 1) + ' / ' + total; pos.hidden = false; }
  var box = document.getElementById('binge-poster-box');
  if (box && item.cover) box.hidden = false;
  if (img && item.cover) {
    var token = ++bingePosterToken;
    var id = String(item.id);
    getCover(item.cover, 640).then(function (src) {
      if (token !== bingePosterToken || String(bingeCurrentId) !== id) return;
      if (src) img.src = src;
    }).catch(function () { });
  }
}
window.hgBingeUpdate = function (info) {
  if (!info) return;
  bingeCurrentId = info.id != null ? String(info.id) : bingeCurrentId;
  if (info.index != null) bingeCurrentIndex = Number(info.index) || 0;
  paintBingeCard({
    id: info.id, title: info.title, description: info.description, cover: info.cover
  }, bingeCurrentIndex);
  saveBingePref();
  maybeAppendBinge();
};
window.hgBingeFailed = function (message) {
  var msg = document.getElementById('binge-msg');
  if (msg) { msg.textContent = message || '播放失败，上滑换一部'; msg.hidden = false; }
};
window.hgBingeAction = function (action, id, index) {
  if (action === 'detail' && id) {
    var items = (bingePayload && bingePayload.items) || [];
    var item = items.find(function (it) { return String(it.id) === String(id); });
    goDetail(String(id), null, item || { id: id });
  }
};

/* ---------- 跟手拖拽 ---------- */
function bindBingeGestures() {
  var binge = document.getElementById('binge');
  if (!binge || binge._bound) return;
  binge._bound = true;
  var startY = 0, startX = 0, lastY = 0, lastT = 0, velocity = 0, dragging = false, decided = false;
  function ignored(target) {
    return !!(target.closest && target.closest(
      '#binge-exit,#binge-pos,#binge-detail-btn,#binge-full-btn,#toast-host,button'));
  }
  binge.addEventListener('touchstart', function (event) {
    if (ignored(event.target) || event.touches.length !== 1) return;
    var t = event.touches[0];
    startY = lastY = t.clientY;
    startX = t.clientX;
    lastT = performance.now();
    velocity = 0;
    dragging = false;
    decided = false;
  }, { passive: true });
  binge.addEventListener('touchmove', function (event) {
    if (event.touches.length !== 1) return;
    var t = event.touches[0];
    var dy = t.clientY - startY;
    var dx = t.clientX - startX;
    if (!decided) {
      if (Math.abs(dy) < 8 && Math.abs(dx) < 8) return;
      decided = true;
      if (Math.abs(dx) > Math.abs(dy)) return; /* 横向让行 */
      dragging = true;
      document.documentElement.setAttribute('data-binge-drag', '1');
      if (window.AndroidHost && AndroidHost.bingeDrag) AndroidHost.bingeDrag('start', 0, 0);
    }
    if (!dragging) return;
    event.preventDefault();
    var now = performance.now();
    if (now > lastT) velocity = (t.clientY - lastY) / (now - lastT) * 1000;
    lastY = t.clientY;
    lastT = now;
    if (window.AndroidHost && AndroidHost.bingeDrag) AndroidHost.bingeDrag('move', dy, velocity);
  }, { passive: false });
  function end() {
    if (!dragging) return;
    dragging = false;
    if (window.AndroidHost && AndroidHost.bingeDrag) {
      AndroidHost.bingeDrag('end', lastY - startY, velocity);
    }
    setTimeout(function () {
      document.documentElement.removeAttribute('data-binge-drag');
    }, 260);
  }
  binge.addEventListener('touchend', end);
  binge.addEventListener('touchcancel', end);
}
