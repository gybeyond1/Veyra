#!/bin/bash
# 单 deb 双架构（332 起）：一个 Architecture: all 的 deb 同时装 x86_64 与 arm64
# 两套 Electron 载荷，/usr/bin/veyra 启动器按 uname -m 选对应载荷执行。
# 登录页/后端只认这一个包，不再按架构分类。
#
# 用法: build-universal-deb.sh <x64-unpacked目录> <arm64-unpacked目录> <版本号> <输出.deb> [icon.png]
# 两个 unpacked 目录由 electron-builder --linux dir 在对应架构 runner 上原生构建
# （自带 ffmpeg 也是对应架构），本脚本只组装 + 校验，不交叉编译。
set -euo pipefail

X64_DIR="${1:?缺 x64 unpacked 目录}"
ARM64_DIR="${2:?缺 arm64 unpacked 目录}"
VERSION="${3:?缺版本号}"
OUT="${4:?缺输出 .deb 路径}"
ICON="${5:-}"

find_exe() {
  # 主二进制名已在 electron-builder.yml 钉死 veyra；这里再兜底认旧名
  # （Veyra / package.json name 的 veyra-desktop），最后扫顶层可执行 ELF
  # （排除 chrome-sandbox 等 Electron 辅助二进制），防命名口径再变整包失败
  for name in veyra Veyra veyra-desktop; do
    if [ -x "$1/$name" ]; then echo "$name"; return 0; fi
  done
  for f in "$1"/*; do
    [ -f "$f" ] && [ -x "$f" ] || continue
    case "$(basename "$f")" in
      chrome-sandbox|chrome_crashpad_handler|*.so|*.so.*|*.pak|*.dat|*.bin|*.json|*.txt|*.html) continue ;;
    esac
    if command -v file >/dev/null 2>&1 && file -b "$f" | grep -q '^ELF'; then
      basename "$f"; return 0
    fi
  done
  echo "找不到主二进制: $1（目录内容如下）" >&2; ls -la "$1" >&2; return 1
}
X64_EXE="$(find_exe "$X64_DIR")"
ARM64_EXE="$(find_exe "$ARM64_DIR")"

# 架构校验：主二进制与自带 ffmpeg 必须与载荷架构一致，防交叉构建把错架构塞进包
check_arch() { # <文件> <期望file输出子串> <说明>
  [ -e "$1" ] || { echo "缺文件: $1" >&2; exit 1; }
  if command -v file >/dev/null 2>&1; then
    desc="$(file -b "$1")"
    case "$desc" in
      *"$2"*) echo "架构 OK: $3 -> $desc" ;;
      *) echo "架构不对: $3 ($1) 是 $desc，期望含 $2" >&2; exit 1 ;;
    esac
  fi
}
check_arch "$X64_DIR/$X64_EXE" "x86-64" "x64 主二进制"
check_arch "$ARM64_DIR/$ARM64_EXE" "aarch64" "arm64 主二进制"
[ -e "$X64_DIR/resources/ffmpeg/ffmpeg" ] && check_arch "$X64_DIR/resources/ffmpeg/ffmpeg" "x86-64" "x64 自带 ffmpeg"
[ -e "$ARM64_DIR/resources/ffmpeg/ffmpeg" ] && check_arch "$ARM64_DIR/resources/ffmpeg/ffmpeg" "aarch64" "arm64 自带 ffmpeg"
[ -e "$X64_DIR/resources/app.asar" ] && [ -e "$ARM64_DIR/resources/app.asar" ] || { echo "缺 resources/app.asar" >&2; exit 1; }

STAGE="$(mktemp -d)"
chmod 755 "$STAGE"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/opt/Veyra" "$STAGE/usr/bin" "$STAGE/usr/share/applications" \
  "$STAGE/usr/share/icons/hicolor/512x512/apps" "$STAGE/DEBIAN"
cp -a "$X64_DIR" "$STAGE/opt/Veyra/x64"
cp -a "$ARM64_DIR" "$STAGE/opt/Veyra/arm64"
chmod -R a+rX "$STAGE/opt/Veyra"

# 启动器：按 uname -m 选载荷。主二进制名两边可能不同，构建时写死进脚本。
cat > "$STAGE/usr/bin/veyra" <<EOF
#!/bin/sh
# Veyra 单包双架构启动器：x86_64 与 arm64 载荷都在 /opt/Veyra 下，按机器架构选。
case "\$(uname -m)" in
  x86_64|amd64) exec /opt/Veyra/x64/$X64_EXE "\$@" ;;
  aarch64|arm64) exec /opt/Veyra/arm64/$ARM64_EXE "\$@" ;;
  *) echo "Veyra 不支持当前架构: \$(uname -m)（只支持 x86_64 / arm64）" >&2; exit 1 ;;
esac
EOF
chmod 755 "$STAGE/usr/bin/veyra"

cat > "$STAGE/usr/share/applications/veyra.desktop" <<'EOF'
[Desktop Entry]
Name=Veyra
Comment=Veyra 短剧播放（Linux 桌面端）
Exec=veyra %U
Terminal=false
Type=Application
Icon=veyra
Categories=Video;AudioVideo;
StartupWMClass=Veyra
EOF
chmod 644 "$STAGE/usr/share/applications/veyra.desktop"
if [ -n "$ICON" ] && [ -e "$ICON" ]; then
  cp "$ICON" "$STAGE/usr/share/icons/hicolor/512x512/apps/veyra.png"
  chmod 644 "$STAGE/usr/share/icons/hicolor/512x512/apps/veyra.png"
fi

INSTALLED_KB="$(du -sk "$STAGE/opt" "$STAGE/usr" | awk '{s+=$1} END {print s}')"
cat > "$STAGE/DEBIAN/control" <<EOF
Package: veyra
Version: $VERSION
Section: video
Priority: optional
Architecture: all
Maintainer: gybeyond1
Installed-Size: $INSTALLED_KB
Depends: libgtk-3-0, libnotify4, libnss3, libxss1, libxtst6, xdg-utils, libatspi2.0-0, libuuid1, libsecret-1-0, mpv, curl, ffmpeg
Description: Veyra 短剧播放（Linux 桌面端，x86_64/arm64 单包）
 本地解析、下载、合并，账号与片单与手机端同步。单包同时含 x86_64 与
 arm64 两套载荷，启动器按机器架构自动选择。播放 H.265 原片建议安装
 系统 mpv（已声明 mpv 与 curl 依赖）。
EOF

cat > "$STAGE/DEBIAN/postinst" <<'EOF'
#!/bin/bash
set -e
chmod -R a+rX /opt/Veyra || true
chmod a+rx /opt/Veyra/x64/resources/ffmpeg/ffmpeg /opt/Veyra/arm64/resources/ffmpeg/ffmpeg 2>/dev/null || true
# chrome-sandbox：无 user namespace 的系统才需要 SUID（与原 electron-builder deb 模板同逻辑），双载荷都处理
for d in /opt/Veyra/x64 /opt/Veyra/arm64; do
  if [ -e "$d/chrome-sandbox" ]; then
    if ! { [ -L /proc/self/ns/user ] && unshare --user true 2>/dev/null; }; then
      chmod 4755 "$d/chrome-sandbox" || true
    else
      chmod 0755 "$d/chrome-sandbox" || true
    fi
  fi
done
if command -v update-desktop-database >/dev/null 2>&1; then update-desktop-database /usr/share/applications || true; fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then gtk-update-icon-cache -f /usr/share/icons/hicolor || true; fi
EOF
chmod 755 "$STAGE/DEBIAN/postinst"
chmod 755 "$STAGE/DEBIAN"

# 构建机 umask 过严时目录会变 770，普通用户进不去 /opt/Veyra；目录一律 755
find "$STAGE" -type d -exec chmod 755 {} +
mkdir -p "$(dirname "$OUT")"
dpkg-deb --root-owner-group -Zxz --build "$STAGE" "$OUT"
echo "已生成单 deb: $OUT"
dpkg-deb -f "$OUT" Package Version Architecture Depends
ls -lh "$OUT"
