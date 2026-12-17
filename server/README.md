# Veyra 后端（server/，Go 实现）

Veyra 后端服务，Go 实现。2026-12-18 起由原 Node.js 后端全量迁移而来，保持 API、数据结构与 `DATA_DIR` 兼容，历史账号与数据可直接复用。

## 它是什么

一个独立的 HTTP 后端，提供服务：

- **内容聚合**：短剧/漫剧首页、搜索、分类、标签、封面代理、联想词、剧集解析。
- **红果业务**：详情/分集、评论、弹幕、演员表、参演作品、相关作品、播放取址。V5 签名原语（SM3 / gorgon / helios / medusa / CENC 密钥）已移植进 Go 本体。
- **账号体系**：注册/登录/会话、管理员动态码（TOTP）、扫码登录、改密、头像。
- **设备投屏**：设备注册/轮询/ACK/改名/删除、命令下发与状态机。
- **下载与存储**：分集下载、密钥解密、合并、本地导入、WebDAV/SMB/FTP 投递。
- **更新分发**：多渠道更新清单、GitHub Release 拉取、Webhook、APK 下载。
- **片单与预约**：账号级片单同步、剧集上线预约与单次提醒。
- **WebUI**：管理台静态资源本地托管。

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `go/` | Go 后端源码（`package main`，Go 1.21） |
| `fetch/` | 取流服务二进制（`/play`、`/episodes`），amd64 / arm64 各一份 |
| `hongguo-signer/` | 本地签名服务源码与二进制，供裸机启动脚本使用 |
| `Dockerfile` | 多平台镜像构建：Go 交叉编译 + 内置 Java/so 签名服务 |
| `docker-entrypoint.sh` | 容器入口：拉起签名 → 后端监听 → 取流 → 等签名就绪 |
| `start.sh` | 非 Docker 的本地启动脚本 |
| `webui.html` 等 | WebUI 与播放器静态资源 |
| `../docker-compose.yml` | 部署样例（镜像 `gybeyond/veyra-backend:latest`） |
| `../.github/workflows/docker-build.yml` | 推送 main / 手动触发的双平台镜像构建 |

## 本地构建与验证

后端本体不依赖 CGO，交叉编译直接可用：

```sh
cd go
go build ./...                 # 编译检查
go vet ./...                   # 静态检查
go build -o veyra-backend .    # 生成二进制
PORT=8080 DATA_DIR=./data ADMIN_PASSWORD=your-pass ./veyra-backend
```

健康检查：`GET http://127.0.0.1:8080/api/health`

## Docker 部署

```sh
docker compose up -d
```

默认映射 `8888:8888`，数据卷 `./data:/data`。部署前务必把 `docker-compose.yml` 里的 `ADMIN_PASSWORD` 改成强密码。

镜像由 `.github/workflows/docker-build.yml` 构建，需要在仓库 Secrets 里配置 `DOCKERHUB_USERNAME` 与 `DOCKERHUB_TOKEN`。

## 配置项

通过环境变量注入，主要项：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `8080` | 监听端口 |
| `DATA_DIR` | `/data` | JSON 数据存储目录 |
| `DOWNLOAD_DIR` | `/video` | 下载合并产物目录 |
| `ADMIN_PASSWORD` | 空 | WebUI 管理台密码 |
| `VEYRA_BACKEND_VERSION` | 空 | 版本号，优先于从文件读取 |
| `HG_SIGNER` | 空 | 外部签名服务地址，留空用镜像内置 |
| `APP_UPDATE_NO_DOWNLOAD` | 空 | 设为 `1` 关闭后台自动拉包 |

## 说明

- 播放签名依赖站方 App 自带的 `libmetasec_ml.so`，通过内置 Java 签名服务（unidbg）提供；`Dockerfile` 已内置该服务，裸机部署需自行保证签名服务可用。
- 仓库内的 `fetch` / `hongguo-signer` 二进制为对应平台的预编译产物；如需在其他架构运行，请替换为相应构建。
