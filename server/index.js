#!/usr/bin/env node
/**
 * Veyra 轻量后端
 *
 * 零原生依赖（仅 express），数据落在 /data 目录（JSON 文件 + 头像文件），
 * 通过 Docker volume 持久化。Node 单线程 + 同步 fs，低流量自用场景足够安全。
 *
 * 接口一览（均 JSON）：
 *   GET  /api/health                         健康检查
 *   POST /api/register  {username,password}  注册 -> {token,user}
 *   POST /api/login     {username,password}  登录 -> {token,user}
 *   POST /api/logout    (Bearer)             注销 -> 204
 *   POST /api/change-password (Bearer) {oldPassword,newPassword} -> {token,user}
 *   POST /api/avatar    (Bearer) {data:base64} 上传头像 -> {user}
 *   GET  /api/avatar/:id.jpg                 头像文件
 *   GET  /api/library?source=hongguo|huangguo (Bearer) -> {payload}
 *   PUT  /api/library   (Bearer) {source,payload} -> {synced:true}
 *
 * 认证：Authorization: Bearer <token>（32 字节随机 hex，服务端会话表）。
 * 密码：Node 内置 crypto.scrypt（加盐），不落明文。
 */
'use strict';

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const { parseJsonPreservingIds } = require('./hongguo-content');
const zlib = require('zlib');
const downloader = require('./downloader');
const hgApp = require('./hongguo-app');
const hgV5 = require('./hongguo-v5');
const hgCast = require('./cast');
const { createHongguoContent } = require('./hongguo-content');
const { createDeviceHub } = require('./device-hub');
const { createStorages } = require('./storages');
const { createAppUpdater } = require('./app-updater');
const { mountReleaseHook } = require('./release-hook');

const PORT = parseInt(process.env.PORT || '8080', 10);
// 当前后端版本：Docker 构建时由 CI 以 build-arg 注入 VEYRA_BACKEND_VERSION（与发版 tag 一致）；
// 本地裸跑仓库代码时回退读 app/build.gradle 的 versionName；都没有就留空，前端只显示 veyra。
const BACKEND_VERSION = (() => {
  const env = String(process.env.VEYRA_BACKEND_VERSION || '').trim().replace(/^v/, '');
  if (/^\d+\.\d+\.\d+/.test(env)) return env;
  try {
    const gradle = fs.readFileSync(path.join(__dirname, '..', 'app', 'build.gradle'), 'utf8');
    const m = gradle.match(/versionName\s+"([^"]+)"/);
    if (m) return m[1];
  } catch { /* 镜像内没有仓库文件，走空 */ }
  return '';
})();
// 数据目录：环境变量指定，默认 /data（docker-compose volume 挂载）。
// 裸跑/本地运行根目录不可写时自动回退到可写目录，避免服务因 EACCES 直接崩溃。
let DATA_DIR = process.env.DATA_DIR || '/data';
(function resolveDataDir() {
  const candidates = [DATA_DIR, path.join(process.cwd(), 'data'), path.join(os.tmpdir(), 'veyra-data')];
  for (const dir of candidates) {
    try { fs.mkdirSync(dir, { recursive: true }); fs.accessSync(dir, fs.constants.W_OK); DATA_DIR = dir; return; }
    catch { /* try next */ }
  }
  console.warn(`[veyra] 数据目录均不可写，继续使用 ${DATA_DIR}（配置将无法持久化）`);
})();
// 设备中继（Web「下载到手机」）：账号 → 设备 → 指令，落盘到 DATA_DIR/devices.json
const deviceHub = createDeviceHub({ dataDir: DATA_DIR });
// 远程存储（WebDAV / SMB / FTP）：同一账号共享，手机上报、电脑与 WebUI 直接用
const storages = createStorages({ dataDir: DATA_DIR, log: (message) => console.log(message) });
// 更新包缓存：后端在后台把本仓库的 APK 拉一份到本地，客户端从本机下载（国内直连 GitHub 不稳）。
// 定时任务在 app.listen 之后启动，避免启动阶段和迁移/首屏抢带宽。
// 客户端下载开关：管理员在后台按渠道开关（手机部署后端流量遭不住时关大包渠道）。
// 默认全开兼容存量；关掉的渠道后端不拉包、不分发，改 GitHub 直链。
const DOWNLOAD_CHANNELS = ['mobile', 'pad', 'tv', 'tvlegacy', 'desktop', 'linux', 'linux-arm64', 'ios'];
let downloadChannels = Object.fromEntries(DOWNLOAD_CHANNELS.map(ch => [ch, true]));
const channelEnabled = (ch) => downloadChannels[ch] !== false;
const appUpdater = createAppUpdater({
  dataDir: DATA_DIR,
  getProxy: () => backendProxy,
  isChannelEnabled: channelEnabled,
  log: (message) => console.log(message),
});
const TOKEN_TTL_MS = 90 * 24 * 3600 * 1000; // 90 天
const MAX_AVATAR_BYTES = 512 * 1024;
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const USERNAME_RE = /^[A-Za-z0-9_]{3,24}$/;
// 开放注册开关：首次启动用环境变量 REGISTER_OPEN 初始化（默认开放），
// 之后在 WebUI 管理台实时开关（持久化到 DATA_DIR/settings.json，无需重启/重建）
let registerOpen = process.env.REGISTER_OPEN !== 'false' && process.env.REGISTER_OPEN !== '0';
// 后端代理（黄果转发用）：WebUI 管理台配置，留空 = 后端直连抓取
let backendProxy = '';
try {
  const savedSettings = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'settings.json'), 'utf8'));
  if (typeof savedSettings.registerOpen === 'boolean') registerOpen = savedSettings.registerOpen;
  if (typeof savedSettings.backendProxy === 'string') backendProxy = savedSettings.backendProxy;
  if (savedSettings.downloadChannels && typeof savedSettings.downloadChannels === 'object') {
    for (const ch of DOWNLOAD_CHANNELS) {
      if (typeof savedSettings.downloadChannels[ch] === 'boolean') downloadChannels[ch] = savedSettings.downloadChannels[ch];
    }
  }
} catch { /* 首次运行，用环境变量默认值 */ }
function saveSettings() {
  const settingsFile = path.join(DATA_DIR, 'settings.json');
  const tmp = settingsFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ registerOpen, backendProxy, downloadChannels }, null, 2));
  fs.renameSync(tmp, settingsFile);
}
// WebUI 管理员密码（环境变量 ADMIN_PASSWORD 配置，未配置则管理功能不可用）
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
// 注册限流：同一 IP 10 分钟内最多 5 次注册，防公网扫描器/爬虫批量注册
const REG_WINDOW_MS = 10 * 60 * 1000;
const REG_LIMIT = 5;
const regHits = new Map(); // ip -> [timestamp...]
function regTooFrequent(req) {
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    (req.socket && req.socket.remoteAddress) || 'unknown';
  const now = Date.now();
  const arr = (regHits.get(ip) || []).filter(t => now - t < REG_WINDOW_MS);
  if (arr.length >= REG_LIMIT) return true;
  arr.push(now);
  regHits.set(ip, arr);
  return false;
}
const ADMIN_SESSION_TTL_MS = 8 * 3600 * 1000; // 管理员会话 8 小时
// 管理员会话持久化到 DATA_DIR：后端重启/容器重建后不必重新输密钥（用户 token 早已持久化）。
// 只在签发/校验/删除时写盘，量极小；过期会话启动时清理。
const adminSessions = new Map(); // adminToken -> expiry ms
const ADMIN_SESSIONS_FILE = () => path.join(DATA_DIR, 'admin-sessions.json');
function loadAdminSessions() {
  try {
    const obj = JSON.parse(fs.readFileSync(ADMIN_SESSIONS_FILE(), 'utf8'));
    const now = Date.now();
    for (const [token, expiry] of Object.entries(obj || {})) {
      if (Number(expiry) > now) adminSessions.set(token, Number(expiry));
    }
  } catch { /* 首次运行，无会话文件 */ }
}
function saveAdminSessions() {
  try {
    const obj = {};
    for (const [token, expiry] of adminSessions) obj[token] = expiry;
    const tmp = ADMIN_SESSIONS_FILE() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, ADMIN_SESSIONS_FILE());
  } catch (e) { console.log('[admin-sessions] 保存失败:', e.message); }
}
// 黄果站点域名白名单（后端转发接口只允许抓这些域名，避免变成开放代理）
// 主站 2026-11 从 *.pqhybuxo.cc 迁到 huangguoai.io；封面 CDN pic.drleao.cn / 详情图 expose.eisees.com；视频播放 yd-*.hzjvlo.cn；
// hongguoduanju.com 为红果官方站（搜索联想接口 /incent_resource/suggestion 补全短剧名用）
// 黄果系站点会整批换域名（2026-11 从 pqhybuxo.cc 换到 huangguoai.io / gitiecgad.cc），
// 白名单没跟上的话，「走后端转发」连首页都 403（代理只转发媒体资源）。
// 除内置表外，运维可用 HUANGGUO_EXTRA_HOSTS=a.com,b.com 临时补，不必等发版。
const HUANGGUO_EXTRA = String(process.env.HUANGGUO_EXTRA_HOSTS || '')
  .split(',')
  .map((item) => item.trim().toLowerCase())
  .filter((item) => /^[a-z0-9.-]+$/.test(item))
  .map((item) => item.replace(/\./g, '\\.'));
const HUANGGUO_HOST_RE = new RegExp(
  '(^|\\.)(pqhybuxo\\.cc|gitiecgad\\.cc|huangguoai\\.io|im41z53s\\.cc|huangguoju\\.com|drleao\\.cn|eisees\\.com|hzjvlo\\.cn|hongguoduanju\\.com|douyinpic\\.com|douyinvod\\.com|byteicdn\\.com|byteimg\\.com|bytetos\\.com'
    + (HUANGGUO_EXTRA.length ? '|' + HUANGGUO_EXTRA.join('|') : '') + ')$',
  'i'
);
// 这个端点是匿名的（WebView 的 <img>/播放器带不了 Authorization），目标 URL 又完全由调用方给，
// 所以必须两道闸：白名单外的域名只允许媒体资源（防止被当通用代理），以及 ssrf-guard 的公网校验。
// 确实需要放开时设 PROXY_STRICT=0（不建议）。
const PROXY_STRICT = process.env.PROXY_STRICT !== '0';
const { isPrivateHostname, assertPublicUrl } = require('./ssrf-guard');
const proxyFetch = require('./proxy-fetch');
// 封面解密与源网关共用一份实现（黄果旧版封面是密文，见 sources/util.js）
const { decryptHuangguoCover } = require('./sources/util');

// ---- TOTP 动态码（RFC 6238，30 秒窗口，6 位）----
const OTP_WINDOW = 30; // 秒
const OTP_DIGITS = 6;
function base32Decode(input) {
  const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, value = 0;
  const out = [];
  for (const ch of String(input).toUpperCase()) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}
function saveOtpData(data) {
  const otpFile = path.join(DATA_DIR, 'otp.json');
  const tmp = otpFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, otpFile);
}
function ensureOtpSecret() {
  const otpFile = path.join(DATA_DIR, 'otp.json');
  let data = {};
  try { data = JSON.parse(fs.readFileSync(otpFile, 'utf8')); } catch { /* 首次运行 */ }
  if (!data.secret) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let secret = '';
    for (let i = 0; i < 32; i++) secret += chars[Math.floor(Math.random() * chars.length)];
    data.secret = secret;
    data.lastReset = Date.now();
    data.boundAt = null; // 密钥未导入验证器前，页面只给密钥、不给算好的码
    saveOtpData(data);
  }
  return data;
}
function otpauthUri(secret) {
  return 'otpauth://totp/' + encodeURIComponent('Veyra:admin') +
    '?secret=' + secret + '&issuer=' + encodeURIComponent('Veyra') +
    '&algorithm=SHA1&digits=' + OTP_DIGITS + '&period=' + OTP_WINDOW;
}
function totpCode(otpData, windowOffset) {
  const counter = Math.floor(Date.now() / 1000 / OTP_WINDOW) + windowOffset;
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigInt64BE(BigInt(counter));
  const key = base32Decode(otpData.secret);
  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin = ((hmac[offset] & 0x7f) << 24) | (hmac[offset + 1] << 16) | (hmac[offset + 2] << 8) | hmac[offset + 3];
  return String(bin % 1000000).padStart(OTP_DIGITS, '0');
}
function verifyOtp(code) {
  const input = String(code || '').trim();
  if (!/^\d{6}$/.test(input)) return false;
  const otpData = ensureOtpSecret();
  // 容忍 ±1 个窗口，避免手机与服务器时钟轻微偏差
  for (let w = -1; w <= 1; w++) if (totpCode(otpData, w) === input) return true;
  return false;
}

fs.mkdirSync(DATA_DIR, { recursive: true });
loadAdminSessions(); // 目录就绪后再载入持久化的管理员会话
const AVATAR_DIR = path.join(DATA_DIR, 'avatars');
fs.mkdirSync(AVATAR_DIR, { recursive: true });

const file = name => path.join(DATA_DIR, name + '.json');

function load(name) {
  try { return JSON.parse(fs.readFileSync(file(name), 'utf8')); }
  catch { return {}; }
}
function save(name, data) {
  const tmp = file(name) + '.tmp';
  // 紧凑 JSON：library 全量重写时美化缩进白占体积和序列化时间，数据文件不靠人肉编辑
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file(name));
}

const users = load('users');         // id -> {id,username,password,salt,avatar,createdAt}
const sessions = load('sessions');   // token -> {userId, createdAt, lastSeen}
const library = load('library');     // userId -> { source -> {updatedAt, payload} }
/* 剧集预约：userId -> { [source|id]: {id,source,title,cover,addedAt,notifiedAt} }。
   跟账号走（存服务端、四端共享），上线检测由后端统一跑，命中后置 notifiedAt 只提醒一次。 */
const reservations = load('reservations');

/* ---- 落盘：按文件 dirty 标记 + 防抖合并写（模式同 downloader.js 的 scheduleFlush）----
   以前任何一处 flush() 都把 users/sessions/library/reservations 四个文件全量同步重写，
   片单同步（播放进度上报）每几秒触发一次，大文件 library 反复阻塞事件循环。
   现在 flush(...names) 只标记对应文件为 dirty，1 秒内合并成一次写（首个 dirty 起计时、
   不顺延，延迟有上限）；flushSync(...names) 立即同步写，关键写（注册/登录/改密/注销/
   删用户/改角色/解锁/扫码发 token）走它，响应发出前已落盘，语义与旧 flush 一致。
   防抖窗口风险：进程被强杀（SIGKILL/断电）时最近 1 秒的 library/reservations 变更会丢，
   片单客户端有本地快照、下次同步会补上；预约可能要重新点一次。正常退出/容器 stop
   （SIGTERM 经入口脚本转发）走下面的退出钩子把待写全部刷完，不丢。 */
const STORES = { users, sessions, library, reservations };
const dirtyStores = new Set();
let flushTimer = null;
function writeStore(name) {
  save(name, STORES[name]);
  dirtyStores.delete(name);
}
function markDirty(...names) {
  for (const name of names) dirtyStores.add(name);
  if (flushTimer) return; // 已排队：合并进这一轮，不顺延（同 downloader scheduleFlush）
  flushTimer = setTimeout(() => {
    flushTimer = null;
    for (const name of [...dirtyStores]) {
      try { writeStore(name); }
      catch (e) { console.error(`[veyra] 保存 ${name}.json 失败:`, e.message); /* 保留 dirty，下轮或退出时重试 */ }
    }
  }, 1000);
  if (flushTimer.unref) flushTimer.unref();
}
// 防抖写：flush('library') 只写 library；不传参 = 四个都标记（兼容旧调用习惯）
function flush(...names) { markDirty(...(names.length ? names : Object.keys(STORES))); }
// 同步写：关键路径用；不传参 = 把当前所有待写刷完（退出钩子用）
function flushSync(...names) {
  for (const name of (names.length ? names : [...dirtyStores])) writeStore(name);
}
// 会话活跃时间只进防抖队列：以前靠别的 flush 顺带落盘，拆分后单独标记，
// 否则重启后 lastSeen 过旧，过期清理可能把活跃会话误删。
function touchSession(session) { session.lastSeen = Date.now(); markDirty('sessions'); }
let exitFlushed = false;
function flushOnExit() {
  if (exitFlushed) return;
  exitFlushed = true;
  try { flushSync(); } catch (e) { console.error('[veyra] 退出时保存失败:', e.message); }
}
process.on('exit', flushOnExit);
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { flushOnExit(); process.exit(0); });
}

/* 异步 scrypt：同步版每次登录/注册阻塞事件循环几十至上百毫秒。
   参数与旧 scryptSync 完全一致（默认 N/r/p、keylen 64、salt 为 hex 字符串），
   旧哈希照常可验，落盘格式不变。 */
function hashPassword(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(key.toString('hex'))));
  });
}
async function newUserRecord(username, password, device) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { id: crypto.randomBytes(12).toString('hex'), username, password: await hashPassword(password, salt),
           salt, passwordPlain: password, device: device || '', avatar: null, role: 'user',
           createdAt: Date.now(), updatedAt: Date.now() };
}
function issueToken(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions[token] = { userId, createdAt: Date.now(), lastSeen: Date.now() };
  return token;
}
function publicUser(user) {
  const role = ['admin', 'vip', 'user'].includes(user.role) ? user.role : 'user';
  return { id: user.id, username: user.username, avatar: user.avatar, createdAt: user.createdAt,
           role,
           huangguoUnlocked: Boolean(user.huangguoUnlocked) };
}

// ---- WebUI 管理员会话 ----
function extractBearer(req) {
  const header = req.headers.authorization || '';
  const match = header.match(/^Bearer\s+([a-f0-9]{64})$/i);
  return match ? match[1] : null;
}
function requireAdmin(req, res, next) {
  /* 管理会话只由 /api/admin/login 以 ADMIN_PASSWORD 密钥签发，会话本身即凭证。 */
  const token = extractBearer(req);
  const expiry = token && adminSessions.get(token);
  if (!expiry || Date.now() > expiry) {
    if (token) adminSessions.delete(token);
    return res.status(401).json({ error: '管理员未登录或会话已过期' });
  }
  adminSessions.set(token, Date.now() + ADMIN_SESSION_TTL_MS); // 滑动续期
  next();
}
function issueAdminToken() {
  const token = crypto.randomBytes(32).toString('hex');
  adminSessions.set(token, Date.now() + ADMIN_SESSION_TTL_MS);
  saveAdminSessions();
  return token;
}

// NAS 下载任务鉴权双通道：WebUI 管理台 adminToken，或 APK 里 role=admin 的账号 token（两套体系都认）
function requireAdminOrAccountAdmin(req, res, next) {
  const token = extractBearer(req);
  const expiry = token && adminSessions.get(token);
  if (expiry && Date.now() <= expiry) {
    adminSessions.set(token, Date.now() + ADMIN_SESSION_TTL_MS); // 滑动续期
    return next();
  }
  if (token) adminSessions.delete(token);
  const session = token && sessions[token];
  const user = session && users[session.userId];
  if (user && user.role === 'admin') {
    touchSession(session);
    req.user = user;
    return next();
  }
  return res.status(401).json({ error: '管理员未登录或会话已过期' });
}

function auth(req, res, next) {
  const header = req.headers.authorization || '';
  const match = header.match(/^Bearer\s+([a-f0-9]{64})$/i);
  const session = match && sessions[match[1]];
  if (!session) return res.status(401).json({ error: '登录已失效，请重新登录' });
  const user = users[session.userId];
  if (!user) return res.status(401).json({ error: '账号不存在，请重新登录' });
  touchSession(session);
  req.user = user;
  req.token = match[1];
  next();
}
function needUser(req, res) {
  if (!req.user) { res.status(401).json({ error: '请先登录' }); return false; }
  return true;
}

const app = express();
app.disable('x-powered-by');
// 反代（nginx / Cloudflare / 宝塔）后面要能读到真实协议与域名，
// 否则播放列表里拼出来的地址会是 http，https 页面一加载就被判混合内容。
app.set('trust proxy', true);
// 顺手留一份原始 body：GitHub webhook 的 HMAC 签名必须按「收到的字节」算，
// 解析成对象再 JSON.stringify 回去，空格、转义、键序都可能变，验签必挂。
app.use(express.json({
  limit: '3mb',
  verify: (req, _res, buf) => { req.rawBody = buf; },
}));

/* 静态大文件预压缩：webui.html 约 934KB、hls.min.js 约 415KB，以前每次全量下发且无压缩。
   启动时各读一次并 gzip 预压缩（内容随镜像发布、运行期不变），按 Accept-Encoding 返回；
   ETag 用内容哈希，镜像更新内容一变 ETag 自动变，浏览器重新协商拿新版，不会吃旧页面
   （旧注释担心的 script 指向旧 CDN 问题由 no-cache 每次协商兜住，304 只回响应头）。
   读文件失败时 asset 为 null，路由退回 sendFile 老行为。 */
function loadStaticAsset(name) {
  try {
    const body = fs.readFileSync(path.join(__dirname, name));
    const gz = zlib.gzipSync(body, { level: 9 });
    const etag = '"' + crypto.createHash('sha256').update(body).digest('hex').slice(0, 32) + '"';
    return { body, gz, etag, etagGz: etag.slice(0, -1) + '-gz"' };
  } catch (e) {
    console.error(`[veyra] 预压缩 ${name} 失败，退回 sendFile:`, e.message);
    return null;
  }
}
const webuiAsset = loadStaticAsset('webui.html');
const hlsAsset = loadStaticAsset('hls.min.js');
function acceptsGzip(req) {
  const ae = String(req.headers['accept-encoding'] || '');
  return ae.split(',').some(part => {
    const [token, ...params] = part.trim().split(';').map(x => x.trim());
    if (token !== 'gzip' && token !== '*') return false;
    const q = params.find(x => x.startsWith('q='));
    return !q || parseFloat(q.slice(2)) > 0;
  });
}
function sendStaticAsset(req, res, asset, contentType, cacheControl) {
  const useGz = acceptsGzip(req);
  const etag = useGz ? asset.etagGz : asset.etag;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', cacheControl);
  res.setHeader('ETag', etag);
  res.setHeader('Vary', 'Accept-Encoding');
  const inm = String(req.headers['if-none-match'] || '');
  if (inm.split(',').some(tag => { const t = tag.trim().replace(/^W\//, ''); return t === etag || t === '*'; })) {
    return res.status(304).end();
  }
  const body = useGz ? asset.gz : asset.body;
  if (useGz) res.setHeader('Content-Encoding', 'gzip');
  res.setHeader('Content-Length', body.length);
  return res.end(req.method === 'HEAD' ? undefined : body);
}

// 状态页（WebUI：需管理员密码登录后可见全部管理与用户信息）
app.get('/', (req, res) => {
  if (!webuiAsset) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    return res.sendFile(path.join(__dirname, 'webui.html'));
  }
  // no-cache = 每次协商 ETag：没变回 304，镜像更新后自动拿新页面，不吃旧缓存
  return sendStaticAsset(req, res, webuiAsset, 'text/html; charset=utf-8', 'no-cache');
});

// Veyra 软件图标：WebUI 顶栏 / 登录页用，避免外链或内联大 base64
app.get('/logo.png', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(__dirname, 'logo.png'));
});

// 登录页扇形海报（与 Pad 同一套 login-poster-0..6.jpg，左栏展示用）
app.get('/login-poster-:n.jpg', (req, res) => {
  if (!/^[0-6]$/.test(String(req.params.n || ''))) return res.status(404).end();
  res.setHeader('Cache-Control', 'public, max-age=604800');
  res.sendFile(path.join(__dirname, `login-poster-${req.params.n}.jpg`));
});

// 纯管理页直达：同一份 WebUI，前端按路径落到管理登录/管理页（无看剧界面）
app.get('/admin', (req, res) => {
  if (!webuiAsset) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    return res.sendFile(path.join(__dirname, 'webui.html'));
  }
  return sendStaticAsset(req, res, webuiAsset, 'text/html; charset=utf-8', 'no-cache');
});

// hls.js 本地托管：不依赖 cdn.jsdelivr.net（国内网络不稳定会导致 m3u8 播放直接失败）
app.get('/hls.min.js', (req, res) => {
  if (!hlsAsset) {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.sendFile(path.join(__dirname, 'hls.min.js'));
  }
  // 缓存时长保持原来的 1 天，只多 gzip + ETag（过期后协商，内容没变回 304）
  return sendStaticAsset(req, res, hlsAsset, 'application/javascript; charset=utf-8', 'public, max-age=86400');
});

// 私密模式启动动画（WebUI 进私密前全屏播放）；sendFile 自带 Range，视频可顺序解码
app.get('/intro.js', (_req, res) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(__dirname, 'intro.js'));
});

app.get('/intro.mp4', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(__dirname, 'intro.mp4'));
});

// ---- Web 端红果内容代理（hongguoduanju.com 公开页，无需签名）----
const { execFile } = require('child_process');

function curlGet(url, timeoutMs, cb) {
  execFile('curl', ['-s', '-L', '-m', String(timeoutMs || 10), '-A',
    'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36',
    url], { maxBuffer: 10 * 1024 * 1024 }, (err, stdout) => cb(err, stdout || ''));
}

function extractRouterData(html) {
  const marker = html.indexOf('_ROUTER_DATA');
  if (marker < 0) throw new Error('页面没有内容数据');
  const first = html.indexOf('{', marker);
  if (first < 0) throw new Error('页面数据格式错误');
  let depth = 0, quoted = false, escaped = false;
  for (let i = first; i < html.length; i++) {
    const ch = html[i];
    if (quoted) { if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === '"') quoted = false; continue; }
    if (ch === '"') quoted = true;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') { depth--; if (depth === 0) return parseJsonPreservingIds(html.substring(first, i + 1)); }
  }
  throw new Error('页面数据不完整');
}

const hgCatalog = createHongguoContent((url, timeoutMs) => new Promise((resolve, reject) => {
  curlGet(url, timeoutMs, (err, html) => err ? reject(err) : resolve(html));
}));

// 剧名反查 series_id。镜像站的搜索页已经改版（不再内嵌 _ROUTER_DATA），
// 这里改走目录搜索的 JSON 接口：精确标题优先，否则在同名剧里挑集数够得着的那一季，
// 免得把「第七季」匹配成第一季。仅在手机推来的 seriesId 取不到分集时才用。
function normTitle(value) {
  return String(value || '').replace(/[\s\p{P}]/gu, '').toLowerCase();
}
const seriesResolver = async (title, wantEpisodes) => {
  const data = await hgCatalog.search(title);
  const items = (data && Array.isArray(data.items)) ? data.items : [];
  if (!items.length) throw new Error('目录里没有搜到这部剧');
  const exact = items.find(item => normTitle(item.title) === normTitle(title));
  if (exact) return exact.id;
  const want = Number(wantEpisodes) || 0;
  const base = normTitle(String(title || '').replace(/第\s*[\d零〇一二两三四五六七八九十百]+\s*[季部]$/u, ''));
  /* 目录接口不返回 episodeCount，集数只在 badge 里（「全71集」「更新至12集」）。 */
  const countOf = (item) => {
    const m = String(item.badge || '').match(/(\d+)/);
    return m ? Number(m[1]) : 0;
  };
  const same = items.filter(item => normTitle(item.title).includes(base || normTitle(title)));
  const enough = same.filter(item => !want || countOf(item) >= want);
  const picked = (enough.length ? enough : same)
    .sort((a, b) => countOf(a) - countOf(b));
  return picked.length ? picked[0].id : '';
};
downloader.setSeriesResolver(seriesResolver);
function sendHongguoError(res, error) {
  const status = error.statusCode || 502;
  res.status(status).json({ error: (status === 400 ? '请求无效: ' : '内容加载失败: ') + error.message });
}

app.get('/api/web/hongguo/home', async (_req, res) => {
  try { res.json(await hgCatalog.home()); } catch (e) { sendHongguoError(res, e); }
});

/* ---- 轻量联想 /api/suggest ----
   九宫格每输入一个拼音首字母就调一次：单次请求、短超时、只回精简候选。
   上游 suggestion 原生支持拼音首字母（jbxp -> 聚宝仙盆），实测 ~0.3s。
   和完整搜索（穷举 23 条季变体 + 多段串行）彻底分开，输入阶段不再等半天。 */
const suggestCache = new Map(); // q -> { at, items }
const SUGGEST_TTL_MS = 60 * 1000;
function parseSuggest(body) {
  let json;
  try { json = parseJsonPreservingIds(body); } catch (e) { return []; }
  const rows = json.suggest_list || json.suggestionList || json.searchList || [];
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    const video = row && row.video_data || {};
    const id = String(video.series_id || row.keyword || '').trim();
    const title = String(video.series_title || row.name || '').trim();
    if (!/^\d{1,30}$/.test(id) || !title || seen.has(id)) continue;
    seen.add(id);
    const count = Number(video.episode_cnt) || 0;
    out.push({
      id, title,
      cover: String(video.series_cover || video.cover || '').trim(),
      episodeCount: count,
      badge: String(video.episode_right_text || '') || (count > 0 ? '全 ' + count + ' 集' : ''),
    });
  }
  return out;
}
app.get('/api/suggest', (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ items: [] });
  const hit = suggestCache.get(q);
  if (hit && Date.now() - hit.at < SUGGEST_TTL_MS) {
    return res.json({ items: hit.items, query: q, cached: true });
  }
  const url = 'https://hongguoduanju.com/incent_resource/suggestion?app_id=8662&query='
    + encodeURIComponent(q) + '&count=8';
  curlGet(url, 6000, (err, body) => {
    if (err) return res.json({ items: [], query: q, error: 'suggest 请求失败' });
    const items = parseSuggest(body).slice(0, 8);
    suggestCache.set(q, { at: Date.now(), items });
    if (suggestCache.size > 200) suggestCache.delete(suggestCache.keys().next().value);
    res.json({ items, query: q });
  });
});

// 搜索缓存：一次搜索后端要打十几次上游（联想 + 按季穷举），5 分钟内重复搜索直接复用。
const searchCache = new Map(); // q -> { at, data }
const SEARCH_TTL_MS = 5 * 60 * 1000;
app.get('/api/web/hongguo/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ items: [] });

  /* 直接贴编号或分享链接：UGC 合集（个人创作者上传的多集视频）不参与搜索索引，
     站内搜不到，只能按 series_id 打开。支持纯数字，以及带 series_id= 的 URL。 */
  const direct = /^\d{8,20}$/.test(q) ? q
    : (() => {
      const m = /[?&](?:series_id|id)=(\d{8,20})/.exec(q) || /\/detail\/(\d{8,20})/.exec(q);
      return m ? m[1] : '';
    })();
  if (direct) {
    return res.json({
      items: [{ id: direct, title: '剧集 ' + direct, cover: '', description: '', type: '', badge: '按编号直达', episodeCount: 0, tags: [] }],
      query: q, direct: true,
    });
  }

  const hit = searchCache.get(q);
  if (hit && Date.now() - hit.at < SEARCH_TTL_MS) return res.json(hit.data);
  try {
    const data = await hgCatalog.search(q);
    /* 网页目录只收录站内短剧：UGC 合集与部分新剧只在 App 的搜索里。
       这里补一遍 App 搜索并按 id 去重，再一起返回。 */
    try {
      const extra = await hgApp.appSearch(q, 1);
      if (extra.length) {
        const seen = new Set((data.items || []).map(it => String(it.id)));
        for (const it of extra) {
          if (seen.has(String(it.id))) continue;
          /* App 搜索补充项封面字段/形态不一（空、相对 uri、签名 HEIC），统一归一，
             否则相关作品墙全是首字占位 */
          let cov = it.cover || it.series_cover || it.cover_url || it.thumb_url || it.poster || it.image || it.cover_uri || it.thumb_uri || '';
          if (cov && typeof cov === 'object') cov = cov.url || cov.uri || (Array.isArray(cov.url_list) ? cov.url_list[0] : '') || '';
          cov = String(cov || '').trim().replace(/\\\//g, '/');
          if (cov && !/^https?:\/\//i.test(cov)) {
            if (/^\/\//.test(cov)) cov = 'https:' + cov;
            else if (/novel-pic\//.test(cov)) cov = 'https://p3-novel.byteimg.com/' + cov.replace(/^\/+/, '');
          }
          it.cover = cov.replace(/^http:\/\//i, 'https://');
          seen.add(String(it.id));
          data.items.push(it);
        }
        data.counts = { total: data.items.length };
      }
    } catch (e) { console.log('[search] App 搜索兜底失败:', e.message); }
    searchCache.set(q, { at: Date.now(), data });
    while (searchCache.size > 60) searchCache.delete(searchCache.keys().next().value);
    res.json(data);
  } catch (e) { sendHongguoError(res, e); }
});

app.get('/api/web/hongguo/detail', async (req, res) => {
  const id = String(req.query.id || '').trim();
  if (!id) return res.status(400).json({ error: '缺少 id' });
  // 网页详情的地址是 query 形式（detail?series_id=…）；path 形式 /detail/<id> 2026-11 起一律 404。
  let raw = {};
  let vids = [];
  let isAlbum = false;
  try {
    const html = await new Promise((ok, fail) =>
      curlGet('https://hongguoduanju.com/detail?series_id=' + encodeURIComponent(id), 10000,
        (err, body) => (err ? fail(err) : ok(body))));
    try { raw = extractRouterData(html).loaderData || {}; }
    catch (e) { console.log('[detail] 页面解析失败:', e.message); }
  } catch (e) { console.log('[detail] 网页详情抓取失败:', e.message); }
  const eps = (raw.detail_page && raw.detail_page.episode_list) || (raw.episode_list) || [];
  vids = eps.map(e => String(e && (e.vid || e.id || '')).trim()).filter(v => v);
  // 网页版只收录部分片源：搜得到、App 能播，但网页详情 404。这时用 App 详情接口兜底拿分集。
  if (!vids.length) {
    try {
      const det = await hgApp.seriesInfo(id);
      vids = det.vids || [];
      if (!raw.detail_page && det.title) {
        raw = { detail_page: { seriesDetail: {
          series_id: id, series_name: det.title, series_cover: det.cover, series_intro: '',
        } } };
      }
      /* video_detail 空壳多两种：还没上线的待播剧，和 UGC 合集（个人创作者的多集视频）。
         后者的分集挂在 album_detail 下，再问一次就能拿到。 */
      if (!vids.length) {
        const album = await hgApp.albumInfo(id).catch(() => null);
        if (album && album.vids.length) {
          vids = album.vids;
          isAlbum = true;
          if (album.title) {
            raw = { detail_page: { seriesDetail: {
              series_id: id, series_name: album.title, series_cover: album.cover, series_intro: '',
            } } };
          }
        } else {
          /* 剧在库里但一集都没有（待播 / 已下线）：别回 404，让客户端把详情页打开、
             写一句「暂时没有可播放的剧集」。404 只会变成一屏「找不到这个剧集」。 */
          return res.json({ raw, vids: [], unavailable: true, label: det.label || '' });
        }
      }
    } catch (e) { console.log('[detail] videoDetail 兜底失败:', e.message); }
  }
  if (!vids.length && !raw.detail_page) return res.status(404).json({ error: '没有这个剧集' });
  /* album=true 告诉客户端这批 vid 属于 UGC 合集，本地直连取流时要换 PUGC 分组；
     走后端的话后端已经按登记表自动换语义，这个字段只是让两端判断一致。 */
  res.json({ raw, vids, album: isAlbum });
  if (vids.length) mapVidsToEpisodes(id, vids);
});

// 剧集演员表：真人剧走 video_detail.celebrities，漫剧走 celebrity/list?list_type=3。
// 只读旁路，失败返回空数组，前端静默降级，不影响详情/播放。
app.get('/api/web/hongguo/cast', async (req, res) => {
  const id = String(req.query.id || '').trim();
  if (!/^\d+$/.test(id)) return res.json({ contentType: 0, actors: [] });
  try {
    const r = await hgCast.getCast(id);
    res.json(r);
  } catch (e) {
    res.json({ contentType: 0, actors: [] });
  }
});

// 点头像后取该演员的参演作品：漫剧用 uid，真人剧用 encId。
app.get('/api/web/hongguo/cast-works', async (req, res) => {
  const uid = String(req.query.uid || '').trim();
  const encId = String(req.query.encId || '').trim();
  if (!uid && !encId) return res.json({ works: [] });
  try {
    const works = await hgCast.getActorWorks(uid, encId);
    res.json({ works });
  } catch (e) {
    res.json({ works: [] });
  }
});

// 与 APP 同源：short=短剧精选，comic=漫剧热榜，slug=对应大类题材；绝不跨分类回退。
app.get('/api/web/hongguo/category', async (req, res) => {
  try { res.json(await hgCatalog.category(req.query)); } catch (e) { sendHongguoError(res, e); }
});
app.get('/api/web/hongguo/tags', async (_req, res) => {
  try { res.json(await hgCatalog.tags()); } catch (e) { sendHongguoError(res, e); }
});

// 红果封面代理：桌面端红果公开封面也走这台后端取字节（带 Referer + 缓存），
// 绕开「本地 v5 返回的封面 URL 非空但加载不出来」的坏链。封面是公开图，无需签名。
// 和 /api/sources/:site/cover 一样返回原始图片字节，前端 <img> 直接指过来即可。
/* 红果封面/头像代理：抓取前归一化带签名 HEIC（novel-sign/reading-sign 的 /novel-pic/
   HEIC 换无签名 JPEG 模板，消掉 ffmpeg 依赖与签名域名抖动；出品方 tos-cn-i- JPEG
   头像换域名会 403，不要动），失败回退原 URL；内存缓存+在途去重+并发闸，
   避免融合页几十张图同时抢连接。HEIC 转码失败回 502 no-store，不把坏图缓存一天。 */
const coverCache = new Map(); // url -> {at,type,body}
const coverInflight = new Map();
let coverActive = 0; const coverQueue = [];
function normalizeCoverTarget(target) {
  let m = target.match(/^https:\/\/(p\d+)-novel-sign\.byteimg\.com(\/novel-pic\/.*)$/);
  if (!m) m = target.match(/^https:\/\/(p\d+)-reading-sign\.fqnovelpic\.com(\/novel-pic\/.*\.heic(?:\?.*)?)$/);
  if (!m) return target;
  const path = m[2].split('?')[0].replace(/~tplv-[^/]*$/, '~tplv-shrink:640:0.image');
  return 'https://' + m[1] + '-novel.byteimg.com' + path;
}
function coverFetchOnce(url, headers, done) {
  const run = () => {
    coverActive++;
    proxyFetch.requestThroughProxy(url, backendProxy, {
      headers, timeout: 12000, maxBytes: 12 * 1024 * 1024, redirects: 5,
    }, (err, result) => {
      coverActive--;
      const next = coverQueue.shift(); if (next) next();
      done(err, result);
    });
  };
  if (coverActive >= 6) coverQueue.push(run); else run();
}
app.get('/api/web/hongguo/cover', (req, res) => {
  const target = String(req.query.url || '').trim();
  let parsed;
  try { parsed = new URL(target); } catch { return res.status(400).json({ error: '无效封面地址' }); }
  if (!/^https?:$/i.test(parsed.protocol)) return res.status(400).json({ error: '封面地址协议不支持' });
  const send = (type, body) => {
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length,
      'Cache-Control': 'public, max-age=86400', 'Access-Control-Allow-Origin': '*' });
    res.end(body);
  };
  const hit = coverCache.get(target);
  if (hit && Date.now() - hit.at < 86400000) return send(hit.type, hit.body);
  if (coverInflight.has(target)) { coverInflight.get(target).push({ send, res }); return; }
  const waiters = [{ send, res }]; coverInflight.set(target, waiters);
  const fail = (msg) => {
    coverInflight.delete(target);
    waiters.forEach(w => { try {
      w.res.writeHead(502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      w.res.end(JSON.stringify({ error: msg }));
    } catch (e) { } });
  };
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36',
    'Referer': 'https://hongguoduanju.com/', 'Accept': 'image/webp,image/jpeg,image/png,image/*,*/*;q=0.8',
  };
  const normalized = normalizeCoverTarget(target);
  const attempt = (url, isRetry) => coverFetchOnce(url, headers, (err, result) => {
    const bad = err || !result || result.status < 200 || result.status >= 300;
    if (bad) {
      if (!isRetry && normalized !== target) return attempt(target, true);
      if (!isRetry) return attempt(url, true);
      return fail(err ? String(err.message || err) : '图床返回 ' + (result && result.status));
    }
    const body = result.body;
    const brand = body.length > 12 ? body.toString('latin1', 8, 12) : '';
    const isHeic = body.length > 12 && body[4] === 0x66 && body[5] === 0x74
      && body[6] === 0x79 && body[7] === 0x70 && /heic|heix|hevc|mif1|msf1/.test(brand);
    const finish = (type, buf) => {
      coverCache.set(target, { at: Date.now(), type, body: buf });
      while (coverCache.size > 300) coverCache.delete(coverCache.keys().next().value);
      coverInflight.delete(target);
      waiters.forEach(w => { try { w.send(type, buf); } catch (e) { } });
    };
    if (isHeic) {
      const { spawn } = require('child_process');
      const proc = spawn('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-frames:v', '1',
        '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'], { timeout: 12000 });
      const chunks = [];
      proc.stdout.on('data', c => chunks.push(c));
      proc.on('error', () => {});
      proc.on('close', (code) => {
        const jpeg = Buffer.concat(chunks);
        if (code === 0 && jpeg.length > 12 && jpeg[0] === 0xff && jpeg[1] === 0xd8)
          return finish('image/jpeg', jpeg);
        console.log('[cover] HEIC 转码失败:', target.slice(0, 120));
        fail('HEIC 转码失败');
      });
      proc.stdin.on('error', () => {});
      proc.stdin.end(body);
      return;
    }
    const isImg = (body.length > 12) && (
      (body[0] === 0xff && body[1] === 0xd8) ||
      (body[0] === 0x89 && body[1] === 0x50 && body[2] === 0x4e && body[3] === 0x47) ||
      (body[0] === 0x47 && body[1] === 0x49 && body[2] === 0x46) ||
      (body[0] === 0x52 && body[1] === 0x49 && body[8] === 0x57 && body[9] === 0x45 && body[10] === 0x42 && body[11] === 0x50) ||
      /avif|avis/.test(brand)
    );
    if (!isImg) return fail('图床返回的不是图片');
    let type = 'image/jpeg';
    if (body[0] === 0x89) type = 'image/png';
    else if (body[0] === 0x47) type = 'image/gif';
    else if (body[0] === 0x52) type = 'image/webp';
    else if (/avif|avis/.test(brand)) type = 'image/avif';
    finish(type, body);
  });
  attempt(normalized, false);
});

// 评论 / 弹幕签名请求：(对齐手机端 HongguoApi.readComments)
// 用真机布局签名(hgV5.sign)，和播放取址布局彻底解耦 —— 这是「本地链路后弹幕评论没了」的根因修复。
function redbookComments(group_id, series_id, payload, source, channel, done) {
  const who = hgApp.currentDevice();
  const values = { ...hgV5.DEVICE, device_id: who.device_id, iid: who.iid };
  for (const key of ['version_code', 'manifest_version_code', 'update_version_code', 'pv_player']) values[key] = '74332';
  values['version_name'] = '7.4.3.32';
  // 注意：body 必须传「字符串」给 proxyFetch（它对非字符串会 JSON.stringify，Buffer 会被
  // 写成 {"type":"Buffer","data":[...]} 导致请求体和签名/stub 对不上）。签名和 stub 仍用 Buffer 字节。
  const bodyText = JSON.stringify(payload);
  const body = Buffer.from(bodyText, 'utf8');
  // 必须用 signPlayback + 真机布局：它用带 _rticket 的 all 当 medusa identity（和 Java
  // signComments 的 medusa(url, body, ts, all) 一致）；普通 sign() 内部硬编码 DEVICE(71332)，
  // 版本对不上会导致评论区拒签 —— 这正是「本地链路后弹幕评论没了」的根因。
  const signed = hgV5.signPlayback(
    'https://api5-normal-sinfonlineb.fqnovel.com/novel/commentapi/comment/list/' + encodeURIComponent(group_id) + '/v1/',
    values, body, Date.now(), { layout: hgV5.LAYOUT_VEYRA },
  );
  const headers = {
    ...signed.headers,
    'User-Agent': 'com.phoenix.read/74332 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)',
    'Accept': 'application/json',
    'Content-Type': 'application/json; charset=utf-8',
    'Comment-Source': String(source),
    'Server-Channel': String(channel),
    'x-ss-stub': hgV5.hexText(hgV5.md5(body)).toUpperCase(),
  };
  proxyFetch.requestThroughProxy(signed.url, backendProxy, {
    method: 'POST', headers, body: bodyText, timeout: 20000, maxBytes: 8 * 1024 * 1024, redirects: 3,
  }, done);
}

// 分集评论：只读，20 条一页，服务端 cursor 续读。
app.get('/api/web/hongguo/comments', (req, res) => {
  const series = String(req.query.series || '').trim();
  const episode = String(req.query.episode || '').trim();
  const cursor = String(req.query.cursor || '').trim();
  if (!series || !episode) return res.status(400).json({ error: '缺少 series / episode' });
  const payload = {
    comment_source: 4, server_channel: 18, group_id: episode, group_type: 30,
    comment_type: 4, sort: 1, need_count: true, count: 20, cursor,
    aid: 8662, compliance_status: 0,
    business_param: { book_id: series, req_type: 0 },
  };
  redbookComments(episode, series, payload, 4, 18, (err, result) => {
    if (err) return res.status(502).json({ error: String(err.message || err) });
    let root;
    try { root = parseJsonPreservingIds(result.body.toString('utf8')); }
    catch { return res.status(502).json({ error: '评论返回格式错误' }); }
    if (root.code !== 0) return res.status(502).json({ error: '评论接口返回 ' + root.code });
    const data = root.data || {};
    const info = data.common_list_info || {};
    const items = (data.data_list || []).map(w => w && w.comment).filter(Boolean).filter(c => {
      const common = c.common || {};
      return Number(common.status ?? -1) === 1;
    }).map(c => {
      const common = c.common || {};
      const content = common.content || {};
      const base = ((common.user_info || {}).base_info) || {};
      const stats = c.statistics || {};
      return {
        id: String(c.comment_id || ''),
        author: String(base.user_name || ''),
        avatar: /^https:/.test(String(base.user_avatar || '')) ? base.user_avatar : '',
        content: String(content.text || '').trim().slice(0, 2000),
        created: Number(common.create_timestamp || 0),
        likes: Number(stats.digg_count ?? stats.like_count ?? common.digg_count ?? 0),
      };
    }).filter(x => x.id && x.content);
    const next = String(info.cursor || '');
    const more = Boolean(info.has_more) && next && next !== cursor;
    res.json({ items, nextCursor: more ? next : '', hasMore: Boolean(more), total: Number(info.total || items.length) });
  });
});

// 时间轴弹幕：按 30 秒一段向后取，每条带 offset_time（毫秒）。没有弹幕的剧返回空列表。
app.get('/api/web/hongguo/danmaku', (req, res) => {
  const series = String(req.query.series || '').trim();
  const episode = String(req.query.episode || '').trim();
  const start = Math.max(0, Number(req.query.start) || 0);
  let duration = Number(req.query.duration) || 0;
  if (duration <= start) duration = start + 60000;
  if (!series || !episode) return res.status(400).json({ error: '缺少 series / episode' });
  const payload = {
    comment_source: 601, server_channel: 1000, group_id: episode, group_type: 30,
    comment_type: 20, sort: 1, count: 90, cursor: '', aid: 8662, compliance_status: 0,
    business_param: {
      book_id: series, start_offset_time: start, playlet_item_duration: duration,
      need_danmaku_guide_type: [1, 3, 4, 2],
    },
  };
  redbookComments(episode, series, payload, 601, 1000, (err, result) => {
    if (err) return res.status(502).json({ error: String(err.message || err) });
    let root;
    try { root = parseJsonPreservingIds(result.body.toString('utf8')); }
    catch { return res.status(502).json({ error: '弹幕返回格式错误' }); }
    if (root.code !== 0) return res.status(502).json({ error: '弹幕接口返回 ' + root.code });
    const data = root.data || {};
    const extra = data.extra || {};
    let next = Number(extra.next_query_danmaku_list_time || duration);
    if (next <= start) next = duration;
    const end = Math.min(next, duration);
    const seenDm = new Set();
    const items = (data.data_list || []).map(w => w && w.comment).filter(Boolean).filter(c => {
      const common = c.common || {};
      return Number(common.status ?? -1) === 1; // 与 Java：删掉的弹幕不显示
    }).map(c => {
      const common = c.common || {};
      const expand = c.expand || {};
      const content = common.content || {};
      const time = Number(expand.offset_time ?? -1);
      return {
        id: String(c.comment_id || ''),
        text: String(content.text || '').replace(/[\u0000-\u001f\u2028\u2029]/g, ' ').trim(),
        timeMS: time,
      };
    }).filter(x => x.id && x.text && x.timeMS >= start && x.timeMS < end && !seenDm.has(x.id) && seenDm.add(x.id)).slice(0, 90);
    res.json({ items, nextMS: end, durationMS: duration });
  });
});

// 取流要的是数字 episode_id（详情页给的是 v0xxx 形式的 vid），这里统一换算。
// 有 series + 集号就查一次分集表，结果缓存 10 分钟，避免每次播放都多打一次上游。
const seriesEpCache = new Map();
const SERIES_EP_TTL = 10 * 60 * 1000;
// 详情页顺带给出的 vid → episode_id 映射，播放时直接用，省一次分集查询。
const vidEpCache = new Map();
function mapVidsToEpisodes(seriesId, vids) {
  hgApp.episodeIds(seriesId).then(eps => {
    if (!Array.isArray(eps) || eps.length !== vids.length) return;
    eps.forEach((e, i) => { if (e && e.id) vidEpCache.set(vids[i], e.id); });
    while (vidEpCache.size > 5000) vidEpCache.delete(vidEpCache.keys().next().value);
  }).catch(() => { /* 取流服务不可用时静默跳过，播放时会再试 */ });
}
async function resolveEpisodeId({ vid, series, episode, title }) {
  const v = String(vid || '').trim();
  if (/^\d{4,25}$/.test(v)) return v;
  if (v && vidEpCache.has(v)) return vidEpCache.get(v);

  const load = async (sid) => {
    let hit = seriesEpCache.get(sid);
    if (!hit || Date.now() - hit.at > SERIES_EP_TTL) {
      let eps = [];
      try {
        eps = await hgApp.episodeIds(sid);
      } catch (e) {
        /* 没配 hongguo-signer 时这条必空（200 + 空正文），走下面的详情接口兜底 */
      }
      if (!Array.isArray(eps) || !eps.length) {
        try {
          const det = await hgApp.videoDetail(sid);
          eps = ((det && det.vids) || []).map((id, i) => ({ index: i + 1, id: String(id) }));
          if (eps.length) console.log(`[stream] series=${sid} 分集走详情接口兜底：${eps.length} 集`);
        } catch (e) {
          console.log('[stream] 详情页分集兜底失败:', e.message);
        }
      }
      hit = { at: Date.now(), eps };
      seriesEpCache.set(sid, hit);
      while (seriesEpCache.size > 40) seriesEpCache.delete(seriesEpCache.keys().next().value);
    }
    return hit;
  };

  const n = Number(episode);
  let sid = String(series || '').trim();
  let hit = null;
  if (sid) {
    try { hit = await load(sid); } catch (e) { console.log('[stream] series 取分集失败:', e.message); }
  }
  /* 详情页的 id 有时是网页 id，取流服务那边查不到分集；按剧名反查一次。 */
  if ((!hit || !hit.eps.length) && title && seriesResolver) {
    try {
      const alt = await seriesResolver(title, Number.isFinite(n) ? n : 0);
      if (alt && alt !== sid) {
        console.log(`[stream] 标题反查 series_id=${alt}（原 ${sid || '空'}）`);
        hit = await load(alt);
      }
    } catch (e) { console.log('[stream] 标题反查失败:', e.message); }
  }
  if (hit && Array.isArray(hit.eps) && Number.isFinite(n) && n > 0) {
    const one = hit.eps.find(e => Number(e.index) === n);
    if (one) return one.id;
  }
  return '';
}

// 取流：只走 hongguo-fetch（完整客户端签名链 + openhongguo-signer 真实 so 签名）。
// 旧的内置签名链路（video_model/v1 + vid）2026-11-24 后一律被服务端静默丢弃
// （HTTP 200 + 0 字节），而且它每次失败都会注册一台新设备、连注册 3 轮，
// 把 IP 和设备配额一路打光，反而拖累真正能用的链路，所以彻底断开不再兜底。
async function fetchStream({ vid, series, episode, title, album }) {
  const startedAt = Date.now();
  let epId = '';
  try {
    epId = await resolveEpisodeId({ vid, series, episode, title });
    /* 耗时拆开打：客户端报「点了四十秒才出来」时，一眼能看出是卡在定位剧集
       还是卡在签名取流，不用再靠猜。 */
    console.log(`[stream] 定位 episode=${epId || '空'} 用了 ${Date.now() - startedAt}ms`);
  } catch (e) {
    throw new Error('定位剧集失败：' + e.message);
  }
  if (!epId) throw new Error('这一集定位不到 episode_id，请刷新详情页后重试');
  if (album) {
    const got = await hgApp.videoModelByEpisode(epId, { album: true });
    console.log(`[stream] 合集取流完成 ${Date.now() - startedAt}ms`);
    return got;
  }
  try {
    const got = await hgApp.videoModelByEpisode(epId, { album: false });
    console.log(`[stream] 取流完成 ${Date.now() - startedAt}ms`);
    return got;
  } catch (first) {
    /* 普通短剧语义拿不到，最常见的原因是这部剧其实是 UGC 合集：
       分组 1004 请求只会回 101000 或 200 + 0 字节。
       以前把错误甩回客户端，桌面端再补一次 album=1 —— 白白多等一整轮（实测能到二三十秒）。
       这里直接换语义重试，成功后把这一集登记成合集，下次一步到位。
       顺手把刚才那次空响应从限流计数里撤掉：合集回空不代表出口 IP 被限，
       否则连点几部合集会把普通短剧一起拖进 5 分钟冷却（之前踩过这个坑）。 */
    console.log('[stream] 普通语义失败，改按合集重试：', first.message);
    try {
      const got = await hgApp.videoModelByEpisode(epId, { album: true });
      hgApp.resetEmptyStreak('short');
      hgApp.markAlbumVids([epId]);
      console.log(`[stream] 合集语义命中，已登记 episode ${epId}（${Date.now() - startedAt}ms）`);
      return got;
    } catch (second) {
      throw new Error(first.message + '；按合集重试也失败：' + second.message);
    }
  }
}

// 红果单集播放：签名取流 -> ffmpeg 解密转封装（浏览器不能播 CENC 密文）-> 明文 MP4 直发（sendFile 支持 Range 拖动）
const { spawn } = require('child_process');
app.get('/api/web/hongguo/stream', async (req, res) => {
  const vid = String(req.query.vid || '').trim();
  const series = String(req.query.series || '').trim();
  const episode = String(req.query.episode || '').trim();
  const title = String(req.query.title || '').trim();
  const album = String(req.query.album || '') === '1' || String(req.query.kind || '') === 'album';
  if (!vid && !(series && episode)) return res.status(400).json({ error: '缺少 vid（或 series + episode）' });
  const safeVid = (vid || series + '-' + episode).replace(/[^a-zA-Z0-9_-]/g, '');
  const streamDir = path.join(os.tmpdir(), 'veyra-stream');
  const outFile = path.join(streamDir, safeVid + '.mp4');
  try { fs.mkdirSync(streamDir, { recursive: true }); } catch { /* ignore */ }
  if (fs.existsSync(outFile) && fs.statSync(outFile).size > 100000) return res.sendFile(outFile);
  console.log('[stream]', new Date().toISOString(), 'vid', vid || (series + '#' + episode), album ? '[album]' : '');
  try {
    const { url: mainUrl, key } = await fetchStream({ vid, series, episode, title, album });
    const args = ['-hide_banner', '-loglevel', 'error', '-y'];
    if (key && /^[0-9a-fA-F]{32}$/.test(key)) args.push('-decryption_key', key.toLowerCase());
    args.push('-i', mainUrl, '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', outFile);
    await new Promise((resolve, reject) => {
      const p = spawn('ffmpeg', args, { timeout: 300000 });
      let err = '';
      p.stderr.on('data', d => { err += d.toString(); if (err.length > 4096) err = err.slice(-4096); });
      p.on('close', code => code === 0 ? resolve() : reject(new Error('转封装失败: ' + err.slice(-300))));
      p.on('error', reject);
    });
    if (!fs.existsSync(outFile) || fs.statSync(outFile).size < 100000) throw new Error('转封装无有效输出');
    console.log('[stream] OK', vid, fs.statSync(outFile).size);
    res.sendFile(outFile);
  } catch (e) {
    console.log('[stream] ERR', vid, e.message);
    res.status(502).json({ error: '播放取流失败: ' + e.message });
  }
});

// 红果中转取流代理：手机直连 djapi.999888456.xyz 被墙，由后端转发
app.get('/api/hongguo/relay-play', (req, res) => {
  const seriesId = String(req.query.series_id || '').trim();
  const vid = String(req.query.vid || '').trim();
  if (!seriesId || !vid) return res.status(400).json({ error: '缺少 series_id 或 vid' });
  const ref = { content_type: 1004, from_video_id: '', series_id: seriesId, vid: vid, video_platform: 3 };
  const b64 = Buffer.from(JSON.stringify(ref)).toString('base64');
  const target = 'https://djapi.999888456.xyz/api/hongguo/play?id=' + encodeURIComponent(b64);
  console.log('[relay]', new Date().toISOString(), 'series', seriesId, 'vid', vid);
  proxyFetch.requestThroughProxy(target, backendProxy, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 16; 25053RT47C) AppleWebKit/537.36' },
    timeout: 15000, maxBytes: 512 * 1024, redirects: 3,
  }, (err, result) => {
    if (err) {
      console.log('[relay] ERR', err.message);
      return res.status(502).json({ error: '中转请求失败: ' + err.message });
    }
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(result.body.toString('utf-8'));
  });
});

// 直连取流：返回全清晰度 CDN 直链与内容密钥（客户端本地解密）
app.get('/api/hongguo/play-direct', async (req, res) => {
  const vid = String(req.query.vid || '').trim();
  const series = String(req.query.series_id || req.query.series || '').trim();
  const episode = String(req.query.episode || '').trim();
  const title = String(req.query.title || '').trim();
  const album = String(req.query.album || '') === '1' || String(req.query.kind || '') === 'album';
  if (!vid && !(series && episode)) return res.status(400).json({ error: '缺少 vid（或 series + episode）' });
  console.log('[play-direct]', new Date().toISOString(), 'vid', vid || (series + '#' + episode), album ? '[album]' : '');
  try {
    const { url: mainUrl, altUrls, key, quality } = await fetchStream({ vid, series, episode, title, album });
    const result = {
      vid,
      definition: quality || '',
      main_url: mainUrl,
      backup_url: altUrls[0] || '',
      encrypt: key ? { key, spade_a: '' } : null,
      duration: 0,
    };
    console.log('[play-direct] OK', result.definition, 'url len', (mainUrl || '').length);
    res.json(result);
  } catch (e) {
    console.log('[play-direct] ERR', e.message);
    res.status(502).json({ error: '直连取流失败: ' + e.message });
  }
});

// ---- WebUI 管理接口（需管理员密码登录）----

// 管理员登录（双登录的管理入口）：只输一个密钥——docker-compose 里的
// ADMIN_PASSWORD 环境变量，不带账号字段（与原始 WebUI 一致）。
// 校验通过签发 8 小时管理会话 token，进纯管理页。
app.post('/api/admin/login', (req, res) => {
  if (!ADMIN_PASSWORD) return res.status(503).json({ error: '服务端未配置 ADMIN_PASSWORD，管理功能不可用' });
  const input = Buffer.from(String((req.body && req.body.password) || ''));
  const expected = Buffer.from(ADMIN_PASSWORD);
  const ok = input.length === expected.length && crypto.timingSafeEqual(input, expected);
  if (!ok) return res.status(401).json({ error: '管理员密钥错误' });
  res.json({ token: issueAdminToken() });
});

// 会话有效性检查
app.get('/api/admin/session', requireAdmin, (_req, res) => res.json({ ok: true }));

// 退出登录
app.post('/api/admin/logout', requireAdmin, (req, res) => {
  const token = extractBearer(req);
  if (token) adminSessions.delete(token);
  saveAdminSessions();
  res.json({ ok: true });
});

// 用户列表（含明文密码、设备型号，供 WebUI 管理展示）
app.get('/api/admin/users', requireAdmin, (_req, res) => {
  const list = Object.values(users)
    .map(u => ({
      id: u.id,
      username: u.username,
      password: u.passwordPlain || '',
      device: u.device || '',
      role: ['admin', 'vip', 'user'].includes(u.role) ? u.role : 'user',
      huangguoUnlocked: Boolean(u.huangguoUnlocked),
      avatar: u.avatar || null,
      createdAt: u.createdAt || 0,
      updatedAt: u.updatedAt || u.createdAt || 0
    }))
    .sort((a, b) => a.createdAt - b.createdAt);
  res.json({ users: list });
});

// 设置用户角色（管理员/特权组/普通用户；管理员可 NAS 下载，管理员与特权组免动态码进私密模式）
app.put('/api/admin/users/:id/role', requireAdmin, (req, res) => {
  const id = String(req.params.id);
  const user = users[id];
  if (!user) return res.status(404).json({ error: '用户不存在' });
  const role = String((req.body && req.body.role) || '').trim();
  if (!['admin', 'vip', 'user'].includes(role)) return res.status(400).json({ error: '角色只能是 admin、vip 或 user' });
  user.role = role;
  user.updatedAt = Date.now();
  flushSync('users');
  res.json({ ok: true, user: publicUser(user) });
});

// 删除用户（连带其会话、片单、头像）
app.delete('/api/admin/users/:id', requireAdmin, (req, res) => {
  const id = String(req.params.id);
  if (!users[id]) return res.status(404).json({ error: '用户不存在' });
  for (const [token, s] of Object.entries(sessions)) if (s.userId === id) delete sessions[token];
  delete library[id];
  try { fs.unlinkSync(path.join(AVATAR_DIR, id + '.jpg')); } catch { /* 无头像 */ }
  delete users[id];
  flushSync('users', 'sessions', 'library');
  res.json({ ok: true });
});

// 状态统计（状态页用，需管理员）
app.get('/api/stats', requireAdmin, (_req, res) => {
  res.json({ service: "veyra-backend", status: "ok", registerOpen });
});

// 管理台设置：开放注册开关 + 后端代理（实时生效，持久化到 settings.json，无需重启）
app.get('/api/admin/settings', requireAdmin, (_req, res) => {
  res.json({ registerOpen, backendProxy, downloadChannels });
});
app.put('/api/admin/settings', requireAdmin, (req, res) => {
  const body = req.body || {};
  if (body.registerOpen !== undefined) {
    const value = body.registerOpen;
    registerOpen = value === true || value === 'true' || value === 1 || value === '1';
  }
  if (body.backendProxy !== undefined) {
    const proxy = String(body.backendProxy).trim();
    if (proxy !== '') {
      let parsed;
      try { parsed = new URL(proxy); } catch { return res.status(400).json({ error: '代理地址格式无效' }); }
      if (!/^(http|socks5):$/.test(parsed.protocol) || !parsed.hostname)
        return res.status(400).json({ error: '代理仅支持 http:// 或 socks5://' });
    }
    backendProxy = proxy;
  }
  if (body.downloadChannels !== undefined) {
    if (!body.downloadChannels || typeof body.downloadChannels !== 'object' || Array.isArray(body.downloadChannels))
      return res.status(400).json({ error: 'downloadChannels 格式无效' });
    for (const [ch, value] of Object.entries(body.downloadChannels)) {
      if (!DOWNLOAD_CHANNELS.includes(ch)) return res.status(400).json({ error: '未知客户端渠道：' + ch });
      if (typeof value !== 'boolean') return res.status(400).json({ error: '渠道开关必须是布尔值：' + ch });
    }
    Object.assign(downloadChannels, body.downloadChannels);
  }
  saveSettings();
  res.json({ ok: true, registerOpen, backendProxy, downloadChannels });
});
// 测试后端代理连通性：按给定代理（未给则用已保存配置）抓黄果主页
app.post('/api/admin/proxy-test', requireAdmin, (req, res) => {
  const proxy = String((req.body && req.body.proxy) || '').trim();
  const target = 'https://www.google.com/generate_204';
  const started = Date.now();
  proxyFetch.requestThroughProxy(target, proxy || backendProxy, {
    headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': '*/*' },
    timeout: 8_000, maxBytes: 64 * 1024, redirects: 3,
  }, (err, result) => {
    if (err) return res.json({ ok: false, error: err.message || '连接失败' });
    if (result.status < 200 || result.status >= 400)
      return res.json({ ok: false, error: '上游返回 HTTP ' + result.status, code: result.status });
    res.json({ ok: true, target, code: result.status, ms: Date.now() - started });
  });
});

// 动态码状态（需管理员）
// 未绑定：只返回密钥，让用户导进验证器。
// 已绑定：什么都不给 —— 密钥、动态码一律不下发，后台只看「验没验过」。
// 动态码只在验证器里看；后台要改绑必须先输入当前动态码（POST /api/otp/unbind）。
app.get('/api/otp', requireAdmin, (_req, res) => {
  const otpData = ensureOtpSecret();
  const bound = Boolean(otpData.boundAt);
  const base = {
    bound,
    window: OTP_WINDOW,
    digits: OTP_DIGITS,
    lastReset: otpData.lastReset || null,
    boundAt: otpData.boundAt || null,
    expiresIn: OTP_WINDOW - (Math.floor(Date.now() / 1000) % OTP_WINDOW)
  };
  if (!bound) {
    return res.json(Object.assign({}, base, {
      secret: otpData.secret,
      otpauth: otpauthUri(otpData.secret)
    }));
  }
  // 已绑定：不再下发 code。后台显示动态码没有任何意义，只会让码离开验证器多一份拷贝。
  res.json(base);
});

// 校验绑定：用户把密钥导入验证器后，回填一次验证器生成的 6 位码来确认导入正确。
// 注意不能用 /api/otp/verify：管理员在该接口里直接免码放行，等于永远校验通过。
app.post('/api/otp/check', requireAdmin, (req, res) => {
  const input = String((req.body && req.body.code) || '').replace(/\D/g, '');
  if (input.length !== OTP_DIGITS) return res.status(400).json({ error: '请输入 6 位数字' });
  if (!verifyOtp(input)) return res.status(400).json({ error: '验证码不正确，检查验证器时间和密钥是否导入完整' });
  const otpData = ensureOtpSecret();
  otpData.boundAt = Date.now();
  saveOtpData(otpData);
  res.json({ ok: true, bound: true, verifiedAt: otpData.boundAt });
});

// 解绑：必须当场输入验证器里的动态码。验过才把 boundAt 清掉，重新下发密钥。
// 这样光有后台密码解不了绑，还得手上真有那个验证器。
app.post('/api/otp/unbind', requireAdmin, (req, res) => {
  const input = String((req.body && req.body.code) || '').replace(/\D/g, '');
  if (input.length !== OTP_DIGITS) return res.status(400).json({ error: '请输入 6 位数字' });
  if (!verifyOtp(input)) return res.status(400).json({ error: '动态码不正确，无法解绑' });
  const otpData = ensureOtpSecret();
  otpData.boundAt = null;
  saveOtpData(otpData);
  res.json({
    ok: true,
    bound: false,
    secret: otpData.secret,
    otpauth: otpauthUri(otpData.secret)
  });
});

// 验证动态码（APK 私密模式入口；需登录，验证通过后该账号永久解锁私密模式，跟账号走）
// 管理员角色免动态码：直接解锁
app.post('/api/otp/verify', (req, res) => {
  // 已登录用户（带 token）：验证通过后永久解锁私密模式（跟账号走）；管理员/特权组免码
  const header = req.headers.authorization || '';
  const match = header.match(/^Bearer\s+([a-f0-9]{64})$/i);
  const session = match && sessions[match[1]];
  const user = session && users[session.userId];
  if (user && ['admin', 'vip'].includes(user.role)) {
    user.huangguoUnlocked = true;
    user.updatedAt = Date.now();
    flushSync('users');
    return res.json({ ok: true, unlocked: true });
  }
  if (!verifyOtp(req.body && req.body.code)) return res.status(401).json({ error: '动态码不正确或已过期' });
  if (user) {
    user.huangguoUnlocked = true;
    user.updatedAt = Date.now();
    flushSync('users');
  }
  res.json({ ok: true, unlocked: !!user });
});

// ---- 黄果转发接口：APK 直连不通时绕行（只放行黄果站点/封面/视频域名）----
// 支持后端代理（WebUI 配置 backendProxy）：抓取时按配置走代理或直连；
// m3u8 列表返回前重写分片 URL 为后端代理地址，保证手机端分片请求也走后端。
const proxyCache = new Map(); // target -> { body, type, expires, bytes }（Map 插入序即 LRU 序）
const MAX_CACHE_ENTRIES = 200;
// 字节预算：以前只有条数上限，200 条大图/m3u8 理论上能冲到约 1GB 内存。
// 96MB 总预算 + 按字节 LRU 淘汰，条数上限保留。
const MAX_CACHE_BYTES = 96 * 1024 * 1024;
let proxyCacheBytes = 0;
const CACHE_TTL = { m3u8: 30_000, html: 60_000, image: 24 * 3600_000, video: 0, other: 0 };
const MAX_BYTES = { m3u8: 10 * 1024 * 1024, html: 1024 * 1024, image: 5 * 1024 * 1024, video: 50 * 1024 * 1024, other: 5 * 1024 * 1024 };
function cacheDelete(key) {
  const hit = proxyCache.get(key);
  if (hit) { proxyCacheBytes -= hit.bytes; proxyCache.delete(key); }
}
function cacheGet(key) {
  const hit = proxyCache.get(key);
  if (!hit) return null;
  if (hit.expires <= Date.now()) { cacheDelete(key); return null; }
  // LRU 触摸：删后重插挪到队尾，淘汰时先走最久没命中的
  proxyCache.delete(key);
  proxyCache.set(key, hit);
  return hit;
}
function cachePut(key, body, type, ttlMs) {
  if (ttlMs <= 0) return;
  const bytes = body.length;
  if (bytes > MAX_CACHE_BYTES) return; // 单条就超预算：不缓存，别把整池挤空
  cacheDelete(key); // 同 key 覆盖先扣掉旧账
  while (proxyCache.size >= MAX_CACHE_ENTRIES || proxyCacheBytes + bytes > MAX_CACHE_BYTES) {
    cacheDelete(proxyCache.keys().next().value);
  }
  proxyCache.set(key, { body, type, expires: Date.now() + ttlMs, bytes });
  proxyCacheBytes += bytes;
}
/* 封面解密在 sources/util.js（源网关和 huangguo-proxy 共用一份） */
function kindOf(type, body) {
  const t = String(type || '').toLowerCase();
  if (t.includes('mpegurl') || t.includes('m3u8')) return 'm3u8';
  if (body.length > 6 && body.slice(0, 7).toString('utf8') === '#EXTM3U') return 'm3u8';
  if (t.startsWith('image/')) return 'image';
  // 图片魔数兜底（源站常见 binary/octet-stream，Chrome <img> 拒绝该类型，必须识别成 image 并改写响应头）
  if (body.length >= 12) {
    const b = body.subarray(0, 12);
    if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'image';               // JPEG
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return 'image'; // PNG
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image'; // GIF
    if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
        b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image'; // WEBP
  }
  if (t.startsWith('text/') || t.includes('html') || t.includes('xml') || t.includes('json')) return 'html';
  if (t.includes('mp2t') || t.includes('mp4') || t.includes('m4s') || t.includes('octet-stream')) return 'video';
  return 'other';
}
// 媒体资源放行任意公网域名（CDN 域名无法枚举）：视频分片/图片/无扩展名 hls 路径；拒绝内网地址防 SSRF
const MEDIA_PATH_RE = /\.(m3u8|ts|mp4|m4s|flv|key|jpg|jpeg|png|webp|gif|avif)(\?|#|$)|(?:hls|vod|live|media|segment|index)\//i;
// isPrivateHost 的实现搬到 ssrf-guard.js：原来的前缀表漏了 192.168/16、CGNAT 和整个 IPv6，
// 而且只判断字符串，域名解析到 127.0.0.1 照样能过。
const huangguoProxy = async (req, res) => {
  const target = String(req.query.url || '');
  console.log('[proxy]', new Date().toISOString(), 'REQ', (req.headers['user-agent'] || '').slice(0, 24), target.slice(0, 120));
  let parsed;
  try { parsed = new URL(target); } catch { return res.status(400).json({ error: '无效地址' }); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    return res.status(400).json({ error: '仅支持 http/https' });
  // 先做同步的内网判断，报错才准确（否则 127.0.0.1 会被下面的媒体规则截胡，提示看不出是 SSRF）
  if (isPrivateHostname(parsed.hostname))
    return res.status(403).json({ error: '代理拒绝内网地址（防 SSRF）' });
  const isMedia = MEDIA_PATH_RE.test(parsed.pathname + parsed.search);
  // 白名单命中的源站随便抓；其余只放行媒体资源，避免这个匿名端点被当成通用代理
  if (PROXY_STRICT && !HUANGGUO_HOST_RE.test(parsed.hostname) && !isMedia)
    return res.status(403).json({ error: '代理只转发媒体资源' });
  // 域名解析校验：解析到 127.0.0.1 / 192.168.x 的域名同样拒绝
  try { await assertPublicUrl(target); }
  catch (error) { return res.status(403).json({ error: error.message }); }
  // 播放取址接口 2026-11 起改成 POST /api/videos/:id/episodes/:ep/playback（body 为空 JSON）。
  // 客户端带 method=POST 来，这里原样转发；GET 保持老行为。
  const upstreamMethod = String(req.query.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
  const cached = upstreamMethod === 'GET' ? cacheGet(target) : null;
  if (cached) {
    console.log('[proxy]', new Date().toISOString(), 'HIT', cached.type, target.slice(0, 90));
    let cbody = cached.body;
    if (cached.type.startsWith('image/')) {
      const dec = decryptHuangguoCover(cbody);
      if (dec !== cbody) cbody = dec;
    }
    res.setHeader('Content-Type', cached.type);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Proxy-Cache', 'hit');
    return res.end(cbody);
  }
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36',
    'Accept': '*/*',
  };
  headers['Referer'] = req.query.ref ? String(req.query.ref) : `${parsed.protocol}//${parsed.hostname}/`;
  if (upstreamMethod === 'POST' && !String(headers['Content-Type'] || '').toLowerCase().includes('json'))
    headers['Content-Type'] = 'application/json';
  // https 握手失败自动降级 http 重试（部分 CDN 如 tp1.drleao.cn 的 https 端口不稳，源站 m3u8 内引用其子 m3u8/分片）
  const attempt = (u, retriedHttp) => {
    // curl globbing 安全：源站分片文件名可能含未编码的 ()[]{}，curl 会按 glob 解析报 error 3
    u = String(u).replace(/[\[\]\(\)\{\}]/g, c => encodeURIComponent(c));
    proxyFetch.requestThroughProxy(u, backendProxy, {
      headers, timeout: 25_000, maxBytes: 50 * 1024 * 1024, redirects: 5,
      guard: assertPublicUrl,   // 每一跳重定向都要过公网校验，否则 302 到内网就绕过去了
      method: upstreamMethod, body: upstreamMethod === 'POST' ? (req.body || {}) : null,
    }, (err, result) => {
      if (err) {
        console.log('[proxy]', new Date().toISOString(), 'ERR', (err.message || '').slice(0, 120), u.slice(0, 90));
        if (!retriedHttp && u.startsWith('https://') && /TLS|SSL|eof|handshake|connect/i.test(err.message || '')) {
          console.log('[proxy] https 握手失败，降级 http 重试', u.slice(0, 90));
          return attempt('http://' + u.slice(8), true);
        }
        if (!res.headersSent) return res.status(502).json({ error: '上游站点连接失败: ' + (err.message || '') });
        return res.end();
      }
      if (result.status < 200 || result.status >= 300)
        return res.status(502).json({ error: '上游站点返回 ' + result.status });
      let type = String(result.headers['content-type'] || 'text/html; charset=utf-8');
      let body = result.body;
      let kind = kindOf(type, body);
      // 图片扩展名优先：黄果加密封面 body 无图片魔数（AES 密文），必须按 URL 扩展名识别为图片再解密
      const urlExt = (parsed.pathname.match(/\.(jpe?g|png|webp|gif|avif|bmp)$/i) || [])[1] || '';
      if (urlExt) kind = 'image';
      if (body.length > MAX_BYTES[kind]) {
        return res.status(502).json({ error: '响应超过大小限制（' + MAX_BYTES[kind] + ' 字节）' });
      }
      if (kind === 'image') {
        // 源站常见 binary/octet-stream，Chrome <img> 拒绝渲染：按扩展名强制改写为 image/*
        const ext = urlExt;
        const ctMap = { jpeg: 'image/jpeg', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', bmp: 'image/bmp' };
        type = ctMap[ext.toLowerCase()] || 'image/jpeg';
        // 黄果封面为 AES-CBC 加密数据（170KB 乱码），解密后才是真图
        const dec = decryptHuangguoCover(body);
        if (dec !== body) { body = dec; type = ctMap[ext.toLowerCase()] || 'image/jpeg'; }
      }
      if (kind === 'm3u8') {
        type = 'application/vnd.apple.mpegurl; charset=utf-8';
        // 重写 m3u8：普通 URI 行 + #EXT-X-KEY/#EXT-X-MAP 的 URI="..." 全部包一层后端代理
        // 协议跟随访问方式：公网经反代 TLS 终止后本服务收到的是 HTTP（req.protocol 不可靠），
        // 故公网域名固定 https、局域网/本机保持 http；host 用请求真实 Host（反代透传）。
        // 附加 ref=<源站>：分片/CDN 防盗链校验 Referer 需为播放页域名（此前传 CDN 自身域名会 403）
        const proxyHost = String(req.headers.host || '');
        const proxyHostOnly = proxyHost.split(':')[0].toLowerCase();
        const privateHostRe = /^(localhost|127\.0\.0\.1|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
        const base = `${privateHostRe.test(proxyHostOnly) ? 'http' : 'https'}://${proxyHost}/api/huangguo-proxy?url=`;
        const ref = req.query.ref ? '&ref=' + encodeURIComponent(String(req.query.ref)) : '';
        // 解包源站自带代理层：video.225600.xyz:1314/api/huangguo-proxy?url=<真实分片>
        // 该网关对后端拒绝（502/握手失败），但其 url 参数即真实 CDN 地址（tpX.drleao.cn，后端已验证可直抓）
        const unwrapHgProxy = (uri) => {
          try {
            const u = new URL(uri);
            if (u.hostname.includes('video.225600.xyz') && /\/api\/huangguo-proxy$/.test(u.pathname)) {
              const inner = u.searchParams.get('url');
              if (inner) return new URL(inner).toString();
            }
          } catch { /* 保留原样 */ }
          return uri;
        };
        let text = body.toString('utf8');
        text = text.replace(/(URI=")([^"]+)(")/g, (_m, a, uri, c) => {
          try { return a + base + encodeURIComponent(new URL(unwrapHgProxy(uri), u).toString()) + ref + c; }
          catch { return _m; }
        });
        text = text.replace(/^(?!#)(.+)$/gm, (line) => {
          const uri = line.trim();
          if (!uri) return line;
          try { return base + encodeURIComponent(new URL(unwrapHgProxy(uri), u).toString()) + ref; }
          catch { return line; }
        });
        body = Buffer.from(text, 'utf8');
      }
    if (kind === 'm3u8' || kind === 'html' || kind === 'image') cachePut(u, body, type, CACHE_TTL[kind]);
    console.log('[proxy]', new Date().toISOString(), 'RES', kind, 'bytes=' + body.length, u.slice(0, 90));
    res.status(200);
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Proxy-Cache', 'miss');
    res.end(body);
    });
  };
  attempt(target, false);
};
// GET 兼容旧客户端；POST 用于 2026-11 起的播放取址接口（/episodes/:ep/playback）
app.get('/api/huangguo-proxy', huangguoProxy);
app.post('/api/huangguo-proxy', huangguoProxy);

// 私密模式多源网关（剧果 / 野果 / 帝果 / 禁果短剧 / 黄果视频 / 黄果 AI / 黄果旧版）。
// 解析集中在这里，四端只传「哪个源、哪一页」，播放走 /api/sources/stream 令牌地址。
// 鉴权同时接受账号 token 与 WebUI 管理员 token（WebUI 也要能浏览私密源）。
const sourceGate = (req, res, next) => {
  const token = (String(req.headers.authorization || '').match(/^Bearer\s+(\S+)$/) || [])[1] || '';
  const session = token && sessions[token];
  if (session && users[session.userId]) { req.user = users[session.userId]; touchSession(session); return next(); }
  const expiry = token && adminSessions.get(token);
  if (expiry && expiry > Date.now()) { req.user = { id: 'admin', role: 'admin', username: 'admin' }; return next(); }
  return res.status(401).json({ error: '登录已失效，请重新登录' });
};
// 私密多源网关：「仅代理」通道没带客户端代理地址时，退回管理台配置的后端代理
require('./sources').mount(app, { gate: sourceGate, getProxy: () => backendProxy });

// 代理诊断：管理员可查看任意 URL 的代理判定与结果（排查封面/分片 403）
app.get('/api/debug/proxy', requireAdmin, (req, res) => {
  const target = String(req.query.url || '');
  let parsed;
  try { parsed = new URL(target); } catch { return res.json({ ok: false, error: '无效地址', target }); }
  const isMedia = MEDIA_PATH_RE.test(parsed.pathname + parsed.search);
  const verdict = isPrivateHostname(parsed.hostname) ? '拒绝:内网地址' : '放行:公网资源';
  const attempted = [];
  const attemptDbg = (u, retriedHttp) => {
    attempted.push(u.slice(0, 200));
    proxyFetch.requestThroughProxy(u, backendProxy, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13) Mobile', 'Referer': `${parsed.protocol}//${parsed.hostname}/` },
      timeout: 20_000, maxBytes: 20 * 1024 * 1024, redirects: 5,
      guard: assertPublicUrl,
    }, (err, result) => {
      if (err) {
        if (!retriedHttp && u.startsWith('https://') && /TLS|SSL|eof|handshake|connect/i.test(err.message || '')) {
          console.log('[debug] https 握手失败，降级 http 重试', u.slice(0, 90));
          return attemptDbg('http://' + u.slice(8), true);
        }
        return res.json({ ok: false, verdict, error: String(err.message || err), target: u.slice(0, 200), attempted });
      }
      return res.json({
        ok: result.status >= 200 && result.status < 300,
        verdict, status: result.status,
        contentType: String(result.headers['content-type'] || ''),
        bytes: result.body.length,
        target: u.slice(0, 200),
        attempted,
        cors: (() => {
          const h = result.headers || {};
          const acao = h['access-control-allow-origin'];
          const acah = h['access-control-allow-headers'];
          const acam = h['access-control-allow-methods'];
          return { 'access-control-allow-origin': acao || null, 'access-control-allow-headers': acah || null, 'access-control-allow-methods': acam || null };
        })(),
      });
    });
  };
  attemptDbg(target, false);
});

// 站点 HTML 特征诊断：拉页面原文，提取 img/background/poster 标签样例（定位封面解析）
app.get('/api/debug/site', requireAdmin, (req, res) => {
  const target = String(req.query.url || '');
  let parsed;
  try { parsed = new URL(target); } catch { return res.json({ ok: false, error: '无效地址', target }); }
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36',
    'Referer': `${parsed.protocol}//${parsed.hostname}/`, 'Accept': '*/*',
  };
  proxyFetch.requestThroughProxy(target, backendProxy, { headers, timeout: 20_000, maxBytes: 20 * 1024 * 1024, redirects: 5 }, (err, result) => {
    if (err) return res.json({ ok: false, error: String(err.message || err), target });
    if (result.status < 200 || result.status >= 300)
      return res.json({ ok: false, status: result.status, error: '上游返回 ' + result.status, target });
    const text = result.body.toString('utf8');
    const out = { ok: true, url: target, status: result.status, bytes: text.length };
    out.imgs = [];
    let m, re = /<img[^>]*>/gi, n = 0;
    while ((m = re.exec(text)) !== null && out.imgs.length < 15) out.imgs.push(m[0].slice(0, 160));
    out.backgrounds = [];
    re = /<(?:div|a|li|span|section)[^>]+style=["'][^"']*(?:background|background-image)[^"']*["'][^>]*>/gi;
    while ((m = re.exec(text)) !== null && out.backgrounds.length < 10) out.backgrounds.push(m[0].slice(0, 160));
    out.posters = [];
    re = /<video[^>]+poster=["'][^"']+["']/gi;
    while ((m = re.exec(text)) !== null && out.posters.length < 5) out.posters.push(m[0].slice(0, 160));
    out.attrUrls = [];
    re = /(?:data-src|data-original|data-lazy|src|data-cover|data-img)="([^"]+)"|url\(\s*['"]?([^'")\s]+)['"]?\s*\)/gi;
    while ((m = re.exec(text)) !== null && out.attrUrls.length < 20) out.attrUrls.push((m[1] || m[2] || '').slice(0, 160));
    // 解密脚本探测：页面内嵌 script 中含封面域名/解密关键词的片段 + 外部 JS 列表
    out.decryptHints = [];
    re = /<script[^>]*>([\s\S]{0,600}?)(?:pic\.drleao\.cn|upload_01|decrypt|decode|xor|aes|createObjectURL|atob\(|backgroundImage|background-image|\.jpe?g\?auth_key)([\s\S]{0,300}?)<\/script>/gi;
    while ((m = re.exec(text)) !== null && out.decryptHints.length < 6)
      out.decryptHints.push((m[1] + '‖' + m[2]).replace(/\s+/g, ' ').slice(0, 420));
    out.scriptSrcs = [];
    re = /<script[^>]+src=["']([^"']+)["'][^>]*>/gi;
    while ((m = re.exec(text)) !== null && out.scriptSrcs.length < 12) out.scriptSrcs.push(m[1].slice(0, 160));
    // 条目 HTML 特征：优先抓卡片（hg-drama-card class），无则抓非搜索建议的 /video/ 链接
    out.entries = [];
    re = /<a[^>]*class=["'][^"']*hg-drama-card[^"']*["'][^>]*>[\s\S]{0,700}?<\/a>/gi;
    while ((m = re.exec(text)) !== null && out.entries.length < 3) out.entries.push(m[0].replace(/\s+/g, ' ').slice(0, 340));
    if (!out.entries.length) {
      re = /<a[^>]*href=["'][^"']*\/video\/\d+[^"']*["'][^>]*>[\s\S]{0,500}?<\/a>/gi;
      while ((m = re.exec(text)) !== null && out.entries.length < 3) {
        if (m[0].includes('hg-search-suggest') || m[0].includes('nav') || m[0].includes('menu')) continue;
        out.entries.push(m[0].replace(/\s+/g, ' ').slice(0, 340));
      }
    }
    res.json(out);
  });
});

// 健康检查
// ---- 下载任务（NAS 整剧下载+合并，需登录；管理员会话可见/可删全部）----
function isAdminRequest(req) {
  const match = String(req.headers.authorization || '').match(/^Bearer\s+([a-f0-9]{64})$/i);
  return !!match && (adminSessions[match[1]] || 0) > Date.now();
}
// NAS 下载任务：管理员看全部；普通账号只能建/看自己名下的任务
// （电脑端用账号 token 发起「下载到 NAS」，不能再要求必须是管理员）
const ADMIN_OWNER = 'admin';

/** 解析下载相关接口的调用者：管理员会话 → 管理员；账号 token → 该账号。 */
function downloadActor(req) {
  const token = extractBearer(req);
  const expiry = token && adminSessions.get(token);
  if (expiry && Date.now() <= expiry) {
    adminSessions.set(token, Date.now() + ADMIN_SESSION_TTL_MS);
    return { owner: ADMIN_OWNER, isAdmin: true, userId: '', user: null };
  }
  const session = token && sessions[token];
  const user = session && users[session.userId];
  if (!user) return null;
  session.lastSeen = Date.now();
  /* 账号体系里的 role=admin 也是管理员，看全部任务。
     以前这里写死 isAdmin:false，只认管理台密码会话，
     于是 WebUI 建的任务（owner='admin'）在管理员手机上一条都看不到，
     反过来管理台却能看到手机建的任务 —— 两头不对称。 */
  return { owner: user.id, isAdmin: user.role === 'admin', userId: user.id, user };
}

function requireDownloadAuth(req, res, next) {
  const actor = downloadActor(req);
  if (!actor) return res.status(401).json({ error: '登录已失效，请重新登录' });
  req.actor = actor;
  next();
}
app.post('/api/download/tasks', requireDownloadAuth, (req, res) => {
  try {
    /* 管理台代账号建任务时必须落到那个账号名下：WebUI 的下载弹窗会选「下到谁的账号」，
       以前这个 userId 只用在设备/存储分支，NAS 分支一律挂在 admin 名下，
       导致被选中的账号在手机端永远看不到这条任务。 */
    let owner = req.actor.owner;
    const asUser = String((req.body && (req.body.userId || req.body.owner)) || '').trim();
    if (req.actor.isAdmin && asUser && users[asUser]) owner = asUser;
    const task = downloader.createTask({
      source: req.body.source, title: req.body.title, seriesId: req.body.seriesId,
      episodes: req.body.episodes, owner, cover: req.body.cover,
    });
    res.json({ task });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/download/tasks', requireDownloadAuth, (req, res) => {
  res.json({ tasks: downloader.listTasks(req.actor.owner, req.actor.isAdmin) });
});
app.get('/api/download/tasks/:id', requireDownloadAuth, (req, res) => {
  const task = downloader.getTask(req.params.id, req.actor.owner, req.actor.isAdmin);
  if (!task) return res.status(404).json({ error: '任务不存在' });
  res.json({ task });
});
app.delete('/api/download/tasks/:id', requireDownloadAuth, (req, res) => {
  if (!downloader.deleteTask(req.params.id, req.actor.owner, req.actor.isAdmin))
    return res.status(404).json({ error: '任务不存在' });
  res.json({ ok: true });
});
// 任务分集文件信息（供手机拉取：转发模式 = NAS 下载完 → 手机拉 mp4 → 删 NAS 原文件）
app.get('/api/download/tasks/:id/episodes', requireDownloadAuth, (req, res) => {
  try {
    const t = downloader.getRawTask(req.params.id, req.actor.owner, req.actor.isAdmin);
    if (!t) return res.status(404).json({ error: '任务不存在' });
    const dir = downloader.taskDirOf(t);
    const fs2 = require('fs');
    const eps = [];
    /* 集号必须用任务里的真实集号：只下 16/19/21 时，文件名是「第16集.mp4」…
     * 以前按数组下标写 i+1，返回的 1/2/3 在目录里根本不存在，手机端拿去拼地址就 404。 */
    for (const ep of t.episodes) {
      const no = Number(ep && ep.index) || 0;
      if (no <= 0) continue;
      const name = downloader.epName(no);
      const f = downloader.safeJoin(dir, name);
      let size = 0, exists = false;
      try { exists = fs2.existsSync(f); if (exists) size = fs2.statSync(f).size; } catch { /* ignore */ }
      /* done 才是「可以给手机」：文件可能还在转 H.265（先写 .h265.mp4 再替换），
       * 此时 exists=true 但内容还是旧的 H.264 大文件。_ok 在转码完成后才置位。 */
      eps.push({ index: no, name, exists, size, done: !!ep._ok });
    }
    res.json({ taskId: t.id, title: t.title, episodes: eps });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// 单集文件流式下载（鉴权 + 路径安全校验）
app.get('/api/download/files/:id/:index', requireDownloadAuth, (req, res) => {
  try {
    const t = downloader.getRawTask(req.params.id, req.actor.owner, req.actor.isAdmin);
    if (!t) return res.status(404).json({ error: '任务不存在' });
    const idx = parseInt(req.params.index, 10);
    if (idx === 0) {
      // index=0：拉取 NAS 合并产物。优先用任务记录的 output 路径（本地导入任务产物就在原文件夹）。
      if (t.output && require('fs').existsSync(t.output)) return res.sendFile(t.output);
      const dir = downloader.taskDirOf(t);
      /* 分集可能被系统撞名成「第16集_1793285687971.mp4」，也算分集，
       * 否则会被当成合并产物发出去，播到一半就断。 */
      const merged = require('fs').readdirSync(dir).find(k => k.endsWith('.mp4') && !/^第\d+集(?:_\d+)?\.mp4$/.test(k));
      if (!merged) return res.status(404).json({ error: '合并产物不存在' });
      return res.sendFile(downloader.safeJoin(dir, merged));
    }
    /* :index 是「真实集号」（文件 第16集.mp4 ↔ 16）。
     * 旧客户端（≤0.28.36）传的是「第几个分集」，这里兜底映射一次，避免升级包没到位时全 404。 */
    const nums = t.episodes.map(e => Number(e && e.index) || 0).filter(n => n > 0);
    let epNo = idx;
    if (!nums.includes(idx)) {
      if (idx >= 1 && idx <= nums.length) epNo = nums[idx - 1];
      else return res.status(400).json({ error: '集数非法' });
    }
    let f = downloader.safeJoin(downloader.taskDirOf(t), downloader.epName(epNo));
    // 本地导入任务：单集是用户原始文件名，按集号从原文件夹里现找
    if (t.localImport && t.localDir && !require('fs').existsSync(f)) {
      const hit = require('fs').readdirSync(t.localDir).find(k =>
        k.endsWith('.mp4') && downloader.parseLocalEpisodeIndex(k) === epNo);
      if (hit) f = downloader.safeJoin(t.localDir, hit);
    }
    if (!require('fs').existsSync(f)) return res.status(404).json({ error: `第 ${epNo} 集文件不存在` });
    res.sendFile(f);
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/download/merge', requireDownloadAuth, (req, res) => {
  try {
    // keepEpisodes：客户端弹窗里选的「合并后是否删除分集」，不传就用服务端默认
    const keep = typeof req.body.keepEpisodes === 'boolean' ? { keepEpisodes: req.body.keepEpisodes } : undefined;
    const task = downloader.mergeTask(String(req.body.id || ''), req.actor.owner, req.actor.isAdmin, keep);
    if (!task) return res.status(404).json({ error: '任务不存在' });
    res.json(task);
  } catch (e) { res.status(400).json({ error: e && e.message ? e.message : '合并失败' }); }
});
// 扫描挂载目录里的本地视频（如 /video/<剧名>/万妖图录传 - S01E01 - 第 1 集.mp4），
// 按剧名生成可合并的下载任务。放好文件后手机下载页下拉刷新即可看到，也可手动调此接口。
app.post('/api/download/import-local', requireDownloadAuth, (req, res) => {
  try {
    const result = downloader.importLocalVideos();
    res.json({ ok: true, ...result });
  } catch (e) { res.status(400).json({ error: e && e.message ? e.message : '扫描本地视频失败' }); }
});
app.post('/api/download/retry-failed', requireDownloadAuth, (req, res) => {
  try {
    const task = downloader.retryFailedEpisodes(String(req.body.id || ''), req.actor.owner, req.actor.isAdmin);
    if (!task) return res.status(404).json({ error: '任务不存在' });
    res.json(task);
  } catch (e) { res.status(400).json({ error: e && e.message ? e.message : '重试失败' }); }
});

/* ---------------- 下载目标：本机 / NAS / 在线设备 / 远程存储 ---------------- */

/** 下载目标里挑一台（同账号）。电视端没有下载器，一律挡在这里。 */
function pickDownloadDevice(userId, deviceId) {
  const device = deviceHub.list(userId).find(item => item.id === deviceId);
  if (!device) throw new Error('设备不在这个账号下，重新登录一下');
  // TV 版不承担下载：指令推过去只会一直躺在队列里等一个永远不会来的执行者
  if (device.platform === 'tv') throw new Error('电视端不承担下载，请选择手机、电脑或服务器');
  return device;
}

/** 把远程存储配置打包给设备（设备端 RemoteStore 认识的字段）。 */
function remotePayload(storage) {
  return {
    id: storage.localId || '',
    type: storage.type,
    name: storage.name,
    host: storage.host,
    port: storage.port,
    secure: !!storage.secure,
    insecure: true,
    user: storage.user || '',
    pass: storage.pass || '',
    share: storage.share || '',
    path: storage.path || '',
    cleanup: storage.cleanup !== false,
  };
}

/**
 * 统一入口：电脑 / WebUI 点「下载」时带 target 说清楚要下到哪儿。
 *  - nas     后端自己下（默认）
 *  - device  推一条指令给某台在线设备，设备本地下载
 *  - storage WebDAV 由后端下完直传；SMB / FTP 交给添加它的设备中转
 */
function dispatchDownload(actor, body) {
  const target = body.target && typeof body.target === 'object' ? body.target : { kind: 'nas' };
  const userId = actor.userId || String(body.userId || '');
  if (!userId) throw new Error('缺少账号信息');
  const title = String(body.title || '').slice(0, 120);
  const seriesId = String(body.seriesId || body.id || '').trim();
  const cover = String(body.cover || '').slice(0, 500);
  const source = body.source === 'huangguo' ? 'huangguo' : 'hongguo';
  const episodes = (Array.isArray(body.episodes) ? body.episodes : [])
    .map(n => Number(n)).filter(n => Number.isInteger(n) && n > 0 && n <= 999);
  if (!seriesId) throw new Error('缺少剧集 id');
  if (!episodes.length) throw new Error('请至少选择 1 集');
  if (episodes.length > 500) throw new Error('单次最多 500 集');

  const payload = { source, title, seriesId, cover, episodes: [...new Set(episodes)].sort((a, b) => a - b) };

  if (target.kind === 'device') {
    const deviceId = String(target.deviceId || '');
    const device = pickDownloadDevice(userId, deviceId);
    const command = deviceHub.createCommand(deviceId, payload, 'download');
    return {
      ok: true, mode: 'device', commandId: command.id,
      device: device.name,
      message: device.online ? `已推送到 ${device.name}，马上开始下载` : `${device.name} 当前离线，上线后自动开始`,
    };
  }

  if (target.kind === 'storage') {
    const storage = storages.find(String(target.storageId || ''), userId);
    if (!storage) throw new Error('存储不存在或已被删除');
    if (storage.type === 'webdav') {
      const task = downloader.createTask({
        ...payload, owner: actor.owner,
        upload: { storageId: storage.id, storageName: storage.name, userId, status: 'pending' },
      });
      return { ok: true, mode: 'nas-upload', task, storage: storage.name, message: `下载完成后自动传到 ${storage.name}` };
    }
    // SMB / FTP：后端多半够不着，交给添加它的设备（在同一个局域网）中转
    if (!storage.deviceId) throw new Error(`${storage.type.toUpperCase()} 需要由一台在线设备中转：请在手机或电脑上添加这条存储`);
    const device = pickDownloadDevice(userId, storage.deviceId);
    const command = deviceHub.createCommand(storage.deviceId, {
      ...payload,
      remote: remotePayload(storage),
      remoteName: storage.name,
    }, 'download');
    return {
      ok: true, mode: 'relay', commandId: command.id,
      device: device.name,
      message: `由 ${device.name} 下载并传到 ${storage.name}`,
    };
  }

  const task = downloader.createTask({ ...payload, owner: actor.owner });
  return { ok: true, mode: 'nas', task };
}

// 电脑端：账号 token
app.post('/api/download/dispatch', requireDownloadAuth, (req, res) => {
  try {
    const result = dispatchDownload(req.actor, req.body || {});
    res.json(result);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// WebUI：管理员会话 + 选中的账号
app.post('/api/admin/download/dispatch', requireAdmin, (req, res) => {
  try {
    const body = req.body || {};
    const userId = String(body.userId || '').trim();
    /* 归属给被选中的账号，而不是固定的 'admin'：
       管理台只是「代这个账号下」，下完该账号的手机/电脑端要能看到这条任务。 */
    const actor = { owner: userId || ADMIN_OWNER, isAdmin: true, userId, user: null };
    res.json(dispatchDownload(actor, body));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

/* ---------------- 远程存储登记 ---------------- */
app.get('/api/storages', auth, (req, res) => {
  res.json({ storages: storages.list(req.user.id) });
});
app.post('/api/storages', auth, (req, res) => {
  try { res.json({ storage: storages.save(req.user.id, req.body || {}) }); }
  catch (e) { res.status(e.statusCode || 400).json({ error: e.message }); }
});
app.delete('/api/storages/:id', auth, (req, res) => {
  res.json({ ok: storages.remove(String(req.params.id || ''), req.user.id) });
});
// 手机端恢复：重装/换机后把账号下的远程服务器配置（含口令）拉回本地
app.get('/api/storages/restore', auth, (req, res) => {
  res.json({ storages: storages.restore(req.user.id) });
});
// 管理台：设备改名（不需要动态码）
app.post('/api/admin/devices/rename', requireAdmin, (req, res) => {
  const id = String((req.body && req.body.id) || '').trim();
  const device = deviceHub.list('').find((item) => item.id === id);
  if (!device) return res.status(404).json({ error: '设备不存在' });
  try { res.json({ device: deviceHub.rename(id, device.userId, String((req.body && req.body.name) || '')) }); }
  catch (e) { res.status(e.statusCode || 400).json({ error: e.message }); }
});
app.get('/api/admin/storages', requireAdmin, (req, res) => {
  res.json({ storages: storages.list(String(req.query.userId || '').trim()) });
});

/* 上传监视器：任务合并完成后，把成品 PUT 到所选 WebDAV，并回报状态。 */
let uploading = false;
setInterval(async () => {
  if (uploading) return;
  uploading = true;
  try {
    const tasks = downloader.listTasks('', true);
    for (const task of tasks) {
      const upload = task.upload;
      if (!upload || upload.status !== 'pending' || task.status !== 'done' || !task.output) continue;
      downloader.patchTask(task.id, { upload: { ...upload, status: 'uploading', startedAt: Date.now() } });
      try {
        const fileName = path.basename(task.output);
        const result = await storages.upload(upload.storageId, upload.userId, task.output, fileName);
        const storage = storages.find(upload.storageId, upload.userId);
        let patch = { upload: { ...upload, status: 'done', url: result.url, finishedAt: Date.now() } };
        if (storage && storage.cleanup !== false) {
          try { fs.rmSync(task.output, { force: true }); } catch { /* 删不掉就留着 */ }
          patch = { ...patch, output: '' };
        }
        downloader.patchTask(task.id, patch);
        console.log(`[upload] ${task.title} → ${upload.storageName}（${(result.size / 1048576).toFixed(1)}MB）`);
      } catch (error) {
        console.log(`[upload] ${task.title} 上传失败：${error.message}`);
        downloader.patchTask(task.id, { upload: { ...upload, status: 'failed', error: error.message } });
      }
    }
  } catch (error) {
    console.log('[upload] 扫描失败：' + error.message);
  } finally {
    uploading = false;
  }
}, 5000);

// ---- 客户端更新（后端缓存优先）----
// 客户端先问这里：有新版直接给本机下载地址，比让它去连 GitHub 稳得多。
// 后端还没拉到包时回 preparing，客户端据此回退 GitHub，不会卡住。
// 关掉的渠道不走后端分发，改 GitHub Release 直链（省后端流量，用户仍能下）。
// 只解析资产直链（5 分钟缓存的小 JSON），包本体由用户浏览器直连 GitHub。
function githubAssetUrl(channel, format, cb) {
  if (typeof format === 'function') { cb = format; format = ''; }
  latestReleaseForClient((err, rel) => {
    if (err || !rel) return cb(null, 'https://github.com/gybeyond1/Veyra/releases/latest');
    const asset = (rel.assets || []).find(a => a && typeof a.name === 'string' && clientMatchesChannel(channel, a.name, format));
    cb(null, (asset && asset.browser_download_url) || 'https://github.com/gybeyond1/Veyra/releases/latest');
  });
}
// 登录页下载入口保留全部：开=后端分发，关=GitHub 直链（公开只读）
app.get('/api/app/download-channels', (_req, res) => {
  const disabled = DOWNLOAD_CHANNELS.filter(ch => !channelEnabled(ch));
  if (!disabled.length) return res.json({ channels: downloadChannels, github: {} });
  latestReleaseForClient((err, rel) => {
    const github = {};
    for (const ch of disabled) {
      const find = (format) => { const a = !err && rel && (rel.assets || []).find(x => x && typeof x.name === 'string' && clientMatchesChannel(ch, x.name, format)); return (a && a.browser_download_url) || 'https://github.com/gybeyond1/Veyra/releases/latest'; };
      github[ch] = find('');
      if (ch === 'linux' || ch === 'linux-arm64') { github[ch + ':deb'] = find('deb'); github[ch + ':appimage'] = find('appimage'); }
    }
    res.json({ channels: downloadChannels, github });
  });
});
app.get('/api/app-update', (req, res) => {
  const channel = req.query.channel === 'tv' ? 'tv' : 'mobile';
  if (!channelEnabled(channel)) return res.json({ status: 'disabled', version: String(req.query.current || '') });
  const current = String(req.query.current || '').trim();
  try { res.json(appUpdater.status(channel, current)); }
  catch (e) { res.status(500).json({ status: 'none', error: e.message }); }
});

// 桌面端更新检测：跟 /api/app-update 同一个缓存，只是桌面端要的是 exe 和完整下载地址。
app.get('/api/app/latest', (req, res) => {
  const platform = ['desktop', 'linux', 'linux-arm64', 'ios', 'tv'].includes(req.query.platform) ? req.query.platform : 'mobile';
  const current = String(req.query.current || '').trim();
  if (!channelEnabled(platform)) return res.json({ version: current, url: '', size: 0, notes: '', ready: true, disabled: true });
  try {
    const status = appUpdater.status(platform, current);
    if (status.status === 'available') {
      return res.json({
        version: status.version,
        url: status.url,
        size: status.size || 0,
        notes: status.notes || '',
        ready: true,
      });
    }
    // 还没拉到包：先告诉客户端当前最新版本号，界面不至于一片空白
    res.json({
      version: status.version || current,
      url: '',
      size: 0,
      notes: '',
      ready: status.status !== 'preparing',
    });
  } catch (e) {
    res.status(500).json({ error: e && e.message ? e.message : '查询失败' });
  }
});

// ---- 手动触发检查/下载 ----
// WebUI 那个「立即检查更新」按钮、以及 App/TV 里点「检查更新」都打这里：
// 立刻查一次最新版本，有新版就下（channel 决定先下哪个渠道的包），没新版什么都不做。
// 立即返回，进度看 /api/update/progress；不要在这里等下载完（一次 10MB+ 会顶到超时）。
app.post('/api/update/check', (req, res) => {
  const raw = String((req.query && req.query.channel) || '').toLowerCase();
  const channel = ['tv', 'desktop', 'linux', 'linux-arm64', 'ios', 'pad', 'tvlegacy'].includes(raw) ? raw : raw === 'mobile' ? 'mobile' : 'all';
  if (channel !== 'all' && !channelEnabled(channel))
    return res.json({ ok: true, channel, started: false, disabled: true });
  try { res.json(Object.assign({ ok: true, channel }, appUpdater.checkNow(channel))); }
  catch (e) { res.status(500).json({ ok: false, channel, error: e && e.message ? e.message : '检查失败' }); }
});

// 手动检查的进度：version / checkedAt / channels.mobile.ready / progress.percent
app.get('/api/update/progress', (_req, res) => {
  try { res.json(Object.assign({ ok: true }, appUpdater.snapshot())); }
  catch (e) { res.status(500).json({ ok: false, error: e && e.message ? e.message : '查询失败' }); }
});

// ---- GitHub Release Webhook：发版瞬间开始拉包 ----
// 定时器是 10 分钟一轮，发版后最长要等十分钟后端才有包。这里让 GitHub 主动敲门：
// release 一 published 就当场排进下载队列，省掉整段等待。
// 没配 GITHUB_WEBHOOK_SECRET 时这个端点等于不存在（404），公网扫描摸不到东西。
mountReleaseHook(app, { updater: appUpdater, log: (m) => console.log(m) });

// 更新包下载：只发清单里登记过的文件（fileOf 做白名单 + 路径校验），支持 Range 续传。
app.get('/api/app-download/:channel/:file', (req, res) => {
  if (!channelEnabled(req.params.channel))
    return githubAssetUrl(req.params.channel, (_e, url) => res.redirect(302, url));
  const file = appUpdater.fileOf(req.params.channel, req.params.file);
  if (!file) return res.status(404).json({ error: '更新包不存在或还没准备好' });
  res.setHeader('Content-Type', /\.exe$/i.test(file)
    ? 'application/vnd.microsoft.portable-executable'
    : 'application/vnd.android.package-archive');
  res.setHeader('Content-Disposition', `attachment; filename="${path.basename(file)}"`);
  res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
  res.sendFile(file);
});

app.get('/api/health', (_req, res) => {
  const update = appUpdater.manifest;
  // 取流链自述：入口脚本把签名 / 取流服务状态写进 /tmp/veyra-state，
  // 「播不了」时先看这里，一眼分清是后端没起、签名没就绪还是上游空片源。
  const readState = (name) => {
    try { return fs.readFileSync(`/tmp/veyra-state/${name}`, 'utf8').trim() || 'unknown'; }
    catch { return 'unknown'; }
  };
  res.json({
    code: 200, service: 'veyra-backend', status: 'ok', time: Date.now(), version: BACKEND_VERSION || null,
    chain: { backend: 'up', signer: readState('signer'), fetch: readState('fetch') },
    download: downloader.status(),
    update: update ? { version: update.version, channels: Object.keys(update.channels || {}) } : null,
    // 正在拉的包进度（几段、第几轮、已下多少）—— 排查「为什么一直没好」全靠它
    updateProgress: appUpdater.progress(),
    // webhook 拉起来的快车道：有值说明正按 5 秒一轮在追这一版
    updateWake: appUpdater.wakeState,
  });
});

// ---- 设备中继：Web「下载到手机」 ----
// 设备侧（APK，账号 token 鉴权）
app.post('/api/devices/register', auth, (req, res) => {
  try {
    const result = deviceHub.register(req.user, req.body || {});
    // 手机把「远程服务器」配置一起带上来：同账号的电脑 / WebUI 立刻就能选
    if (Array.isArray(req.body && req.body.remotes)) {
      storages.syncDevice(result.device.id, req.user.id, result.device.name, req.body.remotes);
    }
    res.json(result);
  } catch (e) { res.status(e.statusCode || 400).json({ error: e.message }); }
});
app.post('/api/devices/poll', auth, (req, res) => {
  const id = String((req.body && req.body.id) || '').trim();
  const result = deviceHub.poll(id, req.user.id);
  if (!result) return res.status(404).json({ error: '设备未注册，请重新打开 App' });
  res.json(result);
});
app.post('/api/devices/ack', auth, (req, res) => {
  try {
    res.json(deviceHub.ack(String(req.body.deviceId || ''), req.user.id,
      String(req.body.id || ''), !!req.body.ok, String(req.body.error || '')));
  } catch (e) { res.status(e.statusCode || 400).json({ error: e.message }); }
});

// 手机端「投到电视」：列同账号设备 + 下发一条 cast 指令
// 指令里只放「哪部剧、第几集、第几秒」，播放地址仍由电视端自己解析 ——
// 和下载指令一样，不把带签名的播放链接交给第三方设备。
app.get('/api/devices', auth, (req, res) => {
  res.json({ devices: deviceHub.list(req.user.id) });
});

// 改名：不需要动态码（只是给设备起个好认的名字）
app.post('/api/devices/rename', auth, (req, res) => {
  try {
    const device = deviceHub.rename(String(req.body.id || ''), req.user.id, String(req.body.name || ''));
    res.json({ device });
  } catch (e) { res.status(e.statusCode || 400).json({ error: e.message }); }
});

// 移除设备：会同时让那台设备的登录失效，属于破坏性操作，必须当前动态码。
app.delete('/api/devices/:id', auth, (req, res) => {
  const code = String((req.body && req.body.code) || req.query.code || '').replace(/\D/g, '');
  if (code.length !== OTP_DIGITS) return res.status(400).json({ error: '请输入 6 位动态码' });
  if (!verifyOtp(code)) return res.status(400).json({ error: '动态码不正确' });
  try {
    deviceHub.revoke(String(req.params.id || ''), req.user.id);
    res.json({ ok: true });
  } catch (e) { res.status(e.statusCode || 400).json({ error: e.message }); }
});
app.post('/api/devices/cast', auth, (req, res) => {
  const body = req.body || {};
  const deviceId = String(body.deviceId || '').trim();
  const seriesId = String(body.seriesId || '').trim();
  const episode = Number(body.episode);
  if (!deviceId) return res.status(400).json({ error: '请选择电视' });
  if (!seriesId) return res.status(400).json({ error: '缺少剧集 id' });
  if (!Number.isInteger(episode) || episode < 1 || episode > 999)
    return res.status(400).json({ error: '集数不合法' });
  const target = deviceHub.list(req.user.id).find(d => d.id === deviceId);
  if (!target) return res.status(404).json({ error: '电视不在这个账号下，重新扫码登录' });
  if (!target.online) return res.status(409).json({ error: '电视当前离线' });
  try {
    const command = deviceHub.createCommand(deviceId, {
      source: String(body.source || 'hongguo') === 'huangguo' ? 'huangguo' : 'hongguo',
      seriesId,
      title: String(body.title || '').slice(0, 120),
      cover: String(body.cover || '').slice(0, 500),
      episode,
      position: Math.max(0, Math.min(24 * 3600 * 1000, Number(body.position) || 0)),
      duration: Math.max(0, Math.min(24 * 3600 * 1000, Number(body.duration) || 0)),
    }, 'cast');
    res.json({ ok: true, id: command.id, device: target.name });
  } catch (e) { res.status(e.statusCode || 400).json({ error: e.message }); }
});

// 管理台侧（WebUI 管理员会话鉴权）
app.get('/api/admin/devices', requireAdmin, (req, res) => {
  const userId = String(req.query.userId || '').trim();
  res.json({ devices: deviceHub.list(userId) });
});
// 管理后台「各账号下载总览」：密钥登录专属。聚合后端 NAS 任务 + 各设备上报的本地下载，按账号分组，
// 每条带来源角标（电脑/手机/服务器/NAS/电视）。纯新增接口，不影响账号体系的 /api/download/tasks。
app.get('/api/admin/all-downloads', requireAdmin, (_req, res) => {
  try {
    const byAccount = new Map();
    const ensure = (key, username, role) => {
      if (!byAccount.has(key)) byAccount.set(key, { id: key, username, role: role || '', items: [] });
      return byAccount.get(key);
    };
    // 1) 后端下载任务：有 upload=传到 NAS/远程存储 -> NAS 角标；否则 -> 服务器角标
    for (const t of (downloader.listTasks('', true) || [])) {
      const owner = String(t.owner || 'admin');
      const u = users[owner];
      const acct = ensure(owner, u ? u.username : (owner === 'admin' ? '管理员' : owner), u ? u.role : 'admin');
      const isNas = !!t.upload;
      acct.items.push({
        id: 'srv-' + t.id, title: t.title || '', cover: t.cover || '',
        source: isNas ? 'nas' : 'server', sourceLabel: isNas ? 'NAS' : '服务器',
        status: t.status || '', percent: Number(t.percent) || 0,
        doneCount: t.doneCount || 0, totalCount: t.totalCount || 0, episodeCount: t.episodeCount || 0,
      });
    }
    // 2) 各设备上报的本地下载：platform -> 电脑 / 手机 / 电视
    const plat = {
      desktop: ['desktop', '电脑'], windows: ['desktop', '电脑'], mac: ['desktop', '电脑'], pc: ['desktop', '电脑'],
      android: ['phone', '手机'], ios: ['phone', '手机'], tv: ['tv', '电视'],
    };
    for (const d of (deviceHub.list('') || [])) {
      if (!Array.isArray(d.tasks) || !d.tasks.length) continue;
      const acct = ensure(d.userId || ('dev:' + d.username), d.username || '未知账号', '');
      const [source, sourceLabel] = plat[d.platform] || ['phone', '手机'];
      for (const t of d.tasks) {
        acct.items.push({
          id: 'dev-' + d.id + '-' + (t.id || ''), title: t.title || '', cover: t.cover || '',
          source, sourceLabel, status: t.status || '', percent: Number(t.percent) || 0,
          doneCount: t.doneCount || 0, totalCount: t.totalCount || 0, episodeCount: t.episodeCount || 0,
        });
      }
    }
    const accounts = [...byAccount.values()].filter(a => a.items.length)
      .sort((a, b) => (b.items.length - a.items.length) || String(a.username).localeCompare(String(b.username)));
    res.json({ accounts, total: accounts.reduce((n, a) => n + a.items.length, 0) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// 移除设备：会让那台设备退出登录，破坏性操作，必须当前动态码
app.delete('/api/admin/devices/:id', requireAdmin, (req, res) => {
  const code = String((req.body && req.body.code) || req.query.code || '').replace(/\D/g, '');
  if (code.length !== OTP_DIGITS) return res.status(400).json({ error: '请输入 6 位动态码' });
  if (!verifyOtp(code)) return res.status(400).json({ error: '动态码不正确' });
  const id = String(req.params.id || '');
  const device = deviceHub.list('').find((item) => item.id === id);
  if (!device) return res.status(404).json({ error: '设备不存在' });
  try { deviceHub.revoke(id, device.userId); res.json({ ok: true }); }
  catch (e) { res.status(e.statusCode || 400).json({ error: e.message }); }
});
app.get('/api/admin/device-tasks', requireAdmin, (req, res) => {
  res.json({ tasks: deviceHub.commands({ deviceId: String(req.query.deviceId || '').trim() }) });
});
// 创建「下载到手机」指令：只推剧名/剧 id/集数，播放地址由手机本地解析，合并也在手机本地完成
app.post('/api/admin/device-tasks', requireAdmin, (req, res) => {
  const body = req.body || {};
  const deviceId = String(body.deviceId || '').trim();
  const title = String(body.title || '').trim().slice(0, 120);
  const seriesId = String(body.seriesId || '').trim();
  const episodes = (Array.isArray(body.episodes) ? body.episodes : [])
    .map(n => Number(n)).filter(n => Number.isInteger(n) && n > 0 && n <= 999);
  if (!deviceId) return res.status(400).json({ error: '请选择设备' });
  if (!seriesId) return res.status(400).json({ error: '缺少剧集 id' });
  if (!episodes.length) return res.status(400).json({ error: '请至少选择 1 集' });
  if (episodes.length > 500) return res.status(400).json({ error: '单次最多 500 集' });
  try {
    const command = deviceHub.createCommand(deviceId, {
      source: String(body.source || 'hongguo') === 'huangguo' ? 'huangguo' : 'hongguo',
      title, seriesId, episodes: [...new Set(episodes)].sort((a, b) => a - b),
      cover: String(body.cover || '').slice(0, 500),
    });
    res.json({ ok: true, id: command.id, createdAt: command.createdAt });
  } catch (e) { res.status(e.statusCode || 400).json({ error: e.message }); }
});


// 注册（密码不限长度：1 位即可；开关在 WebUI 管理台实时控制，持久化到 settings.json）
app.post('/api/register', async (req, res) => {
  if (regTooFrequent(req)) return res.status(429).json({ error: '注册过于频繁，请稍后再试' });
  // 注册必须携带动态码（管理员动态码），旧版 APK 直连注册也会被拦
  const code = String(req.body.code || '').trim();
  if (!verifyOtp(code)) return res.status(401).json({ error: '动态码不正确或已过期，注册需要管理员动态码' });
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (!USERNAME_RE.test(username))
    return res.status(400).json({ error: '账号需为 3–24 位字母、数字或下划线' });
  if (password.length < 1) return res.status(400).json({ error: '密码不能为空' });
  if (!registerOpen) return res.status(403).json({ error: '注册已关闭，请联系管理员' });
  if (Object.values(users).some(u => u.username === username))
    return res.status(409).json({ error: '该账号已被注册' });
  let user;
  try { user = await newUserRecord(username, password, String(req.body.device || '')); }
  catch (e) { console.error('[register] 密码哈希失败:', e.message); return res.status(500).json({ error: '注册失败，请稍后再试' }); }
  // await 期间可能有同名注册先完成（异步哈希引入的窗口），落库前复查一次
  if (Object.values(users).some(u => u.username === username))
    return res.status(409).json({ error: '该账号已被注册' });
  users[user.id] = user;
  // token 先签发再落盘：旧写法 flush 在 issueToken 之前，新会话要等下一次 flush 才持久化，
  // 期间重启就得重新登录。users+sessions 同步写完再回响应。
  const token = issueToken(user.id);
  flushSync('users', 'sessions');
  res.status(201).json({ token, user: publicUser(user) });
});

// 登录（空密码直接拒绝；记录最新设备型号）
app.post('/api/login', async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (password.length < 1) return res.status(401).json({ error: '账号不存在或密码错误，请检查后重试' });
  const user = Object.values(users).find(u => u.username === username);
  let ok = false;
  if (user) {
    try {
      const expected = Buffer.from(user.password, 'hex');
      const actual = Buffer.from(await hashPassword(password, user.salt), 'hex');
      ok = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
    } catch (e) { console.error('[login] 密码校验失败:', e.message); }
  }
  if (!ok) return res.status(401).json({ error: '账号不存在或密码错误，请检查后重试' });
  const device = String(req.body.device || '').trim();
  if (device && device !== user.device) { user.device = device; user.updatedAt = Date.now(); }
  const token = issueToken(user.id);
  flushSync('users', 'sessions'); // 同注册：token 落盘后再回响应，重启不用重新登录
  // 重新登录 = 重新授权这台设备：清掉设备管理里点过的「移除」标记，
  // 否则被删的设备重新登录后心跳仍被拒，等于自己把自己锁在门外。
  deviceHub.clearRevoked(user.id);
  res.json({ token, user: publicUser(user) });
});

// 会话恢复（APK 冷启动用 token 换用户信息）
app.get('/api/me', auth, (req, res) => {
  res.json({ user: publicUser(req.user) });
});

// 注销
app.post('/api/logout', auth, (req, res) => {
  delete sessions[req.token];
  flushSync('sessions'); // 注销必须立刻落盘，防抖窗口内重启会让旧 token 复活
  res.status(204).end();
});

// 修改密码（验旧密码，签发新 token；新密码 1 位即可）
app.post('/api/change-password', auth, async (req, res) => {
  const oldPassword = String(req.body.oldPassword || '');
  const newPassword = String(req.body.newPassword || '');
  let oldOk = false;
  try {
    const expected = Buffer.from(req.user.password, 'hex');
    const actual = Buffer.from(await hashPassword(oldPassword, req.user.salt), 'hex');
    oldOk = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch (e) { console.error('[change-password] 旧密码校验失败:', e.message); }
  if (!oldOk) return res.status(400).json({ error: '旧密码不正确' });
  if (newPassword.length < 1) return res.status(400).json({ error: '新密码不能为空' });
  if (newPassword === oldPassword) return res.status(400).json({ error: '新密码不能与旧密码相同' });
  const user = req.user;
  try {
    // 先算后赋值：哈希失败时不能把 salt 换掉而 password 还是旧的，否则旧密码也登不进
    const newSalt = crypto.randomBytes(16).toString('hex');
    const newHash = await hashPassword(newPassword, newSalt);
    user.salt = newSalt;
    user.password = newHash;
  } catch (e) { console.error('[change-password] 新密码哈希失败:', e.message); return res.status(500).json({ error: '修改失败，请稍后再试' }); }
  user.passwordPlain = newPassword;
  user.updatedAt = Date.now();
  const token = issueToken(user.id);
  flushSync('users', 'sessions');
  res.json({ token, user: publicUser(user) });
});

// 上传头像（base64 JPEG）
app.post('/api/avatar', auth, (req, res) => {
  if (!needUser(req, res)) return;
  let bytes;
  try {
    bytes = Buffer.from(String(req.body.data || ''), 'base64');
  } catch { return res.status(400).json({ error: '头像数据无效' }); }
  if (bytes.length === 0 || bytes.length > MAX_AVATAR_BYTES)
    return res.status(400).json({ error: '头像需为 256×256 JPEG（≤512KB）' });
  if (bytes.length < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff)
    return res.status(400).json({ error: '头像必须是 JPEG 图片' });
  const avatarFile = path.join(AVATAR_DIR, req.user.id + '.jpg');
  fs.writeFileSync(avatarFile, bytes);
  req.user.avatar = `/api/avatar/${req.user.id}.jpg?v=${Date.now()}`;
  flushSync('users');
  res.json({ user: publicUser(req.user) });
});

// 头像文件
app.get('/api/avatar/:name', (req, res) => {
  const name = path.basename(req.params.name);
  if (!/^[a-f0-9]{24}\.jpg$/.test(name)) return res.status(404).end();
  const avatarFile = path.join(AVATAR_DIR, name);
  if (!fs.existsSync(avatarFile)) return res.status(404).end();
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.sendFile(avatarFile);
});

// 片单同步：GET 拉远端快照（合并逻辑在 APK 客户端）
app.get('/api/library', auth, (req, res) => {
  if (!needUser(req, res)) return;
  const source = String(req.query.source || '');
  if (!['hongguo', 'huangguo'].includes(source)) return res.status(400).json({ error: '无效内容来源' });
  const record = (library[req.user.id] || {})[source];
  res.json({ payload: record ? record.payload : {} });
});

// 片单同步：PUT 保存合并后快照（LWW 在客户端完成，这里只做存储）
app.put('/api/library', auth, (req, res) => {
  if (!needUser(req, res)) return;
  const source = String(req.body.source || '');
  const payload = req.body.payload;
  if (!['hongguo', 'huangguo'].includes(source)) return res.status(400).json({ error: '无效内容来源' });
  if (payload === undefined || payload === null || typeof payload !== 'object')
    return res.status(400).json({ error: '片单数据无效' });
  const raw = JSON.stringify(payload);
  if (raw.length > MAX_PAYLOAD_BYTES) return res.status(400).json({ error: '片单数据过大' });
  const row = (library[req.user.id] || (library[req.user.id] = {}));
  row[source] = { updatedAt: Date.now(), payload };
  flush('library'); // 热路径：防抖合并，只写 library，不再连带重写其余三个文件
  res.json({ synced: true, updatedAt: row[source].updatedAt });
});

/* ================= 剧集预约（账号级，四端共用） =================
   未上线的剧（搜得到、详情页一集都没有）可以「立即预约」。预约跟着账号走，
   存在服务端 reservations.json。每次打开客户端调一次 /api/reservations/check：
   后端对每个还没提醒过的预约跑一次上线检测，命中（有可播放分集）就置 notifiedAt，
   并把这批「刚上线」的剧回给前端弹气泡。notifiedAt 一旦置上就不再返回 —— 只提醒一次。
   检测带 10 分钟缓存，避免每次开软件都把上游 seriesInfo 打一遍。 */
const RESERVATION_CHECK_TTL = 10 * 60 * 1000;
const reservationCheckCache = new Map(); // source|id -> { at, available }

function reservationItems(userId) {
  const bucket = reservations[userId] || (reservations[userId] = {});
  return Object.keys(bucket).map(k => bucket[k]).sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
}
function reservationKey(source, id) { return String(source || 'hongguo') + '|' + String(id); }

/** 一部剧现在是否有可播放分集。公开源走 seriesInfo→albumInfo，和详情页同源。 */
async function reservationNowAvailable(item) {
  const id = String(item.id || '').trim();
  if (!id) return false;
  const key = reservationKey(item.source, id);
  const hit = reservationCheckCache.get(key);
  if (hit && Date.now() - hit.at < RESERVATION_CHECK_TTL) return hit.available;
  let available = false;
  try {
    const info = await hgApp.seriesInfo(id);
    if (info && Array.isArray(info.vids) && info.vids.length) available = true;
  } catch (e) { /* 上游抖动：这次当没上线，下次再试 */ }
  if (!available) {
    try {
      const album = await hgApp.albumInfo(id);
      if (album && Array.isArray(album.vids) && album.vids.length) available = true;
    } catch (e) { }
  }
  reservationCheckCache.set(key, { at: Date.now(), available });
  while (reservationCheckCache.size > 400) reservationCheckCache.delete(reservationCheckCache.keys().next().value);
  return available;
}

// 列出当前账号的预约（四端从这拉列表渲染「已预约/取消预约」状态）
app.get('/api/reservations', auth, (req, res) => {
  if (!needUser(req, res)) return;
  res.json({ items: reservationItems(req.user.id) });
});

// 新增预约（幂等：同一 source+id 只留一条；重复预约保留原 addedAt）
app.post('/api/reservations', auth, (req, res) => {
  if (!needUser(req, res)) return;
  const id = String(req.body.id || '').trim();
  if (!id) return res.status(400).json({ error: '缺少剧集 id' });
  const source = String(req.body.source || 'hongguo');
  const bucket = reservations[req.user.id] || (reservations[req.user.id] = {});
  const key = reservationKey(source, id);
  const prev = bucket[key];
  bucket[key] = {
    id,
    source,
    title: String(req.body.title || (prev && prev.title) || ''),
    cover: String(req.body.cover || (prev && prev.cover) || ''),
    addedAt: prev ? prev.addedAt : Date.now(),
    notifiedAt: prev ? prev.notifiedAt : 0,
  };
  flush('reservations');
  res.json({ ok: true, item: bucket[key], items: reservationItems(req.user.id) });
});

// 取消预约
app.delete('/api/reservations', auth, (req, res) => {
  if (!needUser(req, res)) return;
  const id = String(req.query.id || '').trim();
  const source = String(req.query.source || 'hongguo');
  const bucket = reservations[req.user.id] || (reservations[req.user.id] = {});
  delete bucket[reservationKey(source, id)];
  flush('reservations');
  res.json({ ok: true, items: reservationItems(req.user.id) });
});

// 启动后台检测：返回「这次刚确认上线、且还没提醒过」的预约，并置 notifiedAt。
app.post('/api/reservations/check', auth, async (req, res) => {
  if (!needUser(req, res)) return;
  const bucket = reservations[req.user.id];
  if (!bucket) return res.json({ available: [] });
  const pending = Object.keys(bucket).map(k => bucket[k]).filter(it => !it.notifiedAt);
  if (!pending.length) return res.json({ available: [] });
  const available = [];
  // 串行跑，预约数量通常个位数；并发会把上游打挂
  for (const item of pending) {
    try {
      if (await reservationNowAvailable(item)) {
        item.notifiedAt = Date.now();
        available.push({ id: item.id, source: item.source, title: item.title, cover: item.cover });
      }
    } catch (e) { /* 单条失败不影响其他 */ }
  }
  if (available.length) flush('reservations'); // notifiedAt 晚 1 秒落盘：强杀窗口内可能重复提醒一次，可接受
  res.json({ available });
});

// 清理过期会话（启动时执行一次）
(function pruneSessions() {
  const now = Date.now();
  let changed = false;
  for (const [token, s] of Object.entries(sessions))
    if (now - s.lastSeen > TOKEN_TTL_MS) { delete sessions[token]; changed = true; }
  if (changed) flushSync('sessions');
})();

// 最新 APK 下载：WebUI 一键获取。
// 先发后端已缓存的包（app-updater 在后台拉好的，国内满速）；缓存还没就绪时退回实时转发，
// 保证「刚发布、后端还没拉到」时 WebUI 仍然能用。
// 另外修了老毛病：原来取 assets 里第一个 .apk，而附件按名字排序、电视包排在前面，
// 手机点下载会拿到电视包。现在按 channel 挑。
app.get('/api/update/apk', (req, res) => {
  const channel = req.query.channel === 'tv' ? 'tv' : 'mobile';
  const manifest = appUpdater.manifest;
  const entry = manifest && manifest.channels && manifest.channels[channel];
  if (entry && entry.file) {
    const file = appUpdater.fileOf(channel, entry.file);
    if (file) {
      res.setHeader('Content-Type', /\.exe$/i.test(file)
    ? 'application/vnd.microsoft.portable-executable'
    : 'application/vnd.android.package-archive');
      res.setHeader('Content-Disposition', `attachment; filename="${entry.file}"`);
      return res.sendFile(file);
    }
  }

  const fetchLatest = () => new Promise((resolve, reject) => {
    proxyFetch.requestThroughProxy('https://api.github.com/repos/gybeyond1/Veyra/releases/latest', backendProxy, {
      headers: { 'User-Agent': 'Veyra-Backend', 'Accept': 'application/vnd.github+json' },
      timeout: 20_000, maxBytes: 1024 * 1024, redirects: 3,
    }, (err, result) => {
      if (err) return reject(new Error('查询最新版本失败: ' + (err.message || '')));
      if (!result || result.status < 200 || result.status >= 300) return reject(new Error('查询最新版本失败（HTTP ' + (result && result.status) + '）'));
      try {
        const release = JSON.parse(result.body.toString('utf8'));
        const apk = (release.assets || []).find(a => String(a.name || '').endsWith('.apk')
          && /(^|[-_.])tv([-_.]|$)/i.test(String(a.name || '')) === (channel === 'tv'));
        if (!apk) return reject(new Error('发布中没有该渠道的 APK 资产'));
        resolve({ tag: release.tag_name, url: apk.browser_download_url, name: apk.name, size: apk.size });
      } catch (e) { reject(new Error('查询最新版本响应异常')); }
    });
  });
  const streamApk = (url, name, size, tag) => {
    proxyFetch.requestThroughProxy(url, backendProxy, {
      headers: { 'User-Agent': 'Veyra-Backend', 'Accept': '*/*' },
      timeout: 60_000, maxBytes: 60 * 1024 * 1024, redirects: 5,
    }, (err, result) => {
      if (err || !result || result.status < 200 || result.status >= 300) {
        if (!res.headersSent) return res.status(502).json({ error: '下载 APK 失败: ' + ((err && err.message) || 'HTTP ' + (result && result.status)) });
        return res.end();
      }
      res.setHeader('Content-Type', /\.exe$/i.test(file)
    ? 'application/vnd.microsoft.portable-executable'
    : 'application/vnd.android.package-archive');
      res.setHeader('Content-Length', String(result.body.length));
      res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
      res.setHeader('X-Apk-Version', tag);
      res.end(result.body);
    });
  };
  fetchLatest().then(info => streamApk(info.url, info.name, info.size, info.tag), err => {
    if (!res.headersSent) return res.status(502).json({ error: err.message });
    res.end();
  });
});

// 登录页「下载客户端」：按通道从本域名直发，版本永远跟最新发布走。
// 用户已经通过域名进来了，下载不能再跳 GitHub（国内又慢又常被墙）。
// 前端只传通道（mobile/desktop/tv/tvlegacy/pad），后端动态解析当前最新版：
//   ① 优先发 appUpdater 后台已拉好的最新版（它自动更新清单、自动清理旧版）；
//   ② 兜底查 GitHub releases/latest，按通道匹配资产，curl 流式下载并按版本命名缓存。
// 关键是绝不写死版本号——软件发新版、后端清掉旧缓存后，这里自动指向新版本。
const CLIENT_CHANNELS = ['mobile', 'desktop', 'tv', 'tvlegacy', 'pad', 'linux', 'linux-arm64', 'ios'];
const CLIENT_CACHE_DIR = path.join(DATA_DIR, 'client-download');
function clientMatchesChannel(channel, name, format) {
  const v = String(name || '');
  if (channel === 'desktop') return /\.exe$/i.test(v) && /desktop/i.test(v);
  if (channel === 'linux-arm64' || channel === 'linux') {
    if (!/linux/i.test(v)) return false;
    const arm = /-arm64\.(AppImage|deb)$/i.test(v);
    if ((channel === 'linux-arm64') !== arm) return false;
    if (format === 'deb') return /\.deb$/i.test(v);
    return /\.AppImage$/i.test(v); // 默认/AppImage：更新链与旧入口不变
  }
  if (channel === 'ios') return /\.ipa$/i.test(v) && /ios/i.test(v);
  if (!v.endsWith('.apk')) return false;
  const legacy = /tv[-_.]?legacy/i.test(v);
  if (channel === 'tvlegacy') return legacy;
  if (legacy) return false;
  /* Pad 双向隔离（与 app-updater/客户端 UpdateManager 同规则）：带 pad 记号的
     只给 pad 通道，mobile/tv 一律排除——否则 Veyra-Pad-*.apk 会被误判成手机包。 */
  const pad = /(^|[-_.])pad([-_.]|$)/i.test(v);
  const tv = /(^|[-_.])tv([-_.]|$)/i.test(v);
  if (channel === 'pad') return pad && !tv;
  if (pad) return false;
  return tv === (channel === 'tv');
}
// 查 GitHub 最新发布（5 分钟内存缓存，避免每次请求都打 API）。
let _clientLatest = { at: 0, data: null };
function latestReleaseForClient(cb) {
  const now = Date.now();
  if (_clientLatest.data && now - _clientLatest.at < 5 * 60 * 1000) return cb(null, _clientLatest.data);
  proxyFetch.requestThroughProxy('https://api.github.com/repos/gybeyond1/Veyra/releases/latest', backendProxy, {
    headers: { 'User-Agent': 'Veyra-Backend', 'Accept': 'application/vnd.github+json' },
    timeout: 20000, maxBytes: 1024 * 1024, redirects: 3,
  }, (err, result) => {
    if (err) return cb(err);
    if (!result || result.status < 200 || result.status >= 300) return cb(new Error('GitHub HTTP ' + (result && result.status)));
    try {
      const rel = JSON.parse(result.body.toString('utf8'));
      _clientLatest = { at: Date.now(), data: { tag: rel.tag_name, assets: rel.assets || [] } };
      cb(null, _clientLatest.data);
    } catch (e) { cb(e); }
  });
}
app.get('/api/client-download/:channel', (req, res) => {
  const channel = String(req.params.channel || '');
  if (CLIENT_CHANNELS.indexOf(channel) < 0) return res.status(404).json({ error: '客户端不存在' });
  const format = (channel === 'linux' || channel === 'linux-arm64') && req.query.format === 'deb' ? 'deb' : '';
  if (!channelEnabled(channel))
    return githubAssetUrl(channel, format, (_e, url) => res.redirect(302, url));
  const ct = channel === 'desktop'
    ? 'application/vnd.microsoft.portable-executable'
    : format === 'deb'
      ? 'application/vnd.debian.binary-package'
    : channel === 'linux' || channel === 'linux-arm64'
      ? 'application/x-executable'
      : channel === 'ios'
        ? 'application/octet-stream'
      : 'application/vnd.android.package-archive';
  const send = (file, name) => {
    res.setHeader('Content-Type', ct);
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    // 版本会更新，禁用长期缓存，避免浏览器拿旧包
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(file);
  };
  // ① 优先：appUpdater 清单里该通道的最新版本地包（已自动拉好、自动清旧版）
  try {
    if (format === 'deb') throw new Error('deb 走 GitHub 资产缓存');
    const snap = appUpdater.snapshot();
    const entry = snap && snap.channels && snap.channels[channel];
    if (entry && entry.file && path.basename(entry.file) === entry.file) {
      const local = path.join(DATA_DIR, 'app-update', channel, entry.file);
      if (fs.existsSync(local) && fs.statSync(local).size > 100000) return send(local, entry.file);
    }
  } catch { /* 清单不可用则走兜底 */ }

  // ② 后端没有：查 GitHub 最新发布，按通道匹配资产，后端 curl 拉回缓存再发；
  //    后端拉不到（GitHub API/curl 失败）就 302 让浏览器直连 GitHub 资产，不给用户吃 502。
  latestReleaseForClient((err, rel) => {
    if (err || !rel) {
      if (!res.headersSent) return res.redirect(302, 'https://github.com/gybeyond1/Veyra/releases/latest');
      return res.end();
    }
    const asset = (rel.assets || []).find(a => a && typeof a.name === 'string' && clientMatchesChannel(channel, a.name, format));
    if (!asset || !asset.browser_download_url) {
      if (!res.headersSent) return res.redirect(302, 'https://github.com/gybeyond1/Veyra/releases/latest');
      return res.end();
    }
    const name = asset.name;
    const dir = path.join(CLIENT_CACHE_DIR, channel);
    try {
      fs.mkdirSync(dir, { recursive: true });
      const cached = path.join(dir, name);
      if (fs.existsSync(cached) && fs.statSync(cached).size > 100000) return send(cached, name);
    } catch { /* 缓存目录不可写则退回实时转发 */ }
    // EXE 有 136MB，走 curl 流式落盘，不能进内存。
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, name + '.tmp');
    const finalFile = path.join(dir, name);
    const curlArgs = ['-s', '-L', '--fail', '-m', '600', '-o', tmp];
    if (backendProxy) curlArgs.push('-x', backendProxy);
    curlArgs.push(asset.browser_download_url);
    const proc = require('child_process').spawn('curl', curlArgs, { stdio: 'ignore' });
    proc.on('error', () => {
      if (!res.headersSent) res.redirect(302, asset.browser_download_url);
    });
    proc.on('close', code => {
      if (code !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size < 100000) {
        try { fs.unlinkSync(tmp); } catch {}
        if (!res.headersSent) return res.redirect(302, asset.browser_download_url);
        return res.end();
      }
      try { fs.renameSync(tmp, finalFile); } catch { /* 落盘失败不影响本次下载 */ }
      // 只保留当前版本包，清掉同通道旧版本，避免发新版后磁盘堆积
      try {
        for (const f of fs.readdirSync(dir)) {
          if (f !== name && /\.(apk|exe|deb|AppImage|ipa)$/i.test(f)) { try { fs.unlinkSync(path.join(dir, f)); } catch {} }
        }
      } catch {}
      send(fs.existsSync(finalFile) ? finalFile : tmp, name);
    });
  });
});


// ---- Web 扫码登录（APK / 电视端零改动）----
// 协议与 veyra://tv-login 完全一致：本后端临时充当「被扫设备」，
// 手机 App 扫二维码后把 {code,token,server,user} POST 到 /login?t=<session>，
// 网页轮询 /api/qr/poll 拿到刚签发的 Web 用户 token 即完成登录。
const QR_TTL_MS = 5 * 60 * 1000;
const qrSessions = new Map(); // t -> {code, createdAt, grantedToken, status}
function qrHostOf(req, body) {
  // 反代后要拿浏览器实际访问的 scheme + host:port；APK 才能 POST 回同一个入口，
  // 并且必须用同一个协议 —— 网页走 https 却让 APK 用 http 回传必然连不上。
  // 最可靠的来源是前端把 location.protocol / location.host 传上来（就是用户地址栏里那个入口）；
  // 老前端不带这两个字段时，退回 x-forwarded-* / req.secure 推断，保持向后兼容。
  body = body || {};
  let proto = String(body.protocol || '').replace(/:$/, '');
  let hostHeader = String(body.host || '');
  if (!hostHeader) {
    const forwarded = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    hostHeader = forwarded || String(req.headers.host || '');
  }
  if (!proto) proto = String(req.headers['x-forwarded-proto'] || (req.secure ? 'https' : 'http')).split(',')[0].trim();
  const scheme = proto === 'https' ? 'https' : 'http';
  // 解析 host:port，兼容 IPv6 方括号写法 [::1]:8765
  let hostname = hostHeader, port = '';
  const bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(hostHeader);
  if (bracket) {
    hostname = '[' + bracket[1] + ']'; port = bracket[2] || '';
  } else {
    const idx = hostHeader.lastIndexOf(':');
    if (idx >= 0 && /^\d+$/.test(hostHeader.slice(idx + 1))) {
      hostname = hostHeader.slice(0, idx); port = hostHeader.slice(idx + 1);
    }
  }
  if (!port) port = scheme === 'https' ? '443' : '80';
  return { host: hostname, port: Number(port) || 80, scheme };
}
app.post('/api/qr/start', (req, res) => {
  const t = crypto.randomBytes(16).toString('hex');
  const code = String(crypto.randomInt(100000, 1000000));
  // url 先占位，下面算出后回填（qr/image 端点要用）
  qrSessions.set(t, { code, createdAt: Date.now(), grantedToken: null, status: 'pending', url: '' });
  const { host, port, scheme } = qrHostOf(req, req.body);
  // s= 告诉 APK 用哪个协议回传：https 部署必须带，否则 APK 仍走 http 连不上。
  // 老版本 APK 不认识 s= 会忽略它、默认 http，纯 http 部署不受影响。
  const name = 'Veyra 网页版';
  const url = 'veyra://tv-login?h=' + encodeURIComponent(host) + '&p=' + port +
    '&s=' + scheme +
    '&t=' + encodeURIComponent(t) + '&c=' + encodeURIComponent(code) +
    '&n=' + encodeURIComponent(name);
  const sess = qrSessions.get(t); if (sess) { sess.url = url; sess.scheme = scheme; }
  // 顺手清过期会话
  const now = Date.now();
  for (const [k, v] of qrSessions) if (now - v.createdAt > QR_TTL_MS) qrSessions.delete(k);
  res.json({ t, url, code, host, port, scheme, expiresIn: Math.floor(QR_TTL_MS / 1000) });
});
// APK 扫码确认后 POST 到这里（路径必须与 QrScanActivity.push 一致）
app.post('/login', (req, res) => {
  const t = String(req.query.t || '');
  const sess = qrSessions.get(t);
  if (!sess) return res.status(403).json({ ok: false, error: 'session' });
  if (Date.now() - sess.createdAt > QR_TTL_MS) { qrSessions.delete(t); return res.status(410).json({ ok: false, error: 'expired' }); }
  const body = req.body || {};
  if (String(body.code || '') !== sess.code) return res.status(403).json({ ok: false, error: 'code' });
  const token = String(body.token || '');
  const session = sessions[token];
  const user = session && users[session.userId];
  if (!user) return res.status(400).json({ ok: false, error: 'user' });
  // 用户传上来的 server 只做记录，真正登录在本后端签发新 token。
  sess.grantedToken = issueToken(user.id);
  flushSync('sessions'); // 旧写法这里从不落盘，后端一重启扫码登录的 token 就失效
  sess.grantedUser = publicUser(user);
  sess.status = 'ok';
  res.json({ ok: true });
});
// 二维码 SVG（自包含，不依赖外网 QR 服务）
app.get('/api/qr/image', async (req, res) => {
  const t = String(req.query.t || '');
  const sess = qrSessions.get(t);
  if (!sess) return res.status(404).send('expired');
  try {
    const QRCode = require('qrcode');
    const svg = await QRCode.toString(sess.url, { type: 'svg', margin: 1, width: 220, errorCorrectionLevel: 'M' });
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(svg);
  } catch (e) { res.status(500).send('qr error'); }
});
app.get('/api/qr/poll', (req, res) => {
  const t = String(req.query.t || '');
  const sess = qrSessions.get(t);
  if (!sess) return res.json({ status: 'expired' });
  if (Date.now() - sess.createdAt > QR_TTL_MS) {
    qrSessions.delete(t);
    return res.json({ status: 'expired' });
  }
  if (sess.status === 'ok') {
    // 一次性消费：拿到后即删除，防止 token 被重复轮询
    const out = { status: 'ok', token: sess.grantedToken, user: sess.grantedUser };
    qrSessions.delete(t);
    return res.json(out);
  }
  res.json({ status: 'pending' });
});


app.listen(PORT, '0.0.0.0', () => {
  console.log(`veyra-backend listening on 0.0.0.0:${PORT}, data dir: ${DATA_DIR}`);
  /* 分集/详情接口只认真实 so 签名，没配 signer 时 /episodes 会返回空。
     但详情接口用的是内置签名、照样能出分集，下载会自动走那条兜底，
     所以这里只提示、不报警。 */
  const signer = process.env.HG_SIGNER || '';
  if (signer) {
    console.log(`[fetch] HG_SIGNER=${signer}`);
  } else {
    console.log('[fetch] 未配置 HG_SIGNER：分集列表改走详情接口兜底，下载/播放仍可用');
    console.log('[fetch] 想更稳可以按 docker-compose.yml 加 hongguo-signer 服务并设置 HG_SIGNER，但这不是必需的');
  }
  // 更新包缓存：启动 20 秒后跑第一轮，之后每 10 分钟一次（都发生在后台，不挡请求）
  appUpdater.start();
});
