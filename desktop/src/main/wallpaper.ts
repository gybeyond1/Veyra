import https from 'node:https';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { nativeImage } from 'electron';
import { userDataDir } from './paths';

/**
 * 首页每日壁纸：从 dailybing 拉当日壁纸，落盘缓存，避免每次打开都重复请求。
 *
 * 换日体验：今天还没拉到新图时，先把本地已有的一张（昨天的）交给首页顶住，
 * 新图在后台拉取；拉到后由调用方推事件让首页交叉淡入替换，替换完再删旧图。
 * 这样换日不会出现「先空白/先纯色，等下载完才蹦出图」。
 *
 * 双重校验：文件名带「壁纸日期(YYYY-MM-DD)」，metadata 里另记 fetchedAt(系统时间)+日期，
 * 两者都得对得上今天才命中缓存；断网/失败退回目录里最近的一张旧图，首页不因壁纸挂掉而空白。
 */

const SOURCE = 'https://dailybing.com/api/v1/today/zh-cn/FHD';
const DIR = path.join(userDataDir, 'wallpaper-cache');
const META = path.join(DIR, 'wallpaper.json');
const FILE_RE = /^bing-\d{4}-\d{2}-\d{2}\.jpg$/i;

interface WallpaperMeta {
  /** 壁纸日期：这张图是哪一天的（YYYY-MM-DD，本地日期） */
  wallpaperDate: string;
  /** 系统时间：拉取落盘的毫秒时间戳，和 wallpaperDate 一起做双重校验 */
  fetchedAt: number;
  /** 图片文件名 */
  file: string;
}

/** 后台拉取单飞：同一时刻只允许一个 refresh 在跑，多个调用方共享同一个 Promise */
let inflight: Promise<string> | null = null;

function localDate(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function dayOf(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function ensureDir(): void {
  try { fs.mkdirSync(DIR, { recursive: true }); } catch { /* 忽略 */ }
}

function readMeta(): WallpaperMeta | null {
  try {
    const raw = JSON.parse(fs.readFileSync(META, 'utf8')) as WallpaperMeta;
    if (!raw || !raw.wallpaperDate || !raw.file) return null;
    return raw;
  } catch {
    return null;
  }
}

function writeMeta(meta: WallpaperMeta): void {
  try { fs.writeFileSync(META, JSON.stringify(meta)); } catch { /* 忽略 */ }
}

/** 今天这张图是否已完整落盘：日期/时间戳双重校验 + 文件确实存在且非空 */
function isTodayReady(meta: WallpaperMeta | null, today: string): boolean {
  if (!meta || meta.wallpaperDate !== today || !Number.isFinite(meta.fetchedAt) || meta.fetchedAt <= 0) return false;
  if (dayOf(meta.fetchedAt) !== today) return false;
  if (!FILE_RE.test(meta.file)) return false;
  const file = path.join(DIR, meta.file);
  try { return fs.existsSync(file) && fs.statSync(file).size > 4096; } catch { return false; }
}

/** 删掉除 keep 之外的所有旧壁纸文件 + 残留 tmp，只保留当天一张 */
export function cleanup(keep: string): void {
  ensureDir();
  try {
    for (const name of fs.readdirSync(DIR)) {
      if (name === keep || name === path.basename(META)) continue;
      if (!FILE_RE.test(name) && !/^bing-\d{4}-\d{2}-\d{2}\.jpg\.tmp$/i.test(name)) continue;
      try { fs.unlinkSync(path.join(DIR, name)); } catch { /* 忽略 */ }
    }
  } catch { /* 忽略 */ }
}

/** 跟随 302，把 JPEG 字节流拉回来。返回 Buffer 或 null。 */
function download(url: string, redirects = 0): Promise<Buffer | null> {
  return new Promise((resolve) => {
    if (redirects > 5) return resolve(null);
    let transport: typeof https | typeof http = https;
    let target: string | URL = url;
    try { target = new URL(url); } catch { return resolve(null); }
    if ((target as URL).protocol === 'http:') transport = http;
    const req = transport.get(target as URL, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122 Safari/537.36',
        Accept: 'image/avif,image/webp,image/jpeg,image/*,*/*',
      },
      timeout: 15000,
    }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        resolve(download(next, redirects + 1));
        return;
      }
      if (status !== 200) { res.resume(); resolve(null); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size <= 25 * 1024 * 1024) chunks.push(c); // 上限 25MB，防异常超大响应
      });
      res.on('end', () => resolve(size > 4096 ? Buffer.concat(chunks) : null));
      res.on('error', () => resolve(null));
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

/** 兜底：目录里最近的一张可用壁纸文件名 */
function latestLocal(): string {
  try {
    const names = fs.readdirSync(DIR)
      .filter((n) => FILE_RE.test(n))
      .sort()
      .reverse();
    for (const n of names) {
      try { if (fs.statSync(path.join(DIR, n)).size > 4096) return n; } catch { /* 忽略 */ }
    }
  } catch { /* 忽略 */ }
  return '';
}

/**
 * 同步返回此刻立即可用的壁纸文件名：今天是今天的图，否则用最近一张旧图顶着。
 * 不触发任何网络请求——保证首页首屏不被壁纸下载卡住。
 * 调用方用媒体服务的 /wallpaper?file= 拼 URL。
 */
export function current(): string {
  ensureDir();
  const meta = readMeta();
  if (isTodayReady(meta, localDate())) return meta!.file;
  return latestLocal();
}

/**
 * 后台拉取今天的新图：今天已拉过就直接返回，绝不重复请求。
 * 多调用方共享同一个 Promise（单飞）；拉到后写盘 + 写 metadata，删旧图交给调用方在替换完成后做。
 * 失败时退回当前可用旧图，返回空串表示一张都没有。
 */
export function refresh(): Promise<string> {
  ensureDir();
  const today = localDate();
  const meta = readMeta();
  if (isTodayReady(meta, today)) return Promise.resolve(meta!.file);
  if (inflight) return inflight;

  const fileName = `bing-${today}.jpg`;
  const tmp = path.join(DIR, `${fileName}.tmp`);
  inflight = (async () => {
    const raw = await download(SOURCE);
    /* 壁纸只作首页模糊背景（blur 6px + 暗化），FHD 原图全尺寸解码 + 模糊合成层
     * 白占几十 MB。落盘前缩到 1280 宽，模糊后与原图肉眼无差。 */
    let bytes = raw;
    if (raw) {
      try {
        const img = nativeImage.createFromBuffer(raw);
        if (!img.isEmpty() && img.getSize().width > 1280) {
          bytes = img.resize({ width: 1280, quality: 'good' }).toJPEG(72);
        }
      } catch { bytes = raw; }
    }
    if (bytes) {
      try {
        // 先写临时文件再原子改名，避免写一半被读到
        fs.writeFileSync(tmp, bytes);
        fs.renameSync(tmp, path.join(DIR, fileName));
        writeMeta({ wallpaperDate: today, fetchedAt: Date.now(), file: fileName });
        return fileName;
      } catch { /* 落盘失败，走兜底 */ }
    }
    // 拉取/落盘失败：清掉可能残留的 tmp，退回最近一张旧图
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* 忽略 */ }
    return latestLocal();
  })();

  const task = inflight;
  // 拉取结束后释放单飞锁；异常也吞掉，refresh 的调用方只关心「拿到哪个文件」
  void task.then(
    () => { if (inflight === task) inflight = null; },
    () => { if (inflight === task) inflight = null; },
  );
  return task;
}

/** 壁纸文件绝对路径（供媒体服务读取），校验文件名防目录穿越 */
export function filePath(name: string): string {
  if (!FILE_RE.test(name)) return '';
  const target = path.join(DIR, name);
  return fs.existsSync(target) ? target : '';
}
