import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { Duplex } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { readSettings } from '../store';

/**
 * 私密源的取数底座（桌面端版）。
 *
 * 手机端对应 localsrc/Net.java，后端对应 server/sources/util.js —— 三份跑的是同一套源站协议。
 * 这一层只负责「把请求发出去、把字节拿回来」，源站协议在各 provider 里。
 *
 * 为什么两种客户端：
 *   · Node 原生 keep-alive：普通 JSON/HTML 接口，快、省、不占进程；
 *   · curl：黄果系站点按 TLS 指纹（JA3）风控，Node 在部分出口上不是 400 就是干等，
 *     curl 的握手特征更像浏览器，同一台机器同一时刻就能通。代价是每请求一个进程，
 *     所以只在 Node 失败（或这个 host 已被记为「认 curl」）时才走。
 */

export interface Res {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  /** 跟完跳转后的最终地址：清单/分片的相对路径要按它解析 */
  url: string;
  text(): string;
}

export interface ReqOptions {
  method?: string;
  headers?: Record<string, string>;
  timeout?: number;
  maxBytes?: number;
  redirects?: number;
  body?: string | Buffer;
  /** 源站证书过期/主机名不匹配时放行（只用于公开剧集数据） */
  insecure?: boolean;
  /** 显式代理（http:// 或 socks5://） */
  proxy?: string;
  /** Node 被风控时再用 curl 打一次 */
  fallbackCurl?: boolean;
  /** 指定连接池（仅代理模式的 CONNECT 隧道用） */
  agent?: http.Agent;
}

export const UA =
  'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';

const agents = {
  'http:': new http.Agent({ keepAlive: true, maxSockets: 24 }),
  'https:': new https.Agent({ keepAlive: true, maxSockets: 24 }),
};

/** 只取公开剧集数据、不带任何账号凭证的源站，才允许关掉证书校验 */
const looseAgents = {
  'http:': agents['http:'],
  'https:': new https.Agent({ keepAlive: true, maxSockets: 24, rejectUnauthorized: false }),
};

function decompress(buffer: Buffer, encoding: string): Buffer {
  try {
    const value = encoding.toLowerCase();
    if (value.includes('gzip')) return zlib.gunzipSync(buffer);
    if (value.includes('deflate')) return zlib.inflateSync(buffer);
    if (value.includes('br')) return zlib.brotliDecompressSync(buffer);
  } catch {
    /* 解压失败就用原始字节 */
  }
  return buffer;
}

/** GET/POST 一个地址，自动跟随 3 次重定向、解压、限制体积。 */
export function request(url: string, options: ReqOptions = {}): Promise<Res> {
  const {
    method = 'GET',
    headers = {},
    timeout = 15000,
    maxBytes = 8 << 20,
    redirects = 3,
    body,
    insecure = false,
    agent,
  } = options;

  return new Promise((resolve, reject) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      reject(new Error('无效地址'));
      return;
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      reject(new Error('仅支持 http/https'));
      return;
    }

    const lib = target.protocol === 'http:' ? http : https;
    const req = lib.request(
      target,
      {
        method,
        headers: { 'User-Agent': UA, 'Accept-Encoding': 'gzip, deflate, br', ...headers },
        agent: agent || (insecure ? looseAgents : agents)[target.protocol as 'http:' | 'https:'],
        timeout,
      },
      (res) => {
        const status = res.statusCode || 0;
        const location = String(res.headers.location || '');
        if ([301, 302, 303, 307, 308].includes(status) && location && redirects > 0) {
          res.resume();
          let next: string;
          try {
            next = new URL(location, target).toString();
          } catch {
            reject(new Error('重定向地址无效'));
            return;
          }
          /*
           * 跳到别的域名就把账号凭据摘掉。
           * 后端对帝果这类图床会 302 回源站 —— 跟着跳是正常的，但 Bearer / Cookie
           * 不该发给第三方图床（有些 CDN 见到陌生 Authorization 直接 400，图也就没了）。
           */
          let carried = options;
          try {
            /*
             * 只在换成「另一个 host」时摘凭据；http → https 这种同 host 跳转不算，
             * 否则服务器强制 https 时会把 Authorization 一起摘掉，登录直接失效。
             */
            if (new URL(next).host !== target.host && options.headers) {
              const kept: Record<string, string> = {};
              for (const [key, value] of Object.entries(options.headers)) {
                if (/^(authorization|cookie)$/i.test(key)) continue;
                kept[key] = value;
              }
              carried = { ...options, headers: kept };
            }
          } catch {
            /* 地址不合法上面已经拦过 */
          }
          resolve(request(next, { ...carried, redirects: redirects - 1 }));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            req.destroy(new Error('响应超过大小限制'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const buffer = decompress(Buffer.concat(chunks), String(res.headers['content-encoding'] || ''));
          resolve({
            status,
            headers: res.headers,
            body: buffer,
            url: target.toString(),
            text: () => buffer.toString('utf8'),
          });
        });
        res.on('error', (error) => reject(error));
      },
    );
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', (error) => reject(error));
    if (body) req.write(body);
    req.end();
  });
}

/* ---------------- curl 通道 ---------------- */

/* 系统 curl 首选 IPv6，用户网络 IPv6 半通（有地址但 TCP 不通）时干等到超时
 * 才失败，分类页直接抓取失败（issue #40）。两道防线：
 * 1) --happy-eyeballs-timeout-ms 200：双栈竞速，IPv6 200ms 没连上就并行试 IPv4；
 * 2) 连接类错误（7 连不上 / 28 超时 / 56 收发中断）自动带 -4 只走 IPv4 重试一次。
 * 老 curl（Win10 早期自带 7.55 等）不认新参数会以退出码 2 直接报错，
 * 认出这种情况就去掉该参数重试并记住，本进程内不再带。 */
const CURL_CONN_ERRORS = new Set([7, 28, 56]);
let happyEyeballsUnsupported = false;
let sslRevokeUnsupported = false;

function stripUnsupported(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--happy-eyeballs-timeout-ms') { i += 1; continue; }
    if (args[i] === '--ssl-revoke-best-effort') continue;
    out.push(args[i]);
  }
  return out;
}

/**
 * 统一跑 curl：自动加 happy-eyeballs、连接失败回落 IPv4、stderr 拼进错误。
 * args 不要带 happy-eyeballs（这里统一加）；--ssl-revoke-best-effort 由调用方按平台加，
 * 不支持时同样会被剥掉重试。
 */
export function runCurl(
  args: string[],
  options: { maxBuffer: number; encoding?: 'buffer' },
): Promise<{ stdout: Buffer; stderr: string }> {
  const attempt = (current: string[], ipv4Retried: boolean): Promise<{ stdout: Buffer; stderr: string }> =>
    new Promise((resolve, reject) => {
      execFile(
        'curl',
        current,
        { maxBuffer: options.maxBuffer, encoding: 'buffer', windowsHide: true },
        (error, stdout, stderr) => {
          const out = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout || ''));
          const errText = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr || '');
          if (!error) {
            resolve({ stdout: out, stderr: errText });
            return;
          }
          const code = typeof (error as NodeJS.ErrnoException).code === 'number'
            ? Number((error as NodeJS.ErrnoException).code)
            : NaN;
          // 退出码 2 = 参数不认识（老 curl 没 happy-eyeballs / 非 schannel 没吊销参数）
          if (code === 2 && current.some((a) => a === '--happy-eyeballs-timeout-ms' || a === '--ssl-revoke-best-effort')) {
            if (current.includes('--happy-eyeballs-timeout-ms')) happyEyeballsUnsupported = true;
            if (current.includes('--ssl-revoke-best-effort')) sslRevokeUnsupported = true;
            attempt(stripUnsupported(current), ipv4Retried).then(resolve, reject);
            return;
          }
          // 连接类失败且没走代理（代理模式下 -4 只影响连代理，没意义）：强制 IPv4 重试一次
          const proxied = current.some((a) => a === '-x' || a === '--proxy');
          if (!ipv4Retried && !proxied && CURL_CONN_ERRORS.has(code) && !current.includes('-4')) {
            // -q 必须保持在第一个参数才生效，-4 插到它后面
            const retry = current[0] === '-q' ? ['-q', '-4', ...current.slice(1)] : ['-4', ...current];
            attempt(retry, true).then(resolve, reject);
            return;
          }
          const detail = errText.trim().split(/\r?\n/).filter(Boolean)[0] || error.message;
          reject(new Error(`抓取失败（curl 退出码 ${Number.isNaN(code) ? '?' : code}）：${detail}`));
        },
      );
    });
  // -q 必须是第一个参数：不读用户 ~/_curlrc、%APPDATA%\_curlrc，
  // 用户配置文件里写了怪选项会让抓取莫名失败（issue #40 报告人亲历）
  const initial = happyEyeballsUnsupported
    ? ['-q', ...args]
    : ['-q', '--happy-eyeballs-timeout-ms', '200', ...args];
  return attempt(sslRevokeUnsupported ? stripUnsupported(initial) : initial, false);
}

function parseCurlHeaders(raw: string): { status: number; headers: Record<string, string | string[]> } {
  // -L 会把每一跳的响应头都写出来，只认最后一段
  const segments = raw.split(/(?=HTTP\/)/).filter((item) => /^HTTP\//.test(item));
  const block = segments[segments.length - 1] || '';
  const lines = block.split(/\r?\n/);
  const status = Number((/^HTTP\/[\d.]+\s+(\d{3})/.exec(lines[0] || '') || [])[1]) || 0;
  const headers: Record<string, string | string[]> = {};
  for (const line of lines.slice(1)) {
    const match = /^([^:]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1].trim().toLowerCase();
    const value = match[2].trim();
    const prev = headers[key];
    if (prev === undefined) headers[key] = value;
    else if (Array.isArray(prev)) prev.push(value);
    else headers[key] = [prev, value];
  }
  return { status, headers };
}

/** 强制走 curl：TLS 指纹被风控的源站只有这条路能通。 */
export function requestCurl(url: string, options: ReqOptions = {}): Promise<Res> {
  const {
    method = 'GET',
    headers = {},
    timeout = 20000,
    redirects = 5,
    body,
    insecure = false,
    proxy,
  } = options;

  const headerFile = path.join(os.tmpdir(), `veyra-h-${crypto.randomBytes(6).toString('hex')}.txt`);
  const args = [
    '-s',
    '-S',
    '-L',
    '--compressed',
    '--max-time',
    String(Math.max(3, Math.ceil(timeout / 1000))),
    '--max-redirs',
    String(Math.max(0, redirects)),
    '-D',
    headerFile,
    '-o',
    '-',
  ];
  if (insecure) args.push('-k');
  if (proxy) args.push('--proxy', proxy);
  if (method !== 'GET') args.push('-X', method);
  const sent = body === undefined || body === null ? null : typeof body === 'string' ? body : body.toString('utf8');
  if (sent !== null) args.push('--data-binary', sent);
  for (const [key, value] of Object.entries(headers)) {
    if (!key || value === undefined || value === null || value === '') continue;
    args.push('-H', `${key}: ${value}`);
  }
  args.push(url);

  return runCurl(args, { maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' })
    .then(({ stdout }) => {
      let rawHeaders = '';
      try {
        rawHeaders = fs.readFileSync(headerFile, 'utf8');
      } catch {
        rawHeaders = '';
      }
      const parsed = parseCurlHeaders(rawHeaders);
      return {
        status: parsed.status || 200,
        headers: parsed.headers,
        body: stdout,
        url,
        text: () => stdout.toString('utf8'),
      };
    })
    .finally(() => {
      try {
        fs.unlinkSync(headerFile);
      } catch {
        /* 临时文件清不掉不影响结果 */
      }
    });
}

/** Node 侧失败里哪些值得再用 curl 试一次：TLS 指纹被拒、连接被重置、干等超时 */
function worthCurlRetry(error: unknown): boolean {
  const text = String((error as Error)?.message || error || '');
  return /ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|TLS|SSL|handshake|请求超时|ETIMEDOUT|other side closed|aborted|抓取失败/i.test(
    text,
  );
}

/* 记住「这个 host 得用哪个客户端」：有的站不回包、一直挂到超时，
   不记的话每次都要先白等一遍。 */
const channelMemo = new Map<string, { via: 'curl' | 'node'; at: number }>();
const CHANNEL_TTL = 10 * 60 * 1000;
const PROBE_TIMEOUT = 3000;

/** 「仅代理」时所有私密请求都走同一条出口；其它模式本机直连，不读代理 */
export function defaultProxy(): string {
  try {
    const settings = readSettings();
    return settings.proxyMode === 2 ? String(settings.proxy || '').trim() : '';
  } catch {
    return '';
  }
}

/* ---------------- 代理通道：CONNECT 隧道（长连接） ----------------
   以前「仅代理」= 每个请求起一个 curl 子进程（--proxy），一个进程就是一次
   TCP + TLS + 代理握手：帝果首页要抓两页、播放要再抓两页，一屏封面再起几十个进程，
   光进程创建和握手就把时间吃光了 —— 这就是「切到仅代理后所有东西都变慢」的主因。
   这里换成 Node 自己的连接池：对 http(s) 代理先 CONNECT 建隧道，再在隧道里做 TLS，
   keep-alive 复用，第二个请求起就是现成的连接。
   socks5 代理 Node 原生不支持，仍交给 curl（同样带 --proxy）。 */
class TunnelAgent extends https.Agent {
  private readonly proxy: URL;

  constructor(proxy: URL) {
    super({ keepAlive: true, keepAliveMsecs: 4000, maxSockets: 24, scheduling: 'lifo' });
    this.proxy = proxy;
  }

  createConnection(
    options: http.ClientRequestArgs,
    callback?: (error: Error | null, stream: Duplex) => void,
  ): Duplex | null {
    const done: (error: Error | null, stream?: Duplex) => void = callback as (error: Error | null, stream?: Duplex) => void;
    const host = String(options.host || options.hostname || 'localhost');
    const port = Number(options.port) || 443;
    const proxy = this.proxy;
    const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
    const socket = net.connect({ host: proxy.hostname, port: proxyPort });
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      done(error);
    };
    socket.setTimeout(15000, () => fail(new Error(`代理 ${proxy.hostname}:${proxyPort} 连接超时`)));
    socket.once('error', (error) => fail(new Error(`代理 ${proxy.hostname}:${proxyPort} 连不上：${error.message}`)));
    let buffer = '';
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('latin1');
      if (!/\r\n\r\n/.test(buffer)) return;
      socket.removeListener('data', onData);
      socket.setTimeout(0);
      const status = Number((/^HTTP\/[\d.]+\s+(\d{3})/.exec(buffer) || [])[1] || 0);
      if (status !== 200) {
        fail(new Error(`代理拒绝了 CONNECT（${status || '无响应'}${status === 407 ? '，代理要求账号密码' : ''}）`));
        return;
      }
      settled = true;
      const secure = tls.connect({
        socket,
        servername: net.isIP(host) ? undefined : host,
        rejectUnauthorized: false,
      });
      done(null, secure);
    };
    socket.on('data', onData);
    const auth = proxy.username || proxy.password ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}\r\n` : '';
    socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}\r\n`);
    return null;
  }
}

const tunnelAgents = new Map<string, TunnelAgent>();

/** 代理地址 → 连接池。只认 http:// / https://（settings 里允许只填 host:port）；socks5 返回 null（交给 curl） */
export function tunnelFor(proxy: string): TunnelAgent | null {
  const raw = String(proxy || '').trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z0-9]+:\/\//i.test(raw) ? raw : `http://${raw}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const key = url.toString();
  let agent = tunnelAgents.get(key);
  if (!agent) {
    agent = new TunnelAgent(url);
    tunnelAgents.set(key, agent);
  }
  return agent;
}

export function describeProxy(proxy: string): string {
  return String(proxy || '').replace(/^[a-z0-9]+:\/\/[^@]*@/i, '').trim() || '代理';
}

/** 当前「仅代理」用的连接池；非仅代理模式 / socks5 代理返回 null */
export function activeTunnel(): TunnelAgent | null {
  const proxy = defaultProxy();
  return proxy ? tunnelFor(proxy) : null;
}

/** 当前「仅代理」填的代理地址（供 curl 通道用）；非仅代理模式返回空 */
export function proxyForCurl(): string {
  const proxy = defaultProxy();
  return proxy && !tunnelFor(proxy) ? (/^[a-z0-9]+:\/\//i.test(proxy) ? proxy : `http://${proxy}`) : '';
}

/**
 * 走代理发一个请求：http(s) 代理先走隧道；被源站按 TLS 指纹拦（黄果系会这么干）
 * 再用 curl 经同一个代理试一次；socks5 代理只有 curl 一条路。
 * 两条都不通就报清楚是哪一段不通 —— 这是用户选的通道，不再悄悄换别的路。
 */
async function viaProxy(url: string, rest: ReqOptions, proxy: string, fallbackCurl: boolean): Promise<Res> {
  const label = describeProxy(proxy);
  const agent = tunnelFor(proxy);
  if (agent) {
    try {
      return await request(url, { ...rest, agent });
    } catch (error) {
      const message = (error as Error).message || String(error);
      if (!fallbackCurl) throw new Error(`仅代理（${label}）：${message}`);
      // 隧道建好了但源站拒绝了（典型是 TLS 指纹风控）：curl 经同一个代理再来一次
      if (/代理/.test(message)) throw new Error(`仅代理（${label}）：${message}`);
    }
  }
  try {
    const address = /^[a-z0-9]+:\/\//i.test(proxy) ? proxy : `http://${proxy}`;
    return await requestCurl(url, { ...rest, proxy: address });
  } catch (error) {
    throw new Error(`仅代理（${label}）：${(error as Error).message || error}`);
  }
}

function channelOf(host: string): string {
  const hit = host ? channelMemo.get(host) : null;
  if (!hit) return '';
  if (Date.now() - hit.at > CHANNEL_TTL) {
    channelMemo.delete(host);
    return '';
  }
  return hit.via;
}

/**
 * 有代理走代理（见 viaProxy），没代理走 Node 直连；
 * 被风控/重置时自动再用 curl 打一次。
 */
export async function requestVia(url: string, options: ReqOptions = {}): Promise<Res> {
  const { fallbackCurl = true, proxy = defaultProxy(), ...rest } = options;
  if (proxy) return viaProxy(url, rest, proxy, fallbackCurl);

  let host = '';
  try {
    host = new URL(url).host;
  } catch {
    /* 地址不合法就不记忆 */
  }
  const known = host ? channelOf(host) : '';

  if (known === 'curl' && fallbackCurl) {
    try {
      const result = await requestCurl(url, rest);
      if (host) channelMemo.set(host, { via: 'curl', at: Date.now() });
      return result;
    } catch (error) {
      if (host) channelMemo.delete(host);
      throw error;
    }
  }

  const probing = !known && fallbackCurl;
  const budget = Number(rest.timeout) || 15000;
  try {
    const result = await request(url, probing ? { ...rest, timeout: Math.min(budget, PROBE_TIMEOUT) } : rest);
    if (host && probing) channelMemo.set(host, { via: 'node', at: Date.now() });
    return result;
  } catch (error) {
    if (!fallbackCurl || !worthCurlRetry(error)) throw error;
    const result = await requestCurl(url, probing ? { ...rest, timeout: Math.min(budget, PROBE_TIMEOUT * 2) } : rest);
    if (host) channelMemo.set(host, { via: 'curl', at: Date.now() });
    return result;
  }
}

/** GET JSON：非 2xx 或不是 JSON 都抛错，调用方决定怎么兜底。 */
export async function getJSON<T = any>(url: string, options: ReqOptions = {}): Promise<T> {
  const res = await requestVia(url, {
    ...options,
    headers: { Accept: 'application/json, text/plain, */*', ...(options.headers || {}) },
  });
  if (res.status < 200 || res.status >= 300) throw new Error(`源站返回 ${res.status}`);
  try {
    return JSON.parse(res.text()) as T;
  } catch {
    throw new Error('源站返回的不是 JSON');
  }
}

/** POST JSON：返回解析后的信封，非 2xx 抛错（带状态码，调用方要据此区分 503） */
export async function postJSON<T = any>(url: string, body: unknown, options: ReqOptions = {}): Promise<T> {
  const res = await requestVia(url, {
    ...options,
    method: 'POST',
    body: JSON.stringify(body === undefined ? {} : body),
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  if (res.status < 200 || res.status >= 300) {
    const error = new Error(`接口返回 ${res.status}`) as Error & { status?: number };
    error.status = res.status;
    throw error;
  }
  try {
    return JSON.parse(res.text()) as T;
  } catch {
    throw new Error('接口返回的不是 JSON');
  }
}

/** GET 二进制：封面用，非 2xx 抛错并带上状态码 */
export async function getBuffer(url: string, options: ReqOptions = {}): Promise<Buffer> {
  const res = await request(url, { ...options, headers: { Accept: 'image/*,*/*', ...(options.headers || {}) } });
  if (res.status < 200 || res.status >= 300) {
    const error = new Error(`HTTP ${res.status}`) as Error & { status?: number };
    error.status = res.status;
    throw error;
  }
  return res.body;
}

/* ---------------- 缓存 ---------------- */

const store = new Map<string, { value: unknown; expires: number }>();
const MAX_ENTRIES = 600;
const inflight = new Map<string, Promise<unknown>>();

export function cacheGet<T>(key: string): T | null {
  const hit = store.get(key);
  if (!hit) return null;
  if (hit.expires && hit.expires < Date.now()) {
    store.delete(key);
    return null;
  }
  return hit.value as T;
}

export function cacheSet(key: string, value: unknown, ttl?: number): void {
  if (store.size >= MAX_ENTRIES) {
    let index = 0;
    for (const old of store.keys()) {
      store.delete(old);
      if (++index > 100) break;
    }
  }
  store.set(key, { value, expires: ttl ? Date.now() + ttl : 0 });
}

/**
 * 带缓存取数：同一 key 并发只打一次源站。
 * 过期但手里有旧值时先把旧的给出去，后台悄悄换新（stale-while-revalidate）——
 * 私密源首页动辄 1~3 秒，缓存一过期就让人盯着骨架屏，是最直观的「慢」。
 */
export async function cached<T>(key: string, ttl: number, loader: () => Promise<T>): Promise<T> {
  const entry = store.get(key);
  const fresh = entry && (!entry.expires || entry.expires >= Date.now());
  if (fresh) return entry!.value as T;
  let job = inflight.get(key) as Promise<T> | undefined;
  if (!job) {
    job = (async () => {
      try {
        const value = await loader();
        cacheSet(key, value, ttl);
        return value;
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, job);
  }
  if (entry) {
    job.catch(() => undefined);
    return entry.value as T;
  }
  return job;
}

/* ---------------- 封面：解密 / 类型 / 镜像 ---------------- */

/** 黄果旧版的图床换过域名：upload 那批写死在 pic.zdmhyg.cn 上，这个域名已解析不出来 */
const COVER_MIRRORS: Record<string, string[]> = {
  'pic.zdmhyg.cn': ['zzzznnn.lkkwip.cn'],
  'zzzznnn.lkkwip.cn': ['pic.zdmhyg.cn'],
};

export function coverVariants(target: URL): URL[] {
  const out = [target];
  for (const host of COVER_MIRRORS[target.host] || []) {
    try {
      const alt = new URL(target.toString());
      alt.host = host;
      out.push(alt);
    } catch {
      /* 非法 URL 就不加 */
    }
  }
  return out;
}

/** 按魔数判断图片类型（含 WebP：黄果旧版有一批封面就是 WebP） */
export function imageType(body: Buffer | null | undefined): string {
  if (!body || body.length < 12) return '';
  if (body[0] === 0xff && body[1] === 0xd8) return 'image/jpeg';
  if (body[0] === 0x89 && body[1] === 0x50 && body[2] === 0x4e && body[3] === 0x47) return 'image/png';
  if (body[0] === 0x47 && body[1] === 0x49 && body[2] === 0x46) return 'image/gif';
  if (body[0] === 0x52 && body[1] === 0x49 && body[8] === 0x57 && body[9] === 0x45 && body[10] === 0x42 && body[11] === 0x50) {
    return 'image/webp';
  }
  return '';
}

const STD_LUMA = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55,
  14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92,
  49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];
const STD_CHROMA = [
  17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99,
  24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
];
const STD_DQT = Buffer.concat([
  Buffer.from([0xff, 0xdb, 0x00, 0x43, 0x00]),
  Buffer.from(STD_LUMA),
  Buffer.from([0xff, 0xdb, 0x00, 0x43, 0x01]),
  Buffer.from(STD_CHROMA),
]);

/**
 * 黄果旧版的图床把 JPEG 头部一段换成了乱码，后面的码流是明文：
 * 从第一个 DQT（ff db）段开始补个 SOI 就能解；连 DQT 一起被卷进乱码的，
 * 按标准量化表补一段再拼（这类图本来就用标准表）。
 */
function repairJpegHead(buf: Buffer): Buffer | null {
  const limit = Math.min(buf.length - 4, 4096);
  const hasSos = (from: number) => buf.indexOf(Buffer.from([0xff, 0xda]), from) > from;

  for (let i = 1; i < limit; i += 1) {
    if (buf[i] !== 0xff || buf[i + 1] !== 0xdb) continue;
    const segLen = buf.readUInt16BE(i + 2);
    if (segLen < 60 || segLen > 300) continue;
    if (!hasSos(i)) continue;
    return Buffer.concat([Buffer.from([0xff, 0xd8]), buf.subarray(i)]);
  }

  for (let i = 1; i < limit; i += 1) {
    if (buf[i] !== 0xff) continue;
    const marker = buf[i + 1];
    if (marker !== 0xc0 && marker !== 0xc2) continue;
    const segLen = buf.readUInt16BE(i + 2);
    if (segLen < 8 || segLen > 300) continue;
    if (!hasSos(i)) continue;
    return Buffer.concat([Buffer.from([0xff, 0xd8]), STD_DQT, buf.subarray(i)]);
  }
  return null;
}

/** 黄果系封面：AES-128-CBC 密文，解完还要按签名修第 7 个字节 */
export function decryptHuangguoCover(buf: Buffer): Buffer {
  if (!buf || buf.length < 32) return buf;
  if (imageType(buf)) return buf;
  let out: Buffer | null = null;
  try {
    const decipher = crypto.createDecipheriv(
      'aes-128-cbc',
      Buffer.from('f5d965df75336270', 'utf8'),
      Buffer.from('97b60374abc2fbe1', 'utf8'),
    );
    out = Buffer.concat([decipher.update(buf), decipher.final()]);
  } catch {
    out = null;
  }
  if (out && out.length >= 12) {
    const png =
      out[0] === 0x89 && out[1] === 0x50 && out[2] === 0x4e && out[3] === 0x47 &&
      out[4] === 0x0d && out[5] === 0x0a && out[6] === 0x14 && out[7] === 0x0a;
    const jpeg = out[0] === 0xff && out[1] === 0xd8 && out[2] === 0xff;
    let ok = false;
    if (png) ok = true;
    else if (jpeg) {
      if (out[3] === 0xe0) ok = out[6] === 0x44 && out[7] === 0x46 && out[8] === 0x49 && out[9] === 0x46 && out[10] === 0;
      else if (out[3] === 0xdb) ok = (out[6] & 0xfc) === 0x0c;
      else if (out[3] === 0xe1) ok = out[6] === 0x4b && out[7] === 0x78 && out[8] === 0x69 && out[9] === 0x66;
      else if (out[3] === 0xe2) ok = out[6] === 0x47 && out[7] === 0x43 && out[8] === 0x43 && out[9] === 0x5f;
    }
    if (ok) out[6] ^= 0x0e;
  }
  if (out && imageType(out)) return out;
  const patched = repairJpegHead(buf);
  if (patched && imageType(patched)) return patched;
  return buf;
}
