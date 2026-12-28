import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { app } from 'electron';
import type { UpdateInfo } from '../shared/types';
import { fetchText, requestJson } from './http';
import { runCurl } from './private/http';
import { readSettings } from './store';
import { session } from './session';
import { emitEvent } from './bus';

/** 比较 x.y.z；返回 >0 表示 a 比 b 新。 */
function compare(a: string, b: string): number {
  const left = String(a || '0').split('.').map((part) => Number(part) || 0);
  const right = String(b || '0').split('.').map((part) => Number(part) || 0);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (left[index] || 0) - (right[index] || 0);
    if (diff) return diff;
  }
  return 0;
}

const GITHUB_REPO = 'gybeyond1/Veyra';

interface GithubRelease {
  tag_name?: string;
  assets?: { name?: string; browser_download_url?: string }[];
}

/**
 * 交叉对比用：问 GitHub Release 最新版本 + 桌面 exe 直链。
 * 走设置里的代理：fetchText 内部 curlArgs 在「仅代理」模式会自动加 -x <代理地址>，
 * 国内直连 GitHub 不通时用户填的代理就能生效；没配代理则直连（能连就更快）。
 * GitHub 不可达时静默返回 null，不影响本地后端路径。
 */
async function checkGithub(): Promise<{ latest: string; exeUrl: string } | null> {
  try {
    const text = await fetchText(
      `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`,
      10000,
      { 'User-Agent': 'Veyra-Desktop/updater', Accept: 'application/vnd.github+json' },
      false, // 不用 noProxy —— 让「仅代理」模式的代理地址生效
    );
    const rel = JSON.parse(text) as GithubRelease;
    const latest = String(rel?.tag_name || '').replace(/^v/i, '');
    // Linux 单包双架构（332 起）：只有一个 Veyra-Linux-<ver>.deb
    // （Architecture: all，包内双载荷启动器按 uname -m 选），不分架构挑。
    const assetPattern = process.platform === 'linux'
      ? /^Veyra-Linux-\d+\.\d+\.\d+\.deb$/i
      : /^Veyra-Desktop-.*\.exe$/i;
    const asset = (rel?.assets || []).find((item) => assetPattern.test(String(item?.name || '')));
    const exeUrl = String(asset?.browser_download_url || '');
    return latest || exeUrl ? { latest, exeUrl } : null;
  } catch {
    return null; // GitHub 不可达时静默：本地后端路径仍可用
  }
}

/**
 * 检测更新：自建后端 + GitHub Release 交叉对比。
 *  - 有本地缓存包 → 优先用本地地址（国内下得动）
 *  - 本地还没下好、但交叉对比确认有新版且 GitHub 有 exe → 标记 needAskGithub，由界面弹窗询问是否从 GitHub 拉
 *  - 只有交叉对比确认确实有新版，才会给出 GitHub 备选，绝不盲目推荐
 */
export async function check(): Promise<UpdateInfo> {
  const current = session();
  if (!current) throw new Error('请先登录账号');
  const currentVersion = __APP_VERSION__;

  const [local, github] = await Promise.all([
    requestJson<{ version?: string; url?: string; notes?: string; size?: number }>(
      current.server,
      `/api/app/latest?platform=${process.platform === 'linux' ? 'linux' : 'desktop'}`,
      { token: current.token, timeoutMs: 15000 },
    ).catch(() => null),
    checkGithub(),
  ]);

  return resolveUpdate(
    currentVersion,
    { version: String(local?.version || ''), url: String(local?.url || ''), notes: String(local?.notes || ''), size: Number(local?.size) || 0 },
    { latest: String(github?.latest || ''), exeUrl: String(github?.exeUrl || '') },
    current.server,
  );
}

/** 交叉对比决策（纯函数，便于单测）：本地优先，本地未好且确认有新版才给 GitHub 备选。 */
export function resolveUpdate(
  currentVersion: string,
  local: { version: string; url: string; notes: string; size: number },
  github: { latest: string; exeUrl: string },
  serverBase: string,
): UpdateInfo {
  const localVersion = String(local.version || '').replace(/^v/i, '');
  const githubVersion = String(github.latest || '').replace(/^v/i, '');
  // 交叉对比取两边更高的版本号作为「最新」
  const latest = compare(localVersion, githubVersion) >= 0 ? (localVersion || currentVersion) : githubVersion;
  const rawUrl = String(local.url || '');
  const localUrl = rawUrl.startsWith('http') ? rawUrl : rawUrl ? new URL(rawUrl, serverBase).toString() : '';
  const localReady = Boolean(localUrl && compare(localVersion, currentVersion) > 0 && compare(localVersion, githubVersion) >= 0);
  const githubUrl = String(github.exeUrl || '');
  const hasUpdate = compare(latest, currentVersion) > 0;

  // 本地缓存好了就走本地；否则只有确认有新版且 GitHub 有对应 exe 时，才把 GitHub 作为需询问的备选
  const source: UpdateInfo['source'] = localReady ? 'local' : (hasUpdate && githubUrl ? 'github' : 'none');
  const needAskGithub = hasUpdate && !localReady && Boolean(githubUrl);

  return {
    current: currentVersion,
    latest,
    url: localReady ? localUrl : '',
    notes: local.notes,
    size: local.size,
    hasUpdate,
    source,
    githubUrl,
    localReady,
    githubLatest: githubVersion,
    needAskGithub,
  };
}

/**
 * 内置下载安装包。
 *
 * 以前这里是 shell.openExternal 把链接丢给浏览器，用户得在浏览器里下完、
 * 再去下载目录双击 —— 桌面端自己有能力做这件事，不该把人赶出去。
 * 下载到临时目录，进度通过事件推给设置页，下完直接拉起安装程序。
 */
export function install(url: string, latest: string): Promise<{ file: string }> {
  if (!/^https?:\/\//i.test(url)) return Promise.reject(new Error('下载地址无效'));
  const dir = path.join(app.getPath('temp'), 'veyra-update');
  fs.mkdirSync(dir, { recursive: true });
  const isLinux = process.platform === 'linux';
  const name = isLinux
    ? `Veyra-Linux-${String(latest || '').replace(/[^0-9.]/g, '') || 'update'}.deb`
    : `Veyra-${String(latest || '').replace(/[^0-9.]/g, '') || 'setup'}-setup.exe`;
  const file = path.join(dir, name);
  const partial = `${file}.part`;

  // GitHub 直链：走 curl（设置里的「仅代理」地址自动生效，国内才下得动），
  // 直接 -o 写文件避开源站 142MB 安装包撑爆 maxBuffer；边下边按文件大小推进度。
  if (/^https?:\/\/(www\.)?github\.com\//i.test(url)) {
    return new Promise((resolve, reject) => {
      try { fs.rmSync(partial, { force: true }); } catch { /* 残文件 */ }
      const settings = readSettings();
      const args = ['-sSL', '-m', '900', '--retry', '2', '-o', partial];
      // Windows schannel 吊销检查连不上吊销服务器时会直接 curl 35 失败，
      // best-effort 让它离线时放行；非 schannel 的 curl 不认这参数，
      // runCurl 会在退出码 2 时剥掉重试，所以只在 win32 加。
      if (process.platform === 'win32') args.push('--ssl-revoke-best-effort');
      if (settings.proxyMode === 2 && settings.proxy) args.push('-x', settings.proxy.trim());
      args.push(url);
      let lastPercent = 0;
      const timer = setInterval(() => {
        try {
          const done = fs.statSync(partial).size;
          if (done > 0) {
            lastPercent = Math.min(99, Math.max(lastPercent, Math.floor(done / (142 * 1024 * 1024) * 100)));
            emitEvent('update', { phase: 'downloading', percent: lastPercent, done, total: 142 * 1024 * 1024 });
          }
        } catch { /* 文件还没建 */ }
      }, 400);
      runCurl(args, { maxBuffer: 1024 * 1024 }).then(() => {
        clearInterval(timer);
        try {
          if (fs.statSync(partial).size < 1024 * 1024) throw new Error('下载文件过小');
          fs.renameSync(partial, file);
        } catch (err) {
          try { fs.rmSync(partial, { force: true }); } catch { /* 残文件 */ }
          reject(err as Error);
          return;
        }
        emitEvent('update', { phase: 'installing', percent: 100 });
        try {
          // Linux 是 deb：交给系统软件安装器打开（xdg-open 按 mime 分发），不能直接 exec
          if (isLinux) spawn('xdg-open', [file], { detached: true, stdio: 'ignore' }).unref();
          else spawn(file, [], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
        } catch (err) {
          reject(new Error('下载完成但打不开安装程序：' + (err as Error).message));
          return;
        }
        resolve({ file });
      }).catch((error: Error) => {
        clearInterval(timer);
        try { fs.rmSync(partial, { force: true }); } catch { /* 残文件 */ }
        reject(new Error(`从 GitHub 下载失败：${error.message}`));
      });
    });
  }

  return new Promise((resolve, reject) => {
    const follow = (target: string, redirects = 0): void => {
      if (redirects > 5) {
        reject(new Error('下载地址重定向太多次'));
        return;
      }
      const lib = target.startsWith('https:') ? https : http;
      const request = lib.get(target, { headers: { 'User-Agent': 'Veyra-Desktop/updater' }, timeout: 30000 }, (response) => {
        const status = response.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
          response.resume();
          follow(new URL(response.headers.location, target).toString(), redirects + 1);
          return;
        }
        if (status !== 200) {
          response.resume();
          reject(new Error(`安装包下载失败（HTTP ${status}）`));
          return;
        }
        const total = Number(response.headers['content-length']) || 0;
        let done = 0;
        let lastEmit = 0;
        const output = fs.createWriteStream(partial);
        response.on('data', (chunk: Buffer) => {
          done += chunk.length;
          const now = Date.now();
          if (now - lastEmit > 250) {
            lastEmit = now;
            const percent = total ? Math.min(99, Math.floor((done / total) * 100)) : 0;
            emitEvent('update', { phase: 'downloading', percent, done, total });
          }
        });
        response.pipe(output);
        // 等 close 再动文件：Windows 上句柄没关就 spawn 会读不到内容
        output.on('close', () => {
          if (total && done !== total) {
            try { fs.rmSync(partial, { force: true }); } catch { /* 残文件 */ }
            reject(new Error('下载不完整，请重试'));
            return;
          }
          try {
            fs.renameSync(partial, file);
          } catch (error) {
            reject(error as Error);
            return;
          }
          emitEvent('update', { phase: 'installing', percent: 100 });
          try {
            // detached：安装程序要能在本进程退出后继续跑（安装时通常要求关掉主程序）；
            // Linux deb 交系统软件安装器（xdg-open），Windows exe 直接拉起
            if (isLinux) spawn('xdg-open', [file], { detached: true, stdio: 'ignore' }).unref();
            else spawn(file, [], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
          } catch (error) {
            reject(new Error('下载完成但打不开安装程序：' + (error as Error).message));
            return;
          }
          resolve({ file });
        });
        output.on('error', (error) => reject(error));
      });
      request.on('timeout', () => request.destroy(new Error('下载超时')));
      request.on('error', (error) => reject(new Error('下载失败：' + error.message)));
    };
    follow(url);
  });
}

/** 下载完成后由渲染层决定何时退出，这里给一个延迟退出的入口（安装程序会等主程序关掉）。 */
export function quitSoon(): void {
  setTimeout(() => app.quit(), 1200);
}
