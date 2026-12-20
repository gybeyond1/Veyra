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

struct DetailView: View {
    @EnvironmentObject var app: AppState
    @Environment(\.presentationMode) var presentationMode
    let item: Item
    @State private var detail: AppState.DetailData? = nil
    @State private var cast: [Actor] = []
    @State private var related: [Item] = []
    @State private var loading = true
    @State private var error: String? = nil
    @State private var bookmarked = false
    @State private var reserved = false
    @State private var epGroup: Int? = nil
    @State private var showDownload = false
    @State private var sheetActor: Actor? = nil

    private var current: Item { detail?.item ?? item }
    private var producer: Actor? { cast.first { $0.isProducer } }
    private var actors: [Actor] { cast.filter { !$0.isProducer } }

    var body: some View {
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
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    head
                    descriptionSection
                    if app.source == "hongguo" { castSection }
                    buttonRow
                    episodesSection
                    if !related.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("相关作品").font(.system(size: 17, weight: .bold))
                                .foregroundColor(DetailDark.ink)
                                .padding(.horizontal, 20)
                            RelatedGrid(items: related, currentTitle: current.title)
                        }
                    }
                }
                .padding(.top, 58)
                .padding(.bottom, 30)
            }
        }
        .overlay(alignment: .topLeading) {
            // 深页可见返回（侧滑同时保留，HIG 不靠手势独撑导航）
            Button { presentationMode.wrappedValue.dismiss() } label: {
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
        .background(InteractivePopEnabler())
        .navigationBarHidden(true)
        .navigationBarTitleDisplayMode(.inline)
        .preferredColorScheme(.dark)
        .task { await load() }
        .sheet(item: $sheetActor) { actor in
            // 作品卡是 NavigationLink：sheet 内必须自带导航栈，
            // 否则点参演/出品作品毫无反应（逐层返回也无从谈起）
            NavigationView { ActorView(actor: actor) }
                .navigationViewStyle(.stack)
        }
        .sheet(isPresented: $showDownload) {
            if let detail {
                DownloadSheet(item: detail.item, episodes: detail.episodes, album: detail.album)
            }
        }
    }

    private var head: some View {
        HStack(alignment: .top, spacing: 16) {
            CoverImage(item: current).frame(width: 150, height: 208)
                .clipShape(RoundedRectangle(cornerRadius: 12))
                .shadow(color: .black.opacity(0.4), radius: 12, y: 8)
            VStack(alignment: .leading, spacing: 0) {
                Text(current.title)
                    .font(.system(size: 27, weight: .heavy)).foregroundColor(DetailDark.ink)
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
            .frame(minHeight: 208)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 18)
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
        Button { sheetActor = producer } label: {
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
                .offset(x: 18) // 矩形右缘贴屏幕边（抵掉 head 的 18 内边距）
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
                Text(playLabel)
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
        .padding(.horizontal, 20)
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
                                    app.showToast(reserved ? "已预约，上线后自动提醒你" : "已取消预约")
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
                        app.showToast(bookmarked ? "已加入我的片单" : "已取消收藏")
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
                .disabled(loading || (detail?.episodes.isEmpty ?? true))
                .opacity(loading || (detail?.episodes.isEmpty ?? true) ? 0.55 : 1)
            }
            .padding(.horizontal, 20)
        }
    }

    /// 演员区常驻占位 132（安卓 min-height）：数据异步到达前后高度一致，
    /// 下方选集不上下跳；私密源整节不渲染（调用方已门控）。
    private var castSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("演员").font(.system(size: 19, weight: .bold)).foregroundColor(DetailDark.ink)
                .padding(.horizontal, 20)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 13) {
                    ForEach(actors) { actor in
                        Button { sheetActor = actor } label: {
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
                .padding(.horizontal, 20)
                .padding(.vertical, 2)
            }
            .frame(minHeight: 100, alignment: .top)
        }
        .frame(minHeight: 132, alignment: .top)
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
            .padding(.horizontal, 20)
            if loading {
                Text("正在获取选集…").font(.system(size: 12))
                    .foregroundColor(DetailDark.ink.opacity(0.7))
                    .padding(.horizontal, 20).padding(.vertical, 8)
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
                    // 点它逐层退（栈根=关 sheet，压栈时=pop 一层）
                    Button { presentationMode.wrappedValue.dismiss() } label: {
                        Image(systemName: "chevron.left")
                            .font(.system(size: 17, weight: .semibold))
                            .foregroundColor(DetailDark.ink)
                            .frame(width: 52, height: 52)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("返回上一页")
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
            .padding(.horizontal, 18)
            .padding(.top, 22)
            .padding(.bottom, 18)
        }
        .background(DetailDark.bg.ignoresSafeArea())
        .background(InteractivePopEnabler())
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
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 84), spacing: 11)],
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
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 84), spacing: 11)],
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
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: 3),
                  spacing: 18) {
            ForEach(items) { item in
                NavigationLink(destination: DetailView(item: item)) {
                    DarkItemCard(item: item)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 20)
    }
}

/// 选集分组小胶囊（标题行右侧，安卓 ep-picker-trigger：高29/12粗/深色令牌）。
struct EpisodeGroupPicker: View {
    let episodes: [Episode]
    var currentEpisode: Int = 1
    @Binding var group: Int?
    private let pageSize = 20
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
    private let pageSize = 20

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
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: 8), spacing: 8) {
            ForEach(visible) { ep in
                NavigationLink(destination: PlayerView(
                    item: item, episodes: episodes, album: album,
                    startEpisode: ep.number, resumeSec: 0)) {
                    Text("\(ep.number)")
                        .font(.system(size: 12.5, weight: .semibold))
                        .frame(maxWidth: .infinity).frame(height: 38)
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
        .padding(.horizontal, 20)
    }
}

// MARK: 原生播放器
@MainActor
final class PlayerController: ObservableObject {
    let player = AVPlayer()
    @Published var episode: Int
    @Published var rate: Float = 1.0
    @Published var error: String? = nil
    @Published var loading = false
    @Published var playing = false
    @Published var position: Double = 0
    @Published var duration: Double = 0
    @Published var videoSize: CGSize = .zero
    /// 本页是否已出过首帧：出过之后切集/缓冲静默加载，不再弹黄色加载圈
    @Published var hasPlayedOnce = false
    private var timeObserver: Any? = nil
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
    /// 本集是否已真正出画播放过；之前进度条钉在续播点，不许时钟先跑。
    private var hasStartedPlayback = false
    var onTick: ((Double, Double) -> Void)? = nil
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
              more: (@MainActor () async -> [URL])? = nil) {
        guard let url = urls.first else { return }
        fallbackURLs = Array(urls.dropFirst())
        fallbackLoader = more
        fallbackResumeSec = resumeSec
        playGeneration += 1
        let generation = playGeneration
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
        let asset = HongguoStreamLoader.makeAsset(url: url)
        let playerItem = AVPlayerItem(asset: asset)
        player.replaceCurrentItem(with: playerItem)
        installObservers()
        observeItem(playerItem, generation: generation, resumeSec: resumeSec)
        Task { @MainActor in
            if let track = try? await asset.loadTracks(withMediaType: .video).first,
               let size = try? await track.load(.naturalSize),
               generation == playGeneration {
                videoSize = size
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
                                  more: self.fallbackLoader)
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
                                self.play(urls: urls, resumeSec: resume)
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

    func pause() {
        wantsPlay = false
        player.pause()
        playing = false
        loading = false
        // 未出画就暂停别把续播进度清成 0。
        if hasStartedPlayback { onTick?(positionSec, durationSec) }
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
            player.removeTimeObserver(timeObserver)
            self.timeObserver = nil
        }
        var lastSave = Date.distantPast
        timeObserver = player.addPeriodicTimeObserver(
            forInterval: CMTime(seconds: 0.5, preferredTimescale: 2), queue: .main
        ) { [weak self] _ in
            guard let self else { return }
            // 出画前进度钉在续播点：缓冲期时钟即使有抖动也不许进度先跑。
            if self.hasStartedPlayback {
                self.position = self.positionSec
            }
            if self.durationSec > 0 {
                self.duration = self.durationSec
            }
            self.playing = self.player.timeControlStatus == .playing
            if Date().timeIntervalSince(lastSave) > 8, self.positionSec > 0 {
                lastSave = Date()
                self.onTick?(self.positionSec, self.durationSec)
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
        if hasStartedPlayback { onTick?(positionSec, durationSec) }
        player.pause()
        statusObservation?.invalidate()
        statusObservation = nil
        timeControlObservation?.invalidate()
        timeControlObservation = nil
        if let timeObserver { player.removeTimeObserver(timeObserver) }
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

/// 左缘侧滑返回条：UIKit pan 只认左缘 24pt 内起手、横向主导的滑动，
/// 达阈值触发逐层返回。挂载期间关掉导航栈 interactivePop（本页在
/// 栈顶时），防系统 pop 与自带手势叠加一次退两层；续作详情 push
/// 到上层后恢复系统 pop 给详情页用，退栈时 dismantle 恢复。
struct PlayerEdgeBackView: UIViewRepresentable {
    var action: () -> Void

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var action: () -> Void = {}
        weak var nav: UINavigationController?
        @objc func handlePan(_ pan: UIPanGestureRecognizer) {
            guard pan.state == .ended, let view = pan.view else { return }
            let dx = pan.translation(in: view).x
            let dy = pan.translation(in: view).y
            let vx = pan.velocity(in: view).x
            // 左条右滑 / 右条左滑都返回（按条在屏幕哪侧判方向）
            let onLeft = view.frame.minX < UIScreen.main.bounds.width / 2
            let inward = onLeft ? (dx > 56 || vx > 600)
                                : (dx < -56 || vx < -600)
            if inward, abs(dy) < max(abs(dx), 1) * 0.6 {
                action()
            }
        }
        // 只让横向右滑开始识别；竖滑切集/横滑 seek 不从左缘起手
        // （PlayerGestureLayerView 已忽略左缘起手），不抢其它手势。
        func gestureRecognizerShouldBegin(
            _ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard let pan = gestureRecognizer as? UIPanGestureRecognizer,
                  let view = pan.view else { return false }
            let v = pan.velocity(in: view)
            let onLeft = view.frame.minX < UIScreen.main.bounds.width / 2
            return (onLeft ? v.x > 0 : v.x < 0) && abs(v.x) > abs(v.y)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.backgroundColor = .clear
        let pan = UIPanGestureRecognizer(
            target: context.coordinator,
            action: #selector(Coordinator.handlePan(_:)))
        pan.delegate = context.coordinator
        view.addGestureRecognizer(pan)
        return view
    }

    func updateUIView(_ view: UIView, context: Context) {
        context.coordinator.action = action
        // update 时未必已挂进导航栈，延一帧再钉 interactivePop 开关；
        // 播放页 position 节拍会持续触发 update，栈顶变化很快被纠正。
        DispatchQueue.main.async {
            var host: UIViewController? = nil
            var responder: UIResponder? = view
            while let r = responder {
                if let vc = r as? UIViewController { host = vc; break }
                responder = r.next
            }
            guard let host, let nav = host.navigationController,
                  let pop = nav.interactivePopGestureRecognizer else { return }
            context.coordinator.nav = nav
            pop.isEnabled = false // 286 单机制：系统 pop 恒关，自带左缘 pan 负责
            if nav.topViewController !== host {
                pop.delegate = InteractivePopDelegate.shared
            }
        }
    }

    static func dismantleUIView(_ view: UIView, coordinator: Coordinator) {
        // dismantle 时 view 常已脱离层级，旧版靠 responder 链找 nav
        // 找不到就把 interactivePop 永久留在 isEnabled=false——
        // 之后所有深页侧滑全死（282 症状之一）。用 update 时捕获
        // 的 nav 恢复开关+delegate，responder 链只作兜底。
        var nav = coordinator.nav
        if nav == nil {
            var responder: UIResponder? = view
            while let r = responder {
                if let vc = r as? UIViewController {
                    nav = vc.navigationController
                    break
                }
                responder = r.next
            }
        }
        if let pop = nav?.interactivePopGestureRecognizer {
            pop.isEnabled = false // 286 单机制，勿恢复系统 pop 双开
            pop.delegate = InteractivePopDelegate.shared
        }
        coordinator.nav = nil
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

    init(item: Item, episodes: [Episode], album: Bool,
         startEpisode: Int, resumeSec: Double) {
        self.item = item
        self.episodes = episodes
        self.album = album
        self.startEpisode = startEpisode
        self.resumeSec = resumeSec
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
    /// 画面比例（未探到尺寸按 9:16 猜，安卓 fusionAspect 初值同）
    private var videoAspect: CGFloat {
        let v = controller.videoSize
        guard v.width > 0, v.height > 0 else { return 9.0 / 16.0 }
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
        let visualHeight: CGFloat = 52 + 37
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
            if controller.loading && !controller.hasPlayedOnce {
                // 首次打开海报垫底（安卓 poster CENTER_CROP），首帧到才撤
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
            // 左缘侧滑返回条必须在控件层之下：旧版它在 ZStack 最后
            // （最上层），24pt 条盖住左上返回钮左半，全屏时点返回
            // 钮大半面积被它吞掉表现为「按返回没有用」。放控件之下
            // 后返回钮整区可点，控件隐藏时左缘滑动照常接管。
            HStack(spacing: 0) {
                PlayerEdgeBackView { handleBack() }
                    .frame(width: 28)
                    .frame(maxHeight: .infinity)
                Spacer(minLength: 0)
                PlayerEdgeBackView { handleBack() }
                    .frame(width: 28)
                    .frame(maxHeight: .infinity)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            .padding(.bottom, 120)
            .ignoresSafeArea()
            if showControls {
                controlsOverlay(size: full, safeTop: geo.safeAreaInsets.top,
                                safeBottom: geo.safeAreaInsets.bottom)
                    .ignoresSafeArea()
            }
            panelOverlay
            if showSequel { sequelOverlay }
        }
        }
                .navigationBarHidden(true)
        .onChange(of: panel) { if $0 == nil { pokeControls() } }
        .onChange(of: controller.videoSize) { _ in
            // 尺寸探到/切集换横竖后纠正方向锁（安卓 applyFullscreenOrientation
            // 在尺寸变化时同调）：全屏+横屏视频锁横屏，全屏+竖屏视频交还系统。
            if fullscreenMode { applyFullscreenOrientation() }
        }
        .statusBar(hidden: fullscreenMode || !showControls)
        .onAppear {
            // 从续作详情等上层页退回时恢复全屏方向锁
            if fullscreenMode { applyFullscreenOrientation() }
        }
        .task {
            let c = controller
            let pm = presentationMode
            pipHelper.onClose = {
                c.pause()
                pm.wrappedValue.dismiss()
            }
            bookmarked = app.isBookmarked(item.id)
            controller.onTick = { pos, dur in
                Task {
                    await app.recordProgress(item: item, episode: controller.episode,
                                             positionMs: pos * 1000,
                                             durationMs: dur * 1000,
                                             episodeCount: episodes.count)
                }
            }
            controller.onEnded = {
                let next = controller.episode + 1
                if episodes.contains(where: { $0.number == next }) {
                    Task { await play(next, resume: 0) }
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
            await play(startEpisode, resume: resumeSec)
            pokeControls()
        }
        .onDisappear {
            controlsTask?.cancel()
            controller.stop()
            // 退页交还方向：横屏中退回详情先请求转回竖屏再交还默认集，
            // 不把横屏锁带给上一页（安卓 finish 后详情 UNSPECIFIED 同义）。
            if UIScreen.main.bounds.width > UIScreen.main.bounds.height {
                OrientationLock.request(.portrait)
                OrientationLock.releaseToDefault(after: 0.6)
            } else {
                OrientationLock.releaseToDefault()
            }
        }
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
                Button { exitPlayer() } label: {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 19, weight: .semibold))
                        .frame(width: 52, height: 52)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("返回上一页")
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
            if !controller.playing && !controller.loading {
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
                barIcon("player_episodes") {
                    if episodes.isEmpty {
                        app.showToast("当前作品没有选集")
                    } else {
                        panel = panel == .episodes ? nil : .episodes
                    }
                }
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
                // 尺寸未探到先保留，探到竖屏再藏；已全屏留退出钮）
                if fullscreenMode || !isPortraitVideo {
                    barIcon(fullscreenMode ? "player_shrink" : "player_fullscreen") {
                        setFullscreen(!fullscreenMode)
                    }
                }
            }
            .padding(.horizontal, 8)
            .frame(height: 52)
            .background(T.hex(0x292720).opacity(0.4))
            .clipShape(Capsule())
            .overlay(Capsule().stroke(T.hex(0x796D53), lineWidth: 1))
            progressRow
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
        Button {
            action(); pokeControls()
        } label: {
            Image(name)
                .resizable().scaledToFit()
                .frame(width: wide ? 64 : 31, height: wide ? 24 : 31)
                .frame(width: wide ? 64 : 37, height: 52)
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
                .padding(.trailing, 13).padding(.bottom, 88)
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
        presentationMode.wrappedValue.dismiss()
    }
    private func step(_ delta: Int) {
        let target = controller.episode + delta
        guard episodes.contains(where: { $0.number == target }) else {
            app.showToast(delta > 0 ? "已经是最后一集" : "已经是第一集")
            return
        }
        Task { await play(target, resume: 0) }
    }
    private func play(_ number: Int, resume: Double) async {
        guard let ep = episodes.first(where: { $0.number == number }) else { return }
        controller.episode = number
        controller.loading = true
        controller.error = nil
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
            }
        } catch {
            controller.loading = false
            controller.error = "播放失败：\(error.localizedDescription)"
        }
        // 切集/自动下一集不自动显控件（安卓 onIsPlayingChanged 同注）：
        // 显隐只由用户点画面/控件决定，初次进入由 .task 显式 poke
    }
}

// 本地离线播放（安卓 LocalPlayerActivity 手机形态：顶栏渐变+返回+标题，
// 底部细进度条在圆角控制栏上方，栏内播放/暂停、时间、倍速循环七档；
// iOS 本地文件是单文件合并版，无分集文件故无上下集/选集钮）
struct LocalPlayerView: View {
    @Environment(\.presentationMode) var presentationMode
    let entry: LocalDownload
    @State private var player: AVPlayer? = nil
    @State private var showControls = true
    @State private var playing = false
    @State private var position: Double = 0
    @State private var duration: Double = 0
    @State private var scrubbing: Double? = nil
    @State private var rate: Float = 1
    @State private var timeObserver: Any? = nil
    @State private var hideTask: Task<Void, Never>? = nil
    private let speeds: [Float] = [0.5, 0.75, 1, 1.25, 1.5, 2, 3]

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if let player {
                PlayerLayerView(player: player, gravity: .resizeAspect)
                    .ignoresSafeArea()
                PlayerGestureLayerView(
                    player: player, baseRate: rate,
                    onToggleControls: {
                        withAnimation { showControls.toggle() }
                        if showControls { poke() }
                    },
                    onTogglePlay: { togglePlay(); poke() })
                    .ignoresSafeArea()
            } else {
                ProgressView().tint(T.hex(0xFFD45B))
            }
            if showControls {
                VStack(spacing: 0) {
                    HStack(spacing: 0) {
                        Button { presentationMode.wrappedValue.dismiss() } label: {
                            Image(systemName: "chevron.left")
                                .font(.system(size: 18, weight: .semibold))
                                .frame(width: 52, height: 52)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        Text(entry.title.isEmpty ? "本地播放" : entry.title)
                            .font(.system(size: 15)).lineLimit(1)
                            .padding(.leading, 14)
                        Spacer()
                    }
                    .foregroundColor(.white)
                    .padding(.leading, 10).padding(.trailing, 16)
                    .padding(.top, 14).padding(.bottom, 26)
                    .background(LinearGradient(
                        colors: [Color.black.opacity(0.67), Color.clear],
                        startPoint: .top, endPoint: .bottom))
                    Spacer()
                    bottomZone
                }
                .ignoresSafeArea(edges: .top)
            }
        }
        .background(InteractivePopEnabler())
        .navigationBarHidden(true)
        .statusBar(hidden: !showControls)
        .onAppear {
            try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
            try? AVAudioSession.sharedInstance().setActive(true)
            let url = AppState.localDownloadsDir().appendingPathComponent(entry.fileName)
            let p = AVPlayer(url: url)
            player = p
            timeObserver = p.addPeriodicTimeObserver(
                forInterval: CMTime(seconds: 0.5, preferredTimescale: 2), queue: .main
            ) { _ in
                position = p.currentTime().seconds.isFinite ? p.currentTime().seconds : 0
                let d = p.currentItem?.duration.seconds ?? 0
                duration = d.isFinite ? d : 0
                playing = p.timeControlStatus == .playing
            }
            p.play()
            playing = true
            poke()
        }
        .onDisappear {
            hideTask?.cancel()
            if let timeObserver, let player { player.removeTimeObserver(timeObserver) }
            player?.pause()
        }
    }

    private var bottomZone: some View {
        VStack(spacing: 0) {
            // 细进度条（栏上方，无 thumb，金 #E8C268）
            GeometryReader { geo in
                let fraction = duration > 0
                    ? min(1, max(0, (scrubbing ?? position) / duration)) : 0
                ZStack(alignment: .leading) {
                    Rectangle().fill(Color.white.opacity(0.4)).frame(height: 3)
                    Rectangle().fill(T.hex(0xE8C268))
                        .frame(width: geo.size.width * CGFloat(fraction), height: 3)
                }
                .frame(height: 10)
                .contentShape(Rectangle())
                .gesture(DragGesture(minimumDistance: 0)
                    .onChanged { value in
                        guard duration > 0, geo.size.width > 0 else { return }
                        scrubbing = Double(min(1, max(0, value.location.x / geo.size.width)))
                            * duration
                        poke()
                    }
                    .onEnded { _ in
                        if let target = scrubbing {
                            player?.seek(to: CMTime(seconds: target, preferredTimescale: 600))
                            scrubbing = nil
                        }
                        poke()
                    })
            }
            .frame(height: 10)
            HStack(spacing: 0) {
                Button { togglePlay(); poke() } label: {
                    Image(playing ? "player_pause" : "player_play")
                        .resizable().scaledToFit()
                        .frame(width: 26, height: 26)
                        .frame(width: 38, height: 38)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                Text("\(clockText(scrubbing ?? position)) / \(clockText(duration))")
                    .font(.system(size: 12)).foregroundColor(T.hex(0xC9C4B8))
                    .padding(.leading, 8)
                Spacer()
                Button {
                    let next = speeds.firstIndex(of: rate).map { ($0 + 1) % speeds.count } ?? 2
                    rate = speeds[next]
                    if player?.timeControlStatus == .playing { player?.rate = rate }
                    poke()
                } label: {
                    Text(rate == 1 ? "1×" : String(format: "%g×", rate))
                        .font(.system(size: 13)).foregroundColor(.white)
                        .frame(width: 38, height: 38)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 14).padding(.vertical, 6)
            .background(T.hex(0x22201E).opacity(0.9))
            .clipShape(RoundedRectangle(cornerRadius: 14))
        }
        .padding(.horizontal, 10).padding(.bottom, 18)
    }

    private func clockText(_ sec: Double) -> String {
        let s = max(0, Int(sec))
        return String(format: "%02d:%02d", s / 60, s % 60)
    }
    private func togglePlay() {
        guard let player else { return }
        if player.timeControlStatus == .playing {
            player.pause(); playing = false
        } else {
            player.play()
            if player.timeControlStatus == .playing { player.rate = rate }
            playing = true
        }
    }
    private func poke() {
        showControls = true
        hideTask?.cancel()
        hideTask = Task {
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            if !Task.isCancelled { withAnimation { showControls = false } }
        }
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
                    LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: 5), spacing: 8) {
                        ForEach(episodes) { ep in
                            Button {
                                if selected.contains(ep.number) { selected.remove(ep.number) }
                                else { selected.insert(ep.number) }
                            } label: {
                                Text("\(ep.number)")
                                    .font(.system(size: 12.5, weight: .semibold))
                                    .frame(maxWidth: .infinity).frame(height: 38)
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
                                .padding(.horizontal, 10).frame(height: 40)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain).foregroundColor(T.accent)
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
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: 3),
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
        .padding(.horizontal, 20)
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
                .preferredColorScheme(.dark)
                .navigationTitle(openGroup.map {
                    "\(SeriesSort.base($0.first?.title ?? "")) 全 \($0.count) 季"
                } ?? "选择季")
                .navigationBarTitleDisplayMode(.inline)
            }.navigationViewStyle(.stack)
        }
    }
}
