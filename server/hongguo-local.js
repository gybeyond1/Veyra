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
function post(url, headers, body, timeoutMs = 20000) {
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
        if (res.statusCode < 200 || res.statusCode >= 300) return resolve(null);
        resolve(text.length ? text : null);
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.write(body);
    req.end();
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
async function fetchPlayerShape(host, vid, album, shape, now) {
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
  const text = await post(signed.url, headers, body);
  return parsePlay(text, vid);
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

async function fetchTab(vid, now) {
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
        resolve(parsePlay(text.length ? text : null, vid));
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('请求超时')));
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
  const shapes = ['legacy', 'v5path', 'flat'];
  for (const shape of shapes) {
    for (const host of HOSTS) {
      try {
        const got = await fetchPlayerShape(host, vid, album, shape, now);
        if (got && got.url) return { ...got, vid, mode: `v5-${shape}·${host.includes('sinfonlinea') ? 'a' : host.includes('sinfonlinec') ? 'c' : 'b'}` };
      } catch (e) { /* 换下一个 */ }
    }
  }
  try {
    const tab = await fetchTab(vid, now);
    if (tab && tab.url) return { ...tab, vid, mode: 'v5-video_tab' };
  } catch (e) { /* 兜底也失败 */ }
  throw new Error('本地 v5 取流失败：三接口形态与 video_tab 均无可用片源');
}

/** 分集列表：v5 签名 video_detail/v1（三域名 + 播放布局两轮）→ {vids, album, title, cover, episodeCnt}。 */
async function episodeVids(seriesId, opts = {}) {
  const payload = Buffer.from(JSON.stringify({ series_id: String(seriesId) }), 'utf8');
  const values = detailValues();
  const now = Date.now();
  // 第一轮：全套签名
  for (const host of HOSTS) {
    try {
      const signed = V5.sign(host + DETAIL_PATH, values, payload, now);
      const headers = {
        ...signed.headers,
        'User-Agent': DETAIL_UA, 'Accept': 'application/json',
        'Content-Type': 'application/json; charset=UTF-8',
        'x-ss-stub': V5.hexText(V5.md5(payload)).toUpperCase(),
      };
      const text = await post(signed.url, headers, payload);
      const parsed = parseDetail(text, seriesId);
      if (parsed) return parsed;
    } catch (e) { /* next */ }
  }
  // 第二轮：模拟器布局播放签名
  for (const host of HOSTS) {
    try {
      const signed = V5.signPlayback(host + DETAIL_PATH, values, payload, now);
      const headers = {
        ...signed.headers,
        'User-Agent': V5.APP_UA, 'Accept': 'application/json',
        'Content-Type': 'application/json; charset=UTF-8',
        'x-ss-stub': V5.hexText(V5.md5(payload)).toUpperCase(),
        'sdk-version': '2', 'x-xs-from-web': '0',
      };
      const text = await post(signed.url, headers, payload);
      const parsed = parseDetail(text, seriesId);
      if (parsed) return parsed;
    } catch (e) { /* next */ }
  }
  throw new Error('本地 v5 分集列表失败：三域名均无正文');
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

module.exports = { playDirect, episodeVids, setDeriveKey, HOSTS };
