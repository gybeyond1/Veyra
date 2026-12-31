import SwiftUI
import UIKit
import AVFoundation

// 我的（观看历史/我的收藏/我的预约/我的下载）+ 设置（安卓 settings 弹窗形态）+ 扫码。
// 安卓参数：my-heading h1 26、segmented 高51 圆角19 玻璃气泡、
// history-card 高118 圆角16（poster 78x104、状态字 #795800、标题 14、进度条 4）、
// library-count 12、empty-state 48/23 居中 13、settings-link 16/12、
// appearance-pop 标题 16、ap-row 14/600、ap-switch 47x28、quality-chip 高40 胶囊。


// iPad 全局令牌（安卓 Pad）：恒深色底 #0e1116，青 #12b8a6=T.accent2、
// 金 #d9a441=T.accent 已同值；边距 24、卡圆角 14 在各页 Pad 分支落。
// 手机形态一律走原值不动。
private func padPageBg(_ dark: Bool) -> Color {
    PadLayout.isPad ? T.hex(0x0E1116) : T.bg(dark)
}

/// Pad 设置长弹窗限宽 760 居中（pad.css .pop-settings-long），
/// 二级页同宽；手机形态原样全宽。
private struct PadSettingsWidth: ViewModifier {
    func body(content: Content) -> some View {
        if PadLayout.isPad {
            content
                .frame(maxWidth: 760)
                .frame(maxWidth: .infinity)
                .background(T.hex(0x0E1116).ignoresSafeArea())
        } else {
            content
        }
    }
}

private extension View {
    func padSettingsWidth() -> some View { modifier(PadSettingsWidth()) }
}

/// Pad 设置弹窗形态（pad.css .pop-scrim/.pop-settings-long）：
/// 居中弹窗宽 min(760,94vw)、高 max 92dvh、圆角 16，scrim
/// 黑 .62 + backdrop blur(4px) 背景墙模糊透出。呈现仍走壳层
/// .sheet，本桥只把被呈现 VC 的 preferredContentSize 钉到该尺寸、
/// 清掉 sheet 容器底色（圆角外透出背景），并给呈现方盖一层
/// 深色模糊；弹窗关闭时撤掉模糊。手机形态不挂本桥。
private struct PadSettingsModalChrome: UIViewRepresentable {
    final class Coordinator {
        var applied = false
        weak var blurView: UIView?
    }
    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        view.backgroundColor = .clear
        return view
    }
    func updateUIView(_ view: UIView, context: Context) {
        guard !context.coordinator.applied, view.window != nil else { return }
        context.coordinator.applied = true
        DispatchQueue.main.async {
            // 沿响应链找到被呈现的 VC，再上溯到 sheet 顶层 VC
            var responder: UIResponder? = view
            var presented: UIViewController? = nil
            while let current = responder {
                if let vc = current as? UIViewController,
                   vc.presentingViewController != nil {
                    presented = vc
                    break
                }
                responder = current.next
            }
            guard var top = presented else { return }
            while let parent = top.parent { top = parent }
            let screen = UIScreen.main.bounds.size
            top.preferredContentSize = CGSize(
                width: min(760, screen.width * 0.94),
                height: screen.height * 0.92)
            top.view.backgroundColor = .clear
            top.view.layer.cornerRadius = 16
            top.view.layer.masksToBounds = true
            // sheet 容器底色清掉，圆角外才透得出模糊背景墙
            var ancestor = top.view.superview
            for _ in 0..<2 {
                ancestor?.backgroundColor = .clear
                ancestor = ancestor?.superview
            }
            // 背景墙模糊：给呈现方盖深色模糊 + 暗罩，不挡点按
            if let presenter = top.presentingViewController {
                let blur = UIVisualEffectView(
                    effect: UIBlurEffect(style: .dark))
                blur.frame = presenter.view.bounds
                blur.autoresizingMask = [.flexibleWidth, .flexibleHeight]
                blur.isUserInteractionEnabled = false
                let dim = UIView(frame: blur.bounds)
                dim.backgroundColor = UIColor.black.withAlphaComponent(0.45)
                dim.autoresizingMask = [.flexibleWidth, .flexibleHeight]
                blur.contentView.addSubview(dim)
                presenter.view.addSubview(blur)
                context.coordinator.blurView = blur
            }
        }
    }
    static func dismantleUIView(_ view: UIView, coordinator: Coordinator) {
        coordinator.blurView?.removeFromSuperview()
    }
}

// MARK: 我的叶子（历史/收藏/预约/下载各一叶，294 扁平序列）
// 标题+分段栏由壳层 GroupChrome 钉住派生气泡，本叶只剩列表
// 滚动；常驻保活，落定为当前叶时刷新片单（预约叶另拉预约）。
struct LibraryLeaf: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    var id: String
    var isCurrent: Bool = false
    var scrollLocked: Bool = false
    @State private var cancelling: Set<String> = []

    private var dark: Bool { appearance.value.dark }

    var body: some View {
        ScrollView {
            Group {
                if id == "history" { historyPane }
                else if id == "bookmarks" { bookmarksPane }
                else if id == "reservations" { reservationsPane }
                else { DownloadsList() }
            }
            // 顶部让出壳层 chrome（手机标题+分段栏；Pad 无标题
            // 分段贴顶 22+51+下距），底部手机让 dock、Pad 让
            // 左下头像且列表延伸到其下
            .padding(.top, PadLayout.isPad ? 96 : 185)
            .padding(.bottom, PadLayout.isPad ? 120 : 110)
        }
        .scrollLock(scrollLocked)
        .background(padPageBg(dark))
        .onChange(of: isCurrent) { now in
            if now { refresh() }
        }
        .onChange(of: app.source) { _ in
            if isCurrent { refresh() }
        }
    }

    private func refresh() {
        Task {
            await app.refreshLibrary(app.libSource)
            if id == "bookmarks" {
                // 374 收藏合并预约状态（预计上线/已上线）
                await app.loadReservations()
            }
            if id == "reservations" {
                // 进预约页：拉表+本地核对（>6h 刷排期、到点查分集弹提醒）
                await app.loadReservations()
                await app.checkReservations()
            }
        }
    }

    // MARK: 各子页
    private func countLine(_ text: String) -> some View {
        Text(text).font(.system(size: 12)).foregroundColor(T.muted(dark))
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, PadLayout.isPad ? 24 : 17)
    }
    private func emptyState(_ text: String) -> some View {
        Text(text).font(.system(size: 13)).foregroundColor(T.muted(dark))
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 23).padding(.vertical, 48)
    }

    private var historyPane: some View {
        let rows = app.historyItems(app.libSource)
        return VStack(alignment: .leading, spacing: 0) {
            countLine("最近观看的 \(rows.count) 部作品")
            if rows.isEmpty {
                emptyState("还没有观看记录，播放作品后会出现在这里")
            } else {
                // Pad 历史双列卡片墙（pad.css 我的页同一套封面卡
                // 思路：横屏两列历史卡，不拉满成一条长行）
                LazyVGrid(
                    columns: Array(
                        repeating: GridItem(.flexible(), spacing: 16),
                        count: PadLayout.isPad ? 2 : 1),
                    spacing: PadLayout.isPad ? 16 : 10) {
                    ForEach(rows, id: \.item.id) { row in
                        NavigationLink(destination: DetailView(item: row.item)) {
                            historyCard(row.item, row.progress)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, PadLayout.isPad ? 24 : 17).padding(.top, 17)
            }
        }
    }

    private func historyCard(_ item: Item, _ progress: ProgressInfo) -> some View {
        HStack(spacing: 12) {
            CoverImage(item: item)
                .frame(width: 78, height: 104)
                .clipShape(RoundedRectangle(cornerRadius: 9))
            VStack(alignment: .leading, spacing: 6) {
                Text((progress.completed ? "已看完" : "继续观看")
                     + " · 第 \(progress.episode) 集")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundColor(dark ? T.accent : T.hex(0x795800))
                Text(item.title)
                    .font(.system(size: 14, weight: .bold))
                    .foregroundColor(T.text(dark)).lineLimit(2)
                Spacer(minLength: 0)
                historyProgress(progress)
                Text(progress.completed ? "打开详情选择剧集"
                     : "已看 \(Int(progress.positionMs / 60000)) 分钟")
                    .font(.system(size: 10))
                    .foregroundColor(T.muted(dark))
            }
            Spacer()
        }
        .padding(10)
        .frame(minHeight: 118)
        .background(T.surface(dark))
        .clipShape(RoundedRectangle(cornerRadius: PadLayout.isPad ? 14 : 16))
        .contentShape(Rectangle())
    }

    private func historyProgress(_ p: ProgressInfo) -> some View {
        let fraction = p.completed ? 1
            : (p.durationMs > 0 ? min(1, max(0, p.positionMs / p.durationMs)) : 0)
        return GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(T.line(dark))
                Capsule().fill(T.accent)
                    .frame(width: geo.size.width * CGFloat(fraction))
            }
        }
        .frame(height: 4)
    }

    private var bookmarksPane: some View {
        let items = app.bookmarks(app.libSource)
        return VStack(alignment: .leading, spacing: 0) {
            countLine("已收藏 \(items.count) 部作品")
            if items.isEmpty {
                emptyState("还没有收藏作品")
            } else {
                WallGrid(items: items, subOf: { item in
                    // 374 预约收藏：未上线显预计上线、已上线显已上线，
                    // 点进详情按分集判定预约态/可播态
                    if let r = app.reservationItems(app.libSource)
                        .first(where: { $0.item.id == item.id }) {
                        return r.isAvailable ? "已上线"
                            : (r.scheduleText.isEmpty
                               ? "预计上线时间待公布" : r.scheduleText)
                    }
                    if item.upcoming || item.schedulePublishTime > 0 {
                        let text = ScheduleParse.expectedText(
                            time: item.schedulePublishTime,
                            info: item.subInfo, num: item.subscribeNum)
                        return text.isEmpty ? "预计上线时间待公布" : text
                    }
                    return "已收藏"
                }).padding(.top, 17)
            }
        }
    }

    private var reservationsPane: some View {
        let rows = app.reservationItems(app.libSource)
        return VStack(alignment: .leading, spacing: 0) {
            if rows.isEmpty {
                emptyState("还没有预约的剧，未上线的剧在详情页点「立即预约」，上线后会提醒你")
            } else {
                countLine("已预约 \(rows.count) 部作品")
                LazyVGrid(columns: Array(
                              repeating: GridItem(
                                  .flexible(),
                                  spacing: PadLayout.isPad ? 16 : 10),
                              count: PadLayout.wallColumns(
                                  width: UIScreen.main.bounds.width)),
                          spacing: PadLayout.isPad ? 22 : 18) {
                    ForEach(rows) { entry in
                        reservationCard(entry)
                    }
                }
                .padding(.horizontal, PadLayout.margin).padding(.top, 17)
            }
        }
    }

    // 安卓 reservationCard：网格卡 + 右上取消预约胶囊
    private func reservationCard(_ entry: ReservationInfo) -> some View {
        ZStack(alignment: .topTrailing) {
            NavigationLink(destination: DetailView(item: entry.item)) {
                ItemCard(item: entry.item,
                         sub: (entry.isAvailable ? "已上线"
                            : (entry.scheduleText.isEmpty
                               ? "预计上线时间待公布" : entry.scheduleText))
                            + (entry.downloadNote.isEmpty
                               ? "" : " · " + entry.downloadNote))
            }
            .buttonStyle(.plain)
            .simultaneousGesture(TapGesture().onEnded {
                // 371 已上线预约点进详情即从预约去除
                if entry.isAvailable {
                    Task { try? await app.cancelReservation(entry) }
                }
            })
            Button {
                cancelling.insert(entry.id)
                Task {
                    do {
                        try await app.cancelReservation(entry)
                        app.showToast("已取消预约")
                    } catch {
                        app.showToast("取消预约失败：\(error.localizedDescription)")
                    }
                    cancelling.remove(entry.id)
                }
            } label: {
                Text(cancelling.contains(entry.id) ? "取消中…" : "取消预约")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundColor(.white)
                    .padding(.horizontal, 10)
                    .frame(minHeight: 32)
                    .background(Color(red: 8 / 255, green: 11 / 255,
                                      blue: 15 / 255).opacity(0.72))
                    .clipShape(Capsule())
                    .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .disabled(cancelling.contains(entry.id))
            .padding(6)
        }
    }
}

// MARK: 我的下载（本机离线包 + 本机合并成品 + 服务器/NAS 任务）
struct DownloadsList: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    @State private var tasks: [DownloadTaskInfo] = []
    @State private var locals: [LocalDownload] = []
    @State private var loading = false
    @State private var error: String? = nil
    @State private var pulling: Set<String> = []
    @State private var devices: [DeviceInfo] = []

    private var dark: Bool { appearance.value.dark }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            OfflineDownloadsView()
            if !locals.isEmpty {
                downloadGrid {
                    ForEach(locals) { entry in localCard(entry) }
                }
            }
            VStack(alignment: .leading, spacing: 10) {
                if loading && tasks.isEmpty {
                    Text("正在加载…").font(.system(size: 12))
                        .foregroundColor(T.muted(dark))
                        .frame(maxWidth: .infinity).padding(.vertical, 26)
                } else if let error, tasks.isEmpty {
                    Text(error).font(.system(size: 13))
                        .foregroundColor(T.muted(dark))
                        .padding(.horizontal, PadLayout.isPad ? 24 : 17)
                } else if tasks.isEmpty && locals.isEmpty
                            && DownloadRemoteCenter.shared.packs.isEmpty {
                    Text("还没有下载任务，在详情页点「下载」创建")
                        .font(.system(size: 13)).foregroundColor(T.muted(dark))
                        .padding(.horizontal, PadLayout.isPad ? 24 : 17)
                } else {
                    downloadGrid {
                        ForEach(tasks) { task in taskCard(task) }
                    }
                }
            }
            deviceSection
        }
        .task {
            await reload()
            // 有进行中任务时轮询进度（安卓 downloadsTimer 同口径）
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                if Task.isCancelled { break }
                if tasks.contains(where: { $0.isActive }) { await reload() }
            }
        }
        .onChange(of: app.sourceEpoch) { _ in
            tasks = []
            Task { await reload() }
        }
    }

    /// Pad 下载双列墙（边距 24、列/行距 16）；统一列表靠卡内
    /// 标签区分本机/NAS/其他设备，不分设备标题。手机单列原样。
    @ViewBuilder
    private func downloadGrid<Content: View>(
        @ViewBuilder content: () -> Content) -> some View {
        if PadLayout.isPad {
            LazyVGrid(columns: Array(
                          repeating: GridItem(.flexible(), spacing: 16),
                          count: 2),
                      spacing: 16) {
                content()
            }
            .padding(.horizontal, 24)
        } else {
            VStack(alignment: .leading, spacing: 10) { content() }
        }
    }

    // 本机合并成品卡：同安卓 download-card 形态，点封面进融合播放器
    private func localCard(_ entry: LocalDownload) -> some View {
        let item = Item(id: entry.seriesId ?? entry.id, title: entry.title,
                        cover: entry.cover ?? "",
                        site: entry.site ?? "")
        let url = AppState.localDownloadsDir()
            .appendingPathComponent(entry.fileName)
        return HStack(alignment: .top, spacing: 12) {
            VStack(spacing: 6) {
                NavigationLink(destination: PlayerView(
                    item: item,
                    episodes: [Episode(number: 1, vid: "")],
                    album: false, startEpisode: 1, resumeSec: 0,
                    downloadURLs: [1: url])) {
                    CoverImage(item: item)
                        .frame(width: 78, height: 104)
                        .clipShape(RoundedRectangle(cornerRadius: 9))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                Text("本地播放")
                    .font(.system(size: 10)).foregroundColor(T.muted(dark))
            }
            VStack(alignment: .leading, spacing: 0) {
                Text(entry.title.isEmpty ? "未知剧集" : entry.title)
                    .font(.system(size: 14, weight: .bold))
                    .foregroundColor(T.text(dark)).lineLimit(2)
                HStack(spacing: 6) {
                    Text(PadLayout.isPad ? "本机" : "手机 · 本机")
                        .font(.system(size: 10, weight: .bold))
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .background((PadLayout.isPad ? T.accent2 : T.hex(0x2F7FE0)).opacity(0.14))
                        .foregroundColor((PadLayout.isPad ? T.accent2 : T.hex(0x2F7FE0)))
                        .clipShape(Capsule())
                    Text("已下载 · 已合并")
                        .font(.system(size: 11))
                        .padding(.horizontal, 9).padding(.vertical, 3)
                        .foregroundColor(T.muted(dark))
                        .overlay(Capsule().stroke(T.line(dark), lineWidth: 1))
                        .clipShape(Capsule())
                }
                .padding(.top, 7).padding(.bottom, 8)
                GeometryReader { geo in
                    Capsule().fill(T.accent).frame(width: geo.size.width)
                }
                .frame(height: 5)
                HStack(spacing: 10) {
                    NavigationLink(destination: PlayerView(
                        item: item,
                        episodes: [Episode(number: 1, vid: "")],
                        album: false, startEpisode: 1, resumeSec: 0,
                        downloadURLs: [1: url])) {
                        Text("播放")
                            .font(.system(size: 12, weight: .semibold))
                            .padding(.horizontal, 14).frame(minHeight: 36)
                            .background((PadLayout.isPad ? T.accent2 : T.hex(0x2F7FE0)))
                            .foregroundColor(.white)
                            .clipShape(RoundedRectangle(cornerRadius: 9))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    Spacer()
                    actionButton("删除") {
                        AppState.deleteLocalDownload(entry)
                        locals = app.localDownloadsInCurrentSite()
                    }
                }
                .padding(.top, 8)
            }
            .padding(.horizontal, 14).padding(.vertical, 13)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(T.surface(dark))
            .overlay(RoundedRectangle(cornerRadius: PadLayout.isPad ? 14 : 13)
                .stroke(T.line(dark), lineWidth: 1))
            .clipShape(RoundedRectangle(cornerRadius: PadLayout.isPad ? 14 : 13))
        }
        .padding(.horizontal, PadLayout.isPad ? 0 : 17)
    }

    // 安卓 download-card：封面 78x104 + 任务卡（标题/来源徽标/状态/进度/动作）
    private func taskCard(_ task: DownloadTaskInfo) -> some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(spacing: 6) {
                // 点封面直接播（跨设备/NAS，未合并逐集播）：此前封面
                // 不是按钮，点了没反应（Gy 2026-12-21）
                NavigationLink(destination: DownloadTaskPlayerView(task: task)) {
                    CoverImage(item: Item(id: task.seriesId, title: task.title,
                                          cover: task.cover,
                                          site: task.site.isEmpty
                                              ? (app.source == "hongguo" ? "" : app.source)
                                              : task.site))
                        .frame(width: 78, height: 104)
                        .clipShape(RoundedRectangle(cornerRadius: 9))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                Text(task.reservationPending ? "等待上线"
                     : locals.contains(where: { $0.id == task.id })
                     ? "本地播放" : "播放 NAS 成品")
                    .font(.system(size: 10)).foregroundColor(T.muted(dark))
            }
            VStack(alignment: .leading, spacing: 0) {
                Text(task.title.isEmpty ? "未知剧集" : task.title)
                    .font(.system(size: 14, weight: .bold))
                    .foregroundColor(T.text(dark)).lineLimit(2)
                HStack(spacing: 6) {
                    Text(task.reservationPending
                         ? (task.downloadTargetName.isEmpty ? "预约下载" : task.downloadTargetName)
                         : "NAS")
                        .font(.system(size: 10, weight: .bold))
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .background(T.accent.opacity(0.22))
                        .foregroundColor(dark ? T.accent : T.hex(0x7A5500))
                        .clipShape(Capsule())
                    Text(task.statusText)
                        .font(.system(size: 11))
                        .padding(.horizontal, 9).padding(.vertical, 3)
                        .background(task.isActive ? T.accent : Color.clear)
                        .foregroundColor(task.isActive ? T.hex(0x242119)
                                         : T.muted(dark))
                        .overlay(Capsule().stroke(
                            task.isActive ? T.accent : T.line(dark), lineWidth: 1))
                        .clipShape(Capsule())
                    Text(metaText(task))
                        .font(.system(size: 11)).foregroundColor(T.muted(dark))
                        .lineLimit(1)
                }
                .padding(.top, 7).padding(.bottom, 8)
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Capsule().fill(padPageBg(dark))
                        Capsule().fill(T.accent)
                            .frame(width: geo.size.width
                                   * CGFloat(min(100, max(0, task.percent)) / 100))
                    }
                }
                .frame(height: 5)
                if !task.error.isEmpty {
                    Text(task.error)
                        .font(.system(size: 11))
                        .foregroundColor(T.hex(0xBB3C2D))
                        .padding(.horizontal, 6).padding(.vertical, 4)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(T.hex(0xBB3C2D).opacity(0.06))
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                        .padding(.top, 8)
                }
                taskActions(task).padding(.top, 8)
            }
            .padding(.horizontal, 14).padding(.vertical, 13)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(T.surface(dark))
            .overlay(RoundedRectangle(cornerRadius: PadLayout.isPad ? 14 : 13)
                .stroke(T.line(dark), lineWidth: 1))
            .clipShape(RoundedRectangle(cornerRadius: PadLayout.isPad ? 14 : 13))
        }
        .padding(.horizontal, PadLayout.isPad ? 0 : 17)
    }

    private func metaText(_ task: DownloadTaskInfo) -> String {
        if task.reservationPending { return task.detail }
        var parts = ["\(task.doneCount)/\(task.totalCount) 集"]
        if task.status == "merging" {
            parts.append(task.detail.isEmpty ? "合并中" : task.detail)
        } else if task.doneCount == task.totalCount && !task.isActive
                    && task.totalCount > 0 {
            parts.append("已下载全部集")
        } else if !task.failedEpisodes.isEmpty {
            parts.append("失败 \(task.failedEpisodes.count) 集")
        }
        if task.isActive && task.status != "merging" && !task.detail.isEmpty {
            parts.append(task.detail)
        }
        return parts.joined(separator: " · ")
    }

    @ViewBuilder
    private func taskActions(_ task: DownloadTaskInfo) -> some View {
        HStack(spacing: 10) {
            if task.reservationPending {
                if task.status == "reservation_pending" {
                    actionButton("取消预约下载") {
                        Task {
                            do {
                                try await app.cancelReservationDownload(
                                    seriesId: task.seriesId,
                                    source: task.source.isEmpty ? "hongguo" : task.source)
                                app.showToast("已取消预约下载")
                                await reload()
                            } catch { app.showToast(error.localizedDescription) }
                        }
                    }
                }
                Spacer()
            } else {
            // 重试失败集：ready/downloading/failed（合并失败除外）且有失败集
            if !task.failedEpisodes.isEmpty,
               ["ready", "downloading"].contains(task.status)
                || (task.status == "failed" && !task.error.contains("合并失败")) {
                actionButton("重试失败\(task.failedEpisodes.count)集", primary: true) {
                    Task {
                        do {
                            try await app.retryFailedTask(task.id)
                            app.showToast("已开始重试失败集")
                            await reload()
                        } catch { app.showToast(error.localizedDescription) }
                    }
                }
            }
            // 手动合并：ready 或合并失败
            if !task.isActive,
               task.status == "ready"
                || (["failed", "done"].contains(task.status)
                    && task.error.contains("合并失败")) {
                actionButton("合并", primary: true) {
                    Task {
                        do {
                            try await app.mergeTask(task.id)
                            app.showToast("开始合并")
                            await reload()
                        } catch { app.showToast(error.localizedDescription) }
                    }
                }
            }
            if task.status == "done" {
                if locals.contains(where: { $0.id == task.id }) {
                    Text("已拉回本机").font(.system(size: 11))
                        .foregroundColor(T.muted(dark))
                } else {
                    actionButton(pulling.contains(task.id) ? "拉取中…" : "拉回本机离线") {
                        pulling.insert(task.id)
                        Task {
                            do {
                                _ = try await app.pullMergedToLocal(task) { _ in }
                                locals = app.localDownloadsInCurrentSite()
                                app.showToast("已下载到本机，可离线播放")
                            } catch {
                                app.showToast(error.localizedDescription)
                            }
                            pulling.remove(task.id)
                        }
                    }
                    .disabled(pulling.contains(task.id))
                }
            }
            Spacer()
            // 合并中不给取消/删除（后端删任务会 rm 分集目录，ffmpeg 正在读）
            if task.isActive && task.status != "merging" {
                actionButton("取消") {
                    Task {
                        do {
                            try await app.deleteTask(task.id)
                            await reload()
                        } catch { app.showToast(error.localizedDescription) }
                    }
                }
            } else if !task.isActive {
                actionButton("删除") {
                    Task {
                        do {
                            try await app.deleteTask(task.id)
                            await reload()
                        } catch { app.showToast(error.localizedDescription) }
                    }
                }
            }
            }
        }
    }

    private func actionButton(_ title: String, primary: Bool = false,
                              action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 12, weight: primary ? .semibold : .regular))
                .padding(.horizontal, 14).frame(minHeight: 36)
                .background(primary ? (PadLayout.isPad ? T.accent2 : T.hex(0x2F7FE0)) : padPageBg(dark))
                .foregroundColor(primary ? .white : T.text(dark))
                .overlay(RoundedRectangle(cornerRadius: 9)
                    .stroke(primary ? (PadLayout.isPad ? T.accent2 : T.hex(0x2F7FE0)) : T.line(dark), lineWidth: 1))
                .clipShape(RoundedRectangle(cornerRadius: 9))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    // 其他设备下载（同账号在线设备，未合并逐集播）
    @ViewBuilder
    private var deviceSection: some View {
        let rows: [(DeviceInfo, DeviceTaskInfo)] = devices
            .filter { $0.id != DeviceLinkCenter.shared.deviceId && $0.online }
            .flatMap { device in device.tasks.map { (device, $0) } }
        if !rows.isEmpty {
            downloadGrid {
                ForEach(rows, id: \.1.id) { device, task in
                    deviceCard(device, task)
                }
            }
        }
    }

    private func deviceCard(_ device: DeviceInfo,
                            _ task: DeviceTaskInfo) -> some View {
        let base = device.lanURL.hasSuffix("/")
            ? String(device.lanURL.dropLast()) : device.lanURL
        let encoded = task.id.addingPercentEncoding(
            withAllowedCharacters: .alphanumerics) ?? task.id
        var urls: [Int: URL] = [:]
        if task.merged {
            if let u = URL(string: "\(base)/file/\(encoded)/0?t=\(device.lanToken)") {
                urls[1] = u
            }
        } else {
            for n in task.episodes {
                if let u = URL(string: "\(base)/file/\(encoded)/\(n)?t=\(device.lanToken)") {
                    urls[n] = u
                }
            }
        }
        let numbers = urls.keys.sorted()
        let item = Item(id: task.id, title: task.title, cover: task.cover)
        return HStack(alignment: .top, spacing: 12) {
            VStack(spacing: 6) {
                NavigationLink(destination: PlayerView(
                    item: item,
                    episodes: numbers.map { Episode(number: $0, vid: "") },
                    album: false, startEpisode: numbers.first ?? 1,
                    resumeSec: 0, downloadURLs: urls)) {
                    CoverImage(item: item)
                        .frame(width: 78, height: 104)
                        .clipShape(RoundedRectangle(cornerRadius: 9))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(urls.isEmpty)
                Text("播放\(device.platformLabel)成品")
                    .font(.system(size: 10)).foregroundColor(T.muted(dark))
                    .multilineTextAlignment(.center)
            }
            VStack(alignment: .leading, spacing: 0) {
                Text(task.title.isEmpty ? "未知剧集" : task.title)
                    .font(.system(size: 14, weight: .bold))
                    .foregroundColor(T.text(dark)).lineLimit(2)
                HStack(spacing: 6) {
                    Text("\(device.platformLabel) · \(device.name)")
                        .font(.system(size: 10, weight: .bold))
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .background((PadLayout.isPad ? T.accent2 : T.hex(0x2F7FE0)).opacity(0.14))
                        .foregroundColor((PadLayout.isPad ? T.accent2 : T.hex(0x2F7FE0)))
                        .clipShape(Capsule())
                    Text(task.merged ? "已下载 · 已合并"
                         : urls.isEmpty ? "还没下完" : "已下载 · 分集")
                        .font(.system(size: 11))
                        .padding(.horizontal, 9).padding(.vertical, 3)
                        .foregroundColor(T.muted(dark))
                        .overlay(Capsule().stroke(T.line(dark), lineWidth: 1))
                        .clipShape(Capsule())
                    Text("\(task.doneCount)/\(task.totalCount) 集")
                        .font(.system(size: 11)).foregroundColor(T.muted(dark))
                }
                .padding(.top, 7).padding(.bottom, 8)
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Capsule().fill(padPageBg(dark))
                        Capsule().fill(T.accent)
                            .frame(width: geo.size.width
                                   * CGFloat(min(100, max(0, task.percent))) / 100)
                    }
                }
                .frame(height: 5)
            }
            .padding(.horizontal, 14).padding(.vertical, 13)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(T.surface(dark))
            .overlay(RoundedRectangle(cornerRadius: PadLayout.isPad ? 14 : 13)
                .stroke(T.line(dark), lineWidth: 1))
            .clipShape(RoundedRectangle(cornerRadius: PadLayout.isPad ? 14 : 13))
        }
        .padding(.horizontal, PadLayout.isPad ? 0 : 17)
    }

    private func reload() async {
        loading = true
        do {
            tasks = try await app.downloadTasks()
            error = nil
        } catch let e {
            error = e.localizedDescription
        }
        locals = app.localDownloadsInCurrentSite()
        devices = (try? await app.backendDevices()) ?? devices
        loading = false
    }
}

/// NAS/跨设备下载任务播放：先问后端每集文件在不在，未合并逐集播、
/// 已合并且分集被清则播合并成品；进融合播放器上下滑切集。
struct DownloadTaskPlayerView: View {
    @EnvironmentObject var app: AppState
    let task: DownloadTaskInfo
    @State private var urls: [Int: URL]? = nil
    @State private var numbers: [Int] = []

    var body: some View {
        Group {
            if let urls {
                PlayerView(
                    item: Item(id: task.seriesId, title: task.title,
                               cover: task.cover,
                               site: task.site.isEmpty
                                   ? (app.source == "hongguo" ? "" : app.source)
                                   : task.site),
                    episodes: numbers.map { Episode(number: $0, vid: "") },
                    album: false,
                    startEpisode: numbers.first ?? 1, resumeSec: 0,
                    downloadURLs: urls,
                    downloadHeaders: app.token.isEmpty
                        ? [:] : ["Authorization": "Bearer \(app.token)"])
            } else {
                ZStack {
                    Color.black.ignoresSafeArea()
                    ProgressView().tint(T.hex(0xFFD45B))
                }
                .navigationBarHidden(true)
            }
        }
        .task {
            var present = await app.downloadTaskEpisodeNumbers(task.id)
            if present.isEmpty && task.status != "done" {
                present = task.episodeNumbers
            }
            var map: [Int: URL] = [:]
            for n in present {
                if let u = app.downloadFileURL(taskId: task.id, index: n) {
                    map[n] = u
                }
            }
            if map.isEmpty, let merged = app.downloadFileURL(
                taskId: task.id, index: 0) {
                // 分集已被合并清理：播合并成品（单集形态）
                numbers = [1]
                map = [1: merged]
            } else {
                numbers = present
            }
            urls = map
        }
    }
}

// MARK: 设置（安卓 settingsListHtml 六行入口 + 二级弹窗：账号管理/取址方式/
// 内容与网络/远程服务器/外观/关于 Veyra；后端地址登录时填、设备管理在
// 管理员后台，设置页不再设后端地址/我的设备/诊断入口）
struct SettingsView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    @Environment(\.presentationMode) var presentationMode
    // 单 item 呈现（同视图多 .sheet 只认一个，设置行点了没反应的根因）
    enum SettingsSheet: Identifiable {
        case account, route, proxy, remote, appearance, about, avatar, update
        var id: Int { hashValue }
    }
    @State private var activeSheet: SettingsSheet? = nil
    // Pad 单页分组卡内联状态（pad-settings.js 各段展开/表单）
    @Environment(\.openURL) var openURL
    @ObservedObject private var remoteStore = RemoteServerStore.shared
    @State private var padShowPassword = false
    @State private var padOldPassword = ""
    @State private var padNewPassword = ""
    @State private var padPasswordBusy = false
    enum PadConfirm: Identifiable {
        case logout, remoteDelete
        var id: Int { hashValue }
    }
    @State private var padConfirm: PadConfirm? = nil
    @State private var padProxyText = ""
    @State private var padRemoteFormOpen = false
    @State private var padRemoteEditingId: String? = nil
    @State private var padRemoteDraft = RemoteServerConfig()
    @State private var padRemotePortText = ""
    @State private var padRemotePassword = ""
    @State private var padRemoteTestResult = ""

    private var dark: Bool { appearance.value.dark }

    var body: some View {
        if PadLayout.isPad {
            padBody
        } else {
            phoneBody
        }
    }

    // 手机形态原样：六行入口 + 二级弹窗，不动
    private var phoneBody: some View {
        NavigationView {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    Text("设置").font(.system(size: 26, weight: .bold))
                        .foregroundColor(T.text(dark))
                        .padding(.top, 12).padding(.bottom, 8)
                    settingsRow("账号管理",
                                app.user?.username ?? "登录或注册账号") {
                        activeSheet = .account
                    }
                    settingsRow("取址方式", app.routeSummary) { activeSheet = .route }
                    // Pad 设置无「外观」整段（268 已删）、无清理
                    // 缓存/崩溃日志/链路检测/设备管理；原「内容与
                    // 网络」改名「私密模式」，切源仍在首页顶栏。
                    settingsRow(PadLayout.isPad ? "私密模式" : "内容与网络",
                                (app.source == "hongguo" ? "公开模式 · " : "私密模式 · ")
                                + app.proxySummary) { activeSheet = .proxy }
                    settingsRow("远程服务器", "SMB / WebDAV / FTP") {
                        activeSheet = .remote
                    }
                    if !PadLayout.isPad {
                        settingsRow("外观", appearance.summary) {
                            activeSheet = .appearance
                        }
                    }
                    settingsRow("关于 Veyra", "项目地址 · GPL-3.0 开源") {
                        activeSheet = .about
                    }
                }
                .padding(.horizontal, PadLayout.isPad ? 24 : 17).padding(.bottom, 24)
                // Pad 设置长弹窗宽 760 居中（pad.css
                // .pop-settings-long），不拉满横屏
                .frame(maxWidth: PadLayout.isPad ? 760 : .infinity,
                       alignment: .leading)
                .frame(maxWidth: .infinity)
            }
            .background(padPageBg(dark))
            .navigationBarHidden(true)
            .sheet(item: $activeSheet) { sheet in
                // 288 设置二级补 EdgeSwipeBack：双侧边缘内滑逐层
                // 退回设置根，不再只能下滑 sheet
                switch sheet {
                case .account:
                    AccountSettingsView(onLogout: {
                        activeSheet = nil
                        presentationMode.wrappedValue.dismiss()
                    })
                    .edgeSwipeBack(source: "设置二级-账号") { activeSheet = nil }
                    .padSettingsWidth()
                case .route:
                    RouteSettingsView()
                        .edgeSwipeBack(source: "设置二级-取址") { activeSheet = nil }
                    .padSettingsWidth()
                case .proxy:
                    PrivateNetworkView()
                        .edgeSwipeBack(source: "设置二级-网络") { activeSheet = nil }
                    .padSettingsWidth()
                case .remote:
                    RemoteServersView()
                        .edgeSwipeBack(source: "设置二级-远程") { activeSheet = nil }
                    .padSettingsWidth()
                case .appearance:
                    AppearanceView()
                        .edgeSwipeBack(source: "设置二级-外观") { activeSheet = nil }
                    .padSettingsWidth()
                case .about:
                    AboutView()
                        .edgeSwipeBack(source: "设置二级-关于") { activeSheet = nil }
                    .padSettingsWidth()
                case .avatar, .update:
                    // Pad 单页专用，手机形态不触发
                    EmptyView()
                }
            }
        }
        .navigationViewStyle(.stack)
    }

    private func settingsRow(_ title: String, _ sub: String,
                             action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(title).font(.system(size: 16, weight: .semibold))
                        .foregroundColor(T.text(dark))
                    Text(sub).font(.system(size: 12))
                        .foregroundColor(T.muted(dark)).lineLimit(1)
                }
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundColor(T.muted(dark))
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 14)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .overlay(alignment: .top) {
            Rectangle().fill(T.line(dark)).frame(height: 1)
        }
    }

    // MARK: Pad 设置（pad-settings.js openSettings + pad.css 逐段移植：
    // pop-scrim 黑 .62 模糊4、pop-panel.pop-settings-long 宽
    // min(760,94vw) 高 max 92dvh 圆角16 底 #141a22 内距 24/26、
    // pop-head sticky、settings-group 分组卡五段内联展开不叠二级；
    // 数值均为 pad.css 原值 1:1 落 pt）
    private var padBody: some View {
        VStack(spacing: 0) {
            // pop-head：sticky top:-24，padding 12/0/10，margin-bottom 6
            HStack(alignment: .top, spacing: 16) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("设置")
                        .font(.system(size: 22, weight: .bold))
                        .foregroundColor(T.text(true))
                    Text("改动即时保存")
                        .font(.system(size: 13))
                        .foregroundColor(T.muted(true))
                }
                Spacer()
                // pop-close：44 圆，底白 .05，边 line，字 text-2 15
                Button {
                    presentationMode.wrappedValue.dismiss()
                } label: {
                    Text("✕")
                        .font(.system(size: 15))
                        .foregroundColor(T.text2(true))
                        .frame(width: 44, height: 44)
                        .background(Color.white.opacity(0.05))
                        .overlay(Circle().stroke(T.line(true), lineWidth: 1))
                        .clipShape(Circle())
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 26)
            .padding(.top, 36)
            .padding(.bottom, 10)
            .background(T.hex(0x141A22))
            ScrollView {
                // settings-group margin-bottom 16
                VStack(alignment: .leading, spacing: 16) {
                    padAccountGroup
                    padLinkGroup
                    padContentGroup
                    padRemotesGroup
                    padAboutGroup
                }
                .padding(.horizontal, 26)
                .padding(.top, 6)
                .padding(.bottom, 40)
            }
        }
        .background(T.hex(0x141A22))
        .clipShape(RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16)
            .stroke(T.line(true), lineWidth: 1))
        .shadow(color: Color.black.opacity(0.55), radius: 40, y: 32)
        .background(PadSettingsModalChrome())
        .modifier(PadSettingsPresentation())
        .onAppear { padProxyText = app.proxyAddress }
        // 单 item alert/sheet（同视图多 alert/sheet 只认一个）
        .alert(item: $padConfirm) { confirm in
            switch confirm {
            case .logout:
                return Alert(
                    title: Text("退出登录"),
                    message: Text("退出后需要重新登录，片单与历史保存在云端。"),
                    primaryButton: .cancel(Text("取消")),
                    secondaryButton: .destructive(Text("退出")) {
                        Task {
                            await app.logout()
                            presentationMode.wrappedValue.dismiss()
                        }
                    })
            case .remoteDelete:
                return Alert(
                    title: Text("删除服务器"),
                    message: Text("删除后将无法再传到这台服务器。"),
                    primaryButton: .cancel(Text("取消")),
                    secondaryButton: .destructive(Text("删除")) {
                        if let id = padRemoteEditingId {
                            remoteStore.remove(id: id)
                        }
                        padCloseRemoteForm()
                    })
            }
        }
        .sheet(item: $activeSheet) { sheet in
            switch sheet {
            case .avatar:
                AvatarPicker { image in
                    activeSheet = nil
                    guard let image else { return }
                    Task {
                        guard let jpeg =
                            AccountSettingsView.avatarJPEG(image)
                        else {
                            app.showToast("头像处理失败"); return
                        }
                        do {
                            try await app.uploadAvatar(jpeg: jpeg)
                            app.showToast("头像已更换")
                        } catch {
                            app.showToast(error.localizedDescription)
                        }
                    }
                }
            case .update:
                UpdateCheckView()
                    .edgeSwipeBack(source: "检查更新") { activeSheet = nil }
                    .padSettingsWidth()
            default:
                EmptyView()
            }
        }
    }

    // settingsSection：settings-group 卡 + h3 青 16 + sub 12.5
    private func padGroup<Content: View>(
        _ title: String, _ sub: String,
        @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(title)
                .font(.system(size: 16, weight: .bold))
                .foregroundColor(T.accent2)
                .padding(.bottom, 4)
            Text(sub)
                .font(.system(size: 12.5))
                .foregroundColor(T.muted(true))
                .padding(.bottom, 14)
            content()
        }
        .padding(.vertical, 20).padding(.horizontal, 22)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(T.surface(true))
        .overlay(RoundedRectangle(cornerRadius: 16)
            .stroke(T.line(true), lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 16))
    }

    // settings-entry：min-h58、padding 12/16、圆角12、底白 .03、
    // 边 line、gap14；main strong15/small12.5 gap2；chevron ›19
    private func padEntry(_ title: String, _ sub: String,
                          chevron: Bool = true,
                          action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 14) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundColor(T.text(true))
                    Text(sub)
                        .font(.system(size: 12.5))
                        .foregroundColor(T.muted(true))
                }
                Spacer()
                if chevron {
                    Text("›")
                        .font(.system(size: 19))
                        .foregroundColor(T.muted(true))
                }
            }
            .padding(.vertical, 12).padding(.horizontal, 16)
            .frame(minHeight: 58)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.white.opacity(0.03))
            .overlay(RoundedRectangle(cornerRadius: 12)
                .stroke(T.line(true), lineWidth: 1))
            .clipShape(RoundedRectangle(cornerRadius: 12))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .allowsHitTesting(chevron)
    }

    // settings-row：padding 14/2、gap18、底边 line（末行无）
    private func padRow<Trailing: View>(
        _ title: String, _ sub: String = "", divider: Bool = true,
        @ViewBuilder trailing: () -> Trailing) -> some View {
        HStack(spacing: 18) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundColor(T.text(true))
                if !sub.isEmpty {
                    Text(sub)
                        .font(.system(size: 12.5))
                        .foregroundColor(T.muted(true))
                }
            }
            Spacer()
            trailing()
        }
        .padding(.vertical, 14).padding(.horizontal, 2)
        .overlay(alignment: .bottom) {
            if divider {
                Rectangle().fill(T.line(true)).frame(height: 1)
            }
        }
    }

    // .switch：54x32 胶囊，关底白 .14 边 line，开底青，
    // 钮 24 白 top/left 3，开 translateX 22
    private func padSwitch(_ isOn: Binding<Bool>) -> some View {
        Button {
            withAnimation(.easeInOut(duration: 0.18)) {
                isOn.wrappedValue.toggle()
            }
        } label: {
            ZStack(alignment: .leading) {
                Capsule()
                    .fill(isOn.wrappedValue ? T.accent2
                          : Color.white.opacity(0.14))
                    .overlay(Capsule().stroke(T.line(true), lineWidth: 1))
                Circle().fill(Color.white)
                    .frame(width: 24, height: 24)
                    .shadow(color: Color.black.opacity(0.35),
                            radius: 4, y: 2)
                    .offset(x: isOn.wrappedValue ? 25 : 3)
            }
            .frame(width: 54, height: 32)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }

    // quality-chip：min-h40、padding 0/16、胶囊、边 line、13.5；
    // active 底青 .14、字青、边青、600
    private func padChip(_ title: String, active: Bool,
                         action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 13.5,
                              weight: active ? .semibold : .regular))
                .lineLimit(1)
                .padding(.horizontal, 16)
                .frame(minHeight: 40)
                .background(active ? T.accent2.opacity(0.14) : Color.clear)
                .foregroundColor(active ? T.accent2 : T.text(true))
                .overlay(Capsule().stroke(active ? T.accent2 : T.line(true),
                                          lineWidth: 1))
                .clipShape(Capsule())
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }

    // pop-buttons：gap12、margin-top18、子项 flex1；
    // btn-* min-h48、padding 0/22、圆角9、14.5/600
    private func padPrimaryButton(_ title: String,
                                  action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 14.5, weight: .semibold))
                .foregroundColor(T.hex(0x062621))
                .padding(.horizontal, 22)
                .frame(maxWidth: .infinity).frame(minHeight: 48)
                .background(T.accent2)
                .clipShape(RoundedRectangle(cornerRadius: 9))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
    private func padSecondaryButton(_ title: String,
                                    action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 14.5, weight: .semibold))
                .foregroundColor(T.text(true))
                .padding(.horizontal, 22)
                .frame(maxWidth: .infinity).frame(minHeight: 48)
                .background(Color.white.opacity(0.04))
                .overlay(RoundedRectangle(cornerRadius: 9)
                    .stroke(T.line(true), lineWidth: 1))
                .clipShape(RoundedRectangle(cornerRadius: 9))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
    private func padDangerButton(_ title: String,
                                 action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 14.5, weight: .semibold))
                .foregroundColor(T.hex(0xE87A7A))
                .padding(.horizontal, 22)
                .frame(maxWidth: .infinity).frame(minHeight: 48)
                .background(T.hex(0xE5484D).opacity(0.12))
                .overlay(RoundedRectangle(cornerRadius: 9)
                    .stroke(T.hex(0xE5484D).opacity(0.35), lineWidth: 1))
                .clipShape(RoundedRectangle(cornerRadius: 9))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    // field-label 13.5/600 margin 14/0/7 + field-input 高50
    // 圆角10 padding 0/14 字15 底白 .04 边 line-strong
    private func padField(_ label: String, placeholder: String = "",
                          text: Binding<String>, secure: Bool = false,
                          keyboard: UIKeyboardType = .default) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(label)
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundColor(T.text(true))
                .padding(.top, 14).padding(.bottom, 7)
            Group {
                if secure {
                    SecureField(placeholder, text: text)
                } else {
                    TextField(placeholder, text: text)
                        .keyboardType(keyboard)
                        .autocapitalization(.none)
                        .disableAutocorrection(true)
                }
            }
            .font(.system(size: 15))
            .foregroundColor(T.text(true))
            .padding(.horizontal, 14)
            .frame(height: 50)
            .background(Color.white.opacity(0.04))
            .overlay(RoundedRectangle(cornerRadius: 10)
                .stroke(Color.white.opacity(0.14), lineWidth: 1))
            .clipShape(RoundedRectangle(cornerRadius: 10))
        }
    }

    // pop-note：muted 13.5、行高1.6、margin-bottom14
    private func padNote(_ text: String) -> some View {
        Text(text)
            .font(.system(size: 13.5))
            .foregroundColor(T.muted(true))
            .lineSpacing(5)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    // accountBodyHtml
    private var padAccountGroup: some View {
        padGroup("账号管理", "切源在首页顶栏源标签，不用进设置") {
            if app.user == nil {
                padNote("登录后可以同步历史、收藏与下载任务，也能把下载推送到其他设备。")
                    .padding(.bottom, 14)
                padPrimaryButton("登录 / 注册") {
                    presentationMode.wrappedValue.dismiss()
                }
                .padding(.top, 18)
            } else {
                // account-card：gap16、padding 4/2/16
                HStack(spacing: 16) {
                    Button { activeSheet = .avatar } label: {
                        ZStack(alignment: .bottom) {
                            LinearGradient(
                                colors: [T.hex(0x2A3442), T.hex(0x3A4658)],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing)
                            if let avatar = app.user?.avatar,
                               !avatar.isEmpty,
                               let url = URL(string: avatar.hasPrefix("http")
                                             ? avatar
                                             : app.backend + avatar) {
                                AsyncImage(url: url) { phase in
                                    if let image = phase.image {
                                        image.resizable().scaledToFill()
                                    }
                                }
                            } else {
                                Text(String((app.user?.username ?? "V")
                                    .prefix(1)))
                                    .font(.system(size: 28))
                                    .foregroundColor(T.accent)
                                    .frame(maxWidth: .infinity,
                                           maxHeight: .infinity)
                            }
                            Text("换头像")
                                .font(.system(size: 10.5))
                                .foregroundColor(.white)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 2)
                                .background(Color.black.opacity(0.5))
                        }
                        .frame(width: 72, height: 72)
                        .clipShape(Circle())
                        .overlay(Circle().stroke(
                            T.accent.opacity(0.4), lineWidth: 2))
                        .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(app.user?.username ?? "")
                            .font(.system(size: 19, weight: .semibold))
                            .foregroundColor(T.text(true)).lineLimit(1)
                        Text(padRoleLabel)
                            .font(.system(size: 12.5))
                            .foregroundColor(T.muted(true))
                    }
                    Spacer()
                }
                .padding(.top, 4).padding(.horizontal, 2)
                .padding(.bottom, 16)
                // settings-list gap10
                VStack(spacing: 10) {
                    padEntry("修改密码", "需要输入当前密码") {
                        withAnimation(.easeOut(duration: 0.18)) {
                            padShowPassword.toggle()
                        }
                    }
                    if padShowPassword {
                        padPasswordInline
                    }
                    padEntry("立即同步", "历史、收藏与片单") {
                        Task {
                            await app.refreshLibrary("hongguo")
                            await app.refreshLibrary("huangguo")
                            await app.loadReservations()
                            app.showToast("同步完成")
                        }
                    }
                }
                padDangerButton("退出登录") {
                    padConfirm = .logout
                }
                .padding(.top, 18)
            }
        }
    }

    // openPasswordPop 行内展开：settings-inline padding 6/2/14
    private var padPasswordInline: some View {
        VStack(alignment: .leading, spacing: 0) {
            padField("当前密码", text: $padOldPassword, secure: true)
            padField("新密码", text: $padNewPassword, secure: true)
            padPrimaryButton("保存新密码") {
                if padOldPassword.isEmpty || padNewPassword.isEmpty {
                    app.showToast("请填写完整"); return
                }
                if padOldPassword == padNewPassword {
                    app.showToast("新密码不能与当前密码相同"); return
                }
                guard !padPasswordBusy else { return }
                padPasswordBusy = true
                Task {
                    do {
                        try await app.changePassword(
                            old: padOldPassword, new: padNewPassword)
                        padOldPassword = ""
                        padNewPassword = ""
                        padShowPassword = false
                        app.showToast("密码已修改")
                    } catch {
                        app.showToast(error.localizedDescription)
                    }
                    padPasswordBusy = false
                }
            }
            .padding(.top, 18)
        }
        .padding(.top, 6).padding(.horizontal, 2).padding(.bottom, 14)
        .overlay(alignment: .bottom) {
            Rectangle().fill(T.line(true)).frame(height: 1)
        }
    }

    private var padRoleLabel: String {
        switch app.user?.role {
        case "admin": return "管理员"
        case "vip": return "特权组"
        default: return "普通用户"
        }
    }

    // linkBodyHtml：本地优先 switch 行 + 画质 quality-chips 行
    private var padLinkGroup: some View {
        padGroup("取址方式", "播放地址从哪里来") {
            VStack(spacing: 0) {
                padRow("本地优先",
                       "先在平板本地解析播放地址，失败再走后端。关掉则后端优先。") {
                    padSwitch(Binding(
                        get: { app.localFirst },
                        set: { on in
                            app.setLocalFirst(on)
                            app.showToast(on ? "已切换为本地优先"
                                          : "已切换为后端优先")
                        }))
                }
                padRow("画质",
                       "只针对红果，选了全局该画质；没有该档时就近取低一档。",
                       divider: false) {
                    HStack(spacing: 8) {
                        ForEach([("auto", "自动"), ("1080", "1080p"),
                                 ("720", "720p"), ("480", "480p"),
                                 ("360", "360p")], id: \.0) { option in
                            padChip(option.1,
                                    active: app.quality == option.0) {
                                app.setQuality(option.0)
                                app.showToast("画质已切换：\(option.1)")
                            }
                        }
                    }
                }
            }
        }
    }

    // contentBodyHtml：私密流量走法 chips + 代理地址 + 保存
    private var padContentGroup: some View {
        padGroup("私密模式", "私密流量走法与代理地址；切源在首页顶栏") {
            VStack(alignment: .leading, spacing: 0) {
                padRow("私密流量走法",
                       "直连不走代理；代理走下方地址；后端转发全部经后端中转（仅管理员与特权组）。") {
                    HStack(spacing: 8) {
                        ForEach([(1, "直连"), (2, "代理"),
                                 (3, "后端转发")], id: \.0) { option in
                            padChip(option.1,
                                    active: app.proxyMode == option.0) {
                                let blocked = option.0 == 3
                                    && !app.canUseBackendForward
                                app.setProxy(mode: option.0,
                                             address: padProxyText)
                                if !blocked {
                                    app.showToast(
                                        "私密流量已切换：\(option.1)")
                                }
                            }
                        }
                    }
                }
                padField("代理地址（走法选「代理」时生效）",
                         placeholder: "http://127.0.0.1:7890",
                         text: $padProxyText)
                padPrimaryButton("保存") {
                    app.setProxy(mode: app.proxyMode,
                                 address: padProxyText)
                    padProxyText = app.proxyAddress
                    app.showToast("代理已保存")
                }
                .padding(.top, 18)
            }
        }
    }

    // remotesBodyHtml：列表 entries + 行内表单 slot + 添加服务器
    private var padRemotesGroup: some View {
        padGroup("远程服务器", "SMB / WebDAV / FTP，下载成品可自动上传") {
            VStack(alignment: .leading, spacing: 0) {
                if remoteStore.servers.isEmpty {
                    padNote("还没有服务器。支持 SMB、WebDAV、FTP。")
                        .padding(.bottom, 14)
                } else {
                    VStack(spacing: 10) {
                        ForEach(remoteStore.servers) { server in
                            padEntry(server.name,
                                     "\(server.kind.label) · \(server.addressDescription)") {
                                padOpenRemoteForm(server)
                            }
                        }
                    }
                }
                if padRemoteFormOpen {
                    padRemoteForm
                        .padding(.top, 10)
                }
                padPrimaryButton("添加服务器") {
                    padOpenRemoteForm(nil)
                }
                .padding(.top, 18)
            }
        }
    }

    // remoteFormHtml 行内展开（settings-inline）
    private var padRemoteForm: some View {
        VStack(alignment: .leading, spacing: 0) {
            // pop-head（表单内 ✕ 照源码关整个设置模态）
            HStack(alignment: .top, spacing: 16) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(padRemoteEditingId == nil ? "添加服务器" : "编辑服务器")
                        .font(.system(size: 22, weight: .bold))
                        .foregroundColor(T.text(true))
                    Text(padRemoteDraft.kind.label)
                        .font(.system(size: 13))
                        .foregroundColor(T.muted(true))
                }
                Spacer()
                Button {
                    presentationMode.wrappedValue.dismiss()
                } label: {
                    Text("✕")
                        .font(.system(size: 15))
                        .foregroundColor(T.text2(true))
                        .frame(width: 44, height: 44)
                        .background(Color.white.opacity(0.05))
                        .overlay(Circle().stroke(T.line(true), lineWidth: 1))
                        .clipShape(Circle())
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
            }
            .padding(.bottom, 14)
            // proxy-mode-row filter-chip：高42、padding 0/18、
            // 13.5、muted、底白 .04、边 line；active 青 .14/青/边青.4
            HStack(spacing: 9) {
                ForEach([RemoteServerConfig.Kind.smb, .webdav, .ftp],
                        id: \.self) { kind in
                    let active = padRemoteDraft.kind == kind
                    Button {
                        padRemoteDraft.kind = kind
                        // secure 默认：webdav 新建开、其余关（源码口径）
                        if padRemoteEditingId == nil {
                            padRemoteDraft.secure = kind == .webdav
                        }
                    } label: {
                        Text(kind.label)
                            .font(.system(size: 13.5,
                                          weight: active ? .semibold
                                              : .regular))
                            .padding(.horizontal, 18)
                            .frame(height: 42)
                            .background(active ? T.accent2.opacity(0.14)
                                        : Color.white.opacity(0.04))
                            .foregroundColor(active ? T.accent2
                                             : T.muted(true))
                            .overlay(Capsule().stroke(
                                active ? T.accent2.opacity(0.4)
                                    : T.line(true), lineWidth: 1))
                            .clipShape(Capsule())
                            .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.top, 14).padding(.bottom, 6)
            padField("名称", text: $padRemoteDraft.name)
            padField("主机", placeholder: "192.168.1.10",
                     text: $padRemoteDraft.host)
            padField("端口（留空用默认）", text: $padRemotePortText,
                     keyboard: .numberPad)
            if padRemoteDraft.kind == .smb {
                padField("共享名", text: $padRemoteDraft.share)
            }
            padField("目录", placeholder: "/Veyra",
                     text: $padRemoteDraft.path)
            padField("用户名", text: $padRemoteDraft.user)
            padField("密码" + (padRemoteEditingId != nil
                              && remoteStore.hasPassword(
                                for: padRemoteEditingId ?? "")
                              ? "（留空不改）" : ""),
                     text: $padRemotePassword, secure: true)
            if padRemoteDraft.kind != .smb {
                padRow(padRemoteDraft.kind == .webdav
                       ? "HTTPS" : "FTPS（显式 TLS）") {
                    padSwitch($padRemoteDraft.secure)
                }
                padRow("允许自签证书", "家用 NAS 常见") {
                    padSwitch($padRemoteDraft.insecure)
                }
            }
            padRow("传完清理本机成品") {
                padSwitch($padRemoteDraft.cleanup)
            }
            if !padRemoteTestResult.isEmpty {
                padNote(padRemoteTestResult).padding(.top, 14)
            }
            HStack(spacing: 12) {
                if padRemoteEditingId != nil {
                    padDangerButton("删除") {
                        padConfirm = .remoteDelete
                    }
                }
                padSecondaryButton("测试连接") {
                    padRemoteTestResult = "测试中…"
                    let draft = padRemoteDraftWithPort()
                    let password = padRemotePassword.isEmpty
                        ? nil : padRemotePassword
                    Task {
                        do {
                            try await remoteStore.testConnection(
                                draft, password: password)
                            padRemoteTestResult =
                                "连接成功 · \(draft.addressDescription)"
                        } catch {
                            padRemoteTestResult =
                                "连接失败：\(error.localizedDescription)"
                        }
                    }
                }
                padPrimaryButton("保存") {
                    if padRemoteDraft.name
                        .trimmingCharacters(in: .whitespaces).isEmpty
                        || padRemoteDraft.host
                        .trimmingCharacters(in: .whitespaces).isEmpty {
                        app.showToast("名称和主机不能为空"); return
                    }
                    do {
                        _ = try remoteStore.save(
                            padRemoteDraftWithPort(),
                            password: padRemoteEditingId != nil
                                && padRemotePassword.isEmpty
                                ? nil : padRemotePassword)
                        padCloseRemoteForm()
                        app.showToast("已保存")
                    } catch {
                        app.showToast(error.localizedDescription)
                    }
                }
            }
            .padding(.top, 18)
        }
        .padding(.top, 6).padding(.horizontal, 2).padding(.bottom, 14)
        .overlay(alignment: .bottom) {
            Rectangle().fill(T.line(true)).frame(height: 1)
        }
    }

    private func padRemoteDraftWithPort() -> RemoteServerConfig {
        var draft = padRemoteDraft
        draft.port = Int(padRemotePortText
            .trimmingCharacters(in: .whitespaces)) ?? 0
        return draft
    }
    private func padOpenRemoteForm(_ server: RemoteServerConfig?) {
        // openRemoteForm：新增默认 SMB，secure/insecure/cleanup
        // 按源码默认（webdav secure 开、自签开、清理开）
        if let server {
            padRemoteEditingId = server.id
            padRemoteDraft = server
            padRemotePortText = server.port > 0 ? String(server.port) : ""
        } else {
            padRemoteEditingId = nil
            var draft = RemoteServerConfig()
            draft.kind = .smb
            draft.secure = false
            draft.insecure = true
            draft.cleanup = true
            padRemoteDraft = draft
            padRemotePortText = ""
        }
        padRemotePassword = ""
        padRemoteTestResult = ""
        withAnimation(.easeOut(duration: 0.18)) {
            padRemoteFormOpen = true
        }
    }
    private func padCloseRemoteForm() {
        withAnimation(.easeOut(duration: 0.18)) {
            padRemoteFormOpen = false
        }
        padRemoteEditingId = nil
        padRemotePassword = ""
        padRemoteTestResult = ""
    }

    // aboutBodyHtml
    private var padAboutGroup: some View {
        padGroup("关于 Veyra", "版本与更新") {
            VStack(alignment: .leading, spacing: 0) {
                VStack(spacing: 10) {
                    padEntry("版本",
                             "v" + (Bundle.main.infoDictionary?[
                                "CFBundleShortVersionString"] as? String
                                ?? ""),
                             chevron: false) {}
                    padEntry("检查更新", "整包更新") {
                        activeSheet = .update
                    }
                    padEntry("项目地址", "github.com/gybeyond1/Veyra") {
                        if let url = URL(
                            string: "https://github.com/gybeyond1/Veyra") {
                            openURL(url)
                        }
                    }
                }
                padNote("Veyra 以 GPL-3.0 发布。Pad 版与手机版共用后端与账号，片单、历史、下载任务云端同步。")
                    .padding(.bottom, 14)
            }
        }
    }
}

/// Pad 设置 sheet 呈现修饰（iOS 16.4+）：容器底色透明、圆角 16
/// （.pop-panel border-radius），圆角外透出模糊背景墙；
/// 低版本靠 PadSettingsModalChrome 清底色。
private struct PadSettingsPresentation: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 16.4, *) {
            content
                .presentationBackground(.clear)
                .presentationCornerRadius(16)
        } else {
            content
        }
    }
}

// 二级弹窗共用头（appearance-head：标题 16 粗体；点遮罩/下滑关闭，不设完成钮）
private struct PopHeader: View {
    @EnvironmentObject var appearance: AppearanceStore
    var title: String
    var body: some View {
        Text(title).font(.system(size: 16, weight: .bold))
            .foregroundColor(T.text(appearance.value.dark))
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct PopNote: View {
    @EnvironmentObject var appearance: AppearanceStore
    var text: String
    var body: some View {
        Text(text).font(.system(size: 11.5))
            .foregroundColor(T.muted(appearance.value.dark))
            .lineSpacing(3)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// 开关行（ap-row：标题 14/600 + 副文 11 muted + ap-switch 47x28）
private struct SwitchRow: View {
    @EnvironmentObject var appearance: AppearanceStore
    var title: String
    var sub: String = ""
    @Binding var isOn: Bool
    private var dark: Bool { appearance.value.dark }
    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(.system(size: 14, weight: .semibold))
                    .foregroundColor(T.text(dark))
                if !sub.isEmpty {
                    Text(sub).font(.system(size: 11, weight: .medium))
                        .foregroundColor(T.muted(dark))
                }
            }
            Spacer()
            Toggle("", isOn: $isOn).labelsHidden().tint(T.accent)
        }
        .frame(minHeight: 30)
        .contentShape(Rectangle())
    }
}

// MARK: 账号管理（安卓 account-pop：身份/修改密码/同步与登录）
struct AccountSettingsView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    var onLogout: () -> Void = {}
    @State private var oldPassword = ""
    @State private var newPassword = ""
    @State private var busy = false
    @State private var showAvatarPicker = false

    private var dark: Bool { appearance.value.dark }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                PopHeader(title: "账号管理")
                HStack(spacing: 14) {
                    Button { showAvatarPicker = true } label: {
                        ZStack {
                            Circle().fill(T.surface(dark))
                            if let avatar = app.user?.avatar, !avatar.isEmpty,
                               let url = URL(string: avatar.hasPrefix("http")
                                             ? avatar : app.backend + avatar) {
                                AsyncImage(url: url) { phase in
                                    if let image = phase.image {
                                        image.resizable().scaledToFill()
                                    }
                                }
                            } else {
                                Text(String((app.user?.username ?? "V").prefix(1)).uppercased())
                                    .font(.system(size: 18, weight: .bold))
                                    .foregroundColor(T.muted(dark))
                            }
                        }
                        .frame(width: 56, height: 56)
                        .clipShape(Circle())
                        .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(app.user?.username ?? "")
                            .font(.system(size: 17, weight: .bold))
                            .foregroundColor(T.text(dark)).lineLimit(1)
                        Text(roleLabel)
                            .font(.system(size: 12, weight: .bold))
                            .foregroundColor(roleColor)
                    }
                    Spacer()
                }
                .padding(.vertical, 14)
                sectionTitle("修改密码")
                Text("先验证旧密码，再设置新密码。")
                    .font(.system(size: 12)).foregroundColor(T.muted(dark))
                    .padding(.bottom, 16)
                fieldLabel("旧密码")
                AndroidField(dark: dark, placeholder: "旧密码",
                             text: $oldPassword, secure: true)
                fieldLabel("新密码").padding(.top, 12)
                AndroidField(dark: dark, placeholder: "新密码",
                             text: $newPassword, secure: true)
                accountButton("确认修改") {
                    if oldPassword.isEmpty {
                        app.showToast("请输入旧密码"); return
                    }
                    if newPassword.isEmpty {
                        app.showToast("请输入新密码"); return
                    }
                    guard !busy else { return }
                    busy = true
                    Task {
                        do {
                            try await app.changePassword(
                                old: oldPassword, new: newPassword)
                            oldPassword = ""; newPassword = ""
                            app.showToast("密码已修改")
                        } catch { app.showToast(error.localizedDescription) }
                        busy = false
                    }
                }
                .padding(.top, 14)
                sectionTitle("同步与登录").padding(.top, 22)
                HStack(spacing: 9) {
                    accountButton("立即同步片单") {
                        Task {
                            await app.refreshLibrary("hongguo")
                            await app.refreshLibrary("huangguo")
                            await app.loadReservations()
                            app.showToast("已同步")
                        }
                    }
                    accountButton("退出登录", danger: true) {
                        Task {
                            await app.logout()
                            onLogout()
                        }
                    }
                }
            }
            .padding(PadLayout.isPad ? 24 : 16)
        }
            .keyboardDismissOnScroll()
        .background(padPageBg(dark).ignoresSafeArea())
        .sheet(isPresented: $showAvatarPicker) {
            AvatarPicker { image in
                showAvatarPicker = false
                guard let image else { return }
                Task {
                    guard let jpeg = Self.avatarJPEG(image) else {
                        app.showToast("头像处理失败"); return
                    }
                    do {
                        try await app.uploadAvatar(jpeg: jpeg)
                        app.showToast("头像已更换")
                    } catch { app.showToast(error.localizedDescription) }
                }
            }
        }
    }

    private var roleLabel: String {
        switch app.user?.role {
        case "admin": return "管理员"
        case "vip": return "特权用户"
        default: return "普通用户"
        }
    }
    private var roleColor: Color {
        switch app.user?.role {
        case "admin": return dark ? T.hex(0xE57368) : T.hex(0xB3332A)
        case "vip": return T.hex(0xA0741F)
        default: return T.muted(dark)
        }
    }
    private func sectionTitle(_ title: String) -> some View {
        Text(title).font(.system(size: 16, weight: .bold))
            .foregroundColor(T.text(dark))
            .padding(.bottom, 7)
            .overlay(alignment: .top) {
                Rectangle().fill(T.line(dark)).frame(height: 1)
                    .offset(y: -14)
            }
            .padding(.top, 14)
    }
    private func fieldLabel(_ title: String) -> some View {
        Text(title).font(.system(size: 12))
            .foregroundColor(T.text2(dark))
            .padding(.bottom, 6)
    }
    private func accountButton(_ title: String, danger: Bool = false,
                               action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 12))
                .padding(.horizontal, 12).frame(minHeight: 40)
                .background(T.surface(dark))
                .foregroundColor(danger ? T.hex(0xAA3A28) : T.text(dark))
                .overlay(RoundedRectangle(cornerRadius: 10)
                    .stroke(T.line(dark), lineWidth: 1))
                .clipShape(RoundedRectangle(cornerRadius: 10))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
    static func avatarJPEG(_ image: UIImage) -> Data? {
        let size = CGSize(width: 256, height: 256)
        let renderer = UIGraphicsImageRenderer(size: size)
        let scaled = renderer.image { _ in
            let scale = max(size.width / image.size.width,
                            size.height / image.size.height)
            let w = image.size.width * scale, h = image.size.height * scale
            image.draw(in: CGRect(x: (size.width - w) / 2,
                                  y: (size.height - h) / 2,
                                  width: w, height: h))
        }
        return scaled.jpegData(compressionQuality: 0.85)
    }
}

// MARK: 内容与网络 / 私密模式（安卓 proxy-pop：私密开关+内容源+代理+三态下拉）
struct PrivateNetworkView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    @State private var proxyText = ""
    @State private var proxyTestResult: String? = nil
    @State private var testing = false
    @State private var showModeMenu = false
    @State private var showSourceList = false
    @State private var showUnlock = false
    @State private var unlockCode = ""

    private var dark: Bool { appearance.value.dark }
    private var isPrivate: Bool { app.source != "hongguo" }
    private var modeNames: [Int: String] {
        [1: "仅直连", 2: "仅代理", 3: "走后端转发"]
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                PopHeader(title: PadLayout.isPad ? "私密模式" : "内容与网络")
                SwitchRow(title: "私密模式",
                          sub: isPrivate ? "正在看私密源" : "正在看红果公开内容",
                          isOn: Binding(
                            get: { isPrivate },
                            set: { on in
                                if on {
                                    if app.privateUnlocked {
                                        app.switchSource(app.rememberedPrivateSite)
                                    } else {
                                        showUnlock = true
                                    }
                                } else {
                                    app.switchSource("hongguo")
                                }
                            }))
                    .padding(.vertical, 14)
                if isPrivate {
                    Button { showSourceList = true } label: {
                        VStack(alignment: .leading, spacing: 5) {
                            Text("内容源 · \(currentSiteName)")
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundColor(T.text(dark))
                            Text("剧果 / 禁果短剧 / 黄果旧版 / 黄果 AI / 帝果")
                                .font(.system(size: 11))
                                .foregroundColor(T.muted(dark))
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, PadLayout.isPad ? 24 : 17).padding(.vertical, 16)
                        .background(T.surface(dark))
                        .overlay(RoundedRectangle(cornerRadius: 14)
                            .stroke(T.line(dark), lineWidth: 1))
                        .clipShape(RoundedRectangle(cornerRadius: 14))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .padding(.bottom, 12)
                }
                PopNote(text: "私密源走下面的网络通道；公开内容永远直连。")
                    .padding(.bottom, 14)
                HStack(spacing: 9) {
                    AndroidField(dark: dark,
                                 placeholder: "代理地址 host:port，如 192.168.31.108:7893",
                                 text: $proxyText)
                    Button {
                        app.setProxy(mode: app.proxyMode, address: proxyText)
                        testing = true
                        proxyTestResult = nil
                        Task {
                            proxyTestResult = await app.testProxy()
                            testing = false
                        }
                    } label: {
                        Text(testing ? "检测中…" : "检测")
                            .font(.system(size: 13, weight: .semibold))
                            .padding(.horizontal, 14).frame(height: 43)
                            .background(T.surface(dark))
                            .foregroundColor(T.text(dark))
                            .overlay(RoundedRectangle(cornerRadius: 10)
                                .stroke(T.line(dark), lineWidth: 1))
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(testing)
                }
                if let proxyTestResult {
                    Text(proxyTestResult).font(.system(size: 12))
                        .foregroundColor(T.text2(dark)).padding(.top, 9)
                }
                // 三态下拉（安卓 proxy-mode-dd：设什么走什么，不跨模式兜底；
                // 后端转发仅管理员/特权组，普通用户置灰点按提示）
                VStack(spacing: 0) {
                    Button {
                        withAnimation(.easeOut(duration: 0.15)) {
                            showModeMenu.toggle()
                        }
                    } label: {
                        HStack {
                            Text((modeNames[app.proxyMode] ?? "走后端转发")
                                 + (app.proxyMode == 3 && !app.canUseBackendForward
                                    ? " · 当前账号不可用" : ""))
                                .font(.system(size: 13, weight: .bold))
                                .foregroundColor(T.text(dark))
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundColor(T.muted(dark))
                                .rotationEffect(.degrees(showModeMenu ? 90 : 0))
                        }
                        .padding(.horizontal, 12).frame(height: 43)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    if showModeMenu {
                        ForEach([1, 2, 3], id: \.self) { mode in
                            let disabled = mode == 3 && !app.canUseBackendForward
                            Button {
                                if disabled {
                                    app.showToast("走后端转发仅管理员与特权组可用，请联系管理员开通")
                                    return
                                }
                                app.setProxy(mode: mode, address: proxyText)
                                app.showToast("已切换：\(modeNames[mode] ?? "")")
                                showModeMenu = false
                            } label: {
                                Text(modeNames[mode] ?? "")
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundColor(
                                        disabled ? T.muted(dark)
                                        : app.proxyMode == mode ? T.accent
                                        : T.text(dark))
                                    .opacity(disabled ? 0.55 : 1)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(.horizontal, 12)
                                    .frame(minHeight: 42)
                                    .background(app.proxyMode == mode
                                                ? T.surface(dark) : Color.clear)
                                    .clipShape(RoundedRectangle(cornerRadius: 8))
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                        .padding(6)
                    }
                }
                .background(padPageBg(dark))
                .overlay(RoundedRectangle(cornerRadius: 10)
                    .stroke(T.line(dark), lineWidth: 1))
                .clipShape(RoundedRectangle(cornerRadius: 10))
                .padding(.top, 12)
            }
            .padding(PadLayout.isPad ? 24 : 16)
        }
            .keyboardDismissOnScroll()
        .background(padPageBg(dark).ignoresSafeArea())
        .onAppear { proxyText = app.proxyAddress }
        .onDisappear {
            // 代理地址改完离开即保存（安卓 input change 保存同口径）
            if proxyText.trimmingCharacters(in: .whitespaces) != app.proxyAddress {
                app.setProxy(mode: app.proxyMode, address: proxyText)
                app.showToast("代理地址已保存")
            }
        }
        .sheet(isPresented: $showSourceList) {
            PrivateSourceListView()
                .edgeSwipeBack(source: "私密源列表") { showSourceList = false }
                .padSettingsWidth()
        }
        .alert("验证动态码", isPresented: $showUnlock) {
            TextField("6 位动态码", text: $unlockCode).keyboardType(.numberPad)
            Button("取消", role: .cancel) { unlockCode = "" }
            Button("进入") {
                Task {
                    do {
                        try await app.unlockPrivate(code: unlockCode)
                        unlockCode = ""
                        app.switchSource(app.rememberedPrivateSite)
                    } catch { app.showToast(error.localizedDescription) }
                }
            }
        } message: {
            Text("动态码每 30 秒更换，从后端状态页获取")
        }
    }

    private var currentSiteName: String {
        app.sites.first { $0.id == app.source }?.name ?? "剧果"
    }
}

// 私密内容源清单（安卓 source-pop：五源单选，切完清旧卡刷新）
struct PrivateSourceListView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    @Environment(\.presentationMode) var presentationMode
    private var dark: Bool { appearance.value.dark }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 11) {
                PopHeader(title: "私密内容源")
                PopNote(text: "剧果 / 禁果短剧 / 黄果旧版 / 黄果 AI / 帝果 —— 与网页端同一份清单。列表与播放按「\(PadLayout.isPad ? "私密模式" : "内容与网络")」里的直连 / 代理 / 后端转发走，切完自动刷新首页。")
                ForEach(app.sites) { site in
                    Button {
                        if site.id != app.source {
                            app.switchSource(site.id)
                            app.showToast("已切换到 \(site.name)")
                        }
                        presentationMode.wrappedValue.dismiss()
                    } label: {
                        VStack(alignment: .leading, spacing: 5) {
                            Text(site.name)
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundColor(app.source == site.id
                                                 ? T.accent : T.text(dark))
                            Text(site.description)
                                .font(.system(size: 11))
                                .foregroundColor(T.muted(dark))
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, PadLayout.isPad ? 24 : 17).padding(.vertical, 16)
                        .background(T.surface(dark))
                        .overlay(RoundedRectangle(cornerRadius: 14)
                            .stroke(app.source == site.id ? T.accent : T.line(dark),
                                    lineWidth: 1))
                        .clipShape(RoundedRectangle(cornerRadius: 14))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(PadLayout.isPad ? 24 : 16)
        }
        .background(padPageBg(dark).ignoresSafeArea())
        .task { await app.loadSites() }
    }
}

// MARK: 关于 Veyra（安卓 about-pop：版本胶囊/项目地址/检查更新/GPL）
struct AboutView: View {
    @EnvironmentObject var appearance: AppearanceStore
    @State private var showUpdate = false
    private var dark: Bool { appearance.value.dark }
    private var version: String {
        Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? ""
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                PopHeader(title: "关于 Veyra")
                if !version.isEmpty {
                    Text("当前版本 v\(version)")
                        .font(.system(size: 12, weight: .bold))
                        .foregroundColor(dark ? T.accent : T.hex(0x6B4A00))
                        .padding(.horizontal, 10).padding(.vertical, 4)
                        .background(T.accent.opacity(dark ? 0.12 : 0.18))
                        .overlay(Capsule().stroke(T.accent.opacity(0.5), lineWidth: 1))
                        .clipShape(Capsule())
                        .padding(.top, 12).padding(.bottom, 10)
                }
                HStack(spacing: 6) {
                    Text("项目地址：").font(.system(size: 11.5))
                        .foregroundColor(T.muted(dark))
                    Link(destination: URL(string: "https://github.com/gybeyond1/Veyra")!) {
                        Text("github.com/gybeyond1/Veyra")
                            .font(.system(size: 12))
                            .foregroundColor(dark ? T.accent : T.hex(0x6B4A00))
                            .underline()
                            .frame(height: 36)
                            .contentShape(Rectangle())
                    }
                    Button { showUpdate = true } label: {
                        Text("检查更新")
                            .font(.system(size: 12, weight: .bold))
                            .foregroundColor(dark ? T.accent : T.hex(0x6B4A00))
                            .padding(.horizontal, 10).frame(height: 26)
                            .background(padPageBg(dark))
                            .overlay(RoundedRectangle(cornerRadius: 8)
                                .stroke(T.line(dark), lineWidth: 1))
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    Spacer()
                }
                PopNote(text: "Veyra 基于开源项目二次开发，遵循 GPL-3.0 开源协议发布，完整源码、自建后端与 Docker 部署说明见仓库。")
                    .padding(.top, 8)
                PopNote(text: "iOS 自签侧载版：未签名 IPA 用自己的 Apple ID 经 AltStore/SideStore 安装，7 天续签。")
                    .padding(.top, 8)
            }
            .padding(PadLayout.isPad ? 24 : 16)
        }
        .background(padPageBg(dark).ignoresSafeArea())
        .sheet(isPresented: $showUpdate) {
            UpdateCheckView()
                .edgeSwipeBack(source: "检查更新") { showUpdate = false }
                .padSettingsWidth()
        }
    }
}

// MARK: 取址方式（安卓 diag-pop：本地优先开关 + 开关下方画质一排五档）
struct RouteSettingsView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    private var dark: Bool { appearance.value.dark }

    // 五档一排：自动最高/1080/720/480/360，全局生效，只管红果
    private let qualityOptions: [(value: String, title: String)] = [
        ("auto", "自动最高"), ("1080", "1080"), ("720", "720"),
        ("480", "480"), ("360", "360")]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                PopHeader(title: "取址方式")
                PopNote(text: "本地能出片就用本地，出不了再交给后端；两个都不行才会提示故障。")
                    .padding(.vertical, 14)
                SwitchRow(title: "本地优先",
                          sub: app.localFirst ? "关掉后端也能播"
                              : "先问后端，拿不到再走本地",
                          isOn: Binding(
                            get: { app.localFirst },
                            set: { on in
                                app.setLocalFirst(on)
                                app.showToast(on ? "已切换：本地优先"
                                              : "已切换：后端优先")
                            }))
                    .padding(.vertical, 14)
                VStack(alignment: .leading, spacing: 3) {
                    Text("画质").font(.system(size: 14, weight: .semibold))
                        .foregroundColor(T.text(dark))
                    Text("只针对红果，选了全局该画质；没有该档时就近取低一档")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundColor(T.muted(dark))
                }
                .padding(.bottom, 10)
                HStack(spacing: 8) {
                    ForEach(qualityOptions, id: \.value) { option in
                        let active = app.quality == option.value
                        Button {
                            app.setQuality(option.value)
                            app.showToast("画质已切换：\(option.title)")
                        } label: {
                            Text(option.title)
                                .font(.system(size: 13.5,
                                              weight: active ? .semibold : .regular))
                                .lineLimit(1)
                                .minimumScaleFactor(0.8)
                                .frame(maxWidth: .infinity)
                                .frame(minHeight: 40)
                                .background(active ? T.accent : Color.clear)
                                .foregroundColor(active ? .white : T.text(dark))
                                .overlay(Capsule().stroke(
                                    active ? T.accent : T.line(dark), lineWidth: 1))
                                .clipShape(Capsule())
                                .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.bottom, 14)
            }
            .padding(PadLayout.isPad ? 24 : 16)
        }
        .background(padPageBg(dark).ignoresSafeArea())
    }
}

// MARK: 外观（安卓 appearance-pop：四开关 + 三滑杆 + 底栏预览）
struct AppearanceView: View {
    @EnvironmentObject var appearance: AppearanceStore
    private var dark: Bool { appearance.value.dark }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                PopHeader(title: "外观")
                VStack(spacing: 14) {
                    SwitchRow(title: "液态玻璃",
                              isOn: $appearance.value.liquidGlass)
                    SwitchRow(title: "暗色模式",
                              isOn: $appearance.value.dark)
                    SwitchRow(title: "显示导航文字",
                              isOn: $appearance.value.navText)
                    SwitchRow(title: "界面动效",
                              isOn: $appearance.value.motion)
                }
                .padding(.top, 16)
                sliderRow("高光强度", $appearance.value.specular,
                          40...220, "%", decimals: 0)
                sliderRow("模糊程度", $appearance.value.blur,
                          0...24, " dp", decimals: 1)
                // 折射只在液态玻璃下有透镜可作用，模糊材质时整条隐藏
                if appearance.value.liquidGlass {
                    sliderRow("折射强度", $appearance.value.refract,
                              0...200, "%", decimals: 0)
                }
                // 预览底栏（真实 dock 四项，选中首页）
                DockBar(dark: dark,
                        items: [("house", "首页"), ("film", "剧场"),
                                ("sparkles", "漫剧"), ("person.crop.circle", "我的")],
                        index: .constant(0),
                        showText: appearance.value.navText,
                        liquid: appearance.value.liquidGlass)
                    .allowsHitTesting(false)
                    .environment(\.veyraAppearance, appearance.value)
                    .padding(.horizontal, -14)
                    .padding(.top, 22)
            }
            .padding(PadLayout.isPad ? 24 : 16)
        }
        .background(padPageBg(dark).ignoresSafeArea())
    }

    private func sliderRow(_ title: String, _ value: Binding<Double>,
                           _ range: ClosedRange<Double>, _ unit: String,
                           decimals: Int) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(title).font(.system(size: 13))
                    .foregroundColor(T.text(dark))
                Spacer()
                Text(String(format: "%.\(decimals)f", value.wrappedValue) + unit)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundColor(T.muted(dark))
            }
            Slider(value: value, in: range).tint(T.accent)
        }
        .padding(.top, 18)
    }
}
// MARK: 扫码（AVCapture 原生扫码，给电视/网页扫码登录）
struct QRScannerView: UIViewControllerRepresentable {
    var onCode: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onCode: onCode) }

    func makeUIViewController(context: Context) -> ScannerVC {
        let vc = ScannerVC()
        vc.onCode = { code in context.coordinator.handle(code) }
        return vc
    }
    func updateUIViewController(_ vc: ScannerVC, context: Context) {}

    final class Coordinator {
        let onCode: (String) -> Void
        var done = false
        init(onCode: @escaping (String) -> Void) { self.onCode = onCode }
        func handle(_ code: String) {
            if done { return }
            done = true
            onCode(code)
        }
    }
}

final class ScannerVC: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onCode: ((String) -> Void)? = nil
    private let session = AVCaptureSession()

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        guard let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device),
              session.canAddInput(input) else {
            showHint("相机不可用")
            return
        }
        session.addInput(input)
        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else {
            showHint("相机不可用")
            return
        }
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: .main)
        output.metadataObjectTypes = [.qr]
        let preview = AVCaptureVideoPreviewLayer(session: session)
        preview.videoGravity = .resizeAspectFill
        preview.frame = view.bounds
        view.layer.addSublayer(preview)
        showHint("对准电视 / 网页上的 Veyra 登录二维码")
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.session.startRunning()
        }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        if session.isRunning { session.stopRunning() }
    }

    private func showHint(_ text: String) {
        let label = UILabel()
        label.text = text
        label.textColor = .white
        label.textAlignment = .center
        label.numberOfLines = 0
        label.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(label)
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 24),
            label.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -24),
            label.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -32),
        ])
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput,
                        didOutput metadataObjects: [AVMetadataObject],
                        from connection: AVCaptureConnection) {
        guard let obj = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              obj.type == .qr, let value = obj.stringValue else { return }
        session.stopRunning()
        onCode?(value)
    }
}

// 头像选择（相册，iOS 15 UIImagePickerController）
struct AvatarPicker: UIViewControllerRepresentable {
    var onPick: (UIImage?) -> Void
    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .photoLibrary
        picker.allowsEditing = true
        picker.delegate = context.coordinator
        return picker
    }
    func updateUIViewController(_ vc: UIImagePickerController, context: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator(onPick: onPick) }
    final class Coordinator: NSObject, UIImagePickerControllerDelegate,
                             UINavigationControllerDelegate {
        let onPick: (UIImage?) -> Void
        init(onPick: @escaping (UIImage?) -> Void) { self.onPick = onPick }
        func imagePickerController(_ picker: UIImagePickerController,
                                   didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            onPick((info[.editedImage] ?? info[.originalImage]) as? UIImage)
        }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { onPick(nil) }
    }
}
