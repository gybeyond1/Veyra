import Foundation

// 后端 JSON 形态与 WebUI/桌面共用同一套口径。id 全程字符串传输
// （上游 19 位 id 超 JS 安全整数，后端已转字符串，这里绝不再转数字）。

typealias JSONDict = [String: Any]

extension Dictionary where Key == String, Value == Any {
    func str(_ key: String) -> String {
        if let s = self[key] as? String { return s }
        if let n = self[key] as? NSNumber { return n.stringValue }
        return ""
    }
    func int(_ key: String) -> Int {
        if let n = self[key] as? NSNumber { return n.intValue }
        if let s = self[key] as? String { return Int(s) ?? 0 }
        return 0
    }
    func dbl(_ key: String) -> Double {
        if let n = self[key] as? NSNumber { return n.doubleValue }
        if let s = self[key] as? String { return Double(s) ?? 0 }
        return 0
    }
    func bool(_ key: String) -> Bool {
        if let b = self[key] as? Bool { return b }
        if let n = self[key] as? NSNumber { return n.boolValue }
        return false
    }
    func dict(_ key: String) -> JSONDict { self[key] as? JSONDict ?? [:] }
    func arr(_ key: String) -> [JSONDict] {
        (self[key] as? [Any] ?? []).compactMap { $0 as? JSONDict }
    }
    func strArr(_ key: String) -> [String] {
        (self[key] as? [Any] ?? []).compactMap { $0 as? String }
    }
}


// 预约排期解析（370 本地化）：搜索 subscribe_items 与 multi-detail 的
// schedule_publish_time 都是「渠道 JSON」——数字（秒/毫秒）、数字字符串、
// JSON 字符串或 {"8662": <时间>} 渠道映射，只取红果渠道 8662。
// 统一归一毫秒 epoch，取不到 0。
enum ScheduleParse {
    static func time(_ value: Any?) -> Double {
        guard let value else { return 0 }
        if let n = value as? NSNumber {
            return normalize(n.doubleValue)
        }
        if let s = value as? String {
            let t = s.trimmingCharacters(in: .whitespaces)
            if t.isEmpty { return 0 }
            if let n = Double(t) { return normalize(n) }
            if t.hasPrefix("{") || t.hasPrefix("["),
               let data = t.data(using: .utf8),
               let obj = try? JSONSerialization.jsonObject(with: data) {
                return time(obj)
            }
            for fmt in ["yyyy-MM-dd HH:mm:ss", "yyyy-MM-dd HH:mm",
                        "yyyy/MM/dd HH:mm:ss", "yyyy-MM-dd"] {
                let f = DateFormatter()
                f.locale = Locale(identifier: "en_US_POSIX")
                f.timeZone = TimeZone(identifier: "Asia/Shanghai")
                f.dateFormat = fmt
                if let d = f.date(from: t) {
                    return d.timeIntervalSince1970 * 1000
                }
            }
            if let d = ISO8601DateFormatter().date(from: t) {
                return d.timeIntervalSince1970 * 1000
            }
            return 0
        }
        if let arr = value as? [Any] {
            for v in arr {
                if let d = v as? JSONDict,
                   ["channel", "aid", "app_id"].contains(where: {
                       d.str($0) == "8662"
                   }) {
                    return time(d)
                }
            }
            for v in arr {
                let t = time(v)
                if t > 0 { return t }
            }
            return 0
        }
        if let d = value as? JSONDict {
            if let v = d["8662"] { return time(v) }
            for k in ["schedule_publish_time", "publish_time",
                      "schedule_time", "time", "timestamp", "value"] {
                if let v = d[k] {
                    let t = time(v)
                    if t > 0 { return t }
                }
            }
            return 0
        }
        return 0
    }
    private static func normalize(_ n: Double) -> Double {
        if n >= 1e11 { return n }
        if n >= 1e9 { return n * 1000 }
        return 0
    }
    static func subInfo(_ value: Any?) -> String {
        if let s = value as? String {
            return s.trimmingCharacters(in: .whitespaces)
        }
        if let d = value as? JSONDict {
            for k in ["text", "title", "content", "desc",
                      "description", "sub_info", "info"] {
                let s = d.str(k).trimmingCharacters(in: .whitespaces)
                if !s.isEmpty { return s }
            }
        }
        return ""
    }
    static func num(_ value: Any?) -> Int {
        if let n = value as? NSNumber { return max(0, n.intValue) }
        if let s = value as? String {
            let t = s.replacingOccurrences(of: ",", with: "")
                .trimmingCharacters(in: .whitespaces)
            var mult = 1.0
            var body = t
            if t.hasSuffix("万") { mult = 1e4; body = String(t.dropLast()) }
            if t.hasSuffix("亿") { mult = 1e8; body = String(t.dropLast()) }
            if let n = Double(body) { return Int(n * mult) }
        }
        return 0
    }
    /// 从容器抽排期三件套：subscribe_items（数组/对象）、subscribe_info，
    /// 或容器自身带 schedule_publish_time。
    static func from(_ container: JSONDict)
        -> (time: Double, info: String, num: Int) {
        var candidates: [JSONDict] = []
        func push(_ v: Any?) {
            if let arr = v as? [Any] {
                candidates += arr.compactMap { $0 as? JSONDict }
            } else if let d = v as? JSONDict {
                candidates.append(d)
            }
        }
        push(container["subscribe_items"])
        push(container["subscribe_info"])
        push(container["subscription"])
        candidates.append(container)
        var out: (time: Double, info: String, num: Int) = (0, "", 0)
        for c in candidates {
            if out.time == 0 {
                out.time = time(c["schedule_publish_time"]
                                ?? c["schedulePublishTime"]
                                ?? c["publish_time"])
            }
            if out.info.isEmpty {
                out.info = subInfo(c["sub_info"] ?? c["subInfo"])
            }
            if out.num == 0 {
                out.num = num(c["subscribe_num"] ?? c["subscribeNum"]
                              ?? c["sub_num"] ?? c["subscribe_count"])
            }
            if out.time > 0, !out.info.isEmpty, out.num > 0 { break }
        }
        return out
    }
    /// 预计上线文案：预计 yyyy年M月d日上线（+ subInfo/人数）
    static func expectedText(time: Double, info: String, num: Int) -> String {
        var parts: [String] = []
        if time > 0 {
            let f = DateFormatter()
            f.locale = Locale(identifier: "zh_CN")
            f.timeZone = TimeZone(identifier: "Asia/Shanghai")
            f.dateFormat = "yyyy年M月d日"
            parts.append("预计 \(f.string(from: Date(timeIntervalSince1970: time / 1000)))上线")
        }
        let sub = info.trimmingCharacters(in: .whitespaces)
        if !sub.isEmpty, !parts.contains(where: { sub.contains($0) }) {
            parts.append(sub)
        }
        if num >= 10000 {
            let wan = Double(num) / 10000
            parts.append(String(format: wan.truncatingRemainder(dividingBy: 1) == 0
                                ? "%.0f万人已预约" : "%.1f万人已预约", wan))
        } else if num > 0 {
            parts.append("\(num)人已预约")
        }
        return parts.joined(separator: " · ")
    }
}

struct Item: Identifiable, Hashable {
    var id: String
    var title: String
    var cover: String
    var description: String
    var badge: String
    var heat: String = ""
    var score: String
    var type: String
    var episodeCount: Int
    var tags: [String]
    var site: String // 私密源 id，红果为 ""
    var upcoming: Bool
    // 预约检测用（后端搜索/详情给，取不到为 0/空）：季号、合集 id、集数标签
    var seasonIndex: Int = 0
    var albumId: String = ""
    var episodeLabel: String = ""
    // 预约排期（搜索 subscribe_items / multi-detail，毫秒 epoch）
    var schedulePublishTime: Double = 0
    var subInfo: String = ""
    var subscribeNum: Int = 0

    init(_ d: JSONDict, site: String = "") {
        id = d.str("id")
        title = d.str("title")
        cover = d.str("cover")
        description = d.str("description")
        badge = d.str("badge").isEmpty ? d.str("episodeLabel") : d.str("badge")
        score = d.str("score")
        heat = d.str("heat")
        type = d.str("type")
        episodeCount = d.int("episodeCount")
        tags = d.strArr("tags")
        self.site = site.isEmpty ? d.str("site") : site
        upcoming = d.bool("upcoming") || badge.contains("待上线")
        seasonIndex = d.int("seasonIndex")
        albumId = d.str("albumId")
        episodeLabel = d.str("episodeLabel")
        schedulePublishTime = d.dbl("schedulePublishTime")
        subInfo = d.str("subInfo")
        subscribeNum = d.int("subscribeNum")
        if schedulePublishTime == 0 || subInfo.isEmpty || subscribeNum == 0 {
            let sched = ScheduleParse.from(d)
            if schedulePublishTime == 0 { schedulePublishTime = sched.time }
            if subInfo.isEmpty { subInfo = sched.info }
            if subscribeNum == 0 { subscribeNum = sched.num }
        }
        if schedulePublishTime > 0, badge.isEmpty { badge = "待上线" }
        if schedulePublishTime > 0 { upcoming = upcoming || episodeCount == 0 }
    }

    init(id: String, title: String, cover: String, badge: String = "",
         site: String = "") {
        self.id = id; self.title = title; self.cover = cover
        description = ""; self.badge = badge; score = ""; type = ""
        episodeCount = 0; tags = []; self.site = site; upcoming = false
    }

    // Banner 热度：heat 字段优先，badge/score 里带「热度」的文本
    // 次之；去掉「热度」二字只留数值，UI 拼 🔥+数值（317 定版）
    var heatText: String {
        for raw in [heat, badge, score] where raw.contains("热度") {
            return raw.replacingOccurrences(of: "热度", with: "")
                .trimmingCharacters(in: .whitespaces)
        }
        return heat.trimmingCharacters(in: .whitespaces)
    }
    var scheduleText: String {
        ScheduleParse.expectedText(time: schedulePublishTime,
                                   info: subInfo, num: subscribeNum)
    }
    var isComic: Bool {
        type.contains("comic") || type.contains("漫") || tags.contains { $0.contains("漫剧") }
    }
    var metaLine: String {
        var parts: [String] = []
        if !score.isEmpty { parts.append("评分 \(score)") }
        if !badge.isEmpty { parts.append(badge) }
        else if episodeCount > 0 { parts.append("共 \(episodeCount) 集") }
        return parts.joined(separator: " · ")
    }
}

struct Episode: Identifiable, Hashable {
    var number: Int
    var vid: String
    var id: Int { number }
}

struct Actor: Identifiable, Hashable {
    var name: String
    var duty: String
    var role: String
    var avatar: String
    var uid: String
    var encId: String
    var intro: String
    var id: String { name + "|" + uid + "|" + encId }
    var isProducer: Bool { duty == "出品方" }
    var subLine: String { !duty.isEmpty ? duty : (role.isEmpty ? "" : "饰 \(role)") }

    init(_ d: JSONDict) {
        name = d.str("name"); duty = d.str("duty"); role = d.str("role")
        avatar = d.str("avatar"); uid = d.str("uid"); encId = d.str("encId")
        intro = d.str("intro")
    }
    init(name: String, duty: String, role: String, avatar: String,
         uid: String, encId: String, intro: String) {
        self.name = name; self.duty = duty; self.role = role
        self.avatar = avatar; self.uid = uid; self.encId = encId
        self.intro = intro
    }
}

struct UserInfo: Hashable {
    var id: String
    var username: String
    var role: String
    var avatar: String
    var huangguoUnlocked: Bool
    var roleText: String {
        switch role {
        case "admin": return "管理员"
        case "vip": return "特权组"
        default: return "普通用户"
        }
    }
    init(_ d: JSONDict) {
        id = d.str("id"); username = d.str("username"); role = d.str("role")
        avatar = d.str("avatar"); huangguoUnlocked = d.bool("huangguoUnlocked")
    }
}

struct SourceSite: Identifiable, Hashable {
    var id: String
    var name: String
    var description: String
    init(_ d: JSONDict) {
        id = d.str("id"); name = d.str("name"); description = d.str("description")
    }
    init(id: String, name: String, description: String) {
        self.id = id; self.name = name; self.description = description
    }
}

struct CategoryTag: Identifiable, Hashable {
    var slug: String
    var name: String
    var group: String
    var id: String { group + "|" + slug }
    init(_ d: JSONDict) {
        slug = d.str("slug"); name = d.str("name"); group = d.str("group")
    }
}

// 剧集预约条目（账号级，/api/reservations）：确认制——本地（为主）/后端
// 检测命中写 availableAt，客户端弹过提醒后调 /ack 写 notifiedAt。availableAt>0 即已
// 上线（哪怕还没提醒到本机），notifiedAt>0 是旧数据/已提醒，两者任一算已上线。
// item.site 留空：预约只记 hongguo/huangguo 大源，封面/详情走当前源上下文。
struct ReservationInfo: Identifiable, Hashable {
    var item: Item
    var source: String
    var addedAt: Double // 毫秒
    var notifiedAt: Double // 毫秒，0 = 还没提醒过
    var availableAt: Double = 0 // 毫秒，0 = 还没检测到上线
    var seasonIndex: Int = 0
    var albumId: String = ""
    var episodeLabel: String = ""
    // 预约排期（370 本地化）：预计上线毫秒 epoch / 上游文案 / 已预约人数 /
    // 上次本地核对毫秒 epoch（距今 >6h 才再 multi-detail 刷新）
    var schedulePublishTime: Double = 0
    var subInfo: String = ""
    var subscribeNum: Int = 0
    var scheduleCheckedAt: Double = 0
    // 374 预约下载状态：pending 待上线 / dispatched 已下发 / failed
    var downloadStatus: String = ""
    var downloadError: String = ""
    var downloadNote: String {
        switch downloadStatus {
        case "pending": return "已预约下载全集"
        case "dispatched": return "预约下载已开始"
        case "failed": return "预约下载失败"
        default: return ""
        }
    }
    var id: String { source + "|" + item.id }
    var isAvailable: Bool { availableAt > 0 || notifiedAt > 0 }
    var statusText: String { isAvailable ? "已上线" : "待上线" }
    var scheduleText: String {
        ScheduleParse.expectedText(time: schedulePublishTime,
                                   info: subInfo, num: subscribeNum)
    }
    init(_ d: JSONDict) {
        item = Item(id: d.str("id"),
                    title: d.str("title").isEmpty ? "剧集" : d.str("title"),
                    cover: d.str("cover"))
        source = d.str("source").isEmpty ? "hongguo" : d.str("source")
        addedAt = d.dbl("addedAt")
        notifiedAt = d.dbl("notifiedAt")
        availableAt = d.dbl("availableAt")
        seasonIndex = d.int("seasonIndex")
        albumId = d.str("albumId")
        episodeLabel = d.str("episodeLabel")
        schedulePublishTime = d.dbl("schedulePublishTime")
        subInfo = d.str("subInfo")
        subscribeNum = d.int("subscribeNum")
        scheduleCheckedAt = d.dbl("scheduleCheckedAt")
        downloadStatus = d.str("downloadStatus")
        downloadError = d.str("downloadError")
        item.seasonIndex = seasonIndex
        item.albumId = albumId
        item.episodeLabel = episodeLabel
        item.schedulePublishTime = schedulePublishTime
        item.subInfo = subInfo
        item.subscribeNum = subscribeNum
    }
    init(item: Item, source: String, addedAt: Double, notifiedAt: Double = 0,
         availableAt: Double = 0, scheduleCheckedAt: Double = 0) {
        self.item = item; self.source = source
        self.addedAt = addedAt; self.notifiedAt = notifiedAt
        self.availableAt = availableAt
        seasonIndex = item.seasonIndex
        albumId = item.albumId
        episodeLabel = item.episodeLabel
        schedulePublishTime = item.schedulePublishTime
        subInfo = item.subInfo
        subscribeNum = item.subscribeNum
        self.scheduleCheckedAt = scheduleCheckedAt
    }
}

struct DownloadTaskInfo: Identifiable, Hashable {
    var id: String
    var title: String
    var status: String
    var percent: Double
    var detail: String
    var doneCount: Int
    var totalCount: Int
    var source: String // hongguo / huangguo（后端不记私密 site，靠封面域名推断）
    var site: String
    var seriesId: String
    var cover: String
    var error: String
    var failedEpisodes: [Int]
    var output: String
    var createdAt: Double
    var episodeNumbers: [Int] // 后端 episodes 真实集号（分集播放用）
    var reservationPending: Bool = false // 375 预约下载等待上线合成卡片
    var downloadTargetName: String = ""
    var isActive: Bool {
        ["queued", "downloading", "merging", "running", "pulling"].contains(status)
    }
    // 安卓 downloadStatusText（NAS 任务口径）
    var statusText: String {
        switch status {
        case "queued": return "排队中"
        case "merging": return "合并中"
        case "ready":
            return failedEpisodes.isEmpty ? "已下载 · 待合并"
                : "已下载 · 失败\(failedEpisodes.count)集"
        case "done": return "已下载 · 已合并"
        case "failed":
            return failedEpisodes.isEmpty ? "失败"
                : "失败 · 可重试\(failedEpisodes.count)集"
        case "canceled": return "已取消"
        case "reservation_pending": return "预约下载 · 等待上线"
        case "reservation_failed": return "预约下载失败"
        case "downloading", "running", "pulling":
            if let r = detail.range(of: "第\\s*(\\d+)\\s*/\\s*(\\d+)",
                                    options: .regularExpression) {
                let nums = detail[r].filter { $0.isNumber || $0 == "/" }
                return "下载中 \(nums)"
            }
            return "下载中"
        default: return status
        }
    }
    init(_ d: JSONDict) {
        id = d.str("id"); title = d.str("title"); status = d.str("status")
        percent = d.dbl("percent"); detail = d.str("detail")
        doneCount = d.int("doneCount"); totalCount = d.int("totalCount")
        source = d.str("source"); site = d.str("site")
        seriesId = d.str("seriesId"); cover = d.str("cover")
        error = d.str("error"); output = d.str("output")
        failedEpisodes = d.arr("failedEpisodes").map { $0.int("index") }
            .filter { $0 > 0 }
        createdAt = d.dbl("createdAt")
        episodeNumbers = ((d["episodes"] as? [Any]) ?? [])
            .compactMap { ($0 as? NSNumber)?.intValue }.filter { $0 > 0 }
        reservationPending = d.bool("reservationPending")
        downloadTargetName = d.str("downloadTargetName")
    }
}

struct LocalDownload: Identifiable, Hashable, Codable {
    var id: String // taskId
    var title: String
    var fileName: String
    var addedAt: Double
    // 按源隔离（旧存档无此字段，解码为 nil 按公开处理）
    var source: String? = nil // hongguo / huangguo
    var site: String? = nil // 私密源 id，公开为空
    var cover: String? = nil // 下载卡封面（旧存档无此字段）
    var seriesId: String? = nil
}

struct ProgressInfo {
    var episode: Int
    var positionMs: Double
    var durationMs: Double
    var completed: Bool
    init(_ d: JSONDict) {
        episode = max(1, d.int("episode"))
        positionMs = d.dbl("position")
        durationMs = d.dbl("duration")
        completed = d.bool("completed")
    }
}

// 搜索结果单条平铺排序：同系列相邻、季号递增（与手机/Pad/WebUI 同规则的简化版，
// 只做排序不做合集）。无后缀 = 第 1 季，番外类排主线之后。
enum SeriesSort {
    static func base(_ title: String) -> String {
        var t = title
        let patterns = ["第\\s*[0-9一二两三四五六七八九十百]+\\s*[季部]",
                        "(番外|外传|前传|特别篇).*$"]
        for p in patterns {
            if let r = t.range(of: p, options: .regularExpression) {
                t = String(t[..<r.lowerBound])
            }
        }
        return t.trimmingCharacters(in: .whitespaces)
    }
    static func season(_ title: String) -> Int {
        if title.contains("番外") || title.contains("外传")
            || title.contains("前传") || title.contains("特别篇") {
            return 10000
        }
        if let r = title.range(of: "第\\s*([0-9]+)\\s*[季部]", options: .regularExpression) {
            let s = String(title[r]).filter { $0.isNumber }
            return Int(s) ?? 1
        }
        let cn: [Character: Int] = ["一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5,
                                    "六": 6, "七": 7, "八": 8, "九": 9, "十": 10]
        if let r = title.range(of: "第\\s*([一二两三四五六七八九十]+)\\s*[季部]",
                               options: .regularExpression) {
            let chars = Array(String(title[r]).filter { cn[$0] != nil })
            if chars.count == 1 { return cn[chars[0]] ?? 1 }
            if chars.count == 2, chars[0] == "十" { return 10 + (cn[chars[1]] ?? 0) }
            if chars.count == 2, chars[1] == "十" { return (cn[chars[0]] ?? 1) * 10 }
            if chars.count == 3 { return (cn[chars[0]] ?? 1) * 10 + (cn[chars[2]] ?? 0) }
        }
        return 1
    }
    static func sorted(_ items: [Item]) -> [Item] {
        var order: [String: Int] = [:]
        for (i, it) in items.enumerated() {
            let b = base(it.title)
            if order[b] == nil { order[b] = i }
        }
        return items.enumerated().sorted { a, b in
            let ba = base(a.element.title), bb = base(b.element.title)
            if ba != bb { return (order[ba] ?? 0) < (order[bb] ?? 0) }
            let sa = season(a.element.title), sb = season(b.element.title)
            if sa != sb { return sa < sb }
            return a.offset < b.offset
        }.map { $0.element }
    }

    // 搜索结果去重（展示层）：同 id 或同标题键只留一条，位置取首次出现，
    // 可播的替代待上线的（同一季既有预约占位 id 又有已上线 id 时只显可播那条）。
    // 标题键：有季号（seasonIndex 字段优先，其次标题「第N季/部/期/篇」）=
    // 归一(剥季号后的 seasonBase) + 季号；无季号 = 归一全名。
    // 归一 = 小写 + 去标点/空白/符号，只留文字与数字。
    private static func cnNumber(_ raw: String) -> Int {
        if let n = Int(raw) { return n }
        let digits: [Character: Int] = ["零": 0, "〇": 0, "一": 1, "二": 2,
            "两": 2, "兩": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7,
            "八": 8, "九": 9]
        var total = 0, current = 0
        for c in raw {
            if let d = digits[c] { current = d; continue }
            if c == "十" { total += (current == 0 ? 1 : current) * 10; current = 0; continue }
            if c == "百" { total += (current == 0 ? 1 : current) * 100; current = 0; continue }
            return 0
        }
        return total + current
    }
    static func titleSeason(_ title: String)
        -> (season: Int, base: String)? {
        let pattern = "第\\s*([0-9]+|[零〇一二两兩三四五六七八九十百]+)\\s*[季部期篇]"
        guard let re = try? NSRegularExpression(pattern: pattern),
              let m = re.firstMatch(
                in: title,
                range: NSRange(title.startIndex..., in: title)),
              let whole = Range(m.range, in: title),
              let num = Range(m.range(at: 1), in: title)
        else { return nil }
        let season = cnNumber(String(title[num]))
        guard season > 0 else { return nil }
        var base = title
        base.removeSubrange(whole)
        return (season, base)
    }
    private static func normalized(_ title: String) -> String {
        title.lowercased().replacingOccurrences(
            of: "[^\\p{L}\\p{N}]", with: "", options: .regularExpression)
    }
    private static func dedupKey(_ item: Item) -> String {
        let parsed = titleSeason(item.title)
        let season = item.seasonIndex > 0 ? item.seasonIndex
            : (parsed?.season ?? 0)
        if season > 0 {
            let base = normalized(parsed?.base ?? item.title)
            if !base.isEmpty { return base + "#" + String(season) }
        }
        let full = normalized(item.title)
        return full.isEmpty ? "id:" + item.id : full
    }
    private static func playableScore(_ item: Item) -> Int {
        if item.upcoming || item.badge.contains("待上线") { return 0 }
        return item.episodeCount > 0 ? 2 : 1
    }
    static func deduped(_ items: [Item]) -> [Item] {
        var out: [Item] = []
        var slotByKey: [String: Int] = [:]
        var slotById: [String: Int] = [:]
        for item in items {
            let key = dedupKey(item)
            let slot = slotByKey[key]
                ?? (item.id.isEmpty ? nil : slotById[item.id])
            if let slot {
                if playableScore(item) > playableScore(out[slot]) {
                    var winner = item
                    let prev = out[slot]
                    if winner.schedulePublishTime == 0 {
                        winner.schedulePublishTime = prev.schedulePublishTime
                    }
                    if winner.subInfo.isEmpty { winner.subInfo = prev.subInfo }
                    if winner.subscribeNum == 0 {
                        winner.subscribeNum = prev.subscribeNum
                    }
                    if winner.seasonIndex == 0 {
                        winner.seasonIndex = prev.seasonIndex
                    }
                    if winner.albumId.isEmpty { winner.albumId = prev.albumId }
                    out[slot] = winner
                    slotByKey[key] = slot
                    if !item.id.isEmpty { slotById[item.id] = slot }
                } else {
                    if out[slot].schedulePublishTime == 0 {
                        out[slot].schedulePublishTime = item.schedulePublishTime
                    }
                    if out[slot].subInfo.isEmpty {
                        out[slot].subInfo = item.subInfo
                    }
                    if out[slot].subscribeNum == 0 {
                        out[slot].subscribeNum = item.subscribeNum
                    }
                    if out[slot].seasonIndex == 0 {
                        out[slot].seasonIndex = item.seasonIndex
                    }
                    if out[slot].albumId.isEmpty {
                        out[slot].albumId = item.albumId
                    }
                }
                continue
            }
            slotByKey[key] = out.count
            if !item.id.isEmpty { slotById[item.id] = out.count }
            out.append(item)
        }
        return out
    }
}
