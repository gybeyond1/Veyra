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

// 玻璃面板：安卓液态玻璃近似 = 近透明底（surface 4%，同安卓搜索框
// color-mix(surface 4%, transparent)）+ 低不透明度材质 + 高光边 + 投影。
// 顺序：后写的 background 在更底层，材质垫底、4% 底色盖在其上。
struct GlassPanel: ViewModifier {
    var dark: Bool
    var radius: CGFloat = 24
    func body(content: Content) -> some View {
        content
            .background(T.surface(dark).opacity(0.04))
            .background(.ultraThinMaterial.opacity(dark ? 0.45 : 0.32))
            .clipShape(RoundedRectangle(cornerRadius: radius))
            .overlay(RoundedRectangle(cornerRadius: radius)
                .stroke(LinearGradient(
                    colors: [Color.white.opacity(dark ? 0.34 : 0.54),
                             Color.white.opacity(dark ? 0.10 : 0.20)],
                    startPoint: .top, endPoint: .bottom), lineWidth: 1))
            .shadow(color: Color.black.opacity(dark ? 0.35 : 0.10),
                    radius: 12, x: 0, y: 10)
    }
}

extension View {
    func glassPanel(dark: Bool, radius: CGFloat = 24) -> some View {
        modifier(GlassPanel(dark: dark, radius: radius))
    }
    // 安卓 sheet 形态：底部抽屉大圆角 + 抓手
    func androidSheet(dark: Bool) -> some View {
        self.background(T.bg(dark).ignoresSafeArea())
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
// progress 非空时气泡位置由外部同一 q 线性插值驱动（我的页整页横滑同进度、
// 无弹簧不回弹；q 过半目标变深、出发格回未选中色，避免两格同黑）。
// onSelect 非空时点击交给外部（我的页点击也走整页横滑轨道）。
struct SegmentedTabs: View {
    var dark: Bool
    var titles: [String]
    @Binding var index: Int
    var progress: (from: Int, to: Int, q: Double)? = nil
    var onSelect: ((Int) -> Void)? = nil

    private func textColor(_ i: Int) -> Color {
        if let p = progress {
            if p.q > 0.5 { return i == p.to ? T.text(dark) : T.muted(dark) }
            return i == p.from ? T.text(dark) : T.muted(dark)
        }
        return i == index ? T.text(dark) : T.muted(dark)
    }

    var body: some View {
        GeometryReader { geo in
            let count = max(1, titles.count)
            let cellW = (geo.size.width - 8 - CGFloat(count - 1) * 3) / CGFloat(count)
            let blobW = max(0, cellW - 8)
            let pos: Double = {
                if let p = progress {
                    return Double(p.from) + Double(p.to - p.from) * min(1, max(0, p.q))
                }
                return Double(min(max(index, 0), count - 1))
            }()
            ZStack(alignment: .topLeading) {
                // 玻璃气泡（.seg-blob b 同配方近似）
                RoundedRectangle(cornerRadius: 15)
                    .fill(dark ? T.hex(0x22282B).opacity(0.12)
                          : Color(red: 1, green: 252 / 255, blue: 244 / 255).opacity(0.11))
                    .background(.ultraThinMaterial.opacity(dark ? 0.35 : 0.25))
                    .clipShape(RoundedRectangle(cornerRadius: 15))
                    .overlay(RoundedRectangle(cornerRadius: 15)
                        .stroke(LinearGradient(
                            colors: [Color.white.opacity(dark ? 0.34 : 0.72),
                                     Color.white.opacity(dark ? 0.12 : 0.22)],
                            startPoint: .top, endPoint: .bottom), lineWidth: 1))
                    .shadow(color: Color(red: 8 / 255, green: 14 / 255, blue: 24 / 255)
                                .opacity(dark ? 0.16 : 0.14),
                            radius: 13, x: 0, y: 10)
                    .frame(width: blobW, height: 41)
                    .offset(x: 4 + CGFloat(pos) * (cellW + 3) + 4, y: 5)
                HStack(spacing: 3) {
                    ForEach(titles.indices, id: \.self) { i in
                        Button {
                            if let onSelect {
                                onSelect(i)
                            } else if index != i {
                                withAnimation(.spring(response: 0.46,
                                                      dampingFraction: 0.72)) {
                                    index = i
                                }
                            }
                        } label: {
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
        }
        .frame(height: 51)
        .background(T.surface(dark))
        .clipShape(RoundedRectangle(cornerRadius: 19))
        .overlay(RoundedRectangle(cornerRadius: 19)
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
    var body: some View {
        HStack(spacing: 0) {
            ForEach(items.indices, id: \.self) { i in
                Button {
                    withAnimation(.spring(response: 0.32, dampingFraction: 0.72)) {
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
                    .background((dragIndex ?? index) == i
                                ? Color.white.opacity(dark ? 0.10 : 0.06)
                                : Color.clear)
                    .foregroundColor((dragIndex ?? index) == i
                                     ? (dark ? T.accent : T.hex(0x20180A))
                                     : (dark ? T.hex(0xD9D2C3) : T.hex(0x4F4B42)))
                    .clipShape(RoundedRectangle(cornerRadius: 17))
                    .overlay(RoundedRectangle(cornerRadius: 17)
                        .stroke((dragIndex ?? index) == i
                                ? LinearGradient(
                                    colors: [Color.white.opacity(dark ? 0.42 : 0.65),
                                             Color.white.opacity(dark ? 0.14 : 0.25)],
                                    startPoint: .top, endPoint: .bottom)
                                : LinearGradient(colors: [.clear, .clear],
                                                 startPoint: .top, endPoint: .bottom),
                                lineWidth: 1))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 5)
        .frame(height: 64)
        .glassPanel(dark: dark, radius: 22)
        .padding(.horizontal, 14)
        .padding(.bottom, 12)
        .gesture(DragGesture(minimumDistance: 12).onChanged { v in
            let w = UIScreen.main.bounds.width - 28
            let idx = Int((v.location.x / max(1, w)) * CGFloat(items.count))
            dragIndex = min(max(idx, 0), items.count - 1)
        }.onEnded { _ in
            if let d = dragIndex { withAnimation(.spring(response: 0.46, dampingFraction: 0.72)) { index = d } }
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
