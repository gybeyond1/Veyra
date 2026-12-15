import type { AccountUser, SessionState } from '../shared/types';
import { requestJson } from './http';
import { deviceName } from './paths';
import { dropSession, normalizeServer, session, setSession } from './session';

interface LoginResponse {
  token: string;
  user: AccountUser;
}

function toState(server: string): SessionState {
  const current = session();
  return { server: current?.server || server, user: current?.user || null };
}

export async function login(payload: { server: string; username: string; password: string }): Promise<SessionState> {
  const server = normalizeServer(payload.server);
  const username = String(payload.username || '').trim();
  if (!username) throw new Error('请填写账号');
  if (!payload.password) throw new Error('请填写密码');

  const data = await requestJson<LoginResponse>(server, '/api/login', {
    method: 'POST',
    body: { username, password: payload.password, device: `desktop:${deviceName()}` },
    timeoutMs: 15000,
  });
  if (!data?.token || !data?.user) throw new Error('服务器返回数据不完整');

  setSession({ server, token: data.token, user: data.user, savedAt: Date.now() });
  return toState(server);
}

export async function register(payload: { server: string; username: string; password: string; code?: string }): Promise<SessionState> {
  const server = normalizeServer(payload.server);
  const username = String(payload.username || '').trim();
  const code = String(payload.code || '').replace(/\D/g, '');
  if (!username) throw new Error('请填写账号');
  if (!payload.password) throw new Error('请填写密码');
  if (code.length !== 6) throw new Error('注册需要管理员提供的 6 位动态码');

  const data = await requestJson<LoginResponse>(server, '/api/register', {
    method: 'POST',
    body: { username, password: payload.password, code, device: `desktop:${deviceName()}` },
    timeoutMs: 15000,
  });
  if (!data?.token || !data?.user) throw new Error('注册失败：服务器返回数据不完整');
  setSession({ server, token: data.token, user: data.user, savedAt: Date.now() });
  return toState(server);
}

/**
 * 冷启动强校验（Gy 2026-12-15 改七天周期）：登录成功时 savedAt 记为
 * 上次成功校验时间戳（session.json 持久化，登录/注册/扫码 adopt 都写）；
 * 打开时距上次成功校验满 7 天才真打一次后端 /api/me 验证连通 + 登录态，
 * 未满 7 天不校验、不打后端。到期校验连不上 / 超时 / 失效一律清本地
 * 会话踢回登录页；校验成功或重新登录成功都重置七天周期（savedAt=now）。
 * 未登录直接返回，首次打开走正常登录流程；存量会话 savedAt 为旧登录
 * 时间，按它算周期，savedAt=0 视为到期。服务器地址保留，登录页预填照旧。
 */
const VERIFY_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

export async function restore(): Promise<{ state: SessionState; online: boolean; error?: string }> {
  const current = session();
  if (!current) return { state: { server: '', user: null }, online: false };
  const now = Date.now();
  if (current.savedAt > 0 && current.savedAt <= now && now - current.savedAt < VERIFY_INTERVAL_MS) {
    return { state: toState(current.server), online: false }; // 未满七天：不校验、不打扰
  }
  try {
    const data = await requestJson<{ user: AccountUser }>(current.server, '/api/me', {
      token: current.token,
      timeoutMs: 8000,
    });
    if (!data?.user) throw new Error('服务器返回数据不完整');
    setSession({ ...current, user: data.user, savedAt: Date.now() });
    return { state: toState(current.server), online: true };
  } catch (error) {
    const status = (error as { status?: number }).status;
    dropSession();
    return {
      state: { server: current.server, user: null },
      online: false,
      error: status === 401 || status === 403 ? '登录已失效，已退出登录' : '无法连接后端，已退出登录',
    };
  }
}

export async function logout(): Promise<void> {
  const current = session();
  if (current?.token) {
    try {
      await requestJson(current.server, '/api/logout', { method: 'POST', token: current.token, timeoutMs: 5000 });
    } catch {
      /* 服务器不可达也要能退出本地 */
    }
  }
  dropSession();
}

/** 扫码登录把会话直接推过来（手机端确认后调用）。 */
export function adoptScannedSession(payload: { server: string; token: string; user: AccountUser }): SessionState {
  const server = normalizeServer(payload.server);
  if (!payload.token || !payload.user?.id) throw new Error('扫码返回的会话不完整');
  setSession({ server, token: payload.token, user: payload.user, savedAt: Date.now() });
  return toState(server);
}
