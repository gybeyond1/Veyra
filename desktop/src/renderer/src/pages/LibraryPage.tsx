import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DownloadTask, RemoteTask, ReservationItem, SeriesCard } from '@shared/types';
import { call, errorText } from '../api';
import Cover from '../components/Cover';
import { pickCover } from '../titleCover';
import DownloadsPage from './DownloadsPage';

interface Props {
  source: 'hongguo' | 'huangguo';
  onOpen: (id: string, fallback: { title: string; cover: string }) => void;
  /** 整页没有顶栏，返回键自己带 */
  onBack: () => void;
  /** 下载任务：下载页并进「我的」，与历史/收藏/预约四个 tab 并排 */
  tasks: DownloadTask[];
  remote: RemoteTask[];
  onRefresh: () => void;
  onPlayLocal: (task: DownloadTask) => void;
  onPlayRemote: (task: RemoteTask) => void;
  notify: (text: string, tone?: 'info' | 'error') => void;
}

interface LibraryItem {
  id: string;
  title: string;
  cover: string;
  upcoming?: boolean;
  schedulePublishTime?: number;
  episodeLabel?: string;
  episode?: number;
  position?: number;
  completed?: boolean;
  updatedAt?: number;
  addedAt?: number;
  episodeCount?: number;
}

function toCards(bucket: Record<string, LibraryItem> | undefined, sortedBy: 'addedAt' | 'updatedAt'): LibraryItem[] {
  if (!bucket) return [];
  // progress 的 key 是「剧id:集数」，同一部剧会有多条；按剧 id 只留最新一条，和手机端历史一致。
  const latest = new Map<string, LibraryItem>();
  for (const item of Object.values(bucket)) {
    if (!item || !item.id || !item.title) continue;
    const prev = latest.get(item.id);
    if (!prev || (Number(item[sortedBy]) || 0) > (Number(prev[sortedBy]) || 0)) latest.set(item.id, item);
  }
  return [...latest.values()].sort((a, b) => (Number(b[sortedBy]) || 0) - (Number(a[sortedBy]) || 0));
}

function progressText(item: LibraryItem): string {
  const episode = Number(item.episode) || 0;
  const position = Number(item.position) || 0;
  if (item.completed) return episode ? `第 ${episode} 集 · 已看完` : '已看完';
  if (!episode) return '';
  const minutes = Math.floor(position / 60000);
  const seconds = Math.floor((position % 60000) / 1000);
  return `第 ${episode} 集 · ${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** 预约状态（确认制）：availableAt>0 已检测上线、notifiedAt>0 已提醒过，任一算已上线 */
function reservationAvailable(item: ReservationItem): boolean {
  return Number(item.availableAt) > 0 || Number(item.notifiedAt) > 0;
}
function reservationStatus(item: ReservationItem): string {
  if (reservationAvailable(item)) return '已上线';
  const sched = Number(item.schedulePublishTime) || 0;
  if (sched > 0) { const d = new Date(sched < 1e11 ? sched * 1000 : sched); return `预计${d.getMonth() + 1}月${d.getDate()}日上线`; }
  return String(item.subInfo || '').trim() || '预计上线时间待公布';
}

function reservationSub(item: ReservationItem): string {
  const dlNote = item.downloadStatus === 'pending' ? ' · 已预约下载全集'
    : item.downloadStatus === 'dispatched' ? ' · 预约下载已开始'
    : item.downloadStatus === 'failed' ? ' · 预约下载失败' : '';
  if (reservationAvailable(item)) return '已上线，点开即可观看' + dlNote;
  const sched = Number(item.schedulePublishTime) || 0;
  if (sched > 0) {
    const date = new Date(sched);
    const when = `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
    const sub = String(item.subInfo || '').trim();
    const num = Number(item.subscribeNum) || 0;
    const numText = num >= 10000 ? `${(num / 10000).toFixed(1).replace(/\.0$/, '')}万人已预约`
      : num > 0 ? `${num}人已预约` : '';
    return [`预计 ${when}上线`, sub && !sub.includes(when) ? sub : '', numText]
      .filter(Boolean).join(' · ') + dlNote;
  }
  if (String(item.subInfo || '').trim()) return String(item.subInfo).trim() + dlNote;
  const addedAt = Number(item.addedAt) || 0;
  if (!addedAt) return '已预约，上线后自动提醒' + dlNote;
  const date = new Date(addedAt);
  return `${date.getMonth() + 1}月${date.getDate()}日预约 · 上线后自动提醒` + dlNote;
}

export default function LibraryPage({ source, onOpen, onBack, tasks, remote, onRefresh, onPlayLocal, onPlayRemote, notify }: Props) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [bookmarks, setBookmarks] = useState<LibraryItem[]>([]);
  const [history, setHistory] = useState<LibraryItem[]>([]);
  const [siteName, setSiteName] = useState('');
  const [tab, setTab] = useState<'history' | 'bookmarks' | 'reservations' | 'downloads'>('history');
  /** 我的预约：账号级（/api/reservations），只显示当前源那一份，和历史/收藏同口径 */
  const [reservations, setReservations] = useState<ReservationItem[]>([]);
  const [reserveLoading, setReserveLoading] = useState(true);
  const [reserveError, setReserveError] = useState('');
  const [cancelling, setCancelling] = useState<Set<string>>(new Set());

  useEffect(() => {
    let alive = true;
    setLoading(true);
    call<{ payload: Record<string, any>; siteName?: string }>('sync.pull', { source })
      .then((data) => {
        if (!alive) return;
        const payload = data?.payload || {};
        setSiteName(String(data?.siteName || ''));
        setBookmarks(toCards(payload.bookmarks, 'addedAt'));
        // 红果源优先读 progress：里面的 cover 是本机能转 JPEG 的代理地址，桌面才显示得出封面；
        // history 那份是给手机端同步的原始 HEIC URL，桌面 <img> 直接显示不出来。
        // 私密源云端只有 history，仍回退到它。
        setHistory(toCards(source === 'hongguo' ? (payload.progress || payload.history) : (payload.history || payload.progress), 'updatedAt'));
        setError('');
      })
      .catch((issue) => alive && setError(errorText(issue)))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [source]);

  // 预约独立拉（不跟片单同步绑一起）：进页面先拉一次给 tab 计数，切到预约 tab 再刷一次拿最新状态
  const reserveSeq = useRef(0);
  const loadReservations = useCallback(() => {
    const seq = ++reserveSeq.current;
    call<{ items: ReservationItem[] }>('reservation.list')
      .then((res) => {
        if (seq !== reserveSeq.current) return; // 切源/连刷时旧响应别盖新结果
        const rows = (res?.items || []).filter(
          (item) => item && item.id && (item.source || 'hongguo') === source,
        );
        rows.sort((a, b) => (Number(b.addedAt) || 0) - (Number(a.addedAt) || 0));
        setReservations(rows);
        setReserveError('');
      })
      .catch((issue) => {
        if (seq === reserveSeq.current) setReserveError(errorText(issue));
      })
      .finally(() => {
        if (seq === reserveSeq.current) setReserveLoading(false);
      });
  }, [source]);

  useEffect(() => {
    setReserveLoading(true);
    loadReservations();
  }, [loadReservations]);

  useEffect(() => {
    if (tab === 'reservations') loadReservations();
  }, [tab, loadReservations]);

  const cancelReservation = async (item: ReservationItem) => {
    const key = `${item.source || 'hongguo'}|${item.id}`;
    if (cancelling.has(key)) return;
    setCancelling((current) => new Set(current).add(key));
    try {
      const res = await call<{ ok: boolean }>('reservation.remove', {
        id: item.id,
        source: item.source || source,
      });
      if (res && res.ok === false) throw new Error('请先登录');
      setReservations((current) =>
        current.filter((row) => `${row.source || 'hongguo'}|${row.id}` !== key),
      );
      notify('已取消预约');
    } catch (issue) {
      notify(`取消预约失败：${errorText(issue)}`, 'error');
    } finally {
      setCancelling((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  };

  const items = tab === 'history' ? history : bookmarks;
  const stats = useMemo(
    () => ({ history: history.length, bookmarks: bookmarks.length, reservations: reservations.length }),
    [history.length, bookmarks.length, reservations.length],
  );

  return (
    <div className="page">
      <div className="page-head library-head">
        <button type="button" className="ghost back" onClick={onBack}>
          ← 返回
        </button>
        <div className="library-head-text">
          <h1>我的</h1>
          <p>
            {source === 'huangguo'
              ? `只显示${siteName ? `「${siteName}」` : '当前私密源'}的记录，换源会换成那一套，和手机端同一个账号。`
              : '只显示公开模式的记录，和手机端同一个账号。'}
          </p>
        </div>
      </div>

      <div className="seg">
        <button type="button" className={tab === 'history' ? 'active' : ''} onClick={() => setTab('history')}>
          观看历史 ({stats.history})
        </button>
        <button type="button" className={tab === 'bookmarks' ? 'active' : ''} onClick={() => setTab('bookmarks')}>
          收藏 ({stats.bookmarks})
        </button>
        <button type="button" className={tab === 'reservations' ? 'active' : ''} onClick={() => setTab('reservations')}>
          我的预约 ({stats.reservations})
        </button>
        <button type="button" className={tab === 'downloads' ? 'active' : ''} onClick={() => setTab('downloads')}>
          下载 ({tasks.length + remote.length})
        </button>
      </div>

      {tab === 'reservations' ? (
        reserveLoading && reservations.length === 0 ? (
          <div className="grid">
            {Array.from({ length: 10 }).map((_, index) => (
              <div key={index} className="tile-skeleton" />
            ))}
          </div>
        ) : reserveError && reservations.length === 0 ? (
          <div className="empty-block">
            <h3>预约加载失败</h3>
            <p>{reserveError}</p>
          </div>
        ) : reservations.length === 0 ? (
          <div className="empty-block">
            <h3>还没有预约</h3>
            <p>在待播剧详情页点「立即预约」，上线后会自动提醒你，预约的剧会出现在这里。</p>
          </div>
        ) : (
          <div className="grid">
            {reservations.map((item) => {
              const title = item.title || '剧集';
              const cover = pickCover(item.cover || '', title, item.id);
              const key = `${item.source || 'hongguo'}|${item.id}`;
              const busy = cancelling.has(key);
              const open = () => {
                if (reservationAvailable(item)) void cancelReservation(item);
                onOpen(item.id, { title, cover });
              };
              return (
                <div key={key} className="tile tile-task tile-reservation">
                  <div
                    className="tile-art"
                    role="button"
                    tabIndex={0}
                    title={title}
                    onClick={open}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        open();
                      }
                    }}
                  >
                    <Cover src={cover} alt={title} />
                    <span className="tile-badge">{reservationStatus(item)}</span>
                    <span className="tile-play">
                      <svg viewBox="0 0 24 24" fill="currentColor">
                        <path d="M8 5.5v13l11-6.5z" />
                      </svg>
                    </span>
                  </div>
                  <p className="tile-title" onClick={open} title={title}>
                    {title}
                  </p>
                  <p className="tile-sub">{reservationSub(item)}</p>
                  <button
                    type="button"
                    className="ghost tiny danger tile-cancel"
                    disabled={busy}
                    onClick={() => void cancelReservation(item)}
                  >
                    {busy ? '取消中…' : '取消预约'}
                  </button>
                </div>
              );
            })}
          </div>
        )
      ) : tab === 'downloads' ? (
        <DownloadsPage
          tasks={tasks}
          remote={remote}
          onRefresh={onRefresh}
          onPlay={onPlayLocal}
          onPlayRemote={onPlayRemote}
          notify={notify}
        />
      ) : loading ? (
        <div className="grid">
          {Array.from({ length: 10 }).map((_, index) => (
            <div key={index} className="tile-skeleton" />
          ))}
        </div>
      ) : error ? (
        <div className="empty-block">
          <h3>同步失败</h3>
          <p>{error}</p>
        </div>
      ) : items.length === 0 ? (
        <div className="empty-block">
          <h3>{tab === 'history' ? '还没有观看记录' : '还没有收藏'}</h3>
          <p>在手机上看过的剧会出现在这里，点开就能直接下到电脑。</p>
        </div>
      ) : (
        <div className="grid">
          {items.map((item) => {
            const hint = progressText(item);
            /* 374 预约收藏：收藏合并预约状态，未上线显预计上线、已上线显已上线 */
            const reserve = tab === 'bookmarks'
              ? reservations.find((r) => String(r.id) === String(item.id)) : undefined;
            const bookmarkSub = tab !== 'bookmarks' ? ''
              : reserve && reservationAvailable(reserve) ? '已上线'
              : reserve ? reservationStatus(reserve)
              : item.upcoming ? '预计上线时间待公布' : '已收藏';
            // 观看历史/收藏的 cover 是播放器写记录时存的，本地 v5 链下常是坏 URL；
            // 优先用列表卡片时记住的那张好封面（和手机端同一套兜底）。
            const card: SeriesCard = {
              id: item.id,
              title: item.title,
              cover: pickCover(item.cover || '', item.title, item.id),
              episodeCount: item.episodeCount || 0,
            };
            return (
              <button
                key={item.id}
                type="button"
                className="tile"
                onClick={() => onOpen(card.id, { title: card.title, cover: card.cover })}
                title={card.title}
              >
                <div className="tile-art">
                  <Cover src={card.cover} alt={card.title} />
                  {hint && (
                    <span className="tile-badge">
                      {item.completed ? '已看完' : item.episode ? `第 ${item.episode} 集` : hint}
                    </span>
                  )}
                  <span className="tile-play">
                    <svg viewBox="0 0 24 24" fill="currentColor">
                      <path d="M8 5.5v13l11-6.5z" />
                    </svg>
                  </span>
                </div>
                <p className="tile-title">{card.title}</p>
                <p className="tile-sub">
                  {tab === 'bookmarks'
                    ? bookmarkSub
                    : item.completed
                      ? '已看完'
                      : hint
                        ? hint.replace(/^第 \d+ 集 · /, '看到 ')
                        : ''}
                </p>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
