package com.veyra.gybeyond;

/**
 * 封面字节的「像不像一张图」判断。
 *
 * 为什么要单独抽出来：黄果旧版的封面图床会把文件头前 ~494 字节替换成乱码，后面才是明文 JPEG；
 * 黄果 AI 的部分图还要按源站规则解一次。以前客户端直接拿字节当图返回，
 * 结果就是「WebUI 能显示（服务端解过了），手机上全是一块灰」。
 *
 * 现在两件事分开：能不能解由调用方决定，但「明显不是图片」必须当场认出来，
 * 宁可抛错让前端显示占位，也不要把一坨乱码塞给 <img>（那才是既没图又没兜底）。
 */
final class ImageBytes {
    private ImageBytes() {}

    /** 认得出来的图片类型；认不出来返回空串。 */
    static String mimeOf(byte[] bytes) {
        if (bytes == null || bytes.length < 12) return "";
        int b0 = bytes[0] & 0xff, b1 = bytes[1] & 0xff, b2 = bytes[2] & 0xff, b3 = bytes[3] & 0xff;
        if (b0 == 0xff && b1 == 0xd8 && b2 == 0xff) return "image/jpeg";
        if (b0 == 0x89 && b1 == 'P' && b2 == 'N' && b3 == 'G') return "image/png";
        if (b0 == 'G' && b1 == 'I' && b2 == 'F') return "image/gif";
        if (b0 == 'R' && b1 == 'I' && b2 == 'F' && b3 == 'F'
                && bytes[8] == 'W' && bytes[9] == 'E' && bytes[10] == 'B' && bytes[11] == 'P') return "image/webp";
        if (b0 == 'B' && b1 == 'M') return "image/bmp";
        return "";
    }

    private static final int[] STD_LUMA = {
            16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55,
            14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
            18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92,
            49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99};
    private static final int[] STD_CHROMA = {
            17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99,
            24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99,
            99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
            99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99};

    /**
     * 黄果系封面本机解密（桌面 decryptHuangguoCover 的 Java 版，逻辑逐条对齐）：
     * AES-128-CBC 密文解完按签名修第 7 字节；旧版乱码头从第一个 DQT 段补 SOI，
     * DQT 也被卷走的按标准量化表补。解不出原样返回，调用方按魔数决定弃留。
     */
    static byte[] decryptCover(byte[] buf) {
        if (buf == null || buf.length < 32) return buf;
        if (!mimeOf(buf).isEmpty()) return buf;
        byte[] out = null;
        try {
            javax.crypto.Cipher cipher = javax.crypto.Cipher.getInstance("AES/CBC/PKCS5Padding");
            cipher.init(javax.crypto.Cipher.DECRYPT_MODE,
                    new javax.crypto.spec.SecretKeySpec(
                            "f5d965df75336270".getBytes(java.nio.charset.StandardCharsets.UTF_8), "AES"),
                    new javax.crypto.spec.IvParameterSpec(
                            "97b60374abc2fbe1".getBytes(java.nio.charset.StandardCharsets.UTF_8)));
            out = cipher.doFinal(buf);
        } catch (Exception ignored) {
            out = null;
        }
        if (out != null && out.length >= 12) {
            boolean png = (out[0] & 0xff) == 0x89 && out[1] == 'P' && out[2] == 'N' && out[3] == 'G'
                    && out[4] == 0x0d && out[5] == 0x0a && out[6] == 0x14 && out[7] == 0x0a;
            boolean jpeg = (out[0] & 0xff) == 0xff && (out[1] & 0xff) == 0xd8 && (out[2] & 0xff) == 0xff;
            boolean ok = false;
            if (png) ok = true;
            else if (jpeg) {
                int marker = out[3] & 0xff;
                if (marker == 0xe0) ok = out[6] == 'D' && out[7] == 'F' && out[8] == 'I' && out[9] == 'F' && out[10] == 0;
                else if (marker == 0xdb) ok = (out[6] & 0xfc) == 0x0c;
                else if (marker == 0xe1) ok = out[6] == 'K' && out[7] == 'x' && out[8] == 'i' && out[9] == 'f';
                else if (marker == 0xe2) ok = out[6] == 'G' && out[7] == 'C' && out[8] == 'C' && out[9] == '_';
            }
            if (ok) out[6] ^= 0x0e;
        }
        if (out != null && !mimeOf(out).isEmpty()) return out;
        byte[] patched = repairJpegHead(buf);
        if (patched != null && !mimeOf(patched).isEmpty()) return patched;
        return buf;
    }

    private static boolean hasSos(byte[] buf, int from) {
        for (int i = from + 1; i + 1 < buf.length; i++) {
            if ((buf[i] & 0xff) == 0xff && (buf[i + 1] & 0xff) == 0xda) return true;
        }
        return false;
    }

    private static byte[] repairJpegHead(byte[] buf) {
        int limit = Math.min(buf.length - 4, 4096);
        for (int i = 1; i < limit; i++) {
            if ((buf[i] & 0xff) != 0xff || (buf[i + 1] & 0xff) != 0xdb) continue;
            int segLen = ((buf[i + 2] & 0xff) << 8) | (buf[i + 3] & 0xff);
            if (segLen < 60 || segLen > 300) continue;
            if (!hasSos(buf, i)) continue;
            byte[] out = new byte[2 + buf.length - i];
            out[0] = (byte) 0xff; out[1] = (byte) 0xd8;
            System.arraycopy(buf, i, out, 2, buf.length - i);
            return out;
        }
        for (int i = 1; i < limit; i++) {
            if ((buf[i] & 0xff) != 0xff) continue;
            int marker = buf[i + 1] & 0xff;
            if (marker != 0xc0 && marker != 0xc2) continue;
            int segLen = ((buf[i + 2] & 0xff) << 8) | (buf[i + 3] & 0xff);
            if (segLen < 8 || segLen > 300) continue;
            if (!hasSos(buf, i)) continue;
            byte[] dqt = new byte[5 + 64 + 5 + 64];
            int at = 0;
            dqt[at++] = (byte) 0xff; dqt[at++] = (byte) 0xdb; dqt[at++] = 0; dqt[at++] = 0x43; dqt[at++] = 0;
            for (int v : STD_LUMA) dqt[at++] = (byte) v;
            dqt[at++] = (byte) 0xff; dqt[at++] = (byte) 0xdb; dqt[at++] = 0; dqt[at++] = 0x43; dqt[at++] = 1;
            for (int v : STD_CHROMA) dqt[at++] = (byte) v;
            byte[] out = new byte[2 + dqt.length + buf.length - i];
            out[0] = (byte) 0xff; out[1] = (byte) 0xd8;
            System.arraycopy(dqt, 0, out, 2, dqt.length);
            System.arraycopy(buf, i, out, 2 + dqt.length, buf.length - i);
            return out;
        }
        return null;
    }
}
