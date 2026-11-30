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
/** 帝果这类「浏览器才取得到」的图床：本机只探这么久，拿不到就交回渲染层 */
const PROBE_BUDGET = 3200;

interface Entry {
  body: Buffer;
  type: string;
  at: number;
}

const memory = new Map<string, Entry>();
/** 同一个图床连续两次「连响应都没拿到」就熔断 45 秒，别让一屏 24 张图各跑一遍超时 */
const breakers = new Map<string, { fails: number; until: number }>();
/** 正在探测的图床：一屏 24 张图不该同时开 24 条注定超时的连接 */
const probing = new Set<string>();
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

/**
 * 直连取图：先裸取，401/403 再补源站 Referer（图床防盗链两派都有）。
 * probe=true 时不走 curl 兜底 —— curl 每条要多花 3 秒，而探测期只是想知道
 * 「本机这个出口到底通不通」，两个通道都试一遍纯属浪费时间。
 */
async function fetchDirect(url: string, budget: number, referer?: string, probe = false): Promise<Res | null> {
  try {
    return await requestVia(url, {
      headers: { Accept: 'image/*,*/*', ...(referer ? { Referer: referer } : {}) },
      timeout: Math.max(1500, Math.min(budget, 12000)),
      maxBytes: 8 << 20,
      proxy: proxyOf() || undefined,
      fallbackCurl: !probe,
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

/**
 * 只看本地有没有：内存 → 磁盘。不发任何网络请求。
 * 「只能靠浏览器取」的源用它先探一下 —— 有缓存就直出，没有就先 302 再后台补缓存。
 */
export function peekCover(site: string, rawUrl: string): Entry | null {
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
  return null;
}

/**
 * 帝果这类「只认住宅 / 浏览器出口」的图床：给一个很短的探测窗口。
 * 家里宽带有时能过，过了就落盘缓存；过不去立刻收手，交给渲染层去取。
 * 同一时刻只允许一条探测（见 probing），一屏 24 张图不该开 24 条注定超时的连接。
 */
async function probeDirect(
  target: URL,
  referer: string,
  budgetMs = PROBE_BUDGET,
): Promise<{ body: Buffer; type: string } | null> {
  const siteReferer = String(referer || '').trim();
  const edge = Date.now() + Math.max(600, budgetMs);
  for (const candidate of coverVariants(target)) {
    const budget = Math.min(budgetMs, edge - Date.now());
    if (budget < 600) break;
    const res = await fetchDirect(candidate.toString(), budget, undefined, true);
    let body = accept(res);
    /*
     * 补 Referer 只在「拿到响应但不是图」时值得做：那是防盗链的 HTML 反盗链页。
     * 连响应都没有说明出口被掐，补什么头都一样，别再多花一个超时。
     */
    if (!body && res && siteReferer) {
      body = accept(await fetchDirect(candidate.toString(), budget, siteReferer, true));
    }
    if (body) return { body, type: imageType(body) };
  }
  markFail(target.host);
  return null;
}

/**
 * 取一张封面，返回可直接写进响应的字节与类型。
 * budgetMs 是给 <img> 这类同步等待用的：12 秒的默认预算放在请求链路里就是「灰块挂 12 秒」，
 * 路由层会传一个更短的数，超了就先 302 交渲染层。
 */
export async function loadCover(site: string, rawUrl: string, budgetMs?: number): Promise<Entry | null> {
  const cached = peekCover(site, rawUrl);
  if (cached) return cached;
  const url = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) return null;
  const key = `${site}|${url}`;

  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return null;
  }
  // 兜底：本机媒体服务不能当图床（会自己请求自己）
  if (/^(127\.0\.0\.1|localhost|\[::1\])$/i.test(target.hostname)) return null;

  const provider = providerOf(site);
  const totalBudget = budgetMs && budgetMs > 0 ? budgetMs : COVER_BUDGET;
  const deadline = Date.now() + totalBudget;
  const left = () => Math.max(1200, deadline - Date.now());
  const remember = (body: Buffer, type: string): Entry => {
    const entry: Entry = { body, type, at: Date.now() };
    if (memory.size >= MEMORY_MAX) memory.delete(memory.keys().next().value as string);
    memory.set(key, entry);
    writeDisk(url, body);
    return entry;
  };

  /*
   * 帝果这类纯图源：图床（Cloudflare 前置）只认住宅 / 浏览器出口，机房 IP 直接 reset，
   * Node 的 TLS 指纹也常常过不去。给一个很短的探测窗口，能过就省掉中转。
   *
   * 注意这里【不再 return】。以前探测失败直接撂挑子，只剩「302 交渲染层」这一条路 ——
   * 而 <img> 直接取原图没有 Referer、也躲不开防盗链，多数时候拿回来的是 403 的 HTML。
   * WebUI 和手机端一直好好的，就是因为他们走的是后端 /api/sources/{site}/cover。
   * 所以探测失败继续往下：后端转发 → 本机 curl → 最后才 302。
   */
  if (provider && provider.coverDirect && !broken(target.host) && !probing.has(target.host)) {
    probing.add(target.host);
    try {
      /* 探测只占四成预算：剩下的留给后端转发，别一张图把整段预算耗在本机出口上 */
      const probeBudget = Math.max(1200, Math.min(PROBE_BUDGET, Math.round(totalBudget * 0.4)));
      const hit = await probeDirect(target, provider.referer || '', probeBudget);
      if (hit) {
        breakers.delete(target.host);
        return remember(hit.body, hit.type);
      }
    } finally {
      probing.delete(target.host);
    }
  }

  try {
    const body = await backendCover(site, target.toString());
    const decoded = decryptHuangguoCover(body);
    const type = imageType(decoded);
    if (type) {
      /* 后端能出图说明这条路是通的：把探测期记下的失败清掉，别让熔断挡住下一次 */
      breakers.delete(target.host);
      return remember(decoded, type);
    }
  } catch (error) {
    const status = Number((error as { status?: number }).status || 0);
    /* 503：后端明确说这个图床整站取不到（熔断期），本机出口也一样不通，别再占线程 */
    if (status === 503) {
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
 * 这个源的封面取不到时，该不该把原图交给渲染层自己去取。
 * 帝果（coverDirect）的图床只认浏览器 / 住宅出口，本机取不到不等于用户取不到，
 * 所以永远留 302 这条退路；其它源的封面是密文，交给浏览器只会得到一块灰。
 */
export function coverHandsOver(site: string): boolean {
  const provider = providerOf(site);
  return Boolean(provider && provider.coverDirect);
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
