/* Veyra 平板层（DESIGN2）：深度平行空间的前端壳层/选剧/搜索/剧场。
 *
 * 只在 ≥600px 门控内由 app.html loader 加载，手机不下载不执行；
 * 内部再按姿态查询守卫（旋转/分屏跨档时 CSS 失效、JS 不误动作）。
 * 与 app.js 只通过 window.VeyraTabletCore（读/调用）与
 * window.VeyraTablet（emit/拦截）交互，见 DESIGN2 §7。
 * 原则：DOM 增强可逆（包装层在窄档 display:contents）、点击一律
 * 转发既有按钮/委托、状态机仍归 app.js 所有。
 */
(() => {
  const core = window.VeyraTabletCore;
  if (!core) return;
  const { esc } = core;
  const app = document.getElementById('app');
  const content = document.getElementById('content');
  const landscapeQ = window.matchMedia('(min-width: 600px) and (min-height: 560px) and (orientation: landscape)');
  const wideQ = window.matchMedia('(min-width: 960px) and (min-height: 560px) and (orientation: landscape)');
  const portraitWideQ = window.matchMedia('(min-width: 840px) and (orientation: portrait)');
  const twoCol = () => wideQ.matches || portraitWideQ.matches;

  /* ---------- 密度（舒适/紧凑，持久化） ---------- */
  const DENSITY_KEY = 'veyra.tablet.density';
  const PANEL_W_KEY = 'veyra.tablet.panelW';
  let density = 'comfort';
  try { density = localStorage.getItem(DENSITY_KEY) === 'compact' ? 'compact' : 'comfort'; } catch (e) { }
  document.documentElement.dataset.tabletDensity = density;

  const densityBtn = document.createElement('button');
  densityBtn.type = 'button';
  densityBtn.className = 't-density-btn';
  densityBtn.setAttribute('aria-label', '切换列表密度');
  const paintDensityBtn = () => {
    densityBtn.textContent = density === 'compact' ? '紧凑' : '舒适';
    densityBtn.title = density === 'compact' ? '当前紧凑密度，点击切舒适' : '当前舒适密度，点击切紧凑';
  };
  paintDensityBtn();
  densityBtn.addEventListener('click', () => {
    density = density === 'compact' ? 'comfort' : 'compact';
    document.documentElement.dataset.tabletDensity = density;
    try { localStorage.setItem(DENSITY_KEY, density); } catch (e) { }
    paintDensityBtn();
  });
  document.querySelector('.app-top')?.appendChild(densityBtn);

  /* ---------- 左 rail（横屏代理导航，DESIGN2 §1.2） ---------- */
  const dockBtn = tab => document.querySelector(`#dock [data-nav="${tab}"]`);
  const rail = document.createElement('nav');
  rail.id = 'tablet-rail';
  rail.setAttribute('aria-label', '主导航');
  const navTabs = ['home', 'adult', 'ai', 'library'];
  rail.innerHTML = '<div class="t-rail-logo"><img src="veyra-logo.png" alt="Veyra"></div>'
    + '<div class="t-rail-nav">' + navTabs.map(tab =>
      `<button type="button" class="t-rail-btn" data-t-nav="${tab}"><span class="t-rail-icon"></span><span class="t-rail-label"></span></button>`).join('')
    + '</div>'
    + '<button type="button" class="t-rail-btn t-rail-binge" data-t-binge="1" hidden>'
    + '<span class="t-rail-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m17 3 4 4-4 4"/><path d="M21 7H7"/><path d="m7 21-4-4 4-4"/><path d="M3 17h14"/></svg></span>'
    + '<span class="t-rail-label">刷剧</span></button>'
    + '<div class="t-rail-spacer"></div>'
    + '<button type="button" class="t-rail-btn t-rail-settings" data-t-settings="1" aria-label="设置">'
    + '<span class="t-rail-icon"><img src="settings.svg" alt=""></span><span class="t-rail-label">设置</span></button>'
    + '<button type="button" class="t-rail-account" data-t-account="1" aria-label="登录账号">'
    + '<img class="t-rail-avatar" src="user.svg" alt=""><span class="t-rail-label">账号</span></button>';
  app.appendChild(rail);

  function syncRail() {
    navTabs.forEach(tab => {
      const src = dockBtn(tab);
      const btn = rail.querySelector(`[data-t-nav="${tab}"]`);
      if (!src || !btn) return;
      btn.classList.toggle('active', src.classList.contains('active'));
      const icon = src.querySelector('.nav-icon');
      const label = src.querySelector('span:last-child');
      const iconHost = btn.querySelector('.t-rail-icon');
      if (icon && iconHost.innerHTML !== icon.innerHTML) iconHost.innerHTML = icon.innerHTML;
      const labelHost = btn.querySelector('.t-rail-label');
      if (label && labelHost.textContent !== label.textContent) labelHost.textContent = label.textContent;
      /* 私密模式 dock 只剩首页/我的，rail 同步藏剧场/AI */
      btn.hidden = core.privateMode() && (tab === 'adult' || tab === 'ai');
    });
    const fab = document.getElementById('binge-fab');
    const bingeBtn = rail.querySelector('[data-t-binge]');
    if (fab && bingeBtn) {
      bingeBtn.hidden = fab.hidden;
      bingeBtn.classList.toggle('active', app.classList.contains('binge'));
    }
    const avatarImg = document.getElementById('account-avatar-image');
    const railAvatar = rail.querySelector('.t-rail-avatar');
    const avatarBtn = document.getElementById('account-avatar');
    if (avatarImg && railAvatar) {
      const src = (!avatarImg.hidden && avatarImg.getAttribute('src')) || 'user.svg';
      if (railAvatar.getAttribute('src') !== src) railAvatar.setAttribute('src', src);
    }
    rail.querySelector('[data-t-account]')?.classList.toggle(
      'is-signed-in', Boolean(avatarBtn && avatarBtn.classList.contains('is-signed-in')));
    const headerSettings = document.getElementById('header-settings');
    rail.querySelector('[data-t-settings]')?.classList.toggle(
      'has-update', Boolean(headerSettings && headerSettings.classList.contains('has-update')));
  }
  rail.addEventListener('click', event => {
    const nav = event.target.closest('[data-t-nav]');
    if (nav) { dockBtn(nav.dataset.tNav)?.click(); return; }
    if (event.target.closest('[data-t-binge]')) { document.getElementById('binge-fab')?.click(); return; }
    if (event.target.closest('[data-t-settings]')) { core.openSettings(); return; }
    if (event.target.closest('[data-t-account]')) { document.getElementById('account-avatar')?.click(); }
  });
  /* dock active/label、头像、更新点、刷剧 fab 的变化都镜像到 rail */
  const railObserver = new MutationObserver(() => syncRail());
  document.querySelectorAll('#dock [data-nav]').forEach(b =>
    railObserver.observe(b, { attributes: true, attributeFilter: ['class'], subtree: true, childList: true, characterData: true }));
  ['account-avatar', 'account-avatar-image', 'header-settings', 'binge-fab'].forEach(id => {
    const el = document.getElementById(id);
    if (el) railObserver.observe(el, { attributes: true, attributeFilter: ['class', 'hidden', 'src'] });
  });
  railObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode'] });
  railObserver.observe(app, { attributes: true, attributeFilter: ['class'] });
  syncRail();

  /* ---------- 双栏 DOM 重组（包装层，窄档 display:contents） ---------- */
  function wrap(parent, nodes, tag, className) {
    const host = document.createElement(tag);
    host.className = className;
    nodes.filter(Boolean).forEach(node => host.appendChild(node));
    parent.appendChild(host);
    return host;
  }
  function railExtraHtml(kind) {
    const history = core.searchHistory();
    const tags = core.hotTags();
    let html = '';
    if (kind === 'search' && history.length) {
      html += '<div class="t-rail-block"><h3>搜索历史</h3><div class="t-chip-row">'
        + history.slice(0, 12).map(q => `<button type="button" class="t-chip" data-t-history="${esc(q)}">${esc(q)}</button>`).join('')
        + '</div></div>';
    }
    if (tags.length) {
      html += '<div class="t-rail-block"><h3>热门类型</h3><div class="t-chip-row">'
        + tags.map(t => `<button type="button" class="t-chip" data-tag-slug="${esc(t.slug)}" data-tag-name="${esc(t.name)}">${esc(t.name)}</button>`).join('')
        + '</div></div>';
    }
    return html;
  }
  function enhanceHome() {
    const page = content.querySelector('.home-page:not([data-t-enhanced])');
    if (!page) return;
    page.dataset.tEnhanced = '1';
    const tags = page.querySelector('.home-tags');
    const cont = page.querySelector('.home-continue');
    const sections = [...page.querySelectorAll('.film-section')];
    if (!sections.length) return;
    const aside = wrap(page, [tags, cont], 'aside', 't-home-rail');
    aside.insertAdjacentHTML('beforeend',
      '<div class="t-rail-extra">' + railExtraHtml('home') + '</div>');
    wrap(page, sections, 'div', 't-home-main');
  }
  function enhanceSearch() {
    const page = content.querySelector('.search-page:not([data-t-enhanced])');
    if (!page) return;
    page.dataset.tEnhanced = '1';
    const head = [page.querySelector('h1'), page.querySelector(':scope > p'),
      page.querySelector('.search-feedback'), page.querySelector('.filter-row')];
    const rest = [...page.children].filter(el => !head.includes(el));
    const aside = wrap(page, head, 'aside', 't-search-rail');
    aside.insertAdjacentHTML('beforeend',
      '<div class="t-rail-extra">' + railExtraHtml('search') + '</div>');
    wrap(page, rest, 'div', 't-search-main');
  }
  function enhanceCategory() {
    const page = content.querySelector('.category-page:not([data-t-enhanced])');
    if (!page) return;
    page.dataset.tEnhanced = '1';
    const segmented = page.querySelector('.segmented');
    const rest = [...page.children].filter(el => el !== segmented);
    const aside = wrap(page, [segmented], 'aside', 't-category-rail');
    const info = core.categoryInfo();
    let extra = '';
    if (core.privateMode() && info.privateCats.length) {
      const current = info.tab === 'adult' ? info.sub : info.sub + 2;
      extra = '<div class="t-rail-block"><h3>源站分类</h3><div class="t-cat-list">'
        + info.privateCats.map((c, i) =>
          `<button type="button" class="t-cat-item${i === current ? ' active' : ''}" data-t-privcat="${i}">${esc(c.name)}</button>`).join('')
        + '</div></div>';
    } else {
      extra = '<div class="t-rail-block"><button type="button" class="t-cat-item" data-all-tags="1">全部类型 ›</button></div>';
    }
    aside.insertAdjacentHTML('beforeend',
      '<div class="t-rail-extra">' + extra + railExtraHtml('category') + '</div>');
    wrap(page, rest, 'div', 't-category-main');
  }
  content.addEventListener('click', event => {
    const hist = event.target.closest('[data-t-history]');
    if (hist) {
      const input = document.getElementById('search-input');
      if (input) input.value = hist.dataset.tHistory;
      core.goSearch(hist.dataset.tHistory);
      return;
    }
    const priv = event.target.closest('[data-t-privcat]');
    if (priv) {
      const i = Number(priv.dataset.tPrivcat) || 0;
      core.goCategory(i < 2 ? 'adult' : 'ai', i < 2 ? i : i - 2);
    }
  });

  /* ---------- 详情面板 chrome：调宽/全屏/钉住对比 ---------- */
  let pinned = null;          // 对比快照 {id,title,score,episodeLabel,description,cover}
  let panelFull = false;
  let savedPanelW = 0;
  try { savedPanelW = Number(localStorage.getItem(PANEL_W_KEY)) || 0; } catch (e) { }

  function snapshotCurrent() {
    const d = core.state.detail || core.state.sourceItem || {};
    return {
      id: String(d.id || ''), title: d.title || '', score: d.score || '',
      episodeLabel: d.episodeLabel || '', description: d.description || '',
      cover: d.cover || ''
    };
  }
  function paintTray() {
    const panel = core.splitPanel();
    if (!panel) return;
    const tray = panel.querySelector('.t-compare-tray');
    if (!tray) return;
    const cur = snapshotCurrent();
    const pinBtn = panel.querySelector('[data-t-pin]');
    if (pinBtn) {
      pinBtn.classList.toggle('active', Boolean(pinned && pinned.id === cur.id));
      pinBtn.textContent = pinned && pinned.id === cur.id ? '取消钉住' : '钉住对比';
    }
    if (!pinned || pinned.id === cur.id) { tray.hidden = true; tray.innerHTML = ''; return; }
    const cell = (item, label, action) =>
      `<button type="button" class="t-compare-cell" ${action}>`
      + `<span class="t-compare-label">${label}</span>`
      + `<strong>${esc(item.title)}</strong>`
      + `<span class="t-compare-meta">${esc([item.score, item.episodeLabel].filter(Boolean).join(' · ') || '—')}</span>`
      + `<span class="t-compare-desc">${esc(item.description || '')}</span></button>`;
    tray.innerHTML = cell(pinned, '钉住', 'data-t-compare-go="1"')
      + '<span class="t-compare-vs">VS</span>'
      + cell(cur, '当前', 'data-t-compare-stay="1"');
    tray.hidden = false;
  }
  function applyPanelWidth(px) {
    const max = Math.max(480, window.innerWidth - 64 - 340);
    const w = Math.min(Math.max(480, px), max);
    app.style.setProperty('--split-w', w + 'px');
    return w;
  }
  function enhancePanel(panel) {
    if (!panel || panel.dataset.tChrome) return;
    panel.dataset.tChrome = '1';
    const head = panel.querySelector('.tablet-panel-head');
    head.insertAdjacentHTML('beforeend',
      '<span class="t-panel-actions">'
      + '<button type="button" class="t-panel-btn" data-t-pin="1">钉住对比</button>'
      + '<button type="button" class="t-panel-btn" data-t-full="1" aria-label="全屏展开">⛶</button></span>');
    head.insertAdjacentHTML('afterend', '<div class="t-compare-tray" hidden></div>');
    panel.insertAdjacentHTML('afterbegin',
      '<div class="t-panel-drag" role="separator" aria-label="拖动调整面板宽度"></div>');
    if (savedPanelW) applyPanelWidth(savedPanelW);
    const ro = new ResizeObserver(() => {
      panel.classList.toggle('panel-wide', panel.clientWidth >= 700);
    });
    ro.observe(panel);
    panel.querySelector('[data-t-pin]').addEventListener('click', () => {
      const cur = snapshotCurrent();
      pinned = (pinned && pinned.id === cur.id) ? null : cur;
      paintTray();
    });
    panel.querySelector('[data-t-full]').addEventListener('click', event => {
      panelFull = !panelFull;
      app.classList.toggle('tablet-panel-full', panelFull);
      event.currentTarget.textContent = panelFull ? '⛱' : '⛶';
      /* 内联 --split-w 优先级高于样式表，全屏时直接写内联值 */
      if (panelFull) app.style.setProperty('--split-w', 'calc(100% - var(--rail-w))');
      else if (savedPanelW) applyPanelWidth(savedPanelW);
      else app.style.removeProperty('--split-w');
    });
    panel.querySelector('.t-compare-tray').addEventListener('click', event => {
      if (event.target.closest('[data-t-compare-go]') && pinned) core.goDetail(pinned.id);
    });
    const drag = panel.querySelector('.t-panel-drag');
    drag.addEventListener('pointerdown', event => {
      event.preventDefault();
      drag.setPointerCapture(event.pointerId);
      app.classList.add('t-panel-dragging');
      const move = e => applyPanelWidth(window.innerWidth - e.clientX);
      const up = e => {
        drag.removeEventListener('pointermove', move);
        drag.removeEventListener('pointerup', up);
        app.classList.remove('t-panel-dragging');
        savedPanelW = applyPanelWidth(window.innerWidth - e.clientX);
        try { localStorage.setItem(PANEL_W_KEY, String(savedPanelW)); } catch (err) { }
      };
      drag.addEventListener('pointermove', move);
      drag.addEventListener('pointerup', up);
    });
    paintTray();
  }

  /* ---------- 选集增强：分组 chips + 已看/续播标记 ---------- */
  function enhanceEpisodes() {
    const host = document.getElementById('detail-episodes');
    if (!host || host.hidden) return;
    const grid = host.querySelector('.episode-grid');
    if (!grid) return;
    const resume = core.resumeEpisode();
    grid.querySelectorAll('[data-episode]').forEach(btn => {
      const n = Number(btn.dataset.episode) || 0;
      btn.classList.toggle('is-watched', Boolean(resume && n < resume));
      btn.classList.toggle('is-resume', Boolean(resume && n === resume));
      if (resume && n === resume) btn.title = '上次看到这一集';
    });
    if (!core.isSplitOpen()) return;
    const countText = host.querySelector('.detail-ep-count')?.textContent || '';
    const total = Number((countText.match(/\d+/) || [])[0]) || 0;
    const per = 60;
    const groups = Math.ceil(total / per);
    host.querySelector('.t-ep-chips')?.remove();
    if (groups <= 1) return;
    const first = Number(grid.querySelector('[data-episode]')?.dataset.episode) || 1;
    const current = Math.floor((first - 1) / per);
    const chips = document.createElement('div');
    chips.className = 't-ep-chips';
    chips.innerHTML = Array.from({ length: groups }, (_, i) => {
      const start = i * per + 1;
      const end = Math.min(total, (i + 1) * per);
      const hasResume = resume >= start && resume <= end;
      return `<button type="button" class="t-ep-chip${i === current ? ' active' : ''}${hasResume ? ' has-resume' : ''}" data-t-ep-group="${i}">${start}–${end}${hasResume ? ' · 续' : ''}</button>`;
    }).join('');
    chips.addEventListener('click', event => {
      const chip = event.target.closest('[data-t-ep-group]');
      if (chip) core.setEpGroup(Number(chip.dataset.tEpGroup) || 0);
    });
    host.querySelector('.detail-ep-head')?.after(chips);
  }

  /* ---------- 演员内嵌展开（横屏，DESIGN2 §2.4） ---------- */
  let inlineCast = null;      // {actor, fromId, host}
  let pendingCastRestore = null;
  function closeInlineCast() {
    if (!inlineCast) return false;
    inlineCast.host.remove();
    inlineCast = null;
    return true;
  }
  function castWorkCard(w) {
    const sid = String(w.seriesId || '');
    return `<button type="button" class="t-cast-work"${/^\d+$/.test(sid) ? ` data-t-cast-sid="${sid}"` : ''}>`
      + `<span class="t-cast-poster"><img data-cover="${esc(w.cover || '')}" alt=""></span>`
      + `<span class="t-cast-work-title">${esc(w.title || '')}</span>`
      + (w.copyright || w.subTitle ? `<span class="t-cast-work-sub">${esc(w.copyright || w.subTitle)}</span>` : '')
      + '</button>';
  }
  function paintInlineWorks(host, actor, works) {
    const entries = core.groupCastWorks(works);
    const grid = host.querySelector('.t-cast-works');
    grid.innerHTML = entries.map((e, i) => {
      if (e.kind !== 'series') return castWorkCard(e.w);
      const head = e.items[0].w;
      return `<button type="button" class="t-cast-work" data-t-cast-series="${i}">`
        + `<span class="t-cast-poster"><img data-cover="${esc(head.cover || '')}" alt="">`
        + `<em class="t-cast-badge">合集 · ${e.items.length} 季</em></span>`
        + `<span class="t-cast-work-title">${esc(String(head.title || '').replace(/第\s*[0-9一二三四五六七八九十]+\s*[季部].*$/, ''))}</span></button>`;
    }).join('') || '<p class="t-cast-none">暂无参演作品</p>';
    core.paintCoversIn(grid);
    grid.querySelectorAll('[data-t-cast-sid]').forEach(el => {
      el.addEventListener('click', () => {
        const w = works.find(x => String(x.seriesId || '') === el.dataset.tCastSid);
        const img = el.querySelector('img[data-cover]');
        pendingCastRestore = { actor, fromId: String(core.state.detail?.id || '') };
        closeInlineCast();
        core.goDetail(el.dataset.tCastSid, null, {
          id: Number(el.dataset.tCastSid), title: String(w?.title || ''),
          cover: img?.dataset.cover || String(w?.cover || ''),
          coverSrc: img && img.naturalWidth ? (img.currentSrc || img.src || '') : ''
        }, { fromDetail: true });
      });
    });
    grid.querySelectorAll('[data-t-cast-series]').forEach(el => {
      el.addEventListener('click', () => {
        const entry = entries[Number(el.dataset.tCastSeries)];
        if (!entry) return;
        grid.innerHTML = '<button type="button" class="t-cast-back">‹ 返回全部作品</button>'
          + entry.items.map(it => castWorkCard({ ...it.w, title: `第 ${it.season || ''} 季`.trim() })).join('');
        core.paintCoversIn(grid);
        grid.querySelector('.t-cast-back').addEventListener('click', () => paintInlineWorks(host, actor, works));
        grid.querySelectorAll('[data-t-cast-sid]').forEach(card => {
          card.addEventListener('click', () => {
            const w = entry.items.map(it => it.w).find(x => String(x.seriesId || '') === card.dataset.tCastSid);
            const img = card.querySelector('img[data-cover]');
            pendingCastRestore = { actor, fromId: String(core.state.detail?.id || '') };
            closeInlineCast();
            core.goDetail(card.dataset.tCastSid, null, {
              id: Number(card.dataset.tCastSid), title: String(w?.title || ''),
              cover: img?.dataset.cover || String(w?.cover || ''),
              coverSrc: img && img.naturalWidth ? (img.currentSrc || img.src || '') : ''
            }, { fromDetail: true });
          });
        });
      });
    });
  }
  function interceptCast(actor) {
    if (!landscapeQ.matches || !actor) return false;
    const sec = document.getElementById('detail-cast');
    if (!sec) return false;
    const key = (actor.uid || '') + '|' + (actor.encId || '') + '|' + (actor.name || '');
    if (inlineCast && inlineCast.key === key) { closeInlineCast(); return true; }
    closeInlineCast();
    const host = document.createElement('section');
    host.className = 't-cast-inline';
    host.innerHTML = '<div class="t-cast-head"><img class="t-cast-avatar" alt="">'
      + `<div><strong>${esc(actor.name || '')}</strong>`
      + `<span>${esc(actor.duty || (actor.role ? '饰 ' + actor.role : ''))}</span></div>`
      + '<button type="button" class="t-cast-close" aria-label="收起">✕</button></div>'
      + `<p class="t-cast-intro">${esc(actor.intro || '暂无简介')}</p>`
      + '<h3>参演作品</h3><div class="t-cast-works"><p class="t-cast-none">加载中…</p></div>';
    sec.after(host);
    inlineCast = { actor, key, host };
    host.querySelector('.t-cast-close').addEventListener('click', closeInlineCast);
    const avatar = host.querySelector('.t-cast-avatar');
    if (actor.avatar) {
      core.api('avatar', { url: actor.avatar })
        .then(src => { avatar.src = src; })
        .catch(() => { avatar.style.visibility = 'hidden'; });
    } else avatar.style.visibility = 'hidden';
    core.api('cast-works', { uid: actor.uid || '', encId: actor.encId || '' })
      .then(res => { if (inlineCast && inlineCast.host === host) paintInlineWorks(host, actor, Array.isArray(res?.works) ? res.works : []); })
      .catch(() => {
        const grid = host.querySelector('.t-cast-works');
        if (grid) grid.innerHTML = '<p class="t-cast-none">作品加载失败</p>';
      });
    host.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    return true;
  }

  /* ---------- 键盘（横屏外接键盘，DESIGN2 §13） ---------- */
  document.addEventListener('keydown', event => {
    if (!landscapeQ.matches || event.metaKey || event.ctrlKey || event.altKey) return;
    const t = event.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    if (event.key === '/') {
      event.preventDefault();
      document.getElementById('search-input')?.focus();
    } else if (['1', '2', '3', '4'].includes(event.key)) {
      const tab = navTabs[Number(event.key) - 1];
      if (tab && !(core.privateMode() && (tab === 'adult' || tab === 'ai'))) dockBtn(tab)?.click();
    }
  });

  /* ---------- 事件分发 ---------- */
  function enhanceAll() {
    enhanceHome(); enhanceSearch(); enhanceCategory(); enhanceEpisodes();
  }
  window.VeyraTablet = {
    emit(name, payload) {
      if (name === 'route') { syncRail(); closeInlineCast(); }
      else if (name === 'render') {
        enhanceAll();
        if (payload?.page === 'detail') {
          paintTray();
          if (pendingCastRestore
            && String(core.state.detail?.id || '') === pendingCastRestore.fromId) {
            const actor = pendingCastRestore.actor;
            pendingCastRestore = null;
            interceptCast(actor);
          }
        }
      } else if (name === 'panel-open') enhancePanel(payload?.panel);
      else if (name === 'panel-close') {
        pinned = null; panelFull = false;
        app.classList.remove('tablet-panel-full');
        app.style.removeProperty('--split-w');
        closeInlineCast();
      } else if (name === 'panel-head') paintTray();
      else if (name === 'episodes') enhanceEpisodes();
    },
    epPageSize: () => 60,
    interceptCast,
    handleBack: () => closeInlineCast(),
    predictiveBlocked: () => Boolean(inlineCast)
  };
  const onPosture = () => {
    syncRail();
    if (!landscapeQ.matches) {
      panelFull = false;
      app.classList.remove('tablet-panel-full');
      closeInlineCast();
    }
    enhanceAll();
  };
  [landscapeQ, wideQ, portraitWideQ].forEach(q => {
    if (q.addEventListener) q.addEventListener('change', onPosture);
    else if (q.addListener) q.addListener(onPosture);
  });
  enhanceAll();

  /* ================= Worker2 段：我的/片单 + 设置/账号/下载平行（DESIGN2 §8/§9） =================
   * 只挂既有 emit 与 DOM 观察，不改 app.js：library 子 tab 切换（paintLibraryBody）、
   * 下载轮询整块替换、设置双层弹窗开关都不发 emit，靠 MutationObserver 补增强；
   * 所有点击转发既有按钮/委托，业务状态机仍归 app.js。 */
  const wide1280Q = window.matchMedia('(min-width: 1280px) and (min-height: 560px) and (orientation: landscape)');

  /* ---------- 我的/片单：左分区列（§8.1） ---------- */
  function libraryCounts() {
    const data = core.state.library || {};
    const progress = Array.isArray(data.progress) ? data.progress : [];
    const bookmarks = Array.isArray(data.bookmarks) ? data.bookmarks : [];
    return {
      history: progress.length,
      bookmarks: bookmarks.length,
      completed: progress.filter(item => item && item.completed).length
    };
  }
  function enhanceLibrary() {
    const page = content.querySelector('.library-page:not(.swipe-skel):not([data-t-enhanced])');
    if (!page) return;
    const tabs = page.querySelector('.library-tabs');
    const body = page.querySelector('#library-body');
    if (!tabs || !body) return;
    page.dataset.tEnhanced = '1';
    const account = core.state.account || {};
    const counts = libraryCounts();
    const showCounts = !core.privateMode();
    /* 已登录时左列补账号摘要（未登录沿用原 my-account 登录条）；
       点击带 data-account-management，走 app.js 既有委托开账号弹窗。 */
    let accountNode = page.querySelector('.my-account');
    if (!accountNode && account.loggedIn) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 't-lib-account';
      btn.dataset.accountManagement = '1';
      btn.innerHTML = `<img src="${esc(account.avatar || 'user.svg')}" alt="">`
        + `<span><strong>${esc(account.username || '账号')}</strong>`
        + `<small>${esc(account.role === 'admin' ? '管理员' : account.role === 'vip' ? 'VIP' : '普通用户')} · 账号管理 ›</small></span>`;
      tabs.before(btn);
      accountNode = btn;
    }
    if (showCounts) {
      tabs.querySelectorAll('[data-library-tab]').forEach(btn => {
        const n = counts[btn.dataset.libraryTab];
        if (typeof n === 'number' && !btn.querySelector('.t-lib-count')) {
          btn.insertAdjacentHTML('beforeend', `<span class="t-lib-count">${n}</span>`);
        }
      });
    }
    const query = String(core.state.libraryQuery || '').trim();
    const extra = document.createElement('div');
    extra.className = 't-library-extra';
    extra.innerHTML = (showCounts
      ? '<div class="t-lib-stats">'
        + `<div class="t-lib-stat"><strong>${counts.history}</strong><span>观看历史</span></div>`
        + `<div class="t-lib-stat"><strong>${counts.completed}</strong><span>已看完</span></div>`
        + `<div class="t-lib-stat"><strong>${counts.bookmarks}</strong><span>我的收藏</span></div></div>`
      : '')
      + (query
        ? `<div class="t-lib-query">正在筛选「${esc(query)}」`
          + '<button type="button" data-t-lib-clear="1">清除</button></div>'
        : '');
    const heading = page.querySelector('.my-heading');
    const aside = wrap(page, [heading, accountNode, tabs], 'aside', 't-library-rail');
    aside.appendChild(extra);
    wrap(page, [body], 'div', 't-library-main');
  }
  content.addEventListener('click', event => {
    if (!event.target.closest('[data-t-lib-clear]')) return;
    const input = document.getElementById('search-input');
    if (!input) return;
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

  /* ---------- 下载主从双栏（§9.2） ---------- */
  let dlSelectedKey = '';
  let dlAutoSelectedFor = null;
  const dlDetailSig = new WeakMap();
  function dlCardKey(card) {
    const play = card.querySelector('[data-dl-play],[data-dl-play-nas],[data-dl-play-device]');
    if (!play) return '';
    const kind = play.hasAttribute('data-dl-play-nas') ? 'nas'
      : play.hasAttribute('data-dl-play-device') ? 'device' : 'phone';
    return kind + ':' + (play.dataset.dlPlay || play.dataset.dlPlayNas || play.dataset.dlPlayDevice || '');
  }
  function dlStageState(statusText, metaText) {
    const s = statusText || '';
    const failed = /失败/.test(s);
    const merging = /合并中|待合并/.test(s);
    const merged = /已合并/.test(s) || /已下载全部集/.test(metaText || '');
    const downloaded = merged || merging || /已下载/.test(s);
    const transfer = /传输到|已传到|传输失败|传输已取消/.test(metaText || '');
    return [
      { label: '下载', state: failed && !downloaded ? 'is-failed' : downloaded ? 'is-done' : 'is-active' },
      { label: '合并', state: failed && downloaded ? 'is-failed' : merged ? 'is-done' : merging ? 'is-active' : '' },
      ...(transfer ? [{
        label: '传输',
        state: /传输失败/.test(metaText) ? 'is-failed' : /已传到/.test(metaText) ? 'is-done' : 'is-active'
      }] : [])
    ];
  }
  function paintDlDetail(wrapEl) {
    const detail = wrapEl.querySelector('.t-dl-detail');
    const listCol = wrapEl.querySelector('.t-dl-listcol');
    if (!detail || !listCol) return;
    const cards = [...listCol.querySelectorAll('.download-card')];
    cards.forEach(card => card.classList.toggle('t-dl-selected', Boolean(dlSelectedKey) && dlCardKey(card) === dlSelectedKey));
    const selected = cards.find(card => dlCardKey(card) === dlSelectedKey) || null;
    let html;
    if (!selected) {
      const count = re => cards.filter(card => re.test(card.querySelector('.dl-status')?.textContent || '')).length;
      const active = cards.filter(card => card.querySelector('.dl-status.is-running')).length;
      html = '<h2>下载概览</h2>'
        + '<div class="t-dl-overview">'
        + `<div class="t-lib-stat"><strong>${active}</strong><span>进行中</span></div>`
        + `<div class="t-lib-stat"><strong>${count(/待合并/)}</strong><span>待合并</span></div>`
        + `<div class="t-lib-stat"><strong>${count(/已合并|^已下载$/)}</strong><span>已下载</span></div>`
        + `<div class="t-lib-stat"><strong>${count(/失败|已取消/)}</strong><span>失败</span></div></div>`
        + '<p class="t-dl-hint">点左侧任务查看阶段与操作；点封面直接播放成品。合并、重试、传到服务器都在选中任务的详情里。</p>';
    } else {
      const title = selected.querySelector('.download-task-head strong')?.textContent || '未知剧集';
      const meta = selected.querySelector('.download-task-meta');
      const statusText = selected.querySelector('.dl-status')?.textContent || '';
      const metaText = meta ? meta.textContent : '';
      const percent = Math.max(0, Math.min(100,
        parseFloat(selected.querySelector('.download-track i')?.style.width) || 0));
      const cover = selected.querySelector('.download-cover img[data-cover]')?.dataset.cover || '';
      const stages = dlStageState(statusText, metaText);
      const foot = selected.querySelector('.download-task-foot');
      html = '<div class="t-dl-head">'
        + `<span class="t-dl-cover"><img data-cover="${esc(cover)}" alt=""></span>`
        + `<div><h2>${esc(title)}</h2><div class="t-dl-meta">${meta ? meta.innerHTML : ''}</div></div></div>`
        + `<div class="t-dl-progress"><i style="width:${percent}%"></i></div>`
        + `<div class="t-dl-percent">${esc(statusText)} · ${Math.round(percent)}%</div>`
        + '<ol class="t-dl-stages">'
        + stages.map(st => `<li class="${st.state}">${st.label}</li>`).join('') + '</ol>'
        + `<div class="t-dl-ops">${foot ? foot.innerHTML : ''}</div>`;
    }
    /* 轮询每 2s 替换列表：详情内容没变就不重绘，免得操作按钮在点击瞬间被换掉 */
    if (dlDetailSig.get(detail) === html) return;
    dlDetailSig.set(detail, html);
    detail.innerHTML = html;
    core.paintCoversIn(detail);
  }
  function enhanceDownloadsIn(root) {
    if (!root) return;
    root.querySelectorAll('#library-downloads, #downloads-list').forEach(list => {
      let wrapEl = list.closest('.t-dl-wrap');
      if (!wrapEl) {
        wrapEl = document.createElement('div');
        wrapEl.className = 't-dl-wrap';
        list.before(wrapEl);
        const listCol = document.createElement('div');
        listCol.className = 't-dl-listcol';
        listCol.appendChild(list);
        wrapEl.appendChild(listCol);
        const detail = document.createElement('aside');
        detail.className = 't-dl-detail';
        detail.setAttribute('aria-label', '下载任务详情');
        wrapEl.appendChild(detail);
      }
      /* 首次见到有任务的列表时自动选中第一个进行中（无则第一个） */
      const cards = [...list.querySelectorAll('.download-card')];
      if (cards.length && dlAutoSelectedFor !== list
        && !cards.some(card => dlCardKey(card) === dlSelectedKey)) {
        const first = cards.find(card => card.querySelector('.dl-status.is-running')) || cards[0];
        dlSelectedKey = dlCardKey(first);
        dlAutoSelectedFor = list;
      }
      paintDlDetail(wrapEl);
    });
  }
  content.addEventListener('click', event => {
    const card = event.target.closest('.t-dl-wrap .download-card');
    if (!card) return;
    /* 封面播放与卡内操作按钮不劫持，只借卡身做选中 */
    if (event.target.closest('button, a, input, [data-dl-copy]')) return;
    const key = dlCardKey(card);
    if (!key) return;
    dlSelectedKey = key;
    const wrapEl = card.closest('.t-dl-wrap');
    if (wrapEl) paintDlDetail(wrapEl);
  });
  /* 下载列表被轮询/分区切换整块替换后补增强；忽略自身详情写入 */
  let dlObserverBusy = false;
  const dlObserver = new MutationObserver(mutations => {
    if (dlObserverBusy) return;
    const relevant = mutations.some(m =>
      !(m.target.closest && m.target.closest('.t-dl-detail'))
      && (m.target === content
        || m.target.id === 'library-downloads' || m.target.id === 'downloads-list'
        || (m.target.closest && m.target.closest('#library-downloads, #downloads-list, #library-body'))));
    if (!relevant) return;
    dlObserverBusy = true;
    try { enhanceLibrary(); enhanceDownloadsIn(content); } finally { dlObserverBusy = false; }
  });
  dlObserver.observe(content, { childList: true, subtree: true });

  /* ---------- 设置平行壳（§9.1） ---------- */
  const SET_DETAIL_BY_TITLE = {
    'account-title': 'account', 'diag-title': 'diag', 'proxy-title': 'proxy',
    'source-title': 'proxy', 'remote-title': 'remote',
    'appearance-title': 'appearance', 'about-title': 'about'
  };
  let setPlaceholder = null;
  let setAutoOpenedFor = null;
  function settingsScrim() { return document.querySelector('.settings-scrim'); }
  function openDetailScrims() {
    return [...document.querySelectorAll('body > .appearance-scrim:not(.settings-scrim)')]
      .filter(scrim => !scrim.hidden
        && SET_DETAIL_BY_TITLE[scrim.querySelector('.appearance-pop')?.getAttribute('aria-labelledby')]);
  }
  function paintSetPlaceholder() {
    if (!setPlaceholder) {
      setPlaceholder = document.createElement('div');
      setPlaceholder.className = 't-set-placeholder';
      document.body.appendChild(setPlaceholder);
    }
    const account = core.state.account || {};
    const html = '<h2>设置</h2>'
      + (account.loggedIn
        ? `<div class="t-set-account"><img src="${esc(account.avatar || 'user.svg')}" alt="">`
          + `<div><strong>${esc(account.username || '账号')}</strong>`
          + `<small>${esc(account.role === 'admin' ? '管理员' : account.role === 'vip' ? 'VIP' : '普通用户')}</small></div></div>`
          + '<p>点左侧分区查看与修改：账号、取址方式、内容与网络、远程服务器、外观与关于。改动即时生效，返回键逐层关闭。</p>'
        : '<div class="t-set-account"><img src="user.svg" alt="">'
          + '<div><strong>未登录</strong><small>登录后同步收藏与观看历史</small></div></div>'
          + '<p>点左侧「账号管理」登录或注册；其余分区可直接查看与修改。</p>');
    if (setPlaceholder.innerHTML !== html) setPlaceholder.innerHTML = html;
  }
  function syncSettingsParallel() {
    const scrim = settingsScrim();
    const settingsOpen = Boolean(scrim && !scrim.hidden);
    const routeParallel = ['settings', 'account-management'].includes(core.state.route);
    const parallel = twoCol() && (settingsOpen || routeParallel);
    document.body.classList.toggle('t-settings-parallel', parallel);
    const details = openDetailScrims();
    document.querySelectorAll('body > .appearance-scrim.t-set-detail')
      .forEach(el => { if (!details.includes(el)) el.classList.remove('t-set-detail'); });
    details.forEach(el => el.classList.add('t-set-detail'));
    const active = details.length
      ? SET_DETAIL_BY_TITLE[details[details.length - 1].querySelector('.appearance-pop')?.getAttribute('aria-labelledby')]
      : 'none';
    if (document.body.dataset.tSetActive !== active) document.body.dataset.tSetActive = active;
    if (parallel && settingsOpen) paintSetPlaceholder();
    /* 宽档新开设置且无详情时默认打开账号管理（转发点击菜单条目）；
       同一次打开只自动一次，返回关详情后停在占位、不重开。 */
    if (!settingsOpen) setAutoOpenedFor = null;
    else if (parallel && !details.length && setAutoOpenedFor !== scrim) {
      setAutoOpenedFor = scrim;
      scrim.querySelector('[data-account-management]')?.click();
    }
  }
  /* 点左菜单另一分区：捕获阶段先关旧详情（合成点其遮罩，走既有关闭 handler），
     再放行 app.js 委托打开新详情，保证至多一个详情。 */
  document.addEventListener('click', event => {
    if (!document.body.classList.contains('t-settings-parallel')) return;
    /* 点空白（含 rail 区）：平行壳是一个面，详情与菜单一起关，
       不能只关菜单留详情悬空。详情先关、菜单由其既有 handler 关。 */
    if (event.target.classList && event.target.classList.contains('settings-scrim')) {
      openDetailScrims().forEach(scrim => scrim.click());
      return;
    }
    const entry = event.target.closest(
      '.settings-pop-list [data-account-management], .settings-pop-list [data-diagnose-open],'
      + ' .settings-pop-list [data-proxy-open], .settings-pop-list [data-remote-open],'
      + ' .settings-pop-list [data-appearance-open], .settings-pop-list [data-about-open]');
    if (!entry) return;
    const section = entry.hasAttribute('data-account-management') ? 'account'
      : entry.hasAttribute('data-diagnose-open') ? 'diag'
      : entry.hasAttribute('data-proxy-open') ? 'proxy'
      : entry.hasAttribute('data-remote-open') ? 'remote'
      : entry.hasAttribute('data-appearance-open') ? 'appearance' : 'about';
    if (document.body.dataset.tSetActive === section) {
      event.stopPropagation();
      event.preventDefault();
      return;
    }
    openDetailScrims().forEach(scrim => scrim.click());
  }, true);
  const setObserver = new MutationObserver(mutations => {
    const relevant = mutations.some(m => {
      const el = m.target;
      return el === document.body
        || (el.classList && el.classList.contains('appearance-scrim'))
        || (el.closest && el.closest('body > .appearance-scrim'));
    });
    if (relevant) syncSettingsParallel();
  });
  setObserver.observe(document.body, {
    childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'class']
  });

  /* ---------- 事件衔接：包装 Worker1 的 emit，不改其分发 ---------- */
  const worker1Emit = window.VeyraTablet.emit;
  window.VeyraTablet.emit = (name, payload) => {
    worker1Emit(name, payload);
    if (name === 'render' && payload?.page === 'library') {
      enhanceLibrary();
      enhanceDownloadsIn(content);
    } else if (name === 'route') {
      enhanceLibrary();
      enhanceDownloadsIn(content);
      syncSettingsParallel();
    }
  };
  const onWorker2Posture = () => {
    enhanceLibrary();
    enhanceDownloadsIn(content);
    syncSettingsParallel();
  };
  [landscapeQ, wideQ, portraitWideQ, wide1280Q].forEach(q => {
    if (q.addEventListener) q.addEventListener('change', onWorker2Posture);
    else if (q.addListener) q.addListener(onWorker2Posture);
  });
  enhanceLibrary();
  enhanceDownloadsIn(content);
  syncSettingsParallel();
})();
