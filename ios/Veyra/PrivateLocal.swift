import Foundation
import CryptoKit
#if canImport(AVFoundation)
import AVFoundation
#endif

// 私密源端侧本地链（iOS）：五源（剧果/禁果短剧/黄果旧版/黄果 AI/帝果）
// 列表/分类/搜索/详情分集/取流/封面全在本机解析，与安卓 localsrc、
// 桌面 desktop/src/main/private 同一份源站协议逐条对齐。
// 网络三态严格按设置走、不跨模式兜底（Gy：设什么走什么）：
//   1 仅直连：本机直连源站（系统 VPN/全局代理自然生效），后端不参与；
//   2 仅代理：本机经配置代理（http/https/socks5）连源站，后端不参与；
//   3 后端转发：本文件不被调用，全部走后端（管理员/特权组，见 API.swift 门控）。
// 播放：源站流常带 Referer/Cookie/AES 密钥，AVPlayer 自己带不上，
// 用 veyra-priv:// 自定义 scheme + AVAssetResourceLoaderDelegate 本机网关
// 代取清单/子清单/分片/密钥并改写相对地址（对齐安卓 LocalPlaybackGateway）。

// MARK: - 源清单（与安卓 LocalSources.SITES / 桌面 PRIVATE_SITES 一一对应）

enum PrivateSites {
    static let all: [SourceSite] = [
        SourceSite(id: "huangju", name: "剧果", description: "热门 · 最新 · 分类短剧"),
        SourceSite(id: "jinguoduanju", name: "禁果短剧", description: "推荐 · 分类短剧 · 在线搜索"),
        SourceSite(id: "cloudfront", name: "黄果旧版", description: "旧 API 剧库 · 分类与搜索"),
        SourceSite(id: "huangguoai", name: "黄果 AI", description: "AI 短剧 · 漫剧 · 热门榜"),
        SourceSite(id: "dsd", name: "帝果", description: "帝果剧库 · 分类齐全"),
    ]
    static let defaultSite = "huangguoai"
    static func known(_ id: String) -> Bool { all.contains { $0.id == id } }
    static func name(of id: String) -> String { all.first { $0.id == id }?.name ?? "" }
    /// 空值/历史遗留 huangguo 伪源/已下架 id 一律落回默认源（安卓 PrivateSite 同口径）。
    static func normalize(_ id: String) -> String {
        known(id.trimmingCharacters(in: .whitespaces)) ? id.trimmingCharacters(in: .whitespaces) : defaultSite
    }
    /// 本地清单为骨架，后端下发同名源以后端名为准；后端没下发（关后端）用本地清单。
    static func merged(remote: [SourceSite]) -> [SourceSite] {
        all.map { local in
            guard let hit = remote.first(where: { $0.id == local.id }) else { return local }
            return SourceSite(id: local.id,
                              name: hit.name.isEmpty ? local.name : hit.name,
                              description: hit.description.isEmpty ? local.description : hit.description)
        }
    }
}

// MARK: - JSON 小工具（源站返回形态各异，统一宽容读取）

func pDict(_ v: Any?) -> JSONDict { v as? JSONDict ?? [:] }
func pArr(_ v: Any?) -> [Any] { v as? [Any] ?? [] }
func pStr(_ v: Any?) -> String {
    if let s = v as? String { return s }
    if let n = v as? NSNumber { return n.stringValue }
    return ""
}
func pNum(_ v: Any?) -> Double {
    if let n = v as? NSNumber { return n.doubleValue }
    if let s = v as? String { return Double(s) ?? 0 }
    return 0
}
func pBool(_ v: Any?) -> Bool {
    if let b = v as? Bool { return b }
    if let n = v as? NSNumber { return n.boolValue }
    let s = pStr(v).lowercased()
    return s == "true" || s == "1"
}
func pJSON(_ data: Data) -> Any? { try? JSONSerialization.jsonObject(with: data) }
func pEnc(_ s: String) -> String {
    s.addingPercentEncoding(withAllowedCharacters: .alphanumerics
        .union(CharacterSet(charactersIn: "-._~"))) ?? s
}
func pClean(_ s: String) -> String {
    s.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
        .trimmingCharacters(in: .whitespaces)
}
func pRegex(_ pattern: String, _ s: String,
            options: NSRegularExpression.Options = [.caseInsensitive]) -> [[String]] {
    guard let re = try? NSRegularExpression(pattern: pattern, options: options) else { return [] }
    let ns = s as NSString
    return re.matches(in: s, range: NSRange(location: 0, length: ns.length)).map { m in
        (0..<m.numberOfRanges).map { i in
            m.range(at: i).location == NSNotFound ? "" : ns.substring(with: m.range(at: i))
        }
    }
}
func pFirst(_ pattern: String, _ s: String,
            options: NSRegularExpression.Options = [.caseInsensitive]) -> [String]? {
    pRegex(pattern, s, options: options).first
}
func pReplace(_ pattern: String, _ s: String, _ with: String,
              options: NSRegularExpression.Options = [.caseInsensitive]) -> String {
    guard let re = try? NSRegularExpression(pattern: pattern, options: options) else { return s }
    return re.stringByReplacingMatches(
        in: s, range: NSRange(s.startIndex..., in: s), withTemplate: with)
}
func pAbsolute(_ raw: String, base: String) -> String {
    let v = raw.trimmingCharacters(in: .whitespaces)
    if v.isEmpty || v.lowercased().hasPrefix("data:") { return "" }
    if v.hasPrefix("//") { return "https:" + v }
    if v.lowercased().hasPrefix("http://") || v.lowercased().hasPrefix("https://") { return v }
    guard let b = URL(string: base), let u = URL(string: v, relativeTo: b) else { return "" }
    return u.absoluteURL.absoluteString
}

// MARK: - AES（通用 128/192/256 CBC，复用 HongguoLocal 的 S 盒）

enum PrivateAES {
    private static func xtime(_ x: UInt8) -> UInt8 { (x << 1) ^ ((x & 0x80) != 0 ? 0x1b : 0) }
    private static func gfMul(_ a0: UInt8, _ b0: UInt8) -> UInt8 {
        var a = a0, b = b0, r: UInt8 = 0
        while b != 0 { if b & 1 != 0 { r ^= a }; a = xtime(a); b >>= 1 }
        return r
    }
    private static func expandKey(_ key: [UInt8]) -> [[UInt8]] {
        let nk = key.count / 4
        let rounds = nk + 6
        var w = key
        var rcon: UInt8 = 1
        while w.count < 16 * (rounds + 1) {
            var t = Array(w[(w.count - 4)..<w.count])
            let wordIndex = w.count / 4
            if wordIndex % nk == 0 {
                t = [HGAES.sbox[Int(t[1])] ^ rcon, HGAES.sbox[Int(t[2])],
                     HGAES.sbox[Int(t[3])], HGAES.sbox[Int(t[0])]]
                rcon = xtime(rcon)
            } else if nk > 6 && wordIndex % nk == 4 {
                t = t.map { HGAES.sbox[Int($0)] }
            }
            for i in 0..<4 { w.append(w[w.count - nk * 4] ^ t[i]) }
        }
        return stride(from: 0, to: 16 * (rounds + 1), by: 16).map { Array(w[$0..<($0 + 16)]) }
    }
    private static func shiftRows(_ s: [UInt8]) -> [UInt8] {
        [s[0], s[5], s[10], s[15], s[4], s[9], s[14], s[3],
         s[8], s[13], s[2], s[7], s[12], s[1], s[6], s[11]]
    }
    private static func invShiftRows(_ s: [UInt8]) -> [UInt8] {
        [s[0], s[13], s[10], s[7], s[4], s[1], s[14], s[11],
         s[8], s[5], s[2], s[15], s[12], s[9], s[6], s[3]]
    }
    static func encryptBlock(key: [UInt8], _ block: [UInt8]) -> [UInt8] {
        let rks = expandKey(key)
        var s = block
        for i in 0..<16 { s[i] ^= rks[0][i] }
        for round in 1..<rks.count - 1 {
            for i in 0..<16 { s[i] = HGAES.sbox[Int(s[i])] }
            s = shiftRows(s)
            for c in 0..<4 {
                let a = Array(s[(c * 4)..<(c * 4 + 4)])
                s[c * 4] = gfMul(a[0], 2) ^ gfMul(a[1], 3) ^ a[2] ^ a[3]
                s[c * 4 + 1] = a[0] ^ gfMul(a[1], 2) ^ gfMul(a[2], 3) ^ a[3]
                s[c * 4 + 2] = a[0] ^ a[1] ^ gfMul(a[2], 2) ^ gfMul(a[3], 3)
                s[c * 4 + 3] = gfMul(a[0], 3) ^ a[1] ^ a[2] ^ gfMul(a[3], 2)
            }
            for i in 0..<16 { s[i] ^= rks[round][i] }
        }
        for i in 0..<16 { s[i] = HGAES.sbox[Int(s[i])] }
        s = shiftRows(s)
        for i in 0..<16 { s[i] ^= rks[rks.count - 1][i] }
        return s
    }
    static func decryptBlock(key: [UInt8], _ block: [UInt8]) -> [UInt8] {
        let rks = expandKey(key)
        var s = block
        for i in 0..<16 { s[i] ^= rks[rks.count - 1][i] }
        for round in stride(from: rks.count - 2, through: 1, by: -1) {
            s = invShiftRows(s)
            for i in 0..<16 { s[i] = HGAES.invSbox[Int(s[i])] }
            for i in 0..<16 { s[i] ^= rks[round][i] }
            for c in 0..<4 {
                let a = Array(s[(c * 4)..<(c * 4 + 4)])
                s[c * 4] = gfMul(a[0], 14) ^ gfMul(a[1], 11) ^ gfMul(a[2], 13) ^ gfMul(a[3], 9)
                s[c * 4 + 1] = gfMul(a[0], 9) ^ gfMul(a[1], 14) ^ gfMul(a[2], 11) ^ gfMul(a[3], 13)
                s[c * 4 + 2] = gfMul(a[0], 13) ^ gfMul(a[1], 9) ^ gfMul(a[2], 14) ^ gfMul(a[3], 11)
                s[c * 4 + 3] = gfMul(a[0], 11) ^ gfMul(a[1], 13) ^ gfMul(a[2], 9) ^ gfMul(a[3], 14)
            }
        }
        s = invShiftRows(s)
        for i in 0..<16 { s[i] = HGAES.invSbox[Int(s[i])] }
        for i in 0..<16 { s[i] ^= rks[0][i] }
        return s
    }
    /// CBC 加密（PKCS7 填充）。
    static func cbcEncrypt(key: [UInt8], iv: [UInt8], data: [UInt8]) -> [UInt8] {
        var padded = data
        let pad = 16 - (data.count % 16)
        padded.append(contentsOf: [UInt8](repeating: UInt8(pad), count: pad))
        var out: [UInt8] = []
        var prev = iv
        var at = 0
        while at < padded.count {
            var block = Array(padded[at..<(at + 16)])
            for i in 0..<16 { block[i] ^= prev[i] }
            let enc = encryptBlock(key: key, block)
            out.append(contentsOf: enc)
            prev = enc
            at += 16
        }
        return out
    }
    /// CBC 解密（不去填充，调用方按协议处理）。
    static func cbcDecryptRaw(key: [UInt8], iv: [UInt8], data: [UInt8]) -> [UInt8] {
        var out: [UInt8] = []
        var prev = iv
        var at = 0
        while at + 16 <= data.count {
            let block = Array(data[at..<(at + 16)])
            let dec = decryptBlock(key: key, block)
            for i in 0..<16 { out.append(dec[i] ^ prev[i]) }
            prev = block
            at += 16
        }
        return out
    }
    /// CBC 解密并去 PKCS7 填充；填充不合法返回 nil。
    static func cbcDecrypt(key: [UInt8], iv: [UInt8], data: [UInt8]) -> [UInt8]? {
        let out = cbcDecryptRaw(key: key, iv: iv, data: data)
        guard let last = out.last, last > 0, last <= 16, Int(last) <= out.count else { return nil }
        return Array(out[0..<(out.count - Int(last))])
    }
}

func pSHA256(_ data: [UInt8]) -> [UInt8] { Array(SHA256.hash(data: Data(data))) }

// MARK: - 网络底座（直连 / 代理两态；后端转发不进这里）

struct PrivateNetConfig {
    var mode: Int          // 1 直连 / 2 代理
    var proxy: String      // 代理地址（mode=2 时必填）
    var cacheKey: String { "\(mode)|\(proxy)" }
}

final class PrivateNet {
    static let ua = "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36"

    struct Response {
        var status: Int
        var data: Data
        var finalURL: String
        var setCookie: String
        var contentType: String
        var text: String { String(data: data, encoding: .utf8) ?? "" }
    }

    // 源站证书过期/主机名不匹配时放行：只取公开剧集数据、不带账号凭证
    // （对齐桌面 http.ts insecure / 安卓 Net 的宽容校验）。
    private final class TrustDelegate: NSObject, URLSessionDelegate {
        func urlSession(_ session: URLSession,
                        didReceive challenge: URLAuthenticationChallenge,
                        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
            if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
               let trust = challenge.protectionSpace.serverTrust {
                completionHandler(.useCredential, URLCredential(trust: trust))
            } else {
                completionHandler(.performDefaultHandling, nil)
            }
        }
    }

    private static var sessions: [String: URLSession] = [:]
    private static let sessionsLock = NSLock()
    private static let trustDelegate = TrustDelegate()

    static func session(config: PrivateNetConfig) throws -> URLSession {
        let key = config.cacheKey
        sessionsLock.lock(); defer { sessionsLock.unlock() }
        if let hit = sessions[key] { return hit }
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 20
        cfg.timeoutIntervalForResource = 60
        cfg.httpMaximumConnectionsPerHost = 8
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        if config.mode == 2 {
            cfg.connectionProxyDictionary = try proxyDictionary(config.proxy)
        }
        // 直连不设 connectionProxyDictionary：走系统网络栈，VPN/全局代理自然生效。
        let session = URLSession(configuration: cfg, delegate: trustDelegate, delegateQueue: nil)
        sessions[key] = session
        return session
    }

    /// 代理地址解析：host:port / http(s)://[user:pass@]host:port / socks5://…
    static func proxyDictionary(_ raw: String) throws -> [AnyHashable: Any] {
        var s = raw.trimmingCharacters(in: .whitespaces)
        if s.isEmpty {
            throw APIError(message: "仅代理模式需要先在设置里填写代理地址")
        }
        if !s.contains("://") { s = "http://" + s }
        guard let url = URL(string: s), let host = url.host, !host.isEmpty else {
            throw APIError(message: "代理地址无效：\(raw)")
        }
        let scheme = (url.scheme ?? "http").lowercased()
        let port = url.port ?? (scheme == "https" ? 443 : scheme.hasPrefix("socks") ? 1080 : 80)
        var dict: [AnyHashable: Any] = [:]
        if scheme.hasPrefix("socks") {
            dict["SOCKSEnable"] = 1
            dict["SOCKSProxy"] = host
            dict["SOCKSPort"] = port
            if let user = url.user { dict["SOCKSUser"] = user.removingPercentEncoding ?? user }
            if let pass = url.password { dict["SOCKSPassword"] = pass.removingPercentEncoding ?? pass }
        } else {
            dict["HTTPEnable"] = 1
            dict["HTTPProxy"] = host
            dict["HTTPPort"] = port
            dict["HTTPSEnable"] = 1
            dict["HTTPSProxy"] = host
            dict["HTTPSPort"] = port
            if let user = url.user { dict["HTTPProxyUsername"] = user.removingPercentEncoding ?? user }
            if let pass = url.password { dict["HTTPProxyPassword"] = pass.removingPercentEncoding ?? pass }
        }
        return dict
    }

    static func request(_ urlString: String, config: PrivateNetConfig,
                        method: String = "GET",
                        headers: [String: String] = [:],
                        body: Data? = nil,
                        timeout: TimeInterval = 20,
                        maxBytes: Int = 8 << 20) async throws -> Response {
        guard let url = URL(string: urlString),
              url.scheme == "http" || url.scheme == "https" else {
            throw APIError(message: "无效地址")
        }
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.httpMethod = method
        req.setValue(ua, forHTTPHeaderField: "User-Agent")
        for (k, v) in headers where !v.isEmpty { req.setValue(v, forHTTPHeaderField: k) }
        req.httpBody = body
        let session = try session(config: config)
        let data: Data
        let resp: URLResponse
        do {
            (data, resp) = try await session.data(for: req)
        } catch let e as APIError {
            throw e
        } catch {
            let label = config.mode == 2 ? "仅代理连不上源站" : "直连连不上源站"
            throw APIError(message: "\(label)（\(error.localizedDescription)）")
        }
        if data.count > maxBytes { throw APIError(message: "响应超过大小限制") }
        let http = resp as? HTTPURLResponse
        return Response(status: http?.statusCode ?? 0,
                        data: data,
                        finalURL: resp.url?.absoluteString ?? urlString,
                        setCookie: http?.value(forHTTPHeaderField: "Set-Cookie") ?? "",
                        contentType: http?.value(forHTTPHeaderField: "Content-Type") ?? "")
    }

    static func getJSON(_ url: String, config: PrivateNetConfig,
                        headers: [String: String] = [:],
                        timeout: TimeInterval = 20) async throws -> Any {
        var h = headers
        if h["Accept"] == nil { h["Accept"] = "application/json, text/plain, */*" }
        let res = try await request(url, config: config, headers: h, timeout: timeout)
        if res.status < 200 || res.status >= 300 {
            throw APIError(message: "源站返回 \(res.status)")
        }
        guard let json = pJSON(res.data) else { throw APIError(message: "源站返回的不是 JSON") }
        return json
    }

    /// 测代理本身：经配置代理打一个私密源接口，通了报耗时（不经后端、不限管理员）。
    static func testProxy(address: String) async -> String {
        let addr = address.trimmingCharacters(in: .whitespaces)
        if addr.isEmpty { return "先填写代理地址再检测" }
        let t0 = Date()
        do {
            let res = try await request(
                "https://huangguoai.io/api/videos?page=1&size=1",
                config: PrivateNetConfig(mode: 2, proxy: addr), timeout: 12)
            let ms = Int(Date().timeIntervalSince(t0) * 1000)
            return res.status >= 200 && res.status < 300
                ? "代理可用 · \(ms)ms" : "代理已连通但源站返回 \(res.status) · \(ms)ms"
        } catch {
            return "代理不可用：\(error.localizedDescription)"
        }
    }
}

// MARK: - 封面本机解密（黄果旧版乱码头 / 黄果 AI AES，对齐安卓 ImageBytes）

enum PrivateCover {
    static func isImage(_ b: [UInt8]) -> Bool {
        if b.count < 12 { return false }
        if b[0] == 0xff && b[1] == 0xd8 && b[2] == 0xff { return true }
        if b[0] == 0x89 && b[1] == 0x50 && b[2] == 0x4e && b[3] == 0x47 { return true }
        if b[0] == 0x47 && b[1] == 0x49 && b[2] == 0x46 { return true }
        if b[0] == 0x52 && b[1] == 0x49 && b[8] == 0x57 && b[9] == 0x45
            && b[10] == 0x42 && b[11] == 0x50 { return true }
        if b[0] == 0x42 && b[1] == 0x4d { return true }
        return false
    }
    private static let stdLuma: [UInt8] = [
        16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55,
        14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
        18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92,
        49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99]
    private static let stdChroma: [UInt8] = [
        17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99,
        24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99,
        99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
        99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99]
    private static func hasSOS(_ buf: [UInt8], from: Int) -> Bool {
        var i = from + 1
        while i + 1 < buf.count {
            if buf[i] == 0xff && buf[i + 1] == 0xda { return true }
            i += 1
        }
        return false
    }
    private static func repairJpegHead(_ buf: [UInt8]) -> [UInt8]? {
        let limit = min(buf.count - 4, 4096)
        if limit <= 1 { return nil }
        for i in 1..<limit {
            if buf[i] != 0xff || buf[i + 1] != 0xdb { continue }
            let segLen = (Int(buf[i + 2]) << 8) | Int(buf[i + 3])
            if segLen < 60 || segLen > 300 || !hasSOS(buf, from: i) { continue }
            return [0xff, 0xd8] + Array(buf[i...])
        }
        for i in 1..<limit {
            if buf[i] != 0xff { continue }
            let marker = buf[i + 1]
            if marker != 0xc0 && marker != 0xc2 { continue }
            let segLen = (Int(buf[i + 2]) << 8) | Int(buf[i + 3])
            if segLen < 8 || segLen > 300 || !hasSOS(buf, from: i) { continue }
            var dqt: [UInt8] = [0xff, 0xdb, 0, 0x43, 0] + stdLuma
            dqt += [0xff, 0xdb, 0, 0x43, 1] + stdChroma
            return [0xff, 0xd8] + dqt + Array(buf[i...])
        }
        return nil
    }
    /// 解不出原样返回，调用方按 isImage 决定弃留。
    static func decrypt(_ buf: [UInt8]) -> [UInt8] {
        if buf.count < 32 || isImage(buf) { return buf }
        var out = PrivateAES.cbcDecrypt(
            key: Array("f5d965df75336270".utf8),
            iv: Array("97b60374abc2fbe1".utf8), data: buf)
        if var o = out, o.count >= 12 {
            let png = o[0] == 0x89 && o[1] == 0x50 && o[2] == 0x4e && o[3] == 0x47
                && o[4] == 0x0d && o[5] == 0x0a && o[6] == 0x14 && o[7] == 0x0a
            let jpeg = o[0] == 0xff && o[1] == 0xd8 && o[2] == 0xff
            var ok = false
            if png { ok = true }
            else if jpeg {
                switch o[3] {
                case 0xe0: ok = o[6] == 0x44 && o[7] == 0x46 && o[8] == 0x49 && o[9] == 0x46 && o[10] == 0
                case 0xdb: ok = (o[6] & 0xfc) == 0x0c
                case 0xe1: ok = o[6] == 0x4b && o[7] == 0x78 && o[8] == 0x69 && o[9] == 0x66
                case 0xe2: ok = o[6] == 0x47 && o[7] == 0x43 && o[8] == 0x43 && o[9] == 0x5f
                default: break
                }
            }
            if ok { o[6] ^= 0x0e; out = o }
        }
        if let o = out, isImage(o) { return o }
        if let patched = repairJpegHead(buf), isImage(patched) { return patched }
        return buf
    }
    /// 黄果旧版图床换过域名：原域名解析不出时换镜像域名再取（路径不变）。
    static func variants(_ url: String) -> [String] {
        var out = [url]
        guard var comps = URLComponents(string: url), let host = comps.host else { return out }
        let mirrors = ["pic.zdmhyg.cn": "zzzznnn.lkkwip.cn",
                       "zzzznnn.lkkwip.cn": "pic.zdmhyg.cn"]
        if let alt = mirrors[host] {
            comps.host = alt
            if let s = comps.string { out.append(s) }
        }
        return out
    }
    /// 各源封面 Referer：图床多半不校验、带错反而 403，只有帝果认站点 Referer。
    static func referer(site: String) -> String {
        site == "dsd" ? "https://www.dsd901.lol/" : ""
    }
    /// 本机取封面并解密；失败返回 nil 让上层显示占位（不撞后端）。
    static func fetch(site: String, rawURL: String,
                      config: PrivateNetConfig) async -> Data? {
        let url = rawURL.trimmingCharacters(in: .whitespaces)
        guard url.hasPrefix("http://") || url.hasPrefix("https://") else { return nil }
        for candidate in variants(url) {
            var headers = ["Accept": "image/*,*/*"]
            let ref = referer(site: site)
            if !ref.isEmpty { headers["Referer"] = ref }
            guard let res = try? await PrivateNet.request(
                candidate, config: config, headers: headers,
                timeout: 12, maxBytes: 8 << 20),
                  res.status >= 200, res.status < 300 else { continue }
            let bytes = decrypt(Array(res.data))
            if bytes.count >= 64 && isImage(bytes) { return Data(bytes) }
        }
        return nil
    }
}

// MARK: - 播放本机网关（veyra-priv:// 代取清单/分片/密钥，带 Referer/Cookie/代理）

struct PrivateStreamInfo {
    var url: String
    var referer: String = ""
    var cookie: String = ""
    var keyHex: String = ""   // 清单无 EXT-X-KEY 时的兜底 AES 密钥（hex）
    var title: String = ""
    var cover: String = ""
}

#if canImport(AVFoundation)
final class PrivateStreamLoader: NSObject, AVAssetResourceLoaderDelegate {
    static let scheme = "veyra-priv"
    private let stream: PrivateStreamInfo
    private let config: PrivateNetConfig
    private let queue = DispatchQueue(label: "veyra.private.loader")
    private static var registry: [String: PrivateStreamLoader] = [:]
    private static var registryOrder: [String] = []
    private static let registryLock = NSLock()

    private init(stream: PrivateStreamInfo, config: PrivateNetConfig) {
        self.stream = stream
        self.config = config
    }

    /// 返回播放 URL：明文 mp4 且无头/无代理时直连源站；其余走本机网关
    /// （HLS 清单相对地址、Referer/Cookie、代理出口、密钥兜底都靠网关）。
    static func prepare(stream: PrivateStreamInfo, config: PrivateNetConfig) -> URL? {
        let lower = stream.url.lowercased()
        let isHLS = lower.contains(".m3u8")
        if !isHLS && stream.referer.isEmpty && stream.cookie.isEmpty
            && stream.keyHex.isEmpty && config.mode == 1 {
            return URL(string: stream.url)
        }
        let loader = PrivateStreamLoader(stream: stream, config: config)
        let token = UUID().uuidString
        registryLock.lock()
        registry[token] = loader
        registryOrder.append(token)
        while registryOrder.count > 32 {
            registry.removeValue(forKey: registryOrder.removeFirst())
        }
        registryLock.unlock()
        let ext = isHLS ? "m3u8" : "mp4"
        return URL(string: "\(scheme)://stream/\(token).\(ext)")
    }

    static func makeAsset(url: URL) -> AVURLAsset? {
        guard url.scheme == scheme else { return nil }
        let token = url.deletingPathExtension().lastPathComponent
        registryLock.lock()
        let loader = registry[token]
        registryLock.unlock()
        let asset = AVURLAsset(url: url)
        if let loader {
            asset.resourceLoader.setDelegate(loader, queue: loader.queue)
        }
        return asset
    }

    // 网关内地址编码：veyra-priv://x/<base64url(真实地址)>/<文件名>
    private static func gatewayURL(real: String, name: String) -> String {
        let b64 = Data(real.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        let safeName = name.isEmpty ? "seg.ts" : name
        return "\(scheme)://x/\(b64)/\(safeName)"
    }
    private static func realURL(from url: URL) -> String? {
        let parts = url.pathComponents.filter { $0 != "/" }
        guard parts.count >= 1 else { return nil }
        var b64 = parts[0].replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        while b64.count % 4 != 0 { b64 += "=" }
        guard let data = Data(base64Encoded: b64) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    private func fetch(real: String, range: String?) async throws -> (Data, String, Int) {
        var headers: [String: String] = [:]
        if !stream.referer.isEmpty { headers["Referer"] = stream.referer }
        if !stream.cookie.isEmpty { headers["Cookie"] = stream.cookie }
        if let range { headers["Range"] = range }
        let res = try await PrivateNet.request(
            real, config: config, headers: headers,
            timeout: 30, maxBytes: 64 << 20)
        if res.status < 200 || res.status >= 300 {
            throw APIError(message: "媒体服务器错误 HTTP \(res.status)")
        }
        return (res.data, res.contentType, res.status)
    }

    /// 清单改写：相对/绝对分片、子清单、密钥地址全部换成网关地址；
    /// 清单没写 EXT-X-KEY 但取流给了 keyHex 时补一行（密钥走网关内存）。
    private func rewritePlaylist(_ text: String, base: String) -> String {
        var out: [String] = []
        var hasKey = false
        for rawLine in text.components(separatedBy: "\n") {
            let line = rawLine.trimmingCharacters(in: .whitespaces)
            if line.hasPrefix("#EXT-X-KEY") {
                hasKey = true
                if let m = pFirst("URI=\"([^\"]+)\"", line) {
                    let real = pAbsolute(m[1], base: base)
                    out.append(line.replacingOccurrences(
                        of: "URI=\"\(m[1])\"",
                        with: "URI=\"\(Self.gatewayURL(real: real, name: "key.bin"))\""))
                    continue
                }
                out.append(rawLine)
            } else if line.hasPrefix("#") {
                // EXT-X-MAP / EXT-X-MEDIA 等带 URI= 的标签同样改写
                if let m = pFirst("URI=\"([^\"]+)\"", line) {
                    let real = pAbsolute(m[1], base: base)
                    let name = (real as NSString).lastPathComponent
                    out.append(line.replacingOccurrences(
                        of: "URI=\"\(m[1])\"",
                        with: "URI=\"\(Self.gatewayURL(real: real, name: name))\""))
                } else {
                    out.append(rawLine)
                }
            } else if line.isEmpty {
                out.append(rawLine)
            } else {
                let real = pAbsolute(line, base: base)
                var name = (real as NSString).lastPathComponent
                if name.isEmpty { name = "seg.ts" }
                if !name.contains(".") { name += ".ts" }
                out.append(Self.gatewayURL(real: real, name: name))
            }
        }
        var result = out.joined(separator: "\n")
        if !hasKey && stream.keyHex.count == 32 {
            let keyURL = "\(Self.scheme)://key/\(stream.keyHex)/key.bin"
            result = result.replacingOccurrences(
                of: "#EXTM3U",
                with: "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"\(keyURL)\"")
        }
        return result
    }

    func resourceLoader(_ resourceLoader: AVAssetResourceLoader,
                        shouldWaitForLoadingOfRequestedResource
                        loadingRequest: AVAssetResourceLoadingRequest) -> Bool {
        guard let url = loadingRequest.request.url else {
            loadingRequest.finishLoading(with: APIError(message: "播放地址无效"))
            return true
        }
        Task {
            do {
                let data: Data
                let contentType: String
                if url.host == "key" {
                    let hex = url.pathComponents.filter { $0 != "/" }.first ?? ""
                    data = Data(hgHex(hex))
                    contentType = "application/octet-stream"
                } else {
                    let real = url.host == "stream" ? stream.url
                        : (Self.realURL(from: url) ?? "")
                    if real.isEmpty { throw APIError(message: "播放地址无效") }
                    var range: String? = nil
                    if let dr = loadingRequest.dataRequest, dr.requestedOffset > 0
                        || (!dr.requestsAllDataToEndOfResource && dr.requestedLength > 0) {
                        let start = dr.requestedOffset
                        range = dr.requestsAllDataToEndOfResource
                            ? "bytes=\(start)-"
                            : "bytes=\(start)-\(start + Int64(dr.requestedLength) - 1)"
                    }
                    let (raw, type, _) = try await fetch(real: real, range: range)
                    let isPlaylist = real.lowercased().contains(".m3u8")
                        || type.contains("mpegurl") || type.contains("m3u8")
                        || (raw.count >= 7 && String(data: raw.prefix(7), encoding: .utf8) == "#EXTM3U")
                    if isPlaylist, let text = String(data: raw, encoding: .utf8) {
                        data = Data(rewritePlaylist(text, base: real).utf8)
                        contentType = "application/vnd.apple.mpegurl"
                    } else {
                        data = raw
                        contentType = type.isEmpty ? "video/mp2t" : type
                    }
                }
                if let info = loadingRequest.contentInformationRequest {
                    info.contentType = contentType
                    info.contentLength = Int64(data.count)
                    info.isByteRangeAccessSupported = false
                }
                loadingRequest.dataRequest?.respond(with: data)
                loadingRequest.finishLoading()
            } catch {
                loadingRequest.finishLoading(with: error)
            }
        }
        return true
    }
}
#endif

// MARK: - Provider 统一形状

struct PrivateHomeData {
    var featured: [Item] = []
    var items: [Item] = []
    var recommend: [Item] = []
    var newest: [Item] = []
    var recommendNext: Int? = nil
    var newestNext: Int? = nil
}
struct PrivateListData {
    var items: [Item] = []
    var nextPage: Int? = nil
}
struct PrivateDetailData {
    var title: String = ""
    var cover: String = ""
    var description: String = ""
    var badge: String = ""
    var episodes: [Int] = []
}

func pCard(site: String, id: String, title: String, cover: String,
           description: String = "", badge: String = "", score: String = "",
           type: String = "", tags: [String] = []) -> Item {
    var item = Item(id: id, title: String(title.prefix(200)), cover: cover, site: site)
    item.description = String(description.prefix(4000))
    item.badge = badge
    item.score = score
    item.type = type
    item.tags = tags
    if let m = pFirst("(\\d+)\\s*集", badge) { item.episodeCount = Int(m[1]) ?? 0 }
    return item
}
func pScoreText(_ v: Double) -> String {
    v > 0 ? String(format: "%.1f", v) : ""
}
func pEpisodeLabel(total: Int, finished: Bool) -> String {
    total > 0 ? (finished ? "全 \(total) 集" : "更新至 \(total) 集") : ""
}

// 简单 TTL 缓存（详情/分类/目录）：key 含模式与代理，切模式不串数据。
final class PrivateCache {
    static let shared = PrivateCache()
    private var store: [String: (value: Any, expires: Date)] = [:]
    private let lock = NSLock()
    func get(_ key: String) -> Any? {
        lock.lock(); defer { lock.unlock() }
        guard let hit = store[key], hit.expires > Date() else { return nil }
        return hit.value
    }
    func set(_ key: String, _ value: Any, ttl: TimeInterval) {
        lock.lock(); defer { lock.unlock() }
        if store.count >= 600 { store.removeAll() }
        store[key] = (value, Date().addingTimeInterval(ttl))
    }
    func clear() { lock.lock(); store.removeAll(); lock.unlock() }
}

// MARK: - 旧版 App 接口底座（黄果旧版用；协议同桌面 legacy-core.ts）

final class LegacyClient {
    struct Config {
        var key: String
        var name: String
        var bases: [String]
        var front: String
        var cdn: String
        var ua: String
        var userAgent: (String) -> String
        var newDevice: () -> String
    }
    private let config: Config
    private let lock = NSLock()
    private var token = ""
    private var device: String
    private var protocolKeys: (interfaceKey: String, paramKey: String, paramIv: String)?
    private var protocolAt: Double
    private var base: String

    private static let fallback = (interfaceKey: "65dc07d1b7915c6b2937432b091837a7",
                                   paramKey: "BxJand%xf5h3sycH",
                                   paramIv: "BxJand%xf5h3sycH")

    init(config: Config) {
        self.config = config
        let defaults = UserDefaults.standard
        device = defaults.string(forKey: "legacy-\(config.key)-device") ?? ""
        base = defaults.string(forKey: "legacy-\(config.key)-base") ?? ""
        protocolAt = defaults.double(forKey: "legacy-\(config.key)-at")
        if let ik = defaults.string(forKey: "legacy-\(config.key)-ik"),
           let pk = defaults.string(forKey: "legacy-\(config.key)-pk"),
           let pi = defaults.string(forKey: "legacy-\(config.key)-pi"),
           Date().timeIntervalSince1970 - protocolAt < 7 * 24 * 3600 {
            protocolKeys = (ik, pk, pi)
        }
    }
    private func save() {
        let d = UserDefaults.standard
        d.set(device, forKey: "legacy-\(config.key)-device")
        d.set(base, forKey: "legacy-\(config.key)-base")
        d.set(protocolAt, forKey: "legacy-\(config.key)-at")
        if let p = protocolKeys {
            d.set(p.interfaceKey, forKey: "legacy-\(config.key)-ik")
            d.set(p.paramKey, forKey: "legacy-\(config.key)-pk")
            d.set(p.paramIv, forKey: "legacy-\(config.key)-pi")
        }
    }
    private func bases() -> [String] {
        var list = config.bases
        lock.lock(); let saved = base; lock.unlock()
        if !saved.isEmpty {
            list.removeAll { $0 == saved }
            list.insert(saved, at: 0)
        }
        return list
    }
    /// 抓官网脚本捞新密钥；失败保持原值，绝不把能用的密钥冲掉。
    private func refreshProtocol(net: PrivateNetConfig) async {
        do {
            let page = try await PrivateNet.request(
                config.front + "/", config: net,
                headers: ["Referer": config.front + "/"], timeout: 8, maxBytes: 1 << 20)
            let html = page.text
            guard let m = pFirst("<script[^>]*type=\"module\"[^>]*src=\"([^\"]+)\"", html)
            else { throw APIError(message: "未找到前端脚本") }
            let scriptURL = pAbsolute(m[1], base: config.front + "/")
            let script = try await PrivateNet.request(
                scriptURL, config: net,
                headers: ["Referer": config.front + "/"], timeout: 10, maxBytes: 4 << 20).text
            func pick(_ name: String) -> String {
                pFirst("[\"']\(name)[\"']\\s*[:,]\\s*[\"']([^\"'\\\\\\r\\n]+)[\"']", script,
                       options: [])?[1] ?? ""
            }
            let found = (interfaceKey: pick("interfaceKey"),
                         paramKey: pick("parameterKey"),
                         paramIv: pick("parameterIv"))
            guard !found.interfaceKey.isEmpty, found.paramKey.count == 16,
                  found.paramIv.count == 16 else {
                throw APIError(message: "协议解析失败")
            }
            lock.lock()
            protocolKeys = found
            protocolAt = Date().timeIntervalSince1970
            save()
            lock.unlock()
        } catch {
            lock.lock()
            if protocolKeys == nil {
                protocolKeys = Self.fallback
                protocolAt = Date().timeIntervalSince1970
            }
            lock.unlock()
        }
    }
    private func keys(net: PrivateNetConfig, force: Bool = false)
        async -> (interfaceKey: String, paramKey: String, paramIv: String) {
        if force {
            lock.lock(); protocolKeys = nil; protocolAt = 0; lock.unlock()
            await refreshProtocol(net: net)
        }
        lock.lock()
        let current = protocolKeys
        let at = protocolAt
        lock.unlock()
        if let current {
            if Date().timeIntervalSince1970 - at >= 24 * 3600 {
                Task { await self.refreshProtocol(net: net) }
            }
            return current
        }
        lock.lock()
        protocolKeys = Self.fallback
        protocolAt = Date().timeIntervalSince1970
        lock.unlock()
        Task { await self.refreshProtocol(net: net) }
        return Self.fallback
    }
    private func encryptParam(_ value: Any, key: String, iv: String) -> String {
        let json = (try? JSONSerialization.data(withJSONObject: value)) ?? Data()
        let enc = PrivateAES.cbcEncrypt(key: Array(key.utf8), iv: Array(iv.utf8),
                                        data: Array(json))
        return Data(enc).base64EncodedString()
    }
    private func decryptResponse(_ dataString: String, interfaceKey: String) throws -> Any {
        guard let payload = Data(base64Encoded: dataString.trimmingCharacters(in: .whitespaces)),
              payload.count >= 12 else { throw APIError(message: "响应密文过短") }
        let bytes = Array(payload)
        let prefix = Array(bytes[0..<12])
        let mixed = Array(interfaceKey.utf8) + prefix
        let half = mixed.count >> 1
        let seed = Array(pSHA256(mixed)[8..<24])
        let left = seed + Array(mixed[0..<half])
        let right = Array(mixed[half...]) + seed
        let h1 = pSHA256(left)
        let h2 = pSHA256(right)
        let key = Array(h1[0..<8]) + Array(h2[8..<24]) + Array(h1[24...])
        let iv = Array(h2[0..<4]) + Array(h1[12..<20]) + Array(h2[28...])
        let body = Array(bytes[12...])
        guard body.count % 16 == 0 else { throw APIError(message: "响应密文未对齐") }
        var plain = PrivateAES.cbcDecryptRaw(key: key, iv: iv, data: body)
        if let last = plain.last, last > 0, last <= 16, Int(last) <= plain.count {
            plain = Array(plain[0..<(plain.count - Int(last))])
        }
        guard let json = pJSON(Data(plain)) else {
            throw APIError(message: "\(config.name)响应解密失败")
        }
        return json
    }
    private func apiHeaders() -> [String: String] {
        lock.lock(); let dev = device; lock.unlock()
        var headers = [
            "Accept": "application/json",
            "temp": "test",
            "X-User-Agent": config.userAgent(dev.isEmpty
                ? "00000000000000000000000000000" : dev),
            "User-Agent": config.ua,
        ]
        if !config.front.isEmpty {
            headers["Origin"] = config.front
            headers["Referer"] = config.front + "/"
        }
        return headers
    }
    private func login(net: PrivateNetConfig, force: Bool = false) async throws -> String {
        lock.lock()
        let existing = token
        if device.isEmpty { device = config.newDevice(); save() }
        let dev = device
        lock.unlock()
        if !existing.isEmpty && !force { return existing }
        let keys = await keys(net: net, force: force)
        var lastError: Error = APIError(message: "\(config.name)访客登录失败")
        for base in bases() {
            do {
                var headers = apiHeaders()
                headers["Content-Type"] = "application/json"
                let body = try JSONSerialization.data(withJSONObject: [
                    "data": encryptParam(
                        ["devID": dev, "sysType": "ios", "isAppStore": false],
                        key: keys.paramKey, iv: keys.paramIv),
                ])
                let res = try await PrivateNet.request(
                    base + "/api/app/mine/login/h5", config: net,
                    method: "POST", headers: headers, body: body, timeout: 8)
                guard let envelope = pJSON(res.data) as? JSONDict else {
                    throw APIError(message: "\(config.name)访客登录失败")
                }
                var data: Any = envelope["data"] ?? [:]
                if let s = data as? String {
                    data = try decryptResponse(s, interfaceKey: keys.interfaceKey)
                }
                let dict = pDict(data)
                let found = pStr(dict["token"]).isEmpty
                    ? pStr(dict["accessToken"]) : pStr(dict["token"])
                if found.isEmpty { throw APIError(message: "\(config.name)访客登录失败") }
                lock.lock(); token = found; self.base = base; save(); lock.unlock()
                return found
            } catch { lastError = error }
        }
        if !force { return try await login(net: net, force: true) }
        throw lastError
    }
    func api(_ path: String, params: JSONDict? = nil,
             net: PrivateNetConfig, retried: Bool = false) async throws -> Any {
        let keys = await keys(net: net)
        let token = try await login(net: net)
        var lastError: Error = APIError(message: "\(config.name)请求失败")
        for base in bases() {
            do {
                var url = base + path
                if let params {
                    url += (url.contains("?") ? "&" : "?") + "data="
                        + pEnc(encryptParam(params, key: keys.paramKey, iv: keys.paramIv))
                }
                var headers = apiHeaders()
                headers["Authorization"] = token
                let res = try await PrivateNet.request(url, config: net, headers: headers, timeout: 15)
                guard let envelope = pJSON(res.data) as? JSONDict else {
                    throw APIError(message: "\(config.name)返回 \(res.status)")
                }
                let code = pStr(envelope["code"]).replacingOccurrences(of: "\"", with: "")
                if !code.isEmpty && code != "200" && code != "0" && code != "null" {
                    if (code == "5005" || code == "5009") && !retried {
                        lock.lock(); self.token = ""; lock.unlock()
                        return try await api(path, params: params, net: net, retried: true)
                    }
                    throw APIError(message: "\(config.name)：\(String(pStr(envelope["msg"]).isEmpty ? code : pStr(envelope["msg"])).prefix(100))")
                }
                var data: Any = envelope["data"] ?? NSNull()
                if let s = data as? String, envelope["hash"] != nil {
                    do {
                        data = try decryptResponse(s, interfaceKey: keys.interfaceKey)
                    } catch {
                        if !retried {
                            lock.lock(); self.token = ""; protocolKeys = nil; lock.unlock()
                            return try await api(path, params: params, net: net, retried: true)
                        }
                        throw APIError(message: "\(config.name)响应解密失败")
                    }
                }
                if data is NSNull { throw APIError(message: "\(config.name)没有返回数据") }
                lock.lock()
                if self.base != base { self.base = base; save() }
                lock.unlock()
                return data
            } catch { lastError = error }
        }
        throw lastError
    }
    func playURL(videoUrl: String, net: PrivateNetConfig) async throws -> (url: String, referer: String) {
        let token = try await login(net: net)
        lock.lock(); let saved = base; lock.unlock()
        let base = saved.isEmpty ? config.bases[0] : saved
        var url = "\(base)/api/app/vid/h5/m3u8/\(pEnc(videoUrl))?token=\(pEnc(token))"
        if !config.cdn.isEmpty { url += "&c=\(pEnc(config.cdn))" }
        return (url, config.front + "/")
    }
}

// MARK: - 黄果旧版（cloudfront，协议同桌面 cloudfront.ts）

enum CloudfrontSource {
    static let site = "cloudfront"
    private static let front = "https://d2pypzndaqisk.cloudfront.net"
    private static let client = LegacyClient(config: .init(
        key: "cloudfront", name: "黄果旧版",
        bases: ["https://dr6skssi3nxbk.cloudfront.net"],
        front: front, cdn: "https://sjljsla.lkkwip.cn",
        ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.6 Mobile/15E148 Safari/604.1",
        userAgent: { device in
            "BuildID=com.abc.Butterfly;SysType=ios;DevID=\(device);Ver=1.0.0;DevType=iPhone;DeviceBrand=APPLE;DeviceModel=iPhone;SystemName=iOS;SystemVersion=18.7;Terminal=1;IsH5=1;Sid=00000000000000000000000000000000"
        },
        newDevice: {
            let hex = (0..<4).map { _ in String(format: "%02X", UInt8.random(in: 0...255)) }.joined()
            return hex + String(Int(Date().timeIntervalSince1970 * 1000))
        }))

    private static func coverURL(_ value: Any?) -> String {
        let raw = pStr(value).trimmingCharacters(in: .whitespaces)
        if raw.isEmpty { return "" }
        if raw.hasPrefix("//") { return "https:" + raw }
        if raw.lowercased().hasPrefix("http://") || raw.lowercased().hasPrefix("https://") { return raw }
        let path = String(raw.drop(while: { $0 == "/" }))
        return (path.hasPrefix("upload") ? "https://pic.zdmhyg.cn/" : "https://zzzznnn.lkkwip.cn/") + path
    }
    private static func card(_ row: JSONDict, tabName: String = "") -> Item {
        let episodes = Int(pNum(row["totalEpisode"]) > 0
            ? pNum(row["totalEpisode"]) : pNum(row["updateEpisode"]))
        var tags: [String] = []
        if !pStr(row["anchor"]).isEmpty { tags.append(String(pStr(row["anchor"]).prefix(12))) }
        for tag in pArr(row["tagNames"]) where tags.count < 3 {
            if !pStr(tag).isEmpty { tags.append(String(pStr(tag).prefix(12))) }
        }
        let finished = Int(pNum(row["continueStatus"])) == 2
        return pCard(site: site, id: pStr(row["id"]), title: pStr(row["title"]),
                     cover: coverURL(pStr(row["cover"]).isEmpty ? row["horizontalCover"] : row["cover"]),
                     description: pStr(row["summary"]),
                     badge: pEpisodeLabel(total: episodes, finished: finished),
                     score: pScoreText(pNum(row["scoreExtra"])),
                     type: String((pStr(row["categoryName"]).isEmpty ? tabName : pStr(row["categoryName"])).prefix(20)),
                     tags: Array(tags.prefix(4)))
    }
    static func categories(net: PrivateNetConfig) async throws -> [(id: String, name: String)] {
        let key = "cloudfront:tabs:\(net.cacheKey)"
        if let hit = PrivateCache.shared.get(key) as? [(id: String, name: String)] { return hit }
        let data = try await client.api("/api/app/playlet-tab/all", net: net)
        let list = (data as? [Any]) ?? pArr(pDict(data)["list"])
        let items = list.map { pDict($0) }
            .filter { !pStr($0["id"]).isEmpty && !pStr($0["name"]).isEmpty }
            .map { (id: pStr($0["id"]), name: String(pStr($0["name"]).prefix(24))) }
        if items.isEmpty { throw APIError(message: "黄果旧版没有返回可用分类") }
        PrivateCache.shared.set(key, items, ttl: 30 * 60)
        return items
    }
    private static func tabPage(_ tabId: String, page: Int,
                                net: PrivateNetConfig) async throws -> PrivateListData {
        let data = try await client.api(
            "/api/app/playlet/home/tab/\(pEnc(tabId))",
            params: ["pageNumber": page, "pageSize": 20, "tabSortType": "1"], net: net)
        let rows = pArr(pDict(data)["list"]).map { pDict($0) }
        let tabName = (try? await categories(net: net))?.first { $0.id == tabId }?.name ?? ""
        let items = rows.map { card($0, tabName: tabName) }
            .filter { !$0.id.isEmpty && !$0.title.isEmpty }
        return PrivateListData(items: items, nextPage: rows.count >= 20 ? page + 1 : nil)
    }
    static func home(net: PrivateNetConfig) async throws -> PrivateHomeData {
        let list = try await categories(net: net)
        async let firstTask = tabPage(list[0].id, page: 1, net: net)
        let first = try await firstTask
        var second = PrivateListData()
        if list.count > 1 {
            second = (try? await tabPage(list[1].id, page: 1, net: net)) ?? PrivateListData()
        }
        return PrivateHomeData(
            featured: Array(first.items.prefix(5)),
            items: first.items,
            recommend: Array(first.items.prefix(6)),
            newest: Array(second.items.prefix(6)),
            recommendNext: first.nextPage, newestNext: second.nextPage)
    }
    static func category(slug: String, page: Int,
                         net: PrivateNetConfig) async throws -> PrivateListData {
        if !slug.isEmpty && slug != "new" && slug != "latest" {
            return try await tabPage(slug, page: page, net: net)
        }
        let list = try await categories(net: net)
        return try await tabPage(list[0].id, page: page, net: net)
    }
    static func search(keyword: String, page: Int,
                       net: PrivateNetConfig) async throws -> PrivateListData {
        let data = try await client.api(
            "/api/app/playlet/keyword/search",
            params: ["keyword": keyword, "pageNumber": page, "pageSize": 20], net: net)
        let rows = pArr(pDict(data)["list"]).map { pDict($0) }
        return PrivateListData(
            items: rows.map { card($0) }.filter { !$0.id.isEmpty && !$0.title.isEmpty },
            nextPage: rows.count >= 20 ? page + 1 : nil)
    }
    private struct EpRef { var number: Int; var videoUrl: String }
    private static func detailFull(id: String, net: PrivateNetConfig)
        async throws -> (detail: PrivateDetailData, eps: [EpRef]) {
        guard pFirst("^[0-9a-f]{16,32}$", id) != nil else {
            throw APIError(message: "无效剧集")
        }
        let key = "cloudfront:detail:\(id):\(net.cacheKey)"
        if let hit = PrivateCache.shared.get(key) as? (PrivateDetailData, [EpRef]) {
            return hit
        }
        let data = pDict(try await client.api("/api/app/playlet/detail/\(pEnc(id))", net: net))
        let info = card(data)
        if info.title.isEmpty { throw APIError(message: "黄果旧版没有返回这部剧") }
        var rows = pArr(data["chapters"]).map { pDict($0) }
        if rows.isEmpty {
            let extra = try await client.api("/api/app/playlet-chapter/list/\(pEnc(id))", net: net)
            rows = ((extra as? [Any]) ?? pArr(pDict(extra)["list"])).map { pDict($0) }
        }
        var eps: [EpRef] = []
        for (index, row) in rows.enumerated() {
            let number = Int(pNum(row["currentEpisode"])) > 0
                ? Int(pNum(row["currentEpisode"])) : index + 1
            eps.append(EpRef(number: number, videoUrl: pStr(row["videoUrl"])))
        }
        eps.sort { $0.number < $1.number }
        if eps.isEmpty { throw APIError(message: "这一部没有可播放的分集") }
        let detail = PrivateDetailData(
            title: info.title, cover: info.cover, description: info.description,
            badge: "共 \(eps.count) 集", episodes: eps.map { $0.number })
        PrivateCache.shared.set(key, (detail, eps), ttl: 10 * 60)
        return (detail, eps)
    }
    static func detail(id: String, net: PrivateNetConfig) async throws -> PrivateDetailData {
        try await detailFull(id: id, net: net).detail
    }
    static func episode(id: String, number: Int,
                        net: PrivateNetConfig) async throws -> PrivateStreamInfo {
        let (detail, eps) = try await detailFull(id: id, net: net)
        guard let hit = eps.first(where: { $0.number == number }),
              !hit.videoUrl.isEmpty else {
            throw APIError(message: "这一集没有可用的播放地址")
        }
        let target = try await client.playURL(videoUrl: hit.videoUrl, net: net)
        return PrivateStreamInfo(url: target.url, referer: target.referer,
                                 title: detail.title, cover: detail.cover)
    }
}

// MARK: - 黄果 AI（huangguoai，协议同桌面 huangguoai.ts；URLSession TLS 指纹与 curl 不同，
// 若源站按 JA3 风控会在真机暴露，镜像探活+换镜像逻辑与桌面一致）

enum HuangguoAiSource {
    static let site = "huangguoai"
    private static let mirrors = ["https://huangguoai.io", "https://huangguodrama.io"]
    private static let aiCategories = [(id: "ai-duanju", name: "AI 短剧"),
                                       (id: "ai-manju", name: "AI 漫剧")]
    private static let lock = NSLock()
    private static var base = ""
    private static var dead: Set<String> = []

    private static func jsonAt(base: String, path: String, net: PrivateNetConfig,
                               method: String = "GET", body: Any? = nil,
                               timeout: TimeInterval = 20) async throws -> Any {
        var headers = ["Accept": "application/json",
                       "Referer": base + "/", "Origin": base]
        var data: Data? = nil
        if method == "POST" {
            headers["Content-Type"] = "application/json"
            data = try? JSONSerialization.data(withJSONObject: body ?? [String: Any]())
        }
        let res = try await PrivateNet.request(base + path, config: net, method: method,
                                               headers: headers, body: data, timeout: timeout)
        if res.status < 200 || res.status >= 300 {
            throw APIError(message: "站点返回 \(res.status)")
        }
        guard let envelope = pJSON(res.data) as? JSONDict else {
            throw APIError(message: "站点返回格式异常")
        }
        if pStr(envelope["status"]) != "1" {
            throw APIError(message: String((pStr(envelope["msg"]).isEmpty
                ? "接口没有返回数据" : pStr(envelope["msg"])).prefix(120)))
        }
        return envelope["data"] ?? NSNull()
    }
    private static func ensureBase(net: PrivateNetConfig) async throws -> String {
        lock.lock()
        let current = base
        var pool = mirrors.filter { !dead.contains($0) }
        if pool.isEmpty { dead.removeAll(); pool = mirrors }
        lock.unlock()
        if !current.isEmpty { return current }
        // 镜像探活：逐个试（主域名常年打不通），取第一个回话的钉住
        var reasons: [String] = []
        for candidate in pool {
            do {
                _ = try await jsonAt(base: candidate, path: "/api/videos?page=1&size=1",
                                     net: net, timeout: 12)
                lock.lock(); base = candidate; lock.unlock()
                return candidate
            } catch { reasons.append(error.localizedDescription) }
        }
        throw APIError(message: "黄果线路都不通（\(String(reasons.joined(separator: "；").prefix(160)))）")
    }
    private static func edge(_ path: String, net: PrivateNetConfig,
                             method: String = "GET", body: Any? = nil) async throws -> Any {
        var lastError: Error = APIError(message: "镜像无响应")
        for _ in 0..<2 {
            let base = try await ensureBase(net: net)
            do {
                return try await jsonAt(base: base, path: path, net: net,
                                        method: method, body: body)
            } catch {
                lastError = error
                lock.lock(); dead.insert(base); self.base = ""; lock.unlock()
            }
        }
        throw APIError(message: "黄果线路暂不可用（\(lastError.localizedDescription)）")
    }
    private static func absolute(_ value: Any?) -> String {
        let raw = pStr(value).trimmingCharacters(in: .whitespaces)
        if raw.isEmpty { return "" }
        if raw.lowercased().hasPrefix("http://") || raw.lowercased().hasPrefix("https://") { return raw }
        lock.lock(); let b = base; lock.unlock()
        return b.isEmpty ? raw : b + (raw.hasPrefix("/") ? "" : "/") + raw
    }
    private static func card(_ row: JSONDict, category: String = "") -> Item {
        let episodes = Int(pNum(row["total_episodes"]) > 0
            ? pNum(row["total_episodes"]) : pNum(row["episode_count"]))
        var tags = pArr(row["tags"]).map { pStr($0) }
            .filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
        tags = Array(tags.prefix(4))
        let hot = pNum(row["hot"])
        if hot >= 10000 { tags.append(String(format: "%.1f万热度", hot / 10000)) }
        let finished = pBool(row["is_finished"])
        let id = pStr(row["id"]).isEmpty ? pStr(row["video_id"]) : pStr(row["id"])
        return pCard(site: site, id: id, title: pStr(row["title"]),
                     cover: absolute(row["cover"]),
                     description: pStr(row["description"]),
                     badge: pEpisodeLabel(total: episodes, finished: finished),
                     score: pScoreText(pNum(row["score"])),
                     type: String((category.isEmpty ? "AI 短剧" : category).prefix(20)),
                     tags: Array(tags.prefix(5)))
    }
    private static func rowsOf(_ data: Any) -> [JSONDict] {
        if let arr = data as? [Any] { return arr.map { pDict($0) } }
        let dict = pDict(data)
        let rows = pArr(dict["items"]).isEmpty ? pArr(dict["list"]) : pArr(dict["items"])
        return rows.map { pDict($0) }
    }
    private static func list(_ path: String, page: Int, size: Int, category: String,
                             net: PrivateNetConfig) async throws -> PrivateListData {
        let data = try await edge(path, net: net)
        let items = rowsOf(data).map { card($0, category: category) }
            .filter { !$0.id.isEmpty && !$0.title.isEmpty }
        let pagination = pDict(pDict(data)["pagination"])
        let total = Int(pNum(pagination["total"]) > 0
            ? pNum(pagination["total"]) : pNum(pagination["count"]))
        let pages = Int(pNum(pagination["pages"]))
        let next: Int?
        if pages > 0 { next = page < pages ? page + 1 : nil }
        else if rowsOf(data).count >= size { next = page + 1 }
        else { next = total > 0 && page * size < total ? page + 1 : nil }
        return PrivateListData(items: items, nextPage: next)
    }
    static func categories() -> [(id: String, name: String)] {
        [(id: "", name: "全部"), (id: "new", name: "最新"), (id: "hot", name: "热门榜")]
            + aiCategories
    }
    static func home(net: PrivateNetConfig) async throws -> PrivateHomeData {
        var feed = PrivateListData()
        var feedError: Error? = nil
        do { feed = try await list("/api/videos?page=1&size=20", page: 1, size: 20,
                                   category: "AI 短剧", net: net) }
        catch { feedError = error }
        var hot: [Item] = []
        var rankError: Error? = nil
        do {
            let ranks = try await edge("/api/ranks/hot", net: net)
            hot = rowsOf(ranks).map { card($0, category: pStr($0["cate_name"])) }
                .filter { !$0.id.isEmpty && !$0.title.isEmpty }
        } catch { rankError = error }
        if feed.items.isEmpty && hot.isEmpty {
            throw APIError(message: "黄果 AI 取不到内容：\(feedError?.localizedDescription ?? rankError?.localizedDescription ?? "站点没有返回条目")")
        }
        let primary = hot.isEmpty ? feed.items : hot
        return PrivateHomeData(
            featured: Array(primary.prefix(5)), items: feed.items,
            recommend: Array(primary.prefix(6)), newest: Array(feed.items.prefix(6)),
            recommendNext: nil, newestNext: feed.nextPage)
    }
    static func category(slug: String, page: Int,
                         net: PrivateNetConfig) async throws -> PrivateListData {
        if slug.isEmpty || slug == "new" || slug == "latest" {
            return try await list("/api/videos?page=\(page)&size=24", page: page,
                                  size: 24, category: "AI 短剧", net: net)
        }
        if slug == "hot" {
            let data = try await edge("/api/ranks/hot", net: net)
            return PrivateListData(
                items: rowsOf(data).map { card($0, category: pStr($0["cate_name"])) }
                    .filter { !$0.id.isEmpty && !$0.title.isEmpty },
                nextPage: nil)
        }
        let name = aiCategories.first { $0.id == slug }?.name ?? ""
        return try await list("/api/videos/category/\(pEnc(slug))?sort=hot&page=\(page)&size=24",
                              page: page, size: 24, category: name, net: net)
    }
    static func search(keyword: String, page: Int,
                       net: PrivateNetConfig) async throws -> PrivateListData {
        try await list("/api/search?q=\(pEnc(keyword))&page=\(page)&size=20",
                       page: page, size: 20, category: "AI 短剧", net: net)
    }
    private static func detailFull(id: String, net: PrivateNetConfig)
        async throws -> (detail: PrivateDetailData, realId: String) {
        let key = id.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            .replacingOccurrences(of: "^detail/", with: "", options: .regularExpression)
        guard pFirst("^[A-Za-z0-9_-]{1,64}$", key) != nil else {
            throw APIError(message: "无效剧集")
        }
        let cacheKey = "huangguoai:detail:\(key):\(net.cacheKey)"
        if let hit = PrivateCache.shared.get(cacheKey) as? (PrivateDetailData, String) {
            return hit
        }
        let data = pDict(try await edge("/api/videos/\(pEnc(key))", net: net))
        let breadcrumb = pArr(data["breadcrumb"]).first.map { pStr(pDict($0)["name"]) } ?? ""
        let info = card(data, category: breadcrumb)
        if info.id.isEmpty { throw APIError(message: "黄果 AI 没有返回这部剧") }
        var numbers: [Int] = []
        for row in pArr(data["episodes"]) {
            let n = Int(pNum(pDict(row)["ep_num"]))
            if n > 0 { numbers.append(n) }
        }
        if numbers.isEmpty { numbers = [1] }
        numbers.sort()
        let detail = PrivateDetailData(
            title: info.title, cover: info.cover, description: info.description,
            badge: "共 \(numbers.count) 集", episodes: numbers)
        PrivateCache.shared.set(cacheKey, (detail, info.id), ttl: 3 * 60)
        return (detail, info.id)
    }
    static func detail(id: String, net: PrivateNetConfig) async throws -> PrivateDetailData {
        try await detailFull(id: id, net: net).detail
    }
    static func episode(id: String, number: Int,
                        net: PrivateNetConfig) async throws -> PrivateStreamInfo {
        let (detail, realId) = try await detailFull(id: id, net: net)
        guard detail.episodes.contains(number) else {
            throw APIError(message: "这一集不存在")
        }
        let data = pDict(try await edge(
            "/api/videos/\(pEnc(realId))/episodes/\(number)/playback",
            net: net, method: "POST", body: [String: Any]()))
        let streams = pDict(data["streams"])
        var url = absolute(streams["main"])
        if url.isEmpty { url = absolute(streams["hevc"]) }
        if url.isEmpty { url = absolute(data["video_url"]) }
        if url.isEmpty { url = absolute(data["video_url_hevc"]) }
        guard url.lowercased().hasPrefix("http://") || url.lowercased().hasPrefix("https://")
        else { throw APIError(message: "黄果没有给出播放地址") }
        lock.lock(); let b = base; lock.unlock()
        return PrivateStreamInfo(url: url, referer: "\(b)/video/\(realId)/",
                                 title: detail.title, cover: detail.cover)
    }
}

// MARK: - 剧果（huangju，协议同桌面 huangju.ts；播放靠 CloudFront 签名 Cookie）

enum HuangjuSource {
    static let site = "huangju"
    private static let apiBase = "https://api.huangju.net"
    private static let siteBase = "https://huangju.net"
    private static let headers = [
        "User-Agent": "Mozilla/5.0 (Linux, Android 11; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.91 Mobile Safari/537.36",
        "Referer": siteBase + "/", "Origin": siteBase,
        "Accept-Language": "zh-CN,zh;q=0.9",
    ]
    private static func api(_ path: String, net: PrivateNetConfig) async throws -> Any {
        try await PrivateNet.getJSON(apiBase + path, config: net, headers: headers, timeout: 15)
    }
    private static func card(_ row: JSONDict) -> Item {
        var categories: [String] = []
        let catName = pStr(pDict(row["category"])["name"])
        if !catName.isEmpty { categories.append(catName) }
        for entry in pArr(row["categories"]) {
            let name = (entry as? String) ?? pStr(pDict(entry)["name"])
            if !name.isEmpty && !categories.contains(name) { categories.append(name) }
        }
        var tags = categories
        if !pStr(row["region"]).isEmpty { tags.append(pStr(row["region"])) }
        if !pStr(row["year"]).isEmpty { tags.append(pStr(row["year"]) + "年") }
        let score = pNum(row["score"])
        if score > 0 && score <= 10 { tags.append("评分 \(pStr(row["score"]))") }
        let episodes = Int(pNum(row["totalEpisodes"]))
        let finished = pStr(row["status"]) == "completed"
        let cover = pStr(row["coverUrl"]).isEmpty ? pStr(row["coverHUrl"]) : pStr(row["coverUrl"])
        return pCard(site: site, id: "\(pStr(row["slug"]))-\(pStr(row["id"]))",
                     title: pStr(row["title"]), cover: cover,
                     description: pStr(row["description"]),
                     badge: finished ? "全 \(episodes) 集" : pEpisodeLabel(total: episodes, finished: false),
                     score: score > 0 && score <= 10 ? pScoreText(score) : "",
                     type: categories.first ?? "短剧", tags: Array(tags.prefix(5)))
    }
    static func categories(net: PrivateNetConfig) async throws -> [(id: String, name: String)] {
        let key = "huangju:categories:\(net.cacheKey)"
        if let hit = PrivateCache.shared.get(key) as? [(id: String, name: String)] { return hit }
        let rows = pArr(try await api("/categories", net: net))
        var list: [(id: String, name: String)] = [(id: "", name: "全部"), (id: "new", name: "最新")]
        var seen: Set<String> = ["", "new"]
        for row in rows {
            let dict = pDict(row)
            let id = pStr(dict["slug"])
            if id.isEmpty || id == "hot" || seen.contains(id) { continue }
            seen.insert(id)
            list.append((id: id, name: pStr(dict["name"]).isEmpty ? id : pStr(dict["name"])))
            if list.count >= 40 { break }
        }
        PrivateCache.shared.set(key, list, ttl: 6 * 3600)
        return list
    }
    private static func list(query: [String: String], page: Int,
                             net: PrivateNetConfig) async throws -> PrivateListData {
        var params = ["page=\(page)"]
        for (k, v) in query.sorted(by: { $0.key < $1.key }) where !v.isEmpty {
            params.append("\(k)=\(pEnc(v))")
        }
        let data = pDict(try await api("/dramas?\(params.joined(separator: "&"))", net: net))
        let rows = pArr(data["items"]).map { pDict($0) }
        let pageSize = Int(pNum(data["pageSize"])) > 0 ? Int(pNum(data["pageSize"])) : 20
        let total = Int(pNum(data["total"]))
        let next: Int? = total > 0
            ? (page < Int(ceil(Double(total) / Double(pageSize))) ? page + 1 : nil)
            : (rows.count >= pageSize ? page + 1 : nil)
        return PrivateListData(items: rows.map { card($0) }, nextPage: next)
    }
    static func home(net: PrivateNetConfig) async throws -> PrivateHomeData {
        async let hotTask = list(query: ["sort": "hot"], page: 1, net: net)
        async let newTask = list(query: ["sort": "new"], page: 1, net: net)
        let hot = try await hotTask
        let newest = try await newTask
        return PrivateHomeData(
            featured: Array(hot.items.prefix(5)), items: hot.items,
            recommend: Array(hot.items.prefix(6)), newest: Array(newest.items.prefix(6)),
            recommendNext: hot.nextPage, newestNext: newest.nextPage)
    }
    static func category(slug: String, page: Int,
                         net: PrivateNetConfig) async throws -> PrivateListData {
        try await list(query: slug == "new" ? ["sort": "new"] : ["category": slug],
                       page: page, net: net)
    }
    static func search(keyword: String, page: Int,
                       net: PrivateNetConfig) async throws -> PrivateListData {
        try await list(query: ["q": keyword], page: page, net: net)
    }
    private struct EpRef { var number: Int; var episodeId: String }
    private static func detailFull(id: String, net: PrivateNetConfig)
        async throws -> (detail: PrivateDetailData, eps: [EpRef]) {
        guard pFirst("^[a-z0-9-]+-\\d+$", id) != nil else {
            throw APIError(message: "无效剧集")
        }
        let key = "huangju:detail:\(id):\(net.cacheKey)"
        if let hit = PrivateCache.shared.get(key) as? (PrivateDetailData, [EpRef]) { return hit }
        let row = pDict(try await api("/dramas/\(pEnc(id))", net: net))
        var eps: [EpRef] = []
        for (index, entry) in pArr(row["episodes"]).enumerated() {
            let ep = pDict(entry)
            if ep["playable"] != nil && !pBool(ep["playable"]) { continue }
            let number = Int(pNum(ep["epNo"])) > 0 ? Int(pNum(ep["epNo"])) : index + 1
            eps.append(EpRef(number: number, episodeId: pStr(ep["id"])))
        }
        eps.sort { $0.number < $1.number }
        if eps.isEmpty { throw APIError(message: "这一部没有可播放的分集") }
        let info = card(row)
        let detail = PrivateDetailData(
            title: info.title, cover: info.cover, description: info.description,
            badge: "共 \(eps.count) 集", episodes: eps.map { $0.number })
        PrivateCache.shared.set(key, (detail, eps), ttl: 10 * 60)
        return (detail, eps)
    }
    static func detail(id: String, net: PrivateNetConfig) async throws -> PrivateDetailData {
        try await detailFull(id: id, net: net).detail
    }
    static func episode(id: String, number: Int,
                        net: PrivateNetConfig) async throws -> PrivateStreamInfo {
        let (detail, eps) = try await detailFull(id: id, net: net)
        guard let hit = eps.first(where: { $0.number == number }),
              !hit.episodeId.isEmpty else {
            throw APIError(message: "这一集不存在")
        }
        let res = try await PrivateNet.request(
            "\(apiBase)/play/\(pEnc(hit.episodeId))", config: net,
            headers: headers, timeout: 15)
        if res.status < 200 || res.status >= 300 {
            throw APIError(message: "源站返回 \(res.status)")
        }
        guard let payload = pJSON(res.data) as? JSONDict else {
            throw APIError(message: "源站返回的不是 JSON")
        }
        let url = pStr(payload["url"])
        guard url.lowercased().hasPrefix("http://") || url.lowercased().hasPrefix("https://")
        else { throw APIError(message: "源站没有给出播放地址") }
        // Set-Cookie 里的 CloudFront 签名三件套，分片缺了直接 403
        let cookies = pRegex("(CloudFront-[A-Za-z-]+=[^;,\\s]+)", res.setCookie,
                             options: []).map { $0[1] }
        return PrivateStreamInfo(url: url, referer: siteBase + "/",
                                 cookie: cookies.joined(separator: "; "),
                                 title: detail.title, cover: detail.cover)
    }
}

// MARK: - 禁果短剧（jinguoduanju，协议同桌面 jinguoduanju.ts）

enum JinguoSource {
    static let site = "jinguoduanju"
    private static let bases = ["https://jinguoduanju.app/api/v1",
                                "https://jgdj.app/api/v1",
                                "https://play.jinguoduanju.app/api/v1"]
    private static let ua = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
    private static let pageSize = 20
    private static let lock = NSLock()
    private static var base = ""
    private static var siteOrigin = ""
    private static var token = ""
    private static var device = ""
    private static var catalogRows: [JSONDict]? = nil
    private static var catalogAt: Date = .distantPast
    private static var catalogKey = ""

    private static func deviceId() -> String {
        lock.lock(); defer { lock.unlock() }
        if device.isEmpty {
            device = UserDefaults.standard.string(forKey: "jinguo-device") ?? ""
        }
        if device.isEmpty {
            device = UUID().uuidString.lowercased()
            UserDefaults.standard.set(device, forKey: "jinguo-device")
        }
        return device
    }
    private static func headers() -> [String: String] {
        lock.lock()
        let origin = siteOrigin
        let tok = token
        lock.unlock()
        var h = ["Accept": "application/json, text/plain, */*",
                 "Accept-Language": "zh-CN,zh;q=0.9",
                 "User-Agent": ua,
                 "Referer": origin + "/", "Origin": origin]
        if !tok.isEmpty { h["Authorization"] = "Bearer \(tok)" }
        return h
    }
    private static func login(base: String, net: PrivateNetConfig)
        async throws -> (token: String, site: String) {
        let origin = URL(string: base).map { "\($0.scheme ?? "https")://\($0.host ?? "")" } ?? ""
        let body = try JSONSerialization.data(withJSONObject: [
            "deviceId": "h5:\(deviceId())", "channelCode": "", "attributionToken": "",
        ])
        let res = try await PrivateNet.request(
            base + "/auth/device", config: net, method: "POST",
            headers: ["Content-Type": "application/json", "Accept": "application/json",
                      "User-Agent": ua, "Origin": origin, "Referer": origin + "/"],
            body: body, timeout: 20)
        if res.status < 200 || res.status >= 300 {
            throw APIError(message: "授权失败 \(res.status)")
        }
        guard let payload = pJSON(res.data) as? JSONDict else {
            throw APIError(message: "授权返回格式已变化")
        }
        let data = pDict(payload["data"])
        var found = pStr(data["token"])
        if found.isEmpty { found = pStr(data["accessToken"]) }
        if found.isEmpty { found = pStr(payload["token"]) }
        guard !found.isEmpty, found.count <= 8192,
              found.allSatisfy({ $0.isASCII && !$0.isWhitespace }) else {
            throw APIError(message: "站点没有下发有效授权")
        }
        return (found, origin)
    }
    private static func api(_ path: String, net: PrivateNetConfig,
                            retried: Bool = false) async throws -> Any {
        lock.lock(); let savedBase = base; lock.unlock()
        let ordered = savedBase.isEmpty ? bases
            : [savedBase] + bases.filter { $0 != savedBase }
        var lastError: Error = APIError(message: "全部线路无响应")
        for candidate in ordered {
            do {
                lock.lock()
                let hasToken = !token.isEmpty
                let hasSite = !siteOrigin.isEmpty
                lock.unlock()
                if !hasToken {
                    let session = try await login(base: candidate, net: net)
                    lock.lock(); token = session.token; siteOrigin = session.site; lock.unlock()
                } else if !hasSite {
                    let origin = URL(string: candidate)
                        .map { "\($0.scheme ?? "https")://\($0.host ?? "")" } ?? ""
                    lock.lock(); siteOrigin = origin; lock.unlock()
                }
                let res = try await PrivateNet.request(
                    candidate + path, config: net, headers: headers(), timeout: 20)
                if res.status == 401 && !retried {
                    lock.lock(); token = ""; lock.unlock()
                    return try await api(path, net: net, retried: true)
                }
                if res.status < 200 || res.status >= 300 {
                    throw APIError(message: "源站返回 \(res.status)")
                }
                guard let payload = pJSON(res.data) else {
                    throw APIError(message: "源站返回的不是 JSON")
                }
                let origin = URL(string: candidate)
                    .map { "\($0.scheme ?? "https")://\($0.host ?? "")" } ?? ""
                lock.lock(); base = candidate; siteOrigin = origin; lock.unlock()
                return payload
            } catch { lastError = error }
        }
        throw APIError(message: "禁果短剧线路暂不可用（\(lastError.localizedDescription)）")
    }
    private static func unwrap(_ payload: Any) -> Any {
        let dict = pDict(payload)
        return dict["data"] ?? payload
    }
    private static func catalog(net: PrivateNetConfig) async throws -> [JSONDict] {
        lock.lock()
        let hit = catalogRows
        let fresh = Date().timeIntervalSince(catalogAt) < 10 * 60 && catalogKey == net.cacheKey
        lock.unlock()
        if let hit, fresh { return hit }
        let data = unwrap(try await api("/dramas?sort=latest&displayArea=HOME_FEED", net: net))
        let rows = rowsOf(data)
        lock.lock()
        catalogRows = rows; catalogAt = Date(); catalogKey = net.cacheKey
        lock.unlock()
        return rows
    }
    private static func rowsOf(_ data: Any) -> [JSONDict] {
        if let arr = data as? [Any] { return arr.map { pDict($0) } }
        let dict = pDict(data)
        for key in ["dramas", "list", "items", "records"] {
            let rows = pArr(dict[key])
            if !rows.isEmpty { return rows.map { pDict($0) } }
        }
        return []
    }
    private static func cover(_ value: Any?) -> String {
        let raw = pStr(value).trimmingCharacters(in: .whitespaces)
        if raw.isEmpty { return "" }
        if raw.lowercased().hasPrefix("http://") || raw.lowercased().hasPrefix("https://") { return raw }
        lock.lock(); let origin = siteOrigin; lock.unlock()
        return origin + (raw.hasPrefix("/") ? "" : "/") + raw
    }
    private static func card(_ row: JSONDict) -> Item {
        let episodes = Int(pNum(row["episodeCount"]))
        var tags = pArr(row["tags"]).map { entry -> String in
            (entry as? String) ?? pStr(pDict(entry)["name"])
        }.filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
        tags = Array(tags.prefix(5))
        let heat = pNum(row["heat"])
        if heat >= 10000 { tags.append(String(format: "%.1f万热度", heat / 10000)) }
        return pCard(site: site, id: pStr(row["id"]), title: pStr(row["title"]),
                     cover: cover(row["coverUrl"]),
                     description: pStr(row["description"]).isEmpty
                        ? pStr(row["subtitle"]) : pStr(row["description"]),
                     badge: episodes > 0 ? "共 \(episodes) 集" : "",
                     type: "短剧", tags: Array(tags.prefix(5)))
    }
    private static func slice(_ rows: [JSONDict], page: Int) -> PrivateListData {
        let start = (page - 1) * pageSize
        guard start < rows.count else { return PrivateListData(items: [], nextPage: nil) }
        let items = rows[start..<min(start + pageSize, rows.count)]
            .map { card($0) }.filter { !$0.id.isEmpty && !$0.title.isEmpty }
        return PrivateListData(items: items,
                               nextPage: start + pageSize < rows.count ? page + 1 : nil)
    }
    static func categories(net: PrivateNetConfig) async throws -> [(id: String, name: String)] {
        let key = "jinguo:categories:\(net.cacheKey)"
        if let hit = PrivateCache.shared.get(key) as? [(id: String, name: String)] { return hit }
        var items: [(id: String, name: String)] = [(id: "", name: "全部"),
                                                   (id: "latest", name: "最新"),
                                                   (id: "heat", name: "最热")]
        var seen: Set<String> = ["", "latest", "new", "heat"]
        func push(_ id: String, _ name: String) {
            let label = String(name.trimmingCharacters(in: .whitespaces).prefix(24))
            if id.isEmpty || label.isEmpty || seen.contains(id) { return }
            seen.insert(id)
            items.append((id: id, name: label))
        }
        if let nav = try? unwrap(await api("/top-navigation", net: net)) {
            for row in pArr(nav) {
                let dict = pDict(row)
                if dict["active"] != nil && !pBool(dict["active"]) { continue }
                if dict["valid"] != nil && !pBool(dict["valid"]) { continue }
                if pStr(dict["targetType"]).uppercased() == "SYSTEM" { continue }
                push("nav:\(pStr(dict["id"]))", pStr(dict["frontendName"]))
            }
        }
        if let filter = try? unwrap(await api("/filter-config", net: net)) {
            for group in pArr(filter) {
                let g = pDict(group)
                if g["active"] != nil && !pBool(g["active"]) { continue }
                if g["frontendVisible"] != nil && !pBool(g["frontendVisible"]) { continue }
                for tag in pArr(g["tags"]) {
                    let t = pDict(tag)
                    if t["active"] != nil && !pBool(t["active"]) { continue }
                    if t["frontendVisible"] != nil && !pBool(t["frontendVisible"]) { continue }
                    if items.count >= 40 { break }
                    push("tag:\(pStr(t["id"]))", pStr(t["name"]))
                }
            }
        }
        PrivateCache.shared.set(key, items, ttl: 6 * 3600)
        return items
    }
    private static func list(query: [String: String], page: Int,
                             net: PrivateNetConfig) async throws -> PrivateListData {
        var params = ["sort=latest"]
        for (k, v) in query.sorted(by: { $0.key < $1.key }) where !v.isEmpty {
            params.append("\(k)=\(pEnc(v))")
        }
        let data = unwrap(try await api("/dramas?\(params.joined(separator: "&"))", net: net))
        let rows = rowsOf(data).filter {
            !pStr($0["id"]).isEmpty && !pStr($0["title"]).isEmpty
        }
        return slice(rows, page: page)
    }
    static func home(net: PrivateNetConfig) async throws -> PrivateHomeData {
        async let allTask = list(query: ["displayArea": "HOME_FEED"], page: 1, net: net)
        async let catalogTask = catalog(net: net)
        let all = try await allTask
        let catalogRows = try await catalogTask
        let hot = catalogRows.sorted { pNum($0["heat"]) > pNum($1["heat"]) }
            .prefix(20).map { card($0) }
            .filter { !$0.id.isEmpty && !$0.title.isEmpty }
        return PrivateHomeData(
            featured: Array(hot.prefix(5)), items: all.items,
            recommend: Array(hot.prefix(6)), newest: Array(all.items.prefix(6)),
            recommendNext: nil, newestNext: all.nextPage)
    }
    static func category(slug: String, page: Int,
                         net: PrivateNetConfig) async throws -> PrivateListData {
        if slug.isEmpty { return try await list(query: ["displayArea": "HOME_FEED"], page: page, net: net) }
        if slug == "latest" || slug == "new" {
            return try await list(query: ["sort": "latest"], page: page, net: net)
        }
        if slug == "heat" { return try await list(query: ["sort": "heat"], page: page, net: net) }
        let parts = slug.split(separator: ":", maxSplits: 1).map { String($0) }
        if parts.count == 2 && parts[0] == "nav" {
            return try await list(query: ["navigationId": parts[1]], page: page, net: net)
        }
        if parts.count == 2 && parts[0] == "tag" {
            return try await list(query: ["tags": parts[1]], page: page, net: net)
        }
        return try await list(query: [:], page: page, net: net)
    }
    static func search(keyword: String, page: Int,
                       net: PrivateNetConfig) async throws -> PrivateListData {
        try await list(query: ["q": keyword], page: page, net: net)
    }
    private struct EpRef { var number: Int; var episodeId: String }
    private static func detailFull(id: String, net: PrivateNetConfig)
        async throws -> (detail: PrivateDetailData, eps: [EpRef]) {
        guard pFirst("^\\d+$", id) != nil else { throw APIError(message: "无效剧集") }
        let data = pDict(unwrap(try await api("/dramas/\(pEnc(id))", net: net)))
        let row = data["drama"] != nil ? pDict(data["drama"]) : data
        var info = card(row)
        if info.id.isEmpty { throw APIError(message: "源站没有返回这部剧") }
        if info.description.isEmpty && !pStr(data["description"]).isEmpty {
            info.description = String(pStr(data["description"]).prefix(4000))
        }
        var eps: [EpRef] = []
        for entry in pArr(data["episodes"]) {
            let ep = pDict(entry)
            let number = Int(pNum(ep["number"]))
            if number <= 0 || pStr(ep["id"]).isEmpty { continue }
            eps.append(EpRef(number: number, episodeId: pStr(ep["id"])))
        }
        eps.sort { $0.number < $1.number }
        if eps.isEmpty { throw APIError(message: "这一部没有可播放的分集") }
        let detail = PrivateDetailData(
            title: info.title, cover: info.cover, description: info.description,
            badge: "共 \(eps.count) 集", episodes: eps.map { $0.number })
        return (detail, eps)
    }
    static func detail(id: String, net: PrivateNetConfig) async throws -> PrivateDetailData {
        try await detailFull(id: id, net: net).detail
    }
    static func episode(id: String, number: Int,
                        net: PrivateNetConfig) async throws -> PrivateStreamInfo {
        let (detail, eps) = try await detailFull(id: id, net: net)
        guard let hit = eps.first(where: { $0.number == number }) else {
            throw APIError(message: "这一集不存在")
        }
        let data = pDict(unwrap(try await api("/episodes/\(pEnc(hit.episodeId))/play", net: net)))
        if let allowance = data["allowance"] as? JSONDict,
           allowance["allowed"] != nil && !pBool(allowance["allowed"]) {
            throw APIError(message: "这一集暂时无法观看")
        }
        let url = pStr(data["videoUrl"])
        guard url.lowercased().hasPrefix("http://") || url.lowercased().hasPrefix("https://")
        else { throw APIError(message: "源站没有给出播放地址") }
        lock.lock(); let origin = siteOrigin; lock.unlock()
        return PrivateStreamInfo(url: url, referer: origin + "/",
                                 title: detail.title, cover: detail.cover)
    }
}

// MARK: - 帝果（dsd，纯 HTML 苹果 CMS，协议同桌面 dsd.ts）

enum DsdSource {
    static let site = "dsd"
    private static let siteBase = "https://www.dsd901.lol"
    private static let ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    private static let lock = NSLock()
    private static var coverMemo: [String: String] = [:]
    private static var titleMemo: [String: String] = [:]
    private struct Info {
        var title: String
        var cover: String
        var sid: Int
        var episodes: [(number: Int, sid: Int, direct: String)]
    }
    private static var infoCache: [String: Info] = [:]

    private static func digits(_ s: String) -> String { s.filter { $0.isNumber } }
    private static func clean(_ s: String) -> String { pClean(s) }
    private static func tidy(_ raw: String) -> String {
        var value = clean(raw)
        if value.isEmpty { return "" }
        value = pReplace("^\\s*在线播放\\s*", value, "")
        value = pReplace("\\s*第\\s*\\d+\\s*集.*$", value, "")
        value = pReplace("\\s*[-|_]\\s*(高清资源|懂色帝|在线观看|免费观看).*$", value, "")
        value = pReplace("\\s*\\|\\s*www\\.[^\\s|]+.*$", value, "")
        for _ in 0..<6 {
            let before = value
            value = pReplace("\\s*(更新至|全|共|已完结)\\s*\\d+\\s*集\\s*", value, " ")
            value = pReplace("\\s*\\d+(\\.\\d+)?\\s*(万|亿)?\\s*次\\s*$", value, "")
            value = pReplace("\\s*\\d{1,2}:\\d{2}(:\\d{2})?\\s*$", value, "")
            value = pReplace("^(\\d+(\\.\\d+)?\\s*(万|亿)?\\s*次|\\d{1,2}:\\d{2}(:\\d{2})?)\\s*", value, "")
            value = pReplace("^[\\\\|\\s]+", value, "")
            value = value.replacingOccurrences(of: "\\", with: " ")
            value = clean(value)
            if value == before { break }
        }
        return value.trimmingCharacters(in: .whitespaces)
    }
    private static func htmlText(_ html: String) -> String {
        var s = pReplace("<script[\\s\\S]*?</script>", html, " ")
        s = pReplace("<style[\\s\\S]*?</style>", s, " ")
        s = pReplace("<[^>]+>", s, " ")
        let entities = ["amp": "&", "lt": "<", "gt": ">", "quot": "\"",
                        "apos": "'", "nbsp": " "]
        for m in pRegex("&(#x?[0-9a-f]+|[a-z]+);", s) {
            let name = m[1]
            var replacement: String? = nil
            if name.hasPrefix("#") {
                let isHex = name.dropFirst().first == "x" || name.dropFirst().first == "X"
                let code = isHex ? Int(name.dropFirst(2), radix: 16) : Int(name.dropFirst())
                if let code, let scalar = UnicodeScalar(code) {
                    replacement = String(Character(scalar))
                }
            } else {
                replacement = entities[name.lowercased()]
            }
            if let replacement {
                s = s.replacingOccurrences(of: m[0], with: replacement)
            }
        }
        return clean(s)
    }
    private static func attrs(_ source: String) -> [String: String] {
        var map: [String: String] = [:]
        for m in pRegex("([a-zA-Z_:][-a-zA-Z0-9_:.]*)\\s*=\\s*(\"([^\"]*)\"|'([^']*)'|([^\\s>]+))", source) {
            map[m[1].lowercased()] = !m[3].isEmpty ? m[3] : (!m[4].isEmpty ? m[4] : m[5])
        }
        return map
    }
    private static func absolute(_ raw: String, base: String = siteBase + "/") -> String {
        pAbsolute(raw, base: base)
    }
    private static func backgroundURL(_ style: String) -> String {
        pFirst("url\\(\\s*[\"']?([^\"')]+)", style)?[1]
            .trimmingCharacters(in: .whitespaces) ?? ""
    }
    private struct Route {
        var action: String
        var params: [String: String]
        func get(_ key: String) -> String { params[key] ?? "" }
        func int(_ key: String) -> Int { Int(DsdSource.digits(params[key] ?? "")) ?? 0 }
    }
    private static func routeOf(_ reference: String) -> Route? {
        let value = reference.trimmingCharacters(in: .whitespaces)
        if value.isEmpty { return nil }
        guard let url = URL(string: value, relativeTo: URL(string: siteBase + "/"))?.absoluteURL,
              let host = url.host,
              host.lowercased() == "dsd901.lol" || host.lowercased() == "www.dsd901.lol" || host.lowercased() == "dsd.com.se" || host.lowercased() == "www.dsd.com.se"
        else { return nil }
        var pathname = url.path
        if pathname.hasPrefix("/index.php") { pathname = String(pathname.dropFirst(10)) }
        while pathname.hasSuffix("/") { pathname.removeLast() }
        if pathname.lowercased().hasSuffix(".html") { pathname = String(pathname.dropLast(5)) }
        let parts = pathname.split(separator: "/").map { String($0) }
        guard parts.count >= 2, parts[0] == "vod" else { return nil }
        let action = parts[1]
        guard ["play", "detail", "type", "show", "search"].contains(action) else { return nil }
        var params: [String: String] = [:]
        var i = 2
        while i + 1 < parts.count {
            if !parts[i].isEmpty { params[parts[i]] = parts[i + 1] }
            i += 2
        }
        if let comps = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            for item in comps.queryItems ?? [] where params[item.name] == nil {
                params[item.name] = item.value ?? ""
            }
        }
        return Route(action: action, params: params)
    }
    private static func page(_ path: String, net: PrivateNetConfig,
                             referer: String = "") async throws -> (url: String, html: String) {
        let url = path.lowercased().hasPrefix("http") ? path
            : siteBase + (path.hasPrefix("/") ? "" : "/") + path
        let res: PrivateNet.Response
        do {
            res = try await PrivateNet.request(
                url, config: net,
                headers: ["User-Agent": ua,
                          "Accept": "text/html,application/xhtml+xml",
                          "Accept-Language": "zh-CN,zh;q=0.9",
                          "Referer": referer.isEmpty ? siteBase + "/" : referer],
                timeout: 16, maxBytes: 6 << 20)
        } catch {
            throw APIError(message: "帝果连不上（\(error.localizedDescription)）——这个站会按出口 IP 拦截，必要时在设置里选「仅代理」")
        }
        if res.status < 200 || res.status >= 300 {
            throw APIError(message: "帝果返回 \(res.status)")
        }
        let html = res.text
        if pFirst("<\\s*(html|body|div|a)\\b", html) == nil {
            throw APIError(message: "帝果返回的不是页面")
        }
        return (url, html)
    }
    private static func anchors(_ html: String) -> [(attr: [String: String], inner: String)] {
        pRegex("<a\\b([^>]*)>([\\s\\S]*?)</a>", html)
            .map { (attr: attrs($0[1]), inner: $0[2]) }
    }
    private static func textByClass(_ inner: String, names: [String]) -> String {
        for name in names {
            let pattern = "<(\\w+)[^>]*\\bclass\\s*=\\s*[\"'][^\"']*\\b\(name)\\b[^\"']*[\"'][^>]*>([\\s\\S]*?)</\\1>"
            if let m = pFirst(pattern, inner) {
                let value = htmlText(m[2])
                if !value.isEmpty { return value }
            }
        }
        return ""
    }
    private static func cardCover(_ link: (attr: [String: String], inner: String)) -> String {
        let own = backgroundURL(link.attr["style"] ?? "")
        if !own.isEmpty { return absolute(own) }
        for m in pRegex("<img\\b([^>]*)>", link.inner) {
            let map = attrs(m[1])
            for key in ["data-src", "data-original", "data-echo", "src"] {
                let value = (map[key] ?? "").trimmingCharacters(in: .whitespaces)
                if value.isEmpty || value.lowercased().hasPrefix("data:") { continue }
                if key == "src" && !value.contains("/upload") && !value.hasPrefix("/video") { continue }
                return absolute(value)
            }
        }
        for m in pRegex("<(div|span|a)\\b([^>]*)>", link.inner) {
            let hit = backgroundURL(attrs(m[2])["style"] ?? "")
            if !hit.isEmpty { return absolute(hit) }
        }
        return ""
    }
    private static func remember(id: String, title: String, cover: String) {
        if id.isEmpty { return }
        lock.lock()
        if !title.isEmpty {
            if titleMemo.count >= 300 && titleMemo[id] == nil {
                titleMemo.removeValue(forKey: titleMemo.keys.first ?? "")
            }
            titleMemo[id] = title
        }
        if !cover.isEmpty {
            if coverMemo.count >= 300 && coverMemo[id] == nil {
                coverMemo.removeValue(forKey: coverMemo.keys.first ?? "")
            }
            coverMemo[id] = cover
        }
        lock.unlock()
    }
    private static func cards(html: String, base: String) -> [Item] {
        var items: [Item] = []
        var seen: Set<String> = []
        var links = anchors(html).filter {
            let cls = ($0.attr["class"] ?? "").lowercased()
            return cls.contains("video-item") || cls.contains("video-surface")
        }
        if links.isEmpty { links = anchors(html) }
        for link in links {
            let href = absolute(link.attr["href"] ?? "", base: base)
            guard let route = routeOf(href),
                  route.action == "play" || route.action == "detail" else { continue }
            let id = route.get("id")
            if id.isEmpty || seen.contains(id) { continue }
            var title = textByClass(link.inner,
                                    names: ["video-desc", "surface-title", "video-title", "video-name", "title"])
            if title.isEmpty { title = clean(link.attr["title"] ?? "") }
            if title.isEmpty, let img = pFirst("<img\\b([^>]*)>", link.inner) {
                title = clean(attrs(img[1])["alt"] ?? "")
            }
            if title.isEmpty { title = tidy(htmlText(link.inner)) }
            title = pReplace("^(VIP|会员|独播|新剧)\\s*", tidy(title), "")
            if title.isEmpty || title.count > 80 { continue }
            seen.insert(id)
            let total = pFirst("(?:全|更新至|共|已完结)\\s*(\\d+)\\s*集",
                               clean(htmlText(link.inner)))
            let label = total.map { "全 \($0[1]) 集" } ?? ""
            let cover = cardCover(link)
            remember(id: id, title: title, cover: cover)
            items.append(pCard(site: site, id: id, title: title, cover: cover,
                               badge: label, type: "短剧"))
        }
        return items
    }
    private static func categoriesOf(html: String, base: String) -> [(id: String, name: String)] {
        var list: [(id: String, name: String)] = [(id: "", name: "全部")]
        var seen: Set<String> = [""]
        for anchor in anchors(html) {
            let href = absolute(anchor.attr["href"] ?? "", base: base)
            guard let route = routeOf(href), route.action == "type" else { continue }
            let id = route.get("id")
            let name = htmlText(anchor.inner)
            if id.isEmpty || name.isEmpty || name.count > 12 || seen.contains(id) { continue }
            seen.insert(id)
            list.append((id: id, name: name))
            if list.count >= 24 { break }
        }
        return list
    }
    private static func pageCount(html: String, base: String) -> Int {
        var maxPage = 1
        for anchor in anchors(html) {
            let href = absolute(anchor.attr["href"] ?? "", base: base)
            if let m = pFirst("/page/(\\d+)", href) {
                maxPage = max(maxPage, Int(m[1]) ?? 1)
            }
        }
        return maxPage
    }
    static func categories(net: PrivateNetConfig) async throws -> [(id: String, name: String)] {
        let key = "dsd:categories:\(net.cacheKey)"
        if let hit = PrivateCache.shared.get(key) as? [(id: String, name: String)] { return hit }
        let home = try await page("/", net: net)
        let list = categoriesOf(html: home.html, base: home.url)
        if list.count <= 1 { throw APIError(message: "帝果没有返回分类") }
        PrivateCache.shared.set(key, list, ttl: 6 * 3600)
        return list
    }
    private static func defaultCategory(net: PrivateNetConfig) async throws -> String {
        let list = try await categories(net: net)
        guard let hit = list.first(where: { !$0.id.isEmpty }) else {
            throw APIError(message: "帝果没有返回分类")
        }
        return hit.id
    }
    private static func loadList(categoryId: String, pageNumber: Int,
                                 net: PrivateNetConfig) async throws -> PrivateListData {
        let data = try await page("/index.php/vod/type/id/\(categoryId)/page/\(pageNumber).html", net: net)
        let items = cards(html: data.html, base: data.url)
        if items.isEmpty && pageNumber == 1 {
            throw APIError(message: "帝果目录没有解析到内容")
        }
        let total = pageCount(html: data.html, base: data.url)
        return PrivateListData(items: items, nextPage: pageNumber < total ? pageNumber + 1 : nil)
    }
    static func home(net: PrivateNetConfig) async throws -> PrivateHomeData {
        let first = try await loadList(categoryId: try await defaultCategory(net: net),
                                       pageNumber: 1, net: net)
        return PrivateHomeData(
            featured: Array(first.items.prefix(5)), items: first.items,
            recommend: Array(first.items.prefix(6)),
            newest: Array(first.items.dropFirst(6).prefix(6)),
            recommendNext: first.nextPage, newestNext: first.nextPage)
    }
    static func category(slug: String, page: Int,
                         net: PrivateNetConfig) async throws -> PrivateListData {
        let list = try await categories(net: net)
        let wanted = slug.trimmingCharacters(in: .whitespaces)
        let hit = list.first { !$0.id.isEmpty && $0.id == wanted }
            ?? list.first { !$0.id.isEmpty && $0.name == wanted }
        let id: String
        if let hit { id = hit.id } else { id = try await defaultCategory(net: net) }
        return try await loadList(categoryId: id, pageNumber: max(1, page), net: net)
    }
    static func search(keyword: String, page: Int,
                       net: PrivateNetConfig) async throws -> PrivateListData {
        let word = keyword.trimmingCharacters(in: .whitespaces)
        if word.isEmpty { return PrivateListData() }
        let data = try await Self.page("/index.php/vod/search.html?wd=\(pEnc(word))&page=\(page)", net: net)
        var items = cards(html: data.html, base: data.url)
        if items.isEmpty {
            var seen: Set<String> = []
            for anchor in anchors(data.html) {
                let href = absolute(anchor.attr["href"] ?? "", base: data.url)
                guard let route = routeOf(href),
                      route.action == "detail" || route.action == "play" else { continue }
                let id = route.get("id")
                if id.isEmpty || seen.contains(id) { continue }
                let title = tidy(htmlText(anchor.inner))
                if title.isEmpty || title.count > 60 { continue }
                seen.insert(id)
                items.append(pCard(site: site, id: id, title: title, cover: "", type: "短剧"))
            }
        }
        let total = pageCount(html: data.html, base: data.url)
        return PrivateListData(items: items, nextPage: page < total ? page + 1 : nil)
    }

    // MARK: 播放器参数 / vplayer 签名
    private static func objectAt(_ source: String, start: Int) -> String? {
        let chars = Array(source)
        var depth = 0
        var inString = false
        var escaped = false
        var i = start
        while i < chars.count {
            let char = chars[i]
            if inString {
                if escaped { escaped = false }
                else if char == "\\" { escaped = true }
                else if char == "\"" { inString = false }
            } else if char == "\"" { inString = true }
            else if char == "{" { depth += 1 }
            else if char == "}" {
                depth -= 1
                if depth == 0 { return String(chars[start...i]) }
            }
            i += 1
        }
        return nil
    }
    private static func playerObject(_ html: String) -> JSONDict? {
        var scripts = pRegex("<script\\b[^>]*>([\\s\\S]*?)</script>", html).map { $0[1] }
        if scripts.isEmpty { scripts = [html] }
        for body in scripts where body.contains("player_") {
            for m in pRegex("\\bplayer_[A-Za-z0-9_]+\\s*=\\s*", body, options: []) {
                guard let assignRange = body.range(of: m[0]) else { continue }
                let from = body.distance(from: body.startIndex, to: assignRange.upperBound)
                let chars = Array(body)
                guard let brace = chars[from...].firstIndex(of: "{"),
                      let json = objectAt(body, start: brace),
                      let parsed = pJSON(Data(json.replacingOccurrences(of: "\\'", with: "'").utf8))
                        as? JSONDict,
                      parsed["id"] != nil, parsed["url"] != nil else { continue }
                return parsed
            }
        }
        return nil
    }
    private static func playPath(key: String, sid: Int, nid: Int) -> String {
        "\(siteBase)/index.php/vod/play/id/\(key)/sid/\(sid)/nid/\(nid).html"
    }
    private static func mediaFromCover(_ cover: String) -> String {
        guard let url = URL(string: cover),
              pFirst("^/video\\d*/.*/1\\.(jpg|jpeg|png|webp)$", url.path) != nil,
              let host = url.host else { return "" }
        let dir = (url.path as NSString).deletingLastPathComponent
        return "\(url.scheme ?? "https")://\(host)\(dir)/1000k/index.m3u8"
    }
    private static func mediaInPage(_ html: String, base: String) -> String {
        let source = html.replacingOccurrences(of: "\\/", with: "/")
        for m in pRegex("https?://[^\"'\\s<>()\\\\]+\\.m3u8[^\"'\\s<>()\\\\]*", source) {
            let value = absolute(m[0], base: base)
            if pFirst("^https?://.*\\.m3u8(\\?.*)?$", value) != nil { return value }
        }
        return ""
    }
    // aaencode 解码（vplayer 签名脚本）
    private struct IntParser {
        var chars: [Character]
        var i: Int = 0
        mutating func skipSpace() {
            while i < chars.count && chars[i].isWhitespace { i += 1 }
        }
        mutating func factor() throws -> Int {
            skipSpace()
            guard i < chars.count else { throw APIError(message: "eof") }
            let char = chars[i]
            if char == "(" {
                i += 1
                let value = try expr()
                skipSpace()
                guard i < chars.count && chars[i] == ")" else {
                    throw APIError(message: ")")
                }
                i += 1
                return value
            }
            if char == "-" { i += 1; return try -factor() }
            guard char.isNumber else { throw APIError(message: "digit") }
            var value = 0
            while i < chars.count && chars[i].isNumber {
                value = value * 10 + (chars[i].wholeNumberValue ?? 0)
                i += 1
            }
            return value
        }
        mutating func term() throws -> Int {
            var value = try factor()
            while true {
                skipSpace()
                guard i < chars.count else { return value }
                let op = chars[i]
                if op != "*" && op != "/" && op != "%" { return value }
                i += 1
                let right = try factor()
                if right == 0 && op != "*" { throw APIError(message: "div0") }
                value = op == "*" ? value * right : op == "/" ? value / right : value % right
            }
        }
        mutating func expr() throws -> Int {
            var value = try term()
            while true {
                skipSpace()
                guard i < chars.count else { return value }
                let op = chars[i]
                if op != "+" && op != "-" { return value }
                i += 1
                let right = try term()
                value = op == "+" ? value + right : value - right
            }
        }
    }
    private static func evalInt(_ source: String) -> Int? {
        var parser = IntParser(chars: Array(source))
        guard let value = try? parser.expr() else { return nil }
        parser.skipSpace()
        return parser.i == parser.chars.count ? value : nil
    }
    private static func splitTop(_ value: String) -> [String] {
        var parts: [String] = []
        var depth = 0
        var current = ""
        for char in value {
            if char == "(" { depth += 1 }
            else if char == ")" { if depth > 0 { depth -= 1 } }
            else if char == "+" && depth == 0 {
                let part = current.trimmingCharacters(in: .whitespaces)
                if !part.isEmpty { parts.append(part) }
                current = ""
                continue
            }
            current.append(char)
        }
        let tail = current.trimmingCharacters(in: .whitespaces)
        if !tail.isEmpty { parts.append(tail) }
        return parts
    }
    private static func aaDigit(_ part: String) -> String? {
        var value = part.trimmingCharacters(in: .whitespaces)
        if value.isEmpty { return nil }
        if value.contains("(oﾟｰﾟo)") { return "u" }
        if value.contains("(ﾟДﾟ).ﾟΘﾟﾉ") { return "b" }
        value = value.replacingOccurrences(of: "(c^_^o)", with: "0")
            .replacingOccurrences(of: "(ﾟΘﾟ)", with: "1")
            .replacingOccurrences(of: "(o^_^o)", with: "3")
            .replacingOccurrences(of: "(ﾟｰﾟ)", with: "4")
        guard let number = evalInt(value) else { return nil }
        return String(number)
    }
    private static func aaDecode(_ raw: String) -> String? {
        guard let head = pFirst("\\(ﾟДﾟ\\)\\s*\\['_'\\]\\s*\\(\\s*\\(ﾟДﾟ\\)\\s*\\['_'\\]",
                                raw, options: []),
              let headRange = raw.range(of: head[0]) else { return nil }
        let body = String(raw[headRange.lowerBound...])
        var end = -1
        for m in pRegex("\\+\\s*\\(ﾟДﾟ\\)\\s*\\[\\s*ﾟoﾟ\\s*\\]", body, options: []) {
            if let r = body.range(of: m[0], options: .backwards) {
                end = body.distance(from: body.startIndex, to: r.lowerBound)
            }
        }
        if end < 0 { return nil }
        let headPart = String(body.prefix(end))
        guard let splitRe = try? NSRegularExpression(
            pattern: "\\(ﾟДﾟ\\)\\s*\\[\\s*ﾟεﾟ\\s*\\]\\+") else { return nil }
        let tokens = splitRe.stringByReplacingMatches(
            in: headPart, range: NSRange(headPart.startIndex..., in: headPart),
            withTemplate: "\u{1}").components(separatedBy: "\u{1}")
        var decoded = ""
        for token in tokens.dropFirst() {
            var value = ""
            for part in splitTop(token) {
                guard let digit = aaDigit(part) else { return nil }
                value += digit
            }
            if value.hasPrefix("u") && value.count == 5 {
                if let code = Int(value.dropFirst(), radix: 16),
                   let scalar = UnicodeScalar(code) {
                    decoded.append(Character(scalar))
                }
            } else if pFirst("^[0-7]+$", value, options: []) != nil {
                if let code = Int(value, radix: 8), let scalar = UnicodeScalar(code) {
                    decoded.append(Character(scalar))
                }
            }
            if decoded.count > 65536 { return nil }
        }
        return decoded
    }
    private static func signedPath(_ body: String) -> String {
        for m in pRegex("<script\\b[^>]*>([\\s\\S]*?)</script>", body) {
            let block = m[1]
            if !block.contains("(ﾟДﾟ)") { continue }
            guard let decoded = aaDecode(block) else { continue }
            if let path = pFirst("\\bvar\\s+vPath\\s*=\\s*[\"']([^\"']+)[\"']", decoded, options: []) {
                return path[1].trimmingCharacters(in: .whitespaces)
            }
        }
        return ""
    }
    private static func sign(address: String, pageURL: String,
                             net: PrivateNetConfig) async -> String {
        if address.contains("sign=") { return address }
        let mediaPath: String
        if let url = URL(string: address) {
            mediaPath = url.path + (url.query.map { "?" + $0 } ?? "")
        } else { mediaPath = address }
        let endpoint = "\(siteBase)/addons/vplayer/?url=\(pEnc(mediaPath))&jump="
        guard let res = try? await PrivateNet.request(
            endpoint, config: net,
            headers: ["User-Agent": ua, "Referer": pageURL,
                      "Accept": "text/html,application/xhtml+xml"],
            timeout: 12, maxBytes: 2 << 20),
              res.status >= 200, res.status < 300 else { return address }
        let signed = signedPath(res.text)
        if signed.isEmpty { return address }
        let resolved = absolute(signed, base: siteBase + "/addons/vplayer/")
        return pFirst("^https?://.*\\.(m3u8|mp4)(\\?.*)?$", resolved) != nil
            ? resolved : address
    }
    private static func meta(_ html: String, name: String) -> String {
        if let m = pFirst("<meta[^>]+(?:property|name)\\s*=\\s*[\"']\(name)[\"'][^>]*content\\s*=\\s*[\"']([^\"']*)[\"']", html) {
            return clean(htmlText(m[1]))
        }
        if let m = pFirst("<meta[^>]+content\\s*=\\s*[\"']([^\"']*)[\"'][^>]*(?:property|name)\\s*=\\s*[\"']\(name)[\"']", html) {
            return clean(htmlText(m[1]))
        }
        return ""
    }
    private static func coverOf(_ html: String) -> String {
        // 无 player 的新剧播放页：正片封面在背景图 /video1/…/1.jpg，首个 <img> 是站点 logo
        if let m = pFirst("(/video\\d*/[^\"'\\s)]+/1\\.(?:jpg|jpeg|png|webp))", html) {
            return absolute(m[1])
        }
        for m in pRegex("<img\\b([^>]*)>", html) {
            let map = attrs(m[1])
            for key in ["data-src", "data-original", "data-echo", "src"] {
                let value = (map[key] ?? "").trimmingCharacters(in: .whitespaces)
                if value.isEmpty || value.lowercased().hasPrefix("data:") { continue }
                if key == "src" && !value.contains("/upload") && !value.hasPrefix("/video") { continue }
                return absolute(value)
            }
        }
        for m in pRegex("style\\s*=\\s*(\"([^\"]*)\"|'([^']*)')", html) {
            let found = backgroundURL(m[2].isEmpty ? m[3] : m[2])
            if !found.isEmpty { return absolute(found) }
        }
        return ""
    }
    private static func episodesFromVodUrl(_ vod: JSONDict?)
        -> [(number: Int, sid: Int, direct: String)] {
        guard let raw = vod?["vod_play_url"] as? String, !raw.isEmpty else { return [] }
        let first = raw.components(separatedBy: "$$$").first ?? ""
        var out: [(number: Int, sid: Int, direct: String)] = []
        for (index, part) in first.components(separatedBy: "#").enumerated() {
            let url: String
            if let at = part.firstIndex(of: "$") {
                url = String(part[part.index(after: at)...])
            } else { url = part }
            if url.lowercased().hasPrefix("http://") || url.lowercased().hasPrefix("https://") {
                out.append((number: index + 1, sid: 1, direct: url))
            }
        }
        return out
    }
    private static func parseDetail(key: String, data: (url: String, html: String),
                                    player: JSONDict?)
        throws -> PrivateDetailData {
        let html = data.html
        let vod = player?["vod_data"] as? JSONDict
        var title = vod.map { clean(pStr($0["vod_name"])) } ?? ""
        if title.isEmpty {
            let heading = pFirst("<div[^>]*class\\s*=\\s*[\"'][^\"']*video-info[^\"']*[\"'][^>]*>[\\s\\S]*?<h1\\b[^>]*>([\\s\\S]*?)</h1>", html)
                ?? pFirst("<h1\\b[^>]*>([\\s\\S]*?)</h1>", html)
            title = heading.map { clean(htmlText($0[1])) } ?? ""
        }
        if title.isEmpty { title = meta(html, name: "og:title") }
        if title.isEmpty, let m = pFirst("<title\\b[^>]*>([\\s\\S]*?)</title>", html) {
            title = clean(htmlText(m[1]))
        }
        lock.lock(); let memoTitle = titleMemo[key] ?? ""; lock.unlock()
        if title.isEmpty { title = memoTitle }
        title = tidy(title)
        var cover = player.map { pStr($0["poster"]).trimmingCharacters(in: .whitespaces) } ?? ""
        if cover.isEmpty { cover = meta(html, name: "og:image") }
        if cover.isEmpty { cover = coverOf(html) }
        lock.lock(); let cachedCover = coverMemo[key] ?? ""; lock.unlock()
        if (cover.isEmpty || !cover.contains("/video")) && !cachedCover.isEmpty {
            cover = cachedCover
        }
        cover = absolute(cover, base: data.url)
        let description = (vod.map { clean(pStr($0["vod_blurb"])) } ?? "")
        let desc = description.isEmpty ? meta(html, name: "og:description") : description

        // 分集：播放页里所有 /vod/play/id/{key}/sid/../nid/.. 链接，多线路留集数最多的
        var byLine: [Int: [Int: String]] = [:]
        for anchor in anchors(html) {
            let href = absolute(anchor.attr["href"] ?? "", base: data.url)
            guard let route = routeOf(href), route.action == "play",
                  digits(route.get("id")) == key else { continue }
            let sid = route.int("sid")
            let nid = route.int("nid")
            if sid <= 0 || nid <= 0 { continue }
            if byLine[sid]?[nid] == nil {
                byLine[sid, default: [:]][nid] = href
            }
        }
        var bestSid = 0
        var bestCount = 0
        for (sid, line) in byLine where line.count > bestCount {
            bestCount = line.count
            bestSid = sid
        }
        let directEpisodes = bestSid == 0 ? episodesFromVodUrl(vod) : []
        let episodes: [(number: Int, sid: Int, direct: String)]
        if !directEpisodes.isEmpty {
            episodes = directEpisodes
            bestSid = 1
        } else if bestSid == 0 {
            // 一片一 id：扫不到分集是常态，单集正片，媒体地址靠封面反推
            let sid = max(1, Int(pNum(player?["sid"])) > 0 ? Int(pNum(player?["sid"])) : 1)
            let nid = max(1, Int(pNum(player?["nid"])) > 0 ? Int(pNum(player?["nid"])) : 1)
            bestSid = sid
            episodes = [(number: nid, sid: sid, direct: "")]
        } else {
            episodes = (byLine[bestSid] ?? [:]).keys.sorted()
                .map { (number: $0, sid: bestSid, direct: "") }
        }
        if episodes.isEmpty { throw APIError(message: "帝果详情页没有解析到分集") }
        let info = Info(title: String((title.isEmpty ? "帝果 \(key)" : title).prefix(200)),
                        cover: cover, sid: bestSid, episodes: episodes)
        lock.lock()
        if infoCache.count >= 120 && infoCache[key] == nil {
            infoCache.removeValue(forKey: infoCache.keys.first ?? "")
        }
        infoCache[key] = info
        lock.unlock()
        remember(id: key, title: info.title, cover: cover)
        return PrivateDetailData(title: info.title, cover: cover, description: desc,
                                 badge: "共 \(episodes.count) 集",
                                 episodes: episodes.map { $0.number })
    }
    static func detail(id: String, net: PrivateNetConfig) async throws -> PrivateDetailData {
        let key = digits(id)
        if key.isEmpty { throw APIError(message: "无效剧集") }
        let cacheKey = "dsd:detail:\(key):\(net.cacheKey)"
        if let hit = PrivateCache.shared.get(cacheKey) as? PrivateDetailData { return hit }
        var data: (url: String, html: String)? = nil
        var player: JSONDict? = nil
        var failure: Error? = nil
        do {
            data = try await page(playPath(key: key, sid: 1, nid: 1), net: net)
            player = data.map { playerObject($0.html) } ?? nil
        } catch { failure = error }
        if player != nil && digits(pStr(player?["id"])) != key { player = nil }
        if data == nil || player == nil {
            do {
                let fallback = try await page("/index.php/vod/detail/id/\(key).html", net: net)
                let fallbackPlayer = playerObject(fallback.html)
                if player == nil || (fallbackPlayer != nil
                    && digits(pStr(fallbackPlayer?["id"])) == key) {
                    data = fallback
                    if fallbackPlayer != nil { player = fallbackPlayer }
                }
            } catch {
                if data == nil { throw failure ?? error }
            }
        }
        guard let data else { throw APIError(message: "帝果没有返回剧集页面") }
        let detail = try parseDetail(key: key, data: data, player: player)
        PrivateCache.shared.set(cacheKey, detail, ttl: 10 * 60)
        return detail
    }
    static func episode(id: String, number: Int,
                        net: PrivateNetConfig) async throws -> PrivateStreamInfo {
        let key = digits(id)
        if key.isEmpty { throw APIError(message: "无效剧集") }
        let detail = try await detail(id: id, net: net)
        lock.lock(); let info = infoCache[key]; let memoCover = coverMemo[key] ?? ""; lock.unlock()
        let wanted = number > 0 ? number : 1
        guard let episodes = info?.episodes, !episodes.isEmpty else {
            throw APIError(message: "这一集不存在")
        }
        let hit = episodes.first { $0.number == wanted } ?? episodes[0]
        let pageURL = playPath(key: key, sid: hit.sid, nid: hit.number)
        var data: (url: String, html: String)? = nil
        var failure: Error? = nil
        if hit.direct.isEmpty {
            do { data = try await page(pageURL, net: net) }
            catch { failure = error }
        }
        var player = data.map { playerObject($0.html) } ?? nil
        if player != nil && digits(pStr(player?["id"])) != key { player = nil }
        if let player, pNum(player["trysee"]) > 0 {
            throw APIError(message: "帝果这一集只能试看，暂未取得正片地址")
        }
        var media = hit.direct
        if media.isEmpty, let player {
            media = pStr(player["url"]).trimmingCharacters(in: .whitespaces)
            let encrypt = player["encrypt"] == nil ? "0" : pStr(player["encrypt"])
            if encrypt == "1" {
                media = media.removingPercentEncoding ?? media
            } else if encrypt == "2" {
                guard let decoded = Data(base64Encoded: media),
                      let text = String(data: decoded, encoding: .utf8) else {
                    throw APIError(message: "帝果播放地址编码无效")
                }
                media = text.removingPercentEncoding ?? text
            }
            media = absolute(media, base: pageURL)
        }
        if media.isEmpty { media = mediaFromCover(info?.cover ?? "") }
        if media.isEmpty { media = mediaFromCover(memoCover) }
        if media.isEmpty, let data {
            let listed = episodesFromVodUrl(playerObject(data.html)?["vod_data"] as? JSONDict)
            if !listed.isEmpty {
                media = listed[min(wanted, listed.count) - 1].direct
            }
        }
        if media.isEmpty, let data {
            media = mediaFromCover(absolute(meta(data.html, name: "og:image"), base: data.url))
            if media.isEmpty { media = mediaFromCover(coverOf(data.html)) }
        }
        if media.isEmpty, let data { media = mediaInPage(data.html, base: pageURL) }
        if media.isEmpty {
            throw failure ?? APIError(message: "帝果没有解析到播放地址")
        }
        guard pFirst("^https?://.*\\.(m3u8|mp4)(\\?.*)?$", media) != nil else {
            throw APIError(message: "帝果这一集不是可直接播放的媒体")
        }
        var referer = siteBase + "/"
        let signed = await sign(address: media, pageURL: pageURL, net: net)
        if signed != media {
            media = signed
            referer = siteBase + "/addons/vplayer/"
        } else if media.lowercased().contains("/addons/vplayer/") {
            referer = siteBase + "/addons/vplayer/"
        }
        return PrivateStreamInfo(url: media, referer: referer,
                                 title: info?.title ?? detail.title,
                                 cover: info?.cover ?? detail.cover)
    }
}

// MARK: - 五源统一分发（直连/代理两态；后端转发不进这里）

enum PrivateLocal {
    static func home(site: String, net: PrivateNetConfig) async throws -> PrivateHomeData {
        switch site {
        case "huangju": return try await HuangjuSource.home(net: net)
        case "jinguoduanju": return try await JinguoSource.home(net: net)
        case "cloudfront": return try await CloudfrontSource.home(net: net)
        case "huangguoai": return try await HuangguoAiSource.home(net: net)
        case "dsd": return try await DsdSource.home(net: net)
        default: throw APIError(message: "这个源还没有端侧直连实现")
        }
    }
    static func categories(site: String, net: PrivateNetConfig)
        async throws -> [(id: String, name: String)] {
        switch site {
        case "huangju": return try await HuangjuSource.categories(net: net)
        case "jinguoduanju": return try await JinguoSource.categories(net: net)
        case "cloudfront": return try await CloudfrontSource.categories(net: net)
        case "huangguoai": return HuangguoAiSource.categories()
        case "dsd": return try await DsdSource.categories(net: net)
        default: throw APIError(message: "这个源还没有端侧直连实现")
        }
    }
    static func category(site: String, slug: String, page: Int,
                         net: PrivateNetConfig) async throws -> PrivateListData {
        switch site {
        case "huangju": return try await HuangjuSource.category(slug: slug, page: page, net: net)
        case "jinguoduanju": return try await JinguoSource.category(slug: slug, page: page, net: net)
        case "cloudfront": return try await CloudfrontSource.category(slug: slug, page: page, net: net)
        case "huangguoai": return try await HuangguoAiSource.category(slug: slug, page: page, net: net)
        case "dsd": return try await DsdSource.category(slug: slug, page: page, net: net)
        default: throw APIError(message: "这个源还没有端侧直连实现")
        }
    }
    static func search(site: String, keyword: String, page: Int,
                       net: PrivateNetConfig) async throws -> PrivateListData {
        switch site {
        case "huangju": return try await HuangjuSource.search(keyword: keyword, page: page, net: net)
        case "jinguoduanju": return try await JinguoSource.search(keyword: keyword, page: page, net: net)
        case "cloudfront": return try await CloudfrontSource.search(keyword: keyword, page: page, net: net)
        case "huangguoai": return try await HuangguoAiSource.search(keyword: keyword, page: page, net: net)
        case "dsd": return try await DsdSource.search(keyword: keyword, page: page, net: net)
        default: throw APIError(message: "这个源还没有端侧直连实现")
        }
        }
    static func detail(site: String, id: String,
                       net: PrivateNetConfig) async throws -> PrivateDetailData {
        switch site {
        case "huangju": return try await HuangjuSource.detail(id: id, net: net)
        case "jinguoduanju": return try await JinguoSource.detail(id: id, net: net)
        case "cloudfront": return try await CloudfrontSource.detail(id: id, net: net)
        case "huangguoai": return try await HuangguoAiSource.detail(id: id, net: net)
        case "dsd": return try await DsdSource.detail(id: id, net: net)
        default: throw APIError(message: "这个源还没有端侧直连实现")
        }
    }
    static func episode(site: String, id: String, number: Int,
                        net: PrivateNetConfig) async throws -> PrivateStreamInfo {
        switch site {
        case "huangju": return try await HuangjuSource.episode(id: id, number: number, net: net)
        case "jinguoduanju": return try await JinguoSource.episode(id: id, number: number, net: net)
        case "cloudfront": return try await CloudfrontSource.episode(id: id, number: number, net: net)
        case "huangguoai": return try await HuangguoAiSource.episode(id: id, number: number, net: net)
        case "dsd": return try await DsdSource.episode(id: id, number: number, net: net)
        default: throw APIError(message: "这个源还没有端侧直连实现")
        }
    }
}
