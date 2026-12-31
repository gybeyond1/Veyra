/* Veyra Pad 下载：详情页内选集 + 下载条「下载到」目标下拉（桌面形态），
 * 电脑/其他设备/远程需二选时才开深色浮层；任务墙与历史/收藏同一套封面卡。
 * 本机/NAS/转发/合并/远程传输逻辑与手机一致。
 */
'use strict';

var downloadsTimer = null;
var remoteJobs = new Map();
var libraryDownloadsToken = 0;
var forwardProcessing = false;
var forwardMissingNas = 0;
var forwardTicker = null;
var forwardTickBusy = false;
var nasCoverBackfill = new Set();
var detailDownloadMode = false;
var downloadOpsTasks = {};

function downloadTaskActive(task) {
  return ['queued', 'downloading', 'merging', 'running', 'pulling'].indexOf(task && task.status) >= 0;
}
function loadRemoteJobs() {
  return withTimeout(api('remote-transfer-list'), 3000).then(function (list) {
    var map = new Map();
    asArray(list).forEach(function (job) {
      if (job && job.taskId) map.set(String(job.taskId), job);
    });
    remoteJobs = map;
    return remoteJobs;
  }).catch(function () { return remoteJobs; });
}
function stopDownloadsTimer() {
  if (downloadsTimer) { clearInterval(downloadsTimer); downloadsTimer = null; }
}
function syncDownloadsTimer(tasks) {
  var remoteActive = Array.from(remoteJobs.values()).some(function (job) {
    return job && (job.status === 'running' || job.status === 'queued');
  });
  if (tasks.some(downloadTaskActive) || remoteActive) {
    if (!downloadsTimer) {
      downloadsTimer = setInterval(function () {
        if (state.route === 'library' && state.libraryTab === 'downloads') renderLibraryDownloads();
        else stopDownloadsTimer();
      }, 2000);
    }
  } else stopDownloadsTimer();
}
function downloadListSignature(phone, nas) {
  function red(t) {
    return [t.id, t.status, t.percent, t.doneCount, t.totalCount, t.nasTaskId, t.cover, t.detail]
      .map(function (v) { return v == null ? '' : v; }).join('|');
  }
  var remote = Array.from(remoteJobs.values()).map(function (j) {
    return [j.taskId, j.status, j.percent, j.serverName, j.error]
      .map(function (v) { return v == null ? '' : v; }).join('|');
  }).join(';');
  return phone.map(red).concat(nas.map(red)).join(',') + '#' + remote;
}
function renderLibraryDownloads(prefetched) {
  var token = ++libraryDownloadsToken;
  var phone = [], nas = [];
  var jobs = prefetched
    ? Promise.resolve()
    : withTimeout(api('download-list'), 4000).then(function (v) { phone = asArray(v); })
      .catch(function () { phone = []; })
      .then(function () {
        if (!state.account.loggedIn) return;
        return withTimeout(api('nas-download-list'), 4000).then(function (result) {
          nas = asArray(result.tasks);
        }).catch(function () { nas = []; }).then(function () {
          return withTimeout(api('desktop-download-list'), 4000).then(function (pc) {
            nas = nas.concat(asArray(pc.tasks));
          }).catch(function () { });
        });
      });
  if (prefetched) { phone = prefetched.phone || []; nas = prefetched.nas || []; }
  return jobs.then(loadRemoteJobs).then(function () {
    if (state.route !== 'library' || state.libraryTab !== 'downloads' || token !== libraryDownloadsToken) return;
    var list = document.getElementById('library-downloads');
    if (!list) return;
    commitDownloadList(list, phone, nas, prefetched ? { noTimer: true } : {});
  });
}
function commitDownloadList(list, phone, nas, opts) {
  opts = opts || {};
  var sig = downloadListSignature(phone, nas);
  if (!opts.force && list.dataset.sig === sig) {
    if (!opts.noTimer) syncDownloadsTimer(phone.concat(nas));
    return;
  }
  list.dataset.sig = sig;
  if (!opts.noTimer) {
    syncDownloadsTimer(phone.concat(nas));
    processForwardTasks(phone, nas);
  }
  var visiblePhone = phone.filter(inCurrentSite);
  var phoneTasks = visiblePhone.map(function (t) { return Object.assign({}, t, { kind: 'phone' }); });
  var forwardNas = new Set(phone.filter(function (t) { return t.nasTaskId; })
    .map(function (t) { return String(t.nasTaskId); }));
  var nasTasks = nas.filter(function (t) {
    return !forwardNas.has(String(t.id))
      && (!t.source || t.source === contentSource) && inCurrentSiteRemote(t);
  }).map(function (t) {
    return Object.assign({}, t, {
      kind: t.reservationPending ? 'reservation'
        : ['desktop', 'tv', 'android'].indexOf(t.kind) >= 0 ? t.kind : 'nas'
    });
  });
  state.deviceTasks = nasTasks.filter(function (t) {
    return ['desktop', 'tv', 'android'].indexOf(t.kind) >= 0;
  });
  updateDownloadBadge(phoneTasks.concat(nasTasks).filter(downloadTaskActive).length,
    phoneTasks.length + nasTasks.length);
  list.innerHTML = renderDownloadList(phoneTasks.concat(nasTasks));
  hydrateImages(list, 12);
  backfillNasCovers(nasTasks);
}
function backfillNasCovers(nasTasks) {
  nasTasks.forEach(function (t) {
    if (t.cover || !t.seriesId) return;
    var key = String(t.seriesId);
    if (nasCoverBackfill.has(key)) return;
    nasCoverBackfill.add(key);
    api('detail', { id: key }).then(function (detail) {
      nasCoverBackfill.delete(key);
      if (!detail || !detail.cover) return;
      rememberTitleCover(t.title, detail.cover);
      var img = contentEl.querySelector('[data-dl-play-nas="' + t.id + '"] img[data-cover]');
      if (img && !img.naturalWidth) {
        img.dataset.cover = detail.cover;
        delete img.dataset.loading;
        loadCoverInto(img);
      }
    }).catch(function () { nasCoverBackfill.delete(key); });
  });
}
function renderDownloadList(tasks) {
  if (!tasks.length) {
    return '<div class="empty-state"><h2>还没有下载内容</h2><p>去详情页点击「下载」吧</p></div>';
  }
  var grouped = [];
  var byTitle = new Map();
  tasks.forEach(function (t) {
    if (t.kind === 'phone') {
      var key = t.title || '';
      if (!byTitle.has(key)) byTitle.set(key, []);
      byTitle.get(key).push(t);
    } else grouped.push(t);
  });
  byTitle.forEach(function (list) {
    if (list.length === 1) { grouped.push(list[0]); return; }
    var first = Object.assign({}, list.find(function (t) { return t.status !== 'done'; }) || list[0]);
    first.totalCount = list.reduce(function (s, t) { return s + (Number(t.totalCount) || 0); }, 0);
    first.doneCount = list.reduce(function (s, t) { return s + (Number(t.doneCount) || 0); }, 0);
    var anyActive = list.some(downloadTaskActive);
    var anyReady = list.some(function (t) {
      return t.status === 'ready' || (t.status === 'failed' && (t.error || '').indexOf('合并失败') >= 0);
    });
    var anyFailed = list.some(function (t) {
      return t.status === 'failed' && (t.error || '').indexOf('合并失败') < 0;
    });
    first.status = anyActive ? 'running' : (anyReady ? 'ready' : (anyFailed ? 'failed' : 'done'));
    first.percent = list.reduce(function (s, t) { return s + (Number(t.percent) || 0); }, 0) / list.length;
    if (!anyActive && anyReady) first.detail = '已下载 ' + first.doneCount + ' 集，待合并';
    first.children = list;
    grouped.push(first);
  });
  downloadOpsTasks = {};
  grouped.forEach(function (task) {
    downloadOpsTasks[(task.kind || 'phone') + ':' + task.id] = task;
  });
  return '<div class="wall dl-wall">' + grouped.map(function (task) {
    return downloadTaskRow(task, task.kind || 'phone');
  }).join('') + '</div>';
}
function remoteJobText(job) {
  if (!job) return '';
  var name = job.serverName || '远程服务器';
  if (job.status === 'running' || job.status === 'queued') return '传输到 ' + name + ' ' + (Number(job.percent) || 0) + '%';
  if (job.status === 'done') return '已传到 ' + name;
  if (job.status === 'failed') return '传输失败：' + (job.error || '未知错误');
  if (job.status === 'canceled') return '传输已取消';
  return '';
}
function downloadStatusText(task, kind) {
  if (task.status === 'reservation_pending') return '预约下载 · 等待上线';
  if (task.status === 'reservation_failed') return '预约下载失败';
  var failedCount = asArray(task.failedEpisodes).length;
  if (task.status === 'pulling') {
    var d = task.detail || '';
    if (d.indexOf('拉取') >= 0) return d.replace(/已从 NAS /, '从 NAS ');
    return 'NAS 下载中 · 转 H.265';
  }
  if (task.status === 'merging') return '合并中';
  if (task.status === 'queued') return '排队中';
  if (task.status === 'ready') return failedCount > 0 ? '已下载 · 失败' + failedCount + '集' : '已下载 · 待合并';
  if (task.status === 'done') {
    if (kind === 'nas') return '已下载 · 已合并';
    if ((task.detail || '').indexOf('已合并') >= 0) return '已下载 · 已合并';
    return '已下载';
  }
  if (task.status === 'failed') return failedCount > 0 ? '失败 · 可重试' + failedCount + '集' : '失败';
  if (task.status === 'canceled') return '已取消';
  var detail = task.detail || '';
  if (detail.indexOf('保存') >= 0) return '保存到本机';
  var m = detail.match(/第\s*(\d+)\s*\/\s*(\d+)/);
  if (m) return '下载中 ' + m[1] + '/' + m[2];
  if (/第\s*\d+\s*集/.test(detail) && detail.indexOf('合并') >= 0) return '下载中 · 取流合并';
  if (detail.indexOf('待合并') >= 0) return '待合并';
  if (detail.indexOf('合并') >= 0) return '合并中';
  return '下载中';
}
function downloadOpsHtml(task, kind) {
  var running = downloadTaskActive(task);
  var merging = task.status === 'merging';
  var remoteKind = ['desktop', 'tv', 'android'].indexOf(kind) >= 0;
  var deviceLabel = kind === 'desktop' ? '电脑' : kind === 'tv' ? '电视' : '手机';
  var remoteJob = kind === 'phone' ? remoteJobs.get(String(task.id)) : null;
  var remoteBusy = !!(remoteJob && (remoteJob.status === 'running' || remoteJob.status === 'queued'));
  var canTransfer = kind === 'phone' && !running && !remoteBusy
    && ['done', 'ready', 'failed'].indexOf(task.status) >= 0;
  var failedList = asArray(task.failedEpisodes);
  var canRetryFailed = task.status === 'ready' || task.status === 'downloading'
    || (task.status === 'failed' && (task.error || '').indexOf('合并失败') < 0);
  var playAttr = kind === 'nas' ? 'data-dl-play-nas' : remoteKind ? 'data-dl-play-device' : 'data-dl-play';
  var playHint = kind === 'nas' ? '播放 NAS 成品' : remoteKind ? '播放' + deviceLabel + '成品' : '播放成品';
  var btns = [];
  if (kind === 'reservation') {
    if (task.status === 'reservation_pending') {
      btns.push('<button type="button" class="dl-op danger" data-dl-reserve-cancel="'
        + esc(task.seriesId || '') + '" data-dl-reserve-source="'
        + esc(task.source || 'hongguo') + '">取消预约下载</button>');
    }
    return '<div class="dl-ops">' + btns.join('') + '</div>';
  }
  btns.push('<button type="button" class="dl-op primary" ' + playAttr + '="' + esc(task.id) + '">' + playHint + '</button>');
  if (canTransfer) btns.push('<button type="button" class="dl-op" data-dl-transfer="' + esc(task.id)
    + '">'
    + (remoteJob && remoteJob.status === 'failed' ? '重传到服务器' : '传到服务器') + '</button>');
  if (remoteBusy) btns.push('<button type="button" class="dl-op" data-dl-transfer-cancel="'
    + esc(remoteJob.id) + '">取消传输</button>');
  if (!running && !remoteKind && (task.status === 'ready'
    || ((task.status === 'failed' || task.status === 'done') && (task.error || '').indexOf('合并失败') >= 0))) {
    btns.push('<button type="button" class="dl-op" data-dl-merge="' + kind + '" data-dl-id="'
      + esc(task.id) + '">合并</button>');
  }
  if (!running && kind === 'nas' && canRetryFailed && failedList.length > 0) {
    btns.push('<button type="button" class="dl-op" data-dl-retry-failed="nas" data-dl-id="'
      + esc(task.id) + '">重试失败' + failedList.length + '集</button>');
  }
  if (!running && kind === 'phone' && (task.status === 'failed' || task.status === 'canceled')
    && (task.error || '').indexOf('合并失败') < 0) {
    btns.push('<button type="button" class="dl-op" data-dl-retry="phone" data-dl-id="'
      + esc(task.id) + '">重试</button>');
  }
  if (running && !merging) {
    btns.push('<button type="button" class="dl-op" data-dl-cancel="' + kind + '" data-dl-id="'
      + esc(task.id) + '" data-dl-nas="' + esc(task.nasTaskId || '') + '">取消下载</button>');
  }
  if (!running && !remoteKind) {
    btns.push('<button type="button" class="dl-op danger" data-dl-delete="' + kind + '" data-dl-id="'
      + esc(task.id) + '"'
      + (task.children && task.children.length > 1
        ? ' data-dl-siblings="' + esc(task.children.map(function (c) { return c.id; }).join(',')) + '"' : '')
      + '>删除</button>');
  }
  var output = task.output && (task.output.indexOf('content://') === 0 || task.output.indexOf('file://') === 0)
    ? '已保存到系统下载目录' : task.output || '';
  var failedInfo = failedList.length > 0
    ? '<button type="button" class="dl-op" data-dl-copy="' + esc(task.id) + '" data-dl-log="'
      + esc('失败集: ' + failedList.map(function (f) {
        return '第' + f.index + '集(' + (f.error || '') + ')';
      }).join('；')) + '">复制失败明细（' + failedList.length + ' 集）</button>' : '';
  var errLog = task.error || task.debug || '';
  var errBlock = errLog
    ? '<button type="button" class="dl-op" data-dl-copy="' + esc(task.id) + '" data-dl-log="'
      + esc(errLog.replace(/\n/g, '\\n')) + '">复制错误日志</button>'
      + '<p class="dl-ops-error">' + esc(String(task.error || '').split('\n').slice(0, 4).join('\n')) + '</p>' : '';
  if (failedInfo) btns.push(failedInfo);
  if (errBlock) btns.push(errBlock);
  return (output ? '<p class="pop-note">' + esc(output) + '</p>' : '')
    + '<div class="dl-ops">' + btns.join('') + '</div>';
}
function openDownloadOps(key) {
  var task = downloadOpsTasks[key];
  if (!task) return;
  var kind = task.kind || 'phone';
  openPop('dl-ops', popHead(task.title || '未知剧集',
    downloadStatusText(task, kind) + ' · ' + (task.doneCount || 0) + '/'
    + (task.totalCount || 0) + ' 集')
    + downloadOpsHtml(task, kind), { narrow: true });
}
function downloadTaskRow(task, kind) {
  var running = downloadTaskActive(task);
  var remoteKind = ['desktop', 'tv', 'android'].indexOf(kind) >= 0;
  var deviceLabel = kind === 'desktop' ? '电脑' : kind === 'tv' ? '电视' : '手机';
  var badge = kind === 'reservation' ? (task.downloadTargetName || '预约下载') : kind === 'nas' ? 'NAS'
    : remoteKind ? deviceLabel + ' · ' + (task.deviceName || '在线') : '本机';
  var remoteJob = kind === 'phone' ? remoteJobs.get(String(task.id)) : null;
  var remoteText = remoteJobText(remoteJob);
  var failedList = asArray(task.failedEpisodes);
  var srcNote = task.detail && task.detail.indexOf('（') >= 0
    ? ((task.detail.match(/（([^）]*)）/) || [])[1] || '') : '';
  var speed = task.speed || task.speedText || '';
  var info = kind === 'reservation' ? (task.detail || downloadStatusText(task, kind))
    : [downloadStatusText(task, kind),
    (task.doneCount || 0) + '/' + (task.totalCount || 0) + ' 集',
    failedList.length ? failedList.length + ' 集失败' : '',
    srcNote, speed ? String(speed) : '', remoteText,
    Math.round(Number(task.percent) || 0) + '%'].filter(Boolean).join(' · ');
  var playAttr = kind === 'nas' ? 'data-dl-play-nas' : remoteKind ? 'data-dl-play-device' : 'data-dl-play';
  var playHint = kind === 'nas' ? '播放 NAS 成品' : remoteKind ? '播放' + deviceLabel + '成品' : '播放成品';
  var pct = Math.max(0, Math.min(100, Number(task.percent) || 0));
  /* 桌面语义：只有成品可点封面播放；未完成点卡开操作浮层，不误触播放 */
  var playable = remoteKind ? Boolean(task.url)
    : task.status === 'done' || task.status === 'ready';
  var cardAttr = playable ? playAttr + '="' + esc(task.id) + '"'
    : 'data-dl-ops="' + kind + ':' + esc(task.id) + '"';
  return '<div class="lib-card dl-card" data-dl-card="' + kind + ':' + esc(task.id) + '">'
    + '<button type="button" class="film-card" ' + cardAttr
    + '" aria-label="' + (playable ? playHint : '查看下载操作') + '《' + esc(task.title || '未知剧集') + '》">'
    + '<span class="poster loading"><span class="poster-letter">'
    + esc(String(task.title || '影').slice(0, 1)) + '</span>'
    + '<img data-cover="' + esc(coverFor(task)) + '" alt="">'
    + '<span class="poster-badge dl-status' + (running ? ' is-running' : '') + '">'
    + esc(downloadStatusText(task, kind)) + '</span>'
    + '<span class="dl-source-badge">' + esc(badge) + '</span>'
    + (pct < 100 ? '<span class="poster-progress"><i style="width:' + pct + '%"></i></span>' : '')
    + '</span><span class="film-title">' + esc(task.title || '未知剧集') + '</span>'
    + '<span class="film-info">' + esc(info) + '</span></button>'
    + '<button type="button" class="dl-ops-btn" data-dl-ops="' + kind + ':' + esc(task.id)
    + '" aria-label="更多操作">···</button></div>';
}
function refreshCurrentDownloads() {
  if (state.route === 'library' && state.libraryTab === 'downloads') renderLibraryDownloads();
}
function removeDownloadRow(kind, id) {
  var card = document.querySelector('[data-dl-card="' + kind + ':' + id + '"]');
  if (card) card.remove();
}
function showMergeInProgress(id) {
  var card = document.querySelector('[data-dl-card$=":' + id + '"]');
  if (card) {
    var status = card.querySelector('.dl-status');
    if (status) { status.textContent = '合并中'; status.classList.add('is-running'); }
    var track = card.querySelector('.poster-progress i');
    if (track) track.style.width = '0%';
  }
  if (!downloadsTimer && state.route === 'library' && state.libraryTab === 'downloads') {
    downloadsTimer = setInterval(function () {
      if (state.route === 'library' && state.libraryTab === 'downloads') renderLibraryDownloads();
      else stopDownloadsTimer();
    }, 1500);
  }
}

/* ---------- NAS 转发（私密+后端转发：NAS 下+转码，本机逐集拉回合并） ---------- */
function forwardFail(fwd, error) {
  forwardProcessing = true;
  return api('download-forward-fail', { id: fwd.id, error: error })
    .catch(function () { })
    .then(function () {
      forwardProcessing = false;
      refreshCurrentDownloads();
    });
}
function forwardMerge(fwd, skipSeqs) {
  if (forwardProcessing) return Promise.resolve(false);
  forwardProcessing = true;
  var chain = Promise.resolve();
  if (skipSeqs && skipSeqs.length) {
    chain = chain.then(function () {
      return api('download-forward-partial', { id: fwd.id, missing: skipSeqs }).catch(function () { });
    });
  }
  return chain.then(function () {
    return api('nas-download-cancel', { id: fwd.nasTaskId }).catch(function () { });
  }).then(function () {
    return api('download-merge', { id: fwd.id });
  }).then(function () {
    return true;
  }).catch(function (error) {
    toast('合并失败：' + error.message, true);
    return false;
  }).then(function (ok) {
    forwardProcessing = false;
    refreshCurrentDownloads();
    return ok;
  });
}
function processForwardTasks(phoneTasks, nasTasks) {
  if (forwardProcessing) return Promise.resolve(0);
  var fwd = asArray(phoneTasks).find(function (t) { return t.status === 'pulling' && t.nasTaskId; });
  if (!fwd) return Promise.resolve(0);
  var nas = asArray(nasTasks).find(function (t) { return String(t.id) === String(fwd.nasTaskId); });
  if (!nas) {
    if (++forwardMissingNas >= 6) {
      forwardMissingNas = 0;
      return forwardFail(fwd, 'NAS 任务不存在或已被删除').then(function () { return 0; });
    }
    return Promise.resolve(0);
  }
  forwardMissingNas = 0;
  if (nas.status === 'failed' || nas.status === 'canceled') {
    return forwardFail(fwd, nas.error || 'NAS 下载失败').then(function () { return 0; });
  }
  var eps = asArray(fwd.episodes);
  if (!eps.length) return Promise.resolve(0);
  function seqAt(i) { return Number(eps[i] && eps[i].index) || (i + 1); }
  var pulled = new Set(asArray(fwd.pulled).map(Number));
  var wantMerge = fwd.mergeAfterDownload !== false;
  if (pulled.size >= eps.length) {
    if (!wantMerge) return Promise.resolve(0);
    return forwardMerge(fwd, null).then(function () { return 0; });
  }
  forwardProcessing = true;
  var fetched = 0;
  var ready = new Set();
  return api('nas-download-episodes', { id: fwd.nasTaskId }).then(function (info) {
    ready = new Set(asArray(info && info.episodes)
      .filter(function (e) { return e && e.done; })
      .map(function (e) { return Number(e.index); }));
    var chain = Promise.resolve();
    eps.forEach(function (_, i) {
      var seq = seqAt(i);
      if (!ready.has(seq) || pulled.has(seq)) return;
      chain = chain.then(function () {
        return api('download-forward-pull', {
          id: fwd.id, index: i + 1, episode: seq, nasTaskId: fwd.nasTaskId
        }).then(function () {
          pulled.add(seq);
          fetched += 1;
        });
      });
    });
    return chain;
  }).catch(function () {
    /* 拉取中断：下一轮按 Range 续传 */
  }).then(function () {
    forwardProcessing = false;
    var remaining = eps.map(function (_, i) { return seqAt(i); })
      .filter(function (seq) { return !pulled.has(seq); });
    var nasSettled = nas.status === 'ready' || nas.status === 'done';
    if (nasSettled && remaining.length
      && !remaining.some(function (seq) { return ready.has(seq); })) {
      if (pulled.size > 0) {
        if (!wantMerge) {
          return api('download-forward-partial', { id: fwd.id, missing: remaining })
            .catch(function () { }).then(function () { refreshCurrentDownloads(); return fetched; });
        }
        toast('NAS 有 ' + remaining.length + ' 集未完成，先合并已拉取的 ' + pulled.size + ' 集');
        return forwardMerge(fwd, remaining).then(function () { return fetched; });
      }
      return forwardFail(fwd, 'NAS 端 ' + eps.length + ' 集全部未完成，无一集可拉取')
        .then(function () { return fetched; });
    }
    if (!fetched) return 0;
    if (pulled.size >= eps.length) {
      if (!wantMerge) { refreshCurrentDownloads(); return fetched; }
      toast('已从 NAS 拉取全部 ' + eps.length + ' 集，开始合并');
      return forwardMerge(fwd, null).then(function () { return fetched; });
    }
    refreshCurrentDownloads();
    return fetched;
  });
}
function forwardTick() {
  if (forwardTickBusy || forwardProcessing) return;
  if (!state.account || !state.account.loggedIn) return;
  forwardTickBusy = true;
  api('download-list').then(function (phoneRaw) {
    var phone = asArray(phoneRaw);
    if (!phone.some(function (t) { return t.status === 'pulling' && t.nasTaskId; })) return;
    return api('nas-download-list').then(function (result) {
      return processForwardTasks(phone, asArray(result.tasks));
    }).catch(function () { });
  }).catch(function () { }).then(function () { forwardTickBusy = false; });
}
function ensureForwardTicker() {
  if (forwardTicker) return;
  forwardTicker = setInterval(forwardTick, 4000);
}
setTimeout(ensureForwardTicker, 5000);

/* ---------- 下载发起浮层 ---------- */
var downloadMode = null; /* device | device-manage | remote | parsing | reserve（二选浮层） */
/* 374 预约下载全集 + 两勾选（下载完合并 / 合并完删除分集，后者依赖前者） */
var downloadReservation = false;
var dlMergeAfter = false;
var dlDeleteAfterMerge = false;
function dlMergeFlags() {
  return { mergeAfterDownload: !!dlMergeAfter,
    deleteEpisodesAfterMerge: !!(dlMergeAfter && dlDeleteAfterMerge) };
}
function dlMergeChoiceHtml(note) {
  return '<div class="dl-merge-choice">'
    + (note ? '<p class="dl-merge-note">' + esc(note) + '</p>' : '')
    + '<label class="dl-merge-row"><input type="checkbox" data-dl-merge-after="1"'
    + (dlMergeAfter ? ' checked' : '') + '><span>下载完合并</span></label>'
    + '<label class="dl-merge-row' + (dlMergeAfter ? '' : ' disabled')
    + '"><input type="checkbox" data-dl-delete-after="1"'
    + (dlDeleteAfterMerge ? ' checked' : '') + (dlMergeAfter ? '' : ' disabled')
    + '><span>合并完删除分集</span></label></div>';
}
var downloadTargetChoice = 'phone';
var downloadSelection = new Set();
var downloadParsing = false;
var targetDevices = null;
var targetDeviceKind = 'device';
var manageDeviceId = '';

function toggleDetailDownload() {
  if (!state.detail) return;
  var episodes = asArray(state.detail.episodes);
  /* 374 未上线下载按钮可点：预约下载全集不选集，直接选目标 */
  if (!episodes.length) {
    if (privateMode()) { toast('该内容暂无可选集', true); return; }
    downloadReservation = true;
    if (remoteServers === null) loadRemoteServers(true).catch(function () { });
    if (state.account.loggedIn) {
      api('refresh-account').then(function (fresh) {
        if (fresh && fresh.role) setAccount(fresh);
        if (downloadMode === 'reserve') renderDownloadSheet();
      }).catch(function () { });
    }
    showDownloadSheet('reserve');
    return;
  }
  downloadReservation = false;
  detailDownloadMode = !detailDownloadMode;
  if (detailDownloadMode) {
    if (remoteServers === null) loadRemoteServers(true).catch(function () { });
    if (downloadTargetChoice === 'nas' && state.account.role !== 'admin') {
      downloadTargetChoice = 'phone';
    }
    downloadSelection.clear();
    if (state.account.loggedIn) {
      api('refresh-account').then(function (fresh) {
        if (fresh && fresh.role) setAccount(fresh);
      }).catch(function () { });
    }
  }
  renderDetail();
  var sec = document.getElementById('detail-episodes');
  if (detailDownloadMode && sec) sec.scrollIntoView({ block: 'nearest' });
}
function exitDetailDownloadMode() {
  if (!detailDownloadMode) return;
  detailDownloadMode = false;
  downloadSelection.clear();
  if (state.route === 'detail') renderDetail();
}
function downloadTargetOptions() {
  var isAdmin = state.account.role === 'admin';
  var opts = [
    ['phone', '本机', false],
    ['nas', isAdmin ? 'NAS' : 'NAS（仅管理员）', !isAdmin],
    ['desktop', '电脑', false],
    ['device', '其他设备', false],
    ['remote', '远程服务器', false]
  ];
  if (privateMode()) opts.push(['phone-debug', '本机（调试）', false]);
  return opts.map(function (o) {
    return '<option value="' + o[0] + '"'
      + (downloadTargetChoice === o[0] ? ' selected' : '')
      + (o[2] ? ' disabled' : '') + '>' + o[1] + '</option>';
  }).join('');
}
function showDownloadSheet(mode) {
  if (!state.detail) return;
  if (!downloadReservation && !downloadSelection.size) { toast('请先选择集数', true); return; }
  downloadMode = mode || 'parsing';
  downloadParsing = false;
  document.getElementById('download-title').textContent = downloadReservation
    ? '预约下载《' + (state.detail.title || '') + '》· 全集'
    : '下载《' + (state.detail.title || '') + '》· 已选 ' + downloadSelection.size + ' 集';
  document.getElementById('download-overlay').hidden = false;
  updateBackEnabled();
  renderDownloadSheet();
}
/* 下载条「开始下载」：按目标下拉直达；需二选（设备/远程）才开浮层 */
function startDownloadFromBar() {
  if (!downloadSelection.size) { toast('请先选择集数', true); return; }
  var choice = downloadTargetChoice || 'phone';
  if (choice === 'desktop' || choice === 'device') {
    targetDeviceKind = choice;
    showDownloadSheet('parsing');
    document.getElementById('download-sheet').innerHTML =
      '<p class="dl-parsing">正在读取设备列表…</p>';
    openDevicePicker();
    return;
  }
  if (choice === 'remote') {
    loadRemoteServers(false).then(function (list) {
      if (!list.length) {
        toast('还没有远程服务器，先去设置里添加', true);
        renderRemotesPop();
        return;
      }
      showDownloadSheet('remote');
    });
    return;
  }
  showDownloadSheet('parsing');
  submitDownloadTo(choice);
}
function hideDownloadSheet() {
  document.getElementById('download-overlay').hidden = true;
  downloadParsing = false;
  updateBackEnabled();
}
function renderDownloadSheet() {
  var sheet = document.getElementById('download-sheet');
  if (!sheet) return;
  if (downloadMode === 'parsing') {
    sheet.innerHTML = '<p class="dl-parsing">正在解析播放地址…<br><small>需要逐集解析，请稍候</small></p>';
    return;
  }
  if (downloadMode === 'reserve') {
    var isAdmin = state.account.role === 'admin';
    var opts = [
      ['phone', '下载到本机', ''], ['nas', '下载到 NAS', isAdmin ? '' : '仅管理员可用'],
      ['desktop', '下载到电脑', ''], ['device', '下载到其他设备', ''],
      ['remote', '下载到远程服务器', '']
    ];
    sheet.innerHTML = '<p class="dl-reserve-note">预约下载全集 · 上线后自动下载'
      + '（后端每小时监控，需保持后端在线）</p>'
      + '<div class="dl-targets" style="grid-template-columns:1fr">'
      + opts.map(function (o) {
        return '<button type="button" class="dl-target" data-dl-reserve-pick="' + o[0] + '"'
          + (o[0] === 'nas' && !isAdmin ? ' disabled' : '') + '><strong>' + o[1] + '</strong>'
          + (o[2] ? '<small>' + o[2] + '</small>' : '') + '</button>';
      }).join('') + '</div>'
      + dlMergeChoiceHtml('远程服务器不支持合并勾选（内部合并后上传）')
      + '<div class="pop-buttons"><button type="button" class="btn-secondary" data-dl-back="1">取消</button></div>';
    return;
  }
  if (downloadMode === 'device') {
    /* 374 电视剔除：TV/老 TV 不出现下载目标 */
    var list = asArray(targetDevices).filter(function (d) {
      return targetDeviceKind === 'desktop'
        ? String(d.platform) === 'desktop'
        : (String(d.platform) !== 'desktop' && String(d.platform) !== 'tv');
    });
    sheet.innerHTML = (list.length
      ? '<div class="dl-targets" style="grid-template-columns:1fr">' + list.map(function (d) {
        return '<div class="dl-device-row">'
          + '<button type="button" class="dl-target" data-dl-device="' + esc(d.id) + '"><strong>'
          + esc(d.name || '未命名设备')
          + (d.platform === 'desktop' ? (d.os === 'linux' ? ' · Linux' : d.os === 'win32' ? ' · Windows' : ' · 电脑') : '')
          + '</strong><small>'
          + (d.online ? '在线' : '离线 · 上线后自动开始') + '</small></button>'
          + '<button type="button" class="dl-device-menu" data-dl-device-menu="' + esc(d.id)
          + '" aria-label="管理这台设备">⋯</button></div>';
      }).join('') + '</div>'
      : '<p class="dl-parsing">没有在线的' + (targetDeviceKind === 'desktop' ? '电脑' : '其他设备')
        + '<br><small>在另一端登录同一账号并保持在线</small></p>')
      + '<div class="pop-buttons"><button type="button" class="btn-secondary" data-dl-back="1">取消</button></div>';
    return;
  }
  if (downloadMode === 'device-manage') {
    var d = asArray(targetDevices).find(function (item) {
      return String(item.id) === String(manageDeviceId);
    }) || {};
    sheet.innerHTML = '<h3 style="margin:0 0 4px;font-size:18px">' + esc(d.name || '未命名设备') + '</h3>'
      + '<p class="pop-note">' + esc(d.model || '') + (d.online ? ' · 在线' : ' · 离线') + '</p>'
      + '<label class="field-label" for="dl-device-name">设备名</label>'
      + '<input id="dl-device-name" class="field-input" type="text" maxlength="24" value="'
      + esc(d.name || '') + '" autocomplete="off">'
      + '<div class="pop-buttons">'
      + '<button type="button" class="btn-primary" data-dl-rename="1">保存名字</button></div>'
      + '<div class="dl-danger-block"><strong>移除这台设备</strong>'
      + '<p>移除后它会退出登录，重新登录前收不到任何下载指令。需要输入验证器里的 6 位动态码。</p>'
      + '<label class="field-label" for="dl-device-code">动态码</label>'
      + '<input id="dl-device-code" class="field-input" type="text" inputmode="numeric" maxlength="6" placeholder="000000" autocomplete="off">'
      + '<div class="pop-buttons"><button type="button" class="btn-danger" data-dl-revoke="1">移除设备</button></div></div>';
    return;
  }
  if (downloadMode === 'remote') {
    var servers = asArray(remoteServers);
    sheet.innerHTML = '<p class="dl-merge-note">远程服务器不支持合并勾选（内部合并后上传）</p>'
      + '<div class="dl-targets">' + servers.map(function (s) {
      return '<button type="button" class="dl-target" data-dl-remote="' + esc(s.id) + '"><strong>'
        + esc(s.name) + '</strong><small>' + esc(s.typeName || remoteTypeName(s.type))
        + ' · ' + esc(s.address || '') + '</small></button>';
    }).join('') + '</div>'
      + '<div class="pop-buttons"><button type="button" class="btn-secondary" data-dl-back="1">取消</button></div>';
    return;
  }
  sheet.innerHTML = '<p class="dl-parsing">正在解析播放地址…</p>';
}
function syncDownloadSheetSelection() {
  var episodes = asArray(state.detail && state.detail.episodes);
  var total = episodes.length;
  var checked = 0;
  episodes.forEach(function (ep) {
    if (downloadSelection.has(Number(ep.number) || 0)) checked++;
  });
  if (detailDownloadMode && state.route === 'detail') paintEpisodeSection();
}
function openDevicePicker() {
  return api('download-targets').then(function (data) {
    targetDevices = asArray(data && data.devices);
    downloadMode = 'device';
    renderDownloadSheet();
  }).catch(function (error) {
    toast(error.message || '读取设备列表失败', true);
  });
}
function resolveEpisodesForDownload(episodes) {
  var resolved = [];
  var detailEpisodes = asArray(state.detail.episodes);
  var jobs = [];
  episodes.forEach(function (n) {
    if (privateMode()) {
      jobs.push({ n: n, p: api('episode', { id: state.detail.id, episode: n }) });
      return;
    }
    var meta = detailEpisodes.find(function (ep) { return Number(ep.number) === n; });
    if (meta && meta.url) { resolved.push({ index: n, url: meta.url, key: '' }); return; }
    jobs.push({ n: n, p: api('episode', { id: state.detail.id, episode: n }) });
  });
  var chain = Promise.resolve();
  jobs.forEach(function (job) {
    chain = chain.then(function () {
      return job.p.then(function (data) {
        var source = String((data && data.source) || '');
        if (!/^https?:\/\//i.test(source)) {
          throw new Error('第 ' + job.n + ' 集没有拿到有效的播放地址（'
            + (source.slice(0, 40) || '为空') + '），请稍后重试');
        }
        resolved.push({ index: job.n, url: source, key: data.key || '' });
      }, function (error) {
        throw new Error('第 ' + job.n + ' 集播放地址解析失败：' + (error.message || '未知错误'));
      });
    });
  });
  return chain.then(function () {
    if (!resolved.length) throw new Error('没有可下载的分集');
    var bad = resolved.find(function (r) { return !/^https?:\/\//i.test(String(r.url || '')); });
    if (bad) throw new Error('第 ' + bad.index + ' 集播放地址无效，已取消提交');
    resolved.sort(function (a, b) { return a.index - b.index; });
    return resolved;
  });
}
function startNasForwardDownload(episodes) {
  var detail = state.detail || {};
  var seriesId = String(detail.seriesId || detail.id || '');
  if (!seriesId) return Promise.reject(new Error('缺少剧集 id，无法提交 NAS 下载'));
  return api('nas-download-start', {
    source: 'huangguo', site: currentSiteId(), title: detail.title,
    seriesId: seriesId, episodes: episodes, cover: detail.cover || ''
  }).then(function (created) {
    var nasTaskId = String((created && created.task && created.task.id) || (created && created.id) || '');
    if (!nasTaskId) throw new Error('NAS 未返回任务 id，请确认后端已更新');
    return api('download-forward-prepare', Object.assign({
      title: detail.title,
      episodes: asArray(episodes).map(Number).filter(function (n) { return n > 0; }),
      nasTaskId: nasTaskId
    }, dlMergeFlags())).then(function () { return nasTaskId; });
  });
}
/* 374 预约下载提交：全集不选集，目标交给后端每小时监控上线后下发 */
function submitReservationDownload(target, remoteId) {
  if (!state.account.loggedIn) {
    toast('预约下载需要登录并连接后端（后端每小时监控上线）', true); return;
  }
  var detail = state.detail || {};
  var dlTarget = null;
  if (target === 'phone') dlTarget = { kind: 'self' };
  else if (target === 'nas') dlTarget = { kind: 'nas' };
  else if (target === 'device') dlTarget = { kind: 'device', deviceId: String(remoteId || '') };
  else if (target === 'remote') dlTarget = { kind: 'storage', storageLocalId: String(remoteId || '') };
  if (!dlTarget) return;
  var flags = target === 'remote'
    ? { mergeAfterDownload: false, deleteEpisodesAfterMerge: false } : dlMergeFlags();
  var meta = typeof reservationMeta === 'function' ? reservationMeta(detail) : {};
  api('reservation-download', Object.assign({
    id: String(detail.seriesId || detail.id || ''), source: contentSource,
    title: detail.title || '', cover: detail.cover || '', target: dlTarget
  }, meta, flags)).then(function (result) {
    if (result && result.items) state.reservationItems = mergeReservationItems(result.items);
    if (typeof setReserved === 'function') setReserved(String(detail.id), contentSource, true);
    hideDownloadSheet();
    nativeToast((result && result.message) || '已预约下载全集，上线后自动下载');
  }).catch(function (error) {
    toast('预约下载失败：' + error.message, true);
  });
}
function submitDownloadTo(target, remoteId) {
  if (downloadParsing) return;
  if (downloadReservation) { submitReservationDownload(target, remoteId); return; }
  var precheck = Promise.resolve();
  if (target === 'nas') {
    if (!state.account.loggedIn) { toast('请先登录账号', true); return; }
    precheck = api('refresh-account').then(function (fresh) {
      if (fresh && fresh.role) setAccount(fresh);
    }).catch(function () { });
  }
  precheck.then(function () {
    if (target === 'nas' && state.account.role !== 'admin') {
      toast('仅管理员可下载到 NAS', true);
      return;
    }
    if (target === 'remote' && !remoteId) { toast('请选择要传到哪台服务器', true); return; }
    var episodes = asArray(state.detail.episodes)
      .map(function (ep) { return Number(ep.number) || 0; })
      .filter(function (n) { return downloadSelection.has(n); });
    if (!episodes.length) { toast('请先选择集数', true); return; }
    downloadParsing = true;
    downloadMode = 'parsing';
    renderDownloadSheet();
    var work;
    if (target === 'device') {
      var sourceNow = String(state.detail.source || contentSource) === 'huangguo' ? 'huangguo' : 'hongguo';
      work = api('download-dispatch', Object.assign({
        source: sourceNow, title: state.detail.title,
        seriesId: String(state.detail.seriesId || state.detail.id),
        cover: state.detail.cover || '', episodes: episodes,
        kind: 'device', deviceId: String(remoteId || '')
      }, dlMergeFlags())).then(function () {
        hideDownloadSheet(); exitDetailDownloadMode();
        nativeToast('已推送到设备，马上开始下载');
      });
    } else if (target === 'nas') {
      work = api('nas-download-start', Object.assign({
        source: contentSource, site: privateMode() ? currentSiteId() : '', title: state.detail.title,
        seriesId: String(state.detail.seriesId || state.detail.id),
        episodes: episodes, cover: state.detail.cover || ''
      }, dlMergeFlags())).then(function () {
        nativeToast('已提交 NAS 下载任务（' + episodes.length + ' 集）');
        hideDownloadSheet(); exitDetailDownloadMode();
      });
    } else {
      var src = String((state.detail && state.detail.source) || '');
      var srcReady = (src === 'huangguo' || src === 'hongguo')
        ? Promise.resolve(src)
        : api('content-status').then(function (fresh) {
          return fresh && fresh.source ? fresh.source : contentSource;
        }).catch(function () { return contentSource; });
      work = srcReady.then(function (sourceNow2) {
        if (sourceNow2 !== 'huangguo' && sourceNow2 !== 'hongguo') sourceNow2 = contentSource;
        return api('get-proxy-mode').then(function (pmv) {
          return pmv == null || pmv === '' ? (Number(state.proxyMode) || 3) : (Number(pmv) || 3);
        }).catch(function () { return Number(state.proxyMode) || 3; })
          .then(function (proxyModeNow) {
            var debug = target === 'phone-debug';
            var targetRemote = target === 'remote' ? String(remoteId || '') : '';
            if (sourceNow2 === 'huangguo' && proxyModeNow === 3 && !debug && !targetRemote) {
              if (!state.account.loggedIn) throw new Error('转发模式需要登录账号（NAS 按账号隔离任务）');
              return startNasForwardDownload(episodes).then(function () {
                nativeToast('已提交 NAS 下载 ' + episodes.length + ' 集（下完自动转 H.265），完成后自动拉到本机');
                refreshCurrentDownloads();
                hideDownloadSheet(); exitDetailDownloadMode();
              });
            }
            return resolveEpisodesForDownload(episodes).then(function (resolved) {
              return api('download-start', Object.assign({
                source: sourceNow2, title: state.detail.title, episodes: resolved,
                debug: debug, cover: state.detail.cover || '', remoteId: targetRemote
              }, (debug || targetRemote)
                ? { mergeAfterDownload: false, deleteEpisodesAfterMerge: false }
                : dlMergeFlags())).then(function () {
                if (debug) {
                  toast('调试模式已开始（' + resolved.length + ' 集）：分片下完后会导出调试包到 Download/Veyra/' + state.detail.title);
                } else if (targetRemote) {
                  nativeToast('已开始下载 ' + resolved.length + ' 集，完成后自动传到服务器');
                } else {
                  nativeToast('已开始下载 ' + resolved.length + ' 集');
                }
                hideDownloadSheet(); exitDetailDownloadMode();
              });
            });
          });
      });
    }
    work.catch(function (error) {
      downloadParsing = false;
      hideDownloadSheet();
      toast((target === 'nas' ? '提交失败' : '下载失败') + '：' + error.message, true);
    });
  });
}
