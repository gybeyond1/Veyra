# Veyra

自建短剧播放系统：**Android 手机 + Android Pad（平板）+ Android TV + 老 TV + Windows/Linux 桌面端 + iOS（自签）+ Node.js 后端 + WebUI**。

不是套壳聚合——片源接入、播放解密、下载合并、账号权限、多端界面、设备互通、热更新，都在这一个仓库里。后端部署在自己的 NAS / 服务器上，账号、片单、下载任务和产物都归自己管。

> 派生自 [MrSsg/HuangguoAPP-for-Andriod](https://github.com/MrSsg/HuangguoAPP-for-Andriod)（GPL-3.0），已独立为 Veyra 品牌：独立包名、独立签名、独立后端镜像、独立数据目录。
> 内容版权归各源站所有，本项目只提供技术实现，请勿用于商业或传播用途。

---

## 能力清单

### 手机端（`mobile` flavor，包名 `com.veyra.gybeyond`）

| 模块 | 实际情况 |
|---|---|
| 浏览 | 首页推荐、分类、标签、搜索与联想、详情、观看记录、收藏、预约 |
| 演职员 | 演员/出品方参演作品弹窗，同系列多季自动归族成合集卡、按旧到新排序 |
| 播放 | Media3 / ExoPlayer；红果 CENC 加密流本地边下边解密，黄果/私密源直连或经后端中继；弹幕、评论（滑到底自动续页）、倍速、续集匹配 |
| 刷剧 | 原生视频层 + 透明 WebView 玻璃卡片，上下滑切剧 |
| 下载 | **10 路并发**；单集失败不拖垮整批，失败集可单独重试，已下载分集重试时直接复用 |
| 合并 | 自研 NDK ffmpeg（`cpp/ffconcat_jni.c` + 手写 JNI）：解密、时间基统一、concat，产出单文件，带产物校验与黑帧检测 |
| 落地 | 本地 / NAS / **SMB / WebDAV / FTP** 直传，传完校验大小再删本地；远程存储配置随账号同步到其他设备 |
| 账号 | 登录注册；注册开关由后端控制，注册需管理员动态码；片单云同步 |
| 私密模式 | 进入校验动态码（OTP，管理员/VIP 免码）；源可切换（剧果 / 禁果短剧 / 黄果旧版 / 黄果 AI / 帝果）；网络模式（直连 / 代理 / 后端转发）对全部源生效；黄果换域名后自动跟随，不用重装 |
| 扫码与投屏 | 扫码给电视/桌面授权登录、扫码往电视输入框灌字；手机找片投屏到电视或电脑 |
| 主题 | 浅色 / 深色两套，跟随系统切换 |
| 更新 | 前端资源热更新（ECDSA 签名校验 + 原子切换 + 试运行回滚），改界面不用重装 APK；整包更新优先从自建后端拿包 |

### Pad 端（`pad` flavor，包名 `com.veyra.gybeyond.pad`，显示名 Veyra Pad）

平板独立包、独立界面（`app/src/pad/assets/`），不是把手机页面拉宽：顶部报头导航 + 海报墙选剧，详情整屏舞台接管，横竖屏自适应。功能与手机端全量一致（浏览 / 播放 / 刷剧 / 下载合并 / 私密五源 / 扫码 / 投屏 / 远程传输），原生层复用手机源集与全部共享代码，只换 assets。

- 可以和手机包装在同一台平板上互不覆盖；账号需在 Pad 上重新登录（可扫码），片单/收藏/进度/远程配置经云同步恢复，外观与搜索历史等本地数据两包不共享
- **首版无前端热更新**：现有热更新包是手机界面，Pad 参与会整套被盖掉，故 Pad 靠整包更新（渠道 `pad`，资产 `Veyra-Pad-<版本>.apk`），源站规则用内置版本
- 当前为本地构建测试阶段，真机确认后再随正式版 Release 出包

### 电视端（`tv` flavor，包名 `com.veyra.gybeyond.tv`）

TV 端是**独立的一套前端**（`app/src/tv/assets/tv.html` / `tv.js` / `tv.css`），不是把手机页面放大：

- 遥控器焦点：整卡放大 + 描边，海报圆角不破；长按连续移动，首页选剧、详情选集共用一套连发逻辑
- 播放页：暂停即出控件条，6 项一字贴底（播放 · 上一集 · 下一集 · 选集 · 倍速 · 收藏），选集 20 集一组；左右长按快进快退
- 评论焦点到底自动续页；演员/出品方参演作品与手机端同款合集归族
- 长标题选中后跑马灯（rAF 逐帧位移，接缝不跳）
- 私密模式每次进入都要动态码（电视端不免码）
- **扫码输入**：遥控器打字难，电视上弹二维码，手机扫码后直接往当前输入框灌字（局域网服务 + 一次性 token）
- 8 套主题：简洁白 / 少女粉 / 主题黑 / 高能红 / 高能黄 / 早苗绿 / 宝石蓝 / 罗兰紫（与手机端浅色/深色互不影响）
- 纯 Java 包（不带 `.so`），任何 ABI 的电视都装得上

### 老电视端（`tvlegacy` flavor，包名 `com.veyra.gybeyond.tvlegacy`）

给 Android 5.1 起的老电视（minSdk 22）：复用 TV 端界面与逻辑，针对老 System WebView（Chrome 61 量级）做了 polyfill 和 CSS 降级，Media3 停在兼容版本。可以和正式电视包装在同一台机器上对比。

### 桌面端（`desktop/`，Electron + React）

不是把 WebUI 套进窗口：界面用 React 重写，解析、下载、合并全部在本机完成，只有账号和片单同步走后端。详见 [desktop/README.md](desktop/README.md)。

- 登录：服务器地址 + 账号密码，或手机 App 扫二维码直接授权
- 浏览：首页 / 分类 / 搜索 / 详情 / 选集 / 演职员，直接复用 `server/` 的解析模块
- **私密模式**：侧边栏点「私密模式」输入 6 位动态码；可切换内容源（剧果 / 禁果短剧 / 黄果旧版 / 黄果 AI / 帝果）；每次启动后首次进入都要验证
- **播放**：详情页点集数直接播。在线内容由本机媒体服务代取（私密源补 Referer，红果 CENC 流 ffmpeg 边下边解），支持弹幕、画中画、HEVC 转码兜底，也可调用自带 mpv 原片直放；下载完成的任务可直接播合并成品
- 下载：本机多集并发、失败集自动重试、任务持久化，整剧落到自己选的目录；也可分发到 NAS / 手机 / 远程存储
- 合并：下载完成自动合并成单文件；编码不一致时先统一转码再合并
- 同步：「我的」页显示手机端的最近在看与收藏，进度与收藏双向同步
- **与手机/电视互通**：桌面端注册为 `platform=desktop` 设备——手机投屏列表里会出现「电脑」；桌面下载任务上报后端，手机和电视的下载页直接看到「电脑」那一栏；同一局域网内可直连电脑播放成品（Windows 首次启动会弹防火墙授权，选「允许专用网络」）
- 关窗隐藏到托盘，下载与设备轮询继续跑
- **检查更新**：设置页问后端 `/api/app/latest?platform=desktop`，安装包由后端从同一个 `vX.Y.Z` Release 缓存后分发
- Windows 自带 ffmpeg 与 mpv，装完即用；Linux 出 AppImage + deb（x64 与 arm64，arm64 包名带 `-arm64` 后缀），自带对应架构 ffmpeg，H.265 原片直放用系统 mpv（deb 已声明依赖，AppImage 请自行安装 mpv 与 curl），没装 mpv 时退回转码兜底

### iOS 端（`ios/`，自签侧载）

无开发者账号，走自签：Release 资产 `Veyra-iOS-<版本>.ipa` 是**未签名通用包**，不含任何密钥，任何人用自己的 Apple ID 自签安装，不用越狱。

- 安装：电脑装 AltStore / SideStore，手机与电脑同一 WiFi，把 IPA 导入自签安装；首次打开填后端地址
- 限制：免费签名 **7 天过期**，需电脑在同一 WiFi 续签；同一 Apple ID 最多同时装 **3 个**自签 App
- 功能：SwiftUI 原生界面 + AVPlayer 原生播放（选集/续播/倍速/画中画/后台播放），登录/首页/搜索/详情/演员出品方/历史收藏同步走后端接口，取流固定后端转发；七天强校验与其它端一致
- 没有的：原生下载合并、投屏发送、画中画、后台播放（下载任务可在 WebUI 里下到后端/NAS）

### 后端（`server/`，Node.js + Express，单镜像）

详见 [server/README.md](server/README.md)。

- 账号与角色：`admin / vip / user` 三级；注册开关、动态码（OTP）签发/校验/重置由管理台控制
- 扫码登录：电视/桌面出码，手机扫码授权，5 分钟一次性会话
- 片源接入：红果目录/搜索/详情/评论/弹幕/取流，黄果代理转发，私密五源统一网关（剧果 / 禁果短剧 / 黄果旧版 / 黄果 AI / 帝果）
- 下载任务队列：串行取流防打黑出口 IP、并发下载、ffmpeg 解密 + 合并（avc3 / hev1 时间基统一，产物直接可播）、失败集重试、本地视频扫描导入合并
- 设备联动：`devices/register · poll · cast · ack`，手机找片 → 电视/电脑播；下载可分发到 NAS、指定设备或远程存储
- 管理台 WebUI：同时也是 Web 播放器。用户管理、角色切换、注册开关、动态码、出站代理配置与连通性测试、设备与下载总览
- 更新分发：后台轮询 GitHub Releases，缓存手机/TV/老 TV/桌面四渠道安装包，客户端从自建后端下载，不用直连 GitHub
- 数据全部落在 `DATA_DIR` 的 JSON 文件里，无数据库；镜像内置播放签名服务与取流服务，不需要再单独跑签名容器

---

## 结构

```
app/                         Android 客户端（单模块 :app，四个 flavor）
  src/main/java/             播放 / 下载 / 合并 / 账号 / 设备联动 / 热更
  src/main/cpp/              自研合并引擎 JNI（mobile / pad）
  src/mobile/assets/         手机前端 app.*
  src/pad/assets/            Pad 前端 app.*（Java/jniLibs 复用 mobile 源集）
  src/tv/assets/             电视前端 tv.*
  src/tvlegacy/assets/       老电视覆盖文件（polyfill / 降级 CSS）
server/                      后端 API + 下载器 + 私密源网关 + 管理台 WebUI
desktop/                     Windows/Linux 桌面端（Electron + React，复用 server 解析与下载）
ios/                         iOS 原生自签端（SwiftUI + AVPlayer，未签名 IPA）
third_party/hongguo/         红果内容接入层（Kotlin，构建时编译成 jar）
scripts/                     红果核心编译、热更新签名等脚本
docker-compose.yml           后端部署
```

## 部署

后端一条 compose 起（与仓库根 `docker-compose.yml` 一致，按自己机器改密码和视频目录）：

```yaml
services:
  veyra-backend:
    image: gybeyond/veyra-backend:latest
    container_name: veyra
    restart: unless-stopped
    ports:
      - "8888:8888"
    environment:
      - PORT=8888
      - DATA_DIR=/data
      - ADMIN_PASSWORD=change-me   # WebUI 管理台密码，务必改掉
    volumes:
      - ./data:/data               # 用户/任务/头像等数据，备份这一个目录
      - /volume1/your/video:/video # NAS 下载合并产物（固定 /video 挂载）
```

```bash
docker compose up -d
curl http://<NAS-IP>:8888/api/health     # {"status":"ok"}
```

- 镜像同时提供 `linux/amd64` 与 `linux/arm64`，compose 不用改，Docker 按机器架构自动选。
- `/volume1/your/video` 是群晖路径示例；威联通是 `/share/...`，Unraid 是 `/mnt/user/...`，按自己设备改。
- 需要访问局域网代理时，可改用 `network_mode: host` 并去掉 `ports`。
- **离线部署**（NAS 不联网）：从 Release 下载对应架构的包 —— x86 NAS 用 `veyra-backend-<版本>-amd64.tar.gz`，ARM NAS 用 `veyra-backend-<版本>-arm64.tar.gz`，`docker load -i` 导入后改 compose 里的 `image` 为本地镜像即可。
- 客户端首次打开填后端地址（`http://<NAS-IP>:8888`），注册或登录即可；桌面端和 WebUI 同理。

## 构建

Android（需要 JDK 17、Android SDK 37、NDK；红果 Kotlin 核心由 Gradle 任务现场编译，需要本机 Kotlin 编译器）：

```bash
./gradlew assembleMobileRelease     # 手机包
./gradlew assemblePadRelease        # Pad 包（本地测试）
./gradlew assembleTvRelease         # 电视包
./gradlew assembleTvlegacyRelease   # 老电视包
```

桌面端（需要 Node 20+，Windows 包在 Windows 上打）：

```bash
cd desktop
npm install
npm run dev          # 开发运行
npm run dist:win     # 打 Windows x64 安装包
```

后端本地运行见 [server/README.md](server/README.md)。正式发版走 GitHub Actions：打 `vX.Y.Z` tag 后，Release 同时产出四个 APK（手机 / Pad / 电视 / 老电视）、Windows 安装包、后端双架构镜像与离线包。

## 说明

- 后端为自建自用设计：部署在自己可控的网络里，管理台与账号体系按这个前提取舍，不面向公网开放服务。
- 账号数据、任务与设置在 `DATA_DIR`，下载产物在 `/video` 挂载目录，备份时两个都要顾及。
- 仅供个人自建自用。
