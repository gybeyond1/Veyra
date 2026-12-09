/* 外观设置 —— 设置项的单一真源。
 *
 * 渲染链路只有一条：state → paint() → HTML data-* + CSS 变量。样式表只读、不判断业务。
 *   data-glass=on|off      → 玻璃全关时退回实底（不模糊、不折射）
 *   data-btn-mat=fuzzy|liquid → 液态玻璃开关：开=液态玻璃(吃折射透镜)/关=模糊
 *   data-bg=light|dark    → 背景：浅色 / 深色（暗色模式开关，color 档已移除）
 *   data-theme=light|dark → 明暗，由 bg 派生（dark→dark，light→light）
 *   data-nav-text=on|off   → 底栏是否显示文字
 *   data-motion=standard|off → 界面动效（开=标准/关=关闭）；WAAPI 动画通过 motion()/motionDuration() 读同一档位
 *   --glass-blur / --glass-hi / --glass-hi-strong / --glass-refract
 *
 * 字段职责（重构要点）：
 *   - bg 是明暗的唯一来源；原先的 theme 字段是写进存档却从不驱动渲染的僵尸，已移除。
 *     系统明暗由 app.js 的 hgTheme 在「本机无存档」时落到 bg 上，之后一律用户说了算。
 *   - material/color/corner 是旧版四维的兼容层：UI 已不暴露，但老存档可能带值且
 *     sunny-theme.css 仍在消费，保留读取只为让老用户主题不突变，不再有独立设置项。
 *   - motion 之外新增 motion()/motionDuration()，让 View Transition 与栈式转场这些
 *     WAAPI 动画能真正响应「界面动效」设置（CSS 的 animation/transition 规则管不到它们）。
 */
(function () {
  'use strict';

  var KEY = 'veyra.appearance.v2';
  var LEGACY_KEY = 'veyra.appearance.v1';
  var DEFAULT = {
    glass: 'on',
    btnMat: 'liquid',
    bg: 'light',
    specular: 138,
    // 默认沿用首页底栏原本的 2.2dp：不在用户没要求的情况下改掉他们已经认可的观感
    blur: 2.2,
    refract: 158,
    navText: 'on',
    motion: 'standard',
    // 旧四维兼容层（无 UI 入口，仅消费老存档，避免老用户主题突变）
    material: 'soft',
    color: 'veyra',
    corner: 'default'
  };
  var root = document.documentElement;

  function clamp(value, min, max) {
    value = Number(value);
    if (isNaN(value)) return min;
    return Math.max(min, Math.min(max, value));
  }

  function rawSaved() {
    try { return localStorage.getItem(KEY) || localStorage.getItem(LEGACY_KEY); }
    catch (error) { return null; }
  }

  function read() {
    var out = {};
    for (var key in DEFAULT) out[key] = DEFAULT[key];
    var raw = rawSaved();
    if (raw) {
      try {
        var saved = JSON.parse(raw);
        for (var name in DEFAULT) {
          if (saved[name] !== undefined && saved[name] !== null) out[name] = saved[name];
        }
        // 旧版只存了 theme；新的「背景」三选一以它为准
        if (saved.bg === undefined && saved.theme) out.bg = saved.theme === 'dark' ? 'dark' : 'light';
        // 旧版默认配色是 blue，UI 无配色选项，存档里的 blue 都是旧默认值，迁移到品牌金
        if (out.color === 'blue') out.color = 'veyra';
      } catch (error) { }
    }
    out.specular = clamp(out.specular, 40, 220);
    out.blur = clamp(out.blur, 0, 24);
    out.refract = clamp(out.refract, 0, 200);
    // 枚举值兜底：存档里的脏数据不能让 data-* 落到 CSS 规则之外
    // 玻璃总开关 UI 已移除（按钮材质=模糊/液态即开关），恒定为 on；
    // 老存档若停在 off 会导致玻璃全关且无入口恢复，这里统一纠正。
    if (out.glass !== 'on') out.glass = 'on';
    if (out.btnMat !== 'fuzzy' && out.btnMat !== 'liquid') out.btnMat = DEFAULT.btnMat;
    // 「彩色背景」档已移除：老存档停在 color 的迁移到 light（暗色模式关=浅色）
    if (out.bg === 'color') out.bg = 'light';
    if (out.bg !== 'light' && out.bg !== 'dark') out.bg = DEFAULT.bg;
    if (out.navText !== 'on' && out.navText !== 'off') out.navText = DEFAULT.navText;
    // 「减少」档已移除（多动画 bug）：老存档停在 reduce 的迁移到 standard（开关=开）
    if (out.motion === 'reduce') out.motion = 'standard';
    if (out.motion !== 'standard' && out.motion !== 'off') out.motion = DEFAULT.motion;
    return out;
  }

  var state = read();

  function paint() {
    // 明暗由 bg 派生，theme 字段不再参与（旧字段已从 state 移除）
    var dark = state.bg === 'dark';
    root.dataset.theme = dark ? 'dark' : 'light';
    root.dataset.bg = state.bg;
    root.dataset.glass = state.glass;
    root.dataset.btnMat = state.btnMat;
    root.dataset.navText = state.navText;
    root.dataset.motion = state.motion;
    root.dataset.material = state.material;
    root.dataset.color = state.color;
    root.dataset.corner = state.corner;

    var spec = state.specular / 100;
    root.style.setProperty('--glass-blur', state.blur.toFixed(1) + 'px');
    root.style.setProperty('--glass-hi', Math.min(0.96, 0.30 * spec).toFixed(3));
    root.style.setProperty('--glass-hi-strong', Math.min(0.98, 0.62 * spec).toFixed(3));
    root.style.setProperty('--glass-refract', String(Math.round(state.refract)));

    var meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) meta.setAttribute('content', dark ? 'dark' : 'light');
    // 折射透镜要跟着强度/材质重挂（dock-refract.js 提供）
    if (typeof window.__veyraRelens === 'function') window.__veyraRelens();
  }

  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (error) { }
  }

  window.VeyraAppearance = {
    get: function () { var out = {}; for (var key in state) out[key] = state[key]; return out; },
    /* 本机是否存过外观：系统明暗跟随只在「从没存过」时接管，存过之后用户说了算。 */
    hasSaved: function () { return !!rawSaved(); },
    /* 动效档位，供 WAAPI 动画读取（CSS 的 animation/transition 规则管不到 element.animate）。 */
    motion: function () { return state.motion; },
    /* 把一个标准时长按当前动效开关换算：开(standard) 原样、关(off) 直接 0。 */
    motionDuration: function (ms) {
      if (state.motion === 'off') return 0;
      return ms;
    },
    set: function (patch) {
      var changed = false;
      for (var key in patch) {
        if (!patch.hasOwnProperty(key) || !state.hasOwnProperty(key)) continue;
        if (state[key] === patch[key]) continue;
        state[key] = patch[key];
        changed = true;
      }
      if (!changed) return;
      paint();
      save();
      // 无论从 UI 点击还是外部 API 改，都同步一次面板选中态（含折射滑杆的禁用态）。
      // syncSelection 在面板未渲染时会安全返回，这里调用是幂等的。
      syncSelection();
      updateSummary();
      if (typeof window.VeyraAppearance.onChange === 'function') window.VeyraAppearance.onChange(state);
    },
    reset: function () {
      for (var key in DEFAULT) state[key] = DEFAULT[key];
      paint();
      save();
      syncSelection();
      updateSummary();
      if (typeof window.VeyraAppearance.onChange === 'function') window.VeyraAppearance.onChange(state);
    }
  };

  paint();

  /* ---------- 文案 ---------- */
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function summaryText() {
    return (state.btnMat === 'liquid' ? '液态玻璃' : '模糊')
      + ' · ' + (state.bg === 'dark' ? '暗色' : '浅色')
      + ' · 高光 ' + Math.round(state.specular) + '%'
      + ' · 模糊 ' + state.blur.toFixed(1) + 'dp';
  }

  function updateSummary() {
    var el = document.querySelector('[data-appearance-summary]');
    if (el) el.textContent = summaryText();
  }

  /* ---------- 面板 ---------- */
  var ARROW = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"'
    + ' stroke-linecap="round" stroke-linejoin="round"><path d="m9 5 7 7-7 7"/></svg>';

  var CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"'
    + ' stroke-linecap="round" stroke-linejoin="round"><path d="m5 13 4 4L19 7"/></svg>';

  /* 预览直接复用当前真实底栏的四项导航和 SVG，去掉 id/业务事件后交给同一玻璃引擎。
     不维护第二套图标，也不克隆真实节点 id。 */
  function previewDockHtml() {
    var dock = document.getElementById('dock');
    if (!dock) return '';
    var clone = dock.cloneNode(true);
    clone.removeAttribute('id');
    clone.removeAttribute('aria-label');
    clone.removeAttribute('data-lens');
    clone.removeAttribute('data-sunny-glass');
    clone.removeAttribute('data-glass-renderer');
    clone.className = 'ap-preview-bar ap-preview-dock';
    clone.querySelectorAll('[id]').forEach(function (node) { node.removeAttribute('id'); });
    clone.querySelectorAll('[style]').forEach(function (node) { node.removeAttribute('style'); });
    clone.querySelectorAll('[data-lens],[data-sunny-glass],[data-glass-renderer]').forEach(function (node) {
      node.removeAttribute('data-lens');
      node.removeAttribute('data-sunny-glass');
      node.removeAttribute('data-glass-renderer');
    });
    clone.querySelectorAll('button').forEach(function (button, index) {
      button.removeAttribute('data-nav');
      button.classList.remove('drag-over', 'dim', 'holding');
      button.classList.toggle('active', index === 0);
      button.tabIndex = -1;
    });
    return clone.outerHTML;
  }

  function switchRow(label, key, on) {
    return '<div class="ap-row"><span class="ap-row-title">' + label + '</span>'
      + '<button type="button" class="ap-switch" data-switch="' + key + '" role="switch"'
      + ' aria-pressed="' + (on ? 'true' : 'false') + '" aria-label="' + label + '"><i></i></button></div>';
  }

  function slider(key, label, value, min, max, step, unit, note) {
    return '<div class="ap-slider">'
      + '<div class="ap-slider-head"><span>' + label + '</span>'
      + '<b data-out="' + key + '">' + value + unit + '</b></div>'
      + '<input type="range" min="' + min + '" max="' + max + '" step="' + step + '"'
      + ' value="' + value + '" data-range="' + key + '" aria-label="' + label + '">'
      + (note ? '<small class="ap-slider-note" data-note="' + key + '">' + note + '</small>' : '')
      + '</div>';
  }

  function panelHtml() {
    /* 三组分段统一改为开关：液态玻璃(开=liquid/关=fuzzy)、暗色模式(开=dark/关=light)、
       界面动效(开=standard/关=off)。玻璃总开关 data-glass 在 read() 里恒为 on。 */
    return '<div class="ap-sec">'
      +   switchRow('液态玻璃', 'btnMat', state.btnMat === 'liquid')
      +   switchRow('暗色模式', 'bg', state.bg === 'dark')
      +   switchRow('显示导航文字', 'navText', state.navText === 'on')
      +   switchRow('界面动效', 'motion', state.motion === 'standard')
      + '</div>'

      + '<div class="ap-sec">'
      +   slider('specular', '高光强度', Math.round(state.specular), 40, 220, 1, '%')
      +   slider('blur', '模糊程度', state.blur.toFixed(1), 0, 24, 0.1, ' dp')
      +   slider('refract', '折射强度', Math.round(state.refract), 0, 200, 1, '%', ' ')
      + '</div>'

      + '<div class="ap-sec">'
      +   '<div class="ap-preview">'
      +     '<div class="ap-preview-scroll"><div class="ap-preview-art"></div></div>'
      +     previewDockHtml()
      +   '</div>'
      + '</div>';
  }

  /* ---------- 弹窗 ---------- */
  function renderPop(pop) {
  /* 与其他设置项弹窗（账号/取址/关于等）统一为「标题 + 内容」结构：
     只有一行标题，没有说明行、没有底部按钮；点遮罩外部或返回键关闭。
     外观改动即时生效，不必额外点完成。 */
  pop.innerHTML = '<div class="appearance-head"><h2 id="appearance-title">外观</h2></div>'
      + '<div class="appearance ap-panel" id="appearance-panel">' + panelHtml() + '</div>';
  }

  window.renderAppearance = function () {
    return '<section><button type="button" class="settings-link appearance-entry"'
      + ' data-appearance-open aria-haspopup="dialog">'
      + '<span><strong>外观</strong><small data-appearance-summary>' + esc(summaryText()) + '</small></span>'
      + ARROW + '</button></section>';
  };

  var scrim = null;

  function ensurePop() {
    if (scrim && document.body.contains(scrim)) return scrim;
    scrim = document.createElement('div');
    scrim.className = 'appearance-scrim';
    scrim.hidden = true;
    scrim.innerHTML = '<div class="appearance-pop account-pop" role="dialog" aria-modal="true"'
      + ' aria-labelledby="appearance-title"></div>';
    document.body.appendChild(scrim);
    var pop = scrim.querySelector('.appearance-pop');
    renderPop(pop);

    // 滑杆：input 事件就地改 + 就地刷数值，拖的时候预览同步变
    pop.addEventListener('input', function (event) {
      var range = event.target.closest('[data-range]');
      if (!range) return;
      var key = range.dataset.range;
      var value = key === 'blur' ? Number(range.value) : Math.round(Number(range.value));
      window.VeyraAppearance.set(key === 'blur' ? { blur: value } : buildRangePatch(key, value));
      var out = pop.querySelector('[data-out="' + key + '"]');
      if (out) out.textContent = (key === 'blur' ? Number(range.value).toFixed(1) + ' dp' : value + '%');
      updateSummary();
    });

    pop.addEventListener('click', function (event) {
      if (event.target.closest('[data-appearance-close]')) { closePop(); return; }
      var sw = event.target.closest('[data-switch]');
      if (sw) {
        var key = sw.dataset.switch;
        var on = sw.getAttribute('aria-pressed') !== 'true';
        var patch = {};
        if (key === 'glass') patch.glass = on ? 'on' : 'off';
        else if (key === 'motion') patch.motion = on ? 'standard' : 'off';
        else if (key === 'btnMat') patch.btnMat = on ? 'liquid' : 'fuzzy';
        else if (key === 'bg') patch.bg = on ? 'dark' : 'light';
        else patch.navText = on ? 'on' : 'off';
        window.VeyraAppearance.set(patch);
        syncSelection();
        updateSummary();
        return;
      }
      var option = event.target.closest('[data-group] button');
      if (option) {
        var group = option.closest('[data-group]').dataset.group;
        var patch = {};
        patch[group] = option.dataset.value;
        window.VeyraAppearance.set(patch);
        syncSelection();
        updateSummary();
        return;
      }
      if (event.target.closest('[data-appearance-reset]')) {
        window.VeyraAppearance.reset();
        renderPop(pop);
        syncSelection();
      }
    });

    scrim.addEventListener('click', function (event) {
      if (event.target === scrim) closePop();
    });
    return scrim;
  }

  function buildRangePatch(key, value) {
    var patch = {};
    patch[key] = value;
    return patch;
  }

  function openPop() {
    ensurePop();
    syncSelection();
    scrim.hidden = false;
    document.body.classList.add('appearance-open');
  }

  function closePop() {
    if (!scrim || scrim.hidden) return;
    scrim.hidden = true;
    document.body.classList.remove('appearance-open');
  }

  /** 系统侧滑/返回键拦截入口（由 app.js hgBack 调用）。 */
  window.__veyraAppearanceBack = function () {
    if (scrim && !scrim.hidden) { closePop(); return true; }
    return false;
  };

  /** 供 hgPredictiveBackStart 判断：外观弹窗是否打开。 */
  window.__veyraAppearanceOpen = function () {
    return !!(scrim && !scrim.hidden);
  };

  function syncSelection() {
    var panel = scrim && document.body.contains(scrim)
      ? scrim.querySelector('#appearance-panel')
      : document.getElementById('appearance-panel');
    if (!panel) return;
    panel.querySelectorAll('[data-group]').forEach(function (group) {
      var key = group.dataset.group;
      group.querySelectorAll('button').forEach(function (button) {
        var on = button.dataset.value === state[key];
        button.setAttribute('aria-pressed', on ? 'true' : 'false');
        var tick = button.querySelector('.ap-tick');
        if (on && !tick) {
          button.insertAdjacentHTML('afterbegin', '<i class="ap-tick">' + CHECK + '</i>');
        } else if (!on && tick) {
          tick.remove();
        }
      });
    });
    panel.querySelectorAll('[data-switch]').forEach(function (button) {
      var key = button.dataset.switch;
      var on = key === 'glass' ? state.glass === 'on'
        : key === 'motion' ? state.motion === 'standard'
        : key === 'btnMat' ? state.btnMat === 'liquid'
        : key === 'bg' ? state.bg === 'dark'
        : state.navText === 'on';
      button.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    panel.querySelectorAll('[data-range]').forEach(function (range) {
      var key = range.dataset.range;
      range.value = key === 'blur' ? state.blur : state[key];
      var out = panel.querySelector('[data-out="' + key + '"]');
      if (out) out.textContent = key === 'blur' ? state.blur.toFixed(1) + ' dp' : Math.round(state[key]) + '%';
    });
    // 折射只在「玻璃开 + 液态材质」下有透镜可作用；模糊材质/关玻璃时整条隐藏，
    // 不留一条拖了没反应的灰滑杆占地方。切回液态玻璃自动恢复显示。不改 state 里的值。
    var refract = panel.querySelector('[data-range="refract"]');
    if (refract) {
      var active = state.glass === 'on' && state.btnMat === 'liquid';
      var wrap = refract.closest('.ap-slider');
      if (wrap) wrap.hidden = !active;
    }
  }

  /** 设置页渲染完调用：刷新入口文案/选中态，并挂一次性全局事件。 */
  window.bindAppearance = function () {
    updateSummary();
    syncSelection();
    if (window.__veyraAppearanceWired) return;
    window.__veyraAppearanceWired = true;
    document.addEventListener('click', function (event) {
      if (event.target.closest('[data-appearance-open]')) { openPop(); return; }
      if (!scrim || scrim.hidden) return;
      if (event.target.closest('[data-nav],[data-back]')) closePop();
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') closePop();
    });
  };
})();
