package com.veyra.gybeyond;

import android.content.Context;
import android.content.SharedPreferences;

import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.mediacodec.MediaCodecInfo;
import androidx.media3.exoplayer.mediacodec.MediaCodecSelector;
import androidx.media3.exoplayer.mediacodec.MediaCodecUtil;

import java.util.ArrayList;
import java.util.List;

/**
 * 视频解码方式。
 *
 * <p>默认「硬解优先」：电视盒子的硬件解码器又快又省电，绝大多数片源没问题。但有一类片源会
 * 让硬解「初始化成功、画面却是绿的」—— 声明了超出硬解能力的 HEVC Profile/Level（例如
 * Main 6.2）、4:2:2 / 10bit 之类的非主流编码。这种错误不抛异常，Media3 不会自己回退，
 * 表现就是绿屏、花屏，紧接着卡死甚至闪退。
 *
 * <p>所以留一个「兼容（软解）」档：只用系统软件解码器（c2.android.* / OMX.google.*），
 * 画质一样，代价是 CPU。电视端按遥控器「菜单」键即可切换，立刻重建播放器生效，并记住选择。
 *
 * <p>另外无论哪一档都打开了 enableDecoderFallback：硬解初始化失败时自动试下一个，
 * 而不是直接把整集判为播放失败。
 */
final class PlaybackDecoders {

    /** 硬解优先（默认）：和以前行为一致，只多了「初始化失败自动降级」 */
    static final int MODE_AUTO = 0;
    /** 兼容：只用软件解码器 */
    static final int MODE_SOFT = 1;

    private static final String PREFS = "playback";
    private static final String KEY_MODE = "decodeMode";
    private static final String KEY_TV_STANDBY = "tvStandbyPrefetch";

    /** TV 预备播放器（standby 无缝切集）：默认开，首帧守卫兜底；老盒子不出首帧可在 TV 设置关。 */
    static boolean tvStandbyEnabled(Context context) {
        try {
            return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                    .getBoolean(KEY_TV_STANDBY, true);
        } catch (Throwable ignored) { return true; }
    }
    static void setTvStandbyEnabled(Context context, boolean enabled) {
        try {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                    .edit().putBoolean(KEY_TV_STANDBY, enabled).apply();
        } catch (Throwable ignored) { }
    }

    private PlaybackDecoders() { }

    static int mode(Context context) {
        try {
            SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            return prefs.getInt(KEY_MODE, MODE_AUTO) == MODE_SOFT ? MODE_SOFT : MODE_AUTO;
        } catch (Throwable ignored) {
            return MODE_AUTO;
        }
    }

    static void setMode(Context context, int mode) {
        try {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                    .edit().putInt(KEY_MODE, mode == MODE_SOFT ? MODE_SOFT : MODE_AUTO).apply();
        } catch (Throwable ignored) {
            /* 存不下来就只管这一次 */
        }
    }

    static String label(int mode) {
        return mode == MODE_SOFT ? "兼容（软解）" : "硬解优先";
    }

    /** ExoPlayer.Builder 用：解码器选择 + 初始化失败自动降级 */
    static DefaultRenderersFactory factory(Context context) {
        return new DefaultRenderersFactory(context)
                .setEnableDecoderFallback(true)
                .setMediaCodecSelector(selector(mode(context)));
    }

    static MediaCodecSelector selector(final int mode) {
        if (mode != MODE_SOFT) return MediaCodecSelector.DEFAULT;
        return new MediaCodecSelector() {
            @Override
            public List<MediaCodecInfo> getDecoderInfos(
                    String mimeType, boolean requiresSecureDecoder, boolean requiresTunnelingDecoder)
                    throws MediaCodecUtil.DecoderQueryException {
                List<MediaCodecInfo> all =
                        MediaCodecUtil.getDecoderInfos(mimeType, requiresSecureDecoder, requiresTunnelingDecoder);
                List<MediaCodecInfo> software = new ArrayList<>(all.size());
                for (MediaCodecInfo info : all) {
                    if (!info.hardwareAccelerated) software.add(info);
                }
                /* 有的盒子连 c2.android.hevc 都没编进去：这时候退回原列表，宁可花屏也别黑屏 */
                return software.isEmpty() ? all : software;
            }
        };
    }
}
