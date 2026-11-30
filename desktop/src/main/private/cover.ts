import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { userDataDir } from '../paths';
import { coverVariants, decryptHuangguoCover, imageType, requestVia, type Res } from './http';
import { providerOf } from './registry';
import { readSettings } from '../store';
import { backendCover } from '../remote-site';

/**
 * 私密封面的取图链路 —— 与手机端 DualContentRepository.coverData 同一套判定。
 *
 * 顺序：
 *   · 帝果（coverDirect）：图床只认住宅出口，手机/本机能直连就先直连，省掉后端中转；
 *   · 其余源：后端 /api/sources/{site}/cover 优先 —— 黄果旧版/黄果 AI 的封面是密文，
 *     服务端有解密 + 补头逻辑，本机拿原始字节只会得到灰块；
 *   · 后端取不到（非 503）时用 redirect=1 走本机直连：同一张图，出口换成用户自己的网络就拿到了；
 *   · 503 = 后端判定这个图床整站不通（已经在熔断期），本机出口一样不通，立刻放弃。
 *
 * 结果落盘缓存（150MB 上限），下次滚动/重启都不再走网络。
 */

const COVER_LIMIT = 150 * 1024 * 1024;
const MEMORY_MAX = 240;
const MEMORY_TTL = 10 * 60 * 1000;
/** 单张封面的总预算：多条链路串起来也不该超过这个数。
 *  12 秒是给「Node 探测 3s + curl 兜底 6s」留够余量 —— 帝果这类站 Node 必然超时，
 *  预算太紧就会在 curl 还没回来时被截断，表现就是「封面永远是灰的」。 */
const COVER_BUDGET = 12000;

interface Entry {
  body: Buffer;
  type: string;
  at: number;
}

const memory = new Map<string, Entry>();
/** 同一个图床连续两次「连响应都没拿到」就熔断 45 秒，别让一屏 24 张图各跑一遍超时 */
const breakers = new Map<string, { fails: number; until: number }>();
const BREAKER_AFTER = 2;
const BREAKER_MS = 45 * 1000;

function coverDir(): string {
  const dir = path.join(userDataDir, 'private', 'covers');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function diskPath(url: string): string {
  const name = crypto.createHash('sha256').update(`cover:${url}`).digest('hex').slice(0, 32);
  return path.join(coverDir(), `${name}.img`);
}

function readDisk(url: string): Entry | null {
  try {
    const file = diskPath(url);
    const stat = fs.statSync(file);
    if (Date.now() - stat.mtimeMs > 30 * 24 * 3600 * 1000) return null;
    const body = fs.readFileSync(file);
    const type = imageType(body);
    if (!type) {
      // 老缓存里可能躺着以前存下的破图（乱码头），认不出来就丢掉重取
      try {
        fs.unlinkSync(file);
      } catch {
        /* 删不掉下次也会跳过 */
      }
      return null;
    }
    return { body, type, at: Date.now() };
  } catch {
    return null;
  }
}

function writeDisk(url: string, body: Buffer): void {
  try {
    fs.writeFileSync(diskPath(url), body);
    trim();
  } catch {
    /* 写不进去不影响这次显示 */
  }
}

function trim(): void {
  try {
    const dir = coverDir();
    const files = fs.readdirSync(dir).map((name) => path.join(dir, name));
    let total = 0;
    const rows = files.map((file) => {
      const stat = fs.statSync(file);
      total += stat.size;
      return { file, size: stat.size, at: stat.mtimeMs };
    });
    if (total <= COVER_LIMIT) return;
    rows.sort((a, b) => a.at - b.at);
    for (const row of rows) {
      if (total <= COVER_LIMIT) break;
      try {
        fs.unlinkSync(row.file);
        total -= row.size;
      } catch {
        /* 正在被读就跳过 */
      }
    }
  } catch {
    /* 清理失败无所谓 */
  }
}

function proxyOf(): string {
  const settings = readSettings();
  return settings.proxyMode === 2 ? String(settings.proxy || '').trim() : '';
}

function broken(host: string): boolean {
  const hit = breakers.get(host);
  return Boolean(hit && hit.until > Date.now());
}

function markFail(host: string): void {
  const fails = (breakers.get(host)?.fails || 0) + 1;
  breakers.set(host, fails >= BREAKER_AFTER ? { fails: 0, until: Date.now() + BREAKER_MS } : { fails, until: 0 });
}

/** 直连取图：先裸取，401/403 再补源站 Referer（图床防盗链两派都有） */
async function fetchDirect(url: string, budget: number, referer?: string): Promise<Res | null> {
  try {
    return await requestVia(url, {
      headers: { Accept: 'image/*,*/*', ...(referer ? { Referer: referer } : {}) },
      timeout: Math.max(1500, Math.min(budget, 12000)),
      maxBytes: 8 << 20,
      proxy: proxyOf() || undefined,
    });
  } catch {
    return null;
  }
}

function accept(res: Res | null): Buffer | null {
  if (!res || res.status < 200 || res.status >= 300) return null;
  const body = decryptHuangguoCover(res.body);
  return imageType(body) ? body : null;
}

/** 取一张封面，返回可直接写进响应的字节与类型 */
export async function loadCover(site: string, rawUrl: string): Promise<Entry | null> {
  const url = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) return null;
  const key = `${site}|${url}`;
  const hit = memory.get(key);
  if (hit && Date.now() - hit.at < MEMORY_TTL) return hit;
  const disk = readDisk(url);
  if (disk) {
    if (memory.size >= MEMORY_MAX) memory.delete(memory.keys().next().value as string);
    memory.set(key, disk);
    return disk;
  }

  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return null;
  }
  // 兜底：本机媒体服务不能当图床（会自己请求自己）
  if (/^(127\.0\.0\.1|localhost|\[::1\])$/i.test(target.hostname)) return null;

  const provider = providerOf(site);
  const deadline = Date.now() + COVER_BUDGET;
  const left = () => Math.max(1200, deadline - Date.now());
  const remember = (body: Buffer, type: string): Entry => {
    const entry: Entry = { body, type, at: Date.now() };
    if (memory.size >= MEMORY_MAX) memory.delete(memory.keys().next().value as string);
    memory.set(key, entry);
    writeDisk(url, body);
    return entry;
  };

  /* 帝果这类纯图源：本机直连优先，省掉「本机 → 后端 → 源站 → 后端 → 本机」一整圈 */
  if (provider && provider.coverDirect) {
    for (const candidate of coverVariants(target)) {
      const res = await fetchDirect(candidate.toString(), left());
      const body = accept(res);
      if (body) return remember(body, imageType(body));
    }
    /*
     * 图床防盗链认站点 Referer 的那一派：裸取会返回 200 的 HTML 反盗链页
     * （状态码是好的，内容不是图），补上站点主页再试一轮。
     * 以前这里补的是图床自己的 origin，等于没补。
     */
    const siteReferer = String(provider.referer || '').trim();
    if (siteReferer) {
      for (const candidate of coverVariants(target)) {
        const res = await fetchDirect(candidate.toString(), left(), siteReferer);
        const body = accept(res);
        if (body) return remember(body, imageType(body));
      }
    }
  }

  try {
    const body = await backendCover(site, target.toString());
    const decoded = decryptHuangguoCover(body);
    const type = imageType(decoded);
    if (type) return remember(decoded, type);
  } catch (error) {
    const status = Number((error as { status?: number }).status || 0);
    /* 503：后端明确说这个图床整站取不到（熔断期），本机出口也一样不通，别再占线程 */
    if (status === 503 && !(provider && provider.coverDirect)) {
      markFail(target.host);
      return null;
    }
  }

  /*
   * 后端拿不到：让本机自己取，同一张图换个出口往往就有了。
   * 预算可能已经被前面的直连探测吃掉（帝果的 Node 通道必然先超时一次），
   * 所以第一个候选（原图）不再看 deadline —— 至少给它一次机会，
   * 否则表现就是「后端 302 了、本机也没试，一张图永远灰着」。
   */
  const variants = coverVariants(target);
  for (let index = 0; index < variants.length; index += 1) {
    const candidate = variants[index];
    if (index > 0 && left() <= 1500) break;
    const host = candidate.host;
    if (broken(host)) continue;
    const budget = index === 0 ? Math.max(left(), 5000) : left();
    let res = await fetchDirect(candidate.toString(), budget);
    if (res && (res.status === 401 || res.status === 403)) {
      // 先补站点主页（防盗链最常见的规则），没有站点才补图床自己的 origin
      res = await fetchDirect(candidate.toString(), budget, provider?.referer || `${candidate.origin}/`);
    }
    const body = accept(res);
    if (body) {
      breakers.delete(host);
      return remember(body, imageType(body));
    }
    /* 只有「连响应都没拿到」才算整个图床不通；404/410 是这张图没了 */
    if (!res) markFail(host);
  }
  return null;
}

/** 这个图床是不是正处于熔断期（整站不通）：用来决定「交给浏览器去取」还是直接放弃 */
export function coverHostBroken(rawUrl: string): boolean {
  try {
    return broken(new URL(rawUrl).host);
  } catch {
    return false;
  }
}

/**
 * 列表里的 cover 已经是本机代理地址（/cover/{site}?url=…），预热要回到源站原图，
 * 否则媒体服务会自己请求自己 —— 每层还会再套一层，直到把栈和端口都占满。
 */
function sourceOf(cover: string): string {
  const hit = /[?&]url=([^&]+)/.exec(cover);
  if (!hit) return cover;
  try {
    return decodeURIComponent(hit[1]);
  } catch {
    return cover;
  }
}

/** 启动后预热首屏封面：列表里前几张先取回来，用户滚到时就是内存命中 */
export function warmCovers(site: string, items: { cover?: string }[], limit = 9): void {
  const urls: string[] = [];
  for (const item of items || []) {
    if (urls.length >= limit) break;
    const url = sourceOf(String((item && item.cover) || ''));
    // 环回地址一律不预热：那是本机媒体服务，不是图床
    if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|$)/i.test(url)) continue;
    if (/^https?:/i.test(url) && !urls.includes(url)) urls.push(url);
  }
  if (!urls.length) return;
  let index = 0;
  const step = () => {
    if (index >= urls.length) return;
    const url = urls[index++];
    loadCover(site, url)
      .catch(() => undefined)
      .then(() => setTimeout(step, 120));
  };
  for (let lane = 0; lane < 3; lane += 1) setTimeout(step, 400 + lane * 160);
}
