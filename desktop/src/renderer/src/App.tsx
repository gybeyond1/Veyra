import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AppSettings, DownloadTask, RemoteTask, SessionState } from '@shared/types';
import { call, errorText } from './api';
import TopBar from './components/TopBar';
import AvatarDock from './components/AvatarDock';
import IntroOverlay from './components/IntroOverlay';
import LoginPage from './pages/LoginPage';
import HomePage from './pages/HomePage';
import DetailPage from './pages/DetailPage';
import LibraryPage from './pages/LibraryPage';
import SettingsPage from './pages/SettingsPage';
import PlayerPage from './pages/PlayerPage';
import type { DetailFallback } from './pages/DetailPage';

export type View = 'home' | 'library' | 'detail' | 'player';
export type Source = 'hongguo' | 'huangguo';

interface PlayerState {
  source: Source;
  id: string;
  episode: number;
  title: string;
  position?: number;
  /** 本地已下载任务：直接播合并成品，不再走在线解析 */
  localTaskId?: string;
  /** 其它设备（服务器 / 手机 / 电视 / 另一台电脑）上的成品，给了就直接播这个地址 */
  remoteUrl?: string;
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
  const [toast, setToast] = useState<{ text: string; tone: 'info' | 'error' } | null>(null);

  const notify = useCallback((text: string, tone: 'info' | 'error' = 'info') => {
    setToast({ text, tone });
    window.setTimeout(() => setToast((current) => (current?.text === text ? null : current)), 3200);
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
        const [state, config, mode, list] = await Promise.all([
          call<SessionState>('auth.session'),
          call<AppSettings>('app.settings'),
          // 私密模式是主进程的内存状态：设置页切源会整页重载，重载后必须把它读回来，
          // 否则 source 回到初值 hongguo —— 表现就是「换个源就掉回红果」
          call<{ active: 'hongguo' | 'huangguo'; unlocked: boolean }>('source.state').catch(() => null),
          call<SiteRow[]>('privateSite.sources').catch(() => []),
        ]);
        if (!alive) return;
        setSession(state);
        setSettings(config);
        setSites(Array.isArray(list) ? list : []);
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
        const next = event.data as SessionState & { expired?: boolean };
        setSession(next);
        if (next.user) {
          setView('home');
          notify(`已登录：${next.user.username}`);
          void refreshTasks();
        } else if (next.expired) {
          notify('登录已失效，请重新登录', 'error');
        }
      }
      if (event.type === 'cast') {
        // 手机投屏：和电视端一样，直接在桌面播放器里接着播
        const payload = event.data as {
          source?: string;
          seriesId?: string;
          title?: string;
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
    setDetailId(id);
    setDetailFallback(fallback || null);
    setBackView(view === 'library' ? 'library' : 'home');
    setView('detail');
  }, [view]);

  const startSearch = useCallback((value: string) => {
    setKeyword(value);
    setView('home');
  }, []);

  const clearSearch = useCallback(() => setKeyword(''), []);

  const play = useCallback(
    (id: string, episode: number, title: string) => {
      setPlayer({ source, id, episode, title });
      setView('player');
    },
    [source],
  );

  async function togglePrivate() {
    if (source === 'huangguo') {
      try {
        await call('source.leave');
        setSource('hongguo');
        setKeyword('');
        setView('home');
        notify('已切回公开内容');
      } catch (error) {
        notify(errorText(error), 'error');
      }
      return;
    }
    setPrivateCode('');
    setPrivateOpen(true);
  }

  async function submitPrivate() {
    if (privateBusy) return;
    setPrivateBusy(true);
    try {
      await call('source.enter', { code: privateCode });
      setPrivateOpen(false);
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

  /** 当前私密源：下载任务按它隔离（公开模式忽略） */
  const privateSite = settings?.privateSite || 'huangguoai';
  const privateLabel = useMemo(() => {
    if (source !== 'huangguo') return '';
    return sites.find((row) => row.id === privateSite)?.name || '私密';
  }, [source, sites, privateSite]);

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
          privateLabel={privateLabel}
          activeDownloads={activeDownloads.length}
          onOpenLibrary={() => setView('library')}
        />
      )}

      <main className={`main${showBar ? ' with-bar' : ''}`}>
        {view === 'home' && (
          <HomePage source={source} keyword={keyword} onClearSearch={clearSearch} onOpen={openDetail} />
        )}
        {view === 'library' && (
          <LibraryPage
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
              setPlayer({ source: 'hongguo', id: task.remoteId, episode: 1, title: task.title, remoteUrl: task.playUrl });
              setView('player');
            }}
            notify={notify}
          />
        )}
        {view === 'detail' && (
          <DetailPage
            id={detailId}
            source={source}
            fallback={detailFallback}
            settings={settings}
            onBack={() => setView(backView)}
            onDownloaded={refreshTasks}
            onPlay={(episode) => play(detailId, episode, detailFallback?.title || '')}
            notify={notify}
          />
        )}
        {view === 'player' && player && (
          <PlayerPage
            source={player.source}
            id={player.id}
            episode={player.episode}
            title={player.title}
            position={player.position}
            localTaskId={player.localTaskId}
            remoteUrl={player.remoteUrl}
            onClose={() => setView('detail')}
            onEpisode={(next) => setPlayer({ ...player, episode: next })}
          />
        )}
      </main>

      <AvatarDock user={session.user} server={session.server} onOpenSettings={() => setSettingsOpen(true)} />

      {privateOpen && (
        <div className="modal-mask" onClick={() => !privateBusy && setPrivateOpen(false)}>
          <div className="modal" onClick={(event) => event.stopPropagation()}>
            <h2>进入私密模式</h2>
            <p className="modal-desc">输入验证器里的 6 位动态码。桌面端每次启动后首次进入都需要验证。</p>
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
              <button type="button" className="ghost" onClick={() => setPrivateOpen(false)} disabled={privateBusy}>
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
            <SettingsPage
              settings={settings}
              notify={notify}
              onSaved={(next) => setSettings(next)}
              onClose={() => setSettingsOpen(false)}
              source={source}
              onTogglePrivate={async () => {
                setSettingsOpen(false);
                await togglePrivate();
              }}
              onLogout={async () => {
                await call('auth.logout');
                setSettingsOpen(false);
                setSession({ server: session.server, user: null });
                setSource('hongguo');
                setKeyword('');
                setTasks([]);
              }}
            />
          </div>
        </div>
      )}

      {introOpen && (
        <IntroOverlay
          onDone={() => {
            setIntroOpen(false);
            setSource('huangguo');
            setKeyword('');
            setView('home');
            notify('已进入私密模式');
          }}
        />
      )}

      {toast && <div className={`toast ${toast.tone}`}>{toast.text}</div>}
    </div>
  );
}
