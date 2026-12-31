import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { call } from '../api';

interface SuggestItem {
  id: string;
  title: string;
  cover?: string;
  badge?: string;
  episodeCount?: number;
  seasonIndex?: number;
  albumId?: string;
  episodeLabel?: string;
  schedulePublishTime?: number;
  subInfo?: string;
  subscribeNum?: number;
}

export interface SiteRow {
  id: string;
  name: string;
  description?: string;
}

interface Props {
  /** 已提交的搜索词（由 App 持有，用于判断当前是否在搜索结果里） */
  keyword: string;
  onSubmit: (value: string) => void;
  onClear: () => void;
  /** 点了联想候选：直接进详情，不再把候选词当搜索词重搜一遍 */
  onPickId: (id: string, title: string, cover: string, extra?: { seasonIndex?: number; albumId?: string; episodeLabel?: string; schedulePublishTime?: number; subInfo?: string; subscribeNum?: number }) => void;
  /** 当前内容源：hongguo 公开 / huangguo 私密 */
  source: 'hongguo' | 'huangguo';
  /** 私密模式下正在用哪个源 */
  privateSite: string;
  /** 五个私密源（主进程给的清单） */
  sites: SiteRow[];
  /** 选了一个源：'hongguo' 或私密源 id。要不要验证动态码由 App 判断 */
  onPickSource: (id: string) => void;
  activeDownloads: number;
  /** 预约已上线未确认数（确认制角标，ack 后才清） */
  reserveBadge?: number;
  onOpenLibrary: () => void;
}

/**
 * 顶部一条：左边品牌 + 搜索框，中间一颗「源标签」，右边「我的」。
 *
 * 源标签就是切换内容源的地方 —— 公开的红果和五个私密源都在同一个下拉里，
 * 不用再进设置点两次（以前换私密源要开设置面板、选完还整页重载）。
 */
export default function TopBar({
  keyword,
  onSubmit,
  onClear,
  onPickId,
  source,
  privateSite,
  sites,
  onPickSource,
  activeDownloads,
  reserveBadge = 0,
  onOpenLibrary,
}: Props) {
  const [text, setText] = useState(keyword);
  const [open, setOpen] = useState(false);
  const [suggests, setSuggests] = useState<SuggestItem[]>([]);
  const [suggestOn, setSuggestOn] = useState(false);
  const [suggestIdx, setSuggestIdx] = useState(-1);
  const input = useRef<HTMLInputElement | null>(null);
  const menu = useRef<HTMLDivElement | null>(null);
  const pop = useRef<HTMLDivElement | null>(null);
  const suggestBox = useRef<HTMLDivElement | null>(null);
  const suggestTimer = useRef<number | null>(null);
  const suggestSeq = useRef(0);
  const cacheRef = useRef<Map<string, SuggestItem[]>>(new Map());

  // 外面清了搜索（切源、点清除），输入框跟着空
  useEffect(() => {
    setText(keyword);
  }, [keyword]);

  // 直接敲键盘就能搜，不用先点一下输入框
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      const typing = target && /^(INPUT|TEXTAREA)$/.test(target.tagName);
      if (typing) return;
      if (event.key === '/' || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f')) {
        event.preventDefault();
        input.current?.focus();
        input.current?.select();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // 点别处 / 按 Esc 收起下拉
  useEffect(() => {
    if (!open) return;
    function onDown(event: MouseEvent) {
      if (menu.current && !menu.current.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  // 展开后焦点进第一项：鼠标点开和键盘都能接着用方向键
  useEffect(() => {
    if (!open) return;
    const first = pop.current?.querySelector<HTMLButtonElement>('.source-item.is-current')
      || pop.current?.querySelector<HTMLButtonElement>('.source-item');
    first?.focus();
  }, [open]);

  // 点别处收起联想面板
  useEffect(() => {
    if (!suggestOn) return;
    function onDown(event: MouseEvent) {
      const t = event.target as Node;
      if (suggestBox.current && suggestBox.current.contains(t)) return;
      if (input.current && input.current.contains(t)) return;
      setSuggestOn(false);
    }
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [suggestOn]);

  /** 输入联想：300ms debounce + 请求序号防竞态 + 前缀缓存。
   *  私密源没有联想接口，直接不弹面板，回车仍走完整搜索。 */
  function runSuggest(value: string) {
    if (source === 'huangguo' || !value) { setSuggestOn(false); return; }
    const cached = cacheRef.current.get(value);
    if (cached) {
      setSuggests(cached); setSuggestIdx(-1); setSuggestOn(cached.length > 0);
      return;
    }
    const seq = ++suggestSeq.current;
    call<{ items: SuggestItem[] }>('catalog.suggest', { q: value, source })
      .then((data) => {
        if (seq !== suggestSeq.current || input.current?.value.trim() !== value) return;
        const items = Array.isArray(data?.items) ? data.items : [];
        cacheRef.current.set(value, items);
        setSuggests(items); setSuggestIdx(-1); setSuggestOn(items.length > 0);
      })
      .catch(() => { if (seq === suggestSeq.current) setSuggestOn(false); });
  }

  function onInputChange(value: string) {
    setText(value);
    setSuggestIdx(-1);
    const v = value.trim();
    if (suggestTimer.current) window.clearTimeout(suggestTimer.current);
    if (!v) { setSuggestOn(false); setSuggests([]); return; }
    suggestTimer.current = window.setTimeout(() => runSuggest(v), 300);
  }

  function chooseSuggest(item: SuggestItem) {
    suggestSeq.current++; // 作废在途请求
    setSuggestOn(false); setSuggests([]); setSuggestIdx(-1);
    setText('');
    onClear();
    onPickId(item.id, item.title, item.cover || '', {
      seasonIndex: item.seasonIndex, albumId: item.albumId,
      episodeLabel: item.episodeLabel || item.badge,
      schedulePublishTime: item.schedulePublishTime,
      subInfo: item.subInfo, subscribeNum: item.subscribeNum,
    });
  }

  function submit() {
    if (suggestOn && suggestIdx >= 0 && suggests[suggestIdx]) {
      chooseSuggest(suggests[suggestIdx]);
      return;
    }
    const value = text.trim();
    if (!value) return;
    setSuggestOn(false);
    onSubmit(value);
  }

  function pick(id: string) {
    setOpen(false);
    onPickSource(id);
  }

  /** 下拉里的方向键：上下移动焦点，回车选中，左右键不参与 */
  function onPopKey(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      setOpen(false);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const items = Array.from(pop.current?.querySelectorAll<HTMLButtonElement>('.source-item') || []);
    if (!items.length) return;
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'ArrowDown'
      ? (at < 0 || at === items.length - 1 ? 0 : at + 1)
      : (at <= 0 ? items.length - 1 : at - 1);
    items[next].focus();
  }

  const currentName = sites.find((row) => row.id === privateSite)?.name || '私密';
  const isPrivate = source === 'huangguo';

  return (
    <header className="topbar">
      <div className="topbar-brand">
        <img className="topbar-logo" src="./logo.png" alt="" />
        <span>Veyra</span>
      </div>

      <div className="search-wrap">
      <label className="search-field">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
          <circle cx="11" cy="11" r="6.5" />
          <path d="m16 16 4 4" strokeLinecap="round" />
        </svg>
        <input
          ref={input}
          value={text}
          onChange={(event) => onInputChange(event.target.value)}
          onFocus={() => { if (text.trim()) runSuggest(text.trim()); }}
          placeholder="搜索剧名，回车"
          spellCheck={false}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' && suggestOn && suggests.length) {
              event.preventDefault();
              setSuggestIdx((i) => (i + 1) % suggests.length);
              return;
            }
            if (event.key === 'ArrowUp' && suggestOn && suggests.length) {
              event.preventDefault();
              setSuggestIdx((i) => (i <= 0 ? suggests.length - 1 : i - 1));
              return;
            }
            if (event.key === 'Enter') submit();
            if (event.key === 'Escape') {
              suggestSeq.current++;
              setSuggestOn(false); setSuggests([]); setSuggestIdx(-1);
              setText('');
              onClear();
              (event.target as HTMLInputElement).blur();
            }
          }}
        />
        {text && (
          <button
            type="button"
            className="search-clear"
            title="清除"
            onClick={() => {
              setText('');
              setSuggestOn(false); setSuggests([]); setSuggestIdx(-1);
              onClear();
              input.current?.focus();
            }}
          >
            ×
          </button>
        )}
      </label>

      {suggestOn && suggests.length > 0 && (
        <div className="suggest-pop" ref={suggestBox} role="listbox">
          {suggests.map((item, i) => (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={i === suggestIdx}
              className={`suggest-item${i === suggestIdx ? ' is-active' : ''}`}
              onMouseEnter={() => setSuggestIdx(i)}
              onClick={() => chooseSuggest(item)}
            >
              {item.cover && <span className="suggest-thumb"><img src={item.cover} alt="" loading="lazy" /></span>}
              <span className="suggest-meta">
                <strong>{item.title}</strong>
                {(item.badge || item.episodeCount) && (
                  <em>{item.badge || `全 ${item.episodeCount} 集`}</em>
                )}
              </span>
            </button>
          ))}
        </div>
      )}
      </div>

      <div className="source-menu" ref={menu}>
        <button
          type="button"
          className={`mode-pill${isPrivate ? ' is-private' : ''}`}
          title="切换内容源"
          aria-haspopup="listbox"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              setOpen(true);
            }
          }}
        >
          <i className="mode-dot" aria-hidden="true" />
          <span className="mode-text">{isPrivate ? `私密 · ${currentName}` : '公开 · 红果'}</span>
          <i className="mode-caret" aria-hidden="true" />
        </button>

        {open && (
          <div className="source-pop" role="listbox" ref={pop} onKeyDown={onPopKey}>
            <p className="source-group">公开</p>
            <button
              type="button"
              role="option"
              aria-selected={!isPrivate}
              className={`source-item${!isPrivate ? ' is-current' : ''}`}
              onClick={() => pick('hongguo')}
            >
              <span>
                <strong>红果</strong>
                <small>公开内容，不用动态码</small>
              </span>
              {!isPrivate && <i className="source-check" aria-hidden="true">✓</i>}
            </button>

            <p className="source-group">私密源</p>
            {sites.map((row) => {
              const active = isPrivate && row.id === privateSite;
              return (
                <button
                  key={row.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={`source-item${active ? ' is-current' : ''}`}
                  onClick={() => pick(row.id)}
                >
                  <span>
                    <strong>{row.name}</strong>
                    {row.description && <small>{row.description}</small>}
                  </span>
                  {active && <i className="source-check" aria-hidden="true">✓</i>}
                </button>
              );
            })}

            <p className="source-foot">本次启动内验证一次动态码，之后切别的私密源不再询问</p>
          </div>
        )}
      </div>

      {/* 「我的」跟切换源挨在一起，不再推到最右角——那里是无边框窗口的自绘最小化/最大化/关闭，会重叠 */}
      <div className="topbar-right">
        <button type="button" className="icon-btn" title="我的" onClick={onOpenLibrary}>
          {/* 复用 TV 端「最近/我的」图标：带回转箭头的时钟，和电视端保持一致 */}
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 12a9 9 0 1 0 9-9 9.7 9.7 0 0 0-6.7 2.7L3 8" />
            <path d="M3 3v5h5" />
            <path d="M12 7.2v5.2l3.8 1.9" />
          </svg>
          {activeDownloads > 0 && <span className="icon-badge">{activeDownloads}</span>}
          {reserveBadge > 0 && (
            <span className="icon-badge reserve-badge" title="预约的剧已上线">{reserveBadge}</span>
          )}
        </button>
      </div>
    </header>
  );
}
