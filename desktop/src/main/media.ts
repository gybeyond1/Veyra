import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import type { DownloadTask } from '../shared/types';
import { ffmpegAvailable, ffmpegNetworkBroken, lanAddress, userDataDir } from './paths';
import { fetchBinary, fetchMediaFast, isProxyMode, requestJson } from './http';
import { serverModules } from './server-modules';
import * as remoteSite from './remote-site';
import { providerOf } from './private/registry';
import { coverHandsOver, coverHostBroken, loadCover, peekCover } from './private/cover';
import { filePath as wallpaperFile } from './wallpaper';
import { session } from './session';
import { readSettings } from './store';
import { list as listTasks } from './downloads';

/**
 * 本机媒体服务。
 *
 * 解决三件事：
 *  1. 播放：把私密源的 m3u8 / 红果的加密流代理成本地 HTTP，绕开浏览器拿不到
 *     Referer、也解不了 CENC 的限制；本地已下载的 mp4 也在这里发（支持 Range 拖动）。
 *  2. 共享：手机/TV 在同一局域网时直连这台电脑播放，不用上传到服务器。
 *  3. 发现：把任务摘要挂在 /api/tasks，供其它端读取。
 *
 * 只监听 0.0.0.0 的随机端口，所有请求都要带 token（token 随设备上报给后端）。
 */

let server: http.Server | null = null;
let port = 0;
const token = crypto.randomBytes(16).toString('hex');

const streamJobs = new Map<string, Promise<PlayTarget>>();
const HLSTIMEOUT = 15000;

/**
 * 红果封面转换缓存：图床签名 URL 返回的是 HEIC（image/heic），Electron 的 Chromium
 * 解不了 HEIC，<img> 会直接显示不出来。这里本机取回原图后用 ffmpeg 转成 JPEG 再
 * 交给浏览器。全程本机，不经过后端 —— 关掉后端也能显示封面。
 */
const coverConvCache = new Map<string, { body: Buffer; at: number }>();
const coverConvJobs = new Map<string, Promise<Buffer | null>>();
const COVER_CONV_TTL = 24 * 60 * 60 * 1000;
/** 封面缓存上限：以前无上限只进不出（TTL 只在命中时判，过期条目永不删），
 *  逛几百部剧主进程就攥着几十 MB 封面字节。封 24MB / 160 张，超了按最久未用淘汰。 */
const COVER_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const COVER_CACHE_MAX_ITEMS = 160;
let coverCacheBytes = 0;
function coverCacheSet(key: string, body: Buffer): void {
  const old = coverConvCache.get(key);
  if (old) coverCacheBytes -= old.body.length;
  coverConvCache.delete(key);
  coverConvCache.set(key, { body, at: Date.now() });
  coverCacheBytes += body.length;
  while (coverConvCache.size > COVER_CACHE_MAX_ITEMS || coverCacheBytes > COVER_CACHE_MAX_BYTES) {
    const oldest = coverConvCache.keys().next().value as string | undefined;
    if (!oldest) break;
    coverCacheBytes -= coverConvCache.get(oldest)?.body.length || 0;
    coverConvCache.delete(oldest);
  }
}

function isHeic(buf: Buffer): boolean {
  // HEIF/HEIC 的 ftyp box：字节 4-7 是 'ftyp'，8-11 是 major brand（heic/heix/mif1/msf1...）
  if (buf.length < 16 || buf.toString('latin1', 4, 8) !== 'ftyp') return false;
  const brand = buf.toString('latin1', 8, 12);
  return /^(heic|heix|hevc|mif1|msf1|heim|heis|avif)$/i.test(brand);
}

/** ffmpeg 把 HEIC 字节转成 JPEG 字节（走 stdin/stdout，不落临时文件）。
 *  顺手缩到 360 宽：卡片显示约 180px、详情封面约 300px，原图 640 宽解码位图一张 2MB+，
 *  首页一墙几十张就是几十 MB 渲染内存，缩一半解码量降到四分之一，肉眼无差。 */
function heicToJpeg(input: Buffer, timeoutMs = 12000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      ffmpegAvailable(),
      ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-frames:v', '1', '-vf', "scale='min(360,iw)':-2", '-f', 'image2', '-vcodec', 'mjpeg', '-q:v', '3', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs, windowsHide: true },
      (error, stdout) => {
        if (error) return reject(error);
        resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || ''));
      },
    );
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });
}

/** 取红果封面并按需转 JPEG：带 Referer 本机直连 → HEIC 转码 → 内存缓存 + 单飞。 */
async function hongguoCoverBytes(target: string): Promise<Buffer | null> {
  const hit = coverConvCache.get(target);
  if (hit && Date.now() - hit.at < COVER_CONV_TTL) {
    coverConvCache.delete(target);
    coverConvCache.set(target, hit);
    return hit.body;
  }
  if (hit) { coverCacheBytes -= hit.body.length; coverConvCache.delete(target); }
  const running = coverConvJobs.get(target);
  if (running) return running;
  const job = (async () => {
    // 图床是公开签名 URL，带个 Referer 更像浏览器；curl 本机直连，秒回
    const raw = await fetchBinary(target, 12000, {
      Referer: 'https://hongguoduanju.com/',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
      Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    });
    if (!raw || raw.length < 16) return null;
    // 魔数校验：别把 403 HTML 当图片发
    const jpeg = raw[0] === 0xff && raw[1] === 0xd8;
    const png = raw[0] === 0x89 && raw[1] === 0x50;
    const webp = raw[0] === 0x52 && raw[1] === 0x49 && raw[8] === 0x57 && raw[9] === 0x45;
    let out = raw;
    if (isHeic(raw)) {
      try { out = await heicToJpeg(raw); } catch { return null; }
    } else if (!jpeg && !png && !webp) {
      return null;
    }
    if (out.length > 16) coverCacheSet(target, out);
    return out;
  })().finally(() => coverConvJobs.delete(target));
  coverConvJobs.set(target, job);
  return job;
}

/**
 * 解析结果缓存（10 分钟）。一集播放期间播放器会发好几次请求（探测 + Range），
 * 每次都重新拉 videoDetail + videoModel 不但慢，还容易被源站风控。
 */
const resolvedCache = new Map<string, { value: PlayTarget; at: number }>();
const RESOLVE_TTL = 10 * 60 * 1000;

function cachedResolve(key: string): PlayTarget | null {
  const hit = resolvedCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > RESOLVE_TTL) {
    resolvedCache.delete(key);
    return null;
  }
  return hit.value;
}

function cacheDir(): string {
  const dir = path.join(userDataDir, 'media-cache');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * 播放缓存：边看边把整集解密落成一个完整的 mp4，落盘后播放器就能随意拖进度条。
 *
 * 只写在 userData/media-cache/play 里，和「下载」目录（settings.downloadDir）完全隔离：
 * 这边超限只淘汰这边的文件，用户下载的成品一个字节都不会动。
 */
const PLAY_CACHE_LIMIT = 1024 * 1024 * 1024;
const playCacheJobs = new Map<string, Promise<string>>();
/** 正在写 / 正在发的文件：淘汰时必须跳过，删了播放器当场断流 */
const playCacheActive = new Set<string>();

function playCacheDir(): string {
  const dir = path.join(cacheDir(), 'play');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function playCacheFile(source: string, seriesId: string, episode: number, h264: boolean): string {
  const safe = String(seriesId).replace(/[^0-9a-zA-Z_-]/g, '').slice(0, 24) || 'x';
  // 红果落盘文件按画质分开：切档后切回已播集不能命中旧档位文件；私密源不受画质限制
  const quality = source === 'hongguo' ? `-q${readSettings().playbackQuality || 'auto'}` : '';
  return path.join(playCacheDir(), `${source}-${safe}-${episode}${quality}${h264 ? '-h264' : ''}.mp4`);
}

/** 命中就把访问时间刷新一下：淘汰按「最久没用」先删 */
function playCacheHit(source: string, seriesId: string, episode: number, h264: boolean): string | null {
  const file = playCacheFile(source, seriesId, episode, h264);
  try {
    const stat = fs.statSync(file);
    // 半截文件（上次进程被杀）当没命中，重下一遍
    if (stat.size < 64 * 1024) {
      fs.rmSync(file, { force: true });
      return null;
    }
    const now = new Date();
    fs.utimesSync(file, now, now);
    return file;
  } catch {
    return null;
  }
}

function playCacheBytes(): number {
  const dir = playCacheDir();
  let total = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      try {
        total += fs.statSync(path.join(dir, name)).size;
      } catch {
        /* 刚好被删掉 */
      }
    }
  } catch {
    /* 目录还没建起来 */
  }
  return total;
}

/**
 * 超上限就淘汰：只动 play 目录里的 .mp4，按最后访问时间从旧到新删，
 * 删到 200MB 以下为止。keep（刚写好、马上要播的那一集）和正在写的 .part 永远跳过。
 */
function enforcePlayCache(keep?: string): void {
  const dir = playCacheDir();
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }

  const rows: { file: string; size: number; at: number }[] = [];
  let total = 0;
  for (const name of names) {
    const file = path.join(dir, name);
    // 正在写的那一份也要算进占用（不然 200MB 上限会被一个半截文件顶穿），只是不删
    const writing = playCacheActive.has(file);
    if (!name.endsWith('.mp4')) {
      if (name.endsWith('.part')) {
        if (writing) {
          try {
            total += fs.statSync(file).size;
          } catch {
            /* 刚 rename 掉 */
          }
        } else {
          // 上次写到一半就被杀掉的残留，顺手清掉
          fs.rmSync(file, { force: true });
        }
      }
      continue;
    }
    try {
      const stat = fs.statSync(file);
      total += stat.size;
      if (writing || file === keep) continue;
      rows.push({ file, size: stat.size, at: stat.mtimeMs });
    } catch {
      /* 已经不在 */
    }
  }
  if (total <= PLAY_CACHE_LIMIT) return;

  rows.sort((a, b) => a.at - b.at);
  for (const row of rows) {
    if (total <= PLAY_CACHE_LIMIT) break;
    try {
      fs.rmSync(row.file, { force: true });
      total -= row.size;
    } catch {
      /* 被播放器占着，下次再说 */
    }
  }
}

/**
 * 后台把一整集解密（必要时转码）写成可 seek 的完整 mp4。
 * 先写 .part，ffmpeg 正常退出才 rename —— 半截文件不能冒充成品，
 * 否则播放器会拿到一个坏文件、拖一下就报错。
 */
/**
 * 自带静态 ffmpeg 在 Linux 上一拉网络就段错误（见 paths.ffmpegAvailable）：
 * 这种情况下输入改成 pipe:0，由本进程用 http/https 拉流喂给它。
 * 返回 true 表示调用方应把 -i 的地址换成 pipe:0 并在 spawn 后调 feed。
 */
function ffmpegPipeInput(url: string): boolean {
  return ffmpegNetworkBroken() && /^https?:\/\//i.test(url);
}

function feedFfmpegStdin(proc: ChildProcess, url: string, headers: Record<string, string> = {}): void {
  const fail = (error: Error) => {
    console.warn('[media] 喂流给 ffmpeg 失败：', error.message);
    try {
      proc.kill();
    } catch {
      /* 已经退出 */
    }
  };
  const get = (target: string, redirects: number): void => {
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      fail(new Error(`地址不合法：${target}`));
      return;
    }
    const lib = parsed.protocol === 'https:' ? https : http;
    const req = lib.get(parsed, { headers }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location && redirects < 5) {
        res.resume();
        get(new URL(res.headers.location, parsed).toString(), redirects + 1);
        return;
      }
      if (status !== 200) {
        res.resume();
        fail(new Error(`拉流 HTTP ${status}`));
        return;
      }
      res.on('error', fail);
      if (proc.stdin) {
        proc.stdin.on('error', () => {
          /* ffmpeg 先退了（EPIPE），exit 处理里会报真实原因 */
          res.destroy();
        });
        res.pipe(proc.stdin);
      }
    });
    req.on('error', fail);
    proc.on('exit', () => req.destroy());
  };
  get(url, 0);
}

/** 本进程把远端文件下到本地（静态 ffmpeg 联网段错误的兜底，后台任务用）。 */
function downloadRemoteToFile(url: string, file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const get = (target: string, redirects: number): void => {
      let parsed: URL;
      try {
        parsed = new URL(target);
      } catch {
        reject(new Error(`地址不合法：${target}`));
        return;
      }
      const lib = parsed.protocol === 'https:' ? https : http;
      const req = lib.get(parsed, (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location && redirects < 5) {
          res.resume();
          get(new URL(res.headers.location, parsed).toString(), redirects + 1);
          return;
        }
        if (status !== 200) {
          res.resume();
          reject(new Error(`下载密文 HTTP ${status}`));
          return;
        }
        const out = fs.createWriteStream(file);
        res.on('error', reject);
        out.on('error', reject);
        out.on('finish', () => resolve());
        res.pipe(out);
      });
      req.on('error', reject);
    };
    get(url, 0);
  });
}

/** ffmpeg 失败原因：带信号和 stderr 尾巴，别只报「退出 null」让人猜。 */
function ffmpegExitError(code: number | null, signal: NodeJS.Signals | null, stderr: string): Error {
  const tail = stderr.split('\n').map((line) => line.trim()).filter(Boolean).slice(-3).join(' / ');
  const how = signal ? `被信号 ${signal} 杀掉` : `退出 ${code}`;
  return new Error(tail ? `ffmpeg ${how}：${tail}` : `ffmpeg ${how}（无 stderr 输出）`);
}

function decryptToFile(enc: { url: string; key: string }, needH264: boolean, file: string): Promise<string> {
  const part = `${file}.part`;
  playCacheActive.add(part);
  const run = async (): Promise<string> => {
    // 静态 ffmpeg 联网段错误时：后台任务不赶时间，先把密文下到本地再解密
    // （pipe:0 喂流对 moov 在文件尾的 mp4 会 partial file，本地文件没这问题）
    let input = enc.url;
    let cipherFile = '';
    if (ffmpegPipeInput(enc.url)) {
      cipherFile = `${part}.cipher`;
      await downloadRemoteToFile(enc.url, cipherFile);
      input = cipherFile;
    }
    const args = ['-hide_banner', '-loglevel', 'error', '-y', '-decryption_key', enc.key, '-i', input];
    if (needH264) {
      const encoders = await listEncoders();
      if (!encoders.length) throw new Error('这个 ffmpeg 没有 H.264 编码器');
      const encoder = encoders[0];
      args.push('-c:v', encoder);
      // 这时候正在播的那一路也在转码，别把 CPU 全抢走：限 3 线程、稍降画质要求
      if (encoder === 'libx264') args.push('-preset', 'veryfast', '-crf', '23', '-threads', '3');
      args.push('-vf', 'scale=-2:min(1280\\,ih)', '-c:a', 'aac', '-b:a', '128k');
    } else {
      args.push('-c', 'copy');
    }
    // faststart：moov 挪到文件头，播放器拖进度时不用先把整段读完
    args.push('-movflags', '+faststart', '-f', 'mp4', part);

    await new Promise<void>((resolve, reject) => {
      const proc = spawn(ffmpegAvailable(), args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      proc.stderr?.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-2000);
      });
      proc.on('error', (error) => reject(error));
      proc.on('exit', (code, signal) => {
        if (code === 0) resolve();
        else reject(ffmpegExitError(code, signal, stderr));
      });
    });

    if (cipherFile) fs.rmSync(cipherFile, { force: true });
    fs.renameSync(part, file);
    playCacheActive.delete(part);
    enforcePlayCache(file);
    return file;
  };

  return run().catch((error) => {
    playCacheActive.delete(part);
    try {
      fs.rmSync(part, { force: true });
      fs.rmSync(`${part}.cipher`, { force: true });
    } catch {
      /* ignore */
    }
    throw error;
  });
}

/** 同一集只跑一个后台任务：上一集没落完又点了同一集，直接等同一个 Promise */
function ensurePlayCache(
  source: string,
  seriesId: string,
  episode: number,
  enc: { url: string; key: string },
  needH264: boolean,
): Promise<string> {
  const hit = playCacheHit(source, seriesId, episode, needH264);
  if (hit) return Promise.resolve(hit);
  const file = playCacheFile(source, seriesId, episode, needH264);
  const running = playCacheJobs.get(file);
  if (running) return running;
  // 开新任务前先腾地方：别让新一集落完才发现超了，又回头删掉刚存的
  enforcePlayCache();
  const job = decryptToFile(enc, needH264, file).finally(() => {
    playCacheJobs.delete(file);
  });
  playCacheJobs.set(file, job);
  return job;
}

function encode(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function decode(value: string): string {
  try {
    return Buffer.from(value, 'base64url').toString('utf8');
  } catch {
    return '';
  }
}

function mediaUrl(pathname: string, absolute = false): string {
  const host = absolute ? `${lanAddress()}:${port}` : `127.0.0.1:${port}`;
  return `http://${host}${pathname}${pathname.includes('?') ? '&' : '?'}t=${token}`;
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

function authorized(url: URL): boolean {
  return url.searchParams.get('t') === token;
}

/** 把 m3u8 里的每个 URI 换成本地代理地址；master 子流同样走 /seg，由它按内容再判断。 */
function rewritePlaylist(text: string, base: string, referer: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_all, uri: string) => {
          const absolute = new URL(uri, base).toString();
          return `URI="${mediaUrl(`/seg?u=${encode(absolute)}&r=${encode(referer)}`)}"`;
        });
      }
      const absolute = new URL(trimmed, base).toString();
      return mediaUrl(`/seg?u=${encode(absolute)}&r=${encode(referer)}`);
    })
    .join('\n');
}

/** 拉源站媒体：通道按用户选择走（直连 / 代理 / 后端转发），不自动兜底。 */
/**
 * 抓清单：先用 Node 长连接（快），被 TLS 指纹拦（黄果 AI / 帝果的媒体域会这么干）
 * 再退回 curl —— 换客户端就能过，比直接报错有用。
 */
async function fetchWithHeaders(url: string, headers: Record<string, string>, timeoutMs = HLSTIMEOUT): Promise<Buffer> {
  // 仅代理：隧道优先，被 TLS 指纹拦再 curl 经同一个代理；其它模式 Node 直连 → curl 兜底
  try {
    return await fetchMediaFast(url, timeoutMs, headers);
  } catch (error) {
    // 仅代理没填代理时 fetchBinary 的 curl 会裸直连，必须把原错误抛回去
    if (isProxyMode() && !String(readSettings().proxy || '').trim()) throw error;
    return fetchBinary(url, timeoutMs, headers);
  }
}

/**
 * 直连会话：源站凭据（Referer / CloudFront 签名 Cookie）动辄六百多字节，
 * 不能塞进每个分片的 URL，按 sid 存内存，两小时不用就清掉。
 */
type MediaSession = { headers: Record<string, string>; url?: string; at: number };
const mediaSessions = new Map<string, MediaSession>();
const MEDIA_SESSION_TTL = 2 * 60 * 60 * 1000;

function createMediaSession(headers: Record<string, string>, url?: string): string {
  const id = crypto.randomBytes(9).toString('hex');
  const now = Date.now();
  for (const [key, value] of mediaSessions) {
    if (now - value.at > MEDIA_SESSION_TTL) mediaSessions.delete(key);
  }
  mediaSessions.set(id, { headers, url, at: now });
  return id;
}

/**
 * 播放地址在 private.play() 里已经解析好了（后端令牌 / 本机解析），存进会话再把会话号
 * 交给渲染层：媒体路由只按会话取流，不再二次解析。以前 /rs/ 里再解析一次，帝果
 * 要多等两次出境抓页，播放器等清单只等 10 秒 —— 第二次还没回就「流解析失败」。
 */
export function stageStream(url: string, headers: Record<string, string>): string {
  return createMediaSession(headers, url);
}

function mediaSession(sid: string): MediaSession | null {
  const hit = mediaSessions.get(sid);
  if (!hit) return null;
  hit.at = Date.now();
  return hit;
}

function mediaSessionHeaders(sid: string): Record<string, string> {
  return mediaSession(sid)?.headers || {};
}

/** 同 rewritePlaylist，但分片地址只带 sid，凭据由 /seg 从会话里取。 */
function rewritePlaylistSession(text: string, base: string, sid: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_all, uri: string) => {
          const absolute = new URL(uri, base).toString();
          return `URI="${mediaUrl(`/seg?u=${encode(absolute)}&sid=${sid}`)}"`;
        });
      }
      const absolute = new URL(trimmed, base).toString();
      return mediaUrl(`/seg?u=${encode(absolute)}&sid=${sid}`);
    })
    .join('\n');
}

async function proxySegmentSession(url: string, sid: string): Promise<{ body: Buffer; type: string }> {
  const headers = mediaSessionHeaders(sid);
  /* 按当前网络模式选通道：仅代理走 CONNECT 隧道/同代理 curl，其它模式直连 Node→curl 兜底。
     以前这里只有 fetchMediaFast 一条 Node 路，黄果 AI/帝果媒体域按 TLS 指纹拦 Node 时
     清单/分片直接失败，没有 curl 兜底（无会话的 /seg 反而有）。 */
  const body = await fetchWithHeaders(url, headers, 30000);
  const head = body.subarray(0, 16).toString('utf8');
  if (head.startsWith('#EXTM3U')) {
    return { body: Buffer.from(rewritePlaylistSession(body.toString('utf8'), url, sid), 'utf8'), type: 'application/vnd.apple.mpegurl' };
  }
  return { body, type: head.startsWith('^@') || body.subarray(0, 3).toString() === 'ID3' ? 'video/mp2t' : 'application/octet-stream' };
}

async function proxySegment(url: string, referer: string): Promise<{ body: Buffer; type: string }> {
  const body = await fetchWithHeaders(url, referer ? { Referer: referer } : {});
  const head = body.subarray(0, 16).toString('utf8');
  if (head.startsWith('#EXTM3U')) {
    return { body: Buffer.from(rewritePlaylist(body.toString('utf8'), url, referer), 'utf8'), type: 'application/vnd.apple.mpegurl' };
  }
  return { body, type: head.startsWith('^@') || body.subarray(0, 3).toString() === 'ID3' ? 'video/mp2t' : 'application/octet-stream' };
}

/* ---------------- H.265（HEVC）兼容 ----------------
 * 源站和下载成品基本都是 H.265。Chromium 只在少数装了系统解码器/有硬解的机器上能放，
 * 其它机器就是「有声音没画面、videoWidth = 0」。检测到放不了时转一遍 H.264 并缓存，
 * 只影响第一次播放。
 */

let pickedEncoder: string | null = null;

/** 跑一次 ffmpeg，把 stdout + stderr 都收回来（ffmpeg 的信息一半在 stderr）。 */
function ffmpegRun(args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(ffmpegAvailable(), args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error && (error as { killed?: boolean }).killed) {
        reject(error);
        return;
      }
      // 只做探测时 ffmpeg 会以 1 退出（没有输出文件），但流信息已经打印出来了
      resolve(`${stdout || ''}\n${stderr || ''}`);
    });
  });
}

async function probeCodec(file: string): Promise<string> {
  try {
    const info = await ffmpegRun(['-hide_banner', '-i', file], 20000);
    const match = /Stream #\S+.*?Video: (\w+)/.exec(info);
    return match ? match[1].toLowerCase() : '';
  } catch {
    return '';
  }
}

/** 候选编码器：软件优先（不挑硬件、参数一致），硬编在后。 */
const ENCODERS = ['libx264', 'libopenh264', 'h264_nvenc', 'h264_qsv', 'h264_amf'];

let availableEncoders: string[] | null = null;

async function listEncoders(): Promise<string[]> {
  if (availableEncoders) return availableEncoders;
  availableEncoders = [];
  try {
    const out = await ffmpegRun(['-hide_banner', '-encoders'], 15000);
    for (const name of ENCODERS) if (out.includes(name)) availableEncoders.push(name);
  } catch {
    /* 探测失败就当没有，最后会给出明确报错 */
  }
  return availableEncoders;
}

const transcodeJobs = new Map<string, Promise<string>>();

/**
 * 不是 H.265 就原样返回；是的话转成 H.264 并缓存。
 *
 * 编码器要一个一个试：有的 ffmpeg 编译进了 h264_nvenc/qsv 但机器上没有对应硬件，
 * 打开编码器就会失败（本项目在 CI 机器上就踩过），软件编码作为兜底必须留着。
 */
export async function ensureH264(file: string): Promise<string> {
  if (!file) return file;
  const codec = await probeCodec(file);
  if (codec !== 'hevc' && codec !== 'h265') return file;

  const out = `${file.replace(/\.(mp4|m4v|ts|mkv)$/i, '')}.h264.mp4`;
  if (fs.existsSync(out) && fs.statSync(out).size > 1024) return out;

  const running = transcodeJobs.get(out);
  if (running) return running;

  const job = (async () => {
    const encoders = await listEncoders();
    if (!encoders.length) throw new Error('这个 ffmpeg 没有 H.264 编码器，放不了 H.265 视频');

    let lastError = '';
    for (const encoder of encoders) {
      const startedAt = Date.now();
      const args = ['-y', '-i', file, '-c:v', encoder];
      if (encoder === 'libx264') args.push('-preset', 'veryfast', '-crf', '23');
      args.push(
        // 竖屏短剧 1080x1920 转 720x1280，速度快一倍多，桌面上看差别不大
        '-vf', 'scale=-2:min(1280\\,ih)',
        '-c:a', 'aac', '-b:a', '128k',
        '-movflags', '+faststart',
        out,
      );
      try {
        await new Promise<void>((resolve, reject) => {
          execFile(ffmpegAvailable(), args, { timeout: 30 * 60 * 1000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, _stdout, stderr) => {
            if (!error) return resolve();
            lastError = String(stderr || error.message).split('\n').filter(Boolean).slice(-2).join(' / ');
            reject(new Error(lastError));
          });
        });
        if (fs.existsSync(out) && fs.statSync(out).size > 1024) {
          console.log(`[media] H.265 → H.264（${encoder}，${Date.now() - startedAt}ms）`);
          return out;
        }
        lastError = '输出文件是空的';
      } catch (error) {
        console.warn(`[media] 转码用 ${encoder} 失败：${(error as Error).message}`);
      }
      try {
        fs.unlinkSync(out);
      } catch {
        /* 本来就没生成 */
      }
    }
    throw new Error(`H.265 转码失败（${lastError || '所有编码器都不可用'}）`);
  })().finally(() => transcodeJobs.delete(out));

  transcodeJobs.set(out, job);
  return job;
}

/* ---------------- 远程成品（NAS / 别的设备）的 H.265 兼容 ----------------
 * 手机能放、电脑放不出来，十有八九还是 H.265：手机有硬解，Chromium 没有。
 * 远端文件可能是一部剧合起来好几个 G，等整段转完再播不现实，所以这里转成 HLS：
 * ffmpeg 一边转、播放器一边放，几秒就能出画面，转完的切片留在缓存里下次直接秒开。
 */

interface RemoteJob {
  dir: string;
  playlist: string;
  proc: ChildProcess;
}

const remoteJobs = new Map<string, RemoteJob>();

function remoteKey(url: string): string {
  return crypto.createHash('sha1').update(url).digest('hex').slice(0, 16);
}

function hlsReady(dir: string): boolean {
  try {
    const text = fs.readFileSync(path.join(dir, 'index.m3u8'), 'utf8');
    return /\.ts(\?|$)/m.test(text);
  } catch {
    return false;
  }
}

async function waitForPlaylist(dir: string, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (hlsReady(dir)) return;
    const job = [...remoteJobs.values()].find((item) => item.dir === dir);
    // ffmpeg 已经退出了还没切片：别傻等，明确报错
    if (!job) break;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  if (!hlsReady(dir)) throw new Error('转码没有开始产出，可能是远端文件读不到或格式异常');
}

/**
 * 把远端视频转成 HLS（H.264），返回 index.m3u8 的本地文件路径。
 * 同一个地址只起一个 ffmpeg；切片缓存 7 天。
 */
async function ensureRemoteHls(url: string, headers: Record<string, string>): Promise<{ key: string; dir: string }> {
  const key = remoteKey(url);
  const dir = path.join(cacheDir(), `hls-${key}`);
  const playlist = path.join(dir, 'index.m3u8');
  fs.mkdirSync(dir, { recursive: true });

  const running = remoteJobs.get(key);
  if (running) {
    await waitForPlaylist(dir, 90000);
    return { key, dir };
  }
  // 上次已经转完（有 ENDLIST）就直接用
  if (fs.existsSync(playlist) && /#EXT-X-ENDLIST/.test(fs.readFileSync(playlist, 'utf8'))) {
    return { key, dir };
  }
  // 上次半途而废的残留：清掉重来，别让播放器对着半个清单转圈
  if (fs.existsSync(playlist)) {
    try {
      for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { force: true });
    } catch { /* ignore */ }
  }

  const encoders = await listEncoders();
  const encoder = encoders.includes('libx264') ? 'libx264' : encoders[0];
  if (!encoder) throw new Error('这个 ffmpeg 没有 H.264 编码器，放不了 H.265 视频');

  const pipeInput = ffmpegPipeInput(url);
  const args = ['-y'];
  const headerText = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join('');
  if (headerText && !pipeInput) args.push('-headers', headerText);
  args.push(
    '-i', pipeInput ? 'pipe:0' : url,
    '-c:v', encoder,
  );
  if (encoder === 'libx264') args.push('-preset', 'veryfast', '-crf', '23');
  args.push(
    '-vf', 'scale=-2:min(1280\\,ih)',
    '-c:a', 'aac', '-b:a', '128k',
    '-max_muxing_queue_size', '1024',
    '-f', 'hls',
    '-hls_time', '4',
    '-hls_playlist_type', 'event',
    '-hls_flags', 'independent_segments',
    '-hls_segment_filename', path.join(dir, 'seg%05d.ts'),
    playlist,
  );
  const proc = spawn(ffmpegAvailable(), args, { windowsHide: true, stdio: [pipeInput ? 'pipe' : 'ignore', 'ignore', 'pipe'] });
  if (pipeInput) feedFfmpegStdin(proc, url, headers);
  const job: RemoteJob = { dir, playlist, proc };
  remoteJobs.set(key, job);
  let stderr = '';
  proc.stderr?.on('data', (chunk) => {
    stderr = (stderr + String(chunk)).slice(-4000);
  });
  proc.on('error', (error) => {
    console.warn('[media] 远程转码启动失败：' + error.message);
    remoteJobs.delete(key);
  });
  proc.on('exit', (code, signal) => {
    remoteJobs.delete(key);
    if (code === 0) console.log(`[media] 远程转码完成 ${key}`);
    else console.warn(`[media] 远程转码失败：${ffmpegExitError(code, signal, stderr).message}`);
  });

  console.log(`[media] 开始远程转码 ${key}（${encoder}）`);
  await waitForPlaylist(dir, 120000);
  return { key, dir };
}

function serveHlsFile(req: http.IncomingMessage, res: http.ServerResponse, key: string, name: string): void {
  if (!/^(index\.m3u8|seg\d{5}\.ts)$/.test(name)) return json(res, 404, { error: 'not found' });
  const file = path.join(cacheDir(), `hls-${key}`, name);
  if (!fs.existsSync(file)) return json(res, 404, { error: '切片还没生成' });
  if (name.endsWith('.m3u8')) {
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    fs.createReadStream(file).pipe(res);
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'video/mp2t',
    'Content-Length': fs.statSync(file).size,
    'Access-Control-Allow-Origin': '*',
  });
  fs.createReadStream(file).pipe(res);
}

/** 普通 HTTP 转发（别的设备的局域网媒体服务）：Range 原样透传，不加 Authorization。 */
async function proxyRemote(req: http.IncomingMessage, res: http.ServerResponse, target: string): Promise<void> {
  await new Promise<void>((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      json(res, 400, { error: '地址无效' });
      resolve();
      return;
    }
    const headers: Record<string, string> = { 'User-Agent': 'Veyra-Desktop/0.1' };
    if (req.headers.range) headers.Range = String(req.headers.range);
    const client = parsed.protocol === 'https:' ? https.request : http.request;
    const upstream = client(parsed, { method: 'GET', headers }, (remote) => {
      console.log(`[media] 远程转发上游 ${remote.statusCode} ${parsed.pathname}`);
      const pass: Record<string, string> = {};
      for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified']) {
        const value = remote.headers[name];
        if (typeof value === 'string') pass[name] = value;
      }
      res.writeHead(remote.statusCode || 502, pass);
      remote.pipe(res);
      remote.on('end', () => resolve());
      remote.on('error', () => resolve());
    });
    upstream.on('error', (error) => {
      if (!res.headersSent) json(res, 502, { error: `远端文件读取失败：${error.message}` });
      resolve();
    });
    // 客户端中途关掉（拖动进度条换 Range）才掐上游；用 req 的 close 会在请求读完时
    // 就把连接掐掉，导致播放器一个字节都拿不到
    res.on('close', () => { if (!res.writableEnded) upstream.destroy(); });
    upstream.end();
  });
}

/**
 * 红果单集的四种结果：
 *  - hls        m3u8，走本机代理重写
 *  - direct     明文 mp4，直接给远端直链
 *  - file       已经在磁盘上的 mp4（历史缓存 / 已下载）
 *  - enc        远端 CENC 直链 + 内容密钥：**不预先下载整集**，交给播放器边下边解
 *               （手机端 ExoPlayer 就是这么播的，所以它五六秒就出画面）
 */
type PlayTarget = { hls?: string; file?: string; direct?: string; enc?: { url: string; key: string } };

interface PlayDirectResult {
  main_url?: string;
  backup_url?: string;
  definition?: string;
  encrypt?: { key?: string } | null;
  error?: string;
}

/**
 * 向后端要一集的直链与内容密钥。
 *
 * 桌面端以前是自己在本地调 hongguo-app.js 的 videoDetail/videoModel，那两条都依赖
 * 镜像里的 hongguo-fetch（127.0.0.1:18098）—— 桌面端根本没带这个服务，
 * 于是每次播放都是 ECONNREFUSED，所有剧都播不了。站方 2026-11-23 之后也不再接受
 * 移植签名，本地算不出来，只能问后端（后端跑着完整的签名链）。
 *
 * 先按普通短剧问；502 再按 UGC 合集（PUGC 分组）问一次 —— 这两类在站方是两套语义。
 */
async function backendPlayDirect(server: string, seriesId: string, episode: number, quality: string): Promise<PlayDirectResult> {
  const query = new URLSearchParams({ series_id: seriesId, episode: String(episode), quality });
  let first: unknown = null;
  try {
    const data = await requestJson<PlayDirectResult>(server, `/api/hongguo/play-direct?${query.toString()}`, { timeoutMs: 60000 });
    if (data?.main_url) return data;
  } catch (error) {
    first = error;
  }
  query.set('album', '1');
  try {
    const data = await requestJson<PlayDirectResult>(server, `/api/hongguo/play-direct?${query.toString()}`, { timeoutMs: 60000 });
    if (data?.main_url) return data;
  } catch (error) {
    if (!first) first = error;
  }
  const message = first instanceof Error ? first.message : '后端没有返回播放地址';
  throw new Error(`取流失败：${message}`);
}

/** 红果单集取流：明文 mp4 直接给远端直链；m3u8 交代理；CENC 加密的先用 ffmpeg 解密封装。 */
/**
 * 红果取址：本地 v5 签名优先，失败回退后端。
 * 封装成统一的 {main_url, encrypt, mode}，后面的明文/CENC 处理两种来源共用。
 */
async function resolvePlayDirect(seriesId: string, episode: number): Promise<{ main_url: string; encrypt: { key?: string } | null; mode: string }> {
  const settings = readSettings();
  const localFirst = settings.playbackLocal !== false;
  const quality = settings.playbackQuality || 'auto';
  const current = session();
  const errors: string[] = [];

  if (localFirst) {
    try {
      const local = await serverModules().local.playDirect(seriesId, episode, false, { quality });
      if (local && local.url) {
        return { main_url: String(local.url), encrypt: local.key ? { key: String(local.key) } : null, mode: 'local:' + (local.mode || 'v5') };
      }
      errors.push('本地 v5 未返回片源');
    } catch (error) {
      errors.push('本地 v5：' + (error instanceof Error ? error.message : String(error)));
    }
  }

  // 后端兜底（也可能被用户在设置里设为首选）
  if (current?.server) {
    try {
      const model = await backendPlayDirect(current.server, seriesId, episode, quality);
      return { main_url: String(model.main_url || ''), encrypt: model.encrypt || null, mode: 'backend' };
    } catch (error) {
      errors.push('后端：' + (error instanceof Error ? error.message : String(error)));
    }
  }

  if (localFirst && !current?.server) {
    throw new Error('本地签名取流失败，且未配置后端兜底：' + errors.join('；'));
  }
  if (!current?.server) {
    throw new Error('红果取流要用到 Veyra 后端：请先在「设置」里填好服务器地址并登录');
  }
  throw new Error('取流失败：' + errors.join('；'));
}

async function hongguoStream(seriesId: string, episode: number): Promise<PlayTarget> {
  // 解析缓存按画质分开：切了画质不能复用旧档位地址
  const key = `rg-${seriesId}-${episode}-${readSettings().playbackQuality || 'auto'}`;
  const known = cachedResolve(key);
  if (known) return known;
  const existing = streamJobs.get(key) as Promise<PlayTarget> | undefined;
  if (existing) return existing;

  const job = (async (): Promise<PlayTarget> => {
    const startedAt = Date.now();
    const model = await resolvePlayDirect(seriesId, episode);
    const mainUrl = String(model.main_url || '');
    if (!mainUrl) throw new Error('取流返回了空地址');

    let result: PlayTarget;
    if (!model.encrypt?.key) {
      /* 明文：m3u8 走本机代理（hls.js 带不了 Referer），mp4 直接交给播放器。
         明文 mp4 以前是先整集下载再播 —— 一集几百 MB，十几秒没反应，
         看着就像「点了播放没动静」。直链是签过名的，不需要 Referer。 */
      result = /\.m3u8(\?|$)/i.test(mainUrl) ? { hls: mainUrl } : { direct: mainUrl };
    } else {
      /* CENC 加密：以前是先用 ffmpeg 把整集下载完、解密成 mp4，再交给播放器。
         一集几百 MB，家里宽带也要几十秒，播放器在这段时间里一个字节都拿不到 ——
         这就是「点了播放四十秒才出画面」。

         现在和手机端一致：直接把直链和密钥交给播放器，边下边解边播。只有本地
         已经有解好的成品文件（之前播放留下的）才走文件，那时可以随意拖进度。 */
      const file = path.join(cacheDir(), `${key}.mp4`);
      if (fs.existsSync(file) && fs.statSync(file).size > 1024) {
        result = { file };
      } else {
        result = { enc: { url: mainUrl, key: String(model.encrypt.key) } };
      }
    }

    resolvedCache.set(key, { value: result, at: Date.now() });
    console.log(`[media] 解析完成 ${key}（${model.mode}，${result.direct ? '远端直链' : result.file ? '本地 mp4' : result.enc ? 'CENC' : 'm3u8'}，${Date.now() - startedAt}ms）`);
    return result;
  })().finally(() => streamJobs.delete(key));

  streamJobs.set(key, job);
  return job;
}

/**
 * 播放前先把「要播的东西」准备好。
 *
 * 只有 m3u8 和「已解好的文件」需要预处理；CENC 加密的集不再等整集下载 ——
 * 直接返回 kind='stream' + 直链密钥，由播放器边下边解（`/rg/...&stream=1` 会把
 * ffmpeg 的流式解密结果按 fragmented mp4 吐出来）。
 */
export async function prepare(
  source: 'hongguo' | 'huangguo',
  seriesId: string,
  episode: number,
  h264: boolean,
): Promise<{ kind: 'hls' | 'file' | 'stream'; enc?: { url: string; key: string } }> {
  if (source === 'huangguo') {
    // 私密源的播放地址解析已经收口到 private/index.ts（后端优先、端侧兜底），
    // 这里再解析一遍会和那条链路分叉，所以直接拒绝。
    throw new Error('私密源播放请走 private.play');
  }
  const target = await hongguoStream(seriesId, episode);
  if (target.enc) {
    // 这一集上次已经完整落过盘：直接给文件地址，一打开就能拖进度条
    if (playCacheHit('hongguo', seriesId, episode, h264)) return { kind: 'file' };
    return { kind: 'stream', enc: target.enc };
  }
  // 这台机器放不了 H.265：先把转码做完再交地址，别让播放器对着黑屏干等
  if (target.file && h264) await ensureH264(target.file);
  return { kind: target.hls ? 'hls' : 'file' };
}

/**
 * 边下边解：ffmpeg 从远端拉 CENC 数据、按密钥解密，把 fragmented mp4 写进响应。
 *
 * 关键在 `frag_keyframe+empty_moov`：moov 前置并且按关键帧分片，播放器拿到第一片
 * 就能解码出画面，不用等整个文件下完（这就是手机端五六秒出画面的原因）。
 * 代价是 chunked 流没有总长度、不支持 Range，拖动进度条会失效；想随意拖就点
 * 「原片直放」让 mpv 直连（带密钥、可 seek）。
 */
async function streamDecrypt(res: http.ServerResponse, enc: { url: string; key: string }, needH264: boolean): Promise<void> {
  const pipeInput = ffmpegPipeInput(enc.url);
  const args = ['-hide_banner', '-loglevel', 'error', '-decryption_key', enc.key, '-i', pipeInput ? 'pipe:0' : enc.url];
  if (needH264) {
    // Chromium 没有 H.265 解码器：边转边播。编码器按可用列表挑（libx264 优先，
    // 有的机器只有 nvenc/qsv），先把首帧抢出来
    const encoders = await listEncoders();
    if (!encoders.length) throw new Error('这个 ffmpeg 没有 H.264 编码器，放不了 H.265 视频');
    const encoder = encoders[0];
    args.push('-c:v', encoder);
    // 边转边播拼的是首帧和不断流：ultrafast 比 veryfast 快一倍以上，画质差一点但不卡
    if (encoder === 'libx264') args.push('-preset', 'ultrafast', '-crf', '23', '-tune', 'zerolatency');
    args.push('-vf', 'scale=-2:min(1280\\,ih)', '-c:a', 'aac', '-b:a', '128k');
  } else {
    args.push('-c', 'copy');
  }
  args.push('-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1');

  const proc = spawn(ffmpegAvailable(), args, { windowsHide: true, stdio: [pipeInput ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
  if (pipeInput) feedFfmpegStdin(proc, enc.url);
  let stderr = '';
  proc.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-2000);
  });
  // 先别发 200：ffmpeg 起不来/密钥失效时若已发 200 空响应，播放器只报 code 4，
  // 界面会误判成密钥过期。等第一块数据出来再发头；没数据就退出则回 502 带真实原因。
  let sentHead = false;
  proc.stdout?.on('data', (chunk: Buffer) => {
    if (!sentHead) {
      sentHead = true;
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      });
    }
    if (!res.writableEnded) res.write(chunk);
  });
  // 换集 / 关掉播放页：把 ffmpeg 一起收掉，别在后台继续拉流
  const killProc = () => {
    try {
      if (!proc.killed) proc.kill();
    } catch {
      /* 已经退出 */
    }
  };
  res.on('close', killProc);
  // 客户端中途断开（切集/关页）会让 pipe 写进已关闭的响应抛 EPIPE。
  // 接住并停掉流，别让异常冒到 Electron 主进程弹崩溃框。
  res.on('error', () => {
    if (proc.stdout) proc.stdout.unpipe(res);
    killProc();
  });
  proc.on('error', (error) => {
    console.warn('[media] 流式解密启动失败：', error.message);
    if (!sentHead && !res.headersSent) json(res, 502, { error: `ffmpeg 启动失败：${error.message}` });
    else if (!res.writableEnded) res.end();
  });
  let exitInfo = '';
  proc.on('exit', (code, signal) => {
    // code=null+signal=SIGTERM 是换集/关页时我们自己 kill 的，不算失败
    if (code !== 0 && signal !== 'SIGTERM') {
      exitInfo = ffmpegExitError(code, signal, stderr).message;
      console.warn(`[media] 流式解密失败：${exitInfo}`);
    }
    // 这里不能再 res.end()：exit 只代表 ffmpeg 进程退了，stdout 缓冲区里
    // 可能还有数据正要 pipe 给 res，抢先 end 会触发 ERR_STREAM_WRITE_AFTER_END。
    // 收尾统一交给 pipe（stdout 'end' 时自动 end res），下面 'close' 事件再兜底。
  });
  // stdout 'close' 在所有 data/end 之后触发，此时 pipe 已把数据刷完，
  // 万一因进程被 kill 没走正常 'end'，这里兜底 end，不与 write 抢跑。
  proc.stdout?.on('close', () => {
    if (!sentHead && !res.headersSent) {
      const last = exitInfo || stderr.split('\n').map((line) => line.trim()).filter(Boolean).pop() || 'ffmpeg 未输出数据';
      json(res, 502, { error: `流式解密失败：${last}` });
      return;
    }
    if (!res.writableEnded) res.end();
  });
}

function sendFile(req: http.IncomingMessage, res: http.ServerResponse, file: string, type: string): void {
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    json(res, 404, { error: '文件不存在' });
    return;
  }
  const range = String(req.headers.range || '');
  const match = range.match(/bytes=(\d*)-(\d*)/);
  if (match) {
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    if (start >= size || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      'Content-Type': type,
      'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Accept-Ranges': 'bytes',
    });
    fs.createReadStream(file, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'Accept-Ranges': 'bytes' });
  fs.createReadStream(file).pipe(res);
}

/** 服务器上的成品（NAS 下载）：带 token 转发，Range 原样透传，拖动进度条才能用。 */
async function proxyServerFile(req: http.IncomingMessage, res: http.ServerResponse, target: string, authToken: string): Promise<void> {
  await new Promise<void>((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      json(res, 400, { error: '地址无效' });
      resolve();
      return;
    }
    const headers: Record<string, string> = { Authorization: `Bearer ${authToken}`, 'User-Agent': 'Veyra-Desktop/0.1' };
    if (req.headers.range) headers.Range = String(req.headers.range);
    const client = parsed.protocol === 'https:' ? https.request : http.request;
    const upstream = client(parsed, { method: 'GET', headers }, (remote) => {
      const pass: Record<string, string> = {};
      for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified']) {
        const value = remote.headers[key];
        if (typeof value === 'string') pass[key] = value;
      }
      res.writeHead(remote.statusCode || 502, pass);
      remote.pipe(res);
      remote.on('end', () => resolve());
      remote.on('error', () => resolve());
    });
    upstream.on('error', (error) => {
      if (!res.headersSent) json(res, 502, { error: `服务器文件读取失败：${error.message}` });
      resolve();
    });
    // 客户端中途关掉（拖动进度条换 Range）才掐上游；用 req 的 close 会在请求读完时
    // 就把连接掐掉，导致播放器一个字节都拿不到
    res.on('close', () => { if (!res.writableEnded) upstream.destroy(); });
    // http.request 只是建了请求对象，不 end() 一个字节都不会发出去（表现为一直转圈）
    upstream.end();
  });
}

/** 任务目录里找某一集的明文 mp4（分集或合并成品）。 */
function episodeFile(task: DownloadTask, index: number): { file: string; type: string } | null {
  if (index === 0 && task.output && fs.existsSync(task.output)) return { file: task.output, type: 'video/mp4' };
  const raw = serverModules().downloader.getRawTask(task.id, 'desktop', true);
  if (!raw) return null;
  const dir = serverModules().downloader.taskDirOf(raw);
  if (!dir || !fs.existsSync(dir)) return null;
  const names = fs.readdirSync(dir).filter((name) => /\.(mp4|m4v|ts|mkv)$/i.test(name)).sort();
  const hit = index > 0 ? names.filter((name) => new RegExp(`(^|[^0-9])0*${index}([^0-9]|$)`).test(name))[0] : names[0];
  if (!hit) return null;
  return { file: path.join(dir, hit), type: /\.ts$/i.test(hit) ? 'video/mp2t' : 'video/mp4' };
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (url.pathname === '/api/ping') return json(res, 200, { ok: true, name: 'veyra-desktop', port });
  if (!authorized(url)) return json(res, 401, { error: 'token 无效' });

  // 首页每日壁纸：只服务白名单文件名（bing-YYYY-MM-DD.jpg），防目录穿越
  if (url.pathname === '/wallpaper') {
    const file = wallpaperFile(url.searchParams.get('file') || '');
    if (!file) return json(res, 404, { error: '壁纸不存在' });
    return sendFile(req, res, file, 'image/jpeg');
  }

  if (url.pathname === '/api/tasks') {
    const tasks = listTasks().map((task) => ({
      id: task.id,
      title: task.title,
      cover: task.cover,
      status: task.status,
      percent: task.percent,
      doneCount: task.doneCount,
      totalCount: task.totalCount,
      episodeCount: task.episodeCount,
      output: task.output ? path.basename(task.output) : '',
      merged: Boolean(task.output && fs.existsSync(task.output)),
      url: mediaUrl(`/file/${task.id}/0`, true),
    }));
    return json(res, 200, { device: lanAddress(), tasks });
  }

  if (url.pathname === '/seg') {
    const target = decode(url.searchParams.get('u') || '');
    if (!/^https?:\/\//i.test(target)) return json(res, 400, { error: '地址无效' });
    const sid = url.searchParams.get('sid') || '';
    try {
      const result = sid
        ? await proxySegmentSession(target, sid)
        : await proxySegment(target, decode(url.searchParams.get('r') || ''));
      res.writeHead(200, { 'Content-Type': result.type, 'Content-Length': result.body.length, 'Access-Control-Allow-Origin': '*' });
      res.end(result.body);
    } catch (error) {
      json(res, 502, { error: (error as Error).message });
    }
    return;
  }

  if (url.pathname.startsWith('/file/')) {
    const [, , id, index] = url.pathname.split('/');
    const task = listTasks().find((item) => item.id === id);
    if (!task) return json(res, 404, { error: '任务不存在' });
    const found = episodeFile(task, Number(index) || 0);
    if (!found) return json(res, 404, { error: '文件还没下载完' });
    if (url.searchParams.get('h264') === '1') {
      try {
        const playable = await ensureH264(found.file);
        return sendFile(req, res, playable, 'video/mp4');
      } catch (error) {
        return json(res, 500, { error: (error as Error).message });
      }
    }
    return sendFile(req, res, found.file, found.type);
  }

  if (url.pathname.startsWith('/nas/')) {
    // 服务器上的成品：桌面端和手机/电视一样，统一从本机媒体服务出，避免渲染层带不了 Authorization
    const [, , taskId, indexRaw] = url.pathname.split('/');
    const current = session();
    if (!current) return json(res, 401, { error: '未登录' });
    const index = Number(indexRaw) || 0;
    const target = `${current.server}/api/download/files/${encodeURIComponent(taskId)}/${index}`;
    if (url.searchParams.get('h264') === '1') {
      // 服务器上的成品多为 H.265（手机能放、Chromium 放不了）：边转 HLS 边播
      try {
        const job = await ensureRemoteHls(target, { Authorization: `Bearer ${current.token}` });
        res.writeHead(302, { Location: mediaUrl(`/hls/${job.key}/index.m3u8`) });
        res.end();
      } catch (error) {
        json(res, 502, { error: (error as Error).message });
      }
      return;
    }
    await proxyServerFile(req, res, target, current.token);
    return;
  }

  if (url.pathname === '/remote') {
    // 别的设备（手机 / 电视 / 另一台电脑）局域网媒体服务上的成品
    const target = decode(url.searchParams.get('u') || '');
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      return json(res, 400, { error: '地址无效' });
    }
    if (!/^https?:$/.test(parsed.protocol) || !isPrivateHost(parsed.hostname)) {
      return json(res, 403, { error: '只允许访问局域网地址' });
    }
    console.log(`[media] 远程转发 ${parsed.host} ${parsed.pathname}${url.searchParams.get('h264') === '1' ? '（转码）' : ''}`);
    if (url.searchParams.get('h264') === '1') {
      try {
        const job = await ensureRemoteHls(target, {});
        res.writeHead(302, { Location: mediaUrl(`/hls/${job.key}/index.m3u8`) });
        res.end();
      } catch (error) {
        json(res, 502, { error: (error as Error).message });
      }
      return;
    }
    await proxyRemote(req, res, target);
    return;
  }

  if (url.pathname.startsWith('/hls/')) {
    const [, , key, name] = url.pathname.split('/');
    return serveHlsFile(req, res, key || '', name || '');
  }

  if (url.pathname.startsWith('/rs/') || url.pathname.startsWith('/ls/')) {
    /*
     * 私密源取流统一入口（/rs/ 后端令牌、/ls/ 本机解析，现在都是同一个会话）：
     * 地址与凭据由 private.play() 解析后存进会话，这里只负责：取清单 → 把里面的地址
     * 改写成本机 /seg（分片、子清单、密钥都带会话号）→ mp4 就 302 给 /seg。
     * 渲染层只看得到 127.0.0.1，三种网络模式对播放器是同一件事。
     */
    const sid = url.searchParams.get('sid') || '';
    const session = sid ? mediaSession(sid) : null;
    if (!session || !session.url) return json(res, 404, { error: '播放会话已失效，请重新点一次播放' });
    try {
      const body = await fetchWithHeaders(session.url, session.headers, 30000);
      if (body.subarray(0, 8).toString('utf8').startsWith('#EXTM3U')) {
        const playlist = rewritePlaylistSession(body.toString('utf8'), session.url, sid);
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Access-Control-Allow-Origin': '*' });
        res.end(playlist);
        return;
      }
      res.writeHead(302, { Location: mediaUrl(`/seg?u=${encode(session.url)}&sid=${sid}`) });
      res.end();
    } catch (error) {
      const message = (error as Error).message || String(error);
      res.setHeader('X-Veyra-Error', encodeURIComponent(message.slice(0, 180)));
      json(res, 502, { error: message });
    }
    return;
  }

  if (url.pathname.startsWith('/cover/')) {
    // 私密封面：解密 / 缓存 / 熔断都在 private/cover.ts，这里只负责发字节。
    // 渲染层 <img src> 直接指过来（懒加载、浏览器缓存照常生效），
    // 不用把几百 KB 的 base64 塞进首页 IPC。
    const [, , siteRaw] = url.pathname.split('/');
    const site = decodeURIComponent(siteRaw || '');
    const target = url.searchParams.get('url') || '';
    try {
      /* 先看本地（内存 / 磁盘）：有就直接发字节，一张图都不再走网络 */
      const cached = peekCover(site, target);
      if (cached) {
        res.writeHead(200, {
          'Content-Type': cached.type,
          'Content-Length': cached.body.length,
          'Cache-Control': 'private, max-age=600',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(cached.body);
        return;
      }
      /*
       * 真正取图：本机探测 → 后端转发 → 本机 curl，三级都走完才认输。
       * 帝果以前在这里「直接 302 交渲染层」，可 <img> 取原图既没有 Referer，
       * 也过不了图床的防盗链，多数时候拿回来的是 403 的 HTML —— 桌面端永远灰着，
       * 而 WebUI / 手机端一直靠后端 /api/sources/{site}/cover 取，所以它们都好。
       * 预算压到 5.5s：<img> 是同步等的，等太久用户只看到一片灰。
       */
      // 红果封面：图床返回 HEIC，Chromium 解不了。本机直连取回 + ffmpeg 转 JPEG，
      // 全程不经过后端（关掉后端也能显示）。失败再走下面原来的兜底链。
      if (site === 'hongguo' && /^https?:\/\//i.test(target)) {
        try {
          const bytes = await hongguoCoverBytes(target);
          if (bytes) {
            res.writeHead(200, {
              'Content-Type': 'image/jpeg',
              'Content-Length': bytes.length,
              'Cache-Control': 'public, max-age=86400',
              'Access-Control-Allow-Origin': '*',
            });
            res.end(bytes);
            return;
          }
        } catch { /* 落到下面的兜底 */ }
      }

      const entry = await loadCover(site, target, 5500);
      if (!entry) {
        if (coverHostBroken(target)) {
          // 整站熔断期：谁去都不通，别让一屏 24 张图各等一遍超时
          return json(res, 503, { error: '封面图床暂时不可达' });
        }
        if (/^https?:\/\//i.test(target)) {
          const settings = readSettings();
          const viaBackend = settings.proxyMode !== 1 && settings.proxyMode !== 2;
          const current = session();
          /*
           * 后端转发：后端 8 秒内没出图就把 <img> 直接交给后端自己等（封面接口匿名可取），
           * 不在本机白等、也不灰掉 —— 以前这里 302 到源站原图，<img> 没 Referer 过不了防盗链，拿回来的是 403 页。
           */
          if (viaBackend && current) {
            const base = current.server.endsWith('/') ? current.server : `${current.server}/`;
            const backend = new URL(`/api/sources/${encodeURIComponent(site)}/cover?url=${encodeURIComponent(target)}`, base);
            res.writeHead(302, { Location: backend.toString(), 'Cache-Control': 'no-store' });
            res.end();
            return;
          }
          /* 仅直连：帝果这类纯图源还有最后一条路 —— 交回浏览器，它至少带着自己的出口和 cookie。
             仅代理不能交：浏览器直连原图等于绕过配置代理，违背三态。 */
          if (settings.proxyMode === 1 && coverHandsOver(site)) {
            res.writeHead(302, { Location: target, 'Cache-Control': 'no-store' });
            res.end();
            return;
          }
          return json(res, 404, { error: '仅直连 / 仅代理：本机取不到这张封面' });
        }
        return json(res, 404, { error: '封面取不到' });
      }
      res.writeHead(200, {
        'Content-Type': entry.type,
        'Content-Length': entry.body.length,
        'Cache-Control': 'private, max-age=600',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(entry.body);
    } catch (error) {
      json(res, 502, { error: (error as Error).message });
    }
    return;
  }

  if (url.pathname.startsWith('/rg/')) {
    const [, , seriesId, episode] = url.pathname.split('/');
    try {
      const target = await hongguoStream(seriesId, Number(episode) || 1);
      if (target.direct) {
        res.writeHead(302, { Location: target.direct });
        res.end();
        return;
      }
      if (target.hls) {
        const body = await fetchBinary(target.hls, HLSTIMEOUT, { Referer: 'https://www.hongguoduanju.com/', 'User-Agent': 'Mozilla/5.0' });
        const playlist = rewritePlaylist(body.toString('utf8'), target.hls, 'https://www.hongguoduanju.com/');
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Access-Control-Allow-Origin': '*' });
        res.end(playlist);
        return;
      }
      if (target.enc) {
        /* 远端 CENC：ffmpeg 边下边解，fragmented mp4 直接写进响应。
           首帧只要拿到第一个关键帧就出，不再等整集下完。
           后台已落盘的整集优先：走 sendFile 才有 Range，进度条才拖得动。 */
        const needH264 = url.searchParams.get('h264') === '1';
        const cached = playCacheHit('hongguo', seriesId, Number(episode) || 1, needH264);
        if (cached) {
          playCacheActive.add(cached);
          res.on('close', () => playCacheActive.delete(cached));
          return sendFile(req, res, cached, 'video/mp4');
        }
        return streamDecrypt(res, target.enc, needH264);
      }
      if (url.searchParams.get('h264') === '1') {
        return sendFile(req, res, await ensureH264(target.file!), 'video/mp4');
      }
      return sendFile(req, res, target.file!, 'video/mp4');
    } catch (error) {
      json(res, 502, { error: (error as Error).message });
    }
    return;
  }

  json(res, 404, { error: 'not found' });
}

export function start(): Promise<{ port: number; token: string; base: string }> {
  if (server && port) return Promise.resolve({ port, token, base: `http://127.0.0.1:${port}` });
  // 上次退出时留下的残留 / 超限的旧缓存，开机先收拾一遍
  try {
    enforcePlayCache();
  } catch (error) {
    console.warn('[media] 播放缓存清理失败：', (error as Error).message);
  }
  return new Promise((resolve, reject) => {
    const instance = http.createServer((req, res) => {
      const startedAt = Date.now();
      const pathname = (req.url || '').split('?')[0];
      res.on('finish', () => {
        const cost = Date.now() - startedAt;
        // 只有慢请求才值得记一笔：排查「点播放一直转圈」时全靠它
        if (cost > 3000) console.warn(`[media] ${req.method} ${pathname} 耗时 ${cost}ms -> ${res.statusCode}`);
      });
      handle(req, res).catch((error) => json(res, 500, { error: (error as Error).message }));
    });
    instance.once('error', reject);
    // listen 是异步的，端口要等 listening 回调里才拿得到（之前在这里同步读 address 拿到 null）
    instance.listen(0, '0.0.0.0', () => {
      const address = instance.address();
      port = typeof address === 'object' && address ? address.port : 0;
      server = instance;
      console.log('[media] 媒体服务已启动，端口', port);
      resolve({ port, token, base: `http://127.0.0.1:${port}` });
    });
  });
}

export function info(): { port: number; token: string; lan: string } {
  return { port, token, lan: port ? `http://${lanAddress()}:${port}` : '' };
}

export function playUrl(source: 'hongguo' | 'huangguo', seriesId: string, episode: number, h264 = false, stream = false): string {
  // 私密源已经不走这条（见 private/index.ts 的 play），只剩红果
  const query = new URLSearchParams();
  if (h264) query.set('h264', '1');
  // stream=1：这集是 CENC 加密的，别等整集落盘，边下边解直接出流
  if (stream) query.set('stream', '1');
  const qs = query.toString();
  return mediaUrl(`/rg/${encodeURIComponent(seriesId)}/${episode}${qs ? `?${qs}` : ''}`);
}

/** 接口型源（后端转发）：三档网络模式都在本机媒体服务里收口，渲染层拿到的永远是 127.0.0.1 */
export function remoteSitePlayUrl(site: string, seriesId: string, episode: number, sid: string): string {
  return mediaUrl(`/rs/${encodeURIComponent(site)}/${encodeURIComponent(seriesId)}/${Math.max(1, Number(episode) || 1)}?sid=${encodeURIComponent(sid)}`);
}

/** 端侧源（仅直连 / 仅代理）的本机取流地址 */
export function localSitePlayUrl(site: string, seriesId: string, episode: number, sid: string): string {
  return mediaUrl(`/ls/${encodeURIComponent(site)}/${encodeURIComponent(seriesId)}/${Math.max(1, Number(episode) || 1)}?sid=${encodeURIComponent(sid)}`);
}

/** 封面的本机地址：渲染层 <img> 直接加载，解密/缓存/熔断都在主进程里 */
export function coverProxyUrl(site: string, url: string): string {
  const target = String(url || '');
  if (!/^https?:\/\//i.test(target)) return target;
  // 媒体服务还没起来（极早期渲染）时先给原地址，至少不会整片空白
  if (!port) return target;
  return mediaUrl(`/cover/${encodeURIComponent(site || '')}?url=${encodeURIComponent(target)}`);
}

/**
 * 播放前先判流类型：红果可能给 mp4 也可能给 m3u8，
 * 渲染层拿错的播放器就会一直转圈（video 元素放不了 m3u8）。
 */
const kindCache = new Map<string, { kind: 'hls' | 'file'; at: number }>();

export async function resolveKind(source: 'hongguo' | 'huangguo', seriesId: string, episode: number): Promise<'hls' | 'file'> {
  const cacheKey = `${source}:${seriesId}:${episode}` + (source === 'hongguo' ? `:${readSettings().playbackQuality || 'auto'}` : '');
  const hit = kindCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 120000) return hit.kind;

  // 私密源统一按 HLS 处理：后端签发的 stream 地址与端侧清单都是 m3u8
  let kind: 'hls' | 'file' = source === 'huangguo' ? 'hls' : 'file';
  try {
    if (source === 'huangguo') {
      kind = 'hls';
    } else {
      /* 红果：本地 v5 优先、后端兜底（与播放共用同一条取址链）。 */
      const model = await resolvePlayDirect(seriesId, episode);
      // 有 key 说明是 CENC 加密，服务端会先解成 mp4；否则看源地址后缀
      kind = model?.encrypt?.key ? 'file' : /\.m3u8(\?|$)/i.test(String(model?.main_url || '')) ? 'hls' : 'file';
    }
  } catch {
    /* 探测失败按默认走，播放器自己还有兜底 */
  }
  kindCache.set(cacheKey, { kind, at: Date.now() });
  return kind;
}

/** 局域网地址判断：只让媒体服务去连内网 / 环回地址，避免变成任意 URL 代理。 */
function isPrivateHost(host: string): boolean {
  const value = String(host || '').toLowerCase();
  if (value === 'localhost' || value.endsWith('.local')) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }
  // IPv6 回环 / 链路本地
  return value === '::1' || value.startsWith('fe80:') || value.startsWith('fd');
}

/** 服务器上的成品（NAS 任务）：本机媒体服务带 token 转发，渲染层只拿本地地址。 */
export function nasUrl(taskId: string, index = 0, h264 = false): string {
  return mediaUrl(`/nas/${encodeURIComponent(taskId)}/${index}${h264 ? '?h264=1' : ''}`);
}

/** 其它设备局域网媒体服务上的成品：同样经本机媒体服务转发（顺便能兜住 H.265）。 */
export function remoteUrl(target: string, h264 = false): string {
  return mediaUrl(`/remote?u=${encode(target)}${h264 ? '&h264=1' : ''}`);
}

/** 本地已下载文件：先把 H.265 转好（要时间），再让播放器去请求，避免空等。 */
export async function prepareLocal(taskId: string, index = 0): Promise<void> {
  const task = listTasks().find((item) => item.id === taskId);
  if (!task) return;
  const found = episodeFile(task, index);
  if (found) await ensureH264(found.file);
}

/** 本地已下载文件：index=0 是合并成品，>0 是分集。 */
export function fileUrl(taskId: string, index = 0, h264 = false): string {
  return mediaUrl(`/file/${encodeURIComponent(taskId)}/${index}${h264 ? '?h264=1' : ''}`);
}

/** 首页每日壁纸的本地图片地址（带 token），供渲染层当 CSS background 用 */
export function wallpaperUrl(fileName: string): string {
  return mediaUrl(`/wallpaper?file=${encodeURIComponent(fileName)}`);
}

/**
 * 播放页首帧出来之后调：后台把这一集完整落成可拖动的 mp4。
 * 返回时文件已就绪，给的是带 Range 的本地地址，播放器换过去就能随便拖。
 * 失败返回 null，前端保持原来的流式播放，不影响正在看的内容。
 */
export async function cacheEpisode(
  source: 'hongguo' | 'huangguo',
  seriesId: string,
  episode: number,
  hevcOk = false,
): Promise<{ url: string } | null> {
  if (source !== 'hongguo' || !seriesId) return null;
  const number = Math.max(1, Number(episode) || 1);
  const needH264 = !hevcOk;
  try {
    const target = await hongguoStream(seriesId, number);
    if (!target.enc) return null;
    await ensurePlayCache('hongguo', seriesId, number, target.enc, needH264);
    return { url: playUrl('hongguo', seriesId, number, needH264, false) };
  } catch (error) {
    console.warn('[media] 播放缓存失败：', (error as Error).message);
    return null;
  }
}

/** 设置页展示用：只统计播放缓存，和下载目录无关 */
export function cacheInfo(): { bytes: number; limit: number } {
  return { bytes: playCacheBytes(), limit: PLAY_CACHE_LIMIT };
}

/** 只清播放缓存目录。下载目录是另一处，这里一个字节都不碰。 */
export function clearCache(): { bytes: number; limit: number } {
  const dir = playCacheDir();
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { bytes: 0, limit: PLAY_CACHE_LIMIT };
  }
  for (const name of names) {
    if (!name.endsWith('.mp4') && !name.endsWith('.part')) continue;
    const file = path.join(dir, name);
    if (playCacheActive.has(file)) continue;
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* 正在播的删不掉，留着下次再说 */
    }
  }
  return cacheInfo();
}

export function stop(): void {
  for (const job of remoteJobs.values()) {
    try { job.proc.kill('SIGTERM'); } catch { /* 已经退出 */ }
  }
  remoteJobs.clear();
  server?.close();
  server = null;
  port = 0;
}
