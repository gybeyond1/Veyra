import { BrowserWindow, screen } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { userDataDir } from './paths';

/**
 * 画中画浮窗（独立 BrowserWindow）。
 *
 * 不用 Chromium 的 Document PiP：跨 document 搬 React 管理的 <video> 是未定义行为，
 * 且 flag / 环境差异大，Windows 真机上出现过「点了完全没反应」。
 * 独立 BrowserWindow 是 Electron 基础能力，必定能弹出；控件条完全自定义。
 *
 * 无边框纯视频浮窗：没有系统标题栏、没有标题文字、没有黑边，画面铺满整个小窗。
 * 浮窗加载后按视频真实宽高比调整窗口尺寸（object-fit:cover 铺满），像原生 PiP。
 * 平时只有画面；单击画面切换控件显隐（播放/暂停、拖动窗口、返回 Veyra 图标、右上角关闭），3 秒无操作自动消失，单击不切换播放/暂停，
 * 切集不用按钮：鼠标在小窗上滚轮下滚下一集、上滚上一集（防抖防连跳）。
 * 位置固定不能随便拖：只有按住控件里的拖动按钮才能移窗——拖动按钮是系统原生拖拽区
 * （-webkit-app-region:drag），由 Windows 自己挪窗，主进程拖动全程不调用任何
 * setBounds/setPosition，窗口大小在拖动中像素级不变、松手无跳变（见下方根因注）；
 * 缩放只认四角拉取且等比（锁定视频宽高比，横屏竖屏都是），系统边框缩放已关，横竖分开拖不乱比例。
 *
 * 播放进度双向继承：打开时主窗口把 currentTime 作为 position 传进来，浮窗 seek 后续播；
 * 点「返回 Veyra」时浮窗把自身 currentTime 回传主窗口，主窗口 seek 到同一位置继续播。
 * 「关闭」（右上角 ✕）只关浮窗并停播，主窗口保持最小化/暂停，不恢复播放、不关应用。
 *
 * 声音从浮窗出，主窗口点击进入后由渲染层暂停并最小化。
 * 浮窗里点控件通过 window.veyra.call('app.pipNavigate' | 'app.pipResize') 回调主进程。
 */

let pipWindow: BrowserWindow | null = null;
/** 主渲染页发来的 navigate 回调：由 ipc.ts 注入，emit 一个 pip 事件给主页面 */
let onNavigate: ((action: 'prev' | 'next' | 'back' | 'close', position?: number) => void) | null = null;
/** 最近一次视频宽高比，窗口缩放时用于重新贴合视频比例 */
let lastRatio = 0;
/**
 * 原生拖窗的移动跟踪（Gy 2026-12-27 22:51 录屏：359 横竖屏拖动中窗口持续变大、
 * 松手才小回去）。根因：358 每帧 setBounds 回写宽高、359 改每帧 setPosition 只挪位置，
 * 两版都没拦住——Electron 的 setPosition 内部同样走 SetBounds（拿当前尺寸原样再设一遍），
 * Windows 无边框不可缩放窗 getBounds/setBounds 往返带 DPI 换算取整，每帧往返尺寸就
 * 漂移放大一点，拖得越久越大；359 松手纠正只是把涨大的尺寸一次性缩回，所以先涨后缩。
 * 唯一干净的修法是拖动全程主进程不碰窗口 bounds：拖动按钮设 -webkit-app-region:drag
 * 交给操作系统原生挪窗（WM_NCLBUTTONDOWN），尺寸由系统保证不变。
 * 这里只跟踪 move 事件做两件事：拖完停稳后若整窗被拖出工作区，一次性钳回屏内；
 * 拖动中切集比例贴合 resize() 让路延后，避免 setBounds 插进拖动过程。
 */
let lastMoveAt = 0;
let moveSettleTimer: ReturnType<typeof setTimeout> | null = null;
let moveStartSize: { width: number; height: number } | null = null;
let resizeRetryTimer: ReturnType<typeof setTimeout> | null = null;

export function setNavigateHandler(handler: (action: 'prev' | 'next' | 'back' | 'close', position?: number) => void): void {
  onNavigate = handler;
}

function pipHtml(): string {
  // 自包含页面：铺满的 video + hover 才显示的控件。图标全内联 SVG（与播放页同体系的纯白图标）。
  // 注意：video 绝不能设 -webkit-app-region:drag —— 拖拽区不向页面派发鼠标事件，
  // body:hover / click / wheel 全被吞，控件永远淡不出来（Gy 真机报「没有任何控件」根因）。
  // 移窗只认控件里的拖动按钮（Gy 2026-12-27：画面拖动移窗时窗口会跟着变大，位置干脆固定）；
  // 画面单击只切换控件显隐；四角拉取等比缩放经 IPC 由主进程按视频比例算尺寸。
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;width:100%;height:100%;background:#000;overflow:hidden;font-family:system-ui,"Microsoft YaHei",sans-serif;}
    #v{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;background:#000;cursor:pointer;}
    .bar{position:absolute;left:0;right:0;bottom:0;height:64px;display:flex;align-items:center;justify-content:center;gap:10px;
      padding:0 12px;box-sizing:border-box;opacity:0;transition:opacity .18s ease;
      background:linear-gradient(to top,rgba(0,0,0,.82),rgba(0,0,0,0));pointer-events:none;}
    .topbar{position:absolute;left:0;right:0;top:0;height:52px;display:flex;align-items:flex-start;justify-content:flex-end;
      padding:10px 10px 0;box-sizing:border-box;opacity:0;transition:opacity .18s ease;
      background:linear-gradient(to bottom,rgba(0,0,0,.65),rgba(0,0,0,0));pointer-events:none;}
    body.show-ctl .bar,body.show-ctl .topbar{opacity:1;}
    body:not(.show-ctl) .bar button,body:not(.show-ctl) .topbar button{pointer-events:none;}
    .bar button,.topbar button{pointer-events:auto;width:42px;height:42px;padding:0;display:inline-flex;align-items:center;justify-content:center;
      border:1px solid rgba(255,255,255,.22);border-radius:50%;background:rgba(10,12,16,.55);color:#fff;
      cursor:pointer;user-select:none;backdrop-filter:blur(8px);transition:background .15s ease,transform .15s ease;}
    .bar button:hover,.topbar button:hover{background:rgba(255,255,255,.24);transform:translateY(-2px);}
    .bar button:active,.topbar button:active{transform:translateY(0);}
    .bar button svg,.topbar button svg{width:20px;height:20px;display:block;}
    .topbar button.close{width:34px;height:34px;color:#ff7b7b;border-color:rgba(255,123,123,.5);}
    .topbar button.close svg{width:16px;height:16px;}
    .hint{position:absolute;left:50%;bottom:70px;transform:translateX(-50%);padding:5px 12px;border-radius:999px;
      background:rgba(10,12,16,.72);color:#fff;font-size:13px;white-space:nowrap;opacity:0;transition:opacity .18s ease;pointer-events:none;}
    .hint.on{opacity:1;}
    #drag{cursor:grab;-webkit-app-region:drag;}
    #drag:active{cursor:grabbing;}
    .corner{position:absolute;width:22px;height:22px;z-index:5;}
    .corner.tl{left:0;top:0;cursor:nwse-resize;}
    .corner.tr{right:0;top:0;cursor:nesw-resize;}
    .corner.bl{left:0;bottom:0;cursor:nesw-resize;}
    .corner.br{right:0;bottom:0;cursor:nwse-resize;}
  </style></head><body>
    <video id="v" playsinline autoplay></video>
    <div class="corner tl" data-corner="tl"></div><div class="corner tr" data-corner="tr"></div>
    <div class="corner bl" data-corner="bl"></div><div class="corner br" data-corner="br"></div>
    <div class="topbar">
      <button id="close" class="close" title="关闭画中画"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </div>
    <div class="hint" id="hint"></div>
    <div class="bar">
      <button id="play" title="播放/暂停"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/></svg></button>
      <button id="drag" title="拖动窗口"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18M3 12h18M12 3L9.5 5.5M12 3l2.5 2.5M12 21l-2.5-2.5M12 21l2.5-2.5M3 12l2.5-2.5M3 12l2.5 2.5M21 12l-2.5-2.5M21 12l-2.5 2.5"/></svg></button>
      <button id="back" title="返回 Veyra 继续播放"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 4h6v2.4H6.4V12H4zM14 4h6v8h-2.4V6.4H14zM4 12h2.4v5.6H12V20H4zM17.6 12H20v8h-6v-2.4h3.6z"/></svg></button>
    </div>
    <script>
      const v = document.getElementById('v');
      const hint = document.getElementById('hint');
      let hintTimer = 0;
      const showHint = (text) => {
        hint.textContent = text; hint.classList.add('on');
        clearTimeout(hintTimer); hintTimer = setTimeout(() => hint.classList.remove('on'), 1400);
      };
      // 控件显隐（Gy 2026-12-27）：点一下画面出现、再点一下消失；出现后 3 秒无操作自动消失。
      // 计时从出现/最后一次鼠标活动起；鼠标停在控件上时不计时，不在手底下消失。
      let ctlTimer = 0, ctlVisible = false, overCtl = false;
      const armCtlTimer = () => {
        clearTimeout(ctlTimer);
        if (ctlVisible && !overCtl) ctlTimer = setTimeout(hideCtl, 3000);
      };
      const showCtl = () => { ctlVisible = true; document.body.classList.add('show-ctl'); armCtlTimer(); };
      const hideCtl = () => { ctlVisible = false; document.body.classList.remove('show-ctl'); clearTimeout(ctlTimer); };
      const toggleCtl = () => { ctlVisible ? hideCtl() : showCtl(); };
      showCtl();
      window.addEventListener('mousemove', () => { if (ctlVisible) armCtlTimer(); });
      document.querySelectorAll('.bar,.topbar,.bar button,.topbar button').forEach((el) => {
        el.addEventListener('mouseenter', () => { overCtl = true; clearTimeout(ctlTimer); });
        el.addEventListener('mouseleave', () => { overCtl = false; armCtlTimer(); });
      });
      const playSvg = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15l12-7.5z"/></svg>';
      const pauseSvg = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/></svg>';
      const setPlayIcon = () => { document.getElementById('play').innerHTML = v.paused ? playSvg : pauseSvg; };
      v.addEventListener('play', setPlayIcon);
      v.addEventListener('pause', setPlayIcon);
      let pendingPos = 0;
      let hasPrev = false, hasNext = false;
      v.addEventListener('loadedmetadata', () => {
        if (v.videoWidth > 0 && v.videoHeight > 0) {
          window.veyra.call('app.pipResize', { ratio: v.videoWidth / v.videoHeight }).catch(()=>{});
        }
        if (pendingPos > 0 && v.currentTime < pendingPos - 0.3) {
          try { v.currentTime = pendingPos; } catch (e) {}
        }
      });
      window.applyStream = (s) => {
        hasPrev = Boolean(s.prev); hasNext = Boolean(s.next);
        if (s.url && v.getAttribute('src') !== s.url) {
          pendingPos = Number(s.position) || 0;
          v.src = s.url;
          v.play().catch(()=>{});
        }
      };
      const togglePlay = () => { v.paused ? v.play().catch(()=>{}) : v.pause(); };
      document.getElementById('play').onclick = togglePlay;
      const nav = (action, position) => window.veyra.call('app.pipNavigate', position === undefined ? { action } : { action, position }).catch(()=>{});
      document.getElementById('back').onclick = () => nav('back', v.currentTime);
      document.getElementById('close').onclick = () => { const pos = v.currentTime; v.pause(); nav('close', pos); };
      // 主窗口进 PiP 后已卸载播放器（单路播放防双声），播完自动下一集与进度上报都由浮窗驱动
      v.addEventListener('ended', () => { if (hasNext) { showHint('下一集'); nav('next'); } });
      let lastProgressAt = 0;
      v.addEventListener('timeupdate', () => {
        const now = Date.now();
        if (now - lastProgressAt < 5000) return;
        lastProgressAt = now;
        nav('progress', v.currentTime);
      });
      let wheelAcc = 0, wheelLockUntil = 0;
      window.addEventListener('wheel', (e) => {
        e.preventDefault();
        const now = Date.now();
        if (now < wheelLockUntil) return;
        wheelAcc += e.deltaY;
        if (Math.abs(wheelAcc) < 50) return;
        const dir = wheelAcc > 0 ? 'next' : 'prev';
        wheelAcc = 0;
        if (dir === 'next' && !hasNext) { showHint('已经是最后一集'); return; }
        if (dir === 'prev' && !hasPrev) { showHint('已经是第一集'); return; }
        wheelLockUntil = now + 700;
        showHint(dir === 'next' ? '下一集' : '上一集');
        nav(dir);
      }, { passive: false });
      // 单击画面切换控件显隐，不切换播放/暂停、不移窗（Gy 2026-12-27）
      v.addEventListener('click', toggleCtl);
      // 移窗只认拖动按钮：按钮是 -webkit-app-region:drag 原生拖拽区，操作系统直接挪窗，
      // 页面不发任何移窗 IPC、主进程不调 setBounds/setPosition，拖动中大小纹丝不动。
      // 四角等比缩放：按下报角与起点，移动报当前点，主进程按视频比例算新尺寸并锚定对角
      let resizeCorner = null;
      document.querySelectorAll('.corner').forEach((el) => {
        el.addEventListener('mousedown', (e) => {
          e.preventDefault();
          resizeCorner = el.getAttribute('data-corner');
          window.veyra.call('app.pipResize', { corner: resizeCorner, phase: 'start', x: e.screenX, y: e.screenY }).catch(()=>{});
        });
      });
      window.addEventListener('mousemove', (e) => {
        if (resizeCorner) {
          window.veyra.call('app.pipResize', { corner: resizeCorner, phase: 'move', x: e.screenX, y: e.screenY }).catch(()=>{});
        }
      });
      window.addEventListener('mouseup', () => { resizeCorner = null; });
      document.addEventListener('keydown', (e) => {
        if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
        if (e.code === 'Escape') { const pos = v.currentTime; v.pause(); nav('close', pos); }
      });
    </script>
  </body></html>`;
}

/** 把浮窗 HTML 落到 userData 下的真实文件：data URL 是不透明源，preload 的 contextBridge 不会注入，
 *  导致浮窗里 window.veyra 不存在、控件按钮点了没反应。loadFile 加载本地文件就没这个问题。 */
function pipHtmlPath(): string {
  const file = path.join(userDataDir, 'pip-window.html');
  try {
    fs.writeFileSync(file, pipHtml(), 'utf8');
  } catch (error) {
    console.warn('[pip] 写浮窗页面失败', error);
  }
  return file;
}

const MIN_WIDTH = 240;
const MAX_WIDTH = 1280;
const MAX_HEIGHT = 1000;
/** 小窗与工作区边缘的留白 */
const EDGE = 24;

/** 把 bounds 钳进所在显示器工作区（避开任务栏）：尺寸不超工作区、整窗可见。
 *  竖屏视频按 560 宽算高近 1000px，以前 y 不动直接溢出屏幕底、控件点不到
 *  （Gy 2026-12-27 实机照片：小窗半截在屏幕最下面）。 */
function clampToWorkArea(bounds: Electron.Rectangle): Electron.Rectangle {
  const area = screen.getDisplayMatching(bounds).workArea;
  const width = Math.min(bounds.width, area.width - EDGE * 2);
  const height = Math.min(bounds.height, area.height - EDGE * 2);
  const x = Math.min(Math.max(bounds.x, area.x + EDGE), area.x + area.width - EDGE - width);
  const y = Math.min(Math.max(bounds.y, area.y + EDGE), area.y + area.height - EDGE - height);
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

/** 按视频宽高比把窗口贴合成画面比例，让视频铺满、无黑边。
 *  保持当前宽度只调高度（切集不再把用户拉好的大小重置回 560，更不会越拖越大）；
 *  高度超限时反过来按高度上限收宽度，比例始终锁定。 */
export function resize(ratio?: number): void {
  if (!pipWindow || pipWindow.isDestroyed()) return;
  /* 原生拖窗进行中（move 事件 400ms 内）禁止比例贴合 setBounds 插进来改尺寸，
   * 先记比例、停稳后重试贴合；拖动全程大小不变优先于切集贴合时机 */
  if (Date.now() - lastMoveAt < 400) {
    if (typeof ratio === 'number' && ratio > 0 && Number.isFinite(ratio)) lastRatio = ratio;
    if (resizeRetryTimer) clearTimeout(resizeRetryTimer);
    resizeRetryTimer = setTimeout(() => { resizeRetryTimer = null; resize(); }, 450);
    return;
  }
  if (typeof ratio === 'number' && ratio > 0 && Number.isFinite(ratio)) lastRatio = ratio;
  const r = lastRatio || 16 / 9;
  const bounds = pipWindow.getBounds();
  const area = screen.getDisplayMatching(bounds).workArea;
  /* 默认/切集贴合时高不超过工作区高 60%、宽不超过工作区宽 60%：
   * 竖屏按高度上限反算宽度，整窗落在屏内、控件点得到。用户四角拉大另走 cornerResize。 */
  const maxH = Math.min(MAX_HEIGHT, Math.floor(area.height * 0.6));
  const maxW = Math.min(MAX_WIDTH, Math.floor(area.width * 0.6));
  let width = Math.min(maxW, Math.max(MIN_WIDTH, bounds.width));
  let height = Math.round(width / r);
  if (height > maxH) {
    height = maxH;
    width = Math.round(height * r);
  }
  if (height < 160) {
    height = 160;
    width = Math.round(height * r);
  }
  pipWindow.setBounds(clampToWorkArea({ x: bounds.x, y: bounds.y, width, height }));
}

/** 四角等比缩放：按下时记起始 bounds 与鼠标点，移动时按横向位移算新宽度、
 *  高度 = 宽/视频比例，对角锚定不动。横屏竖屏同一套，比例永不乱。 */
let resizeStart: { corner: string; x: number; y: number; bounds: Electron.Rectangle } | null = null;
export function cornerResize(corner: string, phase: string, x: number, y: number): void {
  if (!pipWindow || pipWindow.isDestroyed()) return;
  if (phase === 'start') {
    resizeStart = { corner, x, y, bounds: pipWindow.getBounds() };
    /* 四角缩放的 move 事件不算拖窗：清掉移动跟踪，停稳钳制别拿缩放前尺寸把窗口缩回去 */
    moveStartSize = null;
    if (moveSettleTimer) { clearTimeout(moveSettleTimer); moveSettleTimer = null; }
    return;
  }
  if (!resizeStart || resizeStart.corner !== corner) return;
  const r = lastRatio || 16 / 9;
  const b = resizeStart.bounds;
  const dx = x - resizeStart.x;
  const grow = corner.endsWith('r') ? dx : -dx;
  let width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(b.width + grow)));
  let height = Math.round(width / r);
  if (height > MAX_HEIGHT) {
    height = MAX_HEIGHT;
    width = Math.round(height * r);
  }
  const nx = corner.endsWith('l') ? b.x + b.width - width : b.x;
  const ny = corner.startsWith('t') ? b.y + b.height - height : b.y;
  /* 拉大也不许溢出工作区：钳回屏内，控件始终点得到 */
  pipWindow.setBounds(clampToWorkArea({ x: nx, y: ny, width, height }));
}

export async function open(payload: {
  url: string;
  title: string;
  episode: number;
  position?: number;
  prev?: number;
  next?: number;
}): Promise<void> {
  if (pipWindow && !pipWindow.isDestroyed()) {
    pipWindow.focus();
    setStream(payload);
    return;
  }
  lastRatio = 0;
  /* 默认右下角、整窗在工作区内留边距；竖屏比例确认后 resize 再按高 60% 钳 */
  const area = screen.getPrimaryDisplay().workArea;
  const initW = Math.min(560, area.width - EDGE * 2);
  const initH = Math.min(340, Math.floor(area.height * 0.6));
  const win = new BrowserWindow({
    width: initW,
    height: initH,
    x: area.x + area.width - EDGE - initW,
    y: area.y + area.height - EDGE - initH,
    minWidth: MIN_WIDTH,
    minHeight: 160,
    maxWidth: MAX_WIDTH,
    maxHeight: MAX_HEIGHT,
    backgroundColor: '#000000',
    // 无边框：不要系统标题栏/最小化最大化关闭，纯视频小窗
    frame: false,
    titleBarStyle: 'hidden',
    // 系统边框缩放关掉：横竖分开拖会把比例拖乱，缩放只认四角等比拉取（Gy 2026-12-27）
    resizable: false,
    // 拖动按钮是原生拖拽区，双击别把小窗最大化
    maximizable: false,
    minimizable: false,
    autoHideMenuBar: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.removeMenu();
  pipWindow = win;
  /* 原生拖窗停稳后钳回工作区：拖动中主进程不碰 bounds（大小不变），
   * 松手停稳 250ms 后若整窗被拖出屏外到控件点不到，一次性按拖前原尺寸钳回；
   * 在屏内则什么都不做，松手零跳变。四角缩放期间不走这里（resizeStart 守卫）。 */
  win.on('move', () => {
    lastMoveAt = Date.now();
    if (!moveStartSize) {
      const b = win.getBounds();
      moveStartSize = { width: b.width, height: b.height };
    }
    if (moveSettleTimer) clearTimeout(moveSettleTimer);
    moveSettleTimer = setTimeout(() => {
      moveSettleTimer = null;
      const size = moveStartSize;
      moveStartSize = null;
      if (win.isDestroyed() || resizeStart) return;
      const b = win.getBounds();
      const clamped = clampToWorkArea({ x: b.x, y: b.y, width: size?.width ?? b.width, height: size?.height ?? b.height });
      if (clamped.x !== b.x || clamped.y !== b.y || clamped.width !== b.width || clamped.height !== b.height) {
        win.setBounds(clamped);
      }
    }, 250);
  });
  win.on('closed', () => {
    if (pipWindow === win) {
      pipWindow = null;
      // 用户关掉浮窗：等同「返回 Veyra」，让主页面恢复播放
      onNavigate?.('close');
    }
  });
  await win.loadFile(pipHtmlPath());
  // 等 preload 注入的 window.veyra 就绪后再推流
  const push = () => {
    if (win.isDestroyed()) return;
    win.webContents.executeJavaScript(
      `window.applyStream && window.applyStream(${JSON.stringify({
        url: payload.url,
        title: payload.title,
        episode: payload.episode,
        position: payload.position || 0,
        prev: payload.prev,
        next: payload.next,
      })})`,
    ).catch(() => undefined);
  };
  push();
  win.webContents.once('did-finish-load', push);
}

export function setStream(payload: {
  url: string;
  episode: number;
  position?: number;
  prev?: number;
  next?: number;
}): void {
  if (!pipWindow || pipWindow.isDestroyed()) return;
  pipWindow.webContents.executeJavaScript(
    `window.applyStream && window.applyStream(${JSON.stringify(payload)})`,
  ).catch(() => undefined);
}

export function close(): void {
  if (pipWindow && !pipWindow.isDestroyed()) {
    // 置空引用后再关：'closed' 事件里的回调检查 pipWindow===win 已不成立，不会重复触发 onNavigate
    const win = pipWindow;
    pipWindow = null;
    win.close();
  }
}
