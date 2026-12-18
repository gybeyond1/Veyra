import SwiftUI
import AVFoundation

// 我的（观看历史/我的收藏/我的预约/我的下载）+ 设置（安卓 settings-page 形态）+ 扫码。
// 安卓参数：my-heading h1 26、segmented 高51 圆角19、history-card 高118 圆角16
// （poster 78x104、状态字 #795800、标题 14、进度条 4px）、library-count 12、
// 设置标题 16、settings-group 12/700、section h2 16、p 12 text2、按钮高40-43 圆角10-11。

struct LibraryView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    @State private var tab = 0 // 0 历史 / 1 收藏 / 2 预约 / 3 下载
    @State private var showClearConfirm = false
    @State private var cancelling: Set<String> = []

    private var dark: Bool { appearance.value.dark }

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                HStack {
                    Text("我的").font(.system(size: 26, weight: .bold))
                        .foregroundColor(T.text(dark))
                    Spacer()
                    if tab < 2 {
                        Button { showClearConfirm = true } label: {
                            Image(systemName: "trash")
                                .font(.system(size: 18))
                                .frame(width: 42, height: 42)
                                .background(T.surface(dark))
                                .foregroundColor(T.text(dark))
                                .clipShape(RoundedRectangle(cornerRadius: 12))
                                .contentShape(Rectangle())
                        }
                    }
                }
                .padding(.horizontal, 18).padding(.top, 10)
                SegmentedTabs(dark: dark,
                              titles: ["观看历史", "我的收藏", "我的预约", "我的下载"],
                              index: $tab)
                    .padding(.horizontal, 18)
                    .padding(.top, 18).padding(.bottom, 17)
                if tab != 3 {
                    Text(tab == 0
                         ? "最近观看的 \(app.historyItems(app.libSource).count) 部作品"
                         : tab == 1
                         ? "已收藏 \(app.bookmarks(app.libSource).count) 部作品"
                         : "已预约 \(app.reservationItems(app.libSource).count) 部作品")
                        .font(.system(size: 12)).foregroundColor(T.muted(dark))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 18).padding(.bottom, 17)
                }
                Group {
                    if tab == 0 { historyList }
                    else if tab == 1 { favoritesList }
                    else if tab == 2 { reservationsList }
                    else { DownloadsList() }
                }
                .padding(.bottom, 30)
            }
        }
        .background(T.bg(dark))
        .confirmationDialog(tab == 1 ? "清空我的收藏？" : "清空观看历史？",
                            isPresented: $showClearConfirm,
                            titleVisibility: .visible) {
            Button(tab == 1 ? "清空收藏" : "清空历史", role: .destructive) {
                Task { await app.clearLibrary(favorites: tab == 1) }
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("清空后不可恢复。")
        }
        .task {
            await app.refreshLibrary(app.libSource)
            await app.loadReservations()
        }
        .onChange(of: app.source) { _ in
            Task {
                await app.refreshLibrary(app.libSource)
                await app.loadReservations()
            }
        }
        .onChange(of: tab) { next in
            if next == 2 { Task { await app.loadReservations() } }
        }
    }

    private var historyList: some View {
        let rows = app.historyItems(app.libSource)
        return Group {
            if rows.isEmpty {
                emptyText("还没有观看历史")
            } else {
                LazyVStack(spacing: 12) {
                    ForEach(rows, id: \.item.id) { row in
                        NavigationLink(destination: DetailView(item: row.item)) {
                            HStack(spacing: 12) {
                                CoverImage(item: row.item)
                                    .frame(width: 78, height: 104)
                                    .clipShape(RoundedRectangle(cornerRadius: 9))
                                VStack(alignment: .leading, spacing: 6) {
                                    Text((row.progress.completed ? "已看完" : "继续观看")
                                         + " · 第 \(row.progress.episode) 集")
                                        .font(.system(size: 11, weight: .bold))
                                        .foregroundColor(dark ? T.accent
                                                         : T.hex(0x795800))
                                    Text(row.item.title)
                                        .font(.system(size: 14, weight: .bold))
                                        .foregroundColor(T.text(dark)).lineLimit(2)
                                    Spacer(minLength: 0)
                                    historyProgress(row.progress)
                                    Text(timeText(row.progress))
                                        .font(.system(size: 11))
                                        .foregroundColor(T.muted(dark))
                                }
                                Spacer()
                            }
                            .padding(10)
                            .frame(minHeight: 118)
                            .background(T.surface(dark))
                            .clipShape(RoundedRectangle(cornerRadius: 16))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 18)
            }
        }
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

    private func timeText(_ p: ProgressInfo) -> String {
        let pos = Int(p.positionMs / 1000), dur = Int(p.durationMs / 1000)
        func f(_ s: Int) -> String { String(format: "%02d:%02d", s / 60, s % 60) }
        return dur > 0 ? "\(f(pos)) / \(f(dur))" : f(pos)
    }

    private var favoritesList: some View {
        let items = app.bookmarks(app.libSource)
        return Group {
            if items.isEmpty {
                emptyText("还没有收藏")
            } else {
                WallGrid(items: items)
            }
        }
    }

    private var reservationsList: some View {
        let rows = app.reservationItems(app.libSource)
        return Group {
            if rows.isEmpty {
                VStack(spacing: 8) {
                    Text("还没有预约")
                        .font(.system(size: 13)).foregroundColor(T.muted(dark))
                    Text("在待播剧详情页点「立即预约」，上线后会自动提醒你")
                        .font(.system(size: 12)).foregroundColor(T.muted(dark))
                        .multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity).padding(.top, 60)
                .padding(.horizontal, 18)
            } else {
                LazyVStack(spacing: 12) {
                    ForEach(rows) { entry in
                        reservationCard(entry)
                    }
                }
                .padding(.horizontal, 18)
            }
        }
    }

    private func reservationCard(_ entry: ReservationInfo) -> some View {
        HStack(spacing: 12) {
            NavigationLink(destination: DetailView(item: entry.item)) {
                HStack(spacing: 12) {
                    CoverImage(item: entry.item)
                        .frame(width: 78, height: 104)
                        .clipShape(RoundedRectangle(cornerRadius: 9))
                    VStack(alignment: .leading, spacing: 6) {
                        Text(entry.statusText)
                            .font(.system(size: 11, weight: .bold))
                            .foregroundColor(dark ? T.accent
                                             : T.hex(0x795800))
                        Text(entry.item.title)
                            .font(.system(size: 14, weight: .bold))
                            .foregroundColor(T.text(dark)).lineLimit(2)
                        Spacer(minLength: 0)
                        Text(reservationSub(entry))
                            .font(.system(size: 11))
                            .foregroundColor(T.muted(dark))
                    }
                    Spacer(minLength: 0)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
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
                    .font(.system(size: 12))
                    .padding(.horizontal, 10)
                    .frame(minWidth: 64, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(cancelling.contains(entry.id))
            .foregroundColor(T.danger)
        }
        .padding(10)
        .frame(minHeight: 118)
        .background(T.surface(dark))
        .clipShape(RoundedRectangle(cornerRadius: 16))
    }

    private func reservationSub(_ entry: ReservationInfo) -> String {
        if entry.isAvailable { return "已上线，点开即可观看" }
        guard entry.addedAt > 0 else { return "已预约，上线后自动提醒" }
        let date = Date(timeIntervalSince1970: entry.addedAt / 1000)
        let parts = Calendar.current.dateComponents([.month, .day], from: date)
        return "\(parts.month ?? 1)月\(parts.day ?? 1)日预约 · 上线后自动提醒"
    }

    private func emptyText(_ s: String) -> some View {
        Text(s).font(.system(size: 13)).foregroundColor(T.muted(dark))
            .frame(maxWidth: .infinity).padding(.top, 60)
    }
}

struct DownloadsList: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    @State private var tasks: [DownloadTaskInfo] = []
    @State private var locals: [LocalDownload] = AppState.loadLocalDownloads()
    @State private var loading = false
    @State private var error: String? = nil
    @State private var pulling: Set<String> = []

    private var dark: Bool { appearance.value.dark }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            OfflineDownloadsView()
            if !locals.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    SectionHeading(title: "本机离线")
                    ForEach(locals) { entry in
                        HStack {
                            NavigationLink(destination: LocalPlayerView(entry: entry)) {
                                HStack(spacing: 10) {
                                    Image(systemName: "play.circle.fill")
                                        .foregroundColor(T.accent)
                                    Text(entry.title)
                                        .font(.system(size: 14))
                                        .foregroundColor(T.text(dark)).lineLimit(2)
                                    Spacer()
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            Button {
                                AppState.deleteLocalDownload(entry)
                                locals = AppState.loadLocalDownloads()
                            } label: {
                                Image(systemName: "trash").foregroundColor(T.danger)
                                    .frame(width: 38, height: 38)
                                    .contentShape(Rectangle())
                            }
                        }
                        .padding(.horizontal, 14).padding(.vertical, 10)
                        .background(T.surface(dark))
                        .clipShape(RoundedRectangle(cornerRadius: 14))
                        .padding(.horizontal, 18)
                    }
                }
            }
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("服务器下载任务").font(.system(size: 20, weight: .bold))
                        .foregroundColor(T.text(dark))
                    Spacer()
                    Button { Task { await reload() } } label: {
                        Text("刷新").font(.system(size: 13))
                            .padding(.horizontal, 10).frame(height: 36)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain).foregroundColor(T.accent2)
                }
                .padding(.horizontal, 18)
                if loading && tasks.isEmpty {
                    ProgressView().tint(T.muted(dark))
                        .frame(maxWidth: .infinity).padding(.top, 30)
                } else if let error, tasks.isEmpty {
                    Text(error).foregroundColor(T.muted(dark))
                        .padding(.horizontal, 18)
                } else if tasks.isEmpty {
                    Text("还没有下载任务，在详情页点「下载」创建")
                        .font(.system(size: 13)).foregroundColor(T.muted(dark))
                        .padding(.horizontal, 18)
                } else {
                    ForEach(tasks) { task in taskCard(task) }
                }
            }
        }
        .task { await reload() }
    }

    private func taskCard(_ task: DownloadTaskInfo) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(task.title).font(.system(size: 14, weight: .bold))
                    .foregroundColor(T.text(dark)).lineLimit(2)
                Spacer()
                Text(task.statusText)
                    .font(.system(size: 11, weight: .bold))
                    .padding(.horizontal, 8).padding(.vertical, 3)
                    .background(T.accent.opacity(0.22))
                    .foregroundColor(dark ? T.accent : T.hex(0x7A5500))
                    .clipShape(Capsule())
            }
            ProgressView(value: min(100, max(0, task.percent)), total: 100)
                .tint(T.accent)
            Text("\(task.doneCount)/\(task.totalCount) 集 · \(task.source == "hongguo" ? "红果" : "私密源")"
                 + (task.detail.isEmpty ? "" : " · \(task.detail)"))
                .font(.system(size: 11)).foregroundColor(T.muted(dark))
            HStack(spacing: 14) {
                if task.status == "ready" {
                    Button {
                        Task {
                            do {
                                try await app.mergeTask(task.id)
                                app.showToast("开始合并")
                                await reload()
                            } catch { app.showToast(error.localizedDescription) }
                        }
                    } label: {
                        Text("合并成单文件")
                            .padding(.horizontal, 8).frame(height: 36)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain).foregroundColor(T.accent2)
                }
                if task.status == "done" {
                    if locals.contains(where: { $0.id == task.id }) {
                        Text("已拉回本机").font(.system(size: 11))
                            .foregroundColor(T.muted(dark))
                    } else {
                        Button {
                            pulling.insert(task.id)
                            Task {
                                do {
                                    _ = try await app.pullMergedToLocal(task) { _ in }
                                    locals = AppState.loadLocalDownloads()
                                    app.showToast("已下载到本机，可离线播放")
                                } catch {
                                    app.showToast(error.localizedDescription)
                                }
                                pulling.remove(task.id)
                            }
                        } label: {
                            Text(pulling.contains(task.id) ? "拉取中…" : "拉回本机离线")
                                .padding(.horizontal, 8).frame(height: 36)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(pulling.contains(task.id))
                        .foregroundColor(T.accent2)
                    }
                }
                Spacer()
                Button {
                    Task {
                        do {
                            try await app.deleteTask(task.id)
                            await reload()
                        } catch { app.showToast(error.localizedDescription) }
                    }
                } label: {
                    Text("删除")
                        .padding(.horizontal, 10).frame(height: 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain).foregroundColor(T.danger)
            }
            .font(.system(size: 13))
        }
        .padding(14)
        .background(T.surface(dark))
        .clipShape(RoundedRectangle(cornerRadius: 16))
        .padding(.horizontal, 18)
    }

    private func reload() async {
        loading = true
        do {
            tasks = try await app.downloadTasks()
            error = nil
        } catch let e {
            error = e.localizedDescription
        }
        locals = AppState.loadLocalDownloads()
        loading = false
    }
}

// MARK: 设置（安卓 settings-page：分组标题 + section 分隔线 + 链接行）
struct SettingsView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    @Environment(\.presentationMode) var presentationMode
    @State private var backendText = Store.backend
    @State private var oldPassword = ""
    @State private var newPassword = ""
    @State private var proxyText = UserDefaults.standard.string(forKey: "huangguoProxy") ?? ""
    @State private var busy = false
    @State private var showAppearance = false
    @State private var showRoute = false
    @State private var showRemote = false
    @State private var showDevices = false
    @State private var updateInfo: String? = nil
    @State private var showAvatarPicker = false
    @State private var proxyTestResult: String? = nil
    @State private var diagResult: String? = nil
    @State private var showUpdate = false

    private var dark: Bool { appearance.value.dark }

    var body: some View {
        NavigationView {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    Text("设置").font(.system(size: 16, weight: .bold))
                        .foregroundColor(T.text(dark))
                        .padding(.top, 12).padding(.bottom, 8)
                    group("账号")
                    section {
                        HStack(spacing: 12) {
                            Button { showAvatarPicker = true } label: {
                                ZStack {
                                    Circle().fill(T.hex(0xE5DDCA))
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
                                            .foregroundColor(T.hex(0x8F8065))
                                    }
                                }
                                .frame(width: 56, height: 56)
                                .clipShape(Circle())
                                .overlay(Circle().stroke(T.accent, lineWidth: 2).padding(-2))
                                .contentShape(Circle())
                            }
                            .buttonStyle(.plain)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(app.user?.username ?? "")
                                    .font(.system(size: 16, weight: .bold))
                                    .foregroundColor(T.text(dark))
                                Text((app.user?.roleText ?? "普通用户") + " · 点头像更换")
                                    .font(.system(size: 12))
                                    .foregroundColor(T.text2(dark))
                            }
                            Spacer()
                        }
                        AndroidField(dark: dark, placeholder: "当前密码",
                                     text: $oldPassword, secure: true)
                            .padding(.top, 12)
                        AndroidField(dark: dark, placeholder: "新密码",
                                     text: $newPassword, secure: true)
                            .padding(.top, 9)
                        HStack(spacing: 9) {
                            settingsButton("修改密码", primary: true) {
                                if oldPassword.isEmpty {
                                    app.showToast("请输入当前密码"); return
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
                            settingsButton("立即同步片单") {
                                Task {
                                    await app.refreshLibrary("hongguo")
                                    await app.refreshLibrary("huangguo")
                                    await app.loadReservations()
                                    app.showToast("已同步")
                                }
                            }
                        }
                        .padding(.top, 12)
                    }
                    group("外观")
                    section {
                        linkRow("外观", appearance.summary) { showAppearance = true }
                    }
                    group("私密模式")
                    section {
                        Text("私密模式与内容源（切源也可回首页左上角）")
                            .font(.system(size: 12)).foregroundColor(T.text2(dark))
                            .padding(.bottom, 10)
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                TagChip(dark: dark, title: "红果（公开）",
                                        active: app.source == "hongguo") {
                                    app.switchSource("hongguo")
                                }
                                ForEach(app.sites) { site in
                                    TagChip(dark: dark, title: site.name,
                                            active: app.source == site.id) {
                                        if app.privateUnlocked {
                                            app.switchSource(site.id)
                                        } else {
                                            app.showToast("先回首页切源验证动态码解锁私密模式")
                                        }
                                    }
                                }
                            }
                        }
                        .padding(.bottom, 14)
                        Text("私密流量走法（公开内容永远直连）")
                            .font(.system(size: 12)).foregroundColor(T.text2(dark))
                            .padding(.bottom, 10)
                        SegmentedTabs(dark: dark, titles: ["直连", "代理", "后端转发"],
                                      index: Binding(
                                        get: { app.privateNetMode - 1 },
                                        set: { app.setProxy(mode: $0 + 1, address: proxyText) }))
                        .padding(.bottom, 8)
                        Text(app.canUseBackendForward
                             ? "直连/代理在本机解析私密源，关掉后端也能看；后端转发全部经后端中转。切换立即生效。"
                             : "直连/代理在本机解析私密源，关掉后端也能看；后端转发仅管理员与特权组。切换立即生效。")
                            .font(.system(size: 12)).foregroundColor(T.text2(dark))
                            .padding(.bottom, 12)
                        AndroidField(dark: dark,
                                     placeholder: "代理地址 host:port，如 192.168.3.10:7890（走法选「代理」时生效）",
                                     text: $proxyText)
                        HStack(spacing: 9) {
                            settingsButton("保存代理") {
                                app.setProxy(mode: app.proxyMode, address: proxyText)
                                app.showToast("代理已保存，立即生效")
                            }
                            settingsButton("检测代理") {
                                Task {
                                    app.setProxy(mode: app.proxyMode, address: proxyText)
                                    proxyTestResult = "检测中…"
                                    proxyTestResult = await app.testProxy()
                                }
                            }
                            settingsButton("远程服务器") { showRemote = true }
                            settingsButton("我的设备") { showDevices = true }
                        }
                        .padding(.top, 12)
                        if let proxyTestResult {
                            Text(proxyTestResult).font(.system(size: 12))
                                .foregroundColor(T.text2(dark)).padding(.top, 9)
                        }
                        linkRow("取址方式", app.routeSummary) { showRoute = true }
                            .padding(.top, 14)
                        HStack(spacing: 9) {
                            settingsButton("链路诊断") {
                                Task { diagResult = await diagnose() }
                            }
                            settingsButton("清内容缓存") {
                                URLCache.shared.removeAllCachedResponses()
                                PrivateCache.shared.clear()
                                app.showToast("缓存已清")
                            }
                        }
                        .padding(.top, 12)
                        if let diagResult {
                            Text(diagResult).font(.system(size: 12))
                                .foregroundColor(T.text2(dark)).padding(.top, 9)
                        }
                    }
                    group("后端")
                    section {
                        AndroidField(dark: dark, placeholder: "后端地址",
                                     text: $backendText, keyboard: .URL)
                        HStack(spacing: 9) {
                            settingsButton("保存并重连") {
                                busy = true
                                Task {
                                    do {
                                        try await app.setBackend(backendText)
                                        app.showToast("后端已切换")
                                    } catch { app.showToast(error.localizedDescription) }
                                    busy = false
                                }
                            }
                            .disabled(busy)
                        }
                        .padding(.top, 12)
                    }
                    group("关于")
                    section {
                        HStack {
                            Text("版本").font(.system(size: 16))
                                .foregroundColor(T.text(dark))
                            Spacer()
                            Text(Bundle.main.infoDictionary?["CFBundleShortVersionString"]
                                 as? String ?? "")
                                .font(.system(size: 13)).foregroundColor(T.text2(dark))
                        }
                        HStack(spacing: 9) {
                            settingsButton("检查更新") { showUpdate = true }
                        }
                        .padding(.top, 12)
                        if let updateInfo {
                            Text(updateInfo).font(.system(size: 12))
                                .foregroundColor(T.text2(dark)).padding(.top, 9)
                        }
                        Link(destination: URL(string: "https://github.com/gybeyond1/Veyra")!) {
                            Text("项目地址 github.com/gybeyond1/Veyra")
                                .font(.system(size: 12))
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .frame(height: 36)
                                .contentShape(Rectangle())
                        }
                        .foregroundColor(T.accent2)
                        .padding(.top, 6)
                        Text("开源协议 GPL-3.0。iOS 自签侧载版：未签名 IPA 用自己的 Apple ID 经 AltStore/SideStore 安装，7 天续签。")
                            .font(.system(size: 12)).foregroundColor(T.text2(dark))
                            .padding(.top, 12)
                    }
                    section {
                        Button {
                            Task {
                                await app.logout()
                                presentationMode.wrappedValue.dismiss()
                            }
                        } label: {
                            Text("退出登录")
                                .font(.system(size: 14, weight: .semibold))
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .frame(height: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .foregroundColor(T.hex(0xAA3A28))
                    }
                }
                .padding(.horizontal, 17).padding(.bottom, 24)
            }
            .background(T.bg(dark))
            .navigationBarHidden(true)
            .sheet(isPresented: $showAppearance) { AppearanceView() }
            .sheet(isPresented: $showRoute) { RouteSettingsView() }
            .sheet(isPresented: $showRemote) { RemoteServersView() }
            .sheet(isPresented: $showDevices) { DeviceListView() }
            .sheet(isPresented: $showUpdate) { UpdateCheckView() }
            .sheet(isPresented: $showAvatarPicker) {
                AvatarPicker { image in
                    showAvatarPicker = false
                    guard let image else { return }
                    Task {
                        let jpeg = Self.avatarJPEG(image)
                        guard let jpeg else { app.showToast("头像处理失败"); return }
                        do {
                            try await app.uploadAvatar(jpeg: jpeg)
                            app.showToast("头像已更换")
                        } catch { app.showToast(error.localizedDescription) }
                    }
                }
            }
        }
        .navigationViewStyle(.stack)
    }

    private func group(_ title: String) -> some View {
        Text(title)
            .font(.system(size: 12, weight: .bold))
            .foregroundColor(T.text2(dark))
            .padding(.top, 22).padding(.bottom, 2)
    }
    private func section<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 0) { content() }
            .padding(.vertical, 14)
            .overlay(alignment: .top) {
                Rectangle().fill(T.line(dark)).frame(height: 1)
            }
    }
    private func settingsButton(_ title: String, primary: Bool = false,
                                action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 12, weight: primary ? .bold : .regular))
                .padding(.horizontal, 13).frame(minHeight: 43)
                .background(primary ? T.accent : T.softBase(dark))
                .foregroundColor(primary ? T.accentInk : T.text(dark))
                .clipShape(RoundedRectangle(cornerRadius: 11))
                .overlay(RoundedRectangle(cornerRadius: 11)
                    .stroke(primary ? Color.clear : T.line(dark), lineWidth: 1))
                .shadow(color: Color.black.opacity(dark ? 0.35 : 0.08),
                        radius: 6, x: 0, y: 3)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
    private func linkRow(_ title: String, _ sub: String,
                         action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text(title).font(.system(size: 16, weight: .semibold))
                        .foregroundColor(T.text(dark))
                    Text(sub).font(.system(size: 12)).foregroundColor(T.text2(dark))
                }
                Spacer()
                Image(systemName: "chevron.right")
                    .foregroundColor(T.text2(dark))
            }
            .frame(maxWidth: .infinity).frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
    private static func avatarJPEG(_ image: UIImage) -> Data? {
        let size = CGSize(width: 256, height: 256)
        let renderer = UIGraphicsImageRenderer(size: size)
        let scaled = renderer.image { _ in
            let scale = max(size.width / image.size.width, size.height / image.size.height)
            let w = image.size.width * scale, h = image.size.height * scale
            image.draw(in: CGRect(x: (size.width - w) / 2, y: (size.height - h) / 2,
                                  width: w, height: h))
        }
        return scaled.jpegData(compressionQuality: 0.85)
    }
    private func diagnose() async -> String {
        var lines: [String] = []
        let t0 = Date()
        if (try? await app.request("/api/health", auth: false, timeout: 8)) != nil {
            lines.append("后端健康检查 \(Int(Date().timeIntervalSince(t0) * 1000))ms")
        } else { lines.append("后端连不上") }
        let t1 = Date()
        if (try? await app.request("/api/web/hongguo/home", auth: false, timeout: 20)) != nil {
            lines.append("红果经后端取首页 \(Int(Date().timeIntervalSince(t1) * 1000))ms")
        } else { lines.append("红果经后端取流失败") }
        lines.append("当前私密通道：\(["直连", "代理", "后端转发"][app.privateNetMode - 1])")
        lines.append("红果取址：\(app.routeSummary)")
        lines.append("本地链路：\(HongguoLocal.lastMode)")
        return lines.joined(separator: "\n")
    }
}

// 取址方式弹窗（安卓同形态）：本地优先开关 + 画质选择（开关下方）。
// 画质全局生效，只针对红果，私密模式不受限制。
struct RouteSettingsView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    @Environment(\.presentationMode) var presentationMode
    private var dark: Bool { appearance.value.dark }

    private let qualityOptions: [(value: String, title: String, sub: String)] = [
        ("auto", "自动最高", "按上游最高档播放"),
        ("1080", "1080p", "高清"),
        ("720", "720p", "清晰"),
        ("480", "480p", "流畅"),
        ("360", "360p", "省流量")]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack {
                    Text("取址方式").font(.system(size: 20, weight: .bold))
                        .foregroundColor(T.text(dark))
                    Spacer()
                    Button { presentationMode.wrappedValue.dismiss() } label: {
                        Text("完成").padding(.horizontal, 12).frame(height: 36)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain).foregroundColor(T.accent2)
                }
                Text("本地能出片就用本地，出不了再交给后端；两个都不行才会提示故障。")
                    .font(.system(size: 13)).foregroundColor(T.text2(dark))
                HStack {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("本地优先").font(.system(size: 15, weight: .semibold))
                            .foregroundColor(T.text(dark))
                        Text("关掉后端也能播").font(.system(size: 12))
                            .foregroundColor(T.text2(dark))
                    }
                    Spacer()
                    Toggle("", isOn: Binding(
                        get: { app.localFirst },
                        set: { app.setLocalFirst($0) }))
                        .labelsHidden().tint(T.accent)
                }
                .padding(14)
                .background(T.surface(dark))
                .clipShape(RoundedRectangle(cornerRadius: 16))
                VStack(alignment: .leading, spacing: 3) {
                    Text("画质").font(.system(size: 15, weight: .semibold))
                        .foregroundColor(T.text(dark))
                    Text("选定后全局按该画质播放，只针对红果，私密模式不受限制；该档不存在时自动取最接近的一档。")
                        .font(.system(size: 12)).foregroundColor(T.text2(dark))
                }
                VStack(spacing: 0) {
                    ForEach(qualityOptions.indices, id: \.self) { index in
                        let option = qualityOptions[index]
                        Button { app.setQuality(option.value) } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(option.title)
                                        .font(.system(size: 15, weight: .semibold))
                                        .foregroundColor(T.text(dark))
                                    Text(option.sub).font(.system(size: 12))
                                        .foregroundColor(T.text2(dark))
                                }
                                Spacer()
                                if app.quality == option.value {
                                    Image(systemName: "checkmark")
                                        .font(.system(size: 15, weight: .bold))
                                        .foregroundColor(T.accent)
                                }
                            }
                            .padding(.horizontal, 14).frame(minHeight: 52)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        if option.value != qualityOptions.last?.value {
                            Rectangle().fill(T.line(dark)).frame(height: 1)
                                .padding(.leading, 14)
                        }
                    }
                }
                .background(T.surface(dark))
                .clipShape(RoundedRectangle(cornerRadius: 16))
            }
            .padding(20)
        }
        .background(T.bg(dark).ignoresSafeArea())
    }
}

// 外观面板（安卓 appearance-pop：暗色/液态玻璃/底栏文字/动效/高光/模糊/折射）
struct AppearanceView: View {
    @EnvironmentObject var appearance: AppearanceStore
    @Environment(\.presentationMode) var presentationMode
    private var dark: Bool { appearance.value.dark }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack {
                    Text("外观").font(.system(size: 20, weight: .bold))
                        .foregroundColor(T.text(dark))
                    Spacer()
                    Button { presentationMode.wrappedValue.dismiss() } label: {
                        Text("完成").padding(.horizontal, 12).frame(height: 36)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain).foregroundColor(T.accent2)
                }
                // 预览 dock
                DockBar(dark: dark,
                        items: [("house", "首页"), ("clapperboard", "剧场"),
                                ("sparkles", "漫剧"), ("person.crop.circle", "我的")],
                        index: .constant(0),
                        showText: appearance.value.navText)
                    .padding(.horizontal, -14)
                toggleRow("暗色模式", "深色背景", $appearance.value.dark)
                toggleRow("液态玻璃", "关=模糊材质", $appearance.value.liquidGlass)
                toggleRow("底栏文字", "dock 显示文字", $appearance.value.navText)
                toggleRow("界面动效", "页面切换动画", $appearance.value.motion)
                sliderRow("高光", $appearance.value.specular, 40...220, "%")
                sliderRow("模糊", $appearance.value.blur, 0...24, "dp")
                sliderRow("折射", $appearance.value.refract, 0...200, "")
                Button { appearance.reset() } label: {
                    Text("恢复默认").font(.system(size: 13))
                        .padding(.horizontal, 12).frame(height: 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain).foregroundColor(T.accent2)
                Text(appearance.summary)
                    .font(.system(size: 12)).foregroundColor(T.text2(dark))
            }
            .padding(20)
        }
        .background(T.bg(dark).ignoresSafeArea())
    }

    private func toggleRow(_ title: String, _ sub: String,
                           _ value: Binding<Bool>) -> some View {
        HStack {
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(.system(size: 15, weight: .semibold))
                    .foregroundColor(T.text(dark))
                Text(sub).font(.system(size: 12)).foregroundColor(T.text2(dark))
            }
            Spacer()
            Toggle("", isOn: value).labelsHidden().tint(T.accent)
        }
        .padding(14)
        .background(T.surface(dark))
        .clipShape(RoundedRectangle(cornerRadius: 16))
    }
    private func sliderRow(_ title: String, _ value: Binding<Double>,
                           _ range: ClosedRange<Double>, _ unit: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(title).font(.system(size: 15, weight: .semibold))
                    .foregroundColor(T.text(dark))
                Spacer()
                Text("\(Int(value.wrappedValue))\(unit)")
                    .font(.system(size: 12)).foregroundColor(T.text2(dark))
            }
            Slider(value: value, in: range).tint(T.accent)
        }
        .padding(14)
        .background(T.surface(dark))
        .clipShape(RoundedRectangle(cornerRadius: 16))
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
