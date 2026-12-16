import type { DanmakuItem } from '@shared/types';

/* 弹幕调度引擎：纯函数，无 React/IO 依赖，可独立单测。
 * 设计要点（对齐 B 站）：
 *  1. 轨道按「绝对时间轴」预计算：同轨道相邻弹幕间隔 >= 前一条占屏时长，永不重叠；
 *     所有轨道都忙时丢弃该条，宁可少显示也不叠成一坨。
 *  2. 每条弹幕 animationDelay 在首次进入画面时固定（born），不随 playTime 变化，
 *     否则 CSS 动画会被改 delay 变成倍速/错位。拖动进度条时由调用方清空 bornMap 重新计算。
 *  3. 重复 >=3 条的相同文本聚合成 B 站式置顶悬停弹幕（随机色、停留后淡出）。
 */

export const FLY_SEC = 9;          // 一条弹幕飘过屏幕的时长
export const LEAD_SEC = 0.4;       // 提前挂载秒数
export const LANE_COUNT = 10;      // 顶部区域轨道数
export const REPEAT_MIN = 3;       // 重复几条算刷屏
export const PIN_HOLD_SEC = 2.6;   // 置顶弹幕停留秒数

/** 一条弹幕占用轨道的秒数：文字越多占屏越宽，占用越久（上限略小于飞屏时长） */
export function occupySec(text: string): number {
  // 按估算文字宽算尾巴进屏时长（恒速近似：屏宽/9s，字宽约 22px/字、
  // 参考屏宽 1280）：长弹幕占轨更久，后车不追尾（CommentCoreLibrary #77）。
  const chars = Math.max(1, Array.from(text).length);
  return Math.min(FLY_SEC * 0.92, ((chars * 22 + 36) / 1280) * FLY_SEC);
}

export interface LanePlan {
  lane: Map<string, number>;   // id -> 轨道序号
  dropped: Set<string>;        // 轨道全忙被丢弃的 id（不显示，避免重叠）
}

/** 基于绝对时间轴预计算轨道分配；全忙则丢弃。同轨道弹幕永不重叠。 */
export function planLanes(items: DanmakuItem[]): LanePlan {
  const sorted = [...items].sort((a, b) => a.timeMS - b.timeMS);
  const freeAt = new Array<number>(LANE_COUNT).fill(-Infinity);
  const activeExitAt: number[] = [];
  const MAX_ON_SCREEN = LANE_COUNT * 3; // 同屏上限，超了丢弃不叠
  const lane = new Map<string, number>();
  const dropped = new Set<string>();
  for (const d of sorted) {
    if (!d || !d.id) continue;
    const a = d.timeMS / 1000;
    let pick = -1;
    for (let i = 0; i < LANE_COUNT; i++) {
      if (freeAt[i] <= a) { pick = i; break; }
    }
    while (activeExitAt.length && activeExitAt[0] <= a) activeExitAt.shift();
    if (pick < 0 || activeExitAt.length >= MAX_ON_SCREEN) { dropped.add(d.id); continue; } // 全忙/超上限：丢弃，不硬塞
    activeExitAt.push(a + FLY_SEC);
    activeExitAt.sort((x, y) => x - y);
    freeAt[pick] = a + occupySec(d.text || '');
    lane.set(d.id, pick);
  }
  return { lane, dropped };
}

export interface VisibleItem {
  d: DanmakuItem;
  born: number;
  lane: number;
  delay: number;
}

/** 挑出当前在屏幕上的滚动弹幕；born 首次进入时固定，delay 不再随 playTime 变。 */
export function visibleScroll(
  items: DanmakuItem[],
  plan: LanePlan,
  bornMap: Map<string, number>,
  playTime: number,
): VisibleItem[] {
  const out: VisibleItem[] = [];
  const lo = playTime - FLY_SEC - 0.3;
  const hi = playTime + LEAD_SEC;
  for (const d of items) {
    if (!d || plan.dropped.has(d.id)) continue;
    const lane = plan.lane.get(d.id);
    if (lane === undefined) continue;
    const appear = d.timeMS / 1000;
    if (appear < lo || appear > hi) continue;
    let born = bornMap.get(d.id);
    if (born === undefined) { born = playTime; bornMap.set(d.id, born); }
    out.push({ d, born, lane, delay: appear - born });
  }
  return out;
}

/** 当前窗口内重复 >= min 的文本（按重复次数降序），供置顶弹幕使用。 */
export function repeatTexts(
  items: DanmakuItem[],
  playTime: number,
  windowSec: number,
  min: number,
): { text: string; count: number }[] {
  const lo = playTime - windowSec;
  const hi = playTime + LEAD_SEC;
  const cnt = new Map<string, number>();
  for (const d of items) {
    if (!d) continue;
    const a = d.timeMS / 1000;
    if (a >= lo && a <= hi) cnt.set(d.text, (cnt.get(d.text) || 0) + 1);
  }
  return [...cnt.entries()]
    .filter(([, c]) => c >= min)
    .map(([text, count]) => ({ text, count }))
    .sort((a, b) => b.count - a.count);
}

const PIN_COLORS = ['#ff4d6d', '#ffd166', '#4dd4ac', '#5ab0ff', '#c77dff', '#ff9f43', '#3ddc97', '#ff6fb5'];

/** 稳定随机色：同一文本同色，不同文本大概率不同色 */
export function pinColor(text: string): string {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) >>> 0;
  return PIN_COLORS[h % PIN_COLORS.length];
}
