/**
 * 封面记忆：按「剧名 + id」记住列表里验证过能显示的那张封面。
 *
 * 背景和手机端 titleCovers 完全一样：本地 v5 取址链在详情/历史接口里带回的 cover
 * 常是「非空但加载不出来」的坏 URL（签名过期 / 占位路径）。列表卡片（首页、分类、
 * 搜索）里的封面来自另一条链，是能显示的。进详情、看历史、点收藏时，一律优先用
 * 这里记住的那张好封面，坏 URL 只能垫底。
 *
 * 这一层是最后一道保险：详情/历史接口返回坏链时，至少还有用户当初在列表里
 * 点进来时看到的那张好封面。封面本身直连原始 URL，不经过任何代理。
 */

const KEY = 'veyra.titleCovers.v1';

/**
 * HEIC 签名封面归一化（与 Pad/手机 normalizeCoverUrl 同规则）：详情/收藏里存的
 * reading-sign…~tplv-noop.heic 带时效签名、Chromium 解不了，换成站内列表的
 * byteimg JPEG 模板。存量坏 URL 靠渲染时归一化自愈。
 */
export function normalizeCoverUrl(url: string): string {
  const text = String(url || '');
  const m = text.match(/^https:\/\/(p\d+)-reading-sign\.fqnovelpic\.com(\/.*)$/);
  if (!m) return text;
  const path = m[2].split('?')[0].replace(/~tplv-[^/]*$/, '~tplv-shrink:640:0.image');
  return 'https://' + m[1] + '-novel.byteimg.com' + path;
}
const MAX = 500;

type MapT = Record<string, string>;

let cache: MapT | null = null;

function load(): MapT {
  if (cache) return cache;
  try {
    cache = JSON.parse(localStorage.getItem(KEY) || '{}') as MapT;
    if (!cache || typeof cache !== 'object' || Array.isArray(cache)) cache = {};
  } catch {
    cache = {};
  }
  return cache;
}

function persist(): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(cache || {}));
  } catch {
    /* 超出配额就算了，不影响显示 */
  }
}

function keyOf(title: string, id?: string): string {
  // 剧名为主键；id 只作为同剧不同季的辅助区分，但优先按剧名命中（和手机端一致）
  return String(title || '').trim() || (id ? `id:${id}` : '');
}

/**
 * 归一化封面地址：只存站外原始 URL。
 * 兼容历史遗留的本机代理地址（http://127.0.0.1:<随机port>/cover/hongguo?url=…）——
 * port 每次启动都变，直接存进 localStorage 重启后就废了，这里解出里面的原始地址。
 */
function toOriginal(cover: string): string {
  const value = String(cover || '');
  try {
    if (/\/cover\//i.test(value)) {
      const u = new URL(value, window.location.href);
      const inner = u.searchParams.get('url');
      if (inner && /^https?:\/\//i.test(inner)) return inner;
    }
  } catch {
    /* 解析失败就按原值处理 */
  }
  // 本机代理地址（可能是别的形态）不存
  if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(value)) return '';
  return /^https?:\/\//i.test(value) ? value : '';
}

/** 记住一张好封面（列表卡片进来时调用）。已记下的好值不覆盖；失效的本机地址会被纠正。 */
export function rememberCover(title: string, cover: string, id?: string): void {
  const original = normalizeCoverUrl(toOriginal(cover));
  if (!original) return;
  const map = load();
  const key = keyOf(title, id);
  if (!key) return;
  const existing = map[key];
  // 旧值是本机代理地址（重启失效）或 HEIC 签名图 → 用新的可靠地址纠正
  if (existing && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(existing)
    && !(existing.indexOf('.heic') >= 0 && original.indexOf('.heic') < 0)) return;
  map[key] = original;
  if (Object.keys(map).length > MAX) delete map[Object.keys(map)[0]];
  persist();
}

/** 取记住的好封面（恒为站外原始地址，可直连显示）。 */
export function rememberedCover(title: string, id?: string): string {
  const map = load();
  const hit = map[keyOf(title, id)] || (id ? map[`id:${id}`] : '') || '';
  // 兜底：绝不让失效的本机代理地址流出去；HEIC 签名图归一化成 JPEG 模板
  if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(hit)) return '';
  return normalizeCoverUrl(hit);
}

/**
 * 统一封底：给一张 cover，返回「记住的好封面 > 自己 > 空」。
 * 只要这张剧在列表里露过脸，历史/详情就不会是灰块。
 */
export function pickCover(cover: string, title: string, id?: string): string {
  // catalog 给的封面（红果已走本机代理转 JPEG）优先 —— 它是当前这次解析的最新地址。
  // 记忆里的原始 URL 只在传入为空时兜底；注意原始 URL 是 HEIC，浏览器直接显示不出来，
  // 所以兜底值仍应优先用传入的代理地址，别让记忆把能显示的地址顶掉。
  const given = normalizeCoverUrl(String(cover || ''));
  return given || rememberedCover(title, id) || '';
}
