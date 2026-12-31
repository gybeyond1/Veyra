import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { requestJson } from './http';
import { session } from './session';
import { deviceName, userDataDir } from './paths';
import { list as listTasks } from './downloads';
import { info as mediaInfo } from './media';
import { emitEvent } from './bus';

/**
 * 设备注册与指令轮询（与手机/TV 端同一套 /api/devices 接口）。
 *
 * 桌面端上报 platform=desktop，附带局域网媒体服务地址与 token：
 * 手机端「投屏」就能把电脑列出来，电视也能直接拉电脑上的成品播放。
 * 任务摘要跟着心跳一起上报，手机下载页因此能看到电脑的下载记录。
 */

let registerTimer: NodeJS.Timeout | null = null;
let pollTimer: NodeJS.Timeout | null = null;
let running = false;
let lastSignature = '';
/** 指令轮询防重入：后端慢时 3 秒一轮会叠出好几个并发 poll，投屏指令还可能重复派发 */
let pollInFlight = false;
/** 注册串行化 + 节流状态：心跳/登录/下载进度三路都可能触发 register，不许并发 POST */
let registerInFlight = false;
let registerQueued = false;
let lastRegisterAt = 0;
let throttledTimer: NodeJS.Timeout | null = null;

function idFile(): string {
  return path.join(userDataDir, 'device.json');
}

export function deviceId(): string {
  try {
    const saved = JSON.parse(fs.readFileSync(idFile(), 'utf8')) as { id?: string };
    if (saved?.id && /^[A-Za-z0-9_-]{8,64}$/.test(saved.id)) return saved.id;
  } catch {
    /* 首次运行 */
  }
  const id = 'desktop' + crypto.randomBytes(8).toString('hex');
  try {
    fs.writeFileSync(idFile(), JSON.stringify({ id }));
  } catch {
    /* 写不进去就本次会话用随机 id */
  }
  return id;
}

function taskSummary() {
  return listTasks()
    .slice(0, 40)
    .map((task) => ({
      id: task.id,
      title: task.title,
      // 私密源的封面是 base64 data URL，整包上报会把设备心跳撑爆，交空让手机端按标题兜底
      cover: task.cover && task.cover.startsWith('data:') ? '' : task.cover,
      status: task.status,
      percent: task.percent,
      doneCount: task.doneCount,
      totalCount: task.totalCount,
      episodeCount: task.episodeCount,
      merged: Boolean(task.output),
      episodes: task.episodes || [],
    }));
}

async function registerOnce(): Promise<void> {
  const current = session();
  if (!current) return;
  const media = mediaInfo();
  const tasks = taskSummary();
  const signature = JSON.stringify({ tasks: tasks.map((task) => [task.id, task.status, task.percent]), media: media.port });
  // 任务没变化时也照常发心跳，只是不用重新序列化整包
  const body: Record<string, unknown> = {
    id: deviceId(),
    name: deviceName(),
    model: deviceName(),
    brand: 'PC',
    platform: 'desktop',
    os: process.platform,
    appVersion: __APP_VERSION__,
    lan: media.lan ? { url: media.lan, token: media.token } : null,
  };
  if (signature !== lastSignature) body.tasks = tasks;
  lastRegisterAt = Date.now();
  await requestJson(current.server, '/api/devices/register', {
    method: 'POST',
    token: current.token,
    body,
    timeoutMs: 12000,
  });
  // 成功了才记签名：失败时下一次心跳/节流补发还要把任务带上，不能误以为已上报
  lastSignature = signature;
}

/** 注册入口统一串行化：在飞时再来只排一轮补发（取最新状态），不叠并发 POST。 */
async function register(): Promise<void> {
  if (registerInFlight) {
    registerQueued = true;
    return;
  }
  registerInFlight = true;
  try {
    do {
      registerQueued = false;
      await registerOnce();
    } while (registerQueued);
    // 这一轮已把最新状态发出去（心跳也算），排着的节流补发就没必要了
    if (throttledTimer) clearTimeout(throttledTimer);
    throttledTimer = null;
  } finally {
    registerInFlight = false;
  }
}

async function poll(): Promise<void> {
  const current = session();
  if (!current) return;
  const result = await requestJson<{ commands?: { id: string; type: string; payload: Record<string, unknown> }[] }>(
    current.server,
    '/api/devices/poll',
    { method: 'POST', token: current.token, body: { id: deviceId() }, timeoutMs: 12000 },
  );
  const commands = Array.isArray(result?.commands) ? result.commands : [];
  for (const command of commands) {
    let ok = true;
    let error = '';
    if (command.type === 'cast') {
      // 手机投屏：直接把 payload 交给渲染层，走同一个播放器
      emitEvent('cast', command.payload || {});
    } else if (command.type === 'download') {
      /* 374 下载指令落地（含预约下载上线后后端下发）：本机建任务下载全集 */
      try {
        // 动态加载避开 device<->downloads 循环引用
        const { startPushedDownload } = require('./downloads') as typeof import('./downloads');
        startPushedDownload(command.payload || {});
      } catch (issue) {
        ok = false;
        error = (issue as Error).message || '下载指令执行失败';
      }
    } else {
      ok = false;
      error = '桌面端不支持这类指令';
    }
    void requestJson(current.server, '/api/devices/ack', {
      method: 'POST',
      token: current.token,
      body: { deviceId: deviceId(), id: command.id, ok, error },
      timeoutMs: 8000,
    }).catch(() => undefined);
  }
}

export function start(): void {
  if (running) return;
  running = true;
  const loopRegister = () => {
    register().catch((error) => console.warn('[device] 注册失败', (error as Error).message));
  };
  const loopPoll = () => {
    // 上一轮还没回来就跳过这一轮：保持 3 秒节奏（投屏响应），但不叠并发
    if (pollInFlight) return;
    pollInFlight = true;
    poll()
      .catch((error) => console.warn('[device] 轮询失败', (error as Error).message))
      .finally(() => {
        pollInFlight = false;
      });
  };
  loopRegister();
  loopPoll();
  registerTimer = setInterval(loopRegister, 30000);
  pollTimer = setInterval(loopPoll, 3000);
}

export function stop(): void {
  running = false;
  if (registerTimer) clearInterval(registerTimer);
  if (pollTimer) clearInterval(pollTimer);
  if (throttledTimer) clearTimeout(throttledTimer);
  registerTimer = null;
  pollTimer = null;
  throttledTimer = null;
}

/** 登录/任务状态变化后立刻重注册，不用等下一次心跳。 */
export function refresh(): void {
  if (throttledTimer) clearTimeout(throttledTimer);
  throttledTimer = null;
  lastSignature = '';
  register().catch(() => undefined);
}

/**
 * 下载进度这类高频变化走这里：10 秒内最多发一次完整注册。
 * 窗口内被节流的变化不丢——排一个尾随补发，到点用最新状态发一轮。
 * （以前进度轮询 1.2 秒一变就 refresh，心跳实际变成了 1.2 秒一次。）
 */
export function refreshThrottled(): void {
  const wait = 10000 - (Date.now() - lastRegisterAt);
  if (wait <= 0) {
    refresh();
    return;
  }
  if (throttledTimer) return;
  throttledTimer = setTimeout(() => {
    throttledTimer = null;
    refresh();
  }, wait);
}
