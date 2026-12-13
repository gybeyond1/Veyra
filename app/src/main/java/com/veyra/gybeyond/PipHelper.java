package com.veyra.gybeyond;

import android.app.Activity;
import android.app.PictureInPictureParams;
import android.os.Build;
import android.util.Rational;

/**
 * 平板画中画（PiP）的 API 26 类型隔离层。
 *
 * PictureInPictureParams、Activity.isInPictureInPictureMode()、
 * Activity.enterPictureInPictureMode() 都是 API 26 才有的。以前它们直接写在
 * PlayerActivity 里，tvlegacy（minSdk 22）在 API 22 机器上加载 PlayerActivity
 * 时，ART 校验可能触碰这些不存在的类型/方法引用，存在 VerifyError /
 * NoSuchMethodError 的残余风险——哪怕运行时分支永远走不到。
 *
 * 现在 PiP 的类型引用全部收进这个类，PlayerActivity 只通过
 * {@code !BuildConfig.TV && PipHelper.…} 调用：tv/tvlegacy 里 BuildConfig.TV
 * 是编译期常量 true，javac 会把调用点整段折掉，电视包的 PlayerActivity
 * 字节码里不再有任何 PiP 类型引用，PipHelper 也不会被加载（R8 还可将其
 * 作为未引用类从电视包里收缩掉）。只有 mobile（minSdk 26）平板路径会真正
 * 加载本类，那时 API 26 类型必然存在。
 *
 * 本类不做任何反射/JNI/清单引用，不需要 proguard keep 规则；也不要给它加
 * @Keep——那会把这个类强行留在电视包里。R8 在 mobile 包里内联本类方法
 * 无妨（mobile 最低 API 26）；电视包没有调用点可内联。
 *
 * 行为与抽离前 PlayerActivity 内的实现逐字一致：比例钳制区间、异常吞掉
 * 退回普通暂停、SDK<26 直接不进 PiP。
 */
final class PipHelper {
    private PipHelper() { }

    static boolean isInPictureInPicture(Activity activity) {
        return Build.VERSION.SDK_INT >= 26 && activity.isInPictureInPictureMode();
    }

    static void enter(Activity activity, int videoWidth, int videoHeight) {
        if (Build.VERSION.SDK_INT < 26) return;
        try {
            activity.enterPictureInPictureMode(new PictureInPictureParams.Builder()
                    .setAspectRatio(aspectRatio(videoWidth, videoHeight))
                    .build());
        } catch (RuntimeException ignored) {
            /* 个别 ROM 禁用 PiP 时 enter 会抛/返回 false：退回普通 onPause 暂停即可 */
        }
    }

    private static Rational aspectRatio(int videoWidth, int videoHeight) {
        if (videoWidth <= 0 || videoHeight <= 0) return new Rational(9, 16);
        float ratio = (float) videoWidth / videoHeight;
        /* 系统允许的比例区间约 [0.418, 2.39]，超界 enterPictureInPictureMode 直接抛异常 */
        if (ratio > 2.38f) return new Rational(238, 100);
        if (ratio < 0.42f) return new Rational(42, 100);
        return new Rational(videoWidth, videoHeight);
    }
}
