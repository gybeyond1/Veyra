import { useEffect, useRef, useState } from 'react';
import type { CategoryPayload, SeriesCard } from '@shared/types';
import { fixedCategories, type CategoryOption } from '@shared/siteCategories';
import { call, errorText } from '../api';
import SeriesTile from '../components/SeriesTile';

interface Props {
  source: 'hongguo' | 'huangguo';
  /** 当前私密源 id（公开模式下就是 hongguo）：分类表按它取 */
  site: string;
  /** 顶栏提交的搜索词；非空时整页切成搜索结果，空则回到全部剧集 */
  keyword: string;
  onClearSearch: () => void;
  onOpen: (id: string, fallback: { title: string; cover: string }) => void;
}

type Shape = 'all' | 'short' | 'comic';

/**
 * 首页 = 全部剧集。
 *
 * 没有侧栏、没有轮播、没有「推荐给你」，进来看见的就是一面墙的封面。
 * 搜索不再是独立一页：顶栏输入回车，这面墙原地换成搜索结果，清掉就回来。
 *
 * 分类只有一个下拉：按钮上写当前选中的那一项，点开才摊出全部选项。
 * 清单写死在 shared/siteCategories 里，切源立刻就有、不等接口 ——
 * 以前那排「全部 / 独家精选 / 中文字幕 / 收起分类」平铺同级，看着像四个同级筛选，
 * 可「全部」是取消筛选、「收起分类」是收菜单，全堆在一行里谁也读不懂。
 */
export default function HomePage({ source, site, keyword, onClearSearch, onOpen }: Props) {
  const [shape, setShape] = useState<Shape>('all');
  const [slug, setSlug] = useState('');
  const [page, setPage] = useState(1);
  const [cats, setCats] = useState<CategoryOption[]>(() => fixedCategories(site));
  const [genres, setGenres] = useState<CategoryOption[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [items, setItems] = useState<SeriesCard[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState('');
  const [hasMore, setHasMore] = useState(false);

  const menuRef = useRef<HTMLDivElement | null>(null);

  const searching = Boolean(keyword);
  const [hits, setHits] = useState<SeriesCard[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState('');

  const hasTypes = source === 'hongguo';
  const type: 'short' | 'comic' = shape === 'comic' ? 'comic' : 'short';

  /*
   * 分类：先用静态表把按钮画出来，再让主进程去补真实清单。
   * 补回来只做「加」不做「减」—— 接口偶尔只吐半张表，不能让按钮凭空消失。
   */
  useEffect(() => {
    let alive = true;
    setCats(fixedCategories(site));
    setGenres([]);
    setSlug('');
    setShape('all');
    setMenuOpen(false);

    call<{ items: CategoryOption[]; genres: CategoryOption[]; site: string }>('catalog.categories', { source })
      .then((result) => {
        if (!alive || !result) return;
        if (Array.isArray(result.items) && result.items.length) setCats(result.items);
        if (Array.isArray(result.genres) && result.genres.length) setGenres(result.genres);
      })
      .catch(() => undefined);

    call<{ items: CategoryOption[]; genres: CategoryOption[]; site: string }>('catalog.refreshCategories', { source })
      .then((result) => {
        if (!alive || !result) return;
        if (Array.isArray(result.items) && result.items.length) setCats(result.items);
        if (Array.isArray(result.genres) && result.genres.length) setGenres(result.genres);
      })
      .catch(() => undefined);

    return () => {
      alive = false;
    };
  }, [source, site]);

  // 点面板外面 / 按 Esc 收起
  useEffect(() => {
    if (!menuOpen) return;
    function onDown(event: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setMenuOpen(false);
    }
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  // 搜索词一变就回第一页；换源时也重置，别把上一个源的分页带过来
  useEffect(() => {
    setPage(1);
  }, [keyword, source]);

  // 全部剧集：切形态 / 分类 / 翻页都重新拉
  useEffect(() => {
    if (searching) return;
    let alive = true;
    setListLoading(true);
    setListError('');
    call<CategoryPayload | null>('catalog.cachedCategory', { type, slug, page, source })
      .then((cached) => {
        if (!alive || page !== 1 || !cached?.items?.length) return;
        setItems(cached.items);
        setHasMore(Boolean(cached.hasMore));
        setListLoading(false);
      })
      .catch(() => undefined);
    call<CategoryPayload>('catalog.category', { type, slug, page, source })
      .then((result) => {
        if (!alive) return;
        setItems(result?.items || []);
        setHasMore(Boolean(result?.hasMore));
      })
      .catch((issue) => alive && setListError(errorText(issue)))
      .finally(() => alive && setListLoading(false));
    return () => {
      alive = false;
    };
  }, [type, slug, page, source, searching]);

  // 搜索结果：留在同一页里换掉网格
  useEffect(() => {
    if (!searching) {
      setHits([]);
      setSearchError('');
      return;
    }
    let alive = true;
    setSearchLoading(true);
    setSearchError('');
    call<{ items: SeriesCard[] }>('catalog.search', { q: keyword, source })
      .then((result) => alive && setHits(Array.isArray(result?.items) ? result.items : []))
      .catch((issue) => alive && setSearchError(errorText(issue)))
      .finally(() => alive && setSearchLoading(false));
    return () => {
      alive = false;
    };
  }, [keyword, source, searching]);

  function pickShape(next: Shape) {
    setShape(next);
    setSlug('');
    setPage(1);
    setMenuOpen(false);
  }

  function pickSlug(next: string) {
    setSlug(next);
    setPage(1);
    setMenuOpen(false);
  }

  /* 按钮上那句话：选了什么就写什么，没选就是「全部」 */
  const triggerLabel = (() => {
    if (hasTypes) {
      if (slug) return genres.find((item) => item.slug === slug)?.name || slug;
      if (shape === 'short') return '短剧';
      if (shape === 'comic') return '漫剧';
      return '全部';
    }
    if (!slug) return '全部';
    return cats.find((item) => item.slug === slug)?.name || slug;
  })();

  if (searching) {
    return (
      <div className="page">
        <div className="list-head">
          <h2>
            “{keyword}”
            <span>{searchLoading ? '搜索中…' : `${hits.length} 部`}</span>
          </h2>
          <button type="button" className="chip" onClick={onClearSearch}>
            清除搜索
          </button>
        </div>

        {searchError ? (
          <div className="inline-error">
            <span>{searchError}</span>
          </div>
        ) : null}

        {searchLoading && hits.length === 0 ? (
          <div className="grid">
            {Array.from({ length: 14 }).map((_, index) => (
              <div key={index} className="tile-skeleton" />
            ))}
          </div>
        ) : hits.length === 0 ? (
          <div className="empty-block">
            <h3>没有找到</h3>
            <p>换个关键词试试，或者清掉搜索回到全部剧集。</p>
          </div>
        ) : (
          <div className="grid">
            {hits.map((item) => (
              <SeriesTile key={item.id} item={item} onOpen={onOpen} />
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="page">
      <div className="filter-row">
        <div className="cat-pick" ref={menuRef}>
          <button
            type="button"
            className={`chip cat-trigger${menuOpen ? ' is-open' : ''}`}
            aria-haspopup="listbox"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((value) => !value)}
          >
            <span>{triggerLabel}</span>
            <i className="cat-caret" aria-hidden="true" />
          </button>

          {menuOpen && (
            <div className="cat-menu" role="listbox">
              <div className="cat-group">
                {/* 只有下面还有「题材」那组时，这组才需要标题；单组场景标题只是噪音 */}
                {hasTypes && genres.length > 0 && <p className="cat-group-title">分类</p>}
                {hasTypes ? (
                  (
                    [
                      { key: 'all' as Shape, name: '全部' },
                      { key: 'short' as Shape, name: '短剧' },
                      { key: 'comic' as Shape, name: '漫剧' },
                    ]
                  ).map((row) => {
                    const current = !slug && shape === row.key;
                    return (
                      <button
                        key={row.key}
                        type="button"
                        role="option"
                        aria-selected={current}
                        className={`cat-item${current ? ' is-current' : ''}`}
                        onClick={() => pickShape(row.key)}
                      >
                        <span>{row.name}</span>
                        {current && <span className="tick">✓</span>}
                      </button>
                    );
                  })
                ) : (
                  cats.map((row) => {
                    const current = row.slug === slug;
                    return (
                      <button
                        key={row.slug || '_all'}
                        type="button"
                        role="option"
                        aria-selected={current}
                        className={`cat-item${current ? ' is-current' : ''}`}
                        onClick={() => pickSlug(row.slug)}
                      >
                        <span>{row.name}</span>
                        {current && <span className="tick">✓</span>}
                      </button>
                    );
                  })
                )}
              </div>

              {/* 红果的题材是第二维：内容形态之外再筛一道 */}
              {hasTypes && genres.length > 0 && (
                <div className="cat-group">
                  <p className="cat-group-title">题材</p>
                  {genres.map((row) => {
                    const current = row.slug === slug;
                    return (
                      <button
                        key={row.slug}
                        type="button"
                        role="option"
                        aria-selected={current}
                        className={`cat-item${current ? ' is-current' : ''}`}
                        onClick={() => pickSlug(row.slug)}
                      >
                        <span>{row.name}</span>
                        {current && <span className="tick">✓</span>}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {listError && (
        <div className="inline-error">
          <span>{listError}</span>
        </div>
      )}

      {listLoading ? (
        <div className="grid">
          {Array.from({ length: 18 }).map((_, index) => (
            <div key={index} className="tile-skeleton" />
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className="empty-block">
          <h3>没有内容</h3>
          <p>这个分类暂时没有内容，换个分类看看。</p>
        </div>
      ) : (
        <>
          <div className="grid">
            {items.map((item) => (
              <SeriesTile key={item.id} item={item} onOpen={onOpen} />
            ))}
          </div>
          <div className="pager">
            <button type="button" className="ghost" disabled={page <= 1} onClick={() => setPage((value) => Math.max(1, value - 1))}>
              上一页
            </button>
            <span>第 {page} 页</span>
            <button type="button" className="ghost" disabled={!hasMore} onClick={() => setPage((value) => value + 1)}>
              下一页
            </button>
          </div>
        </>
      )}
    </div>
  );
}
