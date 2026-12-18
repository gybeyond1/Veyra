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
            if let url = app.coverURL(current) {
                AsyncImage(url: url) { phase in
                    if let image = phase.image {
                        image.resizable().scaledToFill()
                            .scaleEffect(1.14, anchor: UnitPoint(x: 0.5, y: 0.3))
                            .ignoresSafeArea()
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
                    }
                }
                .ignoresSafeArea()
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    head
                    actions
                    if !actors.isEmpty { castSection }
                    episodesSection
                    if !related.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("相关作品").font(.system(size: 19, weight: .bold))
                                .foregroundColor(DetailDark.ink)
                                .padding(.horizontal, 14)
                            RelatedGrid(items: related)
                        }
                    }
                }
                .padding(.top, 16)
                .padding(.bottom, 30)
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .preferredColorScheme(.dark)
        .task { await load() }
        .sheet(item: $sheetActor) { actor in
            ActorView(actor: actor)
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
            VStack(alignment: .leading, spacing: 8) {
                Text(current.title)
                    .font(.system(size: 27, weight: .heavy)).foregroundColor(DetailDark.ink).lineLimit(3)
                if !current.metaLine.isEmpty {
                    Text(current.metaLine)
                        .font(.system(size: 15)).foregroundColor(DetailDark.ink.opacity(0.9))
                        .lineLimit(1)
                }
                if let producer {
                    Button { sheetActor = producer } label: {
                        HStack(spacing: 8) {
                            AvatarView(actor: producer, size: 28)
                            Text("出品方 · \(producer.name)")
                                .font(.subheadline.bold())
                            Image(systemName: "chevron.right").font(.caption2)
                        }
                        .padding(.horizontal, 12).padding(.vertical, 7)
                        .background(DetailDark.chipBG)
                        .foregroundColor(DetailDark.ink)
                        .clipShape(Capsule())
                        .overlay(Capsule().stroke(DetailDark.chipBorder, lineWidth: 1))
                        .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }
                if !current.tags.isEmpty {
                    Text(current.tags.prefix(6).joined(separator: " · "))
                        .font(.caption).foregroundColor(DetailDark.ink.opacity(0.7))
                        .lineLimit(1)
                }
            }
            Spacer()
        }
        .padding(.horizontal, 18)
    }

    private var playLabel: String {
        guard let detail else { return "立即播放" }
        if detail.unavailable { return reserved ? "★ 已预约 · 点此取消" : "⏰ 立即预约" }
        if let p = app.progressOf(current.id), p.episode > 1, !p.completed {
            let sec = Int(p.positionMs / 1000)
            let time = sec > 0
                ? String(format: " %02d:%02d", sec / 60, sec % 60) : ""
            return "继续播放 第 \(p.episode) 集\(time)"
        }
        if app.progressOf(current.id)?.completed == true { return "再次播放" }
        return "立即播放"
    }

    private var playButtonLabel: some View {
        Label(playLabel, systemImage: "play.fill")
            .font(.system(size: 13, weight: .bold))
            .lineLimit(1)
            .frame(maxWidth: .infinity).frame(height: 45)
            .background(T.hex(0xA8C8F7)).foregroundColor(T.hex(0x1A3A5C))
            .clipShape(RoundedRectangle(cornerRadius: 11))
            .contentShape(Rectangle())
    }

    private var actions: some View {
        VStack(alignment: .leading, spacing: 12) {
            if !current.description.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("简介").font(.system(size: 19, weight: .bold))
                        .foregroundColor(DetailDark.ink)
                    Text("　　" + current.description)
                        .font(.subheadline)
                        .foregroundColor(DetailDark.ink.opacity(0.86))
                        .lineSpacing(4)
                }
                .padding(.horizontal, 14)
            }
            // 按钮行（安卓 detail-buttons）：播放弹性 → 从头 45 → 收藏 52 星 → 下载 64，
            // 高 45 圆角 11；播放淡蓝底深蓝字，其余 white10% 底 / #F5F1EA 字 / white18% 边
            HStack(spacing: 10) {
                if let detail, !detail.episodes.isEmpty, !detail.unavailable {
                    let p = app.progressOf(current.id)
                    let startEp = (p != nil && !p!.completed && p!.episode > 1)
                        ? min(p!.episode, detail.episodes.count) : 1
                    NavigationLink(destination: PlayerView(
                        item: detail.item, episodes: detail.episodes,
                        album: detail.album, startEpisode: startEp,
                        resumeSec: (p != nil && !p!.completed) ? p!.positionMs / 1000 : 0)) {
                        playButtonLabel
                    }
                    .buttonStyle(.plain)
                    if p != nil && !p!.completed && p!.episode > 1 {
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
                                    app.showToast(reserved ? "预约成功，上线后提醒你" : "已取消预约")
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
                        app.showToast(bookmarked ? "已加入收藏（多端同步）" : "已取消收藏")
                    }
                } label: {
                    Image(systemName: bookmarked ? "star.fill" : "star")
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
                .disabled(detail?.episodes.isEmpty ?? true)
                .opacity((detail?.episodes.isEmpty ?? true) ? 0.55 : 1)
            }
            .padding(.horizontal, 14)
        }
    }

    private var castSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("演员").font(.system(size: 19, weight: .bold)).foregroundColor(DetailDark.ink)
                .padding(.horizontal, 14)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 13) {
                    ForEach(actors) { actor in
                        Button { sheetActor = actor } label: {
                            VStack(spacing: 5) {
                                AvatarView(actor: actor, size: 62)
                                Text(actor.name)
                                    .font(.caption).foregroundColor(DetailDark.ink).lineLimit(1)
                                Text(actor.subLine)
                                    .font(.caption2).foregroundColor(DetailDark.ink.opacity(0.6))
                                    .lineLimit(1)
                            }
                            .frame(width: 66)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 14)
            }
        }
    }

    private var episodesSection: some View {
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
            .padding(.horizontal, 14)
            if loading {
                HStack(spacing: 10) {
                    ProgressView().tint(.white)
                    Text("正在获取选集…").foregroundColor(DetailDark.ink.opacity(0.7))
                }
                .padding(.horizontal, 14)
            } else if let error {
                VStack(alignment: .leading, spacing: 8) {
                    Text(error).foregroundColor(DetailDark.ink.opacity(0.7))
                    Button { Task { await load() } } label: {
                        Text("重试").padding(.horizontal, 12).frame(height: 36)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain).foregroundColor(T.accent)
                }
                .padding(.horizontal, 14)
            } else if let detail, detail.unavailable {
                Text("暂时没有可播放的剧集，可以先预约，上线后自动提醒你。")
                    .font(.subheadline).foregroundColor(DetailDark.ink.opacity(0.65))
                    .padding(.horizontal, 14)
            } else if let detail {
                EpisodeGrid(item: detail.item, episodes: detail.episodes,
                            album: detail.album,
                            currentEpisode: app.progressOf(current.id)?.episode ?? 1,
                            group: $epGroup)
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
            if let detail {
                related = await app.related(detail.item)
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
            if let url = app.coverURL(raw: actor.avatar) {
                AsyncImage(url: url) { phase in
                    if let image = phase.image {
                        image.resizable().scaledToFill()
                            .frame(minWidth: 0, maxWidth: .infinity,
                                   minHeight: 0, maxHeight: .infinity)
                            .clipped()
                    } else { Color.clear }
                }
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
    }
}

struct ActorView: View {
    @EnvironmentObject var app: AppState
    let actor: Actor
    @State private var works: [Item]? = nil

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack(spacing: 14) {
                    AvatarView(actor: actor, size: 72)
                    VStack(alignment: .leading, spacing: 5) {
                        Text(actor.name).font(.title3.bold()).foregroundColor(DetailDark.ink)
                        if !actor.subLine.isEmpty {
                            Text(actor.subLine).foregroundColor(DetailDark.ink.opacity(0.65))
                        }
                    }
                    Spacer()
                }
                .padding(.horizontal, 14)
                if !actor.intro.isEmpty {
                    Text(actor.intro)
                        .font(.subheadline).foregroundColor(DetailDark.ink.opacity(0.85))
                        .padding(.horizontal, 14)
                }
                Text(actor.isProducer ? "出品作品" : "参演作品")
                    .font(.system(size: 19, weight: .bold)).foregroundColor(DetailDark.ink)
                    .padding(.horizontal, 14)
                if let works {
                    if works.isEmpty {
                        Text("暂无作品").foregroundColor(DetailDark.ink.opacity(0.6))
                            .padding(.horizontal, 14)
                    } else {
                        DarkWallGrid(items: works)
                    }
                } else {
                    ProgressView().tint(.white)
                        .frame(maxWidth: .infinity).padding(.top, 30)
                }
            }
            .padding(.top, 16)
            .padding(.bottom, 30)
        }
        .background(DetailDark.bg.ignoresSafeArea())
        .preferredColorScheme(.dark)
        .navigationTitle(actor.name)
        .navigationBarTitleDisplayMode(.inline)
        .task { works = await app.castWorks(actor) }
    }
}

/// 详情域深色卡片：标题固定 #F5F1EA（ItemCard 随主题变，浅色下压不住深底）。
struct DarkItemCard: View {
    let item: Item
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            CoverImage(item: item)
            Text(item.title)
                .font(.system(size: 12, weight: .bold))
                .foregroundColor(DetailDark.ink)
                .lineLimit(2)
                .lineSpacing(4.2)
                .multilineTextAlignment(.leading)
                .frame(minHeight: 32.4, alignment: .topLeading)
                .padding(.top, 8)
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
        .padding(.horizontal, 18)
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
        if let group { return min(group, groupCount - 1) }
        let idx = episodes.firstIndex { $0.number == currentEpisode } ?? 0
        return idx / pageSize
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
        if let group { return min(group, groupCount - 1) }
        let idx = episodes.firstIndex { $0.number == currentEpisode } ?? 0
        return idx / pageSize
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
                        .background(ep.number == currentEpisode
                                    ? T.hex(0xE9C46A) : DetailDark.chipBG)
                        .foregroundColor(ep.number == currentEpisode
                                         ? T.hex(0x2B1D04) : DetailDark.ink)
                        .clipShape(RoundedRectangle(cornerRadius: 9))
                        .overlay(RoundedRectangle(cornerRadius: 9)
                            .stroke(ep.number == currentEpisode
                                    ? T.hex(0xE9C46A) : Color.white.opacity(0.14), lineWidth: 1))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14)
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
    private var timeObserver: Any? = nil
    private var endObserver: NSObjectProtocol? = nil
    private var statusObservation: NSKeyValueObservation? = nil
    private var timeControlObservation: NSKeyValueObservation? = nil
    /// 每次换集/重播递增，旧 item 的就绪回调直接作废。
    private var playGeneration = 0
    /// 用户意图播放（缓冲等待中也算）；暂停/停播时清掉。
    private var wantsPlay = false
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
        let asset = AVURLAsset(url: url)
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
        vc.canStartPictureInPictureAutomaticallyFromInline = true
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
    var onClose: (() -> Void)? = nil

    func attach(layer: AVPlayerLayer) {
        guard pip == nil,
              AVPictureInPictureController.isPictureInPictureSupported() else { return }
        pip = AVPictureInPictureController(playerLayer: layer)
        pip?.delegate = self
    }
    func start() -> Bool {
        guard let pip, pip.isPictureInPicturePossible else { return false }
        pip.startPictureInPicture()
        return true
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
    /// 弹幕上沿：避顶栏标题；横屏视频竖屏状态从画面顶起（不进上方黑边）。
    private func danmakuTopInset(size: CGSize, safeTop: CGFloat) -> CGFloat {
        let titleBottom = safeTop + 56
        let v = controller.videoSize
        guard v.width > v.height, v.height > 0, size.height > size.width else {
            return titleBottom
        }
        let videoTop = (size.height - size.width * v.height / v.width) / 2
        return max(videoTop, titleBottom)
    }

    var body: some View {
        let helper = pipHelper
        return GeometryReader { geo in
        ZStack {
            Color.black.ignoresSafeArea()
            PlayerLayerView(player: controller.player,
                            gravity: isPortraitVideo ? .resizeAspectFill : .resizeAspect,
                            onLayer: { layer in helper.attach(layer: layer) })
                .ignoresSafeArea()
            if isPublic {
                DanmakuOverlayView(item: item, episode: currentEpisode,
                                   player: controller.player,
                                   topInset: danmakuTopInset(
                                       size: CGSize(
                                           width: geo.size.width + geo.safeAreaInsets.leading
                                               + geo.safeAreaInsets.trailing,
                                           height: geo.size.height + geo.safeAreaInsets.top
                                               + geo.safeAreaInsets.bottom),
                                       safeTop: geo.safeAreaInsets.top),
                                   settings: danmakuSettings)
                    .ignoresSafeArea()
                    .allowsHitTesting(false)
            }
            PlayerGestureLayerView(
                player: controller.player, baseRate: controller.rate,
                currentEpisode: controller.episode, episodeCount: episodes.count,
                onToggleControls: { toggleControls() },
                onTogglePlay: { controller.togglePlay(); pokeControls() },
                onStepEpisode: { step($0) })
                .ignoresSafeArea()
            if controller.loading {
                ProgressView().tint(.white).scaleEffect(1.4)
            }
            if let error = controller.error {
                VStack(spacing: 12) {
                    Text(error).font(.system(size: 13)).foregroundColor(.white)
                        .multilineTextAlignment(.center)
                    Button {
                        Task { await play(controller.episode, resume: controller.position) }
                    } label: {
                        Text("重试")
                            .padding(.horizontal, 20).frame(height: 40)
                            .background(T.accent).foregroundColor(T.accentInk)
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }.padding(24)
            }
            if showControls {
                controlsOverlay
            }
            panelOverlay
            if showSequel { sequelOverlay }
        }
        }
        .navigationBarHidden(true)
        .onChange(of: panel) { if $0 == nil { pokeControls() } }
        .statusBar(hidden: !showControls)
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
                        if !sequel.isEmpty { showSequel = true }
                    }
                }
            }
            await play(startEpisode, resume: resumeSec)
            pokeControls()
        }
        .onDisappear {
            controlsTask?.cancel()
            controller.stop()
        }
    }

    // MARK: 控件层（安卓 PlayerActivity 手机形态）
    private var controlsOverlay: some View {
        VStack(spacing: 0) {
            // 顶栏：单行「剧名 · 第N集」16粗，无返回钮/时钟/副行（靠侧滑返回）
            HStack {
                Text("\(item.title) · 第 \(controller.episode) 集")
                    .font(.system(size: 16, weight: .bold))
                    .lineLimit(1)
                Spacer()
            }
            .foregroundColor(.white)
            .shadow(color: .black.opacity(0.8), radius: 3, y: 1)
            .padding(.horizontal, 18).padding(.top, 12)
            .frame(height: 44, alignment: .top)
            Spacer()
            if !controller.playing && !controller.loading {
                Button { controller.togglePlay(); pokeControls() } label: {
                    Image("player_play")
                        .resizable().scaledToFit()
                        .frame(width: 30, height: 30)
                        .frame(width: 62, height: 62)
                        .background(Color.black.opacity(0.35))
                        .clipShape(Circle())
                        .overlay(Circle().stroke(Color.white.opacity(0.6), lineWidth: 1.5))
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                Spacer()
            }
            bottomBar
        }
    }

    private var bottomBar: some View {
        VStack(spacing: 2) {
            // 纯图标胶囊（0x66292720 / 圆角26 / 描边 #796D53），无全宽渐变带；
            // 槽 37、倍速槽 64、图标 31，按钮少了整条居中收短
            HStack(spacing: 0) {
                barIcon(controller.playing ? "player_pause" : "player_play") {
                    controller.togglePlay()
                }
                barIcon("player_episodes") { panel = panel == .episodes ? nil : .episodes }
                if let speedIcon = speedIconName {
                    barIcon(speedIcon, wide: true) { panel = panel == .speed ? nil : .speed }
                } else {
                    barText(rateText) { panel = panel == .speed ? nil : .speed }
                }
                if isPublic {
                    barIcon(danmakuSettings.enabled ? "player_danmaku_on" : "player_danmaku_off") {
                        panel = panel == .danmaku ? nil : .danmaku
                    }
                    barIcon("player_comment") { panel = panel == .comments ? nil : .comments }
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
                // 竖屏视频藏全屏钮（横屏视频竖屏状态保留；已横屏留退出钮）
                if isLandscapeNow || !isPortraitVideo {
                    barIcon(isLandscapeNow ? "player_shrink" : "player_fullscreen") { rotate() }
                }
            }
            .padding(.horizontal, 8)
            .frame(height: 52)
            .background(T.hex(0x292720).opacity(0.4))
            .clipShape(Capsule())
            .overlay(Capsule().stroke(T.hex(0x796D53), lineWidth: 1))
            progressRow
        }
        .padding(.horizontal, 15).padding(.bottom, 16)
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
    private var isLandscapeNow: Bool {
        UIScreen.main.bounds.width > UIScreen.main.bounds.height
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

    private var sequelOverlay: some View {
        ZStack {
            Color.black.opacity(0.72).ignoresSafeArea()
            VStack(alignment: .leading, spacing: 14) {
                Text("全剧播完 · 续作推荐").font(.system(size: 18, weight: .bold))
                    .foregroundColor(.white)
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(alignment: .top, spacing: 10) {
                        ForEach(sequel.prefix(10)) { it in
                            NavigationLink(destination: DetailView(item: it)) {
                                ItemCard(item: it)
                            }.buttonStyle(.plain)
                        }
                    }
                }
                Button { showSequel = false } label: {
                    Text("关闭").font(.system(size: 13))
                        .padding(.horizontal, 12).frame(height: 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain).foregroundColor(.white.opacity(0.8))
            }
            .padding(20)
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
    private func rotate() {
        let isLandscape = UIScreen.main.bounds.width > UIScreen.main.bounds.height
        let target: UIInterfaceOrientation = isLandscape ? .portrait : .landscapeRight
        UIDevice.current.setValue(target.rawValue, forKey: "orientation")
        UIViewController.attemptRotationToDeviceOrientation()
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
            let url = try await app.streamURL(item: item, episode: ep, album: album)
            controller.play(url: url, resumeSec: resume)
        } catch {
            controller.loading = false
            controller.error = "播放失败：\(error.localizedDescription)"
        }
        pokeControls()
    }
}

// 本地离线播放（全屏自绘层 + 手势，与在线播放器同形态）
struct LocalPlayerView: View {
    @Environment(\.presentationMode) var presentationMode
    let entry: LocalDownload
    @State private var player: AVPlayer? = nil
    @State private var showControls = true

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if let player {
                PlayerLayerView(player: player, gravity: .resizeAspect)
                    .ignoresSafeArea()
                PlayerGestureLayerView(
                    player: player,
                    onToggleControls: { withAnimation { showControls.toggle() } })
                    .ignoresSafeArea()
            } else {
                ProgressView().tint(.white)
            }
            if showControls {
                VStack {
                    HStack(spacing: 10) {
                        Button { presentationMode.wrappedValue.dismiss() } label: {
                            Image(systemName: "chevron.left")
                                .font(.system(size: 18, weight: .semibold))
                                .frame(width: 40, height: 42)
                                .contentShape(Rectangle())
                        }
                        Text(entry.title).font(.system(size: 15, weight: .bold))
                            .lineLimit(1)
                        Spacer()
                        Text("离线").font(.system(size: 11, weight: .bold))
                            .padding(.horizontal, 8).padding(.vertical, 4)
                            .background(T.accent).foregroundColor(T.accentInk)
                            .clipShape(Capsule())
                    }
                    .foregroundColor(.white)
                    .padding(.horizontal, 8).padding(.top, 24)
                    Spacer()
                }
            }
        }
        .navigationBarHidden(true)
        .onAppear {
            try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
            try? AVAudioSession.sharedInstance().setActive(true)
            let url = AppState.localDownloadsDir().appendingPathComponent(entry.fileName)
            let p = AVPlayer(url: url)
            player = p
            p.play()
        }
        .onDisappear { player?.pause() }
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

// 相关作品：同系列归并合集卡（季数角标，点开季列表浮层；搜索结果不合集、相关合集）
struct RelatedGrid: View {
    let items: [Item]
    @State private var openGroup: [Item]? = nil
    private var groups: [[Item]] {
        var order: [String] = []
        var map: [String: [Item]] = [:]
        for it in items {
            let b = SeriesSort.base(it.title)
            if map[b] == nil { order.append(b) }
            map[b, default: []].append(it)
        }
        return order.map { SeriesSort.sorted(map[$0] ?? []) }
    }
    var body: some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: 3),
                  spacing: 16) {
            ForEach(groups, id: \.first?.id) { group in
                if let first = group.first {
                    if group.count > 1 {
                        Button { openGroup = group } label: {
                            ZStack(alignment: .topTrailing) {
                                DarkItemCard(item: first)
                                Text("共 \(group.count) 季")
                                    .font(.system(size: 10, weight: .bold))
                                    .padding(.horizontal, 6).padding(.vertical, 3)
                                    .background(T.accent).foregroundColor(T.accentInk)
                                    .clipShape(RoundedRectangle(cornerRadius: 4))
                                    .padding(5)
                            }
                            .contentShape(Rectangle())
                        }.buttonStyle(.plain)
                    } else {
                        NavigationLink(destination: DetailView(item: first)) {
                            DarkItemCard(item: first)
                        }.buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(.horizontal, 18)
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
                                        Text(it.metaLine).font(.system(size: 11))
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
                .navigationTitle("选择季")
                .navigationBarTitleDisplayMode(.inline)
            }.navigationViewStyle(.stack)
        }
    }
}
