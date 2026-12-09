/* Stack-style page transition for the WebView.
 * Opening a detail pushes it in from the right while the list behind slides
 * slightly left (parallax depth); returning pops it back out. The whole page
 * is one flat layer — no card morph, no content reflow — so even slow motion
 * is clean. Layout/gesture adaptation is local; motion uses WAAPI with a
 * cubic-bezier ease and falls back to an instant swap when motion is reduced.
 */
(() => {
  const clamp = value => Math.max(0, Math.min(1, value));
  const rect = value => ({ x: value.left, y: value.top, w: value.width, h: value.height });
  const stripIds = node => { node.removeAttribute('id'); node.querySelectorAll('[id]').forEach(child => child.removeAttribute('id')); };

  /* 栈式推进时长：进详情、返回都用 700ms。列表视差位移比例（详情占满时列表退到的位置）。 */
  const DURATION = 700;
  const EASE = 'cubic-bezier(0.32, 0.72, 0, 1)';
  const LIST_PARALLAX = 0.28;
  /* 详情从右侧推进来时，左边缘的一层薄阴影随推进渐显，制造“叠在列表之上”的层次。 */
  const EDGE_SHADOW = '-14px 0 34px rgba(0,0,0,0.30)';

  class CardTransition {
    static capture(trigger) {
      const element = trigger?.closest('.film-card,.history-card,.hero,.category-spotlight');
      if (!element) return null;
      const art = element.querySelector('.poster,.history-poster') || element;
      const image = art.querySelector('.hero-slide:last-child img,img[data-cover]');
      const bounds = element.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return null;
      const header = document.querySelector('#app > .app-top').cloneNode(true);
      stripIds(header);
      return {
        element, bounds: rect(bounds),
        image: image?.naturalWidth ? image.currentSrc || image.src : '',
        imageWidth: image?.naturalWidth || 1, imageHeight: image?.naturalHeight || 1,
        header,
        compact: document.getElementById('compact-category').cloneNode(true)
      };
    }

    constructor(options) {
      Object.assign(this, options);
      this.phase = 'ready';
      this.revealing = false;
      /* 动效档位以 App 内「界面动效」设置为准（无设置时回退到系统 prefers-reduced-motion）。
         WAAPI 的 element.animate 不受 CSS data-motion 规则约束，必须在这里显式读。 */
      const A = window.VeyraAppearance;
      this.motion = A ? A.motion() : (matchMedia('(prefers-reduced-motion: reduce)').matches ? 'reduce' : 'standard');
      this.reduced = this.motion !== 'standard';
      this.duration = A ? A.motionDuration(DURATION) : (this.reduced ? Math.min(120, DURATION) : DURATION);
      this.onClick = event => {
        if (this.phase !== 'opened' && !event.target.closest('[data-back]')) {
          event.preventDefault(); event.stopImmediatePropagation();
        }
      };
      this.app.addEventListener('click', this.onClick, true);
    }

    /* 构建转场层：底下一层是列表快照（会随推进往左退），上面一层是详情整页（从右推进来）。 */
    prepare(opening) {
      this.returning = !opening;
      const origin = this.app.getBoundingClientRect();
      this.width = origin.width; this.height = origin.height;

      const stage = document.createElement('div');
      stage.className = 'card-transition-stage';
      stage.setAttribute('aria-hidden', 'true');
      const headerClone = this.source.header.cloneNode(true);
      headerClone.classList.toggle('show-account-avatar', ['home', 'category', 'library'].includes(this.snapshot.route));
      stage.appendChild(headerClone);
      const compact = this.source.compact.cloneNode(true);
      stripIds(compact); compact.classList.add('card-background-compact'); stage.appendChild(compact);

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
      this.listLayer = viewport;

      /* 详情整页：直接克隆真实详情 DOM，铺满窗口，内容全程不缩放、不重组。 */
      const surface = document.createElement('div');
      surface.className = 'card-transition-surface card-transition-push';
      surface.style.width = `${this.width}px`; surface.style.height = `${this.height}px`;
      const clone = this.content.cloneNode(true);
      stripIds(clone); surface.appendChild(clone);
      this.app.appendChild(surface);

    this.stage = stage; this.surface = surface;
    this.app.classList.add('card-transition-active');
    /* 返回（pop）时让真底栏在转场期间就显示：它 z-index:9 位于 stage(8) 之上、
       surface(13) 之下，列表快照随详情滑出而露出时底栏已在原位，落地不再突然跳出。 */
    if (this.returning) this.app.classList.add('card-transition-returning');
      /* p=0 列表态（详情在屏幕右外、列表原位），p=1 详情态（详情铺满、列表左退）。 */
      this.current = opening ? 0 : 1;
      this.paint(this.current);
    }

    /* 单一进度 p 驱动两层：详情 translateX (1-p)*W，列表 translateX -p*W*PARALLAX。
       阴影随推进渐显。只写 transform/opacity，全程合成层。 */
    paint(p) {
      if (!this.surface) return;
      p = clamp(p);
      this.current = p;
      const detailX = (1 - p) * this.width;
      const listX = -p * this.width * LIST_PARALLAX;
      this.surface.style.transform = `translate3d(${detailX}px,0,0)`;
      if (this.listLayer) this.listLayer.style.transform = `translate3d(${listX}px,0,0)`;
      this.surface.style.boxShadow = p > 0.02 && p < 0.999 ? EDGE_SHADOW : 'none';
    }

    stop() {
      this.animation?.cancel(); this.animation = null;
      if (this.frame) cancelAnimationFrame(this.frame);
      this.frame = null;
    }

    /* 用 WAAPI 把 current 补间到 target。onComplete 落地。reduced-motion 直接跳到终点。 */
    animateTo(target, onComplete) {
      this.stop();
      const from = this.current;
      const finish = () => {
        this.animation = null;
        this.paint(target);
        onComplete?.();
      };
      if (this.reduced || Math.abs(target - from) < 0.001) { finish(); return; }
      const detailFrom = (1 - from) * this.width, detailTo = (1 - target) * this.width;
      const listFrom = -from * this.width * LIST_PARALLAX, listTo = -target * this.width * LIST_PARALLAX;
      const frames = [
        { transform: `translate3d(${detailFrom}px,0,0)`, boxShadow: from > 0.02 && from < 0.999 ? EDGE_SHADOW : 'none' },
        { transform: `translate3d(${detailTo}px,0,0)`, boxShadow: target > 0.02 && target < 0.999 ? EDGE_SHADOW : 'none' }
      ];
      this.animation = this.surface.animate(frames, { duration: this.duration, easing: EASE, fill: 'forwards' });
      if (this.listLayer) {
        this.listLayer.animate([
          { transform: `translate3d(${listFrom}px,0,0)` },
          { transform: `translate3d(${listTo}px,0,0)` }
        ], { duration: this.duration, easing: EASE, fill: 'forwards' });
      }
      this.animation.onfinish = finish;
    }

    open() {
      this.prepare(true);
      this.phase = 'opening';
      /* 等详情封面解码完再推进，避免推入过程中封面从灰白 shimmer 冒出来。 */
      const live = this.surface.querySelector('.detail-art img');
      const begin = () => {
        if (this.phase === 'opening') this.animateTo(1, () => { this.phase = 'opened'; this.cleanupPush(); });
      };
      if (live && !(live.complete && live.naturalWidth > 0)) {
        let fired = false;
        const go = () => { if (fired) return; fired = true; clearTimeout(guard); begin(); };
        const guard = setTimeout(go, 420);
        this.revealGuard = guard;
        live.addEventListener('load', go, { once: true });
        live.addEventListener('error', go, { once: true });
      } else begin();
    }

    /* 落地：转场层用 fill:forwards 停在终态，直接撤掉，露出下面已渲染好的真实详情页。
       两者布局完全一致，撤层那一刻像素不变。 */
    cleanupPush() {
      clearTimeout(this.revealGuard); this.revealGuard = null;
      this.app.classList.remove('card-transition-active', 'card-transition-returning');
      this.stage?.remove(); this.surface?.remove();
      this.stage = null; this.surface = null; this.listLayer = null;
    }

    /* 详情之间互跳、制作方面板打开等场合：把还在推进的动画立刻落位。 */
    settle() {
      if (!this.surface || this.phase === 'opened') return;
      this.stop();
      this.cleanupPush();
      this.phase = 'opened';
    }

    close() {
      if (this.phase === 'closing' || this.phase === 'closed') return;
      if (!this.surface) { this.prepare(false); }
      this.returning = true;
      this.phase = 'closing';
      this.stop();
      this.animateTo(0, () => {
        this.cleanupPush();
        this.phase = 'closed';
        this.onClose?.();
      });
    }

    /* —— 预测性返回（系统返回手势）：详情页跟手往右退，列表跟手往回进 —— */
    begin() {
      if (['closing', 'closed', 'disposed'].includes(this.phase)) return false;
      if (!this.surface) this.prepare(false);
      this.stop();
      this.returning = true;
      this.phase = 'dragging';
      this.dragBase = this.current;
      return true;
    }

    predictive(progress, fromRight) {
      if (this.phase !== 'dragging') return;
      /* progress 0→1：详情从当前位置退回右侧（p: dragBase→0）。 */
      const p = this.dragBase * (1 - clamp(progress));
      this.paint(p);
    }

    cancel() {
      if (this.phase !== 'dragging') return;
      this.phase = 'opened';
      this.animateTo(this.dragBase, null);
    }

    flush() {}

    unreveal() {}

    dispose() {
      this.stop();
      clearTimeout(this.revealGuard); this.revealGuard = null;
      this.cleanupPush();
      this.phase = 'disposed';
      this.app.removeEventListener('click', this.onClick, true);
    }
  }

  window.HGCardTransition = CardTransition;
})();
