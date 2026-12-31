import fs from 'node:fs';
import path from 'node:path';
import type { ReservationItem } from '../shared/types';
import { requestJson } from './http';
import { session } from './session';
import { serverModules } from './server-modules';
import { userDataDir } from './paths';

/**
 * 剧集预约本地化（370）：预约数据仍是账号级、存后端四端同步，
 * 但「排期刷新 + 上线检测」改由本机做，不再依赖后端检测：
 *  - 打开软件 / 进预约页时，距上次核对（scheduleCheckedAt）>6h 的
 *    待上线预约，先本地 multi-detail（book_id+book_type=2）刷新
 *    schedulePublishTime（渠道 JSON 取 8662）/subInfo/subscribeNum；
 *  - 预计时间已到（或排期未知且核对已过期）→ 本地查分集
 *    （episodeVids 同详情链），有可播分集才确认上线写 availableAt；
 *  - 结果回写后端（add 透传合并），其它端同步看到；
 *  - 后端 check 只作补充（私密源、换 id 标题命中等本地覆盖不到的），
 *    后端挂了本地结果照常返回。提醒仍是确认制：气泡展示后 ack
 *    写 notifiedAt，确认前每次 check 都重复返回、角标不清。
 */

const RECHECK_MS = 3 * 24 * 3600 * 1000; // 377 每3天核对排期
const DUE_RETRY_MS = 5 * 60 * 1000; // 到点未上线5分钟后重试一次

function cacheFile(): string {
  return path.join(userDataDir, 'reservations-cache.json');
}

function readCache(): ReservationItem[] {
  try {
    const raw = JSON.parse(fs.readFileSync(cacheFile(), 'utf8')) as { items?: unknown };
    return Array.isArray(raw?.items) ? (raw.items as ReservationItem[]) : [];
  } catch {
    return [];
  }
}

function writeCache(items: ReservationItem[]): void {
  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(cacheFile(), JSON.stringify({ at: Date.now(), items }));
  } catch {
    /* 缓存写不进去不影响主流程 */
  }
}

function normalize(raw: any): ReservationItem | null {
  if (!raw || !raw.id) return null;
  return {
    id: String(raw.id),
    source: String(raw.source || 'hongguo'),
    title: String(raw.title || ''),
    cover: raw.cover ? String(raw.cover) : '',
    addedAt: Number(raw.addedAt) || 0,
    notifiedAt: Number(raw.notifiedAt) || 0,
    availableAt: Number(raw.availableAt) || 0,
    seasonIndex: Number(raw.seasonIndex) || 0,
    albumId: raw.albumId != null ? String(raw.albumId) : '',
    episodeLabel: raw.episodeLabel ? String(raw.episodeLabel) : '',
    schedulePublishTime: Number(raw.schedulePublishTime) || 0,
    subInfo: raw.subInfo ? String(raw.subInfo) : '',
    subscribeNum: Number(raw.subscribeNum) || 0,
    scheduleCheckedAt: Number(raw.scheduleCheckedAt) || 0,
    downloadStatus: raw.downloadStatus ? String(raw.downloadStatus) : '',
    downloadTarget: raw.downloadTarget && typeof raw.downloadTarget === 'object'
      ? raw.downloadTarget : null,
    downloadMergeAfter: !!raw.downloadMergeAfter,
    downloadDeleteAfterMerge: !!raw.downloadDeleteAfterMerge,
    downloadError: raw.downloadError ? String(raw.downloadError) : '',
  };
}

function keyOf(item: ReservationItem): string {
  return `${item.source || 'hongguo'}|${item.id}`;
}

function online(): { server: string; token: string } | null {
  const current = session();
  if (!current?.server || !current?.token) return null;
  return { server: current.server, token: current.token };
}

/** 拉账号预约表；后端不可达时退回本机缓存，本地检测照常跑。 */
async function fetchItems(): Promise<{ items: ReservationItem[]; fromBackend: boolean }> {
  const conn = online();
  if (conn) {
    try {
      const data = await requestJson<{ items?: unknown[] }>(conn.server, '/api/reservations', {
        token: conn.token, timeoutMs: 10000,
      });
      const items = (Array.isArray(data?.items) ? data.items : [])
        .map(normalize).filter(Boolean) as ReservationItem[];
      // 本机核对结果可能比后端新（回写失败过）：checkedAt/availableAt 取新者，
      // 别让后端旧表把本地已确认的上线/排期冲掉。
      const cached = new Map(readCache().map((it) => [keyOf(it), it]));
      for (const item of items) {
        const local = cached.get(keyOf(item));
        if (!local) continue;
        if ((local.scheduleCheckedAt || 0) > (item.scheduleCheckedAt || 0)) {
          item.schedulePublishTime = local.schedulePublishTime || item.schedulePublishTime;
          item.subInfo = local.subInfo || item.subInfo;
          item.subscribeNum = local.subscribeNum || item.subscribeNum;
          item.scheduleCheckedAt = local.scheduleCheckedAt;
        }
        if ((local.availableAt || 0) > 0 && !(item.availableAt || 0)) {
          item.availableAt = local.availableAt;
        }
        if ((local.notifiedAt || 0) > 0 && !(item.notifiedAt || 0)) {
          item.notifiedAt = local.notifiedAt;
        }
      }
      writeCache(items);
      return { items, fromBackend: true };
    } catch {
      /* 落到缓存 */
    }
  }
  // 无会话（未登录/已退出）不回缓存，免得上个账号的预约串出来；
  // 有会话但后端不可达才用缓存跑本地检测
  return { items: conn ? readCache() : [], fromBackend: false };
}

/** 把本地核对结果回写后端（add 合并透传）；失败静默，本地缓存已留底。 */
async function pushItem(item: ReservationItem): Promise<void> {
  const conn = online();
  if (!conn) return;
  try {
    await requestJson(conn.server, '/api/reservations', {
      method: 'POST', token: conn.token, timeoutMs: 10000,
      body: {
        id: item.id, source: item.source || 'hongguo',
        title: item.title || '', cover: item.cover || '',
        seasonIndex: Number(item.seasonIndex) || 0,
        albumId: item.albumId || '',
        episodeLabel: item.episodeLabel || '',
        schedulePublishTime: Number(item.schedulePublishTime) || 0,
        subInfo: item.subInfo || '',
        subscribeNum: Number(item.subscribeNum) || 0,
        scheduleCheckedAt: Number(item.scheduleCheckedAt) || 0,
        availableAt: Number(item.availableAt) || 0,
      },
    });
  } catch {
    /* 下次核对/拉表时靠本地缓存合并，不丢 */
  }
}

function isAvailable(item: ReservationItem): boolean {
  return Number(item.availableAt) > 0 || Number(item.notifiedAt) > 0;
}

/** 本地查分集确认：有数字 vid 才算真上线（预览令牌不算）。 */
async function confirmEpisodes(id: string): Promise<boolean> {
  try {
    const local = await serverModules().local.episodeVids(id);
    const vids: unknown[] = Array.isArray(local?.vids) ? local.vids : [];
    return vids.some((v) => /^\d{1,30}$/.test(String(v)) && /[1-9]/.test(String(v)));
  } catch {
    return false;
  }
}

let inflight: Promise<ReservationItem[]> | null = null;

/**
 * 本地核对一轮（单飞）：刷新过期排期 + 到点查分集。
 * 返回核对后的全表。无待核对项时直接返回，不打上游。
 */
export function reconcile(): Promise<ReservationItem[]> {
  if (inflight) return inflight;
  inflight = (async () => {
    const { items } = await fetchItems();
    const now = Date.now();
    // 375 本地检测联动：已上线且挂着预约下载的，通知后端立即下发
    // 并取消该剧每小时检测（后端幂等，重复通知不重复下发）
    const notifyAvailable = async (list: ReservationItem[]) => {
      const conn = online();
      if (!conn) return;
      await Promise.all(list
        .filter((it) => isAvailable(it) && it.downloadStatus === 'pending')
        .map((it) => requestJson(conn.server, '/api/reservations/available', {
          method: 'POST', token: conn.token, timeoutMs: 15000,
          body: { id: it.id, source: it.source || 'hongguo' },
        }).catch(() => undefined)));
    };
    const pending = items.filter((it) => (it.source || 'hongguo') === 'hongguo' && !isAvailable(it));
    if (!pending.length) { await notifyAvailable(items); return items; }

    const stale = pending.filter((it) => now - (Number(it.scheduleCheckedAt) || 0) > RECHECK_MS);
    const changed = new Set<string>();

    // 1) 过期核对：multi-detail 批量刷新排期（未到点的才需要刷；
    //    已到点的直接查分集，不必先刷排期）
    const needSchedule = stale; // 3天到期先核对新排期（提前/延迟）
    if (needSchedule.length) {
      try {
        const info: Map<string, any> = await serverModules().local.scheduleInfo(
          needSchedule.map((it) => it.id),
        );
        for (const item of needSchedule) {
          const got = info?.get?.(item.id);
          // multi-detail 没回这条（整批失败/上游无此 id）：不推进
          // checkedAt，下次打开再试，别把一次失败冻成 6h 不核对
          if (!got) continue;
          item.scheduleCheckedAt = now;
          changed.add(keyOf(item));
          if (Number(got.schedulePublishTime) > 0) {
            item.schedulePublishTime = Number(got.schedulePublishTime);
          }
          if (got.subInfo) item.subInfo = String(got.subInfo);
          if (Number(got.subscribeNum) > 0) item.subscribeNum = Number(got.subscribeNum);
        }
      } catch {
        /* 刷新失败保持旧排期；checkedAt 不推进，下次打开再试 */
      }
    }

    // 2) 到点（排期已过且上次核对在排期之前，或核对已过期）/ 排期未知
    //    且核对过期 → 本地查分集确认。查不到分集就把 checkedAt 推到
    //    现在，6h 后再查，不每次打开都打上游。
    const due = pending.filter((it) => {
      const sched = Number(it.schedulePublishTime) || 0;
      const checked = Number(it.scheduleCheckedAt) || 0;
      if (sched > 0) return sched <= now && (checked < sched || (checked < sched + DUE_RETRY_MS && now >= checked + DUE_RETRY_MS) || now - checked > RECHECK_MS);
      return now - checked > RECHECK_MS;
    });
    for (const item of due) {
      const ok = await confirmEpisodes(item.id);
      item.scheduleCheckedAt = Date.now();
      changed.add(keyOf(item));
      if (ok && !item.availableAt) item.availableAt = Date.now();
    }

    if (changed.size) {
      writeCache(items);
      await Promise.all(items.filter((it) => changed.has(keyOf(it))).map(pushItem));
    }
    await notifyAvailable(items);
    return items;
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

export async function listReservations(): Promise<{ items: ReservationItem[] }> {
  try {
    return { items: await reconcile() };
  } catch {
    return { items: readCache() };
  }
}

export async function checkReservations(): Promise<{ available: ReservationItem[] }> {
  let items: ReservationItem[] = [];
  try {
    items = await reconcile();
  } catch {
    items = readCache();
  }
  const available = new Map<string, ReservationItem>();
  for (const item of items) {
    if (Number(item.availableAt) > 0 && !(Number(item.notifiedAt) > 0)) {
      available.set(keyOf(item), item);
    }
  }
  // 后端补充：私密源预约、换 id 标题命中等本地覆盖不到的；
  // 后端不可达不影响本地结果（本地为主）。
  const conn = online();
  if (conn) {
    try {
      const data = await requestJson<{ available?: unknown[] }>(
        conn.server, '/api/reservations/check',
        { method: 'POST', token: conn.token, body: {}, timeoutMs: 30000 },
      );
      for (const raw of Array.isArray(data?.available) ? data.available : []) {
        const item = normalize(raw);
        if (item && !available.has(keyOf(item))) available.set(keyOf(item), item);
      }
    } catch {
      /* 本地结果照常 */
    }
  }
  return { available: [...available.values()] };
}

export async function addReservation(payload: {
  id: string; source?: string; title?: string; cover?: string;
  seasonIndex?: number; albumId?: string; episodeLabel?: string;
  schedulePublishTime?: number; subInfo?: string; subscribeNum?: number;
  scheduleCheckedAt?: number; availableAt?: number;
}): Promise<{ ok: boolean }> {
  if (!payload?.id) return { ok: false };
  const item = normalize({
    ...payload,
    source: payload.source || 'hongguo',
    // 新预约当下排期刚从搜索拿到，记一次核对时间，6h 内不重复刷
    scheduleCheckedAt: Number(payload.scheduleCheckedAt) || Date.now(),
  });
  if (!item) return { ok: false };
  const conn = online();
  if (!conn) return { ok: false };
  try {
    await requestJson(conn.server, '/api/reservations', {
      method: 'POST', token: conn.token,
      body: {
        id: item.id, source: item.source, title: item.title, cover: item.cover,
        seasonIndex: item.seasonIndex, albumId: item.albumId,
        episodeLabel: item.episodeLabel,
        schedulePublishTime: item.schedulePublishTime,
        subInfo: item.subInfo, subscribeNum: item.subscribeNum,
        scheduleCheckedAt: item.scheduleCheckedAt,
        availableAt: item.availableAt,
      },
    });
    const cached = readCache().filter((it) => keyOf(it) !== keyOf(item));
    cached.unshift({ ...item, addedAt: item.addedAt || Date.now() });
    writeCache(cached);
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

export async function removeReservation(payload: {
  id: string; source?: string;
}): Promise<{ ok: boolean }> {
  if (!payload?.id) return { ok: false };
  const conn = online();
  if (!conn) return { ok: false };
  try {
    const q = '/api/reservations?id=' + encodeURIComponent(String(payload.id))
      + '&source=' + encodeURIComponent(payload.source || 'hongguo');
    await requestJson(conn.server, q, { method: 'DELETE', token: conn.token });
    writeCache(readCache().filter(
      (it) => keyOf(it) !== `${payload.source || 'hongguo'}|${payload.id}`,
    ));
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

/** 确认制 ack：气泡展示后后端写 notifiedAt；本地缓存同步标记，
 *  后端一时不可达时本地也不再重复弹（下次拉表合并取新者）。 */
export async function ackReservations(payload: {
  items?: { id: string; source?: string }[];
}): Promise<{ ok: boolean }> {
  const items = (Array.isArray(payload?.items) ? payload.items : [])
    .filter((item) => item && item.id)
    .map((item) => ({ id: String(item.id), source: item.source || 'hongguo' }));
  if (!items.length) return { ok: false };
  const keys = new Set(items.map((it) => `${it.source}|${it.id}`));
  const cached = readCache();
  let touched = false;
  for (const item of cached) {
    if (keys.has(keyOf(item)) && !(Number(item.notifiedAt) > 0)) {
      item.notifiedAt = Date.now();
      touched = true;
    }
  }
  if (touched) writeCache(cached);
  const conn = online();
  if (!conn) return { ok: touched };
  try {
    await requestJson(conn.server, '/api/reservations/ack', {
      method: 'POST', token: conn.token, body: { items },
    });
    return { ok: true };
  } catch {
    return { ok: touched };
  }
}
