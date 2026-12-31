import path from 'node:path';
import fs from 'node:fs';
import type { DownloadDispatchResult, DownloadTarget, DownloadTask } from '../shared/types';
import { readSettings } from './store';
import { serverModules } from './server-modules';
import { requestJson } from './http';
import { session } from './session';
import { deviceId } from './device';
import { normalizeSite } from './private/sites';

const OWNER = 'desktop';

function dl() {
  return serverModules().downloader;
}

/** 把设置里的下载目录和并发数灌进下载器；目录不可写时下载器会自己回退并返回实际目录。 */
export function configureDownloads(): { downloadDir: string; concurrency: number; keepEpisodes: boolean } {
  const settings = readSettings();
  const downloader = dl();
  const dir = downloader.setDownloadDir(settings.downloadDir);
  const concurrency = downloader.setConcurrency(settings.concurrency);
  const merge = downloader.setMergeOptions({ keepEpisodes: settings.keepEpisodes });
  return { downloadDir: dir, concurrency, keepEpisodes: !!merge?.keepEpisodes };
}

export function list(): DownloadTask[] {
  const downloader = dl();
  const rows = downloader.listTasks(OWNER, true) as DownloadTask[];
  /*
   * 私密任务要把源 id 一起带出去：下载器和网页端、手机端共用，认的只有
   * hongguo / huangguo 两档。site 用 patchTask 挂在任务上（会跟着任务落盘），
   * 这里从原始任务里读回来，切源后「我的-下载」只显示当前源的。
   */
  return rows.map((row) => {
    const raw = downloader.getRawTask(row.id, OWNER, true) as
      { site?: string; episodes?: { index?: number; _ok?: boolean }[] } | null;
    const episodes = (raw?.episodes || [])
      .filter((ep) => ep && ep._ok && Number(ep.index) > 0)
      .map((ep) => Number(ep.index));
    return { ...row, site: String((raw && raw.site) || ''), episodes };
  });
}

const PLATFORM_TEXT: Record<string, string> = { android: '手机', tv: '电视', desktop: '电脑', ios: 'iPhone/iPad' };

/** 374 本机目标按系统命名：Windows 电脑 / Linux 分开 */
export function localTargetName(): string {
  if (process.platform === 'win32') return '本机（Windows 电脑）';
  if (process.platform === 'linux') return '本机（Linux）';
  return '本机';
}
function deviceTargetName(platform: string, osName: string, name: string): string {
  if (platform === 'desktop' && osName === 'win32') return `电脑（Windows） · ${name}`;
  if (platform === 'desktop' && osName === 'linux') return `Linux · ${name}`;
  return `${PLATFORM_TEXT[platform] || '设备'} · ${name}`;
}

/**
 * 「下载到」下拉的数据源：本机 / 服务器 / 同账号在线设备 / 共享的远程存储。
 * 服务器和存储都要登录后才读得到，读不到就只给本机，不阻塞下载。
 */
export async function targets(): Promise<DownloadTarget[]> {
  const list: DownloadTarget[] = [
    { key: 'local', kind: 'local', name: localTargetName(), hint: readSettings().downloadDir, available: true },
  ];
  const current = session();
  if (!current) return list;

  list.push({ key: 'nas', kind: 'nas', name: '服务器（NAS）', hint: '由服务器下载并合并，其它设备可直接播放', available: true });

  const [devices, storages] = await Promise.all([
    requestJson<{ devices?: { id?: string; name?: string; platform?: string; os?: string; online?: boolean }[] }>(
      current.server, '/api/devices', { token: current.token, timeoutMs: 8000 },
    ).catch(() => ({ devices: [] })),
    requestJson<{ storages?: Record<string, unknown>[] }>(current.server, '/api/storages', {
      token: current.token, timeoutMs: 8000,
    }).catch(() => ({ storages: [] })),
  ]);

  const self = deviceId();
  /*
   * 电视端不参与下载：TV 版没有下载器，指令推过去只会一直躺在队列里，
   * 下拉里那条「电视 · xxx」就是个永远完不成的目标。
   * 能落地的只有本机 / 手机 / 电脑 / 服务器 / 远程存储。
   */
  const tvIds = new Set<string>();
  for (const device of Array.isArray(devices?.devices) ? devices.devices : []) {
    const id = String(device.id || '');
    if (!id || id === self) continue;
    const platform = String(device.platform || 'android');
    if (platform === 'tv') {
      // 记下来：下面 SMB / FTP 存储如果靠这台电视中转，同样不可用
      tvIds.add(id);
      continue;
    }
    list.push({
      key: `device:${id}`,
      kind: 'device',
      name: deviceTargetName(platform, String(device.os || ''), String(device.name || '未命名')),
      hint: device.online ? '在线，立即开始下载' : '离线，上线后自动开始',
      platform,
      online: Boolean(device.online),
      available: true,
    });
  }

  for (const raw of Array.isArray(storages?.storages) ? storages.storages : []) {
    const type = String(raw.type || '');
    const direct = Boolean(raw.direct);
    const owner = String(raw.deviceName || '');
    const relayId = String(raw.deviceId || '');
    const relayOnTv = Boolean(relayId) && tvIds.has(relayId);
    const available = direct || (Boolean(relayId) && !relayOnTv);
    const hint = direct
      ? '下载完成后由服务器直接上传'
      : relayOnTv
        ? '中转设备是电视，电视端不下载：换手机或电脑重新添加'
        : owner
          ? `由 ${owner} 中转上传`
          : '缺少中转设备（在这台设备上重新添加一次）';
    list.push({
      key: `storage:${String(raw.id || '')}`,
      kind: 'storage',
      name: `${String(raw.typeName || type.toUpperCase())} · ${String(raw.name || raw.address || '')}`,
      hint,
      available,
    });
  }

  return list;
}

/** 下载：target 为空 = 本机；其余交给服务器分发（NAS / 设备 / 远程存储）。 */
export async function create(payload: {
  id: string;
  title: string;
  cover?: string;
  source?: string;
  episodes?: number[];
  target?: string;
  mergeAfterDownload?: boolean;
  deleteEpisodesAfterMerge?: boolean;
}): Promise<DownloadDispatchResult> {
  const mergeAfterDownload = !!payload.mergeAfterDownload;
  const deleteEpisodesAfterMerge = mergeAfterDownload && !!payload.deleteEpisodesAfterMerge;
  const episodes = Array.isArray(payload.episodes) && payload.episodes.length ? payload.episodes : [];
  if (!episodes.length) throw new Error('没有选择要下载的集数');
  const target = String(payload.target || 'local');
  const title = String(payload.title || '未命名');

  if (target === 'local' || target === '') {
    const site = normalizeSite(readSettings().privateSite);
    const task = dl().createTask({
      source: payload.source === 'huangguo' ? 'huangguo' : 'hongguo',
      title,
      seriesId: String(payload.id || ''),
      cover: String(payload.cover || ''),
      episodes: episodes.map((index) => ({ index })),
      owner: OWNER,
      mergeAfterDownload,
      deleteEpisodesAfterMerge,
    }) as DownloadTask;
    // 私密任务记下当前源：下载器本身只认 hongguo/huangguo，隔离靠这个字段
    if (task.source === 'huangguo') {
      dl().patchTask(task.id, { site });
      task.site = site;
    }
    return { mode: 'local', title: task.title, message: `已加入本机下载队列（${episodes.length} 集）`, task };
  }

  const current = session();
  if (!current) throw new Error('下载到 NAS / 设备需要先登录账号');

  const targetBody: Record<string, string> = { kind: target.split(':')[0] };
  if (target.startsWith('device:')) targetBody.deviceId = target.slice(7);
  if (target.startsWith('storage:')) targetBody.storageId = target.slice(8);

  const result = await requestJson<{ ok?: boolean; mode?: string; message?: string }>(
    current.server, '/api/download/dispatch', {
      method: 'POST',
      token: current.token,
      timeoutMs: 20000,
      body: {
        source: payload.source === 'huangguo' ? 'huangguo' : 'hongguo',
        site: payload.source === 'huangguo' ? normalizeSite(readSettings().privateSite) : '',
        title,
        seriesId: String(payload.id || ''),
        cover: String(payload.cover || ''),
        episodes,
        target: targetBody,
        // 远程服务器不给合并勾选
        mergeAfterDownload: target.startsWith('storage:') ? false : mergeAfterDownload,
        deleteEpisodesAfterMerge: target.startsWith('storage:') ? false : deleteEpisodesAfterMerge,
      },
    },
  );
  return {
    mode: (result?.mode as DownloadDispatchResult['mode']) || 'nas',
    title,
    message: String(result?.message || `已提交（${episodes.length} 集）`),
  };
}

export function remove(id: string): void {
  const task = dl().getRawTask(id, OWNER, true);
  if (task?.status === 'downloading' || task?.status === 'merging') {
    task.status = 'canceled';
  }
  dl().deleteTask(id, OWNER, true);
}

export function merge(id: string, keepEpisodes?: boolean): DownloadTask {
  // keepEpisodes 由「合并」对话框传入：这一次合并后分集留不留，只影响这一次
  const opts = typeof keepEpisodes === 'boolean' ? { keepEpisodes } : undefined;
  const result = dl().mergeTask(id, OWNER, true, opts);
  if (!result) throw new Error('任务不存在');
  return result as DownloadTask;
}

export function retry(id: string): DownloadTask {
  const result = dl().retryFailedEpisodes(id, OWNER, true);
  if (!result) throw new Error('任务不存在');
  return result as DownloadTask;
}

/** 任务的工作目录（分集文件在这里）或最终产物所在目录。 */
export function taskFolder(id: string): string {
  const task = dl().getRawTask(id, OWNER, true);
  if (!task) return readSettings().downloadDir;
  if (task.output && fs.existsSync(task.output)) return path.dirname(task.output);
  return dl().taskDirOf(task);
}

/** 374 预约下载全集：目标交给后端每小时监控上线后下发。
 *  本机目标转成自己的 deviceId 指令目标，上线后后端下发 download 指令，
 *  本机轮询拉取执行（见 device.ts）。 */
export async function createReservationDownload(payload: {
  id: string;
  source?: string;
  title?: string;
  cover?: string;
  target?: string;
  seasonIndex?: number;
  albumId?: string;
  episodeLabel?: string;
  schedulePublishTime?: number;
  subInfo?: string;
  subscribeNum?: number;
  mergeAfterDownload?: boolean;
  deleteEpisodesAfterMerge?: boolean;
}): Promise<{ ok: boolean; message?: string }> {
  const current = session();
  if (!current) throw new Error('预约下载需要登录并连接后端（后端每小时监控上线）');
  const target = String(payload.target || 'local');
  let targetBody: Record<string, string>;
  if (target === 'local' || target === '') {
    targetBody = { kind: 'device', deviceId: deviceId() };
  } else if (target === 'nas') {
    targetBody = { kind: 'nas' };
  } else if (target.startsWith('device:')) {
    targetBody = { kind: 'device', deviceId: target.slice(7) };
  } else if (target.startsWith('storage:')) {
    targetBody = { kind: 'storage', storageId: target.slice(8) };
  } else {
    throw new Error('不支持的下载目标');
  }
  const mergeAfterDownload = target.startsWith('storage:')
    ? false : !!payload.mergeAfterDownload;
  const result = await requestJson<{ ok?: boolean; message?: string }>(
    current.server, '/api/reservations/download', {
      method: 'POST',
      token: current.token,
      timeoutMs: 20000,
      body: {
        id: String(payload.id || ''),
        source: payload.source === 'huangguo' ? 'huangguo' : 'hongguo',
        title: String(payload.title || ''),
        cover: String(payload.cover || ''),
        seasonIndex: Number(payload.seasonIndex) || 0,
        albumId: String(payload.albumId || ''),
        episodeLabel: String(payload.episodeLabel || ''),
        schedulePublishTime: Number(payload.schedulePublishTime) || 0,
        subInfo: String(payload.subInfo || ''),
        subscribeNum: Number(payload.subscribeNum) || 0,
        target: targetBody,
        mergeAfterDownload,
        deleteEpisodesAfterMerge: mergeAfterDownload && !!payload.deleteEpisodesAfterMerge,
      },
    },
  );
  return { ok: result?.ok !== false, message: String(result?.message || '已预约下载全集，上线后自动下载') };
}

/** 374 设备指令 download 落地：后端下发（含预约下载上线后）→ 本机建任务。
 *  remote 为远程存储中转配置：WebDAV 合并后 PUT 上传；SMB/FTP 桌面暂无
 *  中转实现，明确报错回执，不假装已开始。 */
export function startPushedDownload(payload: Record<string, unknown>): DownloadTask {
  const episodes = (Array.isArray(payload.episodes) ? payload.episodes : [])
    .map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0);
  if (!episodes.length) throw new Error('指令缺少分集');
  const remote = (payload.remote && typeof payload.remote === 'object')
    ? payload.remote as Record<string, unknown> : null;
  if (remote && String(remote.type || '') !== 'webdav') {
    throw new Error('桌面端暂不支持 SMB/FTP 中转，请选手机中转或 WebDAV');
  }
  const task = dl().createTask({
    source: payload.source === 'huangguo' ? 'huangguo' : 'hongguo',
    title: String(payload.title || '未命名'),
    seriesId: String(payload.seriesId || ''),
    cover: String(payload.cover || ''),
    episodes: episodes.map((index) => ({ index })),
    owner: OWNER,
    // 远程中转内部合并后上传，不带用户勾选
    mergeAfterDownload: remote ? true : !!payload.mergeAfterDownload,
    deleteEpisodesAfterMerge: remote ? false
      : !!(payload.mergeAfterDownload && payload.deleteEpisodesAfterMerge),
  }) as DownloadTask;
  if (remote) watchWebdavUpload(task.id, remote);
  return task;
}

function watchWebdavUpload(taskId: string, remote: Record<string, unknown>): void {
  const timer = setInterval(() => {
    const raw = dl().getRawTask(taskId, OWNER, true) as
      { status?: string; output?: string; title?: string } | null;
    if (!raw || raw.status === 'failed' || raw.status === 'canceled') {
      clearInterval(timer);
      return;
    }
    if (raw.status !== 'done' || !raw.output) return;
    clearInterval(timer);
    void uploadWebdav(raw.output, remote).then(() => {
      if (remote.cleanup) {
        try { fs.rmSync(String(raw.output), { force: true }); } catch { /* ignore */ }
      }
    }).catch((error) => {
      console.warn('[download] WebDAV 中转上传失败', (error as Error).message);
    });
  }, 5000);
  // 进程退出不被这个监视器拖住
  if (typeof timer.unref === 'function') timer.unref();
}

async function uploadWebdav(file: string, remote: Record<string, unknown>): Promise<void> {
  const host = String(remote.host || '').replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!host) throw new Error('WebDAV 地址为空');
  const secure = Boolean(remote.secure);
  const port = Number(remote.port) || (secure ? 443 : 80);
  const dir = String(remote.path || '').replace(/^\/+|\/+$/g, '');
  const name = path.basename(file);
  const url = `${secure ? 'https' : 'http'}://${host}:${port}/`
    + (dir ? `${dir.split('/').map(encodeURIComponent).join('/')}/` : '')
    + encodeURIComponent(name);
  const headers: Record<string, string> = {};
  if (remote.user) {
    headers.Authorization = 'Basic ' + Buffer.from(
      `${String(remote.user)}:${String(remote.pass || '')}`).toString('base64');
  }
  const body = fs.readFileSync(file);
  const res = await fetch(url, { method: 'PUT', headers, body });
  if (!res.ok) throw new Error(`WebDAV 上传失败（${res.status}）`);
}
