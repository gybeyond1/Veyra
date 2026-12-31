import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AppSettings, DownloadTask, RemoteTask, ReservationItem, SessionState } from '@shared/types';
import { call, errorText } from './api';
import TopBar from './components/TopBar';
import AvatarDock from './components/AvatarDock';
import LoginPage from './pages/LoginPage';
import HomePage from './pages/HomePage';
/* 重页面懒加载：播放器（带 hls.js）、详情、我的、设置、私密动画启动时都不解析，
 * 冷启动只载首页这一条链（以前单 bundle 854KB 全量解析，渲染进程白占几十 MB）。
 * 本地文件分包，点开时加载是毫秒级，不影响体感。 */
const IntroOverlay = lazy(() => import('./components/IntroOverlay'));
const DetailPage = lazy(() => import('./pages/DetailPage'));
const LibraryPage = lazy(() => import('./pages/LibraryPage'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));
const PlayerPage = lazy(() => import('./pages/PlayerPage'));
import type { DetailFallback } from './pages/DetailPage';

export type View = 'home' | 'library' | 'detail' | 'player';
export type Source = 'hongguo' | 'huangguo';

interface PlayerState {
  source: Source;
  id: string;
  episode: number;
  title: string;
  /** 首帧出来前铺满播放器的封面（模糊放大裁剪），加载好直接播 */
  cover?: string;
  /** 从详情带过来的剧情简介：接口拿不到简介时用它兜底 */
  description?: string;
  position?: number;
  /** 本地已下载任务：直接播合并成品，不再走在线解析 */
  localTaskId?: string;
  /** 其它设备（服务器 / 手机 / 电视 / 另一台电脑）上的成品，给了就直接播这个地址 */
  remoteUrl?: string;
  remoteEpisodes?: { index: number; url: string }[];
}

interface SiteRow {
  id: string;
  name: string;
}

export default function App() {
  const [booting, setBooting] = useState(true);
  const [session, setSession] = useState<SessionState>({ server: '', user: null });
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [view, setView] = useState<View>('home');
  /** 从「我的」点进详情，返回时回到「我的」而不是首页 */
  const [backView, setBackView] = useState<View>('home');
  const [source, setSource] = useState<Source>('hongguo');
  /** 本次启动内已经验证过动态码：之后切任何私密源都不再问 */
  const [unlocked, setUnlocked] = useState(false);
  /** 输了动态码之后要进哪个源（源标签下拉里点的那个） */
  const [pendingSite, setPendingSite] = useState('');
  const [detailId, setDetailId] = useState('');
  const [detailFallback, setDetailFallback] = useState<DetailFallback | null>(null);
  const [player, setPlayer] = useState<PlayerState | null>(null);
  const [tasks, setTasks] = useState<DownloadTask[]>([]);
  const [remoteTasks, setRemoteTasks] = useState<RemoteTask[]>([]);
  const [keyword, setKeyword] = useState('');
  const [sites, setSites] = useState<SiteRow[]>([]);
  const [privateOpen, setPrivateOpen] = useState(false);
  const [privateCode, setPrivateCode] = useState('');
  const [privateBusy, setPrivateBusy] = useState(false);
  /** 动态码验证通过后先播启动动画，播完再切私密内容 */
  const [introOpen, setIntroOpen] = useState(false);
  /** 头像在左下角，点开是设置弹窗 */
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** 「我的」首次点开才挂载：以前启动就与首页双页保活同挂，历史/收藏/预约全拉一遍、
   *  封面在隐藏页里照样解码，冷启动白占内存。挂载后仍保活，返回不重拉。 */
  const [libraryVisited, setLibraryVisited] = useState(false);
  const [toast, setToast] = useState<{ text: string; tone: 'info' | 'error' } | null>(null);
  /** 预约上线气泡：本地（为主）检测到已上线剧后推送，7 秒不操作自动消失 */
  const [reserveNotice, setReserveNotice] = useState<ReservationItem | null>(null);
  /** 预约角标：已上线未确认数，气泡 ack 成功才减（确认制） */
  const [reserveBadge, setReserveBadge] = useState(0);
  /** 列表页滚动位置记忆：从详情/播放返回时回到「从哪里进的」，不回到顶部 */
  const mainRef = useRef<HTMLElement>(null);
  const scrollPos = useRef<Record<string, number>>({ home: 0, library: 0 });
  const prevView = useRef<View>('home');
  /** 详情页滚动位置：播放页返回详情时恢复原位；新进一部剧则回顶部 */
  const detailScroll = useRef(0);
  const detailToTop = useRef(false);

  // 从详情/播放返回列表页时，恢复离开前的滚动位置（搜索/切源不恢复，保持顶部）
  useLayoutEffect(() => {
    const wasDeep = prevView.current === 'detail' || prevView.current === 'player';
    const nowList = view === 'home' || view === 'library';
    if (wasDeep && nowList) {
      const target = scrollPos.current[view] || 0;
      // 双 rAF + 短延时：等列表卡片（含同步缓存）挂载、撑起高度再滚，否则滚不动
      let timer = 0;
      let raf = 0;
      const apply = () => {
        raf = window.requestAnimationFrame(() => {
          mainRef.current?.scrollTo({ top: target });
          timer = window.setTimeout(() => mainRef.current?.scrollTo({ top: target }), 120);
        });
      };
      raf = window.requestAnimationFrame(apply);
      prevView.current = view;
      return () => { window.cancelAnimationFrame(raf); window.clearTimeout(timer); };
    }
    prevView.current = view;
  }, [view]);

  // 进详情页回顶部：列表/详情/播放共用同一个 <main> 滚动容器，不重置就会带着
  // 首页滑到底的位置进详情（页面直接停在最下面）。新进一部剧（openDetail 置旗）
  // 初始停顶部；播放页返回详情不置旗，恢复离开详情时的位置。
  useLayoutEffect(() => {
    if (view !== 'detail') return;
    const target = detailToTop.current ? 0 : detailScroll.current;
    detailToTop.current = false;
    mainRef.current?.scrollTo({ top: target });
    const raf = window.requestAnimationFrame(() => mainRef.current?.scrollTo({ top: target }));
    return () => window.cancelAnimationFrame(raf);
  }, [view, detailId]);

  const notify = useCallback((text: string, tone: 'info' | 'error' = 'info') => {
    setToast({ text, tone });
    window.setTimeout(() => setToast((current) => (current?.text === text ? null : current)), 3200);
  }, []);

  const closeReserveNotice = useCallback(() => setReserveNotice(null), []);
  // openDetail / play / 当前详情 id 的引用：预约气泡要用，但那两个回调定义在下面，用 ref 避开声明顺序
  const openDetailRef = useRef<((id: string, fallback?: DetailFallback) => void) | null>(null);
  const playRef = useRef<((id: string, episode: number, title: string, cover?: string) => void) | null>(null);
  const detailIdRef = useRef<string>('');
  detailIdRef.current = detailId;
  const playReserved = useCallback((item: ReservationItem) => {
    setReserveNotice(null);
    if (!item?.id) return;
    // 先打开详情（带封面/标题兜底），详情一到就起播第 1 集
    openDetailRef.current?.(String(item.id), { title: item.title || '剧集', cover: item.cover || '' });
    let tries = 0;
    const timer = window.setInterval(() => {
      tries += 1;
      if (!detailIdRef.current || String(detailIdRef.current) !== String(item.id) || tries > 60) {
        window.clearInterval(timer);
        return;
      }
      window.clearInterval(timer);
      playRef.current?.(String(item.id), 1, item.title || '剧集', item.cover || '');
    }, 120);
  }, []);

  const refreshTasks = useCallback(async () => {
    try {
      setTasks(await call<DownloadTask[]>('downloads.list'));
    } catch {
      /* 下载模块未就绪时静默 */
    }
  }, []);

  const refreshRemote = useCallback(async () => {
    try {
      setRemoteTasks(await call<RemoteTask[]>('downloads.remote'));
    } catch {
      /* 设备列表拉不到就保持原样，不要清空 */
    }
  }, []);

  // 「我的」里有下载 tab，打开这一页就刷新本机 + 其它设备，并每 15 秒跟一次进度
  useEffect(() => {
    if (view !== 'library') return;
    void refreshTasks();
    void refreshRemote();
    const timer = window.setInterval(() => void refreshRemote(), 15000);
    return () => window.clearInterval(timer);
  }, [view, refreshTasks, refreshRemote]);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [verified, config, mode, list] = await Promise.all([
          // 启动强校验：满七天等后端验证完才进首页，连不上/失效直接落登录页，不闪首页再踢
          call<{ state: SessionState; error?: string }>('auth.verify'),
          call<AppSettings>('app.settings'),
          // 私密模式是主进程的内存状态：设置页切源会整页重载，重载后必须把它读回来，
          // 否则 source 回到初值 hongguo —— 表现就是「换个源就掉回红果」
          call<{ active: 'hongguo' | 'huangguo'; unlocked: boolean }>('source.state').catch(() => null),
          call<SiteRow[]>('privateSite.sources').catch(() => []),
        ]);
        if (!alive) return;
        const state = verified.state;
        setSession(state);
        if (verified.error && !state.user) notify(verified.error, 'error');
        setSettings(config);
        setSites(Array.isArray(list) ? list : []);
        if (mode?.unlocked) setUnlocked(true);
        if (mode?.active === 'huangguo' && mode.unlocked) setSource('huangguo');
        if (state.user) await refreshTasks();
      } catch (error) {
        notify(errorText(error), 'error');
      } finally {
        if (alive) setBooting(false);
      }
    })();
    const off = window.veyra.onEvent((event) => {
      if (event.type === 'downloads') setTasks(event.data as DownloadTask[]);
      if (event.type === 'auth') {
        const next = event.data as SessionState & { expired?: boolean; error?: string };
        setSession(next);
        if (next.user) {
          setView('home');
          notify(`已登录：${next.user.username}`);
          void refreshTasks();
        } else if (next.expired) {
          notify(next.error || '登录已失效，已退出登录', 'error');
        }
      }
      if (event.type === 'cast') {
        // 手机投屏：和电视端一样，直接在桌面播放器里接着播
        const payload = event.data as {
          source?: string;
          seriesId?: string;
          title?: string;
          cover?: string;
          episode?: number;
          position?: number;
        };
        if (!payload?.seriesId) return;
        if (payload.source === 'huangguo' && source !== 'huangguo') {
          notify('手机投的是私密内容，请先输入动态码进入私密模式', 'error');
          return;
        }
        setPlayer({
          source: payload.source === 'huangguo' ? 'huangguo' : 'hongguo',
          id: payload.seriesId,
          episode: Number(payload.episode) || 1,
          title: String(payload.title || '手机投屏'),
          cover: String(payload.cover || ''),
          position: Number(payload.position) || 0,
        });
        setView('player');
        notify('已接收手机投屏');
      }
    });
    return () => {
      alive = false;
      off();
    };
  }, [notify, refreshTasks, source]);

  const openDetail = useCallback((id: string, fallback?: DetailFallback) => {
    // 离开列表前先记下滚动位置，返回时好回到这里
    if (view === 'home' || view === 'library') {
      scrollPos.current[view] = mainRef.current?.scrollTop || 0;
    }
    detailToTop.current = true;
    detailScroll.current = 0;
    setDetailId(id);
    setDetailFallback(fallback || null);
    setBackView(view === 'library' ? 'library' : 'home');
    setView('detail');
  }, [view]);
  openDetailRef.current = openDetail;

  const startSearch = useCallback((value: string) => {
    setKeyword(value);
    setView('home');
  }, []);

  const clearSearch = useCallback(() => setKeyword(''), []);

  // 搜索联想候选：直接进详情，不留搜索词（候选本身已是目标剧，不必再跑完整搜索）
  const openSuggest = useCallback((
    id: string, title: string, cover: string,
    extra?: { seasonIndex?: number; albumId?: string; episodeLabel?: string; schedulePublishTime?: number; subInfo?: string; subscribeNum?: number },
  ) => {
    setKeyword('');
    openDetail(id, { title: title || '剧集', cover: cover || '', ...extra });
  }, [openDetail]);

  const play = useCallback(
    (id: string, episode: number, title: string, cover = '', description = '') => {
      setPlayer({ source, id, episode, title, cover, description });
      setView('player');
    },
    [source],
  );
  playRef.current = play;

  // 预约：打开（登录后）与进「我的」时跑本地上线检测（主进程按
  // scheduleCheckedAt 6h 节流，失败静默）；多部剧排队，一次弹一个，
  // 角标记未确认数。已排队/已展示/已 ack 的不重复入队。
  const reserveQueue = useRef<ReservationItem[]>([]);
  const reserveSeen = useRef<Set<string>>(new Set());
  const runReserveCheck = useCallback(() => {
    call<{ available: ReservationItem[] }>('reservation.check')
      .then((res) => {
        const items = (res?.available || []).filter((item) => {
          const key = `${item.source || 'hongguo'}|${item.id}`;
          if (reserveSeen.current.has(key)) return false;
          reserveSeen.current.add(key);
          return true;
        });
        if (!items.length) return;
        setReserveBadge((n) => n + items.length);
        reserveQueue.current.push(...items);
        setReserveNotice((current) => current || reserveQueue.current.shift() || null);
      })
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    if (session.user) runReserveCheck();
  }, [session.user, runReserveCheck]);
  useEffect(() => {
    if (session.user && view === 'library') runReserveCheck();
  }, [session.user, view, runReserveCheck]);

  // 气泡 7 秒不操作自动消失，关掉后若还有排队就弹下一个
  useEffect(() => {
    if (!reserveNotice) return;
    const timer = window.setTimeout(() => {
      setReserveNotice(reserveQueue.current.shift() || null);
    }, 7000);
    return () => window.clearTimeout(timer);
  }, [reserveNotice]);

  // 确认制：气泡真正展示后才 ack（后端写 notifiedAt）；没展示就关软件，
  // 下次 check 还会再提醒。同一条只 ack 一次，失败清标记等下次 check 重弹。
  const reserveAcked = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!reserveNotice?.id) return;
    const key = `${reserveNotice.source || 'hongguo'}|${reserveNotice.id}`;
    if (reserveAcked.current.has(key)) return;
    reserveAcked.current.add(key);
    call<{ ok: boolean }>('reservation.ack', {
      items: [{ id: String(reserveNotice.id), source: reserveNotice.source || 'hongguo' }],
    }).then((res) => {
      if (res?.ok) setReserveBadge((n) => Math.max(0, n - 1));
      else reserveAcked.current.delete(key);
    }).catch(() => reserveAcked.current.delete(key));
  }, [reserveNotice]);

  /** 当前私密源：下载任务按它隔离（公开模式忽略） */
  const privateSite = settings?.privateSite || 'huangguoai';
  /** 换源 / 换私密源 / 切网络三态都要把列表整份重来，用 key 直接重挂，
   *  分页、筛选、旧源卡片一起清掉（以前切三态不重挂，旧通道的卡片残存在墙上） */
  const sourceKey = `${source}:${privateSite}:${settings?.proxyMode ?? 3}`;

  /**
   * 换源：公开的红果 ↔ 五个私密源，都在顶栏那颗标签里点。
   * 动态码一个进程只验一次 —— 验过之后切到别的私密源直接换，
   * 关掉软件重开才需要再验（这是桌面端和电视端一致的规矩）。
   */
  const applySite = useCallback(
    async (id: string) => {
      if (id !== 'hongguo' && id !== privateSite) {
        const saved = await call<AppSettings>('app.saveSettings', { privateSite: id });
        setSettings(saved);
      }
      setSource(id === 'hongguo' ? 'hongguo' : 'huangguo');
      setKeyword('');
      setDetailId('');
      setView('home');
    },
    [privateSite],
  );

  async function pickSource(id: string) {
    try {
      if (id === 'hongguo') {
        if (source === 'hongguo') return;
        await call('source.leave');
        await applySite('hongguo');
        notify('已切回红果（公开内容）');
        return;
      }
      if (source === 'huangguo' && id === privateSite) return;
      if (!unlocked) {
        // 后端开关开了且账号免码时直接进，不弹窗；后端拒绝（开关关/普通账号）再弹窗输码
        try {
          await call('source.enter', { code: '' });
          setUnlocked(true);
        } catch {
          setPendingSite(id);
          setPrivateCode('');
          setPrivateOpen(true);
          return;
        }
      }
      await applySite(id);
      notify(`已切到 ${sites.find((row) => row.id === id)?.name || '私密源'}`);
    } catch (error) {
      notify(errorText(error), 'error');
    }
  }

  async function submitPrivate() {
    if (privateBusy) return;
    setPrivateBusy(true);
    try {
      await call('source.enter', { code: privateCode });
      setPrivateOpen(false);
      setUnlocked(true);
      // 先放动画；切 source 的动作放到 onDone 里
      setIntroOpen(true);
    } catch (error) {
      notify(errorText(error), 'error');
    } finally {
      setPrivateBusy(false);
    }
  }

  const activeDownloads = useMemo(
    () => tasks.filter((task) => task.status === 'downloading' || task.status === 'merging' || task.status === 'queued'),
    [tasks],
  );

  const libraryTasks = useMemo(
    () =>
      tasks.filter((task) => {
        if ((task.source || 'hongguo') !== source) return false;
        if (source !== 'huangguo') return true;
        // 老任务没有 site（那时只有一个「黄果」），归到默认源，不让它在别的源里冒出来
        return (task.site || 'huangguoai') === privateSite;
      }),
    [tasks, source, privateSite],
  );

  if (booting) {
    return (
      <div className="boot">
        <div className="boot-mark">V</div>
        <p>正在启动…</p>
      </div>
    );
  }

  if (!session.user) {
    return (
      <LoginPage
        settings={settings}
        notify={notify}
        onLogged={(next, config) => {
          setSession(next);
          if (config) setSettings(config);
          setView('home');
          void refreshTasks();
        }}
      />
    );
  }

  /** 顶栏只属于首页；详情 / 播放 / 我的都是整页，各带自己的返回键 */
  const showBar = view === 'home';

  return (
    <div className="app">
      {showBar && (
        <TopBar
          keyword={keyword}
          onSubmit={startSearch}
          onClear={clearSearch}
          onPickId={openSuggest}
          source={source}
          privateSite={privateSite}
          sites={sites}
          onPickSource={(id) => void pickSource(id)}
          activeDownloads={activeDownloads.length}
          reserveBadge={reserveBadge}
          onOpenLibrary={() => { setLibraryVisited(true); setView('library'); }}
        />
      )}

      <main
        ref={mainRef}
        className={`main${showBar ? ' with-bar' : ''}`}
        onScroll={(event) => {
          // 只记当前页自己的位置：以前详情/播放页滚动也写进列表位置，返回列表会被带偏
          const top = (event.currentTarget as HTMLElement).scrollTop;
          if (view === 'home' || view === 'library') scrollPos.current[view] = top;
          else if (view === 'detail') detailScroll.current = top;
        }}
      >
        {/* 列表/详情页保活：用 display 切换而非卸载，返回时数据、滚动位置都在，不再「重新加载半天、回到顶部」。
            换源才用 key 重挂首页；播放页保持条件渲染，避免视频隐藏后再次点同一集不重新播。 */}
        <div className="view-keep" style={{ display: view === 'home' ? '' : 'none' }}>
          <HomePage
            key={sourceKey}
            source={source}
            site={source === 'huangguo' ? privateSite : 'hongguo'}
            keyword={keyword}
            onClearSearch={clearSearch}
            onOpen={openDetail}
          />
        </div>
        <div className="view-keep" style={{ display: view === 'library' ? '' : 'none' }}>
          {/* key 跟首页同口径：切私密源/三态整页重挂。以前没 key 且 effect 只依赖
              source（恒为 huangguo），切源后历史/收藏/预约仍是上一个源的卡片。 */}
          {libraryVisited && (
          <Suspense fallback={null}>
          <LibraryPage
            key={sourceKey}
            source={source}
            onOpen={openDetail}
            onBack={() => setView('home')}
            tasks={libraryTasks}
            remote={remoteTasks}
            onRefresh={() => {
              void refreshTasks();
              void refreshRemote();
            }}
            onPlayLocal={(task) => {
              setPlayer({ source: 'hongguo', id: task.seriesId || task.id, episode: 1, title: task.title, localTaskId: task.id });
              setView('player');
            }}
            onPlayRemote={(task) => {
              setPlayer({ source: 'hongguo', id: task.remoteId, episode: task.episodes?.[0]?.index || 1, title: task.title, remoteUrl: task.playUrl, remoteEpisodes: task.episodes || [] });
              setView('player');
            }}
            notify={notify}
          />
          </Suspense>
          )}
        </div>
        <div className="view-keep" style={{ display: view === 'detail' ? '' : 'none' }}>
          {detailId && (
            <Suspense fallback={null}>
            <DetailPage
              id={detailId}
              source={source}
              fallback={detailFallback}
              settings={settings}
              onBack={() => setView(backView)}
              onDownloaded={refreshTasks}
              onPlay={(episode, cover, description) => play(detailId, episode, detailFallback?.title || '', cover || detailFallback?.cover || '', description)}
              onOpenRelated={(rid, fb) => openDetail(rid, fb)}
              notify={notify}
            />
            </Suspense>
          )}
        </div>
        {view === 'player' && player && (
          <Suspense fallback={null}>
          <PlayerPage
            source={player.source}
            id={player.id}
            episode={player.episode}
            title={player.title}
            cover={player.cover}
            description={player.description}
            seriesId={player.id}
            position={player.position}
            localTaskId={player.localTaskId}
            remoteUrl={player.remoteUrl}
            remoteEpisodes={player.remoteEpisodes}
            onClose={() => setView('detail')}
            onEpisode={(next) => setPlayer({ ...player, episode: next })}
            onDownloaded={refreshTasks}
            onOpenRelated={(rid, fb) => openDetail(rid, fb)}
            notify={notify}
          />
          </Suspense>
        )}
      </main>

      {/* 左下角头像只在首页显示；详情/播放/我的等页面收起，避免遮挡内容 */}
      {view === 'home' && <AvatarDock user={session.user} server={session.server} onOpenSettings={() => setSettingsOpen(true)} />}

      {privateOpen && (
        <div
          className="modal-mask"
          onClick={() => {
            if (privateBusy) return;
            setPrivateOpen(false);
            setPendingSite('');
          }}
        >
          <div className="modal" onClick={(event) => event.stopPropagation()}>
            <h2>进入私密源{pendingSite ? ` · ${sites.find((row) => row.id === pendingSite)?.name || ''}` : ''}</h2>
            <p className="modal-desc">输入验证器里的 6 位动态码。本次启动只需验证一次，之后切换其它私密源不再询问。</p>
            <input
              className="private-code"
              value={privateCode}
              autoFocus
              inputMode="numeric"
              maxLength={6}
              placeholder="000000"
              onChange={(event) => setPrivateCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void submitPrivate();
              }}
            />
            <div className="modal-actions">
              <button
                type="button"
                className="ghost"
                onClick={() => {
                  setPrivateOpen(false);
                  setPendingSite('');
                }}
                disabled={privateBusy}
              >
                取消
              </button>
              <button type="button" className="primary" onClick={submitPrivate} disabled={privateBusy || privateCode.length !== 6}>
                {privateBusy ? '验证中…' : '解锁'}
              </button>
            </div>
          </div>
        </div>
      )}

      {settingsOpen && (
        <div className="modal-mask" onClick={() => setSettingsOpen(false)}>
          <div className="modal settings-modal" onClick={(event) => event.stopPropagation()}>
            <Suspense fallback={null}>
            <SettingsPage
              settings={settings}
              notify={notify}
              onSaved={(next) => setSettings(next)}
              onClose={() => setSettingsOpen(false)}
              onLogout={async () => {
                await call('auth.logout');
                setSettingsOpen(false);
                setSession({ server: session.server, user: null });
                setSource('hongguo');
                setUnlocked(false);
                setKeyword('');
                setTasks([]);
              }}
            />
            </Suspense>
          </div>
        </div>
      )}

      {introOpen && (
        <Suspense fallback={null}>
        <IntroOverlay
          onDone={() => {
            setIntroOpen(false);
            const target = pendingSite || privateSite;
            setPendingSite('');
            void applySite(target).then(() => {
              const name = sites.find((row) => row.id === target)?.name || '私密内容';
              notify(`已进入 ${name}`);
            });
          }}
        />
        </Suspense>
      )}

      {reserveNotice && (
        <div className="reserve-notice" role="dialog" aria-label="预约上线提醒">
          <div className="reserve-card">
            <div className="reserve-kicker">预约提醒</div>
            <h2>您预约的剧已上线</h2>
            <p className="reserve-title">{reserveNotice.title || '剧集'}</p>
            <p className="reserve-sub">立即播放</p>
            <div className="reserve-actions">
              <button type="button" className="primary" onClick={() => playReserved(reserveNotice)}>立即播放</button>
              <button type="button" className="ghost" onClick={() => setReserveNotice(reserveQueue.current.shift() || null)}>知道了</button>
            </div>
          </div>
        </div>
      )}

      {toast && <div className={`toast ${toast.tone}`}>{toast.text}</div>}
    </div>
  );
}
