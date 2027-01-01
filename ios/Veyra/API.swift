import Foundation

// 原生 iOS 数据层：红果本地优先；私密源按网络三态严格选路——
// 直连/代理走端侧本地链（PrivateLocal.swift，后端不参与，关后端也能看），
// 后端转发走自建后端（仅管理员/特权组）。设什么走什么，不跨模式兜底。
// 登录态、后端地址、七天强校验时间戳存 UserDefaults。

enum Store {
    static var backend: String {
        get { UserDefaults.standard.string(forKey: "backendURL") ?? "" }
        set { UserDefaults.standard.set(newValue, forKey: "backendURL") }
    }
    static var token: String {
        get { UserDefaults.standard.string(forKey: "token") ?? "" }
        set { UserDefaults.standard.set(newValue, forKey: "token") }
    }
    static var lastVerifiedAt: Double {
        get { UserDefaults.standard.double(forKey: "lastVerifiedAt") }
        set { UserDefaults.standard.set(newValue, forKey: "lastVerifiedAt") }
    }
    static var source: String {
        get { UserDefaults.standard.string(forKey: "source") ?? "hongguo" }
        set { UserDefaults.standard.set(newValue, forKey: "source") }
    }
}

func normalizedBackend(_ raw: String) -> String? {
    // 宽容解析：去空白、全角标点转半角、无协议自动补 http、尾斜杠容忍
    var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        .replacingOccurrences(of: " ", with: "")
        .replacingOccurrences(of: "：", with: ":")
        .replacingOccurrences(of: "／", with: "/")
        .replacingOccurrences(of: "．", with: ".")
    if s.isEmpty { return nil }
    if !s.contains("://") { s = "http://" + s }
    while s.hasSuffix("/") { s.removeLast() }
    guard let url = URL(string: s), let host = url.host, !host.isEmpty,
          url.scheme == "http" || url.scheme == "https" else { return nil }
    return s
}

struct APIError: LocalizedError {
    var message: String
    var status: Int = 0
    var errorDescription: String? { message }
}

@MainActor
final class AppState: ObservableObject {
    @Published var backend: String = Store.backend
    @Published var token: String = Store.token
    @Published var user: UserInfo? = nil
    @Published var source: String = "hongguo" // 冷启动回公开（安卓语义：解锁只存内存）；Store.source 记上次私密源
    @Published var privateUnlocked = false
    /// 红果取址：本地优先默认开（安卓 PlaybackRoute 同口径），关掉走后端。
    @Published var localFirst: Bool =
        UserDefaults.standard.object(forKey: "hongguoLocalFirst") as? Bool ?? true
    /// 红果画质：auto（自动最高）或 360/480/720/1080，全局生效，只管红果。
    @Published var quality: String =
        UserDefaults.standard.string(forKey: "hongguoQuality") ?? "auto"
    @Published var proxyMode: Int = UserDefaults.standard.integer(forKey: "huangguoMode") == 0 ? 3 : UserDefaults.standard.integer(forKey: "huangguoMode")
    @Published var proxyAddress: String = UserDefaults.standard.string(forKey: "huangguoProxy") ?? ""
    @Published var searchHistory: [String] = UserDefaults.standard.stringArray(forKey: "searchHistory") ?? []
    @Published var reservationAlerts: [Item] = []
    @Published var reservations: [ReservationInfo] = []
    /// 私密源清单：本地五源为骨架（关后端也能选源），后端下发后合并改名。
    @Published var sites: [SourceSite] = PrivateSites.all
    /// 切源/切网络模式代次：各列表页据此清残留并重拉，防旧源数据串台。
    @Published var sourceEpoch: Int = 0
    /// 我的页当前子页 id（history/bookmarks/reservations/downloads），
    /// LibraryView 维护；壳层横滑据此判断先切子页还是溢出跨底栏。
    var libraryTabId: String = "history"
    /// 跨底栏进我的页时要落的子页（相邻子页：前进落第一格、后退落最后一格），
    /// 壳层切 dock 前写入，LibraryView 出现时消费一次。
    @Published var libraryEntryTab: String? = nil
    /// 当前源下我的页子页顺序（私密无预约）
    var libraryTabIds: [String] {
        source == "hongguo"
            ? ["history", "bookmarks", "reservations", "downloads"]
            : ["history", "bookmarks", "downloads"]
    }
    @Published var bootState: BootState = .checking
    @Published var kickMessage: String? = nil
    @Published var toast: String? = nil

    enum BootState { case checking, needBackend, needLogin, ready }

    // 片单原始 payload（hongguo/huangguo 两份），原样保留回写，不丢其它端字段
    var library: [String: JSONDict] = [:]
    private var lastProgressSyncAt = Date.distantPast
    var reservedKeys: Set<String> = []

    var isLoggedIn: Bool { !token.isEmpty && user != nil }
    var libSource: String { source == "hongguo" ? "hongguo" : "huangguo" }
    /// 后端转发仅管理员/特权组（Pad 同口径）；普通用户选了也落回直连，
    /// 绝不静默经后端中转。角色未知（离线占位）同样不放行转发。
    var canUseBackendForward: Bool {
        user?.role == "admin" || user?.role == "vip"
    }
    /// 实际生效的私密网络模式：1 直连 / 2 代理 / 3 后端转发。
    var privateNetMode: Int {
        proxyMode == 3 && !canUseBackendForward ? 1 : proxyMode
    }
    var privateNetConfig: PrivateNetConfig {
        PrivateNetConfig(mode: privateNetMode == 2 ? 2 : 1, proxy: proxyAddress)
    }
    /// 当前条目实际所属私密源：历史/收藏条目带 site 时按条目自己的源走，
    /// 否则按当前源（切了源点旧历史不串到新源解析）。
    func privateSite(for item: Item? = nil) -> String {
        if let item, PrivateSites.known(item.site) { return item.site }
        return PrivateSites.normalize(source)
    }

    // 片单只看当前源（安卓 inCurrentSite 同口径）：公开只认没记私密 site 的
    // 记录；私密只认 site 精确等于当前源，且封面域名推断的源不冲突。
    // 没带 site 的老记录谁都认不出来源——宁可不显示也不能串源。
    static func coverSiteOf(_ cover: String) -> String {
        let v = cover.lowercased()
        if v.isEmpty { return "" }
        let table: [(String, String)] = [
            ("dsd901.lol", "dsd"), ("dsd.com.se", "dsd"), ("huangju.net", "huangju"),
            ("huangguoai.io", "huangguoai"), ("huangguodrama.io", "huangguoai"),
            ("jinguoduanju.app", "jinguoduanju"), ("jgdj.app", "jinguoduanju"),
            ("zdmhyg.cn", "cloudfront"), ("lkkwip.cn", "cloudfront"),
            ("dr6skssi3nxbk.cloudfront.net", "cloudfront"),
            ("d2pypzndaqisk.cloudfront.net", "cloudfront")]
        for (domain, site) in table where v.contains(domain) { return site }
        return ""
    }
    func inCurrentSite(_ entry: JSONDict) -> Bool {
        let site = entry.str("site")
        if source == "hongguo" { return site.isEmpty }
        guard site == source else { return false }
        let owner = Self.coverSiteOf(entry.str("cover"))
        return owner.isEmpty || owner == site
    }
    /// 按指定大源过滤（src 与当前源不一致时只分公开/私密，不按具体私密源）
    func inSite(_ entry: JSONDict, src: String) -> Bool {
        if src == libSource { return inCurrentSite(entry) }
        return src == "hongguo" ? entry.str("site").isEmpty
            : !entry.str("site").isEmpty
    }
    /// 远端下载任务（后端不记 site）：记了 site 按当前源过滤，没记的靠
    /// source 大源 + 封面域名推断，推断得出且不符才藏（安卓 inCurrentSiteRemote
    /// + inCurrentSite 封面兜底合并口径）。
    func downloadInCurrentSite(_ task: DownloadTaskInfo) -> Bool {
        let taskSource = task.source.isEmpty ? "hongguo" : task.source
        if source == "hongguo" {
            return taskSource == "hongguo" && task.site.isEmpty
                && Self.coverSiteOf(task.cover).isEmpty
        }
        guard taskSource == "huangguo" else { return false }
        if !task.site.isEmpty { return task.site == source }
        let owner = Self.coverSiteOf(task.cover)
        return owner.isEmpty || owner == source
    }

    func showToast(_ msg: String) {
        toast = msg
        Task {
            try? await Task.sleep(nanoseconds: 2_600_000_000)
            if toast == msg { toast = nil }
        }
    }

    // MARK: 基础请求
    func request(_ path: String, method: String = "GET",
                 body: JSONDict? = nil, auth: Bool = true,
                 timeout: TimeInterval = 30) async throws -> JSONDict {
        guard let url = URL(string: backend + path) else {
            throw APIError(message: "后端地址无效")
        }
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.httpMethod = method
        if auth && !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        }
        let data: Data
        let resp: URLResponse
        do {
            (data, resp) = try await URLSession.shared.data(for: req)
        } catch {
            throw APIError(message: "无法连接后端")
        }
        // 响应上限：异常大包不进内存解析，防冷启动并发下 OOM（issue #36 防崩兜底）
        guard data.count <= 16 * 1024 * 1024 else {
            throw APIError(message: "后端响应过大")
        }
        let json = (try? JSONSerialization.jsonObject(with: data)) as? JSONDict ?? [:]
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        if status < 200 || status >= 300 {
            throw APIError(message: json.str("error").isEmpty
                           ? "请求失败 HTTP \(status)" : json.str("error"),
                           status: status)
        }
        return json
    }

    func coverURL(_ item: Item) -> URL? { coverURLs(item).first }
    // 封面候选链：红果归一化后直连 byteimg 图床优先（安卓同口径，快且不占后端），
    // 直连失败再回退后端代理；私密封面按三态：转发走后端、直连/代理本机取+解密。
    func coverURLs(_ item: Item) -> [URL] {
        coverURLs(raw: item.cover, site: item.site.isEmpty
                  ? (source == "hongguo" ? "" : source) : item.site)
    }
    func coverURLs(raw: String, site: String = "") -> [URL] {
        let cover = Self.normalizeCover(raw.trimmingCharacters(in: .whitespaces))
        if cover.isEmpty || cover.hasPrefix("data:") { return [] }
        let enc = cover.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? cover
        if !site.isEmpty {
            if privateNetMode == 3 {
                return [URL(string: "\(backend)/api/sources/\(site)/cover?url=\(enc)")].compactMap { $0 }
            }
            // 直连/代理：封面本机取+解密（黄果旧版/AI 密文头），不撞后端。
            // 配置编码进 URL，CoverCache 据此取图且缓存按模式隔离。
            let payload: JSONDict = ["site": site, "url": cover,
                                     "mode": privateNetMode, "proxy": proxyAddress]
            guard let data = try? JSONSerialization.data(withJSONObject: payload)
            else { return [] }
            let b64 = data.base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
            return [URL(string: "veyra-cover://x/\(b64)/cover.img")].compactMap { $0 }
        }
        var urls: [URL] = []
        if cover.hasPrefix("https://") || cover.hasPrefix("http://"),
           let direct = URL(string: cover) { urls.append(direct) }
        if let proxy = URL(string: "\(backend)/api/web/hongguo/cover?url=\(enc)") {
            urls.append(proxy)
        }
        return urls
    }
    // 带签名 HEIC 封面/头像换无签名 JPEG 模板（与 WebUI normalizeCoverUrl 同规则）
    static func normalizeCover(_ s: String) -> String {
        let patterns = [
            "^https://(p\\d+)-novel-sign\\.byteimg\\.com(/novel-pic/.*)$",
            "^https://(p\\d+)-reading-sign\\.fqnovelpic\\.com(/novel-pic/.*\\.heic(?:\\?.*)?)$",
        ]
        for p in patterns {
            guard let re = try? NSRegularExpression(pattern: p),
                  let m = re.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)),
                  m.numberOfRanges == 3,
                  let r1 = Range(m.range(at: 1), in: s),
                  let r2 = Range(m.range(at: 2), in: s) else { continue }
            var path = String(s[r2]).components(separatedBy: "?").first ?? ""
            if let tr = path.range(of: "~tplv-[^/]*$", options: .regularExpression) {
                path = String(path[..<tr.lowerBound]) + "~tplv-shrink:640:0.image"
            }
            return "https://\(s[r1])-novel.byteimg.com\(path)"
        }
        return s
    }

    // MARK: 启动与七天强校验
    func boot() async {
        if backend.isEmpty { bootState = .needBackend; return }
        if token.isEmpty { bootState = .needLogin; return }
        let now = Date().timeIntervalSince1970
        let last = Store.lastVerifiedAt
        let due = last <= 0 || last > now || now - last >= 7 * 24 * 3600
        if due {
            // 满七天（或存量无时间戳）：先验后端，能连上无感续期，连不上踢出
            do {
                let d = try await request("/api/me", timeout: 8)
                user = UserInfo(d.dict("user"))
                cacheUser(d.dict("user"))
                Store.lastVerifiedAt = now
            } catch let e as APIError where e.status == 401 || e.status == 403 {
                kick("登录已失效，已退出登录"); return
            } catch {
                // 连不上后端（蜂窝下局域网地址不可达/后端关机/5xx）不是登录失效：
                // 不清 token、不踢回登录页（issue #36「5G 秒退」体感正是这一脚），
                // 按未到期路径缓存账号进首页，后台重试；下次连上 /api/me 再续期。
                user = cachedUser() ?? UserInfo(["username": "Veyra"])
                bootState = .ready
                showToast("暂时连不上后端，已用缓存账号进入；同步功能恢复联网后自动补上")
                Task {
                    if let d = try? await request("/api/me", timeout: 8) {
                        user = UserInfo(d.dict("user"))
                        cacheUser(d.dict("user"))
                        Store.lastVerifiedAt = Date().timeIntervalSince1970
                    }
                    await afterLogin()
                }
                return
            }
        } else {
            // 未满七天不校验不打扰：缓存账号先行立刻进首页（安卓同口径），
            // /api/me 后台补拉更新，失败不踢。旧版在这里 await 后端才放行，
            // 后端域名慢/关后端时启动页要转满 8 秒超时（280 修）。
            user = cachedUser() ?? UserInfo(["username": "Veyra"])
            bootState = .ready
            Task {
                if let d = try? await request("/api/me", timeout: 8) {
                    user = UserInfo(d.dict("user"))
                    cacheUser(d.dict("user"))
                }
                await afterLogin()
            }
            return
        }
        bootState = .ready
        await afterLogin()
    }

    func kick(_ message: String) {
        token = ""; Store.token = ""
        user = nil
        UserDefaults.standard.removeObject(forKey: "cachedUser")
        Store.lastVerifiedAt = 0
        privateUnlocked = false
        reservations = []
        reservedKeys = []
        kickMessage = message
        bootState = .needLogin
    }

    func setBackend(_ raw: String) async throws {
        guard let base = normalizedBackend(raw) else {
            throw APIError(message: "地址格式不对")
        }
        let old = backend
        backend = base
        do {
            _ = try await request("/api/health", auth: false, timeout: 8)
        } catch {
            backend = old
            throw APIError(message: "连不上后端，检查地址和后端是否在运行")
        }
        Store.backend = base
        kickMessage = nil
        bootState = token.isEmpty ? .needLogin : .checking
        if !token.isEmpty { await boot() }
    }

    func login(username: String, password: String) async throws {
        let d = try await request("/api/login", method: "POST",
                                  body: ["username": username, "password": password,
                                         "device": "iOS"],
                                  auth: false)
        adoptSession(d)
    }
    func register(username: String, password: String, code: String) async throws {
        let d = try await request("/api/register", method: "POST",
                                  body: ["username": username, "password": password,
                                         "code": code, "device": "iOS"],
                                  auth: false)
        adoptSession(d)
    }
    private func adoptSession(_ d: JSONDict) {
        token = d.str("token"); Store.token = token
        user = UserInfo(d.dict("user"))
        cacheUser(d.dict("user"))
        Store.lastVerifiedAt = Date().timeIntervalSince1970 // 登录起算七天
        kickMessage = nil
        bootState = .ready
        Task { await afterLogin() }
    }
    private func cacheUser(_ d: JSONDict) {
        if let data = try? JSONSerialization.data(withJSONObject: d) {
            UserDefaults.standard.set(data, forKey: "cachedUser")
        }
    }
    private func cachedUser() -> UserInfo? {
        guard let data = UserDefaults.standard.data(forKey: "cachedUser"),
              let dict = (try? JSONSerialization.jsonObject(with: data)) as? JSONDict,
              !dict.str("username").isEmpty else { return nil }
        return UserInfo(dict)
    }
    /// 扫码登录落地（安卓 LanTextRelay.onLogin）：另一台已登录设备把会话推给本机。
    func adoptExternalLogin(server: String, token: String, user: JSONDict) {
        if let base = normalizedBackend(server) {
            backend = base; Store.backend = base
        }
        adoptSession(["token": token, "user": user])
    }
    func logout() async {
        _ = try? await request("/api/logout", method: "POST", body: [:])
        kick("")
        kickMessage = nil
    }
    func changePassword(old: String, new: String) async throws {
        let d = try await request("/api/change-password", method: "POST",
                                  body: ["oldPassword": old, "newPassword": new])
        token = d.str("token"); Store.token = token
        user = UserInfo(d.dict("user"))
        Store.lastVerifiedAt = Date().timeIntervalSince1970
    }

    func afterLogin() async {
        if user?.huangguoUnlocked == true { privateUnlocked = true }
        async let s: Void = loadSites()
        async let l: Void = refreshLibrary(libSource)
        async let r: Void = loadReservations()
        _ = await (s, l, r)
        await checkReservations()
    }

    // MARK: 源与分类
    func loadSites() async {
        // 后端没下发（关后端/断网）保留本地五源清单，绝不清空到无源可选。
        if let d = try? await request("/api/sources", timeout: 8) {
            sites = PrivateSites.merged(remote: d.arr("sources").map(SourceSite.init))
        }
    }
    func unlockPrivate(code: String) async throws {
        _ = try await request("/api/otp/verify", method: "POST", body: ["code": code])
        privateUnlocked = true
    }
    var rememberedPrivateSite: String {
        // 历史遗留 huangguo 伪源/已下架 id 规范化为默认源（安卓 PrivateSite 同口径）
        PrivateSites.normalize(Store.source)
    }
    func switchSource(_ next: String) {
        let target = next == "hongguo" ? "hongguo" : PrivateSites.normalize(next)
        if target == source { return }
        source = target
        if target != "hongguo" { Store.source = target }
        // 切源清旧卡：端侧缓存全清 + 代次作废在飞请求（各列表页据此清残留
        // 重拉）+ 片单/预约按新源重拉，旧源卡不残留一帧。
        sourceEpoch += 1
        PrivateCache.shared.clear()
        Task {
            await refreshLibrary(libSource)
            await loadReservations()
        }
    }

    func wallPage(kind: String, slug: String, page: Int) async throws -> (items: [Item], next: Int?) {
        if source == "hongguo" {
            // 本地优先：首页/榜单/题材本地出（官网分类/榜单/题材页解析），
            // 关后端照常加载；本地拿不到再问后端。关本地优先则反序。
            func local() async -> (items: [Item], next: Int?)? {
                await HongguoLocal.catalog(kind: kind, slug: slug, page: page)
            }
            func backend() async throws -> (items: [Item], next: Int?) {
                let q = kind == "genre"
                    ? "slug=\(slug.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? slug)"
                    : "type=\(kind == "short" ? "short" : kind == "comic" ? "comic" : "all")"
                let d = try await request("/api/web/hongguo/category?\(q)&page=\(page)", auth: false)
                let next = d.int("nextPage")
                return (d.arr("items").map { Item($0) }, next > 0 ? next : nil)
            }
            if localFirst {
                if let got = await local() { return got }
                return try await backend()
            }
            do { return try await backend() }
            catch { if let got = await local() { return got }; throw error }
        }
        let site = privateSite()
        if privateNetMode != 3 {
            // 直连/代理：端侧解析，后端不参与（关后端照常出列表）
            let net = privateNetConfig
            if kind == "private-home" && page == 1 {
                let home = try await PrivateLocal.home(site: site, net: net)
                return (home.items, home.recommendNext)
            }
            // 首页板块「更多」沿用 short/comic kind：私密映射为推荐/最新分类
            let localSlug = kind == "private-cat" || kind == "genre" ? slug
                : kind == "comic" ? "new" : slug
            let list = try await PrivateLocal.category(
                site: site, slug: localSlug, page: page, net: net)
            return (list.items, list.nextPage)
        }
        if kind == "private-home" && page == 1 {
            let d = try await request("/api/sources/\(site)/home")
            var raw = d.arr("items")
            if raw.isEmpty { raw = d.arr("homepageRecommend") }
            if raw.isEmpty { raw = d.arr("featured") }
            if raw.isEmpty { raw = d.dict("recommend").arr("items") }
            let hasNext = d.dict("recommend").int("nextPage") > 0 || d.int("nextPage") > 0
            return (raw.map { Item($0, site: site) }, hasNext ? 2 : nil)
        }
        let backendSlug = kind == "comic" ? "new" : slug
        let slugEnc = backendSlug.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? backendSlug
        let d = try await request("/api/sources/\(site)/category?slug=\(slugEnc)&page=\(page)")
        let next = d.int("nextPage")
        return (d.arr("items").map { Item($0, site: site) }, next > 0 ? next : nil)
    }

    func tags() async -> [CategoryTag] {
        if localFirst {
            let local = await HongguoLocal.genreTags()
            if !local.isEmpty { return local }
        }
        guard let d = try? await request("/api/web/hongguo/tags", auth: false)
        else { return await HongguoLocal.genreTags() }
        return d.arr("items").map(CategoryTag.init)
            .filter { !$0.slug.isEmpty && ($0.group == "short" || $0.group == "comic") }
    }
    func privateCategories() async -> [(id: String, name: String)] {
        if source == "hongguo" { return [] }
        let site = privateSite()
        if privateNetMode != 3 {
            if let cats = try? await PrivateLocal.categories(
                site: site, net: privateNetConfig), !cats.isEmpty {
                return cats
            }
            return [("", "全部")]
        }
        guard let d = try? await request("/api/sources/\(site)/categories") else {
            return [("", "全部")]
        }
        let cats = d.arr("items").map { (id: $0.str("id"), name: $0.str("name")) }
        return cats.isEmpty ? [("", "全部")] : cats
    }

    // MARK: 搜索
    func suggest(_ q: String) async -> [Item] {
        let enc = q.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? q
        if source == "hongguo" {
            if localFirst {
                let local = await HongguoLocal.suggest(q)
                if !local.isEmpty { return local }
            }
            guard let d = try? await request("/api/suggest?q=\(enc)", auth: false, timeout: 8)
            else { return await HongguoLocal.suggest(q) }
            return d.arr("items").map { Item($0) }
        }
        // 私密源无轻量联想接口，用源搜索第一页作联想（与手机端同策略）
        if privateNetMode != 3 {
            let list = try? await PrivateLocal.search(
                site: privateSite(), keyword: q, page: 1, net: privateNetConfig)
            return Array((list?.items ?? []).prefix(8))
        }
        guard let d = try? await request("/api/sources/\(privateSite())/search?q=\(enc)&page=1", timeout: 15)
        else { return [] }
        return Array(d.arr("items").prefix(8)).map { Item($0, site: privateSite()) }
    }
    func search(_ q: String) async throws -> [Item] {
        let enc = q.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? q
        if source == "hongguo" {
            if localFirst, let local = await HongguoLocal.search(q) {
                return SeriesSort.sorted(SeriesSort.deduped(local))
            }
            do {
                let d = try await request("/api/web/hongguo/search?q=\(enc)",
                                          auth: false, timeout: 60)
                return SeriesSort.sorted(SeriesSort.deduped(
                    d.arr("items").map { Item($0) }))
            } catch {
                if let local = await HongguoLocal.search(q) {
                    return SeriesSort.sorted(SeriesSort.deduped(local))
                }
                throw error
            }
        }
        if privateNetMode != 3 {
            let list = try await PrivateLocal.search(
                site: privateSite(), keyword: q, page: 1, net: privateNetConfig)
            return SeriesSort.sorted(SeriesSort.deduped(list.items))
        }
        let d = try await request("/api/sources/\(privateSite())/search?q=\(enc)&page=1", timeout: 60)
        return SeriesSort.sorted(SeriesSort.deduped(
            d.arr("items").map { Item($0, site: privateSite()) }))
    }

    // MARK: 详情 / 演员 / 相关
    struct DetailData {
        var item: Item
        var episodes: [Episode]
        var album: Bool
        var unavailable: Bool
    }
    /// 全集防线（安卓 usableDetail 同口径）：集数 >3 且 vid 全数字才算可用
    /// 全集；≤3 集或 vid 非数字（v1_ 预览令牌）视为网页预览，继续走全集链
    /// 问下一层，绝不把预览当全集落页（「只有 3 集」反复复发的根因口）。
    static func usableEpisodes(_ eps: [Episode]) -> Bool {
        eps.count > 3 && eps.allSatisfy {
            !$0.vid.isEmpty && $0.vid.count <= 30
                && $0.vid.allSatisfy { $0.isNumber }
        }
    }
    static func isNumericVid(_ vid: String) -> Bool {
        !vid.isEmpty && vid.count <= 30 && vid.allSatisfy { $0.isNumber }
            && vid.contains { $0 != "0" }
    }
    private func localDetailData(_ item: Item) async -> DetailData? {
        guard let local = await HongguoLocal.detail(seriesId: item.id)
        else { return nil }
        var it = item
        if !local.title.isEmpty { it.title = local.title }
        if it.cover.isEmpty { it.cover = local.cover }
        if it.description.isEmpty { it.description = local.intro }
        if !local.label.isEmpty { it.badge = local.label }
        if local.episodeCnt > 0 { it.episodeCount = local.episodeCnt }
        let eps = local.vids.enumerated().map {
            Episode(number: $0.offset + 1, vid: $0.element)
        }
        return DetailData(item: it, episodes: eps, album: local.album,
                          unavailable: eps.isEmpty)
    }
    private func backendDetailData(_ item: Item) async throws -> DetailData {
        let d = try await request("/api/web/hongguo/detail?id=\(item.id)",
                                  auth: false, timeout: 12)
        let raw = d.dict("raw")
        let sd = raw.dict("detail_page").dict("seriesDetail")
        var it = item
        if !sd.str("series_name").isEmpty { it.title = sd.str("series_name") }
        if it.cover.isEmpty { it.cover = sd.str("series_cover") }
        if it.description.isEmpty { it.description = sd.str("series_intro") }
        let vids = (d["vids"] as? [Any] ?? []).map { "\($0)" }
        var rawEps = raw.dict("detail_page").arr("episode_list")
        if rawEps.isEmpty { rawEps = raw.arr("episode_list") }
        // raw episode_list 只是网页前 3 集预览，vids 是后端补齐的全集：
        // 取较长者，全集优先（旧逻辑优先 rawEps 把全集丢了，只剩 3 集）
        let eps: [Episode] = vids.count >= rawEps.count
            ? vids.enumerated().map { Episode(number: $0.offset + 1, vid: $0.element) }
            : rawEps.enumerated().map { idx, ep in
                Episode(number: ep.int("number") > 0 ? ep.int("number")
                        : ep.int("index") > 0 ? ep.int("index") : idx + 1,
                        vid: idx < vids.count ? vids[idx]
                             : ep.str("vid").isEmpty ? ep.str("id") : ep.str("vid"))
              }
        if eps.count > it.episodeCount { it.episodeCount = eps.count }
        return DetailData(item: it, episodes: eps,
                          album: d.bool("album"),
                          unavailable: d.bool("unavailable") && eps.isEmpty)
    }
    func detail(_ item: Item) async throws -> DetailData {
        if source == "hongguo" {
            // 取址链（安卓 loadDetail 同序）：本地优先=本地→后端，后端优先=
            // 后端→本地；一层结果不可用（≤3 集/非数字 vid）就继续问下一层，
            // 两层都不可用取集数较长者（真 ≤3 集的剧不被防线误杀，关后端时
            // 本地预览也照常落页而不是报错）。本地层内部已按安卓
            // HongguoAppApi.post 做完 3 次换身份重试+plain，这里不
            // 再整套重跑（安卓 loadDetail 每层也只问一次）。
            var best: DetailData? = nil
            var backendError: Error? = nil
            let layers: [Bool] = localFirst ? [true, false] : [false, true]
            for isLocal in layers {
                let candidate: DetailData?
                if isLocal {
                    candidate = await localDetailData(item)
                } else {
                    do { candidate = try await backendDetailData(item) }
                    catch {
                        backendError = error; candidate = nil
                    }
                }
                guard let candidate else { continue }
                if Self.usableEpisodes(candidate.episodes) { return candidate }
                if best == nil
                    || candidate.episodes.count > (best?.episodes.count ?? 0) {
                    best = candidate
                }
            }
            // 两层都不可用：落集数较长者（best）；一层都没有才报错。
            // 无冷却等待——本地失败时身份已按安卓口径丢弃，下次
            // 进详情重新注册重试，不封死选集。
            if let best { return best }
            // 选集不依赖后端：本地链失败时不把后端连接错误当选集结果
            // 显示（关后端时必然无法连接后端，与选集无关）；统一报
            // 本地选集失败，重试重跑本地链（身份已丢弃、重新注册）。
            _ = backendError
            throw APIError(message: "选集获取失败")
        }
        let site = privateSite(for: item)
        if privateNetMode != 3 {
            // 直连/代理：端侧拿分集，关后端也能进详情
            let local = try await PrivateLocal.detail(
                site: site, id: item.id, net: privateNetConfig)
            var it = item
            it.site = site
            if !local.title.isEmpty { it.title = local.title }
            if !local.cover.isEmpty { it.cover = local.cover }
            if !local.description.isEmpty { it.description = local.description }
            if !local.badge.isEmpty { it.badge = local.badge }
            let eps = local.episodes.map { Episode(number: $0, vid: "") }
            return DetailData(item: it, episodes: eps, album: false,
                              unavailable: eps.isEmpty)
        }
        let d = try await request("/api/sources/\(site)/detail?id=\(item.id)", timeout: 45)
        var it = item
        it.site = site
        if !d.str("title").isEmpty { it.title = d.str("title") }
        if !d.str("cover").isEmpty { it.cover = d.str("cover") }
        if !d.str("description").isEmpty { it.description = d.str("description") }
        if !d.str("episodeLabel").isEmpty { it.badge = d.str("episodeLabel") }
        let eps = d.arr("episodes").map { Episode(number: $0.int("number"), vid: "") }
            .filter { $0.number > 0 }
        return DetailData(item: it, episodes: eps, album: false, unavailable: eps.isEmpty)
    }
    /// 演员表双层（安卓 HongguoCaster 本地链 + 后端）：localFirst 时
    /// 本地→后端，否则后端→本地，一层空结果就问下一层；关后端时本地
    /// 链照常出演员/出品方。后端超时 45→15s，挂死不拖住本地兜底。
    func cast(_ id: String) async -> [Actor] {
        func local() async -> [Actor] { await HongguoLocal.cast(seriesId: id) }
        func backend() async -> [Actor] {
            guard let d = try? await request(
                "/api/web/hongguo/cast?id=\(id)",
                auth: false, timeout: 15) else { return [] }
            return d.arr("actors").map(Actor.init)
                .filter { !$0.name.isEmpty }
        }
        if localFirst {
            let got = await local()
            return got.isEmpty ? await backend() : got
        }
        let got = await backend()
        return got.isEmpty ? await local() : got
    }
    /// 参演作品双层，同 cast 优先序。后端 works 字段是 seriesId/
    /// subTitle（与 Item 读的 id/badge 不符，旧逻辑 id 全空、点卡
    /// 进不了详情），本地与后端两条都直接构造 Item 并过滤空 id/标题。
    func castWorks(_ actor: Actor) async -> [Item] {
        func local() async -> [Item] {
            await HongguoLocal.castWorks(uid: actor.uid, encId: actor.encId)
        }
        func backend() async -> [Item] {
            let uid = actor.uid.addingPercentEncoding(
                withAllowedCharacters: .urlQueryAllowed) ?? ""
            let enc = actor.encId.addingPercentEncoding(
                withAllowedCharacters: .urlQueryAllowed) ?? ""
            guard let d = try? await request(
                "/api/web/hongguo/cast-works?uid=\(uid)&encId=\(enc)",
                auth: false, timeout: 15) else { return [] }
            return d.arr("works").compactMap { w -> Item? in
                let sid = w.str("seriesId").isEmpty
                    ? w.str("id") : w.str("seriesId")
                let title = w.str("title")
                guard !sid.isEmpty, !title.isEmpty else { return nil }
                return Item(id: sid, title: title,
                            cover: Self.normalizeCover(w.str("cover")),
                            badge: w.str("subTitle").isEmpty
                                ? w.str("badge") : w.str("subTitle"))
            }
        }
        let got: [Item]
        if localFirst { got = await local() } else { got = await backend() }
        if !got.isEmpty { return SeriesSort.sorted(got) }
        if localFirst { return SeriesSort.sorted(await backend()) }
        return SeriesSort.sorted(await local())
    }
    func related(_ item: Item) async -> [Item] {
        let query = SeriesSort.base(item.title)
        guard query.count >= 2 else { return [] }
        let enc = query.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? query
        var items: [Item] = []
        if source == "hongguo" {
            if localFirst, let local = await HongguoLocal.search(query) {
                items = local
            } else if let d = try? await request("/api/web/hongguo/search?q=\(enc)", auth: false, timeout: 45) {
                items = d.arr("items").map { Item($0) }
            } else if let local = await HongguoLocal.search(query) {
                items = local
            }
        } else if privateNetMode != 3 {
            if let list = try? await PrivateLocal.search(
                site: privateSite(for: item), keyword: query, page: 1,
                net: privateNetConfig) {
                items = list.items
            }
        } else if let d = try? await request("/api/sources/\(privateSite(for: item))/search?q=\(enc)&page=1", timeout: 45) {
            items = d.arr("items").map { Item($0, site: privateSite(for: item)) }
        }
        var seen: Set<String> = [item.id]
        items = items.filter { seen.insert($0.id).inserted }
        return Array(SeriesSort.sorted(items).prefix(14))
    }

    // MARK: 取址设置（本地优先 / 画质）
    func setLocalFirst(_ on: Bool) {
        localFirst = on
        UserDefaults.standard.set(on, forKey: "hongguoLocalFirst")
    }
    func setQuality(_ value: String) {
        quality = ["auto", "360", "480", "720", "1080"].contains(value)
            ? value : "auto"
        UserDefaults.standard.set(quality, forKey: "hongguoQuality")
    }
    var qualityLabel: String {
        quality == "auto" ? "自动最高" : quality
    }
    var routeSummary: String {
        (localFirst ? "本地优先 · 关掉后端也能播" : "后端优先 · 拿不到再走本地")
            + " · 画质\(qualityLabel)"
    }
    /// 私密网络摘要（安卓 proxySummaryText：仅直连/仅代理/走后端转发
    /// + 不可用标记 + 代理地址）
    var proxySummary: String {
        let names = [1: "仅直连", 2: "仅代理", 3: "走后端转发"]
        var m = names[proxyMode] ?? "走后端转发"
        if proxyMode == 3 && !canUseBackendForward { m += " · 当前账号不可用" }
        return proxyAddress.isEmpty ? m : "\(m) · \(proxyAddress)"
    }
    /// 本机合并成品只看当前源（旧存档无源标记按公开处理）
    func localDownloadsInCurrentSite() -> [LocalDownload] {
        Self.loadLocalDownloads().filter { entry in
            let src = entry.source ?? "hongguo"
            if source == "hongguo" { return src == "hongguo" }
            return src == "huangguo" && (entry.site ?? "") == source
        }
    }

    // MARK: 取流（红果本地优先；私密按三态：直连/代理端侧、转发后端）
    /// forDownload 时不走本地直链：本地流是 CENC 加密分段，下载落盘需要后端
    /// 转好的明文流（与安卓下载走后端任务同口径）。
    func streamURL(item: Item, episode: Episode, album: Bool,
                   forDownload: Bool = false) async throws -> URL {
        let urls = try await streamURLs(item: item, episode: episode,
                                        album: album,
                                        forDownload: forDownload)
        guard let first = urls.first else {
            throw APIError(message: "播放地址无效")
        }
        return first
    }

    /// 一集的播放计划：urls 首选在前、立即起播；more 是懒回退，
    /// 播放器 item failed 且 urls 耗尽时才调用备其余候选/后端。
    /// 277 是最多 3 个本地候选串行 prepare 完才起播（每候选 256KB
    /// 探针+验可播），首候选明明可播也要陪跑后面两个——起播慢主因。
    struct StreamPlan {
        var urls: [URL]
        var more: (@MainActor () async -> [URL])? = nil
    }

    // 预取缓存（详情页打开/切集后备起播集，安卓 standby 同义）：
    // 取流地址有时效，150s 过期作废重取（安卓 standbyPreparedAt 同值）。
    private var streamPrefetch:
        [String: (task: Task<StreamPlan?, Never>, at: Date)] = [:]
    private var streamPrefetchOrder: [String] = []

    private func streamKey(item: Item, episode: Episode,
                           album: Bool) -> String {
        "\(source)|\(item.id)|\(episode.number)|\(episode.vid)"
            + "|\(album)|\(quality)|\(localFirst)"
    }

    /// 预取一集的播放计划：取流+首候选 prepare 提前做完，点播放
    /// 直接消费。只预取红果本地优先（后端优先首选只是拼 URL、本地
    /// 候选本就懒备，预取无收益）；投机取流不毒化冷却/身份，无本地
    /// 成功不缓存、真播放时重走全链。
    func prefetchStream(item: Item, episode: Episode, album: Bool) {
        guard source == "hongguo", localFirst,
              Self.isNumericVid(episode.vid) else { return }
        let key = streamKey(item: item, episode: episode, album: album)
        if let existing = streamPrefetch[key],
           Date().timeIntervalSince(existing.at) < 150 { return }
        streamPrefetch[key]?.task.cancel()
        let task = Task<StreamPlan?, Never> { [weak self] in
            guard let self else { return nil }
            let plan = try? await self.streamPlan(
                item: item, episode: episode, album: album,
                speculative: true, consumePrefetch: false)
            guard let plan,
                  plan.urls.first?.scheme == HongguoStreamLoader.scheme
            else { return nil }
            return plan
        }
        streamPrefetch[key] = (task, Date())
        streamPrefetchOrder.removeAll { $0 == key }
        streamPrefetchOrder.append(key)
        while streamPrefetchOrder.count > 4 {
            let old = streamPrefetchOrder.removeFirst()
            streamPrefetch[old]?.task.cancel()
            streamPrefetch.removeValue(forKey: old)
        }
    }

    /// 懒回退备本地候选：取流+逐个 prepare 验可播，最多 3 个
    /// （277 候选回退正确性不变，只是挪到真失败时才做）。
    private static func prepareLocalFallback(vid: String, album: Bool,
                                             quality: String) async -> [URL] {
        guard isNumericVid(vid) else { return [] }
        var urls: [URL] = []
        let candidates = await HongguoLocal.playCandidates(
            vid: vid, album: album, quality: quality)
        for stream in candidates {
            if urls.count >= 3 { break }
            if let url = try? await HongguoStreamLoader.prepare(
                stream: stream) {
                urls.append(url)
            }
        }
        return urls
    }

    func streamURLs(item: Item, episode: Episode, album: Bool,
                    forDownload: Bool = false) async throws -> [URL] {
        try await streamPlan(item: item, episode: episode, album: album,
                             forDownload: forDownload).urls
    }

    /// 播放计划：本地优先=首个 prepare 成功的本地候选立即起播，
    /// 其余候选+后端懒备（顺序仍本地候选在前、后端垫底）；后端
    /// 优先=后端地址立即起播，本地取流+prepare 全懒备（277 后端
    /// 优先也要陪跑 3 个本地 prepare）。私密源单地址无回退。
    func streamPlan(item: Item, episode: Episode, album: Bool,
                    forDownload: Bool = false,
                    speculative: Bool = false,
                    consumePrefetch: Bool = true) async throws -> StreamPlan {
        if source == "hongguo", !forDownload, consumePrefetch {
            let key = streamKey(item: item, episode: episode, album: album)
            if let entry = streamPrefetch[key] {
                streamPrefetch.removeValue(forKey: key)
                streamPrefetchOrder.removeAll { $0 == key }
                if Date().timeIntervalSince(entry.at) < 150,
                   let plan = await entry.task.value {
                    return plan
                }
                entry.task.cancel()
            }
        }
        if source == "hongguo" {
            // vid 非数字（网页预览令牌）/为空：先走全集链补真 vid，
            // 绝不把预览令牌送去取流（上游报「分集编号无效」）。
            var vid = Self.isNumericVid(episode.vid) ? episode.vid : ""
            var isAlbum = album
            if vid.isEmpty, let local = await HongguoLocal.detail(seriesId: item.id),
               episode.number >= 1, episode.number <= local.vids.count,
               Self.isNumericVid(local.vids[episode.number - 1]) {
                isAlbum = local.album
                vid = local.vids[episode.number - 1]
            }
            var q: [String] = []
            if !vid.isEmpty { q.append("vid=\(vid)") }
            q.append("series=\(item.id)")
            if !item.title.isEmpty {
                q.append("title=\(item.title.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? "")")
            }
            q.append("episode=\(episode.number)")
            if isAlbum { q.append("album=1") }
            q.append("quality=\(quality)")
            let backendURL = URL(
                string: "\(backend)/api/web/hongguo/stream?\(q.joined(separator: "&"))")
            if forDownload {
                guard let backendURL else {
                    throw APIError(message: "播放地址无效")
                }
                return StreamPlan(urls: [backendURL])
            }
            if !localFirst, let backendURL {
                let quality = self.quality
                return StreamPlan(urls: [backendURL], more: {
                    await Self.prepareLocalFallback(
                        vid: vid, album: isAlbum, quality: quality)
                })
            }
            var candidates: [HGStream] = []
            if !vid.isEmpty {
                candidates = await HongguoLocal.playCandidates(
                    vid: vid, album: isAlbum, quality: quality,
                    speculative: speculative)
            }
            var firstURL: URL? = nil
            var rest: [HGStream] = []
            for stream in candidates {
                if firstURL != nil {
                    if rest.count < 2 { rest.append(stream) }
                    continue
                }
                if let url = try? await HongguoStreamLoader.prepare(
                    stream: stream) {
                    firstURL = url
                }
            }
            guard let firstURL else {
                // 本地候选全军覆没（或取流全空）：后端垫底，无懒回退
                guard let backendURL else {
                    throw APIError(
                        message: "本地取流失败：\(HongguoLocal.lastMode)")
                }
                return StreamPlan(urls: [backendURL])
            }
            let restCandidates = rest
            return StreamPlan(urls: [firstURL], more: {
                var urls: [URL] = []
                for stream in restCandidates {
                    if let url = try? await HongguoStreamLoader.prepare(
                        stream: stream) {
                        urls.append(url)
                    }
                }
                if let backendURL { urls.append(backendURL) }
                return urls
            })
        }
        let site = privateSite(for: item)
        if privateNetMode != 3 {
            // 直连/代理：端侧取流 + 本机网关代取分片（Referer/Cookie/代理出口），
            // 后端一个字节不参与，关后端照常播。本机下载同样走网关地址。
            let stream = try await PrivateLocal.episode(
                site: site, id: item.id, number: episode.number,
                net: privateNetConfig)
            guard let url = PrivateStreamLoader.prepare(
                stream: stream, config: privateNetConfig) else {
                throw APIError(message: "播放地址无效")
            }
            return StreamPlan(urls: [url])
        }
        // 后端转发（仅管理员/特权组，privateNetMode 已门控）：net=3 后端令牌流
        let d = try await request("/api/sources/\(site)/episode?id=\(item.id)&episode=\(episode.number)&net=3",
                                  timeout: 45)
        var s = d.str("source")
        if s.isEmpty { throw APIError(message: "后端没有返回播放地址") }
        if s.hasPrefix("/") { s = backend + s }
        guard let url = URL(string: s) else { throw APIError(message: "播放地址无效") }
        return StreamPlan(urls: [url])
    }

    // MARK: 片单（历史/收藏，多端同步）
    /// 与安卓 AccountService.merge 同规则逐条合并（issue #37）：
    /// bookmarks 按 addedAt、history 按 updatedAt 取新，墓碑时间 >= 条目时间则删。
    /// 以前 iOS 是远端整包覆盖本地、本地整包 PUT 冲远端：离线新记录被覆盖消失、
    /// 删掉的收藏被安卓复活、旧包把别的设备新记录冲掉。
    static func mergeLibrary(local: JSONDict, remote: JSONDict) -> JSONDict {
        func mergeGroup(_ liveKey: String, _ deleteKey: String, _ ts: String,
                        local: JSONDict, remote: JSONDict) -> (JSONDict, JSONDict) {
            let localLive = local.dict(liveKey), remoteLive = remote.dict(liveKey)
            let localDel = local.dict(deleteKey), remoteDel = remote.dict(deleteKey)
            var live: JSONDict = [:], deleted: JSONDict = [:]
            let ids = Set(localLive.keys).union(remoteLive.keys)
            for id in ids {
                let left = localLive[id] as? JSONDict
                let right = remoteLive[id] as? JSONDict
                let newest: JSONDict?
                if let left, let right {
                    newest = left.dbl(ts) > right.dbl(ts) ? left : right
                } else {
                    newest = left ?? right
                }
                guard let newest else { continue }
                let liveAt = newest.dbl(ts)
                let site = newest.str("site")
                let stampKey = site.isEmpty ? id : "\(site)|\(id)"
                let deletedAt = max(localDel.dbl(id), remoteDel.dbl(id),
                                    localDel.dbl(stampKey), remoteDel.dbl(stampKey))
                if deletedAt > 0 && deletedAt >= liveAt {
                    deleted[stampKey] = deletedAt
                } else {
                    live[id] = newest
                }
            }
            // 只剩墓碑、两边都没有条目的删除记录原样保留，防旧设备把删掉的带回来
            for (k, v) in localDel where deleted[k] == nil && live[k] == nil {
                deleted[k] = v
            }
            for (k, v) in remoteDel where deleted[k] == nil && live[k] == nil {
                if (deleted[k] as? NSNumber)?.doubleValue ?? 0 < (v as? NSNumber)?.doubleValue ?? 0 {
                    deleted[k] = v
                }
            }
            return (live, deleted)
        }
        var out: JSONDict = [:]
        let (bookmarks, bookmarkDeleted) = mergeGroup("bookmarks", "bookmarkDeleted", "addedAt", local: local, remote: remote)
        // history 为空时兼容桌面旧 progress 字段并入合并，合并后不再写回 progress
        var localH = local, remoteH = remote
        if localH.dict("history").isEmpty { localH["history"] = local.dict("progress") }
        if remoteH.dict("history").isEmpty { remoteH["history"] = remote.dict("progress") }
        let (history, historyDeleted) = mergeGroup("history", "historyDeleted", "updatedAt", local: localH, remote: remoteH)
        out["bookmarks"] = bookmarks
        out["bookmarkDeleted"] = bookmarkDeleted
        out["history"] = history
        out["historyDeleted"] = historyDeleted
        return out
    }
    func refreshLibrary(_ src: String) async {
        // 先用本机缓存兜底（关后端冷启动历史/收藏照常显示）
        if library[src] == nil, let cached = cachedLibrary(src) {
            library[src] = cached
        }
        if let d = try? await request("/api/library?source=\(src)", timeout: 8) {
            let merged = Self.mergeLibrary(local: library[src] ?? [:],
                                           remote: d.dict("payload"))
            library[src] = merged
            cacheLibrary(src)
            // 本地有远端没有的新记录（离线攒的）合并后推回去，别只拉不推
            _ = try? await request("/api/library", method: "PUT",
                                   body: ["source": src, "payload": merged],
                                   timeout: 8)
        } else if library[src] == nil {
            library[src] = [:]
        }
        objectWillChange.send()
    }
    func saveLibrary(_ src: String) async {
        cacheLibrary(src)
        _ = try? await request("/api/library", method: "PUT",
                               body: ["source": src, "payload": library[src] ?? [:]],
                               timeout: 8)
    }
    private func cacheLibrary(_ src: String) {
        if let data = try? JSONSerialization.data(
            withJSONObject: library[src] ?? [:]) {
            UserDefaults.standard.set(data, forKey: "library-\(user?.id ?? "")-\(src)")
        }
    }
    private func cachedLibrary(_ src: String) -> JSONDict? {
        guard let data = UserDefaults.standard.data(forKey: "library-\(user?.id ?? "")-\(src)"),
              let dict = (try? JSONSerialization.jsonObject(with: data)) as? JSONDict
        else { return nil }
        return dict
    }
    func bookmarks(_ src: String) -> [Item] {
        let b = (library[src] ?? [:]).dict("bookmarks")
        return b.values.compactMap { $0 as? JSONDict }
            .filter { inSite($0, src: src) }
            .sorted { $0.dbl("updatedAt") > $1.dbl("updatedAt") }
            .map { Item($0, site: $0.str("site")) }
    }
    func historyItems(_ src: String) -> [(item: Item, progress: ProgressInfo)] {
        let p = library[src] ?? [:]
        var h = p.dict("history")
        if h.isEmpty { h = p.dict("progress") }
        return h.values.compactMap { $0 as? JSONDict }
            .filter { inSite($0, src: src) }
            .sorted { $0.dbl("updatedAt") > $1.dbl("updatedAt") }
            .map { (Item($0, site: $0.str("site")), ProgressInfo($0)) }
    }
    func isBookmarked(_ id: String) -> Bool {
        guard let entry = (library[libSource] ?? [:]).dict("bookmarks")[id]
                as? JSONDict else { return false }
        return inCurrentSite(entry)
    }
    func toggleBookmark(_ item: Item) async -> Bool {
        let src = libSource
        await refreshLibrary(src)
        var p = library[src] ?? [:]
        var b = p.dict("bookmarks")
        let on: Bool
        // 同 id 撞上别的源的收藏不算本源已收藏（五源 id 会撞），
        // 只有本源条目才走取消；覆盖写入时 site 记当前源。
        if let existing = b[item.id] as? JSONDict, inCurrentSite(existing) {
            b.removeValue(forKey: item.id); on = false
            // 写墓碑：不写的话安卓端本地还留着，下次合并又复活（issue #37）
            var del = p.dict("bookmarkDeleted")
            let site = existing.str("site")
            del[site.isEmpty ? item.id : "\(site)|\(item.id)"] =
                Date().timeIntervalSince1970 * 1000
            p["bookmarkDeleted"] = del
        } else {
            let now = Date().timeIntervalSince1970 * 1000
            var entry: JSONDict = ["id": item.id, "title": item.title,
                          "cover": Self.normalizeCover(item.cover),
                          "description": item.description,
                          "site": source == "hongguo" ? "" : privateSite(for: item),
                          "ledger": 2,
                          "addedAt": now, "updatedAt": now]
            // 374 预约收藏：未上线带排期进我的收藏
            if item.upcoming || item.schedulePublishTime > 0 {
                entry["upcoming"] = true
            }
            if item.schedulePublishTime > 0 {
                entry["schedulePublishTime"] = item.schedulePublishTime
            }
            if !item.episodeLabel.isEmpty {
                entry["episodeLabel"] = item.episodeLabel
            }
            b[item.id] = entry
            on = true
        }
        p["bookmarks"] = b
        library[src] = p
        await saveLibrary(src)
        objectWillChange.send()
        return on
    }
    func progressOf(_ id: String) -> ProgressInfo? {
        let p = library[libSource] ?? [:]
        var h = p.dict("history")
        if h.isEmpty { h = p.dict("progress") }
        guard let d = h[id] as? JSONDict, inCurrentSite(d) else { return nil }
        return ProgressInfo(d)
    }
    func recordProgress(item: Item, episode: Int, positionMs: Double,
                        durationMs: Double, episodeCount: Int,
                        force: Bool = false) async {
        let src = libSource
        // issue #42：整包 pull→合并→push 不能跟着 8 秒节拍走（后端全量重写
        // JSON、多设备易冲突）。本地缓存每次都落，云端节流 30 秒，
        // 暂停/停止/切集 force 补同步；关机最多丢 30 秒云端进度。
        let due = force || Date().timeIntervalSince(lastProgressSyncAt) >= 30
        if due {
            lastProgressSyncAt = Date()
            // 写前先合并拉取：拿旧内存包整包 PUT 会冲掉别的设备新记录（issue #37）
            await refreshLibrary(src)
        }
        var p = library[src] ?? [:]
        var h = p.dict("history")
        if h.isEmpty { h = p.dict("progress") }
        // 同 id 别的源的进度不继承（封面/集数会串），从空白条目写起
        var prev: JSONDict = [:]
        if let existing = h[item.id] as? JSONDict, inCurrentSite(existing) {
            prev = existing
        }
        let now = Date().timeIntervalSince1970 * 1000
        prev["id"] = item.id
        prev["title"] = item.title
        if !item.cover.isEmpty { prev["cover"] = Self.normalizeCover(item.cover) }
        prev["site"] = source == "hongguo" ? "" : privateSite(for: item)
        prev["ledger"] = 2
        prev["episode"] = episode
        prev["position"] = positionMs
        prev["duration"] = durationMs
        if episodeCount > 0 { prev["episodeCount"] = episodeCount }
        prev["completed"] = durationMs > 0 && positionMs / durationMs > 0.95
            && episodeCount > 0 && episode >= episodeCount
        prev["updatedAt"] = now
        prev["ts"] = now
        h[item.id] = prev
        p["history"] = h
        p.removeValue(forKey: "progress")
        library[src] = p
        if due {
            await saveLibrary(src)
        } else {
            cacheLibrary(src)
        }
    }
    func clearLibrary(favorites: Bool) async {
        // 只清当前源的条目，别的私密源历史/收藏原样保留（按源隔离）
        let src = libSource
        await refreshLibrary(src)
        var p = library[src] ?? [:]
        func cleared(_ dict: JSONDict) -> JSONDict {
            dict.filter { _, v in
                guard let entry = v as? JSONDict else { return true }
                return !inCurrentSite(entry)
            }
        }
        // 清空写墓碑：只置空的话安卓合并会把清掉的整批复活（issue #37）
        let now = Date().timeIntervalSince1970 * 1000
        func stampCleared(_ dict: JSONDict, into del: inout JSONDict) {
            for (id, v) in dict {
                guard let entry = v as? JSONDict, inCurrentSite(entry) else { continue }
                let site = entry.str("site")
                del[site.isEmpty ? id : "\(site)|\(id)"] = now
            }
        }
        if favorites {
            var del = p.dict("bookmarkDeleted")
            stampCleared(p.dict("bookmarks"), into: &del)
            p["bookmarkDeleted"] = del
            p["bookmarks"] = cleared(p.dict("bookmarks"))
        } else {
            var del = p.dict("historyDeleted")
            stampCleared(p.dict("history"), into: &del)
            stampCleared(p.dict("progress"), into: &del)
            p["historyDeleted"] = del
            p["history"] = cleared(p.dict("history"))
            p.removeValue(forKey: "progress")
        }
        library[src] = p
        await saveLibrary(src)
        objectWillChange.send()
    }

    // MARK: 预约
    // 370 本地化：预约表仍账号级存后端四端同步，但排期刷新/上线检测
    // 本机做——打开/回前台/进预约页时距上次核对（scheduleCheckedAt）
    // >6h 先本地 multi-detail 刷新排期，到点本地查分集确认上线；
    // 后端 check 只作补充（私密源/换 id 标题命中）。确认制不变：
    // 气泡展示后 ack 写 notifiedAt，确认前每次 check 都重复提醒。
    private var reservationReconciling = false

    private func cacheReservations() {
        let rows: [JSONDict] = reservations.map { r in
            ["id": r.item.id, "source": r.source, "title": r.item.title,
             "cover": r.item.cover, "addedAt": r.addedAt,
             "notifiedAt": r.notifiedAt, "availableAt": r.availableAt,
             "seasonIndex": r.seasonIndex, "albumId": r.albumId,
             "episodeLabel": r.episodeLabel,
             "schedulePublishTime": r.schedulePublishTime,
             "subInfo": r.subInfo, "subscribeNum": r.subscribeNum,
             "scheduleCheckedAt": r.scheduleCheckedAt,
             "downloadStatus": r.downloadStatus,
             "downloadError": r.downloadError]
        }
        if let data = try? JSONSerialization.data(withJSONObject: rows) {
            UserDefaults.standard.set(data, forKey: "reservations-cache")
        }
    }
    func loadReservations() async {
        if reservations.isEmpty, let data = UserDefaults.standard.data(forKey: "reservations-cache"),
           let raw = (try? JSONSerialization.jsonObject(with: data)) as? [Any] {
            reservations = raw.compactMap { $0 as? JSONDict }.map(ReservationInfo.init)
                .filter { !$0.item.id.isEmpty }
                .sorted { $0.addedAt > $1.addedAt }
            reservedKeys = Set(reservations.map { $0.id })
        }
        if let d = try? await request("/api/reservations", timeout: 8) {
            var fresh = d.arr("items").map(ReservationInfo.init)
                .filter { !$0.item.id.isEmpty }
            // 本机核对可能比后端新（回写失败过）：checkedAt/availableAt/
            // notifiedAt 取新者，别让后端旧表冲掉本地已确认的结果
            let local = Dictionary(reservations.map { ($0.id, $0) },
                                   uniquingKeysWith: { a, _ in a })
            for i in fresh.indices {
                guard let old = local[fresh[i].id] else { continue }
                if old.scheduleCheckedAt > fresh[i].scheduleCheckedAt {
                    if old.schedulePublishTime > 0 {
                        fresh[i].schedulePublishTime = old.schedulePublishTime
                        fresh[i].item.schedulePublishTime = old.schedulePublishTime
                    }
                    if !old.subInfo.isEmpty {
                        fresh[i].subInfo = old.subInfo
                        fresh[i].item.subInfo = old.subInfo
                    }
                    if old.subscribeNum > 0 {
                        fresh[i].subscribeNum = old.subscribeNum
                        fresh[i].item.subscribeNum = old.subscribeNum
                    }
                    fresh[i].scheduleCheckedAt = old.scheduleCheckedAt
                }
                if old.availableAt > 0, fresh[i].availableAt == 0 {
                    fresh[i].availableAt = old.availableAt
                }
                if old.notifiedAt > 0, fresh[i].notifiedAt == 0 {
                    fresh[i].notifiedAt = old.notifiedAt
                }
            }
            reservations = fresh.sorted { $0.addedAt > $1.addedAt }
            reservedKeys = Set(reservations.map { $0.id })
            cacheReservations()
        }
        await reconcileReservations()
    }
    /// 本地核对一轮（单飞）：过期排期 multi-detail 刷新 + 到点查分集。
    /// 无待核对项直接返回，不打上游。结果回写后端透传合并。
    func reconcileReservations() async {
        if reservationReconciling { return }
        let now = Date().timeIntervalSince1970 * 1000
        let recheck: Double = 3 * 24 * 3600 * 1000
        let pending = reservations.indices.filter {
            reservations[$0].source == "hongguo"
                && !reservations[$0].isAvailable
        }
        if pending.isEmpty {
            // 375 已上线但预约下载还 pending：通知后端立即下发（幂等）
            for r in reservations where r.isAvailable && r.downloadStatus == "pending" {
                _ = try? await request("/api/reservations/available",
                    method: "POST",
                    body: ["id": r.item.id, "source": r.source], timeout: 15)
            }
            return
        }
        reservationReconciling = true
        defer { reservationReconciling = false }
        var changed: Set<String> = []
        // 1) 核对过期且未到点：multi-detail 批量刷新排期
        let needSchedule = pending.filter { i in
            let r = reservations[i]
            return now - r.scheduleCheckedAt > recheck
        }
        if !needSchedule.isEmpty {
            let info = await HongguoLocal.scheduleInfo(
                needSchedule.map { reservations[$0].item.id })
            for i in needSchedule {
                // await 期间列表可能被取消/重拉，下标先验 id 再写
                guard reservations.indices.contains(i) else { continue }
                let id = reservations[i].item.id
                // 没回这条不推进 checkedAt，下次打开再试
                guard let got = info[id] else { continue }
                reservations[i].scheduleCheckedAt = now
                if got.time > 0 {
                    reservations[i].schedulePublishTime = got.time
                    reservations[i].item.schedulePublishTime = got.time
                }
                if !got.info.isEmpty {
                    reservations[i].subInfo = got.info
                    reservations[i].item.subInfo = got.info
                }
                if got.num > 0 {
                    reservations[i].subscribeNum = got.num
                    reservations[i].item.subscribeNum = got.num
                }
                changed.insert(reservations[i].id)
            }
        }
        // 2) 到点（排期已过且上次核对在排期之前，或核对已过期）/
        //    排期未知且核对过期 → 本地查分集确认（现有本地详情通道，
        //    有数字 vid 才算真上线，预览令牌不算）
        for i in pending {
            let r = reservations[i]
            if r.isAvailable { continue }
            let due: Bool
            if r.schedulePublishTime > 0 {
                due = r.schedulePublishTime <= now
                    && (r.scheduleCheckedAt < r.schedulePublishTime
                        || (r.scheduleCheckedAt < r.schedulePublishTime + 5 * 60 * 1000
                            && now >= r.scheduleCheckedAt + 5 * 60 * 1000)
                        || now - r.scheduleCheckedAt > recheck)
            } else {
                due = now - r.scheduleCheckedAt > recheck
            }
            guard due else { continue }
            let detail = await HongguoLocal.detail(seriesId: r.item.id)
            guard reservations.indices.contains(i),
                  reservations[i].id == r.id else { continue }
            let hasEpisodes = (detail?.vids ?? []).contains {
                Self.isNumericVid($0)
            }
            reservations[i].scheduleCheckedAt =
                Date().timeIntervalSince1970 * 1000
            if hasEpisodes, reservations[i].availableAt == 0 {
                reservations[i].availableAt =
                    Date().timeIntervalSince1970 * 1000
            }
            changed.insert(reservations[i].id)
        }
        // 375 本地检测联动：已上线且挂着预约下载，通知后端立即下发
        // 并取消该剧每小时检测（后端幂等，重复通知不重复下发）
        for r in reservations where r.isAvailable && r.downloadStatus == "pending" {
            _ = try? await request("/api/reservations/available",
                method: "POST",
                body: ["id": r.item.id, "source": r.source], timeout: 15)
        }
        if changed.isEmpty { return }
        cacheReservations()
        for r in reservations where changed.contains(r.id) {
            _ = try? await request("/api/reservations", method: "POST",
                body: ["id": r.item.id, "source": r.source,
                       "title": r.item.title, "cover": r.item.cover,
                       "seasonIndex": r.seasonIndex,
                       "albumId": r.albumId,
                       "episodeLabel": r.episodeLabel,
                       "schedulePublishTime": r.schedulePublishTime,
                       "subInfo": r.subInfo,
                       "subscribeNum": r.subscribeNum,
                       "scheduleCheckedAt": r.scheduleCheckedAt,
                       "availableAt": r.availableAt],
                timeout: 10)
        }
    }
    /// 「我的预约」只显示当前源那一份，和历史/收藏同口径
    func reservationItems(_ src: String) -> [ReservationInfo] {
        reservations.filter { $0.source == src }
    }
    func isReserved(_ item: Item) -> Bool { reservedKeys.contains(libSource + "|" + item.id) }
    func toggleReservation(_ item: Item) async throws -> Bool {
        let src = libSource
        if isReserved(item) {
            _ = try await request("/api/reservations?id=\(item.id)&source=\(src)", method: "DELETE")
            reservedKeys.remove(src + "|" + item.id)
            reservations.removeAll { $0.id == src + "|" + item.id }
            cacheReservations()
            return false
        }
        // 季号字段取不到就抠标题「第N季」；集数标签取不到且 badge 是集数
        // 文案（全N集/更新至N集）就用 badge，再取不到传 0/空
        let seasonIndex = item.seasonIndex > 0 ? item.seasonIndex
            : (SeriesSort.titleSeason(item.title)?.season ?? 0)
        let episodeLabel = !item.episodeLabel.isEmpty ? item.episodeLabel
            : (item.badge.contains("集") ? item.badge : "")
        let checkedAt = Date().timeIntervalSince1970 * 1000
        _ = try await request("/api/reservations", method: "POST",
                              body: ["id": item.id, "source": src,
                                     "title": item.title, "cover": item.cover,
                                     "seasonIndex": seasonIndex,
                                     "albumId": item.albumId,
                                     "episodeLabel": episodeLabel,
                                     "schedulePublishTime": item.schedulePublishTime,
                                     "subInfo": item.subInfo,
                                     "subscribeNum": item.subscribeNum,
                                     "scheduleCheckedAt": checkedAt])
        reservedKeys.insert(src + "|" + item.id)
        reservations.removeAll { $0.id == src + "|" + item.id }
        var stored = Item(id: item.id, title: item.title, cover: item.cover)
        stored.seasonIndex = seasonIndex
        stored.albumId = item.albumId
        stored.episodeLabel = episodeLabel
        stored.schedulePublishTime = item.schedulePublishTime
        stored.subInfo = item.subInfo
        stored.subscribeNum = item.subscribeNum
        reservations.insert(
            ReservationInfo(item: stored, source: src,
                            addedAt: Date().timeIntervalSince1970 * 1000,
                            scheduleCheckedAt: checkedAt),
            at: 0)
        cacheReservations()
        return true
    }
    /// 「我的预约」列表里取消：按条目自己的 source 删（不假设当前源）
    func cancelReservation(_ entry: ReservationInfo) async throws {
        _ = try await request(
            "/api/reservations?id=\(entry.item.id)&source=\(entry.source)",
            method: "DELETE")
        reservedKeys.remove(entry.id)
        reservations.removeAll { $0.id == entry.id }
        cacheReservations()
    }

    // MARK: 下载（后端任务 + 拉回本地离线）
    func dispatchDownload(item: Item, episodes: [Int]) async throws -> String {
        let d = try await request("/api/download/dispatch", method: "POST", body: [
            "source": libSource, "title": item.title, "seriesId": item.id,
            "site": source == "hongguo" ? "" : privateSite(for: item),
            "cover": item.cover, "episodes": episodes,
            "target": ["kind": "nas"],
        ], timeout: 45)
        return d.str("message").isEmpty ? "下载任务已创建" : d.str("message")
    }
    func downloadTasks() async throws -> [DownloadTaskInfo] {
        // 只看当前源：公开不串私密任务，私密五源互不串（封面域名兜底推断）
        let d = try await request("/api/download/tasks")
        return d.arr("tasks").map(DownloadTaskInfo.init)
            .filter { downloadInCurrentSite($0) }
    }
    /// 跨设备/NAS 任务分集真实存在集号（未合并也能逐集播，安卓 open-nas-player 同口径）
    func downloadTaskEpisodeNumbers(_ id: String) async -> [Int] {
        guard let d = try? await request("/api/download/tasks/\(id)/episodes")
        else { return [] }
        return d.arr("episodes")
            .filter { $0.bool("exists") }
            .map { $0.int("index") }.filter { $0 > 0 }.sorted()
    }
    func downloadFileURL(taskId: String, index: Int) -> URL? {
        URL(string: "\(backend)/api/download/files/\(taskId)/\(index)")
    }
    func mergeTask(_ id: String) async throws {
        _ = try await request("/api/download/merge", method: "POST", body: ["id": id])
    }
    func retryFailedTask(_ id: String) async throws {
        _ = try await request("/api/download/retry-failed", method: "POST",
                              body: ["id": id])
    }
    func cancelReservationDownload(seriesId: String, source: String) async throws {
        _ = try await request(
            "/api/reservations/download?id=\(seriesId)&source=\(source)",
            method: "DELETE")
    }
    func deleteTask(_ id: String) async throws {
        _ = try await request("/api/download/tasks/\(id)", method: "DELETE")
    }
    // 合并产物拉回本机 Documents/Downloads，离线 AVPlayer 播放
    func pullMergedToLocal(_ task: DownloadTaskInfo,
                           progress: @escaping (Double) -> Void) async throws -> LocalDownload {
        guard let url = URL(string: "\(backend)/api/download/files/\(task.id)/0") else {
            throw APIError(message: "下载地址无效")
        }
        var req = URLRequest(url: url, timeoutInterval: 3600)
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let (tmp, resp) = try await URLSession.shared.download(for: req)
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else {
            throw APIError(message: "文件不存在或还没合并好", status: status)
        }
        progress(1)
        let dir = Self.localDownloadsDir()
        let fileName = "\(task.id).mp4"
        let dest = dir.appendingPathComponent(fileName)
        try? FileManager.default.removeItem(at: dest)
        try FileManager.default.moveItem(at: tmp, to: dest)
        var list = Self.loadLocalDownloads()
        list.removeAll { $0.id == task.id }
        let entry = LocalDownload(id: task.id, title: task.title, fileName: fileName,
                                  addedAt: Date().timeIntervalSince1970,
                                  source: task.source.isEmpty ? libSource : task.source,
                                  site: task.site.isEmpty
                                      ? (source == "hongguo" ? "" : source)
                                      : task.site,
                                  cover: task.cover, seriesId: task.seriesId)
        list.insert(entry, at: 0)
        Self.saveLocalDownloads(list)
        return entry
    }
    static func localDownloadsDir() -> URL {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let dir = docs.appendingPathComponent("Downloads", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }
    static func loadLocalDownloads() -> [LocalDownload] {
        guard let data = UserDefaults.standard.data(forKey: "localDownloads"),
              let list = try? JSONDecoder().decode([LocalDownload].self, from: data)
        else { return [] }
        return list.filter {
            FileManager.default.fileExists(
                atPath: localDownloadsDir().appendingPathComponent($0.fileName).path)
        }
    }
    static func saveLocalDownloads(_ list: [LocalDownload]) {
        if let data = try? JSONEncoder().encode(list) {
            UserDefaults.standard.set(data, forKey: "localDownloads")
        }
    }
    static func deleteLocalDownload(_ entry: LocalDownload) {
        try? FileManager.default.removeItem(
            at: localDownloadsDir().appendingPathComponent(entry.fileName))
        saveLocalDownloads(loadLocalDownloads().filter { $0.id != entry.id })
    }

    // MARK: 代理三态 / 搜索历史 / 预约提醒 / 头像 / 本机二维码登录
    func setProxy(mode: Int, address: String) {
        let wanted = min(max(mode, 1), 3)
        let nextMode: Int
        if wanted == 3 && !canUseBackendForward {
            showToast("走后端转发仅管理员与特权组可用，请联系管理员开通")
            nextMode = 1
        } else {
            nextMode = wanted
        }
        let nextAddress = address.trimmingCharacters(in: .whitespaces)
        let changed = nextMode != proxyMode || nextAddress != proxyAddress
        proxyMode = nextMode
        proxyAddress = nextAddress
        UserDefaults.standard.set(proxyMode, forKey: "huangguoMode")
        UserDefaults.standard.set(proxyAddress, forKey: "huangguoProxy")
        // 切模式立即生效：清端侧缓存并通知列表页重拉，不留旧通道数据；
        // 没变化（重复保存）不触发全页重拉。
        if changed {
            sourceEpoch += 1
            PrivateCache.shared.clear()
        }
    }
    func testProxy() async -> String {
        // 本机经配置代理实测（不经后端、不限管理员）
        await PrivateNet.testProxy(address: proxyAddress)
    }
    func addSearchHistory(_ q: String) {
        let t = q.trimmingCharacters(in: .whitespaces)
        guard !t.isEmpty else { return }
        searchHistory.removeAll { $0 == t }
        searchHistory.insert(t, at: 0)
        searchHistory = Array(searchHistory.prefix(20))
        UserDefaults.standard.set(searchHistory, forKey: "searchHistory")
    }
    func removeSearchHistory(_ q: String) {
        searchHistory.removeAll { $0 == q }
        UserDefaults.standard.set(searchHistory, forKey: "searchHistory")
    }
    func clearSearchHistory() {
        searchHistory = []
        UserDefaults.standard.removeObject(forKey: "searchHistory")
    }
    func checkReservations() async {
        // 本地为主：先本地核对（排期刷新+到点查分集），已上线未确认的
        // 直接弹提醒；后端 check 只作补充（私密源/换 id 标题命中），
        // 后端不可达不影响本地提醒。确认制：气泡展示后 ack 写
        // notifiedAt，没展示就杀掉 App，下次 check 还会再提醒。
        if reservations.isEmpty { await loadReservations() }
        else { await reconcileReservations() }
        var alerted = Set(reservationAlerts.map {
            ($0.site.isEmpty ? "hongguo" : $0.site) + "|" + $0.id
        })
        for r in reservations
        where r.availableAt > 0 && r.notifiedAt == 0
            && !alerted.contains(r.id) {
            var item = r.item
            item.site = r.source
            reservationAlerts.append(item)
            alerted.insert(r.id)
        }
        guard let d = try? await request("/api/reservations/check",
                                         method: "POST", body: [:],
                                         timeout: 30) else { return }
        for raw in d.arr("available") {
            let src = raw.str("source").isEmpty
                ? "hongguo" : raw.str("source")
            let key = src + "|" + raw.str("id")
            // 后端命中的同步标到本地表（availableAt/排期），我的预约
            // 立刻显示已上线，不等下次拉表
            if let i = reservations.firstIndex(where: { $0.id == key }) {
                if reservations[i].availableAt == 0 {
                    reservations[i].availableAt = raw.dbl("availableAt") > 0
                        ? raw.dbl("availableAt")
                        : Date().timeIntervalSince1970 * 1000
                }
                let sched = ScheduleParse.from(raw)
                if reservations[i].schedulePublishTime == 0 {
                    reservations[i].schedulePublishTime =
                        raw.dbl("schedulePublishTime") > 0
                        ? raw.dbl("schedulePublishTime") : sched.time
                }
                cacheReservations()
            }
            guard !alerted.contains(key) else { continue }
            reservationAlerts.append(Item(raw, site: src))
            alerted.insert(key)
        }
    }
    /// 回前台：重拉预约表并本地核对（6h 节流在 reconcile 内），
    /// 到点上线立刻弹提醒。冷启动 afterLogin 已跑一轮，这里重复
    /// 调用靠单飞+提醒去重兜住。
    func onForeground() async {
        guard isLoggedIn else { return }
        await loadReservations()
        await checkReservations()
    }
    /// 预约气泡已展示后确认：后端写 notifiedAt，之后 check 不再回这条；
    /// 本地表同步标记，后端一时不可达也不重复弹。
    /// alert.site 在 check 处借存大源（hongguo/huangguo），空按 hongguo。
    func ackReservationAlert(_ item: Item) async {
        let src = item.site.isEmpty ? "hongguo" : item.site
        if let i = reservations.firstIndex(
            where: { $0.id == src + "|" + item.id }),
           reservations[i].notifiedAt == 0 {
            reservations[i].notifiedAt =
                Date().timeIntervalSince1970 * 1000
            cacheReservations()
        }
        _ = try? await request("/api/reservations/ack", method: "POST",
                               body: ["items": [["id": item.id,
                                                  "source": src]]],
                               timeout: 15)
    }
    func uploadAvatar(jpeg: Data) async throws {
        let d = try await request("/api/avatar", method: "POST",
                                  body: ["data": jpeg.base64EncodedString()], timeout: 20)
        user = UserInfo(d.dict("user"))
    }
    // 首页板块缓存（公开源）：冷启动先显上次内容、后台刷新替换，
    // 不再等本地目录 6 个请求全回才出首屏（安卓快照同口径，280）。
    func cachedHomeSections()
        -> (slides: [Item], recommend: [Item], newest: [Item])? {
        guard let data = UserDefaults.standard.data(forKey: "homeCache"),
              let d = (try? JSONSerialization.jsonObject(with: data))
                as? JSONDict else { return nil }
        let slides = d.arr("slides").map { Item($0) }
        let rec = d.arr("recommend").map { Item($0) }
        let newest = d.arr("newest").map { Item($0) }
        return rec.isEmpty && newest.isEmpty ? nil : (slides, rec, newest)
    }
    private func saveHomeCache(
        _ sec: (slides: [Item], recommend: [Item], newest: [Item])) {
        func dicts(_ items: [Item]) -> [JSONDict] {
            items.map { ["id": $0.id, "title": $0.title, "cover": $0.cover,
                         "description": $0.description, "badge": $0.badge,
                         "score": $0.score, "type": $0.type,
                         "episodeCount": $0.episodeCount, "tags": $0.tags,
                         "upcoming": $0.upcoming] }
        }
        let payload: JSONDict = ["slides": dicts(sec.slides),
                                 "recommend": dicts(sec.recommend),
                                 "newest": dicts(sec.newest)]
        if let data = try? JSONSerialization.data(withJSONObject: payload) {
            UserDefaults.standard.set(data, forKey: "homeCache")
        }
    }
    func homeSections() async throws -> (slides: [Item], recommend: [Item], newest: [Item]) {
        if source == "hongguo" {
            // 首页本地优先：轮播四榜+推荐分类流+漫剧榜本地出，关后端照常；
            // 本地全空才问后端（后端优先时反序）。
            if localFirst, let local = await HongguoLocal.homeSections() {
                saveHomeCache(local); return local
            }
            do {
                let d = try await request("/api/web/hongguo/home", auth: false, timeout: 30)
                let sec = (d.arr("slides").map { Item($0) },
                           d.arr("homepageRecommend").map { Item($0) },
                           d.arr("homepageNewest").map { Item($0) })
                saveHomeCache(sec); return sec
            } catch {
                if let local = await HongguoLocal.homeSections() {
                    saveHomeCache(local); return local
                }
                throw error
            }
        }
        let site = privateSite()
        if privateNetMode != 3 {
            let home = try await PrivateLocal.home(site: site, net: privateNetConfig)
            return (home.featured,
                    home.recommend.isEmpty ? home.items : home.recommend,
                    home.newest)
        }
        let d = try await request("/api/sources/\(site)/home", timeout: 30)
        let items = d.arr("items").map { Item($0, site: site) }
        let rec = d.arr("recommend").map { Item($0, site: site) }
        return (Array((rec.isEmpty ? items : rec).prefix(5)), items, rec)
    }
}
