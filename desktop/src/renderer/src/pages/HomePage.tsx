import { useCallback, useEffect, useRef, useState } from 'react';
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
  const [hasMore, setHasMore] = useState(true);
  const [moreLoading, setMoreLoading] = useState(false);

  const sentinelRef = useRef<HTMLDivElement | null>(null);
  /* 单飞 + 代次：翻页请求只允许一个在跑，切分类/换源时旧请求回来一律丢弃 */
  const busyRef = useRef(false);
  const epochRef = useRef(0);
  /* 已经在墙上的 id：接口偶尔整页都是上一页的尾巴，全靠它判「这一页有没有新东西」 */
  const idsRef = useRef<Set<string>>(new Set());

  const menuRef = useRef<HTMLDivElement | null>(null);

  /**
   * 首页每日壁纸：先拿本地已有图（换日时是昨天那张）立刻铺上，不卡首屏；
   * 主进程后台拉到今天的新图会推 wallpaper.updated，收到后交叉淡入替换。
   */
  const [wallpaper, setWallpaper] = useState('');
  const [prevWallpaper, setPrevWallpaper] = useState('');
  const wallpaperRef = useRef('');
  const swapWallpaper = useCallback((url: string) => {
    if (!url || wallpaperRef.current === url) return;
    setPrevWallpaper(wallpaperRef.current);
    wallpaperRef.current = url;
    setWallpaper(url);
  }, []);
  useEffect(() => {
    let alive = true;
    call<{ url: string }>('app.wallpaper')
      .then((res) => { if (alive) swapWallpaper(res?.url || ''); })
      .catch(() => undefined); // 壁纸拉不到不影响首页内容
    const off = window.veyra.onEvent((event) => {
      if (event.type === 'wallpaper.updated') {
        swapWallpaper((event.data as { url?: string } | null)?.url || '');
      }
    });
    return () => { alive = false; off(); };
  }, [swapWallpaper]);

  // 新图淡入完成后撤掉底下的旧图（和 CSS wallpaper-in 的 700ms 对齐）
  useEffect(() => {
    if (!prevWallpaper) return;
    const timer = window.setTimeout(() => setPrevWallpaper(''), 850);
    return () => window.clearTimeout(timer);
  }, [prevWallpaper]);

  const searching = Boolean(keyword);
  const [hits, setHits] = useState<SeriesCard[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState('');

  const hasTypes = source === 'hongguo';
  // 「全部」= 短剧 + 漫剧一起按排名显示（后端 type=all 并发两路、交错合并），
  // 不能像以前那样降级成 short —— 那会让「全部」里一部漫剧都没有。
  const type: 'all' | 'short' | 'comic' = shape === 'all' ? 'all' : shape;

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

  /*
   * 全部剧集：切形态 / 分类 / 换源 → 从头拉第一页，后面靠滚动续页。
   * 以前是「上一页 / 第 N 页 / 下一页」，一页 20 部、点一次换一整屏 ——
   * 现在是一面墙往下长，到底了自己去要下一页，接不上就停。
   */
  useEffect(() => {
    if (searching) return;
    let alive = true;
    const epoch = ++epochRef.current;
    busyRef.current = true;
    setListLoading(true);
    setListError('');
    setItems([]);
    setHasMore(true);
    setPage(1);
    idsRef.current = new Set();

    call<CategoryPayload | null>('catalog.cachedCategory', { type, slug, page: 1, source })
      .then((cached) => {
        if (!alive || epoch !== epochRef.current || !cached?.items?.length) return;
        idsRef.current = new Set(cached.items.map((item) => item.id));
        setItems(cached.items);
        setHasMore(Boolean(cached.hasMore));
      })
      .catch(() => undefined);

    call<CategoryPayload>('catalog.category', { type, slug, page: 1, source })
      .then((result) => {
        if (!alive || epoch !== epochRef.current) return;
        const list = result?.items || [];
        idsRef.current = new Set(list.map((item) => item.id));
        setItems(list);
        setHasMore(Boolean(result?.hasMore) && list.length > 0);
      })
      .catch((issue) => {
        if (!alive || epoch !== epochRef.current) return;
        setListError(errorText(issue));
      })
      .finally(() => {
        if (!alive || epoch !== epochRef.current) return;
        setListLoading(false);
        setMoreLoading(false);
        busyRef.current = false;
      });

    return () => {
      alive = false;
    };
  }, [type, slug, source, searching]);

  /* 续页：追加到现有列表尾部，按 id 去重（接口偶尔会把上一页最后一条再吐一次） */
  const loadMore = useCallback(() => {
    if (searching || busyRef.current || !hasMore) return;
    busyRef.current = true;
    const epoch = epochRef.current;
    const next = page + 1;
    setMoreLoading(true);
    call<CategoryPayload>('catalog.category', { type, slug, page: next, source })
      .then((result) => {
        if (epoch !== epochRef.current) return;
        const list = Array.isArray(result?.items) ? result.items : [];
        const fresh = list.filter((item) => !idsRef.current.has(item.id));
        fresh.forEach((item) => idsRef.current.add(item.id));
        if (fresh.length) {
          setItems((prev) => prev.concat(fresh));
          setPage(next);
        }
        /* 空页、或者整页都是已经在墙上的 → 到此为止。
           否则一个「hasMore 恒为 true」的接口会让滚动条永远往下撑。 */
        setHasMore(Boolean(result?.hasMore) && fresh.length > 0);
      })
      .catch(() => undefined)
      .finally(() => {
        if (epoch !== epochRef.current) return;
        busyRef.current = false;
        setMoreLoading(false);
      });
  }, [hasMore, page, searching, slug, source, type]);

  /* 触底加载：提前 600px 就开始要，滚到底时图已经在路上了 */
  useEffect(() => {
    if (searching || listLoading) return;
    const node = sentinelRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadMore();
      },
      { rootMargin: '600px 0px' },
    );
    io.observe(node);
    return () => io.disconnect();
  }, [loadMore, listLoading, searching, items.length, hasMore]);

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

  // 全屏壁纸底：模糊 6px + 0.2 暗化遮罩，铺满窗口；换日时旧图留在底层，新图淡入盖上去，不闪空白。
  const wallpaperBackdrop = wallpaper || prevWallpaper ? (
    <>
      {prevWallpaper ? (
        <div
          className="home-backdrop home-backdrop-prev"
          aria-hidden="true"
          style={{ backgroundImage: `url("${prevWallpaper.replace(/"/g, '%22')}")` }}
        />
      ) : null}
      {wallpaper ? (
        <div
          key={wallpaper}
          className="home-backdrop"
          aria-hidden="true"
          style={{ backgroundImage: `url("${wallpaper.replace(/"/g, '%22')}")` }}
        />
      ) : null}
      <div className="home-backdrop-mask" aria-hidden="true" />
    </>
  ) : null;

  if (searching) {
    return (
      <div className="page">
        {wallpaperBackdrop}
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
          <div className="grid home-grid">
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
          <div className="grid home-grid">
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
      {wallpaperBackdrop}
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
        <div className="grid home-grid">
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
          <div className="grid home-grid">
            {items.map((item) => (
              <SeriesTile key={item.id} item={item} onOpen={onOpen} />
            ))}
          </div>

          {/* 触底哨兵：滚到这里就去要下一页；没有下一页时它只是句「到底了」 */}
          <div className="feed-foot" ref={sentinelRef}>
            {moreLoading ? (
              <div className="grid feed-more">
                {Array.from({ length: 6 }).map((_, index) => (
                  <div key={index} className="tile-skeleton" />
                ))}
              </div>
            ) : hasMore ? (
              <button type="button" className="feed-more-btn" onClick={loadMore}>
                加载更多
              </button>
            ) : (
              <span className="feed-end">没有更多了</span>
            )}
          </div>
        </>
      )}
    </div>
  );
}
