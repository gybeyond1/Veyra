import { BrowserWindow } from 'electron';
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
 * 平时只有画面；单击画面切换控件显隐（播放/暂停、返回 Veyra 图标、右上角关闭），3 秒无操作自动消失，单击不切换播放/暂停，
 * 切集不用按钮：鼠标在小窗上滚轮下滚下一集、上滚上一集（防抖防连跳）。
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

export function setNavigateHandler(handler: (action: 'prev' | 'next' | 'back' | 'close', position?: number) => void): void {
  onNavigate = handler;
}

function pipHtml(): string {
  // 自包含页面：铺满的 video + hover 才显示的控件。图标全内联 SVG（与播放页同体系的纯白图标）。
  // 注意：video 绝不能设 -webkit-app-region:drag —— 拖拽区不向页面派发鼠标事件，
  // body:hover / click / wheel 全被吞，控件永远淡不出来（Gy 真机报「没有任何控件」根因）。
  // 拖窗改手动：按住画面拖动经 IPC 挪窗，没拖动的单击切换控件显隐，不切换播放/暂停。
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
  </style></head><body>
    <video id="v" playsinline autoplay></video>
    <div class="topbar">
      <button id="close" class="close" title="关闭画中画"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </div>
    <div class="hint" id="hint"></div>
    <div class="bar">
      <button id="play" title="播放/暂停"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/></svg></button>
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
      document.getElementById('close').onclick = () => { v.pause(); nav('close'); };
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
      let dragStart = null, dragged = false;
      v.addEventListener('mousedown', (e) => { dragStart = { x: e.screenX, y: e.screenY }; dragged = false; });
      window.addEventListener('mousemove', (e) => {
        if (!dragStart) return;
        const dx = e.screenX - dragStart.x, dy = e.screenY - dragStart.y;
        if (!dragged && Math.abs(dx) + Math.abs(dy) < 5) return;
        dragged = true;
        dragStart = { x: e.screenX, y: e.screenY };
        if (dx || dy) window.veyra.call('app.pipDrag', { dx, dy }).catch(()=>{});
      });
      window.addEventListener('mouseup', () => {
        // 单击画面切换控件显隐，不切换播放/暂停（Gy 2026-12-27）；播放/暂停只点控件按钮
        if (dragStart && !dragged) toggleCtl();
        dragStart = null;
      });
      document.addEventListener('keydown', (e) => {
        if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
        if (e.code === 'Escape') { v.pause(); nav('close'); }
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

/** 按视频宽高比把窗口贴合成画面比例，让视频铺满、无黑边。
 *  以宽度 560 为基准，高度 = 宽/比例，限制在 [300, 720] 之间，避免极端比例撑太大/太小。 */
export function resize(ratio?: number): void {
  if (!pipWindow || pipWindow.isDestroyed()) return;
  if (typeof ratio === 'number' && ratio > 0 && Number.isFinite(ratio)) lastRatio = ratio;
  const r = lastRatio || 16 / 9;
  const width = 560;
  const height = Math.round(Math.min(720, Math.max(300, width / r)));
  pipWindow.setContentSize(width, height);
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
  const win = new BrowserWindow({
    width: 560,
    height: 340,
    minWidth: 320,
    minHeight: 200,
    backgroundColor: '#000000',
    // 无边框：不要系统标题栏/最小化最大化关闭，纯视频小窗
    frame: false,
    titleBarStyle: 'hidden',
    resizable: true,
    autoHideMenuBar: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.removeMenu();
  pipWindow = win;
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

/** 手动拖窗：浮窗页面按住画面拖动时按增量挪窗（不用 app-region:drag，它吞鼠标事件） */
export function drag(dx: number, dy: number): void {
  if (!pipWindow || pipWindow.isDestroyed()) return;
  const [x, y] = pipWindow.getPosition();
  pipWindow.setPosition(Math.round(x + (Number(dx) || 0)), Math.round(y + (Number(dy) || 0)));
}

export function close(): void {
  if (pipWindow && !pipWindow.isDestroyed()) {
    // 置空引用后再关：'closed' 事件里的回调检查 pipWindow===win 已不成立，不会重复触发 onNavigate
    const win = pipWindow;
    pipWindow = null;
    win.close();
  }
}
