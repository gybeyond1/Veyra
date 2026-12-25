import SwiftUI
import UIKit

// 安卓手机端 Sunny UI 令牌还原（app/src/mobile/assets/sunny-theme.css +
// appearance.js 默认档：浅色 / soft 柔软浮雕 / veyra 金青配色 / 液态玻璃）。
// 数值逐项取自 CSS：soft 浅色 bg≈#edeef0（accent 3% + #eef0f4）、
// surface≈#eef0f2（accent 2% + #eef0f5，非纯白）、text #18212e、muted #6c7a8d、
// accent 金 #d9a441、accent-2 青 #12b8a6、dock 高 68 圆角 24 边距 14/12、
// 顶栏高 58、搜索框高 43 圆角 15、hero 高 250 圆角 15 边距 16、
// 卡片宽 114、标题 12px/700/1.35、选集钮高 38 圆角 9、
// segmented 高 51 圆角 19、toast 圆角 8、联想面板圆角 16。

struct Appearance: Codable, Equatable {
    var dark: Bool = false          // bg light/dark（安卓默认 light）
    var liquidGlass: Bool = true    // btnMat liquid/fuzzy
    var navText: Bool = true        // 底栏文字
    var motion: Bool = true         // 界面动效
    var specular: Double = 138      // 高光 %
    var blur: Double = 2.2          // 玻璃模糊 dp
    var refract: Double = 158       // 折射强度
}

final class AppearanceStore: ObservableObject {
    @Published var value: Appearance {
        didSet {
            // iPad 恒深色：任何路径（重置/旧存档）都不许把 Pad 带回浅色
            if PadLayout.isPad && !value.dark { value.dark = true }
            save()
        }
    }
    init() {
        if let data = UserDefaults.standard.data(forKey: "veyra.appearance.v2"),
           let v = try? JSONDecoder().decode(Appearance.self, from: data) {
            value = v
        } else {
            value = Appearance()
        }
        // iPad 抄安卓 Pad：恒深色桌面色板，设置里无「外观」整段，
        // 不让存下的浅色档把 Pad 界面带成浅色（didSet 恒钉深色）。
        if PadLayout.isPad { value.dark = true }
    }
    private func save() {
        if let data = try? JSONEncoder().encode(value) {
            UserDefaults.standard.set(data, forKey: "veyra.appearance.v2")
        }
    }
    func reset() {
        var v = Appearance()
        if PadLayout.isPad { v.dark = true }
        value = v
    }
    var summary: String {
        "\(value.liquidGlass ? "液态玻璃" : "模糊") · \(value.dark ? "暗色" : "浅色")"
            + " · 高光 \(Int(value.specular))% · 模糊 \(String(format: "%.1f", value.blur))dp"
    }
}

// 外观参数环境通道：LiquidGlassBackground 自行读设置（液态玻璃开关/
// 高光 specular / 模糊 blur / 折射 refract），不再只靠调用方传 liquid
// 一个布尔——旧版 specular/blur/refract 全工程无人消费，设置页拖滑杆
// 底栏/搜索框纹丝不动就是这个根因。RootView 注入当前值；没注入的
// 层级（sheet 等）走默认值，不崩。
struct VeyraAppearanceKey: EnvironmentKey {
    static let defaultValue = Appearance()
}
extension EnvironmentValues {
    var veyraAppearance: Appearance {
        get { self[VeyraAppearanceKey.self] }
        set { self[VeyraAppearanceKey.self] = newValue }
    }
}
extension Appearance {
    // 相对默认档的倍率（默认 specular138 / refract158），夹取防滑杆
    // 极值把高光/描边冲爆
    var specularFactor: Double { min(max(specular / 138, 0), 2.2) }
    var refractFactor: Double { min(max(refract / 158, 0), 2.2) }
}

enum T {
    // 令牌随明暗切换；视图通过 @EnvironmentObject AppearanceStore 读 dark
    // iPad 抄安卓 Pad 恒深色板（pad.css：底 #0e1116、面板
    // #161c25/#1c232e、字 #e9edf3/#b6bfcc、muted #8b95a7、
    // 线 rgba(255,255,255,.08)）；手机形态明暗原值不动。
    static func bg(_ dark: Bool) -> Color {
        PadLayout.isPad ? hex(0x0E1116)
            : dark ? hex(0x24232C) : hex(0xF4EEE7) // 317 向安卓暖粉米靠
    }
    static func surface(_ dark: Bool) -> Color {
        PadLayout.isPad ? hex(0x161C25)
            : dark ? hex(0x302E3A) : hex(0xF7F1EA)
    }
    static func surface2(_ dark: Bool) -> Color {
        PadLayout.isPad ? hex(0x1C232E)
            : dark ? hex(0x202834) : hex(0xE7E9ED)
    }
    static func softBase(_ dark: Bool) -> Color {
        PadLayout.isPad ? hex(0x161C25)
            : dark ? hex(0x2B2936) : hex(0xECEEF1)
    }
    static func text(_ dark: Bool) -> Color {
        PadLayout.isPad ? hex(0xE9EDF3)
            : dark ? hex(0xE9EEF6) : hex(0x18212E)
    }
    static func text2(_ dark: Bool) -> Color {
        PadLayout.isPad ? hex(0xB6BFCC)
            : dark ? hex(0xBCC7D6) : hex(0x465468)
    }
    static func muted(_ dark: Bool) -> Color {
        PadLayout.isPad ? hex(0x8B95A7)
            : dark ? hex(0x93A1B4) : hex(0x6C7A8D)
    }
    static func line(_ dark: Bool) -> Color {
        PadLayout.isPad ? Color.white.opacity(0.08)
            : dark ? hex(0x2B3542) : hex(0xD8DCE2)
    }
    static let accent = hex(0xD9A441)      // 金
    static let accent2 = hex(0x12B8A6)     // 青
    static let accent3 = hex(0xB98A32)
    static let accentInk = hex(0x1A1E26)
    static let danger = hex(0xBF4A56)
    static func hex(_ v: UInt32) -> Color {
        Color(red: Double((v >> 16) & 0xFF) / 255,
              green: Double((v >> 8) & 0xFF) / 255,
              blue: Double(v & 0xFF) / 255)
    }
}

// MARK: iPad（安卓 Pad）布局判定
// 形态判定只看 idiom：iPad 横屏全屏是 Pad 形态（Info.plist 已把
// iPad 方向收成双横屏 + UIRequiresFullScreen，分屏/台前调度不会
// 把窗口压成手机宽）。列数/边距再按实际宽度算，11 吋与 13 吋
// 横屏自动多一列，数值对齐 pad.css：边距 24、海报墙
// auto-fill minmax(170px,1fr) 列距 16 行距 22、顶栏高 66。
enum PadLayout {
    static var isPad: Bool {
        UIDevice.current.userInterfaceIdiom == .pad
    }
    /// 海报墙列数（pad.css .wall）：170 最小卡宽 + 16 列距，
    /// 两侧边距 24；手机恒 3 列（安卓 .search-grid）。
    static func wallColumns(width: CGFloat) -> Int {
        guard isPad, width > 0 else { return 3 }
        let inner = width - 48
        return max(3, min(8, Int((inner + 16) / 186)))
    }
    static var margin: CGFloat { isPad ? 24 : 18 }
    /// pad.css --masthead-h 66（胶囊 48 + 上下 9）；源/分类
    /// 下拉 top = masthead + 6、左缘对齐按钮左缘
    /// （pad-main anchorPopLeft），宽 source-pop
    /// min(400px,92vw) / cat-menu min(360px,92vw)。
    static let mastheadHeight: CGFloat = 66
    static let popTopGap: CGFloat = 6
    static let sourcePopWidth: CGFloat = 400
    static let categoryPopWidth: CGFloat = 360
    /// 选集格列数（pad.css .episode-grid minmax(64px,1fr) 间距 10）；
    /// 手机恒 8 列。详情内容宽已扣边距时直接传内容宽。
    static func episodeColumns(contentWidth: CGFloat) -> Int {
        guard isPad, contentWidth > 0 else { return 8 }
        return max(8, min(20, Int((contentWidth + 10) / 74)))
    }
}

// 旧 Theme 名保留兼容（播放器等深色场景仍用）
enum Theme {
    static let bg = Color(red: 0.055, green: 0.067, blue: 0.086)
    static let card = Color(red: 0.09, green: 0.11, blue: 0.14)
    static let teal = T.accent2
    static let gold = T.accent
}

// 液态玻璃底（安卓 #dock / #dock-blob b / .seg-blob b 同一配方）：
// surface 4%（透镜 6%/气泡 11%）+ backdrop blur(2.2px) saturate(.85) +
// border text 9% + inset 0 1px 0 白 .28（透镜 .62/气泡 .72）+ 四边 1.5px
// 渐变高光描边（左上最亮）+ 0 10px 26px 投影，折射只发生在距边 18px 内。
// iOS 26 用系统原生玻璃 UIGlassEffect（与 SwiftUI glassEffect 同一
// 材质，反射桥见 NativeGlassBackground）；低版本用满不透明度材质
// 打底——旧版 .opacity(0.32~0.45) 把材质本身冲没了，
// 只剩一层灰雾，这正是真机「没有液态玻璃效果」的根因之一。材质之上叠
// 近透明 tint + 顶部镜面 sheen + 内描边高光/底部内阴影模拟透镜厚度。
// 前提：玻璃下方必须有真实内容可透（壳层页面已延伸到 dock/顶栏之下）。
struct LiquidGlassBackground: View {
    var dark: Bool
    var radius: CGFloat = 22
    var tintOpacity: Double = 0.04   // 安卓 dock 4% / 透镜 6% / 气泡 11%
    var highlight: Double = 0.28     // 安卓 inset 高光 dock .28/透镜 .62/气泡 .72
    var interactive: Bool = false
    var liquid: Bool = true          // 调用方开关；与外观设置取与（见下）
    var shadow: Bool = true          // GlassPanel 裁圆角后另加影，避免影被 clip 掉
    @Environment(\.veyraAppearance) private var appearance

    // 外观设置真正作用到底栏/搜索框：液态玻璃关=实底（任一关即关，
    // 调用方漏传 liquid 的搜索联想面板也受设置管）；高光/折射缩放
    // sheen 与边缘描边；模糊选材质档（原生玻璃 regular/clear、
    // 旧系统 ultraThin/thin/regular）。
    private var effectiveLiquid: Bool { liquid && appearance.liquidGlass }
    private var effHighlight: Double {
        min(highlight * appearance.specularFactor, 0.95)
    }
    private var effTint: Double {
        // 286 诊断后修正：285 默认 tint dock=0.18/透镜=0.26/气泡=0.35，
        // 奶油色 tint 把原生玻璃的透明与折射全盖住，effect 装上也像
        // 实底（Gy 真机「没生效」）。原生玻璃 tint 只做轻微染色：
        // 以调用方 tintOpacity 为基数随折射滑杆缩放，封顶 0.12。
        min(tintOpacity * (0.5 + appearance.refractFactor), 0.12)
    }

    var body: some View {
        Group {
            if !effectiveLiquid {
                RoundedRectangle(cornerRadius: radius)
                    .fill(T.surface(dark))
                    .overlay(RoundedRectangle(cornerRadius: radius)
                        .stroke(T.line(dark), lineWidth: 1))
                    .shadow(color: Color(red: 8 / 255, green: 14 / 255,
                                          blue: 24 / 255).opacity(shadow ? 0.12 : 0),
                            radius: 13, x: 0, y: 10)
            } else if NativeGlassBackground.isAvailable {
                // iOS 26 原生液态玻璃：SwiftUI glassEffect/Glass 类型
                // 只存在于 iOS 26 SDK，CI 旧 SDK 写 #available 也编译
                // 不过（符号不存在）。改走 UIKit UIGlassEffect——与
                // glassEffect 同一系统材质——用 NSClassFromString +
                // ObjC 运行时反射创建，旧 SDK 可编译、iOS 26 真机
                // 运行时拿到真玻璃，低版本自动落 fallback。
                // 286：原生分支裸玻璃。285 诊断 effect=true 却看不见：
                // 近白 tint 0.18~0.35 + 白 sheen + 黑描边把系统玻璃
                // 洗成实底。tint 封顶 0.05 只轻染，不叠自绘 sheen，
                // 边缘高光/折射交给系统材质本身。
                NativeGlassBackground(
                    radius: radius, dark: dark,
                    interactive: interactive,
                    clearStyle: appearance.blur < 1.0,
                    tintAlpha: min(effTint, 0.05))
                .shadow(color: Color.black.opacity(shadow ? 0.18 : 0),
                        radius: 13, x: 0, y: 10)
            } else {
                fallback
            }
        }
    }

    private func sheenAndEdge(native: Bool) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius)
        let spec = appearance.specularFactor
        let refr = appearance.refractFactor
        return ZStack {
            shape.fill(LinearGradient(
                stops: [
                    .init(color: Color.white.opacity(
                        effHighlight * (native ? 0.32 : 0.55)), location: 0),
                    .init(color: Color.white.opacity(0.04 * spec),
                          location: 0.42),
                    .init(color: Color.clear, location: 0.62),
                    .init(color: Color.black.opacity(
                        (dark ? 0.10 : 0.045) * refr), location: 1),
                ], startPoint: .top, endPoint: .bottom))
            shape.stroke(LinearGradient(
                colors: [Color.white.opacity(
                            min((dark ? 0.34 : 0.54) * spec, 0.9)),
                         Color.white.opacity(
                            min((dark ? 0.18 : 0.30) * spec, 0.7)),
                         Color.white.opacity(
                            min((dark ? 0.08 : 0.16) * refr, 0.5))],
                startPoint: .topLeading, endPoint: .bottomTrailing),
                lineWidth: CGFloat(0.6 + 0.4 * refr))
            shape.stroke(Color.white.opacity(effHighlight), lineWidth: 1)
                .padding(0.5)
                .mask(LinearGradient(colors: [.white, .clear],
                                     startPoint: .top, endPoint: .center))
        }
        .allowsHitTesting(false)
    }

    private var fallback: some View {
        let shape = RoundedRectangle(cornerRadius: radius)
        // 模糊滑杆选材质档：blur<1 ultraThin / <4 thin / 其余 regular，
        // 默认 2.2 落 thin——比旧版恒 ultraThin 更有玻璃存在感，
        // 拖滑杆跨档肉眼可见。
        let material: Material = appearance.blur < 1.0 ? .ultraThinMaterial
            : appearance.blur < 4.0 ? .thinMaterial : .regularMaterial
        return ZStack {
            shape.fill(material)
            shape.fill((dark ? T.hex(0x22282B) : T.hex(0xFFFCF4))
                .opacity(effTint))
            sheenAndEdge(native: false)
            // 底部内阴影（透镜下缘厚度）：描边内缩 + 模糊，只露下半
            shape.stroke(Color.black.opacity(
                (dark ? 0.22 : 0.10) * appearance.refractFactor),
                         lineWidth: 2)
                .blur(radius: 2)
                .clipShape(shape)
                .offset(y: 1.5)
            // border: text 9%
            shape.stroke(T.text(dark).opacity(0.09), lineWidth: 1)
        }
        .shadow(color: Color(red: 8 / 255, green: 14 / 255, blue: 24 / 255)
                    .opacity(shadow ? (dark ? 0.28 : 0.12) : 0),
                radius: 13, x: 0, y: 10)
    }
}

// iOS 26 原生玻璃（UIKit UIGlassEffect）的反射桥：不引用任何 iOS 26
// 符号，旧 SDK 编译、旧系统运行时 isAvailable=false 走材质兜底。
// effectWithStyle:（regular=0/clear=1）+ interactive/tintColor 属性 +
// UIView.cornerConfiguration（capsuleConfigurationWithMaximumRadius:
// 封顶半径=指定圆角；layer.cornerRadius 在 iOS 26 不再塑造玻璃形状）。
// 全部 respondsToSelector 守卫，任一步失败降级 layer 圆角，绝不崩。
// 工厂方法（effectWithStyle:/capsuleConfiguration…）返回 +0
// autoreleased，必须 takeUnretainedValue——283 用 takeRetainedValue
// 过度释放，view.effect 指向已释放对象，iOS 26 启动即闪退。
// isUserInteractionEnabled=false：玻璃只是背景，绝不能挡底栏/搜索框
// 的点按（interactive 只写进 effect，背景层不接触摸，形变由 dock
// 自有拖动透镜承担）。
struct NativeGlassBackground: UIViewRepresentable {
    var radius: CGFloat
    var dark: Bool
    var interactive: Bool
    var clearStyle: Bool
    var tintAlpha: Double

    static var isAvailable: Bool {
        // 旧 SDK 链接的 app 在 iOS 26 跑兼容设计模式：反射拿得到
        // UIGlassEffect 类但系统不给真玻璃材质，且误判 true 会顶掉
        // 材质 fallback（284 真机无玻璃根因之一）。只有 Xcode 26
        // (Swift 6.2) 链接才走原生分支，旧构建走可见的材质兜底。
        #if compiler(>=6.2)
        return NSClassFromString("UIGlassEffect") != nil
        #else
        return false
        #endif
    }
    final class Coordinator {
        var signature: String = ""
    }
    func makeCoordinator() -> Coordinator { Coordinator() }

    final class GlassView: UIVisualEffectView {
        var pending: (() -> Void)?
        override func didMoveToWindow() {
            super.didMoveToWindow(); pending?()
        }
        override func layoutSubviews() {
            super.layoutSubviews(); pending?()
        }
    }
    func makeUIView(context: Context) -> UIVisualEffectView {
        let view = GlassView(effect: nil)
        view.isUserInteractionEnabled = false
        view.backgroundColor = .clear
        return view
    }

    func updateUIView(_ view: UIVisualEffectView, context: Context) {
        view.overrideUserInterfaceStyle = dark ? .dark : .light
        // 参数没变不重建 effect：重建会触发玻璃 materialize 动画闪烁
        let sig = "\(radius)|\(dark)|\(interactive)|\(clearStyle)|"
            + "\(Int(tintAlpha * 200))"
        guard sig != context.coordinator.signature else { return }
        // 未上窗/未布局时装 UIGlassEffect 会被 UIKit 静默跳过且
        // 永不补装（284 无玻璃根因之二）：等 window+bounds 就绪
        // 才装、装成功才记 signature。
        let install = {
            guard view.window != nil, !view.bounds.isEmpty,
                  context.coordinator.signature != sig else { return }
            view.effect = Self.makeGlassEffect(clear: clearStyle,
                                               interactive: interactive,
                                               dark: dark,
                                               tintAlpha: tintAlpha)
            Self.applyCorner(radius: radius, to: view)
            context.coordinator.signature = sig
            // 装成功清 pending：旧版每次 layout 都重装新 effect，
            // 玻璃长期重走 materialize 显得更雾（诊断多条已装）。
            if let gv = view as? GlassView { gv.pending = nil }
        }
        if let gv = view as? GlassView { gv.pending = install }
        install()
    }

    private static func makeGlassEffect(clear: Bool, interactive: Bool,
                                        dark: Bool,
                                        tintAlpha: Double) -> UIVisualEffect? {
        guard let cls = NSClassFromString("UIGlassEffect") else { return nil }
        var effect: NSObject? = nil
        let sel = NSSelectorFromString("effectWithStyle:")
        if cls.responds(to: sel),
           let method = class_getClassMethod(cls, sel) {
            typealias IMP = @convention(c) (AnyClass, Selector, Int)
                -> Unmanaged<AnyObject>?
            let fn = unsafeBitCast(method_getImplementation(method),
                                   to: IMP.self)
            effect = fn(cls, sel, clear ? 1 : 0)?.takeUnretainedValue()
                as? NSObject
        }
        if effect == nil, let type = cls as? NSObject.Type {
            effect = type.init()   // 兜底：无 style 的 init 只是普通模糊
        }
        guard let effect else { return nil }
        if effect.responds(to: NSSelectorFromString("setInteractive:")) {
            effect.setValue(interactive, forKey: "interactive")
        }
        if effect.responds(to: NSSelectorFromString("setTintColor:")) {
            let tint = dark
                ? UIColor(red: 34 / 255, green: 40 / 255, blue: 43 / 255,
                          alpha: CGFloat(min(tintAlpha, 0.4)))
                : UIColor(red: 1, green: 252 / 255, blue: 244 / 255,
                          alpha: CGFloat(min(tintAlpha, 0.4)))
            effect.setValue(tint, forKey: "tintColor")
        }
        return effect as? UIVisualEffect
    }

    private static func applyCorner(radius: CGFloat, to view: UIView) {
        let setSel = NSSelectorFromString("setCornerConfiguration:")
        if view.responds(to: setSel),
           let configCls = NSClassFromString("UICornerConfiguration") {
            // capsule 封顶半径：高度一半与 radius 取小，正是指定圆角
            let capSel = NSSelectorFromString(
                "capsuleConfigurationWithMaximumRadius:")
            if configCls.responds(to: capSel),
               let method = class_getClassMethod(configCls, capSel) {
                typealias IMP = @convention(c) (AnyClass, Selector, CGFloat)
                    -> Unmanaged<AnyObject>?
                let fn = unsafeBitCast(method_getImplementation(method),
                                       to: IMP.self)
                if let config = fn(configCls, capSel, radius)?
                    .takeUnretainedValue() {
                    view.setValue(config, forKey: "cornerConfiguration")
                    view.clipsToBounds = false
                    view.layer.cornerRadius = 0
                    return
                }
            }
            let capsuleSel = NSSelectorFromString("capsuleConfiguration")
            if configCls.responds(to: capsuleSel),
               let method = class_getClassMethod(configCls, capsuleSel) {
                typealias IMP = @convention(c) (AnyClass, Selector)
                    -> Unmanaged<AnyObject>?
                let fn = unsafeBitCast(method_getImplementation(method),
                                       to: IMP.self)
                if let config = fn(configCls, capsuleSel)?
                    .takeUnretainedValue() {
                    view.setValue(config, forKey: "cornerConfiguration")
                    view.clipsToBounds = false
                    view.layer.cornerRadius = 0
                    return
                }
            }
        }
        view.layer.cornerRadius = radius
        view.layer.cornerCurve = .continuous
        view.clipsToBounds = true
    }
}

// 玻璃面板：内容裁圆角 + LiquidGlassBackground 打底，投影在 clip 之后加
// （旧版 clipShape 在 shadow 之前，影子被裁没）。
struct GlassPanel: ViewModifier {
    var dark: Bool
    var radius: CGFloat = 24
    var liquid: Bool = true
    func body(content: Content) -> some View {
        content
            .background(LiquidGlassBackground(dark: dark, radius: radius,
                                              liquid: liquid, shadow: false))
            .clipShape(RoundedRectangle(cornerRadius: radius))
            .shadow(color: Color(red: 8 / 255, green: 14 / 255,
                                  blue: 24 / 255)
                        .opacity(dark ? 0.28 : 0.12),
                    radius: 13, x: 0, y: 10)
    }
}

// 顶部滚动渐隐（315，316 收窄）：首页/详情上滑时内容到状态栏
// 下沿就消失、不钻进状态栏；不硬切——只在状态栏下沿往下
// fadeHeight（20pt，跟安卓演员行渐隐同量级）内 alpha 渐隐，
// 越往上越淡。315 的 58pt + material 模糊层范围太大太丑，
// Gy 真机否掉：只要状态栏下面一点点有过渡、不挡状态栏即可。
// 背景层在滚动层之下不动、保持沉浸（照常铺到状态栏下）。
struct TopScrollFade: ViewModifier {
    // 326 Gy 看概念图定版：消失线从状态栏下沿再往上抬，
    // 抬到下沿与状态栏时间底部距离的 3/4 处（概念图
    // ios-disappear-line-concept.png：截图当前线 y112、
    // 时间底部 y77、新线 y86，即下沿往上约 23% 安全区
    // 高度）。仍硬裁剪、无渐变，首页与详情同一位置。
    // 坐标换算照 322 修法不重复计入安全区。
    // 328 根因：326 线已算到安全区上方，但调用方 ScrollView
    // frame 还在安全区内，rel 被 max(…,0) 钳成 0，线实际停在
    // 状态栏下沿、内容露不到线以上（Gy 真机截图实证）。
    // 调用方必须让滚动区 ignoresSafeArea(.top) 扩到屏顶，
    // 并把初始 padding 补回安全区高：硬切线真上抬、初始
    // 版式（banner 在搜索框下方）原位不动，两件事分开。
    func body(content: Content) -> some View {
        content
            .mask(GeometryReader { geo in
                let winTop = UIApplication.shared.connectedScenes
                    .compactMap { $0 as? UIWindowScene }
                    .flatMap { $0.windows }
                    .first { $0.isKeyWindow }?
                    .safeAreaInsets.top ?? geo.safeAreaInsets.top
                let lineY = winTop * (86.0 / 112.0)
                let rel = max(lineY - geo.frame(in: .global).minY, 0)
                Rectangle()
                    .padding(.top, rel)
            })
    }
}

extension View {
    func topScrollFade() -> some View { modifier(TopScrollFade()) }
    func glassPanel(dark: Bool, radius: CGFloat = 24,
                    liquid: Bool = true) -> some View {
        modifier(GlassPanel(dark: dark, radius: radius, liquid: liquid))
    }
    // 横滑中锁纵滚（部署目标 iOS15，scrollDisabled 需 iOS16 守卫）
    @ViewBuilder func scrollLock(_ locked: Bool) -> some View {
        if #available(iOS 16.0, *) {
            self.scrollDisabled(locked)
        } else {
            self
        }
    }
    // 滚动收键盘（部署目标 iOS15，scrollDismissesKeyboard 需
    // iOS16 守卫）：拖动列表跟手收键盘，iOS15 靠点框外恒收兜底。
    @ViewBuilder func keyboardDismissOnScroll() -> some View {
        if #available(iOS 16.0, *) {
            self.scrollDismissesKeyboard(.interactively)
        } else {
            self
        }
    }
    // 安卓 sheet 形态：底部抽屉大圆角 + 抓手
    func androidSheet(dark: Bool) -> some View {
        self.background(T.bg(dark).ignoresSafeArea())
    }
}

// MARK: 扁平叶子分页引擎（294 重写，删旧四驱动）
// 旧病灶（逐帧结论）：壳层/剧场/漫剧/我的各挂一个 window pan
// 驱动抢同一触摸、四套 pos 各算各的、子项首格吞回滑（热播右拖
// 回不了首页橡皮筋）、AI榜左滑跨我的被子项轨道吞、跨底栏落
// 记忆子项（libraryEntryTab 从未写入）、气泡与页面两套动画抢跑/
// 滞后、落点残余偏移二次跳、瞬切无动画。
// 新口径：全部页面摊成一条扁平叶子序列（公开 首页/热播/真人/
// 漫剧榜/AI榜/历史/收藏/预约/下载；私密 首页/历史/收藏/下载），
// 单一 PagerEngine 状态机 + 单一 pos：页面 offset、底栏透镜、
// 子项气泡全由 pos 派生（拖气泡时气泡 override 跟手指、页面
// 不动，松手吸附后页面滑过去、气泡停在目标格，滑完 override
// 清除与派生值重合，物理上无残余偏移）。单一 window pan 仲裁：
// 深页双侧边缘返回（EdgePopHandler，本引擎在深页/presented 时
// 根本不收触摸）> 拖气泡（起手在 dock/分段栏 frame 内）>
// 内横滚（hero 整块内滚、顶栏/刷剧钮起手不切页）> 内容横滑；
// 纵滚由轴锁定判负放行。内容跟手，松手过屏宽 22% 或快速甩动
// 提交相邻叶子否则回弹；点击与拖放同源走同一 animate；首尾
// 0.3 阻尼；动画由引擎 displayLink 逐帧驱动 pos，可被新手势
// 当场接管（冻结当前 pos 继续拖，不跳变）。点底栏/拖底栏气泡
// 落该组上次子项，内容跨界落相邻子项（叶子相邻即是）。

enum PagerBar: Equatable {
    case dock
    case sub(Int)   // 子项组所在的底栏下标
}

struct PagerLeaf: Equatable {
    var dock: Int
    var sub: Int?   // 组内子项下标；首页为 nil
}

enum PagerState: Equatable {
    case idle, contentDragging, bubbleDragging, snappingBubble, settling
}

enum PagerRoute {
    case content
    case bubble(PagerBar)
}

final class PagerEngine: NSObject, ObservableObject {
    @Published private(set) var pos: Double = 0
    @Published private(set) var index: Int = 0   // 已落定叶子
    @Published private(set) var state: PagerState = .idle
    @Published private(set) var bubbleOverride:
        (bar: PagerBar, value: Double)? = nil

    private(set) var leaves: [PagerLeaf] =
        [PagerLeaf(dock: 0, sub: nil)]
    var enabled = true    // 搜索层打开时壳层关（深页另有栈门控）
    var motion = true
    // 各组上次落定的叶子（点底栏/拖底栏气泡落点）
    private var remembered: [Int: Int] = [:]
    // 仲裁区域 frame（window 坐标）：dock/seg-<dock>/hero/topbar/fab
    var regions: [String: CGRect] = [:]
    weak var hostView: UIView?

    private var dragBase = 0
    private var dragStartPos: Double = 0

    private struct Anim {
        var from: Double
        var to: Double
        var start: CFTimeInterval
        var duration: Double
        var curve: (Double, Double, Double, Double)
        var kind: Kind
        enum Kind {
            case settle(leaf: Int)
            case snapBubble(bar: PagerBar, leaf: Int)
        }
    }
    private var anim: Anim? = nil
    private var displayLink: CADisplayLink? = nil

    // MARK: 叶子序列与派生量
    var dockCount: Int { (leaves.map { $0.dock }.max() ?? 0) + 1 }
    func groupRange(dock: Int) -> ClosedRange<Int>? {
        let idx = leaves.indices.filter { leaves[$0].dock == dock }
        guard let lo = idx.min(), let hi = idx.max() else { return nil }
        return lo...hi
    }
    /// 底栏透镜位置：pos 在相邻叶子间线性插值两叶子的 dock 下标
    /// （组内滑动透镜不动、跨组滑动透镜同进度移动一格）。
    var dockBubble: Double {
        if let o = bubbleOverride, o.bar == .dock { return o.value }
        let p = min(max(pos, 0), Double(leaves.count - 1))
        let i = Int(p.rounded(.down))
        guard i < leaves.count - 1 else {
            return Double(leaves[leaves.count - 1].dock)
        }
        let f = p - Double(i)
        return Double(leaves[i].dock)
            + (Double(leaves[i + 1].dock) - Double(leaves[i].dock)) * f
    }
    /// 子项气泡位置：pos 相对组首叶子的偏移钳在组内——从左侧
    /// 进入落第一格、从右侧进入落最后一格，滑入途中气泡已在
    /// 落点格；离开组时停在末格随 chrome 滑出。
    func subBubble(dock: Int) -> Double {
        if let o = bubbleOverride, o.bar == .sub(dock) { return o.value }
        guard let range = groupRange(dock: dock) else { return 0 }
        return min(max(pos - Double(range.lowerBound), 0),
                   Double(range.count - 1))
    }
    var activeDock: Int {
        min(max(Int(dockBubble.rounded()), 0), dockCount - 1)
    }
    var isBubbleDragging: Bool { state == .bubbleDragging }

    /// 切源重建叶子序列并回首页；同序列重复调用不重置位置。
    func configure(leaves newLeaves: [PagerLeaf]) {
        guard newLeaves != leaves else { return }
        cancelAnim()
        leaves = newLeaves
        for dock in 0..<dockCount {
            if let range = groupRange(dock: dock),
               !(remembered[dock].map { range.contains($0) } ?? false) {
                remembered[dock] = range.lowerBound
            }
        }
        pos = 0; index = 0; state = .idle; bubbleOverride = nil
    }

    // MARK: 点击导航（与拖放同源动画）
    func selectDock(_ dock: Int) {
        guard let range = groupRange(dock: dock) else { return }
        go(to: remembered[dock] ?? range.lowerBound)
    }
    func selectSub(dock: Int, sub: Int) {
        guard let range = groupRange(dock: dock) else { return }
        go(to: range.lowerBound + min(max(sub, 0), range.count - 1))
    }
    private func go(to leaf: Int) {
        guard state != .bubbleDragging, state != .contentDragging
        else { return }
        let target = min(max(leaf, 0), leaves.count - 1)
        cancelAnim()
        bubbleOverride = nil
        if target == index && pos == Double(target) {
            state = .idle; return
        }
        let dist = abs(Double(target) - pos)
        // 点击 320ms 起、跨叶每叶 +80ms 封顶 620ms（安卓 VT 口径
        // 推广到扁平序列：中间叶子连续滑过，气泡同进度）
        let duration = dist >= 1
            ? min(0.62, 0.32 + 0.08 * (dist - 1))
            : max(0.1, 0.32 * dist)
        startSettle(to: target, curve: (0.32, 0.72, 0, 1),
                    duration: duration)
    }

    // MARK: 动画（displayLink 逐帧写 pos/override，可打断接管）
    private func startSettle(to leaf: Int,
                             curve: (Double, Double, Double, Double),
                             duration: Double) {
        state = .settling
        startAnim(from: pos, to: Double(leaf), duration: duration,
                  curve: curve, kind: .settle(leaf: leaf))
    }
    private func startAnim(from: Double, to: Double, duration: Double,
                           curve: (Double, Double, Double, Double),
                           kind: Anim.Kind) {
        cancelAnim()
        guard motion, duration > 0.01, from != to else {
            finish(kind: kind, final: to)
            return
        }
        anim = Anim(from: from, to: to,
                    start: CACurrentMediaTime(),
                    duration: duration, curve: curve, kind: kind)
        let link = CADisplayLink(target: self,
                                 selector: #selector(tick))
        link.add(to: .main, forMode: .common)
        displayLink = link
    }
    private func cancelAnim() {
        displayLink?.invalidate()
        displayLink = nil
        anim = nil
    }
    @objc private func tick() {
        guard let a = anim else { cancelAnim(); return }
        let t = (CACurrentMediaTime() - a.start) / a.duration
        if t >= 1 {
            cancelAnim()
            finish(kind: a.kind, final: a.to)
            return
        }
        let value = a.from + (a.to - a.from) * Self.ease(a.curve, t)
        switch a.kind {
        case .settle:
            pos = value
        case .snapBubble(let bar, _):
            bubbleOverride = (bar, value)
        }
    }
    private func finish(kind: Anim.Kind, final: Double) {
        switch kind {
        case .settle(let leaf):
            // 落点精确赋值：pos 与叶子下标严格重合，无残余偏移
            pos = Double(leaf)
            index = leaf
            remembered[leaves[leaf].dock] = leaf
            bubbleOverride = nil
            state = .idle
        case .snapBubble(let bar, let leaf):
            bubbleOverride = (bar, final)
            if leaf == index && pos == Double(leaf) {
                bubbleOverride = nil
                state = .idle
            } else {
                // 气泡已吸附、停在目标格，页面再滑过去
                let dist = abs(Double(leaf) - pos)
                startSettle(to: leaf, curve: (0.32, 0.72, 0, 1),
                            duration: dist >= 1
                                ? min(0.62, 0.32 + 0.08 * (dist - 1))
                                : max(0.1, 0.32 * dist))
            }
        }
    }
    /// cubic-bezier 缓动求值（牛顿迭代解 x(t)=progress）
    private static func ease(_ c: (Double, Double, Double, Double),
                             _ x: Double) -> Double {
        func bx(_ t: Double) -> Double {
            let u = 1 - t
            return 3 * u * u * t * c.0 + 3 * u * t * t * c.2 + t * t * t
        }
        func by(_ t: Double) -> Double {
            let u = 1 - t
            return 3 * u * u * t * c.1 + 3 * u * t * t * c.3 + t * t * t
        }
        func dbx(_ t: Double) -> Double {
            let u = 1 - t
            return 3 * u * u * c.0 + 6 * u * t * (c.2 - c.0)
                + 3 * t * t * (1 - c.2)
        }
        var t = x
        for _ in 0..<6 {
            let err = bx(t) - x
            if abs(err) < 0.0005 { break }
            let d = dbx(t)
            if abs(d) < 0.0005 { break }
            t -= err / d
            t = min(max(t, 0), 1)
        }
        return by(t)
    }

    // MARK: 分页路由判定（仲裁器统一分发）
    /// 宿主是否在导航栈顶且无 presented（深页/sheet/cover 时
    /// 引擎不收触摸，双侧边缘返回与深页自身手势全权处理）。
    private func hostIsRoot() -> Bool {
        guard let host = hostView, host.window != nil else {
            return false
        }
        var responder: UIResponder? = host
        while let r = responder {
            if let vc = r as? UIViewController {
                if vc.presentedViewController != nil { return false }
                if let nav = vc.navigationController,
                   nav.topViewController !== vc { return false }
                return true
            }
            responder = r.next
        }
        return false
    }
    /// 仲裁器在触摸落下时问一次：本触摸归分页吗、归哪条路。
    /// 判定即锁定，整段触摸不中途翻转（单一手势状态机）。
    func decideRoute(at point: CGPoint,
                     touchView: UIView?) -> PagerRoute? {
        guard enabled, hostIsRoot() else { return nil }
        var v = touchView
        while let cur = v {
            if cur is UITextField || cur is UITextView { return nil }
            v = cur.superview
        }
        // 拖气泡优先：起手在 dock / 可见分段栏 frame 内
        if let f = regions["dock"], f.contains(point) {
            return .bubble(.dock)
        }
        for dock in 0..<dockCount {
            if let range = groupRange(dock: dock), range.count > 1,
               let f = regions["seg-\(dock)"], f.contains(point) {
                return .bubble(.sub(dock))
            }
        }
        // 内横滚/按钮区：hero 整块内滚，顶栏与刷剧钮起手不切页
        // （刷剧钮只在首页出现，离开首页后其旧 frame 不再挡路）
        for id in ["hero", "topbar"] {
            if let f = regions[id], f.contains(point) { return nil }
        }
        if pos < 0.5, let f = regions["fab"], f.contains(point) {
            return nil
        }
        return .content
    }

    /// 仲裁器分发的唯一入口：began 进拖动态，ended/cancelled/
    /// failed 必有出口（提交/回弹/吸附），不留悬空状态。
    func handlePan(_ g: UIPanGestureRecognizer, route: PagerRoute) {
        guard let view = g.view,
              let pan = g as? AxisLockPanRecognizer else { return }
        let width = max(1, view.bounds.width)
        switch g.state {
        case .began:
            switch route {
            case .content: beginContentDrag()
            case .bubble(let bar): beginBubbleDrag(bar)
            }
            applyDrag(route: route, pan: pan, width: width)
        case .changed:
            applyDrag(route: route, pan: pan, width: width)
        case .ended:
            endDrag(route: route, pan: pan, width: width,
                    cancelled: false)
        case .cancelled, .failed:
            if state == .contentDragging || state == .bubbleDragging {
                endDrag(route: route, pan: pan, width: width,
                        cancelled: true)
            }
        default:
            break
        }
    }
    private func applyDrag(route: PagerRoute, pan: AxisLockPanRecognizer,
                           width: CGFloat) {
        switch route {
        case .content:
            guard state == .contentDragging else { return }
            var raw = dragStartPos - Double(pan.delta.x / width)
            // 一次只拖相邻一叶：越过相邻格的部分 0.3 阻尼
            let lo = Double(dragBase - 1), hi = Double(dragBase + 1)
            if raw < lo { raw = lo + (raw - lo) * 0.3 }
            if raw > hi { raw = hi + (raw - hi) * 0.3 }
            // 首尾阻尼
            let last = Double(leaves.count - 1)
            if raw < 0 { raw *= 0.3 }
            if raw > last { raw = last + (raw - last) * 0.3 }
            pos = raw
        case .bubble(let bar):
            guard state == .bubbleDragging else { return }
            let x = pan.startPoint.x + pan.delta.x
            bubbleOverride = (bar, barValue(bar, atX: x))
        }
    }
    private func endDrag(route: PagerRoute, pan: AxisLockPanRecognizer,
                         width: CGFloat, cancelled: Bool) {
        switch route {
        case .content:
            guard state == .contentDragging else { return }
            var target = dragBase
            if !cancelled {
                let dx = pan.delta.x
                let vx = pan.trackedVelocity.x
                // 过屏宽 22% 或快速甩动（>450pt/s 且 >=40pt）提交
                // 相邻叶子，否则回弹到出发叶子
                if dx <= -width * 0.22 || (vx < -450 && dx <= -40) {
                    target = dragBase + 1
                } else if dx >= width * 0.22 || (vx > 450 && dx >= 40) {
                    target = dragBase - 1
                }
            }
            target = min(max(target, 0), leaves.count - 1)
            let remaining = abs(Double(target) - pos)
            startSettle(to: target, curve: (0.22, 0.61, 0.36, 1),
                        duration: max(0.09, 0.22 * remaining))
        case .bubble(let bar):
            guard state == .bubbleDragging else { return }
            endBubbleDrag(bar, cancelled: cancelled)
        }
    }

    // MARK: 内容拖动（可接管在飞动画：冻结当前 pos 继续拖）
    private func beginContentDrag() {
        cancelAnim()
        bubbleOverride = nil
        state = .contentDragging
        dragBase = min(max(Int(pos.rounded()), 0), leaves.count - 1)
        dragStartPos = pos
    }

    // MARK: 气泡拖动（页面不动，松手吸附后滑页）
    private func derivedBarValue(_ bar: PagerBar) -> Double {
        // 不读 override 的派生值（接管滑页中途气泡起跟点）
        switch bar {
        case .dock:
            let p = min(max(pos, 0), Double(leaves.count - 1))
            let i = Int(p.rounded(.down))
            guard i < leaves.count - 1 else {
                return Double(leaves[leaves.count - 1].dock)
            }
            let f = p - Double(i)
            return Double(leaves[i].dock)
                + (Double(leaves[i + 1].dock)
                   - Double(leaves[i].dock)) * f
        case .sub(let dock):
            guard let range = groupRange(dock: dock) else { return 0 }
            return min(max(pos - Double(range.lowerBound), 0),
                       Double(range.count - 1))
        }
    }
    private func beginBubbleDrag(_ bar: PagerBar) {
        // 接管吸附中途：同 bar 沿用当前 override 值不跳变；
        // 接管滑页中途：冻结 pos，气泡从派生值起跟手指
        let keep = bubbleOverride?.bar == bar
            ? bubbleOverride!.value : derivedBarValue(bar)
        cancelAnim()
        state = .bubbleDragging
        bubbleOverride = (bar, keep)
    }
    private func barCellCount(_ bar: PagerBar) -> Int {
        switch bar {
        case .dock: return dockCount
        case .sub(let dock): return groupRange(dock: dock)?.count ?? 1
        }
    }
    /// 手指 x（window 坐标）→ 气泡格位（与 dock/分段栏布局同式）
    private func barValue(_ bar: PagerBar, atX x: CGFloat) -> Double {
        let count = barCellCount(bar)
        let raw: Double
        switch bar {
        case .dock:
            guard let f = regions["dock"] else { return dockBubble }
            let cell = (f.width - 10) / CGFloat(max(count, 1))
            raw = Double((x - f.minX - 5) / cell) - 0.5
        case .sub(let dock):
            guard let f = regions["seg-\(dock)"] else {
                return subBubble(dock: dock)
            }
            let cellW = (f.width - 8 - CGFloat(count - 1) * 3)
                / CGFloat(max(count, 1))
            raw = Double((x - f.minX - 4) / (cellW + 3)) - 0.5
        }
        return min(max(raw, 0), Double(count - 1))
    }
    private func endBubbleDrag(_ bar: PagerBar, cancelled: Bool) {
        let count = barCellCount(bar)
        let cell: Int
        let leaf: Int
        if cancelled {
            // 取消回当前叶子所在格
            leaf = index
            cell = bar == .dock ? leaves[index].dock
                : (leaves[index].sub ?? 0)
        } else {
            cell = min(max(Int((bubbleOverride?.value ?? 0).rounded()),
                           0), count - 1)
            switch bar {
            case .dock:
                leaf = remembered[cell]
                    ?? groupRange(dock: cell)?.lowerBound ?? index
            case .sub(let dock):
                leaf = (groupRange(dock: dock)?.lowerBound ?? index)
                    + cell
            }
        }
        state = .snappingBubble
        let from = bubbleOverride?.value ?? Double(cell)
        startAnim(from: from, to: Double(cell),
                  duration: max(0.08, 0.18 * abs(Double(cell) - from)),
                  curve: (0.22, 0.61, 0.36, 1),
                  kind: .snapBubble(bar: bar, leaf: leaf))
    }
}

/// 仲裁区域 frame 上报（window 坐标）：只写引擎字典不触发
/// SwiftUI 状态，hero 随滚动逐帧上报也不重绘壳层。
struct PagerRegionKey: PreferenceKey {
    static var defaultValue: [String: CGRect] = [:]
    static func reduce(value: inout [String: CGRect],
                       nextValue: () -> [String: CGRect]) {
        value.merge(nextValue()) { _, new in new }
    }
}
extension View {
    func pagerRegion(_ id: String, engine: PagerEngine) -> some View {
        background(GeometryReader { geo in
            Color.clear.preference(key: PagerRegionKey.self,
                                   value: [id: geo.frame(in: .global)])
        })
        .onPreferenceChange(PagerRegionKey.self) { frames in
            if let f = frames[id] { engine.regions[id] = f }
        }
    }
}

/// 轴锁定 pan：touchesMoved 持续判轴——横向主导（|dx|>8 且
/// >|dy|×1.1）才 begin 并取消点按（抬手不误进封面）；纵向主导
/// 才 fail 放行滚动；中间地带继续等，总位移过 24pt 按较大轴
/// 定案。位移/速度/起手点全程自跟踪（判轴前 touchesMoved 没喂
/// super，translation/velocity 不可信，292 根因）；边缘返回 pan
/// 共用本类（参数放宽）。
final class AxisLockPanRecognizer: UIPanGestureRecognizer {
    var beginDx: CGFloat = 8
    var beginRatio: CGFloat = 1.1
    var failDy: CGFloat = 16
    var failRatio: CGFloat = 1.0
    private(set) var startPoint: CGPoint = .zero
    private(set) var delta: CGPoint = .zero
    private(set) var trackedVelocity: CGPoint = .zero
    /// 触摸序列结束（含未 begin 的点按 fail）必回调：仲裁器
    /// 据此清路由回 idle，每状态有出口不悬空
    var onReset: (() -> Void)? = nil
    private var tracking = false
    private var lastPoint: CGPoint = .zero
    private var lastTime: TimeInterval = 0

    override func touchesBegan(_ touches: Set<UITouch>,
                               with event: UIEvent) {
        super.touchesBegan(touches, with: event)
        if let t = touches.first, let v = view {
            startPoint = t.location(in: v)
            delta = .zero
            trackedVelocity = .zero
            lastPoint = startPoint
            lastTime = t.timestamp
            tracking = true
        }
    }
    override func touchesMoved(_ touches: Set<UITouch>,
                               with event: UIEvent) {
        guard let t = touches.first, let v = view else {
            super.touchesMoved(touches, with: event)
            return
        }
        let loc = t.location(in: v)
        if tracking {
            delta = CGPoint(x: loc.x - startPoint.x,
                            y: loc.y - startPoint.y)
            let dt = t.timestamp - lastTime
            if dt > 0.001 {
                let vx = (loc.x - lastPoint.x) / CGFloat(dt)
                let vy = (loc.y - lastPoint.y) / CGFloat(dt)
                trackedVelocity = CGPoint(
                    x: trackedVelocity.x * 0.35 + vx * 0.65,
                    y: trackedVelocity.y * 0.35 + vy * 0.65)
            }
            lastPoint = loc
            lastTime = t.timestamp
        }
        if state == .possible, tracking {
            let ax = abs(delta.x), ay = abs(delta.y)
            let horizontal = (ax > beginDx && ax > ay * beginRatio)
                || (max(ax, ay) > 24 && ax >= ay)
            // 303：总位移定案也须尊重 failRatio。旧版 max>24 且
            // ay>ax 就判纵向，边缘返回 failRatio=1.6 的角落斜滑
            // 容差被绕过，左上角弧线侧滑（dy 略大于 dx）直接
            // 判死、松手无返回（分页 failRatio=1.0 行为不变）。
            let vertical = !horizontal
                && ((ay > failDy && ay > ax * failRatio)
                    || (max(ax, ay) > 24
                        && ay > ax * max(failRatio, 1)))
            if horizontal {
                super.touchesMoved(touches, with: event)
                if state == .possible { state = .began }
            } else if vertical {
                state = .failed; tracking = false
            }
            return
        }
        super.touchesMoved(touches, with: event)
    }
    override func touchesEnded(_ touches: Set<UITouch>,
                               with event: UIEvent) {
        if tracking, let t = touches.first, let v = view {
            let loc = t.location(in: v)
            delta = CGPoint(x: loc.x - startPoint.x,
                            y: loc.y - startPoint.y)
        }
        // 303 快甩救援：快速边缘甩动可能只有 began+ended 两帧、
        // moved 没喂够判轴，state 停在 possible 直接 fail，
        // 位移明明够阈值却无返回。抬手时按最终位移补判横向
        // begin，super 随即转 ended 把决策送到仲裁器。
        if state == .possible, tracking,
           abs(delta.x) > beginDx,
           abs(delta.x) >= abs(delta.y) * beginRatio {
            state = .began
        }
        super.touchesEnded(touches, with: event)
    }
    override func touchesCancelled(_ touches: Set<UITouch>,
                                   with event: UIEvent) {
        if tracking, let t = touches.first, let v = view {
            let loc = t.location(in: v)
            delta = CGPoint(x: loc.x - startPoint.x,
                            y: loc.y - startPoint.y)
        }
        super.touchesCancelled(touches, with: event)
    }
    override func reset() {
        super.reset()
        // 先回调再清量：仲裁器据 delta 记录未触发原因
        onReset?()
        tracking = false
        delta = .zero
        trackedVelocity = .zero
    }
}

// 胶囊标签（高36 圆角20 字12，选中金底；首页奶油色见 HomeTagLabel）
struct TagChip: View {
    var dark: Bool
    var title: String
    var active: Bool
    var action: () -> Void
    var body: some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 12, weight: active ? .bold : .regular))
                .padding(.horizontal, 14)
                .frame(height: 36)
                .background(active ? T.accent : T.surface(dark))
                .foregroundColor(active ? T.accentInk : T.text2(dark))
                .clipShape(Capsule())
                .overlay(Capsule().stroke(T.line(dark), lineWidth: active ? 0 : 1))
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }
}

// 首页标签的链接形态（NavigationLink 内不能再嵌 Button）：奶油色同上，
// min-width 58（安卓 .home-tag）；allTags = 「全部类型」描边形态
// （安卓 .all-tags-link：边 #a58c62 / 底 bg / 粗体，暗色边 #a98c45）
struct HomeTagLabel: View {
    var dark: Bool
    var title: String
    var allTags: Bool = false
    var body: some View {
        HStack(spacing: 2) {
            Text(title)
                .font(.system(size: 12, weight: allTags ? .bold : .regular))
            if allTags {
                Image(systemName: "chevron.right").font(.system(size: 10, weight: .bold))
            }
        }
        .padding(.horizontal, 13)
        .frame(minWidth: 58)
        .frame(height: 36)
        .background(allTags ? T.bg(dark)
                    : (dark ? T.hex(0x302A1E) : T.hex(0xFFF6DC)))
        .foregroundColor(allTags ? T.text(dark)
                         : (dark ? T.hex(0xF5E8C9) : T.hex(0x493A1D)))
        .clipShape(Capsule())
        .overlay(Capsule().stroke(
            allTags ? (dark ? T.hex(0xA98C45) : T.hex(0xA58C62))
                    : (dark ? T.hex(0x665638) : T.hex(0xF0DFB4)), lineWidth: 1))
        .contentShape(Capsule())
    }
}

// segmented（高51 圆角19 内距4）：安卓 seg-glass 玻璃透镜——选中不是金底，
// 是一枚玻璃气泡（top5/高-10/左右各内缩4/圆角15，白11%底+高光边+投影），
// 选中字 var(--text) 粗体、未选中 var(--muted) 恒定不变淡。
// 气泡位置由 PagerEngine 单一 pos 派生传入（内容横滑同进度、拖气泡
// 跟手指），本视图只画气泡与点击格：拖动由引擎 window pan 仲裁
// （起手在本栏 frame 内即拖气泡），不再自带拖拽手势抢触摸。
struct SegmentedTabs: View {
    var dark: Bool
    var titles: [String]
    var bubblePos: Double
    var liquid: Bool = true
    var onSelect: (Int) -> Void

    private func textColor(_ i: Int) -> Color {
        let selected = i == Int(bubblePos.rounded())
        if PadLayout.isPad {
            return selected ? T.accent2 : T.muted(dark)
        }
        return selected ? T.text(dark) : T.muted(dark)
    }

    var body: some View {
        GeometryReader { geo in
            let count = max(1, titles.count)
            // Pad：padding 3 / gap 2 / 选中底满格（pad.css）；
            // 手机：padding 4 / gap 3 / 透镜左右各内缩 4
            let inset: CGFloat = PadLayout.isPad ? 3 : 4
            let gap: CGFloat = PadLayout.isPad ? 2 : 3
            let cellW = (geo.size.width - inset * 2
                         - CGFloat(count - 1) * gap) / CGFloat(count)
            let blobW = max(0, PadLayout.isPad ? cellW : cellW - 8)
            let pos = min(max(bubblePos, 0), Double(count - 1))
            ZStack(alignment: .topLeading) {
                Group {
                    if PadLayout.isPad {
                        // pad.css .segmented button.selected：
                        // rgba(18,184,166,.14) 青底，无液态玻璃
                        RoundedRectangle(cornerRadius: 9)
                            .fill(T.accent2.opacity(0.14))
                    } else {
                        LiquidGlassBackground(
                            dark: dark, radius: 15,
                            tintOpacity: dark ? 0.12 : 0.11,
                            highlight: dark ? 0.34 : 0.72,
                            interactive: true, liquid: liquid)
                    }
                }
                    .frame(width: blobW,
                           height: PadLayout.isPad ? 44 : 41)
                    .offset(x: inset + CGFloat(pos) * (cellW + gap)
                                + (PadLayout.isPad ? 0 : 4),
                            y: PadLayout.isPad ? 3 : 5)
                HStack(spacing: gap) {
                    ForEach(titles.indices, id: \.self) { i in
                        Button { onSelect(i) } label: {
                            Text(titles[i])
                                .font(.system(
                                    size: 14,
                                    weight: PadLayout.isPad
                                        ? .semibold : .bold))
                                .lineLimit(1)
                                .frame(width: cellW,
                                       height: PadLayout.isPad ? 44 : 43)
                                .foregroundColor(textColor(i))
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(PadLayout.isPad ? 3 : 4)
            }
            .contentShape(RoundedRectangle(
                cornerRadius: PadLayout.isPad ? 12 : 19))
        }
        .frame(height: PadLayout.isPad ? 50 : 51)
        .background(T.surface(dark))
        .clipShape(RoundedRectangle(
            cornerRadius: PadLayout.isPad ? 12 : 19))
        .overlay(RoundedRectangle(
            cornerRadius: PadLayout.isPad ? 12 : 19)
            .stroke(T.line(dark), lineWidth: 1))
    }
}

// 底栏 dock（高68 圆角24 左右14 底12，图标+10px文字；选中 = 玻璃透镜
// 白 6% 底 + 高光描边，字 #20180a 粗体、未选 #4f4b42；暗色选中金字、
// 未选 #d9d2c3，透镜底白 10%）
struct DockBar: View {
    @State private var dragIndex: Int? = nil
    var dark: Bool
    var items: [(icon: String, title: String)]
    @Binding var index: Int
    var showText: Bool = true
    var liquid: Bool = true
    var body: some View {
        HStack(spacing: 0) {
            ForEach(items.indices, id: \.self) { i in
                Button {
                    withAnimation(.timingCurve(0.32, 0.72, 0, 1, duration: 0.32)) {
                        index = i
                    }
                } label: {
                    VStack(spacing: 3) {
                        Image(systemName: items[i].icon)
                            .font(.system(size: 19, weight: (dragIndex ?? index) == i ? .bold : .regular))
                        if showText {
                            Text(items[i].title)
                                .font(.system(size: 10,
                                              weight: (dragIndex ?? index) == i ? .bold : .regular))
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .frame(height: 49)
                    .background(Group {
                        if (dragIndex ?? index) == i {
                            LiquidGlassBackground(
                                dark: dark, radius: 17,
                                tintOpacity: 0.06,
                                highlight: dark ? 0.30 : 0.62,
                                liquid: liquid, shadow: false)
                        }
                    })
                    .foregroundColor((dragIndex ?? index) == i
                                     ? (dark ? T.accent : T.hex(0x20180A))
                                     : (dark ? T.hex(0xD9D2C3) : T.hex(0x4F4B42)))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 5)
        .frame(height: 64)
        .glassPanel(dark: dark, radius: 22, liquid: liquid)
        .padding(.horizontal, 14)
        .padding(.bottom, 12)
        .gesture(DragGesture(minimumDistance: 12).onChanged { v in
            let w = UIScreen.main.bounds.width - 28
            let idx = Int((v.location.x / max(1, w)) * CGFloat(items.count))
            dragIndex = min(max(idx, 0), items.count - 1)
        }.onEnded { _ in
            if let d = dragIndex { withAnimation(.timingCurve(0.22, 0.61, 0.36, 1, duration: 0.2)) { index = d } }
            dragIndex = nil
        })
    }
}

// Toast（安卓 .toast：13px/600 圆角8 边框投影）
struct AndroidToast: View {
    var dark: Bool
    var text: String
    var body: some View {
        Text(text)
            .font(.system(size: 13, weight: .semibold))
            .padding(.horizontal, 15).padding(.vertical, 10)
            .background(T.surface(dark))
            .foregroundColor(T.text(dark))
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8)
                .stroke(T.line(dark), lineWidth: 1))
            .shadow(color: Color.black.opacity(0.16), radius: 8, x: 0, y: 5)
    }
}

// 输入框（settings-input 高43 圆角10 字13）
struct AndroidField: View {
    var dark: Bool
    var placeholder: String
    @Binding var text: String
    var secure: Bool = false
    var keyboard: UIKeyboardType = .default
    var auth: Bool = false // 登录卡字段：白底 #fff / 边框 #dfe3ea / 高 42（安卓 auth-panel input）
    var submitLabel: SubmitLabel = .return
    var onSubmit: (() -> Void)? = nil
    // 整框命中区 id（299）：上报收键盘中心 + 整框点按找框聚焦
    @State private var exclusionID = UUID().uuidString
    var body: some View {
        Group {
            if secure {
                SecureField("", text: $text, prompt: promptText)
            } else {
                TextField("", text: $text, prompt: promptText)
            }
        }
        .font(.system(size: auth ? 14 : 13))
        .autocapitalization(.none)
        .disableAutocorrection(true)
        .keyboardType(keyboard)
        .submitLabel(submitLabel)
        .onSubmit { onSubmit?() }
        // 整框可点（与搜索 pill 同病同修）：输入框撑满框高，
        // 旧版只有文字行高、上下与左右内边距全是死区。
        .frame(maxWidth: .infinity, maxHeight: .infinity,
               alignment: .leading)
        .padding(.horizontal, 12)
        .frame(height: auth ? 42 : 43)
        // 框底凹陷：比页面底色再压一档（浅 #e2e4e8 / 暗 #1e1d26），
        // 底部一道白高光衬出内凹；auth 登录卡仍白底（安卓 auth-panel input）
        .background(auth ? Color.white
                    : (dark ? T.hex(0x1E1D26) : T.hex(0xE2E4E8)))
        .foregroundColor(T.text(dark))
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10)
            .stroke(auth ? T.hex(0xD3D9E2)
                    : (dark ? T.hex(0x3D3B4A) : T.hex(0xC6CBD3)), lineWidth: 1))
        .shadow(color: Color.white.opacity(dark ? 0.06 : 0.55),
                radius: 0, x: 0, y: 1)
        // 内边距死区点按也聚焦（同时识别不吞输入框自身点按/
        // 光标定位）；命中区上报后收键盘手势对框内点按让开。
        .contentShape(Rectangle())
        .simultaneousGesture(TapGesture().onEnded {
            KeyboardDismissCenter.shared.focusField(id: exclusionID)
        })
        .keyboardDismissExclusion(id: exclusionID)
    }
    // 自定义 placeholder 色：muted（auth 为安卓 #9aa2b1）
    private var promptText: Text {
        Text(placeholder)
            .foregroundColor(auth ? T.hex(0x9AA2B1) : T.muted(dark))
    }
}
