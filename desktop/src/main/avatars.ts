import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { nativeImage } from 'electron';
import { userDataDir, ensureDir } from './paths';
import { fetchBinary } from './http';

/* 评论头像本地池：
 *  - 冷启动先程序化生成一批纯色渐变头像落盘，保证第一次就有兜底图（不会空/碎图）；
 *  - 评论头像成功加载后回传 cache(url)，curl 下载 → nativeImage 缩到 48×48 → 存盘，
 *    池上限 80，超了按最旧淘汰；
 *  - pool() 返回全部本地头像的 data URL（file:// 在渲染层受限，data URL 最稳）。
 * 头像缩到 48px 足够（界面里就 28px 圆），几十张总体积很小。
 */

const POOL_DIR = path.join(userDataDir, 'avatar-pool');
const MAX_POOL = 80;
const SEED_COUNT = 36;
const THUMB = 48;

// 一组柔和渐变配色，冷启动种子用
const SEED_COLORS: [string, string][] = [
  ['#7F9CF5', '#4C51BF'], ['#F6AD55', '#DD6B20'], ['#68D391', '#2F855A'],
  ['#F687B3', '#B83280'], ['#4FD1C5', '#2C7A7B'], ['#FC8181', '#C53030'],
  ['#B794F4', '#6B46C1'], ['#F6E05E', '#B7791F'], ['#63B3ED', '#2B6CB0'],
  ['#9AE6B4', '#276749'], ['#FBD38D', '#975A16'], ['#D6BCFA', '#553C9A'],
];

function poolDir(): string {
  return ensureDir(POOL_DIR);
}

/** 程序化生成一张圆形渐变头像 SVG（几何脸谱由 index 唯一决定），转 data URL */
function seedSvg(index: number): string {
  const [c1, c2] = SEED_COLORS[index % SEED_COLORS.length];
  // 每个参数用不同质数做模，组合周期远大于 SEED_COUNT，保证 36 张种子互不相同
  const cx = 18 + (index * 7 % 13);       // 脸中心横向位置
  const cy = 15 + (index * 5 % 9);        // 脸中心纵向位置
  const r = 5 + (index * 3 % 4);          // 脸半径
  const smile = 24 + (index * 11 % 13);   // 嘴角弧度
  const tilt = index * 17 % 360;          // 渐变角度
  const rad = (tilt * Math.PI) / 180;
  const x2 = (Math.cos(rad) * 0.5 + 0.5).toFixed(3);
  const y2 = (Math.sin(rad) * 0.5 + 0.5).toFixed(3);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48">
<defs><linearGradient id="g" x1="0" y1="0" x2="${x2}" y2="${y2}"><stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/></linearGradient></defs>
<circle cx="24" cy="24" r="24" fill="url(#g)"/>
<circle cx="${cx}" cy="${cy}" r="${r}" fill="rgba(255,255,255,.9)"/>
<path d="M10 42 Q24 ${smile} 38 42 Z" fill="rgba(255,255,255,.85)"/>
</svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}

/** 冷启动补种子头像到磁盘；已缓存的真实头像不动 */
function ensureSeeds(): void {
  const dir = poolDir();
  const files = fs.readdirSync(dir);
  const seeds = files.filter((f) => f.startsWith('seed-') && f.endsWith('.svg')).length;
  for (let i = seeds; i < SEED_COUNT; i++) {
    try {
      const svg = seedSvg(i).split(',')[1];
      fs.writeFileSync(path.join(dir, `seed-${String(i).padStart(3, '0')}.svg`), Buffer.from(svg, 'base64'));
    } catch {
      // 单个种子写失败不影响其它
    }
  }
}

/** 淘汰最旧的缓存头像，使池内总数不超过上限 */
function trimPool(): void {
  const dir = poolDir();
  const files = fs.readdirSync(dir)
    .filter((f) => f.startsWith('a-') && f.endsWith('.png'))
    .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => a.t - b.t);
  const total = fs.readdirSync(dir).filter((f) => f.endsWith('.png') || f.endsWith('.svg')).length;
  let remove = Math.max(0, total - MAX_POOL);
  for (const item of files) {
    if (remove-- <= 0) break;
    try { fs.unlinkSync(path.join(dir, item.f)); } catch { /* ignore */ }
  }
}

/** 返回本地头像池（data URL 数组），冷启动自动补种子 */
export function all(): string[] {
  ensureSeeds();
  const dir = poolDir();
  const files = fs.readdirSync(dir)
    .filter((f) => f.endsWith('.png') || f.endsWith('.svg'))
    .sort();
  const out: string[] = [];
  for (const f of files) {
    try {
      const buf = fs.readFileSync(path.join(dir, f));
      const mime = f.endsWith('.png') ? 'image/png' : 'image/svg+xml';
      out.push(`data:${mime};base64,${buf.toString('base64')}`);
    } catch { /* ignore */ }
  }
  return out;
}

/** 只接受真正的图片字节（PNG/JPEG/GIF/WEBP/BMP），挡住 CDN 偶尔返回的 HTML 错误页 */
function isImageBuffer(buf: Buffer): boolean {
  if (buf.length < 12) return false;
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  // GIF
  if (buf.subarray(0, 3).toString('ascii') === 'GIF') return true;
  // WEBP: RIFF....WEBP
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return true;
  // BMP
  if (buf[0] === 0x42 && buf[1] === 0x4d) return true;
  return false;
}

/** 缓存一张网络头像：下载 → 缩到 48×48 → 存盘；已缓存过直接复用。返回该图的 data URL。 */
export async function cache(url: string): Promise<string | null> {
  if (!/^https?:\/\//i.test(url || '')) return null;
  const dir = poolDir();
  const key = crypto.createHash('md5').update(url).digest('hex').slice(0, 16);
  const file = path.join(dir, `a-${key}.png`);
  try {
    let buf: Buffer;
    if (fs.existsSync(file)) {
      buf = fs.readFileSync(file);
    } else {
      const raw = await fetchBinary(url, 6000, { referer: 'https://www.hongguoduanju.com/' });
      if (!isImageBuffer(raw)) return null; // 不是图片：不落盘、不进池
      // WebP/GIF 统一转成 PNG 存，保证 data URL mime 与实际字节一致（渲染层按 image/png 用）
      const img = nativeImage.createFromBuffer(raw);
      if (img.isEmpty()) return null;
      const thumb = img.resize({ width: THUMB, height: THUMB, quality: 'good' });
      buf = thumb.toPNG();
      fs.writeFileSync(file, buf);
      trimPool();
    }
    return `data:image/png;base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}
