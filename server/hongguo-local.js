'use strict';
/*
 * 本地 v5 取址（桌面端脱离后端的核心）。
 * 复用 hongguo-v5.js 的签名 + hongguo-app.js 的 CENC key 派生，
 * 直连红果官方接口拿播放地址与分集列表。签名与手机端 HongguoDirect/HongguoAppApi 同源。
 * 不依赖 hongguo-fetch（127.0.0.1:18098）或任何后端服务。
 */
const https = require('https');
const zlib = require('zlib');
const V5 = require('./hongguo-v5');

const HOSTS = [
  'https://api5-normal-sinfonlinea.fqnovel.com',
  'https://api5-normal-sinfonlineb.fqnovel.com',
  'https://api5-normal-sinfonlinec.fqnovel.com',
];
const PLAYER_PATH = '/novel/player/multi_video_model/player/v1';
const PLAYER_PATH_V5 = '/novel/player/multi_video_model/v1/';
const PLAYER_PATH_FLAT = '/novel/player/multi_video_model/player/v1/';
const TAB_PATH = '/reading/bookapi/video_tab/multi_video_model/v1/';
const DETAIL_PATH = '/novel/player/video_detail/v1/';
const ALBUM_PATH = '/novel/player/album_detail/v1/';
const PLAYBACK_UA = 'com.phoenix.read/74532 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)';
const TAB_UA = 'com.phoenix.read/73932 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)';
const DETAIL_UA = 'com.phoenix.read/71532 (Linux; U; Android 9; SM-N9860; Build/PQ3A.190705.10241111;tt-ok/3.12.13.20)';
const VERSION_NAME = '7.4.5.32';
const MODEL_LEVEL = 4;

let deriveKeyFn = null;
function setDeriveKey(fn) { deriveKeyFn = fn; }

// 设备身份：与手机端 HongguoV5.DEVICE 同款，用固定 19 位设备号。
// 桌面端没有 device_register 的持久化，用稳定的随机对（进程内一致即可，签名与 query 同源）。
const DEVICE_ID = String(1000000000000000000n + (BigInt(Math.floor(Math.random() * 0x7fffffff)) % 8000000000000000000n));
const IID = String(1000000000000000000n + (BigInt(Math.floor(Math.random() * 0x7fffffff)) % 8000000000000000000n));
const CDID = 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'.replace(/x/g, () => Math.floor(Math.random() * 16).toString(16).toUpperCase());

/** 播放接口完整参数集（顺序照官方，签名按这个顺序算）。 */
function playerQuery(now) {
  return {
    device_platform: 'android', os: 'android', ssmix: 'a', _rticket: String(now),
    cdid: CDID, channel: 'update_64', aid: '8662', app_name: 'novelread',
    version_code: '74532', version_name: VERSION_NAME, manifest_version_code: '74532',
    update_version_code: '74532', resolution: '1280*2772', dpi: '520',
    device_type: '25053RT47C', device_brand: 'Redmi', language: 'zh', os_api: '36',
    os_version: '16', ac: 'wifi', host_abi: 'arm64-v8a', dragon_device_type: 'phone',
    pv_player: '74532', compliance_status: '0', need_personal_recommend: '1',
    player_so_load: '1', is_android_pad_screen: '0', iid: IID, device_id: DEVICE_ID,
  };
}
/** 分集/详情接口参数：基于 DEVICE 表，版本号改写 72232。 */
function detailValues() {
  const v = { ...V5.DEVICE };
  for (const k of ['version_code', 'manifest_version_code', 'update_version_code', 'pv_player']) v[k] = '72232';
  v.version_name = '7.2.2.32';
  v.iid = IID;
  v.device_id = DEVICE_ID;
  return v;
}

/** 发一个 POST（body 可为 gzip 后的 Buffer），自动解压响应。返回文本或 null（含 200/0B）。 */
function post(url, headers, body, timeoutMs = 20000, diag) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request(u, {
      method: 'POST', headers, timeout: timeoutMs,
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        let buf = Buffer.concat(chunks);
        if ((res.headers['content-encoding'] || '').includes('gzip')) {
          try { buf = zlib.gunzipSync(buf); } catch (e) { /* 保留原样 */ }
        }
        const text = buf.toString('utf8');
        // 诊断：把每个域名的真实 HTTP 状态与响应体大小留下，别再吞掉
        const preview = text && text[0] === '{' ? '' : text.slice(0, 40).replace(/\s+/g, ' ');
        if (diag) diag.push(`HTTP${res.statusCode}/${buf.length}B${preview ? '[' + preview + ']' : ''}`);
        if (res.statusCode < 200 || res.statusCode >= 300) return resolve(null);
        resolve(text.length ? text : null);
      });
    });
    req.on('error', (e) => { if (diag) diag.push('网络:' + (e.code || e.message)); reject(e); });
    req.on('timeout', () => { if (diag) diag.push(`超时${Math.round(timeoutMs / 1000)}s`); req.destroy(new Error('请求超时')); });
    req.write(body);
    req.end();
  });
}

/** GET 请求（制作方/相关作品接口用），带 gzip 解压与超时 */
function getText(url, headers, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const req = https.get(new URL(url), { headers, timeout: timeoutMs }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        let buf = Buffer.concat(chunks);
        if ((res.headers['content-encoding'] || '').includes('gzip')) { try { buf = zlib.gunzipSync(buf); } catch (e) { } }
        if (res.statusCode < 200 || res.statusCode >= 300) return resolve(null);
        resolve(buf.toString('utf8') || null);
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('请求超时')));
  });
}
function gzip(buf) { return zlib.gzipSync(buf); }
function firstUrl(row) {
  const main = String(row.main_url || '');
  if (main.startsWith('http')) return main;
  if (main) {
    try { const d = Buffer.from(main, 'base64').toString('utf8').trim(); if (d.startsWith('http')) return d; } catch (e) { }
  }
  const backup = String(row.backup_url || '');
  if (backup.startsWith('http')) return backup;
  const list = row.backup_url_list;
  if (Array.isArray(list)) for (const item of list) if (String(item).startsWith('http')) return String(item);
  return '';
}

/** 解析 multi_video_model 响应 → { url, key, quality } 或 null。 */
function parsePlay(text, vid) {
  if (!text || !text.trim()) return null;
  let json;
  try { json = JSON.parse(text); } catch (e) { return null; }
  if (Number(json.code ?? json.Code ?? 0) !== 0) return null;
  const data = json.data;
  if (!data) return null;
  let entries = data['1004'] || data.video_model_data || data;
  let entry = entries[vid];
  if (!entry) {
    // 有些响应按唯一 key 挂，vid 找不到时取第一个对象
    const keys = Object.keys(entries).filter(k => entries[k] && typeof entries[k] === 'object');
    if (keys.length) entry = entries[keys[0]];
  }
  if (!entry) return null;
  let model = entry.video_model;
  if (typeof model === 'string') {
    try { model = JSON.parse(model); } catch (e) {
      try { model = JSON.parse(Buffer.from(model, 'base64').toString('utf8')); } catch (e2) { return null; }
    }
  }
  if (!model || typeof model !== 'object') return null;
  let source = model;
  const list0 = model.video_list;
  const hasInline = (Array.isArray(list0) && list0.length) || (list0 && typeof list0 === 'object' && !Array.isArray(list0) && Object.keys(list0).length);
  if (!hasInline) {
    const fallback = String(model.fallback_api || '');
    if (!fallback) return null;
    // fallback 二次请求由调用方异步处理较复杂，本地链里这一步命中率低，直接跳过
    return null;
  }
  let rows = [];
  if (Array.isArray(list0)) rows = list0.filter(r => r && typeof r === 'object');
  else if (list0 && typeof list0 === 'object') rows = Object.values(list0).filter(r => r && typeof r === 'object');
  if (!rows.length) return null;
  let best = null, bestScore = -1;
  for (const row of rows) {
    const meta = row.video_meta || {};
    const codec = String(row.codec_type || meta.codec_type || '').toLowerCase();
    if (codec.includes('bytevc2') || codec.includes('h266') || codec.includes('vvc')) continue;
    let height = Number(meta.vheight) || 0;
    if (height <= 0) height = Number(meta.vwidth) || 0;
    if (height <= 0) height = Number(row.vheight || row.height) || 0;
    const score = height * 10 + (codec === 'h264' || codec === 'avc' || codec === 'avc1' ? 1 : 0);
    if (score > bestScore) { bestScore = score; best = row; }
  }
  if (!best) return null;
  const url = firstUrl(best);
  if (!url) return null;
  let key = '';
  let spade = String(best.spade_a || '');
  if (!spade && best.encrypt_info) spade = String(best.encrypt_info.spade_a || '');
  if (spade && deriveKeyFn) {
    try { key = deriveKeyFn(spade); } catch (e) { key = ''; }
  }
  const meta = best.video_meta || {};
  let quality = String(meta.definition || best.definition || '');
  const num = quality.replace(/[^0-9]/g, '');
  quality = num || (meta.vheight ? String(meta.vheight) : '');
  return { url, key, quality };
}

/** 尝试一种 shape 的播放取址，成功返回 {url,key,quality}，失败返回 null。 */
async function fetchPlayerShape(host, vid, album, shape, now, diag) {
  const values = playerQuery(now);
  const group = album ? '1001' : '1004';
  const grouped = '{"biz_param":{"detail_page_version":0,"device_level":' + MODEL_LEVEL + ','
    + '"disable_digg_stat":false,"disable_video_relate_book":false,'
    + '"need_all_video_definition":true,"need_mp4_align":false,'
    + '"use_os_player":false,"use_server_dns":false,"video_platform":1024},'
    + '"mixed_video_id_map":{"' + group + '":["' + vid + '"]},"dr_scene":"player"}';
  let endpoint, payload;
  if (shape === 'v5path') {
    endpoint = host + PLAYER_PATH_V5; payload = grouped;
  } else if (shape === 'flat') {
    endpoint = host + PLAYER_PATH_FLAT;
    payload = '{"video_id":"' + vid + '","biz_param":{'
      + '"detail_page_version":0,"device_level":1,"disable_digg_stat":false,'
      + '"disable_video_relate_book":false,"from_video_id":"","need_all_video_definition":true,'
      + '"need_mp4_align":false,"use_os_player":false,"use_server_dns":false,'
      + '"video_id_type":' + (album ? 1 : 0) + ',"video_platform":3,"source":0}}';
  } else {
    endpoint = host + PLAYER_PATH; payload = grouped;
  }
  const body = gzip(Buffer.from(payload, 'utf8'));
  const signed = V5.signPlayback(endpoint, values, body, now);
  const headers = {
    ...signed.headers,
    'User-Agent': PLAYBACK_UA, 'x-ss-dp': '8662',
    'Accept': 'application/json; charset=utf-8,application/x-protobuf',
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Encoding': 'gzip',
    'x-ss-stub': V5.hexText(V5.md5(body)).toUpperCase(),
    'lc': '101',
    'x-reading-request': now + '-' + Math.abs(Math.floor(Math.random() * 1000000000)),
    'x-xs-from-web': '0',
  };
  const text = await post(signed.url, headers, body, 20000, diag);
  const got = parsePlay(text, vid);
  if (diag && !got) diag.push('响应里没有可用片源(可能版本/签名被拒)');
  return got;
}

/** video_tab GET 兜底：手机端已验证能出片的绿路。 */
function tabQuery(vid, now) {
  // 与手机端 HongguoDirect.deviceQuery + video_tab 专用参数逐项对齐。
  // 之前误用 playerQuery（版本号 74532 + 一堆 POST 参数），video_tab 只回 PARAM_INVALID。
  const values = {
    aid: '8662', app_name: 'novelread', version_code: '74532', version_name: VERSION_NAME,
    channel: 'update_64', device_platform: 'android', device_type: '25053RT47C',
    device_brand: 'Redmi', os_version: '16', os_api: '36', update_version_code: '74532',
    iid: IID, cdid: CDID, device_id: DEVICE_ID,
    video_id: vid, video_id_type: '0', device_level: '1',
    need_all_video_definition: '1', need_mp4_align: '0', use_os_player: '0',
    video_platform: '1024', source: '0', from_video_id: '', _rticket: String(now),
  };
  return values;
}

async function fetchTab(vid, now, diag) {
  const host = HOSTS[0];
  const values = tabQuery(vid, now);
  const endpoint = host + TAB_PATH;
  const body = Buffer.alloc(0);
  const signed = V5.signPlayback(endpoint, values, body, now);
  const headers = {
    ...signed.headers,
    'User-Agent': TAB_UA,
    'Accept': 'application/json; charset=utf-8',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  };
  // 关键：video_tab 是 GET，必须删掉 POST 专用头，否则服务端回空包。
  delete headers['x-ss-stub'];
  delete headers['Content-Type'];
  delete headers['Content-Encoding'];
  const u = new URL(signed.url);
  return new Promise((resolve, reject) => {
    const req = https.get(u, { headers, timeout: 20000 }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        let buf = Buffer.concat(chunks);
        if ((res.headers['content-encoding'] || '').includes('gzip')) { try { buf = zlib.gunzipSync(buf); } catch (e) { } }
        const text = buf.toString('utf8');
        if (diag) diag.push(`tab HTTP${res.statusCode}/${buf.length}B`);
        resolve(parsePlay(text.length ? text : null, vid));
      });
    });
    req.on('error', (e) => { if (diag) diag.push('tab网络:' + (e.code || e.message)); reject(e); });
    req.on('timeout', () => { if (diag) diag.push('tab超时20s'); req.destroy(new Error('请求超时')); });
  });
}

/** 本地取流主入口：三 shape × 域名 + video_tab，任一出片即返回。 */
async function playDirect(seriesId, episode, album, opts = {}) {
  // 桌面端拿到的是 series_id + episode 序号，需要先定位 vid。
  // 若调用方已传 vid（opts.vid），直接用；否则用分集列表解析第 episode 集 vid。
  let vid = String(opts.vid || '').trim();
  if (!vid) {
    const detail = await episodeVids(seriesId, opts);
    vid = detail.vids[episode - 1] || '';
    album = album || detail.album;
  }
  if (!vid) throw new Error('本地取流定位不到 vid（分集列表没返回）');
  const now = Date.now();
  const diag = [`vid=${vid}`];
  const shapes = ['legacy', 'v5path', 'flat'];
  for (const shape of shapes) {
    for (const host of HOSTS) {
      const step = [];
      try {
        const got = await fetchPlayerShape(host, vid, album, shape, now, step);
        if (got && got.url) return { ...got, vid, mode: `v5-${shape}·${host.includes('sinfonlinea') ? 'a' : host.includes('sinfonlinec') ? 'c' : 'b'}` };
      } catch (e) { step.push(e instanceof Error ? e.message : String(e)); }
      diag.push(`${shape}/${host.includes('sinfonlinea') ? 'a' : host.includes('sinfonlinec') ? 'c' : 'b'}:${step.join(',') || '空'}`);
    }
  }
  const tabStep = [];
  try {
    const tab = await fetchTab(vid, now, tabStep);
    if (tab && tab.url) return { ...tab, vid, mode: 'v5-video_tab' };
  } catch (e) { tabStep.push(e instanceof Error ? e.message : String(e)); }
  diag.push(`video_tab:${tabStep.join(',') || '无片源'}`);
  throw new Error('本地 v5 取流失败 → ' + diag.join(' | '));
}

/** 分集列表：v5 签名 video_detail/v1（三域名 + 播放布局两轮）→ {vids, album, title, cover, episodeCnt}。 */
async function episodeVids(seriesId, opts = {}) {
  const payload = Buffer.from(JSON.stringify({ series_id: String(seriesId) }), 'utf8');
  const values = detailValues();
  const now = Date.now();
  const diag = [];
  // 第一轮：全套签名
  for (const host of HOSTS) {
    const step = [];
    try {
      const signed = V5.sign(host + DETAIL_PATH, values, payload, now);
      const headers = {
        ...signed.headers,
        'User-Agent': DETAIL_UA, 'Accept': 'application/json',
        'Content-Type': 'application/json; charset=UTF-8',
        'x-ss-stub': V5.hexText(V5.md5(payload)).toUpperCase(),
      };
      const text = await post(signed.url, headers, payload, 20000, step);
      const parsed = parseDetail(text, seriesId);
      if (parsed) return parsed;
      if (!step.length) step.push('响应无分集正文');
    } catch (e) { step.push(e instanceof Error ? e.message : String(e)); }
    diag.push(`sign/${host.includes('sinfonlinea') ? 'a' : host.includes('sinfonlinec') ? 'c' : 'b'}:${step.join(',')}`);
  }
  // 第二轮：模拟器布局播放签名
  for (const host of HOSTS) {
    const step = [];
    try {
      const signed = V5.signPlayback(host + DETAIL_PATH, values, payload, now);
      const headers = {
        ...signed.headers,
        'User-Agent': V5.APP_UA, 'Accept': 'application/json',
        'Content-Type': 'application/json; charset=UTF-8',
        'x-ss-stub': V5.hexText(V5.md5(payload)).toUpperCase(),
        'sdk-version': '2', 'x-xs-from-web': '0',
      };
      const text = await post(signed.url, headers, payload, 20000, step);
      const parsed = parseDetail(text, seriesId);
      if (parsed) return parsed;
      if (!step.length) step.push('响应无分集正文');
    } catch (e) { step.push(e instanceof Error ? e.message : String(e)); }
    diag.push(`playback/${host.includes('sinfonlinea') ? 'a' : host.includes('sinfonlinec') ? 'c' : 'b'}:${step.join(',')}`);
  }
  throw new Error('本地 v5 分集列表失败 → ' + diag.join(' | '));
}

function parseDetail(text, seriesId) {
  if (!text || !text.trim()) return null;
  let json;
  try { json = JSON.parse(text); } catch (e) { return null; }
  const data = json.data;
  if (!data) return null;
  const video = data.video_data;
  if (!video) return null;
  const list = video.video_list || [];
  const vids = [];
  for (const v of list) if (v && v.vid != null) vids.push(String(v.vid));
  if (!vids.length) {
    // UGC 合集走 album_detail 的分支由调用方按需扩展；这里先返回空，交后端兜底
    return null;
  }
  return {
    vids,
    album: false,
    title: String(video.series_title || ''),
    cover: String(video.series_cover || video.cover_url || ''),
    episodeCnt: Number(video.episode_cnt) || vids.length,
  };
}

/* ==================== 评论 / 时间轴弹幕（本地直连，不依赖后端） ====================
 * 与手机端 HongguoApi.readComments / 后端 redbookComments 同一条签名链：
 * 真机布局 signPlayback(url, values, body, now, {layout: LAYOUT_VEYRA}) + x-ss-stub。
 * 桌面端这里本机直连，关掉后端也能看到评论和弹幕。
 */
const COMMENT_HOST = 'https://api5-normal-sinfonlineb.fqnovel.com';
const COMMENT_PATH = '/novel/commentapi/comment/list/';
const COMMENT_UA = 'com.phoenix.read/74332 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)';

function commentValues() {
  const values = { ...V5.DEVICE };
  values.device_id = DEVICE_ID;
  values.iid = IID;
  for (const key of ['version_code', 'manifest_version_code', 'update_version_code', 'pv_player']) values[key] = '74332';
  values.version_name = '7.4.3.32';
  return values;
}

/** 发一次评论/弹幕签名请求，返回解析后的 JSON 或 null。 */
async function commentRequest(episodeId, payload, source, channel, timeoutMs = 20000) {
  const endpoint = COMMENT_HOST + COMMENT_PATH + encodeURIComponent(episodeId) + '/v1/';
  const bodyText = JSON.stringify(payload); // 必须字符串：签名与 stub 用字节，请求体也按字节发
  const body = Buffer.from(bodyText, 'utf8');
  const signed = V5.signPlayback(endpoint, commentValues(), body, Date.now(), { layout: V5.LAYOUT_VEYRA });
  const headers = {
    ...signed.headers,
    'User-Agent': COMMENT_UA, 'Accept': 'application/json',
    'Content-Type': 'application/json; charset=utf-8',
    'Comment-Source': String(source), 'Server-Channel': String(channel),
    'x-ss-stub': V5.hexText(V5.md5(body)).toUpperCase(),
  };
  const text = await post(signed.url, headers, body, timeoutMs);
  if (!text) return null;
  try { return JSON.parse(text); } catch (e) { return null; }
}

/** 分集评论：只读 20 条/页。返回 {items, nextCursor, hasMore, total}。 */
async function comments(seriesId, episodeId, cursor = '') {
  const payload = {
    comment_source: 4, server_channel: 18, group_id: String(episodeId), group_type: 30,
    comment_type: 4, sort: 1, need_count: true, count: 20, cursor: String(cursor || ''),
    aid: 8662, compliance_status: 0,
    business_param: { book_id: String(seriesId), req_type: 0 },
  };
  const root = await commentRequest(episodeId, payload, 4, 18);
  if (!root || Number(root.code ?? 0) !== 0) return { items: [], nextCursor: '', hasMore: false, total: 0 };
  const data = root.data || {};
  const info = data.common_list_info || {};
  const items = (data.data_list || []).map(w => w && w.comment).filter(Boolean).filter(c => {
    const common = c.common || {};
    return Number(common.status ?? -1) === 1;
  }).map(c => {
    const common = c.common || {};
    const content = common.content || {};
    const base = ((common.user_info || {}).base_info) || {};
    const stats = c.statistics || {};
    return {
      id: String(c.comment_id || ''),
      author: String(base.user_name || ''),
      avatar: /^https:/.test(String(base.user_avatar || '')) ? base.user_avatar : '',
      content: String(content.text || '').trim().slice(0, 2000),
      created: Number(common.create_timestamp || 0),
      likes: Number(stats.digg_count ?? stats.like_count ?? common.digg_count ?? 0),
    };
  }).filter(x => x.id && x.content);
  const next = String(info.cursor || '');
  const more = Boolean(info.has_more) && next && next !== cursor;
  return { items, nextCursor: more ? next : '', hasMore: Boolean(more), total: Number(info.total || items.length) };
}

/** 时间轴弹幕：按 [start,duration) 取一段，每条带 timeMS（毫秒）。 */
async function danmaku(seriesId, episodeId, start, duration) {
  start = Math.max(0, Number(start) || 0);
  duration = Number(duration) || 0;
  if (duration <= start) duration = start + 60000;
  const payload = {
    comment_source: 601, server_channel: 1000, group_id: String(episodeId), group_type: 30,
    comment_type: 20, sort: 1, count: 90, cursor: '', aid: 8662, compliance_status: 0,
    business_param: {
      book_id: String(seriesId), start_offset_time: start, playlet_item_duration: duration,
      need_danmaku_guide_type: [1, 3, 4, 2],
    },
  };
  const root = await commentRequest(episodeId, payload, 601, 1000);
  if (!root || Number(root.code ?? 0) !== 0) return { items: [], nextMS: duration, durationMS: duration };
  const data = root.data || {};
  const extra = data.extra || {};
  let next = Number(extra.next_query_danmaku_list_time || duration);
  if (next <= start) next = duration;
  const end = Math.min(next, duration);
  const seen = new Set();
  const items = (data.data_list || []).map(w => w && w.comment).filter(Boolean).filter(c => {
    const common = c.common || {};
    return Number(common.status ?? -1) === 1;
  }).map(c => {
    const common = c.common || {};
    const expand = c.expand || {};
    const content = common.content || {};
    return {
      id: String(c.comment_id || ''),
      text: String(content.text || '').replace(/[\u0000-\u001f\u2028\u2029]/g, ' ').trim(),
      timeMS: Number(expand.offset_time ?? -1),
    };
  }).filter(x => x.id && x.text && x.timeMS >= start && x.timeMS < end && !seen.has(x.id) && seen.add(x.id)).slice(0, 90);
  return { items, nextMS: end, durationMS: duration };
}

/* ---------------- 制作方 / 相关作品：对齐手机端 HongguoApi，全本地签名 ---------------- */
const SITE = 'https://hongguoduanju.com';
/** 官网 HTTPS GET（制作方作品走官网搜索，返回可直接显示的 JPEG 封面） */
function siteGetText(url, timeoutMs = 9000) {
  return new Promise((resolve) => {
    try {
      const req = https.get(new URL(url), {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122 Safari/537.36',
          'Referer': SITE + '/',
          'Accept': 'application/json, text/plain, */*',
        },
        timeout: timeoutMs,
      }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          let buf = Buffer.concat(chunks);
          if ((res.headers['content-encoding'] || '').includes('gzip')) {
            try { buf = zlib.gunzipSync(buf); } catch (e) { /* 原样 */ }
          }
          resolve(res.statusCode >= 200 && res.statusCode < 300 ? buf.toString('utf8') : '');
        });
      });
      req.on('error', () => resolve(''));
      req.on('timeout', () => { req.destroy(); resolve(''); });
    } catch (e) { resolve(''); }
  });
}
/** 署名/标题归一化：去空白 + 小写（对齐 Java normalize） */
function normText(t) { return String(t || '').replace(/\s+/g, '').toLowerCase(); }
/** 封面：官网搜索给的是 byteimg JPEG，直接用；HEIC 签名图跳过（桌面端 Chromium 解不了） */
function siteCover(video) {
  const names = ['cover', 'series_cover', 'cover_url', 'series_cover_url', 'thumb_url', 'horizontal_cover', 'poster', 'image'];
  for (const n of names) {
    const raw = video && video[n];
    if (typeof raw === 'string' && raw && !/\.heic/i.test(raw)) return raw;
  }
  return '';
}
const EXTRA_HOSTS = [
  'https://api5-normal-sinfonlinec.fqnovel.com',
  'https://api5-normal-hl.fqnovel.com',
  'https://api5-normal-lf.fqnovel.com',
];
function extraValues(bookId, from) {
  const v = { ...V5.DEVICE };
  for (const k of ['version_code', 'manifest_version_code', 'update_version_code', 'pv_player']) v[k] = '72232';
  v.version_name = '7.2.2.32';
  v.iid = IID;
  v.device_id = DEVICE_ID;
  if (bookId) v.book_id = String(bookId);
  if (from) v.from = from;
  return v;
}
/** 制作方：multi-detail 批量详情里取 author / media_id（与手机端同接口同签名） */
async function producer(seriesId) {
  const values = extraValues(seriesId, '');
  values.book_type = '2';
  for (const host of EXTRA_HOSTS) {
    try {
      const signed = V5.sign(host + '/reading/bookapi/multi-detail/v1/', values, null, Date.now());
      const headers = { ...signed.headers, 'User-Agent': V5.APP_UA, 'Accept': 'application/json' };
      const text = await getText(signed.url, headers);
      if (!text) continue;
      const root = JSON.parse(text);
      if (Number(root.code ?? -1) !== 0) continue;
      const rows = Array.isArray(root.data) ? root.data : [];
      const row = rows.find(r => String(r && r.book_id) === String(seriesId)) || rows[0];
      const name = String((row && row.author) || '').trim();
      if (!name) continue;
      const media = String((row && row.media_id) || '');
      return { name, mediaId: /^[1-9][0-9]{0,29}$/.test(media) ? media : '' };
    } catch (e) { /* 换域名 */ }
  }
  return null;
}
/** 相关作品：plan 接口的「相关作品」格（show_type 547），解析成卡片列表 */
async function related(seriesId) {
  const values = extraValues(seriesId, 'detail_page_more_related');
  Object.assign(values, {
    scene: '10', new_search_middle_page: 'false', bookstore_tab_type: '0',
    query_history_removed: 'false', user_is_login: '0', bookstore_tab: '0',
    search_middle_page_version: '0', pad_column_detail: '0', hot_word_exchange: 'false',
    device_level: '3', limit: '0', offset: '0', is_horizontal_screen: 'false',
    reader_single_col_from_ip_strategy: 'false',
  });
  for (const host of EXTRA_HOSTS) {
    try {
      const signed = V5.sign(host + '/reading/bookapi/plan/v:version/', values, null, Date.now());
      const headers = { ...signed.headers, 'User-Agent': V5.APP_UA, 'Accept': 'application/json' };
      const text = await getText(signed.url, headers);
      if (!text) continue;
      const root = JSON.parse(text);
      if (Number(root.code ?? -1) !== 0) continue;
      const cells = Array.isArray(root.data) ? root.data : [];
      const seen = new Set();
      const items = [];
      const collect = (cell, strict) => {
        if (!cell || (strict && Number(cell.show_type) !== 547 && !/相关|更多推荐/.test(String(cell.cell_name || '')))) return;
        const rows = Array.isArray(cell.video_data) ? cell.video_data : [];
        for (const row of rows) {
          const id = String((row && (row.series_id || row.book_id)) || '');
          const title = String((row && row.title) || '').trim();
          if (!/^\d+$/.test(id) || !title || seen.has(id) || id === String(seriesId)) continue;
          seen.add(id);
          items.push({
            id, title,
            cover: String(row.cover || row.horiz_cover || ''),
            episodeLabel: row.episode_cnt ? `全 ${row.episode_cnt} 集` : '',
            score: String(row.score || ''),
          });
        }
      };
      cells.forEach(c => collect(c, true));
      if (!items.length) cells.forEach(c => collect(c, false));
      if (items.length) return items;
    } catch (e) { /* 换域名 */ }
  }
  return [];
}
/** 制作方作品：搜索制作方名字，逐条用 multi-detail 核对 media_id 相同才算同一个制作方 */
/**
 * 制作方作品：对齐 Java HongguoApi.producerWorks。
 * 关键修正（之前"找不到其他作品"的根因）：
 *  1) 候选走官网 /api/search/result（searchList，封面是 byteimg JPEG），不是 api5 search/tab（命中率低、HEIC）；
 *  2) 一次翻多页并行拉（窗口 3 页），命中率才够；
 *  3) 按制作方署名归一化匹配（不是匹配剧名），有 media_id 时两边都给了才要求相等；
 *  4) 封面优先用官网搜索那张 JPEG，multi-detail 的 HEIC 签名图不要。
 */
async function producerWorks(name, mediaId, page = 1) {
  if (!name) return { items: [], hasMore: false };
  const WINDOW = 6; // 一「页」背后并行拉 6 个官网搜索页（实测 3 页常命不中，6 页能凑够）
  const first = (Math.max(1, page) - 1) * WINDOW + 1;
  const pages = await Promise.all(
    Array.from({ length: WINDOW }, (_, i) =>
      siteGetText(`${SITE}/api/search/result?query=${encodeURIComponent(name)}&page=${first + i}`),
    ),
  );
  // 解析候选：genre 203 真人短剧 / 205 漫剧都要；按 id 去重
  const candidates = [];
  const seen = new Set();
  let hasMore = false;
  for (const text of pages) {
    if (!text) continue;
    let root;
    try { root = JSON.parse(text); } catch (e) { continue; }
    if (root.hasMore === true || (root.totalPages > 0 && first < root.totalPages)) hasMore = true;
    const rows = Array.isArray(root.searchList) ? root.searchList : [];
    for (const row of rows) {
      const video = row && row.video_data;
      if (!video) continue;
      const genre = String(video.genre || '');
      if (genre !== '203' && genre !== '205') continue;
      const id = String(video.series_id || '');
      const title = String(video.series_title || row.name || '');
      if (!/^\d{1,30}$/.test(id) || !title || seen.has(id)) continue;
      seen.add(id);
      candidates.push({ id, title, cover: siteCover(video) });
    }
  }
  if (!candidates.length) return { items: [], hasMore: false };
  // 批量核对署名（multi-detail 一次最多 20 个）：分批核对全部候选，漏的再补一次。
  // 只核对前 20 会漏掉后面页里署名命中的作品（实测命中常在第 2~6 页）。
  const wanted = candidates.map(c => c.id);
  let credits = {};
  for (let i = 0; i < wanted.length; i += 20) {
    const batch = wanted.slice(i, i + 20);
    Object.assign(credits, await creditsFor(batch));
  }
  const missing = wanted.filter(id => !credits[id]);
  if (missing.length) {
    for (let i = 0; i < missing.length; i += 20) {
      Object.assign(credits, await creditsFor(missing.slice(i, i + 20)));
    }
  }
  const target = normText(name);
  const seenTitle = new Set();
  const items = [];
  for (const c of candidates) {
    const credit = credits[c.id];
    if (!credit) continue;
    const creditName = normText(credit.name);
    if (!target || !creditName) continue;
    // 署名必须是本人（归一化后相等或包含）；剧名里没有署名，不能按剧名匹配
    if (creditName !== target && !creditName.includes(target) && !target.includes(creditName)) continue;
    // 两边都有 media_id 时才要求相等，避免一方缺失误杀
    if (mediaId && credit.mediaId && String(mediaId) !== String(credit.mediaId)) continue;
    const key = normText(c.title);
    if (!key || seenTitle.has(key)) continue;
    seenTitle.add(key);
    items.push({
      id: c.id,
      title: c.title,
      cover: c.cover || credit.cover || '',
      author: credit.name || name,
      episodeLabel: credit.episodeLabel || '',
    });
  }
  return { items, hasMore };
}
async function creditsFor(ids) {
  const out = {};
  const values = extraValues(ids.join(','), '');
  values.book_type = '2';
  for (const host of [EXTRA_HOSTS[0]]) {
    try {
      const signed = V5.sign(host + '/reading/bookapi/multi-detail/v1/', values, null, Date.now());
      const headers = { ...signed.headers, 'User-Agent': V5.APP_UA, 'Accept': 'application/json' };
      const text = await getText(signed.url, headers);
      if (!text) continue;
      const root = JSON.parse(text);
      const rows = Array.isArray(root.data) ? root.data : [];
      for (const r of rows) {
        out[String(r.book_id)] = {
          name: String(r.author || ''),
          mediaId: String(r.media_id || ''),
          cover: String(r.cover || r.horiz_cover || ''),
        };
      }
    } catch (e) { /* 忽略 */ }
  }
  return out;
}

// 演员表 / 参演作品：复用 cast.js（纯 Node，V5 直连，与 Web 后端同一份实现）
const _cast = require('./cast');
async function cast(seriesId) { return _cast.getCast(seriesId); }
async function castWorks(uid, encId) { return _cast.getActorWorks(uid, encId); }

module.exports = { playDirect, episodeVids, setDeriveKey, comments, danmaku, producer, related, producerWorks, cast, castWorks, HOSTS };
