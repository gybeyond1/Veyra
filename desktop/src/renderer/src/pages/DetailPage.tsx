import { useEffect, useMemo, useState } from 'react';
import type { AppSettings, DownloadDispatchResult, DownloadTarget, SeriesDetail, RelatedItem, ProducerInfo } from '@shared/types';
import { call, errorText } from '../api';
import Cover from '../components/Cover';
import { pickCover, rememberCover } from '../titleCover';

export interface DetailFallback {
  title: string;
  cover: string;
  description?: string;
  episodeLabel?: string;
}

interface Props {
  id: string;
  source: 'hongguo' | 'huangguo';
  fallback: DetailFallback | null;
  settings: AppSettings | null;
  onBack: () => void;
  onDownloaded: () => void;
  onPlay: (episode: number, cover?: string) => void;
  /** 点相关作品/制作方作品，进另一部剧的详情（走同一套返回栈） */
  onOpenRelated: (id: string, fallback: DetailFallback) => void;
  notify: (text: string, tone?: 'info' | 'error') => void;
}

/** 制作方作品弹窗：拉取同制作方的其他作品（本地签名核对 mediaId） */
function ProducerWorksModal({ producer, onClose, onOpen }: {
  producer: ProducerInfo;
  onClose: () => void;
  onOpen: (id: string, fallback: DetailFallback) => void;
}) {
  const [items, setItems] = useState<RelatedItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    call<{ items: RelatedItem[] }>('catalog.producerWorks', { name: producer.name, mediaId: producer.mediaId, page })
      .then((res) => { if (alive && Array.isArray(res?.items)) setItems((cur) => (page === 1 ? res.items : [...cur, ...res.items])); })
      .catch(() => undefined)
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [producer.name, producer.mediaId, page]);
  return (
    <div className="pw-mask" onClick={onClose}>
      <div className="pw-panel" onClick={(e) => e.stopPropagation()}>
        <div className="pw-head">
          <h3>{producer.name} 的作品</h3>
          <button type="button" className="ghost" onClick={onClose}>关闭</button>
        </div>
        <div className="pw-grid">
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              className="related-card"
              onClick={() => onOpen(item.id, { title: item.title, cover: item.cover, description: item.author ? `制作方：${item.author}` : '' })}
            >
              <Cover src={item.cover} alt={item.title} />
              <span className="related-title">{item.title}</span>
              {item.episodeLabel && <span className="related-sub">{item.episodeLabel}</span>}
            </button>
          ))}
          {!loading && items.length === 0 && <p className="comments-tip">暂时没有找到这位制作方的其他作品</p>}
        </div>
        <button type="button" className="ghost pw-more" disabled={loading} onClick={() => setPage((p) => p + 1)}>
          {loading ? '加载中…' : '加载更多'}
        </button>
      </div>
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
  /** 制作方 + 相关作品：主详情出完后异步填，失败就隐藏，不阻塞播放/选集 */
  const [producer, setProducer] = useState<ProducerInfo | null>(null);
  const [related, setRelated] = useState<RelatedItem[]>([]);
  const [producerOpen, setProducerOpen] = useState(false);
  /** 收藏状态：进入详情时查一次，点击切换后立即回显，失败给提示（对齐手机端收藏同步） */
  const [bookmarked, setBookmarked] = useState(false);
  const [bookmarkBusy, setBookmarkBusy] = useState(false);
  /** 选集分组：电脑端每 30 集一组，避免几百集一次铺开把相关作品顶到看不见（对齐电视端） */
  const [epGroup, setEpGroup] = useState(0);
  const EP_PER_GROUP = 30;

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

  // 制作方 + 相关作品：主详情加载完后各自异步拉，私密源不渲染（对齐移动端）
  useEffect(() => {
    if (source !== 'hongguo' || !detail?.id) return;
    let alive = true;
    call<ProducerInfo | null>('catalog.producer', { id: detail.id })
      .then((p) => { if (alive && p?.name) setProducer(p); })
      .catch(() => undefined);
    call<RelatedItem[]>('catalog.related', { id: detail.id })
      .then((items) => { if (alive && Array.isArray(items)) setRelated(items); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [detail?.id, source]);

  // 收藏状态：主详情就绪后查一次（未登录/关后端时保持未收藏，不报错）
  useEffect(() => {
    if (!id) return;
    let alive = true;
    call<{ bookmarked: boolean }>('library.bookmarkState', { id })
      .then((res) => { if (alive) setBookmarked(Boolean(res?.bookmarked)); })
      .catch(() => { if (alive) setBookmarked(false); });
    return () => { alive = false; };
  }, [id]);

  const toggleBookmark = async () => {
    if (bookmarkBusy) return;
    setBookmarkBusy(true);
    try {
      const res = await call<{ bookmarked: boolean }>('library.bookmarkToggle', {
        id, title, cover, description: detail?.description || fallback?.description || '',
      });
      setBookmarked(Boolean(res?.bookmarked));
      notify(res?.bookmarked ? '已加入收藏（多端同步）' : '已取消收藏');
    } catch (issue) {
      notify(`收藏失败：${errorText(issue)}`, 'error');
    } finally {
      setBookmarkBusy(false);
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
    setSelected(new Set());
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

  if (loading) {
    // 点进详情不再显示丑陋的灰色骨架：直接用列表带过来的封面模糊铺满，
    // 和详情页正式加载完的背景一致，看起来就是「瞬间进入」而不是重新加载。
    const loadingCover = pickCover(fallback?.cover || '', title, id);
    return (
      <div className="page detail-page detail-loading">
        {loadingCover && (
          <div className="detail-backdrop" aria-hidden="true" style={{ backgroundImage: `url("${loadingCover.replace(/"/g, '%22')}")` }} />
        )}
        <div className="detail-loading-inner">
          {loadingCover && <div className="detail-loading-cover" style={{ backgroundImage: `url("${loadingCover.replace(/"/g, '%22')}")` }} />}
          <div className="detail-loading-text">
            <h1>{fallback?.title || '正在打开…'}</h1>
            <p>正在整理剧集…</p>
          </div>
        </div>
      </div>
    );
  }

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
            {producer && (
              <button type="button" className="detail-producer-chip" onClick={() => setProducerOpen(true)}>
                制作方 · {producer.name} ›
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
              disabled={!episodes.length}
              onClick={() => onPlay(episodes[0], cover)}
            >
              立即播放
            </button>
            <button
              type="button"
              className="ghost big"
              disabled={!episodes.length}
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
          <p className="detail-path">
            保存到：{targets.find((item) => item.key === target)?.hint || settings?.downloadDir || '默认下载目录'}
          </p>
        </div>
      </section>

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
            <div className="download-bar-actions">
              <button type="button" className="ghost" onClick={cancelSelect} disabled={busy}>
                取消
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy || !selected.size}
                onClick={() => download([...selected].sort((a, b) => a - b))}
              >
                {busy ? '正在加入…' : `开始下载（${selected.size} 集）`}
              </button>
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
              onClick={() => (selecting ? toggle(number) : onPlay(number, cover))}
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
                <span className="related-title">{item.title}</span>
                <span className="related-sub">
                  {[item.score ? `评分 ${item.score}` : '', item.episodeLabel].filter(Boolean).join(' · ')}
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      {producerOpen && producer && (
        <ProducerWorksModal
          producer={producer}
          onClose={() => setProducerOpen(false)}
          onOpen={(rid, fb) => { setProducerOpen(false); onOpenRelated(rid, fb); }}
        />
      )}
    </div>
  );
}
