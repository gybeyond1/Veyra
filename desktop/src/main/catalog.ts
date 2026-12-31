import fs from 'node:fs';
import path from 'node:path';
import type { CategoryPayload, HomePayload, SeriesDetail, SeriesCard, CommentItem, DanmakuItem, RelatedItem, CastInfo, CastWork } from '../shared/types';
import { serverModules } from './server-modules';
import { fetchText, requestJson } from './http';
import * as privateSource from './private/index';
import type { ContentSource } from './source';
import { playUrl, prepare } from './media';
import { session } from './session';
import { userDataDir } from './paths';
import { readSettings } from './store';
import { fixedCategories, mergeCategories, type CategoryOption } from '../shared/siteCategories';
import { coverProxyUrl } from './media';

/** 红果封面走本机 /cover/hongguo：本机取 HEIC 后用 ffmpeg 转 JPEG，绕开 Chromium 不支持 HEIC 的问题。全程不经过后端。 */
function proxyCover(url: string): string {
  return coverProxyUrl('hongguo', String(url || ''));
}

const SITE = 'https://hongguoduanju.com';

function toCard(raw: any): SeriesCard | null {
  if (!raw || !raw.id || !raw.title) return null;
  return {
    id: String(raw.id),
    title: String(raw.title),
    cover: proxyCover(String(raw.cover || '')),
    description: String(raw.description || ''),
    badge: raw.upcoming ? '待上线' : (raw.badge ? String(raw.badge) : ''),
    upcoming: Boolean(raw.upcoming),
    episodeCount: Number(raw.episodeCount) || 0,
    tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [],
    type: raw.type ? String(raw.type) : '',
    seasonIndex: Number(raw.seasonIndex) || 0,
    albumId: raw.albumId != null ? String(raw.albumId) : '',
    episodeLabel: raw.episodeLabel ? String(raw.episodeLabel) : '',
    schedulePublishTime: Number(raw.schedulePublishTime) || 0,
    subInfo: raw.subInfo ? String(raw.subInfo) : '',
    subscribeNum: Number(raw.subscribeNum) || 0,
  };
}

function toCards(list: any): SeriesCard[] {
  return (Array.isArray(list) ? list : []).map(toCard).filter(Boolean) as SeriesCard[];
}

/** 未上线项上游 video_data 为空、根本不给封面；同系列已上线季有封面，
 *  按标题最长公共前缀借一张（与后端 cgFillMissingCovers / 安卓 HongguoSearch 同策略）。
 *  只借同系列（公共前缀够长），借不到保持空、前端显示首字占位，不乱配图。
 *  注意：桌面搜索走本地 hongguo-content.js，本层只能在已返回的结果内借，
 *  拿不到被本地搜索标题过滤掉的 donor（搜全名只有未上线项命中时可能借不到）。 */
function seasonBase(title: string): string {
  const m = /第\s*[0-9零〇一二两兩三四五六七八九十百]+\s*[季部][\p{P}\s]*$/u.exec(title);
  if (!m) return title;
  const base = title.slice(0, m.index).replace(/[\p{P}\s]+$/u, '').trim();
  return base || title;
}

function fillMissingCovers(cards: SeriesCard[]): SeriesCard[] {
  const loose = (t: string) => [...String(t || '').replace(/\s+/g, '').toLowerCase()];
  for (const card of cards) {
    if (card.cover) continue;
    const title = loose(card.title);
    if (title.length < 4) continue;
    const base = loose(seasonBase(card.title)).length;
    let bestScore = 0;
    let bestCover = '';
    for (const donor of cards) {
      if (!donor.cover || donor.id === card.id) continue;
      const dt = loose(donor.title);
      let n = 0;
      while (n < title.length && n < dt.length && title[n] === dt[n]) n++;
      const dbase = loose(seasonBase(donor.title)).length;
      if (n < 6 && n < Math.min(base, dbase)) continue;
      let score = n * 10;
      if (!donor.upcoming) score += 5;
      if ((donor.episodeCount || 0) > 0) score += 3;
      if (score > bestScore) { bestScore = score; bestCover = donor.cover; }
    }
    if (bestCover) card.cover = bestCover;
  }
  return cards;
}

/** 搜索结果去重（展示层）：同 id 或同标题键只留一条，位置取首次出现，
 *  可播的替代待上线的（同一季既有预约占位 id 又有已上线 id 时只显可播那条）。
 *  标题键：有季号（seasonIndex 字段优先，其次标题「第N季/部/期/篇」）=
 *  归一(剥季号后的 seasonBase) + 季号；无季号 = 归一全名。
 *  归一 = 小写 + 去标点/空白/符号，只留文字与数字。 */
const DEDUP_CN_DIGIT: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 兩: 2, 三: 3, 四: 4, 五: 5,
  六: 6, 七: 7, 八: 8, 九: 9,
};
function dedupCnNumber(raw: string): number {
  if (/^\d+$/.test(raw)) return Number(raw);
  let total = 0;
  let current = 0;
  for (const c of raw) {
    if (DEDUP_CN_DIGIT[c] != null) { current = DEDUP_CN_DIGIT[c]; continue; }
    if (c === '十') { total += (current || 1) * 10; current = 0; continue; }
    if (c === '百') { total += (current || 1) * 100; current = 0; continue; }
    return 0;
  }
  return total + current;
}
function dedupNormalize(title: string): string {
  return String(title || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}
function dedupTitleKey(card: SeriesCard): string {
  const title = String(card.title || '');
  const match = /第\s*([0-9]+|[零〇一二两兩三四五六七八九十百]+)\s*[季部期篇]/.exec(title);
  const titleSeason = match ? dedupCnNumber(match[1]) : 0;
  const season = Number(card.seasonIndex) > 0 ? Number(card.seasonIndex) : titleSeason;
  if (season > 0) {
    const base = dedupNormalize(match ? title.replace(match[0], '') : title);
    if (base) return `${base}#${season}`;
  }
  const full = dedupNormalize(title);
  return full || `id:${card.id}`;
}
function dedupPlayableScore(card: SeriesCard): number {
  if (card.upcoming || String(card.badge || '').includes('待上线')) return 0;
  return Number(card.episodeCount) > 0 ? 2 : 1;
}
function dedupeSearchCards(cards: SeriesCard[]): SeriesCard[] {
  const out: SeriesCard[] = [];
  const slotByKey = new Map<string, number>();
  const slotById = new Map<string, number>();
  for (const card of cards) {
    const key = dedupTitleKey(card);
    const slot = slotByKey.has(key) ? slotByKey.get(key)
      : (card.id && slotById.has(card.id) ? slotById.get(card.id) : undefined);
    if (slot != null) {
      if (dedupPlayableScore(card) > dedupPlayableScore(out[slot])) {
        // 可播替代待上线时，排期/季号等预约字段别跟着丢
        const prev = out[slot];
        for (const k of ['schedulePublishTime', 'subInfo', 'subscribeNum', 'seasonIndex', 'albumId', 'episodeLabel'] as const) {
          if (!card[k] && prev[k]) (card as any)[k] = prev[k];
        }
        out[slot] = card;
        slotByKey.set(key, slot);
        if (card.id) slotById.set(card.id, slot);
      } else {
        const keep = out[slot];
        for (const k of ['schedulePublishTime', 'subInfo', 'subscribeNum', 'seasonIndex', 'albumId', 'episodeLabel'] as const) {
          if (!keep[k] && card[k]) (keep as any)[k] = card[k];
        }
      }
      continue;
    }
    slotByKey.set(key, out.length);
    if (card.id) slotById.set(card.id, out.length);
    out.push(card);
  }
  return out;
}

/* ---------------- 本地缓存（stale-while-revalidate） ----------------
 * 私密源解析一次要好几秒（还要经后端转发），每次进首页都从零加载、整屏骨架屏，
 * 体感非常差。这里把上一次的结果落盘：进来先立刻用缓存渲染，
 * 新数据回来且确实有变化时再整体替换；拉取失败就继续用旧的。
 */
const CACHE_TTL = 12 * 3600 * 1000;

function cachePath(key: string): string {
  const dir = path.join(userDataDir, 'catalog-cache');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${key.replace(/[^A-Za-z0-9:_-]/g, '_').slice(0, 80)}.json`);
}

function writeCache(key: string, payload: unknown): void {
  try {
    fs.writeFileSync(cachePath(key), JSON.stringify({ at: Date.now(), payload }));
  } catch {
    /* 缓存写不进去不影响主流程 */
  }
}

function readCache<T>(key: string): T | null {
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath(key), 'utf8')) as { at: number; payload: T };
    if (!raw || Date.now() - Number(raw.at || 0) > CACHE_TTL) return null;
    return raw.payload;
  } catch {
    return null;
  }
}

/** 缓存按「公开/私密 + 具体私密源 + 网络模式」分区：换源/切三态后不能还显示上一份片单
 *  （后端转发时缓存的卡片在仅直连下照样铺出来，就是旧卡片残存的一种）。 */
function scope(source: ContentSource): string {
  return source === 'huangguo' ? `huangguo:${privateSource.currentSite()}:${privateSource.netMode()}` : source;
}

export function cachedHome(source: ContentSource): HomePayload | null {
  return readCache<HomePayload>(`home:${scope(source)}`);
}

export function cachedCategory(source: ContentSource, params: { type?: string; slug?: string; page?: number }): CategoryPayload | null {
  const page = Math.min(100, Math.max(1, Number(params.page) || 1));
  return readCache<CategoryPayload>(`cat:${scope(source)}:${params.type || 'all'}:${params.slug || ''}:${page}`);
}

export function cachedDetail(source: ContentSource, id: string): SeriesDetail | null {
  return readCache<SeriesDetail>(`detail:${scope(source)}:${id}`);
}

export async function home(source: ContentSource): Promise<HomePayload> {
  // 私密模式：严格按三态选路（见 private/index.ts），具体源由设置里的 privateSite 决定。
  // 缓存键在请求前定死：请求途中用户切源/切模式，旧结果不能写进新源的缓存分区。
  const homeScope = scope(source);
  if (source === 'huangguo') {
    const payload = await privateSource.home();
    writeCache(`home:${homeScope}`, payload);
    return payload;
  }
  const data = await serverModules().content.home();
  const payload = {
    slides: toCards(data?.slides || data?.items),
    homepageRecommend: toCards(data?.homepageRecommend || data?.recommend?.items),
    homepageNewest: toCards(data?.homepageNewest || data?.newest?.items),
  };
  writeCache(`home:${homeScope}`, payload);
  return payload;
}

export async function category(
  source: ContentSource,
  params: { type?: string; slug?: string; page?: number },
): Promise<CategoryPayload> {
  const page = Math.min(100, Math.max(1, Number(params.page) || 1));
  const kind = params.type || 'all'; // all=短剧+漫剧混合；不能降级成 short
  const cacheKey = `cat:${scope(source)}:${kind}:${params.slug || ''}:${page}`;
  if (source === 'huangguo') {
    const payload = await privateSource.category(params.slug || '', page);
    writeCache(cacheKey, payload);
    return payload;
  }
  const query = { type: kind === 'comic' ? 'comic' : kind === 'short' ? 'short' : 'all', slug: params.slug || '', page };
  const data = await serverModules().content.category(query);
  const items = toCards(data?.items);
  const payload = {
    items,
    title: data?.title ? String(data.title) : '',
    total: Number(data?.total) || 0,
    page,
    hasMore: items.length >= 20,
  };
  writeCache(cacheKey, payload);
  return payload;
}

/* ---------------- 分类清单 ----------------
 * 分类按钮不该跟内容一起等：静态表立刻给，接口结果落盘后下次直接合并进来。
 * 缓存键按「具体源」分区（私密模式下是 huangguo:dsd 这种），换源不会串。
 */
function categoryScope(source: ContentSource): string {
  return source === 'huangguo' ? privateSource.currentSite() : source;
}

export function categories(source: ContentSource): { items: CategoryOption[]; site: string } {
  const site = categoryScope(source);
  const cached = readCache<CategoryOption[]>(`cats:${site}`) || [];
  return { items: mergeCategories(fixedCategories(site), cached), site };
}

/**
 * 后台补一次真实分类。
 * 红果的 tags 是题材（第二维），跟「全部 / 短剧 / 漫剧」不是一回事，
 * 单独放 genres 里返回，界面上另起一组；私密源的分类就一套，genres 恒为空。
 */
export async function refreshCategories(
  source: ContentSource,
): Promise<{ items: CategoryOption[]; genres: CategoryOption[]; site: string }> {
  const site = categoryScope(source);
  const fixed = fixedCategories(site);
  try {
    const { items } = await tags(source);
    const rows: CategoryOption[] = items
      .filter((item) => item.name && item.slug)
      .map((item) => ({ slug: item.slug, name: item.name }));
    if (source === 'hongguo') {
      writeCache(`genres:${site}`, rows);
      const cachedGenres = readCache<CategoryOption[]>(`genres:${site}`) || rows;
      return { items: fixed, genres: cachedGenres, site };
    }
    writeCache(`cats:${site}`, rows);
    return { items: mergeCategories(fixed, rows), genres: [], site };
  } catch {
    /* 拉不到就用本地表 —— 分类按钮本来就不该因为网络失败变空 */
    const base = categories(source);
    return { items: base.items, genres: readCache<CategoryOption[]>(`genres:${site}`) || [], site };
  }
}

/** 进页面时同步拿一次：分类表 + 上次缓存的题材（红果才有） */
export function cachedGenres(source: ContentSource): CategoryOption[] {
  return readCache<CategoryOption[]>(`genres:${categoryScope(source)}`) || [];
}

export async function tags(source: ContentSource): Promise<{ items: { name: string; slug: string; type: string }[] }> {
  // 私密模式的分类树由源自己给（黄果旧版是 tab、帝果是 /vod/type、接口型源是 categories）
  if (source === 'huangguo') return privateSource.tags();
  const data = await serverModules().content.tags();
  const items = (Array.isArray(data?.items) ? data.items : [])
    .map((item: any) => ({
      name: String(item?.name || ''),
      slug: String(item?.slug || item?.key || ''),
      type: String(item?.type || 'short'),
    }))
    .filter((item: { name: string; slug: string }) => item.name && item.slug);
  return { items };
}

export async function search(source: ContentSource, q: string): Promise<{ items: SeriesCard[] }> {
  const keyword = String(q || '').trim();
  if (!keyword) return { items: [] };
  if (source === 'huangguo') {
    const result = await privateSource.search(keyword);
    return { items: dedupeSearchCards(result.items || []) };
  }
  const data = await serverModules().content.search(keyword);
  const cards = dedupeSearchCards(toCards(data?.items));
  // 未上线项联想行无封面，但 video_detail 有本剧真实封面：先补本剧封面，
  // 借同系列封面只作拿不到时的兜底，不得张冠李戴。
  await Promise.all(cards.filter((c) => !c.cover).map(async (c) => {
    try {
      const info = await (serverModules().hgApp as any).seriesInfo?.(c.id);
      if (info?.cover) c.cover = proxyCover(String(info.cover));
    } catch { /* 拿不到走借封面兜底 */ }
  }));
  return { items: fillMissingCovers(cards) };
}

/** 输入联想：公开红果源走 suggestion 单接口（~0.1s），只回精简候选；
 *  私密源没有联想接口，返回空让前端不弹面板，用户输入完回车仍走完整搜索。 */
export async function suggest(source: ContentSource, q: string): Promise<{ items: SeriesCard[] }> {
  const keyword = String(q || '').trim();
  if (!keyword || source === 'huangguo') return { items: [] };
  const data = await serverModules().content.searchSuggest(keyword);
  return { items: fillMissingCovers(dedupeSearchCards(toCards(data?.items))) };
}

/** 详情页数据里若带 subscribe_items/排期字段，抽出来给预约透传；没有就全零。 */
function detailSchedule(page: any, video: any, loader: any): {
  schedulePublishTime: number; subInfo: string; subscribeNum: number;
} {
  try {
    const fn = (serverModules().contentModule as any).scheduleFromContainer;
    if (typeof fn !== 'function') return { schedulePublishTime: 0, subInfo: '', subscribeNum: 0 };
    const out = { schedulePublishTime: 0, subInfo: '', subscribeNum: 0 };
    for (const c of [page, video, loader]) {
      const got = fn(c);
      if (!out.schedulePublishTime && got?.schedulePublishTime) out.schedulePublishTime = Number(got.schedulePublishTime) || 0;
      if (!out.subInfo && got?.subInfo) out.subInfo = String(got.subInfo);
      if (!out.subscribeNum && got?.subscribeNum) out.subscribeNum = Number(got.subscribeNum) || 0;
    }
    return out;
  } catch {
    return { schedulePublishTime: 0, subInfo: '', subscribeNum: 0 };
  }
}

export async function detail(source: ContentSource, id: string): Promise<SeriesDetail> {
  const seriesId = String(id || '').trim();
  if (!seriesId) throw new Error('缺少剧集 id');
  if (source === 'huangguo') {
    const detailScope = scope(source);
    const payload = await privateSource.detail(seriesId);
    writeCache(`detail:${detailScope}:${id}`, payload);
    return payload;
  }

  const { contentModule } = serverModules();
  /* 详情页 2026-11 起只认 query 形式；/detail/<id> 一律 404。 */
  const html = await fetchText(`${SITE}/detail?series_id=${encodeURIComponent(seriesId)}`, 12000, undefined, true);

  let loader: any = {};
  try {
    loader = contentModule.extractRouterData(html).loaderData || {};
  } catch (error) {
    console.warn('[catalog.detail] 网页结构解析失败，改走 App 接口', (error as Error).message);
  }

  const page = loader.detail_page || loader.detailPage || {};
  const video = page.video_data || loader.video_data || {};
  const rawEpisodes: any[] = page.episode_list || loader.episode_list || [];

  let vids = rawEpisodes.map((ep) => String(ep?.vid || ep?.video_id || '')).filter(Boolean);
  if (vids.length <= 3) {
    /* 网页版只收录部分片源，UGC 合集和待播剧在网页详情里是空壳。
       本地优先：用内置 v5 签名直连 App 的 video_detail 拿分集（关掉后端也能列出来）。
       失败再退回后端 /api/web/hongguo/detail。 */
    const localFirst = readSettings().playbackLocal !== false;
    let localDone = false;
    if (localFirst) {
      try {
        const local = await serverModules().local.episodeVids(seriesId);
        if (local && Array.isArray(local.vids) && local.vids.length) {
          vids = local.vids.map((v: unknown) => String(v));
          localDone = true;
          if (!page.series_title && local.title) (page as any).series_title = local.title;
          if (!page.series_cover && local.cover) (page as any).series_cover = local.cover;
        }
      } catch (error) {
        console.warn('[catalog.detail] 本地 v5 分集失败', (error as Error).message);
      }
    }
    if (!localDone) {
      try {
        const current = session();
        if (current?.server) {
          const detail = await requestJson<{ vids?: string[]; raw?: any; album?: boolean; unavailable?: boolean }>(
            current.server,
            `/api/web/hongguo/detail?id=${encodeURIComponent(seriesId)}`,
            { timeoutMs: 30000 },
          );
          if (Array.isArray(detail?.vids)) vids = detail.vids.map((v: unknown) => String(v));
          if (detail?.raw) {
            const remote = detail.raw.detail_page || detail.raw.detailPage || {};
            const info = remote.seriesDetail || {};
            if (!page.series_title && info.series_name) (page as any).series_title = info.series_name;
            if (!page.series_cover && info.series_cover) (page as any).series_cover = info.series_cover;
          }
        }
      } catch (error) {
        console.warn('[catalog.detail] 后端兜底失败', (error as Error).message);
      }
    }
  }

  const episodes: number[] = rawEpisodes.length >= vids.length && rawEpisodes.length
    ? rawEpisodes.map((ep, index) => Number(ep?.number || ep?.index || index + 1))
    : vids.map((_, index) => index + 1);

  // 红果封面走本机代理（本机取 HEIC → ffmpeg 转 JPEG → 发给浏览器）；关掉后端也能显示。
  // 若这次没拿到封面，退回上次成功解析过的封面；缓存里已是代理地址，不再二次代理。
  const coverRaw = String(page.series_cover || video.series_cover || '');
  let cover = coverRaw.startsWith('http') ? proxyCover(coverRaw) : coverRaw;
  if (!cover) {
    const prior = readCache<SeriesDetail>(`detail:${source}:${id}`);
    if (prior?.cover) cover = prior.cover;
  }
  const payload: SeriesDetail = {
    id: seriesId,
    title: String(page.series_title || video.series_title || page.title || ''),
    cover,
    // 红果详情简介字段名几经变动：series_intro / description / intro / series_desc 都出现过。
    // 只认 series_intro 会让大量剧显示「暂无简介」，多兜底几个字段。
    description: String(
      page.series_intro || video.series_intro ||
      page.description || video.description ||
      page.intro || video.intro ||
      page.series_desc || video.series_desc || ''
    ),
    score: String(page.score || video.score || ''),
    episodeLabel: episodes.length ? `全 ${episodes.length} 集` : '',
    episodes,
    vids,
    tags: Array.isArray(video.category_list) ? video.category_list.map(String) : [],
    seasonIndex: Number(page.season_index ?? page.seasonIndex
      ?? video.season_index ?? video.seasonIndex) || 0,
    albumId: String(page.album_id ?? page.albumId
      ?? video.album_id ?? video.albumId ?? ''),
    ...detailSchedule(page, video, loader),
  };
  writeCache(`detail:${source}:${id}`, payload);
  return payload;
}

/**
 * 播放地址：统一交给本机媒体服务。
 *
 * CENC 加密的集不再等整集解密落盘 —— 返回 kind='stream' 和远端直链 + 密钥，
 * 内置播放器走本机 `/rg/…&stream=1`（ffmpeg 边下边解出 fragmented mp4），
 * 有 mpv 的话渲染层会直接用 decrypt 里的地址交给 mpv（可拖动）。
 * hevcOk 由渲染层告诉主进程（这台机器的 Chromium 能不能直接解 H.265）。
 */
export async function play(
  source: ContentSource,
  id: string,
  episode: number,
  hevcOk = false,
): Promise<{ url: string; kind: 'hls' | 'file' | 'stream'; decrypt?: { url: string; key: string } }> {
  if (!id) throw new Error('缺少剧集 id');
  const number = Math.max(1, Number(episode) || 1);
  // 私密模式：严格按三态选路，结果收口到本机媒体服务（127.0.0.1）
  if (source === 'huangguo') return privateSource.play(id, number);
  const needH264 = !hevcOk;
  const prepared = await prepare(source, id, number, needH264);
  const url = playUrl(source, id, number, needH264, prepared.kind === 'stream');
  return { url, kind: prepared.kind, decrypt: prepared.enc };
}

/* ---------------- 红果评论 / 弹幕：本地签名优先，后端兜底 ----------------
 * 与取流同源：桌面端自带签名链（hongguo-local.js），关掉后端也能看评论弹幕。
 * 只有本地这条彻底失败、且配置了后端时才走后端，失败都返回空列表，绝不阻断播放。
 */
export async function comments(seriesId: string, vid: string, cursor = ''): Promise<{
  items: CommentItem[]; nextCursor: string; hasMore: boolean; total: number;
}> {
  const empty = { items: [] as CommentItem[], nextCursor: '', hasMore: false, total: 0 };
  let firstError = '';
  try {
    const local = await serverModules().local.comments(seriesId, vid, cursor);
    if (local) return local;
  } catch (e) { firstError = (e as Error)?.message || '本地签名失败'; }
  const current = session();
  if (!current?.server) {
    // 没有后端兜底，把本地的真实原因抛给 UI，别让人对着空列表猜
    throw new Error(`本机取数失败${firstError ? `（${firstError}）` : ''}，且未配置后端`);
  }
  try {
    const q = `series=${encodeURIComponent(seriesId)}&episode=${encodeURIComponent(vid)}&cursor=${encodeURIComponent(cursor)}`;
    return await requestJson<typeof empty>(current.server, `/api/web/hongguo/comments?${q}`, { timeoutMs: 20000 });
  } catch (e) {
    throw new Error(`本机${firstError ? `（${firstError}）` : '失败'}、后端也失败：${(e as Error)?.message || '网络错误'}`);
  }
}

export async function danmaku(seriesId: string, vid: string, start: number, duration: number): Promise<{
  items: DanmakuItem[]; nextMS: number; durationMS: number;
}> {
  const empty = { items: [] as DanmakuItem[], nextMS: duration, durationMS: duration };
  let firstError = '';
  try {
    const local = await serverModules().local.danmaku(seriesId, vid, start, duration);
    if (local) return local;
  } catch (e) { firstError = (e as Error)?.message || '本地签名失败'; }
  const current = session();
  if (!current?.server) {
    throw new Error(`本机取数失败${firstError ? `（${firstError}）` : ''}，且未配置后端`);
  }
  try {
    const q = `series=${encodeURIComponent(seriesId)}&episode=${encodeURIComponent(vid)}&start=${Math.floor(start)}&duration=${Math.floor(duration)}`;
    return await requestJson<typeof empty>(current.server, `/api/web/hongguo/danmaku?${q}`, { timeoutMs: 20000 });
  } catch (e) {
    throw new Error(`本机${firstError ? `（${firstError}）` : '失败'}、后端也失败：${(e as Error)?.message || '网络错误'}`);
  }
}

/* ---------------- 相关作品：本地签名，对齐手机端逻辑 ---------------- */
/** 相关作品列表，失败返回空（不阻塞详情页）。出品方走 cast（duty==='出品方'），
 *  旧 producer/producerWorks 接口已废弃不再调用。 */
export async function related(id: string): Promise<RelatedItem[]> {
  try {
    const items = await serverModules().local.related(id);
    return Array.isArray(items) ? items : [];
  } catch { return []; }
}

/** 演员表：真人剧走 video_detail.celebrities，漫剧走 celebrity/list?list_type=3；失败返回空 */
export async function cast(id: string): Promise<CastInfo> {
  try {
    const r = await serverModules().local.cast(id);
    const actors = Array.isArray(r?.actors) ? r.actors : [];
    // 真人剧头像是带签名的 HEIC，Chromium 解不了：跟封面一样走本机 ffmpeg 转 JPEG 代理。
    for (const a of actors) {
      if (a && typeof a.avatar === 'string' && a.avatar) a.avatar = proxyCover(a.avatar);
    }
    return { contentType: Number(r?.contentType || 0), actors };
  } catch { return { contentType: 0, actors: [] }; }
}
/** 演员参演作品：漫剧用 uid，真人剧用 encId；失败返回空 */
export async function castWorks(uid: string, encId: string): Promise<CastWork[]> {
  try {
    const r = await serverModules().local.castWorks(uid, encId);
    return Array.isArray(r) ? r : [];
  } catch { return []; }
}
