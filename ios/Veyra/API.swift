import Foundation

// 原生 iOS 数据层：全部走自建后端 HTTP 接口（与 WebUI 同口径）。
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
    @Published var sites: [SourceSite] = []
    @Published var bootState: BootState = .checking
    @Published var kickMessage: String? = nil
    @Published var toast: String? = nil

    enum BootState { case checking, needBackend, needLogin, ready }

    // 片单原始 payload（hongguo/huangguo 两份），原样保留回写，不丢其它端字段
    var library: [String: JSONDict] = [:]
    var reservedKeys: Set<String> = []

    var isLoggedIn: Bool { !token.isEmpty && user != nil }
    var libSource: String { source == "hongguo" ? "hongguo" : "huangguo" }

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
    // 直连失败再回退后端代理；私密源封面需后端鉴权/改写，只走代理。
    func coverURLs(_ item: Item) -> [URL] {
        coverURLs(raw: item.cover, site: item.site.isEmpty
                  ? (source == "hongguo" ? "" : source) : item.site)
    }
    func coverURLs(raw: String, site: String = "") -> [URL] {
        let cover = Self.normalizeCover(raw.trimmingCharacters(in: .whitespaces))
        if cover.isEmpty || cover.hasPrefix("data:") { return [] }
        let enc = cover.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? cover
        if !site.isEmpty {
            return [URL(string: "\(backend)/api/sources/\(site)/cover?url=\(enc)")].compactMap { $0 }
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
                Store.lastVerifiedAt = now
            } catch let e as APIError where e.status == 401 || e.status == 403 {
                kick("登录已失效，已退出登录"); return
            } catch {
                kick("无法连接后端，已退出登录"); return
            }
        } else {
            // 未满七天不校验不打扰；用户信息后台补拉，失败不踢
            if let d = try? await request("/api/me", timeout: 8) {
                user = UserInfo(d.dict("user"))
            } else {
                user = UserInfo(["username": "Veyra"])
            }
        }
        bootState = .ready
        await afterLogin()
    }

    func kick(_ message: String) {
        token = ""; Store.token = ""
        user = nil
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
        Store.lastVerifiedAt = Date().timeIntervalSince1970 // 登录起算七天
        kickMessage = nil
        bootState = .ready
        Task { await afterLogin() }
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
        if let d = try? await request("/api/sources") {
            sites = d.arr("sources").map(SourceSite.init)
        }
    }
    func unlockPrivate(code: String) async throws {
        _ = try await request("/api/otp/verify", method: "POST", body: ["code": code])
        privateUnlocked = true
    }
    var rememberedPrivateSite: String {
        let v = Store.source
        return v == "hongguo" || v.isEmpty ? (sites.first?.id ?? "huangguo") : v
    }
    func switchSource(_ next: String) {
        source = next
        if next != "hongguo" { Store.source = next }
        Task { await refreshLibrary(libSource) }
    }

    func wallPage(kind: String, slug: String, page: Int) async throws -> (items: [Item], next: Int?) {
        if source == "hongguo" {
            let q = kind == "genre"
                ? "slug=\(slug.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? slug)"
                : "type=\(kind == "short" ? "short" : kind == "comic" ? "comic" : "all")"
            let d = try await request("/api/web/hongguo/category?\(q)&page=\(page)", auth: false)
            let next = d.int("nextPage")
            return (d.arr("items").map { Item($0) }, next > 0 ? next : nil)
        }
        let site = source
        if kind == "private-home" && page == 1 {
            let d = try await request("/api/sources/\(site)/home")
            var raw = d.arr("items")
            if raw.isEmpty { raw = d.arr("homepageRecommend") }
            if raw.isEmpty { raw = d.arr("featured") }
            if raw.isEmpty { raw = d.dict("recommend").arr("items") }
            let hasNext = d.dict("recommend").int("nextPage") > 0 || d.int("nextPage") > 0
            return (raw.map { Item($0, site: site) }, hasNext ? 2 : nil)
        }
        let slugEnc = slug.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? slug
        let d = try await request("/api/sources/\(site)/category?slug=\(slugEnc)&page=\(page)")
        let next = d.int("nextPage")
        return (d.arr("items").map { Item($0, site: site) }, next > 0 ? next : nil)
    }

    func tags() async -> [CategoryTag] {
        guard let d = try? await request("/api/web/hongguo/tags", auth: false) else { return [] }
        return d.arr("items").map(CategoryTag.init)
            .filter { !$0.slug.isEmpty && ($0.group == "short" || $0.group == "comic") }
    }
    func privateCategories() async -> [(id: String, name: String)] {
        guard let d = try? await request("/api/sources/\(source)/categories") else {
            return [("", "全部")]
        }
        let cats = d.arr("items").map { (id: $0.str("id"), name: $0.str("name")) }
        return cats.isEmpty ? [("", "全部")] : cats
    }

    // MARK: 搜索
    func suggest(_ q: String) async -> [Item] {
        let enc = q.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? q
        if source == "hongguo" {
            guard let d = try? await request("/api/suggest?q=\(enc)", auth: false, timeout: 8)
            else { return [] }
            return d.arr("items").map { Item($0) }
        }
        // 私密源无轻量联想接口，用源搜索第一页作联想（与手机端同策略）
        guard let d = try? await request("/api/sources/\(source)/search?q=\(enc)&page=1", timeout: 15)
        else { return [] }
        return Array(d.arr("items").prefix(8)).map { Item($0, site: source) }
    }
    func search(_ q: String) async throws -> [Item] {
        let enc = q.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? q
        if source == "hongguo" {
            let d = try await request("/api/web/hongguo/search?q=\(enc)",
                                      auth: false, timeout: 60)
            return SeriesSort.sorted(d.arr("items").map { Item($0) })
        }
        let d = try await request("/api/sources/\(source)/search?q=\(enc)&page=1", timeout: 60)
        return SeriesSort.sorted(d.arr("items").map { Item($0, site: source) })
    }

    // MARK: 详情 / 演员 / 相关
    struct DetailData {
        var item: Item
        var episodes: [Episode]
        var album: Bool
        var unavailable: Bool
    }
    func detail(_ item: Item) async throws -> DetailData {
        if source == "hongguo" {
            // 本地优先：先本地签名直连拿分集，拿不到再回退后端（关后端也能进详情）。
            if localFirst, let local = await HongguoLocal.detail(seriesId: item.id) {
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
            let d = try await request("/api/web/hongguo/detail?id=\(item.id)",
                                      auth: false, timeout: 45)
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
            return DetailData(item: it, episodes: eps,
                              album: d.bool("album"),
                              unavailable: d.bool("unavailable") && eps.isEmpty)
        }
        let d = try await request("/api/sources/\(source)/detail?id=\(item.id)", timeout: 45)
        var it = item
        if !d.str("title").isEmpty { it.title = d.str("title") }
        if !d.str("cover").isEmpty { it.cover = d.str("cover") }
        if !d.str("description").isEmpty { it.description = d.str("description") }
        if !d.str("episodeLabel").isEmpty { it.badge = d.str("episodeLabel") }
        let eps = d.arr("episodes").map { Episode(number: $0.int("number"), vid: "") }
            .filter { $0.number > 0 }
        return DetailData(item: it, episodes: eps, album: false, unavailable: eps.isEmpty)
    }
    func cast(_ id: String) async -> [Actor] {
        guard let d = try? await request("/api/web/hongguo/cast?id=\(id)",
                                         auth: false, timeout: 45) else { return [] }
        return d.arr("actors").map(Actor.init)
    }
    func castWorks(_ actor: Actor) async -> [Item] {
        let uid = actor.uid.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? ""
        let enc = actor.encId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? ""
        guard let d = try? await request("/api/web/hongguo/cast-works?uid=\(uid)&encId=\(enc)",
                                         auth: false, timeout: 45) else { return [] }
        return SeriesSort.sorted(d.arr("works").map { Item($0) })
    }
    func related(_ item: Item) async -> [Item] {
        let query = SeriesSort.base(item.title)
        guard query.count >= 2 else { return [] }
        let enc = query.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? query
        var items: [Item] = []
        if source == "hongguo" {
            if let d = try? await request("/api/web/hongguo/search?q=\(enc)", auth: false, timeout: 45) {
                items = d.arr("items").map { Item($0) }
            }
        } else if let d = try? await request("/api/sources/\(source)/search?q=\(enc)&page=1", timeout: 45) {
            items = d.arr("items").map { Item($0, site: source) }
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
        quality == "auto" ? "自动最高" : "\(quality)p"
    }
    var routeSummary: String {
        (localFirst ? "本地优先 · 关掉后端也能播" : "后端取流")
            + " · 画质 \(qualityLabel)"
    }

    // MARK: 取流（红果本地优先，失败回退后端；私密源走后端）
    /// forDownload 时不走本地直链：本地流是 CENC 加密分段，下载落盘需要后端
    /// 转好的明文流（与安卓下载走后端任务同口径）。
    func streamURL(item: Item, episode: Episode, album: Bool,
                   forDownload: Bool = false) async throws -> URL {
        if source == "hongguo" {
            if localFirst && !forDownload {
                var vid = episode.vid
                var isAlbum = album
                if vid.isEmpty,
                   let local = await HongguoLocal.detail(seriesId: item.id) {
                    isAlbum = local.album
                    if episode.number >= 1,
                       episode.number <= local.vids.count {
                        vid = local.vids[episode.number - 1]
                    }
                }
                if !vid.isEmpty,
                   let stream = await HongguoLocal.play(
                       vid: vid, album: isAlbum, quality: quality),
                   let url = try? await HongguoStreamLoader.prepare(
                       stream: stream) {
                    return url
                }
                // 本地三层全空或直链不可播：回退后端，画质参数一并传过去。
            }
            var q: [String] = []
            if !episode.vid.isEmpty { q.append("vid=\(episode.vid)") }
            q.append("series=\(item.id)")
            if !item.title.isEmpty {
                q.append("title=\(item.title.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? "")")
            }
            q.append("episode=\(episode.number)")
            if album { q.append("album=1") }
            q.append("quality=\(quality)")
            guard let url = URL(string: "\(backend)/api/web/hongguo/stream?\(q.joined(separator: "&"))")
            else { throw APIError(message: "播放地址无效") }
            return url
        }
        let d = try await request("/api/sources/\(source)/episode?id=\(item.id)&episode=\(episode.number)&net=\(proxyMode)\(proxyMode == 1 ? "&carry=1" : proxyMode == 2 && !proxyAddress.isEmpty ? "&proxy=" + (proxyAddress.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? "") : "")",
                                  timeout: 45)
        var s = d.str("source")
        if s.isEmpty { throw APIError(message: "后端没有返回播放地址") }
        if s.hasPrefix("/") { s = backend + s }
        guard let url = URL(string: s) else { throw APIError(message: "播放地址无效") }
        return url
    }

    // MARK: 片单（历史/收藏，多端同步）
    func refreshLibrary(_ src: String) async {
        if let d = try? await request("/api/library?source=\(src)") {
            library[src] = d.dict("payload")
        } else if library[src] == nil {
            library[src] = [:]
        }
        objectWillChange.send()
    }
    func saveLibrary(_ src: String) async {
        _ = try? await request("/api/library", method: "PUT",
                               body: ["source": src, "payload": library[src] ?? [:]])
    }
    func bookmarks(_ src: String) -> [Item] {
        let b = (library[src] ?? [:]).dict("bookmarks")
        return b.values.compactMap { $0 as? JSONDict }
            .sorted { $0.dbl("updatedAt") > $1.dbl("updatedAt") }
            .map { Item($0, site: $0.str("site")) }
    }
    func historyItems(_ src: String) -> [(item: Item, progress: ProgressInfo)] {
        let p = library[src] ?? [:]
        var h = p.dict("history")
        if h.isEmpty { h = p.dict("progress") }
        return h.values.compactMap { $0 as? JSONDict }
            .sorted { $0.dbl("updatedAt") > $1.dbl("updatedAt") }
            .map { (Item($0, site: $0.str("site")), ProgressInfo($0)) }
    }
    func isBookmarked(_ id: String) -> Bool {
        (library[libSource] ?? [:]).dict("bookmarks")[id] != nil
    }
    func toggleBookmark(_ item: Item) async -> Bool {
        let src = libSource
        await refreshLibrary(src)
        var p = library[src] ?? [:]
        var b = p.dict("bookmarks")
        let on: Bool
        if b[item.id] != nil {
            b.removeValue(forKey: item.id); on = false
        } else {
            let now = Date().timeIntervalSince1970 * 1000
            b[item.id] = ["id": item.id, "title": item.title,
                          "cover": Self.normalizeCover(item.cover),
                          "description": item.description,
                          "site": item.site, "addedAt": now, "updatedAt": now] as JSONDict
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
        guard let d = h[id] as? JSONDict else { return nil }
        return ProgressInfo(d)
    }
    func recordProgress(item: Item, episode: Int, positionMs: Double,
                        durationMs: Double, episodeCount: Int) async {
        let src = libSource
        if library[src] == nil { await refreshLibrary(src) }
        var p = library[src] ?? [:]
        var h = p.dict("history")
        if h.isEmpty { h = p.dict("progress") }
        var prev = h[item.id] as? JSONDict ?? [:]
        let now = Date().timeIntervalSince1970 * 1000
        prev["id"] = item.id
        prev["title"] = item.title
        if !item.cover.isEmpty { prev["cover"] = Self.normalizeCover(item.cover) }
        prev["site"] = item.site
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
        library[src] = p
        await saveLibrary(src)
    }
    func clearLibrary(favorites: Bool) async {
        let src = libSource
        await refreshLibrary(src)
        var p = library[src] ?? [:]
        if favorites { p["bookmarks"] = JSONDict() }
        else { p["history"] = JSONDict(); p.removeValue(forKey: "progress") }
        library[src] = p
        await saveLibrary(src)
        objectWillChange.send()
    }

    // MARK: 预约
    func loadReservations() async {
        if let d = try? await request("/api/reservations") {
            reservations = d.arr("items").map(ReservationInfo.init)
                .filter { !$0.item.id.isEmpty }
                .sorted { $0.addedAt > $1.addedAt }
            reservedKeys = Set(reservations.map { $0.id })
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
            return false
        }
        _ = try await request("/api/reservations", method: "POST",
                              body: ["id": item.id, "source": src,
                                     "title": item.title, "cover": item.cover])
        reservedKeys.insert(src + "|" + item.id)
        reservations.removeAll { $0.id == src + "|" + item.id }
        reservations.insert(
            ReservationInfo(item: Item(id: item.id, title: item.title, cover: item.cover),
                            source: src,
                            addedAt: Date().timeIntervalSince1970 * 1000),
            at: 0)
        return true
    }
    /// 「我的预约」列表里取消：按条目自己的 source 删（不假设当前源）
    func cancelReservation(_ entry: ReservationInfo) async throws {
        _ = try await request(
            "/api/reservations?id=\(entry.item.id)&source=\(entry.source)",
            method: "DELETE")
        reservedKeys.remove(entry.id)
        reservations.removeAll { $0.id == entry.id }
    }

    // MARK: 下载（后端任务 + 拉回本地离线）
    func dispatchDownload(item: Item, episodes: [Int]) async throws -> String {
        let d = try await request("/api/download/dispatch", method: "POST", body: [
            "source": libSource, "title": item.title, "seriesId": item.id,
            "cover": item.cover, "episodes": episodes,
            "target": ["kind": "nas"],
        ], timeout: 45)
        return d.str("message").isEmpty ? "下载任务已创建" : d.str("message")
    }
    func downloadTasks() async throws -> [DownloadTaskInfo] {
        let d = try await request("/api/download/tasks")
        return d.arr("tasks").map(DownloadTaskInfo.init)
    }
    func mergeTask(_ id: String) async throws {
        _ = try await request("/api/download/merge", method: "POST", body: ["id": id])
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
                                  addedAt: Date().timeIntervalSince1970)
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
        proxyMode = min(max(mode, 1), 3); proxyAddress = address.trimmingCharacters(in: .whitespaces)
        UserDefaults.standard.set(proxyMode, forKey: "huangguoMode")
        UserDefaults.standard.set(proxyAddress, forKey: "huangguoProxy")
    }
    func testProxy() async -> String {
        // 测代理本身：经后端 admin 接口仅管理员可用；普通用户退化为测后端连通并明说
        let t0 = Date()
        do {
            let d = try await request("/api/admin/proxy-test", method: "POST",
                                      body: ["proxy": proxyAddress], timeout: 12)
            let ms = Int(Date().timeIntervalSince(t0) * 1000)
            return d.bool("ok") ? "代理可用 · \(ms)ms" : "代理不可用：\(d.str("error"))"
        } catch {
            return "检测失败（该检测需管理员账号）：\(error.localizedDescription)"
        }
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
        guard let d = try? await request("/api/reservations/check", method: "POST", body: [:], timeout: 30) else { return }
        let items = d.arr("available").map { Item($0, site: $0.str("source")) }
        if !items.isEmpty { reservationAlerts.append(contentsOf: items) }
    }
    func uploadAvatar(jpeg: Data) async throws {
        let d = try await request("/api/avatar", method: "POST",
                                  body: ["data": jpeg.base64EncodedString()], timeout: 20)
        user = UserInfo(d.dict("user"))
    }
    func homeSections() async throws -> (slides: [Item], recommend: [Item], newest: [Item]) {
        if source == "hongguo" {
            let d = try await request("/api/web/hongguo/home", auth: false, timeout: 30)
            return (d.arr("slides").map { Item($0) },
                    d.arr("homepageRecommend").map { Item($0) },
                    d.arr("homepageNewest").map { Item($0) })
        }
        let site = source
        let d = try await request("/api/sources/\(site)/home", timeout: 30)
        let items = d.arr("items").map { Item($0, site: site) }
        let rec = d.arr("recommend").map { Item($0, site: site) }
        return (Array((rec.isEmpty ? items : rec).prefix(5)), items, rec)
    }
}
