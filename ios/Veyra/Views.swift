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
        .background(GestureArbiterInstaller())
        .preferredColorScheme(appearance.value.dark ? .dark : .light)
        .animation(appearance.value.motion ? .easeOut(duration: 0.22) : nil,
                   value: app.toast)
        .veyraUpdatePrompt(app: app, appearance: appearance)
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
                .environmentObject(app)
                .environmentObject(appearance)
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
// 3) window 级横滑驱动只在 shouldBegin 门控，深页触摸照样进
//    驱动并取消点按（294 起 PagerEngine shouldReceive 前置门控）。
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
        if deep {
            EdgePopHandler.shared.noteSystemPopBegan(
                nav: nav(for: gestureRecognizer))
        }
        return deep
    }
    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldRecognizeSimultaneouslyWith
                           other: UIGestureRecognizer) -> Bool {
        // 与深页滚动/横滚同时识别，边缘 pop 不被子视图手势取消；
        // 与 window 横滑驱动不同时（它本就不收边缘触摸，双保险）
        other.name != "veyra.gesture"
    }
}

/// 侧滑返回共享常量（289）：边缘区/阈值全端一处定义，window
/// pan、EdgeSwipeBack、播放手势层排除区、整页横滑驱动共用。
/// 289 阈值下调：无跟手位移时 48pt 松手才触发体感=没反应，
/// 改 36pt 提交 / 24pt 快甩（与安卓边缘返回提交量级一致）。
enum EdgeBackMetrics {
    static let edgeWidth: CGFloat = 38
    static let commitDX: CGFloat = 30
    static let flickDX: CGFloat = 20
    static let flickVX: CGFloat = 380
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
final class EdgePopHandler: NSObject {
    static let shared = EdgePopHandler()
    private var lastClaimAt: Date = .distantPast
    private var lastEvent = "无"
    private weak var installedWindow: UIWindow?
    private var systemPopBeganAt: Date? = nil
    private var systemPopSummary = "系统pop未评估"
    private var lastSystemPopSig = ""

    private var systemPopInFlight = false
    func noteSystemPopBegan(nav: UINavigationController?) {
        systemPopBeganAt = Date()
        systemPopInFlight = true
        note("系统interactivePop began，自带机制本触摸让行")
        // 303：转场一结束/取消就清让行门。旧版固定让行 0.7s，
        // 系统 pop 被取消（滑一半收回）后立刻重试侧滑/点返回
        // 全被吞，体感时灵时不灵；同触摸双退另有去重兜底。
        if let coordinator = nav?.transitionCoordinator {
            coordinator.notifyWhenInteractionChanges { [weak self] ctx in
                guard let self else { return }
                self.systemPopInFlight = false
                self.systemPopBeganAt = nil
                self.note("系统interactivePop "
                    + (ctx.isCancelled ? "已取消" : "已完成")
                    + "，让行门清除")
            }
        } else {
            // 无转场协调器（began 后被判死）：0.35s 后自动清门
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
                [weak self] in
                self?.systemPopInFlight = false
                self?.systemPopBeganAt = nil
            }
        }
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
        // 305：系统双 pop 恒关，只留自带双侧边缘+中央 goBack
        // 单一机制。iOS 26 content pop 在内容区任意右滑都会
        // began 并取消点按，与 window pan/返回钮抢同一触摸，
        // 取消后让行门又吞自带侧滑——详情返回时灵时不灵的
        // 主竞态。allow 参数保留兼容调用方，不再启用系统手势。
        _ = allow
        let enabled = false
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
        // install/update 高频调用：状态签名去重
        let sig = source + "|" + systemPopSummary + "|allow=\(allow)"
        if sig != lastSystemPopSig {
            lastSystemPopSig = sig
        }
    }

    /// 防双退门：0.4s 内只放行一次逐层退（转场本身约 0.35s，
    /// 连滑退两层不受影响的下限即此；双机制同触摸必被拦一）。
    /// 系统 pop 已 began 的 0.7s 内自带机制让行（301：旧 1.5s
    /// 太长——系统 pop began 后被取消/判死，接下来 1.5 秒内
    /// 自带侧滑全被让行门吞掉，体感时灵时不灵；同触摸双退
    /// 还有 0.4s 防双退+转场检查兜底）。
    func claimBack(source: String) -> Bool {
        // 303：防双退 0.4s→0.18s。0.4s 会吞连退第二下（关面板
        // 后立刻再滑退页、详情连退两层），转场中排队见 goBack。
        guard Date().timeIntervalSince(lastClaimAt) > 0.18 else {
            note("逐层退去重 来源=\(source) failed 原因=0.18s防双退")
            return false
        }
        lastClaimAt = Date()
        return true
    }


    // MARK: 中央返回（303，Gy 诊断实证后重构）
    // 实证（19:36 日志）：系统 pop 后栈深=1，详情返回钮连点 8 次
    // dismiss 全无退。详情在刷剧 cover 的 NavigationView 里是栈
    // 根（栈深 1），presentationMode.dismiss() 在导航栈根是
    // no-op（SwiftUI 把它绑到导航上下文，根页无可 pop 就吞掉），
    // 旧版详情钮/侧滑层动作全靠它，cover 根详情必 trapped；
    // 主栈详情转场中点 dismiss 同样被 UIKit 吞且无重试。
    // 修法：返回一律走本中央口，按真实 UIKit 层级决策——
    // 栈深>1 直接 pop（转场中排队、转场完补 pop，不吞连退）；
    // 栈根且有 onClose（cover/sheet 呈现方注入）走状态关闭；
    // 栈根无 onClose 但在 presented 层里，UIKit 直接关该层兜底；
    // 都没有（SwiftUI isActive 链接脱节的孤儿页）发通知清链接
    // 状态。
    private var lastGoBackAt: Date = .distantPast
    private var lastGoBackSource = ""
    private var pendingPops = 0
    private var popRetryScheduled = false

    /// 最上层 presented 子树里找导航栈（BFS 子 VC，取栈最深者；
    /// 遮罩下底层栈不在子树内，绝不误退底层）。
    private func topNav(in topmost: UIViewController?)
        -> UINavigationController? {
        guard let topmost else { return nil }
        var best: UINavigationController? = nil
        var queue: [UIViewController] = [topmost]
        while !queue.isEmpty {
            let vc = queue.removeFirst()
            if let nav = vc as? UINavigationController,
               nav.viewIfLoaded?.window != nil {
                if best == nil
                    || nav.viewControllers.count
                        > best!.viewControllers.count {
                    best = nav
                }
            }
            queue.append(contentsOf: vc.children)
        }
        return best
    }

    func goBack(source: String, onClose: (() -> Void)? = nil,
                dismiss: (() -> Void)? = nil) {
        // 同源同触摸双触发去重；异源连退（播放退出紧接详情
        // 返回）不吞（306）。
        let now = Date()
        guard !(source == lastGoBackSource
                && now.timeIntervalSince(lastGoBackAt) <= 0.15) else {
            note("中央返回去重 来源=\(source) 同触摸双触发")
            return
        }
        lastGoBackAt = now
        lastGoBackSource = source
        let window = installedWindow
            ?? UIApplication.shared.connectedScenes
                .compactMap { ($0 as? UIWindowScene)?.keyWindow }
                .first
        let chain = presentedChain(in: window)
        let topmost = chain.last
        let nav = topNav(in: topmost)
        let depth = nav?.viewControllers.count ?? 0
        let head = "中央返回 来源=\(source) presented层数="
            + "\(max(0, chain.count - 1)) 栈深=\(depth) "
            + "topVC=\(shortName(nav?.topViewController ?? topmost)) "
            + "onClose=\(onClose == nil ? "无" : "有") "
            + "dismiss=\(dismiss == nil ? "无" : "有") "
        if let nav, depth > 1 {
            // 306：走调用方 presentationMode.dismiss（SwiftUI
            // 通道同步 isActive）；原始 pop 绕过状态机，联想/
            // 演员/继续观看入口转场中一次 body 更新即 re-push
            // 详情，连点连退不掉。dismiss 被吞则复核兜底 pop。
            if let dismiss {
                note(head + "决策=调用方dismiss退一层")
                let topBefore = nav.topViewController
                dismiss()
                verifyPopped(source: source, nav: nav,
                             topBefore: topBefore)
            } else {
                note(head + "决策=pop一层(无dismiss)")
                popOrQueue(nav: nav, source: source)
            }
            return
        }
        if let onClose {
            note(head + "决策=onClose关本层")
            onClose()
            verifyDismissed(source: source, topmost: topmost)
            return
        }
        if chain.count > 1, let topmost {
            if let dismiss {
                note(head + "决策=调用方dismiss关presented层")
                dismiss()
                verifyDismissed(source: source, topmost: topmost)
            } else {
                note(head + "决策=UIKit关presented层兜底")
                topmost.dismiss(animated: true)
            }
            return
        }
        note(head + "决策=无栈无presented，清isActive链接孤儿")
        NotificationCenter.default.post(
            name: .veyraForceClearNavLinks, object: nil)
    }

    /// dismiss 后复核：栈顶仍是同一页=dismiss 被吞，补原始 pop
    private func verifyPopped(source: String,
                              nav: UINavigationController,
                              topBefore: UIViewController?) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
            [weak self, weak nav, weak topBefore] in
            guard let self, let nav, let topBefore,
                  nav.topViewController === topBefore,
                  nav.viewControllers.count > 1 else { return }
            self.note("中央返回复核未退 来源=\(source) 兜底pop")
            self.popOrQueue(nav: nav, source: source + "复核")
        }
    }
    /// onClose/dismiss 关 presented 后复核：层还在=状态脱节，
    /// UIKit 直接关兜底，不连点同一种 no-op
    private func verifyDismissed(source: String,
                                 topmost: UIViewController?) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
            [weak self, weak topmost] in
            guard let self, let topmost,
                  topmost.presentingViewController != nil,
                  topmost.viewIfLoaded?.window != nil else { return }
            self.note("中央返回复核presented未关 来源=\(source) UIKit兜底")
            topmost.dismiss(animated: true)
        }
    }

    /// pop 一层；转场中不吞——排队等转场结束补 pop（连退两层
    /// 第二下在转场中按下也生效），最多排 2 下防误触堆积。
    func popOrQueue(nav: UINavigationController, source: String) {
        if nav.transitionCoordinator == nil {
            if nav.viewControllers.count > 1 {
                nav.popViewController(animated: true)
            }
            return
        }
        guard pendingPops < 2 else {
            note("pop排队已满 来源=\(source) 丢弃")
            return
        }
        pendingPops += 1
        note("转场中pop排队 来源=\(source) 待补=\(pendingPops)")
        schedulePopRetry(nav: nav, attemptsLeft: 25)
    }
    private func schedulePopRetry(nav: UINavigationController,
                                  attemptsLeft: Int) {
        guard !popRetryScheduled else { return }
        popRetryScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
            [weak self, weak nav] in
            guard let self else { return }
            self.popRetryScheduled = false
            guard let nav, self.pendingPops > 0 else {
                self.pendingPops = 0
                return
            }
            if nav.transitionCoordinator != nil {
                // 306：永不在转场中强 pop（UIKit 忽略且意图丢失）
                self.schedulePopRetry(nav: nav,
                                      attemptsLeft: max(attemptsLeft - 1, 1))
                return
            }
            // 转场已完（或超时强行）：逐个补 pop，每 pop 后等
            // 下一转场再补下一个，绝不一次退多层失控。
            self.pendingPops -= 1
            if nav.viewControllers.count > 1 {
                self.note("补pop执行 栈深=\(nav.viewControllers.count) "
                    + "剩余待补=\(self.pendingPops)")
                nav.popViewController(animated: true)
            } else {
                self.note("补pop取消 栈已到根")
                self.pendingPops = 0
            }
            if self.pendingPops > 0 {
                self.schedulePopRetry(nav: nav, attemptsLeft: 25)
            }
        }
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

    private func note(_ msg: String) {
        lastEvent = msg
    }
    private func shortName(_ vc: UIViewController?) -> String {
        guard let vc else { return "无" }
        return String(String(describing: type(of: vc)).prefix(36))
    }

    /// 单一仲裁器 pan 安装/重钉（294：边缘返回与分页共用一个
    /// window pan，一次触摸一个归属）：RootView 与每个 enabler/
    /// 层安装器都调，缺失补挂、重复去重、旧驱动名一并摘除。
    func ensureInstalled(in window: UIWindow?) {
        installedWindow = window
        GestureArbiter.shared.ensureInstalled(in: window)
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
    func isInSubtree(_ vc: UIViewController?,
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
        // 见 Theme AxisLockPanRecognizer 注释）——旧版
        // 松手阈值拿不到真实位移，侧滑返回等于没用。
        let tracked = g as? AxisLockPanRecognizer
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
        // 左上/右上角起手天然带下弧：顶部起手放宽纵向容差，
        // 角落斜滑也算返回（Gy 294：左上角侧滑返回没用）
        let startY = tracked?.startPoint.y ?? 999
        let dyTolerance: CGFloat = startY < 140 ? 44 : 16
        guard abs(t.y) < abs(t.x) + dyTolerance else {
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
            guard claimBack(source: "window-pan-pop") else { return }
            // 303：转场中排队补 pop（旧版 0.45s 一次性延迟 pop
            // 不查身份、转场未完就丢弃，还可能误退下一层）
            note(head + "pop 栈深=\(nav.viewControllers.count) 来源=window-pan")
            popOrQueue(nav: nav, source: "window-pan")
        case .layer(let source, let action):
            guard claimBack(source: "window-pan层[\(source)]") else { return }
            note(head + "触发逐层退 来源=层动作[\(source)]")
            action()
        }
    }

    /// 仲裁器在触摸落下时问一次：本触摸归边缘返回吗。归属即
    /// 锁定；返回 false 表示无返回可退（根页），触摸再交分页
    /// 路由判定——深页/presented 层边缘起手必归返回，分页
    /// 绝不抢。
    func decideEdge(touch: UITouch, window: UIWindow) -> Bool {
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
        // 1) 播放拦截：拦截 VC 须在被摸栈顶页内（306 删绕过口）
        if let ivc = interceptVC, interceptAction != nil,
           navInTop,
           ivc.viewIfLoaded?.window === window,
           isInSubtree(ivc, of: topmost),
           isInSubtree(ivc, of: nav?.topViewController) {
            pending = .intercept
            return true
        }
        // 2) 本层注册动作优先于原始 pop（306）：层动作走调用方
        // dismiss/onClose 同步 SwiftUI isActive；栈深>1 只认
        // 栈顶页内的层，防陈旧层劫持
        layers.removeAll { $0.vc == nil }
        let depth = navInTop ? (nav?.viewControllers.count ?? 0) : 0
        let candidates = layers.filter {
            $0.vc?.viewIfLoaded?.window === window
                && isInSubtree($0.vc, of: topmost)
                && (depth <= 1
                    || isInSubtree($0.vc, of: nav?.topViewController))
        }
        if let layer = candidates.max(by: {
            ancestorDepth($0.vc) < ancestorDepth($1.vc)
        }) {
            pending = .layer(source: layer.source, action: layer.action)
            return true
        }
        // 3) 无层动作深页才原始 pop 兜底
        if navInTop, let nav, nav.viewControllers.count > 1 {
            pending = .pop(nav)
            return true
        }
        // 4) 根页/无层动作：无返回可退，交分页路由（根页边缘
        //    内滑切相邻叶子），绝不退桌面
        return false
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
            guard let vc, vc.view.window != nil else { return }
            EdgePopHandler.shared.ensureInstalled(in: vc.view.window)
            // 303：只许栈顶页的安装器改系统 pop。播放页 body
            // 高频更新（弹幕开关/TimelineView/控件节拍）会排队
            // 一串 async applySystemPop(allow=false)，退回详情
            // 后迟到的那批把详情系统 pop 关掉且无人重开——
            // 「开关弹幕后详情返回失效」的一环。非栈顶直接跳过。
            if let nav = vc.navigationController,
               EdgePopHandler.shared.isInSubtree(
                   vc, of: nav.topViewController) {
                EdgePopHandler.shared.applySystemPop(
                    nav: nav, allow: systemPop, source: source)
            }
        }
    }
    static func dismantleUIViewController(_ vc: VC, coordinator: ()) {
        EdgePopHandler.shared.unregisterLayer(vc)
    }
}

// MARK: 单一手势仲裁器（294）
// 全 app 只有一个 window pan。一次触摸一个归属，触摸落下
// （shouldReceive）即判定并锁定，整段不中途翻转；每条路由
// ended/cancelled/failed 必有出口，路由随即清零回 idle。
// 判定顺序（逻辑闭环，无冲突）：
// 1) 双侧边缘起手且有返回可退（深页 pop/播放拦截/本层动作）
//    → 边缘返回。深页横滑绝不切 tab 抢返回。
// 2) 壳层根页起手在 dock/分段栏 → 拖气泡；hero/顶栏/刷剧钮
//    → 不收（内滚/点按自理）；其余 → 内容横滑切相邻叶子。
// 3) 都不归 → 不收触摸，滚动/点按/深页自身手势照常。
// 纵滚：内容/气泡路由时滚动 pan 等轴判定（横向独占、纵向
// 放行）；边缘返回路由与滚动同时识别、begin 即取消点按。
final class GestureArbiter: NSObject, UIGestureRecognizerDelegate {
    static let shared = GestureArbiter()
    weak var engine: PagerEngine?
    private enum Route {
        case edgeBack
        case pager(PagerRoute)
    }
    private var route: Route? = nil
    private var routeAt: Date = .distantPast

    func ensureInstalled(in window: UIWindow?) {
        guard let window else { return }
        var found: AxisLockPanRecognizer? = nil
        for g in window.gestureRecognizers ?? [] {
            let name = g.name ?? ""
            if name.hasPrefix("veyra.hpan") || name == "veyra.pager"
                || name == "veyra.globalpop" || name == "veyra.edgepop" {
                // 旧四驱动/双机制僵尸 pan 一并摘除
                window.removeGestureRecognizer(g)
            } else if name == "veyra.gesture" {
                if found == nil,
                   let pan = g as? AxisLockPanRecognizer,
                   pan.delegate === self {
                    found = pan
                } else {
                    window.removeGestureRecognizer(g)
                }
            }
        }
        if let found {
            found.onReset = { [weak self, weak found] in
                self?.noteRouteReset(pan: found)
            }
            return
        }
        let pan = AxisLockPanRecognizer(
            target: self, action: #selector(handle(_:)))
        pan.name = "veyra.gesture"
        pan.delegate = self
        pan.cancelsTouchesInView = true
        pan.delaysTouchesBegan = false
        pan.onReset = { [weak self, weak pan] in
            self?.noteRouteReset(pan: pan)
        }
        window.addGestureRecognizer(pan)
    }

    /// 触摸序列结束清路由。
    private func noteRouteReset(pan: AxisLockPanRecognizer?) {
        route = nil
    }

    @objc private func handle(_ g: UIPanGestureRecognizer) {
        guard let route else { return }
        switch route {
        case .edgeBack:
            EdgePopHandler.shared.handle(g)
        case .pager(let pagerRoute):
            engine?.handlePan(g, route: pagerRoute)
        }
        if g.state == .ended || g.state == .cancelled
            || g.state == .failed {
            self.route = nil   // 出口：回 idle，下次触摸重新判定
        }
    }

    func gestureRecognizer(_ g: UIGestureRecognizer,
                           shouldReceive touch: UITouch) -> Bool {
        // 已有触摸在跟踪：第二指不抢归属，判定不中途翻转。
        // 305：路由过期自愈——上一触摸被系统取消/转场吞掉时
        // reset 可能不回调，route 悬空会让之后所有边缘触摸
        // 被拒（时灵时不灵）。超 2 秒视为僵尸清掉。
        if route != nil, Date().timeIntervalSince(routeAt) > 2 {
            route = nil
        }
        guard route == nil else { return false }
        guard let window = g.view as? UIWindow ?? g.view?.window,
              let pan = g as? AxisLockPanRecognizer else { return false }
        // 1) 边缘返回（有返回可退时最高优先，含左上/右上角）
        if EdgePopHandler.shared.decideEdge(touch: touch,
                                            window: window) {
            route = .edgeBack
            routeAt = Date()
            // 301：边缘路由不取消原触摸。返回钮就在边缘区内
            // （x 8–64），pan 一 begin 就 cancelsTouches 把
            // 点按取消，手指稍有漂移、位移又没达侧滑阈值时
            // 按钮与侧滑双双没用（Gy 录屏时灵时不灵）。
            // 不取消后：点按漂移仍触发按钮=返回；真侧滑移出
            // 按钮 bounds 按钮自取消，只走侧滑退一层。
            pan.cancelsTouchesInView = false
            // 边缘轴参：5pt 内滑即 begin；角落斜滑容差放宽，
            // 纵向明显占主导才 fail 放行滚动
            pan.beginDx = 5; pan.beginRatio = 0.7
            pan.failDy = 24; pan.failRatio = 1.6
            return true
        }
        // 2) 分页（仅壳层根页；深页 engine 判定恒 nil）
        if let engine,
           let pagerRoute = engine.decideRoute(
               at: touch.location(in: window), touchView: touch.view) {
            route = .pager(pagerRoute)
            routeAt = Date()
            pan.cancelsTouchesInView = true
            pan.beginDx = 8; pan.beginRatio = 1.1
            pan.failDy = 12; pan.failRatio = 1.0
            return true
        }
        return false
    }
    func gestureRecognizerShouldBegin(
        _ g: UIGestureRecognizer) -> Bool {
        guard route != nil,
              let pan = g as? AxisLockPanRecognizer else { return false }
        return abs(pan.delta.x) > 4
    }
    func gestureRecognizer(
        _ g: UIGestureRecognizer,
        shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
        // 只有分页路由让纵滚等轴判定；边缘返回不扣滚动
        if case .pager = route { return other.view is UIScrollView }
        return false
    }
    func gestureRecognizer(
        _ g: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith
        other: UIGestureRecognizer) -> Bool {
        if other is UIScreenEdgePanGestureRecognizer { return false }
        switch route {
        case .edgeBack:
            // 与滚动/横滚/播放手势层同时识别，边缘返回不被
            // 子视图手势判死；同触摸双退由 claimBack 去重
            return true
        case .pager:
            // 与滚动互斥（轴锁定判横向后独占切页）
            return !(other.view is UIScrollView)
        case nil:
            return false
        }
    }
}

/// 仲裁器根安装器：挂 RootView，登录页起就保证单一 pan 在
/// window 上（登录表单边缘返回靠它），不再等壳层/深页时机。
struct GestureArbiterInstaller: UIViewRepresentable {
    func makeUIView(context: Context) -> UIView {
        let v = UIView()
        v.isUserInteractionEnabled = false
        v.backgroundColor = .clear
        return v
    }
    func updateUIView(_ v: UIView, context: Context) {
        DispatchQueue.main.async { [weak v] in
            GestureArbiter.shared.ensureInstalled(in: v?.window)
        }
    }
}

/// 壳层引擎注册：分页路由只在壳层存续期有效，拆层即注销，
/// 深页/登录页触摸永不进分页路由。
struct PagerEngineRegistration: UIViewRepresentable {
    var engine: PagerEngine
    func makeUIView(context: Context) -> UIView {
        let v = UIView()
        v.isUserInteractionEnabled = false
        v.backgroundColor = .clear
        return v
    }
    func updateUIView(_ v: UIView, context: Context) {
        engine.hostView = v
        GestureArbiter.shared.engine = engine
        DispatchQueue.main.async { [weak v] in
            GestureArbiter.shared.ensureInstalled(in: v?.window)
        }
    }
    static func dismantleUIView(_ v: UIView, coordinator: ()) {
        if GestureArbiter.shared.engine?.hostView === v {
            GestureArbiter.shared.engine = nil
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
            // 303：非栈顶页的 enabler 不许改系统 pop（详情 enabler
            // 在播放页压栈时 update 会把播放页系统 pop 打开，
            // 绕过播放拦截；反之亦然，见 LayerBackInstaller）
            guard EdgePopHandler.shared.isInSubtree(
                self, of: nav.topViewController) else { return }
            // 293：深页启用系统双 pop（edge+content），根页关；
            // 286 恒关已撤，双退靠 claimBack 系统让行门拦。
            // 隐藏栏下 iOS 26 系统手势仍被私有 delegate 判死，
            // 自带双侧手势为主力。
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

// 双侧边缘返回层注册（294 单一仲裁）：本修饰符只把本层逐层
// 退动作注册给 EdgePopHandler，触摸归属由 GestureArbiter 在
// 落下时统一判定（左缘右滑/右缘左滑、全高含左上角、松手逐层
// 退）——不再自带 SwiftUI 拖拽与 window pan 双机制抢同一触摸。
// 深页 action=dismiss（pop 一层）、sheet/cover 根关本层、搜索/
// 登录/刷剧关本层；根页不挂=不退不回桌面。
struct EdgeSwipeBack: ViewModifier {
    var source: String = "sheet"
    var systemPop: Bool = true
    var action: () -> Void
    func body(content: Content) -> some View {
        content.background(LayerBackInstaller(source: source,
                                              systemPop: systemPop,
                                              action: action))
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
// 回车、滚动都应能收）。299 重写，旧病灶（Gy 录屏逐帧：点搜索框
// 7 次 5 次无反应、第二次收键盘后持续不应答、点顶部框外 ≥10 次
// 不收）：
// 1) shouldReceive 以「有框聚焦」为门：聚焦状态一旦与 FocusState
//    脱节（resign 不回写 searchFocused），门恒关、再也收不掉，
//    且脱节的 searchFocused 让下一次点按被当成「已聚焦」吞掉。
//    改恒收：点在可见输入框/整框命中区内除外，其余一律收。
// 2) walk 不查可见性：保活页/已消失 sheet 的隐藏输入框 frame
//    仍能挡收键盘。改只认可见框（祖先链无 hidden/近透明且在窗内）。
// 3) installer 非单例：RootView 重建后旧 coordinator 被回收、
//    window 上留僵尸 recognizer（delegate 弱引用变 nil、target
//    已死），新 installer 见同名 recognizer 又跳过安装。改单例
//    coordinator 永不回收，update 时把已有 recognizer 的
//    delegate/target 重绑到单例并清重复，僵尸自愈。
// 4) dismiss 后发通知回写各 FocusState（搜索/登录），状态与
//    键盘同生共死，不再脱节。
// 整框命中区（搜索 pill / AndroidField）经 KeyboardDismissCenter
// 上报 frame：点框内死区（图标/内边距）是聚焦不是收键盘，
// 收键盘 recognizer 必须让开，否则与整框聚焦手势竞速互吞。
extension Notification.Name {
    static let veyraKeyboardDismissed =
        Notification.Name("veyra.keyboardDismissed")
    /// 中央返回兜底：无栈无 presented 却有深页 UI（isActive
    /// 链接脱节孤儿）时，清各状态驱动链接让孤儿页消失。
    static let veyraForceClearNavLinks =
        Notification.Name("veyra.forceClearNavLinks")
}

final class KeyboardDismissCenter {
    static let shared = KeyboardDismissCenter()
    private var frames: [String: CGRect] = [:]
    func setFrame(_ id: String, _ frame: CGRect) { frames[id] = frame }
    func removeFrame(_ id: String) { frames[id] = nil }
    /// 点在整框命中区内且框内确有可见输入框才让开：深页压栈/
    /// sheet 盖住后旧 frame 仍在登记表里，不能挡住新页收键盘。
    func contains(_ point: CGPoint,
                  visibleFieldCenters: [CGPoint]) -> Bool {
        frames.values.contains { rect in
            rect.contains(point)
                && visibleFieldCenters.contains { rect.contains($0) }
        }
    }
    static func isVisible(_ v: UIView) -> Bool {
        var cur: UIView? = v
        while let c = cur {
            if c.isHidden || c.alpha < 0.01 { return false }
            cur = c.superview
        }
        return v.window != nil
    }
    /// 整框点按聚焦：按上报 frame 找框内可见 UITextField 并
    /// becomeFirstResponder（AndroidField 无自有 FocusState，
    /// 不能与外部 .focused 枚举绑定抢同一输入框）。
    func focusField(id: String) {
        guard let rect = frames[id] else { return }
        let windows = UIApplication.shared.connectedScenes
            .compactMap { ($0 as? UIWindowScene)?.keyWindow }
        for window in windows {
            var found: UITextField? = nil
            func walk(_ v: UIView) {
                if found != nil { return }
                if let field = v as? UITextField, Self.isVisible(field) {
                    let f = field.convert(field.bounds, to: window)
                    if rect.contains(CGPoint(x: f.midX, y: f.midY)) {
                        found = field; return
                    }
                }
                v.subviews.forEach(walk)
            }
            walk(window)
            if let found {
                found.becomeFirstResponder()
                return
            }
        }
    }
}

/// 整框命中区上报：frame 随滚动/布局变化同步，消失即注销，
/// 不留陈旧 frame 挡收键盘。
struct KeyboardDismissExclusion: ViewModifier {
    let id: String
    func body(content: Content) -> some View {
        content.background(GeometryReader { geo in
            Color.clear
                .onAppear {
                    KeyboardDismissCenter.shared
                        .setFrame(id, geo.frame(in: .global))
                }
                .onChange(of: geo.frame(in: .global)) { frame in
                    KeyboardDismissCenter.shared.setFrame(id, frame)
                }
                .onDisappear {
                    KeyboardDismissCenter.shared.removeFrame(id)
                }
        })
    }
}
extension View {
    func keyboardDismissExclusion(id: String) -> some View {
        modifier(KeyboardDismissExclusion(id: id))
    }
}

/// 触摸落下即触发（300，Gy 明确：手触到输入框以外任何部分就收，
/// 不是点按完成才收）。UITapGestureRecognizer 要等抬手才认，
/// 拖动/滚动起手更不会认——键盘赖着不走。子类 touchesBegan
/// 立刻回调，cancelsTouchesInView=false 不挡原触摸（滚动/点按
/// 照常），delegate shouldReceive 仍决定框内让开。
final class TouchDownGestureRecognizer: UIGestureRecognizer {
    override func touchesBegan(_ touches: Set<UITouch>,
                               with event: UIEvent) {
        super.touchesBegan(touches, with: event)
        state = .recognized
    }
    override func touchesMoved(_ touches: Set<UITouch>,
                               with event: UIEvent) {
        super.touchesMoved(touches, with: event)
        if state == .possible { state = .failed }
    }
    override func touchesEnded(_ touches: Set<UITouch>,
                               with event: UIEvent) {
        super.touchesEnded(touches, with: event)
        if state == .possible { state = .failed }
    }
    override func touchesCancelled(_ touches: Set<UITouch>,
                                   with event: UIEvent) {
        super.touchesCancelled(touches, with: event)
        if state == .possible { state = .cancelled }
    }
}

struct KeyboardDismissInstaller: UIViewRepresentable {
    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        static let shared = Coordinator()
        func gestureRecognizer(_ g: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            true
        }
        func gestureRecognizer(_ g: UIGestureRecognizer,
                               shouldReceive touch: UITouch) -> Bool {
            // 恒收：只让开可见输入框本体与整框命中区（点那里是
            // 聚焦/换框），不再以聚焦状态为门——状态脱节时旧门
            // 恒关，键盘收不掉、搜索框也再点不出来。
            guard let window = g.view as? UIWindow ?? g.view?.window
            else { return false }
            let point = touch.location(in: window)
            var insideField = false
            var centers: [CGPoint] = []
            func walk(_ v: UIView) {
                if (v is UITextField || v is UITextView),
                   KeyboardDismissCenter.isVisible(v) {
                    let f = v.convert(v.bounds, to: window)
                    centers.append(CGPoint(x: f.midX, y: f.midY))
                    if f.insetBy(dx: -8, dy: -8).contains(point) {
                        insideField = true
                    }
                }
                v.subviews.forEach(walk)
            }
            walk(window)
            if insideField { return false }
            return !KeyboardDismissCenter.shared.contains(
                point, visibleFieldCenters: centers)
        }
        @objc func dismissKeyboard() {
            UIApplication.shared.sendAction(
                #selector(UIResponder.resignFirstResponder),
                to: nil, from: nil, for: nil)
            // 回写 FocusState：resign 本身不保证同步 SwiftUI
            // 焦点状态，脱节正是「收过一次后搜索框不应答」根因。
            NotificationCenter.default.post(
                name: .veyraKeyboardDismissed, object: nil)
        }
    }
    func makeCoordinator() -> Coordinator { Coordinator.shared }
    func makeUIView(context: Context) -> UIView {
        let v = UIView()
        v.isUserInteractionEnabled = false
        return v
    }
    func updateUIView(_ v: UIView, context: Context) {
        DispatchQueue.main.async {
            guard let window = v.window else { return }
            let existing = (window.gestureRecognizers ?? []).filter {
                $0.name == "veyra.keyboardDismiss"
            }
            if let tap = existing.first as? TouchDownGestureRecognizer {
                // 僵尸自愈：旧 installer 留下的 recognizer 重绑
                // 单例 delegate/target，重复的清掉，只留一个。
                tap.delegate = Coordinator.shared
                tap.removeTarget(nil, action: nil)
                tap.addTarget(Coordinator.shared,
                              action: #selector(Coordinator.dismissKeyboard))
                tap.cancelsTouchesInView = false
                existing.dropFirst().forEach {
                    window.removeGestureRecognizer($0)
                }
                return
            }
            // 旧版 tap recognizer（抬手才认）一律清掉换触摸落下版
            existing.forEach { window.removeGestureRecognizer($0) }
            let tap = TouchDownGestureRecognizer(
                target: Coordinator.shared,
                action: #selector(Coordinator.dismissKeyboard))
            tap.name = "veyra.keyboardDismiss"
            tap.cancelsTouchesInView = false
            tap.delegate = Coordinator.shared
            window.addGestureRecognizer(tap)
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
            if PadLayout.isPad {
                // Pad 登录页（Gy 定版）：横屏左右分栏，左侧扇形
                // 海报 + slogan、右侧登录卡片；整页一屏放下、
                // 禁止上下滑动，扇形缩小不压登录卡。
                HStack(alignment: .center, spacing: 56) {
                    VStack(spacing: 0) {
                        HStack(spacing: 10) {
                            Image("veyra-logo").resizable().scaledToFill()
                                .frame(width: 36, height: 36)
                                .clipShape(RoundedRectangle(cornerRadius: 9))
                                .shadow(color: .black.opacity(0.4),
                                        radius: 6, x: 0, y: 6)
                            Text("veyra 短剧聚合平台")
                                .font(.system(size: 26, weight: .semibold))
                                .foregroundColor(.white)
                        }
                        Text("短剧与漫剧，一处聚合")
                            .font(.system(size: 14))
                            .foregroundColor(T.hex(0x9AA5BB))
                            .padding(.top, 8).padding(.bottom, 28)
                        fanPosters
                            .scaleEffect(1.45)
                            .frame(height: 170)
                        HStack(spacing: 22) {
                            feat("海量短剧", "film")
                            feat("智能聚合", "list.bullet")
                            feat("极速播放", "bolt.fill")
                        }
                        .padding(.top, 18)
                    }
                    .frame(maxWidth: 480)
                    content
                        .padding(.horizontal, 24).padding(.top, 22)
                        .padding(.bottom, 18)
                        .frame(width: 440)
                        .background(T.hex(0xF7F8FA))
                        .clipShape(RoundedRectangle(cornerRadius: 18))
                        .shadow(color: .black.opacity(0.4),
                                radius: 20, x: 0, y: 16)
                }
                .padding(.horizontal, 56)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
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
            .keyboardDismissOnScroll()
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
        // 收键盘回写焦点状态，防 FocusState 与键盘脱节后点框不应答
        .onReceive(NotificationCenter.default.publisher(
            for: .veyraKeyboardDismissed)) { _ in focus = nil }
        .onReceive(NotificationCenter.default.publisher(
            for: UIResponder.keyboardWillHideNotification)) { _ in
            focus = nil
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

// MARK: iPad 壳层共用件（安卓 Pad pad.css）
// 顶栏胶囊玻璃：rgba(8,11,16,.42) + backdrop blur16 saturate130%
// + 1px rgba(255,255,255,.16) 边、圆角全圆；聚焦搜索 .62 底 +
// 青边 rgba(18,184,166,.42)；私密源胶囊金字金边金底 .1。
// SwiftUI 无 backdrop saturate 旋钮：ultraThinMaterial 负责
// 背景模糊，暗色 tint 压到规格不透明度，观感对齐规格值。
struct PadGlass: ViewModifier {
    var strong: Bool = false
    var gold: Bool = false
    var focused: Bool = false
    func body(content: Content) -> some View {
        content
            .background {
                ZStack {
                    Capsule().fill(.ultraThinMaterial)
                    Capsule().fill(gold
                        ? T.accent.opacity(0.10)
                        : Color(red: 8 / 255, green: 11 / 255,
                                blue: 16 / 255)
                            .opacity(strong || focused ? 0.62 : 0.42))
                }
            }
            .overlay(Capsule().stroke(
                focused ? T.accent2.opacity(0.42)
                    : gold ? T.accent.opacity(0.32)
                    : Color.white.opacity(0.16),
                lineWidth: 1))
            .shadow(color: focused ? T.accent2.opacity(0.08) : .clear,
                    radius: 3)
    }
}
extension View {
    func padGlass(strong: Bool = false, gold: Bool = false,
                  focused: Bool = false) -> some View {
        modifier(PadGlass(strong: strong, gold: gold,
                          focused: focused))
    }
    /// 搜索胶囊双形态：Pad 走 padGlass，手机原液态玻璃不动
    @ViewBuilder
    func searchPillGlass(dark: Bool, liquid: Bool,
                         focused: Bool) -> some View {
        if PadLayout.isPad {
            padGlass(focused: focused)
        } else {
            glassPanel(dark: dark, radius: 15, liquid: liquid)
        }
    }
    /// 浮层面板双形态：Pad 深色锚定浮层 rgba(20,26,34,.96)
    /// 圆角16 + 强线边 + 大投影（pad.css source-pop/suggest）；
    /// 手机原玻璃不动。
    @ViewBuilder
    func shellPanel(dark: Bool, liquid: Bool) -> some View {
        if PadLayout.isPad {
            background(Color(red: 20 / 255, green: 26 / 255,
                             blue: 34 / 255).opacity(0.96))
                .clipShape(RoundedRectangle(cornerRadius: 16))
                .overlay(RoundedRectangle(cornerRadius: 16)
                    .stroke(Color.white.opacity(0.14), lineWidth: 1))
                .shadow(color: .black.opacity(0.55),
                        radius: 24, x: 0, y: 18)
        } else {
            glassPanel(dark: dark, radius: 16, liquid: liquid)
        }
    }
    /// 顶栏下拉面板（pad.css #source-pop rgba(20,26,34,.96)
    /// 圆角16 阴影 0 24px 60px；.cat-menu .97 圆角14
    /// 阴影 0 18px 42px；边框 --line-strong 白 .14）
    func padPopPanel(radius: CGFloat, opacity: Double,
                     shadowRadius: CGFloat,
                     shadowY: CGFloat) -> some View {
        background(Color(red: 20 / 255, green: 26 / 255,
                         blue: 34 / 255).opacity(opacity))
            .clipShape(RoundedRectangle(cornerRadius: radius))
            .overlay(RoundedRectangle(cornerRadius: radius)
                .stroke(Color.white.opacity(0.14), lineWidth: 1))
            .shadow(color: .black.opacity(0.55),
                    radius: shadowRadius, x: 0, y: shadowY)
    }
}

/// 顶栏下拉锚点（pad-main anchorPopLeft：面板左缘对齐按钮
/// 左缘、右界不超屏）：源胶囊/分类胶囊把自身 frame 上报
/// 壳层，壳层据此定位浮层。仅 Pad 用，手机不挂。
struct PadAnchorKey: PreferenceKey {
    static var defaultValue: [String: CGRect] = [:]
    static func reduce(value: inout [String: CGRect],
                       nextValue: () -> [String: CGRect]) {
        value.merge(nextValue()) { _, new in new }
    }
}
extension View {
    func padAnchor(_ name: String) -> some View {
        background {
            GeometryReader { geo in
                Color.clear.preference(
                    key: PadAnchorKey.self,
                    value: [name: geo.frame(in: .named("padShell"))])
            }
        }
    }
}

/// 每日壁纸底（pad.css #wallpaper + pad-core loadWallpaper）：
/// dailybing 当日图（按本地日期拼 dated URL，同一天命中
/// CoverCache 秒开、换日自动换图），拉不到退昨天，再退首图，
/// 都没有纯深底 #0e1116；私密模式不借通用取图通道，只用
/// 首图/深底。图 cover + blur6 + saturate1.1 + brightness.55
/// + scale1.06，遮罩渐变 rgba(8,11,16,.5→.42@40%→.58)。
struct PadWallpaper: View {
    var fallbackURLs: [URL] = []
    var useDaily: Bool = true
    private var urls: [URL] {
        var list: [URL] = []
        if useDaily {
            let fmt = DateFormatter()
            fmt.locale = Locale(identifier: "en_US_POSIX")
            fmt.dateFormat = "yyyy-MM-dd"
            for offset in [0, -1] {
                if let day = Calendar.current.date(
                    byAdding: .day, value: offset, to: Date()),
                   let url = URL(string:
                    "https://dailybing.com/api/v1/today/zh-cn/FHD?d="
                    + fmt.string(from: day)) {
                    list.append(url)
                }
            }
        }
        return list + fallbackURLs
    }
    var body: some View {
        GeometryReader { geo in
            ZStack {
                T.hex(0x0E1116)
                if !urls.isEmpty {
                    CachedCoverImage(urls: urls)
                        .frame(width: geo.size.width,
                               height: geo.size.height)
                        .clipped()
                        .blur(radius: 6)
                        .saturation(1.1)
                        .brightness(-0.45)
                        .scaleEffect(1.06)
                }
                LinearGradient(
                    stops: [
                        .init(color: Color(red: 8 / 255,
                                           green: 11 / 255,
                                           blue: 16 / 255)
                            .opacity(0.50), location: 0),
                        .init(color: Color(red: 8 / 255,
                                           green: 11 / 255,
                                           blue: 16 / 255)
                            .opacity(0.42), location: 0.4),
                        .init(color: Color(red: 8 / 255,
                                           green: 11 / 255,
                                           blue: 16 / 255)
                            .opacity(0.58), location: 1),
                    ],
                    startPoint: .top, endPoint: .bottom)
            }
            .frame(width: geo.size.width, height: geo.size.height)
            .clipped()
        }
        .ignoresSafeArea()
        .allowsHitTesting(false)
    }
}

// MARK: 壳层（顶栏 + dock + 页面横滑切换 + 搜索）
// 对齐安卓：底栏页常驻保活（切 tab 不销毁滚动/数据）、整页横滑切 tab
// 但 hero/segmented 等自带横滑区让位（SWIPE_IGNORE）、搜索结果是整页
// 路由（不是浮层）、头像点头像进设置/长按切源下拉。
struct ShellView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    // 扁平叶子分页引擎：只持有引用不订阅，拖动每帧只刷新轨道/
    // dock/chrome 子视图，壳层 body 不跟着重算（见 Theme PagerEngine）
    @State private var engine = PagerEngine()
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
    // 切源（头像长按下拉）：未解锁先验动态码，再 18+ 确认 → intro → 切源
    @State private var unlockTarget: String? = nil
    @State private var unlockCode = ""
    @State private var pendingPrivate: String? = nil
    @State private var tagTarget: TagTarget? = nil
    @State private var suggestTarget: Item? = nil
    // 头像点按/长按判定（见 avatarButton）：长按切源菜单开关与按压计时
    @State private var showSourceMenu = false
    @State private var showCategoryMenu = false
    // Pad 分类下拉（pad-pages catMenuHtml 两维）：形态
    // all/short/comic 决定首页墙池子，catKey/catLabel 是
    // 菜单选中键与胶囊文案（题材/榜单/私密分类覆盖形态，
    // 选形态清题材——桌面语义逐段对应）
    @State private var padHomeShape = "all"
    @State private var padCatKey = "shape:all"
    @State private var padCatLabel = "全部"
    @State private var padGenres: [CategoryTag] = []
    @State private var padPrivateCats: [(id: String, name: String)] = []
    @State private var padAnchors: [String: CGRect] = [:]
    @State private var avatarPressStart: Date? = nil
    @State private var avatarLongFired = false
    struct TagTarget: Identifiable {
        var title: String
        var slug: String // 空 = 全部类型页
        var kind: String = "genre"
        var id: String { kind + "|" + slug + "|" + title }
    }

    private var dark: Bool { appearance.value.dark }
    private var isPrivate: Bool { app.source != "hongguo" }
    private var dockItems: [(icon: String, title: String)] {
        isPrivate
            ? [("house", "首页"), ("person", "我的")]
            : [("house", "首页"), ("film", "剧场"),
               ("sparkles", "漫剧"), ("person", "我的")]
    }
    // 扁平叶子序列（294）：公开 首页/热播/真人/漫剧榜/AI榜/
    // 历史/收藏/预约/下载；私密 首页/历史/收藏/下载
    enum LeafKind {
        case home
        case rank(kind: String, rank: Int)
        case library(String)
    }
    private var leafKinds: [LeafKind] {
        isPrivate
            ? [.home, .library("history"), .library("bookmarks"),
               .library("downloads")]
            : [.home, .rank(kind: "short", rank: 0),
               .rank(kind: "short", rank: 1),
               .rank(kind: "comic", rank: 0),
               .rank(kind: "comic", rank: 1),
               .library("history"), .library("bookmarks"),
               .library("reservations"), .library("downloads")]
    }
    private var pagerLeaves: [PagerLeaf] {
        isPrivate
            ? [PagerLeaf(dock: 0, sub: nil),
               PagerLeaf(dock: 1, sub: 0), PagerLeaf(dock: 1, sub: 1),
               PagerLeaf(dock: 1, sub: 2)]
            : [PagerLeaf(dock: 0, sub: nil),
               PagerLeaf(dock: 1, sub: 0), PagerLeaf(dock: 1, sub: 1),
               PagerLeaf(dock: 2, sub: 0), PagerLeaf(dock: 2, sub: 1),
               PagerLeaf(dock: 3, sub: 0), PagerLeaf(dock: 3, sub: 1),
               PagerLeaf(dock: 3, sub: 2), PagerLeaf(dock: 3, sub: 3)]
    }
    private var pagerEnabled: Bool {
        results == nil && !searchLoading && !searchFocused
            && suggestions.isEmpty
    }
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
                    LeafTrack(engine: engine, kinds: leafKinds,
                              isPrivate: isPrivate,
                              width: geo.size.width,
                              interactive: pagerEnabled,
                              padHomeShape: padHomeShape)
                    GroupChrome(engine: engine, isPrivate: isPrivate,
                                dark: dark,
                                liquid: appearance.value.liquidGlass,
                                width: geo.size.width,
                                interactive: pagerEnabled)
                    if searchLoading || results != nil {
                        searchPage
                    }
                    // 联想层在顶栏之下且自身不盖顶栏区：旧版全屏
                    // 背景盖住顶栏吃点按，点搜索框/扫码只关面板。
                    if suggestVisible {
                        searchOverlay
                    }
                    // iPad 抄安卓 Pad：顶栏只属于首页（搜索态除外，
                    // 搜索框须常驻可改词）、无底栏 dock、无刷剧悬浮
                    // 钮（刷剧进顶栏胶囊）、设置入口是左下孤头像。
                    if PadLayout.isPad { padTopBar } else { topBar }
                    if !PadLayout.isPad && !isPrivate
                        && results == nil && !searchLoading {
                        BingeFabGate(engine: engine) { bingeFab }
                    }
                    // 左下孤头像：首页 + 搜索态（安卓 avatar-dock
                    // 路由含 search），榜单/我的叶子收起
                    if PadLayout.isPad {
                        PadHomeGate(engine: engine) { padAvatarDock }
                    }
                    // 源/分类下拉浮层（pad.css source-pop/cat-menu
                    // 锚定顶栏按钮下，盖海报墙；点外关闭）
                    if PadLayout.isPad
                        && (showSourceMenu || showCategoryMenu) {
                        padDropdownLayer(width: geo.size.width,
                                         height: geo.size.height)
                    }
                    if let alert = app.reservationAlerts.first {
                        reservationBubble(alert)
                    }
                    // dock 贴屏幕底（安卓 bottom:12+safe；当前 safe 区内
                    // 再垫 12 会悬在 home indicator 上方 46pt，像没适配）
                    if !PadLayout.isPad {
                    VStack {
                        Spacer()
                        AndroidDock(
                            dark: dark, items: dockItems,
                            engine: engine,
                            showText: appearance.value.navText,
                            liquid: appearance.value.liquidGlass,
                            safeBottom: geo.safeAreaInsets.bottom)
                    }
                    .ignoresSafeArea(.container, edges: .bottom)
                    }
                    tagLink
                    suggestLink
                }
                .coordinateSpace(name: "padShell")
                .onPreferenceChange(PadAnchorKey.self) {
                    padAnchors = $0
                }
            }
            .background(InteractivePopEnabler())
            .navigationBarHidden(true)
            .background(PagerEngineRegistration(engine: engine))
            .onAppear { syncEngine() }
            .onChange(of: app.source) { _ in syncEngine() }
            .onChange(of: appearance.value.motion) { _ in syncEngine() }
            .onChange(of: pagerEnabled) { _ in syncEngine() }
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
                // 切源/切网络模式：搜索联想与结果全清，不留上一源残留；
                // 叶子序列随源重建回首页（同序列 configure 不重置）
                syncEngine()
                clearSearch()
                // Pad：分类回「全部」、下拉收起，题材/私密分类
                // 按新源重拉（公开题材不混私密分类）
                padHomeShape = "all"
                padCatKey = "shape:all"
                padCatLabel = "全部"
                padPrivateCats = []
                showSourceMenu = false
                showCategoryMenu = false
                Task { await loadPadMenuData() }
            }
            .task {
                if PadLayout.isPad { await loadPadMenuData() }
            }
            .onChange(of: searchFocused) { focused in
                if focused { closePadMenus() }
                if focused && results == nil
                    && !query.trimmingCharacters(in: .whitespaces).isEmpty {
                    onQuery(query)
                }
            }
            // 收键盘（点框外/滚动收）回写 searchFocused：旧版
            // resign 不回写，状态脱节后第二次点搜索框被当成
            // 已聚焦吞掉、持续不应答。
            .onReceive(NotificationCenter.default.publisher(
                for: .veyraKeyboardDismissed)) { _ in
                if searchFocused { searchFocused = false }
            }
            .onReceive(NotificationCenter.default.publisher(
                for: UIResponder.keyboardWillHideNotification)) { _ in
                if searchFocused { searchFocused = false }
            }
            .onReceive(NotificationCenter.default.publisher(
                for: .veyraForceClearNavLinks)) { _ in
                suggestTarget = nil
                tagTarget = nil
            }
        }
        .navigationViewStyle(.stack)
    }

    private func syncEngine() {
        engine.motion = appearance.value.motion
        engine.enabled = pagerEnabled
        engine.configure(leaves: pagerLeaves)
    }

    // 联想点选走状态驱动压栈：旧版 NavigationLink+simultaneous
    // 清空 suggestions，链接随面板一起销毁、点击毫无反应。
    private var suggestLink: some View {
        NavigationLink(
            destination: Group {
                if let item = suggestTarget { DetailView(item: item) }
            },
            isActive: Binding(get: { suggestTarget != nil },
                              set: { if !$0 { suggestTarget = nil } })) {
            EmptyView()
        }
        .hidden()
    }

    private var tagLink: some View {
        NavigationLink(
            destination: Group {
                if let target = tagTarget, target.kind != "tags"
                    && !(target.kind == "genre" && target.slug.isEmpty) {
                    ListPageView(title: target.title, kind: target.kind,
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
        syncEngine()   // 叶子序列重建回首页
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
                .shellPanel(dark: dark,
                            liquid: appearance.value.liquidGlass)
                .padding(.trailing, 12)
            }
            Spacer()
        }
        .padding(.top, 62)
        .task(id: item.id) {
            // 气泡已上屏才 ack 确认（确认制）：展示前不写 notifiedAt
            await app.ackReservationAlert(item)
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
                    avatarButton()
                }
                searchPill
            }
            .pagerRegion("topbar", engine: engine)
            .padding(.horizontal, 18)
            .padding(.top, 7).padding(.bottom, 8)
            Spacer()
        }
    }

    // 搜索胶囊（手机顶栏与 Pad 顶栏共用同一份：整框可点聚焦、
    // 扫码大命中框、收键盘排除区都在里面，Pad 只换外层排布）
    private var searchPill: some View {
            // 整框可点聚焦：旧版 pill 高 43 但 TextField 只有
            // 文字行高，上下/左右内边距/图标区全是死区（点
            // 搜索框 7 次 5 次无反应）。TextField 撑满框高，
            // pill 整块 contentShape+点按聚焦兜住全部死区；
            // 命中区上报收键盘中心，点框内不被收键盘手势吞。
            // 扫码不可见命中框扩到 pill 右段（左邻 9 间距+
            // 原 44+右 13 内边距=66 宽整高），图标位置与
            // 视觉尺寸不变，只是命中矩形变大，不必点准图标。
            HStack(spacing: 0) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: PadLayout.isPad ? 17 : 16))
                    .foregroundColor(T.muted(dark))
                    .padding(.trailing, 9)
                TextField("", text: $query,
                          prompt: Text(PadLayout.isPad ? "搜索剧名，回车" : "搜索剧名")
                              .foregroundColor(T.muted(dark)))
                    .font(.system(size: PadLayout.isPad ? 14 : 13))
                    .foregroundColor(T.text(dark))
                    .autocapitalization(.none).disableAutocorrection(true)
                    .submitLabel(.search)
                    .focused($searchFocused)
                    .onSubmit { Task { await doSearch() } }
                    .onChange(of: query) { q in onQuery(q) }
                    .frame(height: PadLayout.isPad ? 48 : 43)
                    .frame(maxWidth: .infinity)
                if !query.isEmpty {
                    Button { clearSearch() } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundColor(T.muted(dark))
                            .frame(width: 32,
                                   height: PadLayout.isPad ? 32 : 43)
                            .background(PadLayout.isPad
                                        ? Color.white.opacity(0.08)
                                        : Color.clear)
                            .clipShape(Circle())
                            .padding(.horizontal, 9)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                Button {
                    searchFocused = false
                    activeSheet = .scanner
                } label: {
                    // 安卓 search-scan 原图标：四角框+横线 17px accent
                    ScanIcon().stroke(
                        PadLayout.isPad ? T.muted(dark) : T.accent,
                        style: StrokeStyle(
                        lineWidth: 2, lineCap: .round, lineJoin: .round))
                        .frame(width: PadLayout.isPad ? 19 : 17,
                               height: PadLayout.isPad ? 19 : 17)
                        .padding(.leading, 22.5)
                        .frame(width: 66,
                               height: PadLayout.isPad ? 48 : 43,
                               alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("扫码登录")
            }
            .padding(.leading, PadLayout.isPad ? 14 : 13)
            .frame(height: PadLayout.isPad ? 48 : 43)
            // 背景层整框点按：只接子控件没接住的死区点按，
            // 不与扫码/清除钮和输入框自身点按竞速互吞。
            .background(Color.clear
                .contentShape(Rectangle())
                .onTapGesture { searchFocused = true })
            .keyboardDismissExclusion(id: "search-pill")
            .searchPillGlass(dark: dark,
                             liquid: appearance.value.liquidGlass,
                             focused: searchFocused)
    }

    // MARK: iPad 顶栏（安卓 Pad masthead：品牌 + 搜索胶囊 340
    // + 源标签 + 历史图标「我的」+ 「全部」分类胶囊常驻刷剧旁
    // + 刷剧胶囊；高 66、边距 24、胶囊高 48 圆角全圆。只在
    // 首页叶子出现，搜索态常驻；深页/我的/榜单收顶栏靠侧滑）
    private var padTopBar: some View {
        PadTopBarGate(engine: engine,
                      searching: results != nil || searchLoading
                          || searchFocused || suggestVisible) {
            VStack {
                HStack(spacing: 12) {
                    Button {
                        closePadMenus()
                        clearSearch()
                        // goHome 清题材/分类，形态保留
                        if padCatKey.hasPrefix("genre:")
                            || padCatKey.hasPrefix("cat:") {
                            padCatKey = "shape:" + padHomeShape
                            padCatLabel = padHomeShape == "short"
                                ? "短剧" : padHomeShape == "comic"
                                ? "漫剧" : "全部"
                        }
                        engine.selectDock(0)
                    } label: {
                        HStack(spacing: 8) {
                            Image("veyra-logo").resizable().scaledToFill()
                                .frame(width: 26, height: 26)
                                .clipShape(RoundedRectangle(cornerRadius: 8))
                            Text("Veyra")
                                .font(.system(size: 15, weight: .bold))
                                .tracking(0.6)
                                .foregroundColor(T.text(dark))
                                .shadow(color: .black.opacity(0.85),
                                        radius: 3, y: 1)
                        }
                        .frame(height: 48)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .padding(.trailing, 4)
                    .accessibilityLabel("回到首页")
                    searchPill
                        .frame(width: searchFocused ? 430 : 340)
                        .animation(.easeOut(duration: 0.22),
                                   value: searchFocused)
                    padSourceCapsule
                    Button {
                        closePadMenus()
                        engine.selectSub(dock: isPrivate ? 1 : 3, sub: 0)
                    } label: {
                        Image(systemName: "clock.arrow.circlepath")
                            .font(.system(size: 20))
                            .foregroundColor(T.text(dark))
                            .frame(width: 48, height: 48)
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .padGlass()
                    .accessibilityLabel("我的（观看历史、收藏与下载）")
                    // 「全部」常驻刷剧旁（Gy 2026-12-14）：文案随
                    // 当前分类（pad-pages catCurrentLabel），点开
                    // 两维下拉（分类+题材+榜单/私密分类+全部类型），
                    // 面板左缘对齐本按钮（anchorPopLeft）。
                    Button {
                        withAnimation(.easeOut(duration: 0.14)) {
                            showSourceMenu = false
                            showCategoryMenu.toggle()
                        }
                        if showCategoryMenu {
                            Task { await loadPadMenuData() }
                        }
                    } label: {
                        HStack(spacing: 8) {
                            Text(padCatLabel)
                                .font(.system(size: 13.5))
                                .lineLimit(1)
                            Image(systemName: "chevron.down")
                                .font(.system(size: 10))
                                .foregroundColor(T.muted(dark))
                        }
                        .foregroundColor(T.text(dark))
                        .padding(.horizontal, 16).frame(height: 48)
                        .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .padGlass()
                    .padAnchor("category")
                    .accessibilityLabel("选择分类")
                    if !isPrivate {
                        Button {
                            closePadMenus()
                            activeCover = .binge
                        } label: {
                            HStack(spacing: 7) {
                                Image(systemName: "arrow.left.arrow.right")
                                    .font(.system(size: 15,
                                                  weight: .semibold))
                                Text("刷剧")
                                    .font(.system(size: 13.5,
                                                  weight: .semibold))
                            }
                            .foregroundColor(T.text(dark))
                            .padding(.horizontal, 16).frame(height: 48)
                            .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .padGlass()
                        .accessibilityLabel("刷剧模式")
                    }
                    Spacer(minLength: 0)
                }
                .pagerRegion("topbar", engine: engine)
                .padding(.horizontal, 24)
                .padding(.top, 9).padding(.bottom, 9)
                Spacer()
            }
        }
    }

    // 源标签胶囊（安卓 #source-capsule：公开灰字、私密金字金边；
    // 点开切源菜单，切源不在设置里）
    private var padSourceCapsule: some View {
        Button {
            withAnimation(.easeOut(duration: 0.14)) {
                showCategoryMenu = false
                showSourceMenu.toggle()
            }
        } label: {
            HStack(spacing: 7) {
                Circle()
                    .fill(isPrivate ? T.accent : T.muted(dark))
                    .frame(width: 6, height: 6)
                Text(isPrivate
                     ? (app.sites.first { $0.id == app.source }?.name
                        ?? app.source)
                     : "公开 · 红果")
                    .font(.system(size: 13))
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.system(size: 9, weight: .bold))
            }
            .foregroundColor(isPrivate ? T.accent : T.muted(dark))
            .padding(.horizontal, 14).frame(height: 48)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .padGlass(gold: isPrivate)
        .padAnchor("source")
        .accessibilityLabel("切换内容源")
    }

    // MARK: Pad 顶栏下拉（pad-main sourcePopHtml/toggleSourcePop
    // + pad-pages catMenuHtml 逐段移植：锚定按钮左缘、顶栏下
    // 6px、点外关闭、两菜单互斥；pop-in .14s 上移 4px 淡入）
    private func loadPadMenuData() async {
        guard PadLayout.isPad else { return }
        if isPrivate {
            let cats = await app.privateCategories()
            if isPrivate { padPrivateCats = cats }
        } else if padGenres.isEmpty {
            // ensureGenres：tags 接口下发后原地补齐菜单题材
            let tags = await app.tags()
            if !tags.isEmpty { padGenres = tags }
        }
    }
    private func closePadMenus() {
        withAnimation(.easeOut(duration: 0.14)) {
            showSourceMenu = false
            showCategoryMenu = false
        }
    }
    @ViewBuilder
    private func padDropdownLayer(width: CGFloat,
                                  height: CGFloat) -> some View {
        let isSource = showSourceMenu
        let panelW = min(isSource ? PadLayout.sourcePopWidth
                                  : PadLayout.categoryPopWidth,
                         width * 0.92)
        let anchor = padAnchors[isSource ? "source" : "category"]
        // anchorPopLeft：左缘对齐按钮，右界不超屏（留 8）
        let x = min(max(anchor?.minX ?? PadLayout.margin, 8),
                    max(8, width - panelW - 8))
        // top = masthead(66) + 6；锚点底 57 + 下内距 9 + 6
        let y = (anchor?.maxY ?? 57) + 9 + PadLayout.popTopGap
        let maxH = isSource ? height * 0.72
            : min(height * 0.70, height - y - 24)
        ZStack(alignment: .topLeading) {
            VStack(spacing: 0) {
                // 顶栏区不拦截：源/分类胶囊可再点切换/关闭
                Color.clear.frame(height: y)
                    .allowsHitTesting(false)
                Color.clear.contentShape(Rectangle())
                    .onTapGesture { closePadMenus() }
            }
            Group {
                if isSource {
                    padSourcePanel(maxHeight: maxH)
                } else {
                    padCategoryPanel(maxHeight: maxH)
                }
            }
            .frame(width: panelW)
            .offset(x: x, y: y)
            .transition(.opacity
                .combined(with: .offset(y: -4)))
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity,
               alignment: .topLeading)
    }

    // 组头（pad.css .source-group h3/.cat-group h3：11px
    // 字距 .08em muted 600，margin 10px 10px 6px，首组顶 2）
    private func padPopHeader(_ title: String,
                              first: Bool = false) -> some View {
        Text(title)
            .font(.system(size: 11, weight: .semibold))
            .tracking(0.88)
            .foregroundColor(T.muted(dark))
            .padding(.horizontal, 10)
            .padding(.top, first ? 2 : 10)
            .padding(.bottom, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
    // 源行（.source-item：min-height52、padding 8/12、圆角10；
    // 选中青底 rgba(18,184,166,.12) 青字 + 右侧 ✓）
    private func padSourceRow(title: String, subtitle: String,
                              selected: Bool,
                              action: @escaping () -> Void) -> some View {
        Button {
            closePadMenus()
            action()
        } label: {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundColor(selected ? T.accent2
                                                  : T.text(dark))
                        .lineLimit(1)
                    Text(subtitle)
                        .font(.system(size: 12))
                        .foregroundColor(T.muted(dark))
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
                if selected {
                    Text("✓")
                        .font(.system(size: 12, weight: .heavy))
                        .foregroundColor(T.accent2)
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .frame(minHeight: 52)
            .background(selected ? T.accent2.opacity(0.12)
                                 : Color.clear)
            .clipShape(RoundedRectangle(cornerRadius: 10))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
    // 源清单顺序/副标题照安卓实物（黄果 AI 带「换脸」，
    // 本地清单副标题缺此词，面板内按 id 对齐截图文案）
    private var padSourceRows: [(id: String, name: String, sub: String)] {
        let known: [(String, String, String)] = [
            ("huangju", "剧果", "热门 · 最新 · 分类短剧"),
            ("jinguoduanju", "禁果短剧", "推荐 · 分类短剧 · 在线搜索"),
            ("cloudfront", "黄果旧版", "旧 API 剧库 · 分类与搜索"),
            ("huangguoai", "黄果 AI", "AI 短剧 · 漫剧 · 换脸 · 热门榜"),
            ("dsd", "帝果", "帝果剧库 · 分类齐全"),
        ]
        var rows = known.compactMap { item -> (id: String, name: String, sub: String)? in
            guard app.sites.contains(where: { $0.id == item.0 })
            else { return nil }
            return (item.0, item.1, item.2)
        }
        for site in app.sites
        where !known.contains(where: { $0.0 == site.id }) {
            rows.append((site.id, site.name, site.description))
        }
        return rows
    }
    private func padSourcePanel(maxHeight: CGFloat) -> some View {
        let rows = padSourceRows
        // 内容高：内距20+两组头54+行52×(1+私密数)+说明60
        let panelH = min(maxHeight, 186 + CGFloat(rows.count) * 52)
        return ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                padPopHeader("公开", first: true)
                padSourceRow(title: "公开 · 红果",
                             subtitle: "公开内容，不用动态码",
                             selected: !isPrivate) {
                    pickSource("hongguo")
                }
                padPopHeader("私密源")
                if rows.isEmpty {
                    Text("没有可用的私密源")
                        .font(.system(size: 12.5))
                        .foregroundColor(T.muted(dark))
                        .padding(.horizontal, 10)
                        .padding(.top, 12).padding(.bottom, 4)
                } else {
                    ForEach(rows, id: \.0) { row in
                        padSourceRow(title: row.name, subtitle: row.sub,
                                     selected: app.source == row.id) {
                            pickSource(row.id)
                        }
                    }
                }
                // .source-note：12.5px muted 行高1.55
                Text("解锁与年龄确认沿用账号规则；代理在设置「内容与网络」里改。")
                    .font(.system(size: 12.5))
                    .lineSpacing(6)
                    .foregroundColor(T.muted(dark))
                    .padding(.horizontal, 10)
                    .padding(.top, 12).padding(.bottom, 4)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(10)
        }
        .frame(height: panelH)
        .padPopPanel(radius: 16, opacity: 0.96,
                     shadowRadius: 30, shadowY: 24)
    }

    // 分类行（.cat-item：min-height48、13.5px，余同源行）
    private func padCatRow(key: String, label: String,
                           action: @escaping () -> Void) -> some View {
        let selected = padCatKey == key
        return Button {
            closePadMenus()
            action()
        } label: {
            HStack(spacing: 10) {
                Text(label)
                    .font(.system(size: 13.5))
                    .foregroundColor(selected ? T.accent2
                                              : T.text(dark))
                    .lineLimit(1)
                Spacer(minLength: 0)
                if selected {
                    Text("✓")
                        .font(.system(size: 12, weight: .heavy))
                        .foregroundColor(T.accent2)
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .frame(minHeight: 48)
            .background(selected ? T.accent2.opacity(0.12)
                                 : Color.clear)
            .clipShape(RoundedRectangle(cornerRadius: 10))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
    // 题材：tags 下发（短剧组在前、漫剧组在后，行文案带
    // 「短剧 · /漫剧 · 」前缀）；未下发先用安卓
    // publicPopularTags 兜底，接口到了原地换全表
    private var padGenreRows: [(slug: String, name: String, group: String)] {
        if padGenres.isEmpty {
            return [("short:romance", "爱情", "short"),
                    ("short:period", "年代", "short"),
                    ("short:comeback", "逆袭", "short"),
                    ("short:suspense", "悬疑", "short"),
                    ("comic:creative", "脑洞", "comic"),
                    ("comic:fantasy", "玄幻", "comic"),
                    ("comic:apocalypse", "末世", "comic"),
                    ("comic:adventure", "冒险", "comic")]
        }
        let short = padGenres.filter { $0.group != "comic" }
        let comic = padGenres.filter { $0.group == "comic" }
        return (short + comic).map { ($0.slug, $0.name, $0.group) }
    }
    private func pickPadShape(_ shape: String, _ label: String) {
        // data-cat-home/data-cat-shape：选形态清题材/分类，
        // 回首页墙按形态取池（短剧=推荐池、漫剧=漫剧池）
        padHomeShape = shape
        padCatKey = "shape:" + shape
        padCatLabel = label
        clearSearch()
        engine.selectDock(0)
    }
    private func padCategoryPanel(maxHeight: CGFloat) -> some View {
        let genres = padGenreRows
        let cats = padPrivateCats.filter {
            !($0.id.isEmpty && $0.name == "全部")
        }
        let rowCount = isPrivate ? 1 + cats.count + 1
            : 3 + genres.count + 4 + 1
        let headCount = isPrivate ? 1 : 3
        let panelH = min(maxHeight,
                         24 + CGFloat(headCount) * 29
                             + CGFloat(rowCount) * 48)
        return ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                if isPrivate {
                    // 私密：全部 + 当前源分类表（公开分类不混入）
                    padPopHeader("分类", first: true)
                    padCatRow(key: "shape:all", label: "全部") {
                        pickPadShape("all", "全部")
                    }
                    ForEach(cats, id: \.0) { cat in
                        padCatRow(key: "cat:" + cat.id,
                                  label: cat.name) {
                            padCatKey = "cat:" + cat.id
                            padCatLabel = cat.name
                            tagTarget = TagTarget(
                                title: cat.name, slug: cat.id,
                                kind: "private-cat")
                        }
                    }
                } else {
                    padPopHeader("分类", first: true)
                    padCatRow(key: "shape:all", label: "全部") {
                        pickPadShape("all", "全部")
                    }
                    padCatRow(key: "shape:short", label: "短剧") {
                        pickPadShape("short", "短剧")
                    }
                    padCatRow(key: "shape:comic", label: "漫剧") {
                        pickPadShape("comic", "漫剧")
                    }
                    padPopHeader("题材")
                    ForEach(genres, id: \.0) { genre in
                        padCatRow(
                            key: "genre:" + genre.slug,
                            label: (genre.group == "comic"
                                    ? "漫剧 · " : "短剧 · ")
                                + genre.name) {
                            padCatKey = "genre:" + genre.slug
                            padCatLabel = genre.name
                            tagTarget = TagTarget(
                                title: genre.name, slug: genre.slug,
                                kind: "genre")
                        }
                    }
                    padPopHeader("榜单")
                    padCatRow(key: "cat:hot-drama", label: "热播榜") {
                        padCatKey = "cat:hot-drama"
                        padCatLabel = "热播榜"
                        clearSearch()
                        engine.selectSub(dock: 1, sub: 0)
                    }
                    padCatRow(key: "cat:hot-real-drama",
                              label: "真人榜") {
                        padCatKey = "cat:hot-real-drama"
                        padCatLabel = "真人榜"
                        clearSearch()
                        engine.selectSub(dock: 1, sub: 1)
                    }
                    padCatRow(key: "cat:hot-comic-drama",
                              label: "漫剧榜") {
                        padCatKey = "cat:hot-comic-drama"
                        padCatLabel = "漫剧榜"
                        clearSearch()
                        engine.selectSub(dock: 2, sub: 0)
                    }
                    padCatRow(key: "cat:hot-ai-drama", label: "AI榜") {
                        padCatKey = "cat:hot-ai-drama"
                        padCatLabel = "AI榜"
                        clearSearch()
                        engine.selectSub(dock: 2, sub: 1)
                    }
                }
                // .cat-all：上边线 + 全部类型 ›
                Divider().background(Color.white.opacity(0.08))
                    .padding(.top, 6)
                Button {
                    closePadMenus()
                    tagTarget = TagTarget(title: "全部类型",
                                          slug: "", kind: "tags")
                } label: {
                    HStack(spacing: 10) {
                        Text("全部类型")
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundColor(T.text(dark))
                        Spacer(minLength: 0)
                        Text("›")
                            .font(.system(size: 13.5))
                            .foregroundColor(T.text(dark))
                    }
                    .padding(.horizontal, 12).padding(.vertical, 8)
                    .frame(minHeight: 48)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            .padding(8)
        }
        .frame(height: panelH)
        .padPopPanel(radius: 14, opacity: 0.97,
                     shadowRadius: 21, shadowY: 18)
    }

    // 左下孤头像（安卓 .avatar-dock：76px + 金环 + 角色签，
    // 点开设置、长按切源；首页/搜索态出现，深页/我的不显示）
    private var padAvatarDock: some View {
        VStack {
            Spacer()
            HStack {
                avatarButton(pad: true)
                Spacer()
            }
            .padding(.leading, 24).padding(.bottom, 26)
        }
    }

    // 头像整区可点：视觉 38，命中区 52×52 整块（旧版 44 且挂
    // contextMenu，contextMenu 的长按交互会吞/延迟 Button 点按，
    // 表现为点头像时灵时不灵）。改自定义按压判定：短按进设置、
    // 长按 0.45s 弹切源菜单，两者互斥不打架。
    private func avatarButton(pad: Bool = false) -> some View {
        ZStack {
            if pad {
                // pad.css .dock-avatar 渐变底 #2a3442→#3a4658
                Circle().fill(LinearGradient(
                    colors: [T.hex(0x2A3442), T.hex(0x3A4658)],
                    startPoint: .topLeading, endPoint: .bottomTrailing))
            } else {
                Circle().fill(T.hex(0xE5DDCA))
            }
            if let avatar = app.user?.avatar, !avatar.isEmpty,
               let url = URL(string: avatar.hasPrefix("http")
                             ? avatar : app.backend + avatar) {
                CachedCoverImage(url: url)
            } else { avatarFallback }
        }
        .frame(width: pad ? 76 : 38, height: pad ? 76 : 38)
        .clipShape(Circle())
        // Pad 环：白 .14，管理员金 .55（pad.css role-admin）；
        // 手机金环原样。Pad 另带 0 12px 30px 投影。
        .overlay(Circle().stroke(
            pad ? (app.user?.role == "admin"
                   ? T.accent.opacity(0.55)
                   : Color.white.opacity(0.14))
                : T.accent,
            lineWidth: 2).padding(pad ? 0 : -2))
        .shadow(color: pad ? .black.opacity(0.5) : .clear,
                radius: 15, x: 0, y: 6)
        // 角色徽标（安卓 .account-role-badge：头像底部居中压边，
        // 9px 字、底色按角色、1.5px 页面底色描边）
        .overlay(alignment: .bottom) {
            if let user = app.user {
                Text(user.roleText)
                    .font(.system(size: pad ? 11 : 9,
                                  weight: pad && user.role == "admin"
                                      ? .semibold : .regular))
                    .lineLimit(1)
                    .padding(.horizontal, pad ? 10 : 5)
                    .padding(.vertical, pad ? 2 : 3)
                    // Pad 角色签：普通 #141a22 灰字、管理员金底
                    // 深字（pad.css #account-role-badge）；手机原样
                    .background(pad
                        ? (user.role == "admin" ? T.accent
                           : user.role == "vip"
                               ? T.accent.opacity(0.14)
                               : T.hex(0x141A22))
                        : (user.role == "admin" ? T.hex(0xB3332A)
                           : user.role == "vip" ? T.hex(0xC08A2E)
                           : T.hex(0x6B6457)))
                    .foregroundColor(pad
                        ? (user.role == "admin" ? T.hex(0x1A1E26)
                           : user.role == "vip" ? T.accent
                           : T.muted(dark))
                        : .white)
                    .clipShape(RoundedRectangle(
                        cornerRadius: pad ? 8 : 7))
                    .overlay(RoundedRectangle(
                        cornerRadius: pad ? 8 : 7)
                        .stroke(pad && user.role == "admin"
                                ? Color.clear
                                : pad && user.role == "vip"
                                    ? T.accent.opacity(0.34)
                                    : T.bg(dark),
                                lineWidth: pad ? 2 : 1.5))
                    .offset(y: pad ? 9 : 6)
            }
        }
        // Pad 命中框 88 向右上扩：本体左缘/底缘精确贴 24/26
        .frame(width: pad ? 88 : 52, height: pad ? 88 : 52,
               alignment: pad ? .bottomLeading : .center)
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
                            showCategoryMenu = false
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
        // Pad 的切源菜单挂在顶栏源标签上（同一状态双挂会双弹），
        // 头像长按只置状态、由源标签那份呈现；手机挂头像自己。
        .confirmationDialog(
            "切换内容源",
            isPresented: Binding(
                get: { showSourceMenu && !PadLayout.isPad },
                set: { if !$0 { showSourceMenu = false } }),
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
                .pagerRegion("fab", engine: engine)
                .padding(.trailing, 16)
                .padding(.bottom, 64)
            }
        }
    }

    // 搜索结果可见返回（HIG：手势只补充不替代可见导航——旧版搜索
    // 结果只有左缘手势，顶栏头像又藏起，无钮可点就回不去）
    @ViewBuilder
    private var searchBackButton: some View {
        // Pad 无返回钮（侧滑逐层退，搜索层 edgeSwipeBack 已挂）
        if PadLayout.isPad { EmptyView() } else {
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
                        if PadLayout.isPad {
                            // pad renderSearch：wall-head 20px
                            // 「“词” N 部」+ 清除搜索 chip
                            HStack(spacing: 12) {
                                Text("“\(query)” \(shown.count) 部")
                                    .font(.system(size: 20,
                                                  weight: .semibold))
                                    .foregroundColor(T.text(dark))
                                Button { clearSearch() } label: {
                                    Text("清除搜索")
                                        .font(.system(size: 13.5))
                                        .foregroundColor(T.muted(dark))
                                        .padding(.horizontal, 8)
                                        .frame(minHeight: 44)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                Spacer()
                            }
                        } else {
                            Text("搜索结果")
                                .font(.system(size: 26, weight: .bold))
                                .foregroundColor(T.text(dark))
                            Text("\(query) · \(shown.count) 部作品")
                                .font(.system(size: 12))
                                .foregroundColor(T.muted(dark))
                                .padding(.top, 5)
                        }
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 7) {
                                ForEach(isPrivate
                                        ? ["全部", "成人短剧", "成人漫剧",
                                           "AI换脸", "AI魔改"]
                                        : ["全部", "短剧", "漫剧"],
                                        id: \.self) { f in
                                    Button { resultFilter = f } label: {
                                        // Pad filter-row：高40 全圆、
                                        // 选中青底青字（pad.css）；
                                        // 手机金底原样
                                        Text(f).font(.system(
                                                size: PadLayout.isPad
                                                    ? 14 : 12))
                                            .padding(.horizontal,
                                                     PadLayout.isPad
                                                         ? 16 : 12)
                                            .frame(height: PadLayout.isPad
                                                   ? 40 : 32)
                                            .background(
                                                PadLayout.isPad
                                                ? (resultFilter == f
                                                   ? T.accent2
                                                       .opacity(0.14)
                                                   : Color.white
                                                       .opacity(0.04))
                                                : (resultFilter == f
                                                   ? T.accent
                                                   : T.surface(dark)))
                                            .foregroundColor(
                                                PadLayout.isPad
                                                ? (resultFilter == f
                                                   ? T.accent2
                                                   : T.text(dark))
                                                : (resultFilter == f
                                                   ? T.accentInk
                                                   : T.text(dark)))
                                            .clipShape(Capsule())
                                            .overlay(Capsule().stroke(
                                                PadLayout.isPad
                                                && resultFilter == f
                                                ? T.accent2.opacity(0.45)
                                                : T.line(dark),
                                                lineWidth:
                                                    !PadLayout.isPad
                                                    && resultFilter == f
                                                    ? 0 : 1))
                                            .contentShape(Capsule())
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                        .padding(.top, PadLayout.isPad ? 16 : 18)
                        .padding(.bottom, 3)
                        if shown.isEmpty {
                            Text("没有找到匹配的影片")
                                .font(.system(size: 13))
                                .foregroundColor(T.muted(dark))
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 48)
                        } else {
                            WallGrid(items: shown)
                                .padding(.horizontal,
                                         PadLayout.isPad ? -24 : -18)
                                .padding(.top, 15)
                        }
                    }
                    .padding(.horizontal, PadLayout.isPad ? 24 : 17)
                    .padding(.top, PadLayout.isPad ? 84 : 64)
                    .padding(.bottom, PadLayout.isPad ? 92 : 110)
                }
                .keyboardDismissOnScroll()
            }
        }
        // Pad 搜索路由同铺每日壁纸底（pad.css wallpaper 路由
        // 含 search）；手机纯底原样
        .background {
            if PadLayout.isPad {
                PadWallpaper(
                    fallbackURLs: results?.first
                        .map { app.coverURLs($0) } ?? [],
                    useDaily: !isPrivate)
            } else {
                T.bg(dark).ignoresSafeArea()
            }
        }
        .edgeSwipeBack(source: "搜索结果") { clearSearch() }
    }

    // 搜索联想/历史面板（top58 左右18 圆角16 玻璃，300ms 防抖；
    // 无联想/无历史时整块不出现，安卓 hideSearchSuggest 同口径）
    private var searchOverlay: some View {
        // 不盖顶栏：顶部留出顶栏高 58 的透明不吃触摸区，暗幕与
        // 面板只占顶栏以下。旧版全屏暗幕盖住顶栏，联想面板开着
        // 时点搜索框/扫码全被暗幕吃掉只关面板（扫码须点准图标
        // 的另一半根因）。ZStack 里本层亦在 topBar 之下。
        VStack(spacing: 0) {
            Color.clear.frame(height: PadLayout.isPad ? 76 : 58)
                .allowsHitTesting(false)
            ZStack(alignment: .top) {
                Color.black.opacity(0.18)
                    .ignoresSafeArea(.container,
                                     edges: [.horizontal, .bottom])
                    .onTapGesture {
                        searchFocused = false
                        suggestions = []
                    }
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
                            Button {
                                searchFocused = false
                                suggestions = []
                                suggestTarget = item
                            } label: {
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
            .shellPanel(dark: dark,
                        liquid: appearance.value.liquidGlass)
            // Pad 联想面板锚定搜索框下（pad.css left 24+120、
            // 宽 min(480px,92vw)），不拉满横屏整宽
            .frame(maxWidth: PadLayout.isPad ? 480 : .infinity,
                   alignment: .leading)
            .padding(.leading, PadLayout.isPad ? 144 : PadLayout.margin)
            .padding(.trailing, PadLayout.margin)
            .frame(maxWidth: .infinity, alignment: .leading)
            .keyboardDismissOnScroll()
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity,
                   alignment: .top)
        }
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

/// 安卓扫码图标（app.html search-scan svg viewBox24 原样）：
/// 四角框 M4 8V5a1 1 0 0 1 1-1h3 / M16 4h3a1 1 0 0 1 1 1v3 /
/// M20 16v3a1 1 0 0 1-1 1h-3 / M8 20H5a1 1 0 0 1-1-1v-3 + M4 12h16
struct ScanIcon: Shape {
    func path(in rect: CGRect) -> Path {
        let u = rect.width / 24
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: rect.minX + x * u, y: rect.minY + y * u)
        }
        var p = Path()
        p.move(to: pt(4, 8)); p.addLine(to: pt(4, 5))
        p.addQuadCurve(to: pt(5, 4), control: pt(4, 4))
        p.addLine(to: pt(8, 4))
        p.move(to: pt(16, 4)); p.addLine(to: pt(19, 4))
        p.addQuadCurve(to: pt(20, 5), control: pt(20, 4))
        p.addLine(to: pt(20, 8))
        p.move(to: pt(20, 16)); p.addLine(to: pt(20, 19))
        p.addQuadCurve(to: pt(19, 20), control: pt(20, 20))
        p.addLine(to: pt(16, 20))
        p.move(to: pt(8, 20)); p.addLine(to: pt(5, 20))
        p.addQuadCurve(to: pt(4, 19), control: pt(4, 20))
        p.addLine(to: pt(4, 16))
        p.move(to: pt(4, 12)); p.addLine(to: pt(20, 12))
        return p
    }
}

// MARK: 扁平叶子轨道 + 组 chrome（294）
// 全部叶子常驻保活（滚动/数据不销毁），offset 由 engine.pos
// 连续驱动：手指位移实时平移相邻叶子，dock 透镜与子项气泡读
// 同一 pos 派生。拖动每帧只重算本轨道与 chrome/dock（改 offset/
// opacity 渲染属性），各叶子 body 输入不变不重算；非相邻叶子
// opacity 0 不参与合成。页面延伸到顶栏/dock 之下，玻璃才有
// 真实内容可透。
struct LeafTrack: View {
    @ObservedObject var engine: PagerEngine
    var kinds: [ShellView.LeafKind]
    var isPrivate: Bool
    var width: CGFloat
    var interactive: Bool
    var padHomeShape: String = "all"

    var body: some View {
        ZStack {
            ForEach(kinds.indices, id: \.self) { i in
                leaf(i)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .offset(x: CGFloat(Double(i) - engine.pos) * width)
                    .opacity(abs(Double(i) - engine.pos) < 1.01 ? 1 : 0)
                    .allowsHitTesting(interactive
                                      && engine.state == .idle
                                      && i == engine.index)
                    .accessibilityHidden(i != engine.index)
            }
        }
    }

    @ViewBuilder
    private func leaf(_ i: Int) -> some View {
        let locked = engine.state != .idle
        switch kinds[i] {
        case .home:
            HomeView(isActive: engine.index == i, scrollLocked: locked,
                     engine: engine, padHomeShape: padHomeShape)
        case .rank(let kind, let rank):
            RankLeaf(kind: kind, rank: rank,
                     active: abs(Double(i) - engine.pos) < 1.5,
                     scrollLocked: locked)
        case .library(let id):
            LibraryLeaf(id: id, isCurrent: engine.index == i,
                        scrollLocked: locked)
        }
    }
}

/// 组 chrome：剧场/漫剧/我的分段栏钉在组内、跨组时随页面滑入
/// 滑出（offset = 组内钳位 pos 与真实 pos 之差 × 屏宽）。气泡
/// 由 engine.subBubble 派生，拖气泡由引擎 window pan 仲裁
/// （起手在本栏 frame 内），点击走 engine.selectSub 同源动画。
struct GroupChrome: View {
    @ObservedObject var engine: PagerEngine
    var isPrivate: Bool
    var dark: Bool
    var liquid: Bool
    var width: CGFloat
    var interactive: Bool

    var body: some View {
        ZStack(alignment: .top) {
            // iPad 抄安卓 Pad：顶栏只在首页，榜单/我的页分段栏
            // 直接贴顶（边距 24）；我的页无「我的」标题、无管理员
            // 黑条与片单搜索框，只留分段 + 卡片墙，分段名不带
            // 「我的」前缀（私密无预约）。手机形态原样。
            if !isPrivate {
                chrome(dock: 1, titles: ["热播榜", "真人榜"],
                       topPadding: PadLayout.isPad ? 22 : 70, header: nil)
                chrome(dock: 2, titles: ["漫剧榜", "AI榜"],
                       topPadding: PadLayout.isPad ? 22 : 70, header: nil)
            }
            chrome(dock: isPrivate ? 1 : 3,
                   titles: PadLayout.isPad
                       ? (isPrivate
                           ? ["观看历史", "收藏", "下载"]
                           : ["观看历史", "收藏", "预约", "下载"])
                       : (isPrivate
                           ? ["观看历史", "我的收藏", "我的下载"]
                           : ["观看历史", "我的收藏", "我的预约", "我的下载"]),
                   topPadding: PadLayout.isPad ? 22 : 18,
                   header: PadLayout.isPad ? nil : "我的")
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity,
               alignment: .top)
    }

    @ViewBuilder
    private func chrome(dock: Int, titles: [String],
                        topPadding: CGFloat,
                        header: String?) -> some View {
        if let range = engine.groupRange(dock: dock) {
            let clamped = min(max(engine.pos,
                                  Double(range.lowerBound)),
                              Double(range.upperBound))
            let offsetX = CGFloat(clamped - engine.pos) * width
            VStack(spacing: 0) {
                if let header {
                    HStack {
                        Text(header)
                            .font(.system(size: 26, weight: .bold))
                            .foregroundColor(T.text(dark))
                        Spacer()
                    }
                    .padding(.horizontal, 17).padding(.top, 68)
                }
                // Pad 分段栏是桌面 inline-flex（不拉满整宽）：
                // 按每段约 132 宽收短靠左，手机整宽原样。
                HStack(spacing: 0) {
                    SegmentedTabs(dark: dark, titles: titles,
                                  bubblePos: engine.subBubble(dock: dock),
                                  liquid: liquid,
                                  onSelect: {
                                      engine.selectSub(dock: dock, sub: $0)
                                  })
                        .frame(maxWidth: PadLayout.isPad
                               ? CGFloat(titles.count) * 132 : .infinity)
                    if PadLayout.isPad { Spacer(minLength: 0) }
                }
                    .pagerRegion("seg-\(dock)", engine: engine)
                    .padding(.horizontal, PadLayout.isPad ? 24 : 17)
                    .padding(.top, topPadding)
                    .padding(.bottom, header == nil ? 19 : 17)
            }
            .frame(maxWidth: .infinity)
            .background(T.bg(dark))
            .offset(x: offsetX)
            .opacity(abs(offsetX) < width ? 1 : 0)
            .allowsHitTesting(interactive && engine.state == .idle
                              && range.contains(engine.index))
            .accessibilityHidden(!range.contains(engine.index))
        }
    }
}

/// iPad 顶栏/左下头像只属于首页（安卓 masthead/avatar-dock
/// 路由门控）：pos 过半即收，横滑去我的/榜单途中就让位，
/// 不等落定；搜索态顶栏常驻（searching 由壳层传入）。
struct PadTopBarGate<Content: View>: View {
    @ObservedObject var engine: PagerEngine
    var searching: Bool
    @ViewBuilder var content: Content
    var body: some View {
        if searching || engine.pos < 0.5 { content }
    }
}
struct PadHomeGate<Content: View>: View {
    @ObservedObject var engine: PagerEngine
    @ViewBuilder var content: Content
    var body: some View {
        if engine.pos < 0.5 { content }
    }
}

/// 刷剧钮只在首页叶子落定时出现（单独订阅引擎，不拖壳层重绘）
struct BingeFabGate<Content: View>: View {
    @ObservedObject var engine: PagerEngine
    @ViewBuilder var content: Content
    var body: some View {
        if engine.index == 0 && engine.state == .idle {
            content
        }
    }
}

// MARK: 底栏 dock（安卓 #dock 定版参数）
// 高64 圆角22 左右边距14 内距5、按钮高49、图标19+文字10、选中玻璃
// 透镜（白6%底+高光描边、圆角17、高54、左右各内缩4）滑动跟随、按住
// 拖动透镜撑大（左右各扩8/上下溢出）且其它项变淡、松手落位。透镜
// 位置由 engine.pos 派生：内容横滑时透镜同进度跟手，拖 dock 时
// 只有透镜跟手指页面不动、松手吸附后页面滑过去（引擎仲裁起手
// 在 dock frame 内即拖气泡），点击走引擎同源动画落上次子项。
// dock 本体与透镜都是 LiquidGlassBackground（iOS26 glassEffect /
// 低版本满材质+高光描边），下方页面内容延伸到 dock 之下可透可折射。
struct AndroidDock: View {
    var dark: Bool
    var items: [(icon: String, title: String)]
    @ObservedObject var engine: PagerEngine
    var showText: Bool = true
    var liquid: Bool = true
    var safeBottom: CGFloat = 0
    @State private var bounce: Int? = nil

    private var dragging: Bool {
        engine.state == .bubbleDragging
            && engine.bubbleOverride?.bar == .dock
    }

    var body: some View {
        GeometryReader { geo in
            let inner = geo.size.width - 10 // 内距 5x2
            let cell = inner / CGFloat(max(items.count, 1))
            let pos = min(max(engine.dockBubble, 0),
                          Double(items.count - 1))
            let active = min(max(Int(pos.rounded()), 0),
                             items.count - 1)
            ZStack(alignment: .topLeading) {
                // 317：滑动中气泡也要液态玻璃——拖动时 tint 降到
                // 近透明、高光拉满、强制 liquid，让透镜折射透出
                // 底下内容，不是一块实心白胶囊在滑
                LiquidGlassBackground(dark: dark,
                                      radius: dragging ? 22 : 17,
                                      tintOpacity: dragging ? 0.02 : 0.06,
                                      highlight: dragging
                                          ? (dark ? 0.55 : 0.85)
                                          : (dark ? 0.30 : 0.62),
                                      interactive: true,
                                      liquid: dragging ? true : liquid)
                    .frame(width: cell - 8 + (dragging ? 16 : 0),
                           height: 54 + (dragging ? 22 : 0))
                    .offset(x: 5 + CGFloat(pos) * cell + 4
                                - (dragging ? 8 : 0),
                            y: 5 - (dragging ? 12 : 0))
                HStack(spacing: 0) {
                    ForEach(items.indices, id: \.self) { i in
                        Button { tap(i) } label: {
                            VStack(spacing: 3) {
                                Image(systemName: items[i].icon)
                                    .font(.system(
                                        size: 19,
                                        weight: active == i
                                            ? .bold : .regular))
                                    .scaleEffect(bounce == i ? 1.18 : 1)
                                if showText {
                                    Text(items[i].title)
                                        .font(.system(
                                            size: 10,
                                            weight: active == i
                                                ? .bold : .regular))
                                }
                            }
                            .frame(width: cell, height: 49)
                            .foregroundColor(color(active: active == i))
                            .opacity(dragging && active != i ? 0.62 : 1)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(items[i].title)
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
        }
        .frame(height: 64)
        .pagerRegion("dock", engine: engine)
        .padding(.horizontal, 14)
        .padding(.bottom, safeBottom > 0 ? 18 : 12)
    }

    private func tap(_ i: Int) {
        if engine.state == .idle && engine.activeDock == i
            && engine.pos == Double(engine.index) {
            // 点当前项：图标弹一下（回顶需各页 ScrollView 配合，
            // 见报告缺口）
            withAnimation(.spring(response: 0.22,
                                  dampingFraction: 0.45)) {
                bounce = i
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.22) {
                withAnimation { bounce = nil }
            }
        } else {
            engine.selectDock(i)
        }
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
        // 内存封面设总成本上限（原尺寸解码不设限是冷启动 OOM 嫌疑之一，issue #36）
        memory.totalCostLimit = 64 * 1024 * 1024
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
            memory.setObject(image, forKey: url.absoluteString as NSString,
                             cost: Int(image.size.width * image.size.height * 4))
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
                memory.setObject(image, forKey: url.absoluteString as NSString,
                             cost: Int(image.size.width * image.size.height * 4))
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
    @EnvironmentObject var app: AppState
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
    // Pad 角标（pad itemCard）：badge 优先、过长退评分
    private var padBadge: String {
        let badge = item.badge.isEmpty ? item.score : item.badge
        return badge.count > 10 ? item.score : badge
    }
    var body: some View {
        if PadLayout.isPad {
            padCard
        } else {
            phoneCard
        }
    }
    // iPad 抄安卓 Pad film-card：海报 3:4 圆角14 面板底+线边、
    // 左下 11px 角标（rgba(8,11,15,.72) 圆角6）、标题 13.5/600
    // 固定两行高、无信息行（调用方显式给 sub 才显，如历史进度）
    private var padCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            ZStack(alignment: .bottomLeading) {
                LinearGradient(
                    colors: [T.hex(0x1D2530), T.hex(0x151B23)],
                    startPoint: .topLeading, endPoint: .bottomTrailing)
                Text(String(item.title.prefix(1)))
                    .font(.system(size: 30, weight: .semibold))
                    .foregroundColor(T.hex(0x47515F))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                let urls = app.coverURLs(item)
                if !urls.isEmpty { CachedCoverImage(urls: urls) }
                if !padBadge.isEmpty {
                    Text(padBadge)
                        .font(.system(size: 11))
                        .lineLimit(1)
                        .padding(.horizontal, 7).padding(.vertical, 2)
                        .background(Color(red: 8 / 255,
                                          green: 11 / 255,
                                          blue: 15 / 255)
                            .opacity(0.72))
                        .foregroundColor(T.hex(0xDFE5EE))
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                        .padding(8)
                }
            }
            .aspectRatio(3.0 / 4.0, contentMode: .fit)
            .clipShape(RoundedRectangle(cornerRadius: 14))
            .overlay(RoundedRectangle(cornerRadius: 14)
                .stroke(Color.white.opacity(0.08), lineWidth: 1))
            Text(item.title)
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundColor(T.text(true))
                .lineLimit(2)
                .lineSpacing(2.2)
                .multilineTextAlignment(.leading)
                .frame(height: 36.5, alignment: .topLeading)
            if let sub, !sub.isEmpty {
                Text(sub).font(.system(size: 11.5))
                    .foregroundColor(T.muted(true))
                    .lineLimit(1)
                    .padding(.top, -4)
            }
        }
        .contentShape(Rectangle())
    }
    private var phoneCard: some View {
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

// 海报墙：手机三列（安卓 .search-grid 列距9 行距17 边距18）；
// iPad 抄 Pad .wall（auto-fill minmax(170px,1fr) 列距16 行距22
// 边距24，11 吋横屏 6 列、13 吋 7 列，列数随实际宽度算）。
struct WallGrid: View {
    let items: [Item]
    var subOf: (Item) -> String? = { _ in nil }
    var onReachEnd: (() -> Void)? = nil
    var padRowSpacing: CGFloat = 22

    var body: some View {
        // 列数按屏宽算（iPad 已锁全屏横屏、手机恒 3 列）：
        // 不用 GeometryReader——它在 ScrollView 里无内在高度，
        // 会把整面墙压塌；旋转时系统重排会重算 body。
        let cols = PadLayout.wallColumns(
            width: UIScreen.main.bounds.width)
        LazyVGrid(
            columns: Array(
                repeating: GridItem(.flexible(),
                                    spacing: PadLayout.isPad ? 16 : 9),
                count: cols),
            spacing: PadLayout.isPad ? padRowSpacing : 17) {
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
        .padding(.horizontal, PadLayout.margin)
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
        .padding(.horizontal, PadLayout.margin)
        .padding(.bottom, 13)
    }
}

// MARK: 首页（手机：安卓 renderHome hero 轮播 + 圆点 + 继续观看 +
// 双板块 3×2；iPad：安卓 Pad 单面无限墙，见 padHome。私密双
// 板块 = 源站前两个分类，标题/更多按分类走）
struct HomeView: View {
    var isActive: Bool = true
    var scrollLocked: Bool = false   // 横滑中锁纵滚（安卓 overflowY hidden）
    var engine: PagerEngine
    // Pad 分类形态（pad-pages feedItems）：all 交错两池、
    // short 只推荐池、comic 只漫剧池；手机恒 all 不受影响
    var padHomeShape: String = "all"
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
    // Pad 单墙已展开条数（触底/点「加载更多」逐页展开，
    // 数据仍是 reload 的 slides/recommend/newest 交错去重）
    @State private var padVisible = 42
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
        Group {
            if PadLayout.isPad {
                padHome
            } else {
                phoneHome
            }
        }
        .background(resumeLinks)
        .onReceive(NotificationCenter.default.publisher(
            for: .veyraForceClearNavLinks)) { _ in
            resume = nil
            resumeDetail = nil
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
        .onChange(of: padHomeShape) { _ in padVisible = 42 }
    }

    // MARK: iPad 首页（安卓 Pad renderHome：一面无限墙）
    // 无 Banner/hero、无板块标题、无继续观看、无底栏；每日
    // 壁纸底 + 透明悬浮顶栏（壳层）+ 左下孤头像（壳层）。
    // 数据 featured(slides) 在前，推荐/漫剧两池交错，按 id
    // 去重；触底（末行出现）或点「加载更多」逐页展开，
    // 展开完显示「没有更多了」。
    private var padItems: [Item] {
        var seen = Set<String>()
        var out: [Item] = []
        func push(_ item: Item) {
            guard !item.id.isEmpty,
                  seen.insert(item.id).inserted else { return }
            out.append(item)
        }
        // feedItems：私密恒 all；short=featured+推荐池，
        // comic=漫剧池，all=featured+两池交错
        let shape = isPrivate ? "all" : padHomeShape
        if shape == "comic" {
            newest.forEach(push)
            return out
        }
        slides.forEach(push)
        if shape == "short" {
            recommend.forEach(push)
            return out
        }
        for i in 0..<max(recommend.count, newest.count) {
            if i < recommend.count { push(recommend[i]) }
            if i < newest.count { push(newest[i]) }
        }
        return out
    }
    // from = 本帧渲染时的展开数：末行多卡同帧 onAppear 只展开一页，
    // 不连跳（后续卡的 from 已小于当前展开数，直接让行）
    private func padReveal(total: Int, from: Int) {
        guard padVisible <= from, from < total else { return }
        padVisible = min(total, from + 42)
    }
    private var padHome: some View {
        GeometryReader { geo in
            let items = padItems
            let cols = PadLayout.wallColumns(width: geo.size.width)
            ZStack {
                PadWallpaper(
                    fallbackURLs: items.first
                        .map { app.coverURLs($0) } ?? [],
                    useDaily: !isPrivate)
                ScrollView(showsIndicators: false) {
                    VStack(spacing: 0) {
                        if items.isEmpty {
                            padHomeEmpty(height: geo.size.height,
                                         cols: cols)
                        } else {
                            LazyVGrid(
                                columns: Array(
                                    repeating: GridItem(
                                        .flexible(), spacing: 16),
                                    count: cols),
                                spacing: 12) {
                                ForEach(
                                    Array(items.prefix(padVisible)
                                        .enumerated()),
                                    id: \.element.id) { idx, item in
                                    NavigationLink(
                                        destination:
                                            DetailView(item: item)) {
                                        ItemCard(item: item)
                                    }
                                    .buttonStyle(.plain)
                                    .onAppear {
                                        // 触底续页：末行进屏即展开
                                        // 下一页（哨兵提前一屏量级）
                                        if idx >= padVisible - cols {
                                            padReveal(total: items.count, from: padVisible)
                                        }
                                    }
                                }
                            }
                            padWallFooter(total: items.count)
                        }
                    }
                    .padding(.horizontal, 24)
                    // 顶栏 66 + 10 间距，内容从透明顶栏下穿过；
                    // 底部让出左下孤头像（92，pad.css #content）
                    .padding(.top, 76 + geo.safeAreaInsets.top)
                    .padding(.bottom, 92)
                }
                .ignoresSafeArea(.container, edges: .top)
                .scrollLock(scrollLocked)
            }
        }
    }
    @ViewBuilder
    private func padWallFooter(total: Int) -> some View {
        // list-footer：加载更多钮 / 没有更多了
        Group {
            if padVisible < total {
                Button { padReveal(total: total, from: padVisible) } label: {
                    Text("加载更多")
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundColor(T.text(true))
                        .padding(.horizontal, 22)
                        .frame(minHeight: 44)
                        .background(Color.white.opacity(0.05))
                        .clipShape(Capsule())
                        .overlay(Capsule()
                            .stroke(Color.white.opacity(0.08),
                                    lineWidth: 1))
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
            } else {
                Text("没有更多了")
                    .font(.system(size: 12.5))
                    .foregroundColor(T.muted(true))
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 22).padding(.bottom, 4)
    }
    @ViewBuilder
    private func padHomeEmpty(height: CGFloat, cols: Int) -> some View {
        if let error {
            VStack(spacing: 12) {
                Text(error)
                    .font(.system(size: 14))
                    .foregroundColor(T.muted(true))
                    .multilineTextAlignment(.center)
                Button { Task { await reload() } } label: {
                    Text("重试")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundColor(T.hex(0x062621))
                        .padding(.horizontal, 22)
                        .frame(minHeight: 48)
                        .background(T.accent2)
                        .clipShape(RoundedRectangle(cornerRadius: 9))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            .frame(maxWidth: 460)
            .padding(.horizontal, 24).padding(.vertical, 36)
            .background(Color(red: 14 / 255, green: 17 / 255,
                              blue: 22 / 255).opacity(0.45))
            .clipShape(RoundedRectangle(cornerRadius: 16))
            .overlay(RoundedRectangle(cornerRadius: 16)
                .stroke(Color.white.opacity(0.14),
                        style: StrokeStyle(lineWidth: 1,
                                           dash: [5, 4])))
            .frame(maxWidth: .infinity)
            .padding(.top, height * 0.18)
        } else if loading {
            // 骨架墙（pad renderSkeleton：18 格海报+标题线）
            LazyVGrid(
                columns: Array(
                    repeating: GridItem(.flexible(), spacing: 16),
                    count: cols),
                spacing: 12) {
                ForEach(0..<18, id: \.self) { _ in
                    VStack(alignment: .leading, spacing: 8) {
                        RoundedRectangle(cornerRadius: 14)
                            .fill(T.surface(true))
                            .aspectRatio(3.0 / 4.0,
                                         contentMode: .fit)
                        RoundedRectangle(cornerRadius: 6)
                            .fill(T.surface(true))
                            .frame(height: 13)
                            .padding(.trailing, 30)
                    }
                }
            }
            .accessibilityLabel("正在加载内容")
        } else {
            VStack(spacing: 8) {
                Text("没有内容")
                    .font(.system(size: 19, weight: .semibold))
                    .foregroundColor(T.text(true))
                Text("换个分类试试")
                    .font(.system(size: 14))
                    .foregroundColor(T.muted(true))
            }
            .frame(maxWidth: 460)
            .padding(.horizontal, 24).padding(.vertical, 36)
            .background(Color(red: 14 / 255, green: 17 / 255,
                              blue: 22 / 255).opacity(0.45))
            .clipShape(RoundedRectangle(cornerRadius: 16))
            .overlay(RoundedRectangle(cornerRadius: 16)
                .stroke(Color.white.opacity(0.14),
                        style: StrokeStyle(lineWidth: 1,
                                           dash: [5, 4])))
            .frame(maxWidth: .infinity)
            .padding(.top, height * 0.18)
        }
    }

    private var phoneHome: some View {
        GeometryReader { geo in
        ScrollView(showsIndicators: false) {
            VStack(spacing: 0) {
                if !slides.isEmpty { heroCarousel }
                continueSection
                if !recommend.isEmpty {
                    sectionGrid(
                        width: geo.size.width,
                        title: isPrivate
                            ? (privateCats.first?.name ?? "热门推荐")
                            : "真人短剧",
                        items: recommend,
                        moreKind: isPrivate ? "private-cat" : "short",
                        moreSlug: isPrivate
                            ? (privateCats.first?.id ?? "") : "")
                    if !newest.isEmpty {
                        sectionGrid(
                            width: geo.size.width,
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
            // 328：滚动区扩进顶部安全区后初始 padding 补回
            // 安全区高，banner 初始仍在搜索框下方原位；
            // 硬切线由 topScrollFade 抬到时间底部下方约 9px
            // Pad 顶栏高 66 + 10 间距（pad.css #content），
            // 底部让出左下头像（92）；手机原值不动。
            .padding(.top, (PadLayout.isPad ? 76 : 58)
                     + geo.safeAreaInsets.top)
            .padding(.bottom, PadLayout.isPad ? 120 : 110)
        }
        .ignoresSafeArea(.container, edges: .top)
        .scrollLock(scrollLocked)
        .topScrollFade()
        }
        .background(T.bg(dark))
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
                        .font(.system(size: PadLayout.isPad ? 34 : 26,
                                      weight: .bold))
                        .foregroundColor(dark ? T.text(dark) : T.hex(0x272117))
                        .lineLimit(2)
                        .frame(maxWidth: PadLayout.isPad ? 460 : 170,
                               alignment: .leading)
                        .padding(.top, 6).padding(.bottom, 8)
                    // 317：Banner 既要热度也要简介，热度 🔥+数值
                    if !item.heatText.isEmpty {
                        Text("🔥\(item.heatText)")
                            .font(.system(size: 11, weight: .bold))
                            .foregroundColor(dark ? T.hex(0xFFBD43)
                                                  : T.hex(0x9A5B00))
                            .padding(.bottom, 4)
                    }
                    let desc = item.description.isEmpty
                        ? (item.badge.contains("热度") ? "" : item.badge)
                        : item.description
                    if !desc.isEmpty {
                        Text(desc)
                            .font(.system(size: 11))
                            .foregroundColor(dark ? T.hex(0xF0E9DD)
                                                  : T.hex(0x302720))
                            .lineLimit(2)
                            .frame(maxWidth: PadLayout.isPad ? 460 : 170,
                                   alignment: .leading)
                            .padding(.bottom, 17)
                    }
                    // 「立即观看」直接播放（Gy 定版）：按钮独立接点击，
                    // 不触发外层 NavigationLink 进详情；点 banner 其余处进详情。
                    Button {
                        Task { await playFromBanner(item) }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "play.fill")
                                .font(.system(size: 11))
                            Text("立即观看")
                                .font(.system(size: 12, weight: .bold))
                        }
                        .padding(.horizontal, 13).padding(.vertical, 9)
                        .background(T.accent).foregroundColor(T.accentInk)
                        .clipShape(RoundedRectangle(cornerRadius: 9))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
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
            .frame(height: PadLayout.isPad ? 340 : 250)
            .clipShape(RoundedRectangle(cornerRadius: 15))
            .contentShape(RoundedRectangle(cornerRadius: 15))
            .padding(.horizontal, PadLayout.isPad ? 24 : 16)
            .padding(.top, 4)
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
                        .padding(.horizontal, PadLayout.margin)
                    }
                    .buttonStyle(.plain)
                    .disabled(resuming)
                }
                .padding(.top, 18).padding(.bottom, 6)
            }
        }
    }

    /// Banner「立即观看」直接播放：取详情分集后直达播放器
    /// （有观看进度按续播集，否则第 1 集），失败回落详情页。
    private func playFromBanner(_ item: Item) async {
        guard !resuming else { return }
        resuming = true
        let epoch = app.sourceEpoch
        let progress = app.historyItems(app.libSource)
            .first { $0.item.id == item.id }?.progress
        let episode = max(1, progress?.episode ?? 1)
            + ((progress?.completed ?? false) ? 1 : 0)
        do {
            let detail = try await app.detail(item)
            guard epoch == app.sourceEpoch else { resuming = false; return }
            if detail.episodes.contains(where: { $0.number == episode }) {
                resume = ResumeTarget(
                    item: detail.item, episodes: detail.episodes,
                    album: detail.album, episode: episode,
                    resumeSec: (progress?.completed ?? false)
                        ? 0 : (progress?.positionMs ?? 0) / 1000)
            } else {
                resumeDetail = item
            }
        } catch {
            if epoch == app.sourceEpoch { resumeDetail = item }
        }
        resuming = false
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
        padVisible = 42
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
    // .hero-dots 高29 居中，序号在 hero 内右下）。hero 整块内滚
    // （294 默认）：起手在 hero/圆点区只翻 banner，不切叶子。
    private var heroCarousel: some View {
        VStack(spacing: 0) {
            TabView(selection: $heroIndex) {
                ForEach(Array(slides.enumerated()), id: \.element.id) { i, item in
                    heroView(item, index: i).tag(i)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .frame(height: PadLayout.isPad ? 344 : 254)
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
        .pagerRegion("hero", engine: engine)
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
    private func sectionGrid(width: CGFloat, title: String,
                             items: [Item],
                             moreKind: String, moreSlug: String) -> some View {
        // 手机 3×2（5 剧 + 更多）；Pad 按墙列数两行
        // （6 列 = 11 剧 + 更多，13 吋 7 列 = 13 剧 + 更多）
        let cols = PadLayout.wallColumns(width: width)
        return VStack(spacing: 0) {
            SectionHeading(title: title)
            LazyVGrid(
                columns: Array(
                    repeating: GridItem(.flexible(),
                                        spacing: PadLayout.isPad ? 16 : 10),
                    count: cols),
                alignment: .leading,
                spacing: PadLayout.isPad ? 22 : 18) {
                ForEach(items.prefix(cols * 2 - 1)) { item in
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
            .padding(.horizontal, PadLayout.margin)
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
                            .blur(radius: 7)
                            .saturation(1.3)
                            .brightness(-0.02)
                    }
                }
                LinearGradient(
                    colors: [Color.black.opacity(0.03),
                             Color.black.opacity(0.18)],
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

// MARK: 榜单叶子（热播/真人/漫剧榜/AI榜各一叶，294 扁平序列）
// 分段栏由壳层 GroupChrome 钉住派生气泡，本叶只剩瀑布墙滚动；
// 常驻保活（滚动位置/已加载页数不丢），相邻时预取、滑到不转圈。
struct RankLeaf: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    let kind: String // short / comic
    let rank: Int
    var active: Bool = false     // 当前或相邻叶子：触发首拉/预取
    var scrollLocked: Bool = false
    @State private var items: [Item] = []
    @State private var nextPage: Int? = nil  // nil = 未拉/已到底看 loaded
    @State private var loaded = false
    @State private var loading = false
    @State private var error: String? = nil
    @State private var generation = 0

    private var dark: Bool { appearance.value.dark }

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                if let error, items.isEmpty {
                    VStack(spacing: 10) {
                        Text(error).foregroundColor(T.muted(dark))
                            .multilineTextAlignment(.center)
                        Button {
                            Task { await load(page: 1) }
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
                    ProgressView().tint(T.muted(dark))
                        .frame(maxWidth: .infinity).padding(.top, 60)
                } else if items.isEmpty {
                    Text("这个分类下暂无作品")
                        .font(.system(size: 13)).foregroundColor(T.muted(dark))
                        .padding(.top, 60)
                } else {
                    WallGrid(items: items,
                             onReachEnd: { Task { await loadMore() } })
                    if loading {
                        ProgressView().tint(T.muted(dark))
                            .padding(.vertical, 12)
                    } else if error != nil {
                        Button {
                            Task { await loadMore() }
                        } label: {
                            Text("加载失败，点击重试")
                                .font(.system(size: 13))
                                .padding(.horizontal, 16).frame(height: 38)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain).foregroundColor(T.accent2)
                        .padding(.vertical, 12)
                    } else if loaded && nextPage == nil {
                        Text("已经到底了").font(.system(size: 11))
                            .foregroundColor(T.muted(dark))
                            .padding(.vertical, 12)
                    }
                }
            }
            // 顶部让出壳层 chrome（分段栏 top70+高51+下距19），
            // 底部让出 dock 且墙延伸到 dock 之下透玻璃
            // Pad 分段栏贴顶（22+51+下距），无底栏，底部只让头像
            .padding(.top, PadLayout.isPad ? 96 : 140)
            .padding(.bottom, PadLayout.isPad ? 120 : 110)
        }
        .scrollLock(scrollLocked)
        .background(T.bg(dark))
        .task {
            if active && !loaded && !loading { await load(page: 1) }
        }
        .onChange(of: active) { now in
            if now && !loaded && !loading {
                Task { await load(page: 1) }
            }
        }
        .onChange(of: app.sourceEpoch) { _ in
            // 切源全清，不残留一帧；当前/相邻叶立即重拉
            items = []; nextPage = nil; loaded = false; error = nil
            generation += 1
            if active { Task { await load(page: 1) } }
        }
    }

    private func loadMore() async {
        guard !loading, let next = nextPage, next > 1 else { return }
        await load(page: next)
    }
    // 代次守卫：切源时在飞的旧请求回来直接丢弃，不追加、不清新状态
    private func load(page: Int) async {
        let gen = generation
        let epoch = app.sourceEpoch
        loading = true
        do {
            // 真分榜：热播/真人、漫剧/AI 各走自己的榜（本地榜单页）
            let board = kind == "short"
                ? (rank == 0 ? "hot-drama" : "hot-real-drama")
                : (rank == 0 ? "hot-comic-drama" : "hot-ai-drama")
            let result = app.source == "hongguo"
                ? try await app.wallPage(kind: "board", slug: board,
                                         page: page)
                : try await app.wallPage(kind: kind, slug: "",
                                         page: page)
            guard gen == generation, epoch == app.sourceEpoch else {
                loading = false; return
            }
            if page == 1 {
                items = result.items
            } else {
                var seen = Set(items.map { $0.id })
                for it in result.items where seen.insert(it.id).inserted {
                    items.append(it)
                }
            }
            nextPage = result.next
            loaded = true
            error = nil
        } catch let e {
            guard gen == generation, epoch == app.sourceEpoch else {
                loading = false; return
            }
            error = e.localizedDescription
        }
        loading = false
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
            // Pad 无返回钮，靠侧滑逐层退（标题保留）
            if !PadLayout.isPad {
            Button { presentationMode.wrappedValue.dismiss() } label: {
                Image(systemName: "chevron.left")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundColor(T.text(dark))
                    .frame(width: 52, height: 48)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("返回上一页")
            .buttonStyle(.plain)
            }
            Text(title).font(.system(size: 17, weight: .bold))
                .foregroundColor(T.text(dark)).lineLimit(1)
            Spacer()
        }
        .padding(.horizontal, PadLayout.isPad ? 24 : 6)
        .padding(.top, PadLayout.isPad ? 14 : 0)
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
                    WallGrid(items: items, onReachEnd: { Task { await loadMore() } })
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
                                count: PadLayout.isPad ? 8 : 4),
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
            }.padding(PadLayout.margin)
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
