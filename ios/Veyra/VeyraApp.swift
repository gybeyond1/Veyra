import SwiftUI

// Veyra iOS 原生版（自签侧载）
// SwiftUI 原生界面 + AVPlayer 原生播放，数据走自建后端 HTTP 接口
// （与 WebUI 同口径，取流固定后端转发）。未签名通用 IPA：任何人用
// 自己的 Apple ID 经 AltStore/SideStore 自签安装，包内不含任何密钥。

/// 方向锁（播放页全屏用）：AppDelegate 的 supportedInterfaceOrientationsFor
/// 读这里的 mask。默认集与 Info.plist 一致（iPhone 竖屏+双横屏、iPad 全向）；
/// 全屏横屏视频锁 .landscape、退出锁 .portrait 请求转回后交还默认集。
/// 只改 mask 不会自己旋转，必须配合 requestGeometryUpdate（iOS 16+）；
/// iOS 15 走旧 setValue orientation 兜底（新系统上该私有法已无效，
/// 这正是此前全屏钮点了没反应的根因）。
enum OrientationLock {
    static var mask: UIInterfaceOrientationMask = defaultMask
    private static var generation = 0

    static var defaultMask: UIInterfaceOrientationMask {
        UIDevice.current.userInterfaceIdiom == .pad
            ? .all : [.portrait, .landscapeLeft, .landscapeRight]
    }

    /// 锁到 mask 并请求窗口转过去（全屏进横屏 / 退出回竖屏）。
    static func request(_ mask: UIInterfaceOrientationMask) {
        generation += 1
        self.mask = mask
        if #available(iOS 16.0, *) {
            let scenes = UIApplication.shared.connectedScenes
                .compactMap { $0 as? UIWindowScene }
            let scene = scenes.first { $0.activationState == .foregroundActive }
                ?? scenes.first
            scene?.requestGeometryUpdate(.iOS(interfaceOrientations: mask))
        } else {
            let target: UIInterfaceOrientation =
                mask == .landscape ? .landscapeRight : .portrait
            UIDevice.current.setValue(target.rawValue, forKey: "orientation")
            UIViewController.attemptRotationToDeviceOrientation()
        }
    }

    /// 交还默认方向集（安卓退出全屏的 UNSPECIFIED）；after>0 时等旋转
    /// 落定再交还，期间有新 request 则作废本次交还。
    static func releaseToDefault(after delay: TimeInterval = 0) {
        generation += 1
        let token = generation
        if delay <= 0 {
            mask = defaultMask
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
            if generation == token { mask = defaultMask }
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

    var body: some Scene {
        WindowGroup {
            RootView().environmentObject(app)
        }
    }
}
