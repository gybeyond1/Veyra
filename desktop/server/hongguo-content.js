'use strict';

/** 与 Android ContentRepository/HongguoGenres/ComicRank 对齐的红果公开内容解析。 */
const SITE = 'https://hongguoduanju.com';

/* 轻量联想缓存：输入阶段每敲一个字母调一次，60s 内重复前缀直接命中。 */
const suggestCache = new Map();
const SUGGEST_TTL_MS = 60 * 1000;
const SUGGEST_MAX = 200;


/* 上游 id 是 19 位数字，超过 JS 安全整数（2^53≈9.007e15）：JSON.parse 会先丢精度，
   之后再 String() 也救不回来，相关作品/详情就会打开错剧。解析上游 JSON 前，
   把字符串外的 ≥16 位整数 token 加引号转字符串，id 全链路以字符串传输。
   时间戳 13 位、集数/计数等小整数不受影响。 */
function parseJsonPreservingIds(text) {
  const src = String(text == null ? '' : text);
  let out = '', quoted = false, escaped = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quoted = false;
      continue;
    }
    if (ch === '"') { quoted = true; out += ch; continue; }
    if (ch >= '0' && ch <= '9') {
      let j = i;
      while (j < src.length && src[j] >= '0' && src[j] <= '9') j++;
      const digits = src.slice(i, j);
      const prev = out.replace(/\s+$/, '').slice(-1);
      const next = src[j] || '';
      const isIntegerToken = digits.length >= 16 && next !== '.' && next !== 'e' && next !== 'E'
        && (prev === ':' || prev === '[' || prev === ',' || prev === '{' || prev === '');
      out += isIntegerToken ? '"' + digits + '"' : digits;
      i = j - 1;
      continue;
    }
    out += ch;
  }
  return JSON.parse(out);
}

function extractRouterData(html) {
  const marker = html.indexOf('_ROUTER_DATA');
  if (marker < 0) throw new Error('页面没有内容数据');
  const first = html.indexOf('{', marker);
  if (first < 0) throw new Error('页面数据格式错误');
  let depth = 0, quoted = false, escaped = false;
  for (let i = first; i < html.length; i++) {
    const ch = html[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quoted = false;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) return parseJsonPreservingIds(html.substring(first, i + 1));
    }
  }
  throw new Error('页面数据不完整');
}

function cleanUrl(value) {
  return String(value || '').replace(/\\\//g, '/').replace(/\\u002F/gi, '/')
    .replace(/\\u0026/gi, '&').replace(/&amp;/g, '&');
}

function text(value) { return String(value == null ? '' : value).trim(); }
function pageNumber(value) {
  const page = Number(value == null || value === '' ? 1 : value);
  if (!Number.isInteger(page) || page < 1 || page > 100) {
    const error = new Error('页码必须是 1–100 的整数'); error.statusCode = 400; throw error;
  }
  return page;
}

function normalizeType(value) {
  const type = text(value || 'short').toLowerCase();
  // all = 短剧 + 漫剧一起按排名显示（对齐手机端热播榜：两个榜按名次交错合并）。
  if (type !== 'short' && type !== 'comic' && type !== 'all') {
    const error = new Error('type 必须是 short、comic 或 all'); error.statusCode = 400; throw error;
  }
  return type;
}

function normalizeQuery(query) {
  let type = query.type;
  let slug = text(query.slug);
  // 旧 WebUI 的 tab=slug 仅表示短剧题材；tab=1 是短剧精选。
  if (!slug && query.tab && String(query.tab) !== '1') { type = 'short'; slug = text(query.tab); }
  const namespaced = slug.match(/^(short|comic):(.+)$/);
  if (namespaced) { type = namespaced[1]; slug = namespaced[2]; }
  type = normalizeType(type);
  if (slug && !/^[a-z0-9-]{1,80}$/.test(slug)) {
    const error = new Error('无效题材 slug'); error.statusCode = 400; throw error;
  }
  return { type, slug, page: pageNumber(query.page) };
}

function categoryUrl(query) {
  const { type, slug, page } = normalizeQuery(query);
  let url;
  if (slug) {
    const route = type === 'comic' ? 'comic-drama' : 'real-drama';
    url = `${SITE}/category/${route}/${encodeURIComponent(slug)}`;
  } else if (type === 'comic') {
    url = `${SITE}/rank/hot-comic-drama`;
  } else {
    // short 与 all 都落到短剧精选；all 的两路合并由 category() 单独处理。
    url = `${SITE}/category?tab=1&sort_type=1`;
  }
  if (type === 'comic' && !slug) return `${url}?page=${page}`;
  if (page > 1) return `${url}${url.includes('?') ? '&' : '?'}page=${page}`;
  return url;
}

function tagTextList(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 5).map(item => typeof item === 'object' ? text(item && item.name) : text(item)).filter(Boolean);
}

function parseSeriesCard(input) {
  const o = input && input.video_data && typeof input.video_data === 'object' ? input.video_data : (input || {});
  const info = o.series_episode_info || {};
  const count = Number(o.episode_cnt != null ? o.episode_cnt : info.episode_cnt) || 0;
  const tags = tagTextList(o.tags || o.category_list);
  return {
    id: text(o.series_id || o.id), title: text(o.series_name || o.series_title || o.title || (input && input.name)),
    cover: cleanUrl(o.series_cover || o.cover || o.horizontal_cover || o.vertical_cover),
    description: text(o.series_intro || o.description),
    badge: text(o.episode_right_text) || (count > 0 ? `全 ${count} 集` : text(o.badge)),
    score: text(o.score || o.heatText), tags,
  };
}

function validItems(rows, mapper) {
  const seen = new Set(), items = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const item = mapper(row);
    if (!/^\d{1,30}$/.test(item.id) || !item.title || seen.has(item.id)) continue;
    seen.add(item.id); items.push(item);
  }
  return items;
}

function routerSection(html) {
  const loader = extractRouterData(html).loaderData || {};
  const preferred = loader.category_page || loader.category_$;
  if (preferred && Array.isArray(preferred.recommendList)) return preferred;
  for (const section of Object.values(loader)) {
    if (section && Array.isArray(section.recommendList)) return section;
    if (section && section.categoryData && Array.isArray(section.categoryData.recommendList)) return section.categoryData;
  }
  throw new Error('页面数据结构已变化');
}

function parseTags(section, type) {
  const seen = new Set(), items = [];
  for (const row of section.selectorList || []) {
    if (String(row.row_id) !== '1') continue;
    for (const entry of row.items || []) {
      // 站方给的 selector_item_id 本身可能已经带 short:/comic: 前缀（实测已带）。
      // 直接再加一遍会变成 short:short:romance，normalizeQuery 只拆一层，
      // 剩下的 slug 含冒号过不了校验，点分类就是「无效题材 slug」。
      const slug = text(entry.selector_item_id).replace(/^(short|comic):/, '');
      const name = text(entry.show_name);
      const ids = entry.category_json_ids;
      if (!/^[a-z0-9-]{1,80}$/.test(slug) || !name || !Array.isArray(ids) || !ids.length || seen.has(slug)) continue;
      seen.add(slug); items.push({ slug: `${type}:${slug}`, name, group: type });
    }
  }
  return items;
}

function parseNext(section, page, count) {
  const pagination = section.pagination || {};
  const actual = Number(pagination.pageNum == null ? page : pagination.pageNum);
  if (actual !== page) throw new Error('分类分页未正确返回');
  const last = Math.min(100, Number(pagination.totalPages == null ? page : pagination.totalPages) || page);
  return count > 0 && page < last ? page + 1 : null;
}

function parseCategory(html, query) {
  const normalized = normalizeQuery(query);
  if (normalized.type === 'comic' && !normalized.slug) return parseComicRank(html, normalized);
  const section = routerSection(html);
  const items = validItems(section.recommendList, parseSeriesCard);
  return {
    items, type: normalized.type, slug: normalized.slug, page: normalized.page,
    nextPage: parseNext(section, normalized.page, items.length),
    tabs: parseTags(section, normalized.type),
  };
}

function decodeAttribute(value) {
  return String(value || '').replace(/&quot;/g, '"').replace(/&#34;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}
function attr(tag, name) {
  const match = tag.match(new RegExp('\\s' + name + '="([^"]*)"', 'i')) || tag.match(new RegExp("\\s" + name + "='([^']*)'", 'i'));
  return match ? decodeAttribute(match[1]) : '';
}
function decodeJson(value) { return typeof value === 'string' ? parseJsonPreservingIds(value) : value; }

/** 把榜单接口的 payload 变成分类页结构；两处入口（新 content / 旧 script）共用。 */
function comicRankPayload(payload, page) {
  if (!payload || typeof payload !== 'object') throw new Error('漫剧榜单格式已变化');
  if (payload.isSuccess === false) throw new Error('漫剧榜单暂不可用');
  if (!Array.isArray(payload.rankList)) throw new Error('漫剧榜单格式已变化');
  const pagination = payload.pagination || {};
  const totalPages = Number(pagination.totalPages) || 0;
  if (totalPages < 1 || Number(pagination.pageNum == null ? page : pagination.pageNum) !== page) throw new Error('漫剧分页信息异常');
  const items = validItems(payload.rankList, row => {
    const count = Number(row.episodeCount != null ? row.episodeCount : (row.episodeVids || []).length) || 0;
    return {
      id: text(row.seriesId || row.id), title: text(row.title), cover: cleanUrl(row.cover),
      description: text(row.description), badge: count > 0 ? `全 ${count} 集` : text(row.heatText),
      score: text(row.heatText), tags: tagTextList(row.tags), rank: Number(row.rank) || null,
    };
  });
  return { items, type: 'comic', slug: '', page, nextPage: items.length && page < Math.min(totalPages, 100) ? page + 1 : null, tabs: [] };
}

function parseComicRank(html, normalized) {
  const { page } = normalized;
  /* 老页面没有 _ROUTER_DATA（只剩 script 兜底），别让取路由数据这一步把整页判死。 */
  let route = {};
  try { route = (extractRouterData(html).loaderData || {})['rank_hot-comic-drama/page'] || {}; } catch { route = {}; }

  /* 2026-11 站方改版：榜单数据直接挂在 _ROUTER_DATA 的 route.content 上，
     script 里的 data-fn-args 变成 ["rank_hot-comic-drama/page", []]（空数组）。
     老代码只认 script，于是每页都掉到最后那句「延期数据尚未解析，请重试」——
     手机端看不出这个问题，因为它压根不解析这个页面（走的是题材流）。 */
  if (route.content != null) {
    let payload = null;
    try { payload = decodeJson(route.content); } catch { payload = null; }
    if (payload && Array.isArray(payload.rankList)) return comicRankPayload(payload, page);
  }

  const scripts = html.match(/<script\b[^>]*>/gi) || [];
  for (const tag of scripts) {
    const name = attr(tag, 'data-fn-name');
    if (name !== 'r' && name !== 'mergeLoaderData') continue;
    let args;
    try { args = parseJsonPreservingIds(attr(tag, 'data-fn-args')); } catch { continue; }
    if (!Array.isArray(args) || args[0] !== 'rank_hot-comic-drama/page') continue;
    let raw;
    if (name === 'r' && args[1] === 'content') raw = args[2];
    else if (name === 'mergeLoaderData') {
      const cell = (args[1] || []).find(item => item && item.key === 'content' && item.routerDataFnName === 'p');
      raw = cell && cell.routerDataFnArgs && cell.routerDataFnArgs[0];
    }
    let payload;
    try { payload = decodeJson(raw); } catch { continue; }
    if (!payload || typeof payload !== 'object') continue;
    return comicRankPayload(payload, page);
  }
  // 上游已直接渲染卡片时，至少不能悄悄退回短剧接口。
  if (text(route.rankKey) !== 'comic' || Number(route.pageNum) !== page) throw new Error('页面没有漫剧榜单数据');
  throw new Error('漫剧榜单延期数据尚未解析，请重试');
}

/* ---------------- 搜索：与 APK HongguoSearch 同策略 ----------------
 * 单次 /api/search/result 只回 10 条，且常常只给"100 集版"。APK 的做法是：
 *   1) 剥离"第N季/部"后缀拿剧名主体；
 *   2) 联想接口 exhaustive 查询（主体、主体+第、主体+季、主体+第N季、主体：N季）合并；
 *   3) 搜索接口再按"主体第N季"穷举，把 341 集这类全集版并进来。
 * WebUI 之前只打一次搜索接口，所以"搜不全"。这里把同一套策略搬到服务端。 */
const CN_NUM = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
const SEASON_SUFFIX = /第\s*([0-9零〇一二两兩三四五六七八九十百]+)\s*[季部][\p{P}\s]*$/u;

function seasonBase(query) {
  const match = SEASON_SUFFIX.exec(query);
  if (!match) return query;
  let base = query.slice(0, match.index).trim();
  while (base) {
    const ch = base[base.length - 1];
    if (!/[\s\p{P}]/u.test(ch)) break;
    base = base.slice(0, -1).trim();
  }
  return base || query;
}

function loose(value) { return String(value == null ? '' : value).replace(/\s+/g, '').toLowerCase(); }

function suggestionQueries(base) {
  const queries = [base];
  if (base.length <= 8) queries.push(base + '第', base + '季');
  for (const n of CN_NUM) {
    if (base.length + n.length + 3 <= 12) queries.push(base + '第' + n + '季', base + '：' + n + '季');
  }
  /* 长剧名前沿探针（5/10/15/20 季）+ 特殊篇探针探明规模，更大季号结果驱动外推，
     与原生 HongguoSearch 同策略，不预设系列总季数。 */
  if (base.length > 9) {
    for (const t of probeTiers(15)) queries.push(base + '第' + chineseNumber(t) + '季');
    for (const w of SPECIAL_PROBES) queries.push(base + w);
  }
  return [...new Set(queries)];
}

const CN_DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
/* 通用中文数字解析：一~九、两、十、百组合，不设季数上限。 */
function cnNumber(raw) {
  const s = String(raw || '');
  if (/^\d+$/.test(s)) return Number(s);
  let total = 0, current = 0;
  for (const c of s) {
    if (CN_DIGIT[c] != null) { current = CN_DIGIT[c]; continue; }
    if (c === '十') { total += (current || 1) * 10; current = 0; continue; }
    if (c === '百') { total += (current || 1) * 100; current = 0; continue; }
    return 0;
  }
  return total + current;
}
function chineseNumber(n) {
  const d = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  if (n < 10) return d[n];
  if (n < 100) return (n / 10 < 2 ? '' : d[Math.floor(n / 10)]) + '十' + (n % 10 ? d[n % 10] : '');
  const rest = n % 100;
  return d[Math.floor(n / 100)] + '百' + (rest === 0 ? '' : (rest < 10 ? '零' + d[rest] : chineseNumber(rest)));
}
/* 探针熔断上限（防请求失控），非业务季数上限；档位按已见最大季号自适应外推。 */
const PROBE_SEASON_CAP = 200;
const SPECIAL_PROBES = ['番外', '外传', '前传', '特别篇'];
function probeTiers(maxSeason) {
  const tiers = [];
  for (let t = 5; t <= Math.min(maxSeason + 5, PROBE_SEASON_CAP); t += 5) tiers.push(t);
  return tiers;
}
function specialRemainder(rest) {
  if (!rest) return false;
  if (['番外', '外传', '前传', '特别', '续集', '终章', '完结'].some(w => rest.includes(w))) return true;
  return rest.length <= 10 && !rest.startsWith('之')
    && !/[篇传纪录]$/.test(rest);
}
function seasonNumber(title) {
  const match = SEASON_SUFFIX.exec(String(title || ''));
  return match ? cnNumber(match[1]) : 0;
}

/* 结果驱动补探针：短词本身不触发长名探针，但结果里会出现
 * 多个系列（主系列/各篇章子系列），各系列季数被联想 20 条窗口截断、
 * 番外/预约也不在内。看结果识别系列基名（同基名 ≥2 条且有显式季号），
 * 只对与查询词匹配、条数最多的前 4 个系列按其完整基名补季号+番外探针；
 * 无系列的普通短词不发任何额外请求。探针档位按已见最大季号收（≤max+5），
 * 已发过的查询不重复发；补完若最大季号长高，下一轮自然多一档（最多两轮）。 */
function seriesProbeQueries(items, needle, sent) {
  const groups = new Map();
  items.forEach((item, index) => {
    const base = seasonBase(item.title);
    if (!loose(base).includes(needle)) return;
    const season = seasonNumber(item.title);
    const group = groups.get(base) || { base, count: 0, explicit: 0, maxSeason: 0, first: index };
    group.count++;
    if (season > 0) { group.explicit++; group.maxSeason = Math.max(group.maxSeason, season); }
    groups.set(base, group);
  });
  const picked = [...groups.values()]
    .filter(group => group.count >= 2 && group.explicit >= 1)
    .sort((a, b) => b.count - a.count || a.first - b.first)
    .slice(0, 4);
  const queries = [];
  for (const group of picked) {
    for (const t of probeTiers(group.maxSeason)) queries.push(group.base + '第' + chineseNumber(t) + '季');
    for (const w of SPECIAL_PROBES) queries.push(group.base + w);
  }
  return {
    bases: picked.map(group => group.base),
    queries: [...new Set(queries)].filter(q => !sent.has(q)),
  };
}

function seasonVariants(base) {
  const variants = [];
  for (const n of CN_NUM) {
    if (base.length + n.length + 3 <= 12) variants.push(base + '第' + n + '季');
  }
  return variants;
}

function searchType(genre) {
  if (String(genre) === '203') return 'short';
  if (String(genre) === '205') return 'comic';
  return '';
}

/* ---------------- 预约排期（370 本地化） ----------------
 * 搜索响应 subscribe_items 与 multi-detail 的 schedule_publish_time
 * 都是「渠道 JSON」：可能是数字（秒/毫秒）、数字字符串、JSON 字符串，
 * 或 {"8662": <时间>, ...} 渠道映射——只取红果渠道 8662 那一份，
 * 没有 8662 不拿别的渠道时间冒充。统一归一成毫秒 epoch，取不到 0。 */
function parseScheduleTime(value) {
  if (value == null) return 0;
  if (typeof value === 'number' || (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim()))) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    if (n >= 1e11) return Math.floor(n); // 已是毫秒
    if (n >= 1e9) return Math.floor(n * 1000); // 秒
    return 0;
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return 0;
    if (s[0] === '{' || s[0] === '[') {
      try { return parseScheduleTime(parseJsonPreservingIds(s)); } catch { return 0; }
    }
    const parsed = Date.parse(s.replace(' ', 'T'));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  if (Array.isArray(value)) {
    const hit = value.find((v) => v && typeof v === 'object'
      && String(v.channel ?? v.aid ?? v.app_id ?? '') === '8662');
    if (hit) return parseScheduleTime(hit);
    for (const v of value) {
      const t = parseScheduleTime(v);
      if (t > 0) return t;
    }
    return 0;
  }
  if (typeof value === 'object') {
    if (value['8662'] != null) return parseScheduleTime(value['8662']);
    for (const k of ['schedule_publish_time', 'publish_time', 'schedule_time', 'time', 'timestamp', 'value']) {
      if (value[k] != null) {
        const t = parseScheduleTime(value[k]);
        if (t > 0) return t;
      }
    }
    return 0;
  }
  return 0;
}

function parseSubInfo(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'object') {
    for (const k of ['text', 'title', 'content', 'desc', 'description', 'sub_info', 'info']) {
      if (typeof value[k] === 'string' && value[k].trim()) return value[k].trim();
    }
  }
  return '';
}

function parseSubscribeNum(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  if (typeof value === 'string') {
    const s = value.trim().replace(/,/g, '');
    const m = /^([\d.]+)\s*(万|亿)?/.exec(s);
    if (!m) return 0;
    const base = Number(m[1]) || 0;
    const mult = m[2] === '万' ? 1e4 : m[2] === '亿' ? 1e8 : 1;
    return Math.floor(base * mult);
  }
  return 0;
}

/** 从一个容器对象里抽预约排期三件套：subscribe_items（数组/对象）、
 *  subscribe_info，或容器自身就带 schedule_publish_time。 */
function scheduleFromContainer(container) {
  const empty = { schedulePublishTime: 0, subInfo: '', subscribeNum: 0 };
  if (!container || typeof container !== 'object') return empty;
  const candidates = [];
  const push = (v) => {
    if (Array.isArray(v)) v.forEach((x) => x && typeof x === 'object' && candidates.push(x));
    else if (v && typeof v === 'object') candidates.push(v);
  };
  push(container.subscribe_items);
  push(container.subscribe_info);
  push(container.subscription);
  candidates.push(container);
  const out = { ...empty };
  for (const c of candidates) {
    if (!out.schedulePublishTime) {
      out.schedulePublishTime = parseScheduleTime(
        c.schedule_publish_time ?? c.schedulePublishTime ?? c.publish_time);
    }
    if (!out.subInfo) out.subInfo = parseSubInfo(c.sub_info ?? c.subInfo);
    if (!out.subscribeNum) {
      out.subscribeNum = parseSubscribeNum(
        c.subscribe_num ?? c.subscribeNum ?? c.sub_num ?? c.subscribe_count);
    }
    if (out.schedulePublishTime && out.subInfo && out.subscribeNum) break;
  }
  return out;
}

function searchItemFromRow(row, fallbackTitle) {
  const video = (row && row.video_data) || {};
  /* 联想接口的合集项（word_type=album）video_data 是空的，id 放在 keyword 里。
     这类就是 UGC 合集（个人上传的多集视频），不认它 Web 上就永远搜不到。 */
  const id = text(video.series_id) || text(row && row.keyword);
  if (!/^\d{1,30}$/.test(id)) return null;
  const title = text(video.series_title || (row && row.name) || fallbackTitle);
  if (!title) return null;
  const count = Number(video.episode_cnt) || 0;
  const album = String((row && row.word_type) || '') === 'album';
  /* 预约/番外：video_data 空、id 在 keyword 里（与原生同形态），标 upcoming 待上线。 */
  const upcoming = !album && !text(video.series_id);
  // 预约排期：subscribe_items 可能挂在行上也可能在 video_data 里，两处都认
  const schedRow = scheduleFromContainer(row);
  const schedVideo = scheduleFromContainer(video);
  const schedule = {
    schedulePublishTime: schedRow.schedulePublishTime || schedVideo.schedulePublishTime,
    subInfo: schedRow.subInfo || schedVideo.subInfo,
    subscribeNum: schedRow.subscribeNum || schedVideo.subscribeNum,
  };
  return {
    id, title, cover: cleanUrl(video.series_cover || video.cover || video.cover_url || video.series_cover_url
      || video.thumb_url || video.poster || video.image || video.cover_uri || video.thumb_uri
      || (video.cover && typeof video.cover === 'object' ? (video.cover.url || (Array.isArray(video.cover.url_list) ? video.cover.url_list[0] : '')) : '')),
    description: text(video.series_intro), type: searchType(video.genre),
    badge: text(video.episode_right_text) || (count > 0 ? `全 ${count} 集` : (album ? '合集' : (upcoming ? '待上线' : ''))),
    upcoming,
    episodeCount: count,
    tags: tagTextList(video.category_list || video.tags),
    seasonIndex: Number(video.season_index ?? video.seasonIndex ?? (row && row.season_index)) || 0,
    albumId: text(video.related_album_id || video.album_id || video.albumId),
    episodeLabel: text(video.episode_right_text) || (count > 0 ? `全 ${count} 集` : ''),
    ...schedule,
  };
}

/** 并发闸门：上游对同一 IP 的并发有限，一次搜索最多 6 个请求同时飞。 */
async function runLimited(tasks, limit) {
  const results = new Array(tasks.length);
  let next = 0;
  async function worker() {
    while (next < tasks.length) {
      const index = next++;
      try { results[index] = await tasks[index](); } catch { results[index] = null; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}

function createHongguoContent(fetchText) {
  async function search(query) {
    const keyword = text(query);
    if (!keyword) return { items: [], query: '', base: '' };
    if (keyword.length > 80) { const error = new Error('搜索词过长'); error.statusCode = 400; throw error; }
    const base = seasonBase(keyword);
    const needle = loose(base);
    const seen = new Map();
    const add = (item) => {
      if (!item) return;
      if (!loose(item.title).includes(needle)) return;
      const prev = seen.get(item.id);
      if (prev) {
        // 同 id 多路命中：一路带预约排期、另一路不带，补齐别丢
        for (const k of ['schedulePublishTime', 'subInfo', 'subscribeNum', 'seasonIndex', 'albumId', 'episodeLabel', 'cover']) {
          if (!prev[k] && item[k]) prev[k] = item[k];
        }
        return;
      }
      seen.set(item.id, item);
    };
    const parseRows = (body, fallbackTitle) => {
      let json;
      try { json = parseJsonPreservingIds(body); } catch { return []; }
      if (json && json.isSuccess === false) return [];
      const rows = json.searchList || json.suggest_list || json.suggestionList || [];
      /* word_type 标了 album 的也要：那是 UGC 合集（个人创作者上传的多集视频），
         只在联想里出现，主搜索结果里没有它。以前一律按 short_play_name 过滤，
         这类剧在 Web 上就搜不出来。 */
      const items = rows.filter(row => !row || !row.word_type
        || row.word_type === 'short_play_name' || row.word_type === 'album')
        .map(row => searchItemFromRow(row, fallbackTitle)).filter(Boolean);
      /* subscribe_items 也可能与 suggest_list 并列挂在响应顶层：
         按 id（book_id/series_id/keyword）把排期贴回对应结果；
         贴不上且自带标题的，单独成一条待上线结果。 */
      const subs = Array.isArray(json.subscribe_items) ? json.subscribe_items : [];
      for (const sub of subs) {
        if (!sub || typeof sub !== 'object') continue;
        const subId = text(sub.book_id || sub.series_id || sub.id || sub.keyword);
        const schedule = scheduleFromContainer({ subscribe_items: [sub] });
        const hit = items.find((it) => subId && it.id === subId);
        if (hit) {
          for (const k of ['schedulePublishTime', 'subInfo', 'subscribeNum']) {
            if (!hit[k] && schedule[k]) hit[k] = schedule[k];
          }
        } else if (/^\d{1,30}$/.test(subId) && text(sub.title || sub.book_name || sub.name)) {
          items.push({
            id: subId, title: text(sub.title || sub.book_name || sub.name),
            cover: cleanUrl(sub.cover || sub.series_cover || ''),
            description: '', type: '', badge: '待上线', upcoming: true,
            episodeCount: 0, tags: [], seasonIndex: Number(sub.season_index) || 0,
            albumId: text(sub.related_album_id || sub.album_id), episodeLabel: '',
            ...schedule,
          });
        }
      }
      return items;
    };

    const sentSuggest = new Set();
    const fetchSuggest = (queries) => {
      queries.forEach(q => sentSuggest.add(q));
      return runLimited(queries.map(q => () =>
        fetchText(`${SITE}/incent_resource/suggestion?app_id=8662&query=${encodeURIComponent(q)}&count=50`, 8000)), 6);
    };
    // 1) 主查询：最相关的结果排在最前
    const mainBody = await fetchText(`${SITE}/api/search/result?query=${encodeURIComponent(keyword)}&page=1&page_size=20`, 10000).catch(() => '');
    mainBody && parseRows(mainBody).forEach(add);
    // 2) 联想接口穷举（全集版常只在这里出现）
    const suggestions = await fetchSuggest(suggestionQueries(base));
    suggestions.forEach(body => body && parseRows(body).forEach(add));
    // 3) 按季穷举搜索（"第N季"变体才能带出 341 集版）
    const variants = await runLimited(seasonVariants(base).map(q => () =>
      fetchText(`${SITE}/api/search/result?query=${encodeURIComponent(q)}&page=1&page_size=20`, 8000)), 6);
    variants.forEach(body => body && parseRows(body).forEach(add));
    // 4) 结果驱动补探针：结果里出现系列剧才按完整基名补季号/番外（短词搜长系列不截断）
    for (let round = 0; round < 8; round++) {
      const probe = seriesProbeQueries([...seen.values()], needle, sentSuggest);
      if (!probe.queries.length) break;
      const beforeCount = seen.size;
      const bodies = await fetchSuggest(probe.queries);
      bodies.forEach(body => body && parseRows(body).forEach(item => {
        /* 只收属于被补系列的条目：同基名，或以基名开头的预约/番外（标题无季号后缀） */
        const itemBase = seasonBase(item.title);
        if (probe.bases.includes(itemBase)
          || probe.bases.some(b => loose(item.title).startsWith(loose(b))
            && (item.upcoming || !item.episodeCount
              || specialRemainder(loose(item.title).slice(loose(b).length))))) add(item);
      }));
      if (seen.size === beforeCount) break;
    }

    const items = [...seen.values()];
    return { items, query: keyword, base, counts: { total: items.length } };
  }

  /* 输入联想：只打红果 suggestion 单接口（实测 ~0.1s），不跑上面的季集合穷举。
     字段与手机/TV 端 searchSuggest 对齐（id/title/cover/episodeLabel/description/tags），
     让三端候选渲染逻辑一致。纯字母拼音首字母上游原生支持。 */
  async function searchSuggest(query) {
    const q = text(query);
    if (!q) return { items: [] };
    const hit = suggestCache.get(q);
    if (hit && Date.now() - hit.at < SUGGEST_TTL_MS) return { items: hit.items };
    const body = await fetchText(`${SITE}/incent_resource/suggestion?app_id=8662&query=${encodeURIComponent(q)}&count=8`, 6000).catch(() => '');
    let items = [];
    if (body) {
      let json;
      try { json = parseJsonPreservingIds(body); } catch { json = null; }
      const rows = (json && (json.suggest_list || json.suggestionList || json.searchList)) || [];
      const seen = new Set();
      for (const row of rows) {
        if (!row || row.word_type && row.word_type !== 'short_play_name' && row.word_type !== 'album') continue;
        const item = searchItemFromRow(row, text(row.name));
        if (!item || seen.has(item.id)) continue;
        seen.add(item.id);
        items.push({
          id: item.id, title: item.title, cover: item.cover,
          description: item.description, badge: item.badge, episodeLabel: item.badge,
          episodeCount: item.episodeCount, tags: item.tags,
          upcoming: item.upcoming, seasonIndex: item.seasonIndex,
          albumId: item.albumId,
          schedulePublishTime: item.schedulePublishTime,
          subInfo: item.subInfo, subscribeNum: item.subscribeNum,
        });
        if (items.length >= 8) break;
      }
      const subs = (json && Array.isArray(json.subscribe_items)) ? json.subscribe_items : [];
      for (const sub of subs) {
        if (!sub || typeof sub !== 'object') continue;
        const subId = text(sub.book_id || sub.series_id || sub.id || sub.keyword);
        const hitItem = items.find((it) => subId && it.id === subId);
        if (!hitItem) continue;
        const schedule = scheduleFromContainer({ subscribe_items: [sub] });
        for (const k of ['schedulePublishTime', 'subInfo', 'subscribeNum']) {
          if (!hitItem[k] && schedule[k]) hitItem[k] = schedule[k];
        }
      }
    }
    suggestCache.set(q, { at: Date.now(), items });
    if (suggestCache.size > SUGGEST_MAX) suggestCache.delete(suggestCache.keys().next().value);
    return { items };
  }

  /* 「全部」= 短剧 + 漫剧一起按排名显示（对齐手机端热播榜）。
   * 短剧走精选流（tab=1），漫剧走热榜（rank/hot-comic-drama），两路各自带热度顺序。
   * 按名次交错合并（1 短 1 漫），保证开头就两种都有、且各自内部按排名；按 id 去重。
   * 两路都挂才报错；只挂一路就用另一路兜底，不让「全部」整页空掉。 */
  async function mergedCategory(query) {
    const { page } = normalizeQuery({ ...query, type: 'short' });
    const [shortResult, comicResult] = await Promise.allSettled([
      category({ ...query, type: 'short' }),
      category({ ...query, type: 'comic' }),
    ]);
    const shortOk = shortResult.status === 'fulfilled' ? shortResult.value : null;
    const comicOk = comicResult.status === 'fulfilled' ? comicResult.value : null;
    if (!shortOk && !comicOk) {
      throw (shortResult.status === 'rejected' && shortResult.reason) ||
        (comicResult.reason || new Error('全部榜单暂无内容'));
    }
    const shorts = (shortOk && shortOk.items) || [];
    const comics = (comicOk && comicOk.items) || [];
    // 交错合并：s0,c0,s1,c1,…；某路短了就把剩下那路顺序补齐
    const merged = [], seen = new Set();
    const push = (item, kind) => {
      if (!item || !item.id || seen.has(item.id)) return;
      seen.add(item.id); merged.push({ ...item, type: kind });
    };
    for (let i = 0; i < Math.max(shorts.length, comics.length); i++) {
      push(shorts[i], 'short'); push(comics[i], 'comic');
    }
    // 两路任一路还有下一页，就允许继续翻（全部榜单只增不漏）
    const hasMore = Boolean((shortOk && shortOk.nextPage) || (comicOk && comicOk.nextPage));
    return {
      items: merged, type: 'all', slug: '', page, nextPage: hasMore ? page + 1 : null,
      tabs: [], total: (Number(shortOk && shortOk.total) || 0) + (Number(comicOk && comicOk.total) || 0),
    };
  }

  async function category(query) {
    const normalized = normalizeQuery(query);
    if (normalized.type === 'all' && !normalized.slug) return mergedCategory(query);
    const html = await fetchText(categoryUrl(normalized), 10000);
    return parseCategory(html, normalized);
  }
  async function home() {
    /* 短剧、漫剧各拉各的，谁成功用谁。
       以前是 Promise.all：漫剧榜单解析不出来（站方会延后下发，回「延期数据尚未解析」）
       就把整个首页变成 500，分类页明明是好的 —— 桌面端首页「加载失败」就是这么来的。
       两个都挂才抛错，抛的也还是原来那条原因，方便排查。 */
    const [shortResult, comicResult] = await Promise.allSettled([
      category({ type: 'short', page: 1 }),
      category({ type: 'comic', page: 1 }),
    ]);
    const pick = (result) => (result.status === 'fulfilled' ? result.value : null);
    const recommend = pick(shortResult);
    const newest = pick(comicResult);
    if (!recommend && !newest) {
      const reason =
        (shortResult.status === 'rejected' && shortResult.reason) ||
        (comicResult.status === 'rejected' && comicResult.reason) ||
        new Error('首页暂无内容');
      throw reason;
    }
    const items = recommend && recommend.items.length
      ? recommend.items
      : (newest ? newest.items : []);
    return {
      items, slides: items.slice(0, 5),
      homepageRecommend: recommend ? recommend.items : items,
      homepageNewest: newest ? newest.items : items,
      recommend: recommend || newest, newest: newest || recommend,
    };
  }
  async function tags() {
    const [shortHtml, comicHtml] = await Promise.all([
      fetchText(`${SITE}/category/real-drama`, 10000),
      fetchText(`${SITE}/category/comic-drama`, 10000),
    ]);
    const items = [...parseTags(routerSection(shortHtml), 'short'), ...parseTags(routerSection(comicHtml), 'comic')];
    if (!items.length) throw new Error('暂无可用大类');
    return { items };
  }
  return { category, home, tags, search, searchSuggest };
}

module.exports = { SITE, parseJsonPreservingIds, extractRouterData, parseSeriesCard, parseCategory, parseComicRank, parseTags, normalizeQuery, categoryUrl, seasonBase, createHongguoContent, parseScheduleTime, parseSubInfo, parseSubscribeNum, scheduleFromContainer };
