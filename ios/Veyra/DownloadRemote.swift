import Foundation
import SwiftUI
import Combine
import AVFoundation
import Network
import Security
import UIKit
import Photos

// MARK: - 下载 / 远程投递 / 设备互通 / 更新检查（iOS 原生版扩展）
//
// 本文件只新增、不改现有文件，集成时需要：
// 1. pbxproj 把 DownloadRemote.swift 加入 Veyra target 的 Sources。
// 2. 详情页下载：把 DownloadSheet 的「开始下载」换成/并列
// DownloadTargetPickerView(item:episodes:album:)（本机直下 / NAS / 设备 /
// 远程存储 / 本机下完上传，五种目标都在里面）；或直接调用
// DownloadRemoteCenter.shared.enqueueDirect(app:item:episodes:album:)。
// 3. 「我的 → 下载」页并列 OfflineDownloadsView()（本机分集离线包 + 传输任务）；
// 设置页加 RemoteServersView()、DeviceListView()、UpdateCheckView() 三个入口。
// 4. 登录成功后（AppState.afterLogin 或 RootView.task 里）调用
// DeviceLinkCenter.shared.startPolling(app: app) —— 注册本机为 ios 设备 +
// 40 秒心跳/轮询领取下载与投屏指令；退出登录时 stopPolling()。
// 投屏指令到达时 DeviceLinkCenter.shared.pendingCast 非空，集成层观察它
// 并 sheet 呈现 CastReceiverView(command:) 即可（或自行导航到 PlayerView）。
// 5. 更新提示：在 RootView/MainTabView 上加.veyraUpdatePrompt(app: app)
// （启动查一次 /api/app/latest?platform=ios，有新版弹 UpdateCheckView）。
// 6. 后台下载完成唤醒（可选但推荐）：用 @UIApplicationDelegateAdaptor 加一个
// AppDelegate，在 application(_:handleEventsForBackgroundURLSession:completionHandler:)
// 里转调 DownloadRemoteCenter.handleBackgroundSessionEvents(identifier:completionHandler:)。
// 不接也能下（后台会话照常跑），只是 App 被系统挂起时完成回调要等下次打开才处理。
// 7. Info.plist 无需改动：ATS 任意加载、局域网说明、audio 后台模式现有配置已够。
//
//
// - 下载目标形态（server/index.js dispatchDownload）：
// target={kind:"nas"} 后端下；{kind:"device",deviceId} 推指令给设备本地下；
// {kind:"storage",storageId} 远程存储——WebDAV 后端下完直传（mode=nas-upload），
// SMB/FTP 后端够不着、交给添加它的设备中转（mode=relay，指令 payload 带 remote 配置）。
// - 设备接口：POST /api/devices/register（id/name/model/brand/platform/appVersion/
// tasks/remotes，心跳同时上报远程服务器配置）、POST /api/devices/poll {id}
// 返回 commands[{id,type:"download"|"cast",payload}]、POST /api/devices/ack
// {deviceId,id,ok,error}、GET /api/devices、POST /api/devices/rename、
// DELETE /api/devices/:id?code=动态码、POST /api/devices/cast。
// - 远程存储接口：GET/POST/DELETE /api/storages、GET /api/storages/restore（含口令恢复）。
// - 更新接口：GET /api/app/latest?platform=ios&current=x.y.z →
// {version,url(相对路径 /api/app-download/ios/Veyra-iOS-x.y.z.ipa),size,notes,ready}；
// POST /api/update/check?channel=ios 手动触发后端拉包。
// - 取流形态：红果 /api/web/hongguo/stream 后端 ffmpeg 解密后直发 MP4（可直下文件）；
// 私密源 episode 接口返回的 source 可能是 m3u8（走 AVAssetDownload 离线包）或 MP4 直链。
//
//
// - 合并：iOS 无 ffmpeg，本文件不做整剧合并文件；以「分集离线包」替代——
// 每集独立离线文件/离线包，播放器自动连播下一集，观看连贯等价，但没有单个整剧 mp4。
// 要整剧单文件仍走后端 NAS 下载+合并后拉回（现有 pullMergedToLocal 不变）。
// - SMB：iOS 无系统 SMB 库，后端也不能直连 SMB（storages.js 只直传 WebDAV，
// SMB/FTP 必须设备中转）。因此 iOS 本机不能直传 SMB；替代：① 同一台 NAS 开
// WebDAV 用 WebDAV 传；② 把 SMB 配置加在安卓/电脑上，下载目标选该存储，
// 由那台设备中转（本文件的目标选择器支持选后端已登记的 SMB 存储）。
// 为避免后端把 SMB 中转指令推回这台 iPhone，注册心跳不上报 SMB 配置。
// - FTP：用 Network 框架 NWConnection 实现最小被动模式 STOR 流程（明文 FTP）；
// FTPS（显式 AUTH TLS）无法在 NWConnection 上做明文→TLS 升级，未实现，
// 表单里勾了「加密」会明确报错，请改用 WebDAV(HTTPS) 或明文 FTP（局域网）。
// - HLS 离线包（.movpkg）是系统打包的目录，不能当单个 mp4 上传到远程服务器；
// 私密源 m3u8 剧集要传远程请走后端 storage 目标（后端下+合并+传）。
// - 更新：iOS 不能自装 IPA。下载 IPA 后只能分享/保存到「文件」，再经
// AltStore/SideStore 自签重装（7 天续签）。热更新下代码在 iOS 不可行；
// 替代是后端侧更新——私密源解析/站点规则都在后端（/api/sources 网关），
// 后端升级即全端生效，iOS 只需重新拉源列表（UpdateCenter.refreshRemoteConfig）。

// MARK: 通用小工具

enum DRUtil {
/// 剧名/文件名清洗（与安卓 RemoteClient.sanitize 同规则）
static func sanitize(_ raw: String, fallback: String = "download") -> String {
var name = raw.trimmingCharacters(in: .whitespacesAndNewlines)
let bad = CharacterSet(charactersIn: "\\/:*?\"<>|\r\n\t")
name = name.components(separatedBy: bad).joined(separator: "_")
name = name.split(separator: " ").joined(separator: " ")
while name.hasPrefix(".") { name.removeFirst()}
if name.isEmpty { name = fallback}
if name.count > 80 { name = String(name.prefix(80))}
return name
}
static func segments(_ path: String) -> [String] {
path.split(separator: "/").map { $0.trimmingCharacters(in: .whitespaces)}
.filter {!$0.isEmpty && $0 != "."}
}
static func cleanPath(_ raw: String) -> String {
let segs = segments(raw.replacingOccurrences(of: "\\", with: "/"))
return segs.isEmpty ? "" : "/" + segs.joined(separator: "/")
}
static func byteText(_ bytes: Int64) -> String {
ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
}
static func fileSize(_ url: URL) -> Int64 {
var isDir: ObjCBool = false
guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir) else { return 0}
if !isDir.boolValue {
let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
return (attrs?[.size] as? NSNumber)?.int64Value ?? 0
}
var total: Int64 = 0
if let walker = FileManager.default.enumerator(at: url, includingPropertiesForKeys: [.fileSizeKey]) {
for case let file as URL in walker {
total += Int64((try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
}
}
return total
}
/// 语义化版本比较：a > b 返回 1，相等 0，a < b 返回 -1（容忍 v 前缀）
static func compareVersion(_ a: String, _ b: String) -> Int {
func parts(_ s: String) -> [Int] {
var t = s.trimmingCharacters(in: .whitespaces)
if t.hasPrefix("v") || t.hasPrefix("V") { t.removeFirst()}
return t.split(separator: ".").map { Int($0.filter { $0.isNumber}) ?? 0}
}
let pa = parts(a), pb = parts(b)
for i in 0..<max(pa.count, pb.count) {
let x = i < pa.count ? pa[i] : 0
let y = i < pb.count ? pb[i] : 0
if x != y { return x > y ? 1 : -1}
}
return 0
}
}

// MARK: - 远程服务器配置（WebDAV / FTP / SMB）

/// 远程服务器配置。字段与安卓 RemoteStore / 后端 storages.js 完全同名，
/// 这样心跳上报、后端恢复、dispatch 中转指令三处不用转码。
/// 密码不进本结构的持久化 JSON：单独存 Keychain（见 RemoteServerStore），
/// password 字段只是表单/传输时的瞬时值。
struct RemoteServerConfig: Identifiable, Hashable, Codable {
enum Kind: String, Codable, CaseIterable {
case webdav, ftp, smb
var label: String {
switch self {
case .webdav: return "WebDAV"
case .ftp: return "FTP"
case .smb: return "SMB"
}
}
func defaultPort(secure: Bool) -> Int {
switch self {
case .smb: return 445
case .ftp: return secure ? 990 : 21
case .webdav: return secure ? 443 : 80
}
}
}

var id: String = UUID().uuidString.replacingOccurrences(of: "-", with: "")
.lowercased().prefix(12).description
var name: String = ""
var kind: Kind = .webdav
var host: String = ""
var port: Int = 0 // 0 = 按类型默认
var share: String = "" // SMB 共享名
var path: String = "" // 远程目录，"/a/b" 形式，空 = 根
var user: String = ""
var secure: Bool = false // WebDAV=HTTPS，FTP=FTPS（iOS 未实现，见文件头）
var insecure: Bool = true // WebDAV 忽略证书校验（家用 NAS 自签证书，安卓默认开）
var cleanup: Bool = true // 传完删本地（安卓默认开）
var password: String = "" // 瞬时值，不落盘到 JSON

var effectivePort: Int { port > 0 ? port : kind.defaultPort(secure: secure)}
var addressDescription: String {
switch kind {
case .smb:
return "smb://\(host)/\(share)\(path)"
case .ftp:
let scheme = secure ? "ftps" : "ftp"
let suffix = effectivePort == kind.defaultPort(secure: secure) ? "" : ":\(effectivePort)"
return "\(scheme)://\(host)\(suffix)\(path)"
case .webdav:
let scheme = secure ? "https" : "http"
let suffix = effectivePort == kind.defaultPort(secure: secure) ? "" : ":\(effectivePort)"
return "\(scheme)://\(host)\(suffix)\(path)"
}
}

enum CodingKeys: String, CodingKey {
case id, name, kind, host, port, share, path, user, secure, insecure, cleanup
}
init() {}
init(from decoder: Decoder) throws {
let c = try decoder.container(keyedBy: CodingKeys.self)
id = try c.decodeIfPresent(String.self, forKey: .id) ?? id
name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
kind = try c.decodeIfPresent(Kind.self, forKey: .kind) ?? .webdav
host = try c.decodeIfPresent(String.self, forKey: .host) ?? ""
port = try c.decodeIfPresent(Int.self, forKey: .port) ?? 0
share = try c.decodeIfPresent(String.self, forKey: .share) ?? ""
path = try c.decodeIfPresent(String.self, forKey: .path) ?? ""
user = try c.decodeIfPresent(String.self, forKey: .user) ?? ""
secure = try c.decodeIfPresent(Bool.self, forKey: .secure) ?? false
insecure = try c.decodeIfPresent(Bool.self, forKey: .insecure) ?? true
cleanup = try c.decodeIfPresent(Bool.self, forKey: .cleanup) ?? true
password = ""
}
func encode(to encoder: Encoder) throws {
var c = encoder.container(keyedBy: CodingKeys.self)
try c.encode(id, forKey: .id)
try c.encode(name, forKey: .name)
try c.encode(kind, forKey: .kind)
try c.encode(host, forKey: .host)
try c.encode(port, forKey: .port)
try c.encode(share, forKey: .share)
try c.encode(path, forKey: .path)
try c.encode(user, forKey: .user)
try c.encode(secure, forKey: .secure)
try c.encode(insecure, forKey: .insecure)
try c.encode(cleanup, forKey: .cleanup)
}

/// 从后端 /api/storages(/restore) 或 dispatch 指令 payload 的 remote 字段构造
init(backend d: JSONDict) {
let localId = d.str("localId")
id = !localId.isEmpty ? localId
: (!d.str("id").isEmpty ? d.str("id") : id)
kind = Kind(rawValue: d.str("type").lowercased()) ?? .webdav
name = d.str("name")
host = d.str("host")
port = d.int("port")
share = d.str("share")
path = d.str("path")
user = d.str("user")
secure = d.bool("secure")
insecure = d["insecure"] == nil ? true : d.bool("insecure")
cleanup = d["cleanup"] == nil ? true : d.bool("cleanup")
password = d.str("pass")
}

/// 上报后端 / dispatch 中转用的字段形态（与安卓 RemoteStore 一致）
func backendPayload(password: String) -> JSONDict {
[
"id": id, "type": kind.rawValue, "name": name, "host": host,
"port": effectivePort, "secure": secure, "insecure": insecure,
"cleanup": cleanup, "user": user, "pass": password,
"share": kind == .smb ? share : "", "path": path,
]
}

/// 规范化 + 校验（地址里粘了 scheme/端口/路径的常见情况与安卓同处理）
func normalized() throws -> RemoteServerConfig {
var cfg = self
var host = cfg.host.trimmingCharacters(in: .whitespaces)
if let range = host.range(of: "://") { host = String(host[range.upperBound...])}
if let slash = host.firstIndex(of: "/") {
// host 后面带了路径：路径并入 path（用户没单独填 path 时）
let tail = String(host[slash...])
host = String(host[..<slash])
if cfg.path.isEmpty { cfg.path = tail}
}
if let colon = host.lastIndex(of: ":"),
host.filter({ $0 == ":"}).count == 1,
let p = Int(host[host.index(after: colon)...]), p > 0, p <= 65535 {
if cfg.port <= 0 { cfg.port = p}
host = String(host[..<colon])
}
cfg.host = host.trimmingCharacters(in: .whitespaces)
cfg.path = DRUtil.cleanPath(cfg.path)
cfg.share = DRUtil.segments(cfg.share.replacingOccurrences(of: "\\", with: "/")).first ?? ""
cfg.user = cfg.user.trimmingCharacters(in: .whitespaces)
cfg.name = cfg.name.trimmingCharacters(in: .whitespaces)
if cfg.host.isEmpty { throw APIError(message: "请填写服务器地址")}
if cfg.kind == .smb && cfg.share.isEmpty {
throw APIError(message: "请填写共享文件夹名（如 video）")
}
if cfg.port < 0 || cfg.port > 65535 { cfg.port = 0}
if cfg.name.isEmpty {
cfg.name = cfg.share.isEmpty ? cfg.host : "\(cfg.host)/\(cfg.share)"
}
if cfg.name.count > 40 { cfg.name = String(cfg.name.prefix(40))}
return cfg
}
}

/// Keychain 存远程服务器密码（每台服务器一条，account = 配置 id）
enum RemoteKeychain {
private static let service = "com.veyra.gybeyond.ios.remote"
static func save(password: String, for id: String) {
delete(for: id)
guard !password.isEmpty, let data = password.data(using: .utf8) else { return}
let query: [String: Any] = [
kSecClass as String: kSecClassGenericPassword,
kSecAttrService as String: service,
kSecAttrAccount as String: id,
kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
kSecValueData as String: data,
]
SecItemAdd(query as CFDictionary, nil)
}
static func load(for id: String) -> String {
let query: [String: Any] = [
kSecClass as String: kSecClassGenericPassword,
kSecAttrService as String: service,
kSecAttrAccount as String: id,
kSecReturnData as String: true,
kSecMatchLimit as String: kSecMatchLimitOne,
]
var item: CFTypeRef?
guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
let data = item as? Data else { return ""}
return String(data: data, encoding: .utf8) ?? ""
}
static func delete(for id: String) {
let query: [String: Any] = [
kSecClass as String: kSecClassGenericPassword,
kSecAttrService as String: service,
kSecAttrAccount as String: id,
]
SecItemDelete(query as CFDictionary)
}
}

/// 本机远程服务器配置仓库：配置 JSON 存 UserDefaults，密码存 Keychain。
/// 与安卓一致：配置跟账号走——心跳上报后端（DeviceLinkCenter.register），
/// 重装/换机后 restoreFromBackend 从后端拉回（含口令）。
@MainActor
final class RemoteServerStore: ObservableObject {
static let shared = RemoteServerStore()
@Published private(set) var servers: [RemoteServerConfig] = []
private let defaultsKey = "remoteServers.v1"
private let maxServers = 12

init() { load()}

func load() {
guard let data = UserDefaults.standard.data(forKey: defaultsKey),
let list = try? JSONDecoder().decode([RemoteServerConfig].self, from: data)
else { servers = []; return}
servers = list
}
private func persist() {
if let data = try? JSONEncoder().encode(servers) {
UserDefaults.standard.set(data, forKey: defaultsKey)
}
}
func server(id: String) -> RemoteServerConfig? { servers.first { $0.id == id}}
func password(for id: String) -> String { RemoteKeychain.load(for: id)}
func hasPassword(for id: String) -> Bool {!password(for: id).isEmpty}

/// 保存配置。password 传 nil = 保持原密码（编辑时留空）；传字符串（含空串）= 覆盖。
@discardableResult
func save(_ config: RemoteServerConfig, password: String?) throws -> RemoteServerConfig {
let cfg = try config.normalized()
if let idx = servers.firstIndex(where: { $0.id == cfg.id}) {
servers[idx] = cfg
} else {
guard servers.count < maxServers else {
throw APIError(message: "最多保存 \(maxServers) 个服务器")
}
servers.append(cfg)
}
if let password {
RemoteKeychain.save(password: password, for: cfg.id)
}
persist()
return cfg
}
func remove(id: String) {
servers.removeAll { $0.id == id}
RemoteKeychain.delete(for: id)
persist()
}

/// 测试连接：WebDAV 建目录+HEAD，FTP 登录+NOOP，SMB 如实报错（见文件头限制）
func testConnection(_ config: RemoteServerConfig, password: String?) async throws {
let cfg = try config.normalized()
let pass = password ?? self.password(for: cfg.id)
let client = try RemoteClientFactory.make(cfg, password: pass)
do {
try await client.open()
try await client.verify()
client.close()
} catch {
client.close()
throw error
}
}

/// 从后端恢复账号下的远程服务器配置（含口令），合并进本机。返回新增/更新条数。
@discardableResult
func restoreFromBackend(app: AppState) async throws -> Int {
let d = try await app.request("/api/storages/restore")
var changed = 0
for raw in d.arr("storages") {
let cfg = RemoteServerConfig(backend: raw)
guard !cfg.host.isEmpty else { continue}
let hit = servers.first {
$0.id == cfg.id
|| ($0.host == cfg.host && $0.kind == cfg.kind && $0.name == cfg.name)
}
var merged = cfg
if let hit {
merged.id = hit.id
merged.insecure = hit.insecure // 本地证书选项后端不存，沿用本地
}
if (try? save(merged, password: cfg.password)) != nil { changed += 1}
}
return changed
}
}

// MARK: - 后端登记的远程存储 / 设备（只读视图模型）

/// GET /api/storages 的一条（publicView，不含口令）
struct BackendStorage: Identifiable, Hashable {
var id: String
var name: String
var type: String // webdav | smb | ftp
var typeName: String
var address: String
var host: String
var port: Int
var share: String
var path: String
var user: String
var secure: Bool
var cleanup: Bool
var hasPass: Bool
var localId: String
var deviceId: String // 添加它的设备（SMB/FTP 中转靠它），空 = 后台添加
var deviceName: String
var direct: Bool // 后端能否直传（只有 WebDAV）
init(_ d: JSONDict) {
id = d.str("id"); name = d.str("name"); type = d.str("type")
typeName = d.str("typeName").isEmpty ? type.uppercased() : d.str("typeName")
address = d.str("address"); host = d.str("host"); port = d.int("port")
share = d.str("share"); path = d.str("path"); user = d.str("user")
secure = d.bool("secure"); cleanup = d["cleanup"] == nil ? true : d.bool("cleanup")
hasPass = d.bool("hasPass"); localId = d.str("localId")
deviceId = d.str("deviceId"); deviceName = d.str("deviceName")
direct = d.bool("direct")
}
var relayNote: String {
if direct { return "后端下载合并后直传"}
if deviceId.isEmpty { return "需在手机/电脑上添加后才能中转"}
return "由 \(deviceName.isEmpty ? "添加它的设备" : deviceName) 下载中转"
}
}

/// GET /api/devices 的一条（publicDevice）
struct DeviceInfo: Identifiable, Hashable {
var id: String
var name: String
var model: String
var brand: String
var platform: String // android | tv | ios | desktop …
var appVersion: String
var online: Bool
var lastSeen: Double // 毫秒
var taskCount: Int
var lanURL: String
var lanToken: String
var tasks: [DeviceTaskInfo]
init(_ d: JSONDict) {
id = d.str("id"); name = d.str("name"); model = d.str("model")
brand = d.str("brand"); platform = d.str("platform")
appVersion = d.str("appVersion"); online = d.bool("online")
lastSeen = d.dbl("lastSeen"); taskCount = d.arr("tasks").count
lanURL = d.dict("lan").str("url"); lanToken = d.dict("lan").str("token")
tasks = d.arr("tasks").map(DeviceTaskInfo.init)
}
var platformLabel: String {
switch platform {
case "ios": return "iPhone/iPad"
case "android": return "手机"
case "tv": return "电视"
case "desktop", "windows", "mac", "pc": return "电脑"
case "pad": return "Pad"
default: return platform
}
}
var canDownload: Bool { platform != "tv"} // 后端 pickDownloadDevice 挡电视
}

/// 其他设备上报的下载任务（跨设备播放：未合并按 episodes 逐集播）
struct DeviceTaskInfo: Identifiable, Hashable {
    var id: String
    var title: String
    var cover: String
    var status: String
    var percent: Int
    var doneCount: Int
    var totalCount: Int
    var merged: Bool
    var episodes: [Int]
    init(_ d: JSONDict) {
        id = d.str("id"); title = d.str("title"); cover = d.str("cover")
        status = d.str("status"); percent = d.int("percent")
        doneCount = d.int("doneCount"); totalCount = d.int("totalCount")
        merged = d.bool("merged")
        episodes = ((d["episodes"] as? [Any]) ?? [])
            .compactMap { ($0 as? NSNumber)?.intValue }.filter { $0 > 0 }
    }
}

/// 下载目标（与安卓 app.js 目标选择 / 后端 dispatch target 形态一一对应）
enum DownloadTarget {
case local // 本机直下（不走后端 dispatch）
case nas // 后端服务器下载合并
case device(id: String, name: String)
case storage(id: String, name: String)

var backendJSON: JSONDict? {
switch self {
case .local: return nil
case .nas: return ["kind": "nas"]
case .device(let id, _): return ["kind": "device", "deviceId": id]
case .storage(let id, _): return ["kind": "storage", "storageId": id]
}
}
}

extension AppState {
/// 按目标分发下载（本机目标请走 DownloadRemoteCenter.enqueueDirect）。
/// 返回后端 message（已推送到某设备 / 下载完成后自动传到某存储 等）。
func dispatchDownload(item: Item, episodes: [Int], target: DownloadTarget) async throws -> String {
guard let targetJSON = target.backendJSON else {
throw APIError(message: "本机下载请用 DownloadRemoteCenter.enqueueDirect")
}
let d = try await request("/api/download/dispatch", method: "POST", body: [
"source": libSource, "title": item.title, "seriesId": item.id,
"cover": item.cover, "episodes": episodes, "target": targetJSON,
], timeout: 45)
return d.str("message").isEmpty ? "下载任务已创建" : d.str("message")
}
/// 账号下后端登记的远程存储（WebDAV/SMB/FTP，含其它设备添加的）
func backendStorages() async throws -> [BackendStorage] {
let d = try await request("/api/storages")
return d.arr("storages").map(BackendStorage.init)
}
/// 同账号设备列表
func backendDevices() async throws -> [DeviceInfo] {
let d = try await request("/api/devices")
return d.arr("devices").map(DeviceInfo.init)
}
/// 投屏到某台设备（电视/手机/电脑接收端轮询领取 cast 指令）
func sendCast(deviceId: String, item: Item, episode: Int,
positionMs: Double = 0, durationMs: Double = 0) async throws -> String {
let d = try await request("/api/devices/cast", method: "POST", body: [
"deviceId": deviceId, "source": libSource, "seriesId": item.id,
"title": item.title, "cover": item.cover, "episode": episode,
"position": positionMs, "duration": durationMs,
])
return "已投到 \(d.str("device"))"
}
func renameDevice(id: String, name: String) async throws {
_ = try await request("/api/devices/rename", method: "POST",
body: ["id": id, "name": name])
}
/// 移除设备（破坏性：该设备登录失效，必须当前动态码）
func removeDevice(id: String, otpCode: String) async throws {
let code = otpCode.filter { $0.isNumber}
_ = try await request("/api/devices/\(id)?code=\(code)", method: "DELETE")
}
}

// MARK: - 本机直下分集（HLS 离线包 + MP4 文件，后台会话）

/// 一集的本机离线下载记录（持久化元数据，UserDefaults JSON）
struct OfflineEpisodeDownload: Identifiable, Hashable, Codable {
    enum Kind: String, Codable { case hls, file } // hls=.movpkg 离线包，file=.mp4
    enum Status: String, Codable {
        case queued, downloading, paused, done, failed
        var label: String {
            switch self {
            case .queued: return "排队中"
            case .downloading: return "下载中"
            case .paused: return "已暂停"
            case .done: return "已完成"
            case .failed: return "失败"
            }
        }
    }
    var id: String // source|site|seriesId|episode
    var seriesId: String
    var title: String
    var cover: String
    var source: String // hongguo | huangguo
    var site: String // 私密源 id，红果为 ""
    var episode: Int
    var vid: String
    var album: Bool
    var kind: Kind
    var status: Status
    var progress: Double // 0...1
    var bytes: Int64
    var totalBytes: Int64
    var detail: String
    var streamURLString: String // 续传/重试用（私密源令牌可能过期，过期需重新点下载）
    var localFileName: String // Documents/Downloads/Offline/ 下的文件名，空 = 未落盘
    var autoTransferServerId: String // 下完整包后自动上传的本机远程服务器 id，空 = 不传
    var autoTransferDone: Bool
    var savedToPhotos: Bool? = nil // 下载完成默认存相册后置 true，防重复存（旧数据无此键）
    var createdAt: Double
    var updatedAt: Double

    var packId: String { "\(source)|\(site)|\(seriesId)" }
}

/// 一部剧的离线包（分集集合；替代安卓「合并成单文件」的形态，见文件头说明）
struct OfflineSeriesPack: Identifiable, Hashable {
    var id: String
    var title: String
    var cover: String
    var episodes: [OfflineEpisodeDownload]
    var doneCount: Int { episodes.filter { $0.status == .done }.count }
    var isComplete: Bool { !episodes.isEmpty && doneCount == episodes.count }
    var progress: Double {
        guard !episodes.isEmpty else { return 0 }
        return episodes.reduce(0) { $0 + min(1, max(0, $1.progress)) } / Double(episodes.count)
    }
    var totalBytes: Int64 { episodes.reduce(0) { $0 + $1.bytes } }
}

/// 本机直下中心：逐集取流 → HLS 走 AVAssetDownloadURLSession（后台、离线可播），
/// MP4 走后台 URLSession download。任务列表/暂停/恢复/删除 + 元数据持久化。
/// 暂停语义：HLS suspend/resume（进程重启后靠后台会话 getAllTasks 重新挂接）；
/// MP4 cancel(byProducingResumeData) 存续传数据，恢复时断点续下。
@MainActor
final class DownloadRemoteCenter: NSObject, ObservableObject {
    static let shared = DownloadRemoteCenter()
    static let hlsSessionIdentifier = "com.veyra.gybeyond.ios.hls-download"
    static let fileSessionIdentifier = "com.veyra.gybeyond.ios.file-download"
    /// 合并说明（UI 直接引用，别在界面上假装有整剧合并文件）
    static let mergeNote = "本机下载照安卓存单集 MP4 文件（文件 App 的 Veyra/Downloads 里），"
        + "下完默认存进相册，播放时自动连播下一集；整剧合并成单个文件请选「后端服务器」下载合并后拉回。"

    @Published private(set) var downloads: [OfflineEpisodeDownload] = []
    @Published var lastMessage: String? = nil

    private var assetSession: AVAssetDownloadURLSession!
    private var fileSession: URLSession!
    private var liveTasks: [String: URLSessionTask] = [:]
    private var lastBackend = ""
    private var lastToken = ""
    private let defaultsKey = "offlineEpisodeDownloads.v1"

    // nonisolated(unsafe)：只在下面两个 nonisolated 方法里、且全程持 handlerLock 访问
    nonisolated(unsafe) private static var backgroundHandlers: [String: () -> Void] = [:]
    private static let handlerLock = NSLock()

    /// AppDelegate handleEventsForBackgroundURLSession 转调这里（集成说明第 6 条）
    nonisolated static func handleBackgroundSessionEvents(
        identifier: String, completionHandler: @escaping () -> Void) {
        handlerLock.lock()
        backgroundHandlers[identifier] = completionHandler
        handlerLock.unlock()
        Task { @MainActor in _ = DownloadRemoteCenter.shared } // 确保会话已建、代理已挂
    }
    nonisolated static func finishBackgroundEvents(identifier: String) {
        handlerLock.lock()
        let handler = backgroundHandlers.removeValue(forKey: identifier)
        handlerLock.unlock()
        if let handler { DispatchQueue.main.async(execute: handler) }
    }

    override init() {
        super.init()
        load()
        let hlsConfig = URLSessionConfiguration.background(withIdentifier: Self.hlsSessionIdentifier)
        hlsConfig.isDiscretionary = false
        hlsConfig.sessionSendsLaunchEvents = true
        assetSession = AVAssetDownloadURLSession(
            configuration: hlsConfig, assetDownloadDelegate: self, delegateQueue: nil)
        let fileConfig = URLSessionConfiguration.background(withIdentifier: Self.fileSessionIdentifier)
        fileConfig.isDiscretionary = false
        fileConfig.sessionSendsLaunchEvents = true
        fileConfig.timeoutIntervalForRequest = 3600 // 红果后端先转封装才发字节，别太早超时
        fileConfig.timeoutIntervalForResource = 7 * 24 * 3600
        fileSession = URLSession(configuration: fileConfig, delegate: self, delegateQueue: nil)
        reattachLiveTasks()
        migrateLocalFilesToMP4()
    }

    // MARK: 目录与持久化
    // nonisolated：后台下载代理回调（destinationURL）要在非主线程同步落盘。
    // AppState 是 @MainActor、其 localDownloadsDir() 同步不可跨隔离调用，
    // 故在此按同一口径直算 Documents/Downloads/Offline，改目录时两处同步。
    nonisolated static func offlineDir() -> URL {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let dir = docs.appendingPathComponent("Downloads", isDirectory: true)
            .appendingPathComponent("Offline", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }
    nonisolated static func downloadsDir() -> URL {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let dir = docs.appendingPathComponent("Downloads", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }
    /// localFileName 解析：含 / 是相对 Downloads 的单集 mp4 路径，
    /// 不含 / 是旧版 Offline/ 下的文件名。
    nonisolated static func resolveLocalFile(_ name: String) -> URL {
        name.contains("/")
            ? downloadsDir().appendingPathComponent(name)
            : offlineDir().appendingPathComponent(name)
    }
    /// 单集 mp4 相对路径（照安卓单集文件形态，人能看懂、能进相册/文件）
    nonisolated static func episodeRelativePath(title: String, episode: Int) -> String {
        let folder = DRUtil.sanitize(title, fallback: "未命名剧集")
        return "\(folder)/\(folder) 第\(episode)集.mp4"
    }
    nonisolated static func destinationURL(id: String, kind: OfflineEpisodeDownload.Kind) -> URL {
        let safe = id.replacingOccurrences(of: "|", with: "_")
            .replacingOccurrences(of: "/", with: "_")
        let ext = kind == .hls ? "movpkg" : "mp4"
        return offlineDir().appendingPathComponent("\(safe).\(ext)", isDirectory: kind == .hls)
    }
    private func resumeDataURL(id: String) -> URL {
        Self.offlineDir().appendingPathComponent(
            id.replacingOccurrences(of: "|", with: "_") + ".resume")
    }
    private func load() {
        guard let data = UserDefaults.standard.data(forKey: defaultsKey),
              let list = try? JSONDecoder().decode([OfflineEpisodeDownload].self, from: data)
        else { downloads = []; return }
        downloads = list.map { record in
            var r = record
            if r.status == .done {
                let url = Self.resolveLocalFile(r.localFileName)
                if r.localFileName.isEmpty || !FileManager.default.fileExists(atPath: url.path) {
                    r.status = .failed
                    r.detail = "离线文件已丢失，可重新下载"
                    r.progress = 0
                }
            } else if r.status == .downloading || r.status == .queued {
                // 先标暂停，reattachLiveTasks 找到后台任务会改回下载中
                r.status = .paused
                r.detail = "已中断，可继续"
            }
            return r
        }
    }
    private func persist() {
        if let data = try? JSONEncoder().encode(downloads) {
            UserDefaults.standard.set(data, forKey: defaultsKey)
        }
    }
    private func update(id: String, _ mutate: (inout OfflineEpisodeDownload) -> Void) {
        guard let idx = downloads.firstIndex(where: { $0.id == id }) else { return }
        mutate(&downloads[idx])
        downloads[idx].updatedAt = Date().timeIntervalSince1970
        persist()
    }

    var packs: [OfflineSeriesPack] {
        var groups: [String: [OfflineEpisodeDownload]] = [:]
        var order: [String] = []
        for record in downloads {
            if groups[record.packId] == nil { order.append(record.packId) }
            groups[record.packId, default: []].append(record)
        }
        return order.compactMap { packId in
            guard let eps = groups[packId]?.sorted(by: { $0.episode < $1.episode }),
                  let first = eps.first else { return nil }
            return OfflineSeriesPack(id: packId, title: first.title,
                                     cover: first.cover, episodes: eps)
        }
    }
    func pack(id: String) -> OfflineSeriesPack? { packs.first { $0.id == id } }
    func localURL(for record: OfflineEpisodeDownload) -> URL? {
        guard record.status == .done, !record.localFileName.isEmpty else { return nil }
        let url = Self.resolveLocalFile(record.localFileName)
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }
    /// 离线播放项（HLS 离线包与 MP4 都用 AVURLAsset，断网可播）
    func playerItem(for record: OfflineEpisodeDownload) -> AVPlayerItem? {
        guard let url = localURL(for: record) else { return nil }
        return AVPlayerItem(asset: AVURLAsset(url: url))
    }

    // MARK: 入队直下
    /// 逐集取流并入队。sourceOverride 用于设备指令（payload.source 与当前界面源可能不同）：
    /// hongguo 直接拼后端 stream 地址；huangguo 必须当前已切到私密源（指令不带 site id）。
    @discardableResult
    func enqueueDirect(app: AppState, item: Item, episodes: [Episode], album: Bool,
                       sourceOverride: String? = nil,
                       autoTransferServerId: String? = nil) async throws -> [OfflineEpisodeDownload] {
        lastBackend = app.backend
        lastToken = app.token
        let source = sourceOverride ?? app.libSource
        if source == "huangguo" && app.libSource != "huangguo" {
            throw APIError(message: "私密源剧集需先在本机切到私密源并解锁，才能直下")
        }
        let site = source == "hongguo" ? "" : app.source
        var created: [OfflineEpisodeDownload] = []
        for episode in episodes.sorted(by: { $0.number < $1.number }) {
            let url: URL
            if source == "hongguo" && app.source != "hongguo" {
                url = try Self.hongguoStreamURL(backend: app.backend, item: item,
                                                episode: episode, album: album)
            } else {
                url = try await app.streamURL(item: item, episode: episode, album: album, forDownload: true)
            }
            let id = "\(source)|\(site)|\(item.id)|\(episode.number)"
            if let existing = downloads.first(where: { $0.id == id }) {
                if existing.status == .done && localURL(for: existing) != nil {
                    created.append(existing)
                    continue
                }
                if existing.status == .downloading || existing.status == .queued {
                    created.append(existing)
                    continue
                }
                // 暂停/失败：更新取流地址后恢复
                update(id: id) {
                    $0.streamURLString = url.absoluteString
                    $0.title = item.title
                    $0.cover = item.cover
                    if let autoTransferServerId { $0.autoTransferServerId = autoTransferServerId }
                }
                resume(id: id)
                if let record = downloads.first(where: { $0.id == id }) { created.append(record) }
                continue
            }
            let kind: OfflineEpisodeDownload.Kind = Self.isHLS(url) ? .hls : .file
            let now = Date().timeIntervalSince1970
            let record = OfflineEpisodeDownload(
                id: id, seriesId: item.id, title: item.title, cover: item.cover,
                source: source, site: site, episode: episode.number, vid: episode.vid,
                album: album, kind: kind, status: .queued, progress: 0,
                bytes: 0, totalBytes: 0, detail: "排队中",
                streamURLString: url.absoluteString, localFileName: "",
                autoTransferServerId: autoTransferServerId ?? "",
                autoTransferDone: false, createdAt: now, updatedAt: now)
            downloads.insert(record, at: 0)
            persist()
            startTask(for: record)
            created.append(record)
        }
        if let autoTransferServerId {
            // 已下完/已在下的集也要挂上自动上传；整包已齐时立刻触发
            for record in created {
                update(id: record.id) { $0.autoTransferServerId = autoTransferServerId }
            }
            if let first = created.first { checkAutoTransfer(id: first.id) }
        }
        return created
    }

    nonisolated static func hongguoStreamURL(backend: String, item: Item,
                                 episode: Episode, album: Bool) throws -> URL {
        var query: [String] = []
        if !episode.vid.isEmpty { query.append("vid=\(episode.vid)") }
        query.append("series=\(item.id)")
        if !item.title.isEmpty {
            let enc = item.title.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? ""
            query.append("title=\(enc)")
        }
        query.append("episode=\(episode.number)")
        if album { query.append("album=1") }
        query.append("quality=\(UserDefaults.standard.string(forKey: "hongguoQuality") ?? "auto")")
        guard let url = URL(string: "\(backend)/api/web/hongguo/stream?\(query.joined(separator: "&"))")
        else { throw APIError(message: "播放地址无效") }
        return url
    }
    nonisolated static func isHLS(_ url: URL) -> Bool {
        let s = url.absoluteString.lowercased()
        return url.pathExtension.lowercased() == "m3u8"
            || s.contains(".m3u8") || s.contains("%2em3u8")
    }

    private func startTask(for record: OfflineEpisodeDownload) {
        guard let url = URL(string: record.streamURLString) else {
            update(id: record.id) { $0.status = .failed; $0.detail = "取流地址无效" }
            return
        }
        // 只给自家后端带 token，绝不把登录态发给外部 CDN
        let authHeader: [String: String] =
            (!lastToken.isEmpty && !lastBackend.isEmpty && url.absoluteString.hasPrefix(lastBackend))
            ? ["Authorization": "Bearer \(lastToken)"] : [:]
        let task: URLSessionTask?
        switch record.kind {
        case .hls:
            // AVFoundation 无此键的公开常量（import 已有），按其识别的字符串名传
            let options: [String: Any] = authHeader.isEmpty
                ? [:] : ["AVURLAssetHTTPHeaderFieldsKey": authHeader]
            // 私密直连/代理取流是本机网关地址：挂网关 loader 才能带头代取分片
            let asset = url.scheme == PrivateStreamLoader.scheme
                ? HongguoStreamLoader.makeAsset(url: url)
                : AVURLAsset(url: url, options: options)
            task = assetSession.makeAssetDownloadTask(
                asset: asset,
                assetTitle: "\(record.title) 第\(record.episode)集",
                assetArtworkData: nil, options: nil)
        case .file:
            var request = URLRequest(url: url, timeoutInterval: 3600)
            for (key, value) in authHeader { request.setValue(value, forHTTPHeaderField: key) }
            task = fileSession.downloadTask(with: request)
        }
        guard let task else {
            update(id: record.id) { $0.status = .failed; $0.detail = "无法创建下载任务" }
            return
        }
        task.taskDescription = record.id
        liveTasks[record.id] = task
        update(id: record.id) { $0.status = .downloading; $0.detail = "下载中" }
        task.resume()
    }

    // MARK: 暂停 / 恢复 / 删除
    func pause(id: String) {
        guard let record = downloads.first(where: { $0.id == id }),
              record.status == .downloading || record.status == .queued else { return }
        update(id: id) { $0.status = .paused; $0.detail = "已暂停" }
        guard let task = liveTasks[id] else { return }
        if record.kind == .hls {
            task.suspend() // 后台会话里挂起，恢复/重启挂接后 resume
        } else if let downloadTask = task as? URLSessionDownloadTask {
            liveTasks.removeValue(forKey: id)
            let resumeURL = resumeDataURL(id: id)
            downloadTask.cancel(byProducingResumeData: { data in
                if let data { try? data.write(to: resumeURL) }
            })
        }
    }
    func resume(id: String) {
        guard let record = downloads.first(where: { $0.id == id }),
              record.status == .paused || record.status == .failed else { return }
        if let task = liveTasks[id] {
            update(id: id) { $0.status = .downloading; $0.detail = "下载中" }
            task.resume()
            return
        }
        if record.kind == .file,
           let data = try? Data(contentsOf: resumeDataURL(id: id)), !data.isEmpty {
            let task = fileSession.downloadTask(withResumeData: data)
            task.taskDescription = id
            liveTasks[id] = task
            update(id: id) { $0.status = .downloading; $0.detail = "断点续传中" }
            task.resume()
            return
        }
        // HLS 任务已不在后台会话 / 无续传数据：用保存的取流地址重新下这一集
        update(id: id) { $0.progress = 0; $0.bytes = 0 }
        startTask(for: record)
    }
    func delete(id: String) {
        liveTasks[id]?.cancel()
        liveTasks.removeValue(forKey: id)
        if let record = downloads.first(where: { $0.id == id }) {
            if !record.localFileName.isEmpty {
                try? FileManager.default.removeItem(
                    at: Self.resolveLocalFile(record.localFileName))
            }
            try? FileManager.default.removeItem(at: Self.destinationURL(id: id, kind: record.kind))
        }
        try? FileManager.default.removeItem(at: resumeDataURL(id: id))
        downloads.removeAll { $0.id == id }
        persist()
    }
    func deletePack(id: String) {
        for record in downloads.filter({ $0.packId == id }) { delete(id: record.id) }
    }
    func pausePack(id: String) {
        for record in downloads.filter({ $0.packId == id }) { pause(id: record.id) }
    }
    func resumePack(id: String) {
        for record in downloads.filter({ $0.packId == id }) { resume(id: record.id) }
    }

    /// 进程重启后把后台会话里还活着的任务重新挂回列表
    private func reattachLiveTasks() {
        // 显式标 [URLSession]：否则 IUO 的 fileSession 会把数组推成 [URLSession?]
        let sessions: [URLSession] = [assetSession, fileSession]
        for session in sessions {
            session.getAllTasks { [weak self] tasks in
                Task { @MainActor in
                    guard let self else { return }
                    for task in tasks {
                        guard let id = task.taskDescription,
                              self.downloads.contains(where: { $0.id == id }) else { continue }
                        self.liveTasks[id] = task
                        if task.state == .running {
                            self.update(id: id) { $0.status = .downloading; $0.detail = "下载中" }
                        } else if task.state == .suspended {
                            self.update(id: id) { $0.status = .paused; $0.detail = "已暂停" }
                        }
                    }
                }
            }
        }
    }

    // MARK: 代理回调落点（MainActor）
    fileprivate func handleProgress(id: String, fraction: Double,
                                    bytes: Int64, totalBytes: Int64) {
        guard let record = downloads.first(where: { $0.id == id }),
              record.status == .downloading else { return }
        if abs(record.progress - fraction) < 0.005 && fraction < 1 { return }
        update(id: id) {
            $0.progress = min(1, max(0, fraction))
            if bytes > 0 { $0.bytes = bytes }
            if totalBytes > 0 { $0.totalBytes = totalBytes }
        }
    }
    fileprivate func handleFinished(id: String, localFileName: String, bytes: Int64) {
        liveTasks.removeValue(forKey: id)
        try? FileManager.default.removeItem(at: resumeDataURL(id: id))
        guard let record = downloads.first(where: { $0.id == id }) else { return }
        if record.kind == .hls {
            // HLS 离线包只是中转：转成单集 mp4 才算下完（Gy 2026-12-21，
            // 照安卓单集 mp4 文件，能进相册/文件，不要只存离线包分片）
            update(id: id) {
                $0.status = .downloading
                $0.progress = 1
                $0.bytes = bytes
                if $0.totalBytes <= 0 { $0.totalBytes = bytes }
                $0.localFileName = localFileName
                $0.detail = "转单集 MP4 中"
            }
            convertHLSToMP4(id: id)
            return
        }
        let finalName = Self.moveToEpisodeMP4(record: record,
                                              localFileName: localFileName)
        let finalBytes = DRUtil.fileSize(Self.resolveLocalFile(finalName))
        update(id: id) {
            $0.status = .done
            $0.kind = .file
            $0.progress = 1
            $0.bytes = finalBytes > 0 ? finalBytes : bytes
            if $0.totalBytes <= 0 { $0.totalBytes = $0.bytes }
            $0.localFileName = finalName
            $0.detail = "已下载单集 MP4，可离线播放"
        }
        saveEpisodeToPhotos(id: id)
        checkAutoTransfer(id: id)
    }

    /// 把已落盘文件挪到 Downloads/<剧名>/<剧名> 第N集.mp4，返回相对路径；
    /// 挪失败就保留原地文件名（仍可播）。
    nonisolated static func moveToEpisodeMP4(
        record: OfflineEpisodeDownload, localFileName: String) -> String {
        let rel = episodeRelativePath(title: record.title, episode: record.episode)
        if localFileName == rel { return rel }
        let src = resolveLocalFile(localFileName)
        let dest = downloadsDir().appendingPathComponent(rel)
        try? FileManager.default.createDirectory(
            at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
        do {
            try? FileManager.default.removeItem(at: dest)
            try FileManager.default.moveItem(at: src, to: dest)
            return rel
        } catch {
            return localFileName
        }
    }

    /// HLS 离线包（.movpkg）导出单集 mp4：先 passthrough 无损换封装，
    /// 不行再最高画质重编码。成功删离线包、kind 改 file；
    /// 失败保留离线包可播并如实标注，不假装是 mp4。
    private func convertHLSToMP4(id: String) {
        guard let record = downloads.first(where: { $0.id == id }),
              !record.localFileName.isEmpty else { return }
        let src = Self.resolveLocalFile(record.localFileName)
        let rel = Self.episodeRelativePath(title: record.title,
                                           episode: record.episode)
        let dest = Self.downloadsDir().appendingPathComponent(rel)
        Task.detached(priority: .utility) {
            let ok = await Self.exportMP4(from: src, to: dest)
            await MainActor.run {
                let center = DownloadRemoteCenter.shared
                if ok {
                    try? FileManager.default.removeItem(at: src)
                    let bytes = DRUtil.fileSize(dest)
                    center.update(id: id) {
                        $0.status = .done
                        $0.kind = .file
                        $0.progress = 1
                        $0.bytes = bytes
                        if $0.totalBytes <= 0 { $0.totalBytes = bytes }
                        $0.localFileName = rel
                        $0.detail = "已下载单集 MP4，可离线播放"
                    }
                    center.saveEpisodeToPhotos(id: id)
                    center.checkAutoTransfer(id: id)
                } else {
                    center.update(id: id) {
                        $0.status = .done
                        $0.progress = 1
                        $0.detail = "已下载（离线包，转 MP4 失败，可离线播放）"
                    }
                    center.checkAutoTransfer(id: id)
                }
            }
        }
    }

    nonisolated static func exportMP4(from src: URL, to dest: URL) async -> Bool {
        try? FileManager.default.createDirectory(
            at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
        for preset in [AVAssetExportPresetPassthrough,
                       AVAssetExportPresetHighestQuality] {
            let asset = AVURLAsset(url: src)
            guard let session = AVAssetExportSession(
                asset: asset, presetName: preset),
                session.supportedFileTypes.contains(.mp4) else { continue }
            try? FileManager.default.removeItem(at: dest)
            session.outputURL = dest
            session.outputFileType = .mp4
            session.shouldOptimizeForNetworkUse = true
            await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                session.exportAsynchronously { cont.resume() }
            }
            if session.status == .completed,
               DRUtil.fileSize(dest) > 100_000 {
                return true
            }
        }
        try? FileManager.default.removeItem(at: dest)
        return false
    }

    /// 存量迁移：旧版下完的单集文件改人话 mp4 路径、HLS 离线包转单集 mp4。
    private func migrateLocalFilesToMP4() {
        for record in downloads where record.status == .done
            && !record.localFileName.isEmpty {
            if record.kind == .hls {
                update(id: record.id) { $0.detail = "转单集 MP4 中" }
                convertHLSToMP4(id: record.id)
            } else if !record.localFileName.contains("/") {
                let finalName = Self.moveToEpisodeMP4(
                    record: record, localFileName: record.localFileName)
                if finalName != record.localFileName {
                    update(id: record.id) { $0.localFileName = finalName }
                }
            }
        }
    }

    /// 下载完成默认存相册（Gy 2026-12-21：不要存相册/导出按钮，下完就默认存）。
    /// 单集 mp4 落盘即存；失败 toast 如实报，不静默。savedToPhotos 防重复存。
    func saveEpisodeToPhotos(id: String) {
        guard let record = downloads.first(where: { $0.id == id }),
              record.status == .done, record.kind == .file,
              record.savedToPhotos != true,
              let url = localURL(for: record),
              url.pathExtension.lowercased() == "mp4" else { return }
        Task { @MainActor in
            let status = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
            guard status == .authorized || status == .limited else {
                lastMessage = "没拿到相册权限，去系统设置里给 Veyra 开「添加照片」"
                return
            }
            do {
                try await PHPhotoLibrary.shared().performChanges {
                    PHAssetCreationRequest.creationRequestForAssetFromVideo(
                        atFileURL: url)
                }
                update(id: id) {
                    $0.savedToPhotos = true
                    $0.detail = "已下载单集 MP4，已存相册"
                }
            } catch {
                lastMessage = "存相册失败：\(error.localizedDescription)"
            }
        }
    }
    fileprivate func handleFailed(id: String, message: String) {
        guard let record = downloads.first(where: { $0.id == id }),
              record.status != .paused, record.status != .done else { return }
        liveTasks.removeValue(forKey: id)
        update(id: id) { $0.status = .failed; $0.detail = message }
    }

    /// 整包下完后自动上传到选定的本机远程服务器（安卓 remoteId 自动传的 iOS 版）
    private func checkAutoTransfer(id: String) {
        guard let record = downloads.first(where: { $0.id == id }),
              !record.autoTransferServerId.isEmpty, !record.autoTransferDone,
              let pack = pack(id: record.packId), pack.isComplete else { return }
        for episode in pack.episodes {
            update(id: episode.id) { $0.autoTransferDone = true }
        }
        guard let server = RemoteServerStore.shared.server(id: record.autoTransferServerId) else {
            lastMessage = "自动上传的远程服务器配置已删除"
            return
        }
        do {
            _ = try RemoteTransferCenter.shared.enqueuePack(pack, server: server)
            lastMessage = "已下完，开始传到 \(server.name)"
        } catch {
            lastMessage = error.localizedDescription
        }
    }
}

extension DownloadRemoteCenter: AVAssetDownloadDelegate, URLSessionDownloadDelegate {
    // HLS 进度：已加载时长 / 预计总时长
    nonisolated func urlSession(_ session: URLSession,
                                assetDownloadTask: AVAssetDownloadTask,
                                didLoad timeRange: CMTimeRange,
                                totalTimeRangesLoaded loadedTimeRanges: [NSValue],
                                timeRangeExpectedToLoad: CMTimeRange) {
        guard let id = assetDownloadTask.taskDescription else { return }
        let loaded = loadedTimeRanges.reduce(0.0) {
            $0 + CMTimeGetSeconds($1.timeRangeValue.duration)
        }
        let expected = CMTimeGetSeconds(timeRangeExpectedToLoad.duration)
        let fraction = expected > 0 ? loaded / expected : 0
        Task { @MainActor in
            DownloadRemoteCenter.shared.handleProgress(
                id: id, fraction: fraction, bytes: 0, totalBytes: 0)
        }
    }
    // HLS 完成：location 是 .movpkg 离线包，同步挪到自己的目录再回主线程记账
    nonisolated func urlSession(_ session: URLSession,
                                assetDownloadTask: AVAssetDownloadTask,
                                didFinishDownloadingTo location: URL) {
        guard let id = assetDownloadTask.taskDescription else { return }
        let dest = DownloadRemoteCenter.destinationURL(id: id, kind: .hls)
        // AVAssetDownloadTask.response 系统明确 unavailable（访问即抛异常），
        // 拿不到 HTTP 状态码；能走到 didFinish 即下载成功，失败走 didCompleteWithError。
        do {
            try? FileManager.default.removeItem(at: dest)
            try FileManager.default.moveItem(at: location, to: dest)
        } catch {
            do { try FileManager.default.copyItem(at: location, to: dest) }
            catch {
                Task { @MainActor in
                    DownloadRemoteCenter.shared.handleFailed(
                        id: id, message: "离线包落盘失败：\(error.localizedDescription)")
                }
                return
            }
        }
        let bytes = DRUtil.fileSize(dest)
        Task { @MainActor in
            DownloadRemoteCenter.shared.handleFinished(
                id: id, localFileName: dest.lastPathComponent, bytes: bytes)
        }
    }
    // MP4 进度
    nonisolated func urlSession(_ session: URLSession,
                                downloadTask: URLSessionDownloadTask,
                                didWriteData bytesWritten: Int64,
                                totalBytesWritten: Int64,
                                totalBytesExpectedToWrite: Int64) {
        guard let id = downloadTask.taskDescription else { return }
        let fraction = totalBytesExpectedToWrite > 0
            ? Double(totalBytesWritten) / Double(totalBytesExpectedToWrite) : 0
        Task { @MainActor in
            DownloadRemoteCenter.shared.handleProgress(
                id: id, fraction: fraction,
                bytes: totalBytesWritten, totalBytes: totalBytesExpectedToWrite)
        }
    }
    // MP4 完成：临时文件在回调返回后即删，必须同步挪走
    nonisolated func urlSession(_ session: URLSession,
                                downloadTask: URLSessionDownloadTask,
                                didFinishDownloadingTo location: URL) {
        guard let id = downloadTask.taskDescription else { return }
        let status = (downloadTask.response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            Task { @MainActor in
                DownloadRemoteCenter.shared.handleFailed(
                    id: id, message: status == 0 ? "下载失败" : "下载失败 HTTP \(status)，取流地址可能已过期")
            }
            return
        }
        let dest = DownloadRemoteCenter.destinationURL(id: id, kind: .file)
        do {
            try? FileManager.default.removeItem(at: dest)
            try FileManager.default.moveItem(at: location, to: dest)
        } catch {
            Task { @MainActor in
                DownloadRemoteCenter.shared.handleFailed(
                    id: id, message: "文件落盘失败：\(error.localizedDescription)")
            }
            return
        }
        let bytes = DRUtil.fileSize(dest)
        guard bytes > 100_000 else {
            try? FileManager.default.removeItem(at: dest)
            Task { @MainActor in
                DownloadRemoteCenter.shared.handleFailed(
                    id: id, message: "下载到的文件异常（\(bytes) 字节），请重试")
            }
            return
        }
        Task { @MainActor in
            DownloadRemoteCenter.shared.handleFinished(
                id: id, localFileName: dest.lastPathComponent, bytes: bytes)
        }
    }
    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask,
                                didCompleteWithError error: Error?) {
        guard let error, let id = task.taskDescription else { return }
        let nsError = error as NSError
        // 主动暂停（cancel 产续传数据）/删除会走到这里，不算失败
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled { return }
        Task { @MainActor in
            DownloadRemoteCenter.shared.handleFailed(
                id: id, message: "下载失败：\(error.localizedDescription)")
        }
    }
    nonisolated func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        if let identifier = session.configuration.identifier {
            DownloadRemoteCenter.finishBackgroundEvents(identifier: identifier)
        }
    }
}

// MARK: - 远程上传客户端（WebDAV / FTP / SMB 占位）

/// 与安卓 RemoteClient 同契约：建目录、传文件、量远端大小、验连接。
/// 目录约定 basePath/<剧名>/<文件名>，ensureDir 后停在该目录内。
protocol RemoteUploadClient: AnyObject {
    func open() async throws
    func ensureDir(_ relative: String) async throws
    func upload(file: URL, name: String,
                progress: @escaping (Int64) -> Void) async throws
    func size(name: String) async throws -> Int64 // -1 = 协议/服务器不给
    func verify() async throws
    func close()
    func cancel()
}

enum RemoteClientFactory {
    static func make(_ config: RemoteServerConfig, password: String) throws -> RemoteUploadClient {
        switch config.kind {
        case .webdav: return WebDAVRemoteClient(config: config, password: password)
        case .ftp:
            if config.secure {
                throw APIError(message: "iOS 版暂不支持 FTPS（加密 FTP）：请改用明文 FTP（局域网）或 WebDAV(HTTPS)")
            }
            return FTPRemoteClient(config: config, password: password)
        case .smb:
            throw APIError(message: "iOS 不能直传 SMB（无系统 SMB 库，后端也不能直连）："
                           + "请给同一台 NAS 开 WebDAV，或把 SMB 配置加在安卓/电脑上由它中转")
        }
    }
}

/// WebDAV 上传：MKCOL 逐级建目录 + PUT 写文件，Basic 认证（与安卓同实现口径）。
/// insecure 时忽略证书校验（家用 NAS 自签证书）。
final class WebDAVRemoteClient: NSObject, RemoteUploadClient, URLSessionTaskDelegate {
    private let config: RemoteServerConfig
    private let password: String
    private var session: URLSession!
    private var currentDirSegments: [String] = []
    private let lock = NSLock()
    private var continuations: [Int: CheckedContinuation<Void, Error>] = [:]
    private var progressHandlers: [Int: (Int64) -> Void] = [:]
    private var sentBytes: [Int: Int64] = [:]

    init(config: RemoteServerConfig, password: String) {
        self.config = config
        self.password = password
        super.init()
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 3600
        cfg.timeoutIntervalForResource = 6 * 3600
        session = URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
    }

    private func url(segments: [String]) -> URL? {
        var components = URLComponents()
        components.scheme = config.secure ? "https" : "http"
        components.host = config.host
        components.port = config.effectivePort
        components.path = "/" + segments.joined(separator: "/")
        return components.url
    }
    private func authorized(_ request: inout URLRequest) {
        if !config.user.isEmpty || !password.isEmpty {
            let raw = "\(config.user):\(password)"
            let encoded = Data(raw.utf8).base64EncodedString()
            request.setValue("Basic \(encoded)", forHTTPHeaderField: "Authorization")
        }
        request.setValue("Veyra-iOS", forHTTPHeaderField: "User-Agent")
    }
    private func failure(status: Int, what: String) -> APIError {
        let hint: String
        switch status {
        case 401: hint = "用户名或密码错误（401）"
        case 403: hint = "没有写入权限（403）"
        case 404: hint = "远程目录不存在（404）"
        case 409: hint = "上级目录不存在（409），请检查远程目录设置"
        case 507: hint = "服务器空间不足（507）"
        default: hint = "服务器返回 \(status)"
        }
        return APIError(message: "\(what)失败：\(hint)", status: status)
    }

    func open() async throws {
        try await ensureDir("")
    }
    func ensureDir(_ relative: String) async throws {
        let all = DRUtil.segments(config.path) + DRUtil.segments(relative)
        currentDirSegments = all
        guard !all.isEmpty else { return }
        for i in 1...all.count {
            guard let url = url(segments: Array(all.prefix(i))) else {
                throw APIError(message: "远程地址无效")
            }
            var request = URLRequest(url: url, timeoutInterval: 30)
            request.httpMethod = "MKCOL"
            authorized(&request)
            let (_, response) = try await session.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            // 201 新建；405 = 已存在（WebDAV 规范）；200/204 个别实现
            if [200, 201, 204, 405].contains(status) { continue }
            throw failure(status: status, what: "创建目录")
        }
    }
    func upload(file: URL, name: String,
                progress: @escaping (Int64) -> Void) async throws {
        guard let url = url(segments: currentDirSegments + [name]) else {
            throw APIError(message: "远程地址无效")
        }
        var request = URLRequest(url: url, timeoutInterval: 3600)
        request.httpMethod = "PUT"
        request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        authorized(&request)
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let task = session.uploadTask(with: request, fromFile: file)
            lock.lock()
            continuations[task.taskIdentifier] = continuation
            progressHandlers[task.taskIdentifier] = progress
            sentBytes[task.taskIdentifier] = 0
            lock.unlock()
            task.resume()
        }
    }
    func size(name: String) async throws -> Int64 {
        guard let url = url(segments: currentDirSegments + [name]) else { return -1 }
        var head = URLRequest(url: url, timeoutInterval: 30)
        head.httpMethod = "HEAD"
        authorized(&head)
        if let (_, response) = try? await session.data(for: head),
           let http = response as? HTTPURLResponse,
           (200..<300).contains(http.statusCode),
           let length = http.value(forHTTPHeaderField: "Content-Length"),
           let value = Int64(length.trimmingCharacters(in: .whitespaces)) {
            return value
        }
        // 有的 WebDAV 不给 HEAD：Range 取 1 字节，从 Content-Range 读总长
        var ranged = URLRequest(url: url, timeoutInterval: 30)
        ranged.setValue("bytes=0-0", forHTTPHeaderField: "Range")
        authorized(&ranged)
        guard let (_, response) = try? await session.data(for: ranged),
              let http = response as? HTTPURLResponse,
              let range = http.value(forHTTPHeaderField: "Content-Range"),
              let slash = range.lastIndex(of: "/"),
              let value = Int64(range[range.index(after: slash)...]
                .trimmingCharacters(in: .whitespaces)) else { return -1 }
        return value
    }
    func verify() async throws {
        try await ensureDir("")
        guard let url = url(segments: DRUtil.segments(config.path)) else {
            throw APIError(message: "远程地址无效")
        }
        var request = URLRequest(url: url, timeoutInterval: 30)
        request.httpMethod = "HEAD"
        authorized(&request)
        let (_, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 401 { throw APIError(message: "用户名或密码错误（401）", status: 401) }
        if status == 403 { throw APIError(message: "没有访问权限（403）", status: 403) }
        if status == 404 { throw APIError(message: "远程目录不存在（404）", status: 404) }
    }
    func close() { session.finishTasksAndInvalidate() }
    func cancel() { session.invalidateAndCancel() }

    // URLSessionTaskDelegate
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    didSendBodyData bytesSent: Int64,
                    totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        lock.lock()
        let handler = progressHandlers[task.taskIdentifier]
        let previous = sentBytes[task.taskIdentifier] ?? 0
        sentBytes[task.taskIdentifier] = totalBytesSent
        lock.unlock()
        handler?(totalBytesSent - previous)
    }
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    didCompleteWithError error: Error?) {
        lock.lock()
        let continuation = continuations.removeValue(forKey: task.taskIdentifier)
        progressHandlers.removeValue(forKey: task.taskIdentifier)
        sentBytes.removeValue(forKey: task.taskIdentifier)
        lock.unlock()
        guard let continuation else { return }
        if let error {
            continuation.resume(throwing: error)
            return
        }
        let status = (task.response as? HTTPURLResponse)?.statusCode ?? 0
        if (200..<300).contains(status) {
            continuation.resume()
        } else {
            continuation.resume(throwing: failure(status: status, what: "上传"))
        }
    }
    func urlSession(_ session: URLSession,
                    didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        if config.insecure, challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
           let trust = challenge.protectionSpace.serverTrust {
            completionHandler(.useCredential, URLCredential(trust: trust))
        } else {
            completionHandler(.performDefaultHandling, nil)
        }
    }
}

/// FTP 上传（Network 框架 NWConnection，最小被动模式流程）：
/// 登录 → TYPE I → 逐级 CWD/MKD → PASV → STOR 流式发送 → SIZE 校验。
/// 只做明文 FTP；FTPS 见 RemoteClientFactory 的如实报错。
final class FTPRemoteClient: RemoteUploadClient {
    private let config: RemoteServerConfig
    private let password: String
    private var control: NWConnection?
    private var baseHome = ""
    private let lock = NSLock()
    private var buffer = Data()
    private var readyLines: [String] = []
    private var lineWaiters: [CheckedContinuation<String, Error>] = []
    private var receiveFailure: Error?

    init(config: RemoteServerConfig, password: String) {
        self.config = config
        self.password = password
    }

    func open() async throws {
        let connection = try await connect(host: config.host, port: config.effectivePort)
        control = connection
        startReceiving(on: connection)
        let greeting = try await readReply()
        guard greeting.code == 220 else {
            throw APIError(message: "服务器拒绝连接：\(greeting.text)")
        }
        let user = config.user.isEmpty ? "anonymous" : config.user
        let pass = config.user.isEmpty ? "anonymous@" : password
        var reply = try await command("USER \(user)")
        if reply.code == 331 {
            reply = try await command("PASS \(pass)")
        }
        guard reply.code == 230 else {
            throw APIError(message: "FTP 登录失败：\(reply.text)")
        }
        _ = try? await command("OPTS UTF8 ON") // 中文剧名必需，不支持则忽略
        reply = try await command("TYPE I")
        guard reply.code == 200 else {
            throw APIError(message: "FTP 切换二进制模式失败：\(reply.text)")
        }
        let baseSegments = DRUtil.segments(config.path)
        if !baseSegments.isEmpty { try await enterPath(baseSegments) }
        baseHome = (try? await printWorkingDirectory()) ?? ""
    }
    func ensureDir(_ relative: String) async throws {
        try await goHome()
        let segments = DRUtil.segments(relative)
        if !segments.isEmpty { try await enterPath(segments) }
    }
    func upload(file: URL, name: String,
                progress: @escaping (Int64) -> Void) async throws {
        let dataConnection = try await openPassiveDataConnection()
        let reply = try await command("STOR \(name)")
        guard reply.code == 150 || reply.code == 125 else {
            dataConnection.cancel()
            throw APIError(message: "上传 \(name) 失败：\(reply.text)")
        }
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        while true {
            let chunk = try handle.read(upToCount: 64 * 1024) ?? Data()
            if chunk.isEmpty { break }
            try await send(chunk, on: dataConnection)
            progress(Int64(chunk.count))
        }
        dataConnection.cancel() // 关闭数据连接 = 文件结束
        let done = try await readReply()
        guard done.code == 226 || done.code == 250 else {
            throw APIError(message: "上传 \(name) 未确认完成：\(done.text)")
        }
    }
    func size(name: String) async throws -> Int64 {
        let reply = try await command("SIZE \(name)")
        guard reply.code == 213,
              let value = Int64(reply.text.split(separator: " ").last ?? "") else { return -1 }
        return value
    }
    func verify() async throws {
        let reply = try await command("NOOP")
        guard reply.code == 200 else { throw APIError(message: "服务器无响应") }
        _ = try await printWorkingDirectory()
    }
    func close() {
        if let control {
            let line = Data("QUIT\r\n".utf8)
            control.send(content: line, completion: .contentProcessed { _ in })
            control.cancel()
        }
        control = nil
    }
    func cancel() {
        control?.cancel()
        control = nil
        failWaiters(APIError(message: "已取消"))
    }

    // MARK: 内部协议实现
    private func connect(host: String, port: Int) async throws -> NWConnection {
        guard let nwPort = NWEndpoint.Port(rawValue: UInt16(clamping: port)) else {
            throw APIError(message: "端口无效")
        }
        let connection = NWConnection(
            host: NWEndpoint.Host(host), port: nwPort, using: .tcp)
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            var resumed = false
            let resumeLock = NSLock()
            func resumeOnce(_ result: Result<Void, Error>) {
                resumeLock.lock()
                defer { resumeLock.unlock() }
                guard !resumed else { return }
                resumed = true
                switch result {
                case .success: continuation.resume()
                case .failure(let error): continuation.resume(throwing: error)
                }
            }
            connection.stateUpdateHandler = { state in
                switch state {
                case .ready: resumeOnce(.success(()))
                case .failed(let error): resumeOnce(.failure(error))
                case .cancelled: resumeOnce(.failure(APIError(message: "连接已取消")))
                default: break
                }
            }
            connection.start(queue: .global(qos: .userInitiated))
            DispatchQueue.global().asyncAfter(deadline: .now() + 20) {
                resumeOnce(.failure(APIError(message: "连接超时，请检查地址/端口/网络")))
            }
        }
        return connection
    }
    private func startReceiving(on connection: NWConnection) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) {
            [weak self] data, _, isComplete, error in
            guard let self else { return }
            if let data, !data.isEmpty { self.ingest(data) }
            if let error {
                self.failWaiters(error)
                return
            }
            if isComplete {
                self.failWaiters(APIError(message: "FTP 连接已断开"))
                return
            }
            self.startReceiving(on: connection)
        }
    }
    private func ingest(_ data: Data) {
        lock.lock()
        buffer.append(data)
        while let range = buffer.range(of: Data("\n".utf8)) {
            var lineData = buffer.subdata(in: buffer.startIndex..<range.lowerBound)
            buffer.removeSubrange(buffer.startIndex...range.lowerBound)
            if lineData.last == UInt8(ascii: "\r") { lineData.removeLast() }
            let line = String(data: lineData, encoding: .utf8) ?? ""
            if lineWaiters.isEmpty {
                readyLines.append(line)
            } else {
                lineWaiters.removeFirst().resume(returning: line)
            }
        }
        lock.unlock()
    }
    private func failWaiters(_ error: Error) {
        lock.lock()
        if receiveFailure == nil { receiveFailure = error }
        let waiters = lineWaiters
        lineWaiters = []
        lock.unlock()
        waiters.forEach { $0.resume(throwing: error) }
    }
    private func readLine() async throws -> String {
        try await withCheckedThrowingContinuation { continuation in
            lock.lock()
            if !readyLines.isEmpty {
                let line = readyLines.removeFirst()
                lock.unlock()
                continuation.resume(returning: line)
            } else if let receiveFailure {
                lock.unlock()
                continuation.resume(throwing: receiveFailure)
            } else {
                lineWaiters.append(continuation)
                lock.unlock()
            }
        }
    }
    private func readReply() async throws -> (code: Int, text: String) {
        var lines: [String] = []
        var code = 0
        while true {
            let line = try await readLine()
            lines.append(line)
            if lines.count == 1 {
                code = Int(line.prefix(3)) ?? 0
                // 多行回复 "220-..." 直到 "220 ..." 结束
                if line.count > 3 && line[line.index(line.startIndex, offsetBy: 3)] == "-" {
                    continue
                }
                break
            }
            if line.hasPrefix("\(code) ") || line == "\(code)" { break }
        }
        return (code, lines.joined(separator: "\n"))
    }
    private func send(_ data: Data, on connection: NWConnection) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            connection.send(content: data, completion: .contentProcessed { error in
                if let error { continuation.resume(throwing: error) }
                else { continuation.resume() }
            })
        }
    }
    private func command(_ text: String) async throws -> (code: Int, text: String) {
        guard let control else { throw APIError(message: "FTP 未连接") }
        try await send(Data((text + "\r\n").utf8), on: control)
        return try await readReply()
    }
    private func enterPath(_ segments: [String]) async throws {
        for segment in segments {
            var reply = try await command("CWD \(segment)")
            if reply.code == 250 { continue }
            reply = try await command("MKD \(segment)")
            guard reply.code == 257 || reply.code == 250 else {
                // 已存在但进不去多半是权限问题，再试一次 CWD 给出真实错误
                let retry = try await command("CWD \(segment)")
                if retry.code == 250 { continue }
                throw APIError(message: "无法创建远程目录 \(segment)：\(reply.text)")
            }
            reply = try await command("CWD \(segment)")
            guard reply.code == 250 else {
                throw APIError(message: "无法进入远程目录 \(segment)：\(reply.text)")
            }
        }
    }
    private func printWorkingDirectory() async throws -> String {
        let reply = try await command("PWD")
        guard reply.code == 257 else { throw APIError(message: "无法获取远程目录") }
        // 257 "/path" is current directory（路径内引号以双写转义）
        if let first = reply.text.firstIndex(of: "\""),
           let last = reply.text.lastIndex(of: "\""), first < last {
            return String(reply.text[reply.text.index(after: first)..<last])
                .replacingOccurrences(of: "\"\"", with: "\"")
        }
        return ""
    }
    private func goHome() async throws {
        guard !baseHome.isEmpty else { return }
        _ = try await command("CWD \(baseHome)")
    }
    private func openPassiveDataConnection() async throws -> NWConnection {
        let reply = try await command("PASV")
        guard reply.code == 227,
              let open = reply.text.firstIndex(of: "("),
              let close = reply.text.firstIndex(of: ")"), open < close else {
            throw APIError(message: "FTP 被动模式失败：\(reply.text)")
        }
        let numbers = reply.text[reply.text.index(after: open)..<close]
            .split(separator: ",").compactMap { Int($0.trimmingCharacters(in: .whitespaces)) }
        guard numbers.count == 6 else { throw APIError(message: "FTP 被动模式地址解析失败") }
        let host = numbers[0...3].map { String($0) }.joined(separator: ".")
        let port = numbers[4] * 256 + numbers[5]
        return try await connect(host: host, port: port)
    }
}

// MARK: - 远程传输队列（本机文件 → 远程服务器，串行）

struct TransferFile: Codable, Hashable {
    var relativePath: String // 相对 Documents 的路径（绝对路径变化时仍能找回）
    var name: String
    var size: Int64
    var url: URL {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        return docs.appendingPathComponent(relativePath)
    }
    init(url: URL, name: String) {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        if url.path.hasPrefix(docs.path + "/") {
            relativePath = String(url.path.dropFirst(docs.path.count + 1))
        } else {
            relativePath = url.path
        }
        self.name = name
        size = DRUtil.fileSize(url)
    }
}

struct TransferJob: Identifiable, Codable, Hashable {
    enum Status: String, Codable {
        case queued, running, done, failed, canceled
        var label: String {
            switch self {
            case .queued: return "排队中"
            case .running: return "传输中"
            case .done: return "已完成"
            case .failed: return "失败"
            case .canceled: return "已取消"
            }
        }
    }
    var id: String
    var serverId: String
    var serverName: String
    var title: String
    var dirName: String
    var files: [TransferFile]
    var status: Status
    var detail: String
    var doneFiles: Int
    var bytes: Int64
    var totalBytes: Int64
    var offlinePackId: String // 传完清理本地时删这个离线包，空 = 不清理
    var cleanupLocal: Bool
    var createdAt: Double
    var percent: Double {
        totalBytes > 0 ? min(1, Double(bytes) / Double(totalBytes)) : 0
    }
}

/// 「传到远程服务器」串行队列（与安卓 RemoteTransfer 同口径）：
/// 一部剧 → 远端同名文件夹 → 逐文件上传 → 逐文件量远端大小校验 →
/// 全部对得上且配置 cleanup 时才删本地。
@MainActor
final class RemoteTransferCenter: ObservableObject {
    static let shared = RemoteTransferCenter()
    @Published private(set) var jobs: [TransferJob] = []
    private var worker: Task<Void, Never>? = nil
    private var activeClient: RemoteUploadClient? = nil
    private var canceledIds: Set<String> = []
    private let defaultsKey = "remoteTransferJobs.v1"

    init() { load() }

    private func load() {
        guard let data = UserDefaults.standard.data(forKey: defaultsKey),
              let list = try? JSONDecoder().decode([TransferJob].self, from: data)
        else { jobs = []; return }
        jobs = list.map { job in
            var j = job
            if j.status == .running || j.status == .queued {
                j.status = .failed
                j.detail = "已中断（应用重启），可重试"
            }
            return j
        }
    }
    private func persist() {
        if let data = try? JSONEncoder().encode(Array(jobs.prefix(40))) {
            UserDefaults.standard.set(data, forKey: defaultsKey)
        }
    }
    private func update(id: String, persist: Bool = true,
                        _ mutate: (inout TransferJob) -> Void) {
        guard let idx = jobs.firstIndex(where: { $0.id == id }) else { return }
        mutate(&jobs[idx])
        if persist { self.persist() }
    }

    /// 把一个离线包传到远程服务器。HLS 离线包（.movpkg 目录）不能当单文件传，
    /// 会被跳过并在 detail 里说明；一集可传文件都没有时直接抛错。
    @discardableResult
    func enqueuePack(_ pack: OfflineSeriesPack, server: RemoteServerConfig) throws -> TransferJob {
        var files: [TransferFile] = []
        var skippedHLS = 0
        for episode in pack.episodes where episode.status == .done {
            guard let url = DownloadRemoteCenter.shared.localURL(for: episode) else { continue }
            if episode.kind == .hls { skippedHLS += 1; continue }
            files.append(TransferFile(
                url: url,
                name: "\(DRUtil.sanitize(pack.title)) 第\(episode.episode)集.mp4"))
        }
        guard !files.isEmpty else {
            throw APIError(message: skippedHLS > 0
                ? "这部剧是 HLS 离线包，不能当单个文件上传；请改选后端远程存储目标（后端下载合并后传）"
                : "还没有下完的分集可传")
        }
        let note = skippedHLS > 0 ? "（\(skippedHLS) 集 HLS 离线包已跳过）" : ""
        return try enqueue(title: pack.title, dirName: DRUtil.sanitize(pack.title),
                           files: files, server: server,
                           offlinePackId: skippedHLS == 0 ? pack.id : "",
                           cleanupLocal: server.cleanup && skippedHLS == 0,
                           note: note)
    }

    /// 通用入队：任意本机文件 → 远程 dirName 目录
    @discardableResult
    func enqueue(title: String, dirName: String, files: [TransferFile],
                 server: RemoteServerConfig, offlinePackId: String = "",
                 cleanupLocal: Bool = false, note: String = "") throws -> TransferJob {
        // 先按工厂规则校验（SMB/FTPS 在这里就如实报错，不排一个必失败的任务）
        _ = try RemoteClientFactory.make(server, password: "")
        let job = TransferJob(
            id: UUID().uuidString.replacingOccurrences(of: "-", with: "")
                .lowercased().prefix(12).description,
            serverId: server.id, serverName: server.name, title: title,
            dirName: DRUtil.sanitize(dirName), files: files, status: .queued,
            detail: "排队中\(note)", doneFiles: 0, bytes: 0,
            totalBytes: files.reduce(0) { $0 + $1.size },
            offlinePackId: offlinePackId, cleanupLocal: cleanupLocal,
            createdAt: Date().timeIntervalSince1970)
        jobs.insert(job, at: 0)
        if jobs.count > 40 { jobs = Array(jobs.prefix(40)) }
        persist()
        startWorkerIfNeeded()
        return job
    }

    func cancel(id: String) {
        canceledIds.insert(id)
        update(id: id) {
            if $0.status == .queued || $0.status == .running {
                $0.status = .canceled
                $0.detail = "已取消"
            }
        }
        activeClient?.cancel()
    }
    func retry(id: String) {
        guard let job = jobs.first(where: { $0.id == id }),
              job.status == .failed || job.status == .canceled else { return }
        canceledIds.remove(id)
        update(id: id) {
            $0.status = .queued
            $0.detail = "排队中"
            $0.doneFiles = 0
            $0.bytes = 0
        }
        startWorkerIfNeeded()
    }
    func remove(id: String) {
        if jobs.first(where: { $0.id == id })?.status == .running { cancel(id: id) }
        jobs.removeAll { $0.id == id }
        persist()
    }

    private func startWorkerIfNeeded() {
        guard worker == nil else { return }
        worker = Task { [weak self] in
            while let self, let next = self.jobs.last(where: { $0.status == .queued }) {
                await self.run(jobId: next.id)
            }
            self?.worker = nil
        }
    }

    private func run(jobId: String) async {
        guard let job = jobs.first(where: { $0.id == jobId }) else { return }
        guard let server = RemoteServerStore.shared.server(id: job.serverId) else {
            update(id: jobId) {
                $0.status = .failed
                $0.detail = "远程服务器配置已删除，请重新选择"
            }
            return
        }
        update(id: jobId) { $0.status = .running; $0.detail = "连接服务器…" }
        let password = RemoteServerStore.shared.password(for: server.id)
        var unverified = 0
        do {
            let client = try RemoteClientFactory.make(server, password: password)
            activeClient = client
            defer { client.close(); activeClient = nil }
            try await client.open()
            try await client.ensureDir(job.dirName)
            for (index, file) in job.files.enumerated() {
                if canceledIds.contains(jobId) { return }
                guard FileManager.default.fileExists(atPath: file.url.path) else {
                    update(id: jobId) { $0.doneFiles = index + 1 }
                    continue
                }
                update(id: jobId) {
                    $0.detail = "上传 \(file.name)（\(index + 1)/\(job.files.count)）"
                }
                try await client.upload(file: file.url, name: file.name) { [weak self] delta in
                    Task { @MainActor in
                        self?.update(id: jobId, persist: false) { $0.bytes += delta }
                    }
                }
                // 传完量远端大小：对不上说明传残了，绝不能删本地
                let remote = (try? await client.size(name: file.name)) ?? -1
                if remote >= 0 && remote != file.size { unverified += 1 }
                update(id: jobId) { $0.doneFiles = index + 1 }
            }
            if canceledIds.contains(jobId) { return }
            update(id: jobId) {
                $0.status = .done
                $0.bytes = max($0.bytes, $0.totalBytes)
                $0.detail = "已传到 \(server.name) / \(job.dirName)"
                    + (unverified > 0 ? "（有 \(unverified) 个文件大小对不上，本地已保留）" : "")
            }
            if job.cleanupLocal && unverified == 0 && !job.offlinePackId.isEmpty {
                DownloadRemoteCenter.shared.deletePack(id: job.offlinePackId)
                update(id: jobId) { $0.detail += "，本地已清理" }
            }
        } catch {
            if canceledIds.contains(jobId) { return }
            update(id: jobId) {
                $0.status = .failed
                $0.detail = "传输失败：\(error.localizedDescription)"
            }
        }
    }
}

// MARK: - 设备互通（注册 / 心跳轮询 / 接收下载与投屏指令）

/// 后端推来的投屏指令（payload 形态与 /api/devices/cast 一致）
struct CastCommand: Identifiable, Hashable {
    var id: String // commandId
    var source: String
    var seriesId: String
    var title: String
    var cover: String
    var episode: Int
    var positionMs: Double
    var durationMs: Double
    var item: Item { Item(id: seriesId, title: title, cover: cover) }
}

/// 设备中继 iOS 端：把本机注册为 platform=ios 设备，心跳上报离线包摘要 +
/// 远程服务器配置（SMB 除外，理由见文件头），每 40 秒轮询领取指令：
///  - download：本机直下分集（payload 带 remote 时下完自动上传；SMB 中转如实回执失败）
///  - cast：发布 pendingCast 给集成层呈现 CastReceiverView
/// 后端在线判定窗口 90 秒，40 秒一轮与安卓一致。
@MainActor
final class DeviceLinkCenter: ObservableObject {
    static let shared = DeviceLinkCenter()
    @Published private(set) var devices: [DeviceInfo] = []
    @Published private(set) var isPolling = false
    @Published private(set) var lastError: String? = nil
    @Published var pendingCast: CastCommand? = nil

    private var pollTask: Task<Void, Never>? = nil
    private weak var appRef: AppState? = nil

    /// 稳定设备标识（后端要求 [A-Za-z0-9_-]{8,64}）
    var deviceId: String {
        let key = "veyraDeviceId"
        if let saved = UserDefaults.standard.string(forKey: key),
           saved.count >= 8, saved.count <= 64 {
            return saved
        }
        let id = "veyraios" + UUID().uuidString
            .replacingOccurrences(of: "-", with: "").lowercased().prefix(32).description
        UserDefaults.standard.set(id, forKey: key)
        return id
    }
    var deviceName: String {
        if let custom = UserDefaults.standard.string(forKey: "veyraDeviceName"),
           !custom.trimmingCharacters(in: .whitespaces).isEmpty {
            return custom
        }
        let name = UIDevice.current.name.trimmingCharacters(in: .whitespaces)
        return name.isEmpty ? "iPhone" : name
    }
    /// 本机改名存本地，心跳上报时用它（否则下一次 register 会把后端改名覆盖回去）
    func setCustomName(_ name: String) {
        UserDefaults.standard.set(
            name.trimmingCharacters(in: .whitespaces), forKey: "veyraDeviceName")
        objectWillChange.send()
    }
    var appVersion: String {
        Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? ""
    }

    func startPolling(app: AppState) {
        appRef = app
        guard pollTask == nil else { return }
        isPolling = true
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                if let self, let app = self.appRef, !app.token.isEmpty {
                    await self.register(app: app)
                    await self.pollOnce(app: app)
                }
                try? await Task.sleep(nanoseconds: 40_000_000_000)
            }
            self?.isPolling = false
        }
    }
    func stopPolling() {
        pollTask?.cancel()
        pollTask = nil
        isPolling = false
    }
    func clearCast() { pendingCast = nil }

    /// 注册/心跳：上报本机信息、离线包摘要、远程服务器配置（不含 SMB）
    @discardableResult
    func register(app: AppState) async -> Bool {
        let tasks: [JSONDict] = DownloadRemoteCenter.shared.packs.prefix(20).map { pack in
            [
                "id": pack.id, "title": pack.title, "cover": pack.cover,
                "status": pack.isComplete ? "done" : "downloading",
                "percent": Int(pack.progress * 100),
                "doneCount": pack.doneCount, "totalCount": pack.episodes.count,
                "episodeCount": pack.episodes.count,
                "merged": false, // iOS 是分集离线包，没有合并单文件，如实报 false
                // 已落盘 mp4 分集集号：其他设备未合并也能逐集播（局域网 /file）
                "episodes": pack.episodes
                    .filter { $0.status == .done && $0.kind == .file }
                    .map { $0.episode },
            ]
        }
        let remotes: [JSONDict] = RemoteServerStore.shared.servers
            .filter { $0.kind != .smb } // SMB 中转指令不能推回 iPhone（不能直传）
            .map { $0.backendPayload(password: RemoteServerStore.shared.password(for: $0.id)) }
        do {
            let lan = IOSLanMediaServer.shared.info()
            var body: JSONDict = [
                "id": deviceId, "name": deviceName, "model": UIDevice.current.model,
                "brand": "Apple", "platform": "ios", "appVersion": appVersion,
                "tasks": tasks, "remotes": remotes,
            ]
            if let lan { body["lan"] = lan }
            _ = try await app.request("/api/devices/register", method: "POST",
                                      body: body, timeout: 15)
            lastError = nil
            return true
        } catch {
            lastError = error.localizedDescription
            return false
        }
    }

    func refreshDevices(app: AppState) async {
        if let list = try? await app.backendDevices() { devices = list }
    }

    /// 轮询一次并执行指令（未注册时先注册再领）
    func pollOnce(app: AppState) async {
        do {
            let d: JSONDict
            do {
                d = try await app.request("/api/devices/poll", method: "POST",
                                          body: ["id": deviceId], timeout: 15)
            } catch let error as APIError where error.status == 404 {
                guard await register(app: app) else { return }
                d = try await app.request("/api/devices/poll", method: "POST",
                                          body: ["id": deviceId], timeout: 15)
            }
            for command in d.arr("commands") {
                await handle(command: command, app: app)
            }
        } catch {
            lastError = error.localizedDescription
        }
    }

    private func ack(app: AppState, commandId: String, ok: Bool, error: String = "") async {
        _ = try? await app.request("/api/devices/ack", method: "POST", body: [
            "deviceId": deviceId, "id": commandId, "ok": ok, "error": error,
        ], timeout: 15)
    }

    private func handle(command: JSONDict, app: AppState) async {
        let commandId = command.str("id")
        let type = command.str("type")
        let payload = command.dict("payload")
        switch type {
        case "cast":
            pendingCast = CastCommand(
                id: commandId,
                source: payload.str("source").isEmpty ? "hongguo" : payload.str("source"),
                seriesId: payload.str("seriesId"), title: payload.str("title"),
                cover: payload.str("cover"),
                episode: max(1, payload.int("episode")),
                positionMs: payload.dbl("position"),
                durationMs: payload.dbl("duration"))
            await ack(app: app, commandId: commandId, ok: true)
        case "download":
            await handleDownload(commandId: commandId, payload: payload, app: app)
        default:
            await ack(app: app, commandId: commandId, ok: false,
                      error: "iOS 版不支持的指令类型：\(type)")
        }
    }

    private func handleDownload(commandId: String, payload: JSONDict, app: AppState) async {
        let source = payload.str("source").isEmpty ? "hongguo" : payload.str("source")
        let item = Item(id: payload.str("seriesId"), title: payload.str("title"),
                        cover: payload.str("cover"))
        let numbers = (payload["episodes"] as? [Any] ?? [])
            .compactMap { ($0 as? NSNumber)?.intValue }
            .filter { $0 > 0 }
        guard !item.id.isEmpty, !numbers.isEmpty else {
            await ack(app: app, commandId: commandId, ok: false, error: "下载指令缺少剧集或集数")
            return
        }
        // 中转指令带 remote 配置：先落本机配置，下完整包自动上传
        var autoTransferServerId: String? = nil
        let remote = payload.dict("remote")
        if !remote.isEmpty {
            let config = RemoteServerConfig(backend: remote)
            if config.kind == .smb {
                await ack(app: app, commandId: commandId, ok: false,
                          error: "iOS 不能中转 SMB：请给 NAS 开 WebDAV，或选安卓/电脑中转")
                app.showToast("收到 SMB 中转指令，iOS 无法执行")
                return
            }
            if config.kind == .ftp && config.secure {
                await ack(app: app, commandId: commandId, ok: false,
                          error: "iOS 暂不支持 FTPS 中转")
                return
            }
            if let saved = try? RemoteServerStore.shared.save(
                config, password: config.password.isEmpty ? nil : config.password) {
                autoTransferServerId = saved.id
            }
        }
        do {
            let episodes = numbers.map { Episode(number: $0, vid: "") }
            _ = try await DownloadRemoteCenter.shared.enqueueDirect(
                app: app, item: item, episodes: episodes, album: false,
                sourceOverride: source, autoTransferServerId: autoTransferServerId)
            await ack(app: app, commandId: commandId, ok: true)
            app.showToast("已开始下载《\(item.title)》\(numbers.count) 集到本机")
        } catch {
            await ack(app: app, commandId: commandId, ok: false,
                      error: error.localizedDescription)
        }
    }
}

// MARK: - 更新检查（IPA 下载 + 自签重装引导；热更新替代说明）

struct AppUpdateInfo: Hashable {
    var version: String
    var downloadURL: URL? // 后端缓存包地址（已拼成绝对地址），空 = 包还没拉好
    var size: Int64
    var notes: String
    var ready: Bool
    var currentVersion: String
    var isNewer: Bool { DRUtil.compareVersion(version, currentVersion) > 0 }
}

@MainActor
final class UpdateCenter: ObservableObject {
    static let shared = UpdateCenter()
    @Published private(set) var info: AppUpdateInfo? = nil
    @Published private(set) var checking = false
    @Published private(set) var downloading = false
    @Published private(set) var downloadProgress: Double = 0
    @Published private(set) var downloadedIPA: URL? = nil
    @Published private(set) var lastError: String? = nil
    @Published private(set) var remoteConfigNote: String? = nil

    var currentVersion: String {
        Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.0.0"
    }
    static let reinstallNote = "iOS 不能在 App 内自装更新：下载 IPA 后点「分享 / 保存到文件」，"
        + "再用 AltStore / SideStore 导入自签安装（与首次安装相同，数据保留）。"
        + "免费签名 7 天过期，需电脑在同一 WiFi 续签。"
    static let hotUpdateNote = "iOS 不能热更新下代码（系统禁止），安卓的资源热更新在 iOS 没有对应物。"
        + "替代路径：私密源解析与站点规则都在后端（/api/sources 网关），后端升级即全端生效，"
        + "iOS 重新拉一次源列表即可；界面与功能变更走整包 IPA 更新。"

    /// 查 /api/app/latest?platform=ios。manual 时先触发后端当场拉包，
    /// 包还没就绪（ready=false/url 空）时等几轮再看，与安卓手动检查同策略。
    @discardableResult
    func check(app: AppState, manual: Bool) async -> AppUpdateInfo? {
        checking = true
        defer { checking = false }
        if manual {
            _ = try? await app.request("/api/update/check?channel=ios",
                                       method: "POST", body: [:], auth: false, timeout: 15)
        }
        for attempt in 0..<(manual ? 6 : 1) {
            if attempt > 0 { try? await Task.sleep(nanoseconds: 1_200_000_000) }
            do {
                let d = try await app.request(
                    "/api/app/latest?platform=ios&current=\(currentVersion)",
                    auth: false, timeout: 20)
                let rawURL = d.str("url")
                let url: URL? = rawURL.isEmpty ? nil
                    : URL(string: rawURL.hasPrefix("/") ? app.backend + rawURL : rawURL)
                let result = AppUpdateInfo(
                    version: d.str("version"), downloadURL: url,
                    size: Int64(d.dbl("size")), notes: d.str("notes"),
                    ready: d.bool("ready"), currentVersion: currentVersion)
                info = result
                lastError = nil
                if !result.isNewer || result.downloadURL != nil { return result }
                // 有新版但后端还没拉到包：手动检查时继续等，自动检查直接返回提示
            } catch {
                lastError = error.localizedDescription
                return info
            }
        }
        return info
    }

    /// 下载 IPA 到 Documents/Updates/，校验 zip 魔数后供分享/保存。
    @discardableResult
    func downloadIPA(app: AppState) async throws -> URL {
        guard let info, let url = info.downloadURL else {
            throw APIError(message: "更新包还没准备好，稍后再试")
        }
        downloading = true
        downloadProgress = 0
        defer { downloading = false }
        let delegate = ProgressDownloadDelegate { [weak self] fraction in
            Task { @MainActor in self?.downloadProgress = fraction }
        }
        let session = URLSession(configuration: .default, delegate: delegate, delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        let tmp = try await delegate.download(url: url, session: session)
        let dir = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Updates", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let dest = dir.appendingPathComponent("Veyra-iOS-\(info.version).ipa")
        try? FileManager.default.removeItem(at: dest)
        try FileManager.default.moveItem(at: tmp, to: dest)
        let size = DRUtil.fileSize(dest)
        let head = (try? FileHandle(forReadingFrom: dest).read(upToCount: 2)) ?? nil
        guard size > 100_000, head == Data([0x50, 0x4B]) else { // IPA 是 zip，PK 开头
            try? FileManager.default.removeItem(at: dest)
            throw APIError(message: "下载到的不是有效的 IPA（\(size) 字节），已丢弃")
        }
        downloadedIPA = dest
        downloadProgress = 1
        return dest
    }

    /// 热更新替代：重新拉后端源列表（站点规则在后端，升级后端即生效）
    func refreshRemoteConfig(app: AppState) async {
        await app.loadSites()
        remoteConfigNote = "已重新拉取后端源列表（\(app.sites.count) 个私密源）。"
            + "站点规则在后端维护，后端升级后这里自动生效，无需更新 App。"
    }
}

/// 带进度的单文件下载代理（IPA 下载用）
final class ProgressDownloadDelegate: NSObject, URLSessionDownloadDelegate {
    private let onProgress: (Double) -> Void
    private var continuation: CheckedContinuation<URL, Error>? = nil
    private let lock = NSLock()
    init(onProgress: @escaping (Double) -> Void) { self.onProgress = onProgress }

    func download(url: URL, session: URLSession) async throws -> URL {
        try await withCheckedThrowingContinuation { continuation in
            lock.lock()
            self.continuation = continuation
            lock.unlock()
            session.downloadTask(with: url).resume()
        }
    }
    private func finish(_ result: Result<URL, Error>) {
        lock.lock()
        let continuation = self.continuation
        self.continuation = nil
        lock.unlock()
        continuation?.resume(with: result)
    }
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                    didWriteData bytesWritten: Int64, totalBytesWritten: Int64,
                    totalBytesExpectedToWrite: Int64) {
        if totalBytesExpectedToWrite > 0 {
            onProgress(Double(totalBytesWritten) / Double(totalBytesExpectedToWrite))
        }
    }
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                    didFinishDownloadingTo location: URL) {
        let status = (downloadTask.response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            finish(.failure(APIError(message: "下载失败 HTTP \(status)", status: status)))
            return
        }
        // 临时文件回调后即删，先挪到自己的临时位置
        let dest = FileManager.default.temporaryDirectory
            .appendingPathComponent("veyra-update-\(UUID().uuidString).ipa")
        do {
            try FileManager.default.moveItem(at: location, to: dest)
            finish(.success(dest))
        } catch {
            finish(.failure(error))
        }
    }
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    didCompleteWithError error: Error?) {
        if let error { finish(.failure(error)) }
    }
}

// MARK: - 界面：本机离线包 + 传输任务

/// 「我的 → 下载」并列页：本机分集离线包（暂停/恢复/删除/连播/上传远程）
/// + 远程传输任务列表 + 合并说明。
/// iOS 局域网媒体服务：其他设备播本机已下载分集（mp4 型）。
/// GET /file/<packId 编码>/<集号>?t=<token>，支持 Range。
/// HLS 离线包（.movpkg）不能当 mp4 发，不在此服务内。
final class IOSLanMediaServer {
    static let shared = IOSLanMediaServer()
    private var listener: NWListener?
    private var port: UInt16 = 0
    private let token: String = {
        let key = "iosLanToken"
        if let saved = UserDefaults.standard.string(forKey: key),
           !saved.isEmpty { return saved }
        let fresh = UUID().uuidString.replacingOccurrences(of: "-", with: "")
        UserDefaults.standard.set(fresh, forKey: key)
        return fresh
    }()
    private let queue = DispatchQueue(label: "veyra.ios.lan")

    func info() -> JSONDict? {
        startIfNeeded()
        guard port > 0, let ip = Self.lanIPv4() else { return nil }
        return ["url": "http://\(ip):\(port)", "token": token]
    }

    private func startIfNeeded() {
        guard listener == nil else { return }
        guard let created = try? NWListener(using: .tcp) else { return }
        listener = created
        created.stateUpdateHandler = { [weak self] state in
            if case .ready = state {
                self?.port = created.port?.rawValue ?? 0
            }
        }
        created.newConnectionHandler = { [weak self] conn in
            self?.handle(conn)
        }
        created.start(queue: queue)
    }

    private static func lanIPv4() -> String? {
        var address: String? = nil
        var ifaddr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return nil }
        defer { freeifaddrs(ifaddr) }
        var ptr: UnsafeMutablePointer<ifaddrs>? = first
        while let cur = ptr {
            let name = String(cString: cur.pointee.ifa_name)
            if name == "en0", let addr = cur.pointee.ifa_addr,
               addr.pointee.sa_family == UInt8(AF_INET) {
                var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
                if getnameinfo(addr, socklen_t(addr.pointee.sa_len),
                               &host, socklen_t(host.count),
                               nil, 0, NI_NUMERICHOST) == 0 {
                    address = String(cString: host)
                }
            }
            ptr = cur.pointee.ifa_next
        }
        return address
    }

    private func handle(_ conn: NWConnection) {
        conn.start(queue: queue)
        conn.receive(minimumIncompleteLength: 1, maximumLength: 16384) {
            [weak self] data, _, _, _ in
            guard let self, let data,
                  let text = String(data: data, encoding: .utf8) else {
                conn.cancel(); return
            }
            self.respond(conn, request: text)
        }
    }

    private func respond(_ conn: NWConnection, request: String) {
        let lines = request.components(separatedBy: "\r\n")
        let parts = (lines.first ?? "").split(separator: " ")
        guard parts.count >= 2 else { conn.cancel(); return }
        let target = String(parts[1])
        let comps = URLComponents(string: "http://x" + target)
        let queryToken = comps?.queryItems?
            .first { $0.name == "t" }?.value ?? ""
        guard queryToken == token else {
            send(conn, status: "401 Unauthorized", body: Data())
            return
        }
        let segments = (comps?.path ?? "").split(separator: "/")
            .map(String.init)
        // ["file", packId, episode]
        guard segments.count == 3, segments[0] == "file",
              let episode = Int(segments[2]) else {
            send(conn, status: "404 Not Found", body: Data())
            return
        }
        let packId = segments[1].removingPercentEncoding ?? segments[1]
        Task { @MainActor in
            let record = DownloadRemoteCenter.shared.downloads.first {
                $0.packId == packId && $0.episode == episode
                    && $0.status == .done && $0.kind == .file
            }
            guard let record,
                  let url = DownloadRemoteCenter.shared.localURL(for: record),
                  let attrs = try? FileManager.default
                      .attributesOfItem(atPath: url.path),
                  let size = (attrs[.size] as? NSNumber)?.int64Value,
                  size > 0 else {
                self.send(conn, status: "404 Not Found", body: Data())
                return
            }
            var start: Int64 = 0
            var end: Int64 = size - 1
            var partial = false
            for line in lines where line.lowercased().hasPrefix("range:") {
                let spec = line.dropFirst(6)
                    .trimmingCharacters(in: .whitespaces)
                    .replacingOccurrences(of: "bytes=", with: "")
                let bounds = spec.split(separator: "-",
                                        omittingEmptySubsequences: false)
                if bounds.count == 2 {
                    start = Int64(bounds[0]) ?? 0
                    end = bounds[1].isEmpty ? size - 1
                        : min(Int64(bounds[1]) ?? size - 1, size - 1)
                    partial = true
                }
            }
            guard start < size, start <= end,
                  let handle = try? FileHandle(forReadingFrom: url) else {
                self.send(conn, status: "416 Range Not Satisfiable",
                          body: Data())
                return
            }
            try? handle.seek(toOffset: UInt64(start))
            let length = Int(end - start + 1)
            let body = (try? handle.read(upToCount: length)) ?? Data()
            try? handle.close()
            var head = "HTTP/1.1 \(partial ? "206 Partial Content" : "200 OK")\r\n"
            head += "Content-Type: video/mp4\r\nAccept-Ranges: bytes\r\n"
            head += "Content-Length: \(body.count)\r\n"
            if partial {
                head += "Content-Range: bytes \(start)-\(end)/\(size)\r\n"
            }
            head += "Access-Control-Allow-Origin: *\r\n"
            head += "Connection: close\r\n\r\n"
            var payload = Data(head.utf8)
            payload.append(body)
            conn.send(content: payload, completion: .contentProcessed { _ in
                conn.cancel()
            })
        }
    }

    private func send(_ conn: NWConnection, status: String, body: Data) {
        var head = "HTTP/1.1 \(status)\r\nContent-Length: \(body.count)\r\n"
        head += "Connection: close\r\n\r\n"
        var payload = Data(head.utf8)
        payload.append(body)
        conn.send(content: payload, completion: .contentProcessed { _ in
            conn.cancel()
        })
    }
}

struct OfflineDownloadsView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    private var dark: Bool { appearance.value.dark }
    @ObservedObject private var center = DownloadRemoteCenter.shared
    @ObservedObject private var transfers = RemoteTransferCenter.shared
    @ObservedObject private var servers = RemoteServerStore.shared
    @State private var uploadPack: OfflineSeriesPack? = nil

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                if center.packs.isEmpty {
                    Text("还没有本机下载。在详情页点「下载」选「本机直下」即可逐集下单集 MP4、断网播放，下完默认存相册。")
                        .font(.subheadline).foregroundColor(T.text(dark).opacity(0.55))
                        .padding(.horizontal, 14).padding(.top, 30)
                }
                ForEach(center.packs) { pack in
                    packCard(pack)
                }
                if !transfers.jobs.isEmpty {
                    Text("远程传输").font(.headline).foregroundColor(T.text(dark))
                        .padding(.horizontal, 14)
                    ForEach(transfers.jobs) { job in
                        transferCard(job)
                    }
                }
                Text(DownloadRemoteCenter.mergeNote)
                    .font(.caption).foregroundColor(T.text(dark).opacity(0.5))
                    .padding(.horizontal, 14)
            }
            .padding(.vertical, 14)
        }
        .background(T.bg(dark).ignoresSafeArea())
        .navigationTitle("本机离线")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(item: $uploadPack) { pack in
            uploadSheet(pack)
        }
        .onChange(of: center.lastMessage) { message in
            if let message { app.showToast(message); center.lastMessage = nil }
        }
    }

    // 安卓 download-card 形态（图三）：封面 78x104 + 封面下「本地播放」，
    // 右卡标题/来源徽标/状态胶囊/集数 meta/金色进度/动作行。
    private func packCard(_ pack: OfflineSeriesPack) -> some View {
        let first = pack.episodes.first
        let item = Item(id: first?.seriesId ?? pack.id, title: pack.title,
                        cover: pack.cover,
                        site: first?.site ?? "")
        let startEp = pack.episodes.first { $0.status == .done }?.episode ?? 1
        let downloading = pack.episodes.contains {
            $0.status == .downloading || $0.status == .queued }
        return HStack(alignment: .top, spacing: 12) {
            VStack(spacing: 6) {
                NavigationLink(destination: OfflinePackPlayerView(
                    packId: pack.id, title: pack.title, startEpisode: startEp)) {
                    CoverImage(item: item)
                        .frame(width: 78, height: 104)
                        .clipShape(RoundedRectangle(cornerRadius: 9))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(pack.doneCount == 0)
                Text("本地播放")
                    .font(.system(size: 10)).foregroundColor(T.muted(dark))
            }
            VStack(alignment: .leading, spacing: 0) {
                Text(pack.title.isEmpty ? "未知剧集" : pack.title)
                    .font(.system(size: 14, weight: .bold))
                    .foregroundColor(T.text(dark)).lineLimit(2)
                HStack(spacing: 6) {
                    Text("手机 · 本机")
                        .font(.system(size: 10, weight: .bold))
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .background(T.hex(0x2F7FE0).opacity(0.14))
                        .foregroundColor(T.hex(0x2F7FE0))
                        .clipShape(Capsule())
                    Text(pack.isComplete ? "已下载 · 单集MP4"
                         : downloading ? "下载中"
                         : pack.doneCount > 0 ? "已下载 \(pack.doneCount) 集"
                         : "待下载")
                        .font(.system(size: 11))
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                        .padding(.horizontal, 9).padding(.vertical, 3)
                        .background(downloading ? T.accent : Color.clear)
                        .foregroundColor(downloading ? T.hex(0x242119)
                                         : T.muted(dark))
                        .overlay(Capsule().stroke(
                            downloading ? T.accent : T.line(dark), lineWidth: 1))
                        .clipShape(Capsule())
                    Text("\(pack.doneCount)/\(pack.episodes.count) 集"
                         + (pack.isComplete ? " · 已下载全部集" : "")
                         + (pack.totalBytes > 0
                            ? " · \(DRUtil.byteText(pack.totalBytes))" : ""))
                        .font(.system(size: 11)).foregroundColor(T.muted(dark))
                        .lineLimit(1).truncationMode(.tail)
                        .layoutPriority(-1)
                }
                .padding(.top, 7).padding(.bottom, 8)
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Capsule().fill(T.bg(dark))
                        Capsule().fill(T.accent)
                            .frame(width: geo.size.width
                                   * CGFloat(min(1, max(0, pack.progress))))
                    }
                }
                .frame(height: 5)
                HStack(spacing: 10) {
                    if pack.doneCount > 0 {
                        NavigationLink(destination: OfflinePackPlayerView(
                            packId: pack.id, title: pack.title,
                            startEpisode: startEp)) {
                            Text("播放")
                                .font(.system(size: 12, weight: .semibold))
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                                .padding(.horizontal, 14).frame(minHeight: 36)
                                .background(T.hex(0x2F7FE0))
                                .foregroundColor(.white)
                                .clipShape(RoundedRectangle(cornerRadius: 9))
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    if downloading {
                        cardButton("全部暂停") { center.pausePack(id: pack.id) }
                    }
                    if pack.episodes.contains(where: {
                        $0.status == .paused || $0.status == .failed }) {
                        cardButton("继续下载") { center.resumePack(id: pack.id) }
                    }
                    if pack.doneCount > 0 {
                        cardButton("传到远程") { uploadPack = pack }
                    }
                    Spacer()
                    cardButton("删除") { center.deletePack(id: pack.id) }
                }
                .padding(.top, 8)
            }
            .padding(.horizontal, 14).padding(.vertical, 13)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(T.surface(dark))
            .overlay(RoundedRectangle(cornerRadius: 13)
                .stroke(T.line(dark), lineWidth: 1))
            .clipShape(RoundedRectangle(cornerRadius: 13))
        }
        .padding(.horizontal, 17)
    }

    private func cardButton(_ title: String,
                            action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 12))
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
                .padding(.horizontal, 14).frame(minHeight: 36)
                .background(T.bg(dark))
                .foregroundColor(T.text(dark))
                .overlay(RoundedRectangle(cornerRadius: 9)
                    .stroke(T.line(dark), lineWidth: 1))
                .clipShape(RoundedRectangle(cornerRadius: 9))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func transferCard(_ job: TransferJob) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(job.title).font(.subheadline.bold())
                    .foregroundColor(T.text(dark)).lineLimit(2)
                Spacer()
                Text(job.status.label).font(.caption).foregroundColor(T.accent2)
            }
            ProgressView(value: job.percent).tint(T.accent2)
            Text("\(job.doneFiles)/\(job.files.count) 个文件 → \(job.serverName) / \(job.dirName)"
                 + (job.detail.isEmpty ? "" : " · \(job.detail)"))
                .font(.caption).foregroundColor(T.text(dark).opacity(0.6))
            HStack(spacing: 14) {
                if job.status == .queued || job.status == .running {
                    Button { transfers.cancel(id: job.id) } label: {
                        Text("取消").padding(.horizontal, 8).frame(height: 36)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                if job.status == .failed || job.status == .canceled {
                    Button { transfers.retry(id: job.id) } label: {
                        Text("重试").padding(.horizontal, 8).frame(height: 36)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                Spacer()
                Button(role: .destructive) { transfers.remove(id: job.id) } label: {
                    Text("删除记录").foregroundColor(.red).padding(.horizontal, 8).frame(height: 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            .font(.subheadline)
            .foregroundColor(T.text(dark).opacity(0.85))
        }
        .padding(14)
        .background(T.surface(dark))
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .padding(.horizontal, 14)
    }

    private func uploadSheet(_ pack: OfflineSeriesPack) -> some View {
        NavigationView {
            List {
                if servers.servers.isEmpty {
                    Text("还没有远程服务器配置，先到设置里添加 WebDAV / FTP。")
                        .foregroundColor(T.text(dark).opacity(0.6))
                }
                ForEach(servers.servers) { server in
                    Button {
                        uploadPack = nil
                        do {
                            _ = try transfers.enqueuePack(pack, server: server)
                            app.showToast("开始传到 \(server.name)")
                        } catch {
                            app.showToast(error.localizedDescription)
                        }
                    } label: {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("\(server.name)（\(server.kind.label)）")
                                .foregroundColor(T.text(dark))
                            Text(server.kind == .smb
                                 ? "iOS 不能直传 SMB，点选会说明替代方案"
                                 : server.addressDescription)
                                .font(.caption).foregroundColor(T.text(dark).opacity(0.55))
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                }
            }
            .background(T.bg(dark).ignoresSafeArea())
            .navigationTitle("传到远程服务器")
            .navigationBarTitleDisplayMode(.inline)
        }
        .navigationViewStyle(.stack)
        .edgeSwipeBack(source: "上传到远程") { uploadPack = nil }
    }
}

/// 本机离线包播放：与详情点播放同一套融合播放器（控件/上下滑切集/
/// 选集面板），只是每集地址换成本机离线文件（Gy 2026-12-21，
/// 不再是简陋离线页）。未下完的集在选集里点到会报「还没下完」。
struct OfflinePackPlayerView: View {
    let packId: String
    let title: String
    let startEpisode: Int
    @ObservedObject private var center = DownloadRemoteCenter.shared

    var body: some View {
        let pack = center.pack(id: packId)
        let records = pack?.episodes ?? []
        let first = records.first
        let item = Item(id: first?.seriesId ?? packId, title: title,
                        cover: pack?.cover ?? "", site: first?.site ?? "")
        var urls: [Int: URL] = [:]
        for record in records {
            if let url = center.localURL(for: record) {
                urls[record.episode] = url
            }
        }
        let episodes = records.map {
            Episode(number: $0.episode, vid: $0.vid)
        }
        return PlayerView(item: item,
                          episodes: episodes.isEmpty
                              ? [Episode(number: startEpisode, vid: "")]
                              : episodes,
                          album: first?.album ?? false,
                          startEpisode: startEpisode, resumeSec: 0,
                          downloadURLs: urls)
    }
}

// MARK: - 界面：下载目标选择（本机 / NAS / 设备 / 远程存储）

/// 详情页下载目标选择，与安卓 app.js 的目标弹窗同口径：
/// 本机直下、本机下完上传、后端 NAS、在线设备、后端登记的远程存储。
struct DownloadTargetPickerView: View {
    @EnvironmentObject var app: AppState
    // 恒深色：本页只从详情下载 sheet 进入，详情层 preferredColorScheme(.dark)
    // 把 List 渲染成深底；旧版按外观设置取色，外观浅色时文字 #18212E 落在
    // 深灰行底上整页像禁用（308 真机截图全灰）。与 DetailDark 同口径。
    private var dark: Bool { true }
    @Environment(\.presentationMode) private var presentationMode
    let item: Item
    let episodes: [Episode]
    let album: Bool
    @ObservedObject private var servers = RemoteServerStore.shared
    @State private var devices: [DeviceInfo] = []
    @State private var storages: [BackendStorage] = []
    @State private var busy = false

    var body: some View {
        NavigationView {
            List {
                Section("本机") {
                    targetRow(title: "本机直下（单集 MP4）",
                              note: "逐集下载单集 MP4 到这台设备，断网可连播，下完默认存相册；\(episodes.count) 集") {
                        try await startLocal(autoTransferServerId: nil)
                    }
                    ForEach(servers.servers.filter { $0.kind != .smb }) { server in
                        targetRow(title: "本机下载后传到 \(server.name)",
                                  note: "\(server.kind.label) · \(server.addressDescription)"
                                  + (server.cleanup ? " · 传完删本地" : "")) {
                            try await startLocal(autoTransferServerId: server.id)
                        }
                    }
                    if servers.servers.contains(where: { $0.kind == .smb }) {
                        Text("SMB 配置不能由 iOS 直传：给同一台 NAS 开 WebDAV，或在下方选后端已登记的 SMB 存储由安卓/电脑中转。")
                            .font(.caption).foregroundColor(.orange)
                    }
                }
                Section("后端服务器") {
                    targetRow(title: "下载到后端 / NAS",
                              note: "后端下载合并成整剧文件，完成后在「我的 → 下载」拉回本机") {
                        let message = try await app.dispatchDownload(
                            item: item, episodes: episodes.map { $0.number }, target: .nas)
                        app.showToast(message)
                    }
                }
                Section("在线设备") {
                    if devices.isEmpty {
                        Text("暂无其它设备（设备登录同一账号并打开 App 后会出现）")
                            .font(.caption).foregroundColor(T.text(dark).opacity(0.55))
                    }
                    ForEach(devices.filter { $0.id != DeviceLinkCenter.shared.deviceId }) { device in
                        targetRow(title: "\(device.name)（\(device.platformLabel)）",
                                  note: device.canDownload
                                  ? (device.online ? "在线，马上开始下载" : "离线，上线后自动开始")
                                  : "电视端不承担下载") {
                            guard device.canDownload else {
                                throw APIError(message: "电视端不承担下载，请选择手机、电脑或服务器")
                            }
                            let message = try await app.dispatchDownload(
                                item: item, episodes: episodes.map { $0.number },
                                target: .device(id: device.id, name: device.name))
                            app.showToast(message)
                        }
                    }
                }
                Section("远程存储（后端登记）") {
                    if storages.isEmpty {
                        Text("暂无远程存储。在设置「远程服务器」添加，或在安卓/电脑/WebUI 添加后同步过来。")
                            .font(.caption).foregroundColor(T.text(dark).opacity(0.55))
                    }
                    ForEach(storages) { storage in
                        targetRow(title: "\(storage.name)（\(storage.typeName)）",
                                  note: "\(storage.address) · \(storage.relayNote)") {
                            let message = try await app.dispatchDownload(
                                item: item, episodes: episodes.map { $0.number },
                                target: .storage(id: storage.id, name: storage.name))
                            app.showToast(message)
                        }
                    }
                }
            }
            .background(T.bg(dark).ignoresSafeArea())
            .preferredColorScheme(.dark)
            .edgeSwipeBack(source: "下载目标sheet根") {
                presentationMode.wrappedValue.dismiss()
            }
            .navigationTitle("下载《\(item.title)》")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button("关闭") { presentationMode.wrappedValue.dismiss() }
                }
            }
            .task {
                devices = (try? await app.backendDevices()) ?? []
                storages = (try? await app.backendStorages()) ?? []
            }
        }
        .navigationViewStyle(.stack)
    }

    private func targetRow(title: String, note: String,
                           action: @escaping () async throws -> Void) -> some View {
        Button {
            guard !busy else { return }
            busy = true
            Task {
                do {
                    try await action()
                    presentationMode.wrappedValue.dismiss()
                } catch {
                    app.showToast(error.localizedDescription)
                }
                busy = false
            }
        } label: {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(title).foregroundColor(T.text(dark))
                    Text(note).font(.caption).foregroundColor(T.text(dark).opacity(0.55))
                }
                Spacer()
                if busy {
                    ProgressView()
                } else {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundColor(T.text(dark).opacity(0.4))
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(T.surface(dark))
        .disabled(busy)
    }

    private func startLocal(autoTransferServerId: String?) async throws {
        _ = try await DownloadRemoteCenter.shared.enqueueDirect(
            app: app, item: item, episodes: episodes, album: album,
            autoTransferServerId: autoTransferServerId)
        app.showToast(autoTransferServerId == nil
                      ? "已开始本机下载 \(episodes.count) 集"
                      : "已开始下载，下完自动上传")
    }
}

// MARK: - 界面：远程服务器配置

struct RemoteServersView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    private var dark: Bool { appearance.value.dark }
    @ObservedObject private var store = RemoteServerStore.shared
    @State private var editing: RemoteServerConfig? = nil
    @State private var adding = false

    var body: some View {
        List {
            Section {
                if store.servers.isEmpty {
                    Text("还没有远程服务器。添加家里的 NAS（WebDAV 最推荐），下载完可自动传过去。")
                        .foregroundColor(T.text(dark).opacity(0.6))
                }
                ForEach(store.servers) { server in
                    Button { editing = server } label: {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("\(server.name)（\(server.kind.label)）")
                                .foregroundColor(T.text(dark))
                            Text(server.addressDescription
                                 + (server.kind == .smb ? " · iOS 不能直传，见说明" : ""))
                                .font(.caption).foregroundColor(T.text(dark).opacity(0.55))
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                }
                .onDelete { offsets in
                    for offset in offsets { store.remove(id: store.servers[offset].id) }
                }
            } footer: {
                Text("配置会随设备心跳同步到你的后端（SMB 除外），其它端能直接选；密码本机存 Keychain。")
            }
            Section {
                Button { adding = true } label: {
                    Text("添加远程服务器")
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                }
                Button {
                    Task {
                        do {
                            let count = try await store.restoreFromBackend(app: app)
                            app.showToast(count > 0 ? "已恢复 \(count) 条配置" : "后端没有可恢复的配置")
                        } catch {
                            app.showToast(error.localizedDescription)
                        }
                    }
                } label: {
                    Text("从后端恢复配置")
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                }
            }
        }
        .background(T.bg(dark).ignoresSafeArea())
        .navigationTitle("远程服务器")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $adding) {
            RemoteServerFormView(config: RemoteServerConfig(), isNew: true)
                .edgeSwipeBack(source: "远程服务器表单") { adding = false }
        }
        .sheet(item: $editing) { config in
            RemoteServerFormView(config: config, isNew: false)
                .edgeSwipeBack(source: "远程服务器表单") { editing = nil }
        }
    }
}

struct RemoteServerFormView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    private var dark: Bool { appearance.value.dark }
    @Environment(\.presentationMode) private var presentationMode
    @State private var draft: RemoteServerConfig
    @State private var password = ""
    @State private var portText: String
    @State private var busy = false
    let isNew: Bool

    init(config: RemoteServerConfig, isNew: Bool) {
        _draft = State(initialValue: config)
        _portText = State(initialValue: config.port > 0 ? String(config.port) : "")
        self.isNew = isNew
    }

    var body: some View {
        NavigationView {
            Form {
                Section("类型") {
                    Picker("协议", selection: $draft.kind) {
                        ForEach(RemoteServerConfig.Kind.allCases, id: \.self) { kind in
                            Text(kind.label).tag(kind)
                        }
                    }
                    .pickerStyle(.segmented)
                    if draft.kind == .smb {
                        Text("iOS 不能直传 SMB（无系统库，后端也不能直连）。保存后可同步给安卓/电脑中转；这台设备传文件请给 NAS 开 WebDAV。")
                            .font(.caption).foregroundColor(.orange)
                    }
                    if draft.kind == .ftp {
                        Text("iOS 版 FTP 为明文被动模式；FTPS（加密）暂不支持，勾选加密会报错。")
                            .font(.caption).foregroundColor(T.text(dark).opacity(0.55))
                    }
                }
                Section("服务器") {
                    TextField("名称（可空）", text: $draft.name)
                    TextField("地址（如 192.168.1.10）", text: $draft.host)
                        .autocapitalization(.none).disableAutocorrection(true)
                        .keyboardType(.URL)
                    TextField("端口（空 = 默认 \(draft.kind.defaultPort(secure: draft.secure))）",
                              text: $portText)
                        .keyboardType(.numberPad)
                    if draft.kind == .smb {
                        TextField("共享文件夹名（如 video）", text: $draft.share)
                            .autocapitalization(.none).disableAutocorrection(true)
                    }
                    TextField("远程目录（如 /Veyra，可空）", text: $draft.path)
                        .autocapitalization(.none).disableAutocorrection(true)
                }
                Section("账号") {
                    TextField("用户名", text: $draft.user)
                        .autocapitalization(.none).disableAutocorrection(true)
                    SecureField(isNew || !RemoteServerStore.shared.hasPassword(for: draft.id)
                                ? "密码" : "密码（留空保持原密码）", text: $password)
                    Toggle(draft.kind == .webdav ? "HTTPS" : "加密连接（FTPS）",
                           isOn: $draft.secure)
                    if draft.kind == .webdav {
                        Toggle("忽略证书校验（自签证书）", isOn: $draft.insecure)
                    }
                    Toggle("传完删除本地文件", isOn: $draft.cleanup)
                }
                Section {
                    Button {
                        busy = true
                        Task {
                            do {
                                try await RemoteServerStore.shared.testConnection(
                                    draftWithPort(),
                                    password: password.isEmpty ? nil : password)
                                app.showToast("连接成功，可以写入")
                            } catch {
                                app.showToast(error.localizedDescription)
                            }
                            busy = false
                        }
                    } label: {
                        Text(busy ? "测试中…" : "测试连接")
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .disabled(busy)
                    Button {
                        do {
                            _ = try RemoteServerStore.shared.save(
                                draftWithPort(),
                                password: password.isEmpty && !isNew ? nil : password)
                            app.showToast("已保存")
                            presentationMode.wrappedValue.dismiss()
                        } catch {
                            app.showToast(error.localizedDescription)
                        }
                    } label: {
                        Text("保存")
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                }
            }
            .background(T.bg(dark).ignoresSafeArea())
            .navigationTitle(isNew ? "添加远程服务器" : "编辑远程服务器")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button("取消") { presentationMode.wrappedValue.dismiss() }
                }
            }
        }
        .navigationViewStyle(.stack)
    }

    private func draftWithPort() -> RemoteServerConfig {
        var cfg = draft
        cfg.port = Int(portText.trimmingCharacters(in: .whitespaces)) ?? 0
        return cfg
    }
}

// MARK: - 界面：设备列表

struct DeviceListView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    private var dark: Bool { appearance.value.dark }
    @ObservedObject private var link = DeviceLinkCenter.shared
    @State private var renaming = false
    @State private var newName = ""
    @State private var removing: DeviceInfo? = nil

    var body: some View {
        List {
            Section("这台设备") {
                HStack {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(link.deviceName).foregroundColor(T.text(dark))
                        Text("iOS · 版本 \(link.appVersion) · "
                             + (link.isPolling ? "心跳/指令轮询中（40 秒）" : "未开启轮询"))
                            .font(.caption).foregroundColor(T.text(dark).opacity(0.55))
                    }
                    Spacer()
                    Circle().fill(link.isPolling ? T.accent2 : Color.gray)
                        .frame(width: 10, height: 10)
                }
                Button {
                    if link.isPolling { link.stopPolling() }
                    else { link.startPolling(app: app) }
                } label: {
                    Text(link.isPolling ? "停止接收指令" : "开始接收指令")
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                }
                Button {
                    Task {
                        let ok = await link.register(app: app)
                        await link.refreshDevices(app: app)
                        app.showToast(ok ? "已上报到后端" : (link.lastError ?? "上报失败"))
                    }
                } label: {
                    Text("立即注册 / 心跳")
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                }
                Button {
                    newName = link.deviceName
                    renaming = true
                } label: {
                    Text("给这台设备改名")
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                }
            }
            Section("同账号设备") {
                if link.devices.isEmpty {
                    Text("暂无设备记录，点上方「立即注册」或下拉刷新。")
                        .foregroundColor(T.text(dark).opacity(0.6))
                }
                ForEach(link.devices) { device in
                    HStack {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(device.name
                                 + (device.id == link.deviceId ? "（本机）" : ""))
                                .foregroundColor(T.text(dark))
                            Text("\(device.platformLabel) · \(device.online ? "在线" : "离线")"
                                 + (device.appVersion.isEmpty ? "" : " · v\(device.appVersion)")
                                 + (device.taskCount > 0 ? " · \(device.taskCount) 个下载" : ""))
                                .font(.caption).foregroundColor(T.text(dark).opacity(0.55))
                        }
                        Spacer()
                        Circle().fill(device.online ? T.accent2 : Color.gray)
                            .frame(width: 10, height: 10)
                        if device.id != link.deviceId {
                            Button { removing = device } label: {
                                Text("移除").font(.caption)
                                    .padding(.horizontal, 10).frame(height: 40)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain).foregroundColor(.red)
                        }
                    }
                }
            }
            if let error = link.lastError {
                Section {
                    Text(error).font(.caption).foregroundColor(.orange)
                }
            }
        }
        .background(T.bg(dark).ignoresSafeArea())
        .navigationTitle("设备互通")
        .navigationBarTitleDisplayMode(.inline)
        .task { await link.refreshDevices(app: app) }
        .sheet(isPresented: $renaming) {
            NavigationView {
                Form {
                    TextField("设备名", text: $newName)
                    Button {
                        Task {
                            do {
                                link.setCustomName(newName)
                                try await app.renameDevice(id: link.deviceId, name: newName)
                                await link.refreshDevices(app: app)
                                app.showToast("已改名")
                            } catch {
                                app.showToast(error.localizedDescription)
                            }
                            renaming = false
                        }
                    } label: {
                        Text("保存")
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                }
                .navigationTitle("设备改名")
                .navigationBarTitleDisplayMode(.inline)
            }
            .navigationViewStyle(.stack)
            .edgeSwipeBack(source: "设备改名") { renaming = false }
        }
        .sheet(item: $removing) { device in
            RemoveDeviceSheet(device: device) {
                Task { await link.refreshDevices(app: app) }
            }
            .edgeSwipeBack(source: "移除设备") { removing = nil }
        }
    }
}

private struct RemoveDeviceSheet: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    private var dark: Bool { appearance.value.dark }
    @Environment(\.presentationMode) private var presentationMode
    let device: DeviceInfo
    var onDone: () -> Void
    @State private var code = ""
    @State private var busy = false

    var body: some View {
        NavigationView {
            Form {
                Section {
                    Text("移除「\(device.name)」会让那台设备登录失效，需要当前动态码确认。")
                        .font(.subheadline).foregroundColor(T.text(dark).opacity(0.75))
                    TextField("6 位动态码", text: $code)
                        .keyboardType(.numberPad)
                    Button(role: .destructive) {
                        busy = true
                        Task {
                            do {
                                try await app.removeDevice(id: device.id, otpCode: code)
                                app.showToast("已移除")
                                onDone()
                                presentationMode.wrappedValue.dismiss()
                            } catch {
                                app.showToast(error.localizedDescription)
                            }
                            busy = false
                        }
                    } label: {
                        Text(busy ? "移除中…" : "确认移除")
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .disabled(busy || code.filter { $0.isNumber }.count != 6)
                }
            }
            .background(T.bg(dark).ignoresSafeArea())
            .navigationTitle("移除设备")
            .navigationBarTitleDisplayMode(.inline)
        }
        .navigationViewStyle(.stack)
    }
}

/// 投屏接收播放页：集成层观察 DeviceLinkCenter.pendingCast 后呈现
struct CastReceiverView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    private var dark: Bool { appearance.value.dark }
    @Environment(\.presentationMode) private var presentationMode
    let command: CastCommand
    @State private var player: AVPlayer? = nil
    @State private var error: String? = nil

    var body: some View {
        VStack(spacing: 14) {
            if let player {
                PlayerVC(player: player)
                    .aspectRatio(16.0 / 9.0, contentMode: .fit)
                    .background(Color.black)
            } else if let error {
                Text(error).foregroundColor(.red).padding(.horizontal, 14)
            } else {
                ProgressView().tint(T.muted(dark)).padding(.top, 60)
            }
            Text("投屏 · \(command.title) 第\(command.episode)集")
                .font(.headline).foregroundColor(T.text(dark))
            Button {
                player?.pause()
                DeviceLinkCenter.shared.clearCast()
                presentationMode.wrappedValue.dismiss()
            } label: {
                Text("结束投屏").padding(.horizontal, 18).frame(height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .foregroundColor(T.accent2)
            Spacer()
        }
        .background(T.bg(dark).ignoresSafeArea())
        .task { await start() }
        .onDisappear { player?.pause() }
    }

    private func start() async {
        do {
            let url: URL
            if command.source == "hongguo" {
                url = try DownloadRemoteCenter.hongguoStreamURL(
                    backend: app.backend, item: command.item,
                    episode: Episode(number: command.episode, vid: ""), album: false)
            } else {
                guard app.libSource == "huangguo" else {
                    throw APIError(message: "私密源投屏需先在本机切到私密源并解锁")
                }
                url = try await app.streamURL(
                    item: command.item,
                    episode: Episode(number: command.episode, vid: ""), album: false)
            }
            try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
            try? AVAudioSession.sharedInstance().setActive(true)
            let newPlayer = AVPlayer(playerItem: AVPlayerItem(
                asset: HongguoStreamLoader.makeAsset(url: url)))
            player = newPlayer
            if command.positionMs > 0 {
                await newPlayer.seek(to: CMTime(
                    seconds: command.positionMs / 1000, preferredTimescale: 600))
            }
            newPlayer.play()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

// MARK: - 界面：更新检查

struct UpdateCheckView: View {
    @EnvironmentObject var app: AppState
    @EnvironmentObject var appearance: AppearanceStore
    private var dark: Bool { appearance.value.dark }
    @ObservedObject private var center = UpdateCenter.shared
    @State private var sharingIPA: URL? = nil

    var body: some View {
        List {
            Section("版本") {
                HStack {
                    Text("当前版本")
                    Spacer()
                    Text(center.currentVersion).foregroundColor(T.text(dark).opacity(0.6))
                }
                if let info = center.info {
                    HStack {
                        Text("最新版本")
                        Spacer()
                        Text(info.version.isEmpty ? "未知" : info.version)
                            .foregroundColor(info.isNewer ? T.accent2 : T.text(dark).opacity(0.6))
                    }
                    if info.isNewer {
                        Text(info.downloadURL == nil
                             ? "后端正在拉取更新包，稍后再点检查更新。"
                             : "有新版本可下载\(info.size > 0 ? "（\(DRUtil.byteText(info.size))）" : "")。")
                            .font(.subheadline).foregroundColor(T.accent2)
                    } else {
                        Text("已是最新版本。")
                            .font(.subheadline).foregroundColor(T.text(dark).opacity(0.6))
                    }
                    if !info.notes.isEmpty {
                        Text(info.notes)
                            .font(.caption).foregroundColor(T.text(dark).opacity(0.65))
                    }
                }
                if let error = center.lastError {
                    Text(error).font(.caption).foregroundColor(.orange)
                }
                Button {
                    Task { _ = await center.check(app: app, manual: true) }
                } label: {
                    Text(center.checking ? "检查中…" : "检查更新")
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .disabled(center.checking)
            }
            if let info = center.info, info.isNewer, info.downloadURL != nil {
                Section("下载更新包") {
                    if center.downloading {
                        ProgressView(value: center.downloadProgress).tint(T.accent2)
                        Text("下载中 \(Int(center.downloadProgress * 100))%")
                            .font(.caption).foregroundColor(T.text(dark).opacity(0.6))
                    }
                    Button {
                        Task {
                            do {
                                _ = try await center.downloadIPA(app: app)
                                app.showToast("IPA 已下载，点分享保存后自签重装")
                            } catch {
                                app.showToast(error.localizedDescription)
                            }
                        }
                    } label: {
                        Text(center.downloadedIPA == nil ? "下载 IPA 到本机" : "重新下载 IPA")
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .disabled(center.downloading)
                    if let ipa = center.downloadedIPA {
                        Button { sharingIPA = ipa } label: {
                            Text("分享 / 保存到「文件」")
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                        }
                    }
                    Text(UpdateCenter.reinstallNote)
                        .font(.caption).foregroundColor(T.text(dark).opacity(0.55))
                }
            }
            Section("资源更新") {
                Text(UpdateCenter.hotUpdateNote)
                    .font(.caption).foregroundColor(T.text(dark).opacity(0.55))
                Button {
                    Task {
                        await center.refreshRemoteConfig(app: app)
                        app.showToast("已同步后端配置")
                    }
                } label: {
                    Text("重新拉取后端源列表")
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                }
                if let note = center.remoteConfigNote {
                    Text(note).font(.caption).foregroundColor(T.accent2)
                }
            }
        }
        .background(T.bg(dark).ignoresSafeArea())
        .navigationTitle("检查更新")
        .navigationBarTitleDisplayMode(.inline)
        .task { _ = await center.check(app: app, manual: false) }
        .sheet(item: $sharingIPA) { url in
            ShareSheet(items: [url])
        }
    }
}

extension URL: Identifiable {
    public var id: String { absoluteString }
}

/// 系统分享面板（保存 IPA 到「文件」/ 发给 AltStore 等）
struct ShareSheet: UIViewControllerRepresentable {
    let items: [Any]
    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: items, applicationActivities: nil)
    }
    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

/// 启动更新提示：挂在 RootView/MainTabView 上，有新版自动弹 UpdateCheckView
struct UpdatePromptModifier: ViewModifier {
    @EnvironmentObject var appearance: AppearanceStore
    let app: AppState
    @ObservedObject private var center = UpdateCenter.shared
    @State private var presented = false

    func body(content: Content) -> some View {
        content
            .task {
                guard !app.backend.isEmpty else { return }
                if let info = await center.check(app: app, manual: false),
                   info.isNewer {
                    presented = true
                }
            }
            .sheet(isPresented: $presented) {
                NavigationView {
                    UpdateCheckView()
                }
                .navigationViewStyle(.stack)
                .edgeSwipeBack(source: "更新提示") { presented = false }
                .environmentObject(app)
                .environmentObject(appearance)
            }
    }
}

extension View {
    func veyraUpdatePrompt(app: AppState) -> some View {
        modifier(UpdatePromptModifier(app: app))
    }
}
