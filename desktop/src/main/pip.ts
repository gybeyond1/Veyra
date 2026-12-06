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
 * 声音从浮窗出，主窗口点击进入后由渲染层暂停并最小化。
 * 浮窗里点「上一集 / 下一集 / 返回 Veyra」通过 window.veyra.call('app.pipNavigate') 回调主进程，
 * 主进程再 emit 给主渲染页执行真正的切集 / 恢复。
 */

let pipWindow: BrowserWindow | null = null;
/** 主渲染页发来的 navigate 回调：由 ipc.ts 注入，emit 一个 pip 事件给主页面 */
let onNavigate: ((action: 'prev' | 'next' | 'close') => void) | null = null;

export function setNavigateHandler(handler: (action: 'prev' | 'next' | 'close') => void): void {
  onNavigate = handler;
}

function pipHtml(): string {
  // 自包含页面：一个 video + 底部自定义控件条。所有图标内联 SVG，不依赖外部资源。
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;height:100%;background:#000;overflow:hidden;font-family:system-ui,"Microsoft YaHei",sans-serif;}
    video{position:absolute;top:0;left:0;width:100%;height:calc(100% - 52px);object-fit:contain;background:#000;}
    .bar{position:absolute;left:0;right:0;bottom:0;height:52px;display:flex;align-items:center;justify-content:center;gap:10px;
      background:linear-gradient(to top,rgba(0,0,0,.96),rgba(0,0,0,.7));padding:0 12px;box-sizing:border-box;}
    .bar button{height:34px;min-width:34px;padding:0 10px;display:inline-flex;align-items:center;justify-content:center;gap:6px;
      border:1px solid rgba(255,255,255,.2);border-radius:9px;background:rgba(255,255,255,.09);color:#eef2f8;
      font-size:13px;line-height:1;cursor:pointer;user-select:none;}
    .bar button:hover:not(:disabled){background:rgba(255,255,255,.22);}
    .bar button:disabled{opacity:.32;cursor:default;}
    .bar button svg{width:18px;height:18px;display:block;}
    .bar button.back{color:#f3c669;border-color:rgba(243,198,105,.5);background:rgba(243,198,105,.14);}
    .title{position:absolute;top:10px;left:14px;color:#fff;font-size:15px;font-weight:600;
      text-shadow:0 1px 4px #000;max-width:70%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;pointer-events:none;}
    .ep{position:absolute;top:32px;left:14px;color:#cfd6e0;font-size:12px;text-shadow:0 1px 3px #000;pointer-events:none;}
  </style></head><body>
    <video id="v" playsinline autoplay></video>
    <div class="title" id="title"></div>
    <div class="ep" id="ep"></div>
    <div class="bar">
      <button id="prev" title="上一集"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h2v14H6zM19 5v14l-11-7z"/></svg>上一集</button>
      <button id="play" title="播放/暂停"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/></svg></button>
      <button id="next" title="下一集"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M16 5h2v14h-2zM5 5v14l11-7z"/></svg>下一集</button>
      <button id="back" class="back" title="返回 Veyra 继续播放">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="2.5" y="4.5" width="19" height="15" rx="2"/><rect x="11.5" y="11.5" width="8" height="6" rx="1" fill="currentColor" stroke="none"/></svg>
        返回 Veyra
      </button>
    </div>
    <script>
      const v = document.getElementById('v');
      const playSvg = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15l12-7.5z"/></svg>';
      const pauseSvg = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/></svg>';
      const setPlayIcon = () => { document.getElementById('play').innerHTML = v.paused ? playSvg : pauseSvg; };
      v.addEventListener('play', setPlayIcon);
      v.addEventListener('pause', setPlayIcon);
      window.applyStream = (s) => {
        if (s.title) document.getElementById('title').textContent = s.title;
        if (s.episode) document.getElementById('ep').textContent = '第 ' + s.episode + ' 集';
        document.getElementById('prev').disabled = !s.prev;
        document.getElementById('next').disabled = !s.next;
        if (s.url && v.getAttribute('src') !== s.url) { v.src = s.url; v.play().catch(()=>{}); }
      };
      document.getElementById('play').onclick = () => { v.paused ? v.play().catch(()=>{}) : v.pause(); };
      const nav = (action) => window.veyra.call('app.pipNavigate', { action }).catch(()=>{});
      document.getElementById('prev').onclick = () => nav('prev');
      document.getElementById('next').onclick = () => nav('next');
      document.getElementById('back').onclick = () => nav('close');
      document.addEventListener('keydown', (e) => {
        if (e.code === 'Space') { e.preventDefault(); v.paused ? v.play().catch(()=>{}) : v.pause(); }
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

export async function open(payload: {
  url: string;
  title: string;
  episode: number;
  prev?: number;
  next?: number;
}): Promise<void> {
  if (pipWindow && !pipWindow.isDestroyed()) {
    pipWindow.focus();
    setStream(payload);
    return;
  }
  const win = new BrowserWindow({
    width: 560,
    height: 340,
    minWidth: 360,
    minHeight: 220,
    backgroundColor: '#000000',
    title: `画中画 · ${payload.title || 'Veyra'}`,
    autoHideMenuBar: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: true,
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
      // 用户点浮窗系统 ✕ 关闭：等同「返回 Veyra」，让主页面恢复播放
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
