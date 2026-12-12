package com.veyra.gybeyond;

import android.os.Build;
import android.util.Base64;
import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;

/**
 * 演员头像：红果真人剧的 avatar 是带签名的 HEIC（~tplv-resize:200:0.heic），
 * WebView 的 <img> 解不了 HEIC，所以头像一直是空白（漫剧头像走 user_avatar，
 * 是普通 jpg，所以正常）。这里在原生侧把 HEIC 用系统 ImageDecoder 解码成 JPEG，
 * 再以 data URI 交给 WebView —— 全程本地，不依赖后端（本地优先）。
 *
 * API < 28 没有 ImageDecoder，降级返回原图字节（表现同修复前，不会更差）。
 */
final class HeicAvatar {
    private static final String TAG = "HeicAvatar";
    private final OkHttpClient http;

    HeicAvatar(OkHttpClient http) {
        this.http = http;
    }

    /** 返回 data URI；非 HEIC / 解码失败都退回原始字节的 data URI。 */
    String load(String url) throws Exception {
        if (url == null || !url.startsWith("https://")) throw new IllegalArgumentException("无效头像地址");
        Request request = new Request.Builder().url(url)
                .header("User-Agent", "Mozilla/5.0")
                .header("Referer", "https://hongguoduanju.com/")
                .build();
        byte[] bytes;
        try (Response response = http.newCall(request).execute()) {
            if (!response.isSuccessful() || response.body() == null) throw new IllegalStateException("头像下载失败");
            bytes = response.body().bytes();
        }
        if (bytes.length == 0 || bytes.length > 5 * 1024 * 1024) throw new IllegalStateException("头像数据异常");

        String mime = sniff(bytes);
        if (isHeic(bytes) && Build.VERSION.SDK_INT >= 28) {
            byte[] jpeg = decodeHeic(bytes);
            if (jpeg != null && jpeg.length > 0) {
                return "data:image/jpeg;base64," + Base64.encodeToString(jpeg, Base64.NO_WRAP);
            }
            Log.w(TAG, "HEIC 头像解码失败，退回原图");
        }
        return "data:" + mime + ";base64," + Base64.encodeToString(bytes, Base64.NO_WRAP);
    }

    private static boolean isHeic(byte[] b) {
        // ISO BMFF: 偏移 4 处是 'ftyp'，紧随其后的品牌含 heic/heix/mif1 等
        return b.length > 12 && b[4] == 'f' && b[5] == 't' && b[6] == 'y' && b[7] == 'p';
    }

    private static String sniff(byte[] b) {
        if (b.length > 4 && (b[0] & 0xff) == 0xff && b[1] == (byte) 0xd8) return "image/jpeg";
        if (b.length > 4 && (b[0] & 0xff) == 0x89 && b[1] == 'P') return "image/png";
        if (b.length > 4 && b[0] == 'G' && b[1] == 'I') return "image/gif";
        if (b.length > 12 && b[0] == 'R' && b[1] == 'I' && b[8] == 'W' && b[9] == 'E') return "image/webp";
        return "image/jpeg";
    }

    private static byte[] decodeHeic(byte[] heic) {
        if (Build.VERSION.SDK_INT < 28) return null;
        try {
            android.graphics.ImageDecoder.Source src =
                    android.graphics.ImageDecoder.createSource(ByteBuffer.wrap(heic));
            // ALLOCATOR_SOFTWARE：默认硬件位图无法 compress 到 ByteArrayOutputStream
            android.graphics.Bitmap bitmap = android.graphics.ImageDecoder.decodeBitmap(src,
                    (decoder, info, source) -> decoder.setAllocator(
                            android.graphics.ImageDecoder.ALLOCATOR_SOFTWARE));
            if (bitmap == null) return null;
            try {
                ByteArrayOutputStream out = new ByteArrayOutputStream(heic.length);
                if (!bitmap.compress(android.graphics.Bitmap.CompressFormat.JPEG, 88, out)) return null;
                return out.toByteArray();
            } finally {
                bitmap.recycle();
            }
        } catch (Throwable error) {
            Log.w(TAG, "ImageDecoder 解码 HEIC 失败", error);
            return null;
        }
    }
}
