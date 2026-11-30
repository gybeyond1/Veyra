/**
 * 首页顶部的分类清单 —— 每个源固定一份，写死在代码里。
 *
 * 为什么要写死：分类是站点结构的一部分，不是内容，一天也不会变一次。
 * 以前是进页面再去问接口，切个源要等两三秒，"上面空一排、过一会儿才冒出按钮"，
 * 用户体感就是换源很慢 —— 其实慢的是内容，按钮不该跟着一起等。
 *
 * 这里的表只负责「立刻画出来」；真实分类拿到后由主进程补进本地缓存，
 * 两边的结果按 slug 去重合并（静态项在前，保持顺序稳定）。
 *
 * 私密源的 slug 有两种写法：
 *   - 真实 id（剧果的 slug、黄果 AI 的 new/hot/ai-duanju…）→ 直接透传；
 *   - 中文名（帝果这种苹果 CMS，分类 id 是数字且每个镜像都不同）→ 用名字下发，
 *     由源自己按名字换 id。这样换镜像也不会点空。
 */
export interface CategoryOption {
  /** 下发给接口的分类标识；空串表示「全部」 */
  slug: string;
  /** 按钮上显示的文字 */
  name: string;
  /** 红果专用：短剧 / 漫剧是 type 维度，不是 slug 维度 */
  type?: 'short' | 'comic';
}

export const FIXED_CATEGORIES: Record<string, CategoryOption[]> = {
  // 红果只有两档内容形态，题材是第二维，由接口补进来
  hongguo: [
    { slug: '', name: '全部' },
    { slug: '', name: '短剧', type: 'short' },
    { slug: '', name: '漫剧', type: 'comic' },
  ],
  huangju: [
    { slug: '', name: '全部' },
    { slug: 'new', name: '最新' },
  ],
  jinguoduanju: [
    { slug: '', name: '全部' },
    { slug: 'latest', name: '最新' },
    { slug: 'heat', name: '最热' },
  ],
  cloudfront: [{ slug: '', name: '全部' }],
  huangguoai: [
    { slug: '', name: '全部' },
    { slug: 'new', name: '最新' },
    { slug: 'hot', name: '热门榜' },
    { slug: 'ai-duanju', name: 'AI 短剧' },
    { slug: 'ai-manju', name: 'AI 漫剧' },
  ],
  dsd: [
    { slug: '', name: '全部' },
    { slug: '独家精选', name: '独家精选' },
    { slug: '中文字幕', name: '中文字幕' },
    { slug: '无码破解', name: '无码破解' },
  ],
};

export function fixedCategories(source: string): CategoryOption[] {
  return FIXED_CATEGORIES[source] || [{ slug: '', name: '全部' }];
}

/**
 * 合并：静态项保序在前，接口多出来的追加在后。
 * 以「名称」去重 —— 帝果这类源的静态项是用中文名当标识的，
 * 接口回来的是数字 id，按 slug 去重会变成下拉里两个「独家精选」。
 */
export function mergeCategories(fixed: CategoryOption[], extra: CategoryOption[]): CategoryOption[] {
  const out = fixed.slice();
  const seen = new Set(fixed.map((item) => `${item.type || ''}|${item.name}`));
  for (const item of extra) {
    if (!item || !item.name) continue;
    const key = `${item.type || ''}|${item.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}
