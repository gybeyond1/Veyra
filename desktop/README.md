# Veyra 桌面端（Windows / Linux）

手机端 / TV 端之外的桌面客户端。不是把 WebUI 塞进窗口：界面用 React 重写，
解析、下载、合并、播放代取全部在本机完成，只有账号和片单同步依赖自建后端。

## 现在能做什么

| 能力 | 说明 |
|---|---|
| 登录 | 服务器地址 + 账号密码；也可窗口显示二维码，手机 Veyra App「扫一扫」直接授权 |
| 注册 | 需要管理员 6 位动态码，和手机端一致 |
| 浏览 | 首页推荐 / 最新、分类（短剧 / 漫剧 + 题材）、搜索、详情、选集、演员/出品方参演作品（同系列合集归族） |
| 私密模式 | 侧边栏输入 6 位动态码进入；五源可切换（剧果 / 禁果短剧 / 黄果旧版 / 黄果 AI / 帝果）；每次启动后首次进入都要验证；网络模式支持直连 / 代理 / 后端转发 |
| 播放 | 详情页点集数直接播：本机媒体服务代取在线流（私密源补 Referer，红果 CENC 流 ffmpeg 边下边解），弹幕、画中画、进度上报、下一集预缓存；HEVC 不能硬解时自动转码兜底，也可调用自带 mpv 原片直放（保留 seek 与硬解） |
| 下载 | 本机多集并发、失败集自动重试、任务持久化、断点目录复用；也可分发到 NAS / 手机 / 远程存储（SMB / WebDAV / FTP） |
| 合并 | 下载完成自动合并（可在设置里关），编码不一致时先统一转码；合并成品和分集都能直接播放 |
| 片单同步 | 「我的」页显示手机端的最近在看与收藏，进度与收藏与手机/TV 双向同步 |
| 设备互通 | 注册为 `platform=desktop` 设备：手机投屏列表里出现「电脑」，桌面下载任务在手机/TV 下载页可见，局域网内可直连电脑播放成品 |
| 常驻 | 关窗隐藏到托盘，下载、媒体服务和设备轮询继续运行；单实例锁、窗口尺寸记忆 |
| 检查更新 | 设置页问后端 `/api/app/latest?platform=desktop`，优先用后端缓存的安装包，GitHub Release 兜底 |
| 设置 | 下载目录、并发数、自动合并、合并后保留分集、出站代理、私密源与网络模式 |

Windows 安装包自带 ffmpeg 与 mpv，用户机器不需要另装。Linux 包（AppImage + deb，x64 与 arm64；arm64 包名为 `Veyra-Linux-<version>-arm64.AppImage` / `.deb`，树莓派、ARM 笔记本、苹果芯片虚拟机选这个）自带对应架构 ffmpeg，mpv 用系统安装的（deb 已声明 `mpv`、`curl` 依赖；AppImage 请自行 `apt install mpv curl` 或等价命令），没装 mpv 时 H.265 退回 ffmpeg 转码兜底。AppImage 下载后 `chmod +x Veyra-Linux-<version>.AppImage` 再运行。Windows 首次启动弹防火墙授权时选「允许专用网络」，否则手机/TV 直连电脑播放会被挡。

## 为什么能复用

`server/` 里的核心模块是纯 Node、零原生依赖，主进程直接 `require`，不在桌面端复制一份：

- `hongguo-app.js`：签名取流与内容密钥派生
- `hongguo-content.js`：首页 / 分类 / 搜索 / 详情解析
- `hongguo-local.js`：本地取流、评论、弹幕、演职员
- `downloader.js`：并发下载、ffmpeg 解密、concat 合并（桌面端通过 `setDownloadDir` / `setConcurrency` / `setMergeOptions` 注入本机配置）

开发时读仓库根目录的 `server/`，打包后从安装包的 `resources/server` 读。后端修了解析或下载逻辑，桌面端下次打包自动跟随。

五个私密源是桌面端自己的 TypeScript 实现（`src/main/private/`），与 Android、后端三端清单一一对应，统一实现同一套 provider 接口。

主/渲染进程边界：渲染层只通过 preload 暴露的 `window.veyra.call()` / `onEvent()` 与主进程通信（单一 IPC 通道 `ve:call` / `ve:event`），`contextIsolation` 开启、无 Node 集成；账号、解析、媒体代理、下载等高权限逻辑全在主进程。

## 开发

```bash
cd desktop
npm install          # 首次会拉 Electron 与 ffmpeg 二进制
npm run dev          # Vite + 主进程 watch + Electron
npm run typecheck
npm run build        # 主进程（esbuild）+ 渲染层（Vite）
npm start            # 用构建产物启动 Electron
```

要求 Node 20+。Windows 上另有系统 curl（Win10 1803 起自带）用于抓源站网页。
开发时主进程直接读仓库根 `server/`，改后端解析模块不用重新打包桌面端，重启即可。

## 打包

```bash
npm run dist:win     # 拉取 mpv + 构建 + electron-builder，产出 release/Veyra-Desktop-<version>.exe
npm run dist:linux   # Linux x64 上构建，产出 release/Veyra-Linux-<version>.AppImage 与 .deb
npm run dist:linux:arm64  # Linux arm64 上构建（CI 在 arm runner 原生出包并改名加 -arm64 后缀）
```

- 正式发布 Windows x64 NSIS 安装包与 Linux x64/arm64 AppImage/deb；macOS 能本地跑，未做打包。
- Windows 包在 Windows 上构建、Linux 包在 ubuntu（x64）/ ubuntu-24.04-arm（arm64）上构建，CI 走 `.github/workflows/desktop-build.yml`（打 `v*` tag 或手动触发），产物附到同名 Release；后端更新渠道 Windows 为 `desktop`、Linux x64 为 `linux`、Linux arm64 为 `linux-arm64`（AppImage），客户端按本机架构自动选包。
- 版本号以发版 tag 为准（CI 构建时注入）；本地打包用 `package.json` 里的版本。
- 未做代码签名，SmartScreen 可能提示「未知发布者」，选仍要运行即可。

## 目录

```
src/main/            主进程：窗口/托盘、IPC、账号、解析、媒体服务、下载、设备、更新
  index.ts           窗口、托盘、单实例、启动顺序
  ipc.ts             渲染层可调用的全部方法 + 下载进度推送
  catalog.ts         红果浏览/详情/评论/弹幕（复用 server 解析）
  private/           私密五源本机解析（registry 注册表 + 各源 provider）
  media.ts           本机媒体服务：HLS 重写、CENC 流式解密、HEVC 转码、播放缓存、局域网共享
  downloads.ts       本机下载适配（复用 server/downloader）+ 向 NAS/设备/远程存储分发
  device.ts          设备注册/心跳、投屏指令轮询
  remote.ts          汇总 NAS 与其他设备的下载任务并生成可播地址
  auth.ts / session.ts / store.ts   登录注册、会话与设置持久化
  qrlogin.ts         局域网扫码登录（与 TV 端同一协议）
  mpv.ts / pip.ts    mpv 内核嵌入、画中画浮窗
  update.ts          后端 + GitHub 双路更新检查与安装
  server-modules.ts  运行时加载 server/*.js 的入口
src/preload/         contextBridge，只暴露 call / onEvent / platform
src/renderer/        React 界面（首页、详情、播放、我的、登录、设置）
src/shared/          主/渲染共用的 API 类型定义
scripts/             主进程构建、开发启动、mpv 拉取
```

## 扫码登录协议

二维码内容是：

```
veyra://tv-login?h=<电脑局域网IP>&p=<临时端口>&t=<一次性token>&c=<6位码>&n=<电脑名>
```

手机 App 的 `QrScanActivity` 扫到后 POST 到 `http://h:p/login?t=<token>`，
body `{code, token, server, user}`。电脑校验 token + code（5 分钟有效、一次性）后落盘会话。
和 TV 端完全同一条链路，所以手机端不需要任何改动。

## 已知限制

- 只出了 Windows x64 安装包；macOS / Linux 已能本地跑，未做打包与发布。
- 未签名 exe，SmartScreen 可能提示「未知发布者」。
- 红果 CENC 流式解密首帧快但不支持拖动，整集缓存落盘后自动切到可 seek 的本地文件；介意拖动的可用 mpv 直放。
- 内容版权归各源站所有，仅限自用。
