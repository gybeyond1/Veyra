import { useEffect, useMemo, useRef, useState } from 'react';
import type { AppSettings, DownloadDispatchResult, DownloadTarget, SeriesDetail, RelatedItem, CastInfo, CastActor, CastWork } from '@shared/types';
import { call, errorText } from '../api';
import Cover from '../components/Cover';
import { pickCover, rememberCover } from '../titleCover';

/**
 * 卡片标题：平时静态显示，超出封面宽度时在离边缘半个字处渐隐（不硬省略）；
 * 鼠标悬停时以跑马灯循环滚动（同 TV 端首页长标题处理）。
 * 用「文本 + 空档 + 文本副本」三段 + CSS 动画对总宽取模，接缝无跳变。
 */
function MarqueeTitle({ text }: { text: string }) {
  const boxRef = useRef<HTMLSpanElement>(null);
  const [metrics, setMetrics] = useState<{ overflow: boolean; dist: number; dur: number; gap: number }>({ overflow: false, dist: 0, dur: 6, gap: 0 });
  useEffect(() => {
    const box = boxRef.current;
    const seg = box?.querySelector('.mq-seg') as HTMLElement | null;
    if (!box || !seg) return;
    const measure = () => {
      const textW = seg.offsetWidth;
      const boxW = box.clientWidth;
      const fontSize = parseFloat(window.getComputedStyle(box).fontSize) || 12;
      const gap = Math.round(fontSize * 3.5); // 尾部到下一轮首字留 3~4 个字，对齐 TV 端
      const dist = textW + gap;
      setMetrics({ overflow: textW - boxW > 2, dist, dur: Math.max(5, dist / 34), gap }); // 34px/s，街边 LED 节奏
    };
    measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    ro?.observe(box);
    return () => ro?.disconnect();
  }, [text]);
  return (
    <span className={`mq-title${metrics.overflow ? ' can-scroll' : ''}`} ref={boxRef} title={text}>
      <span
        className="mq-track"
        style={{ animationDuration: `${metrics.dur}s`, ['--mq-dist' as string]: `-${metrics.dist}px` }}
      >
        <span className="mq-seg">{text}</span>
        {/* 只有标题真的超出封面宽度才渲染空档+副本，短标题就显示一遍，不重复不渐隐 */}
        {metrics.overflow && (
          <>
            <span className="mq-gap" style={{ width: `${metrics.gap}px` }} aria-hidden="true" />
            <span className="mq-seg" aria-hidden="true">{text}</span>
          </>
        )}
      </span>
    </span>
  );
}

export interface DetailFallback {
  title: string;
  cover: string;
  description?: string;
  episodeLabel?: string;
  seasonIndex?: number;
  albumId?: string;
  schedulePublishTime?: number;
  subInfo?: string;
  subscribeNum?: number;
}

interface Props {
  id: string;
  source: 'hongguo' | 'huangguo';
  fallback: DetailFallback | null;
  settings: AppSettings | null;
  onBack: () => void;
  onDownloaded: () => void;
  onPlay: (episode: number, cover?: string, description?: string) => void;
  /** 点相关作品/出品方作品，进另一部剧的详情（走同一套返回栈） */
  onOpenRelated: (id: string, fallback: DetailFallback) => void;
  notify: (text: string, tone?: 'info' | 'error') => void;
}

/* ---- 参演作品归族：剧名主体 4 字以上相同的合成一个合集，组内季号升序（旧到新） ---- */
const WG_CN: Record<string, number> = { 一:1,二:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9,十:10 };
function wgBase(title: string): string {
  return String(title || '')
    .replace(/[（(【[]?[全共]?\s*[0-9]{1,4}\s*集[)）】\]]?/g, '')
    .replace(/第\s*[0-9一二三四五六七八九十百]{1,3}\s*[季部期篇]/g, '')
    .replace(/[\s·・:：;；,，.。、!！?？\-—_|/\\"'“”‘’（）()《》【】\[\]…～]/g, '')
    .toLowerCase();
}
function wgSeason(w: CastWork): number {
  return wgSeasonTitle(w.title);
}
function wgSeasonTitle(title: string): number {
  const t = String(title || '');
  const d = t.match(/第\s*([0-9]{1,2})\s*[季部期篇]/);
  if (d) return Number(d[1]);
  const c = t.match(/第\s*([一二三四五六七八九十]{1,3})\s*[季部期篇]/);
  if (!c) return 0;
  const s = c[1];
  if (s === '十') return 10;
  if (s.length === 1) return WG_CN[s] || 0;
  if (s[0] === '十') return 10 + (WG_CN[s[1]] || 0);
  if (s[1] === '十') return (WG_CN[s[0]] || 0) * 10 + (WG_CN[s[2]] || 0);
  return 0;
}
function wgStrip(title: string): string {
  return String(title || '').replace(/\s*第\s*[0-9零〇一二两兩三四五六七八九十百]{1,3}\s*[季部](?=\s*[：:，,、]|\s*$)/g, '').replace(/\s*[：:]\s*$/, '').trim() || String(title || '系列');
}
type WorkEntry = { kind: 'single'; w: CastWork; idx: number } | { kind: 'series'; base: string; items: { w: CastWork; season: number; idx: number }[]; idx: number };
function groupCastWorks(works: CastWork[]): WorkEntry[] {
  const groups = new Map<string, { base: string; items: { w: CastWork; season: number; idx: number }[]; order: number }>();
  const entries: WorkEntry[] = [];
  works.forEach((w, idx) => {
    const base = wgBase(w.title);
    if (!base || base.length < 3) { entries.push({ kind: 'single', w, idx }); return; }
    const key = base.slice(0, 3); // 开头3字相同即同系列，合为一个合集（短剧名如逆苍生也能归族）
    if (!groups.has(key)) groups.set(key, { base, items: [], order: idx });
    groups.get(key)!.items.push({ w, season: wgSeason(w) || 0, idx });
  });
  groups.forEach(g => {
    if (g.items.length <= 1) { entries.push({ kind: 'single', w: g.items[0].w, idx: g.items[0].idx }); return; }
    g.items.sort((a, b) => (a.season || 0) - (b.season || 0) || a.idx - b.idx);
    entries.push({ kind: 'series', base: g.base, items: g.items, idx: g.order });
  });
  entries.sort((a, b) => a.idx - b.idx);
  return entries;
}

/** 演员详情弹窗：圆形头像 + 简介 + 参演作品（漫剧按 uid、真人剧按 encId 取作品） */
function ActorModal({ actor, contentType, onClose, onOpen }: {
  actor: CastActor;
  contentType: number;
  onClose: () => void;
  onOpen: (id: string, fallback: DetailFallback) => void;
}) {
  const [works, setWorks] = useState<CastWork[]>([]);
  const [loading, setLoading] = useState(true);
  /** 当前展开的合集（null = 作品网格；否则列出该系列各季，旧到新） */
  const [openSeries, setOpenSeries] = useState<Extract<WorkEntry, { kind: 'series' }> | null>(null);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setWorks([]);
    setOpenSeries(null);
    call<CastWork[]>('catalog.castWorks', { uid: actor.uid, encId: actor.encId })
      .then((res) => { if (alive && Array.isArray(res)) setWorks(res); })
      .catch(() => undefined)
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [actor.uid, actor.encId]);
  const label = actor.duty ? actor.duty : (actor.role ? `饰 ${actor.role}` : '');
  const openWork = (w: CastWork) => {
    if (!/^\d+$/.test(w.seriesId)) return;
    onOpen(w.seriesId, { title: w.title, cover: w.cover, description: w.copyright ? `出品方：${w.copyright}` : '' });
  };
  const workCard = (w: CastWork, i: number, title?: string) => (
    <button
      key={i}
      type="button"
      className="related-card"
      disabled={!/^\d+$/.test(w.seriesId)}
      onClick={() => openWork(w)}
    >
      <Cover src={w.cover} alt={w.title} />
      <MarqueeTitle text={title || w.title} />
      {(w.copyright || w.subTitle) && <span className="related-sub">{w.copyright || w.subTitle}</span>}
    </button>
  );
  const entries = groupCastWorks(works);
  return (
    <div className="pw-mask" onClick={onClose}>
      <div className="pw-panel actor-panel" onClick={(e) => e.stopPropagation()}>
        <div className="actor-head">
          <img className="actor-avatar" src={actor.avatar} alt="" onError={(e) => { (e.currentTarget as HTMLImageElement).style.visibility = 'hidden'; }} />
          <div>
            <h3>{actor.name}</h3>
            {label && <span className="actor-duty">{label}</span>}
          </div>
          <button type="button" className="ghost" onClick={onClose}>关闭</button>
        </div>
        <p className="actor-intro">{actor.intro || '暂无简介'}</p>
        <h4 className="actor-subhead">{actor.duty === '出品方' ? '出品作品' : '参演作品'}</h4>
        {openSeries ? (
          <>
            <div className="cast-series-head">
              <button type="button" className="cast-series-back" onClick={() => setOpenSeries(null)}>‹ 返回</button>
              <span>{wgStrip(openSeries.items[0].w.title)} · 共 {openSeries.items.length} 季</span>
            </div>
            <div className="pw-grid actor-works">
              {openSeries.items.map((it, n) => workCard(it.w, n, `第 ${it.season || n + 1} 季`))}
            </div>
          </>
        ) : (
          <div className="pw-grid actor-works">
            {entries.map((e, i) => e.kind === 'series' ? (
              <button key={i} type="button" className="related-card cast-series" onClick={() => setOpenSeries(e)}>
                <span className="cast-series-cover"><Cover src={e.items[0].w.cover} alt={e.items[0].w.title} /></span>
                <span className="cs-badge">合集 · {e.items.length} 季</span>
                <MarqueeTitle text={wgStrip(e.items[0].w.title)} />
              </button>
            ) : workCard(e.w, i))}
            {!loading && works.length === 0 && <p className="comments-tip">暂无作品</p>}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * 演员横行：不显示横向滚动条（Gy 2026-12-27 实机反馈拉动条碍眼）。
 * 演员超出屏幕范围时，鼠标移到行上、右边缘出现虚化「›」，点击平滑往右滚大半屏；
 * 已往右滚过时左边缘同样给虚化「‹」滚回（默认补齐）；滚到最右端右箭头消失，
 * 没超出时不出现箭头。箭头是独立按钮，点它只滚动、不进演员页。
 */
function CastStrip({ actors, onPick }: { actors: CastActor[]; onPick: (a: CastActor) => void }) {
  const stripRef = useRef<HTMLDivElement>(null);
  const [canLeft, setCanLeft] = useState(false);
  const [canRight, setCanRight] = useState(false);
  const measure = () => {
    const el = stripRef.current;
    if (!el) return;
    setCanLeft(el.scrollLeft > 4);
    setCanRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  };
  useEffect(() => {
    measure();
    const el = stripRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [actors.length]);
  const page = (dir: 1 | -1) => {
    const el = stripRef.current;
    if (!el) return;
    el.scrollBy({ left: dir * Math.max(240, el.clientWidth * 0.8), behavior: 'smooth' });
  };
  return (
    <div className="cast-strip-wrap">
      <div className="cast-strip" ref={stripRef} onScroll={measure}>
        {actors.map((a, i) => (
          <button key={i} type="button" className="cast-card" onClick={() => onPick(a)}>
            <img className="cast-avatar" src={a.avatar} alt="" loading="lazy"
              onError={(e) => { (e.currentTarget as HTMLImageElement).style.visibility = 'hidden'; }} />
            <span className="cast-name">{a.name}</span>
            <span className={'cast-role' + (a.duty ? ' duty' : '')}>
              {a.duty || a.role || ''}
            </span>
          </button>
        ))}
      </div>
      {canLeft && (
        <button type="button" className="cast-arrow left" aria-label="向左滚动演员" title="向左"
          onClick={() => page(-1)}>‹</button>
      )}
      {canRight && (
        <button type="button" className="cast-arrow right" aria-label="向右滚动演员" title="向右"
          onClick={() => page(1)}>›</button>
      )}
    </div>
  );
}

/**
 * 详情页：
 *  - 平时点集数就是「播这一集」，不做任何勾选；
 *  - 只有点了「下载」才进入选集模式，这时才有勾选框和全选；
 *  - 下载按钮只有一个，不会一进来就把全部集数默认选上。
 */
export default function DetailPage({ id, source, fallback, settings, onBack, onDownloaded, onPlay, onOpenRelated, notify }: Props) {
  const [detail, setDetail] = useState<SeriesDetail | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  /** 下载到哪儿：本机 / NAS / 某台设备 / 远程存储 */
  const [targets, setTargets] = useState<DownloadTarget[]>([]);
  const [target, setTarget] = useState('local');
  /* 374 两勾选：下载完合并 / 合并完删除分集（后者依赖前者）；
     预约下载模式：未上线点下载=预约下载全集不选集 */
  const [mergeAfter, setMergeAfter] = useState(false);
  const [deleteAfterMerge, setDeleteAfterMerge] = useState(false);
  const [reserveSelecting, setReserveSelecting] = useState(false);
  /** 相关作品：主详情出完后异步填，失败就隐藏，不阻塞播放/选集。
   *  出品方走 cast 里 duty==='出品方'（旧 producer 接口已废弃），点胶囊复用演员弹窗。 */
  const [related, setRelated] = useState<RelatedItem[]>([]);
  /** 演员表：主详情就绪后异步拉，失败隐藏；点头像弹出简介+作品 */
  const [castInfo, setCastInfo] = useState<CastInfo | null>(null);
  const [activeActor, setActiveActor] = useState<CastActor | null>(null);
  /** 收藏状态：进入详情时查一次，点击切换后立即回显，失败给提示（对齐手机端收藏同步） */
  const [bookmarked, setBookmarked] = useState(false);
  const [bookmarkBusy, setBookmarkBusy] = useState(false);
  /** 预约状态：待播剧（无选集）的播放位变「立即预约」，跟账号走 */
  const [reserved, setReserved] = useState(false);
  const [reserveBusy, setReserveBusy] = useState(false);
  /** 选集分组：每 40 集一组，刚好两行，避免几百集一次铺开把相关作品顶到看不见（对齐电视端） */
  const [epGroup, setEpGroup] = useState(0);
  const EP_PER_GROUP = 40;

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    setSelecting(false);
    setSelected(new Set());
    call<SeriesDetail>('catalog.detail', { id, source })
      .then((data) => {
        if (!alive) return;
        setDetail(data);
      })
      .catch((issue) => alive && setError(errorText(issue)))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [id, source, attempt]);

  // 相关作品 + 演员表（含出品方）：主详情加载完后各自异步拉，私密源不渲染（对齐移动端）
  useEffect(() => {
    if (source !== 'hongguo' || !detail?.id) return;
    let alive = true;
    call<RelatedItem[]>('catalog.related', { id: detail.id })
      .then((items) => { if (alive && Array.isArray(items)) setRelated(items); })
      .catch(() => undefined);
    call<CastInfo>('catalog.cast', { id: detail.id })
      .then((r) => { if (alive && r && Array.isArray(r.actors) && r.actors.length) setCastInfo(r); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [detail?.id, source]);

  // 收藏状态：主详情就绪后查一次（未登录/关后端时保持未收藏，不报错）
  useEffect(() => {
    if (!id) return;
    let alive = true;
    call<{ bookmarked: boolean }>('library.bookmarkState', { id, source })
      .then((res) => { if (alive) setBookmarked(Boolean(res?.bookmarked)); })
      .catch(() => { if (alive) setBookmarked(false); });
    return () => { alive = false; };
  }, [id]);

  const toggleBookmark = async () => {
    if (bookmarkBusy) return;
    setBookmarkBusy(true);
    try {
      const res = await call<{ bookmarked: boolean }>('library.bookmarkToggle', {
        id, title, cover, description: detail?.description || fallback?.description || '', source,
        upcoming: !episodes.length,
        schedulePublishTime: Number(detail?.schedulePublishTime) || Number(fallback?.schedulePublishTime) || 0,
        episodeLabel: detail?.episodeLabel || fallback?.episodeLabel || '',
      });
      setBookmarked(Boolean(res?.bookmarked));
      notify(res?.bookmarked ? '已加入收藏（多端同步）' : '已取消收藏');
    } catch (issue) {
      notify(`收藏失败：${errorText(issue)}`, 'error');
    } finally {
      setBookmarkBusy(false);
    }
  };

  // 预约状态：进入详情查一次（未登录/关后端保持未预约，不报错）
  useEffect(() => {
    if (!id) return;
    let alive = true;
    call<{ items: { id: string; source?: string }[] }>('reservation.list')
      .then((res) => {
        if (!alive) return;
        const hit = (res?.items || []).some((it) => String(it.id) === String(id) && (it.source || 'hongguo') === source);
        setReserved(hit);
      })
      .catch(() => { if (alive) setReserved(false); });
    return () => { alive = false; };
  }, [id, source]);

  const toggleReservation = async () => {
    if (reserveBusy) return;
    const next = !reserved;
    setReserveBusy(true);
    try {
      const res = next
        ? await call<{ ok: boolean }>('reservation.add', {
            id, source, title, cover,
            // 季号：详情/卡片字段优先，取不到抠标题「第N季」，再取不到传 0/空
            seasonIndex: Number(detail?.seasonIndex) || Number(fallback?.seasonIndex) || wgSeasonTitle(title),
            albumId: detail?.albumId || fallback?.albumId || '',
            episodeLabel: detail?.episodeLabel || fallback?.episodeLabel || '',
            schedulePublishTime: Number(detail?.schedulePublishTime) || Number(fallback?.schedulePublishTime) || 0,
            subInfo: detail?.subInfo || fallback?.subInfo || '',
            subscribeNum: Number(detail?.subscribeNum) || Number(fallback?.subscribeNum) || 0,
          })
        : await call<{ ok: boolean }>('reservation.remove', { id, source });
      if (res && res.ok === false) throw new Error('请先登录');
      setReserved(next);
      const sched = Number(detail?.schedulePublishTime) || Number(fallback?.schedulePublishTime) || 0;
      notify(next
        ? (sched > Date.now()
          ? `已预约，预计 ${new Date(sched).getMonth() + 1}月${new Date(sched).getDate()}日上线`
          : '已预约，上线后自动提醒你')
        : '已取消预约');
    } catch (issue) {
      notify(`预约失败：${errorText(issue)}`, 'error');
    } finally {
      setReserveBusy(false);
    }
  };

  // 封面兜底链：记住的好封面（列表卡片） > 详情接口封面 > 点进来时带的那张。
  // 本地 v5 详情接口常返回「非空但加载不出来」的坏 URL，不能让它盖掉列表里的好封面。
  const title = detail?.title || fallback?.title || '加载中…';
  const cover = pickCover(
    fallback?.cover || detail?.cover || '',
    title,
    id,
  );
  const studio = castInfo?.actors.find((a) => a.duty === '出品方' && a.name) || null;
  const episodes = detail?.episodes || [];
  const allSelected = episodes.length > 0 && selected.size === episodes.length;

  const summary = useMemo(() => {
    if (!episodes.length) return '';
    if (!selecting) return `全 ${episodes.length} 集 · 点集数直接播放`;
    if (allSelected) return `全选 ${episodes.length} 集`;
    return `已选 ${selected.size} 集`;
  }, [allSelected, episodes.length, selecting, selected.size]);

  function toggle(number: number) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(number)) next.delete(number);
      else next.add(number);
      return next;
    });
  }

  function beginSelect() {
    /* 374 未上线：预约下载全集不选集，直接选目标 */
    setReserveSelecting(!episodes.length && source === 'hongguo');
    setSelecting(true);
    setSelected(new Set());
    // 每次进选集都刷一次：设备上下线、远端存储增删都能立刻反映
    call<DownloadTarget[]>('downloads.targets')
      .then((list) => {
        setTargets(Array.isArray(list) ? list : []);
        setTarget((current) => (list.some((item) => item.key === current && item.available) ? current : 'local'));
      })
      .catch(() => setTargets([]));
  }

  function cancelSelect() {
    setSelecting(false);
    setReserveSelecting(false);
    setSelected(new Set());
  }

  const targetKind = targets.find((t) => t.key === target)?.kind
    || (target === 'local' ? 'local' : target.split(':')[0]);
  const mergeFlags = targetKind === 'storage'
    ? { mergeAfterDownload: false, deleteEpisodesAfterMerge: false }
    : { mergeAfterDownload: mergeAfter, deleteEpisodesAfterMerge: mergeAfter && deleteAfterMerge };

  async function reserveDownload() {
    if (busy) return;
    setBusy(true);
    try {
      const result = await call<{ ok: boolean; message?: string }>('reservation.download', {
        id, source, title, cover, target,
        seasonIndex: Number(detail?.seasonIndex) || Number(fallback?.seasonIndex) || wgSeasonTitle(title),
        albumId: detail?.albumId || fallback?.albumId || '',
        episodeLabel: detail?.episodeLabel || fallback?.episodeLabel || '',
        schedulePublishTime: Number(detail?.schedulePublishTime) || Number(fallback?.schedulePublishTime) || 0,
        subInfo: detail?.subInfo || fallback?.subInfo || '',
        subscribeNum: Number(detail?.subscribeNum) || Number(fallback?.subscribeNum) || 0,
        ...mergeFlags,
      });
      notify(result?.message || '已预约下载全集，上线后自动下载');
      setReserved(true);
      cancelSelect();
    } catch (issue) {
      notify(errorText(issue), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function download(numbers: number[]) {
    if (!numbers.length || busy) return;
    setBusy(true);
    try {
      const result = await call<DownloadDispatchResult>('downloads.create', {
        id,
        title,
        cover,
        source,
        episodes: numbers,
        target,
        ...mergeFlags,
      });
      notify(result?.message || `已提交：${title}（${numbers.length} 集）`);
      onDownloaded();
      cancelSelect();
    } catch (issue) {
      notify(errorText(issue), 'error');
    } finally {
      setBusy(false);
    }
  }

  // 不再有独立的 loading DOM：从点进来的第一帧起就渲染完整详情布局。
  // 背景、遮罩、返回按钮、海报卡片位置始终一致，只有详情数据回来后把文字/集数原地填上，
  // 所以不会出现「先出一块再突然变整块」的三段闪烁。loading 时集数为空，按钮自然禁用。
  if (error) {
    return (
      <div className="page">
        <button type="button" className="ghost back" onClick={onBack}>
          ← 返回
        </button>
        <div className="empty-block">
          <h3>打不开这部剧</h3>
          <p>{error}</p>
          <button type="button" className="primary" onClick={() => setAttempt((value) => value + 1)}>
            重试
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="page detail-page">
      {/* 背景：同一张封面模糊放大填满，盖住留白又不喧宾夺主 */}
      {cover && (
        <div className="detail-backdrop" aria-hidden="true" style={{ backgroundImage: `url("${cover.replace(/"/g, '%22')}")` }} />
      )}
      <button type="button" className="ghost back" onClick={onBack}>
        ← 返回
      </button>

      <section className="detail-head">
        <div className="detail-cover">
          <Cover src={cover} alt={title} />
        </div>
        <div className="detail-meta">
          <h1>{title}</h1>
          <p className="detail-sub">
            {[detail?.score ? `评分 ${detail.score}` : '', detail?.episodeLabel || fallback?.episodeLabel || '']
              .filter(Boolean)
              .join(' · ')}
            {studio && (
              <button type="button" className="detail-producer-chip" onClick={() => setActiveActor(studio)}>
                出品方 · {studio.name} ›
              </button>
            )}
          </p>
          {detail?.tags && detail.tags.length > 0 && (
            <div className="chips">
              {detail.tags.slice(0, 6).map((tag) => (
                <span key={tag} className="chip static">
                  {tag}
                </span>
              ))}
            </div>
          )}
          <p className="detail-desc">{detail?.description || fallback?.description || '暂无简介'}</p>
          <div className="detail-actions">
            <button
              type="button"
              className="primary big"
              disabled={loading || reserveBusy}
              onClick={() => {
                if (!episodes.length) { void toggleReservation(); return; }
                onPlay(episodes[0], cover, detail?.description || fallback?.description || '');
              }}
              title={!episodes.length ? (reserved ? '点击取消预约' : '待播剧：立即预约，上线后自动提醒') : undefined}
            >
              {loading ? '加载中…'
                : episodes.length ? '立即播放'
                : (<span className="reserve-two-line"><span>{reserved ? '★ 已预约 · 点此取消' : '⏰ 立即预约'}</span><span className="reserve-sub">{detail?.subInfo || fallback?.subInfo || ((Number(detail?.schedulePublishTime) || Number(fallback?.schedulePublishTime)) > 0 ? `预计${new Date(Number(detail?.schedulePublishTime) || Number(fallback?.schedulePublishTime)).getMonth() + 1}月${new Date(Number(detail?.schedulePublishTime) || Number(fallback?.schedulePublishTime)).getDate()}日上线` : '预计上线时间待公布')}</span></span>)}
            </button>
            <button
              type="button"
              className="ghost big"
              disabled={loading || (!episodes.length && source !== 'hongguo')}
              onClick={() => (selecting ? cancelSelect() : beginSelect())}
            >
              {selecting ? '取消下载' : '下载'}
            </button>
            <button
              type="button"
              className={`ghost big detail-bookmark${bookmarked ? ' on' : ''}`}
              disabled={bookmarkBusy}
              onClick={() => void toggleBookmark()}
              title={bookmarked ? '取消收藏' : '收藏（多端同步）'}
            >
              {bookmarked ? '★ 已收藏' : '☆ 收藏'}
            </button>
          </div>
        </div>
      </section>

      {/* 演员表：简介与选集之间，单行横向可滑动；点头像看简介+参演作品 */}
      {castInfo && castInfo.actors.some((a) => a.duty !== '出品方') && (
        <section className="detail-section cast-section">
          <header className="section-head"><h2>演员</h2></header>
          <CastStrip
            actors={castInfo.actors.filter((a) => a.duty !== '出品方')}
            onPick={setActiveActor}
          />
        </section>
      )}

      <section className="episodes">
        <header className="section-head">
          <h2>选集</h2>
          <div className="ep-tools">
            {episodes.length > EP_PER_GROUP && (
              <select
                className="ep-group-select"
                value={epGroup}
                onChange={(e) => setEpGroup(Number(e.target.value))}
                aria-label="选集分组"
              >
                {Array.from({ length: Math.ceil(episodes.length / EP_PER_GROUP) }, (_, i) => i).map((i) => (
                  <option key={i} value={i}>
                    第 {i * EP_PER_GROUP + 1}-{Math.min((i + 1) * EP_PER_GROUP, episodes.length)} 集
                  </option>
                ))}
              </select>
            )}
            {selecting && (
              <label className="ep-all">
                <input
                  type="checkbox"
                  checked={allSelected}
                  onChange={() => setSelected(allSelected ? new Set() : new Set(episodes))}
                />
                <span>全选</span>
              </label>
            )}
            <span className="ep-summary">{summary}</span>
          </div>
        </header>

        {selecting && (
          <div className="download-bar">
            <label className="dl-target">
              <span>下载到</span>
              <select value={target} onChange={(event) => setTarget(event.target.value)}>
                {(targets.length ? targets : [{ key: 'local', kind: 'local', name: '本机', hint: '', available: true } as DownloadTarget]).map((item) => (
                  <option key={item.key} value={item.key} disabled={!item.available}>
                    {item.name}
                    {item.hint ? `（${item.hint}）` : ''}
                    {item.available ? '' : ' · 不可用'}
                  </option>
                ))}
              </select>
            </label>
            <div className="dl-merge-choice">
              {reserveSelecting && (
                <span className="dl-merge-note">预约下载全集 · 上线后自动下载（后端每小时监控，需保持后端在线）</span>
              )}
              {targetKind === 'storage' ? (
                <span className="dl-merge-note">远程服务器不支持合并勾选（内部合并后上传）</span>
              ) : (
                <>
                  <label className="dl-merge-row">
                    <input type="checkbox" checked={mergeAfter}
                      onChange={(e) => { setMergeAfter(e.target.checked); if (!e.target.checked) setDeleteAfterMerge(false); }} />
                    <span>下载完合并</span>
                  </label>
                  <label className={`dl-merge-row${mergeAfter ? '' : ' disabled'}`}>
                    <input type="checkbox" checked={deleteAfterMerge} disabled={!mergeAfter}
                      onChange={(e) => setDeleteAfterMerge(mergeAfter && e.target.checked)} />
                    <span>合并完删除分集</span>
                  </label>
                </>
              )}
            </div>
            <div className="download-bar-actions">
              <button type="button" className="ghost" onClick={cancelSelect} disabled={busy}>
                取消
              </button>
              {reserveSelecting ? (
                <button type="button" className="primary" disabled={busy}
                  onClick={() => void reserveDownload()}>
                  {busy ? '正在预约…' : '预约下载全集'}
                </button>
              ) : (
                <button
                  type="button"
                  className="primary"
                  disabled={busy || !selected.size}
                  onClick={() => download([...selected].sort((a, b) => a - b))}
                >
                  {busy ? '正在加入…' : `开始下载（${selected.size} 集）`}
                </button>
              )}
            </div>
          </div>
        )}

        <div className="ep-grid">
          {episodes.slice(epGroup * EP_PER_GROUP, epGroup * EP_PER_GROUP + EP_PER_GROUP).map((number) => (
            <button
              key={number}
              type="button"
              className={`ep${selecting ? ' selectable' : ''}${selected.has(number) ? ' active' : ''}`}
              title={selecting ? (selected.has(number) ? '取消选中这一集' : '选中这一集') : `播放第 ${number} 集`}
              onClick={() => (selecting ? toggle(number) : onPlay(number, cover, detail?.description || fallback?.description || ''))}
            >
              {selecting && <span className="ep-box">{selected.has(number) ? '✓' : ''}</span>}
              <span className="ep-num">{number}</span>
              {!selecting && <span className="ep-icon">▶</span>}
            </button>
          ))}
        </div>
      </section>

      {/* 相关作品：对齐移动端，主详情之后异步填充 */}
      {related.length > 0 && (
        <section className="detail-section">
          <header className="section-head"><h2>相关作品</h2></header>
          <div className="detail-related-grid">
            {related.map((item) => (
              <button
                key={item.id}
                type="button"
                className="related-card"
                onClick={() => onOpenRelated(item.id, { title: item.title, cover: item.cover, episodeLabel: item.episodeLabel })}
              >
                <Cover src={item.cover} alt={item.title} />
                <MarqueeTitle text={item.title} />
                <span className="related-sub">
                  {[item.score ? `评分 ${item.score}` : '', item.episodeLabel].filter(Boolean).join(' · ')}
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      {activeActor && (
        <ActorModal
          actor={activeActor}
          contentType={castInfo?.contentType || 0}
          onClose={() => setActiveActor(null)}
          onOpen={(rid, fb) => { setActiveActor(null); onOpenRelated(rid, fb); }}
        />
      )}
    </div>
  );
}
