import crypto from 'node:crypto';
import { cached } from './http';
import { createLegacyClient } from './legacy-core';
import type { PrivateCard, PrivateDetail, PrivateHome, PrivateList, PrivateStream, SiteProvider } from './sites';

/**
 * 黄果旧版（CloudFront 上那套 App 接口）—— server/sources/cloudfront.js 的桌面版。
 *
 * 协议在 legacy-core 里，这里只负责：域名、UA、设备号格式，以及把接口数据映射成卡片。
 */

const BASE = 'https://dr6skssi3nxbk.cloudfront.net';
const FRONT = 'https://d2pypzndaqisk.cloudfront.net';
const CDN = 'https://sjljsla.lkkwip.cn';
const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.6 Mobile/15E148 Safari/604.1';

const client = createLegacyClient({
  key: 'cloudfront',
  name: '黄果旧版',
  bases: [BASE],
  front: FRONT,
  cdn: CDN,
  ua: UA,
  // 黄果旧版设备号是 8 位十六进制 + 毫秒时间戳（iOS 那套）
  userAgent: (device) =>
    `BuildID=com.abc.Butterfly;SysType=ios;DevID=${device};Ver=1.0.0;DevType=iPhone;DeviceBrand=APPLE;DeviceModel=iPhone;SystemName=iOS;SystemVersion=18.7;Terminal=1;IsH5=1;Sid=00000000000000000000000000000000`,
  newDevice: () => crypto.randomBytes(4).toString('hex').toUpperCase() + Date.now(),
});

function coverUrl(value: unknown): string {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw.startsWith('//')) return `https:${raw}`;
  if (/^https?:\/\//i.test(raw)) return raw;
  const pathname = raw.replace(/^\/+/, '');
  return `${pathname.startsWith('upload') ? 'https://pic.zdmhyg.cn/' : 'https://zzzznnn.lkkwip.cn/'}${pathname}`;
}

function card(row: any, tabName?: string): PrivateCard {
  const episodes = Number(row.totalEpisode || row.updateEpisode) || 0;
  const tags: string[] = [];
  if (row.anchor) tags.push(String(row.anchor).slice(0, 12));
  for (const tag of Array.isArray(row.tagNames) ? row.tagNames : []) {
    if (tag && tags.length < 3) tags.push(String(tag).slice(0, 12));
  }
  const status = Number(row.continueStatus) === 2 ? 'finished' : '';
  return {
    id: String(row.id || ''),
    title: String(row.title || '').slice(0, 200),
    cover: coverUrl(row.cover || row.horizontalCover),
    description: String(row.summary || '').slice(0, 4000),
    score: Number(row.scoreExtra) > 0 ? Number(row.scoreExtra).toFixed(1) : '',
    episodeLabel: episodes ? (status === 'finished' ? `全 ${episodes} 集` : `更新至 ${episodes} 集`) : '',
    category: String(row.categoryName || tabName || '短剧').slice(0, 20),
    tags: tags.slice(0, 4),
    status,
  };
}

async function tabs(): Promise<{ id: string; name: string }[]> {
  return cached('cloudfront:tabs', 30 * 60 * 1000, async () => {
    const data = await client.api('/api/app/playlet-tab/all');
    const list = Array.isArray(data) ? data : data.list || [];
    const items = list
      .filter((tab: any) => tab && tab.id && tab.name)
      .map((tab: any) => ({ id: String(tab.id), name: String(tab.name).slice(0, 24) }));
    if (!items.length) throw new Error('黄果旧版没有返回可用分类');
    return items;
  });
}

async function tabPage(tabId: string, page: number): Promise<PrivateList> {
  return cached(`cloudfront:tab:${tabId}:${page}`, 3 * 60 * 1000, async () => {
    const data = await client.api(`/api/app/playlet/home/tab/${encodeURIComponent(tabId)}`, {
      pageNumber: page,
      pageSize: 20,
      tabSortType: '1',
    });
    const rows = Array.isArray(data.list) ? data.list : [];
    const all = await tabs();
    const tab = all.find((item) => item.id === tabId);
    const items = rows.map((row: any) => card(row, tab && tab.name)).filter((item: PrivateCard) => item.id && item.title);
    return { items, nextPage: rows.length >= 20 ? page + 1 : null };
  });
}

async function categories(): Promise<{ id: string; name: string }[]> {
  return tabs();
}

async function home(): Promise<PrivateHome> {
  // 两栏并行拉：串行时一次首页要等三趟 CloudFront，慢出口上会顶到客户端超时
  const list = await tabs();
  const [first, second] = await Promise.all([
    tabPage(list[0].id, 1),
    list[1] ? tabPage(list[1].id, 1).catch(() => ({ items: [], nextPage: null } as PrivateList)) : Promise.resolve({ items: [], nextPage: null } as PrivateList),
  ]);
  return {
    featured: first.items.slice(0, 5).map((item) => ({ ...item, description: item.description || item.title })),
    items: first.items,
    homepageRecommend: first.items.slice(0, 6),
    homepageNewest: second.items.slice(0, 6),
    recommend: { items: first.items, nextPage: first.nextPage },
    newest: { items: second.items, nextPage: second.nextPage },
  };
}

async function category(slug: string, page: number): Promise<PrivateList> {
  const value = String(slug || '');
  // "最新" 在这套接口里没有独立排序，第一栏（原创大作）更新最勤
  if (value && value !== 'new' && value !== 'latest') return tabPage(value, page);
  const list = await tabs();
  return tabPage(list[0].id, page);
}

async function search(keyword: string, page: number): Promise<PrivateList> {
  const data = await client.api('/api/app/playlet/keyword/search', { keyword, pageNumber: page, pageSize: 20 });
  const rows = Array.isArray(data.list) ? data.list : [];
  return {
    items: rows.map((row: any) => card(row)).filter((item: PrivateCard) => item.id && item.title),
    nextPage: rows.length >= 20 ? page + 1 : null,
  };
}

async function detail(id: string): Promise<PrivateDetail> {
  if (!/^[0-9a-f]{16,32}$/i.test(String(id))) throw new Error('无效剧集');
  return cached(`cloudfront:detail:${id}`, 10 * 60 * 1000, async () => {
    const data = await client.api(`/api/app/playlet/detail/${encodeURIComponent(id)}`);
    const info = card(data);
    if (!info.title) throw new Error('黄果旧版没有返回这部剧');
    let rows = Array.isArray(data.chapters) ? data.chapters : [];
    if (!rows.length) {
      const extra = await client.api(`/api/app/playlet-chapter/list/${encodeURIComponent(id)}`);
      rows = Array.isArray(extra) ? extra : extra.list || [];
    }
    const episodes: { number: number; episodeId: string; title: string; videoUrl: string }[] = [];
    rows.forEach((row: any, index: number) => {
      if (!row) return;
      const number = Number(row.currentEpisode) || index + 1;
      episodes.push({
        number,
        episodeId: String(row.id || number),
        title: String(row.title || `第 ${number} 集`),
        videoUrl: String(row.videoUrl || ''),
      });
    });
    episodes.sort((a, b) => a.number - b.number);
    if (!episodes.length) throw new Error('这一部没有可播放的分集');
    return {
      id: String(id),
      title: info.title,
      cover: info.cover,
      description: info.description,
      score: info.score,
      tags: info.tags,
      episodeLabel: `共 ${episodes.length} 集`,
      episodes: episodes.map((episode) => ({ number: episode.number, url: `${FRONT}/video/${id}/${episode.number}` })),
      _episodes: episodes,
    };
  });
}

async function play(id: string, number: number): Promise<PrivateStream> {
  const info = await detail(id);
  const hit = info._episodes.find((item) => item.number === number);
  if (!hit || !hit.videoUrl) throw new Error('这一集没有可用的播放地址');
  const target = await client.playUrl(hit.videoUrl);
  return {
    url: target.url,
    referer: target.referer,
    title: info.title,
    cover: info.cover,
  };
}

export const cloudfront: SiteProvider = {
  id: 'cloudfront',
  name: '黄果旧版',
  description: '旧 API 剧库 · 分类与搜索',
  content: '短剧',
  categories,
  home,
  category,
  search,
  detail,
  episode: play,
};
