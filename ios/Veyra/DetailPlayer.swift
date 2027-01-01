import SwiftUI
import AVKit
import AVFoundation

// 详情页（模糊背景/选集分组/演员/出品方/相关作品）+ 原生 AVPlayer 播放页。

/// 详情域固定深色令牌（安卓 detail-v2）：详情/演员弹窗/下载抽屉永远深色，
/// 不读 AppearanceStore 明暗，避免浅色主题下白字压浅底。
enum DetailDark {
    static let bg = T.hex(0x171210)
    static let ink = T.hex(0xF5F1EA)
    static let chipBG = Color.white.opacity(0.10)
    static let chipBorder = Color.white.opacity(0.18)
}

/// iPad（安卓 Pad）恒深色令牌：pad.css :root + fusion.css :root 原值。
/// 详情/融合永远深色，不读 AppearanceStore 明暗；手机形态不走这里。
enum PadUI {
    static let bg = T.hex(0x0E1116)
    static let panel = T.hex(0x161C25)
    static let panel2 = T.hex(0x1C232E)
    static let text = T.hex(0xE9EDF3)
    static let text2 = T.hex(0xB6BFCC)
    static let muted = T.hex(0x8B95A7)
    static let gold = T.hex(0xD9A441)
    static let teal = T.hex(0x12B8A6)
    static let tealInk = T.hex(0x062621)
    static let line = Color.white.opacity(0.08)
    static let lineStrong = Color.white.opacity(0.14)
    // 融合页（fusion.css）
    static let fusionCard = Color(red: 21 / 255, green: 26 / 255,
                                  blue: 34 / 255).opacity(0.92)
    static let fusionBorder = T.hex(0x232B36)
    static let fusionText = T.hex(0xEEF1F5)
    static let fusionMuted = T.hex(0x98A2B3)
}

/// fusion :active 态（.action-btn:active 白.12、.ep-btn:active
/// 白.10）：在按钮自带底色下垫一层白，合成后约等于 CSS 值，
/// 文字不被罩。
private struct FusionActiveStyle: ButtonStyle {
    var radius: CGFloat
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(RoundedRectangle(cornerRadius: radius)
                .fill(Color.white.opacity(
                    configuration.isPressed ? 0.07 : 0)))
    }
}

/// Pad 海报（pad.css .poster / fusion .detail-poster）：3:4、圆角由
/// 调用方给（详情头 16、卡 14、融合 118 宽 12）、panel 底+首字占位、
/// 1px line 描边；不带手机 CoverImage 的评分角标。
struct PadPoster: View {
    @EnvironmentObject var app: AppState
    let item: Item
    var radius: CGFloat = 14
    /// fusion.css .detail-poster/.related-poster：平底 #1c232e、
    /// 首字 muted 无描边（详情 30px、相关 26px），与 pad.css
    /// .poster 的渐变+描边是两套，不许混用。
    var fusionStyle = false
    var placeholderSize: CGFloat = 30
    var body: some View {
        ZStack {
            if fusionStyle {
                PadUI.panel2
            } else {
                LinearGradient(colors: [T.hex(0x1D2530), T.hex(0x151B23)],
                               startPoint: .topLeading,
                               endPoint: .bottomTrailing)
            }
            Text(String((item.title.isEmpty ? "影片" : item.title)
                .prefix(1)))
                .font(.system(size: fusionStyle ? placeholderSize : 30,
                              weight: fusionStyle ? .regular : .semibold))
                .foregroundColor(fusionStyle ? PadUI.fusionMuted
                                 : T.hex(0x47515F))
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            let urls = app.coverURLs(item)
            if !urls.isEmpty { CachedCoverImage(urls: urls) }
        }
        .aspectRatio(3.0 / 4.0, contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: radius))
        .overlay(RoundedRectangle(cornerRadius: radius)
            .stroke(fusionStyle ? Color.clear : PadUI.line,
                    lineWidth: 1))
        .clipped()
    }
}

/// Pad 头像（演员 72 / 出品方胶囊 24）：panel-2 底+首字，图到盖上。
struct PadAvatar: View {
    @EnvironmentObject var app: AppState
    let actor: Actor
    var size: CGFloat
    var body: some View {
        ZStack {
            Circle().fill(PadUI.panel2)
            Text(String(actor.name.prefix(1)))
                .font(.system(size: size * 0.36, weight: .semibold))
                .foregroundColor(PadUI.muted)
            let urls = app.coverURLs(raw: actor.avatar)
            if !urls.isEmpty { CachedCoverImage(urls: urls) }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
    }
}

/// Pad 封面卡（pad.css .film-card / fusion .related-card）：
/// 海报 3:4 圆角 14、标题 13.5/600 两行定高、信息行 11.5 muted。
/// seriesBadge 非空时海报右上「全 N 季」+ 叠影（详情相关合集）；
/// info 为 nil 时无信息行（融合相关，标题行高按 fusion 2.8em）。
struct PadFilmCard: View {
    let item: Item
    var titleOverride: String? = nil
    var info: String? = nil
    var seriesBadge: String? = nil
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ZStack(alignment: .topTrailing) {
                if seriesBadge != nil {
                    RoundedRectangle(cornerRadius: 14).fill(PadUI.panel)
                        .overlay(RoundedRectangle(cornerRadius: 14)
                            .stroke(PadUI.line, lineWidth: 1))
                        .offset(x: 10, y: 10)
                    RoundedRectangle(cornerRadius: 14).fill(PadUI.panel2)
                        .overlay(RoundedRectangle(cornerRadius: 14)
                            .stroke(PadUI.line, lineWidth: 1))
                        .offset(x: 5, y: 5)
                }
                // info==nil 即 fusion 相关卡：.related-poster 圆角12
                // 平底首字26；pad.css .film-card 海报圆角14 渐变
                if info == nil {
                    PadPoster(item: item, radius: 12,
                              fusionStyle: true, placeholderSize: 26)
                } else {
                    PadPoster(item: item)
                }
                if let seriesBadge {
                    Text(seriesBadge)
                        .font(.system(size: 11))
                        .foregroundColor(T.hex(0xDFE5EE))
                        .padding(.horizontal, 7).padding(.vertical, 2)
                        .background(Color(red: 8 / 255, green: 11 / 255,
                                          blue: 15 / 255).opacity(0.72))
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                        .padding(8)
                }
            }
            // fusion .related-name：13.5/1.4、min/max-height 2.8em
            // 定高 37.8 钳 2 行（lineSpacing 补足默认行高到 1.4 倍）；
            // pad.css .film-card 标题只定 min-height
            Text(titleOverride ?? (item.title.isEmpty && info == nil
                                   ? "影片" : item.title))
                .font(.system(size: 13.5,
                              weight: info == nil ? .regular : .semibold))
                .foregroundColor(info == nil ? PadUI.fusionText : PadUI.text)
                .lineSpacing(13.5 * (info == nil ? 0.19 : 0.35))
                .lineLimit(2)
                .multilineTextAlignment(.leading)
                .frame(maxWidth: info == nil ? .infinity : nil,
                       alignment: .topLeading)
                .frame(height: info == nil ? 37.8 : nil,
                       alignment: .topLeading)
                .frame(minHeight: info == nil ? nil : 36.45,
                       alignment: .topLeading)
            if let info {
                Text(info)
                    .font(.system(size: 11.5))
                    .foregroundColor(PadUI.muted)
                    .lineLimit(1)
                    .padding(.top, -4)
            }
        }
        .contentShape(Rectangle())
    }
}

private struct PadTagWidthKey: PreferenceKey {
    static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

/// 标签流式换行（详情可点 / 融合不可点）：iOS 15 无 Layout，
/// 按字宽估算分行（CJK 按字号、ASCII 按 0.55 字号，宁宽勿溢）。
struct PadTagFlow: View {
    let tags: [String]
    var clickable: Bool
    var onTap: (String) -> Void = { _ in }
    private func chipWidth(_ tag: String) -> CGFloat {
        let text = tag.reduce(CGFloat(0)) { sum, ch in
            sum + (ch.isASCII ? 6.9 : 12.5)
        }
        return text + (clickable ? 26 : 24)
    }
    private func tagRows(width: CGFloat) -> [[String]] {
        var result: [[String]] = []
        var row: [String] = []
        var used: CGFloat = 0
        for tag in tags {
            let w = chipWidth(tag)
            if !row.isEmpty && used + 8 + w > width {
                result.append(row); row = []; used = 0
            }
            used += (row.isEmpty ? 0 : 8) + w
            row.append(tag)
        }
        if !row.isEmpty { result.append(row) }
        return result
    }
    @State private var measuredWidth: CGFloat = 0
    var body: some View {
        // 先按实测可用宽分行再定高：背景 GeometryReader 量的是
        // maxWidth 撑满后的整行宽，不是内容宽，不会越量越窄。
        let rows = tagRows(width: measuredWidth > 0 ? measuredWidth : 600)
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                HStack(spacing: 8) {
                    ForEach(row, id: \.self) { tag in
                        chip(tag)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(GeometryReader { geo in
            Color.clear.preference(key: PadTagWidthKey.self,
                                   value: geo.size.width)
        })
        .onPreferenceChange(PadTagWidthKey.self) { measuredWidth = $0 }
    }
    @ViewBuilder
    private func chip(_ tag: String) -> some View {
        if clickable {
            Button { onTap(tag) } label: {
                Text(tag).font(.system(size: 12.5)).foregroundColor(PadUI.text2)
                    .lineLimit(1)
                    .padding(.horizontal, 13).frame(height: 36)
                    .background(Color.white.opacity(0.05))
                    .clipShape(Capsule())
                    .overlay(Capsule().stroke(PadUI.line, lineWidth: 1))
                    .contentShape(Capsule())
            }
            .buttonStyle(.plain)
        } else {
            // fusion .tag：padding 3/12，行高继承 body 1.55
            // => 高 12.5*1.55+6+边框2 ≈ 27，SwiftUI 默认行高偏矮须定高
            Text(tag).font(.system(size: 12.5)).foregroundColor(PadUI.fusionMuted)
                .lineLimit(1)
                .padding(.horizontal, 12)
                .frame(height: 27)
                .background(Color.white.opacity(0.03))
                .clipShape(Capsule())
                .overlay(Capsule().stroke(PadUI.fusionBorder, lineWidth: 1))
        }
    }
}

/// 演员横滑行左右渐隐（315，316 修生效）：两侧屏幕边框恒渐隐，
/// 无例外（头像初始没紧贴左边框，未滑动左缘同样渐隐，滑到
/// 最右右缘同样渐隐），fadeWidth 28 与安卓 FADE=28 对齐。
/// 315 带 viewportWidth 溢出门控，真机门控没触发、mask 等于
/// 没挂、两端硬切（Gy 截图实证）；316 去掉门控恒挂 mask，
/// 内容不溢出时左右垫 20、渐隐只吃垫边不吃演员。
/// 背景模糊图在行下透出。
private struct CastSectionView: View {
    let actors: [Actor]
    var onSelect: (Actor) -> Void
    private let fadeWidth: CGFloat = 28

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("演员").font(.system(size: 19, weight: .bold)).foregroundColor(DetailDark.ink)
                .padding(.horizontal, PadLayout.isPad ? 24 : 20)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 13) {
                    ForEach(actors) { actor in
                        Button { onSelect(actor) } label: {
                            VStack(spacing: 0) {
                                AvatarView(actor: actor, size: 62)
                                Text(actor.name)
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundColor(DetailDark.ink)
                                    .multilineTextAlignment(.center)
                                    .padding(.top, 6)
                                // 演员条副行：duty 或 role 原样（「饰」只在弹窗头）
                                Text(actor.duty.isEmpty ? actor.role : actor.duty)
                                    .font(.system(size: 11))
                                    .foregroundColor(DetailDark.ink.opacity(0.82))
                                    .multilineTextAlignment(.center)
                                    .padding(.top, 1)
                            }
                            .frame(width: 66)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, PadLayout.isPad ? 24 : 20)
                .padding(.vertical, 2)
            }
            .mask(GeometryReader { geo in
                let f = fadeWidth / max(geo.size.width, 1)
                LinearGradient(stops: [
                    .init(color: .clear, location: 0),
                    .init(color: .black, location: f),
                    .init(color: .black, location: 1 - f),
                    .init(color: .clear, location: 1),
                ], startPoint: .leading, endPoint: .trailing)
            })
            .frame(minHeight: 100, alignment: .top)
        }
        .frame(minHeight: 132, alignment: .top)
    }
}

struct DetailView: View {
    @EnvironmentObject var app: AppState
    @Environment(\.presentationMode) var presentationMode
    let item: Item
    /// 呈现方注入的关闭口（刷剧 cover 里详情是导航栈根，
    /// presentationMode.dismiss() 在栈根是 no-op，303 实证；
    /// 主栈压入时为 nil，中央返回直接 pop）。
    var onClose: (() -> Void)? = nil
    @State private var detail: AppState.DetailData? = nil
    @State private var cast: [Actor] = []
    @State private var related: [Item] = []
    @State private var loading = true
    @State private var error: String? = nil
    @State private var bookmarked = false
    @State private var reserved = false
    @State private var epGroup: Int? = nil
    @State private var showDownload = false
    @State private var navActor: Actor? = nil
    // iPad 详情（安卓 Pad）专用态：简介展开/下载选集/标签跳转
    @State private var padDescExpanded = false
    @State private var padDownloadSelecting = false
    @State private var padDownloadSelected: Set<Int> = []
    @State private var navTag: String? = nil

    private var current: Item { detail?.item ?? item }
    private var producer: Actor? { cast.first { $0.isProducer } }
    private var actors: [Actor] { cast.filter { !$0.isProducer } }

    var body: some View {
        // iPad 走安卓 Pad 详情（padDetailBody），手机形态原样不动
        Group {
            if PadLayout.isPad { padDetailBody } else { phoneDetailBody }
        }
        .overlay(alignment: .topLeading) {
            // 深页可见返回（侧滑同时保留，HIG 不靠手势独撑导航）；
            // Pad 无返回钮，靠全面屏侧滑逐层退（Gy Pad 规格）
            if !PadLayout.isPad {
            Button {
                EdgePopHandler.shared.goBack(
                    source: "详情钮", onClose: onClose,
                    dismiss: { presentationMode.wrappedValue.dismiss() })
            } label: {
                Image(systemName: "chevron.left")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundColor(.white)
                    .frame(width: 44, height: 44)
                    .background(Color.black.opacity(0.32))
                    .clipShape(Circle())
                    // 视觉 44 圆、命中 56 方：整区可点不只圆内
                    .frame(width: 56, height: 56)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("返回上一页")
            .padding(.leading, 8).padding(.top, 2)
            }
        }
        .background(InteractivePopEnabler())
        .edgeSwipeBack(source: "详情") {
            // iPad 下载选集态侧滑先退选集，不退页（安卓 Pad 返回同）
            if PadLayout.isPad && padDownloadSelecting {
                padDownloadSelecting = false
                padDownloadSelected = []
                return
            }
            EdgePopHandler.shared.goBack(
                source: "详情侧滑", onClose: onClose,
                dismiss: { presentationMode.wrappedValue.dismiss() })
        }
        .onReceive(NotificationCenter.default.publisher(
            for: .veyraForceClearNavLinks)) { _ in
            navActor = nil
            navTag = nil
        }
        .navigationBarHidden(true)
        .navigationBarTitleDisplayMode(.inline)
        .preferredColorScheme(.dark)
        .task { await load() }
        .background(
            // 出品方/演员作品压主导航栈整页进（旧版 sheet 弹窗，
            // 点具体剧详情与立即播放全困在悬浮样式里）
            NavigationLink(
                destination: Group {
                    if let actor = navActor { ActorView(actor: actor) }
                },
                isActive: Binding(get: { navActor != nil },
                                  set: { if !$0 { navActor = nil } })) {
                EmptyView()
            }
            .hidden())
        .background(
            // iPad 详情标签可点：进标签列表页（安卓 goTagQuery）
            NavigationLink(
                destination: Group {
                    if let navTag { PadTagView(tag: navTag) }
                },
                isActive: Binding(get: { navTag != nil },
                                  set: { if !$0 { navTag = nil } })) {
                EmptyView()
            }
            .hidden())
        .sheet(isPresented: $showDownload,
               onDismiss: {
                   // iPad 选集下载：目标选完/取消都退出选集态
                   padDownloadSelecting = false
                   padDownloadSelected = []
               }) {
            if let detail {
                if detail.episodes.isEmpty {
                    // 374 未上线：预约下载全集不选集，直接选目标
                    DownloadTargetPickerView(
                        item: detail.item, episodes: [],
                        album: detail.album, reserveMode: true)
                } else if PadLayout.isPad {
                    // 已在详情选集网格里选好集，直接选下载目标
                    // （安卓 Pad 下载条的「下载到」+开始下载合一）
                    DownloadTargetPickerView(
                        item: detail.item,
                        episodes: detail.episodes.filter {
                            padDownloadSelected.contains($0.number)
                        },
                        album: detail.album)
                } else {
                    DownloadSheet(item: detail.item, episodes: detail.episodes, album: detail.album)
                }
            }
        }
    }

    private var phoneDetailBody: some View {
        ZStack(alignment: .top) {
            // 模糊背景固定视口（安卓 fixed inset:-80 blur16 sat1.4 bright1.05），滚动不动
            DetailDark.bg.ignoresSafeArea()
            // 背景与头部封面同走缓存组件+直连候选链（旧 AsyncImage 无缓存无重试，
            // 代理一慢就只剩纯黑底）；参数对齐安卓 blur16/sat1.4/bright1.05+暗遮罩
            let bgURLs = app.coverURLs(current)
            if !bgURLs.isEmpty {
                CachedCoverImage(urls: bgURLs)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .scaleEffect(1.14, anchor: UnitPoint(x: 0.5, y: 0.3))
                    .blur(radius: 16)
                    .saturation(1.4)
                    .brightness(0.05)
                    .overlay(LinearGradient(
                        colors: [T.hex(0x0E0B0A).opacity(0.34),
                                 T.hex(0x0E0B0A).opacity(0.36),
                                 T.hex(0x0E0B0A).opacity(0.42),
                                 T.hex(0x0E0B0A).opacity(0.60)],
                        startPoint: .top, endPoint: .bottom)
                        .ignoresSafeArea())
                    .ignoresSafeArea()
            }
            GeometryReader { geo in
            ScrollView(showsIndicators: false) {
                VStack(alignment: .leading, spacing: 18) {
                    head
                    descriptionSection
                    if app.source == "hongguo" && !actors.isEmpty { castSection }
                    buttonRow
                    episodesSection
                    if !related.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("相关作品").font(.system(size: 17, weight: .bold))
                                .foregroundColor(DetailDark.ink)
                                .padding(.horizontal,
                                         PadLayout.isPad ? 24 : 20)
                            RelatedGrid(items: related, currentTitle: current.title)
                        }
                    }
                }
                // 328：同首页，扩进顶部安全区+初始 padding
                // 补回安全区高，初始版式原位、硬切线真上抬。
                // Pad 深页无顶栏（pad.css detail-wrap 上距 20），
                // 内容限宽 1400 居中不拉满 13 吋整宽。
                .frame(maxWidth: PadLayout.isPad ? 1400 : .infinity,
                       alignment: .leading)
                .frame(maxWidth: .infinity)
                .padding(.top, (PadLayout.isPad ? 20 : 58)
                         + geo.safeAreaInsets.top)
                .padding(.bottom, PadLayout.isPad ? 56 : 30)
            }
            .ignoresSafeArea(.container, edges: .top)
            .topScrollFade()
            }
        }
    }

    // MARK: iPad 详情（安卓 Pad pad.css .detail-* + pad-pages renderDetail）
    // 无顶栏无返回钮、侧滑逐层退（body 的 edgeSwipeBack）；本剧海报
    // 暗模糊底固定视口；wrap max1680、上20 左右24 下56。
    private var padDetailBody: some View {
        ZStack(alignment: .top) {
            PadUI.bg.ignoresSafeArea()
            let bgURLs = app.coverURLs(current)
            if !bgURLs.isEmpty {
                // .detail-blur-bg img：cover center 18%、blur4
                // saturate1.15 brightness.55、scale1.05；::after
                // 渐变 rgba(7,10,15,.28)->.55@45%->.78
                CachedCoverImage(urls: bgURLs)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .scaleEffect(1.05, anchor: UnitPoint(x: 0.5, y: 0.18))
                    .blur(radius: 4)
                    .saturation(1.15)
                    .brightness(-0.45)
                    .overlay(LinearGradient(
                        stops: [
                            .init(color: T.hex(0x070A0F).opacity(0.28),
                                  location: 0),
                            .init(color: T.hex(0x070A0F).opacity(0.55),
                                  location: 0.45),
                            .init(color: T.hex(0x070A0F).opacity(0.78),
                                  location: 1),
                        ], startPoint: .top, endPoint: .bottom)
                        .ignoresSafeArea())
                    .ignoresSafeArea()
            }
            GeometryReader { geo in
                ScrollViewReader { proxy in
                ScrollView(showsIndicators: false) {
                    VStack(alignment: .leading, spacing: 0) {
                        padHead
                        if app.source == "hongguo" && !actors.isEmpty {
                            padCastSection
                        }
                        padEpisodesSection
                            .id("padDetailEpisodes")
                        if !related.isEmpty {
                            VStack(alignment: .leading, spacing: 0) {
                                Text("相关作品")
                                    .font(.system(size: 19, weight: .bold))
                                    .foregroundColor(PadUI.text)
                                    .padding(.bottom, 14)
                                RelatedGrid(items: related,
                                            currentTitle: current.title)
                            }
                            .padding(.top, 26)
                        }
                    }
                    .padding(.horizontal, 24)
                    .frame(maxWidth: 1680, alignment: .leading)
                    .frame(maxWidth: .infinity)
                    .padding(.top, 20 + geo.safeAreaInsets.top)
                    .padding(.bottom, 56)
                }
                .ignoresSafeArea(.container, edges: .top)
                .onChange(of: padDownloadSelecting) { selecting in
                    // 进下载选集把选集段滚进视口（安卓 scrollIntoView）
                    if selecting {
                        withAnimation {
                            proxy.scrollTo("padDetailEpisodes",
                                           anchor: .top)
                        }
                    }
                }
                }
            }
        }
    }

    /// Pad meta（pad-pages detailMetaText）：评分 + 集数标签；
    /// 未上线零集不显集数；加载中无 meta 显「正在获取内容…」。
    private var padMeta: String {
        var parts: [String] = []
        if !current.score.isEmpty { parts.append("评分 \(current.score)") }
        let total = detail?.episodes.count ?? 0
        let emptyEp = !loading && total == 0
        if !emptyEp {
            if !current.badge.isEmpty {
                parts.append(current.badge)
            } else if total > 0 {
                parts.append("共 \(total) 集")
            } else if current.episodeCount > 0 {
                parts.append("共 \(current.episodeCount) 集")
            }
        }
        let joined = parts.joined(separator: " · ")
        return joined.isEmpty && loading ? "正在获取内容…" : joined
    }

    /// Pad 主钮文案（pad-pages resumeLabel）：续播带时分秒，
    /// 预约态星/闹钟前缀，加载中「加载中…」。
    private var padPlayLabel: String {
        if loading { return "加载中…" }
        guard let detail else { return "立即播放" }
        if detail.unavailable {
            return reserved ? "★ 已预约 · 点此取消" : "⏰ 立即预约"
        }
        guard let plan = resumePlan else { return "立即播放" }
        let positionMs = app.progressOf(current.id)?.positionMs ?? 0
        if !plan.restart && positionMs > 0 {
            let seconds = Int(positionMs / 1000)
            return "继续播放 第 \(plan.episode) 集 "
                + String(format: "%02d:%02d", seconds / 60, seconds % 60)
        }
        let total = max(detail.episodes.count, current.episodeCount)
        if total > 0 && plan.episode <= total {
            return "继续播放 第 \(plan.episode) 集 · 还剩\(total - plan.episode + 1)集"
        }
        return "继续播放 第\(plan.episode)集"
    }

    private var padHead: some View {
        // .detail-head：gap30、海报 232 3:4 圆角16、右信息列
        HStack(alignment: .top, spacing: 30) {
            PadPoster(item: current, radius: 16)
                .frame(width: 232)
                .shadow(color: .black.opacity(0.45), radius: 20, y: 18)
            VStack(alignment: .leading, spacing: 0) {
                Text(current.title)
                    .font(.system(size: 30, weight: .bold))
                    .foregroundColor(PadUI.text)
                    .lineSpacing(30 * 0.2)
                    .lineLimit(2)
                    .padding(.top, 4).padding(.bottom, 10)
                if !padMeta.isEmpty || producer != nil {
                    HStack(spacing: 10) {
                        if !padMeta.isEmpty {
                            Text(padMeta)
                                .font(.system(size: 13.5))
                                .foregroundColor(PadUI.muted)
                                .lineLimit(1)
                        }
                        if let producer {
                            // .producer-chip：金胶囊、24 头像、
                            // 「出品方 · 名 ›」，点开出品方作品
                            Button { navActor = producer } label: {
                                HStack(spacing: 6) {
                                    PadAvatar(actor: producer, size: 24)
                                    Text("出品方 · \(producer.name) ›")
                                        .font(.system(size: 12.5))
                                        .foregroundColor(PadUI.gold)
                                        .lineLimit(1)
                                }
                                .padding(.horizontal, 12).padding(.vertical, 3)
                                .frame(minHeight: 40)
                                .background(PadUI.gold.opacity(0.10))
                                .clipShape(Capsule())
                                .overlay(Capsule().stroke(
                                    PadUI.gold.opacity(0.32), lineWidth: 1))
                                .contentShape(Capsule())
                            }
                            .buttonStyle(.plain)
                            .frame(maxWidth: 340, alignment: .leading)
                        }
                    }
                    .padding(.bottom, 12)
                }
                let tags = Array(current.tags.prefix(6))
                if !tags.isEmpty {
                    PadTagFlow(tags: tags, clickable: true) { navTag = $0 }
                        .padding(.bottom, 12)
                }
                let desc = padIndentedDescription
                if !desc.isEmpty {
                    let longDesc = desc.count > 180
                    Text(desc)
                        .font(.system(size: 14))
                        .foregroundColor(PadUI.text2)
                        .lineSpacing(14 * 0.65)
                        .lineLimit(longDesc && !padDescExpanded ? 4 : nil)
                        .frame(maxWidth: 760, alignment: .leading)
                        .padding(.bottom, longDesc ? 8 : 20)
                    if longDesc {
                        Button {
                            padDescExpanded.toggle()
                        } label: {
                            Text(padDescExpanded ? "收起简介" : "展开简介")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundColor(PadUI.teal)
                                .padding(.horizontal, 2).padding(.vertical, 8)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .padding(.bottom, 12)
                    }
                }
                padActions
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.bottom, 8)
    }

    /// 简介首行缩进（pad-core indentDescription）：已有两空格不重复加。
    private var padIndentedDescription: String {
        let raw = current.description
        if raw.isEmpty { return raw }
        if raw.hasPrefix("　　") || raw.hasPrefix("  ") { return raw }
        return "　　" + String(raw.drop(while: { $0 == "　" || $0 == " " }))
    }

    private func padPrimaryLabel(_ text: String,
                                 showPlayIcon: Bool,
                                 sub: String = "") -> some View {
        HStack(spacing: 8) {
            if showPlayIcon {
                Image(systemName: "play.fill")
                    .font(.system(size: 18))
            }
            VStack(spacing: 1) {
                Text(text).lineLimit(1)
                if !sub.isEmpty {
                    Text(sub).font(.system(size: 11, weight: .medium))
                        .opacity(0.72).lineLimit(1)
                }
            }
        }
        .font(.system(size: 15.5, weight: .semibold))
        .foregroundColor(PadUI.tealInk)
        .padding(.horizontal, 26)
        .frame(minWidth: 168, minHeight: 52)
        .background(PadUI.teal)
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .contentShape(Rectangle())
    }

    private func padActionLabel(_ text: String, icon: String? = nil,
                                isOn: Bool = false) -> some View {
        HStack(spacing: 8) {
            if let icon {
                Image(systemName: icon).font(.system(size: 19))
            }
            Text(text).lineLimit(1)
        }
        .font(.system(size: 14.5))
        .foregroundColor(isOn ? PadUI.gold : PadUI.text)
        .padding(.horizontal, 20)
        .frame(minWidth: 104, minHeight: 52)
        .background(isOn ? PadUI.gold.opacity(0.12)
                    : Color.white.opacity(0.05))
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(
            isOn ? PadUI.gold.opacity(0.5) : PadUI.line, lineWidth: 1))
        .contentShape(Rectangle())
    }

    /// 操作行（.detail-actions gap12）：主钮青底 + 从头/下载/收藏。
    private var padActions: some View {
        HStack(spacing: 12) {
            if let detail, !detail.episodes.isEmpty, !detail.unavailable {
                let p = app.progressOf(current.id)
                let plan = resumePlan
                let startEp = plan.map {
                    min($0.episode, detail.episodes.count)
                } ?? 1
                let resume = (plan?.restart == true || p?.completed == true)
                    ? 0 : (p?.positionMs ?? 0) / 1000
                NavigationLink(destination: PlayerView(
                    item: detail.item, episodes: detail.episodes,
                    album: detail.album, startEpisode: startEp,
                    resumeSec: resume)) {
                    padPrimaryLabel(padPlayLabel, showPlayIcon: true)
                }
                .buttonStyle(.plain)
                .disabled(loading)
                .opacity(loading ? 0.45 : 1)
                if plan != nil {
                    NavigationLink(destination: PlayerView(
                        item: detail.item, episodes: detail.episodes,
                        album: detail.album, startEpisode: 1,
                        resumeSec: 0)) {
                        padActionLabel("从头播放",
                                       icon: "arrow.counterclockwise")
                    }
                    .buttonStyle(.plain)
                }
            } else {
                Button {
                    if detail?.unavailable == true {
                        Task {
                            do {
                                reserved = try await app.toggleReservation(current)
                                app.showToast(reserved
                                    ? (current.scheduleText.isEmpty
                                       ? "已预约，上线后自动提醒你"
                                       : "已预约，\(current.scheduleText)")
                                    : "已取消预约")
                            } catch {
                                app.showToast(error.localizedDescription)
                            }
                        }
                    }
                } label: {
                    padPrimaryLabel(padPlayLabel,
                                    showPlayIcon: detail?.unavailable != true,
                                    sub: detail?.unavailable == true
                                        ? (current.scheduleText.isEmpty
                                           ? "预计上线时间待公布" : current.scheduleText)
                                        : "")
                }
                .buttonStyle(.plain)
                .disabled(loading)
                .opacity(loading ? 0.45 : 1)
            }
            Button {
                // 374 未上线点下载=预约下载全集，直接选目标不选集
                if detail?.episodes.isEmpty == true {
                    showDownload = true
                } else {
                    padDownloadSelecting.toggle()
                    if !padDownloadSelecting { padDownloadSelected = [] }
                }
            } label: {
                padActionLabel(padDownloadSelecting ? "取消下载" : "下载",
                               isOn: padDownloadSelecting)
            }
            .buttonStyle(.plain)
            .disabled(loading || detail == nil
                      || ((detail?.episodes.isEmpty ?? true)
                          && app.source != "hongguo"))
            .opacity(loading || detail == nil
                     || ((detail?.episodes.isEmpty ?? true)
                         && app.source != "hongguo") ? 0.45 : 1)
            Button {
                Task {
                    bookmarked = await app.toggleBookmark(current)
                    app.showToast(bookmarked
                        ? "已加入我的收藏" : "已取消收藏")
                }
            } label: {
                padActionLabel(bookmarked ? "★ 已收藏" : "☆ 收藏",
                               isOn: bookmarked)
            }
            .buttonStyle(.plain)
            .disabled(loading)
            .opacity(loading ? 0.45 : 1)
        }
    }

    /// 演员段（.cast-strip）：72 圆头像、卡宽 84、间距 16 横滑。
    private var padCastSection: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("演员")
                .font(.system(size: 19, weight: .bold))
                .foregroundColor(PadUI.text)
                .padding(.bottom, 14)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 16) {
                    ForEach(actors) { actor in
                        Button { navActor = actor } label: {
                            VStack(spacing: 0) {
                                PadAvatar(actor: actor, size: 72)
                                Text(actor.name)
                                    .font(.system(size: 12.5))
                                    .foregroundColor(PadUI.text)
                                    .lineLimit(1)
                                    .padding(.top, 8)
                                Text(actor.duty.isEmpty
                                     ? actor.role : actor.duty)
                                    .font(.system(size: 11.5))
                                    .foregroundColor(PadUI.muted)
                                    .lineLimit(1)
                                    .padding(.top, 2)
                            }
                            .frame(width: 84)
                            .frame(minHeight: 118, alignment: .top)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 2)
                .padding(.top, 4).padding(.bottom, 10)
            }
        }
        .padding(.top, 26)
    }

    /// 选集段（pad-pages detailEpisodeSection）：40 集/组、
    /// 格 minmax(64,1fr) gap10 高52、当前集金、已看灰；
    /// 下载选集态格子改勾选（金勾）+ 下载条。
    @ViewBuilder
    private var padEpisodesSection: some View {
        if loading {
            HStack(spacing: 10) {
                ProgressView().tint(PadUI.teal)
                Text("正在获取选集…")
                    .font(.system(size: 13.5))
                    .foregroundColor(PadUI.muted)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 18)
        } else if let error {
            VStack(alignment: .leading, spacing: 8) {
                Text(error).foregroundColor(PadUI.muted)
                Button { Task { await load() } } label: {
                    Text("重试")
                        .font(.system(size: 14.5, weight: .semibold))
                        .foregroundColor(PadUI.teal)
                        .padding(.horizontal, 12).frame(height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            .padding(.top, 26)
        } else if let detail, !detail.episodes.isEmpty {
            let pageSize = 40
            let groupCount = max(1, (detail.episodes.count + pageSize - 1)
                                 / pageSize)
            let activeGroup = min(max(epGroup ?? 0, 0), groupCount - 1)
            let start = activeGroup * pageSize
            let visible = Array(detail.episodes[
                start..<min(start + pageSize, detail.episodes.count)])
            let currentEp = resumePlan?.episode ?? 0
            let progress = app.progressOf(current.id)
            let watchedThrough = (progress?.completed == true)
                ? (progress?.episode ?? 0)
                : max(0, (progress?.episode ?? 0) - 1)
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 12) {
                    Text("选集")
                        .font(.system(size: 19, weight: .bold))
                        .foregroundColor(PadUI.text)
                    Spacer()
                    Text(padDownloadSelecting
                         ? "已选 \(padDownloadSelected.count) / \(detail.episodes.count) 集"
                         : "全 \(detail.episodes.count) 集 · 点集数直接播放")
                        .font(.system(size: 12.5))
                        .foregroundColor(PadUI.muted)
                    if groupCount > 1 {
                        HStack(spacing: 8) {
                            Text("分组")
                                .font(.system(size: 13))
                                .foregroundColor(PadUI.muted)
                            Menu {
                                ForEach(0..<groupCount, id: \.self) { g in
                                    Button("第 \(g * pageSize + 1)–\(min((g + 1) * pageSize, detail.episodes.count)) 集") {
                                        epGroup = g
                                    }
                                }
                            } label: {
                                HStack(spacing: 6) {
                                    Text("第 \(activeGroup * pageSize + 1)–\(min((activeGroup + 1) * pageSize, detail.episodes.count)) 集")
                                    Image(systemName: "chevron.down")
                                        .font(.system(size: 10, weight: .bold))
                                }
                                .font(.system(size: 13.5))
                                .foregroundColor(PadUI.text)
                                .padding(.horizontal, 12)
                                .frame(height: 44)
                                .background(PadUI.panel)
                                .clipShape(RoundedRectangle(cornerRadius: 9))
                                .overlay(RoundedRectangle(cornerRadius: 9)
                                    .stroke(PadUI.lineStrong, lineWidth: 1))
                                .contentShape(Rectangle())
                            }
                        }
                    }
                }
                .padding(.bottom, 14)
                if padDownloadSelecting {
                    padDownloadBar(detail: detail)
                        .padding(.bottom, 16)
                }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 64),
                                             spacing: 10)],
                          spacing: 10) {
                    ForEach(visible) { ep in
                        padEpisodeCell(detail: detail, ep: ep,
                                       currentEp: currentEp,
                                       watchedThrough: watchedThrough)
                    }
                }
            }
            .padding(.top, 26)
        }
    }

    @ViewBuilder
    private func padEpisodeCell(detail: AppState.DetailData, ep: Episode,
                                currentEp: Int,
                                watchedThrough: Int) -> some View {
        let checked = padDownloadSelected.contains(ep.number)
        let isCurrent = !padDownloadSelecting && ep.number == currentEp
        let isWatched = !padDownloadSelecting && !isCurrent
            && ep.number <= watchedThrough
        let label = Text(padDownloadSelecting && checked
                         ? "✓ \(ep.number)" : "\(ep.number)")
            .font(.system(size: 14.5,
                          weight: (isCurrent || checked) ? .bold : .regular))
            .foregroundColor(
                (isCurrent || checked) ? PadUI.gold
                : isWatched ? T.hex(0x5F6B7A) : T.hex(0xB7C0CD))
            .frame(maxWidth: .infinity).frame(height: 52)
            .background(
                checked ? PadUI.gold.opacity(0.18)
                : isCurrent ? PadUI.gold.opacity(0.16)
                : isWatched ? PadUI.panel.opacity(0.6) : PadUI.panel)
            .clipShape(RoundedRectangle(cornerRadius: 9))
            .overlay(RoundedRectangle(cornerRadius: 9).stroke(
                checked ? PadUI.gold.opacity(0.55)
                : isCurrent ? PadUI.gold.opacity(0.45) : PadUI.line,
                lineWidth: 1))
            .contentShape(Rectangle())
        if padDownloadSelecting {
            Button {
                if checked { padDownloadSelected.remove(ep.number) }
                else { padDownloadSelected.insert(ep.number) }
            } label: { label }
            .buttonStyle(.plain)
        } else {
            NavigationLink(destination: PlayerView(
                item: detail.item, episodes: detail.episodes,
                album: detail.album, startEpisode: ep.number,
                resumeSec: 0)) {
                label
            }
            .buttonStyle(.plain)
        }
    }

    /// 下载条（.download-bar）：全选/计数/取消/开始下载；
    /// 「下载到」目标在开始下载后的目标选择 sheet 里选。
    private func padDownloadBar(detail: AppState.DetailData) -> some View {
        let allSelected = padDownloadSelected.count == detail.episodes.count
        return HStack(spacing: 12) {
            Button {
                padDownloadSelected = allSelected
                    ? [] : Set(detail.episodes.map { $0.number })
            } label: {
                Text("\(allSelected ? "☑" : "☐") 全选全部集")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundColor(PadUI.text)
                    .padding(.horizontal, 16).frame(minHeight: 44)
                    .background(Color.white.opacity(0.05))
                    .clipShape(RoundedRectangle(cornerRadius: 9))
                    .overlay(RoundedRectangle(cornerRadius: 9)
                        .stroke(PadUI.line, lineWidth: 1))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            Text("已选 \(padDownloadSelected.count) 集")
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundColor(PadUI.text)
            Spacer()
            Button {
                padDownloadSelecting = false
                padDownloadSelected = []
            } label: {
                Text("取消下载")
                    .font(.system(size: 14.5, weight: .semibold))
                    .foregroundColor(PadUI.text)
                    .padding(.horizontal, 22).frame(minHeight: 48)
                    .background(Color.white.opacity(0.04))
                    .clipShape(RoundedRectangle(cornerRadius: 9))
                    .overlay(RoundedRectangle(cornerRadius: 9)
                        .stroke(PadUI.line, lineWidth: 1))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            Button { showDownload = true } label: {
                Text("开始下载（\(padDownloadSelected.count) 集）")
                    .font(.system(size: 14.5, weight: .semibold))
                    .foregroundColor(PadUI.tealInk)
                    .padding(.horizontal, 22).frame(minHeight: 48)
                    .background(PadUI.teal)
                    .clipShape(RoundedRectangle(cornerRadius: 9))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(padDownloadSelected.isEmpty)
            .opacity(padDownloadSelected.isEmpty ? 0.45 : 1)
        }
        .padding(14)
        .background(Color(red: 22 / 255, green: 28 / 255,
                          blue: 37 / 255).opacity(0.85))
        .clipShape(RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14)
            .stroke(PadUI.line, lineWidth: 1))
    }

    private var head: some View {
        // Pad 详情头（pad.css .detail-head）：海报 232×309、
        // 间距 30、标题 30；手机 150×208/16/27 原样
        HStack(alignment: .top, spacing: PadLayout.isPad ? 30 : 16) {
            CoverImage(item: current)
                .frame(width: PadLayout.isPad ? 232 : 150,
                       height: PadLayout.isPad ? 309 : 208)
                .clipShape(RoundedRectangle(cornerRadius: 12))
                .shadow(color: .black.opacity(0.4), radius: 12, y: 8)
            VStack(alignment: .leading, spacing: 0) {
                Text(current.title)
                    .font(.system(size: PadLayout.isPad ? 30 : 27,
                                  weight: .heavy)).foregroundColor(DetailDark.ink)
                    .lineSpacing(27 * 0.25).lineLimit(3)
                if !detailMeta.isEmpty {
                    Text(detailMeta)
                        .font(.system(size: 15)).foregroundColor(DetailDark.ink.opacity(0.82))
                        .lineLimit(1)
                        .padding(.top, 20)
                }
                Spacer(minLength: 0)
                if let producer {
                    producerCard(producer)
                }
            }
            .frame(minHeight: PadLayout.isPad ? 309 : 208)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, PadLayout.isPad ? 24 : 18)
    }

    /// meta 同安卓 detailMetaText：评分原样 + 集数标签；未上线不显「共 0 集」，
    /// 加载中无 meta 时显「正在获取内容…」。
    private var detailMeta: String {
        var parts: [String] = []
        if !current.score.isEmpty { parts.append(current.score) }
        let total = detail?.episodes.count ?? 0
        if detail?.unavailable != true {
            if !current.badge.isEmpty && !current.badge.contains("待上线") {
                parts.append(current.badge)
            } else if total > 0 {
                parts.append("共 \(total) 集")
            } else if current.episodeCount > 0 {
                parts.append("共 \(current.episodeCount) 集")
            }
        }
        let joined = parts.joined(separator: " · ")
        return joined.isEmpty && loading ? "正在获取内容…" : joined
    }

    /// 出品方卡（安卓 .dpcard）：56 圆头像圆心压矩形左边缘、左半露在矩形外，
    /// 矩形贴屏幕右边框，金色渐变左浓右透明，文字区恒宽 91 不随名字跳动。
    private func producerCard(_ producer: Actor) -> some View {
        Button { navActor = producer } label: {
            HStack(spacing: 0) {
                Spacer(minLength: 0)
                ZStack(alignment: .leading) {
                    HStack(spacing: 8) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(producer.name)
                                .font(.system(size: 15, weight: .bold))
                                .foregroundColor(T.hex(0x3A2410)).lineLimit(1)
                            Text("出品方 · 查看作品")
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundColor(T.hex(0x5A3A18)).lineLimit(1)
                        }
                        .frame(width: 91, alignment: .leading)
                        Text("›").font(.system(size: 17, weight: .bold))
                            .foregroundColor(T.hex(0x4A2E12))
                    }
                    .padding(.leading, 40).padding(.trailing, 22)
                    .frame(height: 56)
                    .background(LinearGradient(
                        stops: [.init(color: T.hex(0xFFD98A), location: 0),
                                .init(color: T.hex(0xF0A24B), location: 0.42),
                                .init(color: T.hex(0xE8863A).opacity(0), location: 1)],
                        startPoint: .leading, endPoint: .trailing))
                    .shadow(color: .black.opacity(0.25), radius: 9, y: 6)
                    AvatarView(actor: producer, size: 56)
                        .overlay(Circle().stroke(T.hex(0xFFF3D6), lineWidth: 2))
                        .shadow(color: .black.opacity(0.5), radius: 6, y: 3)
                        .offset(x: -28)
                }
                .offset(x: PadLayout.isPad ? 24 : 18) // 矩形右缘贴边（抵掉 head 内边距）
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    /// 续播计划同安卓 resumePlan：停在第 1 集不算继续播放；本集看完顺延下一集
    /// 从头；全剧看完回立即播放。completed 只在末集置位时靠集数兜底判全剧完。
    private var resumePlan: (episode: Int, restart: Bool)? {
        guard let p = app.progressOf(current.id) else { return nil }
        if p.episode < 2 && !p.completed { return nil }
        if p.completed {
            let total = max(detail?.episodes.count ?? 0, current.episodeCount)
            if total > 0 && p.episode >= total { return nil }
            return (p.episode + 1, true)
        }
        return (p.episode, false)
    }

    private var playLabel: String {
        guard let detail else { return "立即播放" }
        if detail.unavailable { return reserved ? "已预约 · 点此取消" : "立即预约" }
        guard let plan = resumePlan else { return "立即播放" }
        // 手机端只报还剩几集，不显几分几秒（安卓 resumeLabel）
        let total = max(detail.episodes.count, current.episodeCount)
        if total > 0 && plan.episode <= total {
            return "继续播放 · 还剩\(total - plan.episode + 1)集"
        }
        return "继续播放 第\(plan.episode)集"
    }

    private var playButtonLabel: some View {
        // 预约态安卓不带播放三角，只有文字
        Group {
            if detail?.unavailable == true {
                VStack(spacing: 1) {
                    Text(playLabel)
                    Text(current.scheduleText.isEmpty ? "预计上线时间待公布" : current.scheduleText)
                        .font(.system(size: 10, weight: .medium)).opacity(0.72)
                }
            } else {
                Label(playLabel, systemImage: "play.fill")
            }
        }
            .font(.system(size: 13, weight: .bold))
            .lineLimit(1)
            .frame(maxWidth: .infinity).frame(height: 45)
            .background(T.hex(0xA8C8F7)).foregroundColor(T.hex(0x1A3A5C))
            .clipShape(RoundedRectangle(cornerRadius: 11))
            .contentShape(Rectangle())
    }

    /// 简介常驻（安卓标题+正文恒渲染，离封面 16、正文行高 1.65、首行缩进）
    private var descriptionSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("简介").font(.system(size: 19, weight: .bold))
                .foregroundColor(DetailDark.ink)
            Text("　　" + current.description)
                .font(.system(size: 15))
                .foregroundColor(DetailDark.ink.opacity(0.86))
                .lineSpacing(15 * 0.65)
        }
        .frame(maxWidth: PadLayout.isPad ? 808 : .infinity,
               alignment: .leading)
        .padding(.horizontal, PadLayout.isPad ? 24 : 20)
        .padding(.top, -2)
    }

    private var buttonRow: some View {
        VStack(alignment: .leading, spacing: 12) {
            // 按钮行（安卓 detail-buttons）：播放弹性 → 从头 45 → 收藏 52 星 → 下载 64，
            // 高 45 圆角 11；播放淡蓝底深蓝字，其余 white10% 底 / #F5F1EA 字 / white18% 边
            HStack(spacing: 10) {
                if let detail, !detail.episodes.isEmpty, !detail.unavailable {
                    let p = app.progressOf(current.id)
                    let plan = resumePlan
                    let startEp = plan.map { min($0.episode, detail.episodes.count) } ?? 1
                    // 顺延下一集从头；停在第 1 集虽显「立即播放」仍按秒续播（安卓 resumePosition）
                    let resume = (plan?.restart == true || p?.completed == true)
                        ? 0 : (p?.positionMs ?? 0) / 1000
                    NavigationLink(destination: PlayerView(
                        item: detail.item, episodes: detail.episodes,
                        album: detail.album, startEpisode: startEp,
                        resumeSec: resume)) {
                        playButtonLabel
                    }
                    .buttonStyle(.plain)
                    if plan != nil {
                        NavigationLink(destination: PlayerView(
                            item: detail.item, episodes: detail.episodes,
                            album: detail.album, startEpisode: 1, resumeSec: 0)) {
                            Image(systemName: "arrow.counterclockwise")
                                .font(.system(size: 17, weight: .semibold))
                                .frame(width: 45, height: 45)
                                .background(DetailDark.chipBG)
                                .foregroundColor(DetailDark.ink)
                                .clipShape(RoundedRectangle(cornerRadius: 11))
                                .overlay(RoundedRectangle(cornerRadius: 11)
                                    .stroke(DetailDark.chipBorder, lineWidth: 1))
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                } else {
                    Button {
                        if detail?.unavailable == true {
                            Task {
                                do {
                                    reserved = try await app.toggleReservation(current)
                                    app.showToast(reserved
                                        ? (current.scheduleText.isEmpty
                                           ? "已预约，上线后自动提醒你"
                                           : "已预约，\(current.scheduleText)")
                                        : "已取消预约")
                                } catch { app.showToast(error.localizedDescription) }
                            }
                        } else {
                            app.showToast(loading ? "选集加载中…" : "暂时没有可播放的剧集")
                        }
                    } label: {
                        playButtonLabel
                    }
                    .buttonStyle(.plain)
                }
                Button {
                    Task {
                        bookmarked = await app.toggleBookmark(current)
                        app.showToast(bookmarked ? "已加入我的收藏" : "已取消收藏")
                    }
                } label: {
                    Text(bookmarked ? "★" : "☆")
                        .font(.system(size: 21))
                        .frame(width: 52, height: 45)
                        .background(DetailDark.chipBG)
                        .foregroundColor(DetailDark.ink)
                        .clipShape(RoundedRectangle(cornerRadius: 11))
                        .overlay(RoundedRectangle(cornerRadius: 11)
                            .stroke(DetailDark.chipBorder, lineWidth: 1))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(loading)
                .opacity(loading ? 0.55 : 1)
                Button {
                    showDownload = true
                } label: {
                    Text("下载").font(.system(size: 13, weight: .bold))
                        .frame(width: 64, height: 45)
                        .background(DetailDark.chipBG)
                        .foregroundColor(DetailDark.ink)
                        .clipShape(RoundedRectangle(cornerRadius: 11))
                        .overlay(RoundedRectangle(cornerRadius: 11)
                            .stroke(DetailDark.chipBorder, lineWidth: 1))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                // 374 未上线下载可点=预约下载全集（私密空详情除外）
                .disabled(loading || detail == nil
                          || ((detail?.episodes.isEmpty ?? true)
                              && app.source != "hongguo"))
                .opacity(loading || detail == nil
                         || ((detail?.episodes.isEmpty ?? true)
                             && app.source != "hongguo") ? 0.55 : 1)
            }
            .frame(maxWidth: PadLayout.isPad ? 760 : .infinity,
                   alignment: .leading)
            .padding(.horizontal, PadLayout.isPad ? 24 : 20)
        }
    }

    /// 演员区常驻占位 132（安卓 min-height）：数据异步到达前后高度一致，
    /// 下方选集不上下跳；私密源整节不渲染（调用方已门控）。
    /// 独立视图：横滑偏移状态只重绘本行，不拖整页 body。
    private var castSection: some View {
        CastSectionView(actors: actors) { navActor = $0 }
    }

    @ViewBuilder
    private var episodesSection: some View {
        if detail?.unavailable == true && !loading {
            EmptyView()
        } else {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 9) {
                Text("选集").font(.system(size: 19, weight: .bold))
                    .foregroundColor(DetailDark.ink)
                if let detail, !detail.episodes.isEmpty {
                    Text("共 \(detail.episodes.count) 集")
                        .font(.system(size: 11)).foregroundColor(DetailDark.ink.opacity(0.6))
                }
                Spacer()
                if let detail, detail.episodes.count > 20 {
                    EpisodeGroupPicker(episodes: detail.episodes,
                                       currentEpisode: app.progressOf(current.id)?.episode ?? 1,
                                       group: $epGroup)
                }
            }
            .padding(.horizontal, PadLayout.isPad ? 24 : 20)
            if loading {
                Text("正在获取选集…").font(.system(size: 12))
                    .foregroundColor(DetailDark.ink.opacity(0.7))
                    .padding(.horizontal, PadLayout.isPad ? 24 : 20)
                    .padding(.vertical, 8)
            } else if let error {
                VStack(alignment: .leading, spacing: 8) {
                    Text(error).foregroundColor(DetailDark.ink.opacity(0.7))
                    Button { Task { await load() } } label: {
                        Text("重试").padding(.horizontal, 12).frame(height: 36)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain).foregroundColor(T.accent)
                }
                .padding(.horizontal, 20)
            } else if let detail, detail.unavailable {
                // 未上线零集：整节隐藏，让「立即预约」与相关作品直接相邻
                EmptyView()
            } else if let detail {
                EpisodeGrid(item: detail.item, episodes: detail.episodes,
                            album: detail.album,
                            currentEpisode: app.progressOf(current.id)?.episode ?? 1,
                            group: $epGroup)
            }
        }
        }
    }

    private func load() async {
        loading = true; error = nil
        bookmarked = app.isBookmarked(item.id)
        reserved = app.isReserved(item)
        if app.source == "hongguo" {
            Task { cast = await app.cast(item.id) }
        }
        do {
            detail = try await app.detail(item)
            bookmarked = app.isBookmarked(item.id)
            // 私密模式无相关作品接口，整块不渲染（安卓 scheduleDetailExtras）
            if let detail, app.source == "hongguo" {
                // 详情打开即预取起播集取流+首候选 prepare（续播集/
                // 首集，与播放按钮同口径；安卓 standby 同义），点播放
                // 不再现等取流+探针+验可播整段。
                let startEp = resumePlan.map {
                    min($0.episode, detail.episodes.count)
                } ?? 1
                if let ep = detail.episodes.first(
                    where: { $0.number == startEp }) {
                    app.prefetchStream(item: detail.item, episode: ep,
                                       album: detail.album)
                }
                Task { related = await app.related(detail.item) }
            }
        } catch let e {
            error = e.localizedDescription
        }
        loading = false
    }
}

struct AvatarView: View {
    @EnvironmentObject var app: AppState
    let actor: Actor
    var size: CGFloat = 58
    var body: some View {
        ZStack {
            Circle().fill(DetailDark.chipBG)
            Text(String(actor.name.prefix(1)))
                .foregroundColor(DetailDark.ink.opacity(0.7))
            let avatarURLs = app.coverURLs(raw: actor.avatar)
            if !avatarURLs.isEmpty { CachedCoverImage(urls: avatarURLs) }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
    }
}

struct ActorView: View {
    @EnvironmentObject var app: AppState
    @Environment(\.presentationMode) var presentationMode
    let actor: Actor
    @State private var works: [Item]? = nil
    @State private var openGroup: [Item]? = nil

    /// 参演作品归族（安卓 groupCastWorks）：剧名主体前 3 字相同合成合集，
    /// 组内季号升序；主体不足 3 字不归族。单季降级单卡。
    private var entries: [[Item]] {
        guard let works else { return [] }
        var order: [String] = []
        var map: [String: [Item]] = [:]
        var singles: [Int: Item] = [:]
        for (i, w) in works.enumerated() {
            let base = SeriesSort.base(w.title)
            if base.count < 3 { singles[i] = w; order.append("#\(i)"); continue }
            let key = String(base.prefix(3))
            if map[key] == nil { order.append(key) }
            map[key, default: []].append(w)
        }
        return order.map { key in
            if key.hasPrefix("#"), let i = Int(key.dropFirst()), let w = singles[i] {
                return [w]
            }
            return SeriesSort.sorted(map[key] ?? [])
        }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 13) {
                    // 可见返回/关闭（HIG）：演员/出品方是 sheet 内
                    // 导航栈根页，旧版无任何返回钮、只能下滑 sheet；
                    // 点它逐层退（栈根=关 sheet，压栈时=pop 一层）。
                    // Pad 无返回钮，侧滑逐层退（合集展开的返回条保留）
                    if !PadLayout.isPad {
                    Button {
                        if openGroup != nil { openGroup = nil }
                        else {
                            EdgePopHandler.shared.goBack(source: "演员钮", dismiss: { presentationMode.wrappedValue.dismiss() })
                        }
                    } label: {
                        Image(systemName: "chevron.left")
                            .font(.system(size: 17, weight: .semibold))
                            .foregroundColor(DetailDark.ink)
                            .frame(width: 52, height: 52)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("返回上一页")
                    }
                    AvatarView(actor: actor, size: 58)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(actor.name).font(.system(size: 18, weight: .bold))
                            .foregroundColor(DetailDark.ink)
                        // 弹窗头副行：duty 原样，无 duty 才「饰 角色」
                        let sub = actor.duty.isEmpty
                            ? (actor.role.isEmpty ? "" : "饰 \(actor.role)") : actor.duty
                        if !sub.isEmpty {
                            Text(sub).font(.system(size: 12))
                                .foregroundColor(DetailDark.ink)
                        }
                    }
                    Spacer()
                }
                Text(actor.intro.isEmpty ? "暂无简介" : actor.intro)
                    .font(.system(size: 13))
                    .foregroundColor(DetailDark.ink.opacity(0.65))
                    .lineSpacing(13 * 0.7)
                    .padding(.top, 15).padding(.bottom, 6)
                Text("参演作品")
                    .font(.system(size: 14, weight: .bold)).foregroundColor(DetailDark.ink)
                    .padding(.top, 16).padding(.bottom, 11)
                worksGrid
            }
            .padding(.horizontal, PadLayout.isPad ? 24 : 18)
            .padding(.top, 22)
            .padding(.bottom, 18)
        }
        .background(DetailDark.bg.ignoresSafeArea())
        .background(InteractivePopEnabler())
        .edgeSwipeBack(source: "演员页") {
            if openGroup != nil { openGroup = nil }
            else { EdgePopHandler.shared.goBack(source: "演员侧滑", dismiss: { presentationMode.wrappedValue.dismiss() }) }
        }
        .preferredColorScheme(.dark)
        .navigationTitle(actor.name)
        .navigationBarTitleDisplayMode(.inline)
        // 自有返回钮+页内标题，藏系统栏防双标题；侧滑 pop 靠
        // InteractivePopEnabler 重钉（详情压栈后逐层退回本页）
        .navigationBarHidden(true)
        .task { works = await app.castWorks(actor) }
    }

    @ViewBuilder
    private var worksGrid: some View {
        if let works {
            if works.isEmpty {
                Text("暂无参演作品").font(.system(size: 12))
                    .foregroundColor(DetailDark.ink.opacity(0.65))
                    .frame(maxWidth: .infinity).padding(.vertical, 14)
            } else if let group = openGroup {
                // 展开合集：返回条回作品网格，各季旧到新（逐层返回不直回详情）
                VStack(alignment: .leading, spacing: 11) {
                    HStack(spacing: 10) {
                        Button { openGroup = nil } label: {
                            Text("‹ 返回").font(.system(size: 12))
                                .foregroundColor(DetailDark.ink)
                                .padding(.horizontal, 12).padding(.vertical, 5)
                                .background(Color.white.opacity(0.16))
                                .clipShape(RoundedRectangle(cornerRadius: 8))
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        Text("\(SeriesSort.base(group.first?.title ?? "")) · 共 \(group.count) 季")
                            .font(.system(size: 12))
                            .foregroundColor(DetailDark.ink.opacity(0.65))
                    }
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: PadLayout.isPad ? 150 : 84), spacing: 11)],
                              spacing: 11) {
                        ForEach(Array(group.enumerated()), id: \.element.id) { n, it in
                            NavigationLink(destination: DetailView(item: it)) {
                                DarkItemCard(item: it,
                                             titleOverride: "第 \(SeriesSort.season(it.title) >= 10000 ? n + 1 : SeriesSort.season(it.title)) 季",
                                             info: it.badge)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            } else {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: PadLayout.isPad ? 150 : 84), spacing: 11)],
                          spacing: 11) {
                    ForEach(entries, id: \.first?.id) { group in
                        if let first = group.first {
                            if group.count > 1 {
                                Button { openGroup = group } label: {
                                    ZStack(alignment: .topTrailing) {
                                        DarkItemCard(item: first,
                                                     titleOverride: SeriesSort.base(first.title))
                                        Text("合集 · \(group.count) 季")
                                            .font(.system(size: 10))
                                            .foregroundColor(.white)
                                            .padding(.horizontal, 6).padding(.vertical, 2)
                                            .background(Color.black.opacity(0.62))
                                            .clipShape(RoundedRectangle(cornerRadius: 6))
                                            .padding(6)
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            } else {
                                NavigationLink(destination: DetailView(item: first)) {
                                    DarkItemCard(item: first, info: first.badge)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }
            }
        } else {
            Text("加载中…").font(.system(size: 12))
                .foregroundColor(DetailDark.ink.opacity(0.65))
                .frame(maxWidth: .infinity).padding(.vertical, 14)
        }
    }
}

/// 详情域深色卡片：标题固定 #F5F1EA（ItemCard 随主题变，浅色下压不住深底）。
struct DarkItemCard: View {
    let item: Item
    var titleOverride: String? = nil
    var info: String = ""
    var coverBadge: String? = nil
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ZStack(alignment: .bottomLeading) {
                CoverImage(item: item)
                if let coverBadge {
                    Text(coverBadge)
                        .font(.system(size: 10, weight: .bold))
                        .foregroundColor(T.hex(0x2B1D04))
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .background(LinearGradient(
                            colors: [T.hex(0xFFD76A), T.hex(0xEDA21A)],
                            startPoint: .top, endPoint: .bottom))
                        .clipShape(RoundedRectangle(cornerRadius: 5))
                        .padding(.leading, 6).padding(.bottom, 6)
                }
            }
            Text(titleOverride ?? item.title)
                .font(.system(size: 12, weight: .bold))
                .foregroundColor(DetailDark.ink)
                .lineLimit(2)
                .lineSpacing(12 * 0.35)
                .multilineTextAlignment(.leading)
                .padding(.top, 5)
            if !info.isEmpty {
                Text(info)
                    .font(.system(size: 11))
                    .foregroundColor(DetailDark.ink.opacity(0.7))
                    .lineLimit(1)
                    .padding(.top, 2)
            }
        }
        .contentShape(Rectangle())
    }
}

struct DarkWallGrid: View {
    let items: [Item]
    var body: some View {
        LazyVGrid(columns: Array(
                      repeating: GridItem(
                          .flexible(),
                          spacing: PadLayout.isPad ? 16 : 10),
                      count: PadLayout.wallColumns(
                          width: UIScreen.main.bounds.width)),
                  spacing: PadLayout.isPad ? 22 : 18) {
            ForEach(items) { item in
                NavigationLink(destination: DetailView(item: item)) {
                    DarkItemCard(item: item)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, PadLayout.isPad ? 24 : 20)
    }
}

/// 选集分组小胶囊（标题行右侧，安卓 ep-picker-trigger：高29/12粗/深色令牌）。
struct EpisodeGroupPicker: View {
    let episodes: [Episode]
    var currentEpisode: Int = 1
    @Binding var group: Int?
    private var pageSize: Int { PadLayout.isPad ? 60 : 20 } // Pad/电脑 60 集一组
    private var groupCount: Int { max(1, (episodes.count + pageSize - 1) / pageSize) }
    private var activeGroup: Int {
        // 安卓 epGroup 进详情恒从第 1 组起，不跳到当前集所在组
        min(group ?? 0, groupCount - 1)
    }
    var body: some View {
        Menu {
            ForEach(0..<groupCount, id: \.self) { g in
                Button("第 \(g * pageSize + 1)-\(min((g + 1) * pageSize, episodes.count)) 集") {
                    group = g
                }
            }
        } label: {
            HStack(spacing: 5) {
                Text("第 \(activeGroup * pageSize + 1)-\(min((activeGroup + 1) * pageSize, episodes.count)) 集")
                Image(systemName: "chevron.down").font(.system(size: 9, weight: .bold))
            }
            .font(.system(size: 12, weight: .bold))
            .padding(.horizontal, 10).frame(height: 29)
            .background(DetailDark.chipBG)
            .foregroundColor(DetailDark.ink)
            .clipShape(Capsule())
            .overlay(Capsule().stroke(DetailDark.chipBorder, lineWidth: 1))
            .contentShape(Capsule())
        }
    }
}

// 选集网格：20 集/组（手机户口径），分组 picker 在选集标题行右侧
struct EpisodeGrid: View {
    let item: Item
    let episodes: [Episode]
    let album: Bool
    var currentEpisode: Int = 1
    @Binding var group: Int?
    private var pageSize: Int { PadLayout.isPad ? 60 : 20 } // Pad/电脑 60 集一组

    private var groupCount: Int {
        max(1, (episodes.count + pageSize - 1) / pageSize)
    }
    private var activeGroup: Int {
        min(group ?? 0, groupCount - 1)
    }
    private var visible: [Episode] {
        let start = activeGroup * pageSize
        return Array(episodes[start..<min(start + pageSize, episodes.count)])
    }

    var body: some View {
        // Pad 选集格 auto-fill minmax(64px,1fr) 间距 10、格高 52
        // （触控底线）；手机 8 列格高 38 原样
        LazyVGrid(columns: Array(
                      repeating: GridItem(
                          .flexible(),
                          spacing: PadLayout.isPad ? 10 : 8),
                      count: PadLayout.episodeColumns(
                          contentWidth: UIScreen.main.bounds.width - 48)),
                  spacing: PadLayout.isPad ? 10 : 8) {
            ForEach(visible) { ep in
                NavigationLink(destination: PlayerView(
                    item: item, episodes: episodes, album: album,
                    startEpisode: ep.number, resumeSec: 0)) {
                    Text("\(ep.number)")
                        .font(.system(size: 12.5, weight: .semibold))
                        .frame(maxWidth: .infinity)
                        .frame(height: PadLayout.isPad ? 52 : 38)
                        // 安卓详情选集格不标当前集（无 active 类），全格同色
                        .background(DetailDark.chipBG)
                        .foregroundColor(DetailDark.ink)
                        .clipShape(RoundedRectangle(cornerRadius: 9))
                        .overlay(RoundedRectangle(cornerRadius: 9)
                            .stroke(Color.white.opacity(0.14), lineWidth: 1))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, PadLayout.isPad ? 24 : 20)
    }
}

// MARK: 原生播放器
@MainActor
final class PlayerController: ObservableObject {
    @Published var player = AVPlayer()
    private var standbyPlayer: AVPlayer? = nil
    private var standbyEpisode: Int? = nil
    @Published var episode: Int
    @Published var rate: Float = UserDefaults.standard.object(forKey: "playerRate") as? Float ?? 1.0 // 倍速跟设备走
    @Published var error: String? = nil
    @Published var loading = false
    @Published var playing = false
    @Published var position: Double = 0
    @Published var duration: Double = 0
    @Published var videoSize: CGSize = .zero
    /// 本页是否已出过首帧：出过之后切集/缓冲静默加载，不再弹黄色加载圈
    @Published var hasPlayedOnce = false
    private var timeObserver: Any? = nil
    private weak var timeObserverPlayer: AVPlayer? = nil
    private var endObserver: NSObjectProtocol? = nil
    private var statusObservation: NSKeyValueObservation? = nil
    private var timeControlObservation: NSKeyValueObservation? = nil
    /// 每次换集/重播递增，旧 item 的就绪回调直接作废。
    private var playGeneration = 0
    /// 用户意图播放（缓冲等待中也算）；暂停/停播时清掉。
    private var wantsPlay = false
    /// 候选地址队列：item failed 自动换下一候选（换档/备线/后端），
    /// 不再单候选黑屏终局。
    private var fallbackURLs: [URL] = []
    /// 懒回退：urls 耗尽仍失败时才备其余候选（首候选起播不陪跑
    /// 后面候选的 prepare，277 起播慢主因之一）。
    private var fallbackLoader: (@MainActor () async -> [URL])? = nil
    private var fallbackResumeSec: Double = 0
    private var playHeaders: [String: String] = [:]
    /// 本集是否已真正出画播放过；之前进度条钉在续播点，不许时钟先跑。
    private var hasStartedPlayback = false
    var onTick: ((Double, Double, Bool) -> Void)? = nil
    var onEnded: (() -> Void)? = nil

    init(startEpisode: Int) {
        episode = startEpisode
        // 后台播放：音频会话 playback + Info.plist UIBackgroundModes=audio
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
        try? AVAudioSession.sharedInstance().setActive(true)
    }

    func play(url: URL, resumeSec: Double) {
        play(urls: [url], resumeSec: resumeSec)
    }

    func play(urls: [URL], resumeSec: Double,
              more: (@MainActor () async -> [URL])? = nil,
              headers: [String: String] = [:]) {
        playHeaders = headers
        guard let url = urls.first else { return }
        fallbackURLs = Array(urls.dropFirst())
        fallbackLoader = more
        fallbackResumeSec = resumeSec
        playGeneration += 1
        let generation = playGeneration
        // 预备播放器无缝切集：下一集已 standby 预载就绪就整机换入
        if standbyEpisode == episode, let standby = standbyPlayer,
           let item = standby.currentItem, item.status == .readyToPlay {
            standbyPlayer = nil; standbyEpisode = nil
            player.pause()
            player = standby
            wantsPlay = true; hasStartedPlayback = false
            loading = false; playing = false; error = nil
            position = resumeSec > 3 ? resumeSec : 0
            installObservers()
            observeItem(item, generation: generation, resumeSec: resumeSec)
            if resumeSec > 3 {
                player.seek(to: CMTime(seconds: resumeSec, preferredTimescale: 600),
                            toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
                    Task { @MainActor in self?.player.play() }
                }
            } else { player.play() }
            return
        }
        wantsPlay = true
        hasStartedPlayback = false
        loading = true
        playing = false
        error = nil
        position = resumeSec > 3 ? resumeSec : 0
        duration = 0
        // 关键：开播前绝不直接给 player.rate 赋值。直接设 rate 会绕过
        // automaticallyWaitsToMinimizeStalling 的缓冲等待，时钟先走、
        // 画面后到（进度走一半才出画且从头播、进度错位就是这么来的）。
        // 只用 play() 起播，倍速等真正 playing 后再套（见下方观察者）。
        player.automaticallyWaitsToMinimizeStalling = true
        let asset = playHeaders.isEmpty
            ? HongguoStreamLoader.makeAsset(url: url)
            : AVURLAsset(url: url, options: [
                "AVURLAssetHTTPHeaderFieldsKey": playHeaders])
        let playerItem = AVPlayerItem(asset: asset)
        player.replaceCurrentItem(with: playerItem)
        installObservers()
        observeItem(playerItem, generation: generation, resumeSec: resumeSec)
        Task { @MainActor in
            // 视频轨为空多半是容器标签 AVPlayer 不认（hev1/avc3，
            // Gy 2026-12-21 NAS 合并成品有声无画），此时不设 videoSize。
            if let tracks = try? await asset.loadTracks(withMediaType: .video) {
                if let track = tracks.first,
                          let size = try? await track.load(.naturalSize),
                          generation == playGeneration {
                    videoSize = size
                }
            }
        }
    }

    /// 等 item readyToPlay 后再 seek 续播点并 play()：就绪前不起播，
    /// 进度时钟不会在黑屏缓冲期空走。失败则报错停转圈。
    private func observeItem(_ item: AVPlayerItem, generation: Int, resumeSec: Double) {
        statusObservation?.invalidate()
        timeControlObservation?.invalidate()
        statusObservation = item.observe(\.status, options: [.initial, .new]) { [weak self] item, _ in
            Task { @MainActor in
                guard let self, generation == self.playGeneration else { return }
                switch item.status {
                case .readyToPlay:
                    self.duration = self.durationSec
                    guard self.wantsPlay, !self.hasStartedPlayback else { return }
                    if resumeSec > 3 {
                        self.player.seek(
                            to: CMTime(seconds: resumeSec, preferredTimescale: 600),
                            toleranceBefore: .zero, toleranceAfter: .zero
                        ) { [weak self] _ in
                            Task { @MainActor in
                                guard let self, generation == self.playGeneration,
                                      self.wantsPlay else { return }
                                self.player.play()
                            }
                        }
                    } else {
                        self.player.play()
                    }
                case .failed:
                    if !self.fallbackURLs.isEmpty {
                        // 换下一候选重播（HEVC 被拒换 h264/备线/后端）。
                        let next = self.fallbackURLs
                        let resume = self.fallbackResumeSec
                        self.play(urls: next, resumeSec: resume,
                                  more: self.fallbackLoader,
                                  headers: self.playHeaders)
                        return
                    }
                    if let more = self.fallbackLoader {
                        // 懒回退：首候选真失败才备其余候选/后端。
                        self.fallbackLoader = nil
                        let resume = self.fallbackResumeSec
                        self.loading = true
                        Task { @MainActor in
                            let urls = await more()
                            guard generation == self.playGeneration,
                                  self.wantsPlay else { return }
                            if urls.isEmpty {
                                self.loading = false
                                self.playing = false
                                self.wantsPlay = false
                                self.error = "播放失败：\(item.error?.localizedDescription ?? "取流失败")"
                            } else {
                                self.play(urls: urls, resumeSec: resume,
                                          headers: self.playHeaders)
                            }
                        }
                        return
                    }
                    self.loading = false
                    self.playing = false
                    self.wantsPlay = false
                    self.error = "播放失败：\(item.error?.localizedDescription ?? "取流失败")"
                default:
                    break
                }
            }
        }
        // 真正 playing（已出画）后：停转圈、套用户倍速；等待缓冲时转圈。
        timeControlObservation = player.observe(
            \.timeControlStatus, options: [.new]
        ) { [weak self] player, _ in
            Task { @MainActor in
                guard let self, generation == self.playGeneration else { return }
                switch player.timeControlStatus {
                case .playing:
                    self.hasStartedPlayback = true
                    self.hasPlayedOnce = true
                    self.loading = false
                    self.playing = true
                    if abs(player.rate - self.rate) > 0.01 {
                        player.rate = self.rate
                    }
                case .waitingToPlayAtSpecifiedRate:
                    if self.wantsPlay { self.loading = true }
                    self.playing = false
                case .paused:
                    self.playing = false
                    if !self.wantsPlay { self.loading = false }
                @unknown default:
                    break
                }
            }
        }
    }

    /// 预载下一集到 standby 播放器（暂停态缓冲），切集时整机换入无缝接播。
    func prepareStandby(episode: Int, urls: [URL]) {
        guard let url = urls.first, standbyEpisode != episode else { return }
        let asset = HongguoStreamLoader.makeAsset(url: url)
        let item = AVPlayerItem(asset: asset)
        item.preferredForwardBufferDuration = 10
        let standby = AVPlayer(playerItem: item)
        standby.automaticallyWaitsToMinimizeStalling = true
        standbyPlayer = standby
        standbyEpisode = episode
    }

    func pause() {
        wantsPlay = false
        player.pause()
        playing = false
        loading = false
        // 未出画就暂停别把续播进度清成 0。
        if hasStartedPlayback { onTick?(positionSec, durationSec, true) }
    }
    func togglePlay() {
        if wantsPlay {
            pause()
        } else {
            wantsPlay = true
            // 只 play() 不设 rate：缓冲不足时等缓冲，不让时钟空走；
            // 倍速由 timeControlStatus 观察者在真正 playing 后套上。
            if player.currentItem?.status == .readyToPlay {
                loading = true
                player.play()
            } else {
                loading = true
            }
        }
    }
    func seek(to sec: Double) {
        player.seek(to: CMTime(seconds: max(0, sec), preferredTimescale: 600),
                    toleranceBefore: .zero, toleranceAfter: .zero)
        position = max(0, sec)
    }
    func setRate(_ r: Float) {
        rate = r
        UserDefaults.standard.set(r, forKey: "playerRate")
        if player.timeControlStatus == .playing { player.rate = r }
    }

    var positionSec: Double {
        let t = player.currentTime().seconds
        return t.isFinite ? t : 0
    }
    var durationSec: Double {
        let d = player.currentItem?.duration.seconds ?? 0
        return d.isFinite ? d : 0
    }

    private func installObservers() {
        if let timeObserver {
            (timeObserverPlayer ?? player).removeTimeObserver(timeObserver)
            self.timeObserver = nil
        }
        timeObserverPlayer = player
        var lastSave = Date.distantPast
        timeObserver = player.addPeriodicTimeObserver(
            forInterval: CMTime(seconds: 0.5, preferredTimescale: 2), queue: .main
        ) { [weak self] _ in
            guard let self else { return }
            // 出画前进度钉在续播点：缓冲期时钟即使有抖动也不许进度先跑。
            if self.hasStartedPlayback {
                self.position = self.positionSec
            }
            // 305：同值不发布。@Published 同值赋值也发通知，
            // 0.5s 节拍让 PlayerView/installer 高频重算，
            // pop 转场中重算撑大返回竞态窗口。
            if self.durationSec > 0,
               abs(self.duration - self.durationSec) > 0.01 {
                self.duration = self.durationSec
            }
            let nowPlaying = self.player.timeControlStatus == .playing
            if self.playing != nowPlaying { self.playing = nowPlaying }
            if Date().timeIntervalSince(lastSave) > 8, self.positionSec > 0 {
                lastSave = Date()
                self.onTick?(self.positionSec, self.durationSec, false)
            }
        }
        if let endObserver {
            NotificationCenter.default.removeObserver(endObserver)
        }
        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: player.currentItem, queue: .main
        ) { [weak self] _ in
            self?.onEnded?()
        }
    }

    func stop() {
        playGeneration += 1
        wantsPlay = false
        fallbackURLs = []
        fallbackLoader = nil
        if hasStartedPlayback { onTick?(positionSec, durationSec, true) }
        player.pause()
        statusObservation?.invalidate()
        statusObservation = nil
        timeControlObservation?.invalidate()
        timeControlObservation = nil
        if let timeObserver { (timeObserverPlayer ?? player).removeTimeObserver(timeObserver) }
        timeObserver = nil
        if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
        endObserver = nil
    }
}

// AVPlayerViewController 承载：全屏 + 画中画（allowsPictureInPicturePlayback）
struct PlayerVC: UIViewControllerRepresentable {
    let player: AVPlayer
    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let vc = AVPlayerViewController()
        vc.player = player
        vc.allowsPictureInPicturePlayback = true
        // 安卓语义：PiP 只点画中画钮触发，不做 onUserLeaveHint 自动进；
        // 这里 true 会让回桌面/侧滑离开时系统自动开小窗，必须关。
        vc.canStartPictureInPictureAutomaticallyFromInline = false
        vc.showsPlaybackControls = true
        return vc
    }
    func updateUIViewController(_ vc: AVPlayerViewController, context: Context) {
        if vc.player !== player { vc.player = player }
    }
}

/// 画中画（安卓 250 语义）：叉掉小窗停播并关播放页，点回应用继续播。
final class PiPHelper: NSObject, AVPictureInPictureControllerDelegate {
    private var pip: AVPictureInPictureController? = nil
    private var restoring = false
    private var suppressClose = false
    var onClose: (() -> Void)? = nil

    func attach(layer: AVPlayerLayer) {
        guard pip == nil,
              AVPictureInPictureController.isPictureInPictureSupported() else { return }
        pip = AVPictureInPictureController(playerLayer: layer)
        pip?.delegate = self
        // 同 PlayerVC：回桌面/返回不自动 PiP，只有画中画钮 start() 才进
        // （安卓 enterPip 注释同义）。不显式关，系统默认会在切后台时
        // 自动开小窗，Gy 真机侧滑回桌面自动画中画即此。
        pip?.canStartPictureInPictureAutomaticallyFromInline = false
    }
    func start() -> Bool {
        guard let pip, pip.isPictureInPicturePossible else { return false }
        pip.startPictureInPicture()
        return true
    }
    /// 用户主动退播放页时关掉小窗（停播不留悬浮窗）；这次 stop 不是
    /// 叉小窗，抑制 onClose，避免与退页 dismiss 叠加把详情页也退掉。
    func stopForExit() {
        guard let pip, pip.isPictureInPictureActive else { return }
        suppressClose = true
        pip.stopPictureInPicture()
    }
    func pictureInPictureController(
        _ pictureInPictureController: AVPictureInPictureController,
        restoreUserInterfaceForPictureInPictureStopWithCompletionHandler
        completionHandler: @escaping (Bool) -> Void) {
        restoring = true
        completionHandler(true)
    }
    func pictureInPictureControllerWillStop(
        _ pictureInPictureController: AVPictureInPictureController) {
        let wasRestoring = restoring
        restoring = false
        if suppressClose {
            suppressClose = false
            return
        }
        if !wasRestoring {
            DispatchQueue.main.async { [weak self] in self?.onClose?() }
        }
    }
}

struct PlayerView: View {
    @EnvironmentObject var app: AppState
    @Environment(\.presentationMode) var presentationMode
    let item: Item
    let episodes: [Episode]
    let album: Bool
    let startEpisode: Int
    let resumeSec: Double
    @StateObject private var controller: PlayerController
    @StateObject private var danmakuSettings = DanmakuSettings.shared
    @State private var showControls = true
    @State private var controlsTask: Task<Void, Never>? = nil
    @State private var panel: Panel? = nil
    @State private var bookmarked = false
    @State private var sequel: [Item] = []
    @State private var showSequel = false
    @State private var scrubbing: Double? = nil
    @State private var pipHelper = PiPHelper()
    @State private var dragOffsetY: CGFloat = 0
    @State private var speedLocked = false
    @State private var sequelList = false
    /// 全屏状态机（安卓 fullscreenMode）：全屏钮/返回/背景/方向锁全读它，
    /// 不按屏幕当前横竖猜——手动转横屏不算全屏，退出全屏才回竖屏。
    @State private var fullscreenMode = false
    enum Panel: Equatable { case episodes, speed, danmaku, comments, cast }
    // iPad 融合页（安卓 Pad fusion）专用态
    @State private var fusionRelated: [Item] = []
    /// 融合卡展示用详情（入参 item 稀疏时补拉，如离线包播放）
    @State private var fusionItem: Item? = nil
    @State private var fusionStudio: Actor? = nil
    @State private var fusionDescExpanded = false
    @State private var fusionGroup = 0
    @State private var fusionDownloadMode = false
    @State private var fusionSelected: Set<Int> = []
    @State private var showFusionDownload = false
    @State private var navRelatedItem: Item? = nil
    @State private var navStudio: Actor? = nil
    /// 相关/出品方压栈返回后恢复播放（压栈 onDisappear 已 stop）
    @State private var padResumeOnReturn = false
    /// fusion #backdrop.on 淡入（opacity .6s ease）
    @State private var padBackdropOn = false
    /// Pad 上下滑切集提示牌显隐（拖动中显、松手藏，安卓 padEpisodeHint）
    @State private var padDragHintVisible = false

    /// 呈现方关闭口（刷剧全屏 cover 里播放是栈根，dismiss
    /// 在栈根 no-op，同详情 303；主栈压入为 nil 走 pop）。
    var onClose: (() -> Void)? = nil
    /// 下载播放源（本机离线包/NAS/跨设备分集）：集号→文件地址，
    /// 非空时不走取流、直接播下载文件，其余控件/上下滑/选集与
    /// 详情点播放完全同一套融合播放器（Gy 2026-12-21）。
    var downloadURLs: [Int: URL] = [:]
    var downloadHeaders: [String: String] = [:]

    init(item: Item, episodes: [Episode], album: Bool,
         startEpisode: Int, resumeSec: Double,
         onClose: (() -> Void)? = nil,
         downloadURLs: [Int: URL] = [:],
         downloadHeaders: [String: String] = [:]) {
        self.item = item
        self.episodes = episodes
        self.album = album
        self.startEpisode = startEpisode
        self.resumeSec = resumeSec
        self.onClose = onClose
        self.downloadURLs = downloadURLs
        self.downloadHeaders = downloadHeaders
        _controller = StateObject(wrappedValue: PlayerController(startEpisode: startEpisode))
    }

    private var currentEpisode: Episode {
        episodes.first { $0.number == controller.episode }
            ?? Episode(number: controller.episode, vid: "")
    }
    private var isPublic: Bool { app.source == "hongguo" }

    private var isPortraitVideo: Bool {
        controller.videoSize.width > 0
            && controller.videoSize.height > controller.videoSize.width
    }
    private var isLandscapeVideo: Bool {
        controller.videoSize.width >= controller.videoSize.height
            && controller.videoSize.width > 0
    }
    /// 画面比例（未探到尺寸按安卓 guessFusionAspect 猜：Pad 漫剧
    /// 16:9、其余 9:16；手机形态恒 9:16 不动）
    private var videoAspect: CGFloat {
        let v = controller.videoSize
        guard v.width > 0, v.height > 0 else {
            return PadLayout.isPad && item.isComic
                ? 16.0 / 9.0 : 9.0 / 16.0
        }
        return min(5, max(0.2, v.width / v.height))
    }
    /// 标题栏位置（安卓 layoutTitleBar 手机分支）：竖屏视频黑边够高时标题
    /// 收进画面外黑边贴画面顶，弹幕随之下移；否则顶部叠加。
    private func titleLayout(size: CGSize, safeTop: CGFloat)
        -> (margin: CGFloat, height: CGFloat, danmakuTop: CGFloat) {
        var outside = false
        var videoTop: CGFloat = 0
        if !isLandscapeVideo, size.width > 0, size.height > 0 {
            let aspect = min(0.99, max(0.3, videoAspect))
            let dispH = size.width / aspect
            if dispH < size.height {
                videoTop = (size.height - dispH) / 2
                outside = videoTop >= 40
            }
        }
        if outside {
            let margin = max(videoTop - 34, max(28, safeTop + 2))
            return (margin, 30, margin + 36)
        }
        var margin = max(24, safeTop + 8)
        if size.width > size.height { margin = (margin * 0.5).rounded() }
        return (margin, 70, margin + 58)
    }
    /// 控件条不跨画面/背景边界（安卓 layoutControls）：画面下方空间够就
    /// 整条靠屏幕底部，空间不够整条进画面贴画面底边上 8。
    private func controlsBottomPadding(size: CGSize, safeBottom: CGFloat) -> CGFloat {
        guard size.width > 0, size.height > 0 else { return 16 }
        let dispH = min(size.height, size.width / videoAspect)
        let videoBottom = (size.height + dispH) / 2
        let visualHeight: CGFloat = PadLayout.isPad ? 56 : 52 + 37 // Pad 无进度条、栏高56
        let inBlack = size.height - videoBottom >= visualHeight + 16 + safeBottom + 8
        if inBlack { return safeBottom + 16 }
        // 画面底边距屏幕底 gap，控件底边落在画面内 8 处
        return max(safeBottom + 8, size.height - videoBottom + 8)
    }

    var body: some View {
        let helper = pipHelper
        return GeometryReader { geo in
        let full = CGSize(
            width: geo.size.width + geo.safeAreaInsets.leading + geo.safeAreaInsets.trailing,
            height: geo.size.height + geo.safeAreaInsets.top + geo.safeAreaInsets.bottom)
        if PadLayout.isPad {
            // iPad 融合播放页（左舞台+右详情卡/通栏选集），
            // 全屏在同一棵树里放大舞台，手机形态走下面原样
            padPlayerBody(full: full, safe: geo.safeAreaInsets,
                          helper: helper)
        } else {
        // 背景三态（安卓 updateBackdropVisibility 手机分支）：只有横屏视频
        // 未全屏保留详情同参模糊背景；竖屏视频与横屏全屏一律纯黑。
        let showBackdrop = isLandscapeVideo && !fullscreenMode
        ZStack {
            (showBackdrop ? DetailDark.bg : Color.black).ignoresSafeArea()
            if showBackdrop {
                let bgURLs = app.coverURLs(item)
                if !bgURLs.isEmpty {
                    CachedCoverImage(urls: bgURLs)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .scaleEffect(1.14, anchor: UnitPoint(x: 0.5, y: 0.3))
                        .blur(radius: 16)
                        .saturation(1.4)
                        .brightness(0.05)
                        .overlay(LinearGradient(
                            colors: [T.hex(0x0E0B0A).opacity(0.34),
                                     T.hex(0x0E0B0A).opacity(0.36),
                                     T.hex(0x0E0B0A).opacity(0.42),
                                     T.hex(0x0E0B0A).opacity(0.60)],
                            startPoint: .top, endPoint: .bottom)
                            .ignoresSafeArea())
                        .ignoresSafeArea()
                }
            }
            // 画面恒 FIT 完整显示不裁切（安卓 resizeVideo）；上下滑切集时
            // 媒体层跟手平移，常驻背景不动，预览从底/顶边升起不拼接
            PlayerLayerView(player: controller.player,
                            gravity: .resizeAspect,
                            onLayer: { layer in helper.attach(layer: layer) })
                .ignoresSafeArea()
                .offset(y: dragOffsetY)
            if controller.loading && !controller.hasPlayedOnce && !fullscreenMode {
                // 手机全屏切集间隙纯黑，不垫封面（Gy 2026-12-25）；非全屏首次打开海报垫底（安卓 poster CENTER_CROP），首帧到才撤
                let posterURLs = app.coverURLs(item)
                if !posterURLs.isEmpty {
                    CachedCoverImage(urls: posterURLs)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .clipped()
                        .ignoresSafeArea()
                        .offset(y: dragOffsetY)
                }
            }
            if isPublic {
                DanmakuOverlayView(item: item, episode: currentEpisode,
                                   player: controller.player,
                                   topInset: titleLayout(size: full,
                                                         safeTop: geo.safeAreaInsets.top).danmakuTop,
                                   initialPositionSec: resumeSec,
                                   settings: danmakuSettings)
                    .ignoresSafeArea()
                    .offset(y: dragOffsetY)
                    .allowsHitTesting(false)
            }
            PlayerGestureLayerView(
                player: controller.player, baseRate: controller.rate,
                currentEpisode: controller.episode, episodeCount: episodes.count,
                onToggleControls: { toggleControls() },
                onTogglePlay: { controller.togglePlay(); pokeControls() },
                onStepEpisode: { step($0) },
                onRateLocked: { locked in
                    app.showToast(locked ? "已锁定 2×" : "已恢复 \(rateLabel(controller.rate))")
                },
                previewURLs: app.coverURLs(item),
                videoAspect: videoAspect,
                speedLockedBinding: $speedLocked,
                onVerticalDrag: { offset, animated in
                    if animated {
                        withAnimation(.easeOut(duration: 0.26)) { dragOffsetY = offset }
                    } else {
                        dragOffsetY = offset
                    }
                },
                onHoldStart: { pokeControls() })
                .ignoresSafeArea()
            // 黄色加载圈只在什么都还没出画时显；首帧后切集/缓冲静默加载
            if controller.loading && !controller.hasPlayedOnce {
                ProgressView().tint(T.hex(0xFFD45B)).scaleEffect(1.4)
            }
            if controller.error != nil {
                Button {
                    Task { await play(controller.episode, resume: controller.position) }
                    pokeControls()
                } label: {
                    Text("播放失败，点击重试")
                        .font(.system(size: 14)).foregroundColor(.white)
                        .padding(.horizontal, 16).padding(.vertical, 10)
                        .background(Color.black.opacity(0.8))
                        .clipShape(RoundedRectangle(cornerRadius: 10))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            // 288：删双侧 PlayerEdgeBackView——与 window pan 双
            // 机制同触摸双 pop 退两层。播放页改注册 top 拦截
            // （见下 background），window pan 单机制逐层退：
            // 先关续作/面板，再退上一页，绝不退两层/回桌面。
            if showControls {
                controlsOverlay(size: full, safeTop: geo.safeAreaInsets.top,
                                safeBottom: geo.safeAreaInsets.bottom)
                    .ignoresSafeArea()
            }
            panelOverlay
            if showSequel { sequelOverlay }
        }
        }
        }
                .navigationBarHidden(true)
        .background(TopInterceptInstaller { handleBack() })
        // 播放页系统 pop 恒关：top 拦截先关面板/续作再退页，
        // 系统 pop 会绕过拦截且与自带机制双退
        .edgeSwipeBack(source: "播放", systemPop: false) { handleBack() }
        .defersSystemEdges()
        .onChange(of: panel) { if $0 == nil { pokeControls() } }
        .onChange(of: controller.episode) { ep in
            // 融合选集分组跟当前集走（fusion.js fusionPlayback；
            // 下载选集态不跟，免得勾选时网格跳组）
            if PadLayout.isPad && !fusionDownloadMode {
                if let idx = episodes.firstIndex(
                    where: { $0.number == ep }) {
                    fusionGroup = idx / 24
                }
            }
        }
        .onChange(of: controller.videoSize) { _ in
            // 尺寸探到/切集换横竖后纠正方向锁（安卓 applyFullscreenOrientation
            // 在尺寸变化时同调）：全屏+横屏视频锁横屏，全屏+竖屏视频交还系统。
            if fullscreenMode { applyFullscreenOrientation() }
        }
        .statusBar(hidden: fullscreenMode || (!PadLayout.isPad && !showControls))
        .onAppear {
            // 从续作详情等上层页退回时恢复全屏方向锁
            if fullscreenMode { applyFullscreenOrientation() }
            // iPad 相关/出品方压栈返回：续播压栈前的位置
            if padResumeOnReturn {
                padResumeOnReturn = false
                Task {
                    await play(controller.episode,
                               resume: controller.position)
                }
            }
        }
        .background(
            // iPad 融合相关作品压栈进详情（返回恢复播放，见 onAppear）
            NavigationLink(
                destination: Group {
                    if let navRelatedItem {
                        DetailView(item: navRelatedItem)
                    }
                },
                isActive: Binding(get: { navRelatedItem != nil },
                                  set: { if !$0 { navRelatedItem = nil } })) {
                EmptyView()
            }
            .hidden())
        .background(
            NavigationLink(
                destination: Group {
                    if let navStudio { ActorView(actor: navStudio) }
                },
                isActive: Binding(get: { navStudio != nil },
                                  set: { if !$0 { navStudio = nil } })) {
                EmptyView()
            }
            .hidden())
        .sheet(isPresented: $showFusionDownload,
               onDismiss: {
                   fusionDownloadMode = false
                   fusionSelected = []
               }) {
            DownloadTargetPickerView(
                item: item,
                episodes: episodes.filter {
                    fusionSelected.contains($0.number)
                },
                album: album)
        }
        .task {
            let c = controller
            let close = onClose
            let mode = presentationMode
            pipHelper.onClose = {
                c.pause()
                EdgePopHandler.shared.goBack(
                    source: "PiP关闭", onClose: close,
                    dismiss: { mode.wrappedValue.dismiss() })
            }
            bookmarked = app.isBookmarked(item.id)
            controller.onTick = { pos, dur, force in
                let ep = controller.episode
                Task {
                    await app.recordProgress(item: item, episode: ep,
                                             positionMs: pos * 1000,
                                             durationMs: dur * 1000,
                                             episodeCount: episodes.count,
                                             force: force)
                }
            }
            controller.onEnded = {
                let idx = episodes.firstIndex { $0.number == controller.episode }
                if let idx, idx + 1 < episodes.count {
                    Task { await play(episodes[idx + 1].number, resume: 0) }
                } else {
                    Task {
                        sequel = await app.related(item)
                        if !sequel.isEmpty {
                            sequelList = false
                            showSequel = true
                            showControls = true
                            controlsTask?.cancel()
                        }
                    }
                }
            }
            if PadLayout.isPad {
                // 安卓 fetchFusionDetail：进融合页恒补拉详情下发
                // fusionState（标题/评分/简介/标签以 detail 为准），
                // 不因入参 item 看着齐全就跳过
                Task {
                    if let d = try? await app.detail(item) {
                        fusionItem = d.item
                    }
                }
            }
            if PadLayout.isPad && isPublic {
                // 融合右栏出品方+相关（私密源安卓不拉 extras）
                Task {
                    fusionStudio = await app.cast(item.id)
                        .first { $0.isProducer }
                }
                Task { fusionRelated = await app.related(item) }
            }
            if PadLayout.isPad,
               let idx = episodes.firstIndex(
                   where: { $0.number == startEpisode }) {
                fusionGroup = idx / 24
            }
            await play(startEpisode, resume: resumeSec)
            pokeControls()
        }
        .onDisappear {
            controlsTask?.cancel()
            controller.stop()
            // 退页交还方向：横屏中退回详情先请求转回竖屏再交还默认集，
            // 不把横屏锁带给上一页（安卓 finish 后详情 UNSPECIFIED 同义）。
            if PadLayout.isPad {
                OrientationLock.releaseToDefault()
            } else if UIScreen.main.bounds.width > UIScreen.main.bounds.height {
                OrientationLock.request(.portrait)
                OrientationLock.releaseToDefault(after: 0.6)
            } else {
                OrientationLock.releaseToDefault()
            }
        }
    }

    // MARK: iPad 融合播放页（安卓 Pad fusion.css/fusion.js +
    // PlayerActivity.applyFusionLayout 几何，逐项抄）
    // 恒深底 #0e1116 + 封面重模糊 backdrop；左视频舞台（圆角14）
    // 右详情卡 gap14 padding16；竖屏剧舞台占左栏、右栏整列滚
    // （详情+选集+相关），横屏剧左上视频+右等高卡+下方通栏选集，
    // 窄窗/竖窗 stack（视频上、详情选集下滚）。全屏舞台放大整屏、
    // 右栏撤下，控件清单半屏/全屏见 bottomBar。
    private typealias FusionLayout = (
        mode: String, stage: CGRect, padLeft: CGFloat, padTop: CGFloat,
        availW: CGFloat, availH: CGFloat, gap: CGFloat)

    private func fusionLayout(full: CGSize, safe: EdgeInsets)
        -> FusionLayout {
        let basePad: CGFloat = full.width >= full.height ? 16 : 12
        let padLeft = max(basePad, safe.leading + 8)
        let padRight = max(basePad, safe.trailing + 8)
        let padTop = max(basePad, safe.top + 8)
        let padBottom = max(basePad, safe.bottom + 8)
        let availW = max(200, full.width - padLeft - padRight)
        let availH = max(200, full.height - padTop - padBottom)
        let gap: CGFloat = 14
        let aspect = max(0.3, min(3, videoAspect))
        var mode: String
        var stageW: CGFloat
        var stageH: CGFloat
        var stageX = padLeft
        if full.width < full.height || availW < 560 {
            mode = "stack"
        } else if aspect >= 1.05 {
            mode = "below"
        } else {
            mode = "side"
            if availW - availH * aspect - gap < 330 { mode = "stack" }
        }
        if mode == "below" {
            stageW = min(availW * 0.54, 680)
            stageH = stageW / aspect
            let maxH = availH * 0.62
            if stageH > maxH { stageH = maxH; stageW = stageH * aspect }
        } else if mode == "side" {
            stageH = availH
            stageW = stageH * aspect
        } else {
            stageW = min(availW, 600)
            stageH = stageW / aspect
            let maxH = availH * 0.54
            if stageH > maxH { stageH = maxH; stageW = stageH * aspect }
            stageX = padLeft + (availW - stageW) / 2
        }
        return (mode, CGRect(x: stageX, y: padTop,
                             width: stageW, height: stageH),
                padLeft, padTop, availW, availH, gap)
    }

    private func padPlayerBody(full: CGSize, safe: EdgeInsets,
                               helper: PiPHelper) -> some View {
        let layout = fusionLayout(full: full, safe: safe)
        let stage = fullscreenMode
            ? CGRect(origin: .zero, size: full) : layout.stage
        return ZStack(alignment: .topLeading) {
            (fullscreenMode ? Color.black : PadUI.bg).ignoresSafeArea()
            padBackdrop(full: full)
            if !fullscreenMode {
                fusionColumns(layout: layout)
            }
            padStageView(stage: stage, full: full, safe: safe,
                         helper: helper)
                .frame(width: stage.width, height: stage.height)
                .offset(x: stage.minX, y: stage.minY)
            panelOverlay
            if showSequel { sequelOverlay }
        }
        .frame(width: full.width, height: full.height,
               alignment: .topLeading)
        .ignoresSafeArea()
    }

    /// 融合 backdrop（fusion.css #backdrop）：inset:-40 撑出屏幕
    /// 40 再 blur36 brightness(.42) saturate1.25，封面到后 .6s
    /// 淡入。brightness(.42) 是乘法压暗，SwiftUI brightness(-.58)
    /// 是减法会压成死黑，改黑罩 .58 等效乘 .42。
    /// 全屏竖屏剧走原生 backdrop 段：详情同参 blur16/saturate1.4/
    /// brightness1.05 + scale1.14 + 暗色渐变遮罩；横屏剧全屏纯黑。
    @ViewBuilder
    private func padBackdrop(full: CGSize) -> some View {
        let urls = app.coverURLs(item)
        if !urls.isEmpty && (!fullscreenMode || !isLandscapeVideo) {
            if fullscreenMode {
                CachedCoverImage(urls: urls)
                    .frame(width: full.width, height: full.height)
                    .scaleEffect(1.14)
                    .blur(radius: 16)
                    .saturation(1.4)
                    .brightness(0.05)
                    .overlay(LinearGradient(
                        colors: [T.hex(0x0E0B0A).opacity(0.34),
                                 T.hex(0x0E0B0A).opacity(0.36),
                                 T.hex(0x0E0B0A).opacity(0.42),
                                 T.hex(0x0E0B0A).opacity(0.60)],
                        startPoint: .top, endPoint: .bottom))
                    .clipped()
                    .ignoresSafeArea()
                    .allowsHitTesting(false)
            } else {
                CachedCoverImage(urls: urls)
                    .frame(width: full.width + 80,
                           height: full.height + 80)
                    .blur(radius: 36)
                    .saturation(1.25)
                    .overlay(Color.black.opacity(0.58))
                    .offset(x: -40, y: -40)
                    .opacity(padBackdropOn ? 1 : 0)
                    .ignoresSafeArea()
                    .allowsHitTesting(false)
                    .onAppear {
                        withAnimation(.easeInOut(duration: 0.6)) {
                            padBackdropOn = true
                        }
                    }
            }
        }
    }

    /// 视频舞台：画面/海报垫底/弹幕/手势/控件全收在舞台矩形内，
    /// 上下滑切集媒体层跟手、右栏不动。融合态无标题条（标题在
    /// 右卡里），全屏恢复标题；暂停不放中间大钮。
    private func padStageView(stage: CGRect, full: CGSize,
                              safe: EdgeInsets,
                              helper: PiPHelper) -> some View {
        ZStack {
            Color.black
            PlayerLayerView(player: controller.player,
                            gravity: .resizeAspect,
                            onLayer: { layer in helper.attach(layer: layer) })
                .offset(y: dragOffsetY)
            if controller.loading && !controller.hasPlayedOnce {
                let posterURLs = app.coverURLs(item)
                if !posterURLs.isEmpty {
                    CachedCoverImage(urls: posterURLs)
                        .frame(width: stage.width, height: stage.height)
                        .clipped()
                        .offset(y: dragOffsetY)
                }
            }
            if isPublic {
                DanmakuOverlayView(item: item, episode: currentEpisode,
                                   player: controller.player,
                                   topInset: 12,
                                   initialPositionSec: resumeSec,
                                   settings: danmakuSettings)
                    .offset(y: dragOffsetY)
                    .allowsHitTesting(false)
            }
            PlayerGestureLayerView(
                player: controller.player, baseRate: controller.rate,
                currentEpisode: controller.episode,
                episodeCount: episodes.count,
                onToggleControls: { toggleControls() },
                onTogglePlay: { controller.togglePlay(); pokeControls() },
                onStepEpisode: { step($0) },
                onRateLocked: { locked in
                    app.showToast(locked ? "已锁定 2×"
                                  : "已恢复 \(rateLabel(controller.rate))")
                },
                previewURLs: app.coverURLs(item),
                videoAspect: videoAspect,
                speedLockedBinding: $speedLocked,
                onVerticalDrag: { offset, animated in
                    // 安卓 padEpisodeHint：拖动中显、ACTION_UP 藏
                    // （animated=true 即松手后的归位/切集动画）
                    padDragHintVisible = !animated && offset != 0
                    if animated {
                        withAnimation(.easeOut(duration: 0.26)) {
                            dragOffsetY = offset
                        }
                    } else {
                        dragOffsetY = offset
                    }
                },
                onHoldStart: { pokeControls() })
            if padDragHintVisible && dragOffsetY != 0 {
                padEpisodeHint(stageHeight: stage.height)
            }
            if controller.loading && !controller.hasPlayedOnce {
                ProgressView().tint(T.hex(0xFFD45B)).scaleEffect(1.4)
            }
            if controller.error != nil {
                Button {
                    Task {
                        await play(controller.episode,
                                   resume: controller.position)
                    }
                    pokeControls()
                } label: {
                    Text("播放失败，点击重试")
                        .font(.system(size: 14)).foregroundColor(.white)
                        .padding(.horizontal, 16).padding(.vertical, 10)
                        .background(Color.black.opacity(0.8))
                        .clipShape(RoundedRectangle(cornerRadius: 10))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            if showControls {
                VStack(spacing: 0) {
                    if fullscreenMode {
                        // 全屏标题（安卓 titleBar + layoutTitleBar Pad
                        // 分支）：栏高70、padding 18/12/16/10、标题
                        // 左距12（文字 x=30）、16粗单行；topMargin
                        // max(24, 安全区+8)，横屏全屏减半
                        HStack(spacing: 0) {
                            Text("\(item.title) · 第 \(controller.episode) 集")
                                .font(.system(size: 16, weight: .bold))
                                .lineLimit(1)
                                .padding(.leading, 12)
                            Spacer()
                        }
                        .foregroundColor(.white)
                        .shadow(color: .black.opacity(0.8), radius: 3, y: 1)
                        .padding(.leading, 18).padding(.trailing, 16)
                        .frame(height: 70)
                        .padding(.top, max(24, safe.top + 8) * 0.5)
                    }
                    Spacer()
                    // 安卓 layoutControls：胶囊底距 = 导航 inset+8
                    // （融合态舞台不在屏底也照加，截图胶囊悬在舞台
                    // 底边上方约28 即此），iOS 对应 safe.bottom+8
                    bottomBar(size: stage.size, safeBottom: safe.bottom)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                // 安卓 Pad 控件显隐 alpha 180ms 淡入淡出，无迷你进度条
                .transition(.opacity)
            }
        }
        .clipShape(RoundedRectangle(
            cornerRadius: fullscreenMode ? 0 : 14))
    }

    /// Pad 上下滑切集提示牌（安卓 padEpisodeHint）：舞台顶 84
    /// 居中、14 粗白字、底 #CC16191B 圆角10、padding 16/9；
    /// 过阈值 max(76, 舞台高12%) 前「继续滑动」、过后「松手切到」，
    /// 到头说已经是第一/最后一集。候选集按集列表顺序取相邻集。
    private func padEpisodeHint(stageHeight: CGFloat) -> some View {
        let direction = dragOffsetY < 0 ? 1 : -1
        let armed = abs(dragOffsetY) > max(76, stageHeight * 0.12)
        let idx = episodes.firstIndex {
            $0.number == controller.episode
        }
        let candidate = idx.flatMap {
            episodes.indices.contains($0 + direction)
                ? episodes[$0 + direction] : nil
        }
        let hint: String
        if let candidate {
            hint = (armed ? "松手切到第 " : "继续滑动切到第 ")
                + "\(candidate.number) 集"
        } else {
            hint = direction > 0 ? "已经是最后一集" : "已经是第一集"
        }
        return VStack(spacing: 0) {
            Text(hint)
                .font(.system(size: 14, weight: .bold))
                .foregroundColor(.white)
                .padding(.horizontal, 16).padding(.vertical, 9)
                .background(Color(red: 22 / 255, green: 25 / 255,
                                  blue: 27 / 255).opacity(0.8))
                .clipShape(RoundedRectangle(cornerRadius: 10))
            Spacer()
        }
        .padding(.top, 84)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .allowsHitTesting(false)
    }

    @ViewBuilder
    private func fusionColumns(layout: FusionLayout) -> some View {
        let stage = layout.stage
        let gap = layout.gap
        if layout.mode == "side" {
            // 竖屏剧（fusion.css side + placeBelow）：#below 移进
            // #side 整列滚动，详情卡与选集间隔 gap
            let colW = layout.availW - stage.width - gap
            ScrollViewReader { proxy in
                ScrollView(showsIndicators: false) {
                    VStack(alignment: .leading, spacing: gap) {
                        fusionDetailCard(cardWidth: colW)
                        fusionBelow(minCell: 54)
                    }
                    .frame(width: colW)
                }
                .onChange(of: fusionDownloadMode) { on in
                    // fusion.js download: scrollIntoView nearest
                    if on {
                        withAnimation {
                            proxy.scrollTo("fusionEpisodes")
                        }
                    }
                }
            }
            .frame(width: colW, height: layout.availH)
            .offset(x: layout.padLeft + stage.width + gap,
                    y: layout.padTop)
        } else if layout.mode == "below" {
            // 横屏剧（fusion.css below）：右卡 height:100% 与舞台
            // 等高、卡内滚动（卡框不动），下方 #below 通栏滚动
            let colW = layout.availW - stage.width - gap
            fusionDetailCard(cardWidth: colW,
                             fixedHeight: stage.height)
                .frame(width: colW, height: stage.height)
                .offset(x: layout.padLeft + stage.width + gap,
                        y: layout.padTop)
            ScrollViewReader { proxy in
                ScrollView(showsIndicators: false) {
                    fusionBelow(minCell: 64)
                        .frame(width: layout.availW)
                }
                .onChange(of: fusionDownloadMode) { on in
                    if on {
                        withAnimation {
                            proxy.scrollTo("fusionEpisodes")
                        }
                    }
                }
            }
            .frame(width: layout.availW,
                   height: layout.availH - stage.height - gap)
            .offset(x: layout.padLeft,
                    y: layout.padTop + stage.height + gap)
        } else {
            // stack：视频在上居中，详情+选集+相关在下整列滚
            ScrollViewReader { proxy in
                ScrollView(showsIndicators: false) {
                    VStack(alignment: .leading, spacing: gap) {
                        fusionDetailCard(cardWidth: layout.availW)
                        fusionBelow(minCell: 54)
                    }
                    .frame(width: layout.availW)
                }
                .onChange(of: fusionDownloadMode) { on in
                    if on {
                        withAnimation {
                            proxy.scrollTo("fusionEpisodes")
                        }
                    }
                }
            }
            .frame(width: layout.availW,
                   height: layout.availH - stage.height - gap)
            .offset(x: layout.padLeft,
                    y: layout.padTop + stage.height + gap)
        }
    }

    private var fusionDisplayItem: Item { fusionItem ?? item }
    /// fusion.js detailMeta：评分 · episodeLabel（无则共N集）· year。
    /// iOS Item.badge 已合并 badge/episodeLabel；year 字段模型未收，
    /// 这一段在 iOS 无数据源（其余逐字）。
    private var fusionMeta: String {
        var parts: [String] = []
        if !fusionDisplayItem.score.isEmpty {
            parts.append("评分 \(fusionDisplayItem.score)")
        }
        if !fusionDisplayItem.badge.isEmpty {
            parts.append(fusionDisplayItem.badge)
        } else if !episodes.isEmpty {
            parts.append("共 \(episodes.count) 集")
        }
        return parts.joined(separator: " · ")
    }

    /// 右详情卡（fusion.js renderDetail + fusion.css .card/
    /// .detail-* 逐段）：below 时卡 height:100% 等高舞台、卡内
    /// 滚动；side/stack 卡自然高随右栏整列滚。行高按 body
    /// 14/1.55 行盒定高（now-chip28/studio30/action49 等），
    /// SwiftUI 默认行高偏矮不定高会整卡缩一截。
    @ViewBuilder
    private func fusionDetailCard(cardWidth: CGFloat,
                                  fixedHeight: CGFloat = 0)
        -> some View {
        if fixedHeight > 0 {
            ScrollView(showsIndicators: false) {
                fusionDetailContent(cardWidth: cardWidth)
                    .padding(18)
                    .frame(width: cardWidth, alignment: .topLeading)
            }
            .frame(width: cardWidth, height: fixedHeight)
            .background(PadUI.fusionCard)
            .clipShape(RoundedRectangle(cornerRadius: 16))
            .overlay(RoundedRectangle(cornerRadius: 16)
                .stroke(PadUI.fusionBorder, lineWidth: 1))
        } else {
            fusionDetailContent(cardWidth: cardWidth)
                .padding(18)
                .frame(width: cardWidth, alignment: .topLeading)
                .background(PadUI.fusionCard)
                .clipShape(RoundedRectangle(cornerRadius: 16))
                .overlay(RoundedRectangle(cornerRadius: 16)
                    .stroke(PadUI.fusionBorder, lineWidth: 1))
        }
    }

    private func fusionDetailContent(cardWidth: CGFloat) -> some View {
        let display = fusionDisplayItem
        let title = display.title.isEmpty ? "影片" : display.title
        // fusion.js coverCandidates：item.cover（列表可靠封面）优先，
        // detail.cover 兜底；首字占位用 detail 标题
        var posterItem = item.cover.isEmpty ? display : item
        posterItem.title = title
        return VStack(alignment: .leading, spacing: 0) {
            // .detail-topbar > .now-chip（margin-bottom14）
            Text("第 \(controller.episode) 集")
                .font(.system(size: 13, weight: .semibold))
                .foregroundColor(PadUI.gold)
                .padding(.horizontal, 12)
                .frame(height: 28)
                .overlay(Capsule().stroke(PadUI.gold.opacity(0.45),
                                          lineWidth: 1))
                .padding(.bottom, 14)
            // .detail-head gap16：海报118 3:4 圆角12 + .detail-info
            HStack(alignment: .top, spacing: 16) {
                PadPoster(item: posterItem, radius: 12,
                          fusionStyle: true)
                    .frame(width: 118)
                VStack(alignment: .leading, spacing: 0) {
                    // .detail-title margin2/6 24/1.3/700
                    Text(title)
                        .font(.system(size: 24, weight: .bold))
                        .foregroundColor(PadUI.fusionText)
                        .lineSpacing(2.6)
                        .padding(.top, 2).padding(.bottom, 6)
                    // .detail-meta margin-bottom10 13.5 muted
                    if !fusionMeta.isEmpty {
                        Text(fusionMeta)
                            .font(.system(size: 13.5))
                            .foregroundColor(PadUI.fusionMuted)
                            .frame(height: 21, alignment: .leading)
                            .padding(.bottom, 10)
                    }
                    // .studio-chip：可点带 ›、不可点纯胶囊
                    if let studio = fusionStudio, !studio.name.isEmpty {
                        let clickable = !studio.uid.isEmpty
                            || !studio.encId.isEmpty
                        Button {
                            if clickable {
                                padResumeOnReturn = true
                                navStudio = studio
                            }
                        } label: {
                            Text("出品方 · \(studio.name)\(clickable ? " ›" : "")")
                                .font(.system(size: 13))
                                .foregroundColor(PadUI.gold)
                                .lineLimit(1)
                                .padding(.horizontal, 12)
                                .frame(height: 30)
                                .background(PadUI.gold.opacity(0.08))
                                .clipShape(Capsule())
                                .overlay(Capsule().stroke(
                                    PadUI.gold.opacity(0.55), lineWidth: 1))
                                .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(!clickable)
                        .padding(.bottom, 10)
                    }
                    // .tag-row gap8 margin-bottom10，标签前6不可点
                    let tags = Array(display.tags.prefix(6))
                    if !tags.isEmpty {
                        PadTagFlow(tags: tags, clickable: false)
                            .padding(.bottom, 10)
                    }
                    // .detail-desc 13.5 行高1.55，>140字钳4行+展开
                    let desc = display.description
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    if !desc.isEmpty {
                        let longDesc = desc.count > 140
                        Text(desc)
                            .font(.system(size: 13.5))
                            .foregroundColor(T.hex(0xC6CDD8))
                            .lineSpacing(4.6)
                            .lineLimit(longDesc && !fusionDescExpanded
                                       ? 4 : nil)
                        if longDesc {
                            // .desc-toggle padding 4/0/0 13 teal
                            Button {
                                fusionDescExpanded.toggle()
                            } label: {
                                Text(fusionDescExpanded
                                     ? "收起简介" : "展开简介")
                                    .font(.system(size: 13))
                                    .foregroundColor(PadUI.teal)
                                    .frame(height: 24,
                                           alignment: .bottomLeading)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            // .detail-actions margin-top16 gap12 flex-wrap，
            // .action-btn flex:1 1 120px（窄卡自动换行均分）
            fusionActions(cardWidth: cardWidth)
                .padding(.top, 16)
        }
    }

    /// 操作行（fusion.js publicActions：私密源只有下载/收藏两钮，
    /// 评论/弹幕不渲染；安卓桥 toast 文案逐字）
    @ViewBuilder
    private func fusionActions(cardWidth: CGFloat) -> some View {
        let count = isPublic ? 4 : 2
        let inner = max(0, cardWidth - 36)
        let perRow = max(1, min(count, Int((inner + 12) / 132)))
        let rows = stride(from: 0, to: count, by: perRow).map {
            Array($0..<min($0 + perRow, count))
        }
        VStack(spacing: 12) {
            ForEach(rows, id: \.first) { row in
                HStack(spacing: 12) {
                    ForEach(row, id: \.self) { idx in
                        fusionActionButton(at: idx)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func fusionActionButton(at idx: Int) -> some View {
        switch idx {
        case 0:
            fusionActionButton(
                fusionDownloadMode ? "取消下载" : "下载",
                isTealOn: fusionDownloadMode,
                disabled: episodes.isEmpty) {
                fusionDownloadMode.toggle()
                if !fusionDownloadMode { fusionSelected = [] }
            }
        case 1:
            fusionActionButton(bookmarked ? "★ 已收藏" : "☆ 收藏",
                               isGoldOn: bookmarked) {
                Task {
                    bookmarked = await app.toggleBookmark(item)
                    app.showToast(bookmarked
                        ? "已加入收藏" : "已取消收藏")
                }
            }
        case 2:
            fusionActionButton("评论") {
                if currentEpisode.vid.isEmpty {
                    app.showToast("这一集没有评论")
                } else {
                    panel = .comments
                }
            }
        default:
            fusionActionButton(
                danmakuSettings.enabled ? "弹幕开" : "弹幕关",
                isTealOn: danmakuSettings.enabled) {
                danmakuSettings.enabled.toggle()
                app.showToast(danmakuSettings.enabled
                    ? "弹幕已开" : "弹幕已关")
            }
        }
    }

    private func fusionActionButton(_ text: String,
                                    isGoldOn: Bool = false,
                                    isTealOn: Bool = false,
                                    disabled: Bool = false,
                                    action: @escaping () -> Void)
        -> some View {
        Button(action: action) {
            // .action-btn padding12/10 15px 行高1.55 => 高49
            Text(text)
                .font(.system(size: 15))
                .foregroundColor(isGoldOn ? PadUI.gold
                                 : isTealOn ? PadUI.teal
                                 : PadUI.fusionText)
                .lineLimit(1)
                .padding(.horizontal, 10)
                .frame(maxWidth: .infinity)
                .frame(height: 49)
                .background(Color.white.opacity(0.05))
                .clipShape(RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).stroke(
                    isGoldOn ? PadUI.gold.opacity(0.55)
                    : isTealOn ? PadUI.teal.opacity(0.55)
                    : PadUI.fusionBorder, lineWidth: 1))
                .contentShape(Rectangle())
        }
        .buttonStyle(FusionActiveStyle(radius: 12))
        .disabled(disabled)
        .opacity(disabled ? 0.45 : 1)
    }

    /// 选集卡+相关（fusion.js renderBelow）：24 集/组、格
    /// auto-fill minmax(64 below|54 side/stack,1fr) gap10
    /// （列数由卡宽算，截图 16/11 列是该宽度的结果不写死）、
    /// 当前集金；相关 auto-fill minmax(128,1fr) gap14 无角标。
    @ViewBuilder
    private func fusionBelow(minCell: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            if !episodes.isEmpty {
                fusionEpisodesCard(minCell: minCell)
                    .id("fusionEpisodes")
            }
            if !fusionRelated.isEmpty {
                // .related-title margin20/2/12 19px 行高1.55
                Text("相关作品")
                    .font(.system(size: 19, weight: .bold))
                    .foregroundColor(PadUI.fusionText)
                    .frame(height: 29, alignment: .leading)
                    .padding(.top, 20).padding(.bottom, 12)
                    .padding(.horizontal, 2)
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 128),
                                             spacing: 14)],
                          spacing: 14) {
                    ForEach(fusionRelated) { rel in
                        Button {
                            // fusion.js related click toast 逐字
                            app.showToast(
                                "正在打开《\(rel.title.isEmpty ? "影片" : rel.title)》…")
                            padResumeOnReturn = true
                            navRelatedItem = rel
                        } label: {
                            PadFilmCard(item: rel)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }

    private func fusionEpisodesCard(minCell: CGFloat) -> some View {
        let pageSize = 24
        let groupCount = max(1, (episodes.count + pageSize - 1) / pageSize)
        let activeGroup = min(max(fusionGroup, 0), groupCount - 1)
        let start = activeGroup * pageSize
        let visible = Array(episodes[
            start..<min(start + pageSize, episodes.count)])
        return VStack(alignment: .leading, spacing: 0) {
            // .sec-head gap14 margin-bottom14；h2 19px，
            // .sec-count 13 muted 靠右（margin-left:auto）
            HStack(spacing: 14) {
                Text("选集")
                    .font(.system(size: 19, weight: .bold))
                    .foregroundColor(PadUI.fusionText)
                    .frame(height: 29, alignment: .leading)
                if groupCount > 1 {
                    Menu {
                        ForEach(0..<groupCount, id: \.self) { g in
                            let from = episodes[g * pageSize].number
                            let to = episodes[min(episodes.count,
                                                  (g + 1) * pageSize) - 1]
                                .number
                            Button("第 \(from)–\(to) 集") {
                                fusionGroup = g
                            }
                        }
                    } label: {
                        HStack(spacing: 6) {
                            Text("第 \(visible.first?.number ?? 1)–\(visible.last?.number ?? 1) 集")
                            Image(systemName: "chevron.down")
                                .font(.system(size: 10, weight: .bold))
                        }
                        // select padding6/26/6/12 13.5px => 高35，
                        // 右侧 26 是原生下拉箭头区
                        .font(.system(size: 13.5))
                        .foregroundColor(PadUI.fusionText)
                        .padding(.leading, 12).padding(.trailing, 12)
                        .frame(height: 35)
                        .background(Color.white.opacity(0.06))
                        .clipShape(RoundedRectangle(cornerRadius: 9))
                        .overlay(RoundedRectangle(cornerRadius: 9)
                            .stroke(PadUI.fusionBorder, lineWidth: 1))
                        .contentShape(Rectangle())
                    }
                }
                Spacer()
                Text(fusionDownloadMode
                     ? "已选 \(fusionSelected.count) / \(episodes.count) 集"
                     : "共 \(episodes.count) 集")
                    .font(.system(size: 13))
                    .foregroundColor(PadUI.fusionMuted)
            }
            .padding(.bottom, 14)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: minCell),
                                         spacing: 10)],
                      spacing: 10) {
                ForEach(visible) { ep in
                    let checked = fusionDownloadMode
                        && fusionSelected.contains(ep.number)
                    let isCurrent = !fusionDownloadMode
                        && ep.number == controller.episode
                    Button {
                        if fusionDownloadMode {
                            if checked {
                                fusionSelected.remove(ep.number)
                            } else {
                                fusionSelected.insert(ep.number)
                            }
                        } else if ep.number == controller.episode {
                            // FusionHost.playEpisode：点当前集不重播
                            app.showToast(
                                "正在播放第 \(ep.number) 集")
                        } else {
                            Task { await play(ep.number, resume: 0) }
                        }
                    } label: {
                        Text(checked ? "✓ \(ep.number)" : "\(ep.number)")
                            .font(.system(size: 15,
                                          weight: (isCurrent || checked)
                                          ? .bold : .regular))
                            .foregroundColor(
                                checked ? T.hex(0x06231F)
                                : isCurrent ? PadUI.gold
                                : PadUI.fusionText)
                            // .ep-btn padding11/0 15px 行高1.55 => 高47
                            .frame(maxWidth: .infinity)
                            .frame(height: 47)
                            .background(
                                checked ? PadUI.teal
                                : isCurrent ? PadUI.gold.opacity(0.10)
                                : Color.white.opacity(0.03))
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                            .overlay(RoundedRectangle(cornerRadius: 10)
                                .stroke(
                                    checked ? PadUI.teal
                                    : isCurrent ? PadUI.gold
                                    : PadUI.fusionBorder, lineWidth: 1))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(FusionActiveStyle(radius: 10))
                }
            }
            if fusionDownloadMode {
                fusionDownloadBar.padding(.top, 14)
            }
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PadUI.fusionCard)
        .clipShape(RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16)
            .stroke(PadUI.fusionBorder, lineWidth: 1))
    }

    /// 融合下载条（fusion.css .download-bar margin-top14
    /// padding12/14 gap12，.dl-btn padding9/16 14px=>高42，
    /// 取消钮 margin-left:auto）：全选/计数/取消/开始。
    /// CSS position:sticky bottom:0，SwiftUI ScrollView 无等价
    /// sticky（进选集态已 scrollTo 选集卡定位），条在卡内流式。
    /// 开始后走 iOS 目标选择 sheet（本机/NAS/设备/远程），
    /// 与安卓直调下载的文案差异保留。
    private var fusionDownloadBar: some View {
        let allSelected = fusionSelected.count == episodes.count
        return HStack(spacing: 12) {
            Button {
                fusionSelected = allSelected
                    ? [] : Set(episodes.map { $0.number })
            } label: {
                Text(allSelected ? "取消全选" : "全选全部集")
                    .font(.system(size: 14))
                    .foregroundColor(PadUI.fusionText)
                    .padding(.horizontal, 16)
                    .frame(height: 42)
                    .background(Color.white.opacity(0.05))
                    .clipShape(RoundedRectangle(cornerRadius: 10))
                    .overlay(RoundedRectangle(cornerRadius: 10)
                        .stroke(PadUI.fusionBorder, lineWidth: 1))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            Text("已选 \(fusionSelected.count) 集")
                .font(.system(size: 13.5))
                .foregroundColor(PadUI.fusionMuted)
            Spacer()
            Button {
                fusionDownloadMode = false
                fusionSelected = []
            } label: {
                Text("取消")
                    .font(.system(size: 14))
                    .foregroundColor(PadUI.fusionText)
                    .padding(.horizontal, 16)
                    .frame(height: 42)
                    .background(Color.white.opacity(0.05))
                    .clipShape(RoundedRectangle(cornerRadius: 10))
                    .overlay(RoundedRectangle(cornerRadius: 10)
                        .stroke(PadUI.fusionBorder, lineWidth: 1))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            Button { showFusionDownload = true } label: {
                Text("开始下载（\(fusionSelected.count) 集）")
                    .font(.system(size: 14, weight: .bold))
                    .foregroundColor(T.hex(0x06231F))
                    .padding(.horizontal, 16)
                    .frame(height: 42)
                    .background(PadUI.teal)
                    .clipShape(RoundedRectangle(cornerRadius: 10))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(fusionSelected.isEmpty)
            .opacity(fusionSelected.isEmpty ? 0.45 : 1)
        }
        .padding(.horizontal, 14).padding(.vertical, 12)
        .background(Color(red: 16 / 255, green: 21 / 255,
                          blue: 28 / 255).opacity(0.96))
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12)
            .stroke(PadUI.fusionBorder, lineWidth: 1))
    }

    // MARK: 控件层（安卓 PlayerActivity 手机形态）
    private func controlsOverlay(size: CGSize, safeTop: CGFloat,
                                 safeBottom: CGFloat) -> some View {
        let title = titleLayout(size: size, safeTop: safeTop)
        return VStack(spacing: 0) {
            // 顶栏：左上返回钮 + 单行「剧名 · 第N集」16粗。
            // HIG：手势只能补充、不能替代可见导航——iOS 没有安卓的
            // 系统返回，隐藏导航栏时左缘 pop 又不可靠，非全屏与全屏
            // 都必须有可见返回钮（44pt 命中区，安全区内）。
            // 竖屏视频黑边够高时收进黑边（titleLayout），不压画面
            HStack(spacing: 2) {
                // Pad 无返回钮，侧滑逐层退（播放页 top 拦截已挂）
                if !PadLayout.isPad {
                Button { exitPlayer() } label: {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 19, weight: .semibold))
                        .frame(width: 52, height: 52)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("返回上一页")
                }
                Text("\(item.title) · 第 \(controller.episode) 集")
                    .font(.system(size: 16, weight: .bold))
                    .lineLimit(1)
                Spacer()
            }
            .foregroundColor(.white)
            .shadow(color: .black.opacity(0.8), radius: 3, y: 1)
            .padding(.leading, 4).padding(.trailing, 16)
            .frame(height: title.height, alignment: .center)
            .padding(.top, title.margin)
            Spacer()
            // Pad 暂停不放中间大钮（融合页规格），只底栏播放/暂停
            if !PadLayout.isPad && !controller.playing && !controller.loading {
                Button { controller.togglePlay(); pokeControls() } label: {
                    Image("player_play")
                        .resizable().scaledToFit()
                        .frame(width: 46, height: 46)
                        .frame(width: 62, height: 62)
                        .background(Color.black.opacity(0.66))
                        .clipShape(Circle())
                        .overlay(Circle().stroke(Color.white.opacity(0.6), lineWidth: 1))
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                Spacer()
            }
            bottomBar(size: size, safeBottom: safeBottom)
        }
    }

    private func bottomBar(size: CGSize, safeBottom: CGFloat) -> some View {
        return VStack(spacing: 0) {
            // 纯图标胶囊（0x66292720 / 圆角26 / 描边 #796D53），无全宽渐变带；
            // 槽 37、倍速槽 64、图标 31，按钮少了整条居中收短
            HStack(spacing: 0) {
                barIcon(controller.playing ? "player_pause" : "player_play") {
                    controller.togglePlay()
                }
                // Pad 控件清单（Gy 定版）：半屏只留播放/暂停、投屏、
                // 画中画（+最右全屏钮）；全屏再加选集、评论、弹幕。
                // 无进度条/上下集/音量/倍速槽——左右滑控进度、
                // 上下滑切集（手势层已有）。手机清单原样。
                if !PadLayout.isPad || fullscreenMode {
                barIcon("player_episodes") {
                    if episodes.isEmpty {
                        app.showToast("当前作品没有选集")
                    } else {
                        panel = panel == .episodes ? nil : .episodes
                    }
                }
                }
                if !PadLayout.isPad {
                // 长按锁定 2× 时倍速槽显 2 图 + 「锁」小字（安卓 applyPlaybackSpeed）
                ZStack {
                    if speedLocked {
                        barIcon("player_speed_2", wide: true) {
                            panel = panel == .speed ? nil : .speed
                        }
                        Text("锁").font(.system(size: 10, weight: .bold))
                            .foregroundColor(.white)
                            .offset(y: 14)
                            .allowsHitTesting(false)
                    } else if let speedIcon = speedIconName {
                        barIcon(speedIcon, wide: true) { panel = panel == .speed ? nil : .speed }
                    } else {
                        barText(rateText) { panel = panel == .speed ? nil : .speed }
                    }
                }
                }
                if !PadLayout.isPad || fullscreenMode {
                // 弹幕/评论钮常驻（私密源也占位）：评论无 vid 点了 toast 不开抽屉
                barIcon(danmakuSettings.enabled ? "player_danmaku_on" : "player_danmaku_off") {
                    panel = panel == .danmaku ? nil : .danmaku
                }
                barIcon("player_comment") {
                    if !isPublic || currentEpisode.vid.isEmpty {
                        app.showToast("这一集没有评论")
                    } else {
                        panel = panel == .comments ? nil : .comments
                    }
                }
                }
                // 投屏钮常驻：私密源点了 toast，不开面板
                barIcon("player_cast") {
                    if isPublic {
                        panel = panel == .cast ? nil : .cast
                    } else {
                        app.showToast("私密内容暂不支持投屏，切回公开内容再试")
                    }
                }
                barIcon("player_pip") {
                    if !pipHelper.start() { app.showToast("画中画暂不可用") }
                }
                // 竖屏视频藏全屏钮（安卓 fullscreenMode || videoLandscape；
                // 尺寸未探到先保留，探到竖屏再藏；已全屏留退出钮）。
                // Pad 恒横屏、全屏钮常驻最右（切半屏/全屏控件清单）
                if PadLayout.isPad || fullscreenMode || !isPortraitVideo {
                    barIcon(fullscreenMode ? "player_shrink" : "player_fullscreen") {
                        setFullscreen(!fullscreenMode)
                    }
                }
            }
            .padding(.horizontal, 8)
            .frame(height: PadLayout.isPad ? 56 : 52)
            .background(T.hex(0x292720).opacity(0.4))
            .clipShape(Capsule())
            .overlay(Capsule().stroke(T.hex(0x796D53), lineWidth: 1))
            // 安卓 buttons elevation12（Pad 圆角28=栏高56/2 同胶囊）；
            // 手机形态不动，只给 Pad 加影
            .shadow(color: PadLayout.isPad
                    ? Color.black.opacity(0.35) : Color.clear,
                    radius: PadLayout.isPad ? 12 : 0,
                    y: PadLayout.isPad ? 6 : 0)
            if !PadLayout.isPad { progressRow }
        }
        .padding(.horizontal, 15)
        .padding(.bottom, controlsBottomPadding(size: size, safeBottom: safeBottom))
    }

    /// 通栏弹性进度（自绘小 thumb 黄 #FFD45B）+ 时间 78 靠右，格式 0:00
    private var progressRow: some View {
        HStack(spacing: 10) {
            GeometryReader { geo in
                let fraction = progressFraction(scrubbing ?? controller.position)
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.white.opacity(0.25)).frame(height: 4)
                    Capsule().fill(T.hex(0xFFD45B))
                        .frame(width: max(4, geo.size.width * fraction), height: 4)
                    Circle().fill(T.hex(0xFFD45B))
                        .frame(width: 12, height: 12)
                        .offset(x: min(max(0, geo.size.width * fraction - 6),
                                       max(0, geo.size.width - 12)))
                }
                .frame(height: 37)
                .contentShape(Rectangle())
                .gesture(DragGesture(minimumDistance: 0)
                    .onChanged { value in
                        guard controller.duration > 0, geo.size.width > 0 else { return }
                        let f = min(1, max(0, value.location.x / geo.size.width))
                        scrubbing = Double(f) * controller.duration
                    }
                    .onEnded { _ in
                        if let target = scrubbing {
                            controller.seek(to: target)
                            scrubbing = nil
                            pokeControls()
                        }
                    })
            }
            .frame(height: 37)
            Text("\(timeText(scrubbing ?? controller.position)) / \(timeText(controller.duration))")
                .font(.system(size: 11)).foregroundColor(.white)
                .shadow(color: .black.opacity(0.8), radius: 2, y: 1)
                .frame(width: 78, alignment: .trailing)
        }
        .frame(height: 37)
        .overlay(alignment: .bottomLeading) {
            // 拖进度预览气泡（安卓 buildSeekPreview 手机形态 136x105，
            // 只显目标时间；抽帧预览待 AVAssetImageGenerator 接入，先占位文案）
            if let scrubbing {
                GeometryReader { outer in
                    let fraction = progressFraction(scrubbing)
                    VStack(spacing: 0) {
                        ZStack {
                            T.hex(0x151719)
                            Text("暂无法预览").font(.system(size: 11))
                                .foregroundColor(T.hex(0xD4D0C6))
                        }
                        Text(timeText(scrubbing))
                            .font(.system(size: 12)).foregroundColor(.white)
                            .frame(height: 22)
                    }
                    .padding(.horizontal, 5).padding(.top, 5).padding(.bottom, 3)
                    .frame(width: 136, height: 105)
                    .background(T.hex(0x222528).opacity(0.95))
                    .clipShape(RoundedRectangle(cornerRadius: 11))
                    .overlay(RoundedRectangle(cornerRadius: 11)
                        .stroke(T.hex(0x8D7A4E), lineWidth: 1))
                    .offset(x: min(max(0, outer.size.width * fraction - 68),
                                   max(0, outer.size.width - 136)),
                            y: -117)
                }
                .allowsHitTesting(false)
            }
        }
    }

    private func progressFraction(_ position: Double) -> CGFloat {
        guard controller.duration > 0 else { return 0 }
        return CGFloat(min(1, max(0, position / controller.duration)))
    }

    private func barText(_ text: String, action: @escaping () -> Void) -> some View {
        Button {
            action(); pokeControls()
        } label: {
            Text(text).font(.system(size: 15, weight: .bold))
                .foregroundColor(.white)
                .frame(width: 64, height: 52)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func barIcon(_ name: String, wide: Bool = false, action: @escaping () -> Void) -> some View {
        // Pad 槽 52、图标 32（安卓 padMode 槽52/内距10）、栏高 56；
        // 手机槽 37/图标31/栏高52 原样
        let slot: CGFloat = PadLayout.isPad ? 52 : 37
        let icon: CGFloat = PadLayout.isPad ? 32 : 31
        return Button {
            action(); pokeControls()
        } label: {
            Image(name)
                .resizable().scaledToFit()
                .frame(width: wide ? 64 : icon, height: wide ? 24 : icon)
                .frame(width: wide ? 64 : slot,
                       height: PadLayout.isPad ? 56 : 52)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
    /// 倍速状态图（七档同字体同字高）；包外档位走文字兜底
    private var speedIconName: String? {
        switch controller.rate {
        case 0.5: return "player_speed_0_5"
        case 0.75: return "player_speed_0_75"
        case 1.0: return "player_speed_1"
        case 1.25: return "player_speed_1_25"
        case 1.5: return "player_speed_1_5"
        case 2.0: return "player_speed_2"
        case 3.0: return "player_speed_3"
        default: return nil
        }
    }
    // MARK: 面板（选集/倍速/弹幕/评论/投屏，关面板统一 onChange 补 pokeControls）
    @ViewBuilder
    private var panelOverlay: some View {
        switch panel {
        case .episodes:
            // 右下 286 宽、4 列格 52x46、当前集 #FFD45B（安卓 showEpisodes）
            ZStack(alignment: .bottomTrailing) {
                Color.black.opacity(0.25).ignoresSafeArea()
                    .onTapGesture { panel = nil }
                VStack(alignment: .leading, spacing: 0) {
                    Text("选集").font(.system(size: 20, weight: .bold))
                        .foregroundColor(.white)
                        .frame(height: 36, alignment: .leading)
                    Text("当前第 \(controller.episode) 集")
                        .font(.system(size: 12)).foregroundColor(T.hex(0xC9C4B8))
                        .frame(height: 30, alignment: .leading)
                    ScrollView(showsIndicators: false) {
                        LazyVGrid(columns: Array(repeating: GridItem(.fixed(52), spacing: 6),
                                                 count: 4), spacing: 6) {
                            ForEach(episodes) { ep in
                                Button {
                                    panel = nil
                                    Task { await play(ep.number, resume: 0) }
                                } label: {
                                    Text("\(ep.number)")
                                        .font(.system(size: 14))
                                        .frame(width: 52, height: 46)
                                        .background(ep.number == controller.episode
                                                    ? T.hex(0xFFD45B) : T.hex(0x373D40))
                                        .foregroundColor(ep.number == controller.episode
                                                         ? .black : .white)
                                        .clipShape(RoundedRectangle(cornerRadius: 10))
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    .frame(maxHeight: 260)
                }
                .padding(18)
                .frame(width: 286, alignment: .leading)
                .background(T.hex(0x242320).opacity(0.97))
                .clipShape(RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12)
                    .stroke(T.hex(0x796D53), lineWidth: 1))
                .padding(.trailing, 13)
                .padding(.bottom, 88)
            }
        case .speed:
            // 居中小条、3 列格 67x39、标签 1×（安卓 showSpeedPanel）
            ZStack(alignment: .bottom) {
                Color.black.opacity(0.25).ignoresSafeArea()
                    .onTapGesture { panel = nil }
                VStack(spacing: 0) {
                    Text("播放速度").font(.system(size: 13)).foregroundColor(.white)
                        .frame(height: 28)
                    LazyVGrid(columns: Array(repeating: GridItem(.fixed(67), spacing: 4),
                                             count: 3), spacing: 4) {
                        ForEach([0.5, 0.75, 1.0, 1.25, 1.5, 2.0, 3.0] as [Float], id: \.self) { r in
                            Button {
                                controller.setRate(r)
                                speedLocked = false
                                panel = nil
                            } label: {
                                Text(rateLabel(r))
                                    .font(.system(size: 13))
                                    .frame(width: 67, height: 39)
                                    .background(controller.rate == r
                                                ? T.hex(0xFFD45B) : T.hex(0x3B4042))
                                    .foregroundColor(controller.rate == r ? .black : .white)
                                    .clipShape(RoundedRectangle(cornerRadius: 8))
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .padding(.horizontal, 10).padding(.vertical, 9)
                .background(T.hex(0x26292A).opacity(0.95))
                .clipShape(RoundedRectangle(cornerRadius: 13))
                .overlay(RoundedRectangle(cornerRadius: 13)
                    .stroke(T.hex(0x796D53), lineWidth: 1))
                .padding(.bottom, 90)
            }
        case .danmaku:
            ZStack(alignment: .bottom) {
                Color.black.opacity(0.25).ignoresSafeArea()
                    .onTapGesture { panel = nil }
                DanmakuSettingsPanel(settings: danmakuSettings)
                    .padding(.horizontal, 10).padding(.bottom, 90)
            }
        case .comments:
            CommentDrawerView(item: item, episode: currentEpisode,
                              isPresented: Binding(
                                get: { panel == .comments },
                                set: { if !$0 { panel = nil } }))
        case .cast:
            // 无 AirPlay 浮钮；投出即暂停本机并关面板（安卓 castTo 同）
            CastPanelView(item: item, episode: controller.episode,
                          positionSec: controller.position,
                          durationSec: controller.duration,
                          isPresented: Binding(
                            get: { panel == .cast },
                            set: { if !$0 { panel = nil } }),
                          onCast: { _ in
                              controller.pause()
                              panel = nil
                          })
        case nil:
            EmptyView()
        }
    }

    /// 全剧播完续作浮层（安卓 showSequelEnd）：居中卡「本季已看完」，
    /// 多候选先给橙色「查看可能的续作（N）」钮，展开后列卡；单候选直列。
    /// 安卓点卡在同一播放器直接播续作，iOS 先进详情（差距报告）。
    private var sequelOverlay: some View {
        ZStack {
            Color.black.opacity(0.4).ignoresSafeArea()
                .onTapGesture { showSequel = false }
            VStack(spacing: 0) {
                Text("本季已看完").font(.system(size: 22, weight: .bold))
                    .foregroundColor(.white)
                if sequel.count > 1 && !sequelList {
                    Button { sequelList = true } label: {
                        Text("查看可能的续作（\(sequel.count)）")
                            .font(.system(size: 16)).foregroundColor(.black)
                            .frame(maxWidth: .infinity).frame(height: 48)
                            .background(T.hex(0xFF882C))
                            .clipShape(RoundedRectangle(cornerRadius: 12))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .padding(.top, 18)
                } else {
                    ScrollView(showsIndicators: false) {
                        VStack(spacing: 10) {
                            ForEach(sequel) { it in
                                NavigationLink(destination: DetailView(item: it)) {
                                    HStack(spacing: 12) {
                                        CoverImage(item: it).frame(width: 50, height: 66)
                                            .clipShape(RoundedRectangle(cornerRadius: 8))
                                        VStack(alignment: .leading, spacing: 4) {
                                            Text(it.title)
                                                .font(.system(size: 14, weight: .bold))
                                                .foregroundColor(.white).lineLimit(2)
                                            Text(it.badge.isEmpty ? "查看详情" : it.badge)
                                                .font(.system(size: 11))
                                                .foregroundColor(.white.opacity(0.65))
                                                .lineLimit(1)
                                        }
                                        Spacer()
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    .frame(maxHeight: 300)
                    .padding(.top, 14)
                }
            }
            .padding(.horizontal, 20).padding(.vertical, 18)
            .frame(maxWidth: 400)
            .background(Color.black.opacity(0.66))
            .clipShape(RoundedRectangle(cornerRadius: 18))
            .padding(.horizontal, 16)
        }
    }

    private var rateText: String { rateLabel(controller.rate) }
    private func rateLabel(_ r: Float) -> String {
        r == 1 ? "1×" : String(format: "%g×", r)
    }
    private func timeText(_ sec: Double) -> String {
        let s = max(0, Int(sec))
        if s >= 3600 {
            return String(format: "%d:%02d:%02d", s / 3600, (s % 3600) / 60, s % 60)
        }
        return String(format: "%d:%02d", s / 60, s % 60)
    }
    private func toggleControls() {
        withAnimation(.easeInOut(duration: 0.2)) { showControls.toggle() }
        if showControls { pokeControls() }
    }
    private func pokeControls() {
        showControls = true
        controlsTask?.cancel()
        controlsTask = Task {
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            if !Task.isCancelled && panel == nil {
                withAnimation(.easeInOut(duration: 0.25)) { showControls = false }
            }
        }
    }
    /// 全屏进/出（安卓 setFullscreenMode + applyFullscreenOrientation）：
    /// 进全屏只有横屏视频锁横屏并请求旋转；退出锁竖屏请求转回，落定后
    /// 交还默认方向集。旧 rotate() 的 UIDevice setValue orientation 在
    /// 新 iOS 已无效且无方向锁配合，全屏钮点了毫无反应。
    private func setFullscreen(_ enabled: Bool) {
        guard fullscreenMode != enabled else { return }
        fullscreenMode = enabled
        if enabled {
            applyFullscreenOrientation()
        } else if PadLayout.isPad {
            // Pad 恒横屏：退全屏只交还横屏默认集，不转竖屏
            OrientationLock.releaseToDefault()
        } else {
            OrientationLock.request(.portrait)
            OrientationLock.releaseToDefault(after: 0.6)
        }
        pokeControls()
    }
    private func applyFullscreenOrientation() {
        guard fullscreenMode else { return }
        if isPortraitVideo {
            // 竖屏视频全屏不锁方向（安卓 UNSPECIFIED），背景纯黑
            OrientationLock.releaseToDefault()
        } else {
            OrientationLock.request(.landscape)
        }
    }
    /// 逐层返回：续作浮层/面板先关；否则无论全屏与否直接退回
    /// 上一页停播（Gy 实测全屏按返回只退全屏=「没有用」，返回的
    /// 语义就是退一层；回竖屏是底栏 shrink 钮的职责）。退页时
    /// onDisappear 请求转回竖屏，不把横屏锁带给上一页。
    private func handleBack() {
        if showSequel {
            showSequel = false
            return
        }
        if panel != nil {
            panel = nil
            return
        }
        if PadLayout.isPad && fusionDownloadMode && !fullscreenMode {
            fusionDownloadMode = false
            fusionSelected = []
            return
        }
        exitPlayer()
    }
    /// 返回钮：无论全屏与否直接退回上一页停播（全屏的「回竖屏」
    /// 是底栏 shrink 钮的职责，返回钮按 HIG 就是 retrace 一层）；
    /// onDisappear 会请求转回竖屏并交还方向集。
    private func exitPlayer() {
        panel = nil
        showSequel = false
        pipHelper.stopForExit()
        controller.stop()
        EdgePopHandler.shared.goBack(
            source: "播放退出", onClose: onClose,
            dismiss: { presentationMode.wrappedValue.dismiss() })
    }
    private func step(_ delta: Int) {
        // 按集列表顺序切（下载子集集号不连续时上下滑也要能切）
        guard let idx = episodes.firstIndex(where: { $0.number == controller.episode }),
              episodes.indices.contains(idx + delta) else {
            app.showToast(delta > 0 ? "已经是最后一集" : "已经是第一集")
            return
        }
        Task { await play(episodes[idx + delta].number, resume: 0) }
    }
    private func play(_ number: Int, resume: Double) async {
        guard let ep = episodes.first(where: { $0.number == number }) else { return }
        controller.episode = number
        controller.loading = true
        controller.error = nil
        if !downloadURLs.isEmpty {
            if let url = downloadURLs[number] {
                controller.play(urls: [url], resumeSec: resume,
                                headers: downloadHeaders)
            } else {
                controller.loading = false
                controller.error = "这一集还没下完"
            }
            return
        }
        do {
            let plan = try await app.streamPlan(item: item, episode: ep,
                                                album: album)
            controller.play(urls: plan.urls, resumeSec: resume,
                            more: plan.more)
            // 预取下一集（安卓 standby）：切集/自动下一集直接消费
            // 缓存计划，不再现等取流+prepare。
            if let next = episodes.first(
                where: { $0.number == number + 1 }) {
                app.prefetchStream(item: item, episode: next, album: album)
                Task {
                    if let nextPlan = try? await app.streamPlan(
                        item: item, episode: next, album: album,
                        speculative: true, consumePrefetch: false) {
                        controller.prepareStandby(episode: next.number,
                                                  urls: nextPlan.urls)
                    }
                }
            }
        } catch {
            controller.loading = false
            controller.error = "播放失败：\(error.localizedDescription)"
        }
        // 切集/自动下一集不自动显控件（安卓 onIsPlayingChanged 同注）：
        // 显隐只由用户点画面/控件决定，初次进入由 .task 显式 poke
    }
}

// 下载选集（下到后端服务器，完成后在「我的-下载」拉回本机离线）
struct DownloadSheet: View {
    @EnvironmentObject var app: AppState
    @Environment(\.presentationMode) var presentationMode
    let item: Item
    let episodes: [Episode]
    var album: Bool = false
    @State private var selected: Set<Int>
    @State private var busy = false
    @State private var showTargets = false

    init(item: Item, episodes: [Episode], album: Bool = false) {
        self.item = item
        self.episodes = episodes
        self.album = album
        _selected = State(initialValue: Set(episodes.map { $0.number }))
    }

    var body: some View {
        NavigationView {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text("点集数选中/取消，默认全选。选好集数后选下载目标：本机直下 / 后端服务器 / 其他设备 / 远程服务器。")
                        .font(.footnote).foregroundColor(DetailDark.ink.opacity(0.65))
                    LazyVGrid(columns: Array(
                                  repeating: GridItem(.flexible(), spacing: 8),
                                  count: PadLayout.isPad ? 10 : 5),
                              spacing: 8) {
                        ForEach(episodes) { ep in
                            Button {
                                if selected.contains(ep.number) { selected.remove(ep.number) }
                                else { selected.insert(ep.number) }
                            } label: {
                                Text("\(ep.number)")
                                    .font(.system(size: 12.5, weight: .semibold))
                                    .frame(maxWidth: .infinity)
                                    .frame(height: PadLayout.isPad ? 52 : 38)
                                    .background(selected.contains(ep.number) ? T.hex(0xE9C46A) : DetailDark.chipBG)
                                    .foregroundColor(selected.contains(ep.number) ? T.hex(0x2B1D04) : DetailDark.ink)
                                    .clipShape(RoundedRectangle(cornerRadius: 9))
                                    .overlay(RoundedRectangle(cornerRadius: 9)
                                        .stroke(selected.contains(ep.number)
                                                ? T.hex(0xE9C46A) : DetailDark.chipBorder, lineWidth: 1))
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    HStack(spacing: 12) {
                        Button {
                            selected = selected.count == episodes.count
                                ? [] : Set(episodes.map { $0.number })
                        } label: {
                            Text(selected.count == episodes.count ? "取消全选" : "全选")
                                .font(.system(size: 13, weight: .bold))
                                .padding(.horizontal, 14).frame(height: 38)
                                .background(T.hex(0xE9C46A))
                                .foregroundColor(T.hex(0x2B1D04))
                                .clipShape(Capsule())
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        Spacer()
                        Button { showTargets = true } label: {
                            Text("选下载目标（\(selected.count) 集）")
                                .padding(.horizontal, 18).padding(.vertical, 11)
                                .background(T.accent).foregroundColor(T.accentInk)
                                .clipShape(RoundedRectangle(cornerRadius: 10))
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(busy || selected.isEmpty)
                    }
                }
                .padding(16)
            }
            .background(DetailDark.bg.ignoresSafeArea())
            .edgeSwipeBack(source: "下载sheet根") {
                presentationMode.wrappedValue.dismiss()
            }
            .preferredColorScheme(.dark)
            .navigationTitle("下载《\(item.title)》")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button("关闭") { presentationMode.wrappedValue.dismiss() }
                }
            }
            .sheet(isPresented: $showTargets) {
                DownloadTargetPickerView(
                    item: item,
                    episodes: episodes.filter { selected.contains($0.number) },
                    album: album)
            }
        }
        .navigationViewStyle(.stack)
    }
}

// 相关作品：同系列归并合集卡（左下「全 N 季」金角标 + 「N 部 · 点开看全部」，
// 点开季列表浮层逐层返回；单卡带季号/待上线/集数信息行）。安卓另有制作方
// 署名分组（creditOf），iOS Item 无 author/mediaId 字段、related 走搜索接口，
// 该层分组待 API.swift 补字段后对齐（见差距报告）。
struct RelatedGrid: View {
    let items: [Item]
    var currentTitle: String = ""
    @State private var openGroup: [Item]? = nil
    private var groups: [[Item]] {
        var order: [String] = []
        var map: [String: [Item]] = [:]
        for it in items {
            let b = SeriesSort.base(it.title)
            if map[b] == nil { order.append(b) }
            // 同名同季重复去掉，否则「全 N 季」虚高（安卓 buildRelatedGroups）
            if !(map[b] ?? []).contains(where: {
                SeriesSort.season($0.title) == SeriesSort.season(it.title)
            }) {
                map[b, default: []].append(it)
            }
        }
        let groups = order.map { SeriesSort.sorted(map[$0] ?? []) }
        // 同一部剧其他季排最前（安卓 sortRelated rank0），其余维持原顺序
        let base = SeriesSort.base(currentTitle)
        return groups.enumerated().sorted { a, b in
            func rank(_ g: [Item]) -> Int {
                guard let first = g.first, !base.isEmpty else { return 1 }
                let other = SeriesSort.base(first.title)
                return other == base || other.hasPrefix(String(base.prefix(4))) ? 0 : 1
            }
            let ra = rank(a.element), rb = rank(b.element)
            return ra != rb ? ra < rb : a.offset < b.offset
        }.map { $0.element }
    }
    private func infoLine(_ it: Item) -> String {
        // 安卓 relatedCard：season || 待上线 || episodeLabel，待上线再缀一次
        var label = it.badge
        if it.upcoming { label = "待上线" }
        if it.upcoming && !label.isEmpty { label += " · 待上线" }
        return label
    }
    var body: some View {
        if PadLayout.isPad {
            padRelatedGrid
        } else {
            phoneRelatedGrid
        }
    }

    /// iPad 相关墙（pad.css .related-wall）：minmax(130,1fr) gap14，
    /// film-card 带信息行，合集右上「全 N 季」角标+叠影。
    private var padRelatedGrid: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 130), spacing: 14)],
                  spacing: 14) {
            ForEach(groups, id: \.first?.id) { group in
                if let first = group.first {
                    if group.count > 1 {
                        Button { openGroup = group } label: {
                            PadFilmCard(
                                item: first,
                                titleOverride: SeriesSort.base(first.title),
                                info: "\(group.count) 部 · 点开看全部",
                                seriesBadge: "全 \(group.count) 季")
                        }
                        .buttonStyle(.plain)
                    } else {
                        NavigationLink(destination: DetailView(item: first)) {
                            PadFilmCard(item: first, info: infoLine(first))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .sheet(isPresented: Binding(get: { openGroup != nil },
                                     set: { if !$0 { openGroup = nil } })) {
            NavigationView {
                ScrollView(showsIndicators: false) {
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 130),
                                                 spacing: 14)],
                              spacing: 14) {
                        ForEach(openGroup ?? []) { it in
                            NavigationLink(destination: DetailView(item: it)) {
                                PadFilmCard(item: it, info: infoLine(it))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(24)
                }
                .background(PadUI.bg.ignoresSafeArea())
                .edgeSwipeBack(source: "合集sheet根") { openGroup = nil }
                .preferredColorScheme(.dark)
                .navigationTitle(openGroup.map {
                    "\(SeriesSort.base($0.first?.title ?? "")) 全 \($0.count) 季"
                } ?? "选择季")
                .navigationBarTitleDisplayMode(.inline)
            }
            .navigationViewStyle(.stack)
        }
    }

    private var phoneRelatedGrid: some View {
        LazyVGrid(columns: Array(
                      repeating: GridItem(
                          .flexible(),
                          spacing: PadLayout.isPad ? 14 : 10),
                      count: PadLayout.wallColumns(
                          width: UIScreen.main.bounds.width)
                          + (PadLayout.isPad ? 1 : 0)),
                  spacing: 16) {
            ForEach(groups, id: \.first?.id) { group in
                if let first = group.first {
                    if group.count > 1 {
                        Button { openGroup = group } label: {
                            DarkItemCard(item: first,
                                         titleOverride: SeriesSort.base(first.title),
                                         info: "\(group.count) 部 · 点开看全部",
                                         coverBadge: "全 \(group.count) 季")
                            .contentShape(Rectangle())
                        }.buttonStyle(.plain)
                    } else {
                        NavigationLink(destination: DetailView(item: first)) {
                            DarkItemCard(item: first, info: infoLine(first))
                        }.buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(.horizontal, PadLayout.isPad ? 24 : 20)
        .sheet(isPresented: Binding(get: { openGroup != nil },
                                     set: { if !$0 { openGroup = nil } })) {
            NavigationView {
                ScrollView {
                    VStack(spacing: 0) {
                        ForEach(openGroup ?? []) { it in
                            NavigationLink(destination: DetailView(item: it)) {
                                HStack(spacing: 12) {
                                    CoverImage(item: it).frame(width: 50, height: 66)
                                        .clipShape(RoundedRectangle(cornerRadius: 8))
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(it.title).font(.system(size: 14, weight: .bold))
                                            .foregroundColor(DetailDark.ink)
                                            .lineLimit(2)
                                        Text(it.badge.isEmpty ? "查看详情" : it.badge)
                                            .font(.system(size: 11))
                                            .foregroundColor(DetailDark.ink.opacity(0.6))
                                            .lineLimit(1)
                                    }
                                    Spacer()
                                    Image(systemName: "chevron.right")
                                        .foregroundColor(DetailDark.ink.opacity(0.5))
                                }
                                .padding(.horizontal, 18).padding(.vertical, 8)
                                .contentShape(Rectangle())
                            }.buttonStyle(.plain)
                        }
                    }.padding(.vertical, 12)
                }
                .background(DetailDark.bg.ignoresSafeArea())
                .edgeSwipeBack(source: "合集sheet根") { openGroup = nil }
                .preferredColorScheme(.dark)
                .navigationTitle(openGroup.map {
                    "\(SeriesSort.base($0.first?.title ?? "")) 全 \($0.count) 季"
                } ?? "选择季")
                .navigationBarTitleDisplayMode(.inline)
            }.navigationViewStyle(.stack)
        }
    }
}

/// iPad 详情标签列表页（安卓 goTagQuery -> goTag）：标签名先对
/// 题材表（去 #、大小写不敏感、兼容「短剧·名/漫剧·名」），命中走
/// genre 列表链；私密源/未命中退搜索。无顶栏无返回钮，侧滑退。
struct PadTagView: View {
    @EnvironmentObject var app: AppState
    @Environment(\.presentationMode) var presentationMode
    let tag: String
    @State private var items: [Item]? = nil
    @State private var nextPage: Int? = nil
    @State private var slug: String? = nil
    @State private var notFound = false
    @State private var loadingMore = false

    var body: some View {
        ScrollView(showsIndicators: false) {
            VStack(alignment: .leading, spacing: 0) {
                Text(tag)
                    .font(.system(size: 24, weight: .bold))
                    .foregroundColor(PadUI.text)
                if let items {
                    Text("\(items.count) 部")
                        .font(.system(size: 13))
                        .foregroundColor(PadUI.muted)
                        .padding(.top, 6).padding(.bottom, 18)
                    if items.isEmpty {
                        Text(notFound ? "没有找到这个标签" : "暂无作品")
                            .font(.system(size: 13.5))
                            .foregroundColor(PadUI.muted)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 24)
                    } else {
                        LazyVGrid(columns: [GridItem(
                                      .adaptive(minimum: 170), spacing: 16)],
                                  spacing: 22) {
                            ForEach(items) { item in
                                NavigationLink(
                                    destination: DetailView(item: item)) {
                                    PadFilmCard(item: item,
                                                info: item.badge)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        if nextPage != nil {
                            Button { Task { await loadMore() } } label: {
                                Text(loadingMore ? "加载中…" : "加载更多")
                                    .font(.system(size: 14.5,
                                                  weight: .semibold))
                                    .foregroundColor(PadUI.text)
                                    .padding(.horizontal, 22)
                                    .frame(minHeight: 48)
                                    .background(Color.white.opacity(0.05))
                                    .clipShape(RoundedRectangle(
                                        cornerRadius: 12))
                                    .overlay(RoundedRectangle(
                                        cornerRadius: 12)
                                        .stroke(PadUI.line, lineWidth: 1))
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .disabled(loadingMore)
                            .frame(maxWidth: .infinity)
                            .padding(.top, 24)
                        }
                    }
                } else {
                    HStack(spacing: 10) {
                        ProgressView().tint(PadUI.teal)
                        Text("正在加载…")
                            .font(.system(size: 13.5))
                            .foregroundColor(PadUI.muted)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 32)
                }
            }
            .padding(.horizontal, 24)
            .frame(maxWidth: 1680, alignment: .leading)
            .frame(maxWidth: .infinity)
            .padding(.top, 20).padding(.bottom, 56)
        }
        .background(PadUI.bg.ignoresSafeArea())
        .background(InteractivePopEnabler())
        .edgeSwipeBack(source: "标签页") {
            EdgePopHandler.shared.goBack(
                source: "标签侧滑",
                dismiss: { presentationMode.wrappedValue.dismiss() })
        }
        .navigationBarHidden(true)
        .navigationBarTitleDisplayMode(.inline)
        .preferredColorScheme(.dark)
        .task { await load() }
    }

    private func load() async {
        func normalize(_ v: String) -> String {
            v.replacingOccurrences(of: "#", with: "")
                .trimmingCharacters(in: .whitespaces).lowercased()
        }
        let name = normalize(tag)
        if app.source == "hongguo" {
            let tags = await app.tags()
            let hit = tags.first {
                normalize($0.name) == name
                    || normalize(($0.group == "comic" ? "漫剧" : "短剧")
                                 + "·" + $0.name) == name
            }
            if let hit {
                slug = hit.slug
                if let page = try? await app.wallPage(
                    kind: "genre", slug: hit.slug, page: 1) {
                    items = page.items
                    nextPage = page.next
                    return
                }
            } else {
                notFound = true
                items = []
                return
            }
        }
        // 私密源标签/题材链拿不到：退关键词搜索，不留死页
        items = (try? await app.search(tag)) ?? []
    }

    private func loadMore() async {
        guard let slug, let nextPage, !loadingMore else { return }
        loadingMore = true
        if let page = try? await app.wallPage(kind: "genre", slug: slug,
                                              page: nextPage) {
            let known = Set((items ?? []).map { $0.id })
            items = (items ?? []) + page.items.filter {
                !known.contains($0.id)
            }
            self.nextPage = page.next
        }
        loadingMore = false
    }
}
