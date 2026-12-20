import SwiftUI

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
        didSet { save() }
    }
    init() {
        if let data = UserDefaults.standard.data(forKey: "veyra.appearance.v2"),
           let v = try? JSONDecoder().decode(Appearance.self, from: data) {
            value = v
        } else {
            value = Appearance()
        }
    }
    private func save() {
        if let data = try? JSONEncoder().encode(value) {
            UserDefaults.standard.set(data, forKey: "veyra.appearance.v2")
        }
    }
    func reset() { value = Appearance() }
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
    static func bg(_ dark: Bool) -> Color { dark ? hex(0x24232C) : hex(0xEDEEF0) }
    static func surface(_ dark: Bool) -> Color { dark ? hex(0x302E3A) : hex(0xEEF0F2) }
    static func surface2(_ dark: Bool) -> Color { dark ? hex(0x202834) : hex(0xE7E9ED) }
    static func softBase(_ dark: Bool) -> Color { dark ? hex(0x2B2936) : hex(0xECEEF1) }
    static func text(_ dark: Bool) -> Color { dark ? hex(0xE9EEF6) : hex(0x18212E) }
    static func text2(_ dark: Bool) -> Color { dark ? hex(0xBCC7D6) : hex(0x465468) }
    static func muted(_ dark: Bool) -> Color { dark ? hex(0x93A1B4) : hex(0x6C7A8D) }
    static func line(_ dark: Bool) -> Color { dark ? hex(0x2B3542) : hex(0xD8DCE2) }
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
    static var diagSummary: String {
        #if compiler(>=6.2)
        let sdk = "Xcode26+"
        #else
        let sdk = "旧SDK(兼容模式,走材质兜底)"
        #endif
        return "玻璃桥 SDK=\(sdk) UIGlassEffect类=\(NSClassFromString("UIGlassEffect") != nil) 原生分支=\(isAvailable)"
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
            Diag.log("glass", "原生玻璃已装 effect=\(view.effect != nil) style=\(clearStyle ? "clear" : "regular") tint=\(String(format: "%.2f", tintAlpha)) bounds=\(Int(view.bounds.width))x\(Int(view.bounds.height)) 降低透明度=\(UIAccessibility.isReduceTransparencyEnabled)")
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

extension View {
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
    // 安卓 sheet 形态：底部抽屉大圆角 + 抓手
    func androidSheet(dark: Bool) -> some View {
        self.background(T.bg(dark).ignoresSafeArea())
    }
}

// MARK: 整页横滑连续位置（底栏页 / 我的子项 / 剧场榜单共用）
// pos 是分数下标（0=第一页，0.5=两页各露一半），页面 offset 与底栏透镜/
// 分段气泡都由同一个 pos 驱动，物理上同进度、无渐隐、无弹簧回弹
// （安卓 swipeLayTrack + DockGlass.progress / seg.progress 同 q）。
// 性能关键：pos 只发布给真正读它的子视图（轨道、dock、分段栏各自
// @ObservedObject 本模型），父视图（壳层/我的页）只持有普通引用不订阅，
// 拖动每帧不会触发整页 body 重算、列表/图片不重建。旧版 anim 元组是
// 我的页 @State，每帧整页重绘 + pane 高度 preference 回写再重绘一轮，
// 这是子项切换卡顿不跟手的根因。
final class SwipePosModel: ObservableObject {
    @Published var pos: Double = 0        // 页面位置（轨道 offset）
    // 气泡/透镜位置（291 拆分）：拖气泡时只有 bubblePos 跟手指、
    // 页面 pos 不动；松手气泡先吸附到目标格，页面再滑过去。
    // 内容全局横滑/点击切换时两者同步（drag/settle 同时写）。
    @Published var bubblePos: Double = 0
    var from: Int = 0   // 本次滑动出发格（非发布：pos 变化时读者顺带读到）
    var to: Int = 0     // 本次滑动目标格
    var jump: Bool = false  // 跨多格点击：只出发/目标两页对滑（拖动时为假）
    var q: Double {     // from→to 进度 0...1
        guard to != from else { return 0 }
        return min(1, max(0, (pos - Double(from)) / Double(to - from)))
    }
    // 拖动中直接赋值（无动画事务，手指位移即位置）；松手吸附走 animate。
    func drag(to value: Double) {
        var t = Transaction()
        t.disablesAnimations = true
        withTransaction(t) { pos = value; bubblePos = value }
    }
    // 只拖气泡：页面不动（Gy 291 口径）
    func dragBubble(to value: Double) {
        var t = Transaction()
        t.disablesAnimations = true
        withTransaction(t) { bubblePos = value }
    }
    // 松手第一阶段：气泡吸附到目标格，页面仍不动
    func snapBubble(to target: Int, duration: Double = 0.18) {
        guard duration > 0.01 else { dragBubble(to: Double(target)); return }
        withAnimation(.timingCurve(0.22, 0.61, 0.36, 1,
                                   duration: duration)) {
            bubblePos = Double(target)
        }
    }
    // 吸附：安卓 swipeCloseTrack .2s cubic-bezier(.22,.61,.36,1)，
    // 点击切页 VT 320ms cubic-bezier(.32,.72,0,1)，子项 easeOutCubic
    // 300ms——都无过冲。时长按剩余进度缩放，松手从当前 q 继续不重置。
    func settle(to target: Int, duration: Double, motion: Bool = true) {
        from = Int(pos.rounded())
        to = target
        guard motion, duration > 0.01 else { drag(to: Double(target)); return }
        withAnimation(.timingCurve(0.22, 0.61, 0.36, 1, duration: duration)) {
            pos = Double(target); bubblePos = Double(target)
        }
    }
}


// MARK: 横滑驱动（UIKit pan）
// 根因：SwiftUI simultaneousGesture(DragGesture) 与封面 NavigationLink
// 并行识别，横滑切底栏时手指落在封面上，抬手瞬间链接的点按照样触发
// 误进详情——allowsHitTesting 滑动中关掉也取消不了已开始的触摸序列。
// 改 UIKit UIPanGestureRecognizer 挂 window：横向主导才 begin，
// cancelsTouchesInView=true，识别瞬间取消封面/按钮的点按（UIScrollView
// 同机制）；与滚动手势同时识别只取消点按不挡滚动。门控：只在壳层
// 根页（导航栈顶=宿主、无 sheet/cover）接管，深页/播放页不抢手势；
// frameGate 时起手必须落在宿主 frame 内（子项轨道用，屏外页 frame
// 在屏外自然不触发）；ignoreFrames 是 hero/分段等让位区。
// 282 侧滑/返回钮失效的修法：门控必须前移到 shouldReceive（触摸
// 落下时）——旧版只在 shouldBegin 判，深页上 window pan 照样收到
// 触摸、子类 touchesMoved 先把 state 顶到 .began、cancelsTouches
// 取消深页点按并与 interactivePop 抢同一触摸序列，shouldBegin
// 返回 false 也已经把返回钮点按/边缘 pop 搅黄。shouldReceive
// 返回 false 后该触摸根本不进驱动，深页侧滑与返回钮与驱动无关。
struct SwipeDriverEnabledKey: EnvironmentKey {
    static let defaultValue = true
}
extension EnvironmentValues {
    var swipeDriverEnabled: Bool {
        get { self[SwipeDriverEnabledKey.self] }
        set { self[SwipeDriverEnabledKey.self] = newValue }
    }
}

/// 轴锁定 pan：旧版靠 shouldBegin 一次性判轴，起手稍斜就整段判死
/// （左右滑时灵时不灵、抬手还误进封面）。这里 touchesMoved 持续判：
/// 横向主导（|dx|>8 且 >|dy|×1.1）才 begin 并取消点按；纵向主导
/// （|dy|>16 且 >|dx|）才 fail 放行滚动；中间地带继续等不判死，
/// 但总位移过 24pt 必须按较大轴定案，防对角拖动整段冻结
/// （滚动被 failure requirement 扣住、横滑又不 begin）。
///
/// 292 根因修：位移/速度必须自跟踪，不能读 pan.translation——
/// 未判轴前 touchesMoved 不喂 super（防默认阈值抢先 begin），
/// super 内部质心从没更新，旧版判横向时先手动 state=.began
/// 再喂 super，delegate shouldBegin 在 began 瞬间读到
/// translation=0、被 abs(t.x)>4 守卫每把判死：281 起底栏/
/// 子项横滑全灭，291 改独占仲裁没碰这层所以照样没用；边缘
/// 返回 pan 同子类，松手阈值读 translation 同样拿不到真实
/// 位移。修法：delta/velocity/startPoint 全程自跟踪供 delegate
/// 与 handler 读；判横向那帧先喂 super（translation 变真实
/// 位移、super 可能自行 begin），仍 .possible 再手动 .began。
final class HorizontalPanGestureRecognizer: UIPanGestureRecognizer {
    // 轴锁定参数（288 可调）：整页横滑默认严，边缘返回 pan 放宽
    var beginDx: CGFloat = 8
    var beginRatio: CGFloat = 1.1
    var failDy: CGFloat = 16
    var failRatio: CGFloat = 1.0
    // 自跟踪量（view 坐标；本类只挂 window，即 window 坐标）
    private(set) var startPoint: CGPoint = .zero
    private(set) var delta: CGPoint = .zero
    private(set) var trackedVelocity: CGPoint = .zero
    private var tracking = false
    private var lastPoint: CGPoint = .zero
    private var lastTime: TimeInterval = 0

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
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
    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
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
                // 轻平滑：防单帧抖动把甩动速度打飞/虚高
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
            let vertical = !horizontal
                && ((ay > failDy && ay > ax * failRatio)
                    || (max(ax, ay) > 24 && ay > ax))
            if horizontal {
                super.touchesMoved(touches, with: event)
                if state == .possible { state = .began }
            } else if vertical {
                state = .failed; tracking = false
            }
            // 未分胜负：不喂 super，避免默认阈值先 begin
            return
        }
        super.touchesMoved(touches, with: event)
    }
    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        if tracking, let t = touches.first, let v = view {
            let loc = t.location(in: v)
            delta = CGPoint(x: loc.x - startPoint.x,
                            y: loc.y - startPoint.y)
        }
        super.touchesEnded(touches, with: event)
    }
    override func reset() {
        super.reset()
        tracking = false
        delta = .zero
        trackedVelocity = .zero
    }
}

struct HorizontalPanDriver: UIViewRepresentable {
    var name: String
    var enabled: Bool
    var axisRatio: CGFloat = 1.3
    var edgeExclusion: CGFloat = EdgeBackMetrics.edgeWidth
    var topExclusion: CGFloat = 0
    var bottomExclusion: CGFloat = 100
    var frameGate: Bool = false
    var ignoreFrames: [CGRect] = []
    var onChanged: (CGPoint, CGPoint) -> Void
    var onEnded: (CGPoint, CGPoint) -> Void
    var onCancelled: () -> Void = {}

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var driver: HorizontalPanDriver?
        weak var hostView: UIView?
        weak var window: UIWindow?
        var fullName: String = ""
        var startLocation: CGPoint = .zero

        @objc func handle(_ pan: UIPanGestureRecognizer) {
            guard let driver, let window = pan.view else { return }
            // 位移/速度/起手点读识别器自跟踪量（见子类 292 注释：
            // translation 在判轴前没喂 super，不可信）
            let tracked = pan as? HorizontalPanGestureRecognizer
            let t = tracked?.delta ?? pan.translation(in: window)
            switch pan.state {
            case .began:
                startLocation = tracked?.startPoint
                    ?? CGPoint(x: pan.location(in: window).x - t.x,
                               y: pan.location(in: window).y - t.y)
                Diag.log("nav", "横滑驱动[\(driver.name)] began "
                    + "dx=\(Int(t.x)) dy=\(Int(t.y)) "
                    + "起手x=\(Int(startLocation.x)) "
                    + "y=\(Int(startLocation.y))")
                driver.onChanged(t, startLocation)
            case .changed:
                driver.onChanged(t, startLocation)
            case .ended:
                Diag.log("nav", "横滑驱动[\(driver.name)] ended "
                    + "dx=\(Int(t.x)) dy=\(Int(t.y))")
                driver.onEnded(t, tracked?.trackedVelocity
                               ?? pan.velocity(in: window))
            case .cancelled, .failed:
                driver.onCancelled()
            default:
                break
            }
        }

        // 本驱动此刻是否允许接管一次起手于 start（window 坐标）的
        // 触摸：启用中 + 宿主在 window 里 + 宿主是导航栈顶（深页
        // push 后宿主在栈底，一律拒绝）+ 无 sheet/cover + 起手不在
        // 左右边缘返回区/顶底排除区/让位区 + frameGate 命中。
        private func canTakeTouch(start: CGPoint) -> Bool {
            guard let driver, driver.enabled, let host = hostView,
                  let window = host.window else { return false }
            var responder: UIResponder? = host
            var hostVC: UIViewController? = nil
            while let r = responder {
                if let vc = r as? UIViewController { hostVC = vc; break }
                responder = r.next
            }
            guard let hostVC else { return false }
            if let nav = hostVC.navigationController,
               nav.topViewController !== hostVC { return false }
            if hostVC.presentedViewController != nil { return false }
            let w = window.bounds.width, h = window.bounds.height
            guard start.x > driver.edgeExclusion,
                  start.x < w - driver.edgeExclusion,
                  start.y > driver.topExclusion,
                  start.y < h - driver.bottomExclusion else { return false }
            if driver.frameGate {
                let f = host.convert(host.bounds, to: window)
                guard f.insetBy(dx: -2, dy: -2).contains(start)
                else { return false }
            }
            if driver.ignoreFrames.contains(where: {
                $0.contains(start)
            }) { return false }
            return true
        }

        // 触摸落下就判：深页/边缘/让位区的触摸不进本驱动，不取消
        // 返回钮点按、不与系统 interactivePop 抢序列。
        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldReceive touch: UITouch) -> Bool {
            canTakeTouch(start: touch.location(in: nil))
        }

        // 滚动 pan 须等本驱动判负才开始：横向主导本驱动 begin
        // 独占切页，纵向主导本驱动 fail 后滚动照常（failDy 已
        // 收紧到 12，竖滚起步延迟不可感）
        func gestureRecognizer(
            _ gestureRecognizer: UIGestureRecognizer,
            shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
            other.view is UIScrollView
        }

        func gestureRecognizerShouldBegin(
            _ gestureRecognizer: UIGestureRecognizer) -> Bool {
            // 292：读自跟踪 delta/startPoint——旧版读 translation，
            // 判轴前 touchesMoved 没喂 super、began 瞬间恒为 0，
            // abs(t.x)>4 每把横滑判死（底栏/子项全灭根因）。
            // 轴锁定在识别器子类，这里只复核接管门控（触摸落下
            // 后导航栈/presented 可能已变）。
            guard let pan = gestureRecognizer
                as? HorizontalPanGestureRecognizer else { return false }
            guard abs(pan.delta.x) > 4 else { return false }
            return canTakeTouch(start: pan.startPoint)
        }

        func gestureRecognizer(
            _ gestureRecognizer: UIGestureRecognizer,
            shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer)
            -> Bool {
            // 与滚动/横滚同时识别；与另一横滑驱动互斥防双驱动；
            // 与系统边缘返回（interactivePop 等 screen-edge pan）
            // 绝不同时识别——边缘区本就不收触摸，这里再兜一层。
            if other is UIScreenEdgePanGestureRecognizer { return false }
            if other.name == "veyra.globalpop" { return false }
            if other.name?.hasPrefix("veyra.hpan") ?? false { return false }
            // 291：与 ScrollView pan 不同时识别——旧版 simultaneous
            // 时滚动 pan 先 begin 把横滑驱动取消，全局横滑在可滚
            // 页面上等于没用。轴锁定判横向后由本驱动独占，纵向
            // 主导时本驱动 fail 放行滚动（见 shouldBeRequiredToFailBy）
            if other.view is UIScrollView { return false }
            return true
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> UIView {
        let v = UIView()
        v.isUserInteractionEnabled = false
        v.backgroundColor = .clear
        return v
    }

    func updateUIView(_ v: UIView, context: Context) {
        context.coordinator.driver = self
        context.coordinator.hostView = v
        let coordinator = context.coordinator
        let fullName = "veyra.hpan." + name
        let isEnabled = enabled
        DispatchQueue.main.async {
            // dismantle 已把 driver 置 nil：旧 coordinator 排队的
            // async 块不得顶掉新 coordinator 已装的 pan（闭包是
            // 旧状态，顶掉后横滑读到过期 tab/pair）
            guard coordinator.driver != nil,
                  let window = v.window else { return }
            coordinator.window = window
            coordinator.fullName = fullName
            if let existing = (window.gestureRecognizers ?? [])
                .first(where: { $0.name == fullName })
                as? UIPanGestureRecognizer {
                if existing.delegate === coordinator {
                    existing.isEnabled = isEnabled
                    (existing as? HorizontalPanGestureRecognizer)?
                        .failDy = 12
                    return
                }
                window.removeGestureRecognizer(existing)
            }
            let pan = HorizontalPanGestureRecognizer(
                target: coordinator,
                action: #selector(Coordinator.handle(_:)))
            pan.name = fullName
            pan.delegate = coordinator
            pan.cancelsTouchesInView = true
            pan.delaysTouchesBegan = false
            pan.failDy = 12
            pan.isEnabled = isEnabled
            window.addGestureRecognizer(pan)
        }
    }

    static func dismantleUIView(_ v: UIView, coordinator: Coordinator) {
        // dismantle 时 v 可能已脱离 window（push/pop 拆层），用
        // update 时捕获的 window+名字摘除，防僵尸 window pan 残留
        // 继续吞深页触摸（旧版 v.window 为 nil 就摘不掉）。
        let window = coordinator.window ?? v.window
        let fullName = coordinator.fullName.isEmpty
            ? "veyra.hpan." + (coordinator.driver?.name ?? "")
            : coordinator.fullName
        if let window {
            for g in window.gestureRecognizers ?? []
            where g.name == fullName {
                window.removeGestureRecognizer(g)
            }
        }
        coordinator.driver = nil
        coordinator.hostView = nil
    }
}

// 双页轨道（安卓 libSetup/libApply + swipeOpenTrack inline）：当前页与
// 目标页各占一整宽并排，offset 按 pos 平移，裁剪容器只露相邻两页对应
// 部分。panes 由父视图在 pair 变化时一次性建好传入（AnyView 恒定），
// 本视图每帧只改 offset/height 两个渲染属性，不重建列表与图片。
// 手势：14pt 轴锁定 |dx|>|dy|×1.4，位移即 pos；松手 q>22% 或预测
// 位移>60% 屏宽提交，否则滑回（安卓 librarySwipeEnd 口径）。
struct SwipeTrack: View {
    @ObservedObject var model: SwipePosModel
    var current: Int
    var pair: (from: Int, to: Int)? = nil
    var panes: [Int: AnyView]
    var heights: [Int: CGFloat]? = nil   // 我的页容器高度按 q 插值（libApply）
    var defaultHeight: CGFloat = 320
    var keepAlive: Bool = false          // 全部 pane 常驻（剧场双榜保滚动位置）
    var count: Int? = nil                // 总格数（首尾阻尼判定）
    var onBegin: (Int) -> Bool           // 目标下标 -> 是否接管（父视图建 pair）
    var onEnd: (Bool, Int) -> Void       // (提交?, 目标下标)
    var driverName: String = "track"     // window pan 驱动唯一名
    @Environment(\.swipeDriverEnabled) private var driverEnabled
    @State private var dragDest: Int? = nil
    @State private var dragDead = false
    @State private var dragBoundary = false

    var body: some View {
        GeometryReader { geo in
            let width = geo.size.width
            let activePair = pair ?? (current, current)
            let dir = activePair.to >= activePair.from ? 1 : -1
            let left = dir > 0 ? activePair.from : activePair.to
            let right = dir > 0 ? activePair.to : activePair.from
            let q = pair == nil ? 0 : model.q
            Group {
                if keepAlive {
                    ZStack(alignment: .topLeading) {
                        ForEach(panes.keys.sorted(), id: \.self) { i in
                            pane(i)
                                .frame(width: width, alignment: .top)
                                .offset(x: CGFloat(Double(i) - model.pos)
                                            * width)
                                .opacity(abs(Double(i) - model.pos) < 1.01
                                         ? 1 : 0)
                                .allowsHitTesting(pair == nil && i == current)
                        }
                    }
                } else {
                    HStack(alignment: .top, spacing: 0) {
                        pane(left).frame(width: width, alignment: .top)
                        if pair != nil {
                            pane(right).frame(width: width, alignment: .top)
                        }
                    }
                    // pair 为空但 pos 被首尾阻尼推出界：单页橡皮筋
                    // 位移（松手 SwipeTrack 内吸附回 current）
                    .offset(x: pair == nil
                            ? CGFloat(Double(current) - model.pos) * width
                            : (dir > 0 ? -CGFloat(q) * width
                                       : -CGFloat(1 - q) * width))
                }
            }
            .frame(width: width, height: trackHeight(pair: activePair, q: q),
                   alignment: .topLeading)
            .clipped()
            .contentShape(Rectangle())
            .background(HorizontalPanDriver(
                name: driverName, enabled: driverEnabled,
                axisRatio: 1.4, frameGate: true,
                onChanged: { t, _ in panChanged(t, width: width) },
                onEnded: { t, v in panEnded(t, velocity: v, width: width) },
                onCancelled: { panCancelled() }))
        }
        .frame(height: trackHeight(pair: pair ?? (current, current),
                                   q: pair == nil ? 0 : model.q))
    }

    private func trackHeight(pair: (from: Int, to: Int), q: Double) -> CGFloat {
        guard let heights else { return defaultHeight }
        let hFrom = heights[pair.from] ?? defaultHeight
        guard pair.from != pair.to else { return hFrom }
        let hTo = heights[pair.to] ?? hFrom
        return hFrom + (hTo - hFrom) * CGFloat(q)
    }

    private func pane(_ index: Int) -> some View {
        // keepAlive 的 pane 自带 ScrollView，fixedSize 会把滚动区撑成
        // 内容全高、懒加载失效；双页轨道的 pane 才需要固有高度
        Group {
            if keepAlive {
                panes[index] ?? AnyView(Color.clear)
            } else {
                (panes[index] ?? AnyView(Color.clear))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    // UIKit pan 驱动（识别即取消封面点按，见 HorizontalPanDriver）：
    // 轴锁定在驱动 shouldBegin 做（|dx|>|dy|×1.4），这里只管建 pair
    // 与位移即进度；松手 q>22% 或预测位移>60% 屏宽提交，否则滑回。
    private func panChanged(_ t: CGPoint, width: CGFloat) {
        if dragDead { return }
        if dragDest == nil {
            guard pair == nil else { dragDead = true; return }
            let dest = current + (t.x < 0 ? 1 : -1)
            // 首尾阻尼（293 规格核对补）：已在首/末格还往外滑，
            // 不建 pair、不切页，pos 以 0.3 阻尼推出界露橡皮筋，
            // 松手吸附回当前格，绝不越界切到不存在的页
            if let count, dest < 0 || dest >= count {
                dragDest = dest
                dragBoundary = true
            } else {
                guard onBegin(dest) else { dragDead = true; return }
                dragDest = dest
            }
        }
        guard let dest = dragDest else { return }
        let raw = Double(current) - Double(t.x / max(1, width))
        if dragBoundary, let count {
            var pos = raw
            if pos < 0 { pos *= 0.3 }
            if pos > Double(count - 1) {
                pos = Double(count - 1) + (pos - Double(count - 1)) * 0.3
            }
            // 反向拖回界内也只到当前格（本手势方向已定死）
            pos = dest < current ? min(pos, Double(current))
                                 : max(pos, Double(current))
            model.drag(to: pos)
            return
        }
        model.drag(to: min(max(raw, Double(min(current, dest))),
                           Double(max(current, dest))))
    }
    private func settleBoundary() {
        // 父视图 settle 守 pair 非空，边界回弹在轨道内完成：
        // 同吸附曲线 0.2s 回当前格，指示器与页面同 pos 归位
        withAnimation(.timingCurve(0.22, 0.61, 0.36, 1, duration: 0.2)) {
            model.pos = Double(current)
            model.bubblePos = Double(current)
        }
    }
    private func panEnded(_ t: CGPoint, velocity: CGPoint, width: CGFloat) {
        defer { dragDead = false }
        guard let dest = dragDest else { return }
        dragDest = nil
        if dragBoundary {
            dragBoundary = false
            settleBoundary()
            return
        }
        let predicted = t.x + velocity.x * 0.22
        let commit = model.q > 0.22
            || (dest > current ? predicted < -width * 0.6
                               : predicted > width * 0.6)
        onEnd(commit, dest)
    }
    private func panCancelled() {
        dragDead = false
        guard let dest = dragDest else { return }
        dragDest = nil
        if dragBoundary {
            dragBoundary = false
            settleBoundary()
            return
        }
        onEnd(false, dest)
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
// pos 非空时气泡位置由外部 SwipePosModel 同一进度驱动（内容整页横滑
// 同 q、无弹簧不回弹；pos 过半目标变深、出发格回未选中色）。
// draggable = 安卓 seg-glass 本体手势（剧场榜单）：按住拖动气泡跟手、
// 松手落最近格；我的页分段栏禁用（data-seg-no-gesture），只认点击与
// 内容横滑。onSelect 非空时点击/拖放都交给外部走整页横滑轨道。
struct SegmentedTabs: View {
    var dark: Bool
    var titles: [String]
    @Binding var index: Int
    var pos: Double? = nil
    var onSelect: ((Int) -> Void)? = nil
    var draggable: Bool = false
    var liquid: Bool = true
    // 拖动直接写外部模型 pos：气泡与内容轨道同一进度，松手吸附从
    // 当前 pos 继续，不先跳回出发格再滑（安卓 seg follow 同理）
    var model: SwipePosModel? = nil
    var onDragBegin: ((Int) -> Bool)? = nil
    // 291：拖气泡松手回调（目标格）：父视图先吸附气泡再滑页面；
    // 为空时退回 onSelect 旧口径
    var onDragEnd: ((Int) -> Void)? = nil
    @State private var dragBegan = false

    private var bubblePos: Double { pos ?? Double(index) }
    private func textColor(_ i: Int) -> Color {
        i == Int(bubblePos.rounded()) ? T.text(dark) : T.muted(dark)
    }
    private func select(_ i: Int) {
        if let onSelect {
            onSelect(i)
        } else if index != i {
            // 安卓 .seg-blob transition .46s；内容轨道在时由 pos 驱动，
            // 这里只剩无轨道场景，仍用无过冲曲线不用弹簧回弹
            withAnimation(.timingCurve(0.32, 0.72, 0, 1, duration: 0.32)) {
                index = i
            }
        }
    }

    var body: some View {
        GeometryReader { geo in
            let count = max(1, titles.count)
            let cellW = (geo.size.width - 8 - CGFloat(count - 1) * 3) / CGFloat(count)
            let blobW = max(0, cellW - 8)
            let pos = min(max(bubblePos, 0), Double(count - 1))
            ZStack(alignment: .topLeading) {
                // 玻璃气泡（.seg-blob b：白11%底 + inset 高光 .72 + 投影；
                // 尺寸恒定只做位移，拖动不撑大——安卓删掉 dragging 撑大）
                LiquidGlassBackground(dark: dark, radius: 15,
                                      tintOpacity: dark ? 0.12 : 0.11,
                                      highlight: dark ? 0.34 : 0.72,
                                      interactive: draggable,
                                      liquid: liquid)
                    .frame(width: blobW, height: 41)
                    .offset(x: 4 + CGFloat(pos) * (cellW + 3) + 4, y: 5)
                HStack(spacing: 3) {
                    ForEach(titles.indices, id: \.self) { i in
                        Button { select(i) } label: {
                            Text(titles[i])
                                .font(.system(size: 14, weight: .bold))
                                .lineLimit(1)
                                .frame(width: cellW, height: 43)
                                .foregroundColor(textColor(i))
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(4)
            }
            .contentShape(RoundedRectangle(cornerRadius: 19))
            .gesture(dragGesture(cellW: cellW, count: count),
                     including: draggable ? .all : .none)
        }
        .frame(height: 51)
        .background(T.surface(dark))
        .clipShape(RoundedRectangle(cornerRadius: 19))
        .overlay(RoundedRectangle(cornerRadius: 19)
            .stroke(T.line(dark), lineWidth: 1))
    }

    // seg-glass 拖动（291 Gy 口径）：超过 7pt 才进拖动态（否则是
    // 点击），拖动时只有气泡跟手指、页面不动；松手气泡吸附到
    // 最近格，然后页面才滑到对应子项（父视图 onDragEnd 两阶段）。
    private func dragGesture(cellW: CGFloat, count: Int) -> some Gesture {
        DragGesture(minimumDistance: 7)
            .onChanged { v in
                let x = v.location.x - 4
                let raw = min(max(Double(x / (cellW + 3)) - 0.5, 0),
                              Double(count - 1))
                dragBegan = true
                model?.dragBubble(to: raw)
            }
            .onEnded { _ in
                guard dragBegan else { return }
                dragBegan = false
                let target = min(max(Int((model?.bubblePos
                                            ?? Double(index))
                                            .rounded()), 0), count - 1)
                if let onDragEnd {
                    onDragEnd(target)
                } else {
                    select(target)
                }
            }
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
    }
    // 自定义 placeholder 色：muted（auth 为安卓 #9aa2b1）
    private var promptText: Text {
        Text(placeholder)
            .foregroundColor(auth ? T.hex(0x9AA2B1) : T.muted(dark))
    }
}
