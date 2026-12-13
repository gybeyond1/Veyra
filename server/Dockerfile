# Veyra 后端镜像（内置播放签名服务）
#
# 2026-11-23 起站方只接受 App 自带 libmetasec_ml.so 产出的 x-medusa 签名，
# 仓库里移植版的内置签名一律回 200 + 空正文。签名服务（unidbg 模拟执行 so）
# 从官方镜像整段拷进来，容器启动时自动拉起，用户不需要额外维护一个容器。
# 钉版（deferred）：signer 仍用 :latest、node 仍用 22 大版本——本地无法核实
# signer 当前 latest 的 digest 与 node 最新补丁号，不编造。核实后这样钉：
#   signer: docker buildx imagetools inspect beilunyang/openhongguo-signer:latest
#           取 index 的 digest，改成 FROM beilunyang/openhongguo-signer@sha256:<digest> AS signer
#   node:   查 Docker Hub node 镜像 tag，改成 node:22.<x>.<y>-bookworm-slim
#           （下面 app-src 与最终阶段两处 FROM 保持一致）
# 钉住后 NAS 增量更新少拉大层；代价是上游修复要手动跟进更新 digest/补丁号。
FROM beilunyang/openhongguo-signer:latest AS signer

# Java 运行时裁剪：整目录 /opt/java/openjdk 是完整 JDK，签名服务只需要 JRE。
# 用 jlink 生成精简运行时 /opt/jre。模块集保守宽覆盖（unidbg 模拟执行 so，
# 依赖面不好静态断定，宁可多带）：
#   java.se            全部 SE 模块（base/desktop/logging/management/naming/sql/xml/net.http 等）
#   jdk.unsupported    sun.misc.Unsafe，unidbg 必需
#   jdk.crypto.ec      EC 椭圆曲线，TLS 握手常用
#   jdk.charsets       GBK 等扩展字符集（中文环境）
#   jdk.localedata     zh 等 locale 数据
#   jdk.naming.dns     JNDI 的 DNS provider
#   jdk.management     com.sun.management 扩展 MBean
#   jdk.security.auth  JAAS 登录模块
#   jdk.httpserver     com.sun.net.httpserver，签名服务 HTTP 层可能用
#   jdk.zipfs          zip/jar 文件系统 provider
#   jdk.xml.dom        DOM 实现类
# signer 镜像若是 JRE（无 jlink）或 jlink 失败，退回整目录拷贝，构建不会挂；
# 若运行时签名服务因模块缺失起不来，把最终阶段的 COPY --from=signer /opt/jre
# 改回 /opt/java/openjdk 一行即回退完整运行时。需 CI 实测签名全链路（/ready + 取流）。
RUN if [ -x /opt/java/openjdk/bin/jlink ]; then \
      /opt/java/openjdk/bin/jlink \
        --add-modules java.se,jdk.unsupported,jdk.crypto.ec,jdk.charsets,jdk.localedata,jdk.naming.dns,jdk.management,jdk.security.auth,jdk.httpserver,jdk.zipfs,jdk.xml.dom \
        --strip-debug --no-header-files --no-man-pages \
        --output /opt/jre \
      || { echo '[veyra] jlink 失败，退回完整 Java 运行时'; rm -rf /opt/jre; cp -a /opt/java/openjdk /opt/jre; }; \
    else \
      echo '[veyra] signer 镜像无 jlink，退回完整 Java 运行时'; \
      cp -a /opt/java/openjdk /opt/jre; \
    fi

# 源码预处理阶段：只保留目标架构的取流二进制。
# 直接在最终镜像里 COPY 后再 rm 另一架构没用——两个二进制已经进了 COPY 层，
# rm 只加一层删除标记，离线包体积不变。所以先在这一阶段删好，最终阶段整目录拷过来。
# TARGETARCH 由 buildx 按 --platform 注入；为空（老 Docker 无 BuildKit / 手工构建
# 没传参）直接报错退出，绝不默认 amd64——issue #13 就是静默落回 amd64，
# arm64 镜像里指向 x86 二进制、启动 Exec format error。本地构建请用
# docker buildx build（会自动注入 TARGETARCH）或显式 --build-arg TARGETARCH=amd64。
FROM node:22-bookworm-slim AS app-src
ARG TARGETARCH
WORKDIR /src
COPY . ./
RUN case "$TARGETARCH" in \
      amd64) rm -f fetch/hongguo-fetch-linux-arm64 ;; \
      arm64) rm -f fetch/hongguo-fetch-linux-amd64 ;; \
      *) echo "[veyra] TARGETARCH 为空或不支持: '${TARGETARCH}'，请用 docker buildx build 或传 --build-arg TARGETARCH=amd64|arm64" >&2; exit 1 ;; \
    esac \
    && chmod +x fetch/hongguo-fetch-linux-* docker-entrypoint.sh
# 注：两个 fetch 二进制出厂已 stripped（file 可验），镜像里也没有 binutils，
# 不再单独 strip；只留目标架构一份约省 5.6MB。

FROM node:22-bookworm-slim

# 下载/合并依赖：ffmpeg（concat 合并 + ffprobe 编码探测）；
# curl：proxy-fetch.js 抓取底层 + 入口脚本探测签名服务是否就绪。
#
# 2026-12-04：分集合并的 HEVC 转码优先走 VAAPI 核显（N100 实测 ~90fps，
# 比 libx265 veryfast 的 5-6fps 快一个数量级；QSV 因 legacy libmfx 在 i915+iHD 上
# 建不了 MFX session 不可用，故走 VAAPI）。驱动 intel-media-va-driver-non-free
# 在 Debian 的 non-free 区，必须先把源从 main 扩到含 non-free/non-free-firmware，
# 否则 apt 装不到驱动、重建镜像后 VAAPI 静默失效退回软编。
# Intel iHD 驱动只有 amd64 包，arm64 源里没有；双架构构建时 arm64 会
# E: Unable to locate package。用 apt-cache 判断包存在才装：amd64 装上 VAAPI
# 可用，arm64 跳过走软编回退。不依赖 TARGETARCH（本地构建该变量为空）。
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
# 上面清掉 apt 层里的 doc/man/info 与非 zh/en locale（约省 10~23MiB，运行期用不到）；
# vainfo 已从安装列表移除：全仓代码无引用（VAAPI 探测走 ffmpeg -init_hw_device），
# 它只是当初手工诊断核显驱动的工具，需要时在宿主机上跑即可。

# 固定用 iHD 驱动（避免误加载老的 i965）；容器有 /dev/dri 直通时才生效，
# 无核显/无该驱动环境 VAAPI 探测会失败并自动回退 libx265，不影响其它部署。
ENV LIBVA_DRIVER_NAME=iHD

# 播放签名服务：jlink 精简运行时（见 signer 阶段）+ 应用目录（含 libmetasec_ml.so）。
# 回退：签名起不来时把下一行 /opt/jre 改回 /opt/java/openjdk 即恢复完整 JDK。
COPY --from=signer /opt/jre /opt/java/openjdk
COPY --from=signer /app /opt/signer
ENV JAVA_HOME=/opt/java/openjdk
ENV PATH=/opt/java/openjdk/bin:$PATH

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund --prefer-offline

# 业务代码整目录复制，靠 .dockerignore 排除 node_modules/test/data。
# 以前是逐个文件列举，0.28.9 新增 server/sources/ 时漏写了一行，
# 镜像里 index.js require('./sources') 直接 MODULE_NOT_FOUND 起不来 —— 不再列举。
# hongguo-sign.js：红果签名链 JS 内嵌实现（hongguo-app.js require 依赖，缺失会导致取流失败）
# 从 app-src 拷预处理好的源码（fetch/ 只剩目标架构一份，见 app-src 阶段）。
COPY --from=app-src /src ./

# 本地取流服务：红果签名（Gorgon/Argus/Ladon/Medusa）与 CENC 密钥派生都由这个 Go 二进制负责。
#
# 2026-11-27 的教训（issue #13）：TARGETARCH 为空时静默默认 amd64，arm64 镜像里
# 指向 x86 二进制，启动 Exec format error。现在 app-src 阶段 TARGETARCH 为空
# 直接构建报错、不给默认值；入口脚本仍按 uname -m 选文件名（命名不变，
# 只是镜像里只剩匹配本架构的那一份），两边配套。

ENV PORT=8080
ENV HG_PROFILE=/data/hongguo-profile.json
EXPOSE 8080
VOLUME /data

# 健康检查跟随 PORT：之前写死 8080，用户把 PORT 改成别的（绿联默认 8888）后
# 容器一直显示 unhealthy，但服务其实是好的。
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${PORT:-8080}/api/health" || exit 1

# 入口脚本：拉起内置签名服务 → 等就绪 → 起取流服务与 node
CMD ["/app/docker-entrypoint.sh"]
