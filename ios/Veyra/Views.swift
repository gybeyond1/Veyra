import SwiftUI
import Network

// 安卓手机端 UI 还原：Sunny 浅色默认、顶栏头像+搜索、悬浮玻璃 dock
// （首页/剧场/漫剧/我的，私密模式只剩首页/我的）、hero、继续观看、
// 双板块 3×2、三列海报墙、搜索联想面板。参数见 Theme.swift 注释。
// 返回拓扑对齐安卓：深页侧滑回上一级，只有底栏根页不退（iOS 本就不能
// 退桌面）；fullScreenCover/sheet/搜索层/登录表单靠左缘手势逐层退。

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
                        .padding(.bottom, 88)
                }
                .allowsHitTesting(false)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .defersSystemEdges()
        .environmentObject(appearance)
        .environment(\.veyraAppearance, appearance.value)
        .background(KeyboardDismissInstaller())
        .background(EdgeBackInstaller())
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
                .edgeSwipeBack(source: "投屏接收") { deviceLink.clearCast() }
        }
    }
}


// MARK: 侧滑返回
// 根因（282 更多推荐侧滑回桌面感/左上返回钮没用，叠加三条）：
// 1) 根页与深页都 navigationBarHidden(true)，UIKit 内部 delegate
//    在导航栏隐藏时判死 interactivePop，必须换自己的 delegate；
//    旧版只在壳层根页 background 挂 enabler、靠壳层 body update
//    重钉——push 深页后壳层不 update，SwiftUI 切栏显隐把 delegate
//    还原/播放页把 isEnabled 关掉后无人重钉，深页侧滑就死了。
// 2) 旧 delegate simultaneous 返回 false，深页 ScrollView pan 能
//    取消边缘 pop；须同时识别，pop 才能压过滚动。
// 3) window 级 HorizontalPanDriver 只在 shouldBegin 门控，深页
//    触摸照样进驱动并取消点按（修法见 Theme shouldReceive）。
// 修法：单例 delegate 永不回收（weak delegate 不会变 nil）；
// enabler 挂壳层根页 + 每个深页，viewWillAppear/viewDidAppear/
// update 都重钉 isEnabled+delegate；只在宿主位于栈顶页内时钉，
// 播放页在栈顶时不抢它关掉的 pop（播放页自带左缘返回）。
// shouldBegin 只认栈深>1：根页不开始，绝不退桌面/误触整页横滑。
final class InteractivePopDelegate: NSObject, UIGestureRecognizerDelegate {
    static let shared = InteractivePopDelegate()
    private func nav(for gesture: UIGestureRecognizer)
        -> UINavigationController? {
        var responder: UIResponder? = gesture.view
        while let r = responder {
            if let nav = r as? UINavigationController { return nav }
            responder = r.next
        }
        return nil
    }
    func gestureRecognizerShouldBegin(
        _ gestureRecognizer: UIGestureRecognizer) -> Bool {
        let deep = (nav(for: gestureRecognizer)?
            .viewControllers.count ?? 0) > 1
        // 系统 pop 真开始了就记时刻：自带 window pan/EdgeSwipeBack
        // 松手走 claimBack 时据此让行，防同触摸双 pop（286 病灶）
        if deep { EdgePopHandler.shared.noteSystemPopBegan() }
        return deep
    }
    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldRecognizeSimultaneouslyWith
                           other: UIGestureRecognizer) -> Bool {
        // 与深页滚动/横滚同时识别，边缘 pop 不被子视图手势取消；
        // 与 window 横滑驱动不同时（它本就不收边缘触摸，双保险）
        !(other.name?.hasPrefix("veyra.hpan") ?? false)
    }
}

/// 侧滑返回共享常量（289）：边缘区/阈值全端一处定义，window
/// pan、EdgeSwipeBack、播放手势层排除区、整页横滑驱动共用。
/// 289 阈值下调：无跟手位移时 48pt 松手才触发体感=没反应，
/// 改 36pt 提交 / 24pt 快甩（与安卓边缘返回提交量级一致）。
enum EdgeBackMetrics {
    static let edgeWidth: CGFloat = 38
    static let commitDX: CGFloat = 36
    static let flickDX: CGFloat = 24
    static let flickVX: CGFloat = 420
}

/// 全局双侧边缘返回中枢（289 重构）。
/// 288 病灶：深页（详情/列表/标签）只有 window pan 一套机制，
/// 它在滚动区抢不过 ScrollView/横滚/SwiftUI 手势（只有顶部
/// 无滚动区灵=「左上角侧滑」），且 findNav 沿 presented BFS
/// 猜栈、安装时机靠 enabler，任一环断了整页侧滑死；反而
/// EdgeSwipeBack（SwiftUI simultaneous DragGesture，设置二级/
/// sheet 实证能触发）从没挂到深页上。
/// 289 双机制同层兜底 + 中央防双退：
/// 1) 每层自带 EdgeSwipeBack（深页 dismiss=pop 一层、sheet/
///    cover 根关本层、搜索/登录/刷剧关本层），同时向本中枢
///    注册层动作——window pan 在 sheet 遮罩区（内容卡外）起手
///    也能逐层退，不再只认内容卡内起手。
/// 2) window pan 改触摸派生导航栈：从 touch.view 的 responder
///    链取被摸页的 navigationController，不再 BFS 猜；且该栈
///    必须位于最上层 presented 子树内，遮罩下底层栈绝不误退。
/// 3) 决策在触摸落下（shouldReceive）时定死：播放拦截 >
///    栈深>1 pop > 本层注册动作 > 不退（根页）。松手只执行
///    已定决策，中途层变化不串层。
/// 4) window pan 与 EdgeSwipeBack 共用 claimBack 防抖门：
///    同一次滑动两套机制都触发也只退一层，绝不双 pop 回桌面。
final class EdgePopHandler: NSObject, UIGestureRecognizerDelegate {
    static let shared = EdgePopHandler()
    private var lastClaimAt: Date = .distantPast
    private var lastEvent = "无"
    private weak var installedWindow: UIWindow?
    private var systemPopBeganAt: Date? = nil
    private var systemPopSummary = "系统pop未评估"
    private var lastSystemPopSig = ""

    func noteSystemPopBegan() {
        systemPopBeganAt = Date()
        note("系统interactivePop began，自带机制本触摸让行")
    }

    /// 深页启用系统双 pop（293，iOS 26 适配）：边缘
    /// interactivePop（全版本）+ 内容区任意右滑
    /// interactiveContentPop（iOS 26 新 API，非 27；可用性
    /// 判断后才碰）。查实：导航栏隐藏时 iOS 26 两手势都被
    /// UIKit 私有 delegate 在 shouldReceiveEvent 阶段判死，
    /// 换 delegate 救不回（shouldBegin 根本不被问）；本 app
    /// 深页全是自有标题/返回钮+navigationBarHidden(true)，
    /// 改透明系统栏会占安全区顶移布局、冒双标题/双返回钮，
    /// 无真机不盲改——保留隐藏栏，自带双侧边缘手势为主力
    /// （292 自跟踪位移修后真生效，含系统没有的右缘），
    /// 系统双手势照样启用：栏可见的栈/旧系统 delegate 复活
    /// 时跟手 pop 生效，同触摸双退由 claimBack 系统让行门
    /// + window pan 转场检查拦住。content pop 不换 delegate
    /// （私有转场 delegate，换掉风险大于收益且救不回隐藏栏）。
    /// 根页（栈深 1）两手势恒关，绝不退桌面/拖整场景；
    /// allow=false 为播放页（top 拦截先关面板/续作，系统
    /// pop 会绕过拦截，恒关只走自带机制）。
    func applySystemPop(nav: UINavigationController?,
                        allow: Bool, source: String) {
        guard let nav else { return }
        let depth = nav.viewControllers.count
        let enabled = allow && depth > 1
        let edge = nav.interactivePopGestureRecognizer
        edge?.isEnabled = enabled
        edge?.delegate = InteractivePopDelegate.shared
        var contentDesc = "无(iOS<26)"
        if #available(iOS 26.0, *) {
            let content = nav.interactiveContentPopGestureRecognizer
            content?.isEnabled = enabled
            contentDesc = content == nil ? "nil"
                : (content!.isEnabled ? "启用" : "禁用")
        }
        systemPopSummary = "系统pop edge="
            + (edge == nil ? "nil" : (edge!.isEnabled ? "启用" : "禁用"))
            + " content=" + contentDesc
            + " 栈深=\(depth) 栏隐藏=\(nav.isNavigationBarHidden)"
        // install/update 高频调用：状态签名变了才落 Diag，防刷爆环形日志
        let sig = source + "|" + systemPopSummary + "|allow=\(allow)"
        if sig != lastSystemPopSig {
            lastSystemPopSig = sig
            Diag.log("nav", "系统pop评估 来源=\(source) allow=\(allow) "
                + systemPopSummary)
        }
    }

    /// 防双退门：0.4s 内只放行一次逐层退（转场本身约 0.35s，
    /// 连滑退两层不受影响的下限即此；双机制同触摸必被拦一）。
    /// 系统 pop 已 began 的 1.5s 内自带机制一律让行（慢拖
    /// 系统转场松手后 window pan 转场检查再兜一层）。
    func claimBack(source: String) -> Bool {
        if let began = systemPopBeganAt,
           Date().timeIntervalSince(began) < 1.5 {
            note("逐层退去重 来源=\(source) failed 原因=系统pop已接管本触摸")
            return false
        }
        guard Date().timeIntervalSince(lastClaimAt) > 0.4 else {
            note("逐层退去重 来源=\(source) failed 原因=0.4s防双退")
            return false
        }
        lastClaimAt = Date()
        return true
    }

    // 播放页 top 拦截：PlayerView 注册 handleBack，播放页为
    // 栈顶时先走拦截（关续作/面板再退页），不与 pop 双退。
    private weak var interceptVC: UIViewController?
    private var interceptAction: (() -> Void)? = nil
    func registerTopIntercept(_ vc: UIViewController,
                              action: @escaping () -> Void) {
        interceptVC = vc
        interceptAction = action
    }
    func unregisterTopIntercept(_ vc: UIViewController) {
        if interceptVC === vc {
            interceptVC = nil
            interceptAction = nil
        }
    }

    // 层动作注册表（EdgeSwipeBack 安装器注册）：vc 为安装器
    // 子 VC，靠其祖先链判定属于哪一层 presented 子树。
    private struct Layer {
        weak var vc: UIViewController?
        var source: String
        var action: () -> Void
    }
    private var layers: [Layer] = []
    func registerLayer(_ vc: UIViewController, source: String,
                       action: @escaping () -> Void) {
        layers.removeAll { $0.vc == nil || $0.vc === vc }
        layers.append(Layer(vc: vc, source: source, action: action))
    }
    func unregisterLayer(_ vc: UIViewController) {
        layers.removeAll { $0.vc == nil || $0.vc === vc }
    }

    var diagSummary: String {
        let pan = (installedWindow?.gestureRecognizers ?? [])
            .first { $0.name == "veyra.globalpop" }
        return "侧滑最近=\(lastEvent) "
            + "windowPan=\(pan == nil ? "未挂" : (pan!.isEnabled ? "已挂启用" : "已挂禁用")) "
            + "播放拦截=\(interceptAction != nil ? "已注册" : "无") "
            + "层动作=\(layers.filter { $0.vc != nil }.count) "
            + systemPopSummary
    }
    private func note(_ msg: String) {
        lastEvent = msg
        Diag.log("nav", msg)
    }
    private func shortName(_ vc: UIViewController?) -> String {
        guard let vc else { return "无" }
        return String(String(describing: type(of: vc)).prefix(36))
    }

    /// window pan 安装/重钉：RootView 与每个 enabler/层安装器
    /// 都调，缺失补挂、禁用重启用、重复去重——不再靠单次时机。
    func ensureInstalled(in window: UIWindow?) {
        guard let window else { return }
        installedWindow = window
        var found: HorizontalPanGestureRecognizer? = nil
        for g in window.gestureRecognizers ?? [] {
            if g.name == "veyra.edgepop" {
                window.removeGestureRecognizer(g)
            } else if g.name == "veyra.globalpop" {
                if found == nil, let pan = g as? HorizontalPanGestureRecognizer {
                    found = pan
                } else {
                    window.removeGestureRecognizer(g)
                }
            }
        }
        let pan = found ?? HorizontalPanGestureRecognizer(
            target: self, action: #selector(handle(_:)))
        // 边缘 pan 早于滚动 pan 判定：5pt 内滑即 begin 并取消
        // 点按；纵向明显占主导才 fail 放行滚动（竖滚不被劫）。
        pan.beginDx = 5
        pan.beginRatio = 0.85
        pan.failDy = 18
        pan.failRatio = 1.25
        pan.name = "veyra.globalpop"
        pan.delegate = self
        pan.cancelsTouchesInView = true
        pan.delaysTouchesBegan = false
        pan.isEnabled = true
        if found == nil {
            window.addGestureRecognizer(pan)
            note("双侧边缘内滑返回手势已挂 window")
        }
    }

    private func presentedChain(in window: UIWindow?)
        -> [UIViewController] {
        var chain: [UIViewController] = []
        var cur = window?.rootViewController
        while let vc = cur {
            chain.append(vc)
            cur = vc.presentedViewController
        }
        return chain
    }
    /// vc 的祖先链（含自身）是否到达 ancestor（同 presented 子树）
    private func isInSubtree(_ vc: UIViewController?,
                             of ancestor: UIViewController?) -> Bool {
        guard let ancestor else { return false }
        var cur = vc
        while let c = cur {
            if c === ancestor { return true }
            cur = c.parent
        }
        return false
    }
    private func ancestorDepth(_ vc: UIViewController?) -> Int {
        var depth = 0
        var cur = vc
        while let c = cur { depth += 1; cur = c.parent }
        return depth
    }
    /// 触摸派生导航栈：被摸视图 responder 链上第一个 VC 的栈
    private func touchNav(for touch: UITouch)
        -> UINavigationController? {
        var responder: UIResponder? = touch.view
        while let r = responder {
            if let nav = r as? UINavigationController { return nav }
            if let vc = r as? UIViewController {
                return vc.navigationController
            }
            responder = r.next
        }
        return nil
    }

    private enum Decision {
        case intercept
        case pop(UINavigationController)
        case layer(source: String, action: () -> Void)
        case none
        var desc: String {
            switch self {
            case .intercept: return "播放拦截"
            case .pop(let nav): return "pop栈深\(nav.viewControllers.count)"
            case .layer(let source, _): return "层动作[\(source)]"
            case .none: return "不退"
            }
        }
    }
    private var pendingSide = "?"
    private var pending: Decision = .none
    private var pendingTop = "无"
    private var pendingDepth = 0

    @objc func handle(_ g: UIPanGestureRecognizer) {
        guard let view = g.view else { return }
        // 位移/速度/起手点读识别器自跟踪量：判轴前 touchesMoved
        // 没喂 super，translation/velocity 不可信（292 根因，
        // 见 Theme HorizontalPanGestureRecognizer 注释）——旧版
        // 松手阈值拿不到真实位移，侧滑返回等于没用。
        let tracked = g as? HorizontalPanGestureRecognizer
        if g.state == .began {
            let startX = tracked?.startPoint.x
                ?? g.location(in: view).x
            note("边缘内滑 began 起手侧=\(pendingSide) x=\(Int(startX)) "
                + "topVC=\(pendingTop) presented层数=\(pendingDepth) "
                + "决策=\(pending.desc) 来源=window-pan")
            return
        }
        if g.state == .failed || g.state == .cancelled {
            note("边缘内滑 failed 原因=轴锁定/取消 起手侧=\(pendingSide) "
                + "topVC=\(pendingTop) 决策=\(pending.desc)")
            pending = .none
            return
        }
        guard g.state == .ended else { return }
        let decision = pending
        pending = .none
        let t = tracked?.delta ?? g.translation(in: view)
        let vx = tracked?.trackedVelocity.x
            ?? g.velocity(in: view).x
        let startX = tracked?.startPoint.x
            ?? (g.location(in: view).x - t.x)
        let side = pendingSide != "?" ? pendingSide
            : (startX <= EdgeBackMetrics.edgeWidth ? "左" : "右")
        let inward = side == "左" ? t.x : -t.x
        let inwardVX = side == "左" ? vx : -vx
        let head = "边缘内滑 ended 起手侧=\(side) dx=\(Int(t.x)) "
            + "dy=\(Int(t.y)) vx=\(Int(vx)) topVC=\(pendingTop) "
            + "presented层数=\(pendingDepth) 决策=\(decision.desc) "
        guard inward > 0 else {
            note(head + "failed 原因=方向与起手侧不符"); return
        }
        guard inward > EdgeBackMetrics.commitDX
                || (inward > EdgeBackMetrics.flickDX
                    && inwardVX > EdgeBackMetrics.flickVX) else {
            note(head + "failed 原因=未达阈值"); return
        }
        guard abs(t.y) < abs(t.x) + 16 else {
            note(head + "failed 原因=纵向占主导"); return
        }
        switch decision {
        case .none:
            note(head + "failed 原因=根页不退")
        case .intercept:
            guard let action = interceptAction else {
                note(head + "failed 原因=拦截已注销"); return
            }
            guard claimBack(source: "window-pan播放拦截") else { return }
            note(head + "触发逐层退 来源=播放页拦截")
            action()
        case .pop(let nav):
            guard nav.viewControllers.count > 1 else {
                note(head + "failed 原因=栈已退到根"); return
            }
            guard nav.transitionCoordinator == nil else {
                note(head + "failed 原因=转场中"); return
            }
            guard claimBack(source: "window-pan-pop") else { return }
            note(head + "pop 栈深=\(nav.viewControllers.count) 来源=window-pan")
            nav.popViewController(animated: true)
        case .layer(let source, let action):
            guard claimBack(source: "window-pan层[\(source)]") else { return }
            note(head + "触发逐层退 来源=层动作[\(source)]")
            action()
        }
    }

    func gestureRecognizer(_ g: UIGestureRecognizer,
                           shouldReceive touch: UITouch) -> Bool {
        guard let window = g.view as? UIWindow ?? g.view?.window
        else { return false }
        let x = touch.location(in: window).x
        let inLeft = x <= EdgeBackMetrics.edgeWidth
        let inRight = x >= window.bounds.width - EdgeBackMetrics.edgeWidth
        guard inLeft || inRight else { return false }
        pendingSide = inLeft ? "左" : "右"
        pending = .none
        let chain = presentedChain(in: window)
        let topmost = chain.last
        pendingDepth = max(0, chain.count - 1)
        let nav = touchNav(for: touch)
        // 被摸栈必须在最上层 presented 子树内：sheet/cover 遮罩
        // 区摸到的是底层页，其栈不算数（防隔层误退底层详情）
        let navInTop = nav != nil && isInSubtree(nav, of: topmost)
        pendingTop = shortName(navInTop ? nav?.topViewController : topmost)
        let head = "边缘触摸 起手侧=\(pendingSide) x=\(Int(x)) "
            + "topVC=\(pendingTop) presented层数=\(pendingDepth) "
            + "栈深=\(navInTop ? (nav?.viewControllers.count ?? 0) : 0) "
        var v = touch.view
        while let cur = v {
            if cur is UITextField || cur is UITextView {
                // 输入框起手不劫持（选字/光标）；本层
                // EdgeSwipeBack simultaneous 拖拽仍可逐层退
                note(head + "failed 原因=输入框交EdgeSwipeBack")
                return false
            }
            v = cur.superview
        }
        // 1) 播放拦截：拦截 VC 须在被摸栈顶页内（或无栈时在
        //    最上层子树内），面板/续作先关再退页
        if let ivc = interceptVC, interceptAction != nil,
           ivc.viewIfLoaded?.window === window,
           isInSubtree(ivc, of: topmost),
           !navInTop || isInSubtree(ivc, of: nav?.topViewController) {
            pending = .intercept
            return true
        }
        // 2) 栈深>1 直接 pop 一层（详情/播放/列表/标签/合集内页）
        if navInTop, let nav, nav.viewControllers.count > 1 {
            pending = .pop(nav)
            return true
        }
        // 3) 本层注册动作：取最上层子树内祖先链最深的一层
        //    （sheet/cover 根、搜索、登录表单、刷剧、设置二级）
        layers.removeAll { $0.vc == nil }
        let candidates = layers.filter {
            $0.vc?.viewIfLoaded?.window === window
                && isInSubtree($0.vc, of: topmost)
        }
        if let layer = candidates.max(by: {
            ancestorDepth($0.vc) < ancestorDepth($1.vc)
        }) {
            pending = .layer(source: layer.source, action: layer.action)
            return true
        }
        // 4) 根页/无层动作：不收触摸，绝不退桌面、不抢横滑切 tab
        note(head + "failed 原因=根页不退/无本层动作")
        return false
    }
    func gestureRecognizer(_ g: UIGestureRecognizer,
                           shouldRecognizeSimultaneouslyWith
                           other: UIGestureRecognizer) -> Bool {
        // 与滚动/横滚/SwiftUI 拖拽同时识别（播放手势层 min0
        // 拖拽先 begin 也不能把边缘返回判死）；与整页横滑
        // 驱动互斥（它本就排除边缘区，双保险防切 tab 串台）
        !(other.name?.hasPrefix("veyra.hpan") ?? false)
    }
}

/// PlayerView top 拦截安装器（288）：把 handleBack 注册到
/// EdgePopHandler，播放页为栈顶时 window pan 先走拦截。
struct TopInterceptInstaller: UIViewControllerRepresentable {
    var action: () -> Void
    final class VC: UIViewController {}
    func makeUIViewController(context: Context) -> VC {
        let vc = VC()
        vc.view.isUserInteractionEnabled = false
        vc.view.backgroundColor = .clear
        return vc
    }
    func updateUIViewController(_ vc: VC, context: Context) {
        EdgePopHandler.shared.registerTopIntercept(vc, action: action)
    }
    static func dismantleUIViewController(_ vc: VC, coordinator: ()) {
        EdgePopHandler.shared.unregisterTopIntercept(vc)
    }
}

/// 层动作安装器（289）：EdgeSwipeBack 自动挂载，把本层逐层
/// 退动作注册到 EdgePopHandler——window pan 在 sheet 遮罩区/
/// 内容卡外起手时也能退本层；同时重钉 window pan 并评估
/// 本层导航栈的系统双 pop（293：深页启用、根页/播放页关，
/// 见 EdgePopHandler.applySystemPop；286 的恒关已撤）。
struct LayerBackInstaller: UIViewControllerRepresentable {
    var source: String
    var systemPop: Bool = true
    var action: () -> Void
    final class VC: UIViewController {}
    func makeUIViewController(context: Context) -> VC {
        let vc = VC()
        vc.view.isUserInteractionEnabled = false
        vc.view.backgroundColor = .clear
        return vc
    }
    func updateUIViewController(_ vc: VC, context: Context) {
        EdgePopHandler.shared.registerLayer(vc, source: source,
                                            action: action)
        DispatchQueue.main.async { [weak vc] in
            guard let vc else { return }
            EdgePopHandler.shared.ensureInstalled(in: vc.view.window)
            EdgePopHandler.shared.applySystemPop(
                nav: vc.navigationController,
                allow: systemPop, source: source)
        }
    }
    static func dismantleUIViewController(_ vc: VC, coordinator: ()) {
        EdgePopHandler.shared.unregisterLayer(vc)
    }
}

/// window pan 根安装器（289）：挂 RootView，登录页起就保证
/// 双侧边缘手势在 window 上，不再等壳层/深页 enabler 时机。
struct EdgeBackInstaller: UIViewRepresentable {
    func makeUIView(context: Context) -> UIView {
        let v = UIView()
        v.isUserInteractionEnabled = false
        v.backgroundColor = .clear
        return v
    }
    func updateUIView(_ v: UIView, context: Context) {
        DispatchQueue.main.async { [weak v] in
            EdgePopHandler.shared.ensureInstalled(in: v?.window)
        }
    }
}

extension View {
    /// 顶/底系统手势延后（288）：侧滑返回/播放手势不被
    /// 通知中心/home indicator 首滑抢走。iOS 15 无此 API 跳过。
    @ViewBuilder
    func defersSystemEdges() -> some View {
        if #available(iOS 16.0, *) {
            defersSystemGestures(on: [.top, .bottom])
        } else {
            self
        }
    }
}

struct InteractivePopEnabler: UIViewControllerRepresentable {
    final class EnablerVC: UIViewController {
        override func viewWillAppear(_ animated: Bool) {
            super.viewWillAppear(animated); install()
        }
        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated); install()
        }
        func install() {
            guard let nav = navigationController else { return }
            EdgePopHandler.shared.ensureInstalled(in: nav.view.window)
            // 293：深页启用系统双 pop（edge+content），根页关；
            // 286 恒关已撤，双退靠 claimBack 系统让行门拦。
            // 隐藏栏下 iOS 26 系统手势仍被私有 delegate 判死，
            // 自带双侧手势为主力，Diag 记录两 recognizer 状态。
            EdgePopHandler.shared.applySystemPop(
                nav: nav, allow: true, source: "enabler")
        }
    }
    func makeUIViewController(context: Context) -> EnablerVC {
        let vc = EnablerVC()
        vc.view.isUserInteractionEnabled = false
        vc.view.backgroundColor = .clear
        return vc
    }
    func updateUIViewController(_ vc: EnablerVC, context: Context) {
        vc.install()
        // push/pop 转场中 topViewController 可能还没落定，下一帧补钉
        DispatchQueue.main.async { [weak vc] in vc?.install() }
    }
}

// 双侧边缘返回（289 全层统一）：左缘右滑/右缘左滑、全高、
/// 松手逐层退。挂每一层：深页 action=dismiss（pop 一层）、
/// sheet/cover 根关本层、搜索/登录/刷剧关本层；根页不挂=
/// 不退不回桌面。simultaneous 拖拽与滚动/横滚/播放手势并行
/// 识别（设置二级/sheet 实证能触发），起手不在双侧 38pt
/// 边缘区一律不理——整页横滑切 tab、横滚行、播放 seek/切集
/// 的非边缘起手完全不受影响；边缘起手内滑即返回意图优先。
/// 同时注册层动作给 window pan（遮罩区起手兜底），两机制
/// 共用 claimBack 防双退，同触摸只退一层。
struct EdgeSwipeBack: ViewModifier {
    var source: String = "sheet"
    var systemPop: Bool = true
    var action: () -> Void
    func body(content: Content) -> some View {
        content
            .background(LayerBackInstaller(source: source,
                                           systemPop: systemPop,
                                           action: action))
            .simultaneousGesture(
                DragGesture(minimumDistance: 8, coordinateSpace: .global)
                    .onEnded { v in
                        let dx = v.translation.width
                        let dy = v.translation.height
                        let w = UIScreen.main.bounds.width
                        let fromLeft = v.startLocation.x
                            <= EdgeBackMetrics.edgeWidth
                        let fromRight = v.startLocation.x
                            >= w - EdgeBackMetrics.edgeWidth
                        guard fromLeft || fromRight else { return }
                        let side = fromLeft ? "左" : "右"
                        let inward = fromLeft ? dx : -dx
                        // 预测终点作甩动速度代理：与 window pan 同阈值
                        let predicted = fromLeft
                            ? v.predictedEndTranslation.width
                            : -v.predictedEndTranslation.width
                        let flick = inward > EdgeBackMetrics.flickDX
                            && predicted - inward > 60
                        let head = "EdgeSwipeBack 来源=\(source) 起手侧=\(side) "
                            + "dx=\(Int(dx)) dy=\(Int(dy)) "
                        guard inward > EdgeBackMetrics.commitDX || flick else {
                            Diag.log("nav", head + "failed 原因=未达阈值")
                            return
                        }
                        guard abs(dy) < abs(dx) + 16 else {
                            Diag.log("nav", head + "failed 原因=纵向占主导")
                            return
                        }
                        guard EdgePopHandler.shared.claimBack(
                            source: "EdgeSwipeBack[\(source)]") else { return }
                        Diag.log("nav", head + "触发逐层退")
                        action()
                    })
    }
}
extension View {
    func edgeSwipeBack(source: String = "sheet",
                       systemPop: Bool = true,
                       _ action: @escaping () -> Void) -> some View {
        modifier(EdgeSwipeBack(source: source, systemPop: systemPop,
                               action: action))
    }
}

// 点输入框外收键盘（HIG/系统惯例：iOS 键盘不会自己消失，点框外、
// 回车、滚动都应能收）。此前全 app 没有任何收键盘路径，搜索/登录
// 输入法弹起就收不回去。window 级 tap：cancelsTouchesInView=false
// 不吞按钮/滚动触摸，与其它手势同时识别；点在输入框本身不收
// （hitTest 命中 UITextField/UITextView 时跳过，换框输入不受扰）。
struct KeyboardDismissInstaller: UIViewRepresentable {
    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        func gestureRecognizer(_ g: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            true
        }
        func gestureRecognizer(_ g: UIGestureRecognizer,
                               shouldReceive touch: UITouch) -> Bool {
            var v = touch.view
            while let cur = v {
                if cur is UITextField || cur is UITextView { return false }
                v = cur.superview
            }
            return true
        }
        @objc func dismissKeyboard() {
            UIApplication.shared.sendAction(
                #selector(UIResponder.resignFirstResponder),
                to: nil, from: nil, for: nil)
        }
    }
    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeUIView(context: Context) -> UIView {
        let v = UIView()
        v.isUserInteractionEnabled = false
        return v
    }
    func updateUIView(_ v: UIView, context: Context) {
        DispatchQueue.main.async {
            guard let window = v.window,
                  !(window.gestureRecognizers ?? []).contains(where: {
                      $0.name == "veyra.keyboardDismiss"
                  }) else { return }
            let tap = UITapGestureRecognizer(
                target: context.coordinator,
                action: #selector(Coordinator.dismissKeyboard))
            tap.name = "veyra.keyboardDismiss"
            tap.cancelsTouchesInView = false
            tap.delegate = context.coordinator
            window.addGestureRecognizer(tap)
        }
    }
}

// 整页横滑让位区（安卓 SWIPE_IGNORE）：hero/hero-dots/segmented 等
// 自带横滑语义的区域把自己的全局 frame 报上来，壳层横滑起手落在
// 里面就不切 tab。frame 随滚动实时更新，hero 滚出屏后自动失效。
struct SwipeIgnoreFrameKey: PreferenceKey {
    static var defaultValue: [CGRect] = []
    static func reduce(value: inout [CGRect], nextValue: () -> [CGRect]) {
        value.append(contentsOf: nextValue())
    }
}
extension View {
    func swipeIgnoreRegion() -> some View {
        background(GeometryReader { geo in
            Color.clear.preference(key: SwipeIgnoreFrameKey.self,
                                   value: [geo.frame(in: .global)])
        })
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
                AndroidField(dark: false, placeholder: "https://你的后端地址:端口（可不写 http）",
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
                    Text(busy ? (mode == .login ? "正在登录…" : "正在注册…")
                              : (mode == .login ? "登录" : "注册并登录"))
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
                    Button { mode = .register; error = nil; code = "" } label: {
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
        .edgeSwipeBack(source: "登录表单") {
            if stage == .form { stage = .landing; error = nil; focus = nil }
        }
        .onAppear { startLanQr() }
        .onDisappear { qrTask?.cancel(); lanHost.stop() }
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
                authButton("注册") { mode = .register; stage = .form; error = nil; code = "" }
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
        let name = username.trimmingCharacters(in: .whitespaces)
        if name.count < 3 || name.count > 24 {
            error = "账号需 3–24 位字母、数字或下划线"; focus = .username; return
        }
        if mode == .register
            && !(code.count == 6 && code.allSatisfy({ $0.isNumber })) {
            error = "注册需要管理员提供的 6 位动态码"; focus = .code; return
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

// MARK: 壳层（顶栏 + dock + 页面横滑切换 + 搜索）
// 对齐安卓：底栏页常驻保活（切 tab 不销毁滚动/数据）、整页横滑切 tab
// 但 hero/segmented 等自带横滑区让位（SWIPE_IGNORE）、搜索结果是整页
// 路由（不是浮层）、头像点头像进设置/长按切源下拉。
struct ShellView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    @State private var tab = 0
    // 页面连续位置模型：只持有引用不订阅，拖动每帧只刷新轨道与 dock
    // 两个子视图，壳层 body 不跟着重算（见 Theme SwipePosModel）
    @State private var pageModel = SwipePosModel()
    // 呈现层单 item 枚举：同一视图挂多个 .sheet/.fullScreenCover 时
    // SwiftUI 只认其中一个（点头像设置页打不开的根因），必须合并。
    enum ShellSheet: Identifiable {
        case settings, scanner
        var id: Int { hashValue }
    }
    enum ShellCover: Identifiable {
        case binge, ageGate, intro
        var id: Int { hashValue }
    }
    @State private var activeSheet: ShellSheet? = nil
    @State private var activeCover: ShellCover? = nil
    @State private var query = ""
    @State private var suggestions: [Item] = []
    @State private var results: [Item]? = nil
    @State private var searchLoading = false
    @State private var suggestTask: Task<Void, Never>? = nil
    @State private var resultFilter = "全部"
    @FocusState private var searchFocused: Bool
    @State private var swipeIgnoreFrames: [CGRect] = []
    @State private var selectSeq = 0   // 气泡两阶段切换防竞态
    // 切源（头像长按下拉）：未解锁先验动态码，再 18+ 确认 → intro → 切源
    @State private var unlockTarget: String? = nil
    @State private var unlockCode = ""
    @State private var pendingPrivate: String? = nil
    @State private var tagTarget: TagTarget? = nil
    // 头像点按/长按判定（见 avatarButton）：长按切源菜单开关与按压计时
    @State private var showSourceMenu = false
    @State private var avatarPressStart: Date? = nil
    @State private var avatarLongFired = false
    struct TagTarget: Identifiable {
        var title: String
        var slug: String // 空 = 全部类型页
        var id: String { slug + "|" + title }
    }

    private var dark: Bool { appearance.value.dark }
    private var isPrivate: Bool { app.source != "hongguo" }
    private var dockItems: [(icon: String, title: String)] {
        isPrivate
            ? [("house", "首页"), ("person", "我的")]
            : [("house", "首页"), ("film", "剧场"),
               ("sparkles", "漫剧"), ("person", "我的")]
    }
    private var effectiveTab: Int { min(max(tab, 0), dockItems.count - 1) }
    private var suggestVisible: Bool {
        results == nil && !searchLoading
            && (!suggestions.isEmpty
                || (searchFocused
                    && query.trimmingCharacters(in: .whitespaces).isEmpty
                    && !app.searchHistory.isEmpty))
    }

    var body: some View {
        NavigationView {
            GeometryReader { geo in
                ZStack(alignment: .bottom) {
                    T.bg(dark).ignoresSafeArea()
                    pageStack(width: geo.size.width)
                    if searchLoading || results != nil {
                        searchPage
                    }
                    topBar
                    if suggestVisible {
                        searchOverlay
                    }
                    if effectiveTab == 0 && !isPrivate && results == nil
                        && !searchLoading {
                        bingeFab
                    }
                    if let alert = app.reservationAlerts.first {
                        reservationBubble(alert)
                    }
                    // dock 贴屏幕底（安卓 bottom:12+safe；当前 safe 区内
                    // 再垫 12 会悬在 home indicator 上方 46pt，像没适配）
                    VStack {
                        Spacer()
                        AndroidDock(
                            dark: dark, items: dockItems,
                            index: effectiveTab, model: pageModel,
                            showText: appearance.value.navText,
                            liquid: appearance.value.liquidGlass,
                            safeBottom: geo.safeAreaInsets.bottom,
                            onSelect: { next, settle in
                                // settle=true 只来自拖透镜松手：
                                // 气泡先吸附、页面再滑（291）
                                selectTab(next, settle: settle,
                                          bubbleFirst: settle)
                            })
                    }
                    .ignoresSafeArea(.container, edges: .bottom)
                    tagLink
                }
            }
            .background(InteractivePopEnabler())
            .navigationBarHidden(true)
            .onPreferenceChange(SwipeIgnoreFrameKey.self) { frames in
                // hero 滚动时 frame 逐帧变，全存会让壳层跟着逐帧重绘；
                // 移动超过 24pt 才更新，命中判定同步外扩 24pt 补偿
                let stale = frames.count != swipeIgnoreFrames.count
                    || zip(frames, swipeIgnoreFrames).contains {
                        abs($0.origin.x - $1.origin.x) > 24
                            || abs($0.origin.y - $1.origin.y) > 24
                            || abs($0.width - $1.width) > 24
                            || abs($0.height - $1.height) > 24
                    }
                if stale { swipeIgnoreFrames = frames }
            }
            .sheet(item: $activeSheet) { sheet in
                switch sheet {
                case .settings:
                    SettingsView().edgeSwipeBack(source: "设置根") { activeSheet = nil }
                case .scanner:
                    QRScannerView { payload in
                        activeSheet = nil
                        scanLogin(payload)
                    }
                    .edgeSwipeBack(source: "扫码") { activeSheet = nil }
                }
            }
            .fullScreenCover(item: $activeCover) { cover in
                switch cover {
                case .binge:
                    BingeView().edgeSwipeBack(source: "刷剧") { activeCover = nil }
                case .ageGate:
                    AgeGateView {
                        activeCover = .intro
                    } onExit: {
                        activeCover = nil
                        pendingPrivate = nil
                    }
                    .edgeSwipeBack(source: "年龄确认") {
                        activeCover = nil
                        pendingPrivate = nil
                    }
                case .intro:
                    PrivateIntroView {
                        activeCover = nil
                        if let target = pendingPrivate {
                            pendingPrivate = nil
                            applySource(target)
                        }
                    }
                    .edgeSwipeBack(source: "私密引导") {
                        // intro 中途侧滑 = 取消切源，不落到私密源
                        activeCover = nil
                        pendingPrivate = nil
                    }
                }
            }
            .alert("验证动态码", isPresented: Binding(
                get: { unlockTarget != nil },
                set: { if !$0 { unlockTarget = nil } })) {
                TextField("6 位动态码", text: $unlockCode)
                    .keyboardType(.numberPad)
                Button("取消", role: .cancel) { unlockTarget = nil }
                Button("进入") {
                    let target = unlockTarget
                    unlockTarget = nil
                    Task {
                        do {
                            try await app.unlockPrivate(code: unlockCode)
                            unlockCode = ""
                            if let target { enterPrivate(target) }
                        } catch {
                            app.showToast(error.localizedDescription)
                        }
                    }
                }
            } message: {
                Text("动态码每 30 秒更换，从后端状态页获取")
            }
            .onChange(of: app.sourceEpoch) { _ in
                // 切源/切网络模式：搜索联想与结果全清，不留上一源残留
                if isPrivate && tab > 1 { tab = 1 }
                pageModel.from = tab; pageModel.to = tab
                pageModel.drag(to: Double(tab))
                clearSearch()
            }
            .onChange(of: searchFocused) { focused in
                if focused && results == nil
                    && !query.trimmingCharacters(in: .whitespaces).isEmpty {
                    onQuery(query)
                }
            }
        }
        .navigationViewStyle(.stack)
    }

    // 底栏页常驻保活（切 tab 不销毁滚动/数据）+ 整页横滑跟手轨道。
    // 页面延伸到顶栏/dock 之下（各页内部留 58 顶/110 底内距），玻璃
    // 才有真实内容可透可折射——旧版 pageStack 上下 padding 把内容截在
    // dock 上方，dock 下方只有纯色底，玻璃效果自然看不见。
    private func pageStack(width: CGFloat) -> some View {
        ShellPageTrack(
            model: pageModel, tab: effectiveTab, count: dockItems.count,
            isPrivate: isPrivate, width: width,
            gestureEnabled: results == nil && !searchLoading
                && !searchFocused && suggestions.isEmpty,
            ignoreFrames: swipeIgnoreFrames,
            onCommit: { target in selectTab(target, settle: true) })
    }

    // 切底栏页：页面与 dock 透镜共用 pageModel.pos 同一进度滑动。
    // 点击 = 安卓 VT 320ms cubic-bezier(.32,.72,0,1)；拖放/横滑松手 =
    // swipeCloseTrack 200ms×剩余进度 cubic-bezier(.22,.61,.36,1)。
    // 都无过冲不回弹（旧版页面 easeInOut + 透镜弹簧两套动画打架）。
    private func selectTab(_ next: Int, settle: Bool,
                           bubbleFirst: Bool = false) {
        let target = min(max(next, 0), dockItems.count - 1)
        let from = tab
        selectSeq += 1
        let seq = selectSeq
        guard appearance.value.motion else {
            tab = target
            pageModel.from = target; pageModel.to = target
            pageModel.jump = false
            pageModel.drag(to: Double(target))
            return
        }
        if bubbleFirst {
            // 291：拖透镜松手——第一阶段气泡吸附到目标格（页面
            // 不动），吸附完第二阶段页面才滑过去，气泡停在目标格
            pageModel.snapBubble(to: target)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.19) {
                guard seq == selectSeq else { return }
                tab = target
                pageModel.from = from; pageModel.to = target
                pageModel.jump = abs(target - from) > 1
                withAnimation(.timingCurve(0.32, 0.72, 0, 1,
                                           duration: 0.32)) {
                    pageModel.pos = Double(target)
                }
            }
            return
        }
        tab = target
        pageModel.from = settle ? Int(pageModel.pos.rounded()) : from
        pageModel.to = target
        pageModel.jump = !settle && abs(target - from) > 1
        let remaining = abs(Double(target) - pageModel.pos)
        let duration = settle ? max(0.09, 0.2 * remaining)
                              : 0.32 * min(1, remaining)
        withAnimation(settle
            ? .timingCurve(0.22, 0.61, 0.36, 1, duration: duration)
            : .timingCurve(0.32, 0.72, 0, 1, duration: duration)) {
            pageModel.pos = Double(target)
            pageModel.bubblePos = Double(target)
        }
    }

    private var tagLink: some View {
        NavigationLink(
            destination: Group {
                if let target = tagTarget, !target.slug.isEmpty {
                    ListPageView(title: target.title, kind: "genre",
                                 slug: target.slug)
                } else {
                    TagsPageView()
                }
            },
            isActive: Binding(get: { tagTarget != nil },
                              set: { if !$0 { tagTarget = nil } })) {
            EmptyView()
        }
        .hidden()
    }

    // 切源：红果直切；私密先解锁（动态码）→ 18+ → intro → 切
    private func pickSource(_ id: String) {
        guard id != app.source else { return }
        if id == "hongguo" {
            applySource(id)
        } else if !app.privateUnlocked {
            unlockTarget = id
        } else {
            enterPrivate(id)
        }
    }
    private func enterPrivate(_ target: String) {
        pendingPrivate = target
        if UserDefaults.standard.bool(forKey: "ageConfirmed") {
            activeCover = .intro
        } else {
            activeCover = .ageGate
        }
    }
    private func applySource(_ id: String) {
        app.switchSource(id)
        tab = 0
        pageModel.from = 0; pageModel.to = 0
        pageModel.drag(to: 0)
        let name = id == "hongguo" ? "红果"
            : (app.sites.first { $0.id == id }?.name ?? id)
        app.showToast("已切换到 \(name)")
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
                .glassPanel(dark: dark, radius: 16,
                            liquid: appearance.value.liquidGlass)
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

    // 顶栏高58：头像38（金描边，点头像进设置、长按切源下拉）+
    // 搜索框高43圆角15 + 扫码。搜索结果页头像藏起、搜索框占满
    // （安卓 data-route=search 时 .account-avatar 不显示）。
    private var topBar: some View {
        VStack {
            HStack(spacing: 12) {
                if results == nil && !searchLoading {
                    avatarButton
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
                    Button { activeSheet = .scanner } label: {
                        Image(systemName: "qrcode.viewfinder")
                            .font(.system(size: 17)).foregroundColor(T.accent)
                            .frame(width: 32, height: 43)
                            .contentShape(Rectangle())
                    }
                }
                .padding(.horizontal, 13)
                .frame(height: 43)
                .glassPanel(dark: dark, radius: 15,
                            liquid: appearance.value.liquidGlass)
            }
            .padding(.horizontal, 18)
            .padding(.top, 7).padding(.bottom, 8)
            Spacer()
        }
    }

    // 头像整区可点：视觉 38，命中区 52×52 整块（旧版 44 且挂
    // contextMenu，contextMenu 的长按交互会吞/延迟 Button 点按，
    // 表现为点头像时灵时不灵）。改自定义按压判定：短按进设置、
    // 长按 0.45s 弹切源菜单，两者互斥不打架。
    private var avatarButton: some View {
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
        .frame(width: 52, height: 52)
        .contentShape(Rectangle())
        .gesture(DragGesture(minimumDistance: 0)
            .onChanged { _ in
                if avatarPressStart == nil {
                    avatarPressStart = Date()
                    avatarLongFired = false
                    DispatchQueue.main.asyncAfter(
                        deadline: .now() + 0.45) {
                        if avatarPressStart != nil && !avatarLongFired {
                            avatarLongFired = true
                            showSourceMenu = true
                        }
                    }
                }
            }
            .onEnded { v in
                let start = avatarPressStart
                avatarPressStart = nil
                guard !avatarLongFired, let start,
                      Date().timeIntervalSince(start) < 0.45,
                      abs(v.translation.width) < 12,
                      abs(v.translation.height) < 12 else { return }
                activeSheet = .settings
            })
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("打开账号与设置，长按切换内容源")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { activeSheet = .settings }
        .confirmationDialog("切换内容源", isPresented: $showSourceMenu,
                            titleVisibility: .visible) {
            Button(app.source == "hongguo"
                   ? "红果（公开）✓" : "红果（公开）") {
                pickSource("hongguo")
            }
            ForEach(app.sites) { site in
                Button(app.source == site.id
                       ? "\(site.name) ✓" : site.name) {
                    pickSource(site.id)
                }
            }
            Button("取消", role: .cancel) {}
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
                Button { activeCover = .binge } label: {
                    Image(systemName: "arrow.left.arrow.right")
                        .font(.system(size: 19, weight: .semibold))
                        .frame(width: 52, height: 52)
                        .foregroundColor(T.text(dark))
                        .glassPanel(dark: dark, radius: 26,
                                    liquid: appearance.value.liquidGlass)
                        .contentShape(Circle())
                }
                .padding(.trailing, 16)
                .padding(.bottom, 64)
            }
        }
    }

    // 搜索结果可见返回（HIG：手势只补充不替代可见导航——旧版搜索
    // 结果只有左缘手势，顶栏头像又藏起，无钮可点就回不去）
    private var searchBackButton: some View {
        Button { clearSearch() } label: {
            HStack(spacing: 2) {
                Image(systemName: "chevron.left")
                    .font(.system(size: 16, weight: .semibold))
                Text("返回").font(.system(size: 15, weight: .semibold))
            }
            .foregroundColor(T.text(dark))
            .frame(minWidth: 52, minHeight: 48, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("返回上一页")
    }

    // 搜索结果整页（安卓 renderSearch：h1 + query·N部 + 筛选行 + 三列
    // 平铺墙；可见返回钮 + 左缘侧滑逐层退，dock 常驻）。加载中同。
    private var searchPage: some View {
        Group {
            if searchLoading {
                VStack(spacing: 14) {
                    ProgressView().tint(T.muted(dark)).scaleEffect(1.3)
                    Text("正在搜索…").font(.system(size: 20, weight: .bold))
                        .foregroundColor(T.text(dark))
                    Text(query).font(.system(size: 13))
                        .foregroundColor(T.muted(dark))
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(.top, 58)
                .overlay(alignment: .topLeading) {
                    searchBackButton.padding(.leading, 12).padding(.top, 66)
                }
            } else if let results {
                let shown = filteredResults(results)
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        searchBackButton.padding(.leading, -8)
                        Text("搜索结果")
                            .font(.system(size: 26, weight: .bold))
                            .foregroundColor(T.text(dark))
                        Text("\(query) · \(shown.count) 部作品")
                            .font(.system(size: 12))
                            .foregroundColor(T.muted(dark))
                            .padding(.top, 5)
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 7) {
                                ForEach(isPrivate
                                        ? ["全部", "成人短剧", "成人漫剧",
                                           "AI换脸", "AI魔改"]
                                        : ["全部", "短剧", "漫剧"],
                                        id: \.self) { f in
                                    Button { resultFilter = f } label: {
                                        Text(f).font(.system(size: 12))
                                            .padding(.horizontal, 12)
                                            .frame(height: 32)
                                            .background(resultFilter == f
                                                        ? T.accent
                                                        : T.surface(dark))
                                            .foregroundColor(resultFilter == f
                                                             ? T.accentInk
                                                             : T.text(dark))
                                            .clipShape(RoundedRectangle(
                                                cornerRadius: 18))
                                            .overlay(RoundedRectangle(
                                                cornerRadius: 18)
                                                .stroke(T.line(dark),
                                                        lineWidth: resultFilter == f ? 0 : 1))
                                            .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                        .swipeIgnoreRegion()
                        .padding(.top, 18).padding(.bottom, 3)
                        if shown.isEmpty {
                            Text("没有找到匹配的影片")
                                .font(.system(size: 13))
                                .foregroundColor(T.muted(dark))
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 48)
                        } else {
                            WallGrid(items: shown)
                                .padding(.horizontal, -18)
                                .padding(.top, 15)
                        }
                    }
                    .padding(.horizontal, 17)
                    .padding(.top, 64).padding(.bottom, 110)
                }
            }
        }
        .background(T.bg(dark).ignoresSafeArea())
        .edgeSwipeBack(source: "搜索结果") { clearSearch() }
    }

    // 搜索联想/历史面板（top58 左右18 圆角16 玻璃，300ms 防抖；
    // 无联想/无历史时整块不出现，安卓 hideSearchSuggest 同口径）
    private var searchOverlay: some View {
        VStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if !suggestions.isEmpty {
                        Text("联想结果")
                            .font(.system(size: 11, weight: .bold))
                            .foregroundColor(T.muted(dark))
                            .padding(.horizontal, 14).padding(.top, 10)
                            .padding(.bottom, 6)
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
                                        .frame(maxWidth: .infinity,
                                               alignment: .leading)
                                    if !item.badge.isEmpty {
                                        Text(item.badge)
                                            .font(.system(size: 10))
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
                                suggestions = []
                            })
                        }
                    } else {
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
                        .padding(.horizontal, 14).padding(.top, 10)
                        .padding(.bottom, 6)
                        ForEach(app.searchHistory, id: \.self) { h in
                            HStack(spacing: 10) {
                                Image(systemName: "clock")
                                    .font(.system(size: 13))
                                    .foregroundColor(T.muted(dark))
                                Button {
                                    query = h
                                    Task { await doSearch() }
                                } label: {
                                    Text(h).font(.system(size: 13))
                                        .foregroundColor(T.text(dark)).lineLimit(1)
                                        .frame(maxWidth: .infinity,
                                               alignment: .leading)
                                        .frame(height: 32)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                Button { app.removeSearchHistory(h) } label: {
                                    Image(systemName: "xmark")
                                        .font(.system(size: 11))
                                        .foregroundColor(T.muted(dark))
                                        .frame(width: 36, height: 36)
                                        .contentShape(Rectangle())
                                }
                            }
                            .padding(.horizontal, 14).padding(.vertical, 8)
                        }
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
            .onTapGesture {
                searchFocused = false
                suggestions = []
            })
        .edgeSwipeBack(source: "搜索联想") {
            searchFocused = false
            suggestions = []
        }
    }

    private func onQuery(_ q: String) {
        suggestTask?.cancel()
        let trimmed = q.trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty { suggestions = []; return }
        suggestTask = Task {
            try? await Task.sleep(nanoseconds: 300_000_000)
            if Task.isCancelled { return }
            let epoch = app.sourceEpoch
            let items = await app.suggest(trimmed)
            if !Task.isCancelled && epoch == app.sourceEpoch {
                suggestions = items
            }
        }
    }
    private func filteredResults(_ items: [Item]) -> [Item] {
        // 安卓 renderSearch 私密筛选：category 优先，无则按标题判
        func isAI(_ t: String, _ word: String) -> Bool {
            t.range(of: "AI\\s*\(word)", options: .regularExpression) != nil
        }
        switch resultFilter {
        case "短剧": return items.filter { !$0.isComic }
        case "漫剧": return items.filter { $0.isComic }
        case "全部": return items
        case "AI换脸":
            return items.filter { isAI($0.title, "换脸") || isAI($0.badge, "换脸") }
        case "AI魔改":
            return items.filter { isAI($0.title, "魔改") || isAI($0.badge, "魔改") }
        case "成人漫剧":
            return items.filter { $0.isComic || $0.title.contains("漫剧") }
        default: // 成人短剧
            return items.filter {
                !isAI($0.title, "换脸") && !isAI($0.title, "魔改")
                    && !$0.title.contains("漫剧") && !$0.isComic
            }
        }
    }
    private func doSearch() async {
        let q = query.trimmingCharacters(in: .whitespaces)
        if q.isEmpty { return }
        searchFocused = false
        suggestions = []
        suggestTask?.cancel()
        // #标签直达分类（安卓 goTagQuery）：空名进全部类型，查无此签提示
        if q.hasPrefix("#") || q.hasPrefix("＃") {
            let name = q.dropFirst()
                .trimmingCharacters(in: .whitespaces)
            if name.isEmpty {
                tagTarget = TagTarget(title: "全部类型", slug: "")
                return
            }
            let tags = await app.tags()
            let match = tags.first {
                $0.name.lowercased() == name.lowercased()
                    || "\($0.group == "comic" ? "漫剧" : "短剧")·\($0.name)"
                        .lowercased() == name.lowercased()
            }
            if let match {
                query = "#\(match.group == "comic" ? "漫剧" : "短剧")·\(match.name)"
                tagTarget = TagTarget(title: match.name, slug: match.slug)
            } else {
                app.showToast("没有找到这个标签")
            }
            return
        }
        let epoch = app.sourceEpoch
        searchLoading = true
        results = nil
        resultFilter = "全部"
        app.addSearchHistory(q)
        do {
            let found = try await app.search(q)
            // 搜索途中切了源/模式：旧源结果不许落到新源界面
            if epoch == app.sourceEpoch { results = found }
        } catch {
            if epoch == app.sourceEpoch {
                app.showToast(error.localizedDescription)
            }
        }
        if epoch == app.sourceEpoch { searchLoading = false }
    }
    private func clearSearch() {
        suggestTask?.cancel()
        query = ""
        suggestions = []
        results = nil
        searchLoading = false
        searchFocused = false
    }
    // 扫码给电视/网页登录：http://host:port/web-login?t=&k=login&c= 与
    // 老 veyra://tv-login?h=&p=&t=&c= 两式都认（带 user 一起推，扫码端不用再回后端查账号）
    private func scanLogin(_ payload: String) {
        guard let comps = URLComponents(string: payload) else {
            app.showToast("不是 Veyra 登录二维码"); return
        }
        let q = Dictionary(uniqueKeysWithValues:
            (comps.queryItems ?? []).map { ($0.name, $0.value ?? "") })
        let host = comps.scheme == "veyra" ? q["h"] : comps.host
        let port = comps.scheme == "veyra" ? q["p"] : comps.port.map(String.init)
        guard let host, let port, let t = q["t"], let c = q["c"] else {
            app.showToast("不是 Veyra 登录二维码"); return
        }
        guard let me = app.user, !app.token.isEmpty else {
            app.showToast("先在本机登录账号，再扫码给电视/网页登录"); return
        }
        let scheme = comps.scheme == "veyra" ? "http" : (comps.scheme ?? "http")
        guard let url = URL(string: "\(scheme)://\(host):\(port)/login?t=\(t)")
        else { return }
        var req = URLRequest(url: url, timeoutInterval: 10)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: [
            "code": c, "token": app.token, "server": app.backend,
            "user": ["id": me.id, "username": me.username, "role": me.role,
                     "avatar": me.avatar,
                     "huangguoUnlocked": me.huangguoUnlocked],
        ])
        URLSession.shared.dataTask(with: req) { _, resp, err in
            DispatchQueue.main.async {
                let ok = err == nil
                    && (resp as? HTTPURLResponse)?.statusCode == 200
                app.showToast(ok ? "已确认扫码登录"
                                 : "扫码登录失败，检查是否同一后端")
            }
        }.resume()
    }
}

// MARK: 底栏页轨道（整页横滑跟手）
// 四页常驻保活（私密两页），offset 由 pageModel.pos 连续驱动：手指
// 位移实时平移当前页与相邻页，dock 透镜读同一 pos 同步滑动。拖动
// 每帧只重算本轨道（改 offset/opacity 渲染属性），各页 body 输入
// 不变不重算、列表图片不重建；非相邻页 opacity 0 不参与合成。
// 手势口径对齐安卓全局滑动 v3：10px 轴锁定、|dx|>=|dy|*1.3、
// 过屏宽 22% 或快速甩动（>0.45px/ms 且 >=40px，900ms 内）提交，
// 否则滑回；边界阻尼 dx*0.3。起手在 hero/segmented 让位区、屏幕
// 左右缘 24pt（系统返回区）、搜索层打开时不切——banner 上滑只翻
// banner，不滑底栏。
struct ShellPageTrack: View {
    @ObservedObject var model: SwipePosModel
    var tab: Int
    var count: Int
    var isPrivate: Bool
    var width: CGFloat
    var gestureEnabled: Bool
    var ignoreFrames: [CGRect]
    var onCommit: (Int) -> Void
    @State private var dragFrom: Int? = nil
    @State private var dragDead = false

    private var sliding: Bool { model.pos != Double(tab) }

    var body: some View {
        ZStack {
            page(0) { HomeView(isActive: tab == 0, scrollLocked: sliding) }
            if !isPrivate {
                page(1) { TheaterView(kind: "short", title: "剧场",
                                      scrollLocked: sliding) }
                page(2) { TheaterView(kind: "comic", title: "漫剧",
                                      scrollLocked: sliding) }
            }
            page(isPrivate ? 1 : 3) { LibraryView(scrollLocked: sliding) }
        }
        .background(HorizontalPanDriver(
            name: "shell", enabled: gestureEnabled,
            axisRatio: 1.3, topExclusion: 100, bottomExclusion: 100,
            ignoreFrames: ignoreFrames,
            onChanged: { t, start in panChanged(t, start: start) },
            onEnded: { t, v in panEnded(t, velocity: v) },
            onCancelled: { panCancelled() }))
    }

    private func page<Content: View>(_ index: Int,
                                     @ViewBuilder content: () -> Content)
        -> some View {
        content()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .offset(x: offset(index))
            .opacity(visible(index) ? 1 : 0)
            .allowsHitTesting(index == tab && !sliding && gestureEnabled)
            .accessibilityHidden(index != tab)
            // 子项轨道 pan 驱动只在当前底栏页且壳层手势可用时接管
            .environment(\.swipeDriverEnabled,
                         gestureEnabled && index == tab)
    }

    // 跨多格点击（0->3）：只让出发/目标两页对滑，中间页停在目标侧
    // 屏外不横穿画面（安卓 VT 只有旧页出、新页入）；相邻滑动与拖动
    // 按 pos 连续平移，中间页自然接续。
    private func offset(_ index: Int) -> CGFloat {
        let from = model.from, to = model.to
        if model.jump && abs(to - from) > 1 {
            let dir: CGFloat = to > from ? 1 : -1
            if index == from { return -dir * CGFloat(model.q) * width }
            if index == to { return dir * CGFloat(1 - model.q) * width }
            return dir * width
        }
        return CGFloat(Double(index) - model.pos) * width
    }
    private func visible(_ index: Int) -> Bool {
        if model.jump && abs(model.to - model.from) > 1 {
            return index == model.from || index == model.to
        }
        // 静止时只渲染当前页，屏外页不参与合成（保活只保状态不保绘制）
        if model.pos == Double(tab) { return index == tab }
        return abs(Double(index) - model.pos) < 1.01
    }

    // UIKit pan 驱动（识别即取消封面点按，抬手不再误进详情；轴锁定/
    // 左缘/让位区/顶底栏排除在驱动 shouldBegin 做）。提交口径不变：
    // 过屏宽 22% 或快速甩动（>450pt/s 且 >=40pt），否则滑回；边界阻尼。
    private func panChanged(_ t: CGPoint, start: CGPoint) {
        if dragDead { return }
        if dragFrom == nil {
            guard gestureEnabled, model.pos == Double(tab) else {
                dragDead = true; return
            }
            dragFrom = tab
            model.jump = false
            model.from = tab
            model.to = min(max(tab + (t.x < 0 ? 1 : -1), 0), count - 1)
        }
        guard let from = dragFrom else { return }
        model.to = min(max(from + (t.x < 0 ? 1 : -1), 0), count - 1)
        var pos = Double(from) - Double(t.x / max(1, width))
        if pos < 0 { pos *= 0.3 }
        if pos > Double(count - 1) {
            pos = Double(count - 1) + (pos - Double(count - 1)) * 0.3
        }
        model.drag(to: pos)
    }
    private func panEnded(_ t: CGPoint, velocity: CGPoint) {
        defer { dragDead = false }
        guard let from = dragFrom else { return }
        dragFrom = nil
        let fling = abs(velocity.x) > 450 && abs(t.x) >= 40
        let commit = abs(t.x) >= abs(t.y) * 1.3
            && (abs(t.x) >= width * 0.22 || fling)
        let target = commit
            ? min(max(from + (t.x < 0 ? 1 : -1), 0), count - 1)
            : from
        onCommit(target)
    }
    private func panCancelled() {
        dragDead = false
        guard let from = dragFrom else { return }
        dragFrom = nil
        onCommit(from)
    }
}

// MARK: 底栏 dock（安卓 #dock 定版参数）
// 高64 圆角22 左右边距14 内距5、按钮高49、图标19+文字10、选中玻璃
// 透镜（白6%底+高光描边、圆角17、高54、左右各内缩4）滑动跟随、按住
// 拖动透镜撑大（左右各扩8/上下溢出）且其它项变淡、松手落位。透镜
// 位置与页面共用 SwipePosModel.pos：内容横滑时透镜同进度跟手，拖
// dock 时页面同进度跟手，点击两者同曲线滑动——不再各滑各的。
// dock 本体与透镜都是 LiquidGlassBackground（iOS26 glassEffect /
// 低版本满材质+高光描边），下方页面内容延伸到 dock 之下可透可折射。
struct AndroidDock: View {
    var dark: Bool
    var items: [(icon: String, title: String)]
    var index: Int
    @ObservedObject var model: SwipePosModel
    var showText: Bool = true
    var liquid: Bool = true
    var safeBottom: CGFloat = 0
    var onSelect: (Int, Bool) -> Void   // (目标, 是否拖放吸附)
    @State private var dragging = false
    @State private var bounce: Int? = nil

    var body: some View {
        GeometryReader { geo in
            let inner = geo.size.width - 10 // 内距 5x2
            let cell = inner / CGFloat(max(items.count, 1))
            let pos = min(max(model.bubblePos, 0),
                          Double(items.count - 1))
            let active = min(max(Int(pos.rounded()), 0), items.count - 1)
            ZStack(alignment: .topLeading) {
                // 透镜：中心跟 pos（拖动时即跟手指），拖动撑大溢出 dock
                LiquidGlassBackground(dark: dark,
                                      radius: dragging ? 22 : 17,
                                      tintOpacity: 0.06,
                                      highlight: dark ? 0.30 : 0.62,
                                      interactive: true, liquid: liquid)
                    .frame(width: cell - 8 + (dragging ? 16 : 0),
                           height: 54 + (dragging ? 22 : 0))
                    .offset(x: 5 + CGFloat(pos) * cell + 4
                                - (dragging ? 8 : 0),
                            y: 5 - (dragging ? 12 : 0))
                HStack(spacing: 0) {
                    ForEach(items.indices, id: \.self) { i in
                        VStack(spacing: 3) {
                            Image(systemName: items[i].icon)
                                .font(.system(size: 19,
                                              weight: active == i
                                                  ? .bold : .regular))
                                .scaleEffect(bounce == i ? 1.18 : 1)
                            if showText {
                                Text(items[i].title)
                                    .font(.system(size: 10,
                                                  weight: active == i
                                                      ? .bold : .regular))
                            }
                        }
                        .frame(width: cell, height: 49)
                        .foregroundColor(color(active: active == i))
                        .opacity(dragging && active != i ? 0.62 : 1)
                        .contentShape(Rectangle())
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel(items[i].title)
                        .accessibilityAddTraits(.isButton)
                        .accessibilityAction { onSelect(i, false) }
                    }
                }
                .frame(height: 64)
                .padding(.horizontal, 5)
            }
            .frame(height: 64)
            // 玻璃做背景不做 modifier：modifier 的 clipShape 会把拖动时
            // 撑出 dock 的透镜裁掉（安卓透镜上下溢出）
            .background(LiquidGlassBackground(dark: dark, radius: 22,
                                              liquid: liquid))
            .contentShape(RoundedRectangle(cornerRadius: 22))
            .gesture(DragGesture(minimumDistance: 0)
                .onChanged { v in
                    // 7pt 内算点按不进拖动态（安卓 DRAG_SLOP=7）
                    guard abs(v.translation.width) > 7 || dragging else {
                        return
                    }
                    if !dragging { dragging = true }
                    // 291：透镜中心跟手指，页面不动；松手吸附后
                    // 页面才滑（selectTab bubbleFirst 两阶段）
                    let raw = Double((v.location.x - 5) / cell) - 0.5
                    let clamped = min(max(raw, 0),
                                      Double(items.count - 1))
                    model.dragBubble(to: clamped)
                }
                .onEnded { v in
                    if dragging {
                        dragging = false
                        // 松手吸附到气泡所在的最近格（不按预测落点）
                        let target = min(max(
                            Int(model.bubblePos.rounded()), 0),
                            items.count - 1)
                        onSelect(target, true)
                    } else {
                        let x = min(max(v.location.x - 5, 0), inner - 1)
                        let target = min(max(Int(x / cell), 0),
                                         items.count - 1)
                        if target == index {
                            // 点当前项：图标弹一下（安卓双击回顶的回顶
                            // 部分需各页 ScrollView 配合，见报告缺口）
                            withAnimation(.spring(response: 0.22,
                                                  dampingFraction: 0.45)) {
                                bounce = target
                            }
                            DispatchQueue.main.asyncAfter(
                                deadline: .now() + 0.22) {
                                withAnimation { bounce = nil }
                            }
                        } else {
                            onSelect(target, false)
                        }
                    }
                })
        }
        .frame(height: 64)
        .padding(.horizontal, 14)
        .padding(.bottom, safeBottom > 0 ? 18 : 12)
    }

    private func color(active: Bool) -> Color {
        if dragging && active {
            return dark ? T.accent : T.accentInk
        }
        return active
            ? (dark ? T.accent : T.hex(0x20180A))
            : (dark ? T.hex(0xD9D2C3) : T.hex(0x4F4B42))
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
    // nil = 按安卓 itemCard 自动取 film-info（待上线/集数标签/题材/打开
    // 详情）；传空串则不显示副行
    var sub: String? = nil
    private var info: String {
        if let sub { return sub }
        if item.upcoming { return "待上线" }
        if !item.badge.isEmpty { return item.badge }
        if !item.tags.isEmpty {
            return item.tags.prefix(2).joined(separator: " · ")
        }
        return "打开详情"
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            CoverImage(item: item)
            Text(item.title)
                .font(.system(size: 12, weight: .bold))
                .foregroundColor(T.text(appearance.value.dark))
                .lineLimit(3)
                .lineSpacing(4.2)
                .multilineTextAlignment(.leading)
                .frame(minHeight: 32.4, alignment: .topLeading)
                .padding(.top, 8)
            if !info.isEmpty {
                Text(info).font(.system(size: 10))
                    .foregroundColor(T.muted(appearance.value.dark))
                    .lineLimit(1)
                    .padding(.top, 4)
            }
        }
        .contentShape(Rectangle())
    }
}

// 三列墙（安卓 .search-grid：3列 列距9 行距17 边距18）
struct WallGrid: View {
    let items: [Item]
    var subOf: (Item) -> String? = { _ in nil }
    var onReachEnd: (() -> Void)? = nil
    private let columns = Array(repeating: GridItem(.flexible(), spacing: 9), count: 3)

    var body: some View {
        LazyVGrid(columns: columns, spacing: 17) {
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

// MARK: 首页（安卓 renderHome：hero 轮播 + 圆点 + 继续观看 + 双板块
// 3×2 六格（5 剧 + 更多瓦片）；无分类胶囊行（已删）、无切源行、
// 无下方无限墙。私密双板块 = 源站前两个分类，标题/更多按分类走）
struct HomeView: View {
    var isActive: Bool = true
    var scrollLocked: Bool = false   // 整页横滑中锁纵滚（安卓 overflowY hidden）
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    @State private var loading = false
    @State private var error: String? = nil
    @State private var privateCats: [(id: String, name: String)] = []
    @State private var slides: [Item] = []
    @State private var recommend: [Item] = []
    @State private var newest: [Item] = []
    @State private var heroIndex = 0
    @State private var loadGeneration = 0
    // 继续观看直达续播（安卓 resumeFromHome：先取详情再进播放器，
    // 不是只进详情页）；取不到详情才退回详情页
    @State private var resume: ResumeTarget? = nil
    @State private var resumeDetail: Item? = nil
    @State private var resuming = false
    struct ResumeTarget: Identifiable {
        var item: Item
        var episodes: [Episode]
        var album: Bool
        var episode: Int
        var resumeSec: Double
        var id: String { item.id }
    }

    private var dark: Bool { appearance.value.dark }
    private var isPrivate: Bool { app.source != "hongguo" }

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                if !slides.isEmpty { heroCarousel }
                continueSection
                if !recommend.isEmpty {
                    sectionGrid(
                        title: isPrivate
                            ? (privateCats.first?.name ?? "热门推荐")
                            : "精选推荐",
                        items: recommend,
                        moreKind: isPrivate ? "private-cat" : "short",
                        moreSlug: isPrivate
                            ? (privateCats.first?.id ?? "") : "")
                    if !newest.isEmpty {
                        sectionGrid(
                            title: isPrivate
                                ? (privateCats.dropFirst().first?.name
                                   ?? "最新上架")
                                : "热门漫剧",
                            items: newest,
                            moreKind: isPrivate ? "private-cat" : "comic",
                            moreSlug: isPrivate
                                ? (privateCats.dropFirst().first?.id ?? "new")
                                : "")
                    }
                }
                if let error, slides.isEmpty && recommend.isEmpty
                    && newest.isEmpty {
                    VStack(spacing: 10) {
                        Text(error).foregroundColor(T.muted(dark))
                            .multilineTextAlignment(.center)
                        Button { Task { await reload() } } label: {
                            Text("重试").padding(.horizontal, 16)
                                .frame(height: 36)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain).foregroundColor(T.accent2)
                    }
                    .padding(.horizontal, 18).padding(.top, 60)
                } else if loading && slides.isEmpty && recommend.isEmpty {
                    ProgressView().tint(T.muted(dark)).padding(.top, 60)
                }
            }
            .padding(.top, 58).padding(.bottom, 110)
        }
        .scrollLock(scrollLocked)
        .background(T.bg(dark))
        .background(resumeLinks)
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

    private var resumeLinks: some View {
        Group {
            NavigationLink(
                destination: Group {
                    if let resume {
                        PlayerView(item: resume.item,
                                   episodes: resume.episodes,
                                   album: resume.album,
                                   startEpisode: resume.episode,
                                   resumeSec: resume.resumeSec)
                    }
                },
                isActive: Binding(get: { resume != nil },
                                  set: { if !$0 { resume = nil } })) {
                EmptyView()
            }
            NavigationLink(
                destination: Group {
                    if let resumeDetail {
                        DetailView(item: resumeDetail)
                    }
                },
                isActive: Binding(get: { resumeDetail != nil },
                                  set: { if !$0 { resumeDetail = nil } })) {
                EmptyView()
            }
        }
        .hidden()
    }

    // hero 高250 圆角15 边距16，左文案右封面渐隐，序号在右下角内
    private func heroView(_ item: Item, index: Int) -> some View {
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
                    let desc = item.description.isEmpty
                        ? item.badge : item.description
                    if !desc.isEmpty {
                        Text(desc)
                            .font(.system(size: 11))
                            .foregroundColor(dark ? T.hex(0xF0E9DD)
                                                  : T.hex(0x302720))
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
                HStack(alignment: .firstTextBaseline, spacing: 3) {
                    Text(String(format: "%02d", index + 1))
                        .font(.system(size: 18, weight: .bold))
                    Text("/ \(String(format: "%02d", slides.count))")
                        .font(.system(size: 10))
                }
                .foregroundColor(.white)
                .shadow(color: .black.opacity(0.8), radius: 3, y: 1)
                .frame(maxWidth: .infinity, alignment: .trailing)
                .padding(.trailing, 17).padding(.bottom, 19)
            }
            .frame(height: 250)
            .clipShape(RoundedRectangle(cornerRadius: 15))
            .contentShape(RoundedRectangle(cornerRadius: 15))
            .padding(.horizontal, 16).padding(.top, 4)
        }
        .buttonStyle(.plain)
    }

    // 继续观看（安卓 continue-card：已看到第X集·共Y集 / 上次看到 mm:ss
    // / 右侧奶油色续播胶囊；点卡直达续播，看完则进详情）
    private var continueSection: some View {
        let rows = app.historyItems(app.libSource)
        return Group {
            if let first = rows.first {
                let p = first.progress
                let total = first.item.episodeCount
                let finished = p.completed && total > 0 && p.episode >= total
                let sec = Int(p.positionMs / 1000)
                VStack(spacing: 0) {
                    SectionHeading(title: "继续观看")
                    Button {
                        Task { await resumeFromHome(first.item, p) }
                    } label: {
                        HStack(spacing: 10) {
                            CoverImage(item: first.item)
                                .frame(width: 50, height: 66)
                                .clipShape(RoundedRectangle(cornerRadius: 8))
                            VStack(alignment: .leading, spacing: 4) {
                                Text(first.item.title)
                                    .font(.system(size: 14, weight: .bold))
                                    .foregroundColor(T.text(dark)).lineLimit(1)
                                Text("已看到第 \(p.episode) 集"
                                     + (total > 0 ? " · 共 \(total) 集" : ""))
                                    .font(.system(size: 11))
                                    .foregroundColor(T.muted(dark))
                                Text(finished ? "全剧已看完"
                                     : p.completed ? "本集已看完，接着看下一集"
                                     : String(format: "上次看到 %02d:%02d",
                                              sec / 60, sec % 60))
                                    .font(.system(size: 10))
                                    .foregroundColor(T.muted(dark))
                            }
                            Spacer()
                            HStack(spacing: 5) {
                                Image(systemName: "play.fill")
                                    .font(.system(size: 11))
                                Text(resuming ? "打开中"
                                     : finished ? "详情"
                                     : p.completed ? "继续看" : "续播")
                                    .font(.system(size: 12, weight: .bold))
                            }
                            .padding(.horizontal, 12).frame(minHeight: 32)
                            .background(dark ? T.hex(0x302A1E)
                                             : T.hex(0xFFF6DC))
                            .foregroundColor(dark ? T.hex(0xF5E8C9)
                                                  : T.hex(0x493A1D))
                            .clipShape(Capsule())
                            .overlay(Capsule().stroke(
                                dark ? T.hex(0x665638) : T.hex(0xF0DFB4),
                                lineWidth: 1))
                        }
                        .padding(.horizontal, 12).padding(.vertical, 9)
                        .background(T.surface(dark))
                        .clipShape(RoundedRectangle(cornerRadius: 14))
                        .contentShape(Rectangle())
                        .padding(.horizontal, 18)
                    }
                    .buttonStyle(.plain)
                    .disabled(resuming)
                }
                .padding(.top, 18).padding(.bottom, 6)
            }
        }
    }

    private func resumeFromHome(_ item: Item, _ p: ProgressInfo) async {
        guard !resuming else { return }
        let total = item.episodeCount
        if p.completed && total > 0 && p.episode >= total {
            resumeDetail = item
            return
        }
        resuming = true
        let epoch = app.sourceEpoch
        let episode = max(1, p.episode) + (p.completed ? 1 : 0)
        do {
            let detail = try await app.detail(item)
            guard epoch == app.sourceEpoch else { resuming = false; return }
            if detail.episodes.contains(where: { $0.number == episode }) {
                resume = ResumeTarget(
                    item: detail.item, episodes: detail.episodes,
                    album: detail.album, episode: episode,
                    resumeSec: p.completed ? 0 : p.positionMs / 1000)
            } else {
                resumeDetail = item
            }
        } catch {
            if epoch == app.sourceEpoch { resumeDetail = item }
        }
        resuming = false
    }

    private func reload() async {
        loadGeneration += 1
        let generation = loadGeneration
        let epoch = app.sourceEpoch
        loading = true; error = nil
        if isPrivate {
            slides = []; recommend = []; newest = [] // 切源不留上一源的板块
            privateCats = []
        } else if slides.isEmpty && recommend.isEmpty,
                  let cached = app.cachedHomeSections() {
            // 缓存先行：上次首页立刻上屏，后台刷新到了再替换（280）
            slides = cached.slides; recommend = cached.recommend
            newest = cached.newest
        }
        do {
            async let sectionsTask = app.homeSections()
            async let catsTask: [(id: String, name: String)] =
                isPrivate ? app.privateCategories() : []
            let sec = try await sectionsTask
            let cats = await catsTask
            // 快速连切时旧请求后到：代次对不上直接丢弃，不覆盖新源
            guard generation == loadGeneration
                    && epoch == app.sourceEpoch else { return }
            slides = sec.slides; recommend = sec.recommend
            newest = sec.newest
            privateCats = cats
            heroIndex = 0
        } catch let e {
            guard generation == loadGeneration
                    && epoch == app.sourceEpoch else { return }
            error = e.localizedDescription
            if isPrivate {
                privateCats = await app.privateCategories()
            }
        }
        if generation == loadGeneration { loading = false }
    }

    // hero 轮播：3s 自动切（手动滑后重新计时）、圆点居中（安卓
    // .hero-dots 高29 居中，序号在 hero 内右下）。整块是整页横滑
    // 让位区：在 banner 上滑只翻 banner，不切 tab/底栏。
    private var heroCarousel: some View {
        VStack(spacing: 0) {
            TabView(selection: $heroIndex) {
                ForEach(Array(slides.enumerated()), id: \.element.id) { i, item in
                    heroView(item, index: i).tag(i)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .frame(height: 254)
            HStack(spacing: 5) {
                ForEach(slides.indices, id: \.self) { i in
                    Capsule()
                        .fill(i == heroIndex
                              ? T.accent : T.muted(dark).opacity(0.6))
                        .frame(width: i == heroIndex ? 20 : 5, height: 5)
                        .padding(.horizontal, 4).padding(.vertical, 12)
                        .contentShape(Rectangle())
                        .onTapGesture {
                            withAnimation { heroIndex = i }
                        }
                }
            }
            .frame(maxWidth: .infinity)
            .frame(height: 29)
        }
        .swipeIgnoreRegion()
        .task(id: "\(heroIndex)-\(isActive)") {
            guard isActive, slides.count > 1 else { return }
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            if !Task.isCancelled && slides.count > 1 {
                withAnimation(.easeInOut(duration: 0.33)) {
                    heroIndex = (heroIndex + 1) % slides.count
                }
            }
        }
    }

    // 板块 3×2：前 5 格剧 + 第 6 格更多瓦片（安卓 section()；
    // 标题行不再带「更多」按钮）
    private func sectionGrid(title: String, items: [Item],
                             moreKind: String, moreSlug: String) -> some View {
        VStack(spacing: 0) {
            SectionHeading(title: title)
            LazyVGrid(
                columns: Array(repeating: GridItem(.flexible(), spacing: 10),
                               count: 3),
                alignment: .leading, spacing: 18) {
                ForEach(items.prefix(5)) { item in
                    NavigationLink(destination: DetailView(item: item)) {
                        ItemCard(item: item)
                    }
                    .buttonStyle(.plain)
                }
                NavigationLink(destination: ListPageView(
                    title: title, kind: moreKind, slug: moreSlug)) {
                    moreTile(items: items)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 18)
        }
        .padding(.top, 18).padding(.bottom, 11)
    }

    // 更多瓦片：本板块封面模糊打底 + 暗纱 + 「更多推荐 →」，
    // 下方「查看全部 / 打开完整列表」（安卓 .more-tile）
    private func moreTile(items: [Item]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            ZStack {
                T.surface(dark)
                if let first = items.first {
                    let urls = app.coverURLs(first)
                    if !urls.isEmpty {
                        CachedCoverImage(urls: urls)
                            .scaleEffect(1.16)
                            .blur(radius: 13)
                            .saturation(1.45)
                            .brightness(-0.05)
                    }
                }
                LinearGradient(
                    colors: [Color.black.opacity(0.06),
                             Color.black.opacity(0.34)],
                    startPoint: .top, endPoint: .bottom)
                HStack(spacing: 3) {
                    Text("更多推荐")
                        .font(.system(size: 12.5, weight: .bold))
                    Image(systemName: "arrow.right")
                        .font(.system(size: 11, weight: .bold))
                }
                .foregroundColor(.white)
                .shadow(color: .black.opacity(0.55), radius: 4, y: 2)
            }
            .aspectRatio(114.0 / 153.0, contentMode: .fit)
            .clipShape(RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10)
                .stroke(Color.white.opacity(0.18), lineWidth: 1))
            Text("查看全部")
                .font(.system(size: 12, weight: .bold))
                .foregroundColor(T.text(dark))
                .lineLimit(1)
                .frame(minHeight: 32.4, alignment: .topLeading)
                .padding(.top, 8)
            Text("打开完整列表")
                .font(.system(size: 10))
                .foregroundColor(T.muted(dark)).lineLimit(1)
                .padding(.top, 4)
        }
        .contentShape(Rectangle())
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
// 热播榜+真人榜 / 漫剧榜+AI榜 + 瀑布墙。注：wallPage/后端 category
// 接口只有 type=short/comic 两档（short=精选、comic=hot-comic-drama），
// 表达不了 hot-drama/hot-real-drama/hot-ai-drama 三榜，第二档暂同走
// kind 数据——真分榜需 API/后端加 rank 参数，见报告缺口，不造假数据）
struct TheaterView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    let kind: String // short / comic
    let title: String
    var scrollLocked: Bool = false
    @State private var rank = 0
    @State private var pair: (from: Int, to: Int)? = nil
    @State private var pendingRank: Int? = nil
    @State private var model = SwipePosModel()
    // 双榜各自缓存+常驻保活（滚动位置/已加载页数不丢），另一榜预取
    // 好再滑，滑动中不出现加载圈。旧版单 items 切榜整墙销毁重拉，
    // 气泡弹簧滑、内容瞬切——就是「子项动画不是滑动」。
    @State private var itemsByRank: [Int: [Item]] = [:]
    @State private var nextByRank: [Int: Int] = [:]  // 0 = 已到底
    @State private var loadingRanks: Set<Int> = []
    @State private var errorByRank: [Int: String] = [:]
    @State private var generation = 0
    @State private var settleSeq = 0

    private var dark: Bool { appearance.value.dark }
    private var rankTitles: [String] {
        kind == "short" ? ["热播榜", "真人榜"] : ["漫剧榜", "AI榜"]
    }

    var body: some View {
        GeometryReader { geo in
            // 分段栏钉住（安卓滚动后 compact-tabs 吸顶同理），双榜墙
            // 各自滚动、整页横滑跟手；墙延伸到 dock 之下透玻璃
            let trackH = max(200, geo.size.height - 140)
            VStack(spacing: 0) {
                TheaterSegBar(model: model, dark: dark, titles: rankTitles,
                              rank: rank,
                              liquid: appearance.value.liquidGlass,
                              onSelect: { selectRank($0) },
                              onDragEnd: { dragEndRank($0) })
                    .swipeIgnoreRegion()
                    .padding(.horizontal, 17)
                    .padding(.top, 70).padding(.bottom, 19)
                SwipeTrack(model: model, current: rank, pair: pair,
                           panes: [0: AnyView(wallPane(0, height: trackH)),
                                   1: AnyView(wallPane(1, height: trackH))],
                           heights: [0: trackH, 1: trackH],
                           defaultHeight: trackH, keepAlive: true,
                           count: 2,
                           onBegin: { beginRankDrag($0) },
                           onEnd: { commit, dest in
                               settleRank(commit ? dest : rank)
                           },
                           driverName: "theater-\(kind)")
                    // 子项横滑优先于壳层跨底栏（安卓 swipeSubTabs 先行；
                    // 滑到头跨底栏需壳层协调，见报告缺口）
                    .swipeIgnoreRegion()
            }
        }
        .background(T.bg(dark))
        .task {
            if itemsByRank[rank] == nil {
                await load(rank: rank, page: 1)
                prefetchOther()
            }
        }
        .onChange(of: app.sourceEpoch) { _ in
            // 切源双榜全清，不残留一帧；轨道作废归位
            itemsByRank = [:]; nextByRank = [:]; errorByRank = [:]
            pair = nil; pendingRank = nil; settleSeq += 1
            model.from = rank; model.to = rank
            model.drag(to: Double(rank))
            generation += 1
            Task { await load(rank: rank, page: 1); prefetchOther() }
        }
    }

    private func wallPane(_ r: Int, height: CGFloat) -> some View {
        let items = itemsByRank[r] ?? []
        let loading = loadingRanks.contains(r)
        return ScrollView {
            VStack(spacing: 0) {
                if let error = errorByRank[r], items.isEmpty {
                    VStack(spacing: 10) {
                        Text(error).foregroundColor(T.muted(dark))
                            .multilineTextAlignment(.center)
                        Button {
                            Task { await load(rank: r, page: 1) }
                        } label: {
                            Text("加载失败，点击重试")
                                .font(.system(size: 13, weight: .bold))
                                .padding(.horizontal, 16).frame(height: 38)
                                .background(T.accent)
                                .foregroundColor(T.accentInk)
                                .clipShape(RoundedRectangle(cornerRadius: 9))
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 18).padding(.top, 60)
                } else if items.isEmpty && loading {
                    // 满宽居中：旧版 VStack 收缩把菊花挤成中间一条竖条
                    ProgressView().tint(T.muted(dark))
                        .frame(maxWidth: .infinity).padding(.top, 60)
                } else if items.isEmpty {
                    Text("这个分类下暂无作品")
                        .font(.system(size: 13)).foregroundColor(T.muted(dark))
                        .padding(.top, 60)
                } else {
                    WallGrid(items: items) {
                        Task { await loadMore(rank: r) }
                    }
                    if loading {
                        ProgressView().tint(T.muted(dark))
                            .padding(.vertical, 12)
                    } else if errorByRank[r] != nil {
                        Button {
                            Task { await loadMore(rank: r) }
                        } label: {
                            Text("加载失败，点击重试")
                                .font(.system(size: 13))
                                .padding(.horizontal, 16).frame(height: 38)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain).foregroundColor(T.accent2)
                        .padding(.vertical, 12)
                    } else if nextByRank[r] == 0 {
                        Text("已经到底了").font(.system(size: 11))
                            .foregroundColor(T.muted(dark))
                            .padding(.vertical, 12)
                    }
                }
            }
            .padding(.bottom, 110)
        }
        .frame(height: height)
        .scrollLock(scrollLocked || pair != nil)
    }

    // 点击/拖放分段：气泡与双榜墙同一 pos 整页滑动（安卓
    // clickSubSwitch 300ms easeOutCubic；拖放从当前 pos 吸附）
    private func selectRank(_ target: Int) {
        if pair != nil { settleRank(target); return }
        guard target != rank else { return }
        pair = (rank, target)
        model.from = rank; model.to = target
        model.drag(to: Double(rank))
        if itemsByRank[target] == nil {
            Task { await load(rank: target, page: 1) }
        }
        settleRank(target, duration: 0.3)
    }
    // 291：拖气泡松手——气泡先吸附，页面再滑；吸附回原格只归位
    private func dragEndRank(_ target: Int) {
        settleSeq += 1
        let seq = settleSeq
        guard appearance.value.motion else {
            if target != rank { selectRank(target) }
            else { model.drag(to: Double(rank)) }
            return
        }
        model.snapBubble(to: target)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.19) {
            guard seq == settleSeq, target != rank else { return }
            pair = (rank, target)
            model.from = rank; model.to = target
            if itemsByRank[target] == nil {
                Task { await load(rank: target, page: 1) }
            }
            settleRank(target, duration: 0.3)
        }
    }
    private func beginRankDrag(_ dest: Int) -> Bool {
        guard pair == nil, (0...1).contains(dest), dest != rank else {
            return false
        }
        pair = (rank, dest)
        model.from = rank; model.to = dest
        model.drag(to: Double(rank))
        if itemsByRank[dest] == nil {
            Task { await load(rank: dest, page: 1) }
        }
        return true
    }
    private func settleRank(_ target: Int, duration: Double? = nil) {
        guard pair != nil else { return }
        settleSeq += 1
        let seq = settleSeq
        let remaining = abs(Double(target) - model.pos)
        let dur = duration ?? max(0.09, 0.3 * remaining)
        if appearance.value.motion {
            withAnimation(.timingCurve(0.215, 0.61, 0.355, 1,
                                       duration: dur)) {
                model.pos = Double(target)
                model.bubblePos = Double(target)
            }
        } else {
            model.drag(to: Double(target))
        }
        DispatchQueue.main.asyncAfter(
            deadline: .now() + (appearance.value.motion ? dur : 0)) {
            guard seq == settleSeq else { return }
            rank = target
            pair = nil
            if let pending = pendingRank {
                pendingRank = nil
                if pending != rank { selectRank(pending) }
            }
        }
    }

    private func prefetchOther() {
        let other = 1 - rank
        if itemsByRank[other] == nil {
            Task { await load(rank: other, page: 1) }
        }
    }
    private func loadMore(rank r: Int) async {
        guard !loadingRanks.contains(r),
              let next = nextByRank[r], next > 1 else { return }
        await load(rank: r, page: next)
    }
    // 代次守卫：切源时在飞的旧请求回来直接丢弃，不追加、不清新状态
    private func load(rank r: Int, page: Int) async {
        let gen = generation
        let epoch = app.sourceEpoch
        loadingRanks.insert(r)
        do {
            // 真分榜：热播/真人、漫剧/AI 各走自己的榜（本地榜单页）
            let board = kind == "short"
                ? (r == 0 ? "hot-drama" : "hot-real-drama")
                : (r == 0 ? "hot-comic-drama" : "hot-ai-drama")
            let result = app.source == "hongguo"
                ? try await app.wallPage(kind: "board", slug: board, page: page)
                : try await app.wallPage(kind: kind, slug: "", page: page)
            guard gen == generation, epoch == app.sourceEpoch else {
                loadingRanks.remove(r); return
            }
            if page == 1 {
                itemsByRank[r] = result.items
            } else {
                var items = itemsByRank[r] ?? []
                var seen = Set(items.map { $0.id })
                for it in result.items where seen.insert(it.id).inserted {
                    items.append(it)
                }
                itemsByRank[r] = items
            }
            nextByRank[r] = result.next ?? 0
            errorByRank[r] = nil
        } catch let e {
            guard gen == generation, epoch == app.sourceEpoch else {
                loadingRanks.remove(r); return
            }
            errorByRank[r] = e.localizedDescription
        }
        loadingRanks.remove(r)
    }
}

// 剧场分段栏：单独订阅 pos，拖动/滑动每帧只刷新气泡不刷新双榜墙
private struct TheaterSegBar: View {
    @ObservedObject var model: SwipePosModel
    var dark: Bool
    var titles: [String]
    var rank: Int
    var liquid: Bool
    var onSelect: (Int) -> Void
    var onDragEnd: (Int) -> Void
    var body: some View {
        SegmentedTabs(dark: dark, titles: titles,
                      index: Binding(get: { rank }, set: { _ in }),
                      pos: model.bubblePos, onSelect: onSelect,
                      draggable: true, liquid: liquid,
                      model: model, onDragEnd: onDragEnd)
    }
}

// MARK: 列表页（更多/标签/分类：安卓 listing 只剩三列海报墙，无大
// 标题/计数/返回钮，返回靠侧滑；导航栏藏起，pop 靠 InteractivePopEnabler）
/// 深页可见返回（HIG：手势只补充不替代可见导航）：左上 44pt chevron
/// + 标题，侧滑返回同时保留。详情/列表/标签等深页共用。
struct DeepBackHeader: View {
    var title: String
    var dark: Bool
    @Environment(\.presentationMode) var presentationMode
    var body: some View {
        HStack(spacing: 4) {
            Button { presentationMode.wrappedValue.dismiss() } label: {
                Image(systemName: "chevron.left")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundColor(T.text(dark))
                    .frame(width: 52, height: 48)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("返回上一页")
            .buttonStyle(.plain)
            Text(title).font(.system(size: 17, weight: .bold))
                .foregroundColor(T.text(dark)).lineLimit(1)
            Spacer()
        }
        .padding(.horizontal, 6)
    }
}

struct ListPageView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    @Environment(\.presentationMode) var presentationMode
    let title: String
    let kind: String
    let slug: String
    @State private var items: [Item] = []
    @State private var nextPage: Int? = 1
    @State private var loading = false
    @State private var error: String? = nil
    @State private var generation = 0
    private var dark: Bool { appearance.value.dark }
    var body: some View {
        VStack(spacing: 0) {
            DeepBackHeader(title: title, dark: dark)
            ScrollView {
            VStack(spacing: 0) {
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
                } else if items.isEmpty {
                    Text("这个标签下暂无作品")
                        .font(.system(size: 13)).foregroundColor(T.muted(dark))
                        .padding(.top, 60)
                } else {
                    WallGrid(items: items) { Task { await loadMore() } }
                    if loading {
                        ProgressView().tint(T.muted(dark))
                            .padding(.vertical, 12)
                    } else if error != nil {
                        Button { Task { await loadMore() } } label: {
                            Text("加载失败，点击重试")
                                .font(.system(size: 13))
                                .padding(.horizontal, 16).frame(height: 38)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain).foregroundColor(T.accent2)
                        .padding(.vertical, 12)
                    } else if nextPage == nil {
                        Text("已经到底了").font(.system(size: 11))
                            .foregroundColor(T.muted(dark))
                            .padding(.vertical, 12)
                    }
                }
            }
            .padding(.top, 12)
            .padding(.bottom, 20)
            }
        }
        .background(T.bg(dark))
        .background(InteractivePopEnabler())
        .edgeSwipeBack(source: "更多列表") {
            presentationMode.wrappedValue.dismiss()
        }
        .navigationTitle(title)
        .navigationBarHidden(true)
        .task { if items.isEmpty { await reload() } }
        .onChange(of: app.sourceEpoch) { _ in
            // 列表页打开时切源/切模式：旧源列表全清重拉，不残留不追加
            items = []
            Task { await reload() }
        }
    }
    private func reload() async {
        generation += 1
        nextPage = 1
        error = nil
        await load(page: 1, gen: generation)
    }
    private func loadMore() async {
        guard !loading, let next = nextPage, next > 1 else { return }
        await load(page: next, gen: generation)
    }
    private func load(page: Int, gen: Int) async {
        let epoch = app.sourceEpoch
        loading = true
        do {
            let result = try await app.wallPage(kind: kind, slug: slug,
                                                page: page)
            guard gen == generation, epoch == app.sourceEpoch else { return }
            if page == 1 {
                items = result.items
            } else {
                var seen = Set(items.map { $0.id })
                for it in result.items where seen.insert(it.id).inserted {
                    items.append(it)
                }
            }
            nextPage = result.next
            error = nil
        } catch let e {
            guard gen == generation, epoch == app.sourceEpoch else { return }
            error = e.localizedDescription
        }
        if gen == generation { loading = false }
    }
}

// MARK: 全部类型（安卓 tags 页：页内标题+计数+说明，短剧/漫剧两组
// 4 列胶囊网格；返回靠侧滑）
struct TagsPageView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    @Environment(\.presentationMode) var presentationMode
    @State private var tags: [CategoryTag] = []
    @State private var loaded = false
    private var dark: Bool { appearance.value.dark }
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                DeepBackHeader(title: "全部类型", dark: dark)
                    .padding(.horizontal, -12)
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text("全部类型").font(.system(size: 22, weight: .bold))
                        .foregroundColor(T.text(dark))
                    Text("\(tags.count) 个大类")
                        .font(.system(size: 12))
                        .foregroundColor(T.muted(dark))
                }
                Text("按短剧、漫剧大类，发现相关作品")
                    .font(.system(size: 12)).foregroundColor(T.muted(dark))
                ForEach([("short", "短剧类型"), ("comic", "漫剧类型")],
                        id: \.0) { group, name in
                    let rows = tags.filter { $0.group == group }
                    if !rows.isEmpty {
                        Text(name).font(.system(size: 17, weight: .bold))
                            .foregroundColor(T.text(dark))
                        LazyVGrid(
                            columns: Array(
                                repeating: GridItem(.flexible(), spacing: 8),
                                count: 4),
                            spacing: 8) {
                            ForEach(rows) { tag in
                                NavigationLink(destination: ListPageView(
                                    title: tag.name, kind: "genre",
                                    slug: tag.slug)) {
                                    Text(tag.name).font(.system(size: 12))
                                        .foregroundColor(T.text(dark))
                                        .lineLimit(1)
                                        .minimumScaleFactor(0.8)
                                        .frame(maxWidth: .infinity)
                                        .frame(minHeight: 43)
                                        .background(T.surface(dark))
                                        .clipShape(RoundedRectangle(
                                            cornerRadius: 22))
                                        .overlay(RoundedRectangle(
                                            cornerRadius: 22)
                                            .stroke(T.line(dark), lineWidth: 1))
                                        .contentShape(Rectangle())
                                }.buttonStyle(.plain)
                            }
                        }
                    }
                }
                if tags.isEmpty && !loaded {
                    ProgressView().tint(T.muted(dark))
                        .frame(maxWidth: .infinity).padding(.top, 40)
                } else if tags.isEmpty {
                    VStack(spacing: 10) {
                        Text("标签暂时无法加载")
                            .font(.system(size: 13))
                            .foregroundColor(T.muted(dark))
                        Button { Task { await load() } } label: {
                            Text("重试").padding(.horizontal, 16)
                                .frame(height: 36)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain).foregroundColor(T.accent2)
                    }
                    .frame(maxWidth: .infinity).padding(.top, 40)
                }
            }.padding(18)
        }
        .background(T.bg(dark))
        .background(InteractivePopEnabler())
        .edgeSwipeBack(source: "全部类型") {
            presentationMode.wrappedValue.dismiss()
        }
        .navigationTitle("全部类型")
        .navigationBarHidden(true)
        .task { if tags.isEmpty { await load() } }
    }
    private func load() async {
        loaded = false
        tags = await app.tags()
        loaded = true
    }
}
