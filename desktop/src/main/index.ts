import { app, BrowserWindow, Menu, Tray, nativeImage, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { installFileLogger } from './log';
import { devServerUrl, isDev, primeRuntimeEnv, userDataDir } from './paths';
import { readSettings } from './store';
import { serverModules } from './server-modules';
import { bindWindow, registerIpc, restoreSession, startProgressLoop, stopProgressLoop } from './ipc';
import { reload as reloadSession } from './session';
import { configureDownloads } from './downloads';
import { start as startMedia, stop as stopMedia } from './media';
import { close as stopMpv } from './mpv';
import { start as startDevice, stop as stopDevice } from './device';
import { emitEvent } from './bus';

installFileLogger();

/* 启动内存（Gy 2026-12-27 实测打开啥都不点 600+MB）：Electron 默认起主/渲染/GPU/网络
 * 四个进程，任务管理器把各进程共享页重复计，空壳应用合计就 500MB 上下（Linux 实测
 * 空 Electron RSS 合计 529MB、Veyra 614MB，PSS 真实占用约 336MB）。
 * 把 GPU 与网络服务并进主进程，少两个进程的底子（实测基线 529→436MB）；
 * 硬件加速不关，视频解码/合成照常走 GPU，只是与主进程同进程。 */
app.commandLine.appendSwitch('in-process-gpu');
app.commandLine.appendSwitch('enable-features', 'NetworkServiceInProcess2');
/* Chromium 磁盘缓存封顶，免得封面/页面缓存长期堆积 */
app.commandLine.appendSwitch('disk-cache-size', String(64 * 1024 * 1024));
app.commandLine.appendSwitch('media-cache-size', String(32 * 1024 * 1024));

// 兜底：媒体流等异步回调里万一漏出异常（如客户端切集时的 write-after-end），
// 只记日志不让单个流异常冒到 Electron 弹「主进程崩溃」框、拖垮整个应用。
process.on('uncaughtException', (error) => {
  console.error('[fatal] 主进程未捕获异常：', error);
});
process.on('unhandledRejection', (reason) => {
  console.error('[fatal] 主进程未处理的 Promise 拒绝：', reason);
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
/** 只有走「退出」才会真的结束进程；点 ✕ 只是把窗口收进托盘 */
let quitting = false;

function windowStateFile(): string {
  return path.join(userDataDir, 'window.json');
}

function loadWindowState(): { width: number; height: number; x?: number; y?: number; maximized?: boolean } {
  try {
    return JSON.parse(fs.readFileSync(windowStateFile(), 'utf8'));
  } catch {
    return { width: 1320, height: 860 };
  }
}

function saveWindowState(win: BrowserWindow): void {
  try {
    const bounds = win.getNormalBounds();
    fs.writeFileSync(windowStateFile(), JSON.stringify({ ...bounds, maximized: win.isMaximized() }));
  } catch {
    /* 写不进去不影响使用 */
  }
}

/**
 * 托盘图标。
 *
 * 打包后图标在 resources 根下（electron-builder 的 extraResources），开发时在 desktop/resources；
 * 两边都找不到就给一个空图，至少不要因为图标缺失让主进程起不来。
 */
function trayIcon(): Electron.NativeImage {
  // Linux 托盘不认 ico（nativeImage 解出来是空图），优先 png；Windows 反之
  const names = process.platform === 'win32' ? ['icon.ico', 'icon.png'] : ['icon.png', 'icon.ico'];
  const base = app.isPackaged ? process.resourcesPath : path.join(__dirname, '../../resources');
  const candidates = names.map((name) => path.join(base, name));
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const image = nativeImage.createFromPath(file);
      if (!image.isEmpty()) return image;
    } catch {
      /* 换下一个候选 */
    }
  }
  return nativeImage.createEmpty();
}

/** 从托盘/二开把窗口叫回来 */
function showWindow(): void {
  if (!mainWindow) {
    void createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
}

function createTray(): void {
  if (tray) return;
  try {
    tray = new Tray(trayIcon());
  } catch (error) {
    console.error('[tray] 创建托盘图标失败', error);
    return;
  }
  tray.setToolTip('Veyra · 点开继续用，右键退出');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开主界面', click: () => showWindow() },
      {
        label: '打开下载目录',
        click: () => {
          void shell.openPath(readSettings().downloadDir);
        },
      },
      { type: 'separator' },
      {
        label: '退出 Veyra',
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]),
  );
  tray.on('click', () => showWindow());
  tray.on('double-click', () => showWindow());
}

/**
 * 不要系统菜单栏。
 *
 * 原来这里有「文件 / 视图 / 帮助」三条，功能全都能在界面里点到（打开下载目录在
 * 设置 → 下载，关于与更新在设置最下面，退出在托盘右键），留着只是白占一条高度，
 * 而且和界面自己的视觉语言完全不搭。Windows 上设 null 后 Alt 也不会再弹出。
 * 开发时用 F12 / Ctrl+R 代替「开发者工具 / 刷新」那两项。
 */
function buildMenu(): void {
  Menu.setApplicationMenu(null);
}

async function createWindow(): Promise<void> {
  const saved = loadWindowState();
  const win = new BrowserWindow({
    width: saved.width,
    height: saved.height,
    x: saved.x,
    y: saved.y,
    minWidth: 1060,
    minHeight: 680,
    show: false,
    backgroundColor: '#0E1116',
    title: 'Veyra',
    // 无边框沉浸：壁纸内容顶到窗口最顶端，最小化/最大化/关闭由渲染层自绘。
    // Windows 上 frameless 默认无阴影，hasShadow 补回来；圆角靠窗口本身即可。
    frame: false,
    hasShadow: true,
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });

  mainWindow = win;
  bindWindow(win);

  /* 播放器点全屏时，视频铺满整个窗口，但 Windows 上菜单栏（文件/视图/帮助）
     还挂在最上面 —— 看着像「放大的窗口」而不是全屏。这里跟着 HTML 全屏一起
     收起菜单栏，退出再恢复。 */
  // 无边框窗口：双击拖动条最大化 / 系统级最大化时同步图标状态给渲染层
  win.on('maximize', () => emitEvent('window:maximized', { value: true }));
  win.on('unmaximize', () => emitEvent('window:maximized', { value: false }));

  win.on('enter-html-full-screen', () => {
    win.setMenuBarVisibility(false);
    if (!win.isFullScreen()) win.setFullScreen(true);
  });
  win.on('leave-html-full-screen', () => {
    win.setMenuBarVisibility(true);
    if (win.isFullScreen()) win.setFullScreen(false);
  });

  if (saved.maximized) win.maximize();

  /* 点 ✕ 不退出：窗口收进托盘，下载、投屏、媒体服务都继续跑。
     真要退出走托盘右键或菜单「文件 → 退出」（那条会先设 quitting）。 */
  let toldTray = false;
  win.on('close', (event) => {
    if (quitting) return;
    // 托盘没建起来（部分 Linux 桌面无 StatusNotifier）：别把窗口藏成找不回来的孤儿，直接退出
    if (!tray) {
      quitting = true;
      return;
    }
    event.preventDefault();
    saveWindowState(win);
    win.hide();
    if (!toldTray) {
      toldTray = true;
      try {
        tray?.displayBalloon({
          title: 'Veyra 还在后台',
          content: '点右下角托盘图标可以重新打开；要完全退出请右键托盘图标。',
        });
      } catch {
        /* 系统不支持气泡通知就算了 */
      }
    }
  });

  win.once('ready-to-show', () => win.show());
  win.on('resize', () => saveWindowState(win));
  win.on('move', () => saveWindowState(win));
  win.on('closed', () => {
    mainWindow = null;
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  // 菜单栏去掉之后，开发时靠快捷键干活（打包版这两个键没注册）
  if (isDev) {
    win.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      if (input.key === 'F12') {
        win.webContents.toggleDevTools();
        event.preventDefault();
      } else if (input.key.toLowerCase() === 'r' && (input.control || input.meta)) {
        win.webContents.reload();
        event.preventDefault();
      }
    });
  }

  if (devServerUrl) {
    await win.loadURL(devServerUrl);
  } else {
    await win.loadFile(path.join(__dirname, '../renderer/index.html'));
  }
}

app.on('second-instance', () => {
  // 收进托盘后再双击 exe：把已有窗口叫回来，别开第二个
  showWindow();
});

app.whenReady().then(async () => {
  // 必须在 ready 之后再读会话：safeStorage 在 ready 之前不可用（见 session.ts）
  const restored = reloadSession();
  const settings = readSettings();
  primeRuntimeEnv({
    dataDir: path.join(userDataDir, 'data'),
    downloadDir: settings.downloadDir,
  });

  try {
    serverModules();
    const applied = configureDownloads();
    console.log('[boot] 下载目录', applied.downloadDir, '并发', applied.concurrency);
  } catch (error) {
    console.error('[boot] 下载模块初始化失败', error);
  }

  registerIpc();
  buildMenu();
  createTray();
  try {
    await startMedia();
    startDevice();
  } catch (error) {
    console.error('[boot] 媒体服务/设备注册启动失败', error);
  }
  await createWindow();
  startProgressLoop();
  if (restored) {
    // 有本地凭据就跟服务器核一次：凭据还有效就把用户信息刷新，失效才真的退出登录
    void restoreSession();
  }

  app.on('activate', async () => {
    if (BrowserWindow.getAllWindows().length === 0) await createWindow();
  });
});

app.on('window-all-closed', () => {
  // 窗口被真正销毁（退出流程）时才有必要停后台服务；收进托盘时窗口只是隐藏
  stopProgressLoop();
  stopDevice();
  stopMedia();
  stopMpv();
  if (process.platform !== 'darwin') app.quit();
});

// 主进程被强杀时也要收掉 mpv 进程，别留一个黑窗口在外面
app.on('before-quit', () => {
  quitting = true;
  if (tray) {
    tray.destroy();
    tray = null;
  }
  stopMpv();
});
