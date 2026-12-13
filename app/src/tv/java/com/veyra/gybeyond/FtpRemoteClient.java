package com.veyra.gybeyond;

import org.json.JSONObject;

import java.io.File;

/**
 * 电视包里 FTP/FTPS 上传的空实现（仿 BingeEngine 同名空壳模式）。
 *
 * <p>真实现在 {@code src/mobile/java}，commons-net 也只进 mobile 包；电视端
 * 不做 FTP 上传。tvlegacy 复用 src/tv/java，所以这一份同时覆盖 tv 与
 * tvlegacy。主壳（RemoteClient.create / RemoteTransfer）不用为形态写 if：
 * 电视上若收到 FTP 类型的远程配置（账号同步/网页推送带过来），open/verify
 * 直接抛明确错误，传输任务标失败、本地文件保留，不会静默丢数据。
 * WebDAV 三端仍可用。
 */
final class FtpRemoteClient extends RemoteClient {

    FtpRemoteClient(JSONObject server) { }

    private static IllegalStateException unsupported() {
        return new IllegalStateException("电视版不支持 FTP 传输，请在手机版上操作");
    }

    @Override void open() throws Exception { throw unsupported(); }

    @Override void ensureDir(String relative) throws Exception { throw unsupported(); }

    @Override void upload(File file, String dir, String name, Progress progress) throws Exception {
        throw unsupported();
    }

    @Override long size(String dir, String name) throws Exception { throw unsupported(); }

    @Override void verify() throws Exception { throw unsupported(); }

    @Override String target() { return ""; }

    @Override public void close() { }
}
