import SwiftUI
import Network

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
            case .needBackend, .needLogin:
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
                .allowsHitTesting(false)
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
                        poster(i % 7, dim: true)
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
            .allowsHitTesting(false)
            RadialGradient(colors: [Color.black.opacity(0.5),
                                    Color.black.opacity(0.72),
                                    Color.black.opacity(0.94)],
                           center: UnitPoint(x: 0.5, y: 0.24),
                           startRadius: 60, endRadius: 620)
                .ignoresSafeArea()
                .allowsHitTesting(false)
            ScrollView {
                VStack(spacing: 0) {
                    Spacer(minLength: 44)
                    HStack(spacing: 10) {
                        Image("veyra-logo").resizable().scaledToFill()
                            .frame(width: 32, height: 32)
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                            .shadow(color: .black.opacity(0.4), radius: 6, x: 0, y: 6)
                        Text("veyra 短剧聚合平台")
                            .font(.system(size: 22, weight: .semibold))
                            .foregroundColor(.white)
                    }
                    Text("短剧与漫剧，一处聚合")
                        .font(.system(size: 12.5)).foregroundColor(T.hex(0x9AA5BB))
                        .padding(.top, 6).padding(.bottom, 12)
                    fanPosters
                    HStack(spacing: 18) {
                        feat("海量短剧", "film")
                        feat("智能聚合", "list.bullet")
                        feat("极速播放", "bolt.fill")
                    }
                    .padding(.bottom, 16)
                    content
                        .padding(.horizontal, 20).padding(.top, 18).padding(.bottom, 14)
                        .frame(maxWidth: 440)
                        .background(T.hex(0xF7F8FA))
                        .clipShape(RoundedRectangle(cornerRadius: 18))
                        .shadow(color: .black.opacity(0.4), radius: 20, x: 0, y: 16)
                        .padding(.horizontal, 16)
                    Spacer(minLength: 30)
                }
            }
        }
    }

    private func poster(_ n: Int, dim: Bool = false) -> some View {
        Image("login-poster-\(n)").resizable().scaledToFill()
            .clipped()
            .brightness(dim ? -0.58 : 0).saturation(dim ? 0.8 : 1)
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
                    .opacity([0.72, 0.84, 0.94, 1, 0.94, 0.85, 0.7][i])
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
    @State private var server = Store.backend
    @State private var username = ""
    @State private var password = ""
    @State private var code = ""
    @State private var mode: Mode = .login
    @State private var busy = false
    @State private var error: String? = nil
    @State private var notice: String? = nil
    @FocusState private var focus: Field?
    enum Field { case server, username, password, code }
    @State private var showScanner = false
    @State private var stage: Stage = .landing
    @State private var qrImage: UIImage? = nil
    @State private var qrNote = ""
    @State private var qrReady = false
    @State private var qrTask: Task<Void, Never>? = nil
    @StateObject private var lanHost = LanLoginHost()
    enum Mode { case login, register }
    enum Stage { case landing, form }

    var body: some View {
        AuthBackdrop {
            if stage == .landing {
                landingCard
            } else {
            VStack(alignment: .leading, spacing: 0) {
                Text(mode == .login ? "登录 Veyra" : "注册 Veyra")
                    .font(.system(size: 20, weight: .semibold))
                    .foregroundColor(T.hex(0x1A1E26))
                    .frame(maxWidth: .infinity).padding(.bottom, 4)
                Text(mode == .login ? "输入服务器地址、账号与密码登录"
                                     : "创建账号后即可在手机、电视与电脑登录")
                    .font(.system(size: 13)).foregroundColor(T.hex(0x737373))
                    .frame(maxWidth: .infinity).padding(.bottom, 12)
                if let kick = app.kickMessage, !kick.isEmpty {
                    Text(kick).font(.system(size: 12)).foregroundColor(T.hex(0xBB3C2D))
                        .frame(maxWidth: .infinity).padding(.bottom, 8)
                }
                fieldLabel("服务器地址")
                AndroidField(dark: false, placeholder: "192.168.1.10:8765（可不写 http）",
                             text: $server, keyboard: .URL, auth: true,
                             submitLabel: .next, onSubmit: { testServer() })
                    .focused($focus, equals: .server).padding(.bottom, 11)
                fieldLabel("账号")
                AndroidField(dark: false, placeholder: "字母、数字或下划线",
                             text: $username, auth: true,
                             submitLabel: .next, onSubmit: { focus = .password })
                    .focused($focus, equals: .username).padding(.bottom, 11)
                fieldLabel("密码")
                AndroidField(dark: false, placeholder: "不限长度", text: $password,
                             secure: true, auth: true,
                             submitLabel: .go, onSubmit: { submit() })
                    .focused($focus, equals: .password).padding(.bottom, 11)
                if mode == .register {
                    fieldLabel("动态码")
                    AndroidField(dark: false, placeholder: "6 位动态码", text: $code,
                                 keyboard: .numberPad, auth: true,
                                 submitLabel: .go, onSubmit: { submit() })
                        .focused($focus, equals: .code).padding(.bottom, 11)
                }
                if let error {
                    Text(error).font(.system(size: 12)).foregroundColor(T.hex(0xBB3C2D))
                        .padding(.bottom, 12)
                }
                if let notice {
                    Text(notice).font(.system(size: 12)).foregroundColor(T.hex(0x0E8A7A))
                        .padding(.bottom, 12)
                }
                Button { submit() } label: {
                    Text(busy ? "处理中…" : (mode == .login ? "登录" : "注册"))
                        .frame(maxWidth: .infinity).frame(height: 42)
                        .background(T.hex(0x12B8A6)).foregroundColor(.white)
                        .font(.system(size: 14, weight: .bold))
                        .clipShape(RoundedRectangle(cornerRadius: 11))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(busy)
                .opacity(busy ? 0.55 : 1)
                if mode == .login {
                    Button { mode = .register; error = nil } label: {
                        Text("还没有账号？注册").underline()
                            .frame(maxWidth: .infinity).frame(height: 32)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundColor(T.hex(0x5C6472))
                    .padding(.top, 10)
                }
                Button { stage = .landing; error = nil } label: {
                    Text("← 返回")
                        .frame(maxWidth: .infinity).frame(height: 32)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .font(.system(size: 12.5, weight: .medium))
                .foregroundColor(T.hex(0x5C6472))
                .padding(.top, 9)
                Text("忘记密码请联系管理员重置。")
                    .font(.system(size: 11)).foregroundColor(T.hex(0x8B93A3))
                    .padding(.top, 14)
                authFooter
            }
            }
        }
        .onAppear { startLanQr() }
        .onDisappear { qrTask?.cancel(); lanHost.stop() }
        .sheet(isPresented: $showScanner) {
            QRScannerView { payload in
                showScanner = false
                handleScan(payload)
            }
        }
    }


    // 安卓落地页（showAuth('scan')）：默认二维码 + 说明 + 登录/注册两钮，无第三钮
    private var landingCard: some View {
        VStack(spacing: 0) {
            Text("登录 Veyra").font(.system(size: 20, weight: .semibold))
                .foregroundColor(T.hex(0x1A1E26)).padding(.bottom, 4)
            if let kick = app.kickMessage, !kick.isEmpty {
                Text(kick).font(.system(size: 12)).foregroundColor(T.hex(0xBB3C2D))
                    .padding(.bottom, 8)
            }
            if let error {
                Text(error).font(.system(size: 12)).foregroundColor(T.hex(0xBB3C2D))
                    .padding(.bottom, 8)
            }
            if qrReady, let qrImage {
                Image(uiImage: qrImage).interpolation(.none).resizable()
                    .frame(width: 138, height: 138).padding(6)
                    .background(Color.white)
                    .clipShape(RoundedRectangle(cornerRadius: 10))
                    .shadow(color: .black.opacity(0.08), radius: 6, x: 0, y: 2)
                    .padding(.top, 10).padding(.bottom, 8)
            } else {
                // 安卓 showQrUnavailable：局域网没起来给重试钮
                authButton("重试") { startLanQr() }.padding(.top, 10)
            }
            if !qrNote.isEmpty {
                Text(qrNote).font(.system(size: 12)).lineSpacing(7)
                    .foregroundColor(T.hex(0x5C6472))
                    .multilineTextAlignment(.center)
                    .padding(.top, 4)
            }
            VStack(spacing: 10) {
                authButton("登录") { mode = .login; stage = .form; error = nil }
                authButton("注册") { mode = .register; stage = .form; error = nil }
            }.padding(.top, 12)
            authFooter
        }
    }
    private func authButton(_ title: String, action: @escaping () -> Void) -> some View {
        // frame/background 必须写进 label 并加 contentShape，否则命中区只有
        // 标题文字本身，点 teal 按钮区域没反应（测试者反馈登录/注册点不动，
        // 联系开发者 Link 全文可点所以正常）
        Button(action: action) {
            Text(title)
                .frame(maxWidth: .infinity).frame(height: 42)
                .background(T.hex(0x12B8A6)).foregroundColor(.white)
                .font(.system(size: 14, weight: .bold))
                .clipShape(RoundedRectangle(cornerRadius: 11))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
    private func fieldLabel(_ title: String) -> some View {
        Text(title).font(.system(size: 12, weight: .bold))
            .foregroundColor(T.hex(0x3A4050)).padding(.bottom, 6)
    }
    // 安卓 auth-contact + auth-ver：联系开发者 + 版本号
    private var authFooter: some View {
        VStack(spacing: 0) {
            Divider().background(T.hex(0xE7E9F1)).padding(.top, 18).padding(.bottom, 14)
            HStack(spacing: 4) {
                Text("遇到问题？").font(.system(size: 12))
                    .foregroundColor(T.hex(0x9AA1B2))
                Link("联系开发者",
                     destination: URL(string: "https://github.com/gybeyond1/Veyra/issues")!)
                    .font(.system(size: 12)).foregroundColor(T.hex(0x00BFA8))
            }
            Text("veyra \(Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "")")
                .font(.system(size: 11)).tracking(1)
                .foregroundColor(T.hex(0xC0C6D3)).padding(.top, 10)
        }
    }
    // 安卓 startLoginHostAndRender：本机起局域网服务出码，未填后端也显示；
    // 服务异步 bind，轮询几次；码 5 分钟过期，4 分钟自动刷新（安卓 tvLoginInfo 同口径）
    private func startLanQr() {
        qrTask?.cancel()
        let appRef = app
        lanHost.onLogin = { [weak appRef] server, token, user in
            Task { @MainActor in appRef?.adoptExternalLogin(server: server, token: token, user: user) }
        }
        qrTask = Task {
            for _ in 0..<12 {
                if Task.isCancelled { return }
                if let info = lanHost.start(backend: app.backend) {
                    qrImage = Self.makeQR(info.url)
                    qrReady = qrImage != nil
                    qrNote = "用另一台已登录的 Veyra 扫这个码：电视 / 电脑 / 平板 / 手机都行（\(info.host):\(info.port)）"
                    try? await Task.sleep(nanoseconds: 240_000_000_000)
                    if !Task.isCancelled { lanHost.refreshCode(); startLanQr() }
                    return
                }
                try? await Task.sleep(nanoseconds: 400_000_000)
            }
            qrReady = false
            qrNote = "局域网没起来，确认这台设备和扫码的设备连在同一个 Wi-Fi 后再试"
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

    // 服务器地址回车：当场测连接并给明确反馈（旧版回车无绑定、失败静默，看着像没反应）
    private func testServer() {
        guard !busy else { return }
        guard normalizedBackend(server) != nil else {
            error = "服务器地址格式不对，例：192.168.1.10:8765"; notice = nil; return
        }
        busy = true; error = nil; notice = "正在连接后端…"
        Task {
            do {
                try await app.setBackend(server)
                server = app.backend
                notice = "后端连接成功，填账号密码登录"
                focus = .username
            } catch let e { error = e.localizedDescription; notice = nil }
            busy = false
        }
    }

    private func submit() {
        guard !busy else { return }
        if normalizedBackend(server) == nil {
            error = "先填服务器地址，例：192.168.1.10:8765"; notice = nil; focus = .server; return
        }
        if username.trimmingCharacters(in: .whitespaces).isEmpty {
            error = "先填账号"; focus = .username; return
        }
        if password.isEmpty {
            error = "先填密码"; focus = .password; return
        }
        busy = true; error = nil; notice = nil
        Task {
            do {
                if normalizedBackend(server) != app.backend {
                    try await app.setBackend(server)
                }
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
        // 安卓 QrLink：http://host:port/web-login?t=&k=login&c= 或老 veyra://tv-login?h=&p=&t=&c=
        guard let comps = URLComponents(string: payload) else {
            error = "不是 Veyra 登录二维码"; return
        }
        let q = Dictionary(uniqueKeysWithValues:
            (comps.queryItems ?? []).map { ($0.name, $0.value ?? "") })
        let host = comps.scheme == "veyra" ? q["h"] : comps.host
        let port = comps.scheme == "veyra" ? q["p"] : comps.port.map(String.init)
        guard let host, let port, let t = q["t"], let c = q["c"] else {
            error = "不是 Veyra 登录二维码"; return
        }
        guard !app.token.isEmpty, let me = app.user else {
            error = "先在本机登录账号，再扫码给电视/网页登录"; return
        }
        let scheme = comps.scheme == "veyra" ? "http" : (comps.scheme ?? "http")
        guard let url = URL(string: "\(scheme)://\(host):\(port)/login?t=\(t)") else { return }
        var req = URLRequest(url: url, timeoutInterval: 10)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: [
            "code": c, "token": app.token, "server": app.backend,
            "user": ["id": me.id, "username": me.username, "role": me.role,
                     "avatar": me.avatar, "huangguoUnlocked": me.huangguoUnlocked],
        ])
        URLSession.shared.dataTask(with: req) { _, resp, err in
            DispatchQueue.main.async {
                let ok = err == nil && (resp as? HTTPURLResponse)?.statusCode == 200
                app.showToast(ok ? "已确认扫码登录" : "扫码登录失败，检查是否同一后端")
            }
        }.resume()
    }
}


// MARK: 局域网扫码登录服务（安卓 LanTextRelay 登录通道同协议）
// 本机监听 8765–8784，二维码 http://<局域网IP>:<port>/web-login?t=&k=login&c=&n=&s=
// 已登录设备扫码后 POST /login?t= {code,token,server,user} 把会话推给本机；
// 未填后端也出码（后端地址由扫码端随会话带过来），与安卓一致。
final class LanLoginHost: ObservableObject {
    var onLogin: ((String, String, JSONDict) -> Void)? = nil
    private var listener: NWListener? = nil
    private let queue = DispatchQueue(label: "veyra.lan-login")
    private var token = String(format: "%06x", Int.random(in: 0...0xFFFFFF))
    private var code = ""
    private var codeExpiresAt: TimeInterval = 0
    private(set) var port: UInt16 = 0

    struct Info { let url: String; let host: String; let port: UInt16 }

    func start(backend: String) -> Info? {
        guard let host = Self.lanIPv4(), !host.isEmpty else { return nil }
        if listener == nil { bind(from: 8765) }
        guard port != 0 else { return nil }
        if code.isEmpty || Date().timeIntervalSince1970 >= codeExpiresAt - 60 {
            code = String(format: "%06d", Int.random(in: 0...999999))
            codeExpiresAt = Date().timeIntervalSince1970 + 300
        }
        var q = "t=\(token)&k=login&c=\(code)&n=\(enc(UIDevice.current.name))"
        if !backend.isEmpty { q += "&s=\(enc(backend))" }
        return Info(url: "http://\(host):\(port)/web-login?\(q)", host: host, port: port)
    }

    func refreshCode() { code = ""; codeExpiresAt = 0 }

    func stop() {
        listener?.cancel(); listener = nil; port = 0; refreshCode()
    }

    private func enc(_ v: String) -> String {
        v.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? v
    }

    private func bind(from candidate: UInt16) {
        guard candidate <= 8784, let nwPort = NWEndpoint.Port(rawValue: candidate),
              let l = try? NWListener(using: .tcp, on: nwPort) else { return }
        l.newConnectionHandler = { [weak self] conn in self?.handle(conn) }
        l.stateUpdateHandler = { [weak self] state in
            switch state {
            case .ready: self?.port = candidate
            case .failed: self?.listener = nil; self?.port = 0; self?.bind(from: candidate + 1)
            default: break
            }
        }
        listener = l
        l.start(queue: queue)
    }

    private func handle(_ conn: NWConnection) {
        conn.start(queue: queue)
        var buffer = Data()
        func receive() {
            conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, done, _ in
                guard let self else { conn.cancel(); return }
                if let data { buffer.append(data) }
                if let req = Self.parseRequest(buffer) {
                    self.respond(conn, req)
                } else if done || buffer.count > 262144 {
                    conn.cancel()
                } else { receive() }
            }
        }
        receive()
    }

    private struct Request { let method: String; let path: String; let query: [String: String]; let body: Data }

    private static func parseRequest(_ data: Data) -> Request? {
        guard let headEnd = data.range(of: Data("\r\n\r\n".utf8)) else { return nil }
        let head = String(decoding: data[..<headEnd.lowerBound], as: UTF8.self)
        let lines = head.components(separatedBy: "\r\n")
        let parts = (lines.first ?? "").split(separator: " ")
        guard parts.count >= 2 else { return Request(method: "", path: "", query: [:], body: Data()) }
        var length = 0
        for line in lines.dropFirst() where line.lowercased().hasPrefix("content-length:") {
            length = Int(line.dropFirst(15).trimmingCharacters(in: .whitespaces)) ?? 0
        }
        let bodyStart = headEnd.upperBound
        guard data.count - bodyStart >= length else { return nil }
        let target = String(parts[1])
        let comps = URLComponents(string: target)
        var query: [String: String] = [:]
        for item in comps?.queryItems ?? [] { query[item.name] = item.value ?? "" }
        return Request(method: String(parts[0]), path: comps?.path ?? target,
                       query: query, body: data.subdata(in: bodyStart..<(bodyStart + length)))
    }

    private func respond(_ conn: NWConnection, _ req: Request) {
        func send(_ status: Int, _ type: String, _ body: String) {
            let text = "HTTP/1.1 \(status) OK\r\nContent-Type: \(type)\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
            conn.send(content: Data(text.utf8), completion: .contentProcessed { _ in conn.cancel() })
        }
        guard req.query["t"] == token else {
            send(403, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"token\"}"); return
        }
        if req.method == "POST" && req.path == "/login" {
            guard Date().timeIntervalSince1970 < codeExpiresAt else {
                send(410, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"expired\"}"); return
            }
            let payload = (try? JSONSerialization.jsonObject(with: req.body)) as? JSONDict ?? [:]
            guard (payload["code"] as? String) == code else {
                send(403, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"code\"}"); return
            }
            let accountToken = payload["token"] as? String ?? ""
            let user = payload["user"] as? JSONDict ?? [:]
            guard !accountToken.isEmpty, !(user["id"] as? String ?? "").isEmpty else {
                send(400, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"payload\"}"); return
            }
            refreshCode()
            send(200, "application/json; charset=utf-8", "{\"ok\":true}")
            onLogin?(payload["server"] as? String ?? "", accountToken, user)
            return
        }
        if req.method == "GET" && req.path == "/web-login" {
            send(200, "text/html; charset=utf-8",
                 "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>登录 Veyra</title><body style='font-family:sans-serif;background:#0b0e16;color:#fff;text-align:center;padding:48px 20px'><h2>登录 Veyra</h2><p style='color:#9aa5bb'>请用另一台已登录的 Veyra 扫码登录，或回到设备上用账号密码登录。</p></body>")
            return
        }
        send(404, "application/json; charset=utf-8", "{\"ok\":false}")
    }

    private static func lanIPv4() -> String? {
        var ifaddr: UnsafeMutablePointer<ifaddrs>? = nil
        guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return nil }
        defer { freeifaddrs(ifaddr) }
        var fallback: String? = nil
        var ptr: UnsafeMutablePointer<ifaddrs>? = first
        while let cur = ptr {
            defer { ptr = cur.pointee.ifa_next }
            guard let addr = cur.pointee.ifa_addr, addr.pointee.sa_family == UInt8(AF_INET) else { continue }
            let name = String(cString: cur.pointee.ifa_name)
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            guard getnameinfo(addr, socklen_t(addr.pointee.sa_len), &host, socklen_t(host.count),
                              nil, 0, NI_NUMERICHOST) == 0 else { continue }
            let ip = String(cString: host)
            if ip.hasPrefix("127.") || ip.hasPrefix("169.254.") { continue }
            if name == "en0" { return ip }
            if fallback == nil { fallback = ip }
        }
        return fallback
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
            .onChange(of: app.sourceEpoch) { _ in
                // 切源/切网络模式：搜索联想与结果全清，不留上一源残留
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
                                .contentShape(Rectangle())
                        }
                        .simultaneousGesture(TapGesture().onEnded {
                            app.reservationAlerts.removeFirst()
                        })
                        Button { app.reservationAlerts.removeFirst() } label: {
                            Text("知道了").font(.system(size: 13))
                                .padding(.horizontal, 10).frame(height: 34)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain).foregroundColor(T.muted(dark))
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
                            CachedCoverImage(url: url)
                        } else { avatarFallback }
                    }
                    .frame(width: 38, height: 38)
                    .clipShape(Circle())
                    .overlay(Circle().stroke(T.accent, lineWidth: 2).padding(-2))
                    // 角色徽标（安卓 .account-role-badge：头像底部居中压边，
                    // 9px 字、底色按角色、1.5px 页面底色描边）
                    .overlay(alignment: .bottom) {
                        if let user = app.user {
                            Text(user.roleText)
                                .font(.system(size: 9))
                                .lineLimit(1)
                                .padding(.horizontal, 5).padding(.vertical, 3)
                                .background(user.role == "admin" ? T.hex(0xB3332A)
                                            : user.role == "vip" ? T.hex(0xC08A2E)
                                            : T.hex(0x6B6457))
                                .foregroundColor(.white)
                                .clipShape(RoundedRectangle(cornerRadius: 7))
                                .overlay(RoundedRectangle(cornerRadius: 7)
                                    .stroke(T.bg(dark), lineWidth: 1.5))
                                .offset(y: 6)
                        }
                    }
                    .contentShape(Circle())
                }
                HStack(spacing: 9) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 16)).foregroundColor(T.muted(dark))
                    TextField("", text: $query,
                              prompt: Text("搜索剧名").foregroundColor(T.muted(dark)))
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
                                .frame(width: 32, height: 43)
                                .contentShape(Rectangle())
                        }
                    }
                    Button { showScanner = true } label: {
                        Image(systemName: "qrcode.viewfinder")
                            .font(.system(size: 17)).foregroundColor(T.accent)
                            .frame(width: 32, height: 43)
                            .contentShape(Rectangle())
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
                        .contentShape(Circle())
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
                            Button { clearSearch() } label: {
                                Text("清除").font(.system(size: 13))
                                    .padding(.horizontal, 8).frame(height: 32)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain).foregroundColor(T.accent2)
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
                        // 联想行（安卓 .search-suggest-card：34 方图圆角8 +
                        // 13px 标题两行 + 右侧集数 10px muted，截 8 条）
                        ForEach(Array(suggestions.prefix(8))) { item in
                            NavigationLink(destination: DetailView(item: item)) {
                                HStack(spacing: 10) {
                                    CoverImage(item: item, square: true)
                                        .frame(width: 34, height: 34)
                                        .clipShape(RoundedRectangle(cornerRadius: 8))
                                    Text(item.title)
                                        .font(.system(size: 13))
                                        .foregroundColor(T.text(dark)).lineLimit(2)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                    if !item.badge.isEmpty {
                                        Text(item.badge).font(.system(size: 10))
                                            .foregroundColor(T.muted(dark))
                                            .lineLimit(1)
                                    } else if item.episodeCount > 0 {
                                        Text("\(item.episodeCount) 集")
                                            .font(.system(size: 10))
                                            .foregroundColor(T.muted(dark))
                                            .lineLimit(1)
                                    }
                                }
                                .padding(.horizontal, 14).padding(.vertical, 9)
                                .overlay(alignment: .top) {
                                    Rectangle().fill(T.line(dark)).frame(height: 1)
                                }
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
                            Button { app.clearSearchHistory() } label: {
                                Text("清空").font(.system(size: 11))
                                    .padding(.horizontal, 8).frame(height: 32)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain).foregroundColor(T.muted(dark))
                        }
                        .padding(.horizontal, 14).padding(.top, 10).padding(.bottom, 6)
                        ForEach(app.searchHistory, id: \.self) { h in
                            HStack(spacing: 10) {
                                Image(systemName: "clock")
                                    .font(.system(size: 13)).foregroundColor(T.muted(dark))
                                Button { query = h; Task { await doSearch() } } label: {
                                    Text(h).font(.system(size: 13))
                                        .foregroundColor(T.text(dark)).lineLimit(1)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .frame(height: 32)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                Button { app.removeSearchHistory(h) } label: {
                                    Image(systemName: "xmark").font(.system(size: 11))
                                        .foregroundColor(T.muted(dark))
                                        .frame(width: 36, height: 36)
                                        .contentShape(Rectangle())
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
            let epoch = app.sourceEpoch
            let items = await app.suggest(trimmed)
            if !Task.isCancelled && epoch == app.sourceEpoch {
                suggestions = items
            }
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
        let epoch = app.sourceEpoch
        searching = true; suggestions = []; resultFilter = "全部"
        app.addSearchHistory(q)
        do {
            let found = try await app.search(q.hasPrefix("#") ? String(q.dropFirst()) : q)
            // 搜索途中切了源/模式：旧源结果不许落到新源界面
            if epoch == app.sourceEpoch { results = found }
        } catch {
            if epoch == app.sourceEpoch { app.showToast(error.localizedDescription) }
        }
        if epoch == app.sourceEpoch { searching = false }
    }
    private func clearSearch() {
        suggestTask?.cancel()
        query = ""; suggestions = []; results = nil; searching = false
        searchFocused = false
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

// MARK: 封面缓存 loader（NSCache 内存 + URLCache 磁盘，失败重试一次；
// 替代 AsyncImage：AsyncImage 无磁盘缓存、滚动回顶反复重下且失败不重试）
final class CoverCache {
    static let shared = CoverCache()
    private let memory = NSCache<NSString, UIImage>()
    private let urlCache = URLCache(memoryCapacity: 32 * 1024 * 1024,
                                    diskCapacity: 128 * 1024 * 1024,
                                    diskPath: "veyra-covers")
    private let session: URLSession
    private init() {
        memory.countLimit = 300
        let config = URLSessionConfiguration.default
        config.urlCache = urlCache
        config.requestCachePolicy = .returnCacheDataElseLoad
        session = URLSession(configuration: config)
    }
    func cached(_ url: URL) -> UIImage? {
        memory.object(forKey: url.absoluteString as NSString)
    }
    func load(_ url: URL) async -> UIImage? {
        if let hit = cached(url) { return hit }
        if url.scheme == "veyra-cover" {
            // 私密封面直连/代理：本机取图+解密（配置编码在 URL 里，
            // 缓存键含模式/代理，切模式不串图、不撞后端）
            guard let image = await loadPrivateCover(url) else { return nil }
            memory.setObject(image, forKey: url.absoluteString as NSString)
            return image
        }
        for attempt in 0..<2 { // 首次失败重试一次
            if Task.isCancelled { return nil }
            do {
                var req = URLRequest(url: url)
                req.cachePolicy = attempt == 0 ? .returnCacheDataElseLoad
                                               : .reloadIgnoringLocalCacheData
                let (data, response) = try await session.data(for: req)
                if let http = response as? HTTPURLResponse,
                   !(200..<300).contains(http.statusCode) {
                    throw URLError(.badServerResponse)
                }
                guard let image = UIImage(data: data) else {
                    throw URLError(.cannotDecodeContentData)
                }
                memory.setObject(image, forKey: url.absoluteString as NSString)
                urlCache.storeCachedResponse(
                    CachedURLResponse(response: response, data: data), for: req)
                return image
            } catch {
                if Task.isCancelled { return nil }
                if attempt == 0 {
                    try? await Task.sleep(nanoseconds: 400_000_000)
                }
            }
        }
        return nil
    }
}

extension CoverCache {
    func loadPrivateCover(_ url: URL) async -> UIImage? {
        let parts = url.pathComponents.filter { $0 != "/" }
        guard let encoded = parts.first else { return nil }
        var b64 = encoded.replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        while b64.count % 4 != 0 { b64 += "=" }
        guard let data = Data(base64Encoded: b64),
              let payload = (try? JSONSerialization.jsonObject(with: data)) as? JSONDict
        else { return nil }
        let config = PrivateNetConfig(mode: payload.int("mode") == 2 ? 2 : 1,
                                      proxy: payload.str("proxy"))
        guard let bytes = await PrivateCover.fetch(
            site: payload.str("site"), rawURL: payload.str("url"), config: config)
        else { return nil }
        return UIImage(data: bytes)
    }
}

struct CachedCoverImage: View {
    let urls: [URL]
    @State private var image: UIImage?
    init(url: URL) { self.init(urls: [url]) }
    init(urls: [URL]) {
        self.urls = urls
        _image = State(initialValue: urls.lazy.compactMap { CoverCache.shared.cached($0) }.first)
    }
    var body: some View {
        Group {
            if let image {
                Image(uiImage: image).resizable().scaledToFill()
                    .frame(minWidth: 0, maxWidth: .infinity,
                           minHeight: 0, maxHeight: .infinity)
                    .clipped()
            } else { Color.clear }
        }
        .task(id: urls) {
            // url 变化（换头像/复用）先清旧图，避免串图；候选链逐个试（直连→代理兜底）
            image = urls.lazy.compactMap { CoverCache.shared.cached($0) }.first
            if image == nil {
                for u in urls {
                    if Task.isCancelled { return }
                    image = await CoverCache.shared.load(u)
                    if image != nil { break }
                }
            }
        }
    }
}

// MARK: 海报卡（宽114 海报高153 圆角10 标题12/700/1.35 评分角标；
// square = 联想行 34 方图裁切、无角标）
struct CoverImage: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    let item: Item
    var square: Bool = false
    var body: some View {
        ZStack(alignment: .bottomLeading) {
            T.surface2(appearance.value.dark)
            Text(String(item.title.prefix(1)))
                .font(.system(size: square ? 15 : 27, weight: .bold))
                .foregroundColor(T.muted(appearance.value.dark))
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            let urls = app.coverURLs(item)
            if !urls.isEmpty { CachedCoverImage(urls: urls) }
            if square {
                EmptyView()
            } else if !item.score.isEmpty {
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
        .aspectRatio(square ? 1.0 : 114.0 / 153.0, contentMode: .fit)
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
        .contentShape(Rectangle())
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

// MARK: 首页（安卓 renderHome：hero + 标签条 + 继续观看 + 板块横滚；
// 无切源行、无全部/短剧/漫剧筛选、无下方无限墙，切源走设置页）
struct HomeView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    @State private var loading = false
    @State private var error: String? = nil
    @State private var privateCats: [(id: String, name: String)] = []
    @State private var unlockTarget: String? = nil
    @State private var unlockCode = ""
    @State private var showAgeGate = false
    @State private var pendingPrivate: String? = nil
    @State private var slides: [Item] = []
    @State private var recommend: [Item] = []
    @State private var newest: [Item] = []
    @State private var heroIndex = 0
    @State private var loadGeneration = 0

    private var dark: Bool { appearance.value.dark }

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                if !slides.isEmpty { heroCarousel }
                tagRow
                continueSection
                if !recommend.isEmpty {
                        sectionRow(title: app.source == "hongguo" ? "精选推荐" : "热门推荐",
                                   items: recommend,
                                   moreKind: app.source == "hongguo" ? "short" : "private-home")
                    if !newest.isEmpty {
                        sectionRow(title: app.source == "hongguo" ? "热门漫剧" : "最新上架",
                                   items: newest,
                                   moreKind: app.source == "hongguo" ? "comic" : "private-cat",
                                   moreSlug: app.source == "hongguo" ? "" : "new")
                    }
                }
                if let error, slides.isEmpty && recommend.isEmpty && newest.isEmpty {
                    VStack(spacing: 10) {
                        Text(error).foregroundColor(T.muted(dark))
                            .multilineTextAlignment(.center)
                        Button { Task { await reload() } } label: {
                            Text("重试").padding(.horizontal, 16).frame(height: 36)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain).foregroundColor(T.accent2)
                    }
                    .padding(.horizontal, 18).padding(.top, 60)
                } else if loading && slides.isEmpty && recommend.isEmpty {
                    ProgressView().tint(T.muted(dark)).padding(.top, 60)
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
            if slides.isEmpty && recommend.isEmpty { await reload() }
            await app.refreshLibrary(app.libSource)
        }
        .onChange(of: app.sourceEpoch) { _ in
            // 切源/切模式：分类与板块先全清再重拉，旧源分类不残留一帧
            privateCats = []
            Task { await reload() }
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
                let heroURLs = app.coverURLs(item)
                if !heroURLs.isEmpty {
                    CachedCoverImage(urls: heroURLs)
                        .mask(LinearGradient(
                            colors: [.clear, .black.opacity(0.35),
                                     .black.opacity(0.75), .black],
                            startPoint: .leading, endPoint: .trailing))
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
            .frame(height: 250)
            .clipShape(RoundedRectangle(cornerRadius: 15))
            .contentShape(RoundedRectangle(cornerRadius: 15))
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
                        .contentShape(Rectangle())
                        .padding(.horizontal, 18)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.top, 18).padding(.bottom, 6)
            }
        }
    }

    // 标签条（安卓 homeTagBar）：「全部类型」+ 固定 8 标签奶油色，
    // 点进列表页（ListPageView kind=genre）；私密源为源站分类，同样进列表页
    private static let homeTags: [(slug: String, name: String)] = [
        ("short:romance", "爱情"), ("short:period", "年代"),
        ("short:comeback", "逆袭"), ("short:suspense", "悬疑"),
        ("comic:creative", "脑洞"), ("comic:fantasy", "玄幻"),
        ("comic:apocalypse", "末世"), ("comic:adventure", "冒险"),
    ]
    private var tagRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                if app.source == "hongguo" {
                    NavigationLink(destination: TagsPageView()) {
                        HomeTagLabel(dark: dark, title: "全部类型", allTags: true)
                    }
                    .buttonStyle(.plain)
                    ForEach(Self.homeTags, id: \.slug) { tag in
                        NavigationLink(destination: ListPageView(
                            title: tag.name, kind: "genre", slug: tag.slug)) {
                            HomeTagLabel(dark: dark, title: tag.name)
                        }
                        .buttonStyle(.plain)
                    }
                } else {
                    ForEach(privateCats, id: \.id) { cat in
                        NavigationLink(destination: ListPageView(
                            title: cat.name,
                            kind: cat.id.isEmpty ? "private-home" : "private-cat",
                            slug: cat.id)) {
                            HomeTagLabel(dark: dark, title: cat.name)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .padding(.horizontal, 16)
        }
        .frame(height: 42)
        .padding(.vertical, 4)
    }

    private func reload() async {
        loadGeneration += 1
        let generation = loadGeneration
        let epoch = app.sourceEpoch
        loading = true; error = nil
        slides = []; recommend = []; newest = [] // 切源不留上一源的板块
        if app.source != "hongguo" { privateCats = [] }
        do {
            async let sectionsTask = app.homeSections()
            async let catsTask: [(id: String, name: String)] =
                app.source == "hongguo" ? [] : app.privateCategories()
            let sec = try await sectionsTask
            let cats = await catsTask
            // 快速连切时旧请求后到：代次对不上直接丢弃，不覆盖新源
            guard generation == loadGeneration && epoch == app.sourceEpoch else { return }
            slides = sec.slides; recommend = sec.recommend; newest = sec.newest
            privateCats = cats
            heroIndex = 0
        } catch let e {
            guard generation == loadGeneration && epoch == app.sourceEpoch else { return }
            error = e.localizedDescription
            if app.source != "hongguo" {
                privateCats = await app.privateCategories()
            }
        }
        if generation == loadGeneration { loading = false }
    }
    // hero 轮播：3s 自动切、圆点+序号（安卓 hero 250 + 顶部边距 4）
    private var heroCarousel: some View {
        VStack(spacing: 0) {
            TabView(selection: $heroIndex) {
                ForEach(Array(slides.enumerated()), id: \.element.id) { i, item in
                    heroView(item).tag(i)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .frame(height: 254)
            HStack(spacing: 5) {
                ForEach(slides.indices, id: \.self) { i in
                    Capsule().fill(i == heroIndex ? T.accent : T.muted(dark).opacity(0.4))
                        .frame(width: i == heroIndex ? 20 : 5, height: 5)
                        .padding(.horizontal, 4).padding(.vertical, 12)
                        .contentShape(Rectangle())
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
    private func sectionRow(title: String, items: [Item], moreKind: String,
                            moreSlug: String = "") -> some View {
        VStack(spacing: 0) {
            HStack {
                Text(title).font(.system(size: 20, weight: .bold))
                    .foregroundColor(T.text(dark))
                Spacer()
                NavigationLink(destination: ListPageView(title: title, kind: moreKind, slug: moreSlug)) {
                    HStack(spacing: 2) {
                        Text("更多").font(.system(size: 11))
                        Image(systemName: "chevron.right").font(.system(size: 11))
                    }
                    .foregroundColor(T.muted(dark))
                    .padding(.horizontal, 8).frame(height: 36)
                    .contentShape(Rectangle())
                }
            }
            .padding(.horizontal, 18).padding(.bottom, 13)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 10) {
                    ForEach(items.prefix(18)) { item in
                        NavigationLink(destination: DetailView(item: item)) {
                            // 定宽 114（安卓 .film-card；不定宽时封面
                            // maxWidth 会把横滚卡撑成巨卡）
                            ItemCard(item: item)
                                .frame(width: 114, alignment: .leading)
                        }.buttonStyle(.plain)
                    }
                }.padding(.horizontal, 18).padding(.bottom, 5)
            }
        }
        .padding(.top, 18).padding(.bottom, 11)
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
                Button {
                    UserDefaults.standard.set(true, forKey: "ageConfirmed")
                    onConfirm()
                } label: {
                    Text("我已年满 18 周岁")
                        .font(.system(size: 14, weight: .bold))
                        .frame(maxWidth: .infinity).frame(height: 46)
                        .background(T.accent).foregroundColor(T.accentInk)
                        .clipShape(RoundedRectangle(cornerRadius: 11))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                Button { onExit() } label: {
                    Text("退出应用").font(.system(size: 13))
                        .padding(.horizontal, 16).frame(height: 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain).foregroundColor(.secondary)
            }
            .padding(24)
            .background(Color(.systemBackground))
            .clipShape(RoundedRectangle(cornerRadius: 20))
            .padding(.horizontal, 28)
        }
    }
}

// MARK: 剧场 / 漫剧（安卓分类页：无大标题/题材行，SegmentedTabs 双榜
// 热播榜+真人榜 / 漫剧榜+AI榜 + 瀑布墙。注：现有 wallPage 接口只有
// type=short/comic 两档、没有真人榜/AI榜的 rank 参数，两档暂同走
// kind 数据，真分榜需 API.swift 加 rank 参数后在此切换）
struct TheaterView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    let kind: String // short / comic
    let title: String
    @State private var items: [Item] = []
    @State private var rank = 0
    @State private var nextPage: Int? = 1
    @State private var loading = false
    @State private var error: String? = nil

    private var dark: Bool { appearance.value.dark }
    private var rankTitles: [String] {
        kind == "short" ? ["热播榜", "真人榜"] : ["漫剧榜", "AI榜"]
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                SegmentedTabs(dark: dark, titles: rankTitles, index: $rank)
                    .padding(.horizontal, 17)
                    .padding(.top, 14).padding(.bottom, 15)
                if let error, items.isEmpty {
                    VStack(spacing: 10) {
                        Text(error).foregroundColor(T.muted(dark))
                            .multilineTextAlignment(.center)
                        Button { Task { await reload() } } label: {
                            Text("加载失败，点击重试")
                                .font(.system(size: 13, weight: .bold))
                                .padding(.horizontal, 16).frame(height: 38)
                                .background(T.accent).foregroundColor(T.accentInk)
                                .clipShape(RoundedRectangle(cornerRadius: 9))
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 18).padding(.top, 60)
                } else if items.isEmpty && loading {
                    ProgressView().tint(T.muted(dark)).padding(.top, 60)
                } else {
                    WallGrid(items: items) { Task { await loadMore() } }
                    if loading {
                        ProgressView().tint(T.muted(dark)).padding(.vertical, 12)
                    } else if error != nil {
                        Button { Task { await loadMore() } } label: {
                            Text("加载失败，点击重试")
                                .font(.system(size: 13))
                                .padding(.horizontal, 16).frame(height: 38)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain).foregroundColor(T.accent2)
                        .padding(.vertical, 12)
                    } else if nextPage == nil && !items.isEmpty {
                        Text("已经到底了").font(.system(size: 11))
                            .foregroundColor(T.muted(dark)).padding(.vertical, 12)
                    }
                }
            }
            .padding(.bottom, 20)
        }
        .background(T.bg(dark))
        .task { if items.isEmpty { await reload() } }
        .onChange(of: rank) { _ in Task { await reload() } }
        .onChange(of: app.sourceEpoch) { _ in Task { await reload() } }
    }

    private func reload() async {
        items = []; nextPage = 1; error = nil
        await loadMore()
    }
    private func loadMore() async {
        guard !loading, let next = nextPage else { return }
        let epoch = app.sourceEpoch
        loading = true
        do {
            let result = try await app.wallPage(kind: kind, slug: "", page: next)
            guard epoch == app.sourceEpoch else { loading = false; return }
            var seen = Set(items.map { $0.id })
            for it in result.items where seen.insert(it.id).inserted { items.append(it) }
            nextPage = result.next
            error = nil
        } catch let e {
            if epoch == app.sourceEpoch { error = e.localizedDescription }
            // 不清 nextPage：重试按钮靠它续拉同一页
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
    @State private var error: String? = nil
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
                if let error, items.isEmpty {
                    VStack(spacing: 10) {
                        Text(error).foregroundColor(T.muted(dark))
                            .multilineTextAlignment(.center)
                        Button { Task { await loadMore() } } label: {
                            Text("加载失败，点击重试")
                                .font(.system(size: 13, weight: .bold))
                                .padding(.horizontal, 16).frame(height: 38)
                                .background(T.accent).foregroundColor(T.accentInk)
                                .clipShape(RoundedRectangle(cornerRadius: 9))
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 18).padding(.top, 60)
                } else if items.isEmpty && loading {
                    ProgressView().tint(T.muted(dark)).padding(.top, 60)
                } else {
                    WallGrid(items: items) { Task { await loadMore() } }
                    if loading { ProgressView().tint(T.muted(dark)).padding(.vertical, 12) }
                    else if error != nil {
                        Button { Task { await loadMore() } } label: {
                            Text("加载失败，点击重试").font(.system(size: 13))
                                .padding(.horizontal, 16).frame(height: 38)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain).foregroundColor(T.accent2)
                        .padding(.vertical, 12)
                    }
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
        .onChange(of: app.sourceEpoch) { _ in
            // 列表页打开时切源/切模式：旧源列表全清重拉，不残留不追加
            items = []; nextPage = 1; error = nil; loading = false
            Task { await loadMore() }
        }
    }
    private func loadMore() async {
        guard !loading, let next = nextPage else { return }
        let epoch = app.sourceEpoch
        loading = true
        do {
            let result = try await app.wallPage(kind: kind, slug: slug, page: next)
            guard epoch == app.sourceEpoch else { loading = false; return }
            var seen = Set(items.map { $0.id })
            for it in result.items where seen.insert(it.id).inserted { items.append(it) }
            nextPage = result.next
            error = nil
        } catch let e {
            if epoch == app.sourceEpoch { error = e.localizedDescription }
            // 不清 nextPage：重试按钮靠它续拉同一页
        }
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
                                        .contentShape(Rectangle())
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
