import type { CategoryPayload, HomePayload, SeriesCard, SeriesDetail } from '../../shared/types';
import { localSitePlayUrl, remoteSitePlayUrl, coverProxyUrl, stageStream } from '../media';
import * as remoteSite from '../remote-site';
import { readSettings, writeSettings } from '../store';
import { warmCovers } from './cover';
import { providerOf } from './registry';
import { PRIVATE_SITES, normalizeSite, siteName, type PrivateCard } from './sites';

/**
 * 私密模式的统一入口 —— 对应手机端 DualContentRepository。
 *
 * 列表/详情/搜索/分类/封面：严格按模式选路，不自动兜底 —— 仅直连/仅代理走本机，
 * 后端转发走服务器。以前不分模式「本机优先、失败再后端」，选后端转发时帝果每个请求
 * 都先在本机撞 3~9 秒（这站拦家庭/机房出口）标题封面半天才出来，现在收口。
 *
 * 播放：和手机端 DualContentRepository.preferBackend 对齐，一律后端优先 —— 播放是
 * 最容易坏的环节，只保留一份解析（同一个后端、同一套 net+carry 下发）。后端下发的是
 * 源站真实地址（仅直连/仅代理）或后端令牌（后端转发），媒体流始终由本机 Node 取，
 * 不继承系统代理。后端失败时仅直连/仅代理回退本机 provider，后端转发无回退。
 */

export type NetMode = 1 | 2 | 3;

export function netMode(): NetMode {
  const mode = Number(readSettings().proxyMode);
  return mode === 1 || mode === 2 ? mode : 3;
}

const MODE_LABEL: Record<NetMode, string> = { 1: '仅直连', 2: '仅代理', 3: '后端转发' };

/** 「仅代理」没填地址：没有第二条路，直接说清楚 */
function requireProxy(): string {
  const proxy = String(readSettings().proxy || '').trim();
  if (!proxy) throw new Error('仅代理模式需要先在「设置 → 网络」里填写代理地址');
  return proxy;
}

export function currentSite(): string {
  const settings = readSettings();
  const next = normalizeSite(settings.privateSite);
  if (settings.privateSite !== next) {
    // 历史遗留的「黄果」伪源 / 已下架 id：就地换成默认源，别让用户对着「加载失败」发愣
    writeSettings({ privateSite: next });
  }
  return next;
}

/** 私密源清单：本地清单为骨架，后端下发的同名源以后端为准（改名不用发版） */
export async function listSites(): Promise<{ id: string; name: string; description?: string }[]> {
  let remote: { id: string; name: string; description?: string }[] = [];
  try {
    remote = await remoteSite.sources();
  } catch {
    /* 没登录/断网时用本地清单，至少能选源 */
  }
  const byId = new Map(remote.map((row) => [row.id, row]));
  return PRIVATE_SITES.map((row) => {
    const hit = byId.get(row.id);
    return {
      id: row.id,
      name: (hit && hit.name) || row.name,
      description: (hit && hit.description) || row.description,
    };
  });
}

function countOf(label: string): number {
  const match = /\d+/.exec(String(label || ''));
  return match ? Number(match[0]) : 0;
}

/** 端侧卡片：字段名和后端略有出入，统一到这里 */
function localCard(site: string, row: PrivateCard): SeriesCard {
  return {
    id: row.id,
    title: row.title,
    cover: coverProxyUrl(site, row.cover),
    description: row.description,
    badge: row.score || row.episodeLabel,
    episodeCount: countOf(row.episodeLabel),
    tags: row.tags,
    score: row.score,
    type: row.category,
  };
}

/** 后端卡片：只有封面要换成本机代理（源站原图是加密的，直连必灰块） */
function remoteCard(site: string, row: SeriesCard): SeriesCard {
  const label = row.badge || row.score || '';
  return {
    ...row,
    cover: coverProxyUrl(site, row.cover),
    badge: label,
    episodeCount: row.episodeCount || countOf(label),
  };
}

/**
 * 列表类：按模式选路，不自动兜底。
 * 仅直连 / 仅代理 → 本机（没有本机实现的源才去后端解析）；本机失败就把原因报出来。
 * 后端转发 → 后端，后端失败同样把后端的原话报出来。
 */
async function byMode<T>(site: string, local: (() => Promise<T>) | null, remote: () => Promise<T>): Promise<T> {
  const mode = netMode();
  if (mode === 3) return remote();
  if (mode === 2) requireProxy();
  if (local) {
    try {
      return await local();
    } catch (error) {
      const reason = (error as Error).message || String(error);
      throw new Error(`${MODE_LABEL[mode]}：本机${mode === 2 ? '经代理' : ''}连不上${siteName(site) || site}（${reason}）`);
    }
  }
  return remote();
}

export async function home(): Promise<HomePayload> {
  const site = currentSite();
  const provider = providerOf(site);
  const payload = await byMode<HomePayload>(
    site,
    provider
      ? async () => {
          const data = await provider.home();
          return {
            slides: (data.featured || []).slice(0, 5).map((row) => localCard(site, row)),
            homepageRecommend: (data.homepageRecommend || []).map((row) => localCard(site, row)),
            homepageNewest: (data.homepageNewest || []).map((row) => localCard(site, row)),
          };
        }
      : null,
    async () => {
      const data = await remoteSite.home();
      return {
        slides: (data.slides || []).slice(0, 5).map((row) => remoteCard(site, row)),
        homepageRecommend: (data.homepageRecommend || []).map((row) => remoteCard(site, row)),
        homepageNewest: (data.homepageNewest || []).map((row) => remoteCard(site, row)),
      };
    },
  );
  // 首屏封面预热：列表给出去的同时在后台取前几张，滚到时就是内存命中
  warmCovers(site, [...payload.slides, ...payload.homepageRecommend, ...payload.homepageNewest]);
  return payload;
}

export async function category(slug: string, page: number): Promise<CategoryPayload> {
  const site = currentSite();
  const provider = providerOf(site);
  const number = Math.min(100, Math.max(1, Number(page) || 1));
  const data = await byMode<CategoryPayload>(
    site,
    provider
      ? async () => {
          const list = await provider.category(String(slug || ''), number);
          return {
            items: (list.items || []).map((row) => localCard(site, row)),
            page: number,
            hasMore: Boolean(list.nextPage),
          };
        }
      : null,
    async () => {
      const list = await remoteSite.category(String(slug || ''), number);
      return {
        items: (list.items || []).map((row) => remoteCard(site, row)),
        page: list.page || number,
        hasMore: Boolean(list.hasMore),
      };
    },
  );
  warmCovers(site, data.items);
  return data;
}

export async function search(keyword: string): Promise<{ items: SeriesCard[] }> {
  const site = currentSite();
  const provider = providerOf(site);
  const word = String(keyword || '').trim();
  if (!word) return { items: [] };
  const items = await byMode<SeriesCard[]>(
    site,
    provider ? async () => (await provider.search(word, 1)).items.map((row) => localCard(site, row)) : null,
    async () => (await remoteSite.search(word)).map((row) => remoteCard(site, row)),
  );
  warmCovers(site, items);
  return { items };
}

export async function tags(): Promise<{ items: { name: string; slug: string; type: string }[] }> {
  const site = currentSite();
  const provider = providerOf(site);
  // 分类页直接当「全部类型」用：接口型源没有黄果那种标签树
  const rows = await byMode<{ id: string; name: string }[]>(
    site,
    provider ? () => provider.categories() : null,
    () => remoteSite.categories(),
  );
  return {
    items: rows
      .filter((row) => row.id && row.name)
      .map((row) => ({ name: row.name, slug: row.id, type: 'short' })),
  };
}

export async function detail(id: string): Promise<SeriesDetail> {
  const site = currentSite();
  const provider = providerOf(site);
  const seriesId = String(id || '').trim();
  if (!seriesId) throw new Error('缺少剧集 id');
  const data = await byMode<SeriesDetail>(
    site,
    provider
      ? async () => {
          const row = await provider.detail(seriesId);
          const episodes = (Array.isArray(row.episodes) ? row.episodes : [])
            .map((item) => Number(item?.number))
            .filter((number) => Number.isInteger(number) && number > 0);
          return {
            id: String(row.id || seriesId),
            title: String(row.title || ''),
            cover: coverProxyUrl(site, String(row.cover || '')),
            description: String(row.description || ''),
            score: String(row.score || ''),
            episodeLabel: String(row.episodeLabel || `共 ${episodes.length} 集`),
            episodes,
            tags: Array.isArray(row.tags) ? row.tags.map(String) : [],
            vids: [],
            category: siteName(site),
          };
        }
      : null,
    async () => {
      const row = await remoteSite.detail(seriesId);
      // 后端把 episodes 发成 { number, url }（源站分集地址），这里只要集号
      const rows = (Array.isArray(row.episodes) ? row.episodes : []) as unknown as (number | { number?: number })[];
      return {
        ...row,
        cover: coverProxyUrl(site, String(row.cover || '')),
        episodes: rows
          .map((item) => Number(typeof item === 'number' ? item : item?.number))
          .filter((number) => Number.isInteger(number) && number > 0),
      };
    },
  );
  if (!data.episodes.length) throw new Error('这部剧没有可播放的分集');
  return data;
}

/**
 * 播放地址：按模式选路，和列表一个口径。
 *   后端转发 → 后端签发的 stream 地址，本机媒体服务只转发；
 *   仅直连 / 仅代理 → 本机解析（没有本机实现的源才让后端解析、本机取流）。
 * 两条路都在这里把地址解析完，存进本机媒体服务的会话，再把会话号交给渲染层：
 * 渲染层拿到 127.0.0.1 的地址后，媒体路由只按会话取流，不再二次解析。
 * 以前 /rs/ 路由里会再调一次后端解析（帝果 = 两次出境抓页 + 一次签名），播放器等清单
 * 只等 10 秒，第二次解析还没回就报「流解析失败」—— 这就是「详情都进去了，点播放播不了」。
 * 解析阶段的错误也在这里就抛给渲染层（原话），不会被 hls.js 吞成一句「流解析失败」。
 */
/**
 * 播放取址：与手机端 DualContentRepository.preferBackend 对齐 —— 一律后端优先。
 *
 * 后端用 net=<mode>&carry=1 知道该下发什么：
 *   · 仅直连 / 仅代理 → 源站真实地址 + 凭据，本机网关带凭据（代理模式再带局域网代理）取流；
 *   · 后端转发 → 后端签发的一次性令牌，本机连后端取流。
 * 两种情况下媒体流都由本机（Node）取，不继承系统代理 —— 手机端 Java 那个坑这里没有。
 *
 * 后端失败才回退本机 provider（出口和后端不同，常能救回来）；「后端转发」是用户明确
 * 选的纯后端通道，没有本机回退，直接把后端原话报出来。
 */
export async function play(id: string, episode: number): Promise<{ url: string; kind: 'hls' | 'file' | 'stream' }> {
  const site = currentSite();
  const number = Math.max(1, Number(episode) || 1);
  const mode = netMode();
  const provider = providerOf(site);

  if (mode === 2) requireProxy();

  try {
    const found = await remoteSite.play(id, number);
    const sid = stageStream(found.url, found.headers);
    return { url: remoteSitePlayUrl(site, id, number, sid), kind: found.kind };
  } catch (error) {
    const reason = (error as Error).message || String(error);
    // 后端转发是纯后端通道，没有第二条路，把后端原话报出来
    if (mode === 3 || !provider) {
      throw new Error(`后端转发：服务器没能解析出这一集（${reason}）`);
    }
    // 仅直连 / 仅代理：后端这段没拿到，回退本机解析（本机出口与后端不同）
    try {
      const info = await provider.episode(id, number);
      const headers: Record<string, string> = {};
      if (info.referer) headers.Referer = info.referer;
      if (info.cookie) headers.Cookie = info.cookie;
      if (info.userAgent) headers['User-Agent'] = info.userAgent;
      const sid = stageStream(info.url, headers);
      return { url: localSitePlayUrl(site, id, number, sid), kind: 'hls' };
    } catch (localError) {
      throw new Error(`${MODE_LABEL[mode]}：后端与本机都没能解析出这一集（后端：${reason}；本机：${(localError as Error).message || localError}）`);
    }
  }
}

/** 给设置页用的当前源信息 */
export function currentSiteInfo(): { id: string; name: string } {
  const id = currentSite();
  return { id, name: siteName(id) };
}

/**
 * 云端片单的「按源切一份」。
 *
 * 后端 /api/library?source=huangguo 只有一档，五个私密源的记录混在同一个 payload 里，
 * 每条自带 site（手机端 AppStore.cloudSnapshot 就是这么拼的）。这里只挑当前源那一份，
 * 别的源的收藏 / 观看记录一条都不给渲染层 —— 与手机端「一个源一张表」等价。
 *
 * 认不出来源的旧记录（没有 site）一律丢掉：宁可少一条，也不能把帝果的剧塞进禁果。
 * 封面顺带换成本机 /cover 地址，历史里的帝果封面同样要过本机那一层。
 */
export function scopeLibrary(payload: Record<string, any>, site: string): Record<string, unknown> {
  const pick = (bucket: unknown): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    if (!bucket || typeof bucket !== 'object') return out;
    for (const [key, raw] of Object.entries(bucket as Record<string, any>)) {
      if (!raw || typeof raw !== 'object') continue;
      if (String(raw.site || '') !== site) continue;
      out[key] = { ...raw, cover: coverProxyUrl(site, String(raw.cover || '')) };
    }
    return out;
  };
  return {
    bookmarks: pick(payload?.bookmarks),
    history: pick(payload?.history || payload?.progress),
  };
}
