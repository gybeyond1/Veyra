/** 主进程与渲染层共用的类型与 IPC 契约。 */

import type { CategoryOption } from './siteCategories';

/** 剧集预约条目（账号级，四端共用）。确认制：本地（为主）/后端检测命中写 availableAt，
 *  客户端弹过提醒后调 reservation.ack 写 notifiedAt；任一 >0 即已上线。 */
export interface ReservationItem {
  id: string;
  source: string;
  title: string;
  cover?: string;
  addedAt?: number;
  notifiedAt?: number;
  availableAt?: number;
  seasonIndex?: number;
  albumId?: string;
  episodeLabel?: string;
  /** 预计上线时间（毫秒 epoch，渠道 JSON 取 8662；0/缺省=未知） */
  schedulePublishTime?: number;
  /** 上游预约文案（sub_info，取不到为空） */
  subInfo?: string;
  /** 已预约人数（subscribe_num，取不到为 0） */
  subscribeNum?: number;
  /** 上次本地核对排期/分集的时间（毫秒）；距今 >6h 才再核对 */
  scheduleCheckedAt?: number;
  /** 374 预约下载状态：pending 待上线 / dispatched 已下发 / failed */
  downloadStatus?: string;
  downloadTarget?: { kind?: string; name?: string; deviceId?: string; platform?: string; storageId?: string } | null;
  downloadMergeAfter?: boolean;
  downloadDeleteAfterMerge?: boolean;
  downloadError?: string;
}

export interface AccountUser {
  id: string;
  username: string;
  role: 'admin' | 'vip' | 'user' | string;
  avatar?: string;
  createdAt?: number;
}

export interface SessionState {
  server: string;
  user: AccountUser | null;
  /** 扫码登录只推会话，不保存密码；密码登录时用于自动续期 */
  savedPassword?: boolean;
}

export interface AppSettings {
  server: string;
  downloadDir: string;
  concurrency: number;
  theme: 'dark' | 'light';
  proxy: string;
  /** 私密源通道：1 仅直连 / 2 仅代理 / 3 走后端转发（与手机端同一套语义） */
  proxyMode: 1 | 2 | 3;
  /** 私密内容源：huangju / jinguoduanju / cloudfront / huangguoai / dsd，五个都在本机解析（见 main/private/） */
  privateSite: string;
  autoMerge: boolean;
  keepEpisodes: boolean;
  lastAccount: string;
  /** 红果取址方式：true 本地 v5 签名优先（关掉后端也能播），false 只用后端。默认 true。 */
  playbackLocal: boolean;
  /** 红果画质：auto 最高档（默认），其余为目标档位。只针对红果，私密源不受限制。 */
  playbackQuality: 'auto' | '360' | '480' | '720' | '1080';
  /** mpv 独立窗口播放：true 不用 --wid 内嵌（旧核显内嵌黑屏时用）；自动兜底触发后也会记住为 true */
  mpvStandalone: boolean;
}

export interface SeriesCard {
  id: string;
  title: string;
  cover: string;
  description?: string;
  badge?: string;
  /** 待上线（预约/番外）：带标展示，点开详情走预约 */
  upcoming?: boolean;
  episodeCount?: number;
  tags?: string[];
  score?: string;
  type?: string;
  /** 预约检测用（上游给，取不到为空）：季号、合集 id、集数标签 */
  seasonIndex?: number;
  albumId?: string;
  episodeLabel?: string;
  schedulePublishTime?: number;
  subInfo?: string;
  subscribeNum?: number;
}

export interface HomePayload {
  slides: SeriesCard[];
  homepageRecommend: SeriesCard[];
  homepageNewest: SeriesCard[];
}

export interface CategoryPayload {
  items: SeriesCard[];
  title?: string;
  total?: number;
  page?: number;
  hasMore?: boolean;
}

export interface SeriesDetail {
  id: string;
  title: string;
  cover: string;
  description: string;
  score: string;
  episodeLabel: string;
  episodes: number[];
  tags?: string[];
  vids?: string[];
  category?: string;
  seasonIndex?: number;
  albumId?: string;
  schedulePublishTime?: number;
  subInfo?: string;
  subscribeNum?: number;
}

/** 相关作品卡片（和移动端同结构） */
export interface RelatedItem {
  id: string;
  title: string;
  cover: string;
  episodeLabel?: string;
  score?: string;
  author?: string;
  mediaId?: string;
}
/** 剧集演员：漫剧按 主演/配角/出品方 分组，真人剧用 role 标扮演角色 */
export interface CastActor {
  name: string;
  duty: string;      // 漫剧: 主演/配角/出品方；真人剧为空
  role: string;      // 真人剧: 扮演角色（已去「饰」）
  avatar: string;
  uid: string;
  encId: string;
  intro: string;
}
export interface CastInfo {
  contentType: number;
  actors: CastActor[];
}
export interface CastWork {
  title: string;
  cover: string;
  seriesId: string;
  copyright: string;
  subTitle: string;
  playCnt: number;
}

/** 红果分集评论（只读） */
export interface CommentItem {
  id: string;
  author: string;
  avatar: string;
  content: string;
  created: number;
  likes: number;
}

/** 红果时间轴弹幕：timeMS 是这条弹幕在片中的位置（毫秒） */
export interface DanmakuItem {
  id: string;
  text: string;
  timeMS: number;
}

export interface DownloadEpisode {
  index: number;
  url?: string;
  key?: string;
}

export interface DownloadTask {
  id: string;
  source: string;
  /** 私密任务的源 id（huangju / jinguoduanju / cloudfront / huangguoai / dsd）；公开任务为空 */
  site?: string;
  title: string;
  seriesId: string;
  cover: string;
  status: 'queued' | 'running' | 'merging' | 'done' | 'error' | 'paused' | string;
  output: string;
  error: string;
  progress: { phase: string; episode: number; total: number; percent: number; detail: string };
  failedEpisodes: { index: number; error: string }[];
  createdAt: number;
  updatedAt: number;
  episodeCount: number;
  percent: number;
  detail: string;
  doneCount: number;
  totalCount: number;
  /** 已落盘分集真实集号（跨设备未合并逐集播） */
  episodes?: number[];
  mergeAfterDownload?: boolean;
  deleteEpisodesAfterMerge?: boolean;
  keepEpisodes?: boolean;
}

/**
 * 其它设备（服务器/NAS、手机、电视、另一台电脑）上的下载任务。
 * 桌面端「下载」页把它们和本机任务并排显示，在线且已有成品时可以直接播。
 */
export interface RemoteTask {
  /** 唯一键：nas:<id> 或 <deviceId>:<taskId> */
  key: string;
  kind: 'nas' | 'android' | 'tv' | 'desktop';
  /** 设备名，NAS 任务为空 */
  deviceName: string;
  deviceId: string;
  /** 任务在它自己那一侧的 id（播 NAS 用的是这个） */
  remoteId: string;
  title: string;
  cover: string;
  status: string;
  percent: number;
  doneCount: number;
  totalCount: number;
  episodeCount: number;
  merged: boolean;
  online: boolean;
  /** 分集可播地址（未合并逐集播，上下滑切集）；合并成品为空 */
  episodes?: { index: number; url: string }[];
  /** 可播时的播放地址（局域网直连或本机媒体服务转发），不可播为空 */
  playUrl: string;
  /** 不可播的原因 */
  hint: string;
  /** 375 预约下载等待上线合成卡片详情（预计时间/目标设备） */
  detail?: string;
}

/** 详情页「下载到」下拉里的一项：本机 / NAS / 某台在线设备 / 远程存储。 */
export interface DownloadTarget {
  /** local | nas | device:<id> | storage:<id> */
  key: string;
  kind: 'local' | 'nas' | 'device' | 'storage';
  name: string;
  /** 补充说明：平台、在线状态、是否直传 */
  hint: string;
  platform?: string;
  online?: boolean;
  /** 选了能不能真的用（SMB 没中转设备时就不可用） */
  available: boolean;
}

export interface DownloadDispatchResult {
  mode: 'local' | 'nas' | 'device' | 'relay' | 'nas-upload';
  title: string;
  message: string;
  task?: DownloadTask;
}

export interface QrLoginState {
  url: string;
  code: string;
  expiresIn: number;
  /** 电脑端显示的访问地址（ipv6:port 或 lan:port），便于用户确认手机能否访问 */
  displayUrl: string;
  /** 主地址类型：ipv6=全局 IPv6（可公网直连），lan=局域网 IPv4（需同一 WiFi）。二维码另带局域网候选供 App 回退 */
  mode: 'ipv6' | 'lan';
}

export interface SourceState {
  active: 'hongguo' | 'huangguo';
  unlocked: boolean;
  username: string;
}

export interface UpdateInfo {
  current: string;
  latest: string;
  url: string;
  notes: string;
  size: number;
  hasUpdate: boolean;
  /** 实际下载地址来源：local=自建后端已缓存，github=GitHub Release 直链，none=暂无可用包 */
  source: 'local' | 'github' | 'none';
  /** GitHub 上的桌面版 exe 直链（本地未缓存好时作为备选） */
  githubUrl: string;
  /** 自建后端是否已缓存好安装包 */
  localReady: boolean;
  /** GitHub 检测到的最新版本号 */
  githubLatest: string;
  /** 交叉对比确认有新版、但本地还没下好、GitHub 有包 —— 此时应弹窗询问是否从 GitHub 拉取 */
  needAskGithub: boolean;
}

export interface ServerInfo {
  appVersion: string;
  /** 后端 /api/health 返回的版本；连不上/未登录为空 */
  backendVersion?: string;
  /** 后端版本明显低于客户端（落后超过 10 个小版本）：设置页提示更新后端镜像 */
  backendOutdated?: boolean;
  platform: string;
  downloadDir: string;
  ffmpeg: string;
  serverDir: string;
  deviceName: string;
  lan?: string;
}

/** 渲染层可调用的方法签名。 */
export interface Api {
  'app.info': () => Promise<ServerInfo>;
  'app.settings': () => Promise<AppSettings>;
  'privateSite.sources': () => Promise<{ id: string; name: string; description?: string }[]>;
  'app.saveSettings': (patch: Partial<AppSettings>) => Promise<AppSettings>;
  'app.pickDownloadDir': () => Promise<string>;
  'app.openPath': (target: string) => Promise<void>;
  'app.openExternal': (url: string) => Promise<void>;
  'app.revealFile': (target: string) => Promise<void>;
  'app.logs': () => Promise<string[]>;
  /** 首页每日壁纸：确保今天已拉取（双重日期校验缓存），返回本地图片 URL */
  'app.wallpaper': () => Promise<{ url: string }>;
  /** 画中画：进入 PiP 时最小化主窗口，退出时恢复并聚焦 */
  'app.minimize': () => Promise<void>;
  'app.restore': () => Promise<void>;
  /** 无边框自绘标题栏：最大化/还原切换、查询状态、自绘 ✕（走隐藏托盘） */
  'app.maximize': () => Promise<void>;
  'app.windowMaximized': () => Promise<boolean>;
  'app.closeToTray': () => Promise<void>;
  /** 画中画（独立浮窗）：打开/关闭/换集地址；position=续播进度；浮窗里的控件通过 pip 事件回调主页面 */
  'app.pipOpen': (payload: { url: string; title: string; episode: number; position?: number; prev?: number; next?: number }) => Promise<void>;
  'app.pipClose': () => Promise<void>;
  'app.pipSetStream': (payload: { url: string; episode: number; position?: number; prev?: number; next?: number }) => Promise<void>;
  /** 浮窗按视频真实宽高比调整自身尺寸：视频铺满、无黑边 */
  'app.pipResize': (payload: { ratio?: number; corner?: string; phase?: string; x?: number; y?: number }) => Promise<void>;
  /** 浮窗控件回调：prev/next=切集，back=带进度返回主窗口续播，close=只关浮窗主窗口不动 */
  'app.pipNavigate': (payload: { action: 'prev' | 'next' | 'back' | 'close' | 'progress'; position?: number }) => Promise<void>;

  'auth.session': () => Promise<SessionState>;
  /** 启动强校验：满七天才真打后端 /api/me，连不上/失效清会话，error 为踢出原因 */
  'auth.verify': () => Promise<{ state: SessionState; error?: string }>;
  'auth.login': (payload: { server: string; username: string; password: string }) => Promise<SessionState>;
  'auth.register': (payload: { server: string; username: string; password: string; code?: string }) => Promise<SessionState>;
  'auth.logout': () => Promise<void>;
  'auth.qrStart': (payload?: { server?: string }) => Promise<QrLoginState>;
  'auth.qrStop': () => Promise<void>;

  'catalog.home': (payload?: { source?: string }) => Promise<HomePayload>;
  'devices.list': () => Promise<{ id: string; name: string; model?: string; platform?: string; online?: boolean; lastSeen?: number }[]>;
  'devices.rename': (payload: { id: string; name: string }) => Promise<unknown>;
  'devices.revoke': (payload: { id: string; code: string }) => Promise<unknown>;
  'catalog.cachedHome': (payload?: { source?: string }) => Promise<HomePayload | null>;
  'catalog.cachedCategory': (payload: { source?: string; type?: string; slug?: string; page?: number }) => Promise<CategoryPayload | null>;
  'catalog.cachedDetail': (payload: { source?: string; id: string }) => Promise<SeriesDetail | null>;
  'catalog.category': (payload: { source?: string; type?: string; slug?: string; page?: number }) => Promise<CategoryPayload>;
  'catalog.tags': (payload?: { source?: string }) => Promise<{ items: { name: string; slug: string; type: string }[] }>;
  'catalog.categories': (payload?: { source?: string }) => Promise<{
    items: CategoryOption[];
    genres: CategoryOption[];
    site: string;
  }>;
  'catalog.refreshCategories': (payload?: { source?: string }) => Promise<{
    items: CategoryOption[];
    genres: CategoryOption[];
    site: string;
  }>;
  'catalog.search': (payload: { source?: string; q: string }) => Promise<{ items: SeriesCard[] }>;
  'catalog.suggest': (payload: { source?: string; q: string }) => Promise<{ items: SeriesCard[] }>;
  'catalog.detail': (payload: { source?: string; id: string }) => Promise<SeriesDetail>;
  'catalog.play': (payload: { source?: string; id: string; episode: number; hevc?: boolean }) => Promise<{
    url: string;
    kind: 'hls' | 'file' | 'stream';
    decrypt?: { url: string; key: string };
  }>;

  /** 红果分集评论 / 时间轴弹幕（后端真机布局签名，只读） */
  'catalog.comments': (payload: { series: string; episode: string; cursor?: string }) => Promise<{
    items: CommentItem[];
    nextCursor: string;
    hasMore: boolean;
    total: number;
  }>;
  'catalog.danmaku': (payload: { series: string; episode: string; start: number; duration: number }) => Promise<{
    items: DanmakuItem[];
    nextMS: number;
    durationMS: number;
  }>;
  /** 相关作品：本地签名直连，对齐手机端（出品方走 catalog.cast 的 duty==='出品方'） */
  'catalog.related': (payload: { id: string }) => Promise<RelatedItem[]>;
  /** 演员表 / 参演作品：本地签名直连，对齐手机端 */
  'catalog.cast': (payload: { id: string }) => Promise<CastInfo>;
  'catalog.castWorks': (payload: { uid: string; encId: string }) => Promise<CastWork[]>;

  'source.state': () => Promise<SourceState>;
  'source.enter': (payload: { code: string }) => Promise<SourceState>;
  'source.leave': () => Promise<SourceState>;

  'update.check': () => Promise<UpdateInfo>;
  'update.install': (payload: { url: string }) => Promise<void>;

  'downloads.list': () => Promise<DownloadTask[]>;
  'downloads.create': (payload: { id: string; title: string; cover?: string; source?: string; episodes?: number[]; target?: string; mergeAfterDownload?: boolean; deleteEpisodesAfterMerge?: boolean }) => Promise<DownloadDispatchResult>;
  /** 374 预约下载全集：后端每小时监控上线后自动下载到所选目标 */
  'reservation.download': (payload: {
    id: string; source?: string; title?: string; cover?: string; target?: string;
    seasonIndex?: number; albumId?: string; episodeLabel?: string;
    schedulePublishTime?: number; subInfo?: string; subscribeNum?: number;
    mergeAfterDownload?: boolean; deleteEpisodesAfterMerge?: boolean;
  }) => Promise<{ ok: boolean; message?: string }>;
  'downloads.targets': () => Promise<DownloadTarget[]>;
  'downloads.remove': (payload: { id: string; deleteFiles?: boolean }) => Promise<void>;
  /** keepEpisodes：本次合并后是否保留分集（不传则用设置里的默认） */
  'downloads.merge': (payload: { id: string; keepEpisodes?: boolean }) => Promise<DownloadTask>;
  'downloads.retry': (payload: { id: string }) => Promise<DownloadTask>;
  'downloads.openFolder': (payload: { id: string }) => Promise<void>;
  'downloads.play': (payload: { id: string; index?: number }) => Promise<{ url: string; rawUrl: string }>;
  'downloads.remote': () => Promise<RemoteTask[]>;

  /** 原生播放内核（mpv）：H.265 原片直放，不转码 */
  'player.mpvAvailable': () => Promise<boolean>;
  'player.mpvPlay': (payload: { url: string; title?: string; start?: number; decryptionKey?: string; bounds?: { x: number; y: number; width: number; height: number } }) => Promise<{ ok: boolean; embedded: boolean }>;
  'player.mpvBounds': (rect: { x: number; y: number; width: number; height: number }) => Promise<boolean>;
  'player.mpvControl': (action: string, value?: number) => Promise<unknown>;
  'player.mpvStatus': () => Promise<{ position: number; duration: number; paused: boolean }>;
  'player.mpvClose': () => Promise<void>;

  /** 播放缓存：首帧出来后在后台把这一集落成完整 mp4，落完就能拖进度条 */
  'player.cacheEpisode': (payload: { source?: string; id: string; episode: number; hevc?: boolean }) => Promise<{ url: string } | null>;
  'player.cacheInfo': () => Promise<{ bytes: number; limit: number }>;
  'player.cacheClear': () => Promise<{ bytes: number; limit: number }>;

  'sync.pull': (payload?: { source?: 'hongguo' | 'huangguo' }) => Promise<{ payload: Record<string, unknown>; site?: string; siteName?: string }>;
  'sync.push': (payload: { library: Record<string, unknown> }) => Promise<{ ok: boolean; at: number }>;

  /** 写一条观看进度（pull→改 progress→push），对齐手机端字段，跨端同步 */
  'library.record': (payload: {
    id: string; episode: number; position: number; duration: number;
    title: string; cover?: string; episodeCount?: number; completed?: boolean; source?: string;
  }) => Promise<{ ok: boolean }>;
  /** 查收藏状态 */
  'library.bookmarkState': (payload: { id: string; source?: string }) => Promise<{ bookmarked: boolean }>;
  /** 切换收藏（返回切换后的状态） */
  'library.bookmarkToggle': (payload: { id: string; title: string; cover?: string; description?: string; source?: string; upcoming?: boolean; schedulePublishTime?: number; episodeLabel?: string }) => Promise<{ bookmarked: boolean }>;

  /** 剧集预约：账号级，跟手机/电视/web 同一份后端数据 */
  'reservation.list': () => Promise<{ items: ReservationItem[] }>;
  'reservation.add': (payload: {
    id: string; source?: string; title?: string; cover?: string;
    seasonIndex?: number; albumId?: string; episodeLabel?: string;
    schedulePublishTime?: number; subInfo?: string; subscribeNum?: number;
    scheduleCheckedAt?: number; availableAt?: number;
  }) => Promise<{ ok: boolean }>;
  'reservation.remove': (payload: { id: string; source?: string }) => Promise<{ ok: boolean }>;
  /** 上线检测（本地为主、后端补充）：打开/进预约页时距上次核对 >6h 先本地 multi-detail 刷新排期，到点本地查分集确认；返回 availableAt>0 且 notifiedAt==0 的预约（确认制，检测不标记已提醒） */
  'reservation.check': () => Promise<{ available: ReservationItem[] }>;
  /** 提醒气泡已展示后确认：后端写 notifiedAt，之后 check 不再回这条 */
  'reservation.ack': (payload: { items: { id: string; source?: string }[] }) => Promise<{ ok: boolean }>;

  /** 评论头像本地池：冷启动种子 + 成功加载缓存的缩略图（data URL）；加载失败/慢时用池内头像兜底 */
  'avatar.pool': () => Promise<string[]>;
  /** 缓存一张网络头像（下载+缩略+落盘），返回该图 data URL */
  'avatar.cache': (payload: { url: string }) => Promise<string | null>;
}

export type ApiName = keyof Api;

export interface ApiResult<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}
