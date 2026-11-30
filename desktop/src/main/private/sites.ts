/**
 * 私密源清单 —— 与手机端 PrivateSite.java、后端 server/sources/index.js 的 providers
 * 一一对应，顺序即「私密内容源」里的顺序。
 *
 * 只有这五个。历史上那个「黄果」伪源（内部再分直连/代理/后端三通道）已经拆成
 * 黄果旧版 / 黄果 AI 两个具体源，不再是一个可选项 —— 留着它就会出现
 * 「列表里没有、设置里却选中」的鬼状态。
 */
export interface PrivateSiteRow {
  id: string;
  name: string;
  description: string;
  content: string;
}

export const PRIVATE_SITES: PrivateSiteRow[] = [
  { id: 'huangju', name: '剧果', description: '热门 · 最新 · 分类短剧', content: '短剧' },
  { id: 'jinguoduanju', name: '禁果短剧', description: '推荐 · 分类短剧 · 在线搜索', content: '短剧' },
  { id: 'cloudfront', name: '黄果旧版', description: '旧 API 剧库 · 分类与搜索', content: '短剧' },
  { id: 'huangguoai', name: '黄果 AI', description: 'AI 短剧 · 漫剧 · 热门榜', content: 'AI 短剧' },
  { id: 'dsd', name: '帝果', description: '帝果剧库 · 分类齐全', content: '短剧' },
];

/** 首次进入私密模式默认用哪个源：与手机端、WebUI 一致 */
export const DEFAULT_PRIVATE_SITE = 'huangguoai';

/** 已下架 / 已拆分的旧 id：读到就地换成默认源，别让用户对着「加载失败」发愣 */
const RETIRED = new Set(['', 'huangguo', '黄豆', '野果', '禁果', 'tideember', 'yeguo']);

export function isKnownSite(id: string): boolean {
  return PRIVATE_SITES.some((row) => row.id === id);
}

/** 规范化：空值、历史遗留 id、清单外的 id 一律落回默认源 */
export function normalizeSite(id: unknown): string {
  const value = String(id ?? '').trim();
  if (!value || RETIRED.has(value) || !isKnownSite(value)) return DEFAULT_PRIVATE_SITE;
  return value;
}

export function siteName(id: string): string {
  return PRIVATE_SITES.find((row) => row.id === id)?.name || '';
}

export interface PrivateCard {
  id: string;
  title: string;
  cover: string;
  description: string;
  score: string;
  episodeLabel: string;
  category: string;
  tags: string[];
  status: string;
}

export interface PrivateList {
  items: PrivateCard[];
  nextPage: number | null;
}

export interface PrivateHome {
  featured: PrivateCard[];
  items: PrivateCard[];
  homepageRecommend: PrivateCard[];
  homepageNewest: PrivateCard[];
  recommend: { items: PrivateCard[]; nextPage: number | null };
  newest: { items: PrivateCard[]; nextPage: number | null };
}

export interface PrivateEpisodeRef {
  number: number;
  episodeId?: string;
  title?: string;
  sid?: number;
  direct?: string;
  videoUrl?: string;
}

export interface PrivateDetail {
  id: string;
  title: string;
  cover: string;
  description: string;
  score: string;
  tags: string[];
  episodeLabel: string;
  episodes: { number: number; url: string }[];
  /** 内部用：播放时按集号取 episodeId / sid / 直链 */
  _episodes: PrivateEpisodeRef[];
}

export interface PrivateStream {
  url: string;
  referer?: string;
  cookie?: string;
  userAgent?: string;
  title?: string;
  cover?: string;
}

/** 一个能在本机独立跑起来的私密源；方法签名与后端 provider 一一对应 */
export interface SiteProvider {
  id: string;
  name: string;
  description: string;
  content: string;
  /** 分片要签名 Cookie / 只认住宅出口：浏览器带不上，需要本机网关代取 */
  noDirect?: boolean;
  noDirectReason?: string;
  /** 封面 CDN 只认住宅出口：后端取不到时允许本机直连 */
  coverDirect?: boolean;
  /** 站点主页：图床防盗链要 Referer 时用它，而不是图床自己的域名 */
  referer?: string;
  /** 页面和媒体两套风控：取流建议走代理 */
  mediaProxy?: boolean;
  categories(): Promise<{ id: string; name: string }[]>;
  home(): Promise<PrivateHome>;
  category(slug: string, page: number): Promise<PrivateList>;
  search(keyword: string, page: number): Promise<PrivateList>;
  detail(id: string): Promise<PrivateDetail>;
  episode(id: string, number: number): Promise<PrivateStream>;
}
