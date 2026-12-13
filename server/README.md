# Veyra 自建后端（veyra-backend）

Veyra 的服务端：账号与角色、动态码、片源接入、下载合并队列、设备联动、管理台与 Web 播放器、客户端更新分发。
Node.js + Express 单体，无数据库——数据全部落在 `DATA_DIR` 的 JSON 文件里，删容器不丢数据。
镜像 `gybeyond/veyra-backend` 内置播放签名服务与取流服务，单容器即可，不需要再单独跑签名容器。

后端按**自建可控**设计：部署在自己的 NAS / 内网服务器上供自己的设备使用，管理台与账号体系按这个前提取舍，不面向公网开放。

## 它负责什么

| 模块 | 说明 |
|---|---|
| 账号 | 注册/登录/改密/头像，角色 `admin / vip / user`，片单（收藏/历史/进度）云同步、预约 |
| 动态码 | 自研 TOTP：注册、私密模式解锁、删设备都要验码；管理台绑定/解绑 |
| 扫码登录 | 电视/桌面出二维码，手机扫码授权，5 分钟一次性会话 |
| 红果接入 | 目录/分类/搜索/详情/演职员/评论/弹幕解析，签名取流（含 CENC 内容密钥），WebUI 播放时后端 ffmpeg 解密转封装 |
| 黄果转发 | 域名白名单 + SSRF 校验 + curl 抓取（绕 TLS 指纹），m3u8 分片地址重写为后端代理 |
| 私密五源网关 | 剧果 / 禁果短剧 / 黄果旧版 / 黄果 AI / 帝果统一成 categories/home/search/detail/episode 契约，播放地址走短期令牌 |
| 下载队列 | 串行取流限速、并发下载、ffmpeg 解密、编码归一转码、concat 合并、音频体检；失败集可单独重试；支持扫描本地视频导入合并 |
| 设备联动 | 设备注册/心跳/指令轮询（download / cast），下载分发到 NAS、指定设备或远程存储（WebDAV 直传，SMB/FTP 由设备中转） |
| 管理台 WebUI | `/` 打开：用户管理、角色切换、注册开关、动态码、出站代理与连通性测试、设备与各账号下载总览；同时是普通用户的 Web 播放器 |
| 更新分发 | 后台轮询 GitHub Releases，缓存手机/TV/老 TV/桌面四渠道安装包并校验 sha256，客户端从本机下载 |

## 账号规则

- 用户名 `[A-Za-z0-9_]{3,24}`；密码不限制长度（非空即可）。
- 注册需要注册开关开启 + 管理员动态码；同 IP 有注册限流。
- Token 为 32 字节随机值，服务端会话表保存，90 天无活动过期；改密换发新 token。
- 自建可控取舍：管理台可查看用户密码，方便自家设备找回与代登录；不要把后端直接暴露到公网。

## 接口概览

完整路由在 `index.js`（约 90 条）与 `sources/index.js`，这里只列分组：

| 分组 | 代表路径 | 鉴权 |
|---|---|---|
| 健康/静态 | `GET /api/health`、`GET /`（WebUI） | 匿名 |
| 账号 | `POST /api/register\|login`、`GET /api/me`、`POST /api/logout\|change-password\|avatar`、`GET/PUT /api/library`、`/api/reservations*` | Bearer token |
| 扫码登录 | `POST /api/qr/start`、`GET /api/qr/image\|poll`、`POST /api/qr/login` | 一次性 code |
| 红果内容 | `/api/web/hongguo/{home,search,detail,category,tags,cast,cast-works,cover,comments,danmaku,stream}`、`/api/suggest`、`/api/hongguo/{play-direct,relay-play}` | 匿名（自建内网前提） |
| 黄果转发 | `GET/POST /api/huangguo-proxy` | 域名白名单 + SSRF 校验 |
| 私密五源 | `/api/sources{,/:source/{categories,home,category,search,detail,episode}}` | 账号或管理员 token |
| 私密播放 | `/api/sources/:source/cover`、`/api/sources/{stream,play.m3u8}` | 短期播放令牌 |
| 下载 | `/api/download/{tasks,merge,import-local,retry-failed,dispatch,files/:id/:index}` | 账号或管理员（普通账号只看自己名下） |
| 设备/存储 | `/api/devices*`、`/api/storages*` | 账号 token |
| 管理台 | `/api/admin/{login,users,settings,proxy-test,devices,all-downloads,...}`、`/api/stats` | 管理员会话 |
| 动态码 | `GET /api/otp`、`POST /api/otp/{check,unbind,verify}` | 管理员 / 账号 |
| 更新分发 | `/api/app/latest`、`/api/app-update`、`/api/update/check`、`/api/app-download/:channel/:file` | 匿名 |
| 发版 webhook | `POST /api/hook/release` | HMAC-SHA256 验签（未配密钥则关闭） |

## 部署（NAS / 任意 Docker 主机）

用仓库根目录的 `docker-compose.yml`（端口、卷、容器名以它为准）：

```bash
docker compose up -d
curl http://<NAS-IP>:8888/api/health
```

- 端口：`8888`（环境变量 `PORT` 可改，compose 的 `ports` 要同步改）
- 数据卷：`./data:/data`（用户/任务/设置/头像，备份这一个目录）
- 产物卷：`/volume1/your/video:/video`（NAS 下载合并产物，固定挂到容器 `/video`，路径按自己设备改）
- 容器名：`veyra`，`restart: unless-stopped`
- 管理台密码：环境变量 `ADMIN_PASSWORD`（未配置则管理功能不可用；务必改掉示例值，不要把真实密码提交进仓库）
- 镜像双架构 `linux/amd64` + `linux/arm64`；离线部署用 Release 里的 `veyra-backend-<版本>-{amd64,arm64}.tar.gz`，`docker load -i` 后改 compose 的 `image`
- 需要访问局域网代理时可用 `network_mode: host`（去掉 `ports`）；需要 VAAPI 硬件转码时自行透传 `/dev/dri`

## 环境变量

常用项（其余见代码内注释）：

| 变量 | 说明 |
|---|---|
| `PORT` / `DATA_DIR` / `DOWNLOAD_DIR` | 监听端口 / 数据目录（默认 `/data`）/ 产物目录（默认 `/video`） |
| `ADMIN_PASSWORD` | 管理台密码，未配置则管理接口不可用 |
| `REGISTER_OPEN` | 注册开关初始值（管理台可改，实时生效） |
| `HG_SIGNER` | 外部签名服务地址；留空用镜像内置，探活失败自动回退内置 |
| `HG_FETCH_URL` / `HG_COOLDOWN_MS` / `HG_FETCH_GAP_MS` | 取流服务地址 / 取流冷却 / 串行取流最小间隔 |
| `HUANGGUO_EXTRA_HOSTS` / `PROXY_STRICT` | 黄果代理补充域名白名单 / 白名单严格模式 |
| `DOWNLOAD_CONCURRENCY` | 下载并发（默认 10，上限 16） |
| `VEYRA_KEEP_EPISODES` / `VEYRA_MERGE_H265` / `VEYRA_TRANSCODE_HEVC` | 合并后保留分集 / 合并目标编码 / 成片转 HEVC |
| `APP_UPDATE_REPO` / `GITHUB_WEBHOOK_SECRET` | 更新分发来源仓库 / 发版 webhook 验签密钥 |
| `DSD_SITE` | 帝果源站地址覆盖 |

出站代理（http/socks5）在管理台里配置并可测连通性，不用改环境变量重启。

## 数据文件

`DATA_DIR` 下主要文件：`users.json`、`sessions.json`、`library.json`、`reservations.json`、`settings.json`、`otp.json`、`devices.json`、`storages.json`、`downloads.json`、`avatars/`、`app-update/`（更新包缓存）。
写入走 tmp 文件 + rename 原子替换。单进程假设，不要多实例共享同一个 `DATA_DIR`。

## 客户端对接

APK / 桌面端不内置后端地址，首次打开由用户填写自建后端地址（如 `http://<NAS-IP>:8888`）后注册或登录。
后端地址需与客户端所在网络可达；换域名/端口后在客户端设置里改地址即可，不用重新打包。

## 本地开发测试

```bash
cd server
npm install
PORT=18555 DATA_DIR=/tmp/veyra-data node index.js
npm test               # 红果目录解析 + 冒烟测试
npm run test:dsd       # 帝果解析测试
```

`server/test/` 里还有 SSRF、m3u8 展开、更新分发、webhook 验签、设备联动等脚本，以及需要真实上游的探针脚本（`*-live` / `*-probe`），按需单独跑。
注意本地直接 `node index.js` 没有容器内的签名/取流服务，红果取流相关功能需配 `HG_SIGNER` / `HG_FETCH_URL` 或用 Docker 跑。
