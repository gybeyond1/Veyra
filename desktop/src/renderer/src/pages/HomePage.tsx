import { useEffect, useMemo, useState } from 'react';
import type { CategoryPayload, SeriesCard } from '@shared/types';
import { call, errorText } from '../api';
import SeriesTile from '../components/SeriesTile';

interface Props {
  source: 'hongguo' | 'huangguo';
  /** 顶栏提交的搜索词；非空时整页切成搜索结果，空则回到全部剧集 */
  keyword: string;
  onClearSearch: () => void;
  onOpen: (id: string, fallback: { title: string; cover: string }) => void;
}

interface Tag {
  name: string;
  slug: string;
  type: string;
}

/**
 * 首页 = 全部剧集。
 *
 * 没有侧栏、没有轮播、没有「推荐给你」，进来看见的就是一面墙的封面。
 * 搜索不再是独立一页：顶栏输入回车，这面墙原地换成搜索结果，清掉就回来。
 */
export default function HomePage({ source, keyword, onClearSearch, onOpen }: Props) {
  const [type, setType] = useState<'short' | 'comic'>('short');
  const [slug, setSlug] = useState('');
  const [page, setPage] = useState(1);
  const [tags, setTags] = useState<Tag[]>([]);
  /** 50 来个题材默认收起来：一行「全部 · 选择分类」就够，摊开会把首屏顶下去 */
  const [tagOpen, setTagOpen] = useState(false);
  const [items, setItems] = useState<SeriesCard[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState('');
  const [hasMore, setHasMore] = useState(false);

  const searching = Boolean(keyword);
  const [hits, setHits] = useState<SeriesCard[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState('');

  // 题材：短剧 25 个、漫剧 26 个，随内容源切换重新拉
  useEffect(() => {
    let alive = true;
    call<{ items: Tag[] }>('catalog.tags', { source })
      .then((result) => {
        if (alive) setTags(Array.isArray(result?.items) ? result.items : []);
      })
      .catch(() => alive && setTags([]));
    return () => {
      alive = false;
    };
  }, [source]);

  // 搜索词一变就回第一页；换源时也重置，别把上一个源的分页带过来
  useEffect(() => {
    setPage(1);
  }, [keyword, source]);

  // 全部剧集：切 tab / 题材 / 翻页都重新拉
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

  /*
   * 「短剧 / 漫剧」只有红果分这两档；五个私密源各自只有一套分类，
   * 所以那一排切换按钮在私密模式下根本不出现，标签也不再按 type 过滤。
   */
  const hasTypes = source === 'hongguo';
  const visibleTags = useMemo(() => {
    if (!hasTypes) return tags;
    const mine = tags.filter((tag) => tag.type === type || tag.slug.startsWith(`${type}:`));
    return mine.length ? mine : tags;
  }, [tags, type, hasTypes]);

  function switchType(next: 'short' | 'comic') {
    setType(next);
    setSlug('');
    setPage(1);
    setTagOpen(false);
  }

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
        {hasTypes && (
          <div className="seg seg-inline">
            <button type="button" className={type === 'short' ? 'active' : ''} onClick={() => switchType('short')}>
              短剧
            </button>
            <button type="button" className={type === 'comic' ? 'active' : ''} onClick={() => switchType('comic')}>
              漫剧
            </button>
          </div>
        )}

        <div className="chips">
          <button
            type="button"
            className={!slug ? 'chip active' : 'chip'}
            onClick={() => {
              setSlug('');
              setPage(1);
            }}
          >
            全部
          </button>

          {tagOpen &&
            visibleTags.map((tag) => (
              <button
                key={tag.slug}
                type="button"
                className={slug === tag.slug ? 'chip active' : 'chip'}
                onClick={() => {
                  setSlug(tag.slug);
                  setPage(1);
                }}
              >
                {tag.name}
              </button>
            ))}

          {/* 收起时把当前选中的题材露出来，不然看不出筛了什么 */}
          {!tagOpen && slug && (
            <button type="button" className="chip active">
              {visibleTags.find((tag) => tag.slug === slug)?.name || '已选题材'}
            </button>
          )}

          {visibleTags.length > 0 && (
            <button type="button" className="chip chip-more" onClick={() => setTagOpen((value) => !value)}>
              {tagOpen ? '收起分类' : `选择分类（${visibleTags.length}）`}
            </button>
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
          <p>这个题材暂时没有内容，换个分类看看。</p>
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
