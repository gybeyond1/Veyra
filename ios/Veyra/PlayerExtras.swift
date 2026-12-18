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
//              （HongguoRandomFeed）。iOS 用现有 app.tags() + app.wallPage(genre:)
//              复刻同一抽样；后端分类接口只回 nextPage 不回 totalPages，随机页
//              取 2...50 并容错空页。私密源安卓返回空池退回首页内容，这里退回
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
    @Published private(set) var isPlaying = false

    private var items: [DanmakuItem] = []
    private var seenIds: Set<String> = []
    private var cursorMS: Double = 0
    private var busy = false
    private var exhausted = false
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

    /// 绑定播放器：0.5 秒节拍驱动「补拉下一段 + 播放态」。
    /// Overlay 的 onAppear/onDisappear 里成对调用 attach/detach。
    func attach(player: AVPlayer) {
        detach()
        self.player = player
        timeObserver = player.addPeriodicTimeObserver(
            forInterval: CMTime(seconds: 0.5, preferredTimescale: 2), queue: .main
        ) { [weak self] _ in
            guard let self, let player = self.player else { return }
            let playing = player.timeControlStatus == .playing
            if playing != self.isPlaying { self.isPlaying = playing }
            let pos = player.currentTime().seconds
            let dur = player.currentItem?.duration.seconds ?? 0
            self.maybeFetch(positionSec: pos.isFinite ? pos : 0,
                            durationSec: dur.isFinite ? dur : 0)
        }
    }

    func detach() {
        if let timeObserver, let player {
            player.removeTimeObserver(timeObserver)
        }
        timeObserver = nil
        player = nil
    }

    /// 换集/开关打开时整段重置并拉第一段。私密源或无 vid 直接判无弹幕。
    func reset(app: AppState, item: Item, episode: Episode, settings: DanmakuSettings) {
        self.app = app
        self.item = item
        self.episode = episode
        self.settings = settings
        token += 1
        items = []
        seenIds = []
        laidOut = []
        cursorMS = 0
        busy = false
        exhausted = false
        guard settings.enabled else { return }
        guard app.source == "hongguo", !episode.vid.isEmpty else {
            exhausted = true
            return
        }
        fetch(startMS: 0, durationMS: 180_000)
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
        guard let settings, settings.enabled, !busy, !exhausted else { return }
        guard let app, let episode, app.source == "hongguo", !episode.vid.isEmpty else {
            exhausted = true
            return
        }
        let positionMS = positionSec * 1000
        var durationMS = durationSec * 1000
        if durationMS > 0 && cursorMS >= durationMS - 1_500 {
            exhausted = true
            return
        }
        // 时长还没探到（刚切集）按 3 分钟估，别拿上一集时长判到头（安卓同注）
        if durationMS <= 0 { durationMS = max(180_000, positionMS + 180_000) }
        if cursorMS > 0 && positionMS + 12_000 < cursorMS { return }
        fetch(startMS: cursorMS, durationMS: durationMS)
    }

    private func fetch(startMS: Double, durationMS: Double) {
        guard let app, let item, let episode, !busy else { return }
        busy = true
        let myToken = token
        let series = item.id.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? item.id
        let ep = episode.vid.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? episode.vid
        let path = "/api/web/hongguo/danmaku?series=\(series)&episode=\(ep)"
            + "&start=\(Int(startMS))&duration=\(Int(durationMS))"
        Task {
            let result = try? await app.request(path, auth: false, timeout: 20)
            guard myToken == token else { return }
            busy = false
            guard let result else {
                exhausted = true // 安卓同：取不到就停，不弹提示打扰看剧
                return
            }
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
                next = startMS
            }
            cursorMS = next
            if !batch.isEmpty {
                items.append(contentsOf: batch)
                items.sort { $0.timeMS < $1.timeMS }
                relayout()
            }
        }
    }

    /// 车道分配 + 相同内容合并（与安卓同规则，参考 CommentCoreLibrary #77）：
    /// 恒定像素速度（屏宽/9s）不追尾；同轨等上一条尾巴进屏+28pt 间隔；
    /// 全轨忙或同屏超上限就丢弃，绝不硬塞重叠。
    private func relayout() {
        guard let settings else { laidOut = items; return }
        let font = UIFont.systemFont(ofSize: CGFloat(settings.fontSize), weight: .semibold)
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
        laidOut = out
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
    @ObservedObject var settings: DanmakuSettings
    @StateObject private var controller = DanmakuController()
    @State private var lastHeight: CGFloat = 0

    private var episodeKey: String { item.id + "|" + episode.vid + "|" + String(episode.number) }

    var body: some View {
        Group {
            if settings.enabled {
                GeometryReader { geo in
                    Group {
                        if controller.isPlaying {
                            TimelineView(.animation(minimumInterval: 1.0 / 30.0)) { _ in
                                canvas(size: geo.size)
                            }
                        } else {
                            canvas(size: geo.size)
                        }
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
            controller.reset(app: app, item: item, episode: episode, settings: settings)
        }
        .onDisappear { controller.detach() }
        .onChange(of: episodeKey) { _ in
            controller.reset(app: app, item: item, episode: episode, settings: settings)
        }
        .onChange(of: settings.enabled) { on in
            if on {
                controller.reset(app: app, item: item, episode: episode, settings: settings)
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
        let fontSize = CGFloat(settings.fontSize)
        let laneHeight = fontSize * 1.55
        var areaTop = size.height * settings.area.fractions.top
        if (settings.area == .top || settings.area == .full) && topInset > areaTop {
            // 安卓同钳制：不许把弹幕区推出画面底
            areaTop = min(topInset,
                          max(areaTop, size.height * settings.area.fractions.bottom - laneHeight))
        }
        let alpha = Double(settings.alphaPercent) / 100.0
        return Canvas { context, canvasSize in
            // 二分定位到「刚进场」的第一条，避免每帧扫全集弹幕
            var lo = 0
            var hi = items.count - 1
            var start = items.count
            let from = nowMS - Self.travelMS * 2.5
            while lo <= hi {
                let mid = (lo + hi) / 2
                if items[mid].timeMS >= from {
                    start = mid
                    hi = mid - 1
                } else {
                    lo = mid + 1
                }
            }
            for index in start..<items.count {
                let item = items[index]
                let elapsed = nowMS - item.timeMS
                if elapsed < 0 { break }
                if elapsed > item.durationMS { continue }
                let x = canvasSize.width - canvasSize.width / CGFloat(Self.travelMS) * CGFloat(elapsed)
                let y = areaTop + CGFloat(item.lane) * laneHeight + laneHeight / 2
                let text = Text(item.text)
                    .font(.system(size: fontSize, weight: .semibold))
                // 四向细描边代替单向偏移影：边缘利落不糊（旧版只偏右下 1pt）
                let cx = x + item.textWidth / 2
                for (dx, dy) in [(-1.0, 0.0), (1.0, 0.0), (0.0, -1.0), (0.0, 1.0)] {
                    context.draw(
                        text.foregroundColor(Color.black.opacity(max(alpha, 0.92))),
                        at: CGPoint(x: cx + CGFloat(dx), y: y + CGFloat(dy)))
                }
                context.draw(
                    text.foregroundColor(Color.white.opacity(alpha)),
                    at: CGPoint(x: cx, y: y))
            }
        }
        .frame(width: size.width, height: size.height)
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
        let series = item.id.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? item.id
        let ep = episode.vid.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? episode.vid
        var path = "/api/web/hongguo/comments?series=\(series)&episode=\(ep)"
        if !requestCursor.isEmpty {
            let c = requestCursor.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? requestCursor
            path += "&cursor=\(c)"
        }
        Task {
            do {
                let d = try await app.request(path, auth: false, timeout: 20)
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
    // 远端只能在设备上手动停。本机侧能做的是清投屏态并恢复本机播放，
    // CastPanelView 的「停止投屏」即此语义，UI 上已如实标注。
}

/// 投屏设备面板，安卓形态（右下角 286 宽深棕黑圆角 + 金描边、设备行 48 高、
/// 点空白收起）。与安卓一处不同：安卓投完立刻关面板，这里投完切到
/// 「已投到 X」态给停止入口（任务要求），停止仅清本机状态（见 CastService 注）。
/// 集成：
///   if showCast { CastPanelView(item: item, episode: epNumber,
///       positionSec: controller.positionSec, durationSec: controller.durationSec,
///       isPresented: $showCast, onCast: { _ in controller.player.pause() }) }
/// onCast 里暂停本机（安卓：声音只从电视出）；onStopLocal 里可恢复播放。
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
    @State private var loading = true
    @State private var error: String? = nil
    @State private var sendingId: String? = nil
    @State private var casted: CastDevice? = nil

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            Color.black.opacity(0.25)
                .ignoresSafeArea()
                .onTapGesture { isPresented = false }
            panel
                .frame(width: 286)
                .padding(.trailing, 13)
                .padding(.bottom, 88)
        }
        .task { await load() }
    }

    private var panel: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("投屏到设备")
                .font(.system(size: 20, weight: .bold))
                .foregroundColor(.white)
                .frame(height: 36)
            if let casted {
                Text("已投到 \(casted.name) · 第 \(episode) 集")
                    .font(.system(size: 13))
                    .foregroundColor(PlayerPanelColor.subText)
                    .padding(.top, 2)
                Text("后端没有停止指令，电视端需手动停止；这里停止只恢复本机。")
                    .font(.system(size: 11))
                    .foregroundColor(PlayerPanelColor.muted)
                    .padding(.top, 6)
                HStack(spacing: 8) {
                    Button {
                        self.casted = nil
                        onStopLocal?()
                        app.showToast("已停止投屏（本机）")
                        isPresented = false
                    } label: {
                        Text("停止投屏")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundColor(.black)
                            .frame(maxWidth: .infinity)
                            .frame(height: 40)
                            .background(PlayerPanelColor.yellow)
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    Button { isPresented = false } label: {
                        Text("关闭")
                            .font(.system(size: 13))
                            .foregroundColor(.white)
                            .frame(width: 72, height: 40)
                            .background(PlayerPanelColor.row)
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                .padding(.top, 12)
            } else if loading {
                HStack(spacing: 8) {
                    ProgressView().tint(.white)
                    Text("正在找同一账号的电视…")
                        .font(.system(size: 12))
                        .foregroundColor(PlayerPanelColor.subText)
                }
                .frame(height: 44)
            } else if let error {
                Text(error)
                    .font(.system(size: 12))
                    .foregroundColor(PlayerPanelColor.subText)
                    .padding(.vertical, 8)
                Button { Task { await load() } } label: {
                    Text("重试").font(.system(size: 13))
                        .padding(.horizontal, 12).frame(height: 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundColor(PlayerPanelColor.yellow)
            } else if devices.isEmpty {
                Text("没有在线的电视/电脑：确认设备已打开并登录同一账号")
                    .font(.system(size: 12))
                    .foregroundColor(PlayerPanelColor.subText)
                    .padding(.vertical, 8)
            } else {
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
        loading = true
        error = nil
        do {
            devices = try await CastService.devices(app: app)
        } catch {
            self.error = error.localizedDescription
        }
        loading = false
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
                casted = device
                app.showToast("已投到 \(device.name) · 第 \(episode) 集")
                onCast?(device)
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
/// 底栏 dock 是首页全局底栏的一部分，由集成方在外层保留，这里不复刻。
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
                        .padding(.horizontal, 16).padding(.vertical, 10)
                        .background(Color.black.opacity(0.55))
                        .clipShape(Capsule())
                }
                exitFab
            }
            .contentShape(Rectangle())
            .gesture(swipeGesture(height: geo.size.height))
        }
        .ignoresSafeArea()
        .statusBar(hidden: true)
        .task { await start() }
        .onDisappear {
            saveProgress()
            playerBox.stop()
        }
        .fullScreenCover(isPresented: $showDetailSheet) {
            if let current {
                NavigationView {
                    DetailView(item: current)
                        .toolbar {
                            ToolbarItem(placement: .navigationBarLeading) {
                                Button("关闭") { showDetailSheet = false }
                            }
                        }
                }
                .navigationViewStyle(.stack)
            }
        }
        .fullScreenCover(isPresented: $showFullSheet) {
            if let detail {
                NavigationView {
                    PlayerView(item: detail.item, episodes: detail.episodes,
                               album: detail.album, startEpisode: fullStartEpisode,
                               resumeSec: 0)
                        .toolbar {
                            ToolbarItem(placement: .navigationBarLeading) {
                                Button("关闭") { showFullSheet = false }
                            }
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
                CachedCoverImage(urls: posterURLs)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .clipped()
                    .ignoresSafeArea()
            }
            if isCurrent {
                PlayerLayerView(player: playerBox.player, gravity: gravity)
                    .ignoresSafeArea()
                infoCard(item: item)
            } else {
                // 过渡页只露海报 + 标题，滑定后才起播（安卓 incoming 页同）
                VStack(alignment: .leading, spacing: 6) {
                    Text(item.title)
                        .font(.system(size: 18, weight: .bold))
                        .foregroundColor(.white)
                        .shadow(radius: 4)
                    if !item.description.isEmpty {
                        Text(item.description)
                            .font(.system(size: 12))
                            .foregroundColor(.white.opacity(0.85))
                            .lineLimit(2)
                            .shadow(radius: 4)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 110)
            }
        }
    }

    private func infoCard(item: Item) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(detail?.item.title ?? item.title)
                .font(.system(size: 18, weight: .bold))
                .foregroundColor(.white)
                .lineLimit(1)
            Text(cardDescription(item))
                .font(.system(size: 12))
                .foregroundColor(.white.opacity(0.75))
                .lineLimit(2)
                .padding(.top, 6)
            HStack(spacing: 10) {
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
            .padding(.top, 12)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .background(Color.white.opacity(0.08))
        .clipShape(RoundedRectangle(cornerRadius: 20))
        .overlay(RoundedRectangle(cornerRadius: 20)
            .stroke(Color.white.opacity(0.14), lineWidth: 1))
        .padding(.leading, 14)
        .padding(.trailing, 76) // 给右下切换钮留位（安卓 card rightMargin 76）
        .padding(.bottom, 90)   // 落在底栏之上（安卓 bottomMargin 90）
    }

    private func cardDescription(_ item: Item) -> String {
        if let text = detail?.item.description, !text.isEmpty { return text }
        return item.description.isEmpty ? "正在加载…" : item.description
    }

    private func pillButton(_ text: String, primary: Bool,
                            action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(text)
                .font(.system(size: 13, weight: primary ? .semibold : .regular))
                .foregroundColor(primary ? Color(red: 0.133, green: 0.122, blue: 0.09) : .white)
                .padding(.horizontal, 18)
                .frame(height: 38)
                .background(primary ? Color(red: 1, green: 0.788, blue: 0.243)
                                    : Color.white.opacity(0.14))
                .clipShape(RoundedRectangle(cornerRadius: 11))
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
                        .font(.system(size: 19, weight: .semibold))
                        .foregroundColor(.white)
                        .frame(width: 52, height: 52)
                        .background(Color.white.opacity(0.12))
                        .clipShape(Circle())
                        .overlay(Circle().stroke(Color.white.opacity(0.16), lineWidth: 1))
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .padding(.trailing, 16)
                .padding(.bottom, 96)
            }
        }
    }

    // MARK: 手势（安卓：>14 起滑、边界阻尼 0.35、>120 切剧、300ms 动画）

    private func swipeGesture(height: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 14)
            .onChanged { value in
                guard !animating, current != nil else { return }
                var offset = value.translation.height
                if (index == 0 && offset > 0) || (index >= pool.count - 1 && offset < 0) {
                    offset *= 0.35
                }
                dragY = offset
            }
            .onEnded { value in
                guard !animating else { return }
                let dy = dragY
                if dy < -120, index < pool.count - 1 {
                    advance(1, height: height)
                } else if dy > 120, index > 0 {
                    advance(-1, height: height)
                } else {
                    withAnimation(.easeOut(duration: 0.22)) { dragY = 0 }
                }
            }
    }

    private func advance(_ direction: Int, height: CGFloat) {
        let target = index + direction
        guard pool.indices.contains(target) else {
            withAnimation(.easeOut(duration: 0.22)) { dragY = 0 }
            return
        }
        saveProgress()
        animating = true
        playerBox.player.pause()
        withAnimation(.easeInOut(duration: 0.3)) {
            dragY = direction > 0 ? -height : height
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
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

    /// 随机池：短剧/漫剧题材各抽 3 个，先取第 1 页再随机跳 2 页
    /// （安卓 HongguoRandomFeed 6 题材 x 3 页）。后端不回 totalPages，
    /// 随机页取 2...50，空页/失败直接丢弃；去重洗牌后截 300。
    private func fetchRandomPool() async -> [Item] {
        if app.source != "hongguo" {
            // 私密源无随机池（安卓返回空退回首页），这里退回私密首页洗牌
            if let page = try? await app.wallPage(kind: "private-home", slug: "", page: 1) {
                return dedupe(page.items).shuffled()
            }
            return []
        }
        let tags = await app.tags()
        let shorts = tags.filter { $0.group == "short" }.shuffled().prefix(3)
        let comics = tags.filter { $0.group == "comic" }.shuffled().prefix(3)
        let picked = Array(shorts) + Array(comics)
        if picked.isEmpty {
            if let page = try? await app.wallPage(kind: "all", slug: "", page: 1) {
                return dedupe(page.items).shuffled()
            }
            return []
        }
        var merged: [Item] = []
        await withTaskGroup(of: [Item].self) { group in
            for tag in picked {
                group.addTask { @MainActor in
                    var items: [Item] = []
                    if let first = try? await app.wallPage(kind: "genre", slug: tag.slug, page: 1) {
                        items.append(contentsOf: first.items)
                    }
                    for _ in 0..<2 {
                        let page = Int.random(in: 2...50)
                        if let result = try? await app.wallPage(kind: "genre", slug: tag.slug, page: page) {
                            items.append(contentsOf: result.items)
                        }
                    }
                    return items
                }
            }
            for await items in group {
                merged.append(contentsOf: items)
            }
        }
        return Array(dedupe(merged).shuffled().prefix(300))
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
        message = detail == nil ? "正在取流…" : nil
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
            message = error.localizedDescription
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

    private enum Mode { case idle, pending, horizontal, vertical, hold, edge }
    @State private var mode: Mode = .idle
    @State private var startPoint: CGPoint = .zero
    @State private var seekStartSec: Double = 0
    @State private var seekTargetSec: Double = 0
    @State private var dragY: CGFloat = 0
    @State private var holdToggled = false
    @State private var speedLocked = false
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

    var body: some View {
        GeometryReader { geo in
            ZStack {
                Color.clear
                    .contentShape(Rectangle())
                    .gesture(dragGesture(size: geo.size))
                if mode == .horizontal {
                    seekBubble
                }
                if mode == .vertical, let hintText {
                    hintPill(hintText, topInset: geo.safeAreaInsets.top)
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

    private var seekBubble: some View {
        VStack(spacing: 4) {
            if showSeekThumbnail, let seekThumbnail {
                Image(uiImage: seekThumbnail)
                    .resizable()
                    .scaledToFill()
                    .frame(width: 150, height: 84)
                    .clipped()
                    .clipShape(RoundedRectangle(cornerRadius: 8))
            }
            Text("\(PlayerExtrasFormat.time(seekTargetSec)) / \(PlayerExtrasFormat.time(durationSec))")
                .font(.system(size: 14, weight: .semibold))
                .foregroundColor(.white)
            let delta = seekTargetSec - seekStartSec
            Text((delta >= 0 ? "+" : "") + "\(Int(delta.rounded())) 秒")
                .font(.system(size: 11))
                .foregroundColor(PlayerPanelColor.subText)
        }
        .padding(8)
        .background(Color(red: 0.133, green: 0.145, blue: 0.157).opacity(0.95))
        .clipShape(RoundedRectangle(cornerRadius: 11))
        .overlay(RoundedRectangle(cornerRadius: 11)
            .stroke(Color(red: 0.553, green: 0.478, blue: 0.306), lineWidth: 1))
        .shadow(color: .black.opacity(0.45), radius: 10, y: 3)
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
                    dragY = dy
                    updateStepHint(height: size.height)
                case .hold:
                    if !holdToggled, dy > 64, player.timeControlStatus == .playing {
                        holdToggled = true
                        speedLocked.toggle()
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
                    if abs(dragY) > threshold {
                        if canStep(direction) {
                            onStepEpisode(direction)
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

    private func begin(value: DragGesture.Value, size: CGSize) {
        // 顶/底边缘留给系统手势（安卓 edgeGestureStart）
        if value.startLocation.y < 20 || value.startLocation.y > size.height - 20 {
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
