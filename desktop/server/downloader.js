'use strict';
/**
 * Veyra 后端 · 下载系统
 *
 * 职责：NAS 端整剧下载 + 合并。
 *  - 任务由 APK 提交（APK 已用自身解析链路把每集播放地址算好，红果附内容密钥 hex）
 *  - 红果：ffmpeg -decryption_key 原生解密下载（与 juku-backend 一致）
 *  - 黄果：直接下载明文分集
 *  - 合并参考 juku-backend：ffprobe 探测各集编码，一致则 concat -c copy 无损合并，
 *    不一致则先逐集统一转码（libx264/aac，中间文件留在 .merge-work 断点续传），再合并。
 *  - 合并成功后删除分集，只保留整剧单文件。任务状态持久化 DATA_DIR/downloads.json。
 */
const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');
const hgApp = require('./hongguo-app');

/* 站方 2026-11-24 之后换了一套匿名设备的判定：刚注册的设备头几次取流一律回
 * HTTP 200 + 0 字节，清数据换一台新的反而能立刻播 —— 不是封号，是「新设备要预热」。
 * 之前失败一次就降级网页源，等于每集都拿到空地址（Invalid URL → 0 字节 .enc）。
 * 这里改成退避重试，先拿一集把设备「养」热，再批量下。 */
/* 取流全局串行 + 最小间隔：播放接口对同一出口 IP 的并发极其敏感。
 * 之前下载默认 10 个 worker 并行取流，几秒钟就把匿名配额打光，之后整段时间
 * 取流全回 200 + 0 字节（详情接口也跟着降级）。串行后 71 集约 2 分钟，
 * 比「并发打黑 → 全军覆没 → 重跑再打黑」快得多。 */
let fetchChain = Promise.resolve();
let lastFetchAt = 0;
const FETCH_MIN_GAP = Math.max(0, parseInt(process.env.HG_FETCH_GAP_MS || '1500', 10) || 0);
function serialFetch(fn) {
  const run = fetchChain.then(async () => {
    const wait = FETCH_MIN_GAP - (Date.now() - lastFetchAt);
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    lastFetchAt = Date.now();
    return fn();
  });
  fetchChain = run.then(() => {}, () => {});
  return run;
}

/* 分集表兜底：详情接口 /novel/player/video_detail/v1/ 用的是内置签名，
   在没有 openhongguo-signer 的情况下照样能返回完整分集（实测 96 集）。
   它给的 vid 就是数字形式的 episode_id，顺序也和 /episodes 完全一致
   （index 1 对第一项），所以没配签名服务时也能正常下载。 */
async function detailEpisodes(seriesId) {
  if (!seriesId) return [];
  try {
    const det = await hgApp.videoDetail(seriesId);
    const vids = (det && det.vids) || [];
    if (!vids.length) return [];
    console.log(`[hongguo-app] series=${seriesId} 详情页分集兜底：${vids.length} 集`);
    return vids.map((id, i) => ({ index: i + 1, id: String(id), playable: true }));
  } catch (e) {
    console.log(`[hongguo-app] series=${seriesId} 详情页分集兜底失败: ${e.message}`);
    return [];
  }
}

async function warmupFetcher(episodeId) {
  const waits = [0, 8000, 16000, 32000, 48000];
  for (let i = 0; i < waits.length; i++) {
    if (waits[i]) await new Promise(r => setTimeout(r, waits[i]));
    try {
      const s = await serialFetch(() => hgApp.videoModelByEpisode(episodeId));
      if (s && s.url) return s;
      console.log(`[hongguo-app] 取流预热第 ${i + 1}/${waits.length} 次：空响应`);
    } catch (e) {
      console.log(`[hongguo-app] 取流预热第 ${i + 1}/${waits.length} 次：${e.message}`);
    }
  }
  return null;
}
const proxyFetch = require('./proxy-fetch');

// 由 index.js 注入：按剧名反查 fqnovel series_id（走目录搜索接口，失败返回空）。
let seriesResolver = null;
function setSeriesResolver(fn) { seriesResolver = typeof fn === 'function' ? fn : null; }

// 数据/下载目录：环境变量指定，默认 /data、/video（docker-compose 挂载）。
// 裸跑/本地运行时根目录不可写 → 自动回退到可写目录，避免服务因 EACCES 直接崩溃。
let DATA_DIR = process.env.DATA_DIR || '/data';
let DOWNLOAD_DIR = process.env.DOWNLOAD_DIR || '/video';
function resolveWritableDir(preferred, fallbacks) {
  for (const dir of [preferred, ...fallbacks]) {
    try { fs.mkdirSync(dir, { recursive: true }); fs.accessSync(dir, fs.constants.W_OK); return dir; }
    catch { /* try next */ }
  }
  return null;
}
DATA_DIR = resolveWritableDir(DATA_DIR, [path.join(process.cwd(), 'data'), path.join(os.tmpdir(), 'veyra-data')]) || DATA_DIR;
/* 默认 10 集并发（手机端 DL_CONCURRENCY 同为 10，两端行为一致）。
 * 环境变量 DOWNLOAD_CONCURRENCY 仍可覆盖，便于临时压测或降速；上限 16 由 setConcurrency 兜住。 */
let CONCURRENCY = Math.max(1, Math.min(16, parseInt(process.env.DOWNLOAD_CONCURRENCY || '10', 10) || 10));
/** 合并后是否保留分集文件。
 *  默认 true：用户是分批下的（今天 1/3/5/7，明天 2/4/6/8 再点合并），
 *  合并即清理会把上一批的分集删掉，第二天就没法追加成一整季。
 *  想省空间可设 VEYRA_KEEP_EPISODES=0，或在桌面端设置里关掉。 */
let KEEP_EPISODES = process.env.VEYRA_KEEP_EPISODES === '0' ? false : true;
const RETRIES = 2;
/** 合并前后是否做音频解码体检（坏音轨宁可报错也不静默出片）。VEYRA_AUDIT_AUDIO=0 可关。 */
const AUDIT_AUDIO = process.env.VEYRA_AUDIT_AUDIO !== '0';
/* 全片音频解码体检的超时。4.8 小时的整季在低功耗 NAS 上要跑两三分钟，5 分钟太紧。 */
const AUDIT_TIMEOUT_MS = 15 * 60 * 1000;
const TASKS_FILE = path.join(DATA_DIR, 'downloads.json');
const REDOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000; // 播放地址默认时效：超时后任务判失败（APK 重新提交）

const HONGGUO_VIDEO_UA = 'com.phoenix.read/73532 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// ---- 任务存储 ----
let tasks = {}; // id -> task
let storeDirty = false;
let storeTimer = null;
function loadTasks() {
  try { tasks = JSON.parse(fs.readFileSync(TASKS_FILE, 'utf8')).tasks || {}; } catch { tasks = {}; }
  // 重启后把未完成任务标记为中断，并按分集文件实际存在情况重建成功/失败清单：
  // 已下载的分集（work_<id>/epNNN.mp4）保留，重启/升级后重试失败集只补缺失的集，不会整季重下
  for (const t of Object.values(tasks)) {
    // 老版本留下的一排「第NN集.enc」：中间文件，一律清掉
    cleanEncFiles(taskDir(t));
    const interrupted = t.status === 'downloading' || t.status === 'merging' || t.status === 'queued';
    // 旧版本遗留的 failed 任务（无 failedEpisodes 字段）：同样按分集文件重建失败清单，使「重试失败集」可用
    const legacyFailed = t.status === 'failed' && !Array.isArray(t.failedEpisodes) && !String(t.error || '').includes('合并失败');
    if (interrupted || legacyFailed) {
      if (interrupted) t.status = 'failed';
      rescanTaskFiles(t);
      const failedCount = (t.failedEpisodes || []).length;
      if (interrupted) {
        t.error = failedCount > 0 ? `服务重启，任务中断（${failedCount} 集待补下，可重试失败集）` : '服务重启，任务中断';
      }
      t.updatedAt = Date.now();
    }
    if (t.status === 'ready') syncReadyCount(t);
  }
  storeDirty = true;
  // 修正过的集数直接写回盘，别每次重启都再算一遍（也顺手把老数据里的脏值带出去）
  scheduleFlush();
}

/**
 * ready 任务里对外显示的集数，统一以「每集是否真的落盘」为准。
 * 老版本用下载循环里的计数器，补下 / 断点续传 / 重启恢复的分集不计入，
 * 结果就是同一张卡片上出现「222/222 集 · 已下载全部集」和「221/222 集」并存。
 */
function syncReadyCount(t) {
  if (!t || !Array.isArray(t.episodes)) return;
  // 老数据里没有 _ok 字段就别乱改，免得把正确的数字抹成 0
  if (t.episodes.every(ep => ep._ok === undefined)) return;
  const ok = t.episodes.filter(ep => ep._ok).length;
  const total = t.episodes.length;
  const p = t.progress || (t.progress = {});
  p.episode = ok;
  p.total = total;
  if (typeof p.detail === 'string') {
    p.detail = p.detail.replace(/已下载 \d+\/\d+ 集/, `已下载 ${ok}/${total} 集`);
  }
}
/** 按 work 目录分集文件重建任务每集状态：文件在=成功保留，缺失=失败待补下。 */
function rescanTaskFiles(t) {
  const dir = taskDir(t);
  t.failedEpisodes = [];
  // 上次被强杀留下的 .enc（半截密文）没有任何用处，先清掉
  cleanEncFiles(dir);
  if (!fs.existsSync(dir)) {
    for (const ep of t.episodes) { ep._ok = false; ep.failed = false; }
    return;
  }
  t.episodes.forEach(ep => {
    const f = safeJoin(dir, epName(ep.index));
    let ok = false;
    try { ok = fs.existsSync(f) && fs.statSync(f).size > 0; } catch { ok = false; }
    ep._ok = ok;
    ep.failed = !ok;
    if (!ok) t.failedEpisodes.push({ index: ep.index, error: '分集缺失，待重试补下' });
  });
}
function flushStore(force) {
  if (!storeDirty && !force) return;
  storeDirty = false;
  try {
    const tmp = TASKS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ tasks }, null, 2));
    fs.renameSync(tmp, TASKS_FILE);
  } catch (e) { console.error('[download] 保存任务状态失败:', e.message); storeDirty = true; }
}
function scheduleFlush() {
  if (storeTimer) return;
  storeTimer = setTimeout(() => { storeTimer = null; flushStore(false); }, 1500);
}
function touch(task) { task.updatedAt = Date.now(); storeDirty = true; scheduleFlush(); }

// ---- 工具 ----
function sanitizeName(name) {
  return String(name || '').replace(/[\\/:*?"<>|\r\n\t]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80) || '未命名';
}
/** 任务目录：<下载目录>/<剧名>/，分集与合并产物都在剧名文件夹下（用户可见、好整理）。
 *  本地导入任务例外：就地合并 —— 直接返回用户放文件的那个文件夹（localDir），
 *  不再另建「剧名」目录、不建硬链接，产物也生成在原文件夹里。 */
function taskDir(t) {
  if (t && t.localImport && t.localDir) return t.localDir;
  return safeJoin(DOWNLOAD_DIR, sanitizeName(t && t.title));
}
/** 分集文件名：第01集.mp4（与手机端命名一致） */
function epName(i) { return `第${String(i).padStart(2, '0')}集.mp4`; }
/** 分集密文文件名：第01集.enc（下载中间文件，解密后删除） */
function epEncName(i) { return `第${String(i).padStart(2, '0')}集.enc`; }
/** 清掉任务目录里的密文中间文件：下载失败/被中断时会留在剧集目录，用户看到就是一排打不开的文件 */
function cleanEncFiles(dir) {
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith('.enc')) fs.rmSync(path.join(dir, name), { force: true });
    }
  } catch { /* 目录不存在 */ }
}
/** 合并产物名：直接用剧名（用户要求「就叫剧名」），不带 _全N集 后缀。
 *  同名产物已存在时由调用方决定覆盖，不做 (2) 递增——同一部剧重复合并就是替换旧成片。 */
function mergedName(t) {
  return `${sanitizeName(t && t.title)}.mp4`;
}
function safeJoin(base, name) {
  const target = path.resolve(base, name);
  if (!target.startsWith(path.resolve(base) + path.sep)) throw new Error('非法路径');
  return target;
}
function httpGet(url, headers, onData, onEnd, onError) {
  const mod = url.startsWith('https:') ? https : http;
  // agent:false —— 每个请求新开一条连接。Node 18+ 全局 agent 默认 keep-alive，
  // 复用一条已被 CDN 关掉的空闲连接会直接 read ECONNRESET（8 集同时挂在开头几 MB 就是这个）
  const req = mod.get(url, { headers, agent: false }, res => {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      res.resume();
      httpGet(new URL(res.headers.location, url).toString(), headers, onData, onEnd, onError);
      return;
    }
    if (res.statusCode !== 200) {
      res.resume();
      onError(new Error(`下载失败 HTTP ${res.statusCode}`));
      return;
    }
    res.on('data', onData);
    res.on('end', onEnd);
    // 对端中途掐线时 res 会单独报错：不接住 Promise 永不 settle，表现就是任务"卡着"、
    // 既不报错也不往下走（用户看到的就是这个）
    res.on('aborted', () => onError(new Error('连接被对端中断')));
    res.on('error', err => onError(err));
  });
  req.on('error', onError);
  // 空闲 20 秒没数据就当这条连接废了换个地址；以前 60 秒 × 3 次 × 多个地址能干等十几分钟
  req.setTimeout(20_000, () => req.destroy(new Error('下载超时（20 秒无数据）')));
  return req;
}
function downloadFile(url, destPath, headers, progressCb, signal) {
  return new Promise((resolve, reject) => {
    /* 地址是空串/相对路径时，http.get 会同步抛 TypeError(Invalid URL)，
       而 WriteStream 的 ENOENT 是异步 emit 的 —— 两者撞在一起就成了
       "Unhandled 'error' event" 直接把整个 Node 进程带走。这里先拦一道。 */
    if (!/^https?:\/\//i.test(String(url || ''))) {
      return reject(new Error(`这一集没取到播放地址（${url ? '地址格式非法：' + String(url).slice(0, 40) : '地址为空，多半是取流服务没拿到 episode_id'}）`));
    }
    try { fs.mkdirSync(path.dirname(destPath), { recursive: true }); } catch { /* ignore */ }
    const file = fs.createWriteStream(destPath);
    let received = 0;
    let lastTick = 0;
    let aborted = false;
    let req = null;
    const abort = err => {
      if (aborted) return;
      aborted = true;
      file.removeAllListeners();
      file.on('error', () => {});
      try { file.destroy(); } catch { /* ignore */ }
      reject(err || new Error('任务已取消'));
    };
    /* 必须在发请求之前挂上：目录不存在/磁盘满时 WriteStream 会在下一个 tick
       emit ENOENT，晚一步挂 listener 就是 Unhandled 'error'，整个进程直接退出。 */
    file.on('error', err => abort(err));
    const onData = chunk => {
      if (signal && signal.aborted) { if (req) req.destroy(); return; }
      received += chunk.length;
      const now = Date.now();
      if (now - lastTick > 300) { lastTick = now; if (progressCb) progressCb(received); }
      if (!file.write(chunk)) { /* 背压不处理，量级小 */ }
    };
    req = httpGet(url, headers,
      onData,
      () => { file.end(() => { if (progressCb) progressCb(received); resolve(); }); },
      err => { file.destroy(); abort(err); });
    if (signal) {
      const check = setInterval(() => {
        if (signal.aborted) { clearInterval(check); if (req) req.destroy(); abort(new Error('任务已取消')); }
      }, 300);
      file.on('close', () => clearInterval(check));
    }
  });
}

// App 源多 CDN 域下载：main_url 失败自动切 backup_url（红果每变体 main/backup 属不同 CDN 域）
async function downloadWithFallback(urls, destPath, headers, progressCb, signal) {
  /* 取流为空时 [ep.url] 就是 ['']，直接丢给 http.get 只会得到一句 Invalid URL，
     对用户毫无信息量。这里先过滤，空的情况直接说清楚是哪一步没拿到地址。 */
  const list = (urls || []).filter(u => /^https?:\/\//i.test(String(u || '')));
  if (!list.length) throw new Error('这一集没拿到播放地址（取流返回空，检查后端 HG_SIGNER 是否配置）');
  let lastErr = null;
  for (const u of list) {
    if (signal.aborted) throw new Error('任务已取消');
    try {
      await downloadFile(u, destPath, headers, progressCb, signal);
      return;
    } catch (e) {
      lastErr = e;
      console.log(`[hongguo-app] 地址下载失败 ${String(u).slice(0, 70)}...: ${e.message}`);
    }
  }
  throw lastErr || new Error('所有播放地址均下载失败');
}

// ---- 合并（对照 juku-backend media_merge.go / media_merge_plan.go 完整移植）----
/**
 * 异步采集一个命令的 stdout/stderr —— 语义对齐 spawnSync，但不阻塞 Node 事件循环。
 * 合并期间用 spawnSync 探测会让整个后端的 HTTP 请求（api/me、心跳等）排队卡住，
 * 手机端又把它们放在 contentReady 必经闸里，于是后端一合并手机端就白屏。改异步后
 * 探测交给子进程，事件循环继续转，合并和 API 各走各的。
 * resolve({ status, stdout, stderr, error })，status 为退出码，error 为启动/超时异常。
 */
function runCapture(cmd, args, opts = {}) {
  return new Promise(resolve => {
    const { timeoutMs = 60_000, maxBuffer = 8 * 1024 * 1024 } = opts;
    let proc;
    try { proc = spawn(cmd, args); }
    catch (error) { resolve({ status: -1, stdout: '', stderr: '', error }); return; }
    let stdout = '', stderr = '', done = false, timer = null;
    const finish = (status, error) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve({ status, stdout, stderr, error });
    };
    timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      finish(-1, new Error(`命令超时 ${timeoutMs}ms`));
    }, timeoutMs);
    if (proc.stdout) proc.stdout.on('data', d => {
      stdout += d.toString();
      if (stdout.length > maxBuffer) stdout = stdout.slice(-maxBuffer);
    });
    if (proc.stderr) proc.stderr.on('data', d => {
      stderr += d.toString();
      if (stderr.length > maxBuffer) stderr = stderr.slice(-maxBuffer);
    });
    proc.on('error', e => finish(-1, e));
    proc.on('close', code => finish(code == null ? -1 : code, null));
  });
}

async function probeFile(file) {
  const out = await runCapture('ffprobe', ['-v', 'error', '-show_data', '-show_entries',
    'stream=index,codec_type,codec_name,width,height,profile,sample_rate,channels,channel_layout,duration,start_time,time_base,pix_fmt,codec_tag_string,r_frame_rate,avg_frame_rate,sample_aspect_ratio,bits_per_raw_sample,field_order,sample_fmt,bits_per_sample,extradata',
    '-of', 'json', file], { timeoutMs: 60_000 });
  if (out.error || out.status !== 0) throw new Error('ffprobe 探测失败: ' + (out.error?.message || out.stderr || '').slice(0, 300));
  const parsed = JSON.parse(out.stdout);
  const video = (parsed.streams || []).find(s => s.codec_type === 'video');
  const audio = (parsed.streams || []).find(s => s.codec_type === 'audio');
  if (!video) throw new Error('分集没有视频轨道');
  const tb = String(video.time_base || '').split('/');
  const atb = audio ? String(audio.time_base || '').split('/') : [];
  const rateRaw = String(video.avg_frame_rate || video.r_frame_rate || '');
  return {
    videoCodec: video.codec_name,
    width: video.width, height: video.height, vProfile: video.profile || '',
    vTag: video.codec_tag_string || '',
    pixFmt: video.pix_fmt || '',
    videoTB: video.time_base || '',
    frameRateRaw: rateRaw && rateRaw !== '0/0' ? rateRaw : '',
    frameRate: normRate(rateRaw),
    sar: normSar(video.sample_aspect_ratio),
    vBitDepth: Number(video.bits_per_raw_sample) || 0,
    fieldOrder: video.field_order || '',
    audioCodec: audio ? audio.codec_name : null,
    aProfile: audio ? audio.profile || '' : '',
    /* AudioSpecificConfig 里的 AOT：2=LC, 5=SBR(HE), 29=PS(HEv2)。
     * profile 字符串在 mkv/ts 里经常是空的或者写法不一，extradata 才是一手证据。 */
    audioAot: audio && audio.codec_name === 'aac' ? aacAot(audio.extradata) : 0,
    aTag: audio ? (audio.codec_tag_string || '') : '',
    sampleRate: audio ? Number(audio.sample_rate) : 0,
    channels: audio ? Number(audio.channels) : 0,
    layout: audio ? audio.channel_layout || '' : '',
    sampleFmt: audio ? audio.sample_fmt || '' : '',
    aBitDepth: audio ? Number(audio.bits_per_sample) || 0 : 0,
    audioTB: audio ? audio.time_base || '' : '',
    duration: Number(video.duration) || 0,
    audioDuration: audio ? Number(audio.duration) || 0 : 0,
    videoStart: Number(video.start_time) || 0,
    audioStart: audio ? Number(audio.start_time) || 0 : 0,
    avOffset: audio ? (Number(video.start_time) || 0) - (Number(audio.start_time) || 0) : 0,
    /* 音频比视频长多少：正值说明音轨尾巴多出一截。
     * concat 是按每段的最长流推进的，一段音频多 0.5s，下一集的画面就要晚 0.5s 才开始，
     * 288 集累下来就是整片音画错位，所以这段必须裁掉。 */
    avDrift: audio ? (Number(audio.duration) || 0) - (Number(video.duration) || 0) : 0,
    timescale: tb.length === 2 ? Number(tb[1]) || 0 : 0,
    audioTimescale: atb.length === 2 ? Number(atb[1]) || 0 : 0,
  };
}

/** 从 ffprobe 的 hexdump 里取出 AAC AudioSpecificConfig 首字节的 AOT（前 5 bit）。 */
function aacAot(extradata) {
  if (!extradata) return 0;
  const hex = String(extradata)
    .replace(/^[ \t]*[0-9a-fA-F]+:[ \t]*/gm, ' ')
    .trim()
    .split(/\s{2,}/)[0]
    .replace(/\s+/g, '');
  if (!/^[0-9a-fA-F]{2,}$/.test(hex)) return 0;
  const aot = parseInt(hex.slice(0, 2), 16) >> 3;
  return aot === 31 ? 0 : aot;
}

/** 帧率归一化：30000/1001 与 29.97 视为同一个，24 与 24.0 视为同一个。 */
function normRate(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/^(\d+)\/(\d+)$/);
  if (m) {
    const a = Number(m[1]), b = Number(m[2]);
    return b ? Math.round((a / b) * 1000) / 1000 : 0;
  }
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0;
}

/** 像素宽高比归一化：空、0:1、1:1 都当 1:1。 */
function normSar(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/^(\d+):(\d+)$/);
  if (!m) return '1:1';
  const a = Number(m[1]), b = Number(m[2]);
  if (!a || !b || a === b) return '1:1';
  return `${a}:${b}`;
}

/** 声道布局归一化：ffprobe 有时给空串，用声道数补上，别把同一件事判成两种参数。 */
function normLayout(info) {
  const raw = String(info.layout || '').trim().toLowerCase();
  if (raw) return raw;
  const c = Number(info.channels) || 0;
  return c === 1 ? 'mono' : c === 2 ? 'stereo' : c === 6 ? '5.1' : c === 8 ? '7.1' : `${c}ch`;
}

/**
 * AAC profile 归一化。ffprobe 同一件事有好几种写法：
 *   LC  → "LC" / "AAC (LC)" / "Low Complexity"
 *   HE  → "HE-AAC" / "HE-AACv2" / "SBR" / "PS"
 * 不归一化的话，"LC" 和 "AAC (LC)" 会被判成两个组，白白多转一半集。
 */
function normAacProfile(raw) {
  const p = String(raw || '').trim().toLowerCase();
  if (!p) return 'lc';
  if (p.includes('eld')) return 'eld';
  if (p.includes('he-aacv2') || (p.includes('he-aac') && p.includes('v2'))) return 'hev2';
  if (p.includes('he-aac') || p.includes('sbr') || p.includes('ps')) return 'he';
  if (p.includes('lc') || p.includes('low complexity')) return 'lc';
  if (p.includes('main')) return 'main';
  return p;
}

/** 目标音轨能否直接 copy：只有 AAC-LC(AOT=2) 才 copy，HE-AAC(SBR/PS) 一律转 LC。 */
function aacCopyable(info) {
  if (!info.audioCodec || String(info.audioCodec).toLowerCase() !== 'aac') return false;
  return aacProfileKey(info) === 'lc';
}

/** 日志用的 profile 可读名：有 AOT 就用 AOT 翻，别让 "AAC (LC)" 和 "LC" 两种写法混着显示。 */
function aProfileText(info) {
  if (info.audioAot) {
    const map = { 1: 'Main', 2: 'LC', 3: 'SSR', 4: 'LTP', 5: 'HE-AAC', 29: 'HE-AACv2' };
    return map[info.audioAot] || `AOT${info.audioAot}`;
  }
  return info.aProfile || '-';
}

/** profile 的比对口径：优先用 extradata 的 AOT，拿不到才退回 profile 字符串。 */
function aacProfileKey(info) {
  /* AOT=2 与 "LC"/"AAC (LC)" 是同一种东西，统一归成 lc —— 否则一边有 extradata、
   * 一边只有 profile 字符串时，同一个音轨会被判成两组，白白多转一半集。 */
  if (info.audioAot) return info.audioAot === 2 ? 'lc' : `aot${info.audioAot}`;
  return normAacProfile(info.aProfile);
}

const NO_AUDIO = '(无音轨)';
/* 参数比对口径：只要这些字段有一个不同，就认为这一集与主流不一致。
 * 视频：编码、分辨率、profile、像素格式、位深、帧率、宽高比
 * 音频：编码、profile、采样率、声道数、声道布局、采样格式
 * 时间基不参与比对 —— 那个不转码也能修，走重封装（-video_track_timescale）。 */
function videoKey(info) {
  return [String(info.videoCodec || '').toLowerCase(), `${info.width}x${info.height}`,
    String(info.vProfile || '').toLowerCase(), info.pixFmt,
    info.vBitDepth || '', info.frameRate || '', info.sar].join('|');
}
function audioKey(info) {
  if (!info.audioCodec) return NO_AUDIO;
  return [String(info.audioCodec).toLowerCase(), aacProfileKey(info), info.sampleRate, info.channels,
    normLayout(info), info.sampleFmt].join('|');
}

/**
 * 音频全解码体检：只解音轨、输出到 null，统计真正的解码错误。
 * ffmpeg -v error 时 stderr 只剩错误行，正常文件是空的。
 */
async function decodeErrors(file, selector) {
  const out = await runCapture('ffmpeg', ['-v', 'error', '-nostdin', '-i', file, '-map', selector, '-f', 'null', '-'],
    { timeoutMs: AUDIT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
  if (out.error) return { errors: 1, sample: String(out.error.message || out.error).slice(0, 200) };
  const lines = String(out.stderr || '').split('\n').map(s => s.trim()).filter(Boolean);
  // 只认真正的解码/封装错误；时间戳不单调这类"提示"不算（很多正常片源也有）
  const real = lines.filter(l => /error|invalid|cannot|corrupt|truncat|fail|missing|decode|illegal/i.test(l)
    && !/non monotonically increasing|Application provided invalid/i.test(l));
  return { errors: real.length, sample: real.slice(0, 2).join(' | ').slice(0, 300) };
}

/**
 * 接缝体检：统计音轨里「相邻两包几乎重合」的位置。
 *
 * 逐集编码再 concat，每个集边界都会留下 1~3 个间隔约等于 0 的包（实测约 3ms 残帧）：
 * 前一段的尾包还没走完，后一段的首包已经贴上来了。播放器 seek 到集边界时，
 * 新旧两段样本一起被吐出来 —— 就是拖进度条到集边界听见的咔哒声/爆音。
 * 视频帧的 46~53ms 空洞也出自同一处（每段最后 1~2 帧被下段的首帧顶掉）。
 *
 * 整轨一次性编码的产物这里应当是 0。用固定帧长的中位数做基准，
 * 只认「比半个帧长还短」的间隔，避免把正常的抖动算成接缝。
 */
async function seamStats(file) {
  const out = await runCapture('ffprobe', ['-v', 'error', '-select_streams', 'a:0',
    '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file],
    { timeoutMs: AUDIT_TIMEOUT_MS, maxBuffer: 96 * 1024 * 1024 });
  if (out.error || out.status !== 0) return { total: 0, seams: 0, dup: 0, frameDur: 0 };
  const pts = [];
  for (const line of String(out.stdout || '').split('\n')) {
    const v = Number(line.trim());
    if (Number.isFinite(v)) pts.push(v);
  }
  if (pts.length < 3) return { total: pts.length, seams: 0, dup: 0, frameDur: 0 };
  // 帧长基准：取前 800 个正间隔的中位数（AAC 一般是 1024 或 2048 样本，定值）
  const deltas = [];
  for (let i = 1; i < pts.length && deltas.length < 800; i++) {
    const d = pts[i] - pts[i - 1];
    if (d > 0.0001) deltas.push(d);
  }
  deltas.sort((a, b) => a - b);
  const frameDur = deltas.length ? deltas[Math.floor(deltas.length / 2)] : 0;
  if (!frameDur) return { total: pts.length, seams: 0, dup: 0, frameDur: 0 };
  let seams = 0, dup = 0;
  for (let i = 1; i < pts.length; i++) {
    const d = pts[i] - pts[i - 1];
    if (d <= 0) dup++;
    else if (d < frameDur * 0.5) seams++;
  }
  return { total: pts.length, seams, dup, frameDur: Math.round(frameDur * 1e6) / 1e6 };
}

/** 合并产物体检：参数是否落到目标值 + 音频能不能完整解码。 */
async function auditOutput(file, targetSR, targetCh, expectAudio) {
  let info = null;
  try { info = await probeFile(file); } catch (e) { return { audioErrors: 1, sample: '产物无法解析: ' + e.message, problems: [], text: '' }; }
  const problems = [];
  if (expectAudio && !info.audioCodec) problems.push('产物里没有音轨');
  if (expectAudio && info.audioCodec) {
    if (targetSR && info.sampleRate && Number(info.sampleRate) !== Number(targetSR)) problems.push(`采样率 ${info.sampleRate}≠${targetSR}`);
    if (targetCh && info.channels && Number(info.channels) !== Number(targetCh)) problems.push(`声道 ${info.channels}≠${targetCh}`);
  }
  const health = expectAudio ? await decodeErrors(file, '0:a:0?') : { errors: 0, sample: '' };
  const seam = expectAudio && info.audioCodec ? await seamStats(file) : { total: 0, seams: 0, dup: 0, frameDur: 0 };
  const audioErrors = health.errors + problems.filter(p => p === '产物里没有音轨').length;
  const text = [info.videoCodec ? info.videoCodec.toUpperCase() : '视频?',
    info.audioCodec ? `${info.audioCodec.toUpperCase()} ${info.sampleRate || '?'}Hz ${info.channels || '?'}ch` : '无音轨'].join(' + ');
  return { audioErrors, sample: health.sample, problems, seam, info, text };
}
/**
 * 参数分组统计。返回按「票数降序、首次出现顺序升序」排好的组。
 * 平票时先出现的那一组胜出 —— 也就是第 1 集所在的那一组，避免同一批片子在
 * 两次合并里选出不同目标（2:2 平分时如果随便挑，成品参数会时好时坏）。
 */
function tally(infos, key) {
  const groups = new Map();
  infos.forEach((info, index) => {
    const k = key(info);
    const hit = groups.get(k);
    if (hit) { hit.n += 1; hit.indexes.push(index); }
    else groups.set(k, { key: k, n: 1, first: index, indexes: [index], sample: info });
  });
  return [...groups.values()].sort((a, b) => (b.n - a.n) || (a.first - b.first));
}

const H264_PROFILES = { 'constrained baseline': 'baseline', baseline: 'baseline', main: 'main', high: 'high', 'high 10': 'high10' };
/* 目标封装（MP4）能直接装进去的编码。多数派不在这里面时不能只转少数派 ——
 * 否则多数派仍是 av1/vp9、少数派被转成 h264，concat 一 copy 就是花屏。 */
const MP4_VIDEO = new Set(['h264', 'hevc']);
const MP4_PIX = new Set(['yuv420p', 'yuvj420p', 'yuv420p10le', 'yuv422p', 'yuv422p10le', 'yuv444p', 'yuv444p10le']);

/** 视频差异描述：只讲人话，给日志和进度条用。 */
function videoDiffText(info, target) {
  const out = [];
  if (info.videoCodec !== target.videoCodec) out.push(`编码 ${info.videoCodec}→${target.videoCodec}`);
  if (info.width !== target.width || info.height !== target.height) out.push(`分辨率 ${info.width}x${info.height}→${target.width}x${target.height}`);
  if (String(info.vProfile || '').toLowerCase() !== String(target.vProfile || '').toLowerCase()) out.push(`profile ${info.vProfile || '-'}→${target.vProfile || '-'}`);
  if (info.pixFmt !== target.pixFmt) out.push(`像素格式 ${info.pixFmt}→${target.pixFmt}`);
  if ((info.vBitDepth || 0) !== (target.vBitDepth || 0)) out.push(`位深 ${info.vBitDepth || '-'}→${target.vBitDepth || '-'}`);
  if ((info.frameRate || 0) !== (target.frameRate || 0)) out.push(`帧率 ${info.frameRate || '-'}→${target.frameRate || '-'}`);
  if (info.sar !== target.sar) out.push(`宽高比 ${info.sar}→${target.sar}`);
  return out;
}

function audioDiffText(info, target) {
  if (!target.audioCodec && !info.audioCodec) return [];
  if (!info.audioCodec) return ['缺音轨→补静音'];
  if (!target.audioCodec) return ['多音轨→去掉'];
  const out = [];
  if (info.audioCodec !== target.audioCodec) out.push(`编码 ${info.audioCodec}→${target.audioCodec}`);
  // profile 必须比：AAC 的 LC 和 HE-AAC(SBR/PS) 混在一起，播放器按 LC 解就是满耳噪音/变调
  if (aacProfileKey(info) !== aacProfileKey(target)) out.push(`profile ${aProfileText(info)}→${aProfileText(target)}`);
  if (Number(info.sampleRate) !== Number(target.sampleRate)) out.push(`采样率 ${info.sampleRate}→${target.sampleRate}`);
  if (Number(info.channels) !== Number(target.channels)) out.push(`声道 ${info.channels}→${target.channels}`);
  if (normLayout(info) !== normLayout(target)) out.push(`声道布局 ${normLayout(info)}→${normLayout(target)}`);
  if (info.sampleFmt !== target.sampleFmt) out.push(`采样格式 ${info.sampleFmt}→${target.sampleFmt}`);
  return out;
}

/**
 * 合并计划：先逐集比全部参数，再按「少数服从多数」定目标，只把偏离的那几集转码。
 *
 * - 全部一致 → steps 里没有任何转码/重封装，直接 concat -c copy（无损、最快）
 * - 有不一致 → 目标参数取票数最多的那一组；票数少的集转码成目标参数
 * - 多数派编码装了进 MP4（av1/vp9 等）或位深不在支持列表 → 目标降级 h264/yuv420p，
 *   此时所有集都要转，只转少数派会留下混合编码
 * - 多数派没有音轨 → 全部去掉音轨；多数派有音轨而个别集没有 → 给那几集补静音轨
 */
function buildPlan(infos) {
  const vGroups = tally(infos, videoKey);
  const aGroups = tally(infos, audioKey);
  const vWin = vGroups[0];
  const aWin = aGroups[0];

  const vSample = vWin.sample;
  const aSample = aWin.sample;

  // 目标视频：默认照抄多数派；多数派装不进 MP4 时整体降级
  const vDowngrade = !MP4_VIDEO.has(vSample.videoCodec) || !MP4_PIX.has(vSample.pixFmt || 'yuv420p');
  // 降级也沿用多数派的时间基：不必要地改 timescale 只会让更多集走进重封装分支
  const videoTB = vSample.videoTB || '1/90000';
  const timescale = Number(String(videoTB).split('/')[1]) > 0
    && Number(String(videoTB).split('/')[1]) <= 10000000
    ? Number(String(videoTB).split('/')[1]) : 90000;
  const video = {
    key: vWin.key,
    codec: vDowngrade ? 'h264' : vSample.videoCodec,
    width: vSample.width,
    height: vSample.height,
    profile: vDowngrade ? 'high' : vSample.vProfile,
    pixFmt: vDowngrade ? 'yuv420p' : (vSample.pixFmt || 'yuv420p'),
    videoTB: `1/${timescale}`,
    frameRate: vSample.frameRate,
    frameRateRaw: vSample.frameRateRaw,
    sar: vSample.sar,
    vBitDepth: vSample.vBitDepth,
    downgrade: vDowngrade,
    timescale,
    groups: vGroups.map(g => ({ key: g.key, n: g.n, first: g.first })),
  };

  // 目标音频：多数派有音轨才有音轨。
  // 这里不看票数看兼容性 —— HE-AAC / HE-AACv2 在电视、Android 硬解、Emby 上兼容性都差，
  // 被按 LC 解析就是变调/电流声。所以只要多数派不是 AAC-LC，就全部转 aac_low。
  const aDowngrade = !!aSample.audioCodec && !aacCopyable(aSample);
  const audio = {
    key: aWin.key,
    present: !!aSample.audioCodec,
    codec: aSample.audioCodec ? 'aac' : null,
    profile: aSample.audioCodec ? (aDowngrade ? 'LC' : aSample.aProfile) : '',
    sampleRate: aSample.sampleRate || 44100,
    channels: aSample.channels || 2,
    layout: normLayout(aSample),
    sampleFmt: aSample.sampleFmt,
    audioTB: aSample.audioTB,
    downgrade: aDowngrade,
    groups: aGroups.map(g => ({ key: g.key, n: g.n, first: g.first })),
  };

  const steps = infos.map(info => {
    const reasons = [];
    // 比对用的"目标"要按最终目标（可能降级）描述，否则日志里会写出反方向，例如 h264→av1
    const vCompare = vDowngrade
      ? { ...vSample, videoCodec: video.codec, pixFmt: video.pixFmt, vProfile: video.profile, vBitDepth: 8 }
      : vSample;
    const aCompare = aDowngrade
      ? { ...aSample, audioCodec: audio.codec, aProfile: 'LC', audioAot: 2, sampleFmt: aSample.sampleFmt }
      : aSample;
    const vDiff = videoDiffText(info, vCompare);
    const aDiff = audioDiffText(info, aCompare);

    // 多数派装不进 MP4 时是"整体转码"，这条原因只记在 plan 层，不往每集里塞
    const videoNeeded = vDowngrade || vDiff.length > 0;
    if (vDiff.length) reasons.push(...vDiff);

    const silence = !info.audioCodec && !!aSample.audioCodec;      // 这一集缺音轨 → 补静音
    const dropAudio = !!info.audioCodec && !aSample.audioCodec;    // 多数派没音轨 → 这集也去掉
    if (aDiff.length) reasons.push(...aDiff);

    const sync = !!info.audioCodec && Math.abs(info.avOffset || 0) > 0.002;
    if (sync) reasons.push(`音画起点差 ${(info.avOffset * 1000).toFixed(0)}ms`);

    // 音轨尾巴比画面长：concat 按每段最长流推进，这一段会拖着后面所有集往后错
    const trim = !!info.audioCodec && (info.avDrift || 0) > 0.04;
    if (trim) reasons.push(`音轨比画面长 ${(info.avDrift * 1000).toFixed(0)}ms，裁到画面时长`);

    // 音频要重编码的条件：参数与多数派不同、视频转了、音画不同步、编码需降级
    const audioNeeded = !!info.audioCodec && !dropAudio
      && (aDowngrade || videoNeeded || aDiff.length > 0 || sync);

    // 时间基不一致 / 音画不同步 / 音轨过长：不转码也能修，重封装即可
    const tbDiff = info.videoTB !== `1/${timescale}`;
    const remux = !videoNeeded && (tbDiff || sync || trim || dropAudio);
    if (remux && tbDiff) reasons.push(`时间基 ${info.videoTB}→1/${timescale}（重封装）`);

    return { video: videoNeeded, audio: audioNeeded, silence, dropAudio, sync, trim, remux, reasons };
  });

  const notes = [];
  if (vDowngrade) notes.push(`多数派编码 ${vSample.videoCodec}/${vSample.pixFmt} 装不进 MP4，全部转 h264/yuv420p`);
  if (aDowngrade) notes.push(`多数派音频 ${aSample.audioCodec}/${aSample.aProfile || '?'} 不统一，全部转 aac_low`);
  return { timescale, video, audio, steps, notes, videoGroups: vGroups.length, audioGroups: aGroups.length };
}
/**
 * 跑一段 ffmpeg。
 * progressTotal > 0 时开 -progress，按输出时间轴回报 0~1 的进度 ——
 * 整轨重编码要跑好几分钟，没有进度条的话前端看起来就是卡死。
 */
function runFFmpeg(args, progressCb, progressTotal) {
  return new Promise((resolve, reject) => {
    const head = ['-hide_banner', '-nostdin', '-nostats', '-loglevel', 'error'];
    if (progressTotal > 0) head.push('-progress', 'pipe:1');
    const proc = spawn('ffmpeg', [...head, '-y', ...args]);
    let stderr = '';
    proc.stderr.on('data', d => { stderr += d.toString(); if (stderr.length > 8192) stderr = stderr.slice(-8192); });
    if (progressTotal > 0 && progressCb) {
      let buf = '';
      let last = -1;
      proc.stdout.on('data', d => {
        buf += d.toString();
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          const m = line.match(/^out_time_us=(\d+)/);
          if (!m) continue;
          const pct = Math.max(0, Math.min(99, Math.round((Number(m[1]) / 1e6) / progressTotal * 100)));
          if (pct !== last) { last = pct; progressCb(pct / 100); }
        }
      });
    }
    proc.on('close', code => {
      if (code === 0) { if (progressCb) progressCb(1); resolve(); }
      else reject(new Error('FFmpeg 处理失败: ' + stderr.slice(0, 500)));
    });
    proc.on('error', reject);
    progressCb && progressCb(0);
  });
}

/** 合并分集 -> 单文件（对照 juku-backend media_merge.go）。workDir 为 .merge-work 断点续传目录，全部成功后才清理。 */
async function mergeEpisodes(episodeFiles, outputPath, workDir, report) {
  const infos = [];
  const corrupt = [];
  for (let i = 0; i < episodeFiles.length; i++) {
    report(Math.round(i * 5 / episodeFiles.length), `检测分集编码 ${i + 1}/${episodeFiles.length}`);
    try { infos.push(await probeFile(episodeFiles[i])); }
    catch (e) { throw new Error(`第 ${i + 1} 集编码检测失败: ${e.message}`); }
    // 逐集听一遍音轨：分片下载残缺会留下"能封装但解不出来"的坏帧，
    // 这种集直接 -c:a copy 过去就是满耳朵噪音，必须当集就抓出来。
    if (AUDIT_AUDIO && infos[i].audioCodec) {
      const health = await decodeErrors(episodeFiles[i], '0:a:0?');
      if (health.errors > 0) {
        infos[i].audioErrors = health.errors;
        corrupt.push(`第${i + 1}集(${health.errors}处)`);
        console.warn(`[merge] 第 ${i + 1} 集音频解码异常 ${health.errors} 处：${health.sample}`);
      }
    }
  }
  const plan = buildPlan(infos);
  const vT = plan.video;
  const aT = plan.audio;
  // 音轨本身就有坏帧的集，强制重编码一遍再过一遍解码器（多数坏帧会被 AAC 解码器容错掉，
  // 剩下的交给产物校验兜底），至少不会原样 copy 进成品。
  for (let i = 0; i < infos.length; i++) if (infos[i].audioErrors) plan.steps[i].audio = true;

  // ---- 参数一致性报告：目标（多数派）是什么、哪几集偏离 ----
  const targetText = `${String(vT.codec).toUpperCase()} ${vT.width}x${vT.height}`
    + (vT.frameRate ? ` ${vT.frameRate}fps` : '')
    + ` ${vT.pixFmt}`
    + (aT.present ? ` + ${String(aT.codec).toUpperCase()} ${aT.sampleRate}Hz ${aT.channels}ch` : ' + 无音轨');
  console.log(`[merge] 多数派目标参数：${targetText}（视频 ${plan.videoGroups} 种 / 音频 ${plan.audioGroups} 种）`);
  const fmtGroup = g => `${String(g.key).split('|').join(' ')} ×${g.n} 集`;
  console.log(`[merge] 视频分布：${plan.video.groups.map(fmtGroup).join(' / ')}`);
  console.log(`[merge] 音频分布：${plan.audio.groups.map(fmtGroup).join(' / ')}`);
  for (const note of plan.notes) console.log(`[merge] 整体降级：${note}`);
  const drift = plan.steps.map((s, i) => ({ i: i + 1, reasons: s.reasons })).filter(x => x.reasons.length);
  const work = plan.steps.filter(s => s.video || s.audio || s.silence || s.dropAudio || s.remux).length;
  if (!work) {
    console.log('[merge] 全部剧集参数一致，直接无损合并（不转码）');
  } else {
    for (const d of drift.slice(0, 12)) console.log(`[merge] 第 ${d.i} 集偏离多数派：${d.reasons.join('，')}`);
    if (drift.length > 12) console.log(`[merge] ……其余 ${drift.length - 12} 集同类差异省略`);
    console.log(`[merge] ${work}/${infos.length} 集需处理（其中 ${drift.length} 集参数与多数派有差异）`);
  }

  /* 是否启用硬件编码：只看「需要转视频」的集占比，不看音频处理。
   * 只有过半集要转视频时，硬件加速省下的时间才大于混编治理成本；
   * 否则多数集是 -c:v copy 的源片，少数集走硬件会与源片混编坏片。
   * 阈值 0.5：0.3~0.6 可调。 */
  const needVideoCount = plan.steps.filter(s => s.video).length;
  const hwRatio = needVideoCount / Math.max(1, plan.steps.length);
  const hwFailedFlag = safeJoin(workDir, '.hw-failed');
  let hwDisabledByFailure = false;
  try { hwDisabledByFailure = fs.existsSync(hwFailedFlag); } catch { /* ignore */ }
  const allowHardware = hwRatio >= 0.5 && !hwDisabledByFailure;
  console.log(`[merge] 需转视频 ${needVideoCount}/${plan.steps.length} (${(hwRatio * 100).toFixed(0)}%) → `
    + (hwDisabledByFailure ? '上次硬件编码失败过，本次锁定 libx265'
      : allowHardware ? '过半需转，启用硬件优先' : '少数需转，锁定 libx265 避免与源片混编'));

  const prepared = new Array(episodeFiles.length);

  for (let i = 0; i < episodeFiles.length; i++) {
    const info = infos[i];
    const step = plan.steps[i];
    if (!step.video && !step.audio && !step.silence && !step.dropAudio && !step.remux) {
      prepared[i] = episodeFiles[i];
      continue;
    }
    // 断点续传：已处理的集直接复用。fix 标记每次缩放逻辑变更时递增，让旧版本生成的
    // 中间文件自动失效（fix5=旧 scale 写法，会把小分辨率集缩成小块+黑边；fix6=本次修复）。
    const cooked = safeJoin(workDir, `ep${String(i + 1).padStart(3, '0')}-fix6.mp4`);
    if (fs.existsSync(cooked) && fs.statSync(cooked).size > 1024) { prepared[i] = cooked; continue; }
    const action = step.video ? '按多数派转码视频+音轨'
      : step.silence ? '补静音音轨'
        : step.dropAudio ? '去掉多余音轨'
          : step.trim ? '裁齐音轨长度'
            : step.sync ? '校准音画起点'
              : step.audio ? '按多数派转码音轨' : '无损换封装(统一时间基)';
    report(5 + Math.round(i * 55 / episodeFiles.length), `${action}第 ${i + 1} 集`);

    const args = [];
    let audioInput = 0;
    const silence = step.silence;
    // 起点偏移和音轨过长都靠双输入各自归零：单输入做不到只动音轨不动视频
    const cut = !step.video && (step.sync || step.trim);
    if (silence) {
      // 这一集压根没有音轨，而多数派有：补一条同参数的静音轨，否则合并后这几集是哑的
      const layout = aT.channels === 1 ? 'mono' : 'stereo';
      args.push('-i', episodeFiles[i]);
      args.push('-f', 'lavfi', '-i', `anullsrc=r=${aT.sampleRate}:cl=${layout}`);
      audioInput = -1;
    } else if (!step.video && (step.audio || cut) && info.audioCodec) {
      // 视频 copy、音频重编码时分别归零：避免 AAC priming 在正向偏移下多出一帧声音。
      args.push('-itsoffset', (-(info.videoStart || 0)).toFixed(6), '-i', episodeFiles[i]);
      args.push('-itsoffset', (-(info.audioStart || 0)).toFixed(6), '-i', episodeFiles[i]);
      audioInput = 1;
    } else args.push('-i', episodeFiles[i]);

    args.push('-map', '0:v:0', '-sn', '-dn', '-map_metadata', '-1', '-c:v', 'copy');

    /* 视频编码参数段：记录起止位置，硬件编码失败时整段 splice 回退成 libx265 重编。
     * 只在这集确实要转视频时填充；h264 场景不涉及硬件，留空。 */
    let videoSeg = null;
    if (step.video) {
      const filters = ['setpts=PTS-STARTPTS'];
      if (vT.width && vT.height) {
        /* 统一到多数派画布：大缩、小放，等比例填满一边再补边（不同分辨率的集拼一起会花屏）。
         * 旧写法 scale=w='min(iw,W)':h='min(ih,H)' + force_original_aspect_ratio=decrease
         * 有一个隐蔽 bug：min(iw,W) 让「比多数派小的集」永远不会被放大，只按原尺寸 pad 到
         * W×H 画布，结果画面缩在中间一小块、四周大黑边，还因为 crf18 重编码整块黑边导致体积暴增。
         * 用户实战：多数派 1280x720，某几集 640x360，转码后画面缩成小块且文件反而变大。
         * 新写法不设 min 上限，scale 会把任意尺寸等比例放大/缩小到刚好填满 W×H 的一边，
         * 再 pad 居中；SAR 交给 force_original_aspect_ratio 处理，最后 setsar=1 归一化。 */
        filters.push(`scale=${vT.width}:${vT.height}:force_original_aspect_ratio=decrease:flags=lanczos`);
        filters.push(`pad=${vT.width}:${vT.height}:(ow-iw)/2:(oh-ih)/2`);
      }
      filters.push('setsar=1');
      if (vT.frameRate) filters.push(`fps=${vT.frameRateRaw || vT.frameRate}`);
      // 编码方向照多数派：多数派 hevc 走硬件优先列表，绝大多数场景是 x264
      if (vT.codec === 'hevc') {
        const enc = (await hevcEncoderList({ allowHardware }))[0] || 'libx265';
        /* VAAPI/QSV 入口 requires：VAAPI 必须 format=nv12,hwupload 把软件帧上传成硬件帧；
         * QSV 只要 format=nv12。都在 filter 链末尾、编码之前补。 */
        const vfFilters = enc === 'hevc_vaapi' ? [...filters, 'format=nv12', 'hwupload']
          : enc === 'hevc_qsv' ? [...filters, 'format=nv12'] : filters;
        /* VAAPI 的 -init_hw_device 是全局选项，必须放在第一个 -i 之前。
         * args 里的 -i 已在上面 push，这里 unshift 到最前；记录插入数供回退时移除。 */
        let preOpts = 0;
        if (enc === 'hevc_vaapi') {
          args.unshift('-init_hw_device', 'vaapi=va:/dev/dri/renderD128');
          preOpts = 2;
        }
        const encArgs = mergeHevcEncoderArgs(enc, vT);
        videoSeg = { start: args.length, vf: vfFilters.join(','), encArgs, enc, preOpts };
        args.push('-vf', videoSeg.vf, ...encArgs);
      } else {
        const fallback = String(vT.pixFmt).includes('10') ? 'high10' : 'high';
        const profile = H264_PROFILES[String(vT.profile || '').toLowerCase()] || fallback;
        args.push('-vf', filters.join(','),
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-profile:v', profile, '-pix_fmt', vT.pixFmt);
      }
    }

    if (silence) {
      args.push('-map', '1:a:0', '-c:a', 'aac', '-profile:a', 'aac_low', '-b:a', '128k',
        '-ar', String(aT.sampleRate), '-ac', String(aT.channels), '-shortest');
    } else if (step.dropAudio || !info.audioCodec) {
      args.push('-an');
    } else {
      args.push('-map', `${audioInput}:a:0`);
      if (step.audio) {
        args.push('-c:a', 'aac', '-profile:a', 'aac_low', '-b:a', '128k',
          '-ar', String(aT.sampleRate), '-ac', String(aT.channels));
        args.push('-af', `aresample=${aT.sampleRate}:async=1:first_pts=0`);
      } else {
        args.push('-c:a', 'copy');
      }
    }
    // 转码/补静音/裁齐时按本集视频时长截断输出，避免 apad 无限补静音导致音画不同步 / ffmpeg 永不结束
    if ((step.video || step.audio || silence || cut) && info.duration > 0) args.push('-t', String(info.duration));
    args.push('-max_muxing_queue_size', '4096');
    args.push('-video_track_timescale', String(plan.timescale), '-avoid_negative_ts', 'make_zero', '-f', 'mp4', '-y', cooked);
    try {
      await runFFmpeg(args);
    } catch (e) {
      /* 硬件编码器单集失败：绝不能只让这一集回退 libx265。
       * 之前版本这么做，但 concat 是 -c:v copy 直拼，硬件产物与 x265 产物的 SPS/POC
       * 结构不同，混编后解码报 No ref lists in the SPS / POC 错乱，成片花屏卡顿。
       * 真机实测：vaapi+vaapi、x265+x265 都无错，唯 vaapi+x265 混编坏片。
       * 因此这里直接抛错让整季 failed，宁可不出片也不出坏片（符合"绝不静默出片"）。
       * 注：本季 allowHardware=false 走 libx265，不会进这个分支；硬件仅在过半集
       * 需转码时启用，那种场景若要自动降级需整季重跑（后续再完善）。 */
      if (videoSeg && videoSeg.enc !== 'libx265') {
        try { fs.rmSync(cooked, { force: true }); } catch { /* ignore */ }
        /* 写降级标记：下次重跑强制锁 libx265，避免再次踩硬件失败。
         * 同时删掉本季已生成的硬件 fix6 产物，否则重跑会复用它们造成混编。 */
        try { fs.writeFileSync(hwFailedFlag, String(Date.now())); } catch { /* ignore */ }
        try {
          for (const f of fs.readdirSync(workDir)) {
            if (/^ep\d+-fix6\.mp4$/.test(f)) {
              const fp = safeJoin(workDir, f);
              try { fs.rmSync(fp, { force: true }); } catch { /* ignore */ }
            }
          }
        } catch { /* ignore */ }
        throw new Error(`第 ${i + 1} 集 ${videoSeg.enc} 硬件编码失败（${e.message}）；`
          + '硬件产物与软件产物不能混编，已清理硬件缓存并标记降级，请重跑（本次将锁定 libx265）');
      } else {
        throw e;
      }
    }
    prepared[i] = cooked;
  }
  // concat 合并（统一 timescale + in-band SPS/PPS(avc3)，播放器 seek 到任意段不乱码；对照 juku-backend）
  report(62, '合并分集');
  const listFile = safeJoin(workDir, 'inputs.ffconcat');
  const lines = ['ffconcat version 1.0'];
  for (const f of prepared) lines.push(`file '${String(f).replace(/'/g, "'\\''")}'`);
  fs.writeFileSync(listFile, lines.join('\n') + '\n');
  /* 音频整轨重编码。
   *
   * 逐集编码再 concat，每集都会带一段 AAC 编码器延迟（priming，约 1 帧 = 23ms）。
   * concat 时这些 priming 不会互相抵消，而是在每个集边界留下：
   *   · 1~3 个 PTS 间隔不足 1ms 的重叠包（实测全季 800+ 处，seek 到集边界就咔哒/爆音）
   *   · 前一段尾帧被后一段首帧顶掉，视频每处丢 1~2 帧（46~53ms 空洞）
   * 把音频改成「整轨解码一次、编码一次」，全程只有一个 priming，边界从 2N 处降到 0，
   * 代价是整季音频重编一遍（4.8 小时约 3~5 分钟），视频仍然 copy，画质零损失。
   *
   * 全季参数完全一致（没有任何集需要处理）时保持原样直拼 —— 那种情况下源本来就是
   * 一路编下来的，没有 priming 叠加，反而比重新编码更干净。
   */
  const anyAudioWork = plan.steps.some(s => s.audio || s.silence || s.trim || s.sync);
  const totalDur = infos.every(x => (Number(x.duration) || 0) > 0)
    ? infos.reduce((a, x) => a + (Number(x.duration) || 0), 0) : 0;
  const wholeAudio = !!aT.present && anyAudioWork && totalDur > 0;
  const concatArgs = ['-copyts', '-protocol_whitelist', 'file,pipe', '-f', 'concat', '-safe', '0', '-i', listFile,
    '-map', '0:v:0', '-sn', '-dn'];
  if (wholeAudio) {
    console.log(`[merge] 音频整轨重编码：消除 ${infos.length - 1} 处集边界接缝，`
      + `视频保持 copy（音频 ${(totalDur / 60).toFixed(1)} 分钟）`);
    report(66, `音频整轨重编码（${(totalDur / 60).toFixed(0)} 分钟音频，消除拼接点）`);    concatArgs.push('-map', '0:a:0?', '-c:v', 'copy',
      '-c:a', 'aac', '-profile:a', 'aac_low', '-b:a', '128k',
      '-ar', String(aT.sampleRate), '-ac', String(aT.channels),
      '-af', `aresample=${aT.sampleRate}:async=1:first_pts=0`,
      /* 显式裁到视频总时长：整轨编码的 priming 会让音轨比画面长几十毫秒，
       * -shortest 只按包边界截、实测还差 14ms，必须给准确时长。 */
      '-t', totalDur.toFixed(3));
  } else {
    concatArgs.push('-map', '0:a:0?', '-c', 'copy');
  }
  concatArgs.push('-video_track_timescale', String(plan.timescale), '-movflags', '+faststart');
  // h264/hevc 产物一律 avc3/hev1（in-band SPS/PPS）：concat 后播放器 seek 到任何段都按帧内参数解码，杜绝快进花屏/乱码
  if (vT.codec === 'h264') concatArgs.push('-tag:v', 'avc3');
  else if (vT.codec === 'hevc') concatArgs.push('-tag:v', 'hev1');
  concatArgs.push('-y', outputPath);
  await runFFmpeg(concatArgs,
    wholeAudio
      ? (f) => report(66 + Math.round(f * 29), f >= 1 ? '音频重编码完成，收尾' : `音频整轨重编码 ${Math.round(f * 100)}%`)
      : null,
    wholeAudio ? totalDur : 0);

  // ---- 产物体检：音频解不干净就整轨重编码再合一次，绝不再静默出片 ----
  const expectAudio = aT.present;
  report(96, '校验合并产物音轨');
  let audit = await auditOutput(outputPath, aT.sampleRate, aT.channels, expectAudio);
  if (audit.audioErrors > 0 && expectAudio) {
    console.warn(`[merge] 产物音频校验未通过（${audit.audioErrors} 处）：${audit.sample}`);
    report(97, `音轨校验未通过（${audit.audioErrors} 处），整轨重编码后再合一次`);
    const retryArgs = ['-copyts', '-protocol_whitelist', 'file,pipe', '-f', 'concat', '-safe', '0', '-i', listFile,
      '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn', '-c:v', 'copy',
      '-c:a', 'aac', '-profile:a', 'aac_low', '-b:a', '128k', '-ar', String(aT.sampleRate), '-ac', String(aT.channels),
      '-af', `aresample=${aT.sampleRate}:async=1:first_pts=0`];
    if (totalDur > 0) retryArgs.push('-t', totalDur.toFixed(3));
    retryArgs.push('-video_track_timescale', String(plan.timescale), '-movflags', '+faststart');
    if (vT.codec === 'h264') retryArgs.push('-tag:v', 'avc3');
    else if (vT.codec === 'hevc') retryArgs.push('-tag:v', 'hev1');
    retryArgs.push('-y', outputPath);
    await runFFmpeg(retryArgs);
    audit = await auditOutput(outputPath, aT.sampleRate, aT.channels, expectAudio);
  }
  if (audit.audioErrors > 0) {
    throw new Error(`合并产物音频有 ${audit.audioErrors} 处解码错误`
      + (corrupt.length ? `，疑似这些集下载不完整：${corrupt.slice(0, 5).join('、')}${corrupt.length > 5 ? ` 等 ${corrupt.length} 集` : ''}` : '')
      + '，请删掉对应集重新下载后再合并');
  }
  if (audit.problems.length) console.warn(`[merge] 产物音频参数偏差（不影响播放）：${audit.problems.join('，')}`);
  /* dup 恒有 1 处（末包或首包的零长边界），是 ffmpeg 封装产物自带的，不作为异常；
   * 真正的接缝看 seams —— 整轨重编码后应当归零。 */
  if (audit.seam && (audit.seam.seams > 0 || audit.seam.dup > 1)) {
    console.warn(`[merge] 产物接缝 ${audit.seam.seams} 处 / 重复时间戳 ${audit.seam.dup} 处`
      + `（帧长 ${audit.seam.frameDur}s，共 ${audit.seam.total} 包）：集边界 seek 可能轻微咔哒，解码无误则不阻断出片`);
  } else if (audit.seam && audit.seam.total > 0) {
    console.log(`[merge] 产物接缝 0 处（${audit.seam.total} 包全连续）`);
  }
  report(100, '合并完成');
  return { text: audit.text, corrupt: corrupt.length, aligned: work, drift: drift.length,
    total: infos.length, target: targetText, seams: audit.seam ? audit.seam.seams : 0, wholeAudio };
}

// ---- 任务执行 ----
function startTask(task) {
  if (task.status !== 'queued') return;
  task.status = 'downloading';
  task.progress = { phase: 'downloading', episode: 0, total: task.episodes.length, percent: 0, detail: '准备下载' };
  touch(task);
  runTask(task).catch(err => {
    if (task.status === 'canceled') return;
    task.status = 'failed';
    task.error = err && err.message ? err.message : String(err);
    console.error(`[download] 任务失败 ${task.title}: ${task.error}`);
    task.progress.percent = 0;
    touch(task);
    flushStore(true);
  });
}

// ================= 黄果（私密）源 NAS 下载 =================
// 链路：每集页面（/video/<id>/ 或 /video/<id>/ep-<n>/）#videoInitialData JSON.videoSrc
//   → m3u8(master) 递归展开（解包 video.225600.xyz 代理层/相对路径补全/子流）
//   → 下载全部分片 + #EXT-X-KEY（AES-128）→ 写本地 playlist.m3u8 → ffmpeg -c copy 封装 mp4
//   与 APK/WebUI 播放同源取流，天然兼容源站防盗链与加密。
// 2026-11 换站：pqhybuxo.cc 整族只剩 301，实体内容在 huangguoai.io。
// 带日期的 gitiecgad.cc 是同一套站的轮换域名，旧域留最后兜底。
const HUANGGUO_SITES = ['https://huangguoai.io', 'https://0624.gitiecgad.cc', 'https://thu.pqhybuxo.cc'];
/** 黄果下载编码：默认 hevc（体积约 H.264 的 3-5 成，画质更好）；老设备设 VEYRA_HUANGGUO_CODEC=main。 */
const HUANGGUO_CODEC = String(process.env.VEYRA_HUANGGUO_CODEC || 'hevc').toLowerCase() === 'main' ? 'main' : 'hevc';

/* 下载完成后统一转 H.265（默认开）：源站若是 HEVC 直接跳过（-c copy 已经是最优），
 * H.264 分集转一遍，1080p 一集约 70-90MB、720p 约 45-55MB。
 * VEYRA_TRANSCODE_HEVC=0 关闭；CRF/预设可调。 */
const TRANSCODE_HEVC = process.env.VEYRA_TRANSCODE_HEVC !== '0';
/* 合并成片也转 H.265（默认开）：H.264 太占空间，成片是整季大文件，省得更多。
 * VEYRA_MERGE_H265=0 关闭；编码器/CRF 复用上面的 hevcEncoderList + TRANSCODE_CRF。 */
const MERGE_H265 = process.env.VEYRA_MERGE_H265 !== '0';
const TRANSCODE_CRF = Math.max(16, Math.min(32, parseInt(process.env.VEYRA_TRANSCODE_CRF || '23', 10) || 23));
const TRANSCODE_PRESET = process.env.VEYRA_TRANSCODE_PRESET || 'fast';

function readBackendProxy() {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'settings.json'), 'utf8'));
    return typeof s.backendProxy === 'string' ? s.backendProxy : '';
  } catch { return ''; }
}

// 解包源站自带代理层：video.225600.xyz:1314/api/huangguo-proxy?url=<真实分片>
function unwrapHgProxy(uri) {
  try {
    const u = new URL(uri);
    if (u.hostname.includes('video.225600.xyz') && /\/api\/huangguo-proxy$/.test(u.pathname)) {
      const inner = u.searchParams.get('url');
      if (inner) return new URL(inner).toString();
    }
  } catch { /* 保留原样 */ }
  return uri;
}

function hgRequest(url, referer, maxBytes, opts) {
  // curl globbing 安全：源站分片文件名可能含未编码的 ()[]{}，curl 会按 glob 解析报 error 3
  url = String(url).replace(/[\[\]\(\)\{\}]/g, c => encodeURIComponent(c));
  // 请求头策略：默认带 Accept-Encoding: identity 强制明文；noIdentity=true 时模仿播放代理
  // （源站对 identity 请求可能返回二进制/加密体，播放代理不带 identity 拿到的就是明文）
  const noIdentity = !!(opts && opts.noIdentity);
  // 播放取址接口是 POST + JSON body（2026-11 改版），其余抓取仍是 GET
  const method = String((opts && opts.method) || 'GET').toUpperCase();
  const payload = opts && opts.body !== undefined ? opts.body : null;
  // https 握手失败自动降级 http 重试（部分 CDN 如 tp1.drleao.cn 的 https 端口不稳，与播放代理行为一致）
  const attempt = (u, retriedHttp) => new Promise((resolve, reject) => {
    proxyFetch.requestThroughProxy(u, readBackendProxy(), {
      method, body: payload,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36',
        'Accept': '*/*',
        ...(noIdentity ? {} : { 'Accept-Encoding': 'identity' }),
        ...(referer ? { Referer: referer } : {}),
        ...((opts && opts.headers) || {}),
      },
      timeout: 30_000, maxBytes: maxBytes || 40 * 1024 * 1024, redirects: 5,
    }, (err, result) => {
      if (err) {
        if (!retriedHttp && u.startsWith('https://') && /TLS|SSL|eof|handshake|connect/i.test(err.message || '')) {
          return attempt('http://' + u.slice(8), true).then(resolve, reject);
        }
        return reject(err);
      }
      if (!result || result.status < 200 || result.status >= 300) return reject(new Error('HTTP ' + (result && result.status)));
      // 兜底解压：个别源站/代理无视 identity 仍返回压缩体（gzip 魔数 1f 8b / deflate 78 / brotli ce b2）
      let body = result.body;
      if (body && body.length > 2) {
        try {
          if (body[0] === 0x1f && body[1] === 0x8b) body = zlib.gunzipSync(body);
          else if (body[0] === 0x78 && (body[1] === 0x9c || body[1] === 0x01 || body[1] === 0x5e || body[1] === 0xda)) body = zlib.inflateSync(body);
          else if (body[0] === 0xce && body[1] === 0xb2) body = zlib.brotliDecompressSync(body);
        } catch { /* 保留原样 */ }
      }
      resolve(body);
    });
  });
  return attempt(url, false);
}

function resolveHuangguoUri(uri, base) {
  try { return new URL(unwrapHgProxy(uri), base).toString(); }
  catch { return uri; }
}

// 判断文本是否为乱码/二进制（替换符或控制字符占比超标）
function isGarbledText(text) {
  if (!text || !text.length) return false;
  let bad = 0;
  for (const ch of text) {
    if (ch === '\uFFFD' || (ch.charCodeAt(0) < 32 && ch !== '\n' && ch !== '\r' && ch !== '\t')) bad++;
  }
  return bad / text.length > 0.02;
}

// 展开 m3u8：master 里若含子流（#EXT-X-STREAM-INF）则递归取第一条子流；
// 返回 { segments:[url], durs:[秒], keys:[url], map:init段url, mediaSeq }
// 双策略请求：先模仿播放代理（不带 Accept-Encoding，源站对播放链路返回明文），
// 拿到的仍是乱码/二进制则换 Accept-Encoding: identity 重试（直连场景 identity 返回明文）。
async function expandHuangguoM3u8(masterUrl, referer, depth) {
  if (depth > 5) throw new Error('m3u8 层级过深');
  let body = await hgRequest(masterUrl, referer, 10 * 1024 * 1024, { noIdentity: true });
  let text = body.toString('utf8');
  if (isGarbledText(text)) {
    console.log(`[huangguo] master ${String(masterUrl).slice(0, 90)} 无编码头请求返回乱码 bytes=${body.length}，换 identity 重试`);
    body = await hgRequest(masterUrl, referer, 10 * 1024 * 1024, { noIdentity: false });
    text = body.toString('utf8');
  }
  if (isGarbledText(text)) {
    throw new Error('m3u8 内容异常（二进制/乱码）bytes=' + body.length);
  }
  // 校验返回体确实是播放列表（含 #EXT 标签）：master 里若有音轨声明(#EXT-X-MEDIA)会被误判成子流，
  // 从而把下一行分片(0.ts 等)当子流请求，拿到 ts 二进制当文本解析必然乱码。非列表内容直接抛错跳过。
  if (!/#EXT/.test(text)) {
    throw new Error('返回内容不是 m3u8 播放列表（疑似分片二进制）bytes=' + body.length);
  }
  const lines = text.split(/\r?\n/);
  const keys = [];
  const segments = [];
  const durs = [];
  const subStreams = [];
  let map = '';
  let mediaSeq = 0;
  let pendingDur = 0;
  let expectSub = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('#EXT-X-KEY')) {
      const m = line.match(/URI="([^"]+)"/);
      if (m) keys.push(resolveHuangguoUri(m[1], masterUrl));
    } else if (line.startsWith('#EXT-X-MAP')) {
      // fMP4（HEVC/m4s）的初始化段，缺了它分片没法解，封装出来是坏片
      const m = line.match(/URI="([^"]+)"/);
      if (m) map = resolveHuangguoUri(m[1], masterUrl);
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE')) {
      const v = parseInt(line.slice(line.indexOf(':') + 1), 10);
      if (Number.isFinite(v) && v >= 0) mediaSeq = v;
    } else if (line.startsWith('#EXTINF')) {
      const m = line.match(/#EXTINF:([\d.]+)/);
      if (m) pendingDur = parseFloat(m[1]) || 0;
    } else if (line.startsWith('#EXT-X-STREAM-INF')) {
      expectSub = true;
    } else if (line.startsWith('#EXT-X-MEDIA')) {
      // 音轨/字幕声明：自身带 URI 属性，不是子流，跳过（不触发 expectSub）
      expectSub = false;
    } else if (line && !line.startsWith('#')) {
      // 跳过垃圾行（含替换符/控制字符/非法 URL 前缀）
      if (/[\uFFFD\u0000-\u001F]/.test(line)) continue;
      const uri = resolveHuangguoUri(line, masterUrl);
      if (!/^https?:\/\//.test(uri)) continue;
      if (expectSub) { subStreams.push(uri); expectSub = false; continue; }
      segments.push(uri);
      durs.push(pendingDur || 4.0);
      pendingDur = 0;
    }
  }
  // variant playlist：依次尝试子流，某条 CDN 风控/乱码则换下一条；
  // 全部失败但 master 自身有分片（media playlist）则回退用 master 自身分片
  if (subStreams.length) {
    let lastErr = null;
    for (const sub of subStreams) {
      try {
        console.log(`[huangguo] 展开子流 ${String(sub).slice(0, 90)}`);
        return await expandHuangguoM3u8(sub, referer, depth + 1);
      } catch (e) {
        lastErr = e;
        console.log(`[huangguo] 子流展开失败 ${String(sub).slice(0, 90)}: ${e.message}`);
      }
    }
    if (segments.length) {
      console.log(`[huangguo] 子流全部失败，回退 master 自身分片 ${segments.length} 个`);
      return { segments, durs, keys, map, mediaSeq };
    }
    throw lastErr || new Error('所有子流展开失败');
  }
  return { segments, durs, keys, map, mediaSeq };
}

// 2026-11 改版：详情页 videoSrc 置空，播放地址改由
// POST /api/videos/:id/episodes/:ep/playback 下发（data.streams.main / hevc / preview）。
async function fetchHuangguoStreams(site, seriesId, number) {
  const api = `${site}/api/videos/${seriesId}/episodes/${number}/playback`;
  const raw = await hgRequest(api, `${site}/video/${seriesId}/`, 1024 * 1024, {
    method: 'POST',
    body: '{}',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
  });
  const data = (JSON.parse(raw.toString('utf8')) || {}).data || {};
  const st = data.streams || {};
  if (!st.main && !st.hevc) throw new Error('playback 未下发 streams');
  return { main: st.main || '', hevc: st.hevc || '', cdn: data.cdn || null };
}

// 取一集播放地址：站点顺序 + 详情页 videoSrc 优先，空了走 playback 接口。
// codec=hevc 时主选 HEVC（同画质体积约 40%），源站没给 HEVC 时自动落回 main。
async function resolveHuangguoSource(seriesId, number, codec) {
  const first = number === 1;
  const errors = [];
  for (const site of HUANGGUO_SITES) {
    const pageReferer = `${site}/video/${seriesId}/`;
    const pageUrl = first ? `${site}/video/${seriesId}/` : `${site}/video/${seriesId}/ep-${number}/`;
    try {
      let src = '';
      let cdn = null;
      try {
        const page = await hgRequest(pageUrl, pageReferer, 3 * 1024 * 1024);
        const html = page.toString('utf8');
        const jsonText = (html.match(/<script[^>]*id="videoInitialData"[^>]*>([\s\S]*?)<\/script>/) || [])[1]
          || (html.match(/videoInitialData["']?\s*[:=]\s*(\{[\s\S]*?\})\s*;/) || [])[1];
        if (jsonText) {
          const data = JSON.parse(jsonText.replace(/^[\s\S]*?(?=\{)/, ''));
          src = data.videoSrc || (Array.isArray(data.videoSrcList) ? data.videoSrcList[0] : '');
        }
      } catch (e) {
        errors.push(site.replace(/^https:\/\//, '') + '页面:' + e.message);
      }
      if (!src) {
        const streams = await fetchHuangguoStreams(site, seriesId, number);
        cdn = streams.cdn;
        if (codec === 'hevc') {
          src = streams.hevc || streams.main;
          if (src && !streams.hevc) console.log(`[huangguo] 第 ${number} 集 源站无 HEVC，回退 main`);
        } else {
          src = streams.main || streams.hevc;
        }
      }
      if (!src) throw new Error('videoSrc 为空');
      console.log(`[huangguo] 第 ${number} 集 页面解析成功 site=${site.replace(/^https:\/\//, '')} codec=${codec} master=${String(src).slice(0, 110)}`);
      return { src: resolveHuangguoUri(src, pageReferer), site, cdn };
    } catch (e) {
      errors.push(site.replace(/^https:\/\//, '') + ':' + e.message);
      console.log(`[huangguo] 第 ${number} 集 页面解析失败 site=${site.replace(/^https:\/\//, '')} 原因: ${e.message}`);
    }
  }
  throw new Error('解析播放地址失败（' + errors.join(' | ') + '）');
}

// 下载一整集：返回 { bytes }；产出 plainFile（明文 MP4）。失败抛错（分片/KEY/合并产物清理由调用方兜底）
async function huangguoDownloadEpisodeAs(seriesId, number, dir, plainFile, codec) {
  const first = number === 1;
  const picked = await resolveHuangguoSource(seriesId, number, codec);
  const masterUrl = picked.src;
  // Referer 用主站域名（源站/CDN 防盗链校验播放页域名，www/thu 域会被 302 到风控二进制）
  const referer = `https://huangguoai.io/video/${seriesId}/` + (first ? '' : `ep-${number}/`);
  // 新站 CDN 鉴权头（data.cdn.authKey/authValue，如 x-cdn-auth）：分片/密钥带上更稳
  const authHeaders = picked.cdn && picked.cdn.authKey && picked.cdn.authValue
    ? { [String(picked.cdn.authKey)]: String(picked.cdn.authValue) } : {};
  let plan;
  try {
    plan = await expandHuangguoM3u8(masterUrl, referer, 0);
  } catch (e) {
    console.log(`[huangguo] 第 ${number} 集 m3u8 展开失败 master=${String(masterUrl).slice(0, 130)} 原因: ${e.message}`);
    throw e;
  }
  if (!plan.segments.length) throw new Error('m3u8 无分片');
  console.log(`[huangguo] 第 ${number} 集 m3u8 展开成功 codec=${codec} 分片=${plan.segments.length} keys=${plan.keys.length} map=${plan.map ? 'yes' : 'no'}`);

  const keyFiles = [];
  for (let i = 0; i < plan.keys.length; i++) {
    try {
      const k = await hgRequest(plan.keys[i], referer, 1024 * 1024, { headers: authHeaders });
      const f = safeJoin(dir, `key-${number}-${i}.key`);
      fs.writeFileSync(f, k);
      keyFiles.push(f);
    } catch (e) {
      console.log(`[huangguo] 第 ${number} 集 KEY 下载失败 ${String(plan.keys[i]).slice(0, 90)}: ${e.message}`);
      throw e;
    }
  }

  // fMP4 / HEVC 的初始化段（#EXT-X-MAP），缺了它分片拼不出可播文件
  let mapFile = null;
  if (plan.map) {
    try {
      const buf = await hgRequest(plan.map, referer, 8 * 1024 * 1024, { headers: authHeaders });
      mapFile = safeJoin(dir, `init-${number}.mp4`);
      fs.writeFileSync(mapFile, buf);
    } catch (e) {
      console.log(`[huangguo] 第 ${number} 集 init 段下载失败: ${e.message}`);
      throw e;
    }
  }

  // 并发下载全部分片（源站分片通常数百 KB～数 MB）
  // 下载失败自动重试：403/瞬时限流换 Referer 变体（gitiecgad/thu 站点域名各试一次），仍失败才报错
  const segFiles = new Array(plan.segments.length);
  let nextSeg = 0;
  const segReferers = [referer, `https://0624.gitiecgad.cc/video/${seriesId}/` + (first ? '' : `ep-${number}/`), `https://thu.pqhybuxo.cc/video/${seriesId}/` + (first ? '' : `ep-${number}/`)];
  try {
    await Promise.all(Array.from({ length: Math.min(6, plan.segments.length) }, async () => {
      while (nextSeg < plan.segments.length) {
        const i = nextSeg++;
        let buf = null;
        let lastErr = null;
        for (const rf of segReferers) {
          try { buf = await hgRequest(plan.segments[i], rf, 60 * 1024 * 1024, { headers: authHeaders }); break; }
          catch (e) { lastErr = e; }
        }
        if (buf === null) {
          console.log(`[huangguo] 第 ${number} 集 分片 ${i} 下载失败(换 ${segReferers.length} 个站点 Referer 均失败): ${lastErr && lastErr.message} url=${String(plan.segments[i]).slice(0, 110)}`);
          throw lastErr || new Error(`分片 ${i} 下载失败`);
        }
        // 扩展名必须跟源一致：m4s 分片存成 .ts 会被 ffmpeg 当 MPEG-TS 解，直接坏片
        let ext = 'ts';
        try { if (/\.m4s$/i.test(new URL(plan.segments[i]).pathname)) ext = 'm4s'; } catch { /* 保持 ts */ }
        const f = safeJoin(dir, `seg-${number}-${String(i).padStart(4, '0')}.${ext}`);
        fs.writeFileSync(f, buf);
        segFiles[i] = f;
      }
    }));
  } catch (e) {
    cleanupHg(segFiles, keyFiles, mapFile);
    throw e;
  }
  for (let i = 0; i < segFiles.length; i++) {
    if (!segFiles[i]) { const e = new Error('分片下载不完整（第 ' + (i + 1) + '/' + segFiles.length + ' 片缺失）'); cleanupHg(segFiles, keyFiles, mapFile); throw e; }
  }

  // 写本地 playlist（分片/KEY/MAP 用本地相对路径），ffmpeg 原生支持 AES-128 解密与 fMP4 拼接
  // EXTINF 必须写真实分片时长：写死 4.0 会让 fMP4 时间轴与音频错位
  const playlist = safeJoin(dir, `play-${number}.m3u8`);
  const keyTag = keyFiles.length ? `#EXT-X-KEY:METHOD=AES-128,URI="${path.basename(keyFiles[0])}"\n` : '';
  const mapTag = mapFile ? `#EXT-X-MAP:URI="${path.basename(mapFile)}"\n` : '';
  const seq = Number.isFinite(plan.mediaSeq) ? plan.mediaSeq : 0;
  const bodyTxt = segFiles.map((f, i) => `#EXTINF:${(plan.durs && plan.durs[i]) || 4.0},\n${path.basename(f)}`).join('\n');
  const content = `#EXTM3U\n#EXT-X-VERSION:${mapFile ? 6 : 3}\n#EXT-X-TARGETDURATION:12\n#EXT-X-MEDIA-SEQUENCE:${seq}\n`
    + keyTag + mapTag + bodyTxt + '\n#EXT-X-ENDLIST\n';
  fs.writeFileSync(playlist, content);
  try {
    const args = ['-allowed_extensions', 'ALL', '-i', playlist, '-c', 'copy'];
    if (codec === 'hevc') args.push('-tag:v', 'hvc1');
    args.push('-f', 'mp4', '-y', plainFile);
    await runFFmpeg(args);
  } finally {
    cleanupHg(segFiles, keyFiles, mapFile);
    try { fs.rmSync(playlist, { force: true }); } catch { }
  }
  if (!fs.existsSync(plainFile) || fs.statSync(plainFile).size < 1024) throw new Error('合并产物无效');
}

// 默认优选取 HEVC：同剧实测 1080p30 2.7-4.5 Mbps，H.264 主路 6-12 Mbps；
// 体积降到 3-5 成、分辨率反而更高。源站没给 HEVC 或封装失败会自动回退 main。
// 老设备（不支持 HEVC 硬解）可设 VEYRA_HUANGGUO_CODEC=main。
async function huangguoDownloadEpisode(seriesId, number, dir, plainFile) {
  const order = HUANGGUO_CODEC === 'main' ? ['main'] : ['hevc', 'main'];
  let lastErr = null;
  for (let i = 0; i < order.length; i++) {
    try {
      return await huangguoDownloadEpisodeAs(seriesId, number, dir, plainFile, order[i]);
    } catch (e) {
      lastErr = e;
      fs.rmSync(plainFile, { force: true });
      const next = order[i + 1];
      if (next) console.log(`[huangguo] 第 ${number} 集 ${order[i]} 流失败，回退 ${next}: ${e.message}`);
    }
  }
  throw lastErr || new Error('黄果下载失败');
}

function cleanupHg(segFiles, keyFiles, mapFile) {
  for (const f of segFiles || []) { try { if (f) fs.rmSync(f, { force: true }); } catch { } }
  for (const f of keyFiles || []) { try { if (f) fs.rmSync(f, { force: true }); } catch { } }
  if (mapFile) { try { fs.rmSync(mapFile, { force: true }); } catch { } }
}

/** 探测可用 HEVC 编码器：优先 VAAPI（Intel/AMD 核显通杀，N100 实测 ~90fps，
 *  比 libx265 veryfast 的 5-6fps 快一个数量级），其次 QSV / NVENC，
 *  再 libx265，都没有就退到 libkvazaar（部分 ffmpeg 构建带它不带 x265）。
 *  QSV 放 VAAPI 之后：Debian 12 的 ffmpeg5 带 legacy libmfx，在 i915+iHD 组合上
 *  建不了 MFX session（实测 Error initializing an internal MFX session: unsupported），
 *  改造要 oneVPL+ffmpeg7 不值当；VAAPI 直接走 libva，兼容性更好。 */
let hevcEncoders = null;
let hevcEncodersPromise = null;
async function hevcEncoderList(opt = {}) {
  /* allowHardware=false：分集合并里「只有少数集要转码」的场景。此时大部分集是
   * -c:v copy 的源片（x265），少数集若走 VAAPI 会与源片混编，concat 后解码报
   * No ref lists in the SPS / POC 错乱。硬件加速在这种场景零收益、纯风险，
   * 直接锁 libx265，连探测都不跑。成片转 H.265 那处不传 opt，行为不变。 */
  if (opt.allowHardware === false) return ['libx265'];
  if (hevcEncoders) return hevcEncoders;
  if (hevcEncodersPromise) return hevcEncodersPromise;
  hevcEncodersPromise = (async () => {
    const out = await runCapture('ffmpeg', ['-hide_banner', '-encoders'], { timeoutMs: 20_000 });
    const txt = String(out.stdout || '');
    const list = [];
    /* 设备节点存在 ≠ 真能编码：每次硬件探测都跑一次 0.5 秒真编，通过才纳入候选。
     * 探测走 runCapture（异步，不阻塞事件循环），结果随列表一起缓存，只跑一次。
     * 否则分集转码每集都要「先试硬件失败→再回退软件」，白浪费 N 次探测。
     * preArgs 是全局选项（如 -init_hw_device），必须放在第一个 -i 之前。 */
    const probe = async (args, preArgs = []) => {
      const r = await runCapture('ffmpeg', ['-hide_banner', '-v', 'error', ...preArgs, '-f', 'lavfi',
        '-i', 'testsrc2=s=320x180:d=0.5', ...args, '-f', 'null', '-'], { timeoutMs: 30_000 });
      return !r.error && r.status === 0;
    };
    let hasDri = false;
    try { hasDri = fs.existsSync('/dev/dri/renderD128'); } catch { }
    /* VAAPI 探测必须带 format=nv12,hwupload：hevc_vaapi 只吃 VAAPI 硬件帧，
     * 少了这步会报「Impossible to convert between the formats」，被误判为不可用。
     * -init_hw_device 是全局选项，走 preArgs 放在 -i 之前。 */
    if (hasDri && /hevc_vaapi/.test(txt)) {
      try {
        if (await probe(['-vf', 'format=nv12,hwupload', '-c:v', 'hevc_vaapi', '-qp', '24'],
          ['-init_hw_device', 'vaapi=va:/dev/dri/renderD128'])) list.push('hevc_vaapi');
      } catch { /* 探测异常视为不可用 */ }
    }
    /* QSV 仅在 VAAPI 不可用时才探：本批环境 QSV 必然失败，不白等这一次真编。 */
    if (!list.length && hasDri && /hevc_qsv/.test(txt)) {
      try {
        if (await probe(['-c:v', 'hevc_qsv', '-global_quality', '24'])) list.push('hevc_qsv');
      } catch { /* 探测异常视为不可用 */ }
    }
    if (/hevc_nvenc/.test(txt)) {
      try {
        if (fs.existsSync('/dev/nvidia0')
          && await probe(['-c:v', 'hevc_nvenc', '-cq', '24'])) list.push('hevc_nvenc');
      } catch { /* 探测异常视为不可用 */ }
    }
    if (/libx265/.test(txt)) list.push('libx265');
    if (/libkvazaar/.test(txt)) list.push('libkvazaar');
    if (!list.length) list.push('libx265');
    if (list[0] !== 'libx265') console.log(`[hevc] 硬件编码可用：${list.join(' → ')}（回退顺序）`);
    else console.log('[hevc] 仅软件编码可用：libx265');
    return list;
  })();
  try { hevcEncoders = await hevcEncodersPromise; return hevcEncoders; }
  finally { hevcEncodersPromise = null; }
}

function hevcEncoderArgs(enc) {
  if (enc === 'hevc_qsv') {
    return ['-c:v', 'hevc_qsv', '-preset', 'medium', '-global_quality', String(TRANSCODE_CRF),
      '-pix_fmt', 'nv12', '-tag:v', 'hvc1'];
  }
  if (enc === 'hevc_nvenc') {
    return ['-c:v', 'hevc_nvenc', '-preset', 'p4', '-cq', String(TRANSCODE_CRF),
      '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1'];
  }
  if (enc === 'libkvazaar') {
    return ['-c:v', 'libkvazaar', '-preset', 'ultrafast', '-qp', String(TRANSCODE_CRF),
      '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1'];
  }
  return ['-c:v', 'libx265', '-preset', TRANSCODE_PRESET, '-crf', String(TRANSCODE_CRF),
    '-pix_fmt', 'yuv420p', '-x265-params', 'log-level=error', '-tag:v', 'hvc1'];
}

/** 分集合并阶段（mergeEpisodes）的 HEVC 编码参数：硬件优先、失败回退 libx265。
 *  与成片转码的 hevcEncoderArgs 分开——这里 tag 必须是 hev1（in-band 参数集，
 *  concat 混拼 seek 不乱码），pix_fmt 跟多数派 vT，crf 用固定的 21（合并画质口径）。
 *  enc 由 hevcEncoderList() 给出，已做过真编探测，第一个就是最快的可用编码器。 */
function mergeHevcEncoderArgs(enc, vT) {
  const pix = vT.pixFmt || 'yuv420p';
  if (enc === 'hevc_vaapi') {
    /* VAAPI 只认 -qp（0-52），没有 -preset/-crf/-global_quality/-look_ahead，
     * 误传直接报错。输入须经 format=nv12,hwupload 上传为硬件帧（在 vfFilters 里做）。
     * profile main=1（8bit yuv420p），tag hev1 保持 concat 混拼 seek 不乱码。 */
    return ['-c:v', 'hevc_vaapi', '-qp', '24', '-profile:v', 'main', '-tag:v', 'hev1'];
  }
  if (enc === 'hevc_qsv') {
    // QSV 入口必须 nv12；look_ahead 关闭省时；g/bf 保证 seek 响应
    return ['-c:v', 'hevc_qsv', '-preset', 'medium', '-global_quality', '21',
      '-look_ahead', '0', '-g', '60', '-bf', '3', '-pix_fmt', 'nv12', '-tag:v', 'hev1'];
  }
  if (enc === 'hevc_nvenc') {
    return ['-c:v', 'hevc_nvenc', '-preset', 'p4', '-cq', '21',
      '-pix_fmt', 'yuv420p', '-tag:v', 'hev1'];
  }
  if (enc === 'libkvazaar') {
    return ['-c:v', 'libkvazaar', '-preset', 'ultrafast', '-qp', '21',
      '-pix_fmt', 'yuv420p', '-tag:v', 'hev1'];
  }
  /* 分集 x265 用 ultrafast：放大素材（720p→1080p）无真实细节，ultrafast 画质无可见差异，
   * 但比 veryfast 快约 2 倍（真机 60s 片段 163s vs 333s），且实测体积反而更小。
   * 成片转码的 hevcEncoderArgs 仍用 TRANSCODE_PRESET，不受这里影响。 */
  return ['-c:v', 'libx265', '-preset', 'ultrafast', '-crf', '21', '-pix_fmt', pix, '-tag:v', 'hev1'];
}

/** 转一集到 HEVC。已是 HEVC 直接跳过；转完更大则保留原文件。
 *  返回 true=已替换，false=跳过/失败（原文件原样保留，调用方无需处理）。 */
async function transcodeToHevc(file, label) {
  let info;
  try { info = await probeFile(file); } catch (e) {
    console.log(`[transcode] ${label} 探测失败，跳过: ${e.message}`);
    return false;
  }
  if (String(info.videoCodec || '').toLowerCase() === 'hevc') return false;
  const before = fs.statSync(file).size;
  const dur = Number(info.duration) || 0;
  const tmp = file + '.h265.mp4';
  const audioCopy = !info.audioCodec || ['aac', 'mp3', 'ac3', 'eac3', 'alac'].includes(String(info.audioCodec).toLowerCase());
  const head = ['-hide_banner', '-nostdin', '-y', '-i', file, '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn'];
  const tail = [...(audioCopy ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '128k']),
    '-movflags', '+faststart', '-f', 'mp4', tmp];
  for (const enc of await hevcEncoderList()) {
    fs.rmSync(tmp, { force: true });
    try {
      await runFFmpeg([...head, ...hevcEncoderArgs(enc), ...tail]);
      const after = await probeFile(tmp);
      if (dur && Math.abs((Number(after.duration) || 0) - dur) > 3)
        throw new Error(`时长异常 ${after.duration}s（源 ${dur}s）`);
      const size = fs.statSync(tmp).size;
      if (size < 64 * 1024) throw new Error('产物过小');
      if (size >= before * 0.95) {
        console.log(`[transcode] ${label} 转码后没变小（${(before / 1048576).toFixed(1)}MB → ${(size / 1048576).toFixed(1)}MB），保留原文件`);
        fs.rmSync(tmp, { force: true });
        return false;
      }
      fs.rmSync(file, { force: true });
      fs.renameSync(tmp, file);
      console.log(`[transcode] ${label} H.264→HEVC ${enc} crf${TRANSCODE_CRF}: ${(before / 1048576).toFixed(1)}MB → ${(size / 1048576).toFixed(1)}MB`);
      return true;
    } catch (e) {
      console.log(`[transcode] ${label} ${enc} 失败: ${e.message}`);
      fs.rmSync(tmp, { force: true });
    }
  }
  return false;
}

/* 串行转码：下载是 10 集并发，转码同时跑 10 个会把 NAS CPU 打满、还会拖慢下载 */
let transcodeChain = Promise.resolve();
function queueTranscode(fn) {
  const p = transcodeChain.then(fn, fn);
  transcodeChain = p.then(() => { }, () => { });
  return p;
}

async function runTask(task) {
  const dir = taskDir(task);
  const workDir = safeJoin(dir, '.merge-work');
  fs.mkdirSync(workDir, { recursive: true });
  const outName = mergedName(task);
  const outputPath = safeJoin(DOWNLOAD_DIR, outName);

  // 黄果（私密）源：记录播放页 Referer 基准（分片/CDN 防盗链校验），并预取每集 m3u8
  if (task.source === 'huangguo' && !task._hgPlayReferer) {
    task._hgPlayReferer = `https://huangguoai.io/video/${task.seriesId}/`;
  }

  // 红果取流（2026-11-24 定版）：只有「数字 episode_id + 完整客户端签名」这条路还能取到片源。
  // 手机推来的 vid、以及老接口 video_model，站方现在一律回 200 + 空正文，不再尝试。
  // 解析链路：
  //   A. seriesId（App 详情页 id）→ 取流服务 /episodes 拿 episode_id 表
  //   B. A 失败 → 按剧名在目录 JSON 接口反查 series_id → 再取分集
  //   C. 仍失败 → 下载 worker 惰性抓镜像站网页源保底（低码率，仅兜底）
  // 旧任务里 _appVids 早就是 true 但没有 episode_id，这里按「是否缺 episode_id」重新解析，
  // 免得用户必须删任务重建。
  const missingEp = task.episodes.some(ep => !ep.episodeId);
  if (task.source === 'hongguo' && (missingEp || !task._appVids)) {
    if (!task._webId) task._webId = task.seriesId; // 保留手机推来的原始 ID（网页源保底用）
    /* 判断够不够用要看「最大集号」而不是集数：选 3/5/7 时 episodes.length=3，
     * 但需要的是第 7 个分集。 */
    const maxIndex = task.episodes.reduce((m, e) => Math.max(m, Number(e.index) || 0), 0);

    let fetcher = null;
    if (task.seriesId) {
      try {
        fetcher = await hgApp.episodeIds(task.seriesId);
      } catch (e) {
        console.log(`[hongguo-app] ${task.title} 取流服务分集失败（series=${task.seriesId}）: ${e.message}`);
      }
    }
    /* 没配 hongguo-signer 时 /episodes 必空，但详情接口用的是内置签名、照样能出分集。
       这条路不需要签名服务，优先用它兜住。 */
    if (!fetcher || !fetcher.length) {
      fetcher = await detailEpisodes(task.seriesId);
    }
    /* seriesId 是手机推来的，可能是网页 id、也可能取不到分集；用目录搜索按标题反查。 */
    if ((!fetcher || !fetcher.length) && seriesResolver) {
      try {
        const sid = await seriesResolver(task.title, maxIndex);
        if (sid) {
          console.log(`[hongguo-app] ${task.title} 标题反查 series_id=${sid}（原 ${task.seriesId || '空'}）`);
          task.seriesId = sid;
          fetcher = await hgApp.episodeIds(sid);
          if (!fetcher || !fetcher.length) fetcher = await detailEpisodes(sid);
        } else {
          console.log(`[hongguo-app] ${task.title} 标题反查没有匹配到 series_id`);
        }
      } catch (e) {
        console.log(`[hongguo-app] ${task.title} 标题反查 series_id 失败: ${e.message}`);
      }
    }
    if (fetcher && fetcher.length > 0) {
      const byIndex = new Map(fetcher.map(item => [Number(item.index), String(item.id)]));
      let mapped = 0;
      task.episodes.forEach(ep => {
        const id = byIndex.get(Number(ep.index));
        if (id) { ep.episodeId = id; mapped++; }
      });
      task._appVids = true;
      console.log(`[hongguo-app] ${task.title} 取流服务注入 ${mapped}/${task.episodes.length} 个 episode_id`);
      /* 新设备先预热一集，拿不到也别急：后面每集还会各自重试。 */
      if (!task._warmed) {
        const first = task.episodes.find(ep => ep.episodeId);
        if (first) {
          const warm = await warmupFetcher(first.episodeId);
          if (warm) {
            task._warmed = true;
            first.url = warm.url;
            first.key = warm.key || '';
            first.altUrls = (warm.altUrls || []).slice(0, 4);
            console.log(`[hongguo-app] ${task.title} 取流预热成功`);
          } else {
            console.log(`[hongguo-app] ${task.title} 取流预热仍空，按集继续尝试`);
          }
        }
      }
      if (mapped < task.episodes.length) {
        const lack = task.episodes.filter(ep => !ep.episodeId).map(ep => ep.index);
        console.log(`[hongguo-app] ${task.title} 第 ${lack.join('/')} 集超出该剧集数（共 ${fetcher.length} 集）`);
      }
    } else {
      task._appVids = false;
      console.log(`[hongguo-app] ${task.title} App 源不可用，将走网页源保底`);
    }
    touch(task);
    flushStore(true);
  }

  // 下载阶段（并发 N 集，多轮自动重试）：
  //  - 每轮只下载未成功的分集；失败集自动进入下一轮，下一轮重新取流换新 URL（解决 403/地址过期）
  //  - 全部成功或达到自动重试轮数后结束；仍失败的集保留在 failedEpisodes，可手动重试失败集
  // 红果 CDN 校验 Referer：带 Referer 反而 403，必须不带（实测 5 种域无 Referer 均 200）
  const headersFor = ep => {
    const h = ep.key
      ? { 'User-Agent': HONGGUO_VIDEO_UA, 'Accept-Encoding': 'identity' }
      : { 'User-Agent': BROWSER_UA, 'Accept-Encoding': 'identity' };
    // 网页源直链（镜像站）防盗链：下载必须带镜像站 Referer，否则源站 403
    if (ep._webReferer) h['Referer'] = ep._webReferer;
    // App 源 CDN 直链：源站要求 Referer 时也带上（取流 URL 同域）
    else if (ep._appReferer) h['Referer'] = ep._appReferer;
    return h;
  };
  const signal = { aborted: false };
  task._signal = signal;   // 外部（重试失败集 / 删除）要能叫停这一轮
  const AUTO_RETRY_ROUNDS = 2; // 初始 1 轮 + 自动补 2 轮（每轮重新取流）
  let stallRounds = 0;         // 连着几轮一集都没补上：说明不是偶发抖动，别再无谓地耗
  let downloaded = 0;
  for (let round = 0; round <= AUTO_RETRY_ROUNDS; round++) {
    const okBefore = task.episodes.filter(ep => ep._ok).length;
    const queue = task.episodes.map((ep, idx) => ({ ep, idx })).filter(item => !item.ep._ok);
    if (queue.length === 0) break;
    // 红果 App 源 CDN 对同 IP 并发极敏感：一上来 8~10 条并发会被整片掐断（用户这批就是 8 条同时 ECONNRESET）。
    // 首轮压到 3 条，重试轮降到 2 条；纯网页源照旧。
    const limit = task._appVids ? Math.max(2, Math.min(CONCURRENCY, round === 0 ? 3 : 2)) : CONCURRENCY;
    task.progress.detail = round === 0
      ? `下载中（并发 ${limit} 集，共 ${queue.length} 集待下）`
      : `自动重试第 ${round} 轮（剩余 ${queue.length} 集，并发 ${limit}）`;
    touch(task);
    const workers = [];
    let next = 0;
    for (let w = 0; w < Math.min(limit, queue.length); w++) {
      workers.push((async () => {
        while (!signal.aborted) {
          const item = queue[next++];
          if (!item) break;
          const { ep, idx } = item;
          /* 文件名用真实集号：第 3 集就存成「第03集.mp4」，跨批次下载才能靠集号凑成完整一季 */
          const plainFile = safeJoin(dir, epName(ep.index)); // 明文分集
          task.progress.episode = ep.index;
          let attempt = 0;
          // 单集最多耗 6 分钟：地址全废时别让一集把整个任务拖成「永远下不完」
          const epDeadline = Date.now() + 6 * 60 * 1000;
          while (attempt <= RETRIES && !signal.aborted && Date.now() < epDeadline) {
            try {
              const started = Date.now();
              // 黄果（私密）源有自己的取流链路（playback → m3u8 → 分片），
              // 不能先走红果的 App/网页取流：那条路对黄果取不到地址，会直接把这一集判失败
              if (task.source !== 'huangguo') {
              // 红果 App 取流：手里没有地址才去取（有地址说明预热/上一轮拿到了，别重复打配额）
              if (ep.episodeId && !ep.url) {
                for (const wait of [0, 6000]) {
                  if (wait) await new Promise(r => setTimeout(r, wait));
                  try {
                    const s = await serialFetch(() => hgApp.videoModelByEpisode(ep.episodeId));
                    if (s && s.url) {
                      ep.url = s.url;
                      ep.key = s.key || '';
                      ep.altUrls = (s.altUrls || []).slice(0, 4);
                      ep._appSource = true;
                      // App 源 CDN 防盗链校验：下载带取流 URL 同域 Referer（源站要求 Referer 时避免 403）
                      try { ep._appReferer = 'https://' + new URL(s.url).host + '/'; } catch { ep._appReferer = ''; }
                      task.progress.detail = `第 ${ep.index} 集取流 ${s.quality || ''}`;
                      break;
                    }
                  } catch (e) {
                    console.log(`[hongguo-app] 第 ${ep.index} 集取流为空，稍后重试: ${e.message}`);
                  }
                }
                if (!ep.url) console.log(`[hongguo-app] 第 ${ep.index} 集取流仍未拿到地址，降级网页源`);
              }
              // 仍无播放地址（取流为空或地址被判过期）：NAS 自抓镜像站网页源保底
              if (!ep.url) {
                try {
                  const web = await hgApp.fetchWebUrl(task._webId || task.seriesId, ep.index);
                  ep.url = web.url;
                  ep.key = '';
                  ep._webReferer = web.referer || ''; // 镜像站直链防盗链：下载时带 Referer，否则 403
                  console.log(`[hongguo-app] 第 ${ep.index} 集网页源保底获取成功`);
                } catch (e) {
                  throw new Error(`第 ${ep.index} 集网页源解析失败: ${e.message}`);
                }
              }
              }
              if (task.source === 'huangguo') {
                // 黄果（私密）源：每集解析 playback(m3u8) → 分片下载 → ffmpeg 封装（一次完成）
                task.progress.detail = `第 ${ep.index} 集处理中`;
                touch(task);
                await huangguoDownloadEpisode(task.seriesId, ep.index, dir, plainFile);
              } else if (ep.key) {
                // 红果 CENC-AES-CTR：完整下载密文后由 ffmpeg -decryption_key 本地解密（与 juku-backend 一致，
                // ffmpeg mov demuxer 原生支持 CENC，产物为标准明文 MP4；避免对不支持 Range 的服务器直连拉流）
                const rawFile = safeJoin(dir, epEncName(ep.index));
                task.progress.detail = `下载第 ${ep.index} 集（${idx + 1}/${queue.length}）`;
                touch(task);
                await downloadWithFallback([ep.url, ...(ep.altUrls || [])], rawFile, headersFor(ep), received => {
                  if (signal.aborted) return;
                  task.progress.percent = Math.min(98, Math.round((downloaded + Math.min(1, received / 1e8)) / task.episodes.length * 100));
                  touch(task);
                }, signal);
                task.progress.detail = `解密第 ${ep.index} 集`;
                touch(task);
                try {
                  await runFFmpeg(['-decryption_key', ep.key, '-i', rawFile, '-c', 'copy', '-f', 'mp4', '-y', plainFile]);
                } finally {
                  fs.rmSync(rawFile, { force: true });
                }
              } else {
                const rawFile = safeJoin(dir, epEncName(ep.index));
                await downloadWithFallback([ep.url, ...(ep.altUrls || [])], rawFile, headersFor(ep), received => {
                  if (signal.aborted) return;
                  task.progress.percent = Math.min(98, Math.round((downloaded + Math.min(1, received / 1e8)) / task.episodes.length * 100));
                  touch(task);
                }, signal);
                fs.renameSync(rawFile, plainFile);
              }
              const downloadCost = Date.now() - started; // 只算下载耗时，转码不算进「播放地址过期」
              // 下载后自动转 H.265：源站已是 HEVC 的会跳过，转码失败保留原文件、不影响任务
              if (TRANSCODE_HEVC) {
                task.progress.detail = `第 ${ep.index} 集转码 H.265…`;
                touch(task);
                try {
                  await queueTranscode(() => transcodeToHevc(plainFile, `第 ${ep.index} 集`));
                } catch (e) {
                  console.log(`[transcode] 第 ${ep.index} 集转码失败，保留原文件: ${e.message}`);
                }
              }
              const size = fs.statSync(plainFile).size;
              ep._ok = true;
              downloaded++;
              task.progress.percent = Math.min(98, Math.round(downloaded / task.episodes.length * 100));
              task.progress.detail = `已下载 ${downloaded}/${task.episodes.length} 集${(task.failedEpisodes || []).length ? `（失败 ${task.failedEpisodes.length} 集，继续补）` : ''}`;
              touch(task);
              if (downloadCost > REDOWNLOAD_TIMEOUT_MS) throw new Error('播放地址超时失效，请重新提交');
              break;
            } catch (err) {
              fs.rmSync(safeJoin(dir, epEncName(ep.index)), { force: true });
              fs.rmSync(plainFile, { force: true });
              // 主动停下（用户点了「重试失败集」/ 取消）：别把地址清掉，重排后直接接着下
              if (signal.aborted) break;
              /* 地址可能被 CDN 判过期（403）或取流本身返回空。清掉它，
                 下一次尝试才会重新取流换新地址，而不是拿着死链重试。 */
              ep.url = '';
              ep.key = '';
              ep.altUrls = [];
              attempt++;
              if (attempt > RETRIES) {
                // 单集失败不中断整剧：标记失败集进入下一轮自动重试，其余分集继续
                ep.failed = true;
                ep.error = err.message;
                console.log(`[download] ${task.title} 第 ${ep.index} 集失败(已重试 ${RETRIES} 次): ${err.message}`);
                if (!task.failedEpisodes) task.failedEpisodes = [];
                if (!task.failedEpisodes.some(f => f.index === ep.index)) task.failedEpisodes.push({ index: ep.index, error: err.message });
                task.progress.detail = `第 ${ep.index} 集失败：${String(err.message || '').split('\n')[0].slice(0, 40)}（稍后自动补下）`;
                touch(task);
                break;
              }
              // 退避 1s / 2s / 4s：连着打会被 CDN 直接掐连接，停一下成功率明显更高
              await new Promise(r => setTimeout(r, Math.min(4000, 1000 * Math.pow(2, attempt - 1))));
            }
          }
        }
      })());
    }
    await Promise.all(workers);
    if (task.status === 'canceled') return;
    const remaining = task.episodes.filter(ep => !ep._ok).length;
    const okNow = task.episodes.filter(ep => ep._ok).length;
    if (okNow === okBefore) {
      stallRounds++;
      if (stallRounds >= 2) {
        console.log(`[download] ${task.title} 连续 ${stallRounds} 轮没有任何进展，停止自动重试（剩余失败集可手动重试）`);
        break;
      }
      // 一点进展都没有：先晾源站几秒，别连着打（CDN 风控会越打越狠）
      await new Promise(r => setTimeout(r, 3000));
    } else {
      stallRounds = 0;
    }
    if (remaining === 0 || round >= AUTO_RETRY_ROUNDS) break;
  }
  signal.aborted = true;
  if (task.status === 'canceled') return;

  // 用户在下载途中点了「重试失败集」：这一轮先停，重新排回队列，只补没下的集
  if (task._retryRequested) {
    task._retryRequested = false;
    task.status = 'queued';
    task.error = '';
    startTask(task);
    return;
  }

  // 以「分集文件到底在不在」重建失败清单：被中止/超时/异常的集都算失败，
  // 不能只信 catch 里那几条记录（并发被打断时它会漏）
  const prevFailed = new Map((task.failedEpisodes || []).map(f => [f.index, f]));
  task.failedEpisodes = [];
  task.episodes.forEach(ep => {
    if (ep._ok) { ep.failed = false; return; }
    ep.failed = true;
    const old = prevFailed.get(ep.index);
    task.failedEpisodes.push({ index: ep.index, error: ep.error || (old && old.error) || '未下载完成' });
  });

  // 下载完成后保留分集待合并；374 勾了「下载完合并」且全集成功才自动合并
  task.status = 'ready';
  const appCount = task.episodes.filter(ep => ep._appSource).length;
  const failedCount = (task.failedEpisodes || []).length;
  const sourceNote = task._appVids ? `（红果 App 源 ${appCount}/${task.episodes.length} 集）` : '（网页源）';
  /* App 源整条没起来 = 分集接口没给我们 episode_id，最可能的原因是后端没配 HG_SIGNER。
     把这句话写进任务详情，用户不用翻容器日志也能知道该改什么。 */
  const signerHint = task._appVids ? '' : '；没有拿到分集列表，请确认 docker-compose.yml 里配了 HG_SIGNER 并启动了 hongguo-signer';
  // 已完成集数以磁盘为准。downloaded 那个计数器只在「本循环真的下完一集」时 +1，
  // 补下 / 断点续传 / 重启恢复的分集不会计入，于是出现 doneCount=222 而这里还是 221 的自相矛盾。
  const okCount = task.episodes.filter(ep => ep._ok).length;
  task.progress.episode = okCount;
  task.progress.total = task.episodes.length;

  if (failedCount > 0) {
    // 失败原因写进 task.error：不写的话界面上只有一句"下载中"，看上去就是卡住了
    const nums = task.failedEpisodes.slice(0, 10).map(f => `第${f.index}集`).join('、');
    const more = failedCount > 10 ? ' 等' : '';
    const why = String(task.failedEpisodes[0].error || '未知原因').split('\n')[0].slice(0, 80);
    task.error = `${failedCount} 集失败：${nums}${more}（${why}）。点「重试失败集」只补这几集，已下好的不动`;
    task.progress = { phase: 'ready', episode: okCount, total: task.episodes.length, percent: 100, detail: `已下载 ${okCount}/${task.episodes.length} 集，失败 ${failedCount} 集${sourceNote}，可重试失败集或先合并成功部分${signerHint}` };
  } else {
    task.error = '';
    task.progress = { phase: 'ready', episode: okCount, total: task.episodes.length, percent: 100, detail: `已下载 ${okCount}/${task.episodes.length} 集${sourceNote}，待合并` };
  }
  // 失败/中断留下的 .enc 中间文件：留在剧集目录里就是一排打不开的文件
  cleanEncFiles(dir);
  delete task._signal;   // 这一轮结束了，别把这个对象写进 downloads.json
  touch(task);
  flushStore(true);
  if (failedCount === 0 && task.mergeAfterDownload) {
    try { mergeTask(task.id, task.owner, true); } catch { /* 合并失败任务里有记录 */ }
  }
}

/** 扫描目录里已下载的全部分集（第NN集.mp4），按真实集号升序返回。
 *  为什么要扫目录而不是用 task.episodes：用户是分批下的（今天 1/3/5/7，明天 2/4/6/8），
 *  第二次点合并时必须把上一次下的集一起合进去，只认本次任务的 episodes 会丢集。 */
function collectEpisodeFiles(dir, parser) {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const name of names) {
    if (!/\.(mp4|m4v|mkv|ts|mov)$/i.test(name)) continue;
    let index = 0;
    if (parser) {
      // 本地导入：按真实文件名解析集号（如「万妖图录传 - S01E01 - 第 1 集.mp4」），
      // 同时跳过合并产物与中间目录，避免把成片当成一集再拼进去。
      const parsed = parser(name);
      if (!parsed) continue;
      index = parsed.index;
    } else {
      const m = /^第(\d+)集\.mp4$/.exec(name);
      if (!m) continue;
      index = Number(m[1]);
    }
    if (!Number.isInteger(index) || index <= 0) continue;
    const file = safeJoin(dir, name);
    let size = 0;
    try { size = fs.statSync(file).size; } catch { continue; }
    if (size <= 0) continue;
    out.push({ index, file, size });
  }
  out.sort((a, b) => a.index - b.index);
  return out;
}

/** 合并阶段（runTask 拆分）：合并分集 -> 单文件，成功后清理中间文件（分集按 KEEP_EPISODES 决定保留） */
async function mergeStage(task, dir, workDir) {
  // 以目录里实际存在的分集为准（含以前批次下载的），缺集不阻断，只提示。
  // 本地导入任务：就地合并，按真实文件名解析集号（目录里没有「第NN集.mp4」这种标准名）。
  const localParser = task.localImport
    ? (name => parseLocalVideoName(name, path.basename(dir)))
    : null;
  const found = localParser ? collectEpisodeFiles(dir, localParser) : collectEpisodeFiles(dir);
  if (found.length === 0) throw new Error('没有可合并的分集');
  const maxIdx = found[found.length - 1].index;
  const haveSet = new Set(found.map(x => x.index));
  const missing = [];
  for (let i = 1; i <= maxIdx; i++) if (!haveSet.has(i)) missing.push(i);
  const missingText = missing.length
    ? `，缺第 ${missing.slice(0, 6).join('、')}${missing.length > 6 ? ` 等 ${missing.length}` : ''} 集`
    : '';
  const outName = mergedName(task);
  const outputPath = safeJoin(dir, outName);
  /* 重新合并同一部剧：先删旧成片，避免 ffmpeg 在已有文件上续写/残留旧 moov */
  try { if (fs.existsSync(outputPath)) fs.rmSync(outputPath, { force: true }); } catch { /* ignore */ }
  task.status = 'merging';
  task.progress.phase = 'merging';
  /* 合并从 0 开始算：以前预置 98，紧接着 mergeEpisodes 又 report(0) 把进度条打回 0，
     前端看起来就是"进度条先满再倒退"。 */
  task.progress.percent = 0;
  task.progress.detail = `开始合并（目录内 ${found.length} 集，第 1~${maxIdx} 集${missingText}）`;
  if (missing.length) console.log(`[merge] ${task.title} 缺集不合并：${missing.join(',')}（共 ${found.length} 集）`);
  touch(task);
  const files = found.map(x => x.file);
  const summary = await mergeEpisodes(files, outputPath, workDir, (percent, detail) => {
    task.progress.percent = percent;
    task.progress.detail = detail;
    touch(task);
  });
  if (task.status === 'canceled') return;

  // 清理分集与中间文件（保留合并产物 outputPath 与同剧目录其它产物）
  // 这一次合并保留还是删除分集，由用户点合并时在对话框里的选择决定
  const keepEpisodes = typeof task._keepEpisodes === 'boolean' ? task._keepEpisodes
    : typeof task.keepEpisodes === 'boolean' ? task.keepEpisodes : KEEP_EPISODES;
  try {
    if (fs.existsSync(dir)) {
      for (const k of fs.readdirSync(dir)) {
        if (k === path.basename(outputPath)) continue;
        const episodeFile = k.endsWith('.mp4') || k.endsWith('.enc');
        // 选择保留分集时只留下每集的 mp4/enc，中间文件照样清掉
        if (episodeFile && keepEpisodes) continue;
        /* 本地导入任务：就地合并，目录里全是用户放进来的原始片源 —— 一个都不能删，
           无论合并对话框选「保留」还是「删除分集」。只清 ffmpeg 中间目录/清单文件。 */
        if (task.localImport) {
          if (k === '.merge-work' || k.endsWith('.ffconcat')) {
            fs.rmSync(safeJoin(dir, k), { recursive: true, force: true });
          }
          continue;
        }
        if (episodeFile || k === '.merge-work' || k.endsWith('.ffconcat')) {
          fs.rmSync(safeJoin(dir, k), { recursive: true, force: true });
        }
      }
    }
  } catch { /* ignore */ }

  // 合并产物统一转 H.265/HEVC 省空间：复用现成的编码器探测（libx265/核显/NVENC），
  // 已是 HEVC 或转完没变小就自动保留原文件，转码失败也不影响已合并的成片。
  let h265Note = '';
  if (MERGE_H265) {
    try {
      task.progress.percent = 98;
      task.progress.detail = '合并产物转 H.265（省空间，可能几分钟）';
      touch(task);
      const changed = await transcodeToHevc(outputPath, '合并成片');
      h265Note = changed ? '成片已转 H.265' : '成片保持原编码';
    } catch (e) {
      h265Note = 'H.265 转码跳过';
      console.warn(`[merge] 成片 H.265 转码跳过:`, e && e.message ? e.message : e);
    }
  }

  delete task._keepEpisodes;
  task.status = 'done';
  task.output = outputPath;
  task.progress = {
    phase: 'done',
    episode: found.length,
    total: Math.max(task.episodes.length, found.length),
    percent: 100,
    detail: (summary && summary.text
      ? `完成（${found.length} 集${missingText}；${summary.text}；${summary.aligned
        ? `${summary.aligned}/${summary.total} 集已按目标参数统一后合并`
        : '全部剧集参数一致，无损合并'}）`
      : '完成') + (h265Note ? `；${h265Note}` : ''),
  };
  touch(task);
  flushStore(true);
}

/** 手动合并：等待合并信号后执行（任务须处于 ready/failed 状态，合并失败保留分集可重试）
 *  opts.keepEpisodes：这一次合并是否保留分集（前端弹窗里选的），不传就用全局默认 */
function mergeTask(id, owner, isAdmin, opts) {
  const t = tasks[id];
  if (!t) return null;
  if (!isAdmin && t.owner && t.owner !== owner) return null;
  if (t.status !== 'ready' && t.status !== 'failed') throw new Error('当前状态不可合并（需先完成下载）');
  /* 374 keepEpisodes 选择落任务持久化：对话框传了就存任务，
     重触发/重试没再传沿用任务选择，不回落全局默认 */
  if (opts && typeof opts.keepEpisodes === 'boolean') {
    t.keepEpisodes = opts.keepEpisodes;
    t.deleteEpisodesAfterMerge = !opts.keepEpisodes;
  }
  t._keepEpisodes = typeof t.keepEpisodes === 'boolean' ? t.keepEpisodes : KEEP_EPISODES;
  const dir = taskDir(t);
  const workDir = safeJoin(dir, '.merge-work');
  fs.mkdirSync(workDir, { recursive: true });
  t.error = '';
  t.status = 'merging';
  t.progress.phase = 'merging';
  t.progress.percent = 0;
  t.progress.detail = '开始合并';
  touch(t);
  mergeStage(t, dir, workDir).catch(err => {
    delete t._keepEpisodes;
    if (t.status === 'canceled') return;
    t.status = 'failed';
    t.error = err && err.message ? err.message : String(err);
    t.progress.percent = 0;
    t.progress.detail = '合并失败，可重试';
    touch(t);
    flushStore(true);
  });
  return publicTask(t);
}

/** 重试失败分集：只重下 failedEpisodes 标记的集（已下载的成功分集保留不动），重新取流换新 URL。 */
function retryFailedEpisodes(id, owner, isAdmin) {
  const t = tasks[id];
  if (!t) return null;
  if (!isAdmin && t.owner && t.owner !== owner) return null;
  // 正在下载时也能点：先把这一轮停下来，等它退出后自动重排（只补失败集）
  if (t.status === 'downloading') {
    t._retryRequested = true;
    if (t._signal) t._signal.aborted = true;
    t.progress = { ...(t.progress || {}), detail: '正在停止当前下载，随后只重试失败集…' };
    touch(t);
    return publicTask(t);
  }
  if (t.status !== 'ready' && t.status !== 'failed') throw new Error('当前状态不可重试失败集');
  const failed = (t.failedEpisodes || []).filter(f => f && f.index);
  if (failed.length === 0) throw new Error('没有失败分集');
  t.failedEpisodes = [];
  t.error = '';
  for (const f of failed) {
    /* f.index 是真实集号（可能是 16），不是数组下标 —— 以前写 index-1，
     * 只下 16/19/21 那种任务会取到 undefined，点「重试失败集」等于什么都没做。 */
    const ep = t.episodes.find(e => Number(e && e.index) === Number(f.index));
    if (ep) { ep._ok = false; ep.failed = false; ep.error = ''; }
  }
  t.status = 'queued';
  startTask(t);
  return publicTask(t);
}

// ---- 对外 API ----
function createTask({ source, title, seriesId, episodes, owner, cover, upload,
  mergeAfterDownload, deleteEpisodesAfterMerge, keepEpisodes }) {
  if (!Array.isArray(episodes) || episodes.length === 0) throw new Error('没有可下载的分集');
  const norm = [];
  for (let i = 0; i < episodes.length; i++) {
    const raw = episodes[i];
    /* 数字 = 真实集号（前端传的是用户勾选的集号：[3,5,7]），不是数组下标。
     * 老代码写 i + 1，于是选 3/5/7 实际下成了 1/2/3 —— 就是「选哪集却下了前几集」的根因。 */
    if (typeof raw === 'number') { norm.push({ index: Number(raw), url: '', key: '' }); continue; }
    if (typeof raw === 'object' && raw !== null && raw.index != null) { norm.push({ index: Number(raw.index), url: String(raw.url || ''), key: raw.key ? String(raw.key) : '' }); continue; }
    throw new Error('分集参数无效');
  }
  for (const ep of norm) {
    if (!Number.isInteger(ep.index) || ep.index <= 0) throw new Error(`分集集号无效: ${ep.index}`);
    if (ep.url && !/^https?:\/\//.test(ep.url)) throw new Error('分集播放地址无效');
    if (ep.key && !/^[0-9a-f]{32}$/i.test(ep.key)) throw new Error('分集内容密钥无效');
  }
  /* 按真实集号去重排序：合并顺序必须跟集号一致，且同一集重复提交只下一次 */
  const dedup = new Map();
  for (const ep of norm) if (!dedup.has(ep.index)) dedup.set(ep.index, ep);
  const sorted = [...dedup.values()].sort((a, b) => a.index - b.index);
  norm.length = 0;
  norm.push(...sorted);
  const id = crypto.randomBytes(8).toString('hex');
  const task = {
    id, source: source === 'huangguo' ? 'huangguo' : 'hongguo',
    title: sanitizeName(title), seriesId: String(seriesId || ''),
    cover: String(cover || ''),   // 详情页封面：手机下载列表 NAS 行直接显示，不用再灰块
    episodes: norm,
    status: 'queued', owner: String(owner || ''), output: '', failedEpisodes: [],
    progress: { phase: 'queued', episode: 0, total: norm.length, percent: 0, detail: '排队中' },
    createdAt: Date.now(), updatedAt: Date.now(), error: '',
    // 下载完成后要传到哪个远程存储（由服务端上传监视器消费）
    upload: upload || null,
    /* 374 两勾选落任务持久化：下载完合并 / 合并完删除分集（后者依赖前者）；
       远程上传内部强制合并，不带用户选择 */
    mergeAfterDownload: upload ? true : !!mergeAfterDownload,
    deleteEpisodesAfterMerge: upload ? false
      : !!(mergeAfterDownload && deleteEpisodesAfterMerge),
    keepEpisodes: typeof keepEpisodes === 'boolean' ? keepEpisodes
      : mergeAfterDownload ? !deleteEpisodesAfterMerge : undefined,
  };
  tasks[id] = task;
  touch(task);
  flushStore(true);
  startTask(task);
  return publicTask(task);
}

function publicTask(t) {
  const p = t.progress || {};
  const total = p.total || t.episodes.length || 0;
  const done = p.episode || 0;
  const failedEpisodes = (t.failedEpisodes || []).filter(f => f && f.index);
  return {
    id: t.id, source: t.source, title: t.title, seriesId: t.seriesId, status: t.status,
    cover: t.cover || '',   // 详情页封面（手机端下载列表 NAS 行显示）
    output: t.output, progress: t.progress, error: t.error,
    failedEpisodes: failedEpisodes.map(f => ({ index: f.index, error: f.error || '' })),
    createdAt: t.createdAt, updatedAt: t.updatedAt,
    episodeCount: t.episodes.length, owner: t.owner,
    /* 真实集号列表（只下 16/19/21 时就是 16,19,21）。
     * 客户端拼 NAS 文件地址必须用它，别拿 episodeCount 从 1 数到 N。 */
    episodes: t.episodes.map(e => Number(e && e.index) || 0).filter(n => n > 0),
    upload: t.upload || null,
    mergeAfterDownload: !!t.mergeAfterDownload,
    deleteEpisodesAfterMerge: !!t.deleteEpisodesAfterMerge,
    keepEpisodes: typeof t.keepEpisodes === 'boolean' ? t.keepEpisodes : undefined,
    percent: p.percent || (t.status === 'done' ? 100 : 0),
    detail: p.detail || (t.status === 'done' ? '完成' : ''),
    // 已完成集数只认真正落盘的分集：以前用「总集数 - 失败集数」，
    // 会把还没轮到的集也算成已完成（显示 214/222 却只下了一集）
    doneCount: t.status === 'done' ? t.episodes.length : t.episodes.filter(ep => ep._ok).length,
    totalCount: total,
  };
}
function listTasks(owner, isAdmin) {
  const all = Object.values(tasks).sort((a, b) => b.createdAt - a.createdAt);
  return (isAdmin ? all : all.filter(t => !t.owner || t.owner === owner)).map(publicTask);
}
function getTask(id, owner, isAdmin) {
  const t = tasks[id];
  if (!t) return null;
  if (!isAdmin && t.owner && t.owner !== owner) return null;
  return publicTask(t);
}
/** 原始任务（含 episodes 明细/文件路径信息），供手机拉取分集文件使用 */
function getRawTask(id, owner, isAdmin) {
  const t = tasks[id];
  if (!t) return null;
  if (!isAdmin && t.owner && t.owner !== owner) return null;
  return t;
}
/** 任务工作目录（DOWNLOAD_DIR/<sanitize title>） */
function taskDirOf(t) { return taskDir(t); }

/** 局部更新任务字段（上传状态、清理标记等），只改传进来的键。 */
function patchTask(id, patch) {
  const t = tasks[id];
  if (!t) return null;
  Object.assign(t, patch || {});
  touch(t);
  flushStore(true);
  return publicTask(t);
}
function deleteTask(id, owner, isAdmin) {
  const t = tasks[id];
  if (!t) return false;
  if (!isAdmin && t.owner && t.owner !== owner) return false;
  t.status = 'canceled';
  t.error = '已取消';
  touch(t);
  const dir = taskDir(t);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  try {
    if (t.output && fs.existsSync(t.output)) fs.rmSync(t.output, { force: true });
  } catch { /* ignore */ }
  delete tasks[id];
  flushStore(true);
  return true;
}
/**
 * 桌面端可以改下载目录与并发数（后端不调用这两个函数，行为不变）。
 * 改目录后立刻校验可写，返回真正生效的目录。
 */
function setDownloadDir(dir) {
  if (!dir) return DOWNLOAD_DIR;
  DOWNLOAD_DIR = String(dir);
  ensureDirs();
  flushStore(true);
  return DOWNLOAD_DIR;
}
function setMergeOptions(options) {
  if (options && typeof options.keepEpisodes === 'boolean') KEEP_EPISODES = options.keepEpisodes;
  return { keepEpisodes: KEEP_EPISODES };
}
function setConcurrency(value) {
  const n = parseInt(value, 10);
  if (Number.isFinite(n) && n >= 1) CONCURRENCY = Math.min(16, n);
  return CONCURRENCY;
}
function ensureDirs() {
  // /video 不可写时回退：DATA_DIR/video → 当前目录/video → 系统临时目录
  const resolved = resolveWritableDir(DOWNLOAD_DIR, [
    path.join(DATA_DIR, 'video'),
    path.join(process.cwd(), 'video'),
    path.join(os.tmpdir(), 'veyra-video'),
  ]);
  if (!resolved) throw new Error('没有可用的下载目录（请设置 DOWNLOAD_DIR）');
  if (resolved !== DOWNLOAD_DIR) {
    console.warn(`[downloader] 默认下载目录 ${DOWNLOAD_DIR} 不可写，回退为 ${resolved}`);
    DOWNLOAD_DIR = resolved;
  }
}
/* ffmpeg/ffprobe 版本探测结果缓存：/api/health 会被高频轮询，
 * 之前每次都 spawnSync('ffmpeg -version') 同步阻塞事件循环。改成启动后探测一次，
 * 之后只读缓存；探测本身放到后台异步，不占启动/请求路径。 */
let toolStatus = { ffmpeg: false, ffprobe: false };
function _probeToolStatus() {
  Promise.all([
    runCapture('ffmpeg', ['-version'], { timeoutMs: 10_000 }),
    runCapture('ffprobe', ['-version'], { timeoutMs: 10_000 }),
  ]).then(([ffmpeg, ffprobe]) => {
    toolStatus = { ffmpeg: !ffmpeg.error && ffmpeg.status === 0, ffprobe: !ffprobe.error && ffprobe.status === 0 };
  }).catch(() => { /* 探测失败保持 false，不影响主流程 */ });
}
_probeToolStatus();

function status() {
  ensureDirs();
  return {
    downloadDir: DOWNLOAD_DIR,
    writable: (() => { try { fs.accessSync(DOWNLOAD_DIR, fs.constants.W_OK); return true; } catch { return false; } })(),
    ffmpeg: toolStatus.ffmpeg, ffprobe: toolStatus.ffprobe,
    tasks: Object.keys(tasks).length,
  };
}

/* ============================================================================
 * 本地视频导入（扫描 <下载目录>/本地合并，就地合并）
 *
 * 用户把已有的短剧文件夹直接放进 <下载目录>/本地合并（如 /video/本地合并/第一季/第1集.mp4...），
 * 每个「直接子文件夹」就是一个任务单元（一季/一部剧）。下载列表里显示这个文件夹名，
 * 点合并时直接在【原文件夹里】把里面的视频拼成 <文件夹名>.mp4 —— 不另建目录、不建硬链接、
 * 不复制、不删除用户原文件。产物生成在原文件夹里，就地可取。
 * 稳定 id = localdir_<sha256(文件夹绝对路径)>，重复扫描幂等，不会刷重复任务。
 * ==========================================================================*/
const LOCAL_RE = [
  // 万妖图录传 - S01E01 - 第 1 集.mp4  /  万妖图录传 - 第 1 集.mp4
  /^(.+?)\s*-\s*(?:S\d+E\d+\s*-\s*)?第\s*(\d+)\s*集/i,
  // 万妖图录传 S01E01.mp4（从 E 取集号）
  /^(.+?)\s*S\d+E(\d+)/i,
  // 万妖图录传 第01集.mp4（无连字符）
  /^(.+?)\s+第\s*(\d+)\s*集/i,
  // 第01集.mp4 / 01.mp4 / E01.mp4（纯集号）—— 文件夹名当剧名
  /^(?:第\s*)?(\d{1,4})(?:\s*集)?$/i,
  /^E(\d{1,4})$/i,
];
/** 从文件名解析集号（就地合并用）：优先各种「第N集/Eyy」，最后兜底文件名里的数字。 */
function parseLocalEpisodeIndex(name) {
  const base = String(name || '').replace(/\.(mp4|m4v|mkv|ts|mov)$/i, '').trim();
  for (const re of LOCAL_RE) {
    const m = re.exec(base);
    if (!m) continue;
    // 带剧名的正则集号在 m[2]；纯集号正则在 m[1]
    const raw = m[2] != null ? m[2] : m[1];
    const index = Number(raw);
    if (Number.isInteger(index) && index > 0) return index;
  }
  return 0;
}
/** 解析单个文件名 → { title, season, index }（保留兼容，供 collect/外部调用）。 */
function parseLocalVideoName(name, folderName) {
  const index = parseLocalEpisodeIndex(name);
  if (!index) return null;
  return { title: sanitizeName(folderName || '本地剧集'), season: 0, index };
}

/** 扫描 <下载目录>/本地合并 的每个直接子文件夹，就地注册成可合并任务。 */
function importLocalVideos() {
  ensureDirs();
  // 扫描根固定为「本地合并」子目录，可用 VEYRA_LOCAL_MERGE_DIR 覆盖（相对下载目录或绝对路径）
  const configured = process.env.VEYRA_LOCAL_MERGE_DIR || '本地合并';
  const root = path.isAbsolute(configured) ? path.resolve(configured) : path.resolve(DOWNLOAD_DIR, configured);
  let scanned = 0;
  const imported = [];
  const titles = [];

  let subdirs = [];
  try { subdirs = fs.readdirSync(root, { withFileTypes: true }); } catch { return { scanned, imported: 0, titles }; }

  for (const ent of subdirs) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
    const dir = path.join(root, ent.name);
    const title = sanitizeName(ent.name);
    const files = [];
    for (const f of fs.readdirSync(dir)) {
      if (f.startsWith('.')) continue;
      if (!/\.(mp4|m4v|mkv|ts|mov)$/i.test(f)) continue;
      if (f.replace(/\.(mp4|m4v|mkv|ts|mov)$/i, '').trim() === title) continue; // 跳过合并产物
      const idx = parseLocalEpisodeIndex(f);
      if (!idx) continue;
      const full = path.join(dir, f);
      let size = 0;
      try { size = fs.statSync(full).size; } catch { continue; }
      if (size <= 0) continue;
      scanned++;
      const prev = files.find(x => x.index === idx);
      if (!prev || size > prev.size) {
        if (prev) { files.splice(files.indexOf(prev), 1); }
        files.push({ index: idx, file: full, size });
      }
    }
    if (!files.length) continue;
    files.sort((a, b) => a.index - b.index);

    // 幂等 id：子文件夹绝对路径的哈希
    const id = 'localdir_' + crypto.createHash('sha256').update(dir).digest('hex').slice(0, 16);
    const now = Date.now();
    const old = tasks[id];
    const episodes = files.map(x => ({ index: x.index, url: '', key: '', _ok: true }));

    // 重扫绝不能覆盖已有任务的运行时状态（status/progress/output/error）。
    // 原因：mergeStage 持有 tasks[id] 这个对象引用在逐阶段写进度；以前这里每次扫描都
    // new 一个新对象整个替换 tasks[id] 并写死 status='ready'，于是：
    //   ① 合并中途被扫到 → status 被打回 ready，前端进度消失、又显示「合并」按钮，
    //      但旧对象仍在后台跑转码（用户看到的现象）；
    //   ② 已 done 的成片被扫到 → 状态被刷回「待合并」，已合并成果在 UI 上丢失。
    // 正确做法：已有任务只原地刷新文件清单/标题/时间，保留其它一切状态，且不替换对象引用。
    if (old) {
      old.episodes = episodes;
      old.title = title;
      old.updatedAt = now;
      // 成片被用户删掉（例如这轮转坏了想重做）→ 状态回退到 ready，允许重新点合并。
      // 否则任务永远停在 done、前端没有「重新合并」入口，用户无法用修复后的逻辑重做。
      if (old.status === 'done' && old.output && !fs.existsSync(old.output)) {
        old.status = 'ready';
        old.output = '';
        old.progress = { phase: 'ready', episode: files.length, total: files.length,
          percent: 100, detail: `本地 ${files.length} 集，可就地合并` };
      }
      continue;
    }

    const task = {
      id, source: '', title, seriesId: '',
      cover: '',
      episodes, status: 'ready', owner: '',
      output: (fs.existsSync(path.join(dir, title + '.mp4')) ? path.join(dir, title + '.mp4') : ''),
      failedEpisodes: [], localImport: true, localSeason: 0, localDir: dir,
      progress: { phase: 'ready', episode: files.length, total: files.length, percent: 100,
        detail: `本地 ${files.length} 集，可就地合并` },
      createdAt: now, updatedAt: now, error: '',
    };
    tasks[id] = task;
    imported.push(task);
    titles.push(title);
  }

  // 清理旧版本地导入任务（localdir_ 之外、或已不存在的旧目录）：只删任务记录，
  // 绝不删用户放进来的原文件；旧版我生成的硬链接（nlink>1）顺手清掉。
  let purged = 0;
  for (const [id, t] of Object.entries(tasks)) {
    if (!t || !t.localImport) continue;
    if (id.startsWith('localdir_') && t.localDir && fs.existsSync(t.localDir)) continue; // 仍有效
    const oldDir = t.localDir || taskDir(t);
    try {
      if (fs.existsSync(oldDir)) {
        for (const k of fs.readdirSync(oldDir)) {
          const fp = path.join(oldDir, k);
          const isStd = /^第\s*\d+\s*集(?:_\d+)?\.(mp4|enc)$/i.test(k);
          try { if (isStd && fs.statSync(fp).nlink > 1) fs.rmSync(fp, { force: true }); } catch { /* 跳过 */ }
        }
      }
    } catch { /* 清理失败不影响主流程 */ }
    delete tasks[id];
    purged++;
  }
  if (purged) console.log(`[downloader] 已清理 ${purged} 个失效的旧本地任务`);
  if (imported.length || purged) flushStore(true);
  return { scanned, imported: imported.length, titles };
}

loadTasks();
ensureDirs();
/* 启动时自动扫一次本地视频（幂等；无符合条件的文件时零开销）。失败不影响后端启动。 */
try {
  const r = importLocalVideos();
  if (r.imported) console.log(`[downloader] 本地视频导入 ${r.imported} 部：${r.titles.join('、')}`);
} catch (e) {
  console.warn('[downloader] 本地视频扫描失败（不影响启动）:', e && e.message ? e.message : e);
}
/* 定时重扫（默认 60 秒）：用户往挂载目录放新剧集后，无需重启后端、无需改前端，
   等一个周期刷新「我的下载」即可看到。无新文件时仅遍历目录，开销极小；单文件扫描按秒计。
   设 VEYRA_LOCAL_SCAN_MS=0 可关闭。 */
const LOCAL_SCAN_MS = Math.max(0, parseInt(process.env.VEYRA_LOCAL_SCAN_MS || '60000', 10) || 0);
if (LOCAL_SCAN_MS > 0) {
  const scanTimer = setInterval(() => {
    try { importLocalVideos(); } catch { /* 定时扫描失败静默，不影响服务 */ }
  }, LOCAL_SCAN_MS);
  if (scanTimer.unref) scanTimer.unref();   // 不阻止进程退出（测试/关闭时干净退出）
}

module.exports = { createTask, listTasks, getTask, getRawTask, taskDirOf, patchTask, deleteTask, mergeTask, retryFailedEpisodes, status, setDownloadDir, setConcurrency, setMergeOptions, mergeEpisodes, epName, safeJoin, collectEpisodeFiles, setSeriesResolver, importLocalVideos, parseLocalEpisodeIndex };
