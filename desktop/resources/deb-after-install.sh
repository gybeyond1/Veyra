#!/bin/bash
# electron-builder 默认 after-install 模板 + 权限防呆：
# 本地构建机 umask 过严（如 0007）时，包内 .desktop/图标//opt 目录会变成 660/770，
# 普通用户读不到 desktop entry，应用菜单搜不到图标。安装时统一放开只读权限。
# ${executable} / ${sanitizedProductName} 由 electron-builder 打包时替换。

chmod -R a+rX '/opt/${sanitizedProductName}' || true
# resources 里的自带二进制（ffmpeg 等）执行位不能丢：a+rX 只给已有执行位的文件
# 加 x，构建机 umask 把执行位吞掉时这里兜底补上
chmod a+rx '/opt/${sanitizedProductName}/resources/ffmpeg/ffmpeg' 2>/dev/null || true
chmod 644 '/usr/share/applications/${executable}.desktop' || true
chmod 644 '/usr/share/icons/hicolor/512x512/apps/${executable}.png' || true

if type update-alternatives 2>/dev/null >&1; then
    # Remove previous link if it doesn't use update-alternatives
    if [ -L '/usr/bin/${executable}' -a -e '/usr/bin/${executable}' -a "`readlink '/usr/bin/${executable}'`" != '/etc/alternatives/${executable}' ]; then
        rm -f '/usr/bin/${executable}'
    fi
    update-alternatives --install '/usr/bin/${executable}' '${executable}' '/opt/${sanitizedProductName}/${executable}' 100 || ln -sf '/opt/${sanitizedProductName}/${executable}' '/usr/bin/${executable}'
else
    ln -sf '/opt/${sanitizedProductName}/${executable}' '/usr/bin/${executable}'
fi

# Check if user namespaces are supported by the kernel and working with a quick test:
if ! { [[ -L /proc/self/ns/user ]] && unshare --user true; }; then
    # Use SUID chrome-sandbox only on systems without user namespaces:
    chmod 4755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
else
    chmod 0755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
fi

if hash update-mime-database 2>/dev/null; then
    update-mime-database /usr/share/mime || true
fi

if hash update-desktop-database 2>/dev/null; then
    update-desktop-database /usr/share/applications || true
fi

if hash gtk-update-icon-cache 2>/dev/null; then
    gtk-update-icon-cache -f /usr/share/icons/hicolor || true
fi
