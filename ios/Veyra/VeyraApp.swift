import SwiftUI

// Veyra iOS 原生版（自签侧载）
// SwiftUI 原生界面 + AVPlayer 原生播放，数据走自建后端 HTTP 接口
// （与 WebUI 同口径，取流固定后端转发）。未签名通用 IPA：任何人用
// 自己的 Apple ID 经 AltStore/SideStore 自签安装，包内不含任何密钥。

/// 方向锁（播放页全屏用）：AppDelegate 的 supportedInterfaceOrientationsFor
/// 读这里的 mask。默认集与 Info.plist 一致（iPhone 竖屏+双横屏、
/// iPad 抄安卓 Pad 恒横屏双向）；
/// 全屏横屏视频锁 .landscape、退出锁 .portrait 请求转回后交还默认集。
/// 只改 mask 不会自己旋转，必须配合 requestGeometryUpdate（iOS 16+）；
/// iOS 15 走旧 setValue orientation 兜底（新系统上该私有法已无效，
/// 这正是此前全屏钮点了没反应的根因）。
enum OrientationLock {
    static var mask: UIInterfaceOrientationMask = defaultMask
    private static var generation = 0

    static var defaultMask: UIInterfaceOrientationMask {
        // iPad = 安卓 Pad 形态：恒横屏，播放退出/关全屏都不许
        // 把整机带回竖屏（releaseToDefault 交还的也是横屏集）。
        UIDevice.current.userInterfaceIdiom == .pad
            ? .landscape : [.portrait, .landscapeLeft, .landscapeRight]
    }

    private static var activeScene: UIWindowScene? {
        let scenes = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
        return scenes.first { $0.activationState == .foregroundActive }
            ?? scenes.first
    }

    /// 锁到 mask 并请求窗口转过去（全屏进横屏 / 退出回竖屏）。
    /// 273 实测退出全屏点了没反应：只调 requestGeometryUpdate 不够——
    /// 系统可能因根 VC 未刷新 supportedInterfaceOrientations 而拒绝
    /// （errorHandler 此前没接，拒绝被静默吞掉），且 0.6s 后就把 mask
    /// 交还默认集（含横屏），旋转还没落定系统就没理由再转回竖屏。
    /// 这里：先通知根 VC 刷新方向集，请求被拒时重试一次；交还默认集
    /// 改为等窗口真的回到竖屏再交还（见 releaseToDefault）。
    static func request(_ mask: UIInterfaceOrientationMask) {
        generation += 1
        self.mask = mask
        apply(mask, retry: true)
    }

    private static func apply(_ mask: UIInterfaceOrientationMask,
                              retry: Bool) {
        if #available(iOS 16.0, *) {
            guard let scene = activeScene else { return }
            scene.keyWindow?.rootViewController?
                .setNeedsUpdateOfSupportedInterfaceOrientations()
            scene.requestGeometryUpdate(
                .iOS(interfaceOrientations: mask)) { _ in
                // 被拒（方向集未刷新/转场中）：延一帧刷新后重试一次
                guard retry else { return }
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                    if self.mask == mask { apply(mask, retry: false) }
                }
            }
        } else {
            let target: UIInterfaceOrientation =
                mask == .landscape ? .landscapeRight : .portrait
            UIDevice.current.setValue(target.rawValue, forKey: "orientation")
            UIViewController.attemptRotationToDeviceOrientation()
        }
    }

    /// 交还默认方向集（安卓退出全屏的 UNSPECIFIED）；after>0 表示
    /// 「正在请求转回竖屏」：轮询窗口方向，真的竖屏了才交还，
    /// 最多等约 3s 兜底；期间有新 request 则作废本次交还。
    static func releaseToDefault(after delay: TimeInterval = 0) {
        generation += 1
        let token = generation
        if delay <= 0 {
            mask = defaultMask
            return
        }
        func poll(_ left: Int) {
            guard generation == token else { return }
            if UIDevice.current.userInterfaceIdiom == .pad {
                mask = defaultMask
                return
            }
            let portrait = activeScene?.interfaceOrientation.isPortrait
                ?? (UIScreen.main.bounds.height
                    >= UIScreen.main.bounds.width)
            if portrait || left <= 0 {
                mask = defaultMask
                return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                poll(left - 1)
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
            poll(10)
        }
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication,
                     supportedInterfaceOrientationsFor window: UIWindow?)
        -> UIInterfaceOrientationMask {
        OrientationLock.mask
    }

    func application(_ application: UIApplication,
                     handleEventsForBackgroundURLSession identifier: String,
                     completionHandler: @escaping () -> Void) {
        DownloadRemoteCenter.handleBackgroundSessionEvents(
            identifier: identifier, completionHandler: completionHandler)
    }
}

@main
struct VeyraApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) var appDelegate
    @StateObject private var app = AppState()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView().environmentObject(app)
        }
        .onChange(of: scenePhase) { phase in
            // 回前台本地核对预约（排期刷新/到点提醒，6h 节流在内）
            if phase == .active {
                Task { await app.onForeground() }
            }
        }
    }
}
