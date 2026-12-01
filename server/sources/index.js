'use strict';
/**
 * 私密模式多源网关。
 *
 * 一份解析代码跑在服务器，手机 / 平板 / 电视 / 电脑 / WebUI 共用，
 * 客户端只传"哪个源、哪一页"，不再每端各写一套抓取逻辑。
 *
 * 为什么新源一律走后端：
 *   剧果的播放要 CloudFront 签名 cookie、野果的接口要 AES 加签、
 *   黄果旧版要派生密钥双向加解密、黄果 AI 得靠镜像探活 ——
 *   每端复刻一遍既写不完也修不动。黄果保持原样（直连/代理/后端三通道不变）。
 *
 * 输出结构沿用客户端已有的字段（featured / items / homepageRecommend / homepageNewest /
 * recommend / newest / episodes[].number|url），所以前端数据层不用改，只加"切源"。
 */

const { requestVia, setBackendProxy, cached, issueToken, readToken, rewritePlaylist, baseUrlOf, decryptHuangguoCover } = require('./util');
const { assertPublicUrl } = require('../ssrf-guard');

/*
 * 封面缓存：黄果旧版/黄果 AI 的图都在境外 CDN，单张 300~400KB，一次要 2~3 秒。
 * 一页 20 张图、翻页回来又要重下，体验很差；图本身按 URL 是不会变的，缓存 10 分钟足够。
 */
const coverCache = new Map();
const COVER_TTL = 10 * 60 * 1000;
const COVER_MAX = 240;

/*
 * 单张封面的总预算：从开始取到放弃，最多 8 秒。
 * 以前没有上限，一条链路能串成「直连 15s + curl 15s + 代理 12s」= 40 多秒，
 * 一屏 24 张就够用户等一两分钟 —— 用户反馈的「慢得离谱」正是这个。
 */
const COVER_BUDGET = 8000;
/* 同一个图床连续失败几次就熔断，别让 24 张图各跑一遍超时 */
const hostBreaker = new Map();
const BREAKER_AFTER = 2;
const BREAKER_MS = 45 * 1000;

/** 这个图床是不是正处在熔断期（路由据此给出 503，而不是让手机再试一遍） */
function isCoverHostBroken(url) {
  try {
    const variants = coverVariants(new URL(String(url || '')));
    /* 有镜像域名时，只有一个都不可达才算「整站不通」—— 主域名挂了但镜像还活着，
       直接 503 就把本来能出来的封面挡掉了。 */
    return variants.every((candidate) => {
      const hit = hostBreaker.get(candidate.host);
      return Boolean(hit && hit.until > Date.now());
    });
  } catch {
    return false;
  }
}

/*
 * 私密源清单 —— 只保留这五个，顺序即客户端「切源」弹窗里的顺序。
 * 下架过的（黄豆 tideember.cc 已无 DNS、野果只认手机出口、禁果正片要 VIP）
 * 实现已删除，别再往这里加「留着当备胎」的代码：留着的选项点了必失败，
 * 用户只会以为整个私密模式坏了。
 */
const providers = [
  require('./huangju'),
  require('./jinguoduanju'),
  require('./cloudfront'),
  require('./huangguoai'),
  require('./dsd'),
];
const byId = new Map(providers.map((item) => [item.id, item]));

const CACHE_TTL = { home: 5 * 60 * 1000, list: 3 * 60 * 1000, detail: 10 * 60 * 1000 };
const MEDIA_MAX = 64 * 1024 * 1024;

/* 黄果旧版的图床换过域名：upload 那批写死在 pic.zdmhyg.cn 上，这个域名现在已经解析不出来。
   同一批对象在 lkkwip 那个域名上还在，取不到就换域名再取一次（路径不变）。
   只对这两个域名生效，别的源站不受影响。 */
const COVER_MIRRORS = {
  'pic.zdmhyg.cn': ['zzzznnn.lkkwip.cn'],
  'zzzznnn.lkkwip.cn': ['pic.zdmhyg.cn'],
};
function coverVariants(target) {
  const out = [target];
  for (const host of COVER_MIRRORS[target.host] || []) {
    try {
      const alt = new URL(target.toString());
      alt.host = host;
      out.push(alt);
    } catch { /* 非法 URL 就不加 */ }
  }
  return out;
}

/**
 * 按魔数判断图片类型。以前只认 JPEG/PNG/GIF，WebP（RIFF....WEBP）会被当成「不是图片」
 * 直接丢掉 —— 黄果旧版有一批封面就是 WebP，表现就是同一排里只有那几张永远灰着。
 */
function imageType(body) {
  if (!body || body.length < 12) return '';
  if (body[0] === 0xff && body[1] === 0xd8) return 'image/jpeg';
  if (body[0] === 0x89 && body[1] === 0x50 && body[2] === 0x4e && body[3] === 0x47) return 'image/png';
  if (body[0] === 0x47 && body[1] === 0x49 && body[2] === 0x46) return 'image/gif';
  if (body[0] === 0x52 && body[1] === 0x49 && body[8] === 0x57 && body[9] === 0x45
    && body[10] === 0x42 && body[11] === 0x50) return 'image/webp';
  return '';
}

/**
 * 取一张封面，解成能直接渲染的图片字节。
 *
 * 路由和「首屏预热」共用这一份逻辑：预热只是提前把结果塞进 coverCache，
 * 用户真正请求时就是内存命中，不用再等一趟境外 CDN（单张 300~400KB，2~3 秒）。
 * 返回 { body, type, expires }；拿不到图返回 null。
 */
async function loadCover(sourceId, targetUrl) {
  const cacheKey = `${sourceId}|${targetUrl}`;
  const hit = coverCache.get(cacheKey);
  if (hit && hit.expires > Date.now()) return hit;
  let target;
  try {
    target = new URL(String(targetUrl || ''));
  } catch {
    return null;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;

  const deadline = Date.now() + COVER_BUDGET;
  const left = () => Math.max(1200, deadline - Date.now());

  // 封面 CDN 的防盗链规则两派都有：有的认 Referer，有的只要带 Referer 就 403
  // （黄果旧版那张图就是后者）。所以先裸取，被拒了再补源站 Referer 重试一次，
  // 真被出口 IP 拦（401/403）才走管理台的后端代理。
  const fetchCover = async (candidate, referer, viaBackendProxy) => {
    try {
      return await requestVia(
        candidate.toString(),
        {
          headers: { Accept: 'image/*,*/*', ...(referer ? { Referer: `${candidate.origin}/` } : {}) },
          /* 总预算之内才有意义：剩下的时间不够就别再开一条注定超时的连接 */
          timeout: Math.min(left(), viaBackendProxy ? 12000 : 15000),
          maxBytes: 8 << 20,
          backendProxy: viaBackendProxy,
        },
        ''
      );
    } catch {
      // 连接层失败（超时/重置）由通道记忆那条路兜，这里只管返回失败
      return null;
    }
  };

  for (const candidate of coverVariants(target)) {
    if (Date.now() >= deadline) break;
    /*
     * 整个图床不通时，一屏 24 张图不该各跑一遍超时。
     * 同一个 host 连着两次彻底失败就先熔断 45 秒：期间直接跳过，
     * 前端秒出色块，等熔断过去自己会恢复。这比让用户对着空白干等两分钟强。
     */
    const coverHost = candidate.host;
    const breaker = hostBreaker.get(coverHost);
    if (breaker && breaker.until > Date.now()) continue;

    let upstream = await fetchCover(candidate, false, false);
    if (upstream && (upstream.status === 401 || upstream.status === 403)) upstream = await fetchCover(candidate, true, false);
    /*
     * 只有 401/403 才值得动用代理 —— 那是「你的出口 IP 被拦」，换个出口能治。
     * 连接超时/DNS 不通走代理只是把同一段等待再付一次，所以不再触发。
     */
    if (upstream && (upstream.status === 401 || upstream.status === 403) && Date.now() < deadline) {
      upstream = await fetchCover(candidate, true, true);
    }
    if (!upstream || upstream.status < 200 || upstream.status >= 300) {
      /*
       * 只有「连响应都没拿到」才算整个图床不通。
       * 404/410 是这张图没了，403 是防盗链 —— host 本身是通的，
       * 拿它们去熔断会把同屏其他正常封面一起断掉 45 秒。
       */
      if (!upstream) {
        const fails = (breaker && breaker.fails ? breaker.fails : 0) + 1;
        hostBreaker.set(coverHost, fails >= BREAKER_AFTER
          ? { fails: 0, until: Date.now() + BREAKER_MS }
          : { fails, until: 0 });
      }
      continue;
    }
    hostBreaker.delete(coverHost);
    /*
     * 黄果旧版的封面是 AES 密文（响应头还给成 binary/octet-stream），直接转发必破图：
     * 浏览器拿到一堆乱码当图片渲染，用户看到的就是"封面加载不出来"。
     * 这里解一次，再按魔数纠正 Content-Type —— 源站那个类型浏览器不认。
     */
    const body = decryptHuangguoCover(upstream.body);
    const declared = String(upstream.headers['content-type'] || '');
    const type = imageType(body) || (/^image\//.test(declared) ? declared : '');
    if (!type) continue;
    if (coverCache.size >= COVER_MAX) coverCache.delete(coverCache.keys().next().value);
    const entry = { body, type, expires: Date.now() + COVER_TTL };
    coverCache.set(cacheKey, entry);
    return entry;
  }
  return null;
}

/** 把首页/分类返回里的所有条目拉平，预热时按顺序取前几个。 */
function flattenItems(payload) {
  const out = [];
  const add = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) if (item && item.id) out.push(item);
  };
  if (!payload) return out;
  add(payload.items);
  add(payload.featured);
  add(payload.homepageRecommend);
  add(payload.homepageNewest);
  add(payload.recommend && payload.recommend.items);
  add(payload.newest && payload.newest.items);
  if (Array.isArray(payload.sections)) for (const section of payload.sections) add(section && section.items);
  return out;
}

/**
 * 首屏封面预热：列表一给出去就在后台把前几张图取回来。
 * 三路并发、首张延后 400ms 起 —— 别和刚返回的列表数据抢同一条 TLS 连接，
 * 也别在源站那边表现得像被爬。失败静默，反正用户真请求时还会再试。
 */
function warmCovers(sourceId, items, limit = 9) {
  const urls = [];
  for (const item of items || []) {
    if (urls.length >= limit) break;
    const url = String((item && item.cover) || '');
    if (/^https?:/i.test(url) && !urls.includes(url)) urls.push(url);
  }
  if (!urls.length) return;
  let index = 0;
  const step = () => {
    if (index >= urls.length) return;
    const url = urls[index++];
    loadCover(sourceId, url).catch(() => {}).then(() => setTimeout(step, 120));
  };
  for (let lane = 0; lane < 3; lane += 1) setTimeout(step, 400 + lane * 160);
}

/**
 * 详情（含分集）统一入口：预热和路由共用同一份缓存，谁先取到谁填。
 * 以前路由每次都直连源站，退出再点进来又等一遍 —— 这是「分集加载很慢」的一半原因。
 * 5 分钟足够覆盖「点开 → 退出 → 再点开」，也不至于让新上线的集太久看不到。
 */
const DETAIL_TTL = 5 * 60 * 1000;
function detailOf(provider, id) {
  return cached(`${provider.id}:detail:${id}`, DETAIL_TTL, () => provider.detail(id));
}

/**
 * 详情预热：列表里的前几部先把详情（含分集）取回来。
 * 点进去时缓存已经命中，分集是立刻出来的，不用再等一趟源站。
 */
function warmDetails(provider, items, limit = 3) {
  if (!provider || typeof provider.detail !== 'function') return;
  const ids = (items || []).map((item) => String((item && item.id) || '')).filter(Boolean).slice(0, limit);
  if (!ids.length) return;
  let index = 0;
  const step = () => {
    if (index >= ids.length) return;
    const id = ids[index++];
    Promise.resolve().then(() => detailOf(provider, id)).catch(() => {}).then(() => setTimeout(step, 260));
  };
  setTimeout(step, 700);
}

function list() {
  return providers.map((item) => ({
    id: item.id,
    name: item.name,
    description: item.description || '',
    content: item.content || '',
  }));
}

/** 详情里的 _episodes 只在服务端用，绝不能回给客户端 */
function publicDetail(info) {
  const { _episodes, ...rest } = info;
  return rest;
}

/* ---------------- 网络模式 ----------------
 * 私密模式的全局设置：1 仅直连 / 2 仅代理 / 3 走后端转发（默认）。
 * 黄果在客户端有自己的一套通道实现；接口型源的解析只能跑在服务端，
 * 所以这三档落在「取流」这一段上，语义保持一致：
 *   1 仅直连   → 只发源站真实地址，播放器自己连，后端不代取一个字节（源站拦 Referer 就按失败报错）
 *   2 仅代理   → 后端经代理取流：优先用客户端传上来的代理地址，没传就用管理台配置的后端代理
 *   3 走后端转发 → 后端直连取流（默认，最稳，含签名续期）
 */
const NET_DIRECT = 1;
const NET_PROXY = 2;
const NET_BACKEND = 3;

/** 代理地址只接受代理协议，避免这个参数变成任意跳板 */
function safeProxy(raw) {
  const value = String(raw || '').trim().slice(0, 200);
  if (!value) return '';
  try {
    const parsed = new URL(value);
    return /^(http|https|socks5):$/.test(parsed.protocol) ? value : '';
  } catch {
    return '';
  }
}

function netOf(req, deps) {
  const mode = Number(req.query.net) || NET_BACKEND;
  if (mode === NET_DIRECT) return { mode, proxy: '' };
  if (mode !== NET_PROXY) return { mode: NET_BACKEND, proxy: '' };
  const raw = String(req.query.proxy || '').trim();
  const own = safeProxy(raw);
  if (own) return { mode, proxy: own };
  // 客户端没填或填坏时退回管理台配的后端代理
  const fallback = deps && deps.getProxy ? safeProxy(deps.getProxy()) : '';
  return { mode, proxy: fallback, badProxy: Boolean(raw) && !own };
}

/**
 * 分片的 Content-Type 不可信：这几个源的 CDN 会随手回一个
 * text/vnd.trolltech.linguist 之类的类型，播放器据此判断容器会直接报错。
 * 按扩展名兜底，认不出来才用上游的。
 */
const MEDIA_TYPES = {
  ts: 'video/mp2t',
  m4s: 'video/iso.segment',
  mp4: 'video/mp4',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  mp3: 'audio/mpeg',
  vtt: 'text/vtt',
  key: 'application/octet-stream',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

function mediaType(pathname, upstreamType) {
  const ext = (/\.([a-z0-9]{1,5})$/i.exec(pathname) || [])[1];
  const known = ext && MEDIA_TYPES[String(ext).toLowerCase()];
  if (known) return known;
  if (/^(video|audio|image)\//i.test(upstreamType)) return upstreamType;
  return 'application/octet-stream';
}

/** 播放列表里所有引用到的地址（普通 URI 行 + URI="..." 属性） */
function playlistUris(text) {
  const out = [];
  for (const match of text.matchAll(/URI="([^"]+)"/g)) out.push(match[1]);
  for (const line of text.split('\n')) {
    const uri = line.trim();
    if (uri && !uri.startsWith('#')) out.push(uri);
  }
  return out;
}

/**
 * 媒体代理：令牌里带着源地址、Referer、Cookie，客户端只认令牌。
 * 分片地址同样走这里，所以 m3u8 重写时把令牌原样带上。
 */
async function stream(req, res, deps) {
  const token = readToken(String(req.query.t || ''));
  if (!token) return res.status(404).json({ error: '播放地址已过期，请重新点开这一集' });

  const origin = new URL(token.url).origin;
  let target;
  try {
    target = req.query.u ? new URL(String(req.query.u)) : new URL(token.url);
  } catch {
    return res.status(400).json({ error: '无效地址' });
  }
  /*
   * 只允许令牌自带的主机集合，防止拿令牌当跳板。
   * 野果这类源的播放列表和分片分属不同 CDN（op.* / as.*），
   * 所以重写播放列表时会把新出现的主机并入令牌，逐层继承。
   */
  const allowed = Array.isArray(token.hosts) && token.hosts.length ? token.hosts : [origin];
  if (!allowed.includes(target.origin)) return res.status(403).json({ error: '地址不在允许范围内' });

  const headers = {
    Referer: token.referer || `${origin}/`,
    Accept: '*/*',
    ...(token.cookie ? { Cookie: token.cookie } : {}),
  };
  if (token.userAgent) headers['User-Agent'] = token.userAgent;

  /*
   * Range 必须一路透到源站。播放器取分片、seek、以及 iOS 原生 HLS 都会先发
   * Range: bytes=0-1 探能力；后端若吞掉它回 200 全量，播放器会判定「服务端不支持
   * 断点」，seek 失效、大分片整段重下，弱网下直接卡死。
   */
  const rangeHeader = String(req.headers.range || '').trim();
  if (rangeHeader) {
    headers.Range = rangeHeader;
    headers['Accept-Encoding'] = 'identity'; // 压缩字节与 Range 互斥
  }

  // 「仅代理」的令牌带着代理地址，播放列表 / 密钥 / 分片全部经它出去
  const proxy = token.proxy || '';

  /*
   * 清单/分片取一次就 502 太脆：源站前面挂着好几层 CDN，偶发 5xx 和连接重置
   * 都出现过（用户那边点一下就红，回头再点又好了）。这里对 5xx 与连接错误
   * 重试两轮，4xx 不重试 —— 403/404 重试多少次都一样，只会让用户多等。
   *
   * 但有代理可换时第一轮失败就直接换路：直连对帝果这类源是「挂到超时」，
   * 三轮 × 25 秒 = 75 秒，播放器十秒就不等了，代理再通也没人看到。
   */
  const fetchMedia = async (via, rounds = 3, timeoutMs = 25000) => {
    let last = null;
    for (let attempt = 0; attempt < rounds; attempt += 1) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 400));
      try {
        const response = await requestVia(target.toString(), { headers, timeout: timeoutMs, maxBytes: MEDIA_MAX }, via);
        if (response.status < 500) return response;
        last = response;
      } catch (error) {
        last = error;
      }
    }
    if (last instanceof Error) throw last;
    return last;
  };

  /*
   * 「后端转发」默认是后端直连取流；帝果这类源站按出口 IP 拦机房，
   * 直连可能直接超时/重置（抛错），也可能回 5xx。管理台配了后端代理时，
   * 这两种都要再经代理试一次 —— 用户点的是「最稳」那一档，
   * 不该因为少绕一层代理就整集全黑。
   */
  const relayProxy = () => {
    if (proxy || !deps || typeof deps.getProxy !== 'function') return '';
    try {
      return safeProxy(deps.getProxy() || '');
    } catch {
      return '';
    }
  };

  let upstream;
  let tried = '';
  try {
    const spare = relayProxy();
    try {
      // 有代理备选时直连只给一轮、12 秒：帝果直连是「挂到超时」，等满 25 秒播放器早就不等了
      upstream = await fetchMedia(proxy, spare ? 1 : 3, spare ? 12000 : 25000);
      tried = proxy ? '代理' : '直连';
    } catch (error) {
      if (!spare) throw error;
      tried = (proxy ? '代理' : '直连') + '失败，改走代理';
      upstream = await fetchMedia(spare);
    }
    /*
     * 403/401 和 5xx 一样要换通道再试：帝果的媒体服务器对机房出口回的是 403
     * （页面走代理能取，分片直连就被拦），只盯 5xx 会让人以为「明明能加载封面却播不了」。
     */
    const blocked = (response) => response && (response.status >= 500 || response.status === 401 || response.status === 403);
    if (blocked(upstream) && !proxy) {
      const fallback = relayProxy();
      if (fallback) upstream = await fetchMedia(fallback);
    }
    /*
     * 野果这类源的播放地址带十几秒有效的签名，用户点开暂停一会儿再播就会 403。
     * 根地址失效时让 provider 重新要一次，分片/子列表不重签（它们由播放列表实时下发）。
     */
    const provider = byId.get(String(token.source || ''));
    if (upstream.status >= 400 && target.toString() === token.url && provider && provider.refresh && token.id) {
      const fresh = await provider.refresh(token.id, Number(token.episode) || 1);
      if (fresh && fresh.url && fresh.url !== token.url) {
        token.url = fresh.url;
        headers.Referer = fresh.referer || headers.Referer;
        if (fresh.cookie) headers.Cookie = fresh.cookie;
        target = new URL(fresh.url);
        upstream = await requestVia(target.toString(), { headers, timeout: 25000, maxBytes: MEDIA_MAX }, proxy);
      }
    }
  } catch (error) {
    res.setHeader('X-Veyra-Error', encodeURIComponent(('上游连接失败：' + (error.message || '')).slice(0, 180)));
    return res.status(502).json({ error: '上游连接失败：' + (error.message || '') });
  }
  if (upstream.status === 416 && rangeHeader) {
    res.status(416);
    if (upstream.headers['content-range']) res.setHeader('Content-Range', String(upstream.headers['content-range']));
    return res.end();
  }
  if (upstream.status < 200 || upstream.status >= 300) {
    let reason = `上游返回 ${upstream.status}（${tried}）`;
    /*
     * 403 且一条代理都没有时，问题不在播放器也不在解析：源站按出口 IP 拦了这台机器。
     * 不说清楚的话，用户只会反复点播放，然后觉得「这功能是坏的」。
     */
    if ((upstream.status === 401 || upstream.status === 403) && !relayProxy() && !proxy) {
      reason += '：源站按出口 IP 拦截，这台服务器的网络取不到流。到「设置 → 网络」配一个后端代理（用手机或住宅出口）再试';
    }
    res.setHeader('X-Veyra-Error', encodeURIComponent(reason));
    return res.status(502).json({ error: reason, upstream: upstream.status });
  }

  /*
   * 判定和重写都要用「最后一跳」的地址。帝果这类源给的是跳转地址：
   * /addons/vplayer/?… 302 到真正的 HLS 目录，分片在清单里是相对路径。
   * 拿第一跳的 URL 当 base，相对路径就会解析到 /addons/ 下面，整集分片全 404 ——
   * 表现正是「清单能取到、进度条不走」。
   */
  const mediaUrl = (() => {
    try {
      return new URL(upstream.url || target.toString());
    } catch {
      return target;
    }
  })();
  const type = String(upstream.headers['content-type'] || '');
  const isPlaylist =
    /mpegurl/i.test(type) ||
    /\.m3u8?(\?|#|$)/i.test(mediaUrl.pathname) ||
    upstream.text().slice(0, 16).includes('#EXTM3U');

  if (isPlaylist) {
    const text = upstream.text();
    /*
     * 播放列表里出现的新主机（分片 CDN、密钥服务器）并入令牌，下一层就放行；
     * 没有新主机时沿用原令牌，避免每个请求都签一次。
     */
    const hosts = new Set(allowed);
    for (const uri of playlistUris(text)) {
      try {
        hosts.add(new URL(uri, mediaUrl).origin);
      } catch {
        /* 相对地址解析失败就当没有 */
      }
    }
    let key = String(req.query.t);
    if (hosts.size > allowed.length) {
      key = issueToken(token.userId, {
        url: target.toString(),
        referer: token.referer,
        cookie: token.cookie,
        userAgent: token.userAgent,
        source: token.source,
        id: token.id,
        episode: token.episode,
        hosts: [...hosts],
        // 「仅代理」的通道必须逐层继承，否则子列表一分片就退回直连
        proxy: token.proxy,
      });
    }
    const body = rewritePlaylist(text, mediaUrl.toString(), (absolute) =>
      /*
       * 播放列表带 .m3u8 后缀：ExoPlayer / 各家播放器都先看后缀再选 HLS 解复用器，
       * 纯 ?t=令牌形式的地址会被当成未知流交给 ProgressiveMediaSource，直接播不出来。
       * 分片保持 /stream（本来就不是 m3u8，后缀反而误导）。
       */
      `${baseUrlOf(req)}${/\.m3u8?(\?|$)/i.test(absolute) ? '/api/sources/play.m3u8' : '/api/sources/stream'}?t=${key}&u=${encodeURIComponent(absolute)}`
    );
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.end(Buffer.from(body, 'utf8'));
  }

  res.status(upstream.status === 206 ? 206 : 200);
  const contentRange = upstream.headers['content-range'];
  if (contentRange) res.setHeader('Content-Range', String(contentRange));
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', mediaType(mediaUrl.pathname, type));
  res.setHeader('Content-Length', String(upstream.body.length));
  res.setHeader('Cache-Control', 'no-store');
  res.end(upstream.body);
}

/**
 * 把路由挂到现有 express 上。
 * deps: { auth, needUser, requireUser }
 */
function mount(app, deps) {
  /* gate：普通账号 token 与 WebUI 管理员 token 都放行（WebUI 也要能浏览私密源） */
  const auth = deps.gate || deps.auth;
  const needUser = (req, res) => (req.user ? true : (res.status(401).json({ error: '请先登录' }), false));

  // 把「管理台/设置里配的后端代理」交给 provider：帝果这类按出口 IP 拦的源只能靠它
  setBackendProxy(() => (deps && deps.getProxy ? deps.getProxy() : ''));

  // 源清单：客户端据此渲染"切源"列表
  app.get('/api/sources', auth, (req, res) => {
    if (!needUser(req, res)) return;
    res.json({ sources: list() });
  });

  /*
   * 一键体检。用户报「这个源用不了」，先跑这个：首页 → 分类 → 详情 → 播放地址 →
   * 清单 → 子清单 → 密钥 → 分片，每步成败与耗时都留痕。断在哪一层一眼看得见，
   * 不用再靠「黑屏」「转圈」这类描述去猜，也省掉「是不是你没更新」的来回。
   */
  const DIAG_UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

  /**
   * 解一段 AES-128-CBC 分片，用来确认「密钥 / IV 真的能对上」。
   * HLS 分片一般带 PKCS7 填充，但有些打包器不填 —— 两种都试，全失败才算密钥错。
   * IV 缺省按规范用媒体序列号，首片即全 0。
   */
  function decryptFirstSegment(data, key, iv) {
    const ivBuf = iv && iv.length === 16 ? iv : Buffer.alloc(16, 0);
    for (const padding of [true, false]) {
      try {
        const decipher = require('crypto').createDecipheriv('aes-128-cbc', key, ivBuf);
        decipher.setAutoPadding(padding);
        const plain = Buffer.concat([decipher.update(data), decipher.final()]);
        if (plain.length) return plain;
      } catch {
        /* 换另一种填充策略再试 */
      }
    }
    return null;
  }

  /*
   * 体检用的抓取：先直连，被 5xx 或连接错误挡回来时经管理台的后端代理再来一次。
   * 帝果这类站直连必挂，体检要能如实反映「走代理是通的」，否则用户只会看到一整排红。
   */
  const probe = async (url, options) => {
    let last = null;
    try {
      last = await requestVia(url, options, '');
    } catch (error) {
      last = error;
    }
    if (last instanceof Error || last.status >= 500) {
      const fallback = safeProxy((deps && deps.getProxy && deps.getProxy()) || '');
      if (fallback) return requestVia(url, options, fallback);
      if (last instanceof Error) throw last;
    }
    return last;
  };

  /*
   * 每一步都套一层硬超时。原因很实在：体检是「点一下就想知道结果」的功能，
   * 某个源站卡死时，光靠 request 自己的 timeout 一层层叠上去，整个接口能拖到
   * 反代先超时 —— 浏览器拿到的是一张 504 的 HTML 错误页，JSON.parse 直接抛
   * 「Unexpected token '<'」。用户看到的是「体检失败」，其实后端还在跑。
   * 有硬超时就能保证：接口一定在预算内返回 JSON，超时的那一步如实写进步骤里。
   */
  function withTimeout(promise, ms, label) {
    let timer;
    const guard = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}超时（${Math.round(ms / 1000)}s 没响应）`)), Math.max(1000, ms));
    });
    promise.catch(() => {}); // 超时后原请求的拒绝不该变成 unhandledRejection
    return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
  }

  async function diagnose(provider, budgetMs) {
    const deadline = Date.now() + budgetMs;
    const steps = [];
    const push = (name, ok, started, detail) => steps.push({ name, ok, ms: Date.now() - started, detail: String(detail || '') });
    const run = async (name, fn, required) => {
      const left = deadline - Date.now();
      if (left <= 800) throw Object.assign(new Error('体检总时长超限（前面几步已经用完预算）'), { steps });
      const started = Date.now();
      try {
        const result = await withTimeout(fn(), Math.min(15000, left), name);
        push(name, true, started, result && result.detail);
        return result && result.value;
      } catch (error) {
        push(name, false, started, error.message || '失败');
        if (required) throw Object.assign(new Error(error.message || '失败'), { steps });
        return null;
      }
    };
    const firstUriOf = (text) => {
      for (const line of text.split('\n')) {
        const value = line.trim();
        if (value && !value.startsWith('#')) return value;
      }
      return '';
    };

    const home = await run('首页', async () => {
      const data = await provider.home();
      const items = data.homepageRecommend || data.items || data.featured || data.recommend || [];
      if (!items.length) throw new Error('没有条目');
      return { detail: `${items.length} 条，首条《${items[0].title}》`, value: items[0] };
    }, true);

    await run('分类', async () => {
      const items = provider.categories ? await provider.categories() : [];
      if (!items.length) throw new Error('分类为空');
      return { detail: `${items.length} 个：${items.slice(0, 4).map((item) => item.name).join('/')}` };
    }, false);

    await run('详情', async () => {
      const detail = await provider.detail(home.id);
      const episodes = (detail && detail.episodes) || [];
      if (!episodes.length) throw new Error('没有分集');
      return { detail: `${episodes.length} 集` };
    }, false);

    const info = await run('播放地址', async () => {
      const result = await provider.episode(home.id, 1);
      if (!result || !result.url) throw new Error('源站没给地址');
      return { detail: result.url.slice(0, 96), value: result };
    }, true);

    const headers = { 'User-Agent': info.userAgent || DIAG_UA, Accept: '*/*' };
    if (info.referer) headers.Referer = info.referer;
    if (info.cookie) headers.Cookie = info.cookie;

    const fetchText = async (url) => {
      // 用 requestVia：Node 被源站按 TLS 指纹重置时自动换 curl 再打一次。
      // 体检是"到底能不能播"的证据，不能因为抓清单用的客户端不对就判源死刑
      //（禁果的 CDN 就是 Node get 到 ECONNRESET、curl 一秒 200）。
      const response = await probe(url, { headers, maxBytes: MEDIA_MAX, timeout: 10000 });
      if (response.status !== 200) throw new Error(`源站返回 ${response.status}`);
      return response.text();
    };

    let baseUrl = info.url;
    let playlist = '';
    await run('清单', async () => {
      playlist = await fetchText(info.url);
      if (!playlist.startsWith('#EXTM3U')) throw new Error('不是 m3u8');
      return { detail: `${playlist.split('\n').length} 行` };
    }, true);

    // master → 变体清单，最多再下钻两层（剧果是三层结构）
    for (let round = 0; round < 2 && /#EXT-X-STREAM-INF/.test(playlist); round += 1) {
      const uri = firstUriOf(playlist);
      if (!uri) break;
      const next = new URL(uri, baseUrl).toString();
      const text = await run(round === 0 ? '子清单' : '子清单(2)', async () => {
        const body = await fetchText(next);
        if (!body.startsWith('#EXTM3U')) throw new Error('不是 m3u8');
        return { detail: `${body.split('\n').length} 行`, value: body };
      }, false);
      if (!text) break;
      baseUrl = next;
      playlist = text;
    }

    let keyBuf = null;
    let keyIv = null;
    const keyLine = playlist.split('\n').find((line) => line.startsWith('#EXT-X-KEY') && !/METHOD=NONE/.test(line));
    const keyUri = keyLine && /URI="([^"]+)"/.exec(keyLine);
    if (keyUri) {
      const ivText = keyLine && /IV=0x([0-9a-fA-F]+)/.exec(keyLine);
      if (ivText) keyIv = Buffer.from(ivText[1].padEnd(32, '0').slice(0, 32), 'hex');
      await run('解密密钥', async () => {
        const response = await probe(new URL(keyUri[1], baseUrl).toString(), { headers, maxBytes: 8192, timeout: 10000 });
        if (response.status !== 200) throw new Error(`源站返回 ${response.status}`);
        if (response.body.length !== 16) throw new Error(`返回 ${response.body.length} 字节，应为 16`);
        keyBuf = response.body;
        return { detail: '16 字节，AES-128 正常' };
      }, false);
    }

    let segmentBody = null;
    const segment = firstUriOf(playlist);
    if (segment) {
      await run('分片', async () => {
        const response = await probe(new URL(segment, baseUrl).toString(), { headers, maxBytes: MEDIA_MAX, timeout: 12000 });
        if (response.status !== 200) throw new Error(`源站返回 ${response.status}`);
        segmentBody = response.body;
        return { detail: `${(response.body.length / 1024).toFixed(0)}KB` };
      }, false);
    }

    /*
     * 只验「分片有多大」是不够的：清单能解析、时长能算出来、分片也 200，
     * 但密钥/IV 不对时画面照样全黑 —— 这正是「有总时长、进度条不动」的典型。
     * 所以这里真解一次首分片，看结果是不是合法 TS（188 字节对齐、每包 0x47）
     * 或 fMP4（ftyp 盒）。解不开就直接把原因写进诊断，不用再靠猜。
     */
    if (segmentBody && keyBuf && keyBuf.length === 16) {
      await run('首片解密', async () => {
        const plain = decryptFirstSegment(segmentBody, keyBuf, keyIv);
        if (!plain) throw new Error('AES 解密失败：密钥或 IV 与分片不匹配');
        const isTs = plain.length > 188 * 2 && plain[0] === 0x47 && plain[188] === 0x47 && plain[376] === 0x47;
        const isMp4 = plain.slice(4, 8).toString('latin1') === 'ftyp';
        if (!isTs && !isMp4) throw new Error('解密后既不是 TS 也不是 fMP4，密钥不对');
        return { detail: `${isTs ? 'TS' : 'fMP4'} 可解码，${(plain.length / 1024).toFixed(0)}KB` };
      }, false);
    } else if (segmentBody && !keyBuf && segmentBody.length > 188 && segmentBody[0] === 0x47) {
      // 没加密：直接看是不是 TS
      await run('首片可解码', async () => ({ detail: '未加密 TS，188 字节对齐' }), false);
    }
    return steps;
  }

  app.get('/api/sources/diag', auth, async (req, res) => {
    if (!needUser(req, res)) return;
    const site = String(req.query.site || '');
    const targets = site ? [byId.get(site)].filter(Boolean) : providers;
    if (!targets.length) return res.status(404).json({ error: '未知的源' });
    const results = [];
    for (const provider of targets) {
      const started = Date.now();
      let steps = [];
      try {
        steps = await diagnose(provider, site ? 35000 : 22000);
      } catch (error) {
        steps = error.steps || steps;
      }
      results.push({
        id: provider.id,
        name: provider.name,
        ms: Date.now() - started,
        ok: steps.length > 0 && steps.every((item) => item.ok),
        steps,
      });
    }
    res.json({ results });
  });

  const providerOf = (req, res) => {
    const provider = byId.get(String(req.params.source || ''));
    if (!provider) {
      res.status(404).json({ error: '未知的源' });
      return null;
    }
    return provider;
  };

  app.get('/api/sources/:source/categories', auth, async (req, res) => {
    if (!needUser(req, res)) return;
    const provider = providerOf(req, res);
    if (!provider) return;
    try {
      res.json({ items: provider.categories ? await provider.categories() : [] });
    } catch (error) {
      res.status(502).json({ error: error.message || '分类加载失败' });
    }
  });

  app.get('/api/sources/:source/home', auth, async (req, res) => {
    if (!needUser(req, res)) return;
    const provider = providerOf(req, res);
    if (!provider) return;
    try {
      /* 硬超时兜底：通道再出问题也最多让用户等 15 秒接到明确的错，而不是无限转圈 */
      const data = await withTimeout(cached(`${provider.id}:home`, CACHE_TTL.home, () => provider.home()), 15000, '首页');
      res.json(data);
      /* 首屏预热：App 开始画格子的同时，后端已经在把封面和前几部的分集取回来 */
      const items = flattenItems(data);
      warmCovers(provider.id, items, 9);
      warmDetails(provider, items, 3);
    } catch (error) {
      res.status(502).json({ error: error.message || '首页加载失败' });
    }
  });

  app.get('/api/sources/:source/category', auth, async (req, res) => {
    if (!needUser(req, res)) return;
    const provider = providerOf(req, res);
    if (!provider) return;
    const slug = String(req.query.slug || '');
    const page = Math.min(200, Math.max(1, Number(req.query.page) || 1));
    try {
      /* 翻页最容易被一条挂住的连接拖住，这里给单页 15 秒上限 */
      const data = await withTimeout(cached(`${provider.id}:cat:${slug}:${page}`, CACHE_TTL.list, () => provider.category(slug, page)), 15000, '分类');
      res.json(data);
      const items = flattenItems(data);
      warmCovers(provider.id, items, 9);
      if (page === 1) warmDetails(provider, items, 3);
      /*
       * 预取下一页：用户滑到底才发请求的话，那一次要现场等一趟源站，
       * 界面上就是「一直在加载更多」。列表一给出去就顺手把下一页取回来，
       * 等真正翻页时直接命中缓存。不阻塞响应，失败也不影响当前页。
       */
      const next = Math.min(200, Number(data && data.nextPage) || 0);
      if (next > page) {
        cached(`${provider.id}:cat:${slug}:${next}`, CACHE_TTL.list, () => provider.category(slug, next)).catch(() => {});
      }
    } catch (error) {
      res.status(502).json({ error: error.message || '分类加载失败' });
    }
  });

  app.get('/api/sources/:source/search', auth, async (req, res) => {
    if (!needUser(req, res)) return;
    const provider = providerOf(req, res);
    if (!provider) return;
    const keyword = String(req.query.q || '').trim().slice(0, 80);
    const page = Math.min(50, Math.max(1, Number(req.query.page) || 1));
    if (!keyword) return res.json({ items: [], nextPage: null });
    try {
      res.json(await provider.search(keyword, page));
    } catch (error) {
      res.status(502).json({ error: error.message || '搜索失败' });
    }
  });

  app.get('/api/sources/:source/detail', auth, async (req, res) => {
    if (!needUser(req, res)) return;
    const provider = providerOf(req, res);
    if (!provider) return;
    try {
      /* 详情要连打列表页 + 详情页，比单页慢，给 18 秒；命中缓存则是毫秒级 */
      const id = String(req.query.id || '');
      res.json(publicDetail(await withTimeout(detailOf(provider, id), 18000, '详情')));
    } catch (error) {
      res.status(502).json({ error: error.message || '详情加载失败' });
    }
  });

  /**
   * 某一集的播放信息。
   *   net=3（默认）→ source 换成后端 media 令牌地址，播放器直接播，令牌绑账号 10 分钟。
   *   net=1 仅直连 → source 就是源站真实地址，一个字节都不经后端；headers 给能注入请求头的端用。
   *   net=2 仅代理 → 令牌里带代理，后端经代理取流。
   */
  app.get('/api/sources/:source/episode', auth, async (req, res) => {
    if (!needUser(req, res)) return;
    const provider = providerOf(req, res);
    if (!provider) return;
    const id = String(req.query.id || '');
    const number = Math.max(1, Number(req.query.episode) || 1);
    const { mode: net, proxy, badProxy } = netOf(req, deps);
    // carry=1 的原生端（手机 / 电视 / 桌面）带得了凭据，也自己带局域网代理直连源站：
    // 「仅代理」对它们就是下发源站真实地址，媒体流一个字节都不经后端。代理地址是端侧
    // 局域网端口，后端在公网根本连不上，发给后端只会让取流失败。
    // 只有 WebUI（不带 carry，浏览器带不了凭据）的「仅代理」才需要后端签发令牌代取。
    const carry = req.query.carry === '1';
    if (net === NET_PROXY && !carry && !proxy) {
      return res.status(400).json({
        error: badProxy
          ? '代理地址格式不支持，只接受 http:// 或 socks5://'
          : '「仅代理」还没给后端配代理地址：让管理员在管理台配好',
      });
    }
    try {
      const info = await provider.episode(id, number);
      const headers = {};
      if (info.referer) headers.Referer = info.referer;
      if (info.cookie) headers.Cookie = info.cookie;
      if (info.userAgent) headers['User-Agent'] = info.userAgent;

      /*
       * 有些源的「页面」和「媒体」是两套风控：帝果的详情页只是让你看，真取分片时
       * 机房出口一律 403/超时。这类源声明 mediaProxy，令牌里直接预置管理台代理 ——
       * 与其让播放器先吃一次 403 再回退（用户看到的是黑屏闪一下），不如一开始就走对的路。
       * 没配代理时仍走直连，下面的取流兜底还会再试一次。
       *
       * 「仅直连」被自动降级成后端转发时也必须带这个代理：以前那条分支签出来的令牌
       * 没有代理，取流先直连撞 403 / 超时，三轮重试之后才换代理 —— 播放器早就不等了。
       * 这正是「WebUI 选仅直连，帝果提示已走后端转发却怎么都播不了」的根。
       */
      /*
       * 令牌代理只服务于「后端代取」的两条路：WebUI 的仅代理（不带 carry，浏览器带不了凭据）
       * 和后端转发（net=3）。这两种情形代理是配给后端的，用管理台那条住宅出口；
       * mediaProxy 源（帝果）的媒体服务器也只认它。
       * 手机/电视/桌面的「仅代理」带 carry=1，上面已改成本机带局域网代理直连，不走令牌。
       */
      const managedProxy = deps && deps.getProxy ? safeProxy(deps.getProxy()) : '';
      const mediaProxy = (provider.mediaProxy && managedProxy) || proxy || '';
      const issueMediaToken = () => issueToken(req.user.id, {
        url: info.url,
        referer: info.referer,
        cookie: info.cookie,
        userAgent: info.userAgent,
        source: provider.id,
        id,
        episode: number,
        proxy: mediaProxy || undefined,
      });

      if (net === NET_DIRECT && provider.noDirect && !carry) {
        // 这个源只能后端代取（比如剧果的 CloudFront 签名 Cookie 浏览器带不上），
        // 与其让用户看到莫名 403，不如自动降级并说明原因
        const notice = provider.noDirectReason
          || `${provider.name}的分片要签名 Cookie / Referer，浏览器跨域带不上，已自动改由后端转发`;
        const token = issueMediaToken();
        return res.json({
          id,
          episode: number,
          title: info.title || '',
          cover: info.cover || '',
          source: `${baseUrlOf(req)}${/\\.mp4(\\?|$)/i.test(info.url) ? '/api/sources/stream' : '/api/sources/play.m3u8'}?t=${token}`,
          net: NET_BACKEND,
          fallback: true,
          notice,
          nextUrl: '',
        });
      }

      // 下发源站真实地址，让端侧自己带凭据取流。两条路都走这里：
      //   net=1 仅直连（端侧开全局 VPN，走系统栈）；
      //   net=2 仅代理 + carry=1（原生端带自己的局域网代理直连）。
      // 媒体流一个字节都不经后端 —— 后端的公网出口连不到端侧的局域网代理端口。
      if (net === NET_DIRECT || (net === NET_PROXY && carry)) {
        return res.json({
          id,
          episode: number,
          title: info.title || '',
          cover: info.cover || '',
          source: info.url,
          direct: true,
          net,
          // 源站只认这套头：Referer 决定防盗链，Cookie 是 CloudFront 签名 / 登录态。
          // 客户端必须原样贴到清单、分片、密钥三条请求上，少一条就 403。
          headers,
          requiresCredentials: Boolean(info.cookie),
          mimeType: /\.mp4(\?|$)/i.test(info.url) ? 'video/mp4' : 'application/vnd.apple.mpegurl',
          nextUrl: '',
        });
      }

      const token = issueMediaToken();
      res.json({
        id,
        episode: number,
        title: info.title || '',
        cover: info.cover || '',
        // 后缀决定播放器怎么解：mp4 挂 .m3u8 会被当 HLS 解析，直接报 manifest 错误
        source: `${baseUrlOf(req)}${/\\.mp4(\\?|$)/i.test(info.url) ? '/api/sources/stream' : '/api/sources/play.m3u8'}?t=${token}`,
        net,
        nextUrl: '',
      });
    } catch (error) {
      res.status(502).json({ error: error.message || '播放地址解析失败' });
    }
  });

  /**
   * 封面：接口型源的封面是普通图片，客户端按 data URI 渲染，统一从后端取。
   * 只放行公网 http/https，避免被当成内网探测跳板。
   */
  /*
   * 封面不走 Bearer：<img src> 带不上 Authorization 头，加了鉴权就等于所有私密封面
   * 全是 401 破图。这里和 /api/huangguo-proxy 同一档：匿名可取，但只放行公网 http(s)、
   * 有大小上限、且必须是图片（解不出来就 404，让前端走占位图）。
   */
  app.get('/api/sources/:source/cover', async (req, res) => {
    let target;
    try {
      target = new URL(String(req.query.url || ''));
    } catch {
      return res.status(400).json({ error: '无效封面地址' });
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return res.status(400).json({ error: '仅支持 http/https' });
    try {
      await assertPublicUrl(target.toString());
    } catch (error) {
      return res.status(403).json({ error: error.message });
    }
    // 有些封面 CDN 只认「住宅 IP / 手机网络」，机房出口一律 403。
    // 客户端带 redirect=1 时由它自己去取：图片从手机发出，跟后端出口无关。
    if (req.query.redirect === '1') return res.redirect(302, target.toString());
    const provider = byId.get(String(req.params.source || '')) || null;
    /*
     * 取不到图时的退路：帝果这类站的图床只认住宅/手机出口，机房 IP 直接掐。
     * 后端怎么试都不成时把原始地址还给浏览器，让图从用户自己的网络出去 ——
     * 这正是「手机上能看、WebUI 一片无封面」的差别所在。
     */
    const handOverToClient = () => {
      if (provider && provider.coverDirect) {
        res.setHeader('Cache-Control', 'no-store');
        return res.redirect(302, target.toString());
      }
      return res.status(404).end();
    };
    /*
     * 图床已经判定不通时给 503 而不是 404：手机端收到 404 会以为「后端没这张图」，
     * 再自己直连试 8 秒 —— 同一张挂住的图，手机出口也一样不通，纯属白等。
     * 503 让它立刻放弃，只画占位色块。帝果例外（302 让手机自己取，它认手机出口）。
     */
    if (!(provider && provider.coverDirect) && isCoverHostBroken(target.toString())) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(503).json({ error: '封面图床暂时不可达，稍后自动恢复' });
    }
    try {
      /* 取图/解密/判魔数全在 loadCover 里，预热走的是同一份，命中就是内存直出 */
      const entry = await loadCover(String(req.params.source || ''), target.toString());
      if (!entry) return handOverToClient();
      res.setHeader('Content-Type', entry.type);
      res.setHeader('Cache-Control', 'private, max-age=600');
      res.end(entry.body);
    } catch (error) {
      if (provider && provider.coverDirect) return handOverToClient();
      res.status(502).json({ error: error.message || '封面下载失败' });
    }
  });

  // 媒体（m3u8 + 分片）：不需要 auth，靠令牌本身鉴权（播放器不会带 Bearer）
  app.get('/api/sources/stream', (req, res) => stream(req, res, deps).catch(() => res.status(500).end()));
  // 同一个处理器的 .m3u8 别名：给只会看后缀选解复用器的播放器（ExoPlayer、部分电视端）
  app.get('/api/sources/play.m3u8', (req, res) => stream(req, res, deps).catch(() => res.status(500).end()));
}

module.exports = { mount, list };
