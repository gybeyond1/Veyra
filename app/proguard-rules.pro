# Veyra release R8 规则。原则：宁可宽覆盖保正确，体积收益主要来自
# 未用代码/资源收缩；真机三 flavor 回归通过后，再逐条收紧第三方库的 keep。
# 官方带 consumer rules 的库（Media3/CameraX/OkHttp/androidx）以其自带规则为准，
# 这里只补本项目特有的反射/桥/JNI 点；没带 consumer rules 的库整包 keep。

# ---- 通用：崩溃日志要能看（crash.log 里是类名+行号） ----
-keepattributes SourceFile,LineNumberTable,Signature,*Annotation*,InnerClasses,EnclosingMethod
-keepnames class com.veyra.gybeyond.**

# ---- WebView 桥：页面按方法名调 AndroidHost.xxx，改名即全线失联 ----
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.veyra.gybeyond.MainActivity$Bridge { *; }

# ---- JNI：libffconcat.so 按 Java_com_veyra_gybeyond_FFmpegConcat_nativeConcat 找符号 ----
-keep class com.veyra.gybeyond.FFmpegConcat { native <methods>; }
-keepclasseswithmembernames class * {
    native <methods>;
}

# ---- EpisodeLoadControl 反射兼容 media3 1.4/1.11 两种 getAllocator 签名 ----
-keep class androidx.media3.common.PlayerId { *; }
-keepclassmembers class androidx.media3.exoplayer.DefaultLoadControl {
    * getAllocator(...);
}
-keepclassmembers class androidx.media3.exoplayer.LoadControl$Parameters {
    public * playerId;
}

# ---- 红果 Kotlin 核心：自研 jar 没有 consumer rules，整包 keep ----
-keep class com.hongguotv.** { *; }
-keepattributes kotlin.Metadata
-dontwarn kotlin.**
-keepnames class kotlin.** { *; }

# ---- SMB/FTP（只进 mobile）：jcifs-ng/commons-net 无 consumer rules，
#      且 jcifs 内部按名字加载协议/配置类，整包 keep ----
-keep class jcifs.** { *; }
-keep class org.apache.commons.net.** { *; }
-dontwarn jcifs.**
# jcifs 传递依赖 slf4j-api，无绑定实现（StaticLoggerBinder 缺失是预期，日志走 NOP）
-dontwarn org.slf4j.**
-keep class org.slf4j.** { *; }
-dontwarn org.apache.commons.net.**

# ---- jsoup：解析器内部有实体表资源与反射式节点处理，整包 keep ----
-keep class org.jsoup.** { *; }
-dontwarn org.jsoup.**

# ---- ZXing：纯 Java 解码、直接调用，保类名即可 ----
-keepnames class com.google.zxing.** { *; }
-dontwarn com.google.zxing.**

# ---- Media3 / CameraX / OkHttp / WebKit / androidx：靠各自 consumer rules，
#      这里只兜底类名（日志与反射兼容）与可选依赖的警告 ----
-keepnames class androidx.media3.** { *; }
-keepnames class androidx.camera.** { *; }
-keepnames class okhttp3.** { *; }
-keepnames class okio.** { *; }
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn androidx.media3.**
-dontwarn androidx.camera.**
-dontwarn androidx.webkit.**

# ---- 枚举/序列化标准兜底（当前代码没用，防以后加了忘了补） ----
-keepclassmembers enum * {
    public static **[] values();
    public static ** valueOf(java.lang.String);
}
-keepclassmembers class * implements java.io.Serializable {
    static final long serialVersionUID;
    private static final java.io.ObjectStreamField[] serialPersistentFields;
    private void writeObject(java.io.ObjectOutputStream);
    private void readObject(java.io.ObjectInputStream);
    java.lang.Object writeReplace();
    java.lang.Object readResolve();
}
