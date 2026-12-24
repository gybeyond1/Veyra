# Veyra 后端镜像（Go 实现 + 内置播放签名/取流服务）
#
# 后端主体已从 Node.js 迁到 Go（server/go）。仍保留两个外部服务，因为它们的实现
# 依赖 App 自带 so / 官方签名库，Go 侧通过 HTTP 调用：
#   - signer：beilunyang/openhongguo-signer（unidbg 跑 libmetasec_ml.so），监听 19830
#   - fetch ：fetch/hongguo-fetch-linux-{amd64,arm64}，监听 18098，负责签名取流
# 签名原语（V5 medusa/gorgon/helios、SM3、CENC 密钥）已移植进 Go 后端本体。
#
# 多平台：Go 在 BUILDPLATFORM 上交叉编译（快），不靠 QEMU 跑 go build；
# 只有 apt 装 ffmpeg 这类 RUN 需要 QEMU（见 CI setup-qemu）。

# ---------- 阶段 1：播放签名服务（Java so 签名） ----------
FROM beilunyang/openhongguo-signer:latest AS signer
# 提供 /opt/java/openjdk 与 /app（含 libmetasec_ml.so、bin/openhongguo-signer）

# ---------- 阶段 2：源码预处理，只留目标架构取流二进制 ----------
FROM alpine:3.20 AS app-src
ARG TARGETARCH
WORKDIR /src
COPY . ./
RUN case "$TARGETARCH" in \
      amd64) rm -f fetch/hongguo-fetch-linux-arm64 ;; \
      arm64) rm -f fetch/hongguo-fetch-linux-amd64 ;; \
      *) echo "[veyra] TARGETARCH 为空或不支持: '${TARGETARCH}'，请用 docker buildx build 或传 --build-arg TARGETARCH=amd64|arm64" >&2; exit 1 ;; \
    esac \
    && chmod +x fetch/hongguo-fetch-linux-* docker-entrypoint.sh

# ---------- 阶段 3：Go 后端交叉编译 ----------
FROM --platform=$BUILDPLATFORM golang:1.21-bookworm AS go-build
ARG TARGETOS
ARG TARGETARCH
WORKDIR /build
COPY go/go.mod go/go.sum ./
RUN go mod download
COPY go/ ./
RUN CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH:-amd64} \
    go build -trimpath -ldflags="-s -w" -o /veyra-backend .

# ---------- 阶段 4：运行时 ----------
FROM debian:bookworm-slim

# ffmpeg（下载合并/转封装）、curl（抓取 + 入口探测）、ca-certificates。
# VAAPI 核显转码：amd64 装 intel-media-va-driver-non-free，arm64 源里没有则跳过回退软编。
RUN sed -i '/^Components:/s/main$/main contrib non-free non-free-firmware/' \
      /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg curl ca-certificates \
    && if apt-cache show intel-media-va-driver-non-free >/dev/null 2>&1; then \
         apt-get install -y --no-install-recommends intel-media-va-driver-non-free; \
       else echo '[veyra] no intel-media-va-driver for this arch, VAAPI will fallback to libx265'; fi \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/* /usr/share/doc/* /usr/share/man/* /usr/share/info/* \
    && { [ ! -d /usr/share/locale ] || find /usr/share/locale -mindepth 1 -maxdepth 1 \
         ! -name 'zh*' ! -name 'en*' ! -name 'locale.alias' -exec rm -rf {} +; }

ENV LIBVA_DRIVER_NAME=iHD

# 签名服务运行时（Java + so）
COPY --from=signer /opt/java/openjdk /opt/java/openjdk
COPY --from=signer /app /opt/signer
ENV JAVA_HOME=/opt/java/openjdk
ENV PATH=/opt/java/openjdk/bin:$PATH

WORKDIR /app
# Go 后端二进制
COPY --from=go-build /veyra-backend /app/veyra-backend
# 静态资源（webui.html/logo/hls/intro 等）+ 取流二进制（只剩目标架构一份）
COPY --from=app-src /src ./

ARG VEYRA_BACKEND_VERSION=""
ENV VEYRA_BACKEND_VERSION_BAKED=$VEYRA_BACKEND_VERSION
ENV PORT=8080
ENV HG_PROFILE=/data/hongguo-profile.json
EXPOSE 8080
VOLUME /data

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${PORT:-8080}/api/health" || exit 1

CMD ["/app/docker-entrypoint.sh"]
