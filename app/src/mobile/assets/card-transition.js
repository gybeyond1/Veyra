/* App Store style card controller for the WebView. Layout/gesture adaptation is
 * local; settling uses the MIT-licensed flip-toolkit spring (bundled offline).
 * One geometry model drives opening, interactive dismissal, cancellation and return.
 */
(() => {
  const mix = (a, b, p) => a + (b - a) * p;
  const clamp = value => Math.max(0, Math.min(1, value));
  const rect = value => ({ x: value.left, y: value.top, w: value.width, h: value.height });
  const local = (value, origin) => ({ x: value.left - origin.left, y: value.top - origin.top, w: value.width, h: value.height });
  const interpolate = (a, b, p) => Object.fromEntries(Object.keys(a).map(key => [key, mix(a[key], b[key], p)]));
  const position = value => value.split(' ').map(part => parseFloat(part) / 100);
  const stripIds = node => { node.removeAttribute('id'); node.querySelectorAll('[id]').forEach(child => child.removeAttribute('id')); };

  class CardTransition {
    static capture(trigger) {
      const element = trigger?.closest('.film-card,.history-card,.hero,.category-spotlight');
      if (!element) return null;
      const art = element.querySelector('.poster,.history-poster') || element;
      const image = art.querySelector('.hero-slide:last-child img,img[data-cover]');
      const title = element.querySelector('.film-title,.history-copy strong,.hero-copy h2,.category-spotlight-copy h2,h2');
      const bounds = element.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return null;
      /* hero / category-spotlight 是整屏大卡：标题就压在海报上、还自带「本周焦点/立即观看/
         01/01」角标。这套 morph 转场是为「小海报卡片→详情」设计的，拿大卡当起点会让
         标题替身压在海报自带文字上、角标跟着放大和详情页内容打架。对这两种大卡：
         不取标题替身（由详情页 h1 接管）、不克隆 hero 专属 extras。 */
      const heroEntry = Boolean(element.closest('.hero,.category-spotlight'));
      /* hero 大卡：标题替身不从「压在海报上的 hero h2」起步（会跟海报自带剧名重叠），
         改为从目标位置直接显示；它的文字仍取详情页 h1，由 prepare 的 title 变量提供。 */
      const sourceTitle = heroEntry ? null : title;
      const header = document.querySelector('#app > .app-top').cloneNode(true);
      stripIds(header);
      return {
        element, heroEntry, bounds: rect(bounds), art: rect(art.getBoundingClientRect()),
        title: sourceTitle ? rect(sourceTitle.getBoundingClientRect()) : null,
        titleSize: sourceTitle ? parseFloat(getComputedStyle(sourceTitle).fontSize) : 12,
        titleText: sourceTitle?.textContent || '',
        titleColor: sourceTitle ? getComputedStyle(sourceTitle).color : getComputedStyle(element).color,
        radius: parseFloat(getComputedStyle(art).borderRadius) || 10,
        image: image?.naturalWidth ? image.currentSrc || image.src : '',
        imageWidth: image?.naturalWidth || 1, imageHeight: image?.naturalHeight || 1,
        imagePosition: position(image ? getComputedStyle(image).objectPosition : '50% 50%'), header,
        compact: document.getElementById('compact-category').cloneNode(true),
        extras: [...element.querySelectorAll(heroEntry
          ? '.poster-score,.history-status,.history-hint,.progress'
          : '.poster-score,.film-info,.history-status,.history-hint,.progress,.hero-label,.hero-action,.hero-index,.category-spotlight-copy button')].map(node => {
          const style = getComputedStyle(node);
          return { node: node.cloneNode(true), rect: rect(node.getBoundingClientRect()),
            font: style.font, color: style.color, background: style.backgroundColor, radius: style.borderRadius };
        })
      };
    }

    constructor(options) {
      Object.assign(this, options);
      this.phase = 'ready';
      this.revealing = false;
      this.reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
      this.onClick = event => {
        if (this.phase !== 'opened' && !event.target.closest('[data-back]')) {
          event.preventDefault(); event.stopImmediatePropagation();
        }
      };
      this.app.addEventListener('click', this.onClick, true);
    }

    prepare(opening) {
      this.returning = !opening;
      this.revealing = false;
      const origin = this.app.getBoundingClientRect();
      this.width = origin.width; this.height = origin.height;
      this.full = { x: 0, y: 0, w: this.width, h: this.height, radius: 0, shape: 1, contentScale: 1 };
      this.small = { x: this.source.bounds.x - origin.left, y: this.source.bounds.y - origin.top,
        w: this.source.bounds.w, h: this.source.bounds.h, radius: this.source.radius, shape: 0, contentScale: 1 };
      const art = this.content.querySelector('.detail-art');
      const title = this.content.querySelector('.detail-copy h1');
      this.hasTargetArt = Boolean(art); this.hasTargetTitle = Boolean(title);
      this.targetArt = art ? local(art.getBoundingClientRect(), origin) : { x: 0, y: -this.scroll.scrollTop, w: this.width, h: 385 };
      this.targetTitle = title ? local(title.getBoundingClientRect(), origin) : { x: 20, y: 330 - this.scroll.scrollTop, w: this.width - 40, h: 32 };
      this.titleSize = title ? parseFloat(getComputedStyle(title).fontSize) : 26;
      this.titleColor = (title ? getComputedStyle(title).color : getComputedStyle(this.app).color).match(/[\d.]+/g).slice(0, 3).map(Number);
      this.sourceColor = this.source.titleColor.match(/[\d.]+/g).slice(0, 3).map(Number);
      const style = getComputedStyle(this.app);
      this.deviceCorners = ['topLeft', 'topRight', 'bottomRight', 'bottomLeft'].map(name =>
        parseFloat(style.getPropertyValue(`--screen-corner-${name}`)) || 22);
      this.deviceRadius = Math.max(...this.deviceCorners);
      const stage = document.createElement('div');
      stage.className = 'card-transition-stage';
      stage.setAttribute('aria-hidden', 'true');
      const headerClone = this.source.header.cloneNode(true);
      // 转场层里的页头不是 #app 的直接子元素，data-route 的显示规则命中不了：
      // 按「返回哪一页」显式打开头像，否则详情返回底栏页时头像会在动画中消失。
      headerClone.classList.toggle('show-account-avatar', ['home', 'category', 'library'].includes(this.snapshot.route));
      stage.appendChild(headerClone);
      const compact = this.source.compact.cloneNode(true);
      stripIds(compact); compact.classList.add('card-background-compact'); stage.appendChild(compact);
      /* hero 大卡是浅色页面上的近全屏卡：放大时卡片外那圈白色列表快照，和详情页的
         沉浸模糊底反差极大（慢放下就是底部一条白 + 导航条）。对 hero 入口，用一层
         详情封面模糊底盖住列表快照，让卡片内外同色，不再有白色割裂。普通海报卡保留
         原来的列表快照（那才是 morph 的空间感来源）。 */
      if (this.source.heroEntry && this.source.image) {
        const backdrop = document.createElement('div');
        backdrop.className = 'card-transition-backdrop';
        const backImg = document.createElement('img');
        backImg.src = this.source.image; backImg.alt = '';
        backdrop.appendChild(backImg);
        stage.appendChild(backdrop);
        this.backdrop = backdrop;
      } else this.backdrop = null;
      const viewport = document.createElement('div');
      viewport.className = 'card-transition-background';
      const offset = document.createElement('div');
      offset.style.transform = `translateY(${-this.snapshot.scrollTop}px)`;
      offset.appendChild(this.snapshot.pageNode);
      if (this.snapshot.route === 'category') this.snapshot.pageNode.classList.toggle('is-collapsed', Boolean(this.snapshot.compactHeld));
      viewport.appendChild(offset); stage.appendChild(viewport);
      this.app.appendChild(stage);
      viewport.querySelectorAll('.film-row,.filter-row,.home-tag-scroll').forEach((row, index) => {
        row.scrollLeft = this.snapshot.horizontalScroll?.[index] || 0;
      });
      // The real source stays in the background; do not show a duplicate beneath the morph.
      this.sourceVisibility = this.source.element.style.visibility;
      this.source.element.style.visibility = 'hidden';
      const shadow = document.createElement('div');
      shadow.className = 'card-transition-shadow';
      shadow.setAttribute('aria-hidden', 'true');
      shadow.style.width = this.width + 'px'; shadow.style.height = this.height + 'px';
      // Rasterize the soft edge once; changing its radius in draw() repaints the
      // viewport-sized shadow on every frame. Transform/opacity stay composited.
      shadow.style.borderRadius = this.deviceCorners.map(corner => corner + 'px').join(' ');
      this.app.appendChild(shadow); this.shadow = shadow;
      const surface = document.createElement('div');
      surface.className = 'card-transition-surface';
      surface.style.width = `${this.width}px`; surface.style.height = `${this.height}px`;
      const body = document.createElement('div');
      body.className = 'card-transition-body';
      body.style.width = `${this.width}px`; body.style.height = `${this.height}px`;
      const page = document.createElement('div');
      page.className = 'card-transition-page';
      page.style.transform = `translateY(${-this.scroll.scrollTop}px)`;
      const clone = this.content.cloneNode(true);
      stripIds(clone); page.appendChild(clone); body.appendChild(page);
      this.copy = clone.querySelector('.detail-copy');
      this.back = clone.querySelector('.detail-back');
      const photo = document.createElement('div');
      photo.className = 'card-transition-photo';
      /* 剧照淡出改成 alpha 遮罩，挂在「刚好等于剧照区域」的裁切框上，和详情页 .detail-art img
         同一套做法。之前这里是给 photo 加 clipPath + 一层 var(--bg) 渐变覆盖，
         两者在非整数 DPR 下各自吸附像素，交界处会露出一行剧照像素 —— 就是那条横线。 */
      const fade = document.createElement('div');
      fade.className = 'card-transition-fade';
      const image = document.createElement('img');
      image.alt = ''; image.src = this.source.image;
      image.hidden = !this.source.image;
      image.style.width = `${this.width}px`;
      image.style.height = `${this.width * this.source.imageHeight / this.source.imageWidth}px`;
      fade.appendChild(image); photo.appendChild(fade); body.appendChild(photo);
      const label = document.createElement('div');
      label.className = 'card-transition-title';
      label.textContent = title?.textContent || this.source.titleText;
      label.style.fontSize = `${this.titleSize}px`;
      label.style.width = `${this.targetTitle.w}px`;
      body.appendChild(label); surface.appendChild(body); this.app.appendChild(surface);
      const extras = document.createElement('div');
      extras.className = 'card-transition-extras';
      for (const item of this.source.extras) {
        stripIds(item.node);
        Object.assign(item.node.style, { position: 'absolute', left: `${item.rect.x - this.source.bounds.x}px`,
          top: `${item.rect.y - this.source.bounds.y}px`, right: 'auto', bottom: 'auto',
          width: `${item.rect.w}px`, height: `${item.rect.h}px`, margin: '0',
          font: item.font, color: item.color, background: item.background, borderRadius: item.radius });
        extras.appendChild(item.node);
      }
      body.appendChild(extras); this.extras = extras;
      this.stage = stage; this.surface = surface; this.body = body;
      this.photo = photo; this.fade = fade; this.image = image; this.label = label;
      this.app.classList.add('card-transition-active');
      this.lastShape = null;
      this.current = opening ? { ...this.small } : { ...this.full };
      this.draw(this.current);
    }

    draw(geometry) {
      if (!this.surface) return;
      this.current = geometry;
      const { x, y, w, h, radius } = geometry;
      const p = clamp(geometry.shape);
      const sx = w / this.width, sy = h / this.height;
      this.surface.style.transform = `translate3d(${x}px,${y}px,0) scale(${sx},${sy})`;
      const corners = this.deviceCorners.map(corner => radius * mix(1, corner / this.deviceRadius, p));
      this.surface.style.borderRadius = `${corners.map(corner => `${corner / sx}px`).join(' ')} / ${corners.map(corner => `${corner / sy}px`).join(' ')}`;
      // The shadow is a sibling of the clipped surface, so it can extend naturally.
      this.shadow.style.transform = this.surface.style.transform;
      const lifted = clamp((1 - Math.min(sx, sy)) / .08);
      const merging = clamp(p / .18);
      this.shadow.style.opacity = String(this.returning ? lifted * merging : 0);
      // Counter-scale the page so text and controls never stretch with the card bounds.
      this.body.style.transform = `scale(${geometry.contentScale / sx},${geometry.contentScale / sy})`;
      // During a drag the entire page moves/scales, while its internal layout stays
      // unchanged. Avoid redoing image crops, title colors and opacity on every tick.
      if (p === this.lastShape) return;
      this.lastShape = p;
      this.extras.style.opacity = String((1 - p) * (1 - p));
      /* 正文不用连续 opacity 淡入：灰蒙蒙一层层压在模糊背景上，慢放尤其难看。
         改成开关式——卡片没到 ~92% 时完全不渲染正文，到了瞬间以不透明度 1 出现，
         交给后面的 reveal 交叉淡出去衔接真实详情页。返回时同一开关反向收起。 */
      const contentShown = p >= 0.92 ? '1' : '0';
      if (this.copy) this.copy.style.opacity = contentShown;
      if (this.back) this.back.style.opacity = String(p * p);
      const sourceArt = { x: this.source.art.x - this.source.bounds.x, y: this.source.art.y - this.source.bounds.y,
        w: this.source.art.w, h: this.source.art.h };
      const art = interpolate(sourceArt, this.targetArt, p);
      this.photo.style.transform = `translate3d(${art.x}px,${art.y}px,0)`;
      this.fade.style.width = `${art.w}px`;
      this.fade.style.height = `${art.h}px`;
      // Uniform image scale + moving crop, rather than stretching a portrait into a landscape.
      const imageHeight = this.width * this.source.imageHeight / this.source.imageWidth;
      const scale = Math.max(art.w / this.width, art.h / imageHeight);
      const px = mix(this.source.imagePosition[0] || .5, .5, p);
      const py = mix(this.source.imagePosition[1] || .5, .25, p);
      this.image.style.transform = `translate3d(${(art.w - this.width * scale) * px}px,${(art.h - imageHeight * scale) * py}px,0) scale(${scale})`;
      this.photo.style.opacity = String(this.source.image ? this.hasTargetArt ? 1 : 1 - p : 0);
      const start = this.source.title ? { x: this.source.title.x - this.source.bounds.x, y: this.source.title.y - this.source.bounds.y,
        w: this.source.title.w, h: this.source.title.h } : this.targetTitle;
      const title = interpolate(start, this.targetTitle, p);
      const fontScale = mix(this.source.titleSize / this.titleSize, 1, p);
      this.label.style.transform = `translate3d(${title.x}px,${title.y}px,0) scale(${fontScale})`;
      this.label.style.color = `rgb(${this.titleColor.map((channel, index) => Math.round(mix(this.sourceColor[index], channel, p))).join(',')})`;
      /* hero 大卡：标题替身用 targetTitle 绝对坐标，展开早期 surface 还在 hero 原位，
         这个坐标会落在海报上变成压字。所以 hero 入口的标题跟正文一样，接近铺满才出现。 */
      this.label.style.opacity = this.source.heroEntry ? (p >= 0.92 ? '1' : '0') : String(this.hasTargetTitle ? 1 : 1 - p);
      this.label.style.clipPath = p < .5 ? `inset(0 ${Math.max(0, this.targetTitle.w - start.w / fontScale)}px 0 0)` : 'none';
    }

    stop() {
      this.spring?.destroy(); this.spring = null;
      if (this.frame) cancelAnimationFrame(this.frame);
      this.frame = null;
    }

    settle(target, closing = false) {
      this.stop();
      this.phase = closing ? 'closing' : 'settling';
      const start = { ...this.current };
      const finish = () => {
        this.spring = null;
        if (closing) {
          this.cleanup();
          this.phase = 'closed';
          this.onClose();
          return;
        }
        this.reveal();
      };
      if (this.reduced) { finish(); return; }
      /* 展开/收起弹簧：折中刚度，到位约 300ms（比最初 300/34 的 250ms 略缓，比上一版
         120/22 的 393ms 利落），阻尼比≈1 无回弹突停。配合 draw() 里正文延后淡入 ——
         上一版只调慢弹簧，反而把「缩着整页详情内容」的中间态放慢给人看，又乱又难看；
         现在中间态只有封面+标题+模糊底，铺满后才淡入正文。 */
      this.spring = FlipToolkit.spring({
        config: { stiffness: closing ? 240 : 180, damping: closing ? 26 : 24, overshootClamping: true },
        onUpdate: p => this.draw(interpolate(start, target, clamp(p))), onComplete: finish
      });
    }

    /* 落地那一刻不要硬切：转场层的替身剧照淡出，真实详情页的剧照淡入，
       两张图位置逐像素重合，交叉的 220ms 里没有任何底色露出来。
       真实剧照还没解码完就先等它（最多 420ms），否则淡到最后会闪一下空白。 */
    reveal() {
      if (!this.surface || this.revealing) return;
      this.revealing = true;
      this.phase = 'opened';
      this.surface.style.pointerEvents = 'none';
      const ghost = this.surface.querySelector('.card-transition-page .detail-art img');
      if (ghost && !ghost.getAttribute('src') && this.source.image) ghost.src = this.source.image;
      const begin = () => {
        if (!this.surface || !this.revealing) return;
        this.surface.classList.add('is-revealing');
        this.label.style.transition = 'opacity .2s linear';
        this.label.style.opacity = '0';
        this.revealTimer = setTimeout(() => this.cleanup(), 260);
      };
      const live = this.content.querySelector('.detail-art img');
      if (live && !(live.complete && live.naturalWidth > 0)) {
        let fired = false;
        const go = () => {
          if (fired) return;
          fired = true; clearTimeout(guard);
          begin();
        };
        const guard = setTimeout(go, 420);
        this.revealGuard = guard;
        live.addEventListener('load', go, { once: true });
        live.addEventListener('error', go, { once: true });
        return;
      }
      begin();
    }

    open() {
      this.prepare(true);
      this.phase = 'opening';
      this.settle(this.full);
    }

    begin() {
      if (['closing', 'closed', 'disposed'].includes(this.phase)) return false;
      this.unreveal();
      if (!this.surface) this.prepare(false);
      this.returning = true;
      this.stop(); this.phase = 'dragging'; this.dragBase = { ...this.current };
      return true;
    }

    drag(dx, dy, progress, edge = false) {
      if (this.phase !== 'dragging') return;
      const p = clamp(progress);
      const scale = 1 - .22 * p;
      const base = this.dragBase;
      const geometry = { x: base.x + dx + base.w * (1 - scale) * .5, y: base.y + dy,
        w: base.w * scale, h: base.h * scale,
        radius: mix(base.radius, this.deviceRadius, clamp(p * 5)), shape: base.shape, contentScale: base.contentScale * scale };
      if (edge) geometry.y = base.y + base.h * (1 - scale) * .5;
      this.pendingGeometry = geometry;
      if (!this.frame) this.frame = requestAnimationFrame(() => {
        this.frame = null; this.draw(this.pendingGeometry);
      });
    }

    predictive(progress, fromRight) {
      this.drag((fromRight ? -1 : 1) * this.width * progress * .48, 0, progress, true);
    }

    flush() {
      if (!this.frame) return;
      cancelAnimationFrame(this.frame); this.frame = null;
      this.draw(this.pendingGeometry);
    }

    cancel() { this.flush(); if (this.surface) this.settle(this.full); }
    close() {
      if (this.phase === 'closing') return;
      this.unreveal();
      if (!this.surface) this.prepare(false);
      this.returning = true;
      this.flush(); this.settle(this.small, true);
    }

    /* 详情页不接管任何触摸手势：不支持下拉关闭。
       返回只有两条路——系统返回键/侧滑返回（走 app.js 的 hgBack → detailCard.close()
       或 detailCard.begin() 的预测性返回预览），以及页面自己的返回逻辑。
       之前那套「滑到顶部继续往下拉就缩小卡片退出」的手势已删除：手指在内容区滑动、
       惯性滑到顶后还没抬手，剩余位移会被当成下拉，直接把详情页收掉。 */

    /* 落地的交叉淡出还没走完用户就按了返回：把转场层恢复成「替身剧照可见」的样子再缩回去 */
    unreveal() {
      if (!this.revealing) return;
      this.revealing = false;
      clearTimeout(this.revealTimer); this.revealTimer = null;
      clearTimeout(this.revealGuard); this.revealGuard = null;
      if (this.surface) {
        this.surface.classList.remove('is-revealing');
        this.surface.style.pointerEvents = '';
      }
      if (this.label) { this.label.style.transition = ''; this.label.style.opacity = '1'; }
    }

    cleanup() {
      clearTimeout(this.revealTimer); this.revealTimer = null;
      clearTimeout(this.revealGuard); this.revealGuard = null;
      this.revealing = false;
      this.source.element.style.visibility = this.sourceVisibility || '';
      if (this.stage?.contains(this.snapshot.pageNode)) this.snapshot.pageNode.remove();
      this.stage?.remove(); this.surface?.remove(); this.shadow?.remove();
      this.stage = null; this.surface = null; this.shadow = null;
      this.app.classList.remove('card-transition-active');
    }

    dispose() {
      this.stop(); this.cleanup(); this.phase = 'disposed';
      this.app.removeEventListener('click', this.onClick, true);
    }
  }
  window.HGCardTransition = CardTransition;
})();
