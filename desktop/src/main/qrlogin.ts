import http from 'node:http';
import os from 'node:os';
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import type { QrLoginState, SessionState } from '../shared/types';
import { login, adoptScannedSession } from './auth';
import { deviceName, lanAddress } from './paths';

const TTL_MS = 5 * 60 * 1000;
const MAX_BODY = 64 * 1024;

interface Live {
  server: http.Server;
  port: number;
  token: string;
  code: string;
  createdAt: number;
  timer: NodeJS.Timeout;
  host: string;
  mode: 'ipv6' | 'lan';
}

let live: Live | null = null;
let onLogin: ((state: SessionState) => void) | null = null;

export function setQrLoginListener(fn: (state: SessionState) => void): void {
  onLogin = fn;
}

/**
 * 取本机全局单播 IPv6（可在公网被手机直连）：
 * 排除回环 ::1、链路本地 fe80、唯一本地 fc00::/7（fc/fd 开头）、IPv4 映射 ::ffff。
 * 只保留 2000::/3（首字符 2 或 3）。
 */
function globalIPv6Address(): string | null {
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const net of list || []) {
      if (String(net.family) !== 'IPv6' || net.internal) continue;
      const a = net.address.toLowerCase();
      if (a === '::1' || a.startsWith('fe80') || a.startsWith('::ffff')) continue;
      if (/^f[cd]/.test(a)) continue; // fc00::/7 私有
      if (/^[23][0-9a-f]/.test(a)) return net.address;
    }
  }
  return null;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function reply(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/** 手机扫码后打开的 H5 登录页：深色渐变背景 + 浅色登录卡，风格对齐 web 端 */
function loginHtml(token: string, prefillServer: string): string {
  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>Veyra 扫码登录</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{min-height:100vh;background:linear-gradient(160deg,#0b1020 0%,#141c2e 60%,#1a2740 100%);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;color:#1f2a3a;display:flex;align-items:center;justify-content:center;padding:24px}
.card{width:100%;max-width:420px;background:linear-gradient(155deg,#fff 0%,#f2f4fb 100%);border-radius:22px;padding:32px 28px 26px;box-shadow:0 24px 70px rgba(0,0,0,.45)}
h1{font-size:24px;color:#2a3040;margin-bottom:8px;font-weight:800;letter-spacing:.5px}
.tip{font-size:13px;color:#7f8aa0;line-height:1.7;margin-bottom:24px}
label{display:block;font-size:13px;color:#5a6376;margin:16px 0 7px;font-weight:600}
input{width:100%;height:46px;border:1px solid #d9deea;background:#fff;border-radius:12px;padding:0 14px;font-size:15px;color:#222b3a;outline:none;transition:border .2s}
input:focus{border-color:#00bfa8;box-shadow:0 0 0 3px rgba(0,191,168,.12)}
button{width:100%;height:48px;margin-top:26px;border:0;border-radius:12px;background:linear-gradient(135deg,#00c9b1,#00a08f);color:#fff;font-size:16px;font-weight:700;cursor:pointer;letter-spacing:1px}
button:disabled{opacity:.6;cursor:default}
.msg{margin-top:16px;font-size:13px;text-align:center;color:#c0392b;min-height:18px}
.ok{color:#0a8f7a}
.foot{margin-top:20px;text-align:center;font-size:11px;color:#a8b0c0}
</style></head><body>
<div class="card">
<h1>Veyra</h1>
<p class="tip">扫码登录电脑端。填写你自己的服务器地址与账号，凭据只用于本次登录。</p>
<label>服务器地址</label>
<input id="server" placeholder="http://192.168.1.10:8080" autocapitalize="off" autocomplete="off" spellcheck="false">
<label>账号</label>
<input id="username" placeholder="3–24 位字母、数字或下划线" autocapitalize="off" autocomplete="username" spellcheck="false">
<label>密码</label>
<input id="password" type="password" placeholder="登录密码" autocomplete="current-password">
<button id="btn" onclick="doLogin()">登录</button>
<div class="msg" id="msg"></div>
<div class="foot">Veyra · 自建短剧系统 · 内容版权归各源站所有</div>
</div>
<script>
var TOKEN=${JSON.stringify(token)};
var PREFILL=${JSON.stringify(prefillServer || '')};
document.getElementById('server').value = PREFILL;
function doLogin(){
  var server=document.getElementById('server').value.trim();
  var username=document.getElementById('username').value.trim();
  var password=document.getElementById('password').value;
  var msg=document.getElementById('msg');
  var btn=document.getElementById('btn');
  if(!server||!username||!password){msg.textContent='请填写服务器地址、账号和密码';return;}
  msg.textContent='';msg.className='msg';btn.disabled=true;btn.textContent='登录中…';
  fetch('/login?t='+encodeURIComponent(TOKEN),{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({server:server,username:username,password:password})
  }).then(function(r){return r.json().then(function(d){return {status:r.status,data:d};});})
  .then(function(res){
    if(res.status===200&&res.data.ok){
      msg.className='msg ok';msg.textContent='登录成功，可关闭本页';btn.textContent='已完成';
    }else{
      msg.textContent=(res.data&&res.data.error)||'登录失败，请检查服务器地址和账号密码';
      btn.disabled=false;btn.textContent='登录';
    }
  }).catch(function(e){msg.textContent='网络错误：'+e.message;btn.disabled=false;btn.textContent='登录';});
}
</script></body></html>`;
}

async function listen(server: http.Server): Promise<void> {
  const once = (host: string): Promise<void> => new Promise((resolve, reject) => {
    const ok = () => { server.removeListener('error', fail); resolve(); };
    const fail = (e: Error) => { server.removeListener('listening', ok); reject(e); };
    server.once('listening', ok);
    server.once('error', fail);
    server.listen(0, host);
  });
  // 优先双栈 :: —— 同时支持 IPv6 公网与局域网 IPv4；系统禁用 IPv6 时退回仅 IPv4
  try {
    await once('::');
  } catch {
    server.removeAllListeners('error');
    await once('0.0.0.0');
  }
}

export async function start(prefillServer?: string): Promise<QrLoginState> {
  await stop();
  const token = crypto.randomBytes(8).toString('hex');
  const code = String(crypto.randomInt(100000, 1000000));

  const server = http.createServer(async (req, res) => {
    const base = `http://127.0.0.1:${(server.address() as { port: number })?.port || 0}`;
    const url = new URL(req.url || '/', base);
    if (url.searchParams.get('t') !== token) {
      reply(res, 403, { ok: false, error: 'token' });
      return;
    }
    if (Date.now() - (live?.createdAt || 0) > TTL_MS) {
      reply(res, 410, { ok: false, error: 'expired' });
      return;
    }
    // 普通浏览器 / web UI 扫码进来：给 H5 登录页（填服务器+账号密码）
    // '/' 与 '/web-login' 都认：App 协议习惯 /web-login，浏览器直接打开首页是 '/'
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/web-login')) {
      const html = loginHtml(token, prefillServer || '');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html) });
      res.end(html);
      return;
    }
    // 两种扫码端共用的回传端点，靠 body 区分：
    //   ① 手机/电视 App 扫：body 带 code+token+user（本机会话）→ 授权登录，兼容老 App 协议
    //   ② 浏览器 H5 扫：body 带 server+username+password → 电脑端执行账号密码登录
    if (req.method === 'POST' && url.pathname === '/login') {
      let payload: {
        code?: string; token?: string; user?: unknown; server?: string;
        username?: string; password?: string;
      };
      try {
        payload = JSON.parse(await readBody(req));
      } catch {
        reply(res, 400, { ok: false, error: 'json' });
        return;
      }

      let state: SessionState;
      const isAppGrant = payload?.code === code && payload?.token && payload?.user;
      try {
        if (isAppGrant) {
          // App 授权：老协议，手机/电视把本机会话推回来。code 已校验，杜绝他人误扫。
          state = adoptScannedSession({
            server: String(payload.server),
            token: String(payload.token),
            user: payload.user as Parameters<typeof adoptScannedSession>[0]['user'],
          });
        } else if (payload?.server && payload?.username && payload?.password) {
          // H5 浏览器：填服务器+账号密码，电脑端代为登录
          state = await login({
            server: String(payload.server),
            username: String(payload.username),
            password: String(payload.password),
          });
        } else {
          reply(res, 400, { ok: false, error: '登录信息不完整' });
          return;
        }
      } catch (error) {
        reply(res, 401, { ok: false, error: error instanceof Error ? error.message : '登录失败' });
        return;
      }
      reply(res, 200, { ok: true });
      // 收尾放到下一个 tick：先把 200 发出去，手机那边才不会因为连接被掐而报错
      setTimeout(() => {
        const handler = onLogin;
        void stop();
        handler?.(state);
      }, 150);
      return;
    }
    reply(res, 404, { ok: false, error: 'not found' });
  });

  await listen(server);
  const port = (server.address() as { port: number }).port;
  const v6 = globalIPv6Address();
  const lan = lanAddress();
  const mode: 'ipv6' | 'lan' = v6 ? 'ipv6' : 'lan';
  const displayHost = v6 ? `[${v6}]` : lan;
  const displayUrl = `http://${displayHost}:${port}`;
  // 一个码三端通吃：
  //   · Veyra App 扫：解析 k=login，按 a= 候选地址逐个尝试（IPv6 不通自动回退局域网），弹确认后 POST 本机会话
  //   · 浏览器 / web UI 扫：打开 /web-login?t=token 的 H5 页，填服务器+账号密码（主地址 IPv6 或局域网）
  //   · 主地址优先公网 IPv6（公网/同网都能直连），a= 带局域网 IPv4 兜底（手机没 IPv6 时回退）
  const name = `${deviceName()}（电脑）`;
  // 候选地址用 ~ 分隔、整体 URL 编码，和 Android QrLink.decode 的协议一致
  const alts = v6 && lan ? [`${lan}:${port}`] : [];
  const altParam = alts.length ? `&a=${encodeURIComponent(alts.join('~'))}` : '';
  const url = `${displayUrl}/web-login?t=${token}&k=login&c=${code}&n=${encodeURIComponent(name)}${altParam}`;

  const timer = setTimeout(() => void stop(), TTL_MS);
  live = { server, port, token, code, createdAt: Date.now(), timer, host: v6 || lan, mode };

  return { url, code, expiresIn: Math.floor(TTL_MS / 1000), displayUrl, mode };
}

export async function stop(): Promise<void> {
  const current = live;
  live = null;
  if (!current) return;
  clearTimeout(current.timer);
  await new Promise<void>((resolve) => current.server.close(() => resolve()));
}

export async function qrSvg(text: string): Promise<string> {
  return QRCode.toString(text, { type: 'svg', margin: 1, width: 240, errorCorrectionLevel: 'M' });
}
