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
 * 平时只有画面；鼠标移上去才淡入一排纯图标控件（上一集/下一集/暂停播放/返回/关闭）。
 *
 * 播放进度双向继承：打开时主窗口把 currentTime 作为 position 传进来，浮窗 seek 后续播；
 * 点「返回 Veyra」时浮窗把自身 currentTime 回传主窗口，主窗口 seek 到同一位置继续播。
 * 「关闭」只关浮窗，主窗口保持最小化/暂停，不恢复播放。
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
  // 自包含页面：一个铺满的 video + hover 才显示的纯图标控件条。图标全内联 SVG。
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;width:100%;height:100%;background:#000;overflow:hidden;font-family:system-ui,"Microsoft YaHei",sans-serif;}
    /* 视频铺满整个小窗，不留黑边；窗口尺寸由主进程按视频比例贴合，所以 cover 不会裁掉内容 */
    #v{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;background:#000;}
    /* 平时只有画面；鼠标进入窗口才淡入控件。拖拽区放最上层空白处，控件 no-drag 保证可点 */
    .bar{position:absolute;left:0;right:0;bottom:0;height:64px;display:flex;align-items:center;justify-content:center;gap:8px;
      padding:0 12px;box-sizing:border-box;opacity:0;transition:opacity .18s ease;
      background:linear-gradient(to top,rgba(0,0,0,.82),rgba(0,0,0,0));pointer-events:none;}
    body:hover .bar{opacity:1;}
    .bar button{pointer-events:auto;width:40px;height:40px;padding:0;display:inline-flex;align-items:center;justify-content:center;
      border:1px solid rgba(255,255,255,.22);border-radius:50%;background:rgba(10,12,16,.55);color:#fff;
      cursor:pointer;user-select:none;backdrop-filter:blur(8px);transition:background .15s ease,transform .15s ease,opacity .15s ease;}
    .bar button:hover:not(:disabled){background:rgba(255,255,255,.24);transform:translateY(-2px);}
    .bar button:active:not(:disabled){transform:translateY(0);}
    .bar button:disabled{opacity:.3;cursor:default;}
    .bar button svg{width:20px;height:20px;display:block;}
    .bar button.back{color:#f3c669;border-color:rgba(243,198,105,.55);background:rgba(80,58,16,.55);}
    .bar button.close{color:#ff7b7b;border-color:rgba(255,123,123,.5);}
    /* 视频区可拖动整窗（原生 PiP 那样能拖着走），控件覆盖在上面且 no-drag */
    #v{-webkit-app-region:drag;app-region:drag;}
    .bar{-webkit-app-region:no-drag;app-region:no-drag;}
  </style></head><body>
    <video id="v" playsinline autoplay></video>
    <div class="bar">
      <button id="prev" title="上一集"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h2.2v14H6zM19 5v14l-11-7z"/></svg></button>
      <button id="play" title="播放/暂停"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/></svg></button>
      <button id="next" title="下一集"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M15.8 5H18v14h-2.2zM5 5v14l11-7z"/></svg></button>
      <button id="back" class="back" title="返回 Veyra 继续播放">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 9V5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-6"/><path d="M9 15l-5-3 5-3"/>
        </svg>
      </button>
      <button id="close" class="close" title="关闭画中画">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>
      </button>
    </div>
    <script>
      const v = document.getElementById('v');
      const playSvg = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15l12-7.5z"/></svg>';
      const pauseSvg = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/></svg>';
      const setPlayIcon = () => { document.getElementById('play').innerHTML = v.paused ? playSvg : pauseSvg; };
      v.addEventListener('play', setPlayIcon);
      v.addEventListener('pause', setPlayIcon);
      // 拿到真实宽高比就通知主进程贴合窗口；切集换了不同比例的视频会再触发。
      // 同时在这里做进度续播：src 设好、元数据就绪后才能 seek，否则 currentTime 设置无效。
      v.addEventListener('loadedmetadata', () => {
        if (v.videoWidth > 0 && v.videoHeight > 0) {
          window.veyra.call('app.pipResize', { ratio: v.videoWidth / v.videoHeight }).catch(()=>{});
        }
        if (pendingPos > 0 && v.currentTime < pendingPos - 0.3) {
          try { v.currentTime = pendingPos; } catch (e) {}
        }
      });
      let pendingPos = 0;
      window.applyStream = (s) => {
        document.getElementById('prev').disabled = !s.prev;
        document.getElementById('next').disabled = !s.next;
        if (s.url && v.getAttribute('src') !== s.url) {
          pendingPos = Number(s.position) || 0;
          v.src = s.url;
          v.play().catch(()=>{});
        }
      };
      document.getElementById('play').onclick = () => { v.paused ? v.play().catch(()=>{}) : v.pause(); };
      // back=继承进度回主窗口继续播；close=只关浮窗、主窗口不动作
      const nav = (action, position) => window.veyra.call('app.pipNavigate', position === undefined ? { action } : { action, position }).catch(()=>{});
      document.getElementById('prev').onclick = () => nav('prev');
      document.getElementById('next').onclick = () => nav('next');
      document.getElementById('back').onclick = () => nav('back', v.currentTime);
      document.getElementById('close').onclick = () => nav('close');
      document.addEventListener('keydown', (e) => {
        if (e.code === 'Space') { e.preventDefault(); v.paused ? v.play().catch(()=>{}) : v.pause(); }
        if (e.code === 'Escape') nav('close');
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

export function close(): void {
  if (pipWindow && !pipWindow.isDestroyed()) {
    // 置空引用后再关：'closed' 事件里的回调检查 pipWindow===win 已不成立，不会重复触发 onNavigate
    const win = pipWindow;
    pipWindow = null;
    win.close();
  }
}
