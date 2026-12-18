import { createRequire } from 'node:module';
import path from 'node:path';
import { serverDir, userDataDir } from './paths';
import { fetchText } from './http';

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * 直接复用仓库里 server/ 的解析与下载实现，不在桌面端重写一遍：
 *  - hongguo-app.js     签名取流（纯 JS，不依赖原生）
 *  - hongguo-content.js 首页/分类/搜索解析
 *  - downloader.js      多集并发下载 + ffmpeg 解密 + 合并
 * 这些文件随安装包放在 resources/server，开发时直接读仓库目录。
 */
let cached: { hgApp: any; content: any; contentModule: any; downloader: any; local: any } | null = null;

export function serverModules() {
  if (cached) return cached;
  const dir = serverDir();
  const req = createRequire(path.join(dir, 'index.js'));
  const hgApp = req('./hongguo-app.js');
  const contentModule = req('./hongguo-content.js');
  const downloader = req('./downloader.js');
  // 本地 v5 取流（移植自 HongguoV5，纯 JS）：CENC key 派生直接复用 hongguo-app.js 的同源实现
  const local = req('./hongguo-local.js');
  local.setDeriveKey((s: string) => hgApp.deriveKey(s));
  // 本地取流的匿名设备身份落盘复用 7 天（随机编的身份播放接口一律回空，见 hongguo-local.js）
  if (typeof local.setIdentityFile === 'function') {
    local.setIdentityFile(path.join(userDataDir, 'hongguo-identity.json'));
  }
  // 红果是公开源：抓取强制直连，不吃「私密网络模式」的代理。
  // 否则用户在私密模式里选了代理，代理不通时红果首页/详情一起变空。
  const content = contentModule.createHongguoContent((url: string, timeoutMs: number) =>
    fetchText(url, timeoutMs, undefined, true),
  );
  cached = { hgApp, content, contentModule, downloader, local };
  return cached;
}
