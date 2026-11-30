import type { CategoryPayload, HomePayload, SeriesCard, SeriesDetail } from '../../shared/types';
import { coverProxyUrl, localSitePlayUrl, remoteSitePlayUrl } from '../media';
import * as remoteSite from '../remote-site';
import { readSettings, writeSettings } from '../store';
import { warmCovers } from './cover';
import { providerOf } from './registry';
import { PRIVATE_SITES, normalizeSite, siteName, type PrivateCard } from './sites';

/**
 * 私密模式的统一入口 —— 对应手机端 DualContentRepository。
 *
 * 两条路，各有各的优先方向，理由见下：
 *   · 列表/详情/搜索/分类/标签：端侧优先。本机直连源站更快，结构也和后端同构；
 *     端侧失败（站点改版 / 出口被拦）立刻改走后端，不让人对着一片空白等。
 *   · 播放：后端优先。播放是最容易坏的环节，只留一份实现 —— 和手机端、WebUI
 *     走同一条链路（同一个解析、同一个令牌流、同一个代理出口）。后端不可达时才退回端侧。
 *
 * 两条路最后都归一成 shared/types 里的对外结构，封面一律换成 /cover/{site}?url=：
 * 渲染层只认 127.0.0.1，拿不到加密图、也不会绕过磁盘缓存。
 */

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

/** 列表类：端侧优先，端侧失败再走后端 */
async function preferLocal<T>(site: string, local: (() => Promise<T>) | null, remote: () => Promise<T>): Promise<T> {
  if (local) {
    try {
      return await local();
    } catch (error) {
      console.warn(`[private:${site}] 端侧解析失败，改走后端：`, (error as Error).message);
    }
  }
  return remote();
}

export async function home(): Promise<HomePayload> {
  const site = currentSite();
  const provider = providerOf(site);
  const payload = await preferLocal<HomePayload>(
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
  const data = await preferLocal<CategoryPayload>(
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
  const items = await preferLocal<SeriesCard[]>(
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
  const rows = await preferLocal<{ id: string; name: string }[]>(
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
  const data = await preferLocal<SeriesDetail>(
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
 * 播放地址：后端优先（与手机端 / WebUI 同一条链路），后端不可达才退回端侧。
 * 两种结果都交给本机媒体服务，渲染层只看得到 127.0.0.1。
 */
export async function play(id: string, episode: number): Promise<{ url: string; kind: 'hls' | 'file' | 'stream' }> {
  const site = currentSite();
  const number = Math.max(1, Number(episode) || 1);
  try {
    await remoteSite.play(id, number);
    return { url: remoteSitePlayUrl(site, id, number), kind: 'hls' };
  } catch (error) {
    console.warn(`[private:${site}] 后端播放地址失败，改走本机直连：`, (error as Error).message);
  }
  return { url: localSitePlayUrl(site, id, number), kind: 'hls' };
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
