/* Veyra Pad 设置：头像点开的 760 深色模态长页（桌面形态），分组面板卡 +
 * 左说明右控件行式排布；改密码/内容源/远程表单/设备管理行内展开，
 * 不再叠二级浮层。功能与手机一致（账号/设备/取址/内容与网络/远程/外观/关于）。
 */
'use strict';

/* ---------- 动态浮层基础设施 ---------- */
var popStack = [];
function openPop(id, html, opts) {
  opts = opts || {};
  var existing = document.getElementById('pop-' + id);
  if (existing) {
    existing.querySelector('.pop-panel').innerHTML = html;
    return existing;
  }
  var scrim = document.createElement('div');
  scrim.id = 'pop-' + id;
  scrim.className = 'pop-scrim dynamic';
  scrim.innerHTML = '<div class="pop-panel' + (opts.wide ? ' pop-wide' : '')
    + (opts.narrow ? ' pop-narrow' : '') + (opts.className ? ' ' + opts.className : '')
    + '" role="dialog" aria-modal="true">' + html + '</div>';
  document.getElementById('app').appendChild(scrim);
  popStack.push(id);
  scrim.addEventListener('pointerdown', function (event) {
    if (event.target === scrim && opts.dismiss !== false) closePop(id);
  });
  updateBackEnabled();
  return scrim;
}
function closePop(id) {
  var el = document.getElementById('pop-' + id);
  if (el) el.remove();
  popStack = popStack.filter(function (x) { return x !== id; });
  updateBackEnabled();
  if (id !== 'settings' && document.getElementById('pop-settings')
    && typeof refreshSettingsSections === 'function') refreshSettingsSections();
}
function closeAllPops() {
  popStack.slice().forEach(closePop);
}
function closeTopPop() {
  if (!popStack.length) return false;
  closePop(popStack[popStack.length - 1]);
  return true;
}
function popHead(title, sub) {
  return '<div class="pop-head"><div><h2>' + esc(title) + '</h2>'
    + (sub ? '<p>' + esc(sub) + '</p>' : '') + '</div>'
    + '<button type="button" class="pop-close" data-pop-close="1" aria-label="关闭">✕</button></div>';
}

/* 设置行内展开层（改密码/远程表单/设备管理/崩溃日志）：
 * 侧滑返回先收展开层，再退设置模态本身。 */
function collapseSettingsInline() {
  var slots = document.querySelectorAll('#pop-settings .settings-inline:not([hidden])');
  if (!slots.length) return false;
  slots.forEach(function (el) { el.hidden = true; el.innerHTML = ''; });
  return true;
}

/* ---------- 远程服务器状态（下载文件也用） ---------- */
var remoteServers = null;
var remoteServersPromise = null;
var remoteEditingId = null;
var remoteFormType = 'smb';
function remoteTypeName(type) {
  return { smb: 'SMB', webdav: 'WebDAV', ftp: 'FTP' }[String(type || 'smb').toLowerCase()] || 'SMB';
}
function loadRemoteServers(force) {
  if (remoteServers !== null && !force) return Promise.resolve(remoteServers);
  if (remoteServersPromise && !force) return remoteServersPromise;
  remoteServersPromise = api('remote-list').then(function (list) {
    remoteServers = asArray(list);
    return remoteServers;
  }).catch(function () {
    remoteServers = [];
    return remoteServers;
  }).then(function (v) { remoteServersPromise = null; return v; });
  return remoteServersPromise;
}
window.hgRemotesRestored = function () {
  remoteServers = null;
  if (document.getElementById('pop-remotes') && !document.getElementById('remote-form')) {
    renderRemotesPop();
  }
  if (document.getElementById('pop-settings')) refreshSettingsSections();
};

/* ---------- 设置：桌面式单列模态长页（六类全保留 + 设备管理收进） ---------- */
function settingsSection(id, title, sub, body) {
  return '<section class="settings-group" id="set-' + id + '"><h3>' + esc(title) + '</h3>'
    + (sub ? '<p class="settings-group-sub">' + esc(sub) + '</p>' : '')
    + '<div id="set-' + id + '-body">' + body + '</div></section>';
}
function devicesBodyHtml() {
  return '<div id="settings-devices"><p class="pop-note">加载中…</p></div>';
}
function initDevicesBody() {
  var box = document.getElementById('settings-devices');
  if (!box) return;
  api('download-targets').then(function (data) {
    var list = asArray(data && data.devices);
    targetDevices = list;
    if (!document.getElementById('settings-devices')) return;
    if (!list.length) {
      box.innerHTML = '<p class="pop-note">还没有其他设备。在另一端登录同一账号后会出现在这里。</p>';
      return;
    }
    box.innerHTML = '<div class="settings-list">' + list.map(function (d) {
      return '<div class="settings-entry static"><span class="settings-entry-main"><strong>'
        + esc(d.name || '未命名设备') + '</strong><small>'
        + esc(d.platform || '') + (d.online ? ' · 在线' : ' · 离线') + '</small></span>'
        + '<button type="button" class="dl-btn" data-set-device-manage="' + esc(d.id) + '">管理</button></div>'
        + '<div class="settings-inline" id="set-device-slot-' + esc(d.id) + '" hidden></div>';
    }).join('') + '</div>';
  }).catch(function (error) {
    if (box.isConnected) box.innerHTML = '<p class="pop-note">读取失败：' + esc(error.message || '') + '</p>';
  });
}
function openSettingsDeviceManage(id) {
  var slot = document.getElementById('set-device-slot-' + id);
  if (!slot) return;
  if (!slot.hidden) { slot.hidden = true; slot.innerHTML = ''; return; }
  document.querySelectorAll('.settings-inline[id^="set-device-slot-"]').forEach(function (el) {
    el.hidden = true;
    el.innerHTML = '';
  });
  var d = asArray(targetDevices).find(function (item) { return String(item.id) === String(id); }) || {};
  manageDeviceId = String(id);
  slot.innerHTML = '<label class="field-label" for="set-device-name">设备名</label>'
    + '<input id="set-device-name" class="field-input" type="text" maxlength="24" value="'
    + esc(d.name || '') + '" autocomplete="off">'
    + '<div class="pop-buttons"><button type="button" class="btn-primary" data-set-device-rename="1">保存名字</button></div>'
    + '<div class="dl-danger-block"><strong>移除这台设备</strong>'
    + '<p>移除后它会退出登录，重新登录前收不到任何下载指令。需要输入验证器里的 6 位动态码。</p>'
    + '<label class="field-label" for="set-device-code">动态码</label>'
    + '<input id="set-device-code" class="field-input" type="text" inputmode="numeric" maxlength="6" placeholder="000000" autocomplete="off">'
    + '<div class="pop-buttons"><button type="button" class="btn-danger" data-set-device-revoke="1">移除设备</button></div></div>';
  slot.hidden = false;
}
function refreshSettingsSections() {
  if (!document.getElementById('pop-settings')) return;
  var account = document.getElementById('set-account-body');
  if (account) account.innerHTML = accountBodyHtml();
  initRemotesBody();
  initAboutBody();
}
function refreshSettingsSummaries() { refreshSettingsSections(); }
function openSettings() {
  openPop('settings', popHead('设置', '改动即时保存')
    + settingsSection('account', '账号管理', '切源在首页顶栏源标签，不用进设置', accountBodyHtml())
    + settingsSection('link', '取址方式', '播放地址从哪里来', linkBodyHtml())
    + settingsSection('content', '私密模式', '私密流量走法与代理地址；切源在首页顶栏', contentBodyHtml())
    + settingsSection('remotes', '远程服务器', 'SMB / WebDAV / FTP，下载成品可自动上传', remotesBodyHtml())
    + settingsSection('about', '关于 Veyra', '版本与更新', aboutBodyHtml()),
    { wide: true, className: 'pop-settings-long' });
  initLinkBody();
  initContentBody();
  initRemotesBody();
  initAboutBody();
}

/* ---------- 账号 ---------- */
function accountBodyHtml() {
  var a = state.account;
  var roleLabel = a.role === 'admin' ? '管理员' : a.role === 'vip' ? '特权组' : '普通用户';
  var html = '';
  if (!a.loggedIn) {
    html += '<p class="pop-note">登录后可以同步历史、收藏与下载任务，也能把下载推送到其他设备。</p>'
      + '<div class="pop-buttons"><button type="button" class="btn-primary" data-account-login="1">登录 / 注册</button></div>';
  } else {
    html += '<div class="account-card">'
      + '<button type="button" class="account-avatar-lg" data-account-avatar="1" aria-label="更换头像">'
      + (a.avatar ? '<img src="' + esc(a.avatar) + '" alt="">' : '<span>' + esc(String(a.username || 'V').slice(0, 1)) + '</span>')
      + '<small>换头像</small></button>'
      + '<div class="account-card-main"><strong>' + esc(a.username || '') + '</strong>'
      + '<small>' + roleLabel + '</small></div></div>'
      + '<div class="settings-list">'
      + '<button type="button" class="settings-entry" data-account-password="1"><span class="settings-entry-main"><strong>修改密码</strong><small>需要输入当前密码</small></span><span class="settings-chevron">›</span></button>'
      + '<div class="settings-inline" id="set-password-slot" hidden></div>'
      + '<button type="button" class="settings-entry" data-account-sync="1"><span class="settings-entry-main"><strong>立即同步</strong><small>历史、收藏与片单</small></span><span class="settings-chevron">›</span></button>'
      + '</div>'
      + '<div class="pop-buttons"><button type="button" class="btn-danger" data-account-logout="1">退出登录</button></div>';
  }
  return html;
}
function openPasswordPop() {
  var slot = document.getElementById('set-password-slot');
  if (!slot) return;
  if (!slot.hidden) { slot.hidden = true; slot.innerHTML = ''; return; }
  slot.innerHTML = '<form id="password-form">'
    + '<label class="field-label" for="pw-old">当前密码</label>'
    + '<input id="pw-old" class="field-input" type="password" autocomplete="current-password" required>'
    + '<label class="field-label" for="pw-new">新密码</label>'
    + '<input id="pw-new" class="field-input" type="password" autocomplete="new-password" required>'
    + '<div class="pop-buttons"><button type="submit" class="btn-primary">保存新密码</button></div></form>';
  slot.hidden = false;
  var form = document.getElementById('password-form');
  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var oldPw = document.getElementById('pw-old').value;
    var newPw = document.getElementById('pw-new').value;
    if (!oldPw || !newPw) { toast('请填写完整', true); return; }
    if (oldPw === newPw) { toast('新密码不能与当前密码相同', true); return; }
    api('change-password', { oldPassword: oldPw, newPassword: newPw }).then(function () {
      slot.hidden = true;
      slot.innerHTML = '';
      toast('密码已修改');
    }).catch(function (error) { toast(error.message || '修改失败', true); });
  });
}

/* ---------- 取址方式 + 链路检测 ---------- */
var linkDiagRunning = false;
var QUALITY_OPTIONS = [[0, '自动'], [1080, '1080p'], [720, '720p'], [480, '480p'], [360, '360p']];
function linkBodyHtml() {
  return '<div class="settings-row"><div><strong>本地优先</strong>'
    + '<small>先在平板本地解析播放地址，失败再走后端。关掉则后端优先。</small></div>'
    + '<button type="button" class="switch" data-link-local role="switch" aria-checked="true"><i></i></button></div>'
    + '<div class="settings-row"><div><strong>画质</strong>'
    + '<small>只针对红果，选了全局该画质；没有该档时就近取低一档。</small></div>'
    + '<div class="quality-chips" role="radiogroup" aria-label="画质">'
    + QUALITY_OPTIONS.map(function (o) {
        return '<button type="button" class="quality-chip' + (o[0] === 0 ? ' active' : '')
          + '" data-link-quality="' + o[0] + '" role="radio" aria-checked="' + (o[0] === 0) + '">' + o[1] + '</button>';
      }).join('')
    + '</div></div>'
    ;
}
function initLinkBody() {
  api('get-link-route').then(function (route) {
    var sw = document.querySelector('[data-link-local]');
    if (sw) sw.setAttribute('aria-checked', Number(route && route.priority) === 2 ? 'false' : 'true');
    paintQualityChips(Number(route && route.quality) || 0);
  }).catch(function () { });
}
function paintQualityChips(current) {
  var chips = document.querySelectorAll('[data-link-quality]');
  for (var i = 0; i < chips.length; i++) {
    var on = Number(chips[i].getAttribute('data-link-quality')) === current;
    chips[i].classList.toggle('active', on);
    chips[i].setAttribute('aria-checked', String(on));
  }
}
function runLinkDiagnose() {
  if (linkDiagRunning) return;
  var box = document.getElementById('link-diag-result');
  if (!box) return;
  linkDiagRunning = true;
  box.innerHTML = '<p class="pop-note">检测中…</p>';
  api('link-diagnose').then(function (result) {
    linkDiagRunning = false;
    var items = asArray(result && result.items);
    if (!items.length) { box.innerHTML = '<p class="pop-note">没有拿到检测结果。</p>'; return; }
    var groups = { detail: '详情接口', local: '本地取址', backend: '后端取址', stream: '流媒体' };
    var order = ['detail', 'local', 'backend', 'stream'];
    var html = '';
    order.forEach(function (group) {
      var rows = items.filter(function (i) { return i.group === group; });
      if (!rows.length) return;
      html += '<h3 class="diag-group">' + groups[group] + '</h3>' + rows.map(function (i) {
        return '<div class="diag-row"><span class="diag-dot ' + (i.ok ? 'ok' : 'bad') + '"></span>'
          + '<span class="diag-name">' + esc(i.name || '') + '</span>'
          + '<span class="diag-meta">' + (i.ok ? (i.ms != null ? i.ms + ' ms' : '正常') : esc(i.detail || '失败')) + '</span></div>';
      }).join('');
    });
    var bad = items.filter(function (i) { return !i.ok; });
    html += '<p class="pop-note">' + (bad.length
      ? '有 ' + bad.length + ' 项不通。若本地取址不通而后端通，可在上方关掉「本地优先」。'
      : '全部链路正常。') + '</p>';
    box.innerHTML = html;
  }).catch(function (error) {
    linkDiagRunning = false;
    box.innerHTML = '<p class="pop-note">检测失败：' + esc(error.message || '未知错误') + '</p>';
  });
}

/* ---------- 私密模式：流量走法（直连/代理/后端转发）+ 代理地址 ---------- */
var PROXY_MODE_OPTIONS = [[1, '直连'], [2, '代理'], [3, '后端转发']];
function contentBodyHtml() {
  return '<div class="settings-row"><div><strong>私密流量走法</strong>'
    + '<small>直连不走代理；代理走下方地址；后端转发全部经后端中转（仅管理员与特权组）。</small></div>'
    + '<div class="quality-chips" role="radiogroup" aria-label="私密流量走法">'
    + PROXY_MODE_OPTIONS.map(function (o) {
        return '<button type="button" class="quality-chip" data-proxy-mode="' + o[0]
          + '" role="radio" aria-checked="false">' + o[1] + '</button>';
      }).join('')
    + '</div></div>'
    + '<label class="field-label" for="proxy-value">代理地址（走法选「代理」时生效）</label>'
    + '<input id="proxy-value" class="field-input" type="text" placeholder="http://127.0.0.1:7890" autocomplete="off" spellcheck="false">'
    + '<div class="pop-buttons"><button type="button" class="btn-primary" data-proxy-save="1">保存</button></div>';
}
function paintProxyModeChips(current) {
  var chips = document.querySelectorAll('[data-proxy-mode]');
  for (var i = 0; i < chips.length; i++) {
    var on = Number(chips[i].getAttribute('data-proxy-mode')) === current;
    chips[i].classList.toggle('active', on);
    chips[i].setAttribute('aria-checked', String(on));
  }
}
function initContentBody() {
  api('get-proxy').then(function (value) {
    var input = document.getElementById('proxy-value');
    if (input && value) input.value = String(value);
  }).catch(function () { });
  api('get-proxy-mode').then(function (v) {
    state.proxyMode = Number(v) || 3;
    paintProxyModeChips(state.proxyMode);
  }).catch(function () { paintProxyModeChips(state.proxyMode || 3); });
}
function switchPrivateSite(id, name) {
  if (String(id) === String(state.privateSite && state.privateSite.id)) return;
  api('private-site', { id: id, name: name }).then(function () {
    state.privateSite = { id: id, name: name };
    closeAllPops();
    clearContentState();
    applyNavLabels();
    var capsuleText = document.getElementById('source-capsule-text');
    if (capsuleText) capsuleText.textContent = '私密 · ' + (name || '');
    loadPrivateCats().then(function () { goHome(true); });
    toast('已切换到 ' + (name || id));
  }).catch(function (error) { toast(error.message || '切换失败', true); });
}
function clearContentState() {
  /* 切源必须连无限滚动池与页面快照一起清：只清 state.home 时
     wallFeed 旧池子保留、新源内容只往后追加，残留卡片叠加（Gy 实测）。 */
  if (typeof wallFeed !== 'undefined' && wallFeed) { wallFeed.epoch += 1; wallFeed = null; }
  screenSnapshots = {};
  if (typeof suggestCache !== 'undefined') suggestCache.clear();
  state.home = null;
  state.categoryItems = [];
  state.listing = null;
  state.tags = null;
  state.detail = null;
  state.detailStack = [];
  state.category = null;
  state.search = null;
  state.library = null;
  state.reserved = {};
  state.privateCats = [];
}

/* ---------- 私密进入 / 年龄确认 ---------- */
var unlockBusy = false;
function enterPrivate(password) {
  return api('enter-private', { password: password || '' }).then(function (result) {
    closeUnlock();
    if (result && result.needsAgeConfirmation) { showAgeGate(); return; }
    if (result && result.source && result.source !== 'huangguo') {
      throw new Error('私密模式切换失败，请重试');
    }
    var reload = function () { location.reload(); };
    if (window.veyraIntro && window.veyraIntro.play) {
      var done = false;
      var once = function () { if (!done) { done = true; reload(); } };
      try {
        var ret = window.veyraIntro.play(once);
        if (ret && ret.then) ret.then(once).catch(once);
      } catch (error) { once(); }
      setTimeout(once, 6000);
    } else reload();
  });
}
function handleEnterPrivate() {
  if (privateMode() || unlockBusy) return;
  unlockBusy = true;
  api('content-status').then(function (status) {
    unlockBusy = false;
    if (status && status.unlocked) {
      enterPrivate('').catch(function (error) { toast(error.message || '进入失败', true); });
      return;
    }
    var err = document.getElementById('unlock-error');
    if (err) err.hidden = true;
    showUnlock();
  }).catch(function (error) {
    unlockBusy = false;
    toast(error.message || '进入失败', true);
  });
}
function showUnlock() {
  document.getElementById('unlock-overlay').hidden = false;
  updateBackEnabled();
  var input = document.getElementById('unlock-password');
  if (input) { input.value = ''; setTimeout(function () { input.focus(); }, 60); }
}
function closeUnlock() {
  document.getElementById('unlock-overlay').hidden = true;
  var input = document.getElementById('unlock-password');
  if (input) input.value = '';
  updateBackEnabled();
}
function submitUnlock() {
  var code = (document.getElementById('unlock-password').value || '').trim();
  if (!code) { toast('请输入动态码', true); return; }
  enterPrivate(code).catch(function (error) {
    var err = document.getElementById('unlock-error');
    if (err) { err.textContent = error.message || '动态码不正确'; err.hidden = false; }
    else toast(error.message || '动态码不正确', true);
  });
}
function showAgeGate() {
  document.getElementById('age-gate').hidden = false;
  updateBackEnabled();
}
function hideAgeGate() {
  document.getElementById('age-gate').hidden = true;
  updateBackEnabled();
}
function confirmAge() {
  var btn = document.getElementById('age-confirm');
  if (btn) btn.disabled = true;
  Promise.race([
    api('confirm-private-age'),
    new Promise(function (_, reject) { setTimeout(function () { reject(new Error('确认超时，请重试')); }, 8000); })
  ]).then(function () { hideAgeGate(); location.reload(); })
    .catch(function (error) {
      if (btn) btn.disabled = false;
      toast(error.message || '确认失败', true);
    });
}
function leavePrivate() {
  api('leave-private').then(function () { location.reload(); })
    .catch(function () { location.reload(); });
}

/* ---------- 远程服务器 ---------- */
function remotesBodyHtml() {
  return '<div id="remotes-list"><p class="pop-note">加载中…</p></div>'
    + '<div class="settings-inline" id="set-remote-form-slot" hidden></div>'
    + '<div class="pop-buttons"><button type="button" class="btn-primary" data-remote-add="1">添加服务器</button></div>';
}
function initRemotesBody() {
  loadRemoteServers(true).then(function (list) {
    var box = document.getElementById('remotes-list');
    if (!box) return;
    if (!list.length) {
      box.innerHTML = '<p class="pop-note">还没有服务器。支持 SMB、WebDAV、FTP。</p>';
      return;
    }
    box.innerHTML = '<div class="settings-list">' + list.map(function (s) {
      return '<button type="button" class="settings-entry" data-remote-edit="' + esc(s.id) + '">'
        + '<span class="settings-entry-main"><strong>' + esc(s.name) + '</strong>'
        + '<small>' + esc(s.typeName || remoteTypeName(s.type)) + ' · ' + esc(s.address || '') + '</small></span>'
        + '<span class="settings-chevron">›</span></button>';
    }).join('') + '</div>';
  });
}
function renderRemotesPop() {
  openPop('remotes', popHead('远程服务器', '下载成品可自动上传到这里') + remotesBodyHtml());
  initRemotesBody();
}
function remoteFormHtml(server) {
  var s = server || {};
  var type = remoteFormType;
  var secureLabel = type === 'webdav' ? 'HTTPS' : type === 'ftp' ? 'FTPS（显式 TLS）' : '';
  var secure = s.secure !== false && (s.secure === true || type === 'webdav');
  var insecure = s.insecure !== false;
  var cleanup = s.cleanup !== false;
  return popHead(server ? '编辑服务器' : '添加服务器', remoteTypeName(type))
    + '<form id="remote-form">'
    + '<div class="proxy-mode-row">'
    + ['smb', 'webdav', 'ftp'].map(function (t) {
      return '<button type="button" class="filter-chip' + (t === type ? ' active' : '')
        + '" data-remote-type="' + t + '">' + remoteTypeName(t) + '</button>';
    }).join('') + '</div>'
    + '<label class="field-label" for="remote-name">名称</label>'
    + '<input id="remote-name" class="field-input" type="text" value="' + esc(s.name || '') + '" autocomplete="off">'
    + '<label class="field-label" for="remote-host">主机</label>'
    + '<input id="remote-host" class="field-input" type="text" value="' + esc(s.host || '') + '" placeholder="192.168.1.10" autocomplete="off" spellcheck="false">'
    + '<label class="field-label" for="remote-port">端口（留空用默认）</label>'
    + '<input id="remote-port" class="field-input" type="text" inputmode="numeric" value="' + esc(s.port || '') + '" autocomplete="off">'
    + (type === 'smb'
      ? '<label class="field-label" for="remote-share">共享名</label>'
        + '<input id="remote-share" class="field-input" type="text" value="' + esc(s.share || '') + '" autocomplete="off">'
      : '')
    + '<label class="field-label" for="remote-path">目录</label>'
    + '<input id="remote-path" class="field-input" type="text" value="' + esc(s.path || '') + '" placeholder="/Veyra" autocomplete="off" spellcheck="false">'
    + '<label class="field-label" for="remote-user">用户名</label>'
    + '<input id="remote-user" class="field-input" type="text" value="' + esc(s.user || '') + '" autocomplete="off">'
    + '<label class="field-label" for="remote-pass">密码' + (server && s.hasPass ? '（留空不改）' : '') + '</label>'
    + '<input id="remote-pass" class="field-input" type="password" autocomplete="new-password">'
    + (secureLabel
      ? '<div class="settings-row"><div><strong>' + secureLabel + '</strong></div>'
        + '<button type="button" class="switch" data-remote-secure role="switch" aria-checked="' + secure + '"><i></i></button></div>'
        + '<div class="settings-row"><div><strong>允许自签证书</strong><small>家用 NAS 常见</small></div>'
        + '<button type="button" class="switch" data-remote-insecure role="switch" aria-checked="' + insecure + '"><i></i></button></div>'
      : '')
    + '<div class="settings-row"><div><strong>传完清理本机成品</strong></div>'
    + '<button type="button" class="switch" data-remote-cleanup role="switch" aria-checked="' + cleanup + '"><i></i></button></div>'
    + '<p class="pop-note" id="remote-test-result"></p>'
    + '<div class="pop-buttons">'
    + (server ? '<button type="button" class="btn-danger" data-remote-delete="1">删除</button>' : '')
    + '<button type="button" class="btn-secondary" data-remote-test="1">测试连接</button>'
    + '<button type="submit" class="btn-primary">保存</button></div></form>';
}
function openRemoteForm(server) {
  remoteEditingId = server ? String(server.id) : null;
  remoteFormType = String((server && server.type) || 'smb').toLowerCase();
  var slot = document.getElementById('set-remote-form-slot');
  if (slot) {
    slot.innerHTML = remoteFormHtml(server);
    slot.hidden = false;
    slot.scrollIntoView({ block: 'nearest' });
  } else {
    openPop('remote-form', remoteFormHtml(server));
  }
  bindRemoteForm(server);
}
function closeRemoteForm() {
  var slot = document.getElementById('set-remote-form-slot');
  if (slot) { slot.hidden = true; slot.innerHTML = ''; }
  closePop('remote-form');
}
function readRemoteForm() {
  function val(id) {
    var el = document.getElementById(id);
    return el ? el.value.trim() : '';
  }
  function sw(attr) {
    var el = document.querySelector('[' + attr + ']');
    return el ? el.getAttribute('aria-checked') === 'true' : true;
  }
  var server = {
    id: remoteEditingId || '',
    type: remoteFormType,
    name: val('remote-name'),
    host: val('remote-host'),
    port: Number(val('remote-port')) || 0,
    share: val('remote-share'),
    path: val('remote-path'),
    user: val('remote-user'),
    pass: val('remote-pass'),
    secure: sw('data-remote-secure'),
    insecure: sw('data-remote-insecure'),
    cleanup: sw('data-remote-cleanup')
  };
  return server;
}
function bindRemoteForm(server) {
  var form = document.getElementById('remote-form');
  if (!form) return;
  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var data = readRemoteForm();
    if (!data.name || !data.host) { toast('名称和主机不能为空', true); return; }
    api('remote-save', { server: data }).then(function () {
      remoteServers = null;
      closeRemoteForm();
      if (document.getElementById('pop-settings')) initRemotesBody();
      else renderRemotesPop();
      refreshSettingsSummaries();
      toast('已保存');
    }).catch(function (error) { toast(error.message || '保存失败', true); });
  });
}

/* ---------- 外观 ---------- */
function appearanceRow(key, title, desc) {
  var value = window.VeyraAppearance.get()[key];
  var on = value === 'on' || value === 'standard';
  return '<div class="settings-row"><div><strong>' + title + '</strong><small>' + desc + '</small></div>'
    + '<button type="button" class="switch" data-appearance-toggle="' + key
    + '" role="switch" aria-checked="' + on + '"><i></i></button></div>';
}
function appearanceSlider(key, title, min, max, unit) {
  var value = window.VeyraAppearance.get()[key];
  return '<div class="settings-slider"><div class="settings-slider-head"><strong>' + title + '</strong>'
    + '<span data-appearance-value="' + key + '">' + Math.round(value) + unit + '</span></div>'
    + '<input type="range" min="' + min + '" max="' + max + '" step="1" value="' + Math.round(value)
    + '" data-appearance-slider="' + key + '"></div>';
}
function appearanceBodyHtml() {
  return '<p class="pop-note">恒深色桌面色板，无浅色模式；下面只调真实生效的玻璃模糊与动效。</p>'
    + appearanceRow('motion', '界面动效', '关掉减少动画')
    + appearanceSlider('blur', '玻璃模糊', 0, 24, 'dp')
    + '<div class="pop-buttons"><button type="button" class="btn-secondary" data-appearance-reset="1">恢复默认</button></div>';
}
window.__padAppearanceSync = function () { };
/* ---------- 关于 ---------- */
function aboutBodyHtml() {
  return '<div class="settings-list">'
    + '<div class="settings-entry static"><span class="settings-entry-main"><strong>版本</strong><small data-about-version>读取中…</small></span></div>'
    + '<button type="button" class="settings-entry" data-check-update="1"><span class="settings-entry-main"><strong>检查更新</strong><small>整包更新</small></span><span class="settings-chevron">›</span></button>'
    + '<button type="button" class="settings-entry" data-about-github="1"><span class="settings-entry-main"><strong>项目地址</strong><small>github.com/gybeyond1/Veyra</small></span><span class="settings-chevron">›</span></button>'
    + '</div>'
    + '<p class="pop-note">Veyra 以 GPL-3.0 发布。Pad 版与手机版共用后端与账号，片单、历史、下载任务云端同步。</p>';
}
function initAboutBody() {
  api('app-version').then(function (info) {
    var el = document.querySelector('[data-about-version]');
    if (el && info) el.textContent = 'v' + (typeof info === 'string' ? info : (info.version || ''));
  }).catch(function () { });
}
function openCrashLogPop() {
  var slot = document.getElementById('set-crash-slot');
  if (!slot) return;
  if (!slot.hidden) { slot.hidden = true; slot.innerHTML = ''; return; }
  slot.innerHTML = '<pre class="crash-log" id="crash-log-text">读取中…</pre>'
    + '<div class="pop-buttons"><button type="button" class="btn-primary" data-crash-copy="1">复制日志</button></div>';
  slot.hidden = false;
  api('crash-log').then(function (result) {
    var el = document.getElementById('crash-log-text');
    if (el) el.textContent = (result && result.log) || '没有崩溃日志。';
  }).catch(function () {
    var el = document.getElementById('crash-log-text');
    if (el) el.textContent = '读取失败。';
  });
}
