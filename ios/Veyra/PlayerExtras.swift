import SwiftUI
import AVKit
import AVFoundation
import UIKit

// 播放器扩展（弹幕 / 评论抽屉 / 投屏 / 刷剧 / 私密过渡 / 手势层）。
// 形态与逻辑对齐安卓实物：PlayerActivity.java、CommentPanel.java、
// DanmakuView.java、BingeActivity.java、app.js 刷剧池、intro.js，
// 接口对齐 server/index.js 实查路由（2026-12-15）：
//
//   弹幕  GET  /api/web/hongguo/danmaku?series=<剧id>&episode=<vid>&start=<ms>&duration=<ms>
//              -> { items:[{id,text,timeMS}], nextMS, durationMS }，免登录只读。
//              episode 是分集 vid（Episode.vid），不是集号；私密源无 vid 即无弹幕。
//   评论  GET  /api/web/hongguo/comments?series=<剧id>&episode=<vid>&cursor=<cursor>
//              -> { items:[{id,author,avatar,content,created,likes}], nextCursor, hasMore, total }
//              20 条/页、只读匿名：后端没有发评论/点赞接口，界面也不给假按钮
//              （与安卓 CommentPanel 同口径）。
//   投屏  GET  /api/devices（需登录）-> { devices:[{id,name,platform,online,...}] }
//         POST /api/devices/cast {deviceId,source,seriesId,title,cover,episode,position,duration}
//              position/duration 为毫秒。只下发「哪部剧第几集第几秒」，播放地址由
//              电视/电脑端自己解析；安卓只列 platform=tv/desktop 且 online 的设备，
//              私密内容不支持投屏。后端没有「停止投屏」指令（设备端只处理 cast /
//              download 两类指令），停止只能清本机状态，见 CastPanelView 注释。
//   刷剧  后端没有 random/binge 路由。安卓 binge-random 是原生桥：从官网分类
//              题材里随机抽题材（短剧/漫剧各 3 个）再随机跳页取样
//              （HongguoRandomFeed）。iOS 本地直连题材页复刻同一抽样：
//              第 1 页并行学 totalPages 先播，随机页界内跳后台补池，
//              每页 8 秒封顶。私密源安卓返回空池退回首页内容，这里退回
//              私密首页第一页洗牌。
//   私密过渡 GET <backend>/intro.mp4（免登录，Range 可播），规则同 intro.js：
//              全屏黑底、contain、吞全部输入、播完/出错/9 秒超时淡出回调。
//
// 集成总览（父级接线时照抄即可，各类型上方另有细注）：
//   播放页 ZStack 里依次叠：PlayerVC（showsPlaybackControls=false 时）
//     -> DanmakuOverlayView(item:episode:player:settings:)
//     -> PlayerGestureLayerView(player:currentEpisode:episodeCount:...) 或
//        .playerGestures(...) 修饰符（必须在视频层之上、控件条之下；
//        若仍用 AVPlayerViewController 自带控件，手势层会挡住它，二选一）
//     -> 自绘控件条（弹幕钮开 DanmakuSettingsPanel、评论钮开
//        CommentDrawerView、投屏钮开 CastPanelView + AirPlayRoutePickerView）
//   首页刷剧入口：.fullScreenCover { BingeView() }（无参可用）
//   切私密源前：.fullScreenCover { PrivateIntroView { 切源 } }
//
// 只依赖现有类型（AppState / Item / Episode / DetailView / PlayerView）与
// Foundation / SwiftUI / AVKit / UIKit，API 面 iOS 15。

// MARK: - 共用小工具

enum PlayerExtrasFormat {
    /// 秒 -> mm:ss（>=1 小时 h:mm:ss），与安卓 seek 气泡/时间文字同格式。
    static func time(_ seconds: Double) -> String {
        let total = max(0, Int(seconds.rounded()))
        if total >= 3600 {
            return String(format: "%d:%02d:%02d", total / 3600, (total % 3600) / 60, total % 60)
        }
        return String(format: "%02d:%02d", total / 60, total % 60)
    }

    /// 评论相对时间，与安卓 CommentPanel.relative 同口径（created 为秒）。
    static func relative(_ createdSeconds: Double) -> String {
        if createdSeconds <= 0 { return "" }
        let at = createdSeconds > 1_000_000_000_000 ? createdSeconds / 1000 : createdSeconds
        let diff = Date().timeIntervalSince1970 - at
        if diff < 0 { return "" }
        if diff < 3600 { return "\(max(1, Int(diff / 60))) 分钟前" }
        if diff < 86400 { return "\(Int(diff / 3600)) 小时前" }
        if diff < 30 * 86400 { return "\(Int(diff / 86400)) 天前" }
        let f = DateFormatter()
        f.dateFormat = "M 月 d 日"
        return f.string(from: Date(timeIntervalSince1970: at))
    }
}

/// 红果评论/弹幕的 [微笑] [笑哭] 等方括号表情标记换 Emoji，词表与安卓
/// EmojiText.java 精确表一致；未命中且含中文的标记去掉方括号保留词本身，
/// 纯英文/数字标记（[VIP] [1]）原样保留。
enum PlayerEmojiText {
    private static let exact: [String: String] = [
        "微笑": "🙂", "偷笑": "🤭", "笑": "😄", "什么": "❓", "害羞": "🥰",
        "爱慕": "😍", "飞吻": "😘", "奸笑": "😏", "尬笑": "😅", "思考": "🤔",
        "撇嘴": "😙", "做鬼脸": "😜", "酷": "😎", "翻白眼": "🙄", "惊呆": "😱",
        "震惊": "😲", "送心": "🫰", "委屈": "🥺", "快哭了": "😢", "笑哭": "😂",
        "哭": "😭", "大笑": "😆", "舔屏": "😍", "怒": "😡", "捂脸": "🤦",
        "吐": "🤮", "恐惧": "😨", "抓狂": "😤", "敬礼": "🫡", "石化": "🗿",
        "OK": "👌", "赞": "👍", "爱心": "❤️", "伤心": "💔", "KISS": "💋",
        "懂了": "🤓", "探究": "🧐", "重拳出击": "👊", "吃瓜": "🍉", "盯": "👀",
        "你细品": "🧐", "赶稿中": "✍️", "注意": "⚠️", "饱了": "🤤", "码住": "📌",
        "学会了": "📝", "顶帖": "📢", "求爆更": "📣", "求关注": "🙏", "爽": "😆",
        "没看够": "🥺", "送花": "🌹", "鼓掌": "👏", "点赞": "👍",
    ]

    static func convert(_ text: String) -> String {
        guard text.contains("[") else { return text }
        var out = ""
        var rest = Substring(text)
        while let open = rest.firstIndex(of: "[") {
            out += rest[..<open]
            let afterOpen = rest.index(after: open)
            guard let close = rest[afterOpen...].firstIndex(of: "]") else {
                out += rest[open...]
                rest = ""
                break
            }
            let inner = String(rest[afterOpen..<close])
            if let emoji = exact[inner] {
                out += emoji
            } else if inner.count <= 10,
                      inner.unicodeScalars.contains(where: { (0x4E00...0x9FFF).contains($0.value) }) {
                out += inner // 未知中文标记：去括号留词，不漏一串方括号
            } else {
                out += "[" + inner + "]"
            }
            rest = rest[rest.index(after: close)...]
        }
        out += rest
        return out
    }
}

/// 安卓播放器面板共用色（PlayerActivity 深棕黑面板 + 金描边 + 黄选中），
/// 播放器浮层在安卓上不随明暗主题变，iOS 同样固定深色。
enum PlayerPanelColor {
    static let shell = Color(red: 0.141, green: 0.137, blue: 0.125) // #242320
    static let shellAlt = Color(red: 0.137, green: 0.161, blue: 0.165) // #26292A
    static let row = Color(red: 0.216, green: 0.239, blue: 0.251) // #373D40
    static let chip = Color(red: 0.231, green: 0.251, blue: 0.259) // #3B4042
    static let goldStroke = Color(red: 0.475, green: 0.427, blue: 0.325) // #796D53
    static let yellow = Color(red: 1.0, green: 0.831, blue: 0.357) // #FFD45B
    static let subText = Color(red: 0.788, green: 0.769, blue: 0.722) // #C9C4B8
    static let muted = Color(red: 0.604, green: 0.643, blue: 0.671) // #9AA3AC
}

// MARK: - 1. 弹幕

/// 弹幕显示区域，与安卓 DanmakuView.area 四档同比例。
enum DanmakuArea: String, CaseIterable {
    case top, middle, bottom, full
    var label: String {
        switch self {
        case .top: return "顶部"
        case .middle: return "中部"
        case .bottom: return "底部"
        case .full: return "全屏"
        }
    }
    /// (上沿, 下沿) 占画面高度比例。
    var fractions: (top: CGFloat, bottom: CGFloat) {
        switch self {
        case .top: return (0.06, 0.46)
        case .middle: return (0.30, 0.72)
        case .bottom: return (0.55, 0.94)
        case .full: return (0.04, 0.94)
        }
    }
}

/// 弹幕设置，默认值与持久化口径对齐安卓 SharedPreferences "player-danmaku"
/// （on=true / size=22 / lanes=6 / area=top / alpha=85 / merge=true）。
/// 集成：播放页持有一个 @StateObject，Overlay 与设置面板共用同一实例；
/// 也可直接用 DanmakuSettings.shared 单例省事（跨播放页保持）。
@MainActor
final class DanmakuSettings: ObservableObject {
    static let shared = DanmakuSettings()

    @Published var enabled: Bool { didSet { save() } }
    @Published var fontSize: Int { didSet { save() } }   // 16/22/28/34
    @Published var lanes: Int { didSet { save() } }      // 3/6/9，0=自动（安卓上限 8）
    @Published var area: DanmakuArea { didSet { save() } }
    @Published var alphaPercent: Int { didSet { save() } } // 40/70/85/100
    @Published var merge: Bool { didSet { save() } }

    init() {
        let d = UserDefaults.standard
        enabled = d.object(forKey: "playerDanmaku.on") as? Bool ?? true
        fontSize = d.object(forKey: "playerDanmaku.size") as? Int ?? 22
        lanes = d.object(forKey: "playerDanmaku.lanes") as? Int ?? 6
        area = DanmakuArea(rawValue: d.string(forKey: "playerDanmaku.area") ?? "top") ?? .top
        alphaPercent = d.object(forKey: "playerDanmaku.alpha") as? Int ?? 85
        merge = d.object(forKey: "playerDanmaku.merge") as? Bool ?? true
    }

    private func save() {
        let d = UserDefaults.standard
        d.set(enabled, forKey: "playerDanmaku.on")
        d.set(fontSize, forKey: "playerDanmaku.size")
        d.set(lanes, forKey: "playerDanmaku.lanes")
        d.set(area.rawValue, forKey: "playerDanmaku.area")
        d.set(alphaPercent, forKey: "playerDanmaku.alpha")
        d.set(merge, forKey: "playerDanmaku.merge")
    }
}

struct DanmakuItem: Identifiable {
    var id: String
    var text: String
    var timeMS: Double
    var lane: Int = 0
    var textWidth: CGFloat = 0
    var durationMS: Double = 9_000
}

/// 弹幕数据与车道排布。拉取节奏对齐安卓：换集先按 3 分钟估一段
/// （fetchDanmaku(0, 180_000)），播放逼近已取末尾 12 秒时补下一段，
/// 一段约 30 秒（后端 nextMS 推进）；失败即停（exhausted），不重试轰炸。
@MainActor
final class DanmakuController: ObservableObject {
    @Published private(set) var laidOut: [DanmakuItem] = []
    private(set) var maxDurationMS: Double = DanmakuOverlayView.travelMS
    @Published private(set) var isPlaying = false

    private var items: [DanmakuItem] = []
    private var seenIds: Set<String> = []
    private var cursorMS: Double = 0
    /// 已拉覆盖起点：切集 reset 时 player 还是旧集位置、按旧位置
    /// 对齐段起拉，新集从 0 播时覆盖起点之前是空洞，只看游标
    /// 会误判已覆盖、整集不补拉（305 根因）。
    private var coverageStartMS: Double = .infinity
    private var busy = false
    private var exhausted = false
    private var failCount = 0
    private var lastFailAt: Date? = nil
    private var loadedAny = false
    private var exhaustedSegment: Double = -1
    private var token = 0
    private var laneCount = 6
    private var viewportWidth: CGFloat = 390
    var viewportWidthForLayout: CGFloat { viewportWidth }
    private var settings: DanmakuSettings? = nil

    private weak var app: AppState? = nil
    private var item: Item? = nil
    private var episode: Episode? = nil
    private weak var player: AVPlayer? = nil
    private var timeObserver: Any? = nil
    private var wallTimer: Timer? = nil
    private var tickCount = 0

    /// 绑定播放器：0.5 秒节拍驱动「补拉下一段 + 播放态」。
    /// Overlay 的 onAppear/onDisappear 里成对调用 attach/detach。
    func attach(player: AVPlayer) {
        detach()
        tickCount = 0
        self.player = player
        // 308 墙钟兜底：周期观察者按播放时钟触发，取流/seek/缓冲
        // 期间 pos 不推进就没有 tick，覆盖空洞自愈永不触发。
        // 1 秒墙钟复查 maybeFetch，与观察者同门控不轰炸。
        wallTimer = Timer.scheduledTimer(withTimeInterval: 1,
                                         repeats: true) { [weak self] _ in
            guard let self, let player = self.player else { return }
            let pos = player.currentTime().seconds
            let dur = player.currentItem?.duration.seconds ?? 0
            self.maybeFetch(positionSec: pos.isFinite ? pos : 0,
                            durationSec: dur.isFinite ? dur : 0)
        }
        timeObserver = player.addPeriodicTimeObserver(
            forInterval: CMTime(seconds: 0.5, preferredTimescale: 2), queue: .main
        ) { [weak self] _ in
            guard let self, let player = self.player else { return }
            let playing = player.timeControlStatus == .playing
            if playing != self.isPlaying { self.isPlaying = playing }
            let pos = player.currentTime().seconds
            let dur = player.currentItem?.duration.seconds ?? 0
            // 304 渲染心跳诊断（约 10 秒一条）：pos 与到期弹幕数，
            // 数据到齐却到期=0 说明时间轴对不上，到期>0 画面仍无
            // 说明绘制层问题。
            self.tickCount += 1
            if self.tickCount % 8 == 1 {
                let nowMS = (pos.isFinite ? pos : 0) * 1000
                let due = self.laidOut.filter {
                    nowMS >= $0.timeMS && nowMS <= $0.timeMS + $0.durationMS
                }.count
                Diag.log("danmaku", "心跳 pos=\(Int(nowMS)) "
                    + "playing=\(playing) laidOut=\(self.laidOut.count) 到期=\(due)")
            }
            self.maybeFetch(positionSec: pos.isFinite ? pos : 0,
                            durationSec: dur.isFinite ? dur : 0)
        }
    }

    func detach() {
        wallTimer?.invalidate()
        wallTimer = nil
        if let timeObserver, let player {
            player.removeTimeObserver(timeObserver)
        }
        timeObserver = nil
        player = nil
    }

    private var lastResetKey = ""
    private var lastResetAt: Date? = nil

    /// 换集/开关打开时整段重置并拉第一段。私密源或无 vid 直接判无弹幕。
    func reset(app: AppState, item: Item, episode: Episode,
               settings: DanmakuSettings, force: Bool = false,
               startPositionSec: Double? = nil) {
        // 304：同集短时重复 reset 去重（诊断第2集 1 秒内重置两次、
        // 两次同段拉取互相作废）。开关手动打开走 force 不去重。
        let key = item.id + "|" + episode.vid + "|" + String(episode.number)
        if !force, key == lastResetKey, let lastResetAt,
           Date().timeIntervalSince(lastResetAt) < 2, busy || loadedAny {
            Diag.log("danmaku", "重复重置去重 集=\(episode.number)")
            return
        }
        lastResetKey = key
        lastResetAt = Date()
        self.app = app
        self.item = item
        self.episode = episode
        self.settings = settings
        token += 1
        items = []
        seenIds = []
        laidOut = []
        cursorMS = 0
        coverageStartMS = .infinity
        busy = false
        exhausted = false
        failCount = 0
        lastFailAt = nil
        loadedAny = false
        exhaustedSegment = -1
        Diag.log("danmaku", "重置 enabled=\(settings.enabled) "
            + "source=\(app.source) vid尾=\(Diag.tail(episode.vid)) "
            + "集=\(episode.number)")
        guard settings.enabled else { return }
        guard app.source == "hongguo", !episode.vid.isEmpty else {
            exhausted = true
            Diag.log("danmaku", "不拉取：非红果源或 vid 为空")
            return
        }
        // 302 冷启动/续播时序：重进软件续播到中段时旧版恒从
        // 0 拉、一段 30 秒逐段追赶，追到当前进度前画面无弹幕
        // （首开从头播有、退出重进没有）。按当前播放位置对齐
        // 30 秒段起拉；位置未探到（0）照旧从头。
        // 308：冷进续播时 overlay onAppear 先于 play()，player 无
        // item、currentTime=0，恒从 0 拉而续播点在覆盖窗外整段
        // 无弹幕。调用方传续播点（冷进 resumeSec/切集 0/开关
        // 打开 nil 读当前 pos）。
        let posMS = max(0, startPositionSec
                        ?? (player?.currentTime().seconds ?? 0)) * 1000
        let startMS = posMS.isFinite
            ? (posMS / 30_000).rounded(.down) * 30_000 : 0
        cursorMS = startMS
        coverageStartMS = startMS
        fetch(startMS: startMS, durationMS: startMS + 180_000)
    }

    /// 画面尺寸/设置变化时由 Overlay 告知可容纳车道数并重排。
    func setLaneCount(_ count: Int, width: CGFloat) {
        let value = max(1, count)
        if value != laneCount || abs(width - viewportWidth) > 1 {
            laneCount = value
            viewportWidth = max(1, width)
            relayout()
        }
    }

    func refreshLayout() { relayout() }

    private func maybeFetch(positionSec: Double, durationSec: Double) {
        guard let settings, settings.enabled, !busy else { return }
        let positionMS = positionSec * 1000
        // 305 覆盖空洞自愈：位置在已拉覆盖起点之前（切集按旧集
        // 位置起拉/回拖到覆盖段之前），游标再靠前也不算覆盖。
        // 排在判死之前：空洞批已置 loadedAny，判死复活门会挡死。
        if positionMS + 12_000 < cursorMS,
           positionMS < coverageStartMS - 12_000 {
            exhausted = false
            failCount = 0
            lastFailAt = nil
            cursorMS = (positionMS / 30_000).rounded(.down) * 30_000
            coverageStartMS = min(coverageStartMS, cursorMS)
            Diag.log("danmaku", "覆盖空洞回拉 pos=\(Int(positionMS)) "
                + "覆盖起点=\(Int(coverageStartMS))")
        }
        if exhausted {
            // 303：从未加载到过弹幕却已判死（首拉撞取流身份轮换
            // 连败/空段误判）时，播放进入新 30 秒段就复活重拉，
            // 不整集判死等用户开关弹幕。已加载过则尊重判死。
            let segment = (positionSec * 1000 / 30_000).rounded(.down)
            guard !loadedAny, segment != exhaustedSegment else { return }
            exhausted = false
            failCount = 0
            lastFailAt = nil
            cursorMS = segment * 30_000
            Diag.log("danmaku", "判死复活 段=\(Int(segment)) 重拉")
        }
        guard let app, let episode, app.source == "hongguo", !episode.vid.isEmpty else {
            exhausted = true
            return
        }
        var durationMS = durationSec * 1000
        if durationMS > 0 && cursorMS >= durationMS - 1_500 {
            exhausted = true
            return
        }
        // 时长还没探到（刚切集）按 3 分钟估，别拿上一集时长判到头（安卓同注）
        if durationMS <= 0 { durationMS = max(180_000, positionMS + 180_000) }
        // 308 覆盖空洞（90 条上限）：首段 count=90 封顶时 items
        // 只到 21.6s、next 却跳 64s（307 诊断 items=90
        // laidOut 时间297-21600 next=64000），旧门等 pos 逼近
        // 64s 才补拉，21-64s 整段无弹幕；续播 seek 后 pos 落在
        // 空洞里同样无弹幕。按最后一条弹幕时间判覆盖：pos 逼近
        // 末条就从末条后补拉，pos 已远超末条（续播/拖进度）直接
        // 对齐 pos 段，不逐段追赶。
        if loadedAny, let lastItemMS = items.last?.timeMS,
           positionMS + 12_000 >= lastItemMS, cursorMS > lastItemMS + 1 {
            cursorMS = positionMS - lastItemMS > 30_000
                ? (positionMS / 30_000).rounded(.down) * 30_000
                : lastItemMS + 1
            Diag.log("danmaku", "末条空洞补拉 pos=\(Int(positionMS)) "
                + "末条=\(Int(lastItemMS)) 起拉=\(Int(cursorMS))")
        }
        if cursorMS > 0 && positionMS + 12_000 < cursorMS { return }
        // 续播/拖进度跳过已拉段：游标落后位置超 60 秒直接对齐
        // 当前段，不逐段追赶（追赶期间无弹幕）
        if positionMS - cursorMS > 60_000 {
            cursorMS = (positionMS / 30_000).rounded(.down) * 30_000
        }
        // 303：重试门控拉长。首拉与取流并发撞身份轮换时连败
        // 可持续十几秒，旧版 4 秒×3 次就判死整集无弹幕（评论
        // 手动打开晚、能通）。未加载到过：最多 8 次、间隔
        // 3/4/6/8/10…秒覆盖轮换窗口；已加载过：3 次防轰炸。
        if let lastFailAt {
            let gap = min(3 + Double(failCount) * 1.5, 12)
            if Date().timeIntervalSince(lastFailAt) < gap { return }
        }
        fetch(startMS: cursorMS, durationMS: durationMS)
    }

    private func fetch(startMS: Double, durationMS: Double) {
        guard let app, let item, let episode, !busy else { return }
        busy = true
        let myToken = token
        Task {
            // 本地直连弹幕（照安卓），不走后端
            let result = await HongguoLocal.danmaku(
                seriesId: item.id, episodeId: episode.vid,
                startMS: Int(startMS), durationMS: Int(durationMS))
            guard myToken == token else { return }
            busy = false
            guard let result else {
                failCount += 1
                lastFailAt = Date()
                let cap = loadedAny ? 3 : 8
                if failCount >= cap {
                    exhausted = true
                    exhaustedSegment =
                        (cursorMS / 30_000).rounded(.down)
                }
                Diag.log("danmaku", "本地弹幕拉取失败 第\(failCount)次"
                    + " 上限=\(cap) 已加载过=\(loadedAny)")
                return
            }
            failCount = 0
            lastFailAt = nil
            var batch: [DanmakuItem] = []
            for row in result.arr("items") {
                let text = row.str("text")
                let id = row.str("id")
                if text.isEmpty || id.isEmpty || seenIds.contains(id) { continue }
                seenIds.insert(id)
                batch.append(DanmakuItem(id: id, text: PlayerEmojiText.convert(text),
                                         timeMS: row.dbl("timeMS")))
            }
            var next = result.dbl("nextMS")
            if next <= startMS {
                exhausted = true
                exhaustedSegment = (startMS / 30_000).rounded(.down)
                next = startMS
            }
            // 303：空批不许游标一跳 180 秒。首段无弹幕/整批被
            // 过滤时旧版 cursor=next(≈start+180s)，后面三分钟
            // 都不探新段，体感整集加载不出来。空批游标最多
            // 推进一段（30s），maybeFetch 逼近时继续探。
            if batch.isEmpty, next > startMS + 30_000 {
                next = startMS + 30_000
            }
            cursorMS = next
            coverageStartMS = min(coverageStartMS, startMS)
            if !batch.isEmpty { loadedAny = true }
            Diag.log("danmaku", "拉取完成 start=\(Int(startMS)) "
                + "批=\(batch.count) 游标=\(Int(cursorMS)) "
                + "判死=\(exhausted)")
            if !batch.isEmpty {
                items.append(contentsOf: batch)
                items.sort { $0.timeMS < $1.timeMS }
                relayout()
            }
            // 308：拉取期间发生的 seek（续播就绪）不等下一个播放
            // 时钟 tick，完成即按当前 pos 复查覆盖空洞。
            if let player {
                let pos = player.currentTime().seconds
                let dur = player.currentItem?.duration.seconds ?? 0
                maybeFetch(positionSec: pos.isFinite ? pos : 0,
                           durationSec: dur.isFinite ? dur : 0)
            }
        }
    }

    /// 车道分配 + 相同内容合并（与安卓同规则，参考 CommentCoreLibrary #77）：
    /// 恒定像素速度（屏宽/9s）不追尾；同轨等上一条尾巴进屏+28pt 间隔；
    /// 全轨忙或同屏超上限就丢弃，绝不硬塞重叠。
    private func relayout() {
        guard let settings else { laidOut = items; return }
        let font = UIFont.systemFont(ofSize: CGFloat(settings.fontSize), weight: .bold)
        let speed = viewportWidth / DanmakuOverlayView.travelMS // pt/ms
        let maxOnScreen = max(12, laneCount * 3)
        var laneLast: [DanmakuItem?] = Array(repeating: nil, count: laneCount)
        var activeExitAt: [Double] = []
        var mergedCount: [String: Int] = [:]
        var out: [DanmakuItem] = []
        out.reserveCapacity(items.count)
        for var item in items {
            if settings.merge {
                if let seen = mergedCount[item.text] {
                    let recent = out.suffix(40)
                    mergedCount[item.text] = seen + 1
                    if recent.contains(where: { $0.text.hasPrefix(item.text) }) { continue }
                    item.text = item.text + " ×\(seen + 1)"
                } else {
                    mergedCount[item.text] = 1
                }
            }
            item.textWidth = (item.text as NSString)
                .size(withAttributes: [.font: font]).width
            item.durationMS = Double(viewportWidth + item.textWidth) / Double(speed)
            activeExitAt.removeAll { $0 <= item.timeMS }
            if activeExitAt.count >= maxOnScreen { continue }
            var lane = -1
            for i in 0..<laneCount {
                if let prev = laneLast[i] {
                    if item.timeMS >= prev.timeMS + Double(prev.textWidth + 28) / Double(speed) {
                        lane = i; break
                    }
                } else { lane = i; break }
            }
            if lane < 0 { continue }
            item.lane = lane
            laneLast[lane] = item
            activeExitAt.append(item.timeMS + item.durationMS)
            out.append(item)
        }
        maxDurationMS = max(DanmakuOverlayView.travelMS,
                            out.map { $0.durationMS }.max() ?? 0)
        laidOut = out
        // 304 渲染诊断：数据到齐后排布剩多少、时间覆盖到哪，
        // 与周期日志的 pos/到期数对照即可判定卡在排布还是绘制。
        Diag.log("danmaku", "排布 raw=\(items.count) laidOut=\(out.count) "
            + "车道=\(laneCount) 时间=\(Int(out.first?.timeMS ?? -1))"
            + "-\(Int(out.last?.timeMS ?? -1))")
    }
}

/// 弹幕飘字层：叠在视频层之上、控件条之下，allowsHitTesting=false 不挡手势。
/// 集成：
///   ZStack {
///       PlayerVC(player: controller.player)
///       DanmakuOverlayView(item: item, episode: currentEpisode,
///                          player: controller.player, settings: danmakuSettings)
///   }
/// episode 变化（集号或 vid）自动重置重拉；settings.enabled 关掉整层消失
/// 且不再拉取。横穿时长 9 秒、描边黑字底白字，与安卓 DanmakuView 一致。
struct DanmakuOverlayView: View {
    static let travelMS: Double = 9_000

    @EnvironmentObject var app: AppState
    let item: Item
    let episode: Episode
    let player: AVPlayer
    /// 弹幕上沿下限（pt）：避开顶栏标题；横屏视频竖屏状态传画面顶，
    /// 弹幕从画面顶起、不进上方黑边（安卓 DanmakuView.setTopInsetPx）。
    var topInset: CGFloat = 0
    var initialPositionSec: Double = 0
    @ObservedObject var settings: DanmakuSettings
    @StateObject private var controller = DanmakuController()
    @State private var lastHeight: CGFloat = 0

    private var episodeKey: String { item.id + "|" + episode.vid + "|" + String(episode.number) }

    var body: some View {
        Group {
            if settings.enabled {
                GeometryReader { geo in
                    // 304：恒定 TimelineView 驱动重绘，不再以 isPlaying
                    // 为门。旧版 isPlaying 靠周期观察者翻转，观察者被
                    // detach/未触发时 TimelineView 不存在，画布冻结在
                    // 取数完成那一刻——诊断 items=90 到齐、画面无弹幕
                    // 正是此形态。暂停时 currentTime 不动，画面自然静止。
                    TimelineView(.animation(minimumInterval: 1.0 / 30.0)) { _ in
                        canvas(size: geo.size)
                    }
                    .onAppear {
                        lastHeight = geo.size.height
                        updateLanes(size: geo.size)
                    }
                    .onChange(of: geo.size) { size in
                        lastHeight = size.height
                        updateLanes(size: size)
                    }
                }
            }
        }
        .allowsHitTesting(false)
        .onAppear {
            controller.attach(player: player)
            controller.reset(app: app, item: item, episode: episode,
                             settings: settings,
                             startPositionSec: initialPositionSec)
        }
        .onDisappear { controller.detach() }
        .onChange(of: episodeKey) { _ in
            // 304：切集时重绑观察者，防 onDisappear detach 后无人重挂
            controller.attach(player: player)
            controller.reset(app: app, item: item, episode: episode,
                             settings: settings, startPositionSec: 0)
        }
        .onChange(of: settings.enabled) { on in
            if on {
                controller.attach(player: player)
                controller.reset(app: app, item: item, episode: episode,
                                 settings: settings, force: true)
            }
        }
        .onChange(of: settings.fontSize) { _ in
            updateLanes(size: CGSize(width: controller.viewportWidthForLayout, height: lastHeight))
            controller.refreshLayout()
        }
        .onChange(of: settings.lanes) { _ in updateLanes(size: CGSize(width: controller.viewportWidthForLayout, height: lastHeight)) }
        .onChange(of: settings.area) { _ in updateLanes(size: CGSize(width: controller.viewportWidthForLayout, height: lastHeight)) }
        .onChange(of: settings.merge) { _ in controller.refreshLayout() }
        .onChange(of: topInset) { _ in
            updateLanes(size: CGSize(width: controller.viewportWidthForLayout, height: lastHeight))
        }
    }

    private func updateLanes(size: CGSize) {
        let height = size.height
        guard height > 0 else { return }
        let laneHeight = CGFloat(settings.fontSize) * 1.55
        let f = settings.area.fractions
        let areaTop = (settings.area == .top || settings.area == .full)
            ? max(height * f.top, topInset) : height * f.top
        let fit = max(1, Int((height * f.bottom - areaTop) / laneHeight))
        let count = settings.lanes > 0 ? min(settings.lanes, fit) : min(fit, 8)
        controller.setLaneCount(count, width: size.width)
    }

    private func canvas(size: CGSize) -> some View {
        let nowMS = max(0, player.currentTime().seconds) * 1000
        let items = controller.laidOut
        // 304：持久化异常值钳制，字号/透明度再小也不许画成不可见
        let fontSize = max(12, CGFloat(settings.fontSize))
        let laneHeight = fontSize * 1.55
        var areaTop = size.height * settings.area.fractions.top
        if (settings.area == .top || settings.area == .full) && topInset > areaTop {
            // 安卓同钳制：不许把弹幕区推出画面底
            areaTop = min(topInset,
                          max(areaTop, size.height * settings.area.fractions.bottom - laneHeight))
        }
        let alpha = min(1, max(0.4, Double(settings.alphaPercent) / 100.0))
        // 308：弃 Canvas/ResolvedText.shading，改 SwiftUI Text 直绘。
        // 307 诊断数据到齐、排布 24 条、时间窗覆盖播放段，画面仍
        // 无弹幕，Canvas 上色/锚点是剩余嫌疑；Text 前景色+四向
        // 描边副本与安卓 DanmakuView 同观感，无绘制层黑盒。
        let due = items.filter {
            nowMS >= $0.timeMS && nowMS <= $0.timeMS + $0.durationMS
        }
        let o = max(1.2, fontSize * 0.075)
        return ZStack(alignment: .topLeading) {
            Color.clear
            ForEach(due) { item in
                let elapsed = nowMS - item.timeMS
                let x = size.width
                    - size.width / CGFloat(Self.travelMS) * CGFloat(elapsed)
                let y = areaTop + CGFloat(item.lane) * laneHeight
                    + laneHeight / 2
                ZStack {
                    ForEach(Array([(-o, 0.0), (o, 0.0), (0.0, -o), (0.0, o)]
                            .enumerated()), id: \.offset) { _, d in
                        Text(item.text)
                            .font(.system(size: fontSize, weight: .bold))
                            .foregroundColor(.black.opacity(max(alpha, 0.92)))
                            .offset(x: CGFloat(d.0), y: CGFloat(d.1))
                    }
                    Text(item.text)
                        .font(.system(size: fontSize, weight: .bold))
                        .foregroundColor(.white.opacity(alpha))
                }
                .fixedSize()
                .position(x: x + item.textWidth / 2, y: y)
            }
        }
        .frame(width: size.width, height: size.height)
        .clipped()
    }
}

/// 弹幕设置面板：安卓手机形态（贴底居中小条、点空白收起），
/// 行序 开关/字号/密度/区域/透明/合并，选项与安卓 chips 逐项一致。
/// 集成：控件条弹幕钮 toggle 一个 @State，ZStack 底部叠本面板，
/// 外层自己加透明 scrim 点空白收起（安卓同）。
struct DanmakuSettingsPanel: View {
    @ObservedObject var settings: DanmakuSettings

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 10) {
                Text("弹幕").font(.system(size: 11)).foregroundColor(Color(red: 0.725, green: 0.737, blue: 0.769))
                    .frame(width: 44, alignment: .leading)
                Button {
                    settings.enabled.toggle()
                } label: {
                    Text(settings.enabled ? "开" : "关")
                        .font(.system(size: 12))
                        .foregroundColor(settings.enabled ? .black : .white)
                        .padding(.horizontal, 14)
                        .frame(height: 30)
                        .background(settings.enabled ? PlayerPanelColor.yellow : PlayerPanelColor.chip)
                        .clipShape(RoundedRectangle(cornerRadius: 8))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                Spacer()
            }
            .frame(height: 32)

            chipRow("字号", options: [(16, "小"), (22, "标准"), (28, "大"), (34, "特大")],
                    selected: settings.fontSize) { settings.fontSize = $0 }
            chipRow("密度", options: [(3, "稀"), (6, "标准"), (9, "密")],
                    selected: settings.lanes) { settings.lanes = $0 }
            HStack(spacing: 6) {
                rowLabel("区域")
                ForEach(DanmakuArea.allCases, id: \.self) { area in
                    chip(area.label, active: settings.area == area) { settings.area = area }
                }
                Spacer()
            }
            .frame(height: 32)
            chipRow("透明", options: [(40, "40%"), (70, "70%"), (85, "85%"), (100, "100%")],
                    selected: settings.alphaPercent) { settings.alphaPercent = $0 }
            HStack(spacing: 6) {
                rowLabel("合并")
                chip("相同合并", active: settings.merge) { settings.merge = true }
                chip("不合并", active: !settings.merge) { settings.merge = false }
                Spacer()
            }
            .frame(height: 32)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(PlayerPanelColor.shellAlt.opacity(0.95))
        .clipShape(RoundedRectangle(cornerRadius: 13))
        .overlay(RoundedRectangle(cornerRadius: 13)
            .stroke(PlayerPanelColor.goldStroke, lineWidth: 1))
        .shadow(color: .black.opacity(0.45), radius: 12, y: 4)
    }

    private func rowLabel(_ text: String) -> some View {
        Text(text).font(.system(size: 11))
            .foregroundColor(Color(red: 0.725, green: 0.737, blue: 0.769))
            .frame(width: 44, alignment: .leading)
    }

    private func chip(_ text: String, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(text)
                .font(.system(size: 12))
                .foregroundColor(active ? .black : .white)
                .padding(.horizontal, 10)
                .frame(height: 30)
                .background(active ? PlayerPanelColor.yellow : PlayerPanelColor.chip)
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func chipRow(_ label: String, options: [(Int, String)], selected: Int,
                         action: @escaping (Int) -> Void) -> some View {
        HStack(spacing: 6) {
            rowLabel(label)
            ForEach(options, id: \.0) { option in
                chip(option.1, active: selected == option.0) { action(option.0) }
            }
            Spacer()
        }
        .frame(height: 32)
    }
}

// MARK: - 2. 评论抽屉

struct EpisodeComment: Identifiable {
    var id: String
    var author: String
    var avatar: String
    var content: String
    var created: Double // 秒
    var likes: Int

    init(_ d: JSONDict) {
        id = d.str("id")
        author = d.str("author").isEmpty ? "匿名用户" : d.str("author")
        avatar = d.str("avatar")
        content = PlayerEmojiText.convert(d.str("content"))
        created = d.dbl("created")
        likes = d.int("likes")
    }
}

/// 分集评论右侧抽屉，安卓手机形态（CommentPanel + PlayerActivity.openComments）：
/// 右侧滑入、宽 min(340, 屏宽 86%)、上下留边（72/84）、深色圆角 18、
/// 标题「评论 · 第 N 集」、状态行「共 X 条 · 已显示 Y 条」、卡片列表
/// （作者金字 + 相对时间 + 正文 + 「赞 N」）、滑近底部自动续页（20 条/页
/// cursor）、失败才露「重试」钮、无关闭钮（点抽屉外 scrim 收起）。
/// 只读：后端无发评论/点赞接口，安卓同样不给按钮，这里不做假入口。
/// 私密源/无 vid：安卓点评论钮直接 toast「这一集没有评论」不开抽屉，
/// 集成方开之前先判 episode.vid；本视图兜底显示同文案空态。
///
/// 集成（叠加层形态，与安卓一致）：
///   @State private var showComments = false
///   ZStack { ...播放器...; if showComments {
///       CommentDrawerView(item: item, episode: ep, isPresented: $showComments)
///           .transition(.opacity) } }
///   开关时 withAnimation(.easeOut(duration: 0.2)) { showComments.toggle() }
/// 也可 .sheet 呈现（isPresented 传 .constant(true)，靠下滑关闭）。
struct CommentDrawerView: View {
    @EnvironmentObject var app: AppState
    let item: Item
    let episode: Episode
    @Binding var isPresented: Bool

    @State private var comments: [EpisodeComment] = []
    @State private var cursor = ""
    @State private var hasMore = false
    @State private var total = 0
    @State private var loading = false
    @State private var finished = false
    @State private var status = "正在读取…"
    @State private var failed = false
    @State private var appeared = false

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .trailing) {
                Color.black.opacity(0.4)
                    .ignoresSafeArea()
                    .onTapGesture { close() }
                panel
                    .frame(width: min(340, geo.size.width * 0.86))
                    .padding(.top, 72)
                    .padding(.bottom, 84)
                    .offset(x: appeared ? 0 : min(340, geo.size.width * 0.86))
            }
        }
        .onAppear {
            withAnimation(.easeOut(duration: 0.2)) { appeared = true }
            if comments.isEmpty && !loading && !finished { load() }
        }
    }

    private var panel: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("评论 · 第 \(episode.number) 集")
                .font(.system(size: 17, weight: .bold))
                .foregroundColor(.white)
            Text(status)
                .font(.system(size: 12))
                .foregroundColor(Color(red: 0.604, green: 0.627, blue: 0.667))
                .padding(.top, 6)
                .padding(.bottom, 8)
            ScrollView(showsIndicators: false) {
                LazyVStack(spacing: 8) {
                    ForEach(Array(comments.enumerated()), id: \.element.id) { index, comment in
                        row(comment)
                            .onAppear {
                                // 倒数两条就预加载下一页（安卓距底 80dp 同义）
                                if index >= comments.count - 2 { load() }
                            }
                    }
                }
            }
            if failed {
                Button { load() } label: {
                    Text("重试")
                        .font(.system(size: 13))
                        .foregroundColor(.white)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 10)
                        .background(Color(red: 0.149, green: 0.165, blue: 0.192))
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(.top, 8)
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 14)
        .padding(.bottom, 12)
        .frame(maxHeight: .infinity)
        .background(Color(red: 0.078, green: 0.082, blue: 0.098).opacity(0.95))
        .clipShape(RoundedRectangle(cornerRadius: 18))
        .shadow(color: .black.opacity(0.45), radius: 14, y: 4)
    }

    private func row(_ comment: EpisodeComment) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline) {
                Text(comment.author)
                    .font(.system(size: 12))
                    .foregroundColor(PlayerPanelColor.yellow)
                    .lineLimit(1)
                Spacer()
                Text(PlayerExtrasFormat.relative(comment.created))
                    .font(.system(size: 11))
                    .foregroundColor(Color(red: 0.541, green: 0.565, blue: 0.6))
            }
            Text(comment.content)
                .font(.system(size: 13))
                .foregroundColor(Color(red: 0.902, green: 0.91, blue: 0.925))
                .lineSpacing(2)
                .padding(.top, 5)
                .frame(maxWidth: .infinity, alignment: .leading)
            if comment.likes > 0 {
                Text("赞 \(comment.likes)")
                    .font(.system(size: 11))
                    .foregroundColor(Color(red: 0.541, green: 0.565, blue: 0.6))
                    .padding(.top, 4)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(Color(red: 0.114, green: 0.125, blue: 0.153))
        .clipShape(RoundedRectangle(cornerRadius: 12))
    }

    private func close() {
        withAnimation(.easeIn(duration: 0.16)) { appeared = false }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.16) {
            isPresented = false
        }
    }

    private func load() {
        guard !loading, !finished else { return }
        guard app.source == "hongguo", !episode.vid.isEmpty else {
            status = "这一集没有评论"
            finished = true
            return
        }
        loading = true
        failed = false
        let requestCursor = cursor
        Task {
            do {
                // 本地直连评论（照安卓），不走后端
                guard let d = await HongguoLocal.comments(
                    seriesId: item.id, episodeId: episode.vid,
                    cursor: requestCursor) else {
                    throw NSError(domain: "veyra", code: -1, userInfo: [
                        NSLocalizedDescriptionKey: "评论加载失败"])
                }
                let page = d.arr("items").map(EpisodeComment.init)
                    .filter { !$0.id.isEmpty && !$0.content.isEmpty }
                let known = Set(comments.map { $0.id })
                comments.append(contentsOf: page.filter { !known.contains($0.id) })
                cursor = d.str("nextCursor")
                hasMore = d.bool("hasMore") && !cursor.isEmpty
                finished = !hasMore
                total = d.int("total")
                status = comments.isEmpty ? "这一集还没有评论"
                    : (total > 0 ? "共 \(total) 条 · 已显示 \(comments.count) 条"
                                 : "已显示 \(comments.count) 条")
            } catch {
                status = error.localizedDescription
                failed = true
            }
            loading = false
        }
    }
}

// MARK: - 3. 投屏（后端设备中继 + AirPlay）

struct CastDevice: Identifiable, Hashable {
    var id: String
    var name: String
    var platform: String // tv / desktop / android / ...
    var online: Bool
    var model: String

    init(_ d: JSONDict) {
        id = d.str("id")
        platform = d.str("platform")
        name = d.str("name").isEmpty ? (platform == "desktop" ? "电脑" : "电视") : d.str("name")
        online = d.bool("online")
        model = d.str("model")
    }

    var isDesktop: Bool { platform == "desktop" }
    var tagText: String { (isDesktop ? "电脑" : "电视") + " · 在线" }
}

/// 投屏接口封装（与安卓 PlayerActivity.showCastDevices/castTo 同协议）。
/// 不是 Chromecast/DLNA：把剧 id/集号/进度推给同账号在线的电视/电脑端，
/// 对方自己解析播放地址。私密内容安卓直接拒绝，这里同样抛错。
enum CastService {
    /// 同账号在线的电视/电脑（安卓过滤口径：platform tv/desktop 且 online）。
    @MainActor
    static func devices(app: AppState) async throws -> [CastDevice] {
        if app.source != "hongguo" {
            throw APIError(message: "私密内容暂不支持投屏，切回公开内容再试")
        }
        if app.token.isEmpty {
            throw APIError(message: "登录后才能投屏")
        }
        let d = try await app.request("/api/devices", timeout: 10)
        return d.arr("devices").map(CastDevice.init)
            .filter { ($0.platform == "tv" || $0.platform == "desktop") && $0.online }
    }

    /// 下发投屏指令。positionSec/durationSec 为本机当前进度（秒，内部转毫秒）。
    @MainActor
    static func cast(app: AppState, device: CastDevice, item: Item,
                     episode: Int, positionSec: Double, durationSec: Double) async throws {
        _ = try await app.request("/api/devices/cast", method: "POST", body: [
            "deviceId": device.id,
            "source": "hongguo",
            "seriesId": item.id,
            "title": item.title,
            "cover": item.cover,
            "episode": episode,
            "position": Int(max(0, positionSec) * 1000),
            "duration": Int(max(0, durationSec) * 1000),
        ], timeout: 15)
    }

    // 停止投屏：后端没有 stop 指令，电视/电脑端只处理 cast/download，
    // 远端只能在设备上手动停；安卓也不给停止入口，投出即关面板。
}

/// 投屏设备面板，安卓形态（右下角 286 宽深棕黑圆角 + 金描边、设备行 48 高、
/// 点空白收起、投完立刻关面板；找设备/失败/无设备只 toast 不开面板）。
/// 集成：
///   if showCast { CastPanelView(item: item, episode: epNumber,
///       positionSec: controller.positionSec, durationSec: controller.durationSec,
///       isPresented: $showCast, onCast: { _ in controller.player.pause() }) }
/// onCast 里暂停本机（安卓：声音只从电视出）。
struct CastPanelView: View {
    @EnvironmentObject var app: AppState
    let item: Item
    let episode: Int
    let positionSec: Double
    let durationSec: Double
    @Binding var isPresented: Bool
    var onCast: ((CastDevice) -> Void)? = nil
    var onStopLocal: (() -> Void)? = nil

    @State private var devices: [CastDevice] = []
    @State private var sendingId: String? = nil

    var body: some View {
        // 安卓形态：找设备期间只有 toast，找不到/失败也只 toast 不开面板；
        // 找到在线设备才弹右下 286 面板，投出即关面板并暂停本机。
        ZStack(alignment: .bottomTrailing) {
            if !devices.isEmpty {
                Color.black.opacity(0.25)
                    .ignoresSafeArea()
                    .onTapGesture { isPresented = false }
                panel
                    .frame(width: 286)
                    .padding(.trailing, 13)
                    .padding(.bottom, 88)
            }
        }
        .task { await load() }
    }

    private var panel: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("投屏到设备")
                .font(.system(size: 20, weight: .bold))
                .foregroundColor(.white)
                .frame(height: 36)
            Text("同一账号下 \(devices.count) 台在线，选一台开始播")
                .font(.system(size: 12))
                .foregroundColor(PlayerPanelColor.subText)
                .frame(height: 30)
            ScrollView(showsIndicators: false) {
                VStack(spacing: 8) {
                    ForEach(devices) { device in
                        Button {
                            send(device)
                        } label: {
                            HStack {
                                Text(device.name)
                                    .font(.system(size: 14))
                                    .foregroundColor(.white)
                                    .lineLimit(1)
                                Spacer()
                                if sendingId == device.id {
                                    ProgressView().tint(.white)
                                } else {
                                    Text(device.tagText)
                                        .font(.system(size: 11))
                                        .foregroundColor(PlayerPanelColor.muted)
                                }
                            }
                            .padding(.horizontal, 12)
                            .frame(height: 48)
                            .background(PlayerPanelColor.row)
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(sendingId != nil)
                    }
                }
            }
            .frame(height: CGFloat(min(devices.count, 4)) * 56)
        }
        .padding(.horizontal, 18)
        .padding(.top, 18)
        .padding(.bottom, 16)
        .background(PlayerPanelColor.shell.opacity(0.97))
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12)
            .stroke(PlayerPanelColor.goldStroke, lineWidth: 1))
        .shadow(color: .black.opacity(0.45), radius: 14, y: 4)
    }

    private func load() async {
        app.showToast("正在找同一账号的电视…")
        do {
            devices = try await CastService.devices(app: app)
            if devices.isEmpty {
                app.showToast("没有在线的电视/电脑：确认设备已打开并登录同一账号")
                isPresented = false
            }
        } catch {
            app.showToast("读取设备失败：\(error.localizedDescription)")
            isPresented = false
        }
    }

    private func send(_ device: CastDevice) {
        sendingId = device.id
        app.showToast("正在投到 \(device.name)…")
        Task {
            do {
                try await CastService.cast(app: app, device: device, item: item,
                                           episode: episode,
                                           positionSec: positionSec,
                                           durationSec: durationSec)
                app.showToast("已投到 \(device.name) · 第 \(episode) 集")
                onCast?(device)
                isPresented = false
            } catch {
                app.showToast(error.localizedDescription)
            }
            sendingId = nil
        }
    }
}

/// AirPlay 路由选择器（系统 AVRoutePickerView）。集成：放控件条投屏钮旁，
/// 尺寸约 36x36。生效前提：AVPlayer.allowsExternalPlayback 保持默认 true，
/// 音频会话 .playback（PlayerController 已设）；后端转发流为普通 HTTP，
/// Apple TV 能直连后端地址时可播，后端在局域网外/需鉴权的流可能失败——
/// 这是 AirPlay 协议限制，投到 Veyra 电视端请用 CastPanelView。
struct AirPlayRoutePickerView: UIViewRepresentable {
    var tintColor: UIColor = .white
    var activeTintColor: UIColor = UIColor(red: 0.07, green: 0.72, blue: 0.65, alpha: 1)

    func makeUIView(context: Context) -> AVRoutePickerView {
        let view = AVRoutePickerView()
        view.tintColor = tintColor
        view.activeTintColor = activeTintColor
        view.prioritizesVideoDevices = true
        view.backgroundColor = .clear
        return view
    }

    func updateUIView(_ view: AVRoutePickerView, context: Context) {
        view.tintColor = tintColor
        view.activeTintColor = activeTintColor
    }
}

// MARK: - 4. 刷剧模式

/// AVPlayerLayer 承载（无控件）。gravity 由外部按视频横竖切换：
/// 竖屏视频铺满裁切（resizeAspectFill），横屏完整显示（resizeAspect），
/// 与安卓 BingeActivity 的 ZOOM/FIT 规则一致。
struct PlayerLayerView: UIViewRepresentable {
    let player: AVPlayer
    var gravity: AVLayerVideoGravity = .resizeAspectFill
    /// layer 就绪回调（画中画控制器绑 layer 用），刷剧等不需要时不传。
    var onLayer: ((AVPlayerLayer) -> Void)? = nil

    final class LayerView: UIView {
        override class var layerClass: AnyClass { AVPlayerLayer.self }
        var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }
    }

    func makeUIView(context: Context) -> LayerView {
        let view = LayerView()
        view.backgroundColor = .black
        view.playerLayer.player = player
        view.playerLayer.videoGravity = gravity
        if let onLayer {
            DispatchQueue.main.async { onLayer(view.playerLayer) }
        }
        return view
    }

    func updateUIView(_ view: LayerView, context: Context) {
        if view.playerLayer.player !== player { view.playerLayer.player = player }
        view.playerLayer.videoGravity = gravity
    }
}

/// 刷剧模式：竖屏全屏、上下滑换剧、自动播第 1 集（安卓 BingeActivity）。
/// 形态对齐安卓实物：海报垫底、视频铺满、底部液态玻璃卡（标题/简介/
/// 「查看详情」「观看全集」两钮）、右下切换悬浮钮退出；安卓刷剧没有
/// 点赞/收藏/评论侧栏，这里默认也不做——onBookmark/onComment 传了才在
/// 卡片按钮行多出对应入口（收藏走 app.toggleBookmark 多端同步）。
/// 底栏 dock 在本视图内复刻（iOS 刷剧是 fullScreenCover，外层底栏不在场）。
///
/// 数据：initialItems 传首页剧单则直接用（安卓 pool 入参）；不传则自拉
/// 随机池（题材抽样，见文件头注释），接近池尾自动补拉。私密源退回
/// 私密首页洗牌。播放走 app.detail + app.streamURL（后端转发），
/// 进度 5 秒节拍 + 切剧/退出时 app.recordProgress 写回；
/// 第 1 集播完且有多集 -> 进播放页播第 2 集（onOpenFull 或内部呈现
/// PlayerView），只有一集则自动滑下一部（安卓 onEpisodeEnded 同）。
///
/// 集成：.fullScreenCover(isPresented: $showBinge) { BingeView() }
/// 需要接管跳转时传 onOpenDetail/onOpenFull/onExit。
struct BingeView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    @Environment(\.presentationMode) var presentationMode

    var initialItems: [Item] = []
    var onOpenDetail: ((Item) -> Void)? = nil
    var onOpenFull: ((Item, Int) -> Void)? = nil
    var onExit: (() -> Void)? = nil
    var onBookmark: ((Item) -> Void)? = nil
    var onComment: ((Item, Episode) -> Void)? = nil

    @State private var pool: [Item] = []
    @State private var index = 0
    @State private var detail: AppState.DetailData? = nil
    @State private var loadingPool = true
    @State private var message: String? = nil
    @State private var dragY: CGFloat = 0
    @State private var animating = false
    @State private var gravity: AVLayerVideoGravity = .resizeAspectFill
    @State private var videoLandscape = false
    @State private var lastDragAt: Date? = nil
    @State private var lastDragY: CGFloat = 0
    @State private var dragVelocity: CGFloat = 0
    @State private var bookmarked = false
    @State private var showDetailSheet = false
    @State private var showFullSheet = false
    @State private var fullStartEpisode = 1

    @StateObject private var playerBox = BingePlayerBox()
    @State private var detailCache: [String: AppState.DetailData] = [:]
    @State private var loadToken = 0
    @State private var refilling = false
    @State private var started = false

    private var current: Item? {
        pool.indices.contains(index) ? pool[index] : nil
    }

    var body: some View {
        GeometryReader { geo in
            ZStack {
                Color.black.ignoresSafeArea()
                if let current {
                    page(item: current, isCurrent: true)
                        .offset(y: dragY)
                    if dragY < 0, pool.indices.contains(index + 1) {
                        page(item: pool[index + 1], isCurrent: false)
                            .offset(y: geo.size.height + dragY)
                    } else if dragY > 0, pool.indices.contains(index - 1) {
                        page(item: pool[index - 1], isCurrent: false)
                            .offset(y: -geo.size.height + dragY)
                    }
                } else if loadingPool {
                    VStack(spacing: 12) {
                        ProgressView().tint(.white)
                        Text("正在准备刷剧…").foregroundColor(.white.opacity(0.75))
                    }
                } else {
                    VStack(spacing: 12) {
                        Text(message ?? "暂时拿不到剧集，稍后再试")
                            .foregroundColor(.white.opacity(0.8))
                        Button { exit() } label: {
                            Text("退出").padding(.horizontal, 16).frame(height: 40)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .foregroundColor(PlayerPanelColor.yellow)
                    }
                }
                if let message, current != nil {
                    Text(message)
                        .font(.system(size: 13))
                        .foregroundColor(.white.opacity(0.8))
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24).padding(.vertical, 12)
                }
                bingeDock
                exitFab
            }
            .contentShape(Rectangle())
            .gesture(swipeGesture(height: geo.size.height,
                                  width: geo.size.width))
        }
        .ignoresSafeArea()
        .defersSystemEdges()
        .statusBar(hidden: true)
        .task { await start() }
        .onDisappear {
            saveProgress()
            playerBox.stop()
        }
        .fullScreenCover(isPresented: $showDetailSheet) {
            if let current {
                NavigationView {
                    // 303：详情是 cover 导航栈根，dismiss 在栈根
                    // no-op（Gy 连点返回钮 8 次无退实证）；注入
                    // onClose 走状态关闭，钮/侧滑/中央返回共用。
                    // 旧外层 edgeSwipeBack 与详情自带层双注册、
                    // 深层者胜出，等于没注册，一并删。
                    DetailView(item: current) {
                        showDetailSheet = false
                    }
                }
                .navigationViewStyle(.stack)
            }
        }
        .fullScreenCover(isPresented: $showFullSheet) {
            if let detail {
                NavigationView {
                    // 303：播放同为 cover 栈根，注入 onClose
                    PlayerView(item: detail.item, episodes: detail.episodes,
                               album: detail.album, startEpisode: fullStartEpisode,
                               resumeSec: 0) {
                        showFullSheet = false
                    }
                }
                .navigationViewStyle(.stack)
            }
        }
        .onChange(of: showDetailSheet) { shown in
            if shown { playerBox.player.pause() } else { playerBox.player.play() }
        }
        .onChange(of: showFullSheet) { shown in
            if shown { playerBox.player.pause() } else { playerBox.player.play() }
        }
    }

    // MARK: 页面

    private func page(item: Item, isCurrent: Bool) -> some View {
        ZStack(alignment: .bottomLeading) {
            Color.black
            let posterURLs = app.coverURLs(item)
            if !posterURLs.isEmpty {
                // 横屏视频 FIT 留黑边：海报模糊暗化垫底填边（安卓 applyPosterMode）
                CachedCoverImage(urls: posterURLs)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .clipped()
                    .blur(radius: isCurrent && videoLandscape ? 24 : 0)
                    .brightness(isCurrent && videoLandscape ? -0.25 : 0)
                    .ignoresSafeArea()
            }
            if isCurrent {
                PlayerLayerView(player: playerBox.player, gravity: gravity)
                    .ignoresSafeArea()
                // 305：刷剧此前根本没挂弹幕层。detail 须确属当前剧
                // 才挂，防切剧间隙拿上一部 vid 拉错；开关共用单例
                if app.source == "hongguo",
                   let ep = detail?.episodes.first,
                   detail?.item.id == item.id {
                    DanmakuOverlayView(item: item, episode: ep,
                                       player: playerBox.player,
                                       settings: .shared)
                        .ignoresSafeArea()
                        .allowsHitTesting(false)
                }
                infoCard(item: item)
            }
            // 邻页只有海报（安卓 neighbor），信息卡滑定后才随当前页出现
        }
    }

    /// 信息卡同安卓 .binge-card：margin 14/76/92、padding 14/15、圆角 10、
    /// 与底栏同材质玻璃，标题 16 粗、简介 12 两行、按钮行 gap9。
    private func infoCard(item: Item) -> some View {
        let dark = appearance.value.dark
        return VStack(alignment: .leading, spacing: 0) {
            Text(detail?.item.title ?? item.title)
                .font(.system(size: 16, weight: .bold))
                .foregroundColor(T.text(dark))
                .lineLimit(1)
            Text(cardDescription(item))
                .font(.system(size: 12))
                .foregroundColor(T.text(dark).opacity(0.7))
                .lineLimit(2)
                .lineSpacing(6)
                .padding(.top, 4)
            HStack(spacing: 9) {
                pillButton("查看详情", primary: false) { openDetail() }
                pillButton("观看全集", primary: true) { openFull(episode: 1) }
                if onBookmark != nil {
                    iconButton(bookmarked ? "star.fill" : "star",
                               active: bookmarked) {
                        Task {
                            bookmarked = await app.toggleBookmark(item)
                            app.showToast(bookmarked ? "已加入收藏（多端同步）" : "已取消收藏")
                            onBookmark?(item)
                        }
                    }
                }
                if onComment != nil, let ep = detail?.episodes.first {
                    iconButton("player_comment", active: false) { onComment?(item, ep) }
                }
                Spacer()
            }
            .padding(.top, 11)
        }
        .padding(.horizontal, 15)
        .padding(.vertical, 14)
        .glassPanel(dark: dark, radius: 10)
        .padding(.leading, 14)
        .padding(.trailing, 76)
        .padding(.bottom, 92)
    }

    /// 刷剧底栏（安卓 BingeActivity buildDock / 首页全局底栏同形态）：
    /// 高 64、边距 14/12、圆角 22 玻璃，首页态高亮。点任一 tab 退出刷剧
    /// 回传统首页（iOS 壳层无 tab 回调，目标 tab 待父级接线，见报告）。
    private var bingeDock: some View {
        let dark = appearance.value.dark
        let tabs = [("house", "首页"), ("film", "剧场"),
                    ("sparkles", "AI"), ("person", "我的")]
        return VStack {
            Spacer()
            HStack(spacing: 0) {
                ForEach(tabs.indices, id: \.self) { i in
                    Button { exit() } label: {
                        VStack(spacing: 3) {
                            Image(systemName: tabs[i].0)
                                .font(.system(size: 19, weight: i == 0 ? .bold : .regular))
                                .frame(height: 22)
                            Text(tabs[i].1)
                                .font(.system(size: 11, weight: i == 0 ? .bold : .regular))
                        }
                        .frame(maxWidth: .infinity)
                        .frame(height: 54)
                        .background(i == 0 ? Color.white.opacity(dark ? 0.10 : 0.06)
                                           : Color.clear)
                        .foregroundColor(i == 0
                                         ? (dark ? T.hex(0xE8C879) : T.hex(0x20180A))
                                         : (dark ? T.hex(0xD9D2C3) : T.hex(0x4F4B42)))
                        .clipShape(RoundedRectangle(cornerRadius: 17))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 5)
            .frame(height: 64)
            .glassPanel(dark: dark, radius: 22)
            .padding(.horizontal, 14)
            .padding(.bottom, 12)
        }
    }

    private func cardDescription(_ item: Item) -> String {
        if let text = detail?.item.description, !text.isEmpty { return text }
        return item.description.isEmpty ? "正在加载…" : item.description
    }

    private func pillButton(_ text: String, primary: Bool,
                            action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(text)
                .font(.system(size: 13, weight: .bold))
                .foregroundColor(primary ? T.accentInk : T.text(appearance.value.dark))
                .padding(.horizontal, 15)
                .padding(.vertical, 8)
                .background(primary ? T.accent
                                    : T.surface(appearance.value.dark).opacity(0.46))
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8)
                    .stroke(primary ? Color.clear
                            : T.text(appearance.value.dark).opacity(0.14), lineWidth: 1))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func iconButton(_ systemName: String, active: Bool,
                            action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Group {
                if systemName.hasPrefix("player_") {
                    // 与手机/电视同一套控件图标（Gy 图标包）
                    Image(systemName).resizable().scaledToFit().frame(width: 22, height: 22)
                } else {
                    Image(systemName: systemName).font(.system(size: 16))
                }
            }
                .foregroundColor(active ? PlayerPanelColor.yellow : .white)
                .frame(width: 38, height: 38)
                .background(Color.white.opacity(0.14))
                .clipShape(Circle())
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
    }

    private var exitFab: some View {
        VStack {
            Spacer()
            HStack {
                Spacer()
                Button { exit() } label: {
                    Image(systemName: "arrow.left.arrow.right")
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundColor(appearance.value.dark
                                         ? T.hex(0xE8C879) : T.hex(0x20180A))
                        .frame(width: 52, height: 52)
                        .glassPanel(dark: appearance.value.dark, radius: 26)
                        .clipShape(Circle())
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .padding(.trailing, 16)
                .padding(.bottom, 96)
            }
        }
    }

    // MARK: 手势（安卓：>14 起滑、边界阻尼 0.35、>120 切剧、300ms 动画）

    private func swipeGesture(height: CGFloat,
                              width: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 14)
            .onChanged { value in
                guard !animating, current != nil else { return }
                // 双侧边缘起手横滑=逐层返回（EdgeSwipeBack），
                // 刷剧切剧手势让位不跟移、不切剧
                if (value.startLocation.x <= EdgeBackMetrics.edgeWidth
                    || value.startLocation.x
                        >= width - EdgeBackMetrics.edgeWidth),
                   abs(value.translation.width)
                    > abs(value.translation.height) {
                    dragY = 0
                    return
                }
                // 1:1 跟手、边界不阻尼（安卓 BingeEngine.dragMove）
                dragY = min(max(-height, value.translation.height), height)
                let now = Date()
                if let lastDragAt {
                    let dt = now.timeIntervalSince(lastDragAt)
                    if dt > 0.001 {
                        dragVelocity = (value.translation.height - lastDragY) / CGFloat(dt)
                    }
                }
                lastDragAt = now
                lastDragY = value.translation.height
            }
            .onEnded { value in
                guard !animating else { return }
                if (value.startLocation.x <= EdgeBackMetrics.edgeWidth
                    || value.startLocation.x
                        >= width - EdgeBackMetrics.edgeWidth),
                   abs(value.translation.width)
                    > abs(value.translation.height) {
                    dragY = 0
                    lastDragAt = nil
                    return
                }
                lastDragAt = nil
                let dy = dragY
                let direction = dy < 0 ? 1 : -1
                // 慢滑过 max(64, 屏高10%) 切；快滑速度>780 且位移>14 切
                let far = abs(dy) > max(64, height * 0.10)
                let fling = abs(dragVelocity) > 780 && abs(dy) > 14
                    && (dragVelocity < 0) == (dy < 0)
                dragVelocity = 0
                if (far || fling), pool.indices.contains(index + direction) {
                    advance(direction, height: height, moved: abs(dy))
                } else {
                    withAnimation(.easeOut(duration: 0.18)) { dragY = 0 }
                }
            }
    }

    private func advance(_ direction: Int, height: CGFloat, moved: CGFloat = 0) {
        let target = index + direction
        guard pool.indices.contains(target) else {
            withAnimation(.easeOut(duration: 0.18)) { dragY = 0 }
            return
        }
        saveProgress()
        animating = true
        // 时长按剩余距离收 140~260ms（安卓 dragEnd）
        let duration = max(0.14, min(0.26,
            0.26 * Double(max(0.25, 1 - moved / max(1, height)))))
        withAnimation(.easeOut(duration: duration)) {
            dragY = direction > 0 ? -height : height
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + duration) {
            playerBox.player.pause()
            index = target
            dragY = 0
            animating = false
            Task { await loadShow() }
            maybeRefill()
        }
    }

    // MARK: 数据与播放

    private func start() async {
        // 从详情/播放覆盖页返回会再次触发 .task：只首启拉池，之后续播
        if started {
            if !showDetailSheet && !showFullSheet { playerBox.player.play() }
            return
        }
        started = true
        playerBox.onTick = { pos, dur in
            Task { @MainActor in
                self.saveProgress(positionSec: pos, durationSec: dur)
                self.updateGravity()
            }
        }
        playerBox.onEnded = {
            Task { @MainActor in self.episodeEnded() }
        }
        if !initialItems.isEmpty {
            pool = dedupe(initialItems)
        } else {
            pool = await fetchRandomPool()
        }
        loadingPool = false
        if pool.isEmpty {
            message = "暂时拿不到剧集，稍后再试"
            return
        }
        index = 0
        await loadShow()
    }

    /// 随机池（安卓 HongguoRandomFeed 同口径，秒开版）：
    /// 短剧/漫剧题材各抽 3 个，第一轮 6 题材第 1 页并行拉、每页
    /// 8 秒封顶（安卓 future.get(8s)），拿到就先播——旧版等全部
    /// 18 页才出画面，且随机页盲跳 2...50 越界 404 后每页再走
    /// 后端兜底等 30 秒、每题材串行 3 页，后端不通时准备几十秒
    /// 起步。随机跳页改后台补：按第 1 页学到的 totalPages 在界内
    /// 随机跳 2 页/题材并行补进池尾，不挡首帧。池页本地直连
    /// （genrePoolPage），不问后端；本地全挂才兜底 all 第一页。
    private func fetchRandomPool() async -> [Item] {
        if app.source != "hongguo" {
            // 私密源无随机池（安卓返回空退回首页），这里退回私密首页洗牌
            if let page = try? await app.wallPage(kind: "private-home", slug: "", page: 1) {
                return dedupe(page.items).shuffled()
            }
            return []
        }
        let t0 = Date()
        let tags = await capped(8) { await self.app.tags() } ?? []
        let shorts = tags.filter { $0.group == "short" }.shuffled().prefix(3)
        let comics = tags.filter { $0.group == "comic" }.shuffled().prefix(3)
        let picked = Array(shorts) + Array(comics)
        Diag.log("feed", "随机池 tags=\(tags.count) 抽中="
            + picked.map(\.slug).joined(separator: ","))
        if picked.isEmpty {
            return await fallbackPool()
        }
        // 第一轮：第 1 页并行 + 学总页数
        var firstItems: [Item] = []
        var totals: [(slug: String, total: Int)] = []
        await withTaskGroup(of: (String, [Item], Int).self) { group in
            for tag in picked {
                group.addTask { @MainActor in
                    let got = await self.capped(8) {
                        await HongguoLocal.genrePoolPage(slug: tag.slug, page: 1)
                    } ?? nil
                    return (tag.slug, got?.items ?? [], got?.totalPages ?? 1)
                }
            }
            for await (slug, items, total) in group {
                firstItems.append(contentsOf: items)
                totals.append((slug, total))
            }
        }
        let pool = dedupe(firstItems).shuffled()
        Diag.log("feed", "随机池首轮 条数=\(pool.count) 耗时="
            + "\(Int(Date().timeIntervalSince(t0) * 1000))ms")
        if pool.isEmpty {
            return await fallbackPool()
        }
        appendRandomPages(totals)
        return pool
    }

    /// 后台随机跳页补池：每题材在 totalPages 界内随机 2 页并行，
    /// 每页 8 秒封顶，补进池尾去重；不挡首帧（安卓第二轮同抽样，
    /// 只是不等它播）。池尾补拉 maybeRefill 仍在。
    private func appendRandomPages(_ totals: [(slug: String, total: Int)]) {
        Task { @MainActor in
            var extra: [Item] = []
            await withTaskGroup(of: [Item].self) { group in
                for (slug, total) in totals where total > 1 {
                    for _ in 0..<2 {
                        let page = Int.random(in: 2...total)
                        group.addTask { @MainActor in
                            let got = await self.capped(8) {
                                await HongguoLocal.genrePoolPage(
                                    slug: slug, page: page)
                            } ?? nil
                            return got?.items ?? []
                        }
                    }
                }
                for await items in group { extra.append(contentsOf: items) }
            }
            let known = Set(pool.map(\.id))
            let fresh = dedupe(extra).filter { !known.contains($0.id) }
                .shuffled()
            if !fresh.isEmpty {
                pool.append(contentsOf: fresh)
                Diag.log("feed", "随机池后台补页 +\(fresh.count) 池=\(pool.count)")
            }
        }
    }

    /// 池空兜底 all 第一页：题材链全挂时刷剧也不空白。
    /// 本地直连先行 8 秒封顶，本地拿不到才问后端（同样封顶），
    /// 不再无上限等后端 30 秒。
    private func fallbackPool() async -> [Item] {
        Diag.log("feed", "随机池兜底 all 第一页")
        if let got = await capped(8, {
            await HongguoLocal.catalog(kind: "all", slug: "", page: 1)
        }) ?? nil {
            let items = dedupe(got.items).shuffled()
            if !items.isEmpty { return items }
        }
        if let items = await capped(8, {
            (try? await self.app.wallPage(kind: "all", slug: "", page: 1))?.items
        }) ?? nil {
            return dedupe(items).shuffled()
        }
        Diag.log("feed", "随机池兜底 all 第一页也失败")
        return []
    }

    /// 单请求封顶（安卓 future.get(8s)）：超时丢弃这一页，
    /// 不让一页慢请求拖住整池准备。
    private func capped<T>(_ seconds: Double,
                           _ op: @escaping () async -> T?) async -> T? {
        await withTaskGroup(of: T?.self) { group in
            group.addTask { await op() }
            group.addTask {
                try? await Task.sleep(nanoseconds: UInt64(seconds * 1e9))
                return nil
            }
            let first = await group.next() ?? nil
            group.cancelAll()
            return first
        }
    }

    private func maybeRefill() {
        guard !refilling, pool.count - index <= 30, initialItems.isEmpty else { return }
        refilling = true
        Task {
            let more = await fetchRandomPool()
            let known = Set(pool.map { $0.id })
            pool.append(contentsOf: more.filter { !known.contains($0.id) })
            refilling = false
        }
    }

    private func dedupe(_ items: [Item]) -> [Item] {
        var seen: Set<String> = []
        return items.filter { !$0.id.isEmpty && !$0.cover.isEmpty && seen.insert($0.id).inserted }
    }

    private func loadShow() async {
        guard let item = current else { return }
        loadToken += 1
        let token = loadToken
        detail = detailCache[item.id]
        bookmarked = app.isBookmarked(item.id)
        message = nil // 加载中只露海报+简介「正在加载…」，不弹取流提示
        do {
            let loaded: AppState.DetailData
            if let cached = detailCache[item.id] {
                loaded = cached
            } else {
                loaded = try await app.detail(item)
                detailCache[item.id] = loaded
            }
            guard token == loadToken, current?.id == item.id else { return }
            detail = loaded
            guard let first = loaded.episodes.first else {
                throw APIError(message: "该剧暂无可播放的选集")
            }
            let url = try await app.streamURL(item: loaded.item, episode: first,
                                              album: loaded.album)
            guard token == loadToken, current?.id == item.id else { return }
            message = nil
            let progress = app.progressOf(item.id)
            let resume = (progress?.episode == first.number && progress?.completed == false)
                ? (progress?.positionMs ?? 0) / 1000 : 0
            playerBox.play(url: url, resumeSec: resume)
            prefetchNext()
        } catch {
            guard token == loadToken else { return }
            message = "加载失败: \(error.localizedDescription)\n上滑换一部"
        }
    }

    /// 预取后面三部的详情，滑到即播（安卓 prefetcher 同）。
    private func prefetchNext() {
        for offset in 1...3 {
            let target = index + offset
            guard pool.indices.contains(target) else { continue }
            let item = pool[target]
            if detailCache[item.id] != nil { continue }
            Task {
                if let loaded = try? await app.detail(item) {
                    detailCache[item.id] = loaded
                }
            }
        }
    }

    private func updateGravity() {
        guard let size = playerBox.player.currentItem?.presentationSize,
              size.width > 0, size.height > 0 else { return }
        let next: AVLayerVideoGravity = size.height >= size.width
            ? .resizeAspectFill : .resizeAspect
        if next != gravity { gravity = next }
        let landscape = size.width > size.height
        if landscape != videoLandscape { videoLandscape = landscape }
    }

    private func episodeEnded() {
        guard let detail else { return }
        saveProgress()
        if detail.episodes.count > 1 {
            openFull(episode: 2)
        } else if index < pool.count - 1 {
            advance(1, height: UIScreen.main.bounds.height)
        }
    }

    private func saveProgress(positionSec: Double? = nil, durationSec: Double? = nil) {
        guard current != nil, let detail else { return }
        let pos = positionSec ?? playerBox.positionSec
        let dur = durationSec ?? playerBox.durationSec
        guard pos > 0 else { return }
        Task {
            await app.recordProgress(item: detail.item, episode: 1,
                                     positionMs: pos * 1000,
                                     durationMs: dur * 1000,
                                     episodeCount: detail.episodes.count)
        }
    }

    private func openDetail() {
        guard let item = current else { return }
        saveProgress()
        if let onOpenDetail {
            onOpenDetail(item)
        } else {
            showDetailSheet = true
        }
    }

    private func openFull(episode: Int) {
        guard let item = current else { return }
        saveProgress()
        if let onOpenFull {
            onOpenFull(item, episode)
        } else {
            fullStartEpisode = episode
            showFullSheet = true
        }
    }

    private func exit() {
        saveProgress()
        playerBox.stop()
        if let onExit {
            onExit()
        } else {
            presentationMode.wrappedValue.dismiss()
        }
    }
}

/// 刷剧专用播放器盒：单 AVPlayer 复用、5 秒进度节拍、播完回调。
@MainActor
final class BingePlayerBox: ObservableObject {
    let player = AVPlayer()
    var onTick: ((Double, Double) -> Void)? = nil
    var onEnded: (() -> Void)? = nil
    private var timeObserver: Any? = nil
    private var endObserver: NSObjectProtocol? = nil

    init() {
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
        try? AVAudioSession.sharedInstance().setActive(true)
        var lastSave = Date.distantPast
        timeObserver = player.addPeriodicTimeObserver(
            forInterval: CMTime(seconds: 1, preferredTimescale: 1), queue: .main
        ) { [weak self] _ in
            guard let self else { return }
            if Date().timeIntervalSince(lastSave) > 5, self.positionSec > 0 {
                lastSave = Date()
                self.onTick?(self.positionSec, self.durationSec)
            }
        }
    }

    var positionSec: Double {
        let t = player.currentTime().seconds
        return t.isFinite ? t : 0
    }
    var durationSec: Double {
        let d = player.currentItem?.duration.seconds ?? 0
        return d.isFinite ? d : 0
    }

    private var statusObservation: NSKeyValueObservation? = nil
    private var playGeneration = 0

    func play(url: URL, resumeSec: Double) {
        playGeneration += 1
        let generation = playGeneration
        // 与主播放器同口径：等 readyToPlay 再 seek+play()，就绪前不起播，
        // 避免缓冲期时钟空走、画面后到与进度错位；绝不直接设 rate。
        player.automaticallyWaitsToMinimizeStalling = true
        let item = AVPlayerItem(asset: HongguoStreamLoader.makeAsset(url: url))
        player.replaceCurrentItem(with: item)
        if let endObserver {
            NotificationCenter.default.removeObserver(endObserver)
        }
        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main
        ) { [weak self] _ in
            self?.onEnded?()
        }
        statusObservation?.invalidate()
        statusObservation = item.observe(\.status, options: [.initial, .new]) { [weak self] item, _ in
            Task { @MainActor in
                guard let self, generation == self.playGeneration,
                      item.status == .readyToPlay else { return }
                if resumeSec > 3 {
                    self.player.seek(
                        to: CMTime(seconds: resumeSec, preferredTimescale: 600),
                        toleranceBefore: .zero, toleranceAfter: .zero
                    ) { [weak self] _ in
                        Task { @MainActor in
                            guard let self, generation == self.playGeneration else { return }
                            self.player.play()
                        }
                    }
                } else {
                    self.player.play()
                }
            }
        }
    }

    func stop() {
        // 只暂停不清观察者：从覆盖页返回续播还要靠节拍存进度，
        // 观察者随盒子释放（weak self 不成环）。
        player.pause()
    }
}

// MARK: - 5. 私密切源全屏过渡

/// 私密模式启动动画，规则对齐 intro.js（手机/电视/WebUI 共用）：
/// 全屏黑底铺满、视频 contain（16:9 片头竖屏不裁字）、无控件、
/// 点击/滑动全部吞掉、保留声音、播完/出错/9 秒超时淡出 0.26 秒后回调。
/// 视频源后端 GET <backend>/intro.mp4（免登录）。
/// 集成：
///   @State private var showIntro = false
///   .fullScreenCover(isPresented: $showIntro) {
///       PrivateIntroView { showIntro = false; app.switchSource(siteId) } }
/// onFinished 只回调一次；后端地址为空时立即回调不黑屏卡死。
struct PrivateIntroView: View {
    @EnvironmentObject var app: AppState
    var maxSeconds: Double = 9
    var onFinished: () -> Void

    @StateObject private var box = PrivateIntroBox()
    @State private var opacity: Double = 1
    @State private var finished = false

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            PlayerLayerView(player: box.player, gravity: .resizeAspect)
                .ignoresSafeArea()
        }
        .opacity(opacity)
        .contentShape(Rectangle())
        .onTapGesture { } // 吞输入：这是动画不是播放器
        .gesture(DragGesture(minimumDistance: 0).onChanged { _ in })
        .statusBar(hidden: true)
        .onAppear { start() }
        .onDisappear { box.stop() }
    }

    private func start() {
        guard let url = URL(string: app.backend + "/intro.mp4"),
              !app.backend.isEmpty else {
            finish()
            return
        }
        box.onEnded = { finish() }
        box.play(url: url)
        DispatchQueue.main.asyncAfter(deadline: .now() + maxSeconds) {
            finish()
        }
    }

    private func finish() {
        guard !finished else { return }
        finished = true
        withAnimation(.easeOut(duration: 0.26)) { opacity = 0 }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.28) {
            box.stop()
            onFinished()
        }
    }
}

@MainActor
final class PrivateIntroBox: ObservableObject {
    let player = AVPlayer()
    var onEnded: (() -> Void)? = nil
    private var endObserver: NSObjectProtocol? = nil
    private var failObserver: NSObjectProtocol? = nil

    func play(url: URL) {
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
        try? AVAudioSession.sharedInstance().setActive(true)
        let item = AVPlayerItem(asset: HongguoStreamLoader.makeAsset(url: url))
        player.replaceCurrentItem(with: item)
        player.isMuted = false
        player.volume = 1
        if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
        if let failObserver { NotificationCenter.default.removeObserver(failObserver) }
        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main
        ) { [weak self] _ in self?.onEnded?() }
        failObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemFailedToPlayToEndTime, object: item, queue: .main
        ) { [weak self] _ in self?.onEnded?() }
        player.play()
    }

    func stop() {
        player.pause()
        if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
        if let failObserver { NotificationCenter.default.removeObserver(failObserver) }
        endObserver = nil
        failObserver = nil
    }
}

// MARK: - 6. 播放器手势层

/// 播放器手势层，逐项对齐安卓 PlayerActivity.handleGesture：
/// - 横滑控进度：全宽滑动 = 时长/5，松手才 seek；气泡显示目标/总长
///   （安卓气泡带预览小窗，这里用 AVAssetImageGenerator 抽帧，抽不到只显时间）
/// - 竖滑切集：画面跟手提示「继续滑动/松手切到第 N 集」，阈值
///   max(76, 高度 12%)，到头提示已经是第一/最后一集
/// - 长按 2 倍速：按住约 0.5 秒进入，松开恢复 baseRate；长按中下滑
///   超过 64 可锁定/解锁 2×（安卓 speedLocked，震动 + 提示）
/// - 双击暂停/继续（安卓双击不是快进）；单击延迟 0.3 秒判双击后
///   回调 onToggleControls（安卓单击显隐控件条）
/// - 亮度/音量：安卓没有此手势（横屏靠音量滑杆、Pad 靠系统音量键），
///   默认关；enableEdgeBrightnessVolume=true 时竖滑从左右边缘 15% 起手
///   分别调亮度/播放器音量，中间区域仍切集。
/// 双击快进同理安卓没有：onDoubleTapSeek 传了才启用（左/右三分之一
/// 双击 ±10 秒，中间双击仍暂停），不传即安卓原样。
///
/// 集成（叠在视频层之上、控件条之下；与 AVPlayerViewController 自带
/// 控件互斥，用它就把 showsPlaybackControls 关掉自绘控件条）：
///   ZStack {
///       PlayerVC(player: controller.player) // showsPlaybackControls=false
///       DanmakuOverlayView(...)
///       PlayerGestureLayerView(
///           player: controller.player,
///           baseRate: controller.rate,
///           currentEpisode: controller.episode,
///           episodeCount: episodes.count,
///           onToggleControls: { controlsShown.toggle() },
///           onStepEpisode: { step($0) })
///       if controlsShown { controlBar }
///   }
/// 或修饰符：videoView.playerGestures(player:..., onStepEpisode:...)
/// 顶/底 20pt 内起手忽略（给系统手势留边，安卓 edgeGestureStart 同义）。
struct PlayerGestureLayerView: View {
    let player: AVPlayer
    var baseRate: Float = 1
    var currentEpisode: Int = 1
    var episodeCount: Int = 1
    var enableEdgeBrightnessVolume: Bool = false
    var showSeekThumbnail: Bool = true
    var onToggleControls: () -> Void = {}
    var onTogglePlay: (() -> Void)? = nil // 不传则直接 player.play/pause
    var onSeek: ((Double) -> Void)? = nil // 不传则直接 player.seek
    var onStepEpisode: (Int) -> Void = { _ in } // +1 下一集 / -1 上一集
    var onDoubleTapSeek: ((Double) -> Void)? = nil // ±10 秒，传了才启用
    var onRateLocked: ((Bool) -> Void)? = nil
    /// 切集预览海报（无 standby 首帧时安卓用当前帧/海报顶上，这里用封面）
    var previewURLs: [URL] = []
    var videoAspect: CGFloat = 9.0 / 16.0
    /// 外部托管锁定态（倍速槽显「锁」、选倍速解锁）；不传走内部状态
    var speedLockedBinding: Binding<Bool>? = nil
    /// 媒体层跟手位移（offset, 是否动画）：常驻背景不动、预览不拼接
    var onVerticalDrag: ((CGFloat, Bool) -> Void)? = nil
    var onHoldStart: (() -> Void)? = nil

    private enum Mode { case idle, pending, horizontal, vertical, hold, edge }
    @State private var mode: Mode = .idle
    @State private var startPoint: CGPoint = .zero
    @State private var seekStartSec: Double = 0
    @State private var seekTargetSec: Double = 0
    @State private var dragY: CGFloat = 0
    @State private var holdToggled = false
    @State private var speedLockedInternal = false
    private var speedLocked: Bool {
        get { speedLockedBinding?.wrappedValue ?? speedLockedInternal }
        nonmutating set {
            if let speedLockedBinding { speedLockedBinding.wrappedValue = newValue }
            else { speedLockedInternal = newValue }
        }
    }
    @State private var lastTapAt: Date = .distantPast
    @State private var lastTapPoint: CGPoint = .zero
    @State private var singleTapTask: Task<Void, Never>? = nil
    @State private var longPressTask: Task<Void, Never>? = nil
    @State private var seekThumbnail: UIImage? = nil
    @State private var thumbnailGenerator: AVAssetImageGenerator? = nil
    @State private var thumbnailBucket: Int = -1
    @State private var edgeValue: Double = 0
    @State private var edgeIsBrightness = true
    @State private var edgeStartValue: Double = 0
    @State private var hintText: String? = nil
    @State private var previewTranslation: CGFloat? = nil
    @State private var switching = false

    var body: some View {
        GeometryReader { geo in
            ZStack {
                // 切集预览：从底边（下一集）/顶边（上一集）升起，顶边升到
                // 屏幕中点钳制停住，中间隔常驻背景不与当前视频拼接
                if let previewTranslation, !previewURLs.isEmpty {
                    let contentH = min(geo.size.height,
                                       geo.size.width / max(0.2, videoAspect))
                    CachedCoverImage(urls: previewURLs)
                        .frame(width: geo.size.width, height: contentH)
                        .clipped()
                        .offset(y: previewTranslation)
                        .allowsHitTesting(false)
                }
                Color.clear
                    .contentShape(Rectangle())
                    .gesture(dragGesture(size: geo.size))
                if mode == .horizontal {
                    seekBubble(size: geo.size)
                }
                if mode == .hold {
                    VStack {
                        Text(speedLocked ? "已锁定 2×" : "2×")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundColor(.white)
                            .padding(.horizontal, 12).padding(.vertical, 6)
                            .background(Color.black.opacity(0.55))
                            .clipShape(Capsule())
                            // 播放页忽略安全区：按刘海 inset 下移，别压进刘海
                            .padding(.top, geo.safeAreaInsets.top + 18)
                        Spacer()
                    }
                }
                if mode == .edge {
                    hintPill((edgeIsBrightness ? "亮度 " : "音量 ")
                             + "\(Int((edgeValue * 100).rounded()))%",
                             topInset: geo.safeAreaInsets.top)
                }
            }
        }
    }

    /// seek 气泡（安卓 buildSeekPreview 手机形态）：136x105（横屏 160x112），
    /// 只显目标时间，横向跟随进度比例、纵向贴控件条上方。
    private func seekBubble(size: CGSize) -> some View {
        let landscape = size.width > size.height
        let w: CGFloat = landscape ? 160 : 136
        let h: CGFloat = landscape ? 112 : 105
        let fraction = durationSec > 0 ? seekTargetSec / durationSec : 0
        return VStack(spacing: 0) {
            ZStack {
                T.hex(0x151719)
                if showSeekThumbnail, let seekThumbnail {
                    Image(uiImage: seekThumbnail)
                        .resizable().scaledToFill()
                        .clipped()
                } else {
                    Text("暂无法预览").font(.system(size: 11))
                        .foregroundColor(T.hex(0xD4D0C6))
                }
            }
            Text(PlayerExtrasFormat.time(seekTargetSec))
                .font(.system(size: 12)).foregroundColor(.white)
                .frame(height: 22)
        }
        .padding(.horizontal, 5).padding(.top, 5).padding(.bottom, 3)
        .frame(width: w, height: h)
        .background(T.hex(0x222528).opacity(0.95))
        .clipShape(RoundedRectangle(cornerRadius: 11))
        .overlay(RoundedRectangle(cornerRadius: 11)
            .stroke(T.hex(0x8D7A4E), lineWidth: 1))
        .shadow(color: .black.opacity(0.45), radius: 10, y: 3)
        .position(x: min(max(w / 2 + 8, size.width * CGFloat(fraction)),
                         max(w / 2 + 8, size.width - w / 2 - 8)),
                  y: max(72 + h / 2, size.height - 105 - h / 2 - 12))
        .allowsHitTesting(false)
    }

    private func hintPill(_ text: String, topInset: CGFloat = 0) -> some View {
        VStack {
            Text(text)
                .font(.system(size: 13, weight: .semibold))
                .foregroundColor(.white)
                .padding(.horizontal, 14).padding(.vertical, 8)
                .background(Color.black.opacity(0.6))
                .clipShape(Capsule())
                .padding(.top, topInset + 18)
            Spacer()
        }
    }

    private var durationSec: Double {
        let d = player.currentItem?.duration.seconds ?? 0
        return d.isFinite ? d : 0
    }
    private var positionSec: Double {
        let t = player.currentTime().seconds
        return t.isFinite ? t : 0
    }

    private func dragGesture(size: CGSize) -> some Gesture {
        DragGesture(minimumDistance: 0)
            .onChanged { value in
                if mode == .idle {
                    begin(value: value, size: size)
                    return
                }
                let dx = value.translation.width
                let dy = value.translation.height
                if mode == .pending {
                    if hypot(dx, dy) < 10 { return }
                    longPressTask?.cancel()
                    lastTapAt = .distantPast
                    if enableEdgeBrightnessVolume,
                       abs(dy) >= abs(dx),
                       startPoint.x < size.width * 0.15 || startPoint.x > size.width * 0.85 {
                        mode = .edge
                        edgeIsBrightness = startPoint.x < size.width * 0.15
                        edgeStartValue = edgeIsBrightness
                            ? Double(UIScreen.main.brightness) : Double(player.volume)
                        edgeValue = edgeStartValue
                    } else if abs(dx) > abs(dy) * 1.15, durationSec > 0 {
                        mode = .horizontal
                        seekStartSec = positionSec
                        seekTargetSec = seekStartSec
                        thumbnailBucket = -1
                        seekThumbnail = nil
                    } else {
                        mode = .vertical
                    }
                }
                switch mode {
                case .horizontal:
                    let range = durationSec / 5
                    seekTargetSec = min(max(0, seekStartSec
                        + Double(dx / max(1, size.width)) * range), durationSec)
                    updateThumbnail()
                case .vertical:
                    dragY = min(max(-size.height, dy), size.height)
                    onVerticalDrag?(dragY, false)
                    let direction = dragY < 0 ? 1 : -1
                    previewTranslation = canStep(direction)
                        ? incomingTranslation(direction: direction, drag: dragY, size: size)
                        : nil
                case .hold:
                    if !holdToggled, dy > 64, player.timeControlStatus == .playing {
                        holdToggled = true
                        speedLocked = !speedLocked
                        applyRate(speedLocked ? 2 : baseRate)
                        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                        onRateLocked?(speedLocked)
                    }
                case .edge:
                    let value = min(max(0, edgeStartValue
                        - Double(dy / max(1, size.height))), 1)
                    edgeValue = value
                    if edgeIsBrightness {
                        UIScreen.main.brightness = CGFloat(value)
                    } else {
                        player.volume = Float(value)
                    }
                default:
                    break
                }
            }
            .onEnded { value in
                longPressTask?.cancel()
                let endedMode = mode
                mode = .idle
                switch endedMode {
                case .horizontal:
                    if let onSeek {
                        onSeek(seekTargetSec)
                    } else {
                        player.seek(to: CMTime(seconds: seekTargetSec,
                                               preferredTimescale: 600))
                    }
                case .vertical:
                    let threshold = max(76, size.height * 0.12)
                    let direction = dragY < 0 ? 1 : -1
                    if abs(dragY) > threshold && canStep(direction) {
                        // 吸附切集动画 260ms：媒体滑出、预览滑到 0 后才换集
                        switching = true
                        withAnimation(.easeOut(duration: 0.26)) {
                            previewTranslation = 0
                        }
                        onVerticalDrag?(direction > 0 ? -size.height : size.height, true)
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.26) {
                            onStepEpisode(direction)
                            previewTranslation = nil
                            onVerticalDrag?(0, false)
                            switching = false
                        }
                    } else {
                        if abs(dragY) > 76 && !canStep(direction) {
                            onStepEpisode(direction) // 到头 toast 由集成方出
                        }
                        withAnimation(.easeOut(duration: 0.22)) {
                            previewTranslation = incomingTranslation(
                                direction: direction, drag: 0, size: size)
                        }
                        onVerticalDrag?(0, true)
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.22) {
                            previewTranslation = nil
                        }
                    }
                    dragY = 0
                    hintText = nil
                case .hold:
                    if !speedLocked {
                        applyRate(baseRate)
                    }
                    holdToggled = false
                case .pending:
                    handleTap(point: value.location, size: size)
                default:
                    break
                }
            }
    }

    /// 预览位移映射（安卓 incomingDragTranslation）：起点屏幕外、跟手、
    /// 内容顶/底边到屏幕中点钳制停住。
    private func incomingTranslation(direction: Int, drag: CGFloat,
                                     size: CGSize) -> CGFloat {
        let contentH = min(size.height, size.width / max(0.2, videoAspect))
        let rest = (size.height + contentH) / 2
        let translation = (direction > 0 ? rest : -rest) + drag
        let clamp = contentH / 2
        return direction > 0 ? max(translation, clamp) : min(translation, -clamp)
    }

    private func begin(value: DragGesture.Value, size: CGSize) {
        if switching { mode = .idle; return }
        // 顶/底边缘留给系统手势（安卓 edgeGestureStart 手机 64/88）；
        // 288 双侧边缘区（共享常量）留给逐层返回，不在这里起
        // seek/切集——旧版只排左缘，右缘左滑被手势层吞掉。
        if value.startLocation.y < 64 || value.startLocation.y > size.height - 88
            || value.startLocation.x <= EdgeBackMetrics.edgeWidth
            || value.startLocation.x >= size.width - EdgeBackMetrics.edgeWidth {
            mode = .idle
            return
        }
        mode = .pending
        startPoint = value.startLocation
        dragY = 0
        holdToggled = false
        let isDoubleCandidate = Date().timeIntervalSince(lastTapAt) < 0.3
            && abs(value.startLocation.x - lastTapPoint.x) < 72
            && abs(value.startLocation.y - lastTapPoint.y) < 72
        if isDoubleCandidate {
            singleTapTask?.cancel()
        }
        longPressTask?.cancel()
        longPressTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 500_000_000)
            guard !Task.isCancelled, mode == .pending else { return }
            mode = .hold
            lastTapAt = .distantPast
            if player.timeControlStatus == .playing, !speedLocked {
                applyRate(2)
            }
            onHoldStart?()
        }
    }

    private func handleTap(point: CGPoint, size: CGSize) {
        let now = Date()
        let isDouble = now.timeIntervalSince(lastTapAt) < 0.3
            && abs(point.x - lastTapPoint.x) < 72
            && abs(point.y - lastTapPoint.y) < 72
        if isDouble {
            lastTapAt = .distantPast
            singleTapTask?.cancel()
            if let onDoubleTapSeek, point.x < size.width / 3 {
                onDoubleTapSeek(-10)
            } else if let onDoubleTapSeek, point.x > size.width * 2 / 3 {
                onDoubleTapSeek(10)
            } else if let onTogglePlay {
                onTogglePlay()
            } else if player.timeControlStatus == .playing {
                player.pause()
            } else {
                player.play()
                if speedLocked { applyRate(2) }
            }
            return
        }
        lastTapAt = now
        lastTapPoint = point
        singleTapTask?.cancel()
        singleTapTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 300_000_000)
            guard !Task.isCancelled else { return }
            onToggleControls()
        }
    }

    private func canStep(_ direction: Int) -> Bool {
        direction > 0 ? currentEpisode < episodeCount : currentEpisode > 1
    }

    private func updateStepHint(height: CGFloat) {
        let direction = dragY < 0 ? 1 : -1
        let armed = abs(dragY) > max(76, height * 0.12)
        if !canStep(direction) {
            hintText = direction > 0 ? "已经是最后一集" : "已经是第一集"
        } else {
            hintText = (armed ? "松手切到第 " : "继续滑动切到第 ")
                + "\(currentEpisode + direction) 集"
        }
    }

    private func applyRate(_ rate: Float) {
        if player.timeControlStatus == .playing {
            player.rate = rate
        }
    }

    /// seek 气泡预览帧：1 秒分桶抽帧，抽不到就只显示时间（安卓有
    /// 「暂无法预览」兜底，这里静默降级不占气泡高度）。
    private func updateThumbnail() {
        guard showSeekThumbnail else { return }
        let bucket = Int(seekTargetSec)
        guard bucket != thumbnailBucket,
              let asset = player.currentItem?.asset else { return }
        thumbnailBucket = bucket
        let generator = AVAssetImageGenerator(asset: asset)
        thumbnailGenerator = generator // 抽帧完成前必须留住生成器
        generator.appliesPreferredTrackTransform = true
        generator.requestedTimeToleranceBefore = CMTime(seconds: 1, preferredTimescale: 1)
        generator.requestedTimeToleranceAfter = CMTime(seconds: 1, preferredTimescale: 1)
        generator.maximumSize = CGSize(width: 300, height: 300)
        let time = CMTime(seconds: seekTargetSec, preferredTimescale: 600)
        generator.generateCGImagesAsynchronously(
            forTimes: [NSValue(time: time)]
        ) { _, image, _, _, _ in
            guard let image else { return }
            DispatchQueue.main.async {
                if thumbnailBucket == bucket {
                    seekThumbnail = UIImage(cgImage: image)
                }
            }
        }
    }
}

/// 手势层修饰符版：videoView.playerGestures(player:..., onStepEpisode:...)
struct PlayerGestureModifier: ViewModifier {
    let player: AVPlayer
    var baseRate: Float = 1
    var currentEpisode: Int = 1
    var episodeCount: Int = 1
    var enableEdgeBrightnessVolume: Bool = false
    var onToggleControls: () -> Void = {}
    var onStepEpisode: (Int) -> Void = { _ in }

    func body(content: Content) -> some View {
        content.overlay(
            PlayerGestureLayerView(
                player: player, baseRate: baseRate,
                currentEpisode: currentEpisode, episodeCount: episodeCount,
                enableEdgeBrightnessVolume: enableEdgeBrightnessVolume,
                onToggleControls: onToggleControls,
                onStepEpisode: onStepEpisode))
    }
}

extension View {
    func playerGestures(player: AVPlayer, baseRate: Float = 1,
                        currentEpisode: Int = 1, episodeCount: Int = 1,
                        enableEdgeBrightnessVolume: Bool = false,
                        onToggleControls: @escaping () -> Void = {},
                        onStepEpisode: @escaping (Int) -> Void = { _ in }) -> some View {
        modifier(PlayerGestureModifier(
            player: player, baseRate: baseRate,
            currentEpisode: currentEpisode, episodeCount: episodeCount,
            enableEdgeBrightnessVolume: enableEdgeBrightnessVolume,
            onToggleControls: onToggleControls,
            onStepEpisode: onStepEpisode))
    }
}
