import SwiftUI

// 安卓手机端 UI 还原：Sunny 浅色默认、顶栏头像+搜索、玻璃 dock
// （首页/剧场/漫剧/我的，私密模式只剩首页/我的）、hero、继续观看、
// 标签胶囊、三列海报墙、搜索联想面板。参数见 Theme.swift 注释。

struct RootView: View {
    @EnvironmentObject var app: AppState
    @StateObject private var appearance = AppearanceStore()
    @ObservedObject private var deviceLink = DeviceLinkCenter.shared

    var body: some View {
        ZStack {
            T.bg(appearance.value.dark).ignoresSafeArea()
            switch app.bootState {
            case .checking:
                VStack(spacing: 14) {
                    Text("Veyra").font(.system(size: 36, weight: .bold))
                        .foregroundColor(T.accent2)
                    ProgressView().tint(T.muted(appearance.value.dark))
                }
            case .needBackend:
                BackendSetupView()
            case .needLogin:
                LoginView()
            case .ready:
                ShellView()
            }
            if let toast = app.toast {
                VStack {
                    Spacer()
                    AndroidToast(dark: appearance.value.dark, text: toast)
                        .padding(.bottom, 96)
                }
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .environmentObject(appearance)
        .preferredColorScheme(appearance.value.dark ? .dark : .light)
        .animation(appearance.value.motion ? .easeOut(duration: 0.22) : nil,
                   value: app.toast)
        .veyraUpdatePrompt(app: app)
        .task { await app.boot() }
        .onChange(of: app.bootState) { state in
            if state == .ready {
                DeviceLinkCenter.shared.startPolling(app: app)
            } else {
                DeviceLinkCenter.shared.stopPolling()
            }
        }
        .sheet(item: Binding(
            get: { deviceLink.pendingCast },
            set: { if $0 == nil { deviceLink.clearCast() } })) { command in
            CastReceiverView(command: command)
        }
    }
}

struct BackendSetupView: View {
    @EnvironmentObject var app: AppState
    @State private var text = Store.backend
    @State private var busy = false
    @State private var error: String? = nil

    var body: some View {
        AuthBackdrop {
            VStack(spacing: 12) {
                Text("连接后端").font(.system(size: 20, weight: .semibold))
                    .foregroundColor(T.hex(0x1A1E26))
                Text("填写自建后端地址，登录后每七天校验一次连通性")
                    .font(.system(size: 13)).foregroundColor(T.hex(0x737373))
                    .multilineTextAlignment(.center)
                AndroidField(dark: false, placeholder: "http://192.168.1.10:8888",
                             text: $text, keyboard: .URL)
                if let error {
                    Text(error).font(.system(size: 12)).foregroundColor(T.hex(0xBB3C2D))
                }
                Button(busy ? "连接中…" : "连接") {
                    busy = true; error = nil
                    Task {
                        do { try await app.setBackend(text) }
                        catch let e { error = e.localizedDescription }
                        busy = false
                    }
                }
                .disabled(busy || text.trimmingCharacters(in: .whitespaces).isEmpty)
                .frame(maxWidth: .infinity).frame(height: 42)
                .background(T.accent2).foregroundColor(.white)
                .font(.system(size: 14, weight: .bold))
                .clipShape(RoundedRectangle(cornerRadius: 11))
            }
        }
    }
}

// 登录背景：斜放海报墙压暗 + 品牌 + 扇形海报 + 卖点（安卓 auth-* 参数）
struct AuthBackdrop<Content: View>: View {
    @EnvironmentObject var app: AppState
    @ViewBuilder var content: Content

    var body: some View {
        ZStack {
            Color(red: 0.04, green: 0.05, blue: 0.09).ignoresSafeArea()
            GeometryReader { geo in
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8),
                                         count: 6), spacing: 8) {
                    ForEach(0..<30, id: \.self) { i in
                        poster(i % 7)
                            .frame(height: geo.size.height / 4.2)
                            .clipShape(RoundedRectangle(cornerRadius: 9))
                    }
                }
                .frame(width: geo.size.width * 1.6, height: geo.size.height * 1.6)
                .offset(x: -geo.size.width * 0.3, y: -geo.size.height * 0.3)
                .rotationEffect(.degrees(-13))
                .opacity(0.9)
            }
            .ignoresSafeArea()
            RadialGradient(colors: [Color.black.opacity(0.5),
                                    Color.black.opacity(0.72),
                                    Color.black.opacity(0.94)],
                           center: UnitPoint(x: 0.5, y: 0.24),
                           startRadius: 60, endRadius: 620)
                .ignoresSafeArea()
            ScrollView {
                VStack(spacing: 0) {
                    Spacer(minLength: 36)
                    Text("veyra 短剧聚合平台")
                        .font(.system(size: 22, weight: .semibold))
                        .foregroundColor(.white)
                    Text("短剧与漫剧，一处聚合")
                        .font(.system(size: 12.5)).foregroundColor(T.hex(0x9AA5BB))
                        .padding(.top, 6).padding(.bottom, 12)
                    fanPosters
                    HStack(spacing: 18) {
                        feat("海量短剧", "film.stack")
                        feat("智能聚合", "sparkles")
                        feat("极速播放", "bolt.fill")
                    }
                    .padding(.bottom, 16)
                    content
                        .padding(.horizontal, 20).padding(.vertical, 18)
                        .frame(maxWidth: 440)
                        .background(T.hex(0xF7F8FA))
                        .clipShape(RoundedRectangle(cornerRadius: 18))
                        .shadow(color: .black.opacity(0.4), radius: 20, x: 0, y: 16)
                        .padding(.horizontal, 16)
                    Text("veyra").font(.system(size: 11)).tracking(1)
                        .foregroundColor(T.hex(0xC0C6D3))
                        .padding(.top, 12)
                    Spacer(minLength: 30)
                }
            }
        }
    }

    private func poster(_ n: Int) -> some View {
        Group {
            if !app.backend.isEmpty,
               let url = URL(string: "\(app.backend)/login-poster-\(n).jpg") {
                AsyncImage(url: url) { phase in
                    if let image = phase.image {
                        image.resizable().scaledToFill()
                    } else { Color(white: 0.13) }
                }
            } else {
                Color(white: 0.13)
            }
        }
        .clipped()
        .brightness(-0.35).saturation(0.8)
    }

    private var fanPosters: some View {
        ZStack {
            ForEach(0..<7, id: \.self) { i in
                let angles: [Double] = [-18, -11, -4, 2, 9, 16, 22]
                let scales: [CGFloat] = [0.78, 0.87, 0.94, 1.0, 0.94, 0.85, 0.76]
                poster(i)
                    .frame(width: i == 3 ? 64 : 58, height: i == 3 ? 96 : 88)
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                    .overlay(RoundedRectangle(cornerRadius: 9)
                        .stroke(i == 3 ? T.hex(0x12E3C8) : Color.clear, lineWidth: 2))
                    .shadow(color: .black.opacity(0.6), radius: 12, x: 0, y: 10)
                    .scaleEffect(scales[i])
                    .rotationEffect(.degrees(angles[i]), anchor: .bottom)
                    .offset(x: CGFloat(i - 3) * 37, y: i == 3 ? -2 : 0)
                    .zIndex(Double(i == 3 ? 6 : 6 - abs(i - 3)))
            }
        }
        .frame(width: 280, height: 112)
        .padding(.bottom, 12)
    }

    private func feat(_ title: String, _ icon: String) -> some View {
        HStack(spacing: 6) {
            Image(systemName: icon).font(.system(size: 15))
                .foregroundColor(T.hex(0x12E3C8))
            Text(title).font(.system(size: 12, weight: .semibold))
                .foregroundColor(T.hex(0xDBE2EF))
        }
    }
}

struct LoginView: View {
    @EnvironmentObject var app: AppState
    @State private var username = ""
    @State private var password = ""
    @State private var code = ""
    @State private var mode: Mode = .login
    @State private var busy = false
    @State private var error: String? = nil
    @State private var showScanner = false
    @State private var stage: Stage = .landing
    @State private var qrImage: UIImage? = nil
    @State private var qrCode = ""
    @State private var qrTask: Task<Void, Never>? = nil
    enum Mode { case login, register }
    enum Stage { case landing, form, qr }

    var body: some View {
        AuthBackdrop {
            if stage == .landing {
                landingCard
            } else if stage == .qr {
                qrCard
            } else {
            VStack(spacing: 11) {
                Text(mode == .login ? "登录 Veyra" : "注册 Veyra")
                    .font(.system(size: 20, weight: .semibold))
                    .foregroundColor(T.hex(0x1A1E26))
                if let kick = app.kickMessage, !kick.isEmpty {
                    Text(kick).font(.system(size: 12)).foregroundColor(T.hex(0xBB3C2D))
                }
                AndroidField(dark: false, placeholder: "账号", text: $username)
                AndroidField(dark: false, placeholder: "密码", text: $password,
                             secure: true)
                if mode == .register {
                    AndroidField(dark: false, placeholder: "管理员动态码", text: $code,
                                 keyboard: .numberPad)
                }
                if let error {
                    Text(error).font(.system(size: 12)).foregroundColor(T.hex(0xBB3C2D))
                }
                Button(busy ? "处理中…" : (mode == .login ? "登录" : "注册")) { submit() }
                    .disabled(busy || username.isEmpty || password.isEmpty)
                    .frame(maxWidth: .infinity).frame(height: 42)
                    .background(T.accent2).foregroundColor(.white)
                    .font(.system(size: 14, weight: .bold))
                    .clipShape(RoundedRectangle(cornerRadius: 11))
                    .opacity(busy || username.isEmpty || password.isEmpty ? 0.55 : 1)
                Button(mode == .login ? "还没有账号？注册" : "已有账号？登录") {
                    mode = mode == .login ? .register : .login
                    error = nil
                }
                .font(.system(size: 12.5, weight: .medium))
                .foregroundColor(T.hex(0x5C6472))
                .underline()
                Button { showScanner = true } label: {
                    Label("扫码登录电视 / 网页版", systemImage: "qrcode.viewfinder")
                        .font(.system(size: 12.5))
                        .foregroundColor(T.hex(0x00BFA8))
                }
                Divider().padding(.top, 4)
                HStack(spacing: 4) {
                    Text("遇到问题？").font(.system(size: 12))
                        .foregroundColor(T.hex(0x9AA1B2))
                    Button("更换后端地址") { app.bootState = .needBackend }
                        .font(.system(size: 12)).foregroundColor(T.hex(0x00BFA8))
                }
                Button("返回") { stage = .landing }
                    .font(.system(size: 12)).foregroundColor(T.hex(0x9AA1B2))
                Text("忘记密码请联系管理员重置 · 问题反馈 GitHub gybeyond1/Veyra")
                    .font(.system(size: 11)).foregroundColor(T.hex(0x9AA1B2))
                    .multilineTextAlignment(.center)
            }
            }
        }
        .sheet(isPresented: $showScanner) {
            QRScannerView { payload in
                showScanner = false
                handleScan(payload)
            }
        }
    }


    private var landingCard: some View {
        VStack(spacing: 12) {
            Text("veyra 短剧聚合平台").font(.system(size: 18, weight: .semibold))
                .foregroundColor(T.hex(0x1A1E26))
            if let kick = app.kickMessage, !kick.isEmpty {
                Text(kick).font(.system(size: 12)).foregroundColor(T.hex(0xBB3C2D))
            }
            Button { startQrLogin() } label: {
                Label("显示登录二维码", systemImage: "qrcode")
                    .frame(maxWidth: .infinity).frame(height: 46)
                    .background(T.hex(0x1A1E26)).foregroundColor(.white)
                    .font(.system(size: 14, weight: .bold))
                    .clipShape(RoundedRectangle(cornerRadius: 11))
            }
            HStack(spacing: 10) {
                Button("登录") { mode = .login; stage = .form }
                    .frame(maxWidth: .infinity).frame(height: 46)
                    .background(T.accent).foregroundColor(T.accentInk)
                    .font(.system(size: 14, weight: .bold))
                    .clipShape(RoundedRectangle(cornerRadius: 11))
                Button("注册") { mode = .register; stage = .form }
                    .frame(maxWidth: .infinity).frame(height: 46)
                    .background(T.accent2).foregroundColor(.white)
                    .font(.system(size: 14, weight: .bold))
                    .clipShape(RoundedRectangle(cornerRadius: 11))
            }
            Button { showScanner = true } label: {
                Label("扫码登录电视 / 网页版", systemImage: "qrcode.viewfinder")
                    .font(.system(size: 12.5)).foregroundColor(T.hex(0x00BFA8))
            }
            Button("更换后端地址") { app.bootState = .needBackend }
                .font(.system(size: 12)).foregroundColor(T.hex(0x9AA1B2))
        }
    }
    private var qrCard: some View {
        VStack(spacing: 12) {
            Text("用已登录的 Veyra 扫码登录").font(.system(size: 16, weight: .semibold))
                .foregroundColor(T.hex(0x1A1E26))
            if let qrImage {
                Image(uiImage: qrImage).interpolation(.none).resizable()
                    .frame(width: 220, height: 220)
                    .background(Color.white)
                    .clipShape(RoundedRectangle(cornerRadius: 12))
            } else {
                ProgressView().frame(width: 220, height: 220)
            }
            if !qrCode.isEmpty {
                Text("校验码 \(qrCode)").font(.system(size: 13, weight: .bold))
                    .foregroundColor(T.hex(0x5C6472))
            }
            Button("刷新二维码") { startQrLogin() }
                .font(.system(size: 13)).foregroundColor(T.hex(0x00BFA8))
            Button("返回") { qrTask?.cancel(); stage = .landing }
                .font(.system(size: 12)).foregroundColor(T.hex(0x9AA1B2))
        }
    }
    private func startQrLogin() {
        stage = .qr; qrImage = nil; qrCode = ""
        qrTask?.cancel()
        qrTask = Task {
            do {
                let start = try await app.qrLoginStart()
                qrCode = start.code
                qrImage = Self.makeQR(start.url)
                for _ in 0..<150 {
                    if Task.isCancelled { return }
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                    let status = await app.qrLoginPoll(t: start.t)
                    if status == "ok" { return }
                    if status == "expired" { error = "二维码已过期，请刷新"; return }
                }
            } catch { error = error.localizedDescription; stage = .landing }
        }
    }
    private static func makeQR(_ text: String) -> UIImage? {
        guard let filter = CIFilter(name: "CIQRCodeGenerator") else { return nil }
        filter.setValue(Data(text.utf8), forKey: "inputMessage")
        filter.setValue("M", forKey: "inputCorrectionLevel")
        guard let output = filter.outputImage else { return nil }
        let scaled = output.transformed(by: CGAffineTransform(scaleX: 10, y: 10))
        guard let cg = CIContext().createCGImage(scaled, from: scaled.extent) else { return nil }
        return UIImage(cgImage: cg)
    }

    private func submit() {
        busy = true; error = nil
        Task {
            do {
                if mode == .login {
                    try await app.login(
                        username: username.trimmingCharacters(in: .whitespaces),
                        password: password)
                } else {
                    try await app.register(
                        username: username.trimmingCharacters(in: .whitespaces),
                        password: password, code: code)
                }
            } catch let e { error = e.localizedDescription }
            busy = false
        }
    }

    private func handleScan(_ payload: String) {
        guard let comps = URLComponents(string: payload), comps.scheme == "veyra" else {
            error = "不是 Veyra 登录二维码"; return
        }
        let q = Dictionary(uniqueKeysWithValues:
            (comps.queryItems ?? []).map { ($0.name, $0.value ?? "") })
        guard let h = q["h"], let t = q["t"], let c = q["c"] else {
            error = "二维码内容不完整"; return
        }
        guard !app.token.isEmpty else {
            error = "先在本机登录账号，再扫码给电视/网页登录"; return
        }
        let scheme = q["s"] ?? "http"
        let port = q["p"] ?? "8888"
        guard let url = URL(string: "\(scheme)://\(h):\(port)/login?t=\(t)") else { return }
        var req = URLRequest(url: url, timeoutInterval: 10)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: [
            "code": c, "token": app.token, "server": app.backend,
        ])
        URLSession.shared.dataTask(with: req) { _, resp, err in
            DispatchQueue.main.async {
                let ok = err == nil && (resp as? HTTPURLResponse)?.statusCode == 200
                app.showToast(ok ? "已确认扫码登录" : "扫码登录失败，检查是否同一后端")
            }
        }.resume()
    }
}

// MARK: 壳层（顶栏 + dock + 页面横滑切换 + 搜索联想覆盖层）
struct ShellView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    @State private var tab = 0
    @State private var showSettings = false
    @State private var showScanner = false
    @State private var showBinge = false
    @State private var query = ""
    @State private var suggestions: [Item] = []
    @State private var results: [Item]? = nil
    @State private var searching = false
    @State private var suggestTask: Task<Void, Never>? = nil
    @State private var resultFilter = "全部"
    @FocusState private var searchFocused: Bool

    private var dark: Bool { appearance.value.dark }
    private var isPrivate: Bool { app.source != "hongguo" }
    private var dockItems: [(icon: String, title: String)] {
        isPrivate
            ? [("house", "首页"), ("person.crop.circle", "我的")]
            : [("house", "首页"), ("clapperboard", "剧场"),
               ("sparkles", "漫剧"), ("person.crop.circle", "我的")]
    }

    var body: some View {
        NavigationView {
            ZStack(alignment: .bottom) {
                T.bg(dark).ignoresSafeArea()
                // 页面横滑：按 tab 方向滑入（安卓 View Transition 整页左右滑动近似）
                Group {
                    switch tab {
                    case 0: HomeView()
                    case 1: isPrivate ? AnyView(LibraryView())
                                       : AnyView(TheaterView(kind: "short", title: "剧场"))
                    case 2: TheaterView(kind: "comic", title: "漫剧")
                    default: LibraryView()
                    }
                }
                .id(tab)
                .transition(.asymmetric(
                    insertion: .move(edge: .trailing).combined(with: .opacity),
                    removal: .move(edge: .leading).combined(with: .opacity)))
                .padding(.top, 58)
                .padding(.bottom, 92)
                .simultaneousGesture(DragGesture(minimumDistance: 40).onEnded { v in
                    guard results == nil, !searchFocused else { return }
                    let dx = v.translation.width, dy = v.translation.height
                    guard abs(dx) > abs(dy) * 1.8,
                          abs(dx) > UIScreen.main.bounds.width * 0.22 else { return }
                    let maxTab = dockItems.count - 1
                    withAnimation(.easeInOut(duration: 0.32)) {
                        tab = min(max(tab + (dx < 0 ? 1 : -1), 0), maxTab)
                    }
                })
                topBar
                if searchFocused || results != nil || !suggestions.isEmpty {
                    searchOverlay
                }
                if tab == 0 && !isPrivate && results == nil {
                    bingeFab
                }
                if let alert = app.reservationAlerts.first {
                    reservationBubble(alert)
                }
                DockBar(dark: dark, items: dockItems, index: $tab,
                        showText: appearance.value.navText)
            }
            .navigationBarHidden(true)
            .sheet(isPresented: $showSettings) { SettingsView() }
            .sheet(isPresented: $showScanner) {
                QRScannerView { payload in
                    showScanner = false
                    scanLogin(payload)
                }
            }
            .fullScreenCover(isPresented: $showBinge) {
                BingeView()
            }
            .onChange(of: app.source) { _ in
                if isPrivate && tab > 1 { tab = 1 }
                clearSearch()
            }
        }
        .navigationViewStyle(.stack)
    }


    // 预约上线气泡（右上，7s 自动消失，多条排队）
    private func reservationBubble(_ item: Item) -> some View {
        VStack {
            HStack {
                Spacer()
                VStack(alignment: .leading, spacing: 8) {
                    Text("您预约的剧已上线").font(.system(size: 12, weight: .bold))
                        .foregroundColor(T.muted(dark))
                    Text(item.title).font(.system(size: 15, weight: .bold))
                        .foregroundColor(T.text(dark)).lineLimit(2)
                    HStack(spacing: 8) {
                        NavigationLink(destination: DetailView(item: item)) {
                            Text("立即播放").font(.system(size: 13, weight: .bold))
                                .padding(.horizontal, 14).frame(height: 34)
                                .background(T.accent).foregroundColor(T.accentInk)
                                .clipShape(RoundedRectangle(cornerRadius: 9))
                        }
                        .simultaneousGesture(TapGesture().onEnded {
                            app.reservationAlerts.removeFirst()
                        })
                        Button("知道了") { app.reservationAlerts.removeFirst() }
                            .font(.system(size: 13)).foregroundColor(T.muted(dark))
                    }
                }
                .padding(14).frame(maxWidth: 320)
                .glassPanel(dark: dark, radius: 16)
                .padding(.trailing, 12)
            }
            Spacer()
        }
        .padding(.top, 62)
        .task(id: item.id) {
            try? await Task.sleep(nanoseconds: 7_000_000_000)
            if app.reservationAlerts.first?.id == item.id {
                app.reservationAlerts.removeFirst()
            }
        }
    }

    // 顶栏高58：头像38（金描边）+ 搜索框高43圆角15 + 扫码
    private var topBar: some View {
        VStack {
            HStack(spacing: 12) {
                Button { showSettings = true } label: {
                    ZStack {
                        Circle().fill(T.hex(0xE5DDCA))
                        if let avatar = app.user?.avatar, !avatar.isEmpty,
                           let url = URL(string: avatar.hasPrefix("http")
                                         ? avatar : app.backend + avatar) {
                            AsyncImage(url: url) { phase in
                                if let image = phase.image {
                                    image.resizable().scaledToFill()
                                } else { avatarFallback }
                            }
                        } else { avatarFallback }
                    }
                    .frame(width: 38, height: 38)
                    .clipShape(Circle())
                    .overlay(Circle().stroke(T.accent, lineWidth: 2).padding(-2))
                }
                HStack(spacing: 9) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 16)).foregroundColor(T.muted(dark))
                    TextField("搜索剧名", text: $query)
                        .font(.system(size: 13))
                        .foregroundColor(T.text(dark))
                        .autocapitalization(.none).disableAutocorrection(true)
                        .submitLabel(.search)
                        .focused($searchFocused)
                        .onSubmit { Task { await doSearch() } }
                        .onChange(of: query) { q in onQuery(q) }
                    if !query.isEmpty {
                        Button { clearSearch() } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundColor(T.muted(dark))
                        }
                    }
                    Button { showScanner = true } label: {
                        Image(systemName: "qrcode.viewfinder")
                            .font(.system(size: 17)).foregroundColor(T.accent)
                    }
                }
                .padding(.horizontal, 13)
                .frame(height: 43)
                .glassPanel(dark: dark, radius: 15)
            }
            .padding(.horizontal, 18)
            .padding(.top, 7).padding(.bottom, 8)
            Spacer()
        }
    }

    private var avatarFallback: some View {
        Image(systemName: "person.fill")
            .foregroundColor(T.hex(0x8F8065))
    }

    private var bingeFab: some View {
        VStack {
            Spacer()
            HStack {
                Spacer()
                Button { showBinge = true } label: {
                    Image(systemName: "arrow.left.arrow.right")
                        .font(.system(size: 19, weight: .semibold))
                        .frame(width: 52, height: 52)
                        .foregroundColor(T.text(dark))
                        .glassPanel(dark: dark, radius: 26)
                }
                .padding(.trailing, 16)
                .padding(.bottom, 96)
            }
        }
    }

    // 搜索联想面板（top58 左右18 圆角16 玻璃，300ms 防抖，点联想直达详情）
    private var searchOverlay: some View {
        VStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if let results {
                        HStack {
                            Text("“\(query)” \(results.count) 部")
                                .font(.system(size: 15, weight: .bold))
                                .foregroundColor(T.text(dark))
                            Spacer()
                            Button("清除") { clearSearch() }
                                .font(.system(size: 13)).foregroundColor(T.accent2)
                        }
                        .padding(.horizontal, 14).padding(.vertical, 10)
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(isPrivate
                                        ? ["全部", "成人短剧", "成人漫剧", "AI换脸", "AI魔改"]
                                        : ["全部", "短剧", "漫剧"], id: \.self) { f in
                                    TagChip(dark: dark, title: f, active: resultFilter == f) {
                                        resultFilter = f
                                    }
                                }
                            }.padding(.horizontal, 14)
                        }.frame(height: 42)
                        if filteredResults(results).isEmpty {
                            Text("没有找到匹配的影片")
                                .foregroundColor(T.muted(dark))
                                .frame(maxWidth: .infinity).padding(.vertical, 36)
                        } else {
                            WallGrid(items: filteredResults(results))
                        }
                    } else if searching && suggestions.isEmpty {
                        ProgressView().tint(T.muted(dark))
                            .frame(maxWidth: .infinity).padding(.vertical, 36)
                    } else if !suggestions.isEmpty {
                        Text("联想结果")
                            .font(.system(size: 11, weight: .bold))
                            .foregroundColor(T.muted(dark))
                            .padding(.horizontal, 14).padding(.top, 10).padding(.bottom, 6)
                        ForEach(suggestions) { item in
                            NavigationLink(destination: DetailView(item: item)) {
                                HStack(spacing: 12) {
                                    CoverImage(item: item).frame(width: 44, height: 59)
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(item.title)
                                            .font(.system(size: 14))
                                            .foregroundColor(T.text(dark)).lineLimit(2)
                                        if !item.badge.isEmpty {
                                            Text(item.badge).font(.system(size: 11))
                                                .foregroundColor(T.muted(dark))
                                        }
                                    }
                                    Spacer()
                                }
                                .padding(.horizontal, 14).padding(.vertical, 7)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .simultaneousGesture(TapGesture().onEnded {
                                searchFocused = false
                            })
                        }
                    } else if query.isEmpty && !app.searchHistory.isEmpty {
                        HStack {
                            Text("搜索历史").font(.system(size: 11, weight: .bold))
                                .foregroundColor(T.muted(dark))
                            Spacer()
                            Button("清空") { app.clearSearchHistory() }
                                .font(.system(size: 11)).foregroundColor(T.muted(dark))
                        }
                        .padding(.horizontal, 14).padding(.top, 10).padding(.bottom, 6)
                        ForEach(app.searchHistory, id: \.self) { h in
                            HStack(spacing: 10) {
                                Image(systemName: "clock")
                                    .font(.system(size: 13)).foregroundColor(T.muted(dark))
                                Button(h) { query = h; Task { await doSearch() } }
                                    .font(.system(size: 13)).foregroundColor(T.text(dark))
                                    .lineLimit(1)
                                Spacer()
                                Button { app.removeSearchHistory(h) } label: {
                                    Image(systemName: "xmark").font(.system(size: 11))
                                        .foregroundColor(T.muted(dark))
                                }
                            }
                            .padding(.horizontal, 14).padding(.vertical, 8)
                        }
                    } else {
                        Text("搜剧名、拼音首字母都可以，#标签 直达分类")
                            .foregroundColor(T.muted(dark))
                            .frame(maxWidth: .infinity).padding(.vertical, 36)
                    }
                }
                .padding(.bottom, 14)
            }
            .frame(maxHeight: 560)
            .glassPanel(dark: dark, radius: 16)
            .padding(.horizontal, 18)
            .padding(.top, 58)
            Spacer()
        }
        .background(Color.black.opacity(0.18).ignoresSafeArea()
            .onTapGesture { searchFocused = false; if results == nil { clearSearch() } })
    }

    private func onQuery(_ q: String) {
        results = nil
        suggestTask?.cancel()
        let trimmed = q.trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty { suggestions = []; return }
        suggestTask = Task {
            try? await Task.sleep(nanoseconds: 300_000_000)
            if Task.isCancelled { return }
            searching = true
            let items = await app.suggest(trimmed)
            if !Task.isCancelled { suggestions = items }
            searching = false
        }
    }
    private func filteredResults(_ items: [Item]) -> [Item] {
        switch resultFilter {
        case "短剧": return items.filter { !$0.isComic }
        case "漫剧": return items.filter { $0.isComic }
        case "全部": return items
        default: return items.filter { $0.badge.contains(resultFilter) || $0.title.contains(resultFilter) }
        }
    }
    private func doSearch() async {
        let q = query.trimmingCharacters(in: .whitespaces)
        if q.isEmpty { return }
        searching = true; suggestions = []; resultFilter = "全部"
        app.addSearchHistory(q)
        do { results = try await app.search(q.hasPrefix("#") ? String(q.dropFirst()) : q) }
        catch { app.showToast(error.localizedDescription) }
        searching = false
    }
    private func clearSearch() {
        query = ""; suggestions = []; results = nil; searchFocused = false
    }
    private func scanLogin(_ payload: String) {
        guard let comps = URLComponents(string: payload), comps.scheme == "veyra" else {
            app.showToast("不是 Veyra 登录二维码"); return
        }
        let q = Dictionary(uniqueKeysWithValues:
            (comps.queryItems ?? []).map { ($0.name, $0.value ?? "") })
        guard let h = q["h"], let t = q["t"], let c = q["c"],
              let url = URL(string: "\(q["s"] ?? "http")://\(h):\(q["p"] ?? "8888")/login?t=\(t)")
        else { app.showToast("二维码内容不完整"); return }
        var req = URLRequest(url: url, timeoutInterval: 10)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: [
            "code": c, "token": app.token, "server": app.backend,
        ])
        URLSession.shared.dataTask(with: req) { _, resp, err in
            DispatchQueue.main.async {
                let ok = err == nil && (resp as? HTTPURLResponse)?.statusCode == 200
                app.showToast(ok ? "已确认扫码登录" : "扫码登录失败，检查是否同一后端")
            }
        }.resume()
    }
}

// MARK: 海报卡（宽106 海报高143 圆角10 标题12/700/1.35 评分角标）
struct CoverImage: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    let item: Item
    var body: some View {
        ZStack(alignment: .bottomLeading) {
            T.surface2(appearance.value.dark)
            Text(String(item.title.prefix(1)))
                .font(.system(size: 27, weight: .bold))
                .foregroundColor(T.muted(appearance.value.dark))
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            if let url = app.coverURL(item) {
                AsyncImage(url: url) { phase in
                    if let image = phase.image {
                        image.resizable().scaledToFill()
                            .frame(minWidth: 0, maxWidth: .infinity,
                                   minHeight: 0, maxHeight: .infinity)
                            .clipped()
                    } else { Color.clear }
                }
            }
            if !item.score.isEmpty {
                Text(item.score)
                    .font(.system(size: 11, weight: .bold))
                    .padding(.horizontal, 5).padding(.vertical, 3)
                    .background(T.hex(0xFFF8E6))
                    .foregroundColor(T.hex(0x7A5500))
                    .clipShape(RoundedRectangle(cornerRadius: 4))
                    .padding(5)
            } else if !item.badge.isEmpty {
                Text(item.badge)
                    .font(.system(size: 11, weight: .bold))
                    .padding(.horizontal, 5).padding(.vertical, 3)
                    .background(Color.black.opacity(0.55))
                    .foregroundColor(.white)
                    .clipShape(RoundedRectangle(cornerRadius: 4))
                    .padding(5)
            }
        }
        .aspectRatio(106.0 / 143.0, contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .clipped()
    }
}

struct ItemCard: View {
    @EnvironmentObject var appearance: AppearanceStore
    let item: Item
    var sub: String = ""
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            CoverImage(item: item)
            Text(item.title)
                .font(.system(size: 12, weight: .bold))
                .foregroundColor(T.text(appearance.value.dark))
                .lineLimit(2)
                .lineSpacing(4.2)
                .multilineTextAlignment(.leading)
                .frame(minHeight: 32.4, alignment: .topLeading)
                .padding(.top, 8)
            if !sub.isEmpty {
                Text(sub).font(.system(size: 11))
                    .foregroundColor(T.muted(appearance.value.dark)).lineLimit(1)
            }
        }
    }
}

// 三列墙（安卓 home film-row grid 3列 列距10 行距18 边距18）
struct WallGrid: View {
    let items: [Item]
    var subOf: (Item) -> String = { _ in "" }
    var onReachEnd: (() -> Void)? = nil
    private let columns = Array(repeating: GridItem(.flexible(), spacing: 10), count: 3)

    var body: some View {
        LazyVGrid(columns: columns, spacing: 18) {
            ForEach(items) { item in
                NavigationLink(destination: DetailView(item: item)) {
                    ItemCard(item: item, sub: subOf(item))
                }
                .buttonStyle(.plain)
                .onAppear {
                    if item.id == items.last?.id { onReachEnd?() }
                }
            }
        }
        .padding(.horizontal, 18)
    }
}

struct SectionHeading: View {
    @EnvironmentObject var appearance: AppearanceStore
    var title: String
    var body: some View {
        HStack(alignment: .bottom) {
            Text(title).font(.system(size: 20, weight: .bold))
                .foregroundColor(T.text(appearance.value.dark))
            Spacer()
        }
        .padding(.horizontal, 18)
        .padding(.bottom, 13)
    }
}

// MARK: 首页（hero + 继续观看 + 标签 + 三列墙无限滚；私密源分类墙）
struct HomeView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    @State private var items: [Item] = []
    @State private var kind = "all"
    @State private var slug = ""
    @State private var page = 0
    @State private var nextPage: Int? = 1
    @State private var loading = false
    @State private var error: String? = nil
    @State private var tags: [CategoryTag] = []
    @State private var privateCats: [(id: String, name: String)] = []
    @State private var unlockTarget: String? = nil
    @State private var unlockCode = ""
    @State private var showAgeGate = false
    @State private var pendingPrivate: String? = nil
    @State private var slides: [Item] = []
    @State private var recommend: [Item] = []
    @State private var newest: [Item] = []
    @State private var heroIndex = 0

    private var dark: Bool { appearance.value.dark }

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                sourceRow
                if kind == "all" || kind == "private-home" {
                    if !slides.isEmpty { heroCarousel }
                    continueSection
                }
                tagRow
                if (kind == "all" || kind == "private-home") && !recommend.isEmpty {
                    sectionRow(title: app.source == "hongguo" ? "精选推荐" : "热门推荐",
                               items: recommend, moreKind: "short")
                    if !newest.isEmpty {
                        sectionRow(title: app.source == "hongguo" ? "热门漫剧" : "最新上架",
                                   items: newest, moreKind: "comic")
                    }
                }
                if let error, items.isEmpty {
                    VStack(spacing: 10) {
                        Text(error).foregroundColor(T.muted(dark))
                        Button("重试") { Task { await reload() } }
                            .foregroundColor(T.accent2)
                    }
                    .padding(.top, 60)
                } else if items.isEmpty && loading {
                    ProgressView().tint(T.muted(dark)).padding(.top, 60)
                } else {
                    WallGrid(items: items) { Task { await loadMore() } }
                    if loading {
                        ProgressView().tint(T.muted(dark)).padding(.vertical, 12)
                    } else if nextPage == nil && !items.isEmpty {
                        Text("已经到底啦 · 共 \(items.count) 部")
                            .font(.system(size: 11)).foregroundColor(T.muted(dark))
                            .padding(.vertical, 12)
                    }
                }
            }
            .padding(.bottom, 20)
        }
        .background(T.bg(dark))
        .alert("验证动态码", isPresented: Binding(
            get: { unlockTarget != nil },
            set: { if !$0 { unlockTarget = nil } })) {
            TextField("6 位动态码", text: $unlockCode).keyboardType(.numberPad)
            Button("取消", role: .cancel) { unlockTarget = nil }
            Button("进入") {
                let target = unlockTarget
                unlockTarget = nil
                Task {
                    do {
                        try await app.unlockPrivate(code: unlockCode)
                        unlockCode = ""
                        if let target { enterPrivate(target) }
                    } catch { app.showToast(error.localizedDescription) }
                }
            }
        } message: {
            Text("动态码每 30 秒更换，从后端状态页获取")
        }
        .fullScreenCover(isPresented: $showIntro) { introCover }
        .fullScreenCover(isPresented: $showAgeGate) {
            AgeGateView {
                showAgeGate = false
                showIntro = true
            } onExit: {
                showAgeGate = false
                pendingPrivate = nil
            }
        }
        .task {
            if items.isEmpty { await reload() }
            if tags.isEmpty { tags = await app.tags() }
            await app.refreshLibrary(app.libSource)
        }
        .onChange(of: app.source) { _ in
            kind = app.source == "hongguo" ? "all" : "private-home"
            slug = ""
            Task {
                await reload()
                if app.source != "hongguo" {
                    privateCats = await app.privateCategories()
                }
            }
        }
    }

    private var sourceRow: some View {
        HStack(spacing: 8) {
            Menu {
                Button { pickSource("hongguo") } label: {
                    Label("红果（公开）",
                          systemImage: app.source == "hongguo" ? "checkmark" : "globe")
                }
                ForEach(app.sites) { site in
                    Button { pickSource(site.id) } label: {
                        Label(site.name,
                              systemImage: app.source == site.id ? "checkmark" : "lock.fill")
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "arrow.left.arrow.right")
                        .font(.system(size: 12, weight: .bold))
                    Text(app.source == "hongguo" ? "红果"
                         : app.sites.first { $0.id == app.source }?.name ?? "私密源")
                        .font(.system(size: 12, weight: .bold))
                    Image(systemName: "chevron.down").font(.system(size: 9))
                }
                .padding(.horizontal, 12).frame(height: 32)
                .background(T.surface(dark)).foregroundColor(T.text(dark))
                .clipShape(Capsule())
                .overlay(Capsule().stroke(T.line(dark), lineWidth: 1))
            }
            Spacer()
        }
        .padding(.horizontal, 18).padding(.vertical, 6)
    }

    private func pickSource(_ next: String) {
        if next == app.source { return }
        if next != "hongguo" && !app.privateUnlocked {
            unlockTarget = next
            return
        }
        if next != "hongguo" {
            enterPrivate(next)
        } else {
            app.switchSource(next)
        }
    }
    // 私密进入：18+ 确认（首次）→ 全屏视频过渡 → 切源（安卓顺序）
    private func enterPrivate(_ target: String) {
        if !UserDefaults.standard.bool(forKey: "ageConfirmed") {
            pendingPrivate = target
            showAgeGate = true
        } else {
            pendingPrivate = target
            showIntro = true
        }
    }
    @State private var showIntro = false
    // intro 覆盖层挂在 body 的 fullScreenCover 链上（见下方 modifier 注入点）
    var introCover: some View {
        PrivateIntroView {
            showIntro = false
            if let target = pendingPrivate {
                pendingPrivate = nil
                app.switchSource(target)
            }
        }
    }

    // hero 高250 圆角15 边距16，左文案右封面渐隐
    private func heroView(_ item: Item) -> some View {
        NavigationLink(destination: DetailView(item: item)) {
            ZStack(alignment: .bottomLeading) {
                T.hex(dark ? 0x49332F : 0xB5A08B)
                if let url = app.coverURL(item) {
                    AsyncImage(url: url) { phase in
                        if let image = phase.image {
                            image.resizable().scaledToFill()
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                                .clipped()
                                .mask(LinearGradient(
                                    colors: [.clear, .black.opacity(0.35),
                                             .black.opacity(0.75), .black],
                                    startPoint: .leading, endPoint: .trailing))
                        }
                    }
                }
                VStack(alignment: .leading, spacing: 0) {
                    Text("本周焦点 · 独家精选")
                        .font(.system(size: 11, weight: .bold))
                        .padding(.horizontal, 6).padding(.vertical, 3)
                        .background(T.hex(0x33210F).opacity(0.91))
                        .foregroundColor(T.hex(0xFFBD43))
                        .clipShape(RoundedRectangle(cornerRadius: 4))
                    Text(item.title)
                        .font(.system(size: 26, weight: .bold))
                        .foregroundColor(dark ? T.text(dark) : T.hex(0x272117))
                        .lineLimit(2)
                        .frame(maxWidth: 170, alignment: .leading)
                        .padding(.top, 6).padding(.bottom, 8)
                    if !item.description.isEmpty {
                        Text(item.description)
                            .font(.system(size: 11))
                            .foregroundColor(dark ? T.hex(0xF0E9DD) : T.hex(0x302720))
                            .lineLimit(2)
                            .frame(maxWidth: 170, alignment: .leading)
                            .padding(.bottom, 17)
                    }
                    HStack(spacing: 5) {
                        Image(systemName: "play.fill").font(.system(size: 11))
                        Text("立即观看").font(.system(size: 12, weight: .bold))
                    }
                    .padding(.horizontal, 13).padding(.vertical, 9)
                    .background(T.accent).foregroundColor(T.accentInk)
                    .clipShape(RoundedRectangle(cornerRadius: 9))
                }
                .padding(.leading, 17).padding(.bottom, 17)
            }
            .frame(height: 235)
            .clipShape(RoundedRectangle(cornerRadius: 15))
            .padding(.horizontal, 16).padding(.top, 4)
        }
        .buttonStyle(.plain)
    }

    private var continueSection: some View {
        let rows = app.historyItems(app.libSource)
        return Group {
            if let first = rows.first {
                VStack(spacing: 0) {
                    SectionHeading(title: "继续观看")
                    NavigationLink(destination: DetailView(item: first.item)) {
                        HStack(spacing: 10) {
                            CoverImage(item: first.item)
                                .frame(width: 50, height: 66)
                                .clipShape(RoundedRectangle(cornerRadius: 8))
                            VStack(alignment: .leading, spacing: 4) {
                                Text(first.item.title)
                                    .font(.system(size: 14, weight: .bold))
                                    .foregroundColor(T.text(dark)).lineLimit(1)
                                Text(first.progress.completed
                                     ? "已看完"
                                     : "继续观看 · 第 \(first.progress.episode) 集")
                                    .font(.system(size: 12))
                                    .foregroundColor(T.muted(dark))
                            }
                            Spacer()
                            Image(systemName: "play.circle.fill")
                                .font(.system(size: 26)).foregroundColor(T.accent)
                        }
                        .padding(.horizontal, 12).padding(.vertical, 9)
                        .background(T.surface(dark))
                        .clipShape(RoundedRectangle(cornerRadius: 14))
                        .padding(.horizontal, 18)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.top, 18).padding(.bottom, 6)
            }
        }
    }

    private var tagRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                if app.source == "hongguo" {
                    TagChip(dark: dark, title: "全部", active: kind == "all") {
                        select(kind: "all", slug: "")
                    }
                    TagChip(dark: dark, title: "短剧", active: kind == "short") {
                        select(kind: "short", slug: "")
                    }
                    TagChip(dark: dark, title: "漫剧", active: kind == "comic") {
                        select(kind: "comic", slug: "")
                    }
                    NavigationLink(destination: TagsPageView()) {
                        Text("全部类型").font(.system(size: 12, weight: .bold))
                            .padding(.horizontal, 13).frame(height: 36)
                            .background(T.accent).foregroundColor(T.accentInk)
                            .clipShape(Capsule())
                    }
                    ForEach(tags.prefix(8)) { tag in
                        TagChip(dark: dark, title: tag.name,
                                active: kind == "genre" && slug == tag.slug) {
                            select(kind: "genre", slug: tag.slug)
                        }
                    }
                } else {
                    ForEach(privateCats, id: \.id) { cat in
                        TagChip(dark: dark, title: cat.name, active: slug == cat.id) {
                            select(kind: cat.id.isEmpty ? "private-home" : "private-cat",
                                   slug: cat.id)
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
        }
        .frame(height: 42)
        .padding(.vertical, 4)
    }

    private func select(kind: String, slug: String) {
        self.kind = kind; self.slug = slug
        Task { await reload() }
    }
    private func reload() async {
        items = []; page = 0; nextPage = 1; error = nil
        if kind == "all" || kind == "private-home" {
            if let sec = try? await app.homeSections() {
                slides = sec.slides; recommend = sec.recommend; newest = sec.newest
                heroIndex = 0
            }
        }
        await loadMore()
    }
    // hero 轮播：3s 自动切、圆点+序号（安卓 hero 235）
    private var heroCarousel: some View {
        VStack(spacing: 0) {
            TabView(selection: $heroIndex) {
                ForEach(Array(slides.enumerated()), id: \.element.id) { i, item in
                    heroView(item).tag(i)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .frame(height: 243)
            HStack(spacing: 5) {
                ForEach(slides.indices, id: \.self) { i in
                    Capsule().fill(i == heroIndex ? T.accent : T.muted(dark).opacity(0.4))
                        .frame(width: i == heroIndex ? 20 : 5, height: 5)
                        .onTapGesture { withAnimation { heroIndex = i } }
                }
                Spacer()
                Text(String(format: "%02d / %02d", heroIndex + 1, slides.count))
                    .font(.system(size: 10)).foregroundColor(T.muted(dark))
            }
            .padding(.horizontal, 18).frame(height: 29)
        }
        .task(id: slides.count) {
            while !Task.isCancelled && slides.count > 1 {
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                withAnimation(.easeInOut(duration: 0.33)) {
                    heroIndex = (heroIndex + 1) % slides.count
                }
            }
        }
    }
    private func sectionRow(title: String, items: [Item], moreKind: String) -> some View {
        VStack(spacing: 0) {
            HStack {
                Text(title).font(.system(size: 20, weight: .bold))
                    .foregroundColor(T.text(dark))
                Spacer()
                NavigationLink(destination: ListPageView(title: title, kind: moreKind, slug: "")) {
                    HStack(spacing: 2) {
                        Text("更多").font(.system(size: 11))
                        Image(systemName: "chevron.right").font(.system(size: 11))
                    }.foregroundColor(T.muted(dark))
                }
            }
            .padding(.horizontal, 18).padding(.bottom, 13)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 10) {
                    ForEach(items.prefix(18)) { item in
                        NavigationLink(destination: DetailView(item: item)) {
                            ItemCard(item: item)
                        }.buttonStyle(.plain)
                    }
                }.padding(.horizontal, 18).padding(.bottom, 5)
            }
        }
        .padding(.top, 18).padding(.bottom, 11)
    }
    private func loadMore() async {
        guard !loading, let next = nextPage else { return }
        loading = true
        do {
            let result = try await app.wallPage(kind: kind, slug: slug, page: next)
            var seen = Set(items.map { $0.id })
            for it in result.items where seen.insert(it.id).inserted {
                items.append(it)
            }
            page = next
            nextPage = result.next
            error = nil
        } catch let e {
            error = e.localizedDescription
            nextPage = nil
        }
        loading = false
    }
}

// 18+ 确认（安卓 age-panel）
struct AgeGateView: View {
    var onConfirm: () -> Void
    var onExit: () -> Void
    var body: some View {
        ZStack {
            Color.black.opacity(0.72).ignoresSafeArea()
            VStack(spacing: 14) {
                Text("18+")
                    .font(.system(size: 22, weight: .heavy))
                    .frame(width: 64, height: 64)
                    .background(T.danger).foregroundColor(.white)
                    .clipShape(Circle())
                Text("请确认你的年龄").font(.system(size: 20, weight: .bold))
                Text("本应用展示成人内容，仅供已达到所在地法定年龄的用户使用。")
                    .font(.system(size: 13)).foregroundColor(.secondary)
                    .multilineTextAlignment(.center)
                Button("我已年满 18 周岁") {
                    UserDefaults.standard.set(true, forKey: "ageConfirmed")
                    onConfirm()
                }
                .frame(maxWidth: .infinity).frame(height: 46)
                .background(T.accent).foregroundColor(T.accentInk)
                .font(.system(size: 14, weight: .bold))
                .clipShape(RoundedRectangle(cornerRadius: 11))
                Button("退出应用") { onExit() }
                    .font(.system(size: 13)).foregroundColor(.secondary)
            }
            .padding(24)
            .background(Color(.systemBackground))
            .clipShape(RoundedRectangle(cornerRadius: 20))
            .padding(.horizontal, 28)
        }
    }
}

// MARK: 剧场 / 漫剧（榜单墙 + 类型标签）
struct TheaterView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    let kind: String // short / comic
    let title: String
    @State private var items: [Item] = []
    @State private var slug = ""
    @State private var nextPage: Int? = 1
    @State private var loading = false
    @State private var tags: [CategoryTag] = []

    private var dark: Bool { appearance.value.dark }

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                HStack {
                    Text(title).font(.system(size: 26, weight: .bold))
                        .foregroundColor(T.text(dark))
                    Spacer()
                }
                .padding(.horizontal, 18).padding(.top, 10).padding(.bottom, 6)
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        TagChip(dark: dark, title: kind == "short" ? "热播榜" : "漫剧榜",
                                active: slug.isEmpty) {
                            slug = ""; Task { await reload() }
                        }
                        ForEach(tags.filter { $0.group == kind }) { tag in
                            TagChip(dark: dark, title: tag.name, active: slug == tag.slug) {
                                slug = tag.slug; Task { await reload() }
                            }
                        }
                    }
                    .padding(.horizontal, 16)
                }
                .frame(height: 42)
                if items.isEmpty && loading {
                    ProgressView().tint(T.muted(dark)).padding(.top, 60)
                } else {
                    WallGrid(items: items) { Task { await loadMore() } }
                    if loading {
                        ProgressView().tint(T.muted(dark)).padding(.vertical, 12)
                    }
                }
            }
            .padding(.bottom, 20)
        }
        .background(T.bg(dark))
        .task {
            if items.isEmpty { await reload() }
            if tags.isEmpty { tags = await app.tags() }
        }
    }

    private func reload() async {
        items = []; nextPage = 1
        await loadMore()
    }
    private func loadMore() async {
        guard !loading, let next = nextPage else { return }
        loading = true
        let result = try? await app.wallPage(
            kind: slug.isEmpty ? kind : "genre", slug: slug, page: next)
        if let result {
            var seen = Set(items.map { $0.id })
            for it in result.items where seen.insert(it.id).inserted { items.append(it) }
            nextPage = result.next
        } else {
            nextPage = nil
        }
        loading = false
    }
}

// MARK: 列表页（更多/标签/分类：标题+计数+三列网格分页）
struct ListPageView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    let title: String
    let kind: String
    let slug: String
    @State private var items: [Item] = []
    @State private var nextPage: Int? = 1
    @State private var loading = false
    private var dark: Bool { appearance.value.dark }
    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                HStack {
                    Text(title).font(.system(size: 22, weight: .bold))
                        .foregroundColor(T.text(dark))
                    Text("\(items.count) 部").font(.system(size: 12))
                        .foregroundColor(T.muted(dark))
                    Spacer()
                }.padding(.horizontal, 18).padding(.vertical, 10)
                if items.isEmpty && loading {
                    ProgressView().tint(T.muted(dark)).padding(.top, 60)
                } else {
                    WallGrid(items: items) { Task { await loadMore() } }
                    if loading { ProgressView().tint(T.muted(dark)).padding(.vertical, 12) }
                    else if nextPage == nil && !items.isEmpty {
                        Text("已经到底了").font(.system(size: 11))
                            .foregroundColor(T.muted(dark)).padding(.vertical, 12)
                    }
                }
            }.padding(.bottom, 20)
        }
        .background(T.bg(dark))
        .navigationBarTitleDisplayMode(.inline)
        .task { if items.isEmpty { await loadMore() } }
    }
    private func loadMore() async {
        guard !loading, let next = nextPage else { return }
        loading = true
        if let result = try? await app.wallPage(kind: kind, slug: slug, page: next) {
            var seen = Set(items.map { $0.id })
            for it in result.items where seen.insert(it.id).inserted { items.append(it) }
            nextPage = result.next
        } else { nextPage = nil }
        loading = false
    }
}

// MARK: 全部类型（短剧类型/漫剧类型两组，4 列胶囊网格）
struct TagsPageView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    @State private var tags: [CategoryTag] = []
    private var dark: Bool { appearance.value.dark }
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                ForEach([("short", "短剧类型"), ("comic", "漫剧类型")], id: \.0) { group, name in
                    let rows = tags.filter { $0.group == group }
                    if !rows.isEmpty {
                        Text(name).font(.system(size: 17, weight: .bold))
                            .foregroundColor(T.text(dark))
                        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: 4),
                                  spacing: 8) {
                            ForEach(rows) { tag in
                                NavigationLink(destination: ListPageView(
                                    title: tag.name, kind: "genre", slug: tag.slug)) {
                                    Text(tag.name).font(.system(size: 12))
                                        .foregroundColor(T.text(dark)).lineLimit(1)
                                        .frame(maxWidth: .infinity).frame(minHeight: 43)
                                        .background(T.surface(dark))
                                        .clipShape(RoundedRectangle(cornerRadius: 22))
                                        .overlay(RoundedRectangle(cornerRadius: 22)
                                            .stroke(T.line(dark), lineWidth: 1))
                                }.buttonStyle(.plain)
                            }
                        }
                    }
                }
                if tags.isEmpty { ProgressView().tint(T.muted(dark)) }
            }.padding(18)
        }
        .background(T.bg(dark))
        .navigationTitle("全部类型")
        .navigationBarTitleDisplayMode(.inline)
        .task { if tags.isEmpty { tags = await app.tags() } }
    }
}
