// 这个站必须走 curl（按 TLS 指纹风控，Node 握手会被挂到超时）。原来只用 requestCurl
// 直连、不带代理，导致「仅代理」模式下黄果 AI 仍在直连、卡在 12 秒探活超时。
// 这里补上当前代理地址（仅代理模式才有值），让 curl 经代理出去；其它模式仍直连。
// 注意不用 requestVia：它在仅代理模式会先试 Node CONNECT 隧道，必然白等一次超时。
import { cached, requestCurl, defaultProxy } from './http';
import type { PrivateCard, PrivateDetail, PrivateHome, PrivateList, PrivateStream, SiteProvider } from './sites';

/**
 * 黄果 AI（huangguoai.io / huangguodrama.io）—— server/sources/huangguoai.js 的桌面版。
 *
 * 站点把接口收敛到 REST：GET /api/videos/:id 给分集，
 * POST /api/videos/:id/episodes/:n/playback 给播放地址。
 *
 * 必须走 curl：这个站按 TLS 指纹（JA3）风控，Node 原生 https 在不少家用宽带出口上
 * 不报错、直接挂到超时；同一台机器用 curl 打同一个 URL 一秒就回。
 */

const MIRRORS = ['https://huangguoai.io', 'https://huangguodrama.io'];

/** 只留站点真正还认的两个分类：ai-huanlian 超时、ai-mogai 返回 410 */
const AI_CATEGORIES = [
  { id: 'ai-duanju', name: 'AI 短剧' },
  { id: 'ai-manju', name: 'AI 漫剧' },
];

const SITE_UA =
  'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';

const state: { base: string; probing: Promise<string> | null; dead: Set<string> } = {
  base: '',
  probing: null,
  dead: new Set(),
};

async function jsonAt(base: string, pathname: string, options?: { method?: string; body?: unknown; timeout?: number }): Promise<any> {
  const opt = options || {};
  const method = opt.method || 'GET';
  const proxy = defaultProxy();
  const res = await requestCurl(`${base}${pathname}`, {
    method,
    headers: {
      'User-Agent': SITE_UA,
      Accept: 'application/json',
      Referer: `${base}/`,
      Origin: base,
      ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
    },
    body: method === 'POST' ? JSON.stringify(opt.body || {}) : undefined,
    timeout: opt.timeout || 20000,
    maxBytes: 8 << 20,
    // 仅代理模式：curl 走 --proxy；socks5 代理 curl 原生支持
    proxy: proxy ? (/^[a-z0-9]+:\/\//i.test(proxy) ? proxy : `http://${proxy}`) : undefined,
  });
  if (res.status < 200 || res.status >= 300) throw new Error(`站点返回 ${res.status}`);
  let envelope: any;
  try {
    envelope = JSON.parse(res.text());
  } catch {
    throw new Error('站点返回格式异常');
  }
  if (String(envelope.status) !== '1') throw new Error(String(envelope.msg || '接口没有返回数据').slice(0, 120));
  return envelope.data;
}

/** 镜像探活：并行发一轮，取最快回话的那条钉住（主域名常年打不通） */
function ensureBase(): Promise<string> {
  if (state.base) return Promise.resolve(state.base);
  if (state.probing) return state.probing;
  let pool = MIRRORS.filter((base) => !state.dead.has(base));
  if (!pool.length) {
    // 全都标死过一轮：清空重来，别把站点恢复后的第一次请求也拒了
    state.dead.clear();
    pool = MIRRORS.slice();
  }
  state.probing = Promise.any(pool.map((base) => jsonAt(base, '/api/videos?page=1&size=1', { timeout: 12000 }).then(() => base)))
    .then((base) => {
      state.base = base;
      return base;
    })
    .catch((error: any) => {
      const reasons = Array.isArray(error && error.errors)
        ? error.errors.map((item: any) => (item && item.message) || '无响应').join('；')
        : (error && error.message) || '无响应';
      throw new Error(`黄果线路都不通（${String(reasons).slice(0, 160)}）`);
    })
    .finally(() => {
      state.probing = null;
    });
  return state.probing;
}

/** 请求一次；镜像中途挂掉就换另一条门牌再来一遍 */
async function edge(pathname: string, options?: { method?: string; body?: unknown }): Promise<any> {
  let lastError: Error | null = null;
  for (let round = 0; round < 2; round += 1) {
    const base = await ensureBase();
    try {
      return await jsonAt(base, pathname, options);
    } catch (error) {
      lastError = error as Error;
      state.dead.add(base);
      state.base = '';
    }
  }
  throw new Error(`黄果线路暂不可用（${lastError ? lastError.message : '镜像无响应'}）`);
}

function absolute(value: unknown): string {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  return state.base ? `${state.base}${raw.startsWith('/') ? '' : '/'}${raw}` : raw;
}

function card(row: any, category?: string): PrivateCard {
  const episodes = Number(row.total_episodes || row.episode_count) || 0;
  const tags = (Array.isArray(row.tags) ? row.tags : []).filter((tag: unknown) => typeof tag === 'string' && tag.trim()).slice(0, 4);
  const hot = Number(row.hot) || 0;
  if (hot >= 10000) tags.push(`${(hot / 10000).toFixed(1)}万热度`);
  const finished = row.is_finished === true || String(row.is_finished) === 'true' || String(row.is_finished) === '1';
  return {
    // 排行榜返回的是 video_id，列表接口才是 id —— 少认一个字段，热门榜就整页空白
    id: String(row.id || row.video_id || ''),
    title: String(row.title || '').slice(0, 200),
    cover: absolute(row.cover),
    description: String(row.description || '').slice(0, 4000),
    score: Number(row.score) > 0 ? Number(row.score).toFixed(1) : '',
    episodeLabel: episodes ? (finished ? `全 ${episodes} 集` : `更新至 ${episodes} 集`) : '',
    category: String(category || 'AI 短剧').slice(0, 20),
    tags: tags.slice(0, 5),
    status: finished ? 'finished' : 'ongoing',
  };
}

function rowsOf(data: any): any[] {
  if (Array.isArray(data)) return data;
  return Array.isArray(data.items) ? data.items : Array.isArray(data.list) ? data.list : [];
}

function pageOf(data: any, page: number, size: number): number | null {
  const total = Number(data && data.pagination && (data.pagination.total || data.pagination.count)) || 0;
  const pages = Number(data && data.pagination && data.pagination.pages) || 0;
  if (pages) return page < pages ? page + 1 : null;
  return rowsOf(data).length >= size ? page + 1 : total ? (page * size < total ? page + 1 : null) : null;
}

async function list(pathname: string, page: number, size: number, category: string): Promise<PrivateList> {
  const data = await edge(pathname);
  return {
    items: rowsOf(data).map((row) => card(row, category)).filter((item) => item.id && item.title),
    nextPage: pageOf(data, page, size),
  };
}

async function categories(): Promise<{ id: string; name: string }[]> {
  return [{ id: '', name: '全部' }, { id: 'new', name: '最新' }, { id: 'hot', name: '热门榜' }, ...AI_CATEGORIES];
}

async function home(): Promise<PrivateHome> {
  /*
   * 两个请求都允许单条失败（排行榜挂了不该让整页白掉），
   * 但两条都空时必须把真实原因抛上去 —— 否则界面只剩「没有条目」。
   */
  let feedError: Error | null = null;
  let rankError: Error | null = null;
  const [feed, ranks] = await Promise.all([
    list('/api/videos?page=1&size=20', 1, 20, 'AI 短剧').catch((error) => {
      feedError = error as Error;
      return { items: [], nextPage: null } as PrivateList;
    }),
    edge('/api/ranks/hot').catch((error) => {
      rankError = error as Error;
      return null;
    }),
  ]);
  const hot = ranks ? rowsOf(ranks).map((row) => card(row, row.cate_name)).filter((item) => item.id && item.title) : [];
  if (!feed.items.length && !hot.length) {
    throw new Error(`黄果 AI 取不到内容：${(feedError as Error | null)?.message || (rankError as Error | null)?.message || '站点没有返回条目'}`);
  }
  const primary = hot.length ? hot : feed.items;
  return {
    featured: primary.slice(0, 5).map((item) => ({ ...item, description: item.description || item.title })),
    items: feed.items,
    homepageRecommend: primary.slice(0, 6),
    homepageNewest: feed.items.slice(0, 6),
    recommend: { items: primary, nextPage: null },
    newest: { items: feed.items, nextPage: feed.nextPage },
  };
}

async function category(slug: string, page: number): Promise<PrivateList> {
  const value = String(slug || '');
  if (!value || value === 'new' || value === 'latest') return list(`/api/videos?page=${page}&size=24`, page, 24, 'AI 短剧');
  if (value === 'hot') {
    const data = await edge('/api/ranks/hot');
    const items = rowsOf(data).map((row) => card(row, row.cate_name)).filter((item) => item.id && item.title);
    return { items, nextPage: null };
  }
  const meta = AI_CATEGORIES.find((item) => item.id === value);
  return list(`/api/videos/category/${encodeURIComponent(value)}?sort=hot&page=${page}&size=24`, page, 24, meta ? meta.name : '');
}

async function search(keyword: string, page: number): Promise<PrivateList> {
  return list(`/api/search?q=${encodeURIComponent(keyword)}&page=${page}&size=20`, page, 20, 'AI 短剧');
}

async function fetchDetail(key: string): Promise<PrivateDetail> {
  const data = await edge(`/api/videos/${encodeURIComponent(key)}`);
  const breadcrumb = Array.isArray(data.breadcrumb) && data.breadcrumb[0] ? data.breadcrumb[0].name : '';
  const info = card(data, breadcrumb);
  if (!info.id) throw new Error('黄果 AI 没有返回这部剧');
  const episodes: { number: number; title: string }[] = [];
  for (const row of Array.isArray(data.episodes) ? data.episodes : []) {
    const number = Number(row && row.ep_num) || 0;
    if (!number) continue;
    episodes.push({ number, title: String((row && row.title) || `第 ${number} 集`) });
  }
  if (!episodes.length) episodes.push({ number: 1, title: info.title });
  episodes.sort((a, b) => a.number - b.number);
  return {
    id: info.id,
    title: info.title,
    cover: info.cover,
    description: info.description,
    score: info.score,
    tags: info.tags,
    episodeLabel: `共 ${episodes.length} 集`,
    episodes: episodes.map((episode) => ({ number: episode.number, url: `${state.base}/video/${info.id}/ep-${episode.number}/` })),
    _episodes: episodes,
  };
}

/** 缓存 3 分钟：play() 也要先拿分集，每次 curl 都是几百毫秒起 */
async function detail(id: string): Promise<PrivateDetail> {
  const key = String(id || '').replace(/^\/+|\/+$/g, '').replace(/^detail\//, '');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(key)) throw new Error('无效剧集');
  return cached(`huangguoai:detail:${key}`, 3 * 60 * 1000, () => fetchDetail(key));
}

async function play(id: string, number: number): Promise<PrivateStream> {
  const info = await detail(id);
  const hit = info._episodes.find((item) => item.number === number);
  if (!hit) throw new Error('这一集不存在');
  const data = await edge(`/api/videos/${encodeURIComponent(info.id)}/episodes/${number}/playback`, { method: 'POST', body: {} });
  const streams = data && data.streams ? data.streams : {};
  const url = absolute(streams.main || streams.hevc || data.video_url || data.video_url_hevc);
  if (!/^https?:\/\//i.test(url)) throw new Error('黄果没有给出播放地址');
  return {
    url,
    referer: `${state.base}/video/${info.id}/`,
    title: info.title,
    cover: info.cover,
  };
}

export const huangguoai: SiteProvider = {
  id: 'huangguoai',
  name: '黄果 AI',
  description: 'AI 短剧 · 漫剧 · 热门榜',
  content: 'AI 短剧',
  categories,
  home,
  category,
  search,
  detail,
  episode: play,
};
