import SwiftUI

// Veyra iOS 原生版（自签侧载）
// SwiftUI 原生界面 + AVPlayer 原生播放，数据走自建后端 HTTP 接口
// （与 WebUI 同口径，取流固定后端转发）。未签名通用 IPA：任何人用
// 自己的 Apple ID 经 AltStore/SideStore 自签安装，包内不含任何密钥。

final class AppDelegate: NSObject, UIApplicationDelegate {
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
