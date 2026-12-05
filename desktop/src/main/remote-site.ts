import { request } from './private/http';
import { fetchBinary, requestJson } from './http';
import { session } from './session';
import { readSettings } from './store';
import { normalizeSite } from './private/sites';
import type { CategoryPayload, HomePayload, SeriesCard, SeriesDetail } from '../shared/types';

/**
 * 私密模式「接口型源」的后端客户端 —— 与手机端 BackendSiteRepository 同一条链路。
 *
 * 解析全在后端 /api/sources/{site}/*：一份代码手机 / 电视 / 电脑 / WebUI 共用。
 * 桌面端只负责拼请求、把结构补齐，以及在本机解析失败时兜底（见 private/index.ts）。
 */

export function site(): string {
  return normalizeSite(readSettings().privateSite);
}

/** 兼容旧调用点：现在私密模式恒指具体源，不再有「内置解析」特例 */
export function active(): boolean {
  return true;
}

function auth(): { server: string; token: string } {
  const current = session();
  if (!current) throw new Error('请先登录账号');
  return { server: current.server, token: current.token };
}

async function get<T>(path: string, timeoutMs = 25000): Promise<T> {
  const { server, token } = auth();
  return requestJson<T>(server, `/api/sources/${encodeURIComponent(site())}/${path}`, {
    token,
    timeoutMs,
  });
}

function card(row: any): SeriesCard {
  const label = String(row?.episodeLabel || '');
  const count = Number((label.match(/\d+/) || [])[0]) || 0;
  const score = String(row?.score || '');
  return {
    id: String(row?.id || ''),
    title: String(row?.title || ''),
    cover: String(row?.cover || ''),
    description: String(row?.description || ''),
    badge: score || label,
    episodeCount: count,
    tags: Array.isArray(row?.tags) ? row.tags.map(String) : [],
    type: String(row?.category || ''),
  };
}

function cards(list: any): SeriesCard[] {
  return (Array.isArray(list) ? list : []).map(card).filter((item) => item.id && item.title);
}

export async function home(): Promise<HomePayload> {
  const data = await get<any>('home');
  return {
    slides: cards(data?.featured).slice(0, 5),
    homepageRecommend: cards(data?.homepageRecommend),
    homepageNewest: cards(data?.homepageNewest),
  };
}

export async function category(slug: string, page: number): Promise<CategoryPayload> {
  const query = `category?slug=${encodeURIComponent(slug || '')}&page=${Math.max(1, page)}`;
  const data = await get<any>(query);
  return {
    items: cards(data?.items),
    page: Math.max(1, page),
    hasMore: Boolean(data?.nextPage),
  };
}

export async function search(keyword: string): Promise<SeriesCard[]> {
  const data = await get<any>(`search?q=${encodeURIComponent(keyword)}`);
  return cards(data?.items);
}

/** 分类树：接口型源没有黄果那种标签树，这一层就是它的「全部类型」 */
export async function categories(): Promise<{ id: string; name: string }[]> {
  const data = await get<any>('categories');
  const rows = Array.isArray(data?.items) ? data.items : [];
  return rows
    .map((row: any) => ({ id: String(row?.id || ''), name: String(row?.name || '') }))
    .filter((row: { id: string }) => row.id);
}

export async function detail(id: string): Promise<SeriesDetail> {
  const data = await get<any>(`detail?id=${encodeURIComponent(id)}`);
  const episodes = (Array.isArray(data?.episodes) ? data.episodes : [])
    .map((item: any) => Number(item.number))
    .filter((n: number) => Number.isInteger(n) && n > 0);
  if (!episodes.length) throw new Error('这部剧没有可播放的分集');
  return {
    id: String(data?.id || id),
    title: String(data?.title || ''),
    cover: String(data?.cover || ''),
    description: String(data?.description || ''),
    score: String(data?.score || ''),
    episodeLabel: String(data?.episodeLabel || `共 ${episodes.length} 集`),
    episodes,
    tags: Array.isArray(data?.tags) ? data.tags.map(String) : [],
    category: String(data?.category || ''),
  };
}

/**
 * 网络模式是私密模式的全局设置（1 仅直连 / 2 仅代理 / 3 走后端转发）。
 * 接口型源的列表/详情在后端解析时不受它影响，只有取播放地址这一段按它走：
 *   仅直连 / 仅代理 → 后端只发源站真实地址 + 凭据（net=1&carry=1），清单、分片、密钥
 *     全部由本机按自己的通道去取（仅代理走 CONNECT 隧道，见 private/http.ts）；
 *   转发 → 后端签发 stream 令牌地址，后端直连取流。
 * 以前「仅代理」把代理地址一并交给服务器代取：设置里填的多半是局域网地址
 * （192.168.x.x / 127.0.0.1），服务器根本连不上，后端解析直接失败，再退回本机时
 * 分片又不走代理 —— 整集播不了。代理地址现在只在本机用，不再发给服务器。
 */
function netQuery(): string {
  const settings = readSettings();
  const mode = settings.proxyMode === 1 || settings.proxyMode === 2 ? settings.proxyMode : 3;
  // carry=1：本机媒体服务会把 Referer / 签名 Cookie 贴到清单、分片、密钥上，
  // 所以「仅直连 / 仅代理」拿到的是源站真实地址而不是被后端自动降级
  return `&net=${mode}&carry=1`;
}

export type PlayResult = {
  url: string;
  kind: 'hls' | 'file';
  direct: boolean;
  headers: Record<string, string>;
};

/** 播放地址：net=3/2 时是后端签发的一次性 stream 地址；net=1 时是源站真实地址 + 凭据 */
export async function play(id: string, episode: number): Promise<PlayResult> {
  // 帝果一次解析 = 播放页 + vplayer 签名两次出境（经后端代理时哪一跳都可能好几秒），
  // 25 秒会把本来能解析出来的集掐断在半路；给到 45 秒，等不到也要等后端把原因说回来
  const data = await get<any>(`episode?id=${encodeURIComponent(id)}&episode=${Math.max(1, episode)}${netQuery()}`, 45000);
  const url = String(data?.source || '');
  if (!/^https?:\/\//i.test(url)) throw new Error('后端没有返回可播放地址');
  const headers: Record<string, string> = {};
  const raw = data?.headers;
  if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === 'string' && value) headers[key] = value;
    }
  }
  return { url, kind: /\.mp4(\?|$)/i.test(url) ? 'file' : 'hls', direct: Boolean(data?.direct), headers };
}

/** 封面的后端通道：服务端负责解密 + 补头，本机拿原始字节只会是灰块 */
function buffer(pathname: string, timeoutMs = 25000): Promise<Buffer> {
  const current = auth();
  const base = current.server.endsWith('/') ? current.server : `${current.server}/`;
  return request(new URL(pathname, base).toString(), {
    headers: { Authorization: `Bearer ${current.token}`, Accept: 'image/*,*/*' },
    timeout: timeoutMs,
    maxBytes: 8 << 20,
    insecure: true,
  }).then((res) => {
    if (res.status >= 400) {
      const error = new Error(`HTTP ${res.status}`) as Error & { status?: number };
      error.status = res.status;
      throw error;
    }
    return res.body;
  });
}

/**
 * 取封面：
 *   1. 先让后端取（它会解密，WebUI 一直走这条所以那边永远正常）；
 *   2. 非 503 的失败再带 redirect=1 试一次 —— 那是让后端 302 回源站，由本机网络去取。
 * 503 = 后端判定图床整站不通（熔断期），本机出口一样不通，直接把状态码抛给上层。
 * timeoutMs：一张图的总预算，<img> 是同步等的，不能让它在后端那 25 秒的慢通道上挂着。
 */
export async function backendCover(siteId: string, target: string, timeoutMs = 25000): Promise<Buffer> {
  const id = encodeURIComponent(siteId || site());
  const encoded = encodeURIComponent(target);
  // 红果公开封面走专用接口（带 Referer + 魔数校验 + 缓存），不走私密源那条解密链。
  if (id === 'hongguo') return hongguoCover(target, timeoutMs);
  try {
    return await buffer(`/api/sources/${id}/cover?url=${encoded}`, timeoutMs);
  } catch (error) {
    const status = Number((error as { status?: number }).status || 0);
    if (status === 503) throw error;
    return buffer(`/api/sources/${id}/cover?redirect=1&url=${encoded}`, timeoutMs);
  }
}

/** 红果公开封面：后端取字节（图床带 Referer + 魔数校验），失败抛错由路由层兜底。 */
export async function hongguoCover(target: string, timeoutMs = 12000): Promise<Buffer> {
  const current = session();
  if (!current?.server) throw new Error('未配置后端');
  const url = `${current.server.replace(/\/$/, '')}/api/web/hongguo/cover?url=${encodeURIComponent(target)}`;
  const body = await fetchBinary(url, timeoutMs);
  if (!body || body.length < 12) throw new Error('封面返回为空');
  const ok = (body[0] === 0xff && body[1] === 0xd8) ||
    (body[0] === 0x89 && body[1] === 0x50 && body[2] === 0x4e && body[3] === 0x47) ||
    (body[0] === 0x47 && body[1] === 0x49 && body[2] === 0x46) ||
    (body[0] === 0x52 && body[1] === 0x49 && body[8] === 0x57 && body[9] === 0x45 && body[10] === 0x42 && body[11] === 0x50);
  if (!ok) throw new Error('封面返回的不是图片');
  return body;
}

export interface CommentItem {
  id: string; author: string; avatar: string; content: string; created: number; likes: number;
}
export interface DanmakuItem { id: string; text: string; timeMS: number; }

/** 分集评论（后端签名请求，真机布局）。 */
export async function comments(series: string, episode: string, cursor = ''): Promise<{ items: CommentItem[]; nextCursor: string; hasMore: boolean; total: number }> {
  const current = session();
  if (!current?.server) throw new Error('未配置后端');
  const q = `series=${encodeURIComponent(series)}&episode=${encodeURIComponent(episode)}&cursor=${encodeURIComponent(cursor)}`;
  return requestJson(current.server, `/api/web/hongguo/comments?${q}`, { timeoutMs: 20000 });
}

/** 时间轴弹幕（后端签名请求，真机布局）。 */
export async function danmaku(series: string, episode: string, start: number, duration: number): Promise<{ items: DanmakuItem[]; nextMS: number; durationMS: number }> {
  const current = session();
  if (!current?.server) throw new Error('未配置后端');
  const q = `series=${encodeURIComponent(series)}&episode=${encodeURIComponent(episode)}&start=${Math.max(0, Math.floor(start))}&duration=${Math.floor(duration)}`;
  return requestJson(current.server, `/api/web/hongguo/danmaku?${q}`, { timeoutMs: 20000 });
}

export async function sources(): Promise<{ id: string; name: string; description?: string }[]> {
  const { server, token } = auth();
  const data = await requestJson<{ sources?: any[] }>(server, '/api/sources', { token, timeoutMs: 15000 });
  return (Array.isArray(data?.sources) ? data.sources : [])
    .map((row) => ({ id: String(row.id || ''), name: String(row.name || ''), description: String(row.description || '') }))
    .filter((row) => row.id);
}
