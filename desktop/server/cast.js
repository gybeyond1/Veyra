'use strict';
/*
 * 剧集「演员表 / 参演作品」统一数据层（2026-12-12 反编译 + 真机实测）。
 *
 * 两条链路（同一个返回契约）：
 *   真人剧 content_type=1    → video_detail.video_data.celebrities[]
 *   漫剧   content_type=1004 → celebrity/list/v1/?series_id&list_type=3
 *                              → main_creator_user_list（主演/配角/出品方分组）
 * 点头像看作品：
 *   真人剧 → celebrity/works/v1/?encrypted_celebrity_ids=
 *   漫剧   → /novel/commentapi/user/profile/{uid}/v1/ 的 data_list[].video
 *
 *  sorting：出品方永远第一，然后主演、配角。
 * 签名走 hongguo-v5（73532 版本，实测与 celebrity 接口匹配）。
 * 直连 https，带 gzip 解压；失败返回空数组，调用方静默降级，不影响详情/播放。
 */
const https = require('https');
const { parseJsonPreservingIds } = require('./hongguo-content');
const zlib = require('zlib');
const V5 = require('./hongguo-v5');

const HOSTS = [
  'https://api5-normal-sinfonlinea.fqnovel.com',
  'https://api5-normal-sinfonlinec.fqnovel.com',
  'https://api5-normal-sinfonlineb.fqnovel.com',
];
const UA = 'com.phoenix.read/73532 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)';
const HEADERS_BASE = { 'User-Agent': UA, 'Accept': 'application/json', 'x-ss-dp': '8662', 'lc': '101' };

function vals(e) {
  const v = { ...V5.DEVICE };
  for (const k of ['version_code', 'manifest_version_code', 'update_version_code', 'pv_player']) v[k] = '73532';
  v.version_name = '7.3.5.32';
  Object.assign(v, e || {});
  return v;
}

function requestText(url, headers, method = 'GET', bodyText, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const doReq = (u) => {
      const opts = { headers, timeout: timeoutMs, method };
      const req = https.request(new URL(u), opts, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let buf = Buffer.concat(chunks);
          if ((res.headers['content-encoding'] || '').includes('gzip')) {
            try { buf = zlib.gunzipSync(buf); } catch (e) { /* 保留原样 */ }
          }
          if (res.statusCode < 200 || res.statusCode >= 300) return resolve('');
          resolve(buf.toString('utf8'));
        });
      });
      req.on('error', () => resolve(''));
      req.on('timeout', () => { req.destroy(); resolve(''); });
      if (bodyText != null) req.write(bodyText);
      req.end();
    };
    doReq(url);
  });
}

/** 签名后 GET（多域名回退） */
async function apiGet(path, extra) {
  for (const host of HOSTS) {
    try {
      const s = V5.sign(host + path, vals(extra), null, Date.now());
      const text = await requestText(s.url, { ...s.headers, ...HEADERS_BASE });
      if (!text || text[0] !== '{') continue;
      const j = parseJsonPreservingIds(text);
      if (Number(j.code ?? -1) === 0) return j;
    } catch (e) { /* 换域名 */ }
  }
  return null;
}

/** 签名后 POST video_detail */
async function videoDetail(seriesId) {
  for (const host of HOSTS) {
    try {
      const bodyText = JSON.stringify({ series_id: String(seriesId) });
      const s = V5.sign(host + '/novel/player/video_detail/v1/', vals(), bodyText, Date.now());
      const text = await requestText(s.url, {
        ...s.headers, ...HEADERS_BASE, 'Content-Type': 'application/json',
      }, 'POST', bodyText);
      if (!text || text[0] !== '{') continue;
      const j = parseJsonPreservingIds(text);
      if (Number(j.code ?? -1) === 0) return j;
    } catch (e) { /* 换域名 */ }
  }
  return null;
}

function uidFromSchema(schema) {
  try { return new URL(String(schema)).searchParams.get('uid') || ''; } catch (e) { return ''; }
}

const DUTY_ORDER = { '出品方': 0, '主演': 1, '配角': 2 };

/**
 * 取一部剧的演员表。
 * @returns {{contentType:number, actors:Array<{name,duty,role,avatar,uid,encId,intro}>}}
 */
async function getCast(seriesId) {
  const sid = String(seriesId || '').trim();
  if (!/^\d+$/.test(sid)) return { contentType: 0, actors: [] };

  const vd = await videoDetail(sid);
  const vdata = (vd && vd.data && vd.data.video_data) || {};
  const contentType = Number(vdata.content_type || 0);
  const actors = [];

  // —— 真人剧：video_detail.celebrities[] ——
  const celebs = Array.isArray(vdata.celebrities) ? vdata.celebrities : [];
  if (celebs.length) {
    for (const c of celebs) {
      const name = String(c.nickname || c.name || '').trim();
      if (!name) continue;
      actors.push({
        name,
        duty: '',                                   // 真人剧前端显示「角色 + 本名」
        role: String(c.sub_title || c.role_name || '').replace(/^饰\s*/, ''),
        avatar: normalizeAvatar(c.avatar),
        uid: uidFromSchema(c.schema),
        encId: String(c.encrypted_celebrity_id || ''),
        intro: String(c.intro || '').trim(),
      });
    }
  }

  /* —— celebrity/list?list_type=3（主演/配角/出品方分组）——
     漫剧：video_detail 没有 celebrities，这里取全部分组作为演员表；
     真人剧：video_detail 已给出演员+角色，但不含出品方，这里只补「出品方」一组，
             其余分组不要（否则和 role 演员重复、还会冒出编剧/导演）。
     实测真人剧该接口也返回出品方，且演员名与 video_detail 一致。 */
  if (!actors.length || contentType === 1) {
    const j = await apiGet('/reading/user/celebrity/list/v1/', {
      series_id: sid, list_type: '3', offset: '0', count: '50',
    });
    const groups = (j && j.data && j.data.main_creator_user_list) || [];
    const producerOnly = actors.length > 0;   // 真人剧已有演员 → 只补出品方
    const seen = new Set(actors.map(a => a.name));
    for (const g of groups) {
      const duty = String(g.group_type || '').trim();
      if (producerOnly && duty !== '出品方') continue;
      for (const u of (Array.isArray(g.ugc_user_infos) ? g.ugc_user_infos : [])) {
        const b = u.base_info || {};
        const name = String(b.user_name || '').trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        actors.push({
          name,
          duty,
          role: '',
          avatar: normalizeAvatar(b.user_avatar),
          uid: String(u.user_id || b.user_id || ''),
          encId: '',
          intro: String(b.description || '').trim(),
        });
      }
    }
  }

  // 排序：出品方 → 主演 → 配角 → 其它；同组内保持原顺序
  actors.sort((a, b) => (DUTY_ORDER[a.duty] ?? 9) - (DUTY_ORDER[b.duty] ?? 9));
  return { contentType, actors };
}

/**
 * 把带签名的 HEIC 原图地址换成网站列表在用的 JPEG 模板（与端侧 HongguoApi.normalizeCover 同款）。
 * celebrity/works、commentapi profile 返回的 cover 是 p*-reading-sign.fqnovelpic.com/…~tplv-*.heic
 * 的带签名 HEIC —— WebView/Chromium 都解不了，换域名 + 换模板即可拿到 200 image/jpeg。
 * 换不动就原样返回（后面的 cover 桥接还有 ffmpeg/ImageDecoder 兜底）。
 */
/**
 * 演员头像换成能直接出图的 JPEG 模板（2026-12-27 实测）。
 * 真人剧 celebrities[].avatar 是 p*-novel-sign.byteimg.com/…~tplv-resize:200:0.heic
 * 的带签名 HEIC：签名图床直连超时、Chromium 也解不了 HEIC，桌面端头像整排空白；
 * 换成 p*-novel.byteimg.com 同路径 ~tplv-resize:200:0.image 立刻 200 image/jpeg。
 * 出品方头像是 reading-sign 的 .jpeg 签名图、原样能出，换模板反而 403，不要动它；
 * 只有带 .heic 的才换。换不动原样返回，后面本机封面代理还有 ffmpeg 转码兜底。
 */
function normalizeAvatar(url) {
  const u = String(url || '').replace(/^http:/, 'https:');
  if (!/\.heic(\?|$)/i.test(u)) return u;
  const m = u.match(/^https:\/\/(p\d+)-(?:novel-sign\.byteimg|reading-sign\.fqnovelpic)\.com(\/.*)$/);
  if (!m) return u;
  const path = m[2].split('?')[0].replace(/~tplv-[^/]*$/, '~tplv-resize:200:0.image');
  return 'https://' + m[1] + '-novel.byteimg.com' + path;
}

function normalizeCover(url) {
  const u = String(url || '').replace(/^http:/, 'https:');
  const m = u.match(/^https:\/\/(p\d+)-reading-sign\.fqnovelpic\.com(\/.*)$/);
  if (!m) return u;
  let path = m[2].split('?')[0].replace(/~tplv-[^/]*$/, '~tplv-shrink:640:0.image');
  return 'https://' + m[1] + '-novel.byteimg.com' + path;
}

/**
 * 点头像后取某演员的参演作品。
 * 漫剧角色用 uid 走 commentapi profile；真人剧用 encId 走 celebrity/works。
 * @returns {Array<{title,cover,seriesId,copyright,subTitle,playCnt}>}
 */
async function getActorWorks(uid, encId) {
  const out = [];
  // 漫剧角色（uid）
  if (uid && /^\d+$/.test(String(uid))) {
    const j = await apiGet('/novel/commentapi/user/profile/' + encodeURIComponent(String(uid)) + '/v1/', { aid: '8662' });
    const dl = (j && j.data && j.data.data_list) || [];
    for (const row of dl) {
      const v = row && row.video;
      if (!v) continue;
      const c = v.common || {};
      const title = String(c.title || '').trim();
      const seriesId = String(v.video_id || '');
      if (!title || !/^\d+$/.test(seriesId)) continue;
      const sub = (Array.isArray((v.expand || {}).sub_title_list) ? v.expand.sub_title_list : [])
        .map(x => x && x.text).filter(Boolean).join('·');
      out.push({
        title,
        cover: normalizeCover(c.cover),
        seriesId,
        copyright: '',
        subTitle: sub,
        playCnt: Number((v.stat || {}).play_cnt || 0),
      });
    }
    if (out.length) return out;
  }
  // 真人剧演员（encrypted_celebrity_id）
  if (encId) {
    const j = await apiGet('/reading/user/celebrity/works/v1/', {
      encrypted_celebrity_ids: encId, offset: '0', count: '20', req_scene: '0',
    });
    const works = (j && j.data && j.data.works) || {};
    for (const k of Object.keys(works)) {
      const vl = (works[k] && works[k].video_list) || [];
      for (const v of vl) {
        const title = String(v.title || '').trim();
        if (!title) continue;
        out.push({
          title,
          cover: normalizeCover(v.cover),
          seriesId: String(v.series_id || ''),
          copyright: String(v.copyright || ''),
          subTitle: String(v.sub_title || ''),
          playCnt: Number(v.play_cnt || 0),
        });
      }
    }
  }
  return out;
}

module.exports = { getCast, getActorWorks };
