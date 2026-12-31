import { BrowserWindow, dialog, ipcMain, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
interface DeviceRow {
  id: string;
  name: string;
  model?: string;
  platform?: string;
  online?: boolean;
  lastSeen?: number;
}

import type { Api, ApiName, ApiResult, AppSettings, DownloadTask, SessionState, UpdateInfo } from '../shared/types';
import { requestJson } from './http';
import { readSettings, writeSettings } from './store';
import { session, normalizeServer } from './session';
import * as auth from './auth';
import * as catalog from './catalog';
import * as privateSource from './private/index';
import * as downloads from './downloads';
import * as remote from './remote';
import * as remoteSite from './remote-site';
import * as qrlogin from './qrlogin';
import * as source from './source';
import * as update from './update';
import * as device from './device';
import * as mpv from './mpv';
import * as pip from './pip';
import * as avatars from './avatars';
import { info as mediaInfo, fileUrl, prepareLocal, cacheEpisode, cacheInfo, clearCache, wallpaperUrl } from './media';
import { current as wallpaperCurrent, refresh as wallpaperRefresh, cleanup as wallpaperCleanup } from './wallpaper';
import { setEmitter } from './bus';
import { deviceName, ffmpegAvailable, isDev, lanAddress, serverDir, userDataDir } from './paths';

let mainWindow: BrowserWindow | null = null;
let progressTimer: NodeJS.Timeout | null = null;
let lastProgressSignature = '';
/** 上一轮各任务状态：区分「状态变化（完成/失败/新增/删除，立即上报）」与「纯进度变化（节流上报）」 */
let lastTaskStatuses: Map<string, string> | null = null;
/** 进度轮询代际：stop/重启后旧 tick 的 finally 不许再把定时器排回来 */
let progressLoopGen = 0;
/** 片单写操作串行链：pull→改→push 必须排队，否则并发会互相覆盖历史/收藏 */
let libraryWriteChain: Promise<void> = Promise.resolve();

export function bindWindow(win: BrowserWindow): void {
  mainWindow = win;
}

/**
 * 启动强校验：满七天打开才跟服务器核一次会话，连不上/失效清会话踢回登录页。
 * 渲染层 boot 时经 auth.verify 等它完成才进首页（不闪首页再踢）；
 * 主进程启动后也会调一次兜底，两处共用同一 Promise，只真打一次后端。
 */
let restorePromise: Promise<{ state: SessionState; error?: string }> | null = null;
export function restoreSession(): Promise<{ state: SessionState; error?: string }> {
  if (!restorePromise) {
    restorePromise = (async () => {
      const before = session();
      if (!before) return { state: { server: '', user: null } };
      try {
        const result = await auth.restore();
        const changed = (before.user?.id || '') !== (result.state.user?.id || '');
        if (changed) {
          // user 变空 = 被强校验踢出，带原因让界面提示，别让人莫名其妙回到登录页
          emit('auth', { ...result.state, expired: !result.state.user, error: result.error });
        }
        if (result.error) console.warn('[auth] 会话校验：' + result.error);
        return { state: result.state, error: result.error };
      } catch (error) {
        console.warn('[auth] 会话校验失败', (error as Error).message);
        return { state: state(), error: (error as Error).message };
      }
    })();
  }
  return restorePromise;
}

function emit(type: string, data: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('ve:event', { type, data });
  }
}

setEmitter(emit);

function state(): SessionState {
  const current = session();
  return { server: current?.server || '', user: current?.user || null };
}

function requireOnline(): { server: string; token: string } {
  const current = session();
  if (!current) throw new Error('请先登录账号');
  return { server: current.server, token: current.token };
}

/**
 * 同步到手机的封面必须是站外原始 URL，不能是本机的 /cover/hongguo?url=… 代理地址。
 * 原因：手机端拿 cover 域名判断记录归属（LedgerSplit.siteOfCover），127.0.0.1 认不出来
 * 就把记录丢进 orphan 不显示（播放记录“没同步”）；而且手机访问 127.0.0.1 是它自己，
 * 图片也加载不出来（新收藏的没封面）。这里把代理地址解回原始 http(s) URL。
 */
function originalCoverForSync(cover: unknown): string {
  let value = String(cover || '');
  if (!value) return '';
  try {
    if (/\/cover\//i.test(value)) {
      const u = new URL(value, 'http://127.0.0.1');
      const inner = u.searchParams.get('url') || '';
      if (/^https?:\/\//i.test(inner)) value = inner;
    }
  } catch { /* 解析失败按下面兜底 */ }
  // 其它形态的本机地址一律不落库，避免同步出去变成手机端的坏地址
  if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(value)) return '';
  if (!/^https?:\/\//i.test(value)) return '';
  /* 写入即存可靠封面：详情 cover 常是带时效签名的 HEIC，归一化成 byteimg JPEG
     模板再落库/同步（与 Pad/手机修法一致），各端渲染都不会是坏图。 */
  const m = value.match(/^https:\/\/(p\d+)-reading-sign\.fqnovelpic\.com(\/.*)$/);
  if (!m) return value;
  const path = m[2].split('?')[0].replace(/~tplv-[^/]*$/, '~tplv-shrink:640:0.image');
  return 'https://' + m[1] + '-novel.byteimg.com' + path;
}

/**
 * 读写观看历史 / 收藏：桌面端和手机端共用后端的片单快照。
 * 流程是「拉整包 → 本地改一条 → 推整包」，和手机端 LWW 逻辑一致。
 * 公开写 hongguo、私密写 huangguo 并带 site+ledger（issue #37：以前私密
 * 历史/收藏写进公开包且不带 site，私密页看不到、公开页多出私密剧）。
 */
function libSourceOf(source?: string): 'hongguo' | 'huangguo' {
  return source && source !== 'hongguo' ? 'huangguo' : 'hongguo';
}
async function readLibraryPayload(source?: string): Promise<Record<string, any>> {
  const { server, token } = requireOnline();
  const data = await requestJson<{ payload?: Record<string, any> }>(
    server, `/api/library?source=${libSourceOf(source)}`, { token });
  return data?.payload && typeof data.payload === 'object' ? data.payload : {};
}
async function writeLibraryPayload(payload: Record<string, any>, source?: string): Promise<void> {
  const { server, token } = requireOnline();
  await requestJson(server, '/api/library', {
    method: 'PUT', token,
    body: { source: libSourceOf(source), payload },
  });
}

function settings(): AppSettings {
  // privateSite 交给 privateSource 归一：历史遗留的「黄果」等 id 在这里就被换掉，
  // 渲染层拿到的一定是五个真实源之一，不用自己再猜一次
  return { ...readSettings(), privateSite: privateSource.currentSite() };
}

/** 探测后端版本：落后客户端超过 10 个小版本时设置页提示更新后端镜像（issue #40）。
 *  连不上/未登录静默返回空，不阻断、不弹窗。 */
async function backendVersionInfo(): Promise<{ backendVersion?: string; backendOutdated?: boolean }> {
  const base = session()?.server || '';
  if (!base) return {};
  try {
    const health = await requestJson<{ version?: string }>(base, '/api/health', { timeoutMs: 3000 });
    const backendVersion = String(health?.version || '');
    const parse = (v: string) => v.replace(/^v/, '').split('.').map((n) => Number(n) || 0);
    const [bMaj, bMin, bPatch] = parse(backendVersion);
    const [aMaj, aMin, aPatch] = parse(__APP_VERSION__);
    const lag = (aMaj - bMaj) * 10000 + (aMin - bMin) * 100 + (aPatch - bPatch);
    return { backendVersion, backendOutdated: lag > 10 };
  } catch {
    return {};
  }
}

const handlers: { [K in ApiName]: (...args: any[]) => any } = {
  'avatar.pool': () => avatars.all(),
  'avatar.cache': (payload: { url: string }) => avatars.cache(String(payload?.url || '')),

  'app.info': async () => ({
    appVersion: __APP_VERSION__,
    ...(await backendVersionInfo()),
    platform: process.platform,
    downloadDir: readSettings().downloadDir,
    ffmpeg: ffmpegAvailable(),
    serverDir: serverDir(),
    deviceName: deviceName(),
    lan: mediaInfo().lan,
  }),

  'app.settings': () => settings(),

  // 首页每日壁纸：先把本地已有图（换日时就是昨天那张）交出去顶住首屏，
  // 后台再拉今天的新图；拉到后推 wallpaper.updated 让首页交叉淡入替换，
  // 等淡入完成再删旧图，避免旧图还在显示时被删成 404。
  'app.wallpaper': async () => {
    const initial = wallpaperCurrent();
    void wallpaperRefresh().then((fresh) => {
      if (!fresh) return;
      if (fresh === initial) {
        // 今天已缓存：顺手清掉上次退出前没来得及删的旧图，避免残留
        wallpaperCleanup(fresh);
        return;
      }
      emit('wallpaper.updated', { url: wallpaperUrl(fresh) });
      // 给渲染层淡入 + 图片解码留时间，再清理旧图
      setTimeout(() => wallpaperCleanup(fresh), 8000);
    }).catch(() => undefined);
    return { url: initial ? wallpaperUrl(initial) : '' };
  },

  // 画中画：进入 PiP 时把主窗口最小化到任务栏，退出时恢复并置前。
  // 用 restore + show + focus 组合，覆盖「最小化」和「收进托盘」两种状态。
  'app.minimize': () => { mainWindow?.minimize(); },
  'app.restore': () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  },
  // 无边框自绘标题栏：最大化/还原切换，并把状态推给渲染层切换图标
  'app.maximize': () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
    emit('window:maximized', { value: mainWindow.isMaximized() });
  },
  'app.windowMaximized': () => Boolean(mainWindow?.isMaximized()),
  // 自绘 ✕ 走和点系统关闭一样的路径（close 事件里隐藏到托盘，不真退出）
  'app.closeToTray': () => { mainWindow?.close(); },

  // 画中画浮窗（独立 BrowserWindow）：浮窗出声，主窗口由渲染层暂停+最小化。
  'app.pipOpen': (payload) => pip.open(payload),
  'app.pipClose': () => pip.close(),
  'app.pipSetStream': (payload) => pip.setStream(payload),
  'app.pipResize': (payload) => (payload?.corner
    ? pip.cornerResize(payload.corner, payload.phase, payload.x, payload.y)
    : pip.resize(payload?.ratio)),
  'app.pipNavigate': (payload) => {
    // 浮窗里点上一集/下一集/返回/关闭：广播给主渲染页执行真正的切集/恢复
    // back 带回浮窗当前进度，主窗口 seek 到同一位置续播；close 不带恢复意图
    emit('pip', { action: payload?.action, position: payload?.position });
  },

  // 私密内容源清单：本机清单为骨架，后端下发的同名源以后端为准（改了名字不用发版）
  'privateSite.sources': () => privateSource.listSites(),

  'app.saveSettings': (patch: Partial<AppSettings>) => {
    const next = writeSettings(patch);
    downloads.configureDownloads();
    return next;
  },

  'app.pickDownloadDir': async () => {
    const result = await dialog.showOpenDialog(mainWindow || undefined!, {
      title: '选择下载目录',
      defaultPath: settings().downloadDir,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return settings().downloadDir;
    const dir = result.filePaths[0];
    writeSettings({ downloadDir: dir });
    try {
      downloads.configureDownloads();
    } catch (error) {
      console.warn('[settings] 切换下载目录失败', error);
    }
    return dir;
  },

  'app.openPath': async (target: string) => {
    const info = await shell.openPath(target);
    if (info) throw new Error(info);
  },

  /** 打开网页（设置页的「项目地址」用）。只放行 http(s)，别让它变成任意命令入口。 */
  'app.openExternal': async (url: string) => {
    const value = String(url || '');
    if (!/^https?:\/\//i.test(value)) throw new Error('只支持打开网页地址');
    await shell.openExternal(value);
  },

  'app.revealFile': async (target: string) => {
    if (!target) return;
    if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
      await shell.openPath(target);
      return;
    }
    shell.showItemInFolder(target);
  },

  'app.logs': () => {
    const file = path.join(userDataDir, 'logs', 'desktop.log');
    try {
      const text = fs.readFileSync(file, 'utf8');
      return text.split('\n').slice(-400);
    } catch {
      return [];
    }
  },

  'auth.session': () => state(),
  // 启动强校验：渲染层 boot 等它返回才决定进首页还是登录页
  'auth.verify': () => restoreSession(),
  'auth.login': async (payload: { server: string; username: string; password: string }) => {
    const next = await auth.login(payload);
    device.refresh();
    return next;
  },
  'auth.register': async (payload: { server: string; username: string; password: string; code?: string }) => {
    const next = await auth.register(payload);
    device.refresh();
    return next;
  },
  'auth.logout': async () => {
    await auth.logout();
    source.reset();
    emit('auth', { server: '', user: null });
  },
  'auth.qrStart': async (payload?: { server?: string }) => {
    const info = await qrlogin.start(payload?.server);
    return { ...info, svg: await qrlogin.qrSvg(info.url) };
  },
  'auth.qrStop': () => qrlogin.stop(),

  'catalog.home': (payload?: { source?: string }) => catalog.home(source.requireSource(payload?.source)),
  // 上一轮的结果：渲染层先拿它铺满界面，新数据回来再整体替换（不闪骨架屏）
  'catalog.cachedHome': (payload?: { source?: string }) =>
    catalog.cachedHome(source.requireSource(payload?.source)),
  'catalog.cachedCategory': (payload: { source?: string; type?: string; slug?: string; page?: number }) =>
    catalog.cachedCategory(source.requireSource(payload?.source), payload),
  'catalog.cachedDetail': (payload: { source?: string; id: string }) =>
    catalog.cachedDetail(source.requireSource(payload?.source), payload.id),
  'catalog.category': (payload: { source?: string; type?: string; slug?: string; page?: number }) =>
    catalog.category(source.requireSource(payload?.source), payload),
  'catalog.tags': (payload?: { source?: string }) => catalog.tags(source.requireSource(payload?.source)),
  // 分类清单：同步返回（静态表 + 上次缓存），不跟内容加载绑在一起
  'catalog.categories': (payload?: { source?: string }) => {
    const current = source.requireSource(payload?.source);
    const base = catalog.categories(current);
    return { ...base, genres: catalog.cachedGenres(current) };
  },
  // 后台补一次真实分类，回来了再替换按钮
  'catalog.refreshCategories': (payload?: { source?: string }) =>
    catalog.refreshCategories(source.requireSource(payload?.source)),
  'catalog.search': (payload: { source?: string; q: string }) =>
    catalog.search(source.requireSource(payload?.source), payload.q),
  'catalog.suggest': (payload: { source?: string; q: string }) =>
    catalog.suggest(source.requireSource(payload?.source), payload.q),
  'catalog.detail': (payload: { source?: string; id: string }) =>
    catalog.detail(source.requireSource(payload?.source), payload.id),
  'catalog.play': (payload: { source?: string; id: string; episode: number; hevc?: boolean }) =>
    catalog.play(source.requireSource(payload?.source), payload.id, payload.episode, payload?.hevc === true),
  // 红果评论 / 弹幕：本地签名优先，失败才走后端兜底；series 用剧集 id、episode 用 vid。
  'catalog.comments': (payload: { series: string; episode: string; cursor?: string }) =>
    catalog.comments(payload.series, payload.episode, payload.cursor || ''),
  'catalog.danmaku': (payload: { series: string; episode: string; start: number; duration: number }) =>
    catalog.danmaku(payload.series, payload.episode, Number(payload.start) || 0, Number(payload.duration) || 0),
  // 相关作品：本地签名直连，不依赖后端（出品方走 catalog.cast）
  'catalog.related': (payload: { id: string }) => catalog.related(payload.id),
  // 演员表 / 参演作品：本地签名直连，失败由前端降级为空
  'catalog.cast': (payload: { id: string }) => catalog.cast(payload.id),
  'catalog.castWorks': (payload: { uid: string; encId: string }) =>
    catalog.castWorks(payload.uid || '', payload.encId || ''),

  'source.state': () => source.state(),
  'source.enter': (payload: { code: string }) => source.enterPrivate(payload.code),
  'source.leave': () => source.leavePrivate(),

  'update.check': () => update.check(),
  'update.install': async (payload: { url: string; latest?: string }) => {
    if (!/^https?:\/\//i.test(payload.url)) throw new Error('下载地址无效');
    // 内置下载：下到临时目录后直接拉起安装程序，不再把用户甩给浏览器
    return update.install(payload.url, String(payload.latest || ''));
  },

  /* 设备管理：改名不需要动态码；移除会让那台设备退出登录，需要 6 位动态码 */
  'devices.list': async () => {
    const current = session();
    if (!current) throw new Error('请先登录');
    const data = await requestJson<{ devices?: DeviceRow[] }>(current.server, '/api/devices', {
      token: current.token,
      timeoutMs: 10000,
    });
    return Array.isArray(data?.devices) ? data.devices : [];
  },
  'devices.rename': async (payload: { id: string; name: string }) => {
    const current = session();
    if (!current) throw new Error('请先登录');
    return requestJson(current.server, '/api/devices/rename', {
      method: 'POST',
      body: { id: payload?.id, name: payload?.name },
      token: current.token,
      timeoutMs: 10000,
    });
  },
  'devices.revoke': async (payload: { id: string; code: string }) => {
    const current = session();
    if (!current) throw new Error('请先登录');
    return requestJson(current.server, `/api/devices/${encodeURIComponent(payload?.id || '')}`, {
      method: 'DELETE',
      body: { code: payload?.code },
      token: current.token,
      timeoutMs: 10000,
    });
  },

  'downloads.list': () => downloads.list(),
  'downloads.create': (payload) => downloads.create(payload),
  'downloads.targets': () => downloads.targets(),
  'downloads.remove': (payload: { id: string }) => {
    downloads.remove(payload.id);
  },
  'downloads.merge': (payload: { id: string; keepEpisodes?: boolean }) => downloads.merge(payload.id, payload.keepEpisodes),
  'downloads.retry': (payload: { id: string }) => downloads.retry(payload.id),
  'downloads.openFolder': async (payload: { id: string }) => {
    const dir = downloads.taskFolder(payload.id);
    if (fs.existsSync(dir)) await shell.openPath(dir);
  },
  'downloads.remote': () => remote.list(),

  'downloads.play': async (payload: { id: string; index?: number; hevc?: boolean }) => {
    const task = downloads.list().find((item) => item.id === payload.id);
    if (!task) throw new Error('任务不存在');
    const index = Number(payload.index) || 0;
    const needH264 = payload?.hevc !== true;
    // 和在线播放一样：放不了 H.265 就先转一份 H.264，转完再给地址
    if (needH264) await prepareLocal(payload.id, index);
    return { url: fileUrl(payload.id, index, needH264), rawUrl: fileUrl(payload.id, index, false) };
  },

  'player.mpvAvailable': () => Boolean(mpv.available()),

  'player.mpvPlay': async (payload: { url: string; title?: string; start?: number; decryptionKey?: string; bounds?: { x: number; y: number; width: number; height: number } }) => {
    if (!payload?.url) throw new Error('播放地址为空');
    const start = Number(payload.start) || 0;
    return mpv.play({
      url: payload.url,
      title: payload.title,
      start,
      decryptionKey: typeof payload.decryptionKey === 'string' ? payload.decryptionKey : undefined,
      parent: mainWindow,
      bounds: payload.bounds,
    });
  },

  'player.mpvBounds': (rect: { x: number; y: number; width: number; height: number }) => { mpv.setBounds(rect); return true; },

  'player.mpvControl': (action: string, value?: number) => mpv.control(action, value),

  'player.mpvStatus': () => mpv.status(),

  'player.mpvClose': () => {
    mpv.close();
  },

  /* 播放缓存：首帧已出，后台把整集落盘（上限 200MB，只淘汰自己的目录）*/
  'player.cacheEpisode': async (payload: { source?: string; id: string; episode: number; hevc?: boolean }) => {
    if (!payload?.id) return null;
    return cacheEpisode(source.requireSource(payload.source), payload.id, payload.episode, payload?.hevc === true);
  },

  'player.cacheInfo': () => cacheInfo(),

  'player.cacheClear': () => clearCache(),

  'sync.pull': async (payload?: { source?: 'hongguo' | 'huangguo' }) => {
    const { server, token } = requireOnline();
    const source = payload?.source === 'huangguo' ? 'huangguo' : 'hongguo';
    const data = await requestJson<{ payload: Record<string, unknown> }>(server, `/api/library?source=${source}`, { token });
    if (source !== 'huangguo') return data;
    // 云端「私密」那一份把五个源混装在一起（每条记录自带 site），
    // 这里只切出当前源 —— 与手机端「一个源一张表」等价
    const site = privateSource.currentSite();
    const info = privateSource.currentSiteInfo();
    return {
      payload: privateSource.scopeLibrary((data?.payload || {}) as Record<string, any>, site),
      site,
      siteName: info.name,
    };
  },

  'sync.push': async (payload: { library: Record<string, unknown> }) => {
    const { server, token } = requireOnline();
    const base = normalizeServer(server);
    const result = await requestJson<{ synced: boolean; updatedAt: number }>(base, '/api/library', {
      method: 'PUT',
      token,
      body: { source: 'hongguo', payload: payload.library },
    });
    return { ok: !!result?.synced, at: Number(result?.updatedAt) || Date.now() };
  },

  // 观看历史：拉整包 → 写 progress[id:episode] + history[裸id] → 推整包。
  // 两个键都要写：progress 是桌面端/电视端读的格式，history 才是手机端同步（AccountService.merge）
  // 认的字段——只写 progress 时，手机端合并 history 读不到，表现就是「播放记录没同步」。
  'library.record': async (payload: {
    id: string; episode: number; position: number; duration: number;
    title: string; cover?: string; episodeCount?: number; completed?: boolean;
    source?: string;
  }) => {
    if (!payload?.id || !Number.isFinite(payload.episode) || payload.episode < 1) return { ok: false };
    if (!(Number(payload.duration) > 0)) return { ok: false };
    // 串行化：同一时刻只允许一次 pull→改→push，否则并发写会丢记录
    libraryWriteChain = libraryWriteChain.then(async () => {
      const lib = await readLibraryPayload(payload.source);
      const progress = (lib.progress && typeof lib.progress === 'object') ? lib.progress : {};
      const history = (lib.history && typeof lib.history === 'object') ? lib.history : {};
      const key = `${payload.id}:${payload.episode}`;
      // progress 是桌面端自己读的：cover 保留本机代理地址（HEIC 经本机转 JPEG，桌面能显示）
      const record = {
        id: payload.id,
        episode: Number(payload.episode),
        episodeCount: Number(payload.episodeCount) || 0,
        title: String(payload.title || ''),
        cover: String(payload.cover || ''),
        position: Math.max(0, Math.min(Number(payload.position) || 0, Number(payload.duration))),
        duration: Number(payload.duration),
        completed: Boolean(payload.completed),
        updatedAt: Date.now(),
      };
      progress[key] = record;
      // history 是手机端同步读的：cover 必须是站外原始 URL，否则手机端 127.0.0.1 打不开、
      // 且 LedgerSplit 认不出来源。按裸剧 id 存，同剧只留 updatedAt 最大的那集。
      const syncRecord = {
        ...record, cover: originalCoverForSync(payload.cover),
        site: libSourceOf(payload.source) === 'huangguo' ? privateSource.currentSite() : '',
        ledger: 2,
      };
      const prev = history[payload.id];
      if (!prev || Number(prev.updatedAt || 0) <= syncRecord.updatedAt) history[payload.id] = syncRecord;
      lib.progress = progress;
      lib.history = history;
      await writeLibraryPayload(lib, payload.source);
    }).catch(() => undefined);
    await libraryWriteChain;
    return { ok: true };
  },

  'library.bookmarkState': async (payload: { id: string; source?: string }) => {
    if (!payload?.id) return { bookmarked: false };
    try {
      const lib = await readLibraryPayload(payload.source);
      const bookmarks = (lib.bookmarks && typeof lib.bookmarks === 'object') ? lib.bookmarks : {};
      const entry = bookmarks[String(payload.id)];
      const site = libSourceOf(payload.source) === 'huangguo' ? privateSource.currentSite() : '';
      return { bookmarked: !!entry && String(entry.site || '') === site };
    } catch {
      return { bookmarked: false };
    }
  },

  'library.bookmarkToggle': async (payload: { id: string; title: string; cover?: string; description?: string; source?: string }) => {
    if (!payload?.id) return { bookmarked: false };
    let result = false;
    libraryWriteChain = libraryWriteChain.then(async () => {
      const lib = await readLibraryPayload(payload.source);
      const bookmarks = (lib.bookmarks && typeof lib.bookmarks === 'object') ? lib.bookmarks : {};
      const key = String(payload.id);
      const site = libSourceOf(payload.source) === 'huangguo' ? privateSource.currentSite() : '';
      const existing = bookmarks[key];
      if (existing && String(existing.site || '') === site) {
        delete bookmarks[key];
        // 写墓碑：不写的话安卓合并会把取消的收藏复活（issue #37）
        const del = (lib.bookmarkDeleted && typeof lib.bookmarkDeleted === 'object')
          ? lib.bookmarkDeleted : {};
        del[site ? `${site}|${key}` : key] = Date.now();
        lib.bookmarkDeleted = del;
        result = false;
      } else {
        bookmarks[key] = {
          id: key,
          title: String(payload.title || ''),
          cover: originalCoverForSync(payload.cover),
          description: String(payload.description || ''),
          site,
          ledger: 2,
          addedAt: Date.now(),
          updatedAt: Date.now(),
        };
        result = true;
      }
      lib.bookmarks = bookmarks;
      await writeLibraryPayload(lib, payload.source);
    }).catch(() => undefined);
    await libraryWriteChain;
    return { bookmarked: result };
  },

  /* 剧集预约：账号级，直接转发到后端 /api/reservations。未登录给空结果，不报错。 */
  'reservation.list': async () => {
    try {
      const { server, token } = requireOnline();
      const data = await requestJson<{ items?: unknown[] }>(server, '/api/reservations', { token });
      return { items: Array.isArray(data?.items) ? data.items : [] };
    } catch { return { items: [] }; }
  },
  'reservation.add': async (payload: {
    id: string; source?: string; title?: string; cover?: string;
    seasonIndex?: number; albumId?: string; episodeLabel?: string;
  }) => {
    if (!payload?.id) return { ok: false };
    try {
      const { server, token } = requireOnline();
      await requestJson(server, '/api/reservations', {
        method: 'POST', token,
        body: {
          id: String(payload.id), source: payload.source || 'hongguo',
          title: payload.title || '', cover: payload.cover || '',
          seasonIndex: Number(payload.seasonIndex) || 0,
          albumId: payload.albumId ? String(payload.albumId) : '',
          episodeLabel: payload.episodeLabel || '',
        },
      });
      return { ok: true };
    } catch { return { ok: false }; }
  },
  'reservation.remove': async (payload: { id: string; source?: string }) => {
    if (!payload?.id) return { ok: false };
    try {
      const { server, token } = requireOnline();
      const q = '/api/reservations?id=' + encodeURIComponent(String(payload.id)) + '&source=' + encodeURIComponent(payload.source || 'hongguo');
      await requestJson(server, q, { method: 'DELETE', token });
      return { ok: true };
    } catch { return { ok: false }; }
  },
  'reservation.check': async () => {
    try {
      const { server, token } = requireOnline();
      const data = await requestJson<{ available?: unknown[] }>(server, '/api/reservations/check', {
        method: 'POST', token, body: {},
      });
      return { available: Array.isArray(data?.available) ? data.available : [] };
    } catch { return { available: [] }; }
  },
  /* 确认制：气泡真正展示后 renderer 才调这里，后端写 notifiedAt */
  'reservation.ack': async (payload: { items?: { id: string; source?: string }[] }) => {
    const items = (Array.isArray(payload?.items) ? payload.items : [])
      .filter((item) => item && item.id)
      .map((item) => ({ id: String(item.id), source: item.source || 'hongguo' }));
    if (!items.length) return { ok: false };
    try {
      const { server, token } = requireOnline();
      await requestJson(server, '/api/reservations/ack', {
        method: 'POST', token, body: { items },
      });
      return { ok: true };
    } catch { return { ok: false }; }
  },
};

export function registerIpc(): void {
  // 浮窗被系统 ✕ 关掉时，也要通知主渲染页恢复播放（和浮窗内「返回 Veyra」按钮等价）
  pip.setNavigateHandler((action) => emit('pip', { action }));
  ipcMain.handle('ve:call', async (_event, method: ApiName, ...args: unknown[]): Promise<ApiResult> => {
    const handler = handlers[method];
    if (!handler) return { ok: false, error: `未知操作：${String(method)}` };
    try {
      const data = await (handler as (...input: unknown[]) => unknown)(...args);
      return { ok: true, data };
    } catch (error) {
      const message = (error as Error)?.message || String(error);
      console.warn(`[ipc] ${method} 失败：${message}`, (error as Error)?.stack || '');
      return { ok: false, error: message };
    }
  });

  qrlogin.setQrLoginListener((next) => {
    emit('auth', next);
  });
}

/* 开了「自动合并」时，下载完成（ready）后立刻排队合并；同一个任务只触发一次。 */
const autoMerged = new Set<string>();

function autoMergeReady(tasks: DownloadTask[]): void {
  if (!readSettings().autoMerge) return;
  for (const task of tasks) {
    if (task.status !== 'ready' || autoMerged.has(task.id)) continue;
    autoMerged.add(task.id);
    try {
      downloads.merge(task.id);
      console.log('[download] 自动合并', task.title);
    } catch (error) {
      autoMerged.delete(task.id);
      console.warn('[download] 自动合并失败', (error as Error).message);
    }
  }
}

/**
 * 下载进度：下载器没有事件回调，只能轮询，只有变化才推给界面。
 * 有活跃任务时 1.2 秒一轮（进度条要顺），空闲降到 5 秒（新任务最多晚 5 秒被发现，
 * 创建任务的 IPC 本身会把结果回给界面，不影响操作反馈）。
 * 设备上报分两档：任务状态变化（新增/完成/失败/删除等）立即发，纯百分比变化走 10 秒节流。
 */
export function startProgressLoop(): void {
  if (progressTimer) clearTimeout(progressTimer);
  const gen = ++progressLoopGen;
  const tick = () => {
    let delay = 5000;
    try {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      let tasks: DownloadTask[] = [];
      try {
        tasks = downloads.list();
      } catch {
        return;
      }
      autoMergeReady(tasks);
      const active = tasks.filter((task) => task.status === 'downloading' || task.status === 'merging' || task.status === 'queued');
      if (active.length) delay = 1200;
      const signature = JSON.stringify(
        tasks.map((task) => [task.id, task.status, task.percent, task.doneCount, task.failedEpisodes.length]),
      );
      const percent = active.length ? Math.max(...active.map((task) => task.percent || 0)) : -1;
      try {
        mainWindow.setProgressBar(percent >= 0 ? Math.min(1, percent / 100) : -1);
      } catch {
        /* 某些桌面环境不支持任务栏进度 */
      }
      if (signature === lastProgressSignature) return;
      lastProgressSignature = signature;
      emit('downloads', tasks);
      // 状态变化立即上报，手机上能尽快看到完成/失败；纯进度走节流，别把心跳打成 1.2 秒一次
      const statuses = new Map<string, string>(tasks.map((task): [string, string] => [task.id, task.status]));
      const stateChanged =
        lastTaskStatuses !== null &&
        (statuses.size !== lastTaskStatuses.size ||
          [...statuses].some(([taskId, status]) => lastTaskStatuses?.get(taskId) !== status));
      lastTaskStatuses = statuses;
      if (stateChanged) device.refresh();
      else device.refreshThrottled();
    } finally {
      if (gen === progressLoopGen) progressTimer = setTimeout(tick, delay);
    }
  };
  progressTimer = setTimeout(tick, 1200);
}

export function stopProgressLoop(): void {
  progressLoopGen++;
  if (progressTimer) clearTimeout(progressTimer);
  progressTimer = null;
}
