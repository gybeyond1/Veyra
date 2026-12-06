import https from 'node:https';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { userDataDir } from './paths';

/**
 * 首页每日壁纸：从 dailybing 拉当日壁纸，落盘缓存，避免每次打开都重复请求。
 * 双重校验：文件名带「壁纸日期(YYYY-MM-DD)」，metadata 里另记 fetchedAt(系统时间)+日期，
 * 两者都得对得上今天才命中缓存；换天后拉新图并删掉旧日期的图，不留垃圾。
 * 断网/失败时退回目录里最近的一张旧图，首页不因壁纸挂掉而空白。
 */

const SOURCE = 'https://dailybing.com/api/v1/today/zh-cn/FHD';
const DIR = path.join(userDataDir, 'wallpaper-cache');
const META = path.join(DIR, 'wallpaper.json');

interface WallpaperMeta {
  /** 壁纸日期：这张图是哪一天的（YYYY-MM-DD，本地日期） */
  wallpaperDate: string;
  /** 系统时间：拉取落盘的毫秒时间戳，和 wallpaperDate 一起做双重校验 */
  fetchedAt: number;
  /** 图片文件名 */
  file: string;
}

function localDate(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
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

/** 删掉除 keep 之外的所有旧壁纸文件，只保留当天一张 */
function cleanOld(keep: string): void {
  try {
    for (const name of fs.readdirSync(DIR)) {
      if (name === keep || name === path.basename(META)) continue;
      if (!/^bing-\d{4}-\d{2}-\d{2}\.jpg$/i.test(name)) continue;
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
      .filter((n) => /^bing-\d{4}-\d{2}-\d{2}\.jpg$/i.test(n))
      .sort()
      .reverse();
    for (const n of names) {
      if (fs.statSync(path.join(DIR, n)).size > 4096) return n;
    }
  } catch { /* 忽略 */ }
  return '';
}

/**
 * 确保今天有壁纸。命中缓存（日期==今天 且 文件存在 且 metadata 时间合理）直接返回文件名；
 * 否则拉新图、写盘、写 metadata、删旧图。失败退回最近一张旧图，再失败返回空串。
 * 返回的是文件名，调用方用媒体服务的 /wallpaper?file= 拼 URL。
 */
export async function ensureToday(): Promise<string> {
  ensureDir();
  const today = localDate();
  const meta = readMeta();

  // 双重校验：metadata 的壁纸日期 == 今天，且系统时间戳落在今天范围内，文件确实存在且非空
  if (meta && meta.wallpaperDate === today && Number.isFinite(meta.fetchedAt) && meta.fetchedAt > 0) {
    const fetchedDay = (() => {
      const d = new Date(meta.fetchedAt);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    })();
    const file = path.join(DIR, meta.file);
    if (fetchedDay === today && /^bing-\d{4}-\d{2}-\d{2}\.jpg$/i.test(meta.file) && fs.existsSync(file) && fs.statSync(file).size > 4096) {
      return meta.file;
    }
  }

  // 未命中：拉新图
  const bytes = await download(SOURCE);
  const fileName = `bing-${today}.jpg`;
  if (bytes) {
    try {
      // 先写临时文件再原子改名，避免写一半被读到
      const tmp = path.join(DIR, `${fileName}.tmp`);
      fs.writeFileSync(tmp, bytes);
      fs.renameSync(tmp, path.join(DIR, fileName));
      writeMeta({ wallpaperDate: today, fetchedAt: Date.now(), file: fileName });
      cleanOld(fileName);
      return fileName;
    } catch { /* 落盘失败，走兜底 */ }
  }

  // 拉取/落盘失败：退回最近一张旧图（清掉可能残留的 tmp）
  try { const t = path.join(DIR, `${fileName}.tmp`); if (fs.existsSync(t)) fs.unlinkSync(t); } catch { /* 忽略 */ }
  return latestLocal();
}

/** 壁纸文件绝对路径（供媒体服务读取），校验文件名防目录穿越 */
export function filePath(name: string): string {
  if (!/^bing-\d{4}-\d{2}-\d{2}\.jpg$/i.test(name)) return '';
  const target = path.join(DIR, name);
  return fs.existsSync(target) ? target : '';
}
